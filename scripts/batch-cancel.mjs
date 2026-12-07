#!/usr/bin/env node
// Cancel trial for POST /api/v1/batch-pull.
//
// Sends the slow batch in scripts/batch-cancel-request.json (one fast item +
// one item whose origin response is delayed ~6s), waits until tar response
// headers (and optionally the first bytes) are in, then destroys the HTTP/2
// request — exactly what `curl` Ctrl-C / `--max-time` does. Then polls
// GET /api/v1/batch/jobs for the batch record and verifies the server marked
// it cancelled and removed its staging directory.
//
// Env: BASE_URL (default https://127.0.0.1:8080), CA_FILE,
//      BATCH_STAGING_DIR (if set, also check the per-batch dir is gone).
// Exits 0 when the cancellation path behaves as required.
import fs from 'node:fs';
import path from 'node:path';
import { connectClient, waitConnected, jsonRequest, waitForJob, HERE } from './batch-lib.mjs';

let failures = 0;
const check = (name, cond, detail = '') => {
  if (cond) {
    console.log(`  PASS: ${name}`);
  } else {
    failures += 1;
    console.log(`  FAIL: ${name}${detail ? `\n        ${String(detail).slice(0, 400)}` : ''}`);
  }
};

const reqBody = fs.readFileSync(path.join(HERE, 'batch-cancel-request.json'), 'utf8');
const parsed = JSON.parse(reqBody);
const body = JSON.stringify(parsed.items ? { items: parsed.items } : parsed);

const client = connectClient();
await waitConnected(client);

const result = await new Promise((resolve) => {
  const req = client.request({
    ':method': 'POST',
    ':path': '/api/v1/batch-pull',
    'content-type': 'application/json',
  });
  let headers = null;
  let firstChunkAt = null;
  const chunks = [];
  req.on('response', (h) => {
    headers = h;
    req.on('data', (c) => {
      if (firstChunkAt === null) firstChunkAt = Date.now();
      chunks.push(c);
    });
  });
  req.on('error', () => { /* expected after we destroy() */ });
  req.on('close', () => resolve({ headers, gotBytes: Buffer.concat(chunks).length, firstChunkAt }));
  req.end(body);

  // Give the server time to send tar headers and emit the fast verified item;
  // the slow item keeps the batch open for ~6s.
  setTimeout(() => {
    console.log(`[cancel] destroying client request after ${Date.now() - start}ms `
      + `(headers=${headers ? headers[':status'] : 'none'}, bytesSoFar=${Buffer.concat(chunks).length})`);
    try { req.destroy(); } catch { /* noop */ }
  }, Number(process.env.CANCEL_AFTER_MS || 1200));
  const start = Date.now();
});

const batchId = result.headers?.['x-batch-id'];
console.log(`[cancel] client stream closed; batchId=${batchId || '(missing)'}`);
check('server returned 200 + x-batch-id before cancel',
  Number(result.headers?.[':status']) === 200 && !!batchId,
  JSON.stringify(result.headers));
check('tar bytes were streaming before cancellation', result.gotBytes > 0, `gotBytes=${result.gotBytes}`);

// Wait for the server to run the cancel + staging-cleanup path to completion.
const job = await waitForJob(client, batchId, { timeoutMs: 10000 });
check('batch job record reached terminal cleaned state', !!job && job.stagingCleaned === true,
  `job=${job ? JSON.stringify({ cancelled: job.cancelled, finishedAt: job.finishedAt, cleaned: job.stagingCleaned }) : 'not found'}`);
if (job) {
  check('job marked cancelled', job.cancelled === true, JSON.stringify({ cancelled: job.cancelled, statuses: job.itemStatuses.map((i) => i.status) }));
  check('job finished with finishedAt', !!job.finishedAt);
  check('staging directory cleaned (registry flag)', job.stagingCleaned === true, `stagingCleaned=${job.stagingCleaned}`);
  const slowItem = job.itemStatuses.find((i) => i.fault === 'slow');
  check('slow in-flight item recorded as cancelled', slowItem?.status === 'cancelled',
    JSON.stringify(job.itemStatuses.map((i) => ({ file: i.file, fault: i.fault, status: i.status, code: i.errorCode }))));
  const fastItem = job.itemStatuses.find((i) => i.file === 'readme.txt');
  console.log(`[cancel] fast item outcome: ${fastItem?.status} tarPath=${fastItem?.tarPath || '-'}`);

  const stagingRoot = process.env.BATCH_STAGING_DIR;
  if (stagingRoot) {
    const batchDir = path.join(stagingRoot, batchId);
    check('per-batch staging directory removed from disk', !fs.existsSync(batchDir), batchDir);
    try {
      const leftovers = fs.readdirSync(stagingRoot).filter((n) => n.startsWith('batch-'));
      check('staging root has no leftover batch directories', leftovers.length === 0, `leftovers=${leftovers.join(',')}`);
    } catch (err) {
      check('staging root readable', false, err.message);
    }
  } else {
    console.log('[cancel] BATCH_STAGING_DIR not set; filesystem cleanup check skipped (registry flag still asserted)');
  }
}

// Pool must be usable immediately after the cancelled streams were closed.
const after = await jsonRequest(client, 'GET', '/api/v1/pull/a/readme.txt?format=json');
check('pool still serves a normal pull after cancel', after.status === 200 && after.json?.sha256,
  `status=${after.status} ${after.body?.toString?.().slice(0, 200) || ''}`);

client.close();
await new Promise((r) => setTimeout(r, 150));

console.log(`\n[cancel] RESULT: ${failures === 0 ? 'CANCEL PATH OK' : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
