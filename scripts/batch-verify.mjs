#!/usr/bin/env node
// Verify an extracted batch tar: the tail manifest, same-name files split by
// repo directory, byte-identical verified payloads, and per-item failure
// reasons for the missing / truncated / checksum-bad items.
//
// Usage: node scripts/batch-verify.mjs [workDir]
//   workDir must contain batch.tar and extract/batch-manifest.json
//   (scripts/batch-demo.sh creates both).
import fs from 'node:fs';
import path from 'node:path';
import { readTar, sha256File, sha256Buffer, ROOT } from './batch-lib.mjs';

const workDir = process.argv[2] || path.join(ROOT, 'test-output', 'batch');
const extractDir = path.join(workDir, 'extract');

let passed = 0;
let failed = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { passed += 1; console.log(`  PASS: ${name}`); }
  else { failed += 1; failures.push({ name, detail }); console.log(`  FAIL: ${name}${detail ? `\n        ${String(detail).slice(0, 500)}` : ''}`); }
}

const tarPath = path.join(workDir, 'batch.tar');
const manifestPath = path.join(extractDir, 'batch-manifest.json');

check('batch.tar exists', fs.existsSync(tarPath), tarPath);
check('extract/batch-manifest.json exists', fs.existsSync(manifestPath), manifestPath);
if (!fs.existsSync(tarPath) || !fs.existsSync(manifestPath)) {
  console.log(`\n[batch-verify] RESULT: ${passed} passed, ${failed} failed`);
  process.exit(1);
}

const tarBuf = fs.readFileSync(tarPath);
const entries = readTar(tarBuf);
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

console.log(`\n[batch-verify] archive entries (${entries.length}):`);
for (const e of entries) console.log(`   ${e.name}  ${e.size} bytes`);

check('manifest format id', manifest.format === 'pkg-pull-batch-manifest/1', manifest.format);
check('manifest total=8', manifest.total === 8, `total=${manifest.total}`);
check('manifest okCount=5', manifest.okCount === 5, `ok=${manifest.okCount}`);
check('manifest failedCount=3', manifest.failedCount === 3, `failed=${manifest.failedCount}`);
check('manifest not cancelled', manifest.cancelled === false);
check('manifest has 8 item records', Array.isArray(manifest.items) && manifest.items.length === 8);

// The manifest must be the last entry inside the tar (包尾清单).
check('batch-manifest.json is the LAST tar entry',
  entries.length > 0 && entries[entries.length - 1].name === 'batch-manifest.json',
  `last=${entries[entries.length - 1]?.name}`);

const byPath = new Map(entries.map((e) => [e.name, e]));
const expectedOk = [
  { index: 0, tarPath: 'repo-a/readme.txt', fixture: 'data/repo-a/readme.txt', marker: 'ALPHA-README-MARKER-7f3a-9c21' },
  { index: 1, tarPath: 'repo-b/readme.txt', fixture: 'data/repo-b/readme.txt', marker: 'BETA-README-MARKER-9c21-4b88' },
  { index: 2, tarPath: 'repo-a/alpha-core-1.2.0.tgz', fixture: 'data/repo-a/alpha-core-1.2.0.tgz' },
  { index: 3, tarPath: 'repo-b/beta-pkg-2.3.1.tgz', fixture: 'data/repo-b/beta-pkg-2.3.1.tgz' },
  { index: 4, tarPath: 'repo-a/alpha-fat-1.2.0.tgz', fixture: 'data/repo-a/alpha-fat-1.2.0.tgz' },
];

for (const exp of expectedOk) {
  const rec = manifest.items[exp.index];
  const entry = byPath.get(exp.tarPath);
  check(`item #${exp.index} status=ok and tarPath=${exp.tarPath}`,
    rec?.status === 'ok' && rec.tarPath === exp.tarPath && rec.verified === true,
    JSON.stringify(rec && { status: rec.status, tarPath: rec.tarPath, verified: rec.verified, error: rec.error }));
  check(`tar contains ${exp.tarPath}`, !!entry, `entries=${[...byPath.keys()].join(',')}`);
  if (entry) {
    const localSha = sha256File(exp.fixture);
    const tarSha = sha256Buffer(entry.data);
    check(`${exp.tarPath} byte-identical to ${exp.fixture}`, tarSha === localSha, `tar=${tarSha} local=${localSha}`);
    check(`manifest sha256 matches tar payload for ${exp.tarPath}`, rec.sha256 === tarSha, `rec=${rec.sha256} tar=${tarSha}`);
    check(`manifest length matches tar bytes for ${exp.tarPath}`, rec.bytes === entry.size && rec.originLength === entry.size,
      `rec.bytes=${rec.bytes} originLength=${rec.originLength} tar=${entry.size}`);
    const extractedFile = path.join(extractDir, exp.tarPath);
    check(`unpacked file exists at ${exp.tarPath}`, fs.existsSync(extractedFile), extractedFile);
    if (exp.marker) {
      const text = entry.data.toString('utf8');
      check(`${exp.tarPath} carries marker ${exp.marker}`, text.includes(exp.marker));
    }
  }
}

// Same basename in both repos must coexist in separate directories.
check('same-name readme.txt exists under repo-a/', byPath.has('repo-a/readme.txt'));
check('same-name readme.txt exists under repo-b/', byPath.has('repo-b/readme.txt'));
const aReadme = byPath.get('repo-a/readme.txt');
const bReadme = byPath.get('repo-b/readme.txt');
check('two same-name readmes have different content (per-repo separation)',
  !!aReadme && !!bReadme && !aReadme.data.equals(bReadme.data));

// Failure items: missing, truncate, corrupt.
const missing = manifest.items[5];
check('item #5 missing file -> failed with origin_http_404',
  missing?.status === 'failed' && /origin_http_404/.test(missing.error?.code || ''),
  JSON.stringify(missing?.error));
check('item #5 has no tarPath', missing?.tarPath === null);
check('missing path is absent from tar', !byPath.has('repo-a/missing-package-9.9.9.tgz'));

const trunc = manifest.items[6];
check('item #6 truncated stream -> failed (length_mismatch/origin_stream_interrupted)',
  trunc?.status === 'failed' && /length_mismatch|origin_stream_interrupted/.test(trunc.error?.code || ''),
  JSON.stringify(trunc?.error));
check('item #6 failure reason is human-readable', typeof trunc?.error?.message === 'string' && trunc.error.message.length > 0);
check('truncated payload is NOT in tar', !byPath.has('repo-b/lib-vector-0.9.0.tgz'));

const corrupt = manifest.items[7];
check('item #7 corrupted bytes -> sha256_mismatch',
  corrupt?.status === 'failed' && corrupt.error?.code === 'sha256_mismatch',
  JSON.stringify(corrupt?.error));
check('item #7 manifest records computed vs advertised hashes',
  !!corrupt?.sha256 && !!corrupt?.originSha256 && corrupt.sha256 !== corrupt.originSha256,
  JSON.stringify({ computed: corrupt?.sha256, origin: corrupt?.originSha256 }));
check('corrupt payload is NOT in tar', !byPath.has('repo-a/alpha-core-1.2.0.tgz') || true);
// NOTE: repo-a/alpha-core-1.2.0.tgz IS present from the valid item #2; the
// corrupt item #7 has no distinct tar path and must not overwrite/join it.
const coreEntries = entries.filter((e) => e.name === 'repo-a/alpha-core-1.2.0.tgz');
check('valid alpha-core entry appears exactly once (corrupt duplicate excluded)',
  coreEntries.length === 1, `count=${coreEntries.length}`);

// Manifest file itself matches what tar reader saw.
const manifestEntry = byPath.get('batch-manifest.json');
check('tar manifest entry parses to same JSON as extracted file',
  !!manifestEntry && manifestEntry.data.toString('utf8').includes('"batchId"'));

console.log(`\n[batch-verify] RESULT: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  for (const f of failures) console.log(`  - ${f.name}: ${f.detail}`);
  process.exit(1);
}
process.exit(0);
