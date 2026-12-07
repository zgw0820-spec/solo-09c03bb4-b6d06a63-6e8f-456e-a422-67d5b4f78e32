#!/usr/bin/env node
// End-to-end self-test for the pkg-pull HTTP/2 proxy.
//
// Runs against a live stack:
//   host/local:  BASE_URL=https://127.0.0.1:8080 CA_FILE=./certs/ca.pem node scripts/selftest.mjs
//   compose:     docker compose run --rm tester   (BASE_URL=https://proxy:8080)
//
// Exits non-zero if any assertion fails.
import http2 from 'node:http2';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  certCoversHost,
  hostnameMatches,
  ipAddressMatches,
  normalizeIp,
} from '../src/config.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BASE_URL = process.env.BASE_URL || 'https://127.0.0.1:8080';
const CA_FILE = process.env.CA_FILE || path.join(ROOT, 'certs', 'ca.pem');
const EXPECT_DELAY_MS = Number(process.env.EXPECT_BUSY_DELAY_MS || 250);

let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, detail = '') {
  if (cond) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push({ name, detail });
    console.log(`  ✗ ${name}${detail ? `\n      ${String(detail).slice(0, 500)}` : ''}`);
  }
}

function section(title) {
  console.log(`\n=== ${title} ===`);
}

const ca = fs.existsSync(CA_FILE) ? fs.readFileSync(CA_FILE) : undefined;
if (!ca) console.warn(`[selftest] CA file ${CA_FILE} not found; TLS verification disabled`);

const client = http2.connect(BASE_URL, ca ? { ca } : { rejectUnauthorized: false });
client.on('error', (err) => {
  console.error('[selftest] http2 client error', err);
  process.exit(2);
});
await new Promise((resolve, reject) => {
  client.once('connect', resolve);
  client.once('error', reject);
});

function call(method, p, { headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = client.request({ ':method': method, ':path': p, ...headers });
    const chunks = [];
    req.on('response', (h) => {
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => resolve({ status: Number(h[':status']), headers: h, body: Buffer.concat(chunks) }));
      req.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

async function json(method, p, opts) {
  const r = await call(method, p, opts);
  let parsed = null;
  try { parsed = JSON.parse(r.body.toString('utf8')); } catch { /* non-json */ }
  return { ...r, json: parsed };
}

const sha256File = (rel) => crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, rel))).digest('hex');

async function waitHealthy(timeoutMs = 40000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const r = await json('GET', '/healthz');
      if (r.status === 200 && r.json?.ok) return;
    } catch { /* retry */ }
    if (Date.now() > deadline) throw new Error(`proxy at ${BASE_URL} never became healthy`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function resetPool() {
  const r = await json('POST', '/api/v1/admin/pool/reset');
  if (r.status !== 200) throw new Error(`pool reset failed: ${r.status} ${r.body.toString().slice(0, 200)}`);
  return r.json.pool;
}

try {
  await waitHealthy();
  console.log(`[selftest] connected to ${BASE_URL}`);

  // -------------------------------------------------------------------------
  section('0. Pure eligibility helpers (DNS normalization + TLS SAN matching)');
  check('hostname exact match', hostnameMatches('repo-a.internal', 'repo-a.internal') === true);
  check('wildcard matches sibling', hostnameMatches('*.internal', 'repo-b.internal') === true);
  check('wildcard rejects unrelated suffix', hostnameMatches('*.internal', 'evil.com') === false);
  check('cert SAN covers repo-b when both domains present',
    certCoversHost(['DNS:repo-a.internal', 'DNS:repo-b.internal'], 'repo-b.internal') === true);
  check('cert SAN does not cover absent domain',
    certCoversHost(['DNS:repo-a.internal'], 'repo-b.internal') === false);
  check('IPv4-mapped IPv6 normalizes to IPv4',
    normalizeIp('::ffff:172.18.0.5') === '172.18.0.5');
  check('remote address matches resolved addresses',
    ipAddressMatches('::ffff:172.18.0.5', [{ address: '172.18.0.5', family: 4 }]) === true);
  check('remote address mismatch detected',
    ipAddressMatches('10.0.0.9', [{ address: '172.18.0.5' }]) === false);

  // -------------------------------------------------------------------------
  section('1. Health and API index');
  const health = await json('GET', '/healthz');
  check('GET /healthz 200', health.status === 200, `status=${health.status}`);
  check('health reports pool policy cap=2', health.json?.policy?.maxConnections === 2,
    JSON.stringify(health.json?.policy));
  const index = await json('GET', '/api/v1');
  check('API index lists endpoints', index.status === 200 && Array.isArray(index.json?.endpoints) && index.json.endpoints.length >= 5);

  // -------------------------------------------------------------------------
  section('2. Cross-domain reuse (DNS + cert SAN gates, same connection id)');
  await resetPool();
  const shaA = sha256File('data/repo-a/readme.txt');
  const shaB = sha256File('data/repo-b/readme.txt');

  const a = await json('GET', '/api/v1/pull/a/readme.txt?format=json');
  check('repo-a pull returns 200', a.status === 200, a.body.toString().slice(0, 300));
  check('repo-a first pull performs 1 handshake', a.json?.handshakes === 1, `handshakes=${a.json?.handshakes}`);
  check('repo-a reports a connection id (C1)', /^C\d+$/.test(a.json?.connId || ''), `connId=${a.json?.connId}`);
  check('repo-a fetchMs is a non-negative number', Number.isFinite(a.json?.fetchMs) && a.json.fetchMs >= 0, `fetchMs=${a.json?.fetchMs}`);
  check('repo-a body sha256 matches fixture', a.json?.sha256 === shaA, `got ${a.json?.sha256} want ${shaA}`);
  const c1Id = a.json.connId;

  const b = await json('GET', '/api/v1/pull/b/readme.txt?format=json');
  check('repo-b cross-domain pull returns 200', b.status === 200, b.body.toString().slice(0, 300));
  check('repo-b reuses the SAME connection id as repo-a', b.json?.connId === c1Id,
    `a=${c1Id} b=${b.json?.connId} connIds=${JSON.stringify(b.json?.connIds)}`);
  check('cross-domain reuse performs 0 new handshakes', b.json?.handshakes === 0, `handshakes=${b.json?.handshakes}`);
  check('cross-domain request was a single attempt', b.json?.attempts === 1 && b.json?.retried === false);
  check('repo-b body sha256 matches fixture', b.json?.sha256 === shaB);

  const poolAfterReuse = (await json('GET', '/api/v1/pool')).json;
  const c1 = poolAfterReuse.connections.find((c) => c.id === c1Id);
  check('pool shows exactly one live connection', poolAfterReuse.totalConnections === 1,
    `total=${poolAfterReuse.totalConnections}`);
  check('C1 is ready with remoteAddress', !!c1?.remoteAddress, JSON.stringify(c1));
  check('C1 validated cert SAN covers repo-a', certCoversHost(c1?.certNames, 'repo-a.internal'),
    `certNames=${JSON.stringify(c1?.certNames)}`);
  check('C1 validated cert SAN covers repo-b (cross-domain gate)', certCoversHost(c1?.certNames, 'repo-b.internal'),
    `certNames=${JSON.stringify(c1?.certNames)}`);
  check('C1 socket TLS was authorized', c1?.certAuthorized === true);
  const resA = poolAfterReuse.resolution?.a?.addresses || [];
  const resB = poolAfterReuse.resolution?.b?.addresses || [];
  check('pool resolution view resolves repo-a to C1 remote address',
    ipAddressMatches(c1?.remoteAddress, resA), `remote=${c1?.remoteAddress} resolution=${JSON.stringify(resA)}`);
  check('pool resolution view resolves repo-b to C1 remote address',
    ipAddressMatches(c1?.remoteAddress, resB), `remote=${c1?.remoteAddress} resolution=${JSON.stringify(resB)}`);
  check('pool stats count one cross-domain reuse', poolAfterReuse.stats?.crossDomainReuses >= 1,
    JSON.stringify(poolAfterReuse.stats));

  // -------------------------------------------------------------------------
  section('3. Connection busy: 4 concurrent pulls, stream cap 1/conn, global cap 2');
  await resetPool();
  const maxSampled = { n: 0 };
  const sampler = setInterval(async () => {
    try {
      const s = await json('GET', '/api/v1/pool');
      if (s.json?.totalConnections > maxSampled.n) maxSampled.n = s.json.totalConnections;
    } catch { /* sampling is best-effort */ }
  }, 20);

  const burstStart = Date.now();
  const burst = await Promise.all(
    [1, 2, 3, 4].map((i) => json('GET', `/api/v1/pull/a/alpha-fat-1.2.0.tgz?format=json&i=${i}`)),
  );
  const burstWallMs = Date.now() - burstStart;
  clearInterval(sampler);
  // Give the sampler one last tick chance is unnecessary; interval cleared.

  const burstOk = burst.every((r) => r.status === 200 && r.json?.ok);
  check('all 4 concurrent pulls succeed', burstOk, burst.map((r) => r.status).join(','));
  const burstConnIds = new Set(burst.map((r) => r.json?.connId));
  check('burst uses at most 2 connection ids (cap)', burstConnIds.size <= 2,
    `distinct=${[...burstConnIds].join(',')}`);
  check('burst actually opens 2 connections under load', burstConnIds.size === 2,
    `distinct=${[...burstConnIds].join(',')}`);
  const handshakeSum = burst.reduce((acc, r) => acc + (r.json?.handshakes || 0), 0);
  check('total handshakes across the 4 requests == 2 (connecting+established cap)',
    handshakeSum === 2, `sum=${handshakeSum}, per-request=${burst.map((r) => r.json?.handshakes).join(',')}`);
  const handshakeOnes = burst.filter((r) => r.json?.handshakes === 1).length;
  check('exactly two requests each pay one handshake', handshakeOnes === 2, `count=${handshakeOnes}`);
  check('pool sampler never observed more than 2 live connections', maxSampled.n <= 2,
    `maxSampled=${maxSampled.n}`);
  const maxFetch = Math.max(...burst.map((r) => r.json?.fetchMs || 0));
  check(`queued/busy requests observe fetch time >= injected delay (${EXPECT_DELAY_MS}ms)`,
    maxFetch >= EXPECT_DELAY_MS - 60, `maxFetchMs=${maxFetch}`);
  check('burst wall time reflects serialized stream slots (>= ~1.5x delay)',
    burstWallMs >= EXPECT_DELAY_MS * 1.5 - 80, `wall=${burstWallMs}ms delay=${EXPECT_DELAY_MS}`);
  const fatSha = sha256File('data/repo-a/alpha-fat-1.2.0.tgz');
  check('all burst bodies match the fixture checksum', burst.every((r) => r.json?.sha256 === fatSha));
  const poolBusy = (await json('GET', '/api/v1/pool')).json;
  check('pool ends with 2 ready connections each capacity 1',
    poolBusy.totalConnections === 2 && poolBusy.connections.every((c) => c.capacity === 1 && c.state === 'ready'),
    JSON.stringify(poolBusy.connections?.map((c) => ({ id: c.id, cap: c.capacity, state: c.state }))));
  check('all stream slots released after burst (activeStreams=0)',
    poolBusy.connections.every((c) => c.activeStreams === 0),
    JSON.stringify(poolBusy.connections?.map((c) => c.activeStreams)));

  // -------------------------------------------------------------------------
  section('4. 421 on cross-domain reuse -> dedicated SNI retry once + avoidance');
  await resetPool();
  const a1 = await json('GET', '/api/v1/pull/a/readme.txt?format=json');
  check('setup: repo-a pull on C1 with 1 handshake', a1.status === 200 && a1.json?.handshakes === 1,
    JSON.stringify({ conn: a1.json?.connId, hs: a1.json?.handshakes }));
  const c1Before421 = a1.json.connId;

  const f421 = await json('GET', '/api/v1/pull/b/readme.txt?format=json&fault=421');
  check('421 scenario: proxy still returns 200 after internal retry', f421.status === 200 && f421.json?.ok === true,
    f421.body.toString().slice(0, 400));
  check('421 scenario: exactly 2 attempts', f421.json?.attempts === 2 && f421.json?.retried === true,
    `attempts=${f421.json?.attempts}`);
  check('421 scenario: origin status trace is [421, 200]',
    JSON.stringify(f421.json?.originStatuses) === JSON.stringify([421, 200]),
    JSON.stringify(f421.json?.originStatuses));
  check('421 scenario: two distinct connections used',
    Array.isArray(f421.json?.connIds) && f421.json.connIds.length === 2
      && f421.json.connIds[0] === c1Before421
      && f421.json.connIds[1] !== c1Before421,
    JSON.stringify(f421.json?.connIds));
  const c2 = f421.json.connId;
  check('421 scenario: final response served by the new dedicated connection', f421.json?.connId === c2);
  check('421 scenario: this pull performs exactly 1 handshake (the dedicated retry)',
    f421.json?.handshakes === 1, `handshakes=${f421.json?.handshakes}`);
  check('421 scenario: retried body is the real repo-b file', f421.json?.sha256 === shaB);
  check('421 trace explains avoidance + dedicated SNI retry',
    /avoid/i.test(JSON.stringify(f421.json?.trace)) && /SNI=repo-b\.internal/.test(JSON.stringify(f421.json?.trace)),
    JSON.stringify(f421.json?.trace));

  const pool421 = (await json('GET', '/api/v1/pool')).json;
  const c1After = pool421.connections.find((c) => c.id === c1Before421);
  const c2After = pool421.connections.find((c) => c.id === c2);
  check('original connection C1 still alive', !!c1After && c1After.state === 'ready', JSON.stringify(c1After));
  check('C1 now avoids repo-b.internal', c1After?.avoidedDomains?.includes('repo-b.internal') === true,
    JSON.stringify(c1After?.avoidedDomains));
  check('C1 still has SNI repo-a.internal (other domain unaffected)', c1After?.servername === 'repo-a.internal');
  check('dedicated C2 uses SNI repo-b.internal', c2After?.servername === 'repo-b.internal', JSON.stringify(c2After));
  check('C2 cert also covers both domains',
    certCoversHost(c2After?.certNames, 'repo-a.internal') && certCoversHost(c2After?.certNames, 'repo-b.internal'));
  check('pool stats recorded one avoid mark and one dedicated retry',
    pool421.stats?.avoidedMarks >= 1 && pool421.stats?.dedicatedRetries >= 1,
    JSON.stringify(pool421.stats));

  const bAgain = await json('GET', '/api/v1/pull/b/readme.txt?format=json');
  check('subsequent repo-b pull uses dedicated C2 (no 421, no new handshake)',
    bAgain.json?.connId === c2 && bAgain.json?.handshakes === 0 && bAgain.json?.attempts === 1,
    JSON.stringify({ conn: bAgain.json?.connId, hs: bAgain.json?.handshakes, attempts: bAgain.json?.attempts }));
  const aAgain = await json('GET', '/api/v1/pull/a/readme.txt?format=json');
  check('repo-a still served by original C1 (avoid is per-domain)',
    aAgain.json?.connId === c1Before421 && aAgain.json?.handshakes === 0,
    JSON.stringify({ conn: aAgain.json?.connId, hs: aAgain.json?.handshakes }));
  const poolFinal = (await json('GET', '/api/v1/pool')).json;
  check('after 421 flow pool holds exactly 2 connections (cap)', poolFinal.totalConnections === 2,
    `total=${poolFinal.totalConnections}`);

  // -------------------------------------------------------------------------
  section('5. Raw streaming response carries the required metadata headers');
  await resetPool();
  const raw = await call('GET', '/api/v1/pull/a/readme.txt');
  check('raw pull status 200', raw.status === 200, `status=${raw.status}`);
  check('raw body byte-identical to fixture', crypto.createHash('sha256').update(raw.body).digest('hex') === shaA);
  check('header x-proxy-conn-id present', !!raw.headers['x-proxy-conn-id'], JSON.stringify(raw.headers));
  check('header x-proxy-handshakes = 1 on first pull', String(raw.headers['x-proxy-handshakes']) === '1',
    `hs=${raw.headers['x-proxy-handshakes']}`);
  check('header x-proxy-fetch-ms is numeric', /^\d+$/.test(String(raw.headers['x-proxy-fetch-ms'] || '')),
    `ms=${raw.headers['x-proxy-fetch-ms']}`);
  check('header x-proxy-conn-ids lists used connections', String(raw.headers['x-proxy-conn-ids'] || '').includes('C1'));

  // -------------------------------------------------------------------------
  section('6. Error handling and input validation');
  const unknownRepo = await json('GET', '/api/v1/pull/zzz/readme.txt?format=json');
  check('unknown repo -> 404', unknownRepo.status === 404, `status=${unknownRepo.status}`);
  const traversal = await call('GET', '/api/v1/pull/a/..%2F..%2Fetc%2Fpasswd');
  check('path traversal file name rejected (400)', traversal.status === 400, `status=${traversal.status}`);
  const missing = await json('GET', '/api/v1/pull/a/does-not-exist.tgz?format=json');
  check('missing package -> origin 404 propagated', missing.status === 404, `status=${missing.status}`);
  const reset = await json('POST', '/api/v1/admin/pool/reset');
  check('reset endpoint returns fresh empty pool', reset.status === 200 && reset.json?.pool?.totalConnections === 0);

  client.close();
  await new Promise((r) => setTimeout(r, 100));

  console.log(`\n[selftest] RESULT: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.log('[selftest] failures:');
    for (const f of failures) console.log(`  - ${f.name}: ${f.detail}`);
    process.exit(1);
  }
  process.exit(0);
} catch (err) {
  console.error('[selftest] fatal:', err);
  try { client.close(); } catch { /* noop */ }
  process.exit(2);
}
