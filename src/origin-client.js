// Shared runtime for origin pulls: the single ConnectionPool instance and the
// low-level "one origin GET attempt" helper. Both the legacy single-file
// handler (src/proxy.js) and the batch tar API (src/batch.js) go through this
// module so they share the same connections, slot accounting, 421 avoidance
// state and pool reset endpoint.
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { ConnectionPool, PoolAbortError } from './pool.js';

export const caPath = path.join(config.certDir, 'ca.pem');
const ca = fs.existsSync(caPath) ? fs.readFileSync(caPath) : undefined;
if (!ca) {
  console.warn(`[origin-client] ${caPath} not found; origin TLS verification disabled (dev only).`);
}

/** The one pool used by every proxy-facing route. */
export const pool = new ConnectionPool({ ca });

export class UpstreamAttemptError extends Error {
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
 * with the response headers + the raw origin stream.
 *
 * The pool slot is released when the origin stream closes (idempotent).
 *
 * @param {object} p
 * @param {import('./config.js').RepoConfig} p.repo
 * @param {string} p.file validated flat file name
 * @param {string|null} [p.faultMode] fault mode appended as `?fault=<mode>`
 *        (421 | truncate | corrupt | badsha | slow) — test/demo seam
 * @param {boolean} [p.misdirect] send `x-test-misdirect: 1` (the legacy 421 seam)
 * @param {number|null} [p.delayMs] send `x-test-delay-ms` (cancel-trial slow seam)
 * @param {number} [p.attempt] 1 = pooled acquire, 2 = dedicated SNI retry
 * @param {{handshakes:number, connIds:string[]}|null} [p.meta] accumulator
 * @param {AbortSignal|null} [p.signal] aborts a queued pool wait
 */
export async function originAttempt({
  repo,
  file,
  faultMode = null,
  misdirect = false,
  delayMs = null,
  attempt = 1,
  meta = null,
  signal = null,
}) {
  const lease = await pool.acquire({
    host: repo.domain,
    port: config.originPort,
    dedicated: attempt === 2, // the 421 retry gets a fresh SNI=target connection
    signal,
  });
  if (meta) {
    meta.handshakes += lease.handshakes || 0;
    meta.connIds.push(lease.entry.id);
  }
  const entry = lease.entry;

  if (signal?.aborted) {
    lease.release();
    throw new PoolAbortError();
  }
  try {
    // A freshly opened entry may still be handshaking; make the wait
    // cancellation-aware so a batch cancel does not wait for the handshake.
    await Promise.race([
      entry.readyPromise,
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new PoolAbortError()), { once: true });
      }),
    ]);
  } catch (err) {
    lease.release();
    throw err instanceof PoolAbortError
      ? err
      : new UpstreamAttemptError('origin_handshake_failed', 502, err.message || String(err));
  }

  const query = faultMode ? `?fault=${encodeURIComponent(String(faultMode))}` : '';
  const headers = {
    ':method': 'GET',
    ':path': `/files/${encodeURIComponent(file)}${query}`,
    ':authority': `${repo.domain}:${config.originPort}`,
    'user-agent': 'pkg-pull-proxy/1.1 (node-http2; read-only)',
    accept: '*/*',
  };
  // Historical deterministic 421 seam (header form used by the single-pull
  // route); the query form is used by batch fault items.
  if (misdirect || faultMode === '421') headers['x-test-misdirect'] = '1';
  if (delayMs != null && Number.isFinite(Number(delayMs))) {
    headers['x-test-delay-ms'] = String(Math.max(0, Math.min(30000, Number(delayMs))));
  }

  let originReq;
  try {
    originReq = entry.session.request(headers);
    originReq.end();
  } catch (err) {
    lease.release();
    throw new UpstreamAttemptError('origin_request_failed', 502, err.message || String(err));
  }
  // Batch cancellation must close this stream even while we are still waiting
  // for the origin response headers (the batch job only tracks streams after
  // headers arrive).
  const onAbortDestroy = () => { try { originReq.destroy(); } catch { /* noop */ } };
  if (signal) {
    if (signal.aborted) onAbortDestroy();
    else signal.addEventListener('abort', onAbortDestroy, { once: true });
  }
  // Slot is released when the origin stream fully closes (idempotent).
  originReq.on('close', () => {
    if (signal) signal.removeEventListener('abort', onAbortDestroy);
    lease.release();
  });

  const respHeaders = await new Promise((resolve, reject) => {
    let settled = false;
    originReq.once('response', (h) => {
      settled = true;
      resolve(h);
    });
    originReq.once('error', (err) => {
      if (!settled) reject(new UpstreamAttemptError('origin_stream_error', 502, err.message || String(err)));
    });
    // A client-side destroy() without an error emits 'close' but may not emit
    // 'error'; without this the header wait (and therefore the batch worker)
    // would hang forever on cancellation.
    originReq.once('close', () => {
      if (!settled) {
        reject(new UpstreamAttemptError('origin_stream_closed', 502, 'origin stream closed before response headers'));
      }
    });
  });

  const status = Number(respHeaders[':status'] || 0);
  return { originReq, status, respHeaders, entry, lease };
}

export { PoolAbortError };
