// Batch pull API: POST /api/v1/batch-pull
//
// Request:  { "items": [ { "repo": "a"|"b"|"repo-a"|"repo-b"|<domain>,
//                          "file": "<flat file name>",
//                          "fault"?: "truncate"|"corrupt"|"badsha"|"slow"|"421",
//                          "delayMs"?: number }, ... ] }   // 1..8 items
//
// Response: 200 application/x-tar — a STREAMING ustar archive.
//
// Guarantees implemented here:
//  * The shared ConnectionPool (src/origin-client.js) is used for every origin
//    GET, so batching reuses the same connections / slots / 421 avoidance.
//  * Each item is fully spooled to a per-batch staging file while hashing and
//    counting bytes (chunk-sized memory). Only after the origin stream ends do
//    we compare the received length with the origin `content-length` and the
//    computed SHA-256 with the origin `x-origin-sha256`; a verified item is
//    then appended to the tar as `<repoDir>/<file>` (repoDir = repo-a|repo-b,
//    so same-named files from the two repos land in separate directories).
//  * Verified files are emitted as soon as they pass (completion order, not
//    request order); tar writes are serialized through a chain with
//    backpressure. Failed/missing/interrupted/checksum-bad items are omitted
//    from the archive body and recorded in `batch-manifest.json`, which is the
//    LAST tar entry and lists per item either `tarPath` or an error reason.
//  * Client cancellation aborts the batch controller: queued pool waits are
//    aborted (PoolAbortError), in-flight origin streams and tar file pumps are
//    destroyed, no manifest is written, and the staging directory is removed.
//    The same cleanup runs on normal completion.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createHash, randomBytes } from 'node:crypto';
import { config, safeFileName, REPO_LIST } from './config.js';
import { pool, originAttempt, PoolAbortError } from './origin-client.js';

const TAR_BLOCK = 512;
const MANIFEST_NAME = 'batch-manifest.json';
const MAX_BODY_BYTES = 256 * 1024;
const ERROR_BODY_LIMIT = 64 * 1024;

class BatchCancelledError extends Error {
  constructor(message = 'batch cancelled by client') {
    super(message);
    this.name = 'BatchCancelledError';
    this.code = 'BATCH_CANCELLED';
  }
}

function log(line) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), component: 'batch', ...line }));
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

// -- repo normalization ----------------------------------------------------

/**
 * Accept the repo identifiers used across the API family:
 *   "a" / "b" (route keys), "repo-a" / "repo-b" (data dir / tar dir),
 *   "repo-a.internal" / "repo-b.internal" (DNS domains), and labels.
 */
export function normalizeRepo(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (config.repos[s]) return config.repos[s];
  const short = s.replace(/\.internal$/, '');
  if (config.repos[short]) return config.repos[short];
  const m = short.match(/^repo-([ab])$/);
  if (m && config.repos[m[1]]) return config.repos[m[1]];
  return REPO_LIST.find((r) => r.label === s || r.domain === s) || null;
}

// -- request parsing / validation -----------------------------------------

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        reject(new Error(`request body exceeds ${maxBytes} bytes`));
        try { req.destroy(); } catch { /* noop */ }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(new Error(`body is not valid JSON: ${err.message}`));
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

/**
 * Request-level validation only. Per-item problems (unknown repo, bad file
 * name, fetch/verify failures) are carried into the tar manifest so the rest
 * of the batch still ships.
 */
function validateBatchBody(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, code: 'invalid_batch_body', message: 'request body must be a JSON object' };
  }
  const items = body.items ?? body.packages ?? body.files;
  if (!Array.isArray(items)) {
    return { ok: false, status: 400, code: 'invalid_batch_items', message: '"items" must be an array of {repo, file} objects' };
  }
  if (items.length < 1) {
    return { ok: false, status: 400, code: 'empty_batch', message: 'batch must contain at least one item' };
  }
  if (items.length > config.batchMaxItems) {
    return {
      ok: false, status: 400, code: 'batch_too_many_items',
      message: `batch accepts at most ${config.batchMaxItems} items`,
      details: { maxItems: config.batchMaxItems, received: items.length },
    };
  }
  for (let i = 0; i < items.length; i += 1) {
    if (items[i] === null || typeof items[i] !== 'object' || Array.isArray(items[i])) {
      return {
        ok: false, status: 400, code: 'invalid_item',
        message: `item #${i + 1} must be an object with "repo" and "file"`,
        details: { index: i },
      };
    }
  }
  return { ok: true, items };
}

// -- minimal streaming ustar writer (zero dependencies) --------------------

export function buildUstarHeader(name, size) {
  const nameBuf = Buffer.from(String(name), 'utf8');
  if (nameBuf.length === 0 || nameBuf.length > 100) {
    throw new Error(`tar entry name must be 1..100 bytes: ${name}`);
  }
  const header = Buffer.alloc(TAR_BLOCK);
  nameBuf.copy(header, 0, 0, nameBuf.length);
  header.write('0000644\0', 100, 'ascii'); // mode
  header.write('0000000\0', 108, 'ascii'); // uid
  header.write('0000000\0', 116, 'ascii'); // gid
  header.write(size.toString(8).padStart(11, '0') + '\0', 124, 'ascii'); // size
  header.write('00000000000\0', 136, 'ascii'); // mtime (deterministic)
  header.write('        ', 148, 'ascii'); // checksum placeholder
  header.write('0', 156, 'ascii'); // typeflag: regular file
  Buffer.from('ustar\0').copy(header, 257, 0, 6); // magic
  Buffer.from('00').copy(header, 263, 0, 2); // version
  header.write('pkg-pull', 265, 'utf8'); // uname
  header.write('pkg-pull', 297, 'utf8'); // gname
  let sum = 0;
  for (const b of header) sum += b;
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
  return header;
}

class TarStreamWriter {
  constructor(out, signal) {
    this.out = out;
    this.signal = signal;
  }

  /** Write a buffer, honoring HTTP/2 backpressure and cancellation. */
  write(chunk) {
    if (this.signal?.aborted) return Promise.reject(new BatchCancelledError());
    if (this.out.destroyed || this.out.writableEnded) {
      return Promise.reject(new Error('tar output stream is closed'));
    }
    const needDrain = this.out.write(chunk) === false;
    if (!needDrain) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let done = false;
      const cleanup = () => {
        this.out.removeListener('drain', onDrain);
        this.out.removeListener('close', onClose);
        this.signal?.removeEventListener?.('abort', onAbort);
      };
      const onDrain = () => {
        if (done) return;
        done = true;
        cleanup();
        resolve();
      };
      const onClose = () => {
        if (done) return;
        done = true;
        cleanup();
        reject(new Error('tar output closed before drain'));
      };
      const onAbort = () => {
        if (done) return;
        done = true;
        cleanup();
        reject(new BatchCancelledError());
      };
      this.out.once('drain', onDrain);
      this.out.once('close', onClose);
      this.signal?.addEventListener?.('abort', onAbort, { once: true });
    });
  }

  async addFileFromPath(name, filePath, size) {
    await this.write(buildUstarHeader(name, size));
    const rs = fs.createReadStream(filePath);
    const abortPump = () => { try { rs.destroy(); } catch { /* noop */ } };
    this.signal?.addEventListener?.('abort', abortPump, { once: true });
    try {
      for await (const chunk of rs) {
        if (this.signal?.aborted) throw new BatchCancelledError();
        await this.write(chunk);
      }
    } finally {
      this.signal?.removeEventListener?.('abort', abortPump);
      try { rs.destroy(); } catch { /* noop */ }
    }
    const pad = (TAR_BLOCK - (size % TAR_BLOCK)) % TAR_BLOCK;
    if (pad > 0) await this.write(Buffer.alloc(pad));
  }

  async addBuffer(name, buf) {
    await this.write(buildUstarHeader(name, buf.length));
    const CHUNK = 64 * 1024;
    for (let off = 0; off < buf.length; off += CHUNK) {
      await this.write(buf.subarray(off, Math.min(buf.length, off + CHUNK)));
    }
    const pad = (TAR_BLOCK - (buf.length % TAR_BLOCK)) % TAR_BLOCK;
    if (pad > 0) await this.write(Buffer.alloc(pad));
  }

  /** Two zero blocks mark the end of the archive. */
  async finish() {
    await this.write(Buffer.alloc(TAR_BLOCK * 2));
  }
}

// -- in-memory job registry (observability + cancel verification) -----------

const recentJobs = [];
const MAX_JOBS_HISTORY = 20;

function publicJob(job) {
  return {
    batchId: job.batchId,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    cancelled: job.cancelled,
    stagingDir: job.stagingDir,
    stagingCleaned: job.stagingCleaned,
    total: job.total,
    okCount: job.okCount,
    failedCount: job.failedCount,
    itemStatuses: job.items.map((it) => ({
      index: it.index,
      repo: it.repo || null,
      repoDir: it.repoDir || null,
      repoDomain: it.repoDomain || null,
      file: it.file || (typeof it.requestedFile === 'string' ? it.requestedFile : null),
      fault: it.fault || null,
      status: it.status,
      tarPath: it.tarPath || null,
      bytes: it.bytes ?? null,
      bytesReceived: it.bytesReceived ?? null,
      sha256: it.sha256 || null,
      originSha256: it.originSha256 || null,
      verified: it.verified === true,
      connIds: it.connIds || [],
      attempts: it.attempts || 0,
      fetchMs: it.fetchMs ?? null,
      errorCode: it.errorCode || null,
      errorMessage: it.errorMessage || null,
    })),
  };
}

export function listBatchJobs() {
  return [...recentJobs].reverse().map(publicJob);
}

function rememberJob(job) {
  recentJobs.push(job);
  while (recentJobs.length > MAX_JOBS_HISTORY) recentJobs.shift();
}

// -- stream helpers ---------------------------------------------------------

function drainBody(stream, maxBytes = ERROR_BODY_LIMIT) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    };
    stream.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      chunks.push(chunk);
      if (size > maxBytes) {
        try { stream.destroy(); } catch { /* noop */ }
        finish();
      }
    });
    stream.on('end', finish);
    stream.on('error', finish);
    stream.on('close', finish);
  });
}

function errorDetailFromBody(buf) {
  const text = buf.toString('utf8').trim();
  if (!text) return '';
  try {
    const j = JSON.parse(text);
    return j.error || j.reason || j.message || text.slice(0, 300);
  } catch {
    return text.slice(0, 300);
  }
}

/** Track an active origin stream so client cancel can destroy it. */
function trackStream(job, signal, stream) {
  job.activeStreams.add(stream);
  const onAbort = () => { try { stream.destroy(); } catch { /* noop */ } };
  signal.addEventListener('abort', onAbort, { once: true });
  return () => {
    job.activeStreams.delete(stream);
    signal.removeEventListener('abort', onAbort);
  };
}

function isAbortLike(err, job, signal) {
  return job.cancelled || signal.aborted
    || err instanceof BatchCancelledError
    || err instanceof PoolAbortError
    || err?.name === 'AbortError'
    || err?.code === 'POOL_ACQUIRE_ABORTED';
}

// -- per-item pipeline ------------------------------------------------------

/**
 * Fetch one batch item through the pool (with the same one-shot 421 dedicated
 * retry as the single-pull route), spool to disk, verify length + SHA-256
 * against the origin-advertised values, and hand the verified staging file to
 * the tar emission chain. Always resolves (records outcome on the job record).
 */
async function processItem({ job, raw, index, stagingDir, signal, emitVerified }) {
  const rec = job.items[index];
  const t0 = performance.now();
  rec.startedAt = new Date().toISOString();

  const repo = normalizeRepo(raw.repo);
  const file = safeFileName(raw.file);
  rec.requestedRepo = typeof raw.repo === 'string' ? raw.repo : String(raw.repo ?? '');
  rec.requestedFile = typeof raw.file === 'string' ? raw.file : String(raw.file ?? '');
  rec.fault = typeof raw.fault === 'string' && /^[a-z0-9-]{1,20}$/i.test(raw.fault) ? raw.fault.toLowerCase() : null;
  const delayParsed = Number(raw.delayMs);
  rec.delayMs = Number.isFinite(delayParsed) && raw.delayMs !== undefined ? Math.max(0, Math.min(30000, delayParsed)) : null;

  const fail = (code, status, message, extra = {}) => {
    rec.status = 'failed';
    rec.errorCode = code;
    rec.errorStatus = status;
    rec.errorMessage = message;
    rec.fetchMs = Math.round(performance.now() - t0);
    Object.assign(rec, extra);
    job.failedCount += 1;
    log({ evt: 'batch-item-failed', batchId: job.batchId, index, repo: rec.repo || rec.requestedRepo, file: rec.file || rec.requestedFile, code, status, message });
  };

  const cancelRec = (reason = 'cancelled_by_client') => {
    rec.status = 'cancelled';
    rec.errorCode = 'BATCH_CANCELLED';
    rec.errorMessage = reason;
    rec.fetchMs = Math.round(performance.now() - t0);
  };

  if (!repo) {
    return fail('unknown_repo', 400, `unknown package repository: ${JSON.stringify(raw.repo)} (expected a/b/repo-a/repo-b or a repo domain)`);
  }
  rec.repo = repo.id;
  rec.repoDir = `repo-${repo.id}`;
  rec.repoDomain = repo.domain;

  if (!file) {
    return fail('invalid_file_name', 400, `file name rejected by flat-name validator: ${JSON.stringify(raw.file)}`);
  }
  rec.file = file;

  const meta = { handshakes: 0, connIds: [], statuses: [] };
  let outcome;
  try {
    outcome = await originAttempt({
      repo, file,
      faultMode: rec.fault,
      delayMs: rec.delayMs,
      attempt: 1, meta, signal,
    });

    // One-shot 421 recovery, identical policy to the single-pull route:
    // mark the original connection to avoid this domain, retry once on a
    // fresh SNI=target dedicated connection (no fault header on retry).
    if (outcome.status === 421) {
      pool.markAvoid(outcome.entry, repo.domain);
      const untrack421 = trackStream(job, signal, outcome.originReq);
      await drainBody(outcome.originReq);
      untrack421();
      if (signal.aborted) throw new BatchCancelledError();
      outcome = await originAttempt({
        repo, file,
        faultMode: null, // retry is a normal request
        delayMs: null,
        attempt: 2, meta, signal,
      });
    }
  } catch (err) {
    if (isAbortLike(err, job, signal)) {
      cancelRec();
      log({ evt: 'batch-item-cancelled', batchId: job.batchId, index, file, stage: 'fetch' });
      return;
    }
    return fail(err?.code || 'origin_fetch_error', err?.status || 502, err?.message || String(err));
  }

  rec.connIds = [...meta.connIds];
  rec.attempts = meta.connIds.length > 0 ? (outcome.status === 421 ? 2 : 1) : 1;
  const { originReq, status, respHeaders, entry } = outcome;
  rec.connId = entry.id;
  meta.statuses.push(status);

  const untrack = trackStream(job, signal, originReq);

  try {
    // Non-2xx: drain the (small) origin error body so the stream/slot closes
    // cleanly, then record the item failure. Missing files come back as 404.
    if (status < 200 || status >= 300) {
      const body = await drainBody(originReq);
      const detail = errorDetailFromBody(body);
      return fail(`origin_http_${status}`, status, detail || `origin responded with status ${status}`, {
        originStatuses: meta.statuses,
      });
    }

    // --- spool to disk with streaming length + SHA-256 accounting ----------
    const stagingPath = path.join(job.stagingDir, `${index}-${file}`);
    let bytes = 0;
    const hash = createHash('sha256');
    const counter = new Transform({
      transform(chunk, _encoding, cb) {
        bytes += chunk.length;
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    const writeStream = fs.createWriteStream(stagingPath);

    let pipelineError = null;
    try {
      await pipeline(originReq, counter, writeStream);
    } catch (err) {
      pipelineError = err;
    }

    if (job.cancelled || signal.aborted) {
      cancelRec();
      await fsp.rm(stagingPath, { force: true }).catch(() => { /* cleanup later */ });
      log({ evt: 'batch-item-cancelled', batchId: job.batchId, index, file, stage: 'spool' });
      return;
    }

    const computedSha = hash.digest('hex');
    const advertisedLength = Number(respHeaders['content-length']);
    const advertisedSha = String(respHeaders['x-origin-sha256'] || '').trim().toLowerCase();

    if (pipelineError) {
      return fail('origin_stream_interrupted', 502,
        `origin transfer broke before completion: ${pipelineError?.message || pipelineError}`,
        { bytesReceived: bytes, sha256: computedSha });
    }
    if (!Number.isFinite(advertisedLength) || advertisedLength <= 0) {
      return fail('origin_length_missing', 502, 'origin did not advertise a numeric content-length',
        { bytesReceived: bytes, sha256: computedSha });
    }
    if (bytes !== advertisedLength) {
      return fail('length_mismatch', 502,
        `length verification failed: received ${bytes} bytes but origin advertised ${advertisedLength}`,
        { bytesReceived: bytes, originLength: advertisedLength, sha256: computedSha, originSha256: advertisedSha || null });
    }
    if (!advertisedSha) {
      return fail('origin_sha256_missing', 502, 'origin did not provide x-origin-sha256',
        { bytesReceived: bytes, originLength: advertisedLength, sha256: computedSha });
    }
    if (advertisedSha !== computedSha) {
      return fail('sha256_mismatch', 422,
        `SHA-256 verification failed: computed ${computedSha} != origin-advertised ${advertisedSha}`,
        { bytesReceived: bytes, originLength: advertisedLength, sha256: computedSha, originSha256: advertisedSha });
    }

    // --- verified: hand the staged file to the serialized tar writer --------
    const tarPath = `${rec.repoDir}/${file}`;
    rec.status = 'ok';
    rec.tarPath = tarPath;
    rec.bytes = bytes;
    rec.originLength = advertisedLength;
    rec.sha256 = computedSha;
    rec.originSha256 = advertisedSha;
    rec.verified = true;
    rec.fetchMs = Math.round(performance.now() - t0);
    job.okCount += 1;
    log({
      evt: 'batch-item-ok', batchId: job.batchId, index, repo: rec.repo, file,
      tarPath, bytes, sha256: computedSha, connId: entry.id, attempts: rec.attempts, fetchMs: rec.fetchMs,
    });
    emitVerified({ tarName: tarPath, stagingPath, size: bytes });
  } finally {
    untrack();
  }
}

// -- HTTP handler -----------------------------------------------------------

export async function handleBatchPull(req, res) {
  const startedAt = Date.now();
  let body;
  try {
    body = await readJsonBody(req, MAX_BODY_BYTES);
  } catch (err) {
    log({ evt: 'batch-bad-request', error: err.message });
    if (!res.headersSent) return sendJson(res, 400, { ok: false, error: 'invalid_json_body', detail: err.message });
    try { res.destroy(err); } catch { /* noop */ }
    return;
  }

  const validation = validateBatchBody(body);
  if (!validation.ok) {
    log({ evt: 'batch-bad-request', code: validation.code, received: Array.isArray(body?.items) ? body.items.length : null });
    return sendJson(res, validation.status, {
      ok: false,
      error: validation.code,
      message: validation.message,
      ...(validation.details ? { details: validation.details } : {}),
    });
  }
  const rawItems = validation.items;

  const batchId = `batch-${Date.now().toString(36)}-${randomBytes(5).toString('hex')}`;
  const stagingDir = path.join(config.batchStagingDir, batchId);
  try {
    await fsp.mkdir(stagingDir, { recursive: true });
  } catch (err) {
    log({ evt: 'batch-staging-error', batchId, error: err.message });
    return sendJson(res, 500, { ok: false, error: 'staging_unavailable', detail: err.message });
  }

  const controller = new AbortController();
  const signal = controller.signal;
  const job = {
    batchId,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    total: rawItems.length,
    okCount: 0,
    failedCount: 0,
    cancelled: false,
    stagingDir,
    stagingCleaned: false,
    items: rawItems.map((raw, index) => ({ index, status: 'pending' })),
    activeStreams: new Set(),
  };
  rememberJob(job);

  log({ evt: 'batch-start', batchId, items: rawItems.length, stagingDir });

  // Headers go out immediately so the client can stream the tar and so a
  // cancel can be observed on the response stream.
  res.writeHead(200, {
    'content-type': 'application/x-tar; charset=binary',
    'content-disposition': `attachment; filename="${batchId}.tar"`,
    'x-batch-id': batchId,
    'x-batch-total': String(rawItems.length),
    'x-batch-manifest': MANIFEST_NAME,
    'cache-control': 'no-store',
  });

  // Client disconnect (curl cancelled, RST_STREAM, ...): withdraw pending
  // fetches and close every origin stream this batch is still reading.
  const onClientClose = () => {
    if (res.writableEnded) return; // normal completion path already ended
    if (job.cancelled) return;
    job.cancelled = true;
    try { controller.abort(); } catch { /* noop */ }
    for (const stream of [...job.activeStreams]) {
      try { stream.destroy(); } catch { /* noop */ }
    }
    log({ evt: 'batch-cancel', batchId, activeStreams: job.activeStreams.size });
  };
  res.on('close', onClientClose);
  req.on('close', onClientClose);

  const tar = new TarStreamWriter(res, signal);
  let tarChain = Promise.resolve();
  const tarWrites = [];
  const emitVerified = ({ tarName, stagingPath, size }) => {
    const writeP = tarChain.then(async () => {
      await tar.addFileFromPath(tarName, stagingPath, size);
      await fsp.rm(stagingPath, { force: true }).catch(() => { /* final rm handles it */ });
    });
    // The chain itself must never reject and block later entries; individual
    // promises are awaited via allSettled below.
    tarChain = writeP.catch(() => { /* recorded via tarWrites */ });
    tarWrites.push(writeP);
  };

  let handlerError = null;
  try {
    // Bounded worker pool so a batch never launches more than
    // BATCH_CONCURRENCY item pipelines at once; the pool itself still enforces
    // the global connection/stream caps for origin access.
    const workerCount = Math.max(1, Math.min(config.batchConcurrency, rawItems.length));
    let cursor = 0;
    const workers = Array.from({ length: workerCount }, async () => {
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= rawItems.length) break;
        if (job.cancelled || signal.aborted) {
          const rec = job.items[index];
          if (rec.status === 'pending') {
            rec.status = 'cancelled';
            rec.errorCode = 'BATCH_CANCELLED';
            rec.errorMessage = 'batch cancelled before the item started';
          }
          continue;
        }
        await processItem({ job, raw: rawItems[index], index, stagingDir, signal, emitVerified });
      }
    });
    await Promise.all(workers);
    await Promise.allSettled(tarWrites);

    if (job.cancelled || signal.aborted || res.destroyed) {
      log({ evt: 'batch-aborted-no-manifest', batchId });
      return;
    }

    // All item outcomes are in: write the tail manifest as the last entry.
    const manifest = {
      format: 'pkg-pull-batch-manifest/1',
      batchId,
      createdAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      total: job.total,
      okCount: job.okCount,
      failedCount: job.failedCount,
      cancelled: false,
      limits: { maxItems: config.batchMaxItems },
      tarLayout: '<repoDir>/<file> where repoDir is repo-a or repo-b (same file name in the two repos is kept in separate directories)',
      items: job.items.map((it) => ({
        index: it.index,
        status: it.status,
        repo: it.repo || null,
        repoDir: it.repoDir || null,
        repoDomain: it.repoDomain || null,
        requestedRepo: it.requestedRepo ?? null,
        file: it.file || it.requestedFile || null,
        fault: it.fault || null,
        tarPath: it.tarPath || null,
        bytes: it.bytes ?? null,
        bytesReceived: it.bytesReceived ?? null,
        originLength: it.originLength ?? null,
        sha256: it.sha256 || null,
        originSha256: it.originSha256 || null,
        verified: it.verified === true,
        connId: it.connId || null,
        connIds: it.connIds || [],
        attempts: it.attempts || 0,
        fetchMs: it.fetchMs ?? null,
        error: it.status === 'failed' || it.status === 'cancelled'
          ? { code: it.errorCode || 'unknown', status: it.errorStatus || null, message: it.errorMessage || null }
          : null,
      })),
    };
    const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    await tar.addBuffer(MANIFEST_NAME, manifestBuf);
    await tar.finish();
    res.end();
    job.finishedAt = new Date().toISOString();
    log({
      evt: 'batch-done', batchId, total: job.total, ok: job.okCount, failed: job.failedCount,
      durationMs: Date.now() - startedAt, tarBytesApprox: tar.out?.bytesWritten ?? null,
    });
  } catch (err) {
    handlerError = err;
    log({ evt: 'batch-handler-error', batchId, error: err?.stack || err?.message || String(err) });
    if (!res.headersSent) {
      return sendJson(res, 500, { ok: false, error: 'batch_internal', detail: err?.message || String(err) });
    }
    try { res.destroy(err); } catch { /* noop */ }
  } finally {
    res.removeListener('close', onClientClose);
    req.removeListener('close', onClientClose);
    // Always remove staging: success (per-file spool copies already consumed)
    // and cancellation alike.
    await fsp.rm(stagingDir, { recursive: true, force: true }).catch((err) => {
      log({ evt: 'batch-cleanup-error', batchId, error: err?.message || String(err) });
    });
    job.stagingCleaned = true;
    if (!job.finishedAt) job.finishedAt = new Date().toISOString();
    if (job.cancelled) {
      log({ evt: 'batch-cleanup', batchId, cancelled: true, stagingDir, removed: true });
    } else if (!handlerError) {
      log({ evt: 'batch-cleanup', batchId, cancelled: false, stagingDir, removed: true });
    }
  }
}
