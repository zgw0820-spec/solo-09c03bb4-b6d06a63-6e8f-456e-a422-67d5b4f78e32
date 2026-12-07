// Local HTTPS + HTTP/2 package origin for the two internal repositories.
//
//  * One secure HTTP/2 listener serves both repo domains; the demo TLS
//    certificate has both domains (plus localhost/proxy/...) in SAN and both
//    compose aliases resolve to this container, which is exactly the
//    connection-coalescing situation the proxy pool gates on.
//  * Routing is by the HTTP/2 :authority host to data/repo-<id>.
//  * `?fault=421` (or request header `x-test-misdirect: 1`) deterministically
//    answers 421 Misdirected Request. This is the fault fixture used by the
//    421 demo/selftest; the proxy's retry + avoid logic is real.
//  * ORIGIN_MAX_CONCURRENT_STREAMS advertises a small stream limit and
//    ORIGIN_DELAY_MS adds latency so the busy-queue behaviour is observable.
import http2 from 'node:http2';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Transform } from 'node:stream';
import { config, REPO_LIST } from './config.js';

const certPath = path.join(config.certDir, 'server.crt');
const keyPath = path.join(config.certDir, 'server.key');

if (!fs.existsSync(certPath) || !fs.existsSync(keyPath)) {
  console.error(`[origin] missing TLS material: ${certPath} / ${keyPath}`);
  console.error('[origin] run `npm run certs` (or scripts/gen-certs.sh) first.');
  process.exit(1);
}

const MIME = {
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.tgz': 'application/gzip',
  '.gz': 'application/gzip',
  '.sha256': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.bin': 'application/octet-stream',
};

let originConnSeq = 0;
const startedAt = Date.now();

function log(line) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), component: 'origin', ...line }));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sendJson(res, status, obj, extra = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...extra,
  });
  res.end(body);
}

function findRepo(host) {
  return REPO_LIST.find((r) => r.domain === host) || null;
}

const server = http2.createSecureServer(
  {
    cert: fs.readFileSync(certPath),
    key: fs.readFileSync(keyPath),
    settings: { maxConcurrentStreams: config.originMaxConcurrentStreams },
  },
  (req, res) => {
    handle(req, res).catch((err) => {
      log({ evt: 'handler-error', error: err?.message || String(err) });
      if (!res.headersSent) sendJson(res, 500, { error: 'origin_internal', detail: String(err?.message || err) });
      else try { res.destroy(err); } catch { /* noop */ }
    });
  },
);

// Tag each underlying TLS connection with an origin-local id for logs.
server.on('secureConnection', (socket) => {
  originConnSeq += 1;
  socket.originConnId = `O${originConnSeq}`;
  socket.on('secure', () => {
    log({ evt: 'tls-connect', conn: socket.originConnId, sni: socket.servername || null, remote: socket.remoteAddress });
  });
});

async function handle(req, res) {
  const t0 = Date.now();
  const socket = req.socket; // compat request exposes the bound TLSSocket
  const originConnId = socket?.originConnId || null;
  const sni = socket?.servername || '';
  const authority = req.headers[':authority'] || req.headers.host || '';
  const host = String(authority).split(':')[0].toLowerCase();
  const url = new URL(req.url || '/', 'https://origin.local');
  const pathname = url.pathname;
  const method = req.method || 'GET';

  const done = (status, extra = {}) => log({
    evt: 'request', conn: originConnId, sni, authority: host, method,
    path: pathname, status, ms: Date.now() - t0, ...extra,
  });

  // Evidence for client/proxy cancellations and injected truncations: a
  // response that closes before it ended normally is an aborted transfer.
  res.on('close', () => {
    if (!res.writableEnded) {
      log({
        evt: 'request-aborted', conn: originConnId, sni, authority: host, method,
        path: pathname, status: res.statusCode || null, ms: Date.now() - t0,
      });
    }
  });

  if (method !== 'GET' && method !== 'HEAD') {
    sendJson(res, 405, { error: 'method_not_allowed', allow: ['GET', 'HEAD'] }, { 'x-origin-conn': originConnId });
    done(405);
    return;
  }

  if (pathname === '/healthz') {
    sendJson(res, 200, {
      ok: true, service: 'pkg-pull-origin', uptimeMs: Date.now() - startedAt,
      sni, authority: host, originConn: originConnId,
      maxConcurrentStreams: config.originMaxConcurrentStreams,
      delayMs: config.originDelayMs, strictSni: config.originStrictSni,
      repos: REPO_LIST.map((r) => ({ id: r.id, domain: r.domain })),
    }, { 'x-origin-conn': originConnId });
    done(200, { kind: 'healthz' });
    return;
  }

  if (pathname === '/' || pathname === '/index.json') {
    sendJson(res, 200, {
      service: 'pkg-pull-local-origin',
      routes: ['/healthz', '/files/<name>'],
      repositories: REPO_LIST.map((r) => ({ id: r.id, domain: r.domain, files: listFiles(r.dataDir) })),
      faultInjection: 'add ?fault=421 or header x-test-misdirect: 1 to force 421',
    }, { 'x-origin-conn': originConnId });
    done(200, { kind: 'index' });
    return;
  }

  const repo = findRepo(host);
  if (!repo) {
    sendJson(res, 404, {
      error: 'unknown_authority',
      authority: host,
      hint: 'this origin serves repo-a.internal and repo-b.internal',
    }, { 'x-origin-conn': originConnId });
    done(404, { reason: 'unknown-authority' });
    return;
  }

  // Optional realistic strict-vhost mode (off by default so coalesced reuse
  // succeeds; the deterministic 421 fixture below drives the retry branch).
  if (config.originStrictSni && sni && host !== sni.toLowerCase()) {
    sendJson(res, 421, {
      error: 'misdirected_request', status: 421,
      reason: 'ORIGIN_STRICT_SNI: authority is not served over this SNI connection',
      sni, authority: host, connId: originConnId,
    }, { 'x-origin-conn': originConnId });
    done(421, { reason: 'strict-sni' });
    return;
  }

  // Deterministic fault injection. `fault=421` (or x-test-misdirect) drives
  // the proxy retry demo; the batch API additionally uses:
  //   truncate -> advertise full length/hash but cut the body and reset
  //   corrupt  -> flip one byte in transit while advertising the true hash
  //   badsha   -> serve intact bytes but advertise a wrong x-origin-sha256
  //   slow     -> delay response headers (x-test-delay-ms / delayMs overrides)
  const faultParam = String(url.searchParams.get('fault') || '').toLowerCase();
  const faultHeader = String(req.headers['x-test-fault'] || '').toLowerCase();
  const EXTRA_FAULTS = ['truncate', 'corrupt', 'badsha', 'slow'];
  const faultMode = EXTRA_FAULTS.includes(faultParam) ? faultParam
    : EXTRA_FAULTS.includes(faultHeader) ? faultHeader : null;
  const force421 = faultParam === '421' || req.headers['x-test-misdirect'] === '1';
  if (force421) {
    sendJson(res, 421, {
      error: 'misdirected_request',
      status: 421,
      reason: 'fault fixture: cross-authority request marked x-test-misdirect',
      sni, authority: host, connId: originConnId,
      note: 'proxy should retry once on a fresh connection with SNI=' + host,
    }, { 'x-origin-conn': originConnId, 'x-test-fault': '421' });
    done(421, { fault: true });
    return;
  }

  if (!pathname.startsWith('/files/')) {
    sendJson(res, 404, { error: 'not_found', path: pathname, hint: 'use /files/<package>' }, { 'x-origin-conn': originConnId });
    done(404, { reason: 'bad-path' });
    return;
  }

  const rawName = pathname.slice('/files/'.length);
  let name;
  try {
    name = decodeURIComponent(rawName);
  } catch {
    sendJson(res, 400, { error: 'bad_encoding' }, { 'x-origin-conn': originConnId });
    done(400);
    return;
  }
  if (!name || name.includes('/') || name.includes('\\') || name.includes('..') || name.includes('\0')) {
    sendJson(res, 400, { error: 'invalid_file_name', name }, { 'x-origin-conn': originConnId });
    done(400, { reason: 'bad-name' });
    return;
  }

  const filePath = path.join(repo.dataDir, name);
  if (!filePath.startsWith(repo.dataDir + path.sep)) {
    sendJson(res, 400, { error: 'path_escape' }, { 'x-origin-conn': originConnId });
    done(400);
    return;
  }

  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    sendJson(res, 404, { error: 'file_not_found', repo: repo.id, file: name }, { 'x-origin-conn': originConnId });
    done(404, { reason: 'missing-file', file: name });
    return;
  }
  if (!stat.isFile()) {
    sendJson(res, 404, { error: 'not_a_file', file: name }, { 'x-origin-conn': originConnId });
    done(404);
    return;
  }

  // Simulated origin processing latency (makes stream-slot queueing visible).
  if (config.originDelayMs > 0) {
    await sleep(config.originDelayMs);
  }

  // Optional extra latency for the batch cancel trial (capped at 30s).
  const delayRaw = Number(
    req.headers['x-test-delay-ms'] ?? url.searchParams.get('delayMs') ?? (faultMode === 'slow' ? 8000 : 0),
  );
  const testDelayMs = Number.isFinite(delayRaw) ? Math.min(30000, Math.max(0, delayRaw)) : 0;
  if (testDelayMs > 0) {
    log({ evt: 'fault-slow', conn: originConnId, file: name, delayMs: testDelayMs });
    await sleep(testDelayMs);
  }

  // The client (proxy batch cancel) may have reset the stream while we were
  // simulating latency; do not touch a destroyed response.
  if (res.destroyed) {
    log({ evt: 'request-aborted-before-head', conn: originConnId, file: name, ms: Date.now() - t0 });
    return;
  }

  const hash = createHash('sha256');
  const mime = MIME[path.extname(name).toLowerCase()] || 'application/octet-stream';
  const trueSha = sha256OfFile(filePath) || '';
  const advertisedSha = faultMode === 'badsha' ? '0'.repeat(64) : trueSha;
  const headHeaders = {
    'content-type': mime,
    'content-length': stat.size,
    'x-origin-repo': repo.id,
    'x-origin-conn': originConnId,
    'x-origin-sha256': advertisedSha,
  };
  if (faultMode) headHeaders['x-test-fault'] = faultMode;
  res.writeHead(200, headHeaders);
  if (method === 'HEAD') {
    res.end();
    done(200, { file: name, bytes: stat.size });
    return;
  }

  // Fault fixture: truncated transfer — headers still advertise the full
  // length and the true SHA-256; only the first 40% of bytes are sent and the
  // stream is reset, so the proxy must report an interruption/length failure.
  if (faultMode === 'truncate') {
    const cut = Math.max(1, Math.floor(stat.size * 0.4));
    const cutStream = fs.createReadStream(filePath, { start: 0, end: cut - 1 });
    let sent = 0;
    cutStream.on('data', (chunk) => { sent += chunk.length; });
    cutStream.on('error', (err) => {
      log({ evt: 'file-stream-error', file: name, fault: 'truncate', error: err?.message || String(err) });
      try { res.destroy(err); } catch { /* noop */ }
    });
    cutStream.on('end', () => {
      done(200, { file: name, bytes: sent, fault: 'truncate', advertisedBytes: stat.size });
      try { res.destroy(new Error(`injected truncation after ${sent}/${stat.size} bytes`)); } catch { /* noop */ }
    });
    cutStream.pipe(res);
    return;
  }

  const stream = fs.createReadStream(filePath);
  let bytes = 0;
  let corrupted = false;
  // Pass-through transform that hashes the ORIGINAL bytes and, for the
  // `corrupt` fixture, flips one byte of the first chunk after hashing.
  const accounting = new Transform({
    transform(chunk, _encoding, cb) {
      bytes += chunk.length;
      hash.update(chunk);
      if (faultMode === 'corrupt' && !corrupted && chunk.length > 0) {
        chunk[0] = chunk[0] ^ 0xff;
        corrupted = true;
      }
      cb(null, chunk);
    },
  });
  stream.on('error', (err) => {
    log({ evt: 'file-stream-error', file: name, error: err?.message || String(err) });
    try { res.destroy(err); } catch { /* noop */ }
  });
  accounting.on('error', (err) => {
    log({ evt: 'accounting-error', file: name, error: err?.message || String(err) });
    try { res.destroy(err); } catch { /* noop */ }
  });
  res.on('finish', () => {
    done(200, { file: name, bytes, sha256: hash.digest('hex'), fault: faultMode || null, corrupted });
  });
  stream.pipe(accounting).pipe(res);
}

// Synchronous checksum only used for the optional header (files are tiny).
function sha256OfFile(filePath) {
  try {
    return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch {
    return '';
  }
}

function listFiles(dir) {
  try {
    return fs.readdirSync(dir).filter((f) => fs.statSync(path.join(dir, f)).isFile()).sort();
  } catch {
    return [];
  }
}

server.on('error', (err) => {
  console.error('[origin] server error', err);
  process.exit(1);
});

server.listen(config.originPort, config.originHost, () => {
  log({
    evt: 'listen',
    host: config.originHost,
    port: config.originPort,
    cert: certPath,
    repos: REPO_LIST.map((r) => `${r.domain} -> ${r.dataDir}`),
    maxConcurrentStreams: config.originMaxConcurrentStreams,
    delayMs: config.originDelayMs,
  });
});

// Graceful shutdown for the local harness / compose stop.
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    log({ evt: 'shutdown', signal: sig });
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
