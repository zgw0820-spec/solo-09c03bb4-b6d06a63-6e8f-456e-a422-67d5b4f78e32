// Bounded HTTP/2 connection pool for cross-repository origin pulls.
//
// Policy implemented here (see README "设计与需求对照"):
//  * Prefer an already-established, qualified connection that still has a
//    free HTTP/2 stream slot.
//  * Cross-domain reuse is allowed only when BOTH:
//      - the target domain resolves to the connection's remote address, and
//      - the TLS certificate already validated for that connection covers
//        the target domain (SAN/CN match).
//  * A connection that received 421 for a domain is marked to avoid that
//    domain forever (for the life of the pool); other domains still use it.
//  * While all eligible connections are busy a request waits for a slot;
//    otherwise a new connection is opened. The number of connections in
//    handshaking PLUS established state never exceeds maxConnections (2).
import http2 from 'node:http2';
import {
  config,
  resolveAddresses,
  makeLookup,
  normalizeIp,
  ipAddressMatches,
  certCoversHost,
  extractCertNames,
} from './config.js';

export class PoolTimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PoolTimeoutError';
    this.code = 'POOL_TIMEOUT';
  }
}

/** Thrown when an acquire() wait is aborted by the caller's AbortSignal. */
export class PoolAbortError extends Error {
  constructor(message = 'pool acquire aborted') {
    super(message);
    this.name = 'AbortError';
    this.code = 'POOL_ACQUIRE_ABORTED';
  }
}

function publicEntry(e) {
  return {
    id: e.id,
    state: e.state,
    host: e.host,
    port: e.port,
    servername: e.servername,
    remoteAddress: e.remoteAddress,
    remotePort: e.remotePort,
    certNames: e.certNames,
    certAuthorized: e.socketAuthorized,
    activeStreams: e.active,
    capacity: e.capacity,
    freeSlots: Math.max(0, e.capacity - e.active),
    avoidedDomains: [...e.avoid],
    handshakeMs: e.handshakeMs,
    createdAt: e.createdAt ? new Date(e.createdAt).toISOString() : null,
    readyAt: e.readyAt ? new Date(e.readyAt).toISOString() : null,
    closedAt: e.closedAt ? new Date(e.closedAt).toISOString() : null,
    closeReason: e.closeReason || null,
    lastError: e.lastError || null,
  };
}

export class ConnectionPool {
  /**
   * @param {object} opts
   * @param {string|Buffer} [opts.ca] trusted CA PEM for origin verification
   * @param {number} [opts.maxConnections] global cap (handshaking + ready)
   */
  constructor({ ca, maxConnections = config.maxConnections } = {}) {
    this.ca = ca;
    this.maxConnections = maxConnections;
    /** @type {Map<string, any>} active (non-closed) entries keyed by conn id */
    this.entries = new Map();
    /** recently closed entries for observability */
    this.history = [];
    this.seq = 0;
    /** resolvers waiting for a stream slot / capacity change */
    this.waiters = new Set();
    this.stats = {
      opens: 0,
      handshakesOk: 0,
      handshakesFailed: 0,
      reuses: 0,
      crossDomainReuses: 0,
      dedicatedRetries: 0,
      waits: 0,
      timeouts: 0,
      avoidedMarks: 0,
    };
  }

  // -- observability -------------------------------------------------------

  snapshot() {
    return {
      policy: {
        maxConnections: this.maxConnections,
        maxStreamsPerConnConfig: config.maxStreamsPerConn,
        requestTimeoutMs: config.requestTimeoutMs,
        rules: [
          'free-stream-slot required',
          'cross-domain: target DNS address == connection remote address',
          'cross-domain: validated TLS cert SAN covers target domain',
          '421 domain is added to the connection avoid-set',
          'global cap counts handshaking + established connections',
        ],
      },
      totalConnections: this.liveCount(),
      stats: { ...this.stats },
      connections: [...this.entries.values()].map(publicEntry),
      history: this.history.map(publicEntry),
    };
  }

  async resolution() {
    const out = {};
    for (const [key, repo] of Object.entries(config.repos)) {
      const addresses = await resolveAddresses(repo.domain);
      out[key] = { domain: repo.domain, addresses };
    }
    return out;
  }

  // -- internal helpers ----------------------------------------------------

  _liveEntries() {
    return [...this.entries.values()].filter((e) => e.state !== 'closed');
  }

  liveCount() {
    return this._liveEntries().length;
  }

  _notify() {
    if (this.waiters.size === 0) return;
    const wakeups = [...this.waiters];
    this.waiters.clear();
    for (const wake of wakeups) {
      try {
        wake();
      } catch {
        /* waiter rejection handled by its own timeout race */
      }
    }
  }

  _waitTick(timeoutMs, signal) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.waiters.delete(wake);
        cleanup();
        reject(new PoolTimeoutError(`pool condition not met within ${timeoutMs}ms`));
      }, Math.max(1, timeoutMs));
      const wake = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        this.waiters.delete(wake);
        cleanup();
        reject(new PoolAbortError());
      };
      function cleanup() {
        clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      }
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.waiters.add(wake);
    });
  }

  /**
   * Evaluate whether an entry may serve `host`. Returns {ok, mode, reason}.
   * This is where the two cross-domain safety gates live.
   */
  _evaluate(entry, host, addresses) {
    if (entry.state !== 'ready') return { ok: false, reason: 'connection-handshaking' };
    if (entry.session?.closed || entry.session?.destroyed) return { ok: false, reason: 'session-closed' };
    if (entry.capacity - entry.active <= 0) return { ok: false, reason: 'no-free-stream-slot' };
    if (entry.avoid.has(host)) return { ok: false, reason: 'domain-avoided-after-421' };

    // Connection was opened with SNI/authority == target domain: ordinary use.
    if (entry.servername === host || entry.host === host) {
      return { ok: true, mode: 'same-sni' };
    }

    // ---- cross-domain reuse gates ---------------------------------------
    if (!ipAddressMatches(entry.remoteAddress, addresses)) {
      return { ok: false, reason: 'dns-address-mismatch' };
    }
    if (entry.socketAuthorized === false) {
      return { ok: false, reason: 'tls-cert-not-authorized' };
    }
    if (!certCoversHost(entry.certNames, host)) {
      return { ok: false, reason: 'cert-sans-does-not-cover-domain' };
    }
    return { ok: true, mode: 'cross-domain' };
  }

  /** Reserve one stream slot on an entry; returns an idempotent release(). */
  _reserve(entry) {
    entry.active += 1;
    entry.lastUsedAt = Date.now();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      entry.active = Math.max(0, entry.active - 1);
      this._notify();
    };
  }

  /** Synchronous selection critical section (no await inside). */
  _select(host, addresses) {
    const candidates = [];
    for (const entry of this._liveEntries()) {
      const verdict = this._evaluate(entry, host, addresses);
      if (verdict.ok) candidates.push({ entry, mode: verdict.mode });
    }
    if (candidates.length === 0) return null;
    // Prefer an exact-SNI connection; otherwise cross-domain. Ties: least used.
    candidates.sort((a, b) => {
      const score = (c) => (c.mode === 'same-sni' ? 0 : 1);
      return score(a) - score(b) || a.entry.lastUsedAt - b.entry.lastUsedAt;
    });
    const { entry, mode } = candidates[0];
    const release = this._reserve(entry);
    this.stats.reuses += 1;
    if (mode === 'cross-domain') this.stats.crossDomainReuses += 1;
    return { entry, handshakes: 0, release, mode, reused: true };
  }

  /** Open a new connection with SNI == sni (usually the target host). */
  _open(host, port, sni) {
    const id = `C${++this.seq}`;
    const entry = {
      id,
      host,
      port,
      servername: sni,
      state: 'connecting', // connecting | ready | failed | closed
      active: 0,
      capacity: config.maxStreamsPerConn, // refined from remote SETTINGS
      certNames: [],
      remoteAddress: null,
      remotePort: null,
      socketAuthorized: null,
      avoid: new Set(),
      createdAt: Date.now(),
      readyAt: null,
      closedAt: null,
      handshakeMs: null,
      lastUsedAt: Date.now(),
      lastError: null,
      closeReason: null,
      suppressHistory: false,
      session: null,
      readyPromise: null,
      _readyReject: null,
    };
    entry.readyPromise = new Promise((resolve, reject) => {
      entry._readyResolve = resolve;
      entry._readyReject = reject;
    });
    this.entries.set(id, entry);
    this.stats.opens += 1;
    const startedAt = Date.now();

    const session = http2.connect(`https://${host}:${port}`, {
      ca: this.ca,
      rejectUnauthorized: true, // strict validation against the demo CA
      servername: sni, // explicit SNI (also used for the 421 dedicated retry)
      lookup: makeLookup(), // DNS resolution seam / real getaddrinfo
    });
    entry.session = session;

    session.once('connect', () => {
      try {
        const sock = session.socket;
        entry.state = 'ready';
        entry.remoteAddress = normalizeIp(sock?.remoteAddress);
        entry.remotePort = sock?.remotePort ?? null;
        entry.socketAuthorized = sock?.authorized !== false;
        entry.certNames = extractCertNames(sock?.getPeerCertificate?.() || {});
        const advertised = Number(session.remoteSettings?.maxConcurrentStreams);
        entry.capacity = Math.max(
          1,
          Math.min(
            config.maxStreamsPerConn,
            Number.isFinite(advertised) && advertised > 0 ? advertised : config.maxStreamsPerConn,
          ),
        );
        entry.handshakeMs = Date.now() - startedAt;
        entry.readyAt = Date.now();
        this.stats.handshakesOk += 1;
        entry._readyResolve?.(entry);
        this._notify();
      } catch (err) {
        entry.lastError = err?.message || String(err);
        this._closeEntry(entry, 'handshake-error');
      }
    });

    // Persistent error listener so a post-connect error never crashes process.
    session.on('error', (err) => {
      entry.lastError = err?.message || String(err);
    });
    session.once('close', () => this._closeEntry(entry, 'session-close'));

    return entry;
  }

  _closeEntry(entry, reason) {
    if (entry.state === 'closed') return;
    const wasConnecting = entry.state === 'connecting' || entry.state === 'failed';
    entry.state = 'closed';
    entry.closeReason = reason;
    entry.closedAt = Date.now();
    if (wasConnecting) {
      this.stats.handshakesFailed += 1;
      entry._readyReject?.(new Error(`connection ${entry.id} (SNI ${entry.servername}) failed: ${entry.lastError || reason}`));
    }
    this.entries.delete(entry.id);
    if (!entry.suppressHistory) {
      this.history.push(publicEntry(entry));
      if (this.history.length > 20) this.history.shift();
    }
    this._notify();
  }

  // -- public acquisition --------------------------------------------------

  /**
   * Acquire a stream slot for `host`.
   *
   * @param {object} req
   * @param {string} req.host target domain (also the :authority host)
   * @param {number} req.port origin port
   * @param {boolean} [req.dedicated] force a fresh connection with SNI=host
   *        (used for the one-shot 421 retry)
   * @param {number} [req.timeoutMs]
   * @param {AbortSignal} [req.signal] abortable wait (batch client cancel)
   * @returns {Promise<{entry:object, handshakes:number, release:Function,
   *          reused?:boolean, dedicated?:boolean, addresses:Array}>}
   *          `release()` must be called when the origin stream is done.
   */
  async acquire({ host, port, dedicated = false, timeoutMs = config.requestTimeoutMs, signal = null } = {}) {
    if (signal?.aborted) throw new PoolAbortError();
    const addresses = await resolveAddresses(host);
    if (signal?.aborted) throw new PoolAbortError();
    const deadline = Date.now() + timeoutMs;

    if (dedicated) {
      this.stats.dedicatedRetries += 1;
      while (this.liveCount() >= this.maxConnections) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          this.stats.timeouts += 1;
          throw new PoolTimeoutError(`capacity ${this.maxConnections} reached while opening dedicated connection for ${host}`);
        }
        await this._waitTick(remaining, signal);
      }
      const entry = this._open(host, port, host); // SNI = target domain
      const release = this._reserve(entry);
      return { entry, handshakes: 1, release, dedicated: true, addresses };
    }

    for (;;) {
      const lease = this._select(host, addresses);
      if (lease) {
        return { ...lease, addresses };
      }

      // No qualified free connection. Open another if the global cap allows
      // (connecting entries count against the cap immediately).
      if (this.liveCount() < this.maxConnections) {
        const entry = this._open(host, port, host);
        const release = this._reserve(entry);
        return { entry, handshakes: 1, release, opened: true, addresses };
      }

      // Cap reached with everything busy/ineligible: wait for a slot.
      this.stats.waits += 1;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        this.stats.timeouts += 1;
        throw new PoolTimeoutError(`no free stream slot / eligible connection for ${host}`);
      }
      await this._waitTick(remaining, signal);
    }
  }

  /** Record the 421 avoidance decision on the connection that was misdirected. */
  markAvoid(entry, domain) {
    if (!entry?.avoid) return;
    if (!entry.avoid.has(domain)) {
      entry.avoid.add(domain);
      this.stats.avoidedMarks += 1;
    }
  }

  /** Close everything and reset ids/stats (test/demo control endpoint). */
  async reset() {
    for (const entry of [...this.entries.values()]) {
      entry.suppressHistory = true;
      try {
        entry.session?.destroy();
      } catch {
        /* ignore */
      }
      entry.state = 'closed';
      this.entries.delete(entry.id);
    }
    this.history = [];
    this.seq = 0;
    this.stats = {
      opens: 0,
      handshakesOk: 0,
      handshakesFailed: 0,
      reuses: 0,
      crossDomainReuses: 0,
      dedicatedRetries: 0,
      waits: 0,
      timeouts: 0,
      avoidedMarks: 0,
    };
    this._notify();
    await new Promise((r) => setTimeout(r, 50));
    return this.snapshot();
  }
}
