// HTTP/2 read-only origin-pull API (front door) for the two package repos.
//
// Exposes:
//   GET  /healthz
//   GET  /api/v1/pool                         pool + live DNS-resolution view
//   POST /api/v1/admin/pool/reset             reset pool (demo/test control)
//   GET  /api/v1/pull/:repo/:file              stream file bytes (raw) with
//                                              x-proxy-* metadata headers
//   GET  /api/v1/pull/:repo/:file?format=json JSON envelope (base64 body +
//                                              conn ids / handshakes / timing)
//   GET  /pull/:repo/:file                    alias without /api/v1
//
// The proxy itself only issues GETs to the HTTPS/HTTP2 origin (read-only).
import http2 from 'node:http2';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { config, safeFileName } from './config.js';
import { ConnectionPool, PoolTimeoutError } from './pool.js';

const certPath = path.join(config.certDir, 'server.crt');
const keyPath = path.join(config.certDir, 'server.key');
const caPath = path.join(config.certDir, 'ca.pem');

if (!fs.existsSync(certPath) || !fs.existsSync(keyPath)) {
  console.error(`[proxy] missing TLS material: ${certPath} / ${keyPath}`);
  console.error('[proxy] run `npm run certs` (or scripts/gen-certs.sh) first.');
  process.exit(1);
}

const ca = fs.existsSync(caPath) ? fs.readFileSync(caPath) : undefined;
if (!ca) {
  console.warn(`[proxy] ${caPath} not found; origin TLS verification disabled (dev only).`);
}

const pool = new ConnectionPool({ ca });

function log(line) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), component: 'proxy', ...line }));
}

function sendJson(res, status, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

function collectStream(stream, maxBytes = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let aborted = false;
    stream.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        aborted = true;
        stream.destroy(new Error(`origin body exceeds ${maxBytes} bytes`));
        reject(new Error('origin body too large for JSON mode'));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => {
      if (!aborted) resolve(Buffer.concat(chunks));
    });
    stream.on('error', (err) => {
      if (!aborted) reject(err);
    });
  });
}

class UpstreamAttemptError extends Error {
  constructor(code, status, message) {
    super(message);
    this.name = 'UpstreamAttemptError';
    this.code = code;
    this.status = status;
  }
}

/**
 * One origin attempt: acquire a pool lease (slot reserved), wait for the
 * session to be ready, send the GET with the proper :authority, and resolve
 * with the response headers + the raw client stream.
 */
async function attemptOrigin({ repo, file, fault, attempt, meta }) {
  const lease = await pool.acquire({
    host: repo.domain,
    port: config.originPort,
    dedicated: attempt === 2, // the 421 retry gets a fresh SNI=target connection
  });
  meta.handshakes += lease.handshakes || 0;
  const entry = lease.entry;
  meta.connIds.push(entry.id);

  try {
    await entry.readyPromise;
  } catch (err) {
    lease.release();
    throw new UpstreamAttemptError('origin_handshake_failed', 502, err.message || String(err));
  }

  const headers = {
    ':method': 'GET',
    ':path': `/files/${encodeURIComponent(file)}`,
    ':authority': `${repo.domain}:${config.originPort}`,
    'user-agent': 'pkg-pull-proxy/1.0 (node-http2; read-only)',
    accept: '*/*',
  };
  if (fault) headers['x-test-misdirect'] = '1';

  let originReq;
  try {
    originReq = entry.session.request(headers);
    originReq.end();
  } catch (err) {
    lease.release();
    throw new UpstreamAttemptError('origin_request_failed', 502, err.message || String(err));
  }
  // Slot is released when the origin stream fully closes (idempotent).
  originReq.on('close', lease.release);

  const respHeaders = await new Promise((resolve, reject) => {
    originReq.once('response', (h) => resolve(h));
    originReq.once('error', (err) => reject(new UpstreamAttemptError('origin_stream_error', 502, err.message || String(err))));
  });

  const status = Number(respHeaders[':status'] || 0);
  return { originReq, status, respHeaders, entry };
}

async function handlePull(req, res, repoKey, rawFile, url) {
  const repo = config.repos[repoKey];
  if (!repo) {
    return sendJson(res, 404, {
      ok: false, error: 'unknown_repo', repo: repoKey, knownRepos: Object.keys(config.repos),
    });
  }
  const file = safeFileName(rawFile);
  if (!file) {
    return sendJson(res, 400, { ok: false, error: 'invalid_file_name', file: String(rawFile) });
  }

  const wantJson = url.searchParams.get('format') === 'json'
    || /application\/json/i.test(req.headers.accept || '');
  const fault = url.searchParams.get('fault') === '421'
    || req.headers['x-test-misdirect'] === '1';

  const startedAt = performance.now();
  const meta = { handshakes: 0, connIds: [], trace: [], originStatuses: [] };

  // At most two attempts: initial pooled reuse, then one dedicated retry.
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    let outcome;
    try {
      // The 421 fault fixture applies to the initial (cross-domain reused)
      // attempt only; the dedicated SNI retry must be a normal request so it
      // can succeed and demonstrate the recovery path.
      outcome = await attemptOrigin({
        repo, file, fault: fault && attempt === 1, attempt, meta,
      });
    } catch (err) {
      const fetchMs = Math.round(performance.now() - startedAt);
      log({
        evt: 'pull-error', repo: repo.id, file, attempt,
        error: err.code || err.name, detail: err.message, fetchMs,
      });
      if (!res.headersSent) {
        return sendJson(res, err.status || 502, {
          ok: false,
          error: err.code || 'upstream_error',
          detail: err.message,
          repo: repo.id, file,
          connIds: meta.connIds,
          handshakes: meta.handshakes,
          fetchMs,
          trace: meta.trace,
        });
      }
      try { res.destroy(err); } catch { /* noop */ }
      return;
    }

    const { originReq, status, respHeaders, entry } = outcome;
    const fetchMs = Math.round(performance.now() - startedAt);
    meta.originStatuses.push(status);
    meta.trace.push({
      attempt,
      connId: entry.id,
      servername: entry.servername,
      mode: attempt === 2 ? 'dedicated-sni-retry' : 'pool-acquire',
      status,
      handshakesForRequest: meta.handshakes,
    });

    // --- 421 handling: avoid this domain on the original conn, retry once ---
    if (status === 421 && attempt === 1) {
      pool.markAvoid(entry, repo.domain);
      meta.trace[meta.trace.length - 1].action =
        `421 from ${entry.id}; added ${repo.domain} to avoid-set; retrying with SNI=${repo.domain} on a dedicated connection`;
      log({
        evt: 'origin-421', repo: repo.id, domain: repo.domain,
        connId: entry.id, sni: entry.servername,
        action: 'mark-avoid-and-dedicated-retry',
      });
      // Fully drain the small 421 body so the stream/slot closes cleanly.
      await new Promise((resolve) => {
        originReq.resume();
        originReq.once('end', resolve);
        originReq.once('error', resolve);
      });
      continue;
    }

    // --- Final response (200 or any other status; no further retry) --------
    const proxyHeaders = {
      'x-proxy-conn-id': entry.id,
      'x-proxy-conn-ids': meta.connIds.join(','),
      'x-proxy-handshakes': String(meta.handshakes),
      'x-proxy-fetch-ms': String(fetchMs),
      'x-proxy-attempts': String(attempt),
      'x-proxy-retried': attempt === 2 ? '1' : '0',
      'x-proxy-repo': repo.id,
      'x-proxy-domain': repo.domain,
      'x-proxy-trace': JSON.stringify(meta.trace),
    };
    if (respHeaders['x-origin-conn']) proxyHeaders['x-origin-conn'] = String(respHeaders['x-origin-conn']);

    if (wantJson) {
      let body;
      try {
        body = await collectStream(originReq);
      } catch (err) {
        return sendJson(res, 502, { ok: false, error: 'origin_body_error', detail: err.message, ...meta, fetchMs });
      }
      const sha256 = createHash('sha256').update(body).digest('hex');
      const payload = {
        ok: status >= 200 && status < 300,
        repo: repo.id,
        repoDomain: repo.domain,
        file,
        status,
        contentType: respHeaders['content-type'] || 'application/octet-stream',
        bytes: body.length,
        sha256,
        // Required reporting fields:
        connId: entry.id,                 // connection that served the final response
        connIds: meta.connIds,            // every connection actually used
        handshakes: meta.handshakes,      // handshakes performed for this pull
        fetchMs,                          // wall time pull start -> final headers
        attempts: attempt,
        retried: attempt === 2,
        faultInjected: fault,
        originStatuses: meta.originStatuses,
        trace: meta.trace,
        avoidedDomainsOnFinalConn: [...(entry.avoid || [])],
        contentBase64: body.toString('base64'),
      };
      log({
        evt: 'pull-json', repo: repo.id, file, status, bytes: body.length,
        connIds: meta.connIds, handshakes: meta.handshakes, attempts: attempt, fetchMs,
      });
      return sendJson(res, status, payload, proxyHeaders);
    }

    // Raw byte streaming with metadata headers.
    const outHeaders = {
      ...proxyHeaders,
      'content-type': respHeaders['content-type'] || 'application/octet-stream',
    };
    if (respHeaders['content-length']) {
      outHeaders['content-length'] = String(respHeaders['content-length']);
    }
    res.writeHead(status, outHeaders);
    originReq.on('error', (err) => {
      log({ evt: 'origin-stream-error', connId: entry.id, error: err?.message || String(err) });
      try { res.destroy(err); } catch { /* noop */ }
    });
    res.on('close', () => {
      if (!originReq.destroyed) originReq.destroy();
    });
    originReq.pipe(res);
    log({
      evt: 'pull-stream', repo: repo.id, file, status,
      connIds: meta.connIds, handshakes: meta.handshakes, attempts: attempt, fetchMs,
    });
    return;
  }

  return sendJson(res, 502, { ok: false, error: 'retry_exhausted', ...meta });
}

// -- Front HTTP/2 server -----------------------------------------------------

const server = http2.createSecureServer(
  { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) },
  (req, res) => {
    handleRequest(req, res).catch((err) => {
      log({ evt: 'handler-fatal', error: err?.stack || err?.message || String(err) });
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: 'internal', detail: err?.message || String(err) });
      } else {
        try { res.destroy(err); } catch { /* noop */ }
      }
    });
  },
);

async function handleRequest(req, res) {
  const url = new URL(req.url || '/', 'https://proxy.local');
  const pathname = url.pathname;
  const method = req.method || 'GET';

  if (method === 'GET' && (pathname === '/healthz' || pathname === '/api/v1/healthz')) {
    return sendJson(res, 200, {
      ok: true,
      service: 'pkg-pull-http2-proxy',
      time: new Date().toISOString(),
      policy: { maxConnections: pool.maxConnections, maxStreamsPerConn: config.maxStreamsPerConn },
      pool: pool.snapshot(),
    });
  }

  if (method === 'GET' && pathname === '/api/v1/pool') {
    const snapshot = pool.snapshot();
    snapshot.resolution = await pool.resolution();
    return sendJson(res, 200, snapshot);
  }

  if (method === 'POST' && pathname === '/api/v1/admin/pool/reset') {
    const snapshot = await pool.reset();
    log({ evt: 'pool-reset' });
    return sendJson(res, 200, { ok: true, reset: true, pool: snapshot });
  }

  const pullMatch = method === 'GET'
    && pathname.match(/^\/(?:api\/v1\/)?pull\/([^/]+)\/([^/]+)\/?$/);
  if (pullMatch) {
    let repoKey = pullMatch[1];
    let file = pullMatch[2];
    try {
      repoKey = decodeURIComponent(repoKey);
      file = decodeURIComponent(file);
    } catch {
      return sendJson(res, 400, { ok: false, error: 'bad_url_encoding' });
    }
    return handlePull(req, res, repoKey, file, url);
  }

  if (method === 'GET' && (pathname === '/' || pathname === '/api/v1' || pathname === '/api/v1/')) {
    return sendJson(res, 200, {
      service: 'pkg-pull-http2-proxy',
      note: 'Read-only HTTP/2 origin-pull API for two internal package repos.',
      endpoints: [
        'GET /healthz',
        'GET /api/v1/pool',
        'POST /api/v1/admin/pool/reset',
        'GET /api/v1/pull/<repo:a|b>/<file>            (raw bytes + x-proxy-* headers)',
        'GET /api/v1/pull/<repo>/<file>?format=json    (JSON metadata + base64 body)',
        'GET /api/v1/pull/<repo>/<file>?fault=421       (inject origin 421 for retry demo)',
      ],
      repos: Object.values(config.repos).map((r) => ({ id: r.id, domain: r.domain })),
    });
  }

  return sendJson(res, 404, { ok: false, error: 'not_found', method, path: pathname });
}

server.on('error', (err) => {
  console.error('[proxy] server error', err);
  process.exit(1);
});

server.listen(config.proxyPort, config.proxyHost, () => {
  log({
    evt: 'listen',
    host: config.proxyHost,
    port: config.proxyPort,
    cert: certPath,
    upstream: REPO_DOMAINS(),
    poolMaxConnections: config.maxConnections,
    poolMaxStreamsPerConn: config.maxStreamsPerConn,
    tlsCa: caPath,
    hostMap: config.hostMap,
  });
});

function REPO_DOMAINS() {
  return Object.values(config.repos).map((r) => `${r.domain}:${config.originPort}`);
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    log({ evt: 'shutdown', signal: sig });
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
}

// Avoid an unhandled rejection crashing the demo in edge cases.
process.on('unhandledRejection', (err) => {
  console.error('[proxy] unhandledRejection', err);
});
