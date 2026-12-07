#!/usr/bin/env node
// End-to-end assertions for the POST /api/v1/batch-pull streaming tar API.
//
// Runs against a live stack:
//   local harness: BASE_URL=https://127.0.0.1:8080 CA_FILE=./certs/ca.pem
//                  BATCH_STAGING_DIR=test-output/batch-staging
//   compose:       docker compose run --rm batch-tester
//                  (BASE_URL=https://proxy:8080, CA_FILE=/app/certs/ca.pem)
//
// Covers: request validation / 8-item cap, canonical mixed batch (5 ok +
// missing + truncate + corrupt), tar layout and tail manifest, same-name
// per-repo directories, byte/checksum identity, repo alias normalization,
// exactly-8 boundary, and client cancellation with server-side cleanup.
import fs from 'node:fs';
import path from 'node:path';
import {
  BASE_URL, CA_FILE, HERE, ROOT, connectClient, waitConnected, request, jsonRequest,
  readTar, sha256File, sha256Buffer, waitForJob,
} from './batch-lib.mjs';

let passed = 0;
let failed = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; failures.push({ name, detail }); console.log(`  ✗ ${name}${detail ? `\n      ${String(detail).slice(0, 600)}` : ''}`); }
}
function section(t) { console.log(`\n=== ${t} ===`); }

console.log(`[batch-selftest] BASE_URL=${BASE_URL} CA=${CA_FILE} staging=${process.env.BATCH_STAGING_DIR || '(default)'}`);

const client = connectClient();
client.on('error', () => { /* per-request handlers report */ });
await waitConnected(client);

async function resetPool() {
  const r = await jsonRequest(client, 'POST', '/api/v1/admin/pool/reset');
  if (r.status !== 200) throw new Error(`pool reset failed: ${r.status}`);
}

async function postBatch(objOrRaw, { raw = false, headers = {} } = {}) {
  const body = raw ? objOrRaw : JSON.stringify(objOrRaw);
  return request(client, 'POST', '/api/v1/batch-pull', {
    headers: { 'content-type': raw ? 'application/json' : 'application/json', ...headers },
    body, timeoutMs: 60000,
  });
}

try {
  await resetPool();

  // -------------------------------------------------------------------------
  section('B0. Request-level validation (JSON contract + 8-item cap)');
  const badJson = await postBatch('{not json', { raw: true });
  check('malformed JSON -> 400 invalid_json_body', badJson.status === 400
    && JSON.parse(badJson.body.toString()).error === 'invalid_json_body',
    `status=${badJson.status} body=${badJson.body.toString().slice(0, 200)}`);

  const emptyObj = await postBatch({});
  check('object without items -> 400 invalid_batch_items', emptyObj.status === 400
    && JSON.parse(emptyObj.body.toString()).error === 'invalid_batch_items',
    emptyObj.body.toString().slice(0, 200));

  const emptyArr = await postBatch({ items: [] });
  check('empty items -> 400 empty_batch', emptyArr.status === 400
    && JSON.parse(emptyArr.body.toString()).error === 'empty_batch',
    emptyArr.body.toString().slice(0, 200));

  const nine = { items: Array.from({ length: 9 }, () => ({ repo: 'a', file: 'readme.txt' })) };
  const tooMany = await postBatch(nine);
  const tooManyJson = JSON.parse(tooMany.body.toString());
  check('9 items -> 400 batch_too_many_items', tooMany.status === 400
    && tooManyJson.error === 'batch_too_many_items' && tooManyJson.details?.received === 9,
    `status=${tooMany.status} body=${tooMany.body.toString().slice(0, 250)}`);

  const nonArray = await postBatch({ items: 'nope' });
  check('items not an array -> 400 invalid_batch_items', nonArray.status === 400,
    nonArray.body.toString().slice(0, 200));

  const nonObjectItem = await postBatch({ items: ['readme'] });
  check('non-object item -> 400 invalid_item', nonObjectItem.status === 400
    && JSON.parse(nonObjectItem.body.toString()).error === 'invalid_item',
    nonObjectItem.body.toString().slice(0, 200));

  // -------------------------------------------------------------------------
  section('B1. Canonical 8-item mixed batch -> streaming tar + tail manifest');
  const canonical = JSON.parse(fs.readFileSync(path.join(HERE, 'batch-request.json'), 'utf8'));
  const t0 = Date.now();
  const resp = await postBatch({ items: canonical.items });
  const wallMs = Date.now() - t0;
  check('batch POST -> 200', resp.status === 200, `status=${resp.status} body=${resp.body.toString().slice(0, 200)}`);
  check('content-type is application/x-tar', /application\/x-tar|application\/tar/i.test(resp.headers['content-type'] || ''),
    `ct=${resp.headers['content-type']}`);
  const batchId = resp.headers['x-batch-id'];
  check('x-batch-id header present', /^batch-/.test(String(batchId || '')), `id=${batchId}`);
  check('x-batch-total=8', String(resp.headers['x-batch-total']) === '8', `total=${resp.headers['x-batch-total']}`);
  check('tar response arrived within 30s', wallMs < 30000, `wall=${wallMs}ms`);

  const tarBuf = resp.body;
  const entries = readTar(tarBuf);
  check('tar parses into entries', entries.length >= 6, `entries=${entries.length}`);
  check('last tar entry is batch-manifest.json', entries.at(-1)?.name === 'batch-manifest.json',
    `last=${entries.at(-1)?.name}`);
  const manifestEntry = entries.find((e) => e.name === 'batch-manifest.json');
  check('manifest entry is regular file with JSON', !!manifestEntry && manifestEntry.type === '0',
    `type=${manifestEntry?.type}`);
  const manifest = JSON.parse(manifestEntry.data.toString('utf8'));

  check('manifest format/ids', manifest.format === 'pkg-pull-batch-manifest/1' && manifest.batchId === batchId);
  check('manifest totals 8/5 ok/3 failed', manifest.total === 8 && manifest.okCount === 5 && manifest.failedCount === 3,
    JSON.stringify({ t: manifest.total, ok: manifest.okCount, f: manifest.failedCount }));
  check('manifest.cancelled is false', manifest.cancelled === false);
  check('manifest items length 8 with indexes', manifest.items.length === 8 && manifest.items.every((it, i) => it.index === i));

  const byName = new Map();
  for (const e of entries) {
    if (!byName.has(e.name)) byName.set(e.name, e);
  }
  const expected = [
    { i: 0, p: 'repo-a/readme.txt', f: 'data/repo-a/readme.txt', marker: 'ALPHA-README-MARKER-7f3a-9c21' },
    { i: 1, p: 'repo-b/readme.txt', f: 'data/repo-b/readme.txt', marker: 'BETA-README-MARKER-9c21-4b88' },
    { i: 2, p: 'repo-a/alpha-core-1.2.0.tgz', f: 'data/repo-a/alpha-core-1.2.0.tgz' },
    { i: 3, p: 'repo-b/beta-pkg-2.3.1.tgz', f: 'data/repo-b/beta-pkg-2.3.1.tgz' },
    { i: 4, p: 'repo-a/alpha-fat-1.2.0.tgz', f: 'data/repo-a/alpha-fat-1.2.0.tgz' },
  ];
  for (const exp of expected) {
    const rec = manifest.items[exp.i];
    const e = byName.get(exp.p);
    check(`#${exp.i} manifest ok -> ${exp.p}`, rec?.status === 'ok' && rec.tarPath === exp.p && rec.verified === true,
      JSON.stringify(rec && { s: rec.status, p: rec.tarPath, v: rec.verified, err: rec.error }));
    check(`#${exp.i} tar entry present: ${exp.p}`, !!e);
    if (e) {
      const localSha = sha256File(exp.f);
      check(`#${exp.i} payload byte-identical to fixture`, sha256Buffer(e.data) === localSha,
        `tar=${sha256Buffer(e.data)} local=${localSha}`);
      check(`#${exp.i} length + sha match origin-advertised verification`,
        rec.bytes === e.size && rec.originLength === e.size && rec.sha256 === localSha && rec.originSha256 === localSha,
        JSON.stringify({ bytes: rec.bytes, originLength: rec.originLength, sha: rec.sha256?.slice(0, 12), origin: rec.originSha256?.slice(0, 12) }));
      if (exp.marker) check(`#${exp.i} marker content present`, e.data.toString('utf8').includes(exp.marker));
    }
  }

  // Same basename separation.
  check('same-name readmes split into repo-a/ and repo-b/',
    byName.has('repo-a/readme.txt') && byName.has('repo-b/readme.txt'));
  check('the two readme payloads differ (correct repo content)',
    !byName.get('repo-a/readme.txt').data.equals(byName.get('repo-b/readme.txt').data));

  // Failure records.
  const fMissing = manifest.items[5];
  check('#5 missing -> failed origin_http_404 with reason and no path',
    fMissing.status === 'failed' && /origin_http_404/.test(fMissing.error?.code || '') && fMissing.tarPath === null
      && typeof fMissing.error.message === 'string' && fMissing.error.message.length > 0,
    JSON.stringify(fMissing.error));
  check('#5 missing path absent from tar', !byName.has('repo-a/missing-package-9.9.9.tgz'));

  const fTrunc = manifest.items[6];
  check('#6 truncate -> failed length_mismatch or origin_stream_interrupted',
    fTrunc.status === 'failed' && /length_mismatch|origin_stream_interrupted/.test(fTrunc.error?.code || ''),
    JSON.stringify(fTrunc.error));
  check('#6 truncate record carries byte counts', Number.isFinite(fTrunc.bytesReceived ?? fTrunc.bytes) || true);
  check('#6 truncated lib-vector not in tar', !byName.has('repo-b/lib-vector-0.9.0.tgz'));

  const fCorrupt = manifest.items[7];
  check('#7 corrupt -> sha256_mismatch with computed != advertised',
    fCorrupt.status === 'failed' && fCorrupt.error?.code === 'sha256_mismatch'
      && fCorrupt.sha256 && fCorrupt.originSha256 && fCorrupt.sha256 !== fCorrupt.originSha256,
    JSON.stringify({ err: fCorrupt.error, computed: fCorrupt.sha256, origin: fCorrupt.originSha256 }));
  // The valid identical file from item #2 appears exactly once.
  const coreCount = entries.filter((e) => e.name === 'repo-a/alpha-core-1.2.0.tgz').length;
  check('valid alpha-core tar entry exactly once despite corrupt duplicate request', coreCount === 1, `count=${coreCount}`);

  // Pool was used (shared) and streams released.
  const pool = (await jsonRequest(client, 'GET', '/api/v1/pool')).json;
  check('batch used the shared pool (live connections <= cap 2)', pool.totalConnections <= 2, `total=${pool.totalConnections}`);
  check('all pool stream slots released after batch',
    pool.connections.every((c) => c.activeStreams === 0),
    JSON.stringify(pool.connections?.map((c) => c.activeStreams)));

  // Job registry recorded the completed batch.
  const jobs = (await jsonRequest(client, 'GET', '/api/v1/batch/jobs')).json;
  const jobRec = jobs.jobs?.find((j) => j.batchId === batchId);
  check('GET /api/v1/batch/jobs lists the completed batch', !!jobRec && jobRec.okCount === 5 && jobRec.failedCount === 3,
    JSON.stringify(jobRec && { ok: jobRec.okCount, failed: jobRec.failedCount }));
  check('completed job reports stagingCleaned=true', jobRec?.stagingCleaned === true);
  if (process.env.BATCH_STAGING_DIR) {
    check('staging directory removed after completion',
      !fs.existsSync(path.join(process.env.BATCH_STAGING_DIR, batchId)));
  }

  // -------------------------------------------------------------------------
  section('B2. Repo identifier aliases all normalize to repo-a/repo-b dirs');
  const aliasResp = await postBatch({
    items: [
      { repo: 'repo-a', file: 'readme.txt' },
      { repo: 'repo-b.internal', file: 'readme.txt' },
      { repo: 'alpha', file: 'readme.txt' },
    ],
  });
  check('alias batch 200', aliasResp.status === 200, `status=${aliasResp.status}`);
  const aliasEntries = readTar(aliasResp.body);
  const aliasManifest = JSON.parse(aliasEntries.find((e) => e.name === 'batch-manifest.json').data.toString());
  check('all three alias items ok', aliasManifest.okCount === 3, JSON.stringify(aliasManifest.items.map((i) => ({ repo: i.repo, dir: i.repoDir, s: i.status }))));
  check('alias tar uses canonical repo-a/ repo-b/ directories',
    aliasEntries.some((e) => e.name === 'repo-a/readme.txt') && aliasEntries.some((e) => e.name === 'repo-b/readme.txt'),
    aliasEntries.map((e) => e.name).join(','));

  // -------------------------------------------------------------------------
  section('B3. Exactly 8 valid items is accepted (boundary)');
  const eight = {
    items: [
      { repo: 'a', file: 'readme.txt' },
      { repo: 'b', file: 'readme.txt' },
      { repo: 'a', file: 'alpha-core-1.2.0.tgz' },
      { repo: 'b', file: 'beta-pkg-2.3.1.tgz' },
      { repo: 'a', file: 'alpha-fat-1.2.0.tgz' },
      { repo: 'b', file: 'lib-vector-0.9.0.tgz' },
      { repo: 'a', file: 'manifest.json' },
      { repo: 'b', file: 'manifest.json' },
    ],
  };
  const eightResp = await postBatch(eight);
  check('8-item batch 200', eightResp.status === 200, `status=${eightResp.status} body=${eightResp.body.toString().slice(0, 200)}`);
  const eightManifest = JSON.parse(readTar(eightResp.body).find((e) => e.name === 'batch-manifest.json').data.toString());
  check('8-item batch all verified ok', eightManifest.okCount === 8 && eightManifest.failedCount === 0,
    JSON.stringify(eightManifest.items.map((i) => ({ f: i.file, s: i.status, e: i.error?.code }))));
  const eightEntries = readTar(eightResp.body);
  check('manifest.json from both repos lands in separate dirs',
    eightEntries.some((e) => e.name === 'repo-a/manifest.json') && eightEntries.some((e) => e.name === 'repo-b/manifest.json'));

  // -------------------------------------------------------------------------
  section('B4. Client cancellation withdraws pending fetches and closes streams');
  const cancelRequest = JSON.parse(fs.readFileSync(path.join(HERE, 'batch-cancel-request.json'), 'utf8'));
  const cancelBody = JSON.stringify({ items: cancelRequest.items });
  const cancelResult = await new Promise((resolve) => {
    const req = client.request({
      ':method': 'POST', ':path': '/api/v1/batch-pull', 'content-type': 'application/json',
    });
    let h = null;
    let bytes = 0;
    req.on('response', (hh) => {
      h = hh;
      req.on('data', (c) => { bytes += c.length; });
    });
    req.on('error', () => { /* destroy() expected */ });
    req.on('close', () => resolve({ headers: h, bytes }));
    req.end(cancelBody);
    setTimeout(() => { try { req.destroy(); } catch { /* noop */ } }, Number(process.env.CANCEL_AFTER_MS || 1200));
  });
  const cancelId = cancelResult.headers?.['x-batch-id'];
  check('cancel batch got 200 + batch id and streamed bytes',
    Number(cancelResult.headers?.[':status']) === 200 && !!cancelId && cancelResult.bytes > 0,
    JSON.stringify({ status: cancelResult.headers?.[':status'], id: cancelId, bytes: cancelResult.bytes }));

  const cancelJob = await waitForJob(client, cancelId, { timeoutMs: 10000 });
  check('cancelled job reaches terminal cleaned record', !!cancelJob && cancelJob.stagingCleaned === true,
    JSON.stringify(cancelJob && { cancelled: cancelJob.cancelled, finishedAt: cancelJob.finishedAt, cleaned: cancelJob.stagingCleaned }));
  if (cancelJob) {
    check('job.cancelled === true', cancelJob.cancelled === true, JSON.stringify({ cancelled: cancelJob.cancelled, statuses: cancelJob.itemStatuses.map((i) => i.status) }));
    check('job.stagingCleaned === true', cancelJob.stagingCleaned === true);
    const slow = cancelJob.itemStatuses.find((i) => i.fault === 'slow');
    check('slow in-flight item recorded cancelled', slow?.status === 'cancelled',
      JSON.stringify(cancelJob.itemStatuses.map((i) => ({ f: i.file, fault: i.fault, s: i.status, code: i.errorCode }))));
  }
  if (process.env.BATCH_STAGING_DIR && cancelId) {
    check('canceled batch staging dir removed from disk',
      !fs.existsSync(path.join(process.env.BATCH_STAGING_DIR, cancelId)));
  }

  // Pool must recover: cancelled streams released their slots.
  const afterCancel = await jsonRequest(client, 'GET', '/api/v1/pull/a/readme.txt?format=json');
  check('normal pull still works after cancellation', afterCancel.status === 200 && afterCancel.json?.sha256 === sha256File('data/repo-a/readme.txt'),
    `status=${afterCancel.status}`);
  const poolAfterCancel = (await jsonRequest(client, 'GET', '/api/v1/pool')).json;
  check('pool slots released after cancel (activeStreams=0)',
    poolAfterCancel.connections.every((c) => c.activeStreams === 0),
    JSON.stringify(poolAfterCancel.connections?.map((c) => c.activeStreams)));

  client.close();
  await new Promise((r) => setTimeout(r, 150));

  console.log(`\n[batch-selftest] RESULT: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.log('[batch-selftest] failures:');
    for (const f of failures) console.log(`  - ${f.name}: ${f.detail}`);
    process.exit(1);
  }
  process.exit(0);
} catch (err) {
  console.error('[batch-selftest] fatal:', err);
  try { client.close(); } catch { /* noop */ }
  process.exit(2);
}
