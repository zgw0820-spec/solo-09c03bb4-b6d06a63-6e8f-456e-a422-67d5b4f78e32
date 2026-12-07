#!/usr/bin/env node
// Generate deterministic fixture "packages" for the two internal repos.
// The .tgz files are real (ustar) gzip tar archives, so they can be inspected
// with `tar tzf`. Idempotent: overwrites the data/ tree contents.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'data');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// Minimal ustar tar writer (single or multiple files) -> gzip Buffer.
function makeTarGz(entries) {
  const blocks = [];
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const content = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, 'utf8');
    const header = Buffer.alloc(512);
    name.copy(header, 0, 0, Math.min(name.length, 100));
    header.write('0000644\0', 100, 'ascii'); // mode
    header.write('0000000\0', 108, 'ascii'); // uid
    header.write('0000000\0', 116, 'ascii'); // gid
    header.write(content.length.toString(8).padStart(11, '0') + '\0', 124, 'ascii'); // size
    header.write('00000000000\0', 136, 'ascii'); // mtime (fixed deterministic)
    header.write('        ', 148, 'ascii'); // checksum placeholder (8 spaces)
    header.write('0', 156, 'ascii'); // typeflag: regular file
    Buffer.from('ustar\0').copy(header, 257, 0, 6); // magic
    Buffer.from('00').copy(header, 263, 0, 2); // version
    header.write('pkgbuild', 265, 'utf8'); // uname
    header.write('pkgbuild', 297, 'utf8'); // gname
    let sum = 0;
    for (const b of header) sum += b;
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
    blocks.push(header);
    blocks.push(content);
    const pad = (512 - (content.length % 512)) % 512;
    if (pad) blocks.push(Buffer.alloc(pad));
  }
  blocks.push(Buffer.alloc(1024)); // two zero blocks
  return zlib.gzipSync(Buffer.concat(blocks));
}

// Deterministic pseudo-random bytes (LCG) so the fat package is stable.
function deterministicBlob(size, seed) {
  const out = Buffer.alloc(size);
  let state = seed >>> 0;
  for (let i = 0; i < size; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = (state >>> 16) & 0xff;
  }
  return out;
}

function writeRepo(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  const checksums = [];
  for (const [name, content] of Object.entries(files)) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
    fs.writeFileSync(path.join(dir, name), buf);
    checksums.push(`${sha256(buf)}  ${name}`);
  }
  fs.writeFileSync(path.join(dir, 'checksums.txt'), checksums.join('\n') + '\n');
  return checksums;
}

const readmeA = [
  'Internal package repository ALPHA',
  'Domain: repo-a.internal',
  'Marker: ALPHA-README-MARKER-7f3a-9c21',
  '',
  'This is a local fixture repository served by the demo HTTPS/HTTP2 origin.',
  'Files are read-only; the pull proxy only issues GET requests.',
].join('\n') + '\n';

const readmeB = [
  'Internal package repository BETA',
  'Domain: repo-b.internal',
  'Marker: BETA-README-MARKER-9c21-4b88',
  '',
  'This is the second internal package repository, sharing the origin IP and',
  'the same TLS certificate SAN with repo-a.internal (connection coalescing).',
].join('\n') + '\n';

const alphaCoreTar = makeTarGz([
  {
    name: 'alpha-core-1.2.0/package.json',
    content: JSON.stringify({ name: 'alpha-core', version: '1.2.0', private: true, description: 'alpha core package fixture' }, null, 2) + '\n',
  },
  {
    name: 'alpha-core-1.2.0/index.js',
    content: '// alpha-core 1.2.0 fixture\nexport const ALPHA_CORE_VERSION = "1.2.0";\nexport function alphaPing() { return "alpha-pong"; }\n',
  },
]);

const alphaFatTar = makeTarGz([
  {
    name: 'alpha-fat-1.2.0/package.json',
    content: JSON.stringify({ name: 'alpha-fat', version: '1.2.0' }, null, 2) + '\n',
  },
  { name: 'alpha-fat-1.2.0/bundle.bin', content: deterministicBlob(131072, 0xa11a) },
]);

const betaPkgTar = makeTarGz([
  {
    name: 'beta-pkg-2.3.1/package.json',
    content: JSON.stringify({ name: 'beta-pkg', version: '2.3.1', private: true }, null, 2) + '\n',
  },
  {
    name: 'beta-pkg-2.3.1/lib.js',
    content: '// beta-pkg 2.3.1 fixture\nexport const BETA_PKG_VERSION = "2.3.1";\n',
  },
]);

const libVectorTar = makeTarGz([
  {
    name: 'lib-vector-0.9.0/package.json',
    content: JSON.stringify({ name: 'lib-vector', version: '0.9.0' }, null, 2) + '\n',
  },
  {
    name: 'lib-vector-0.9.0/vector.js',
    content: '// lib-vector 0.9.0 fixture\nexport const VECTOR_VERSION = "0.9.0";\n',
  },
]);

const dirA = path.join(DATA, 'repo-a');
const dirB = path.join(DATA, 'repo-b');

writeRepo(dirA, {
  'readme.txt': readmeA,
  'alpha-core-1.2.0.tgz': alphaCoreTar,
  'alpha-fat-1.2.0.tgz': alphaFatTar,
});
writeRepo(dirB, {
  'readme.txt': readmeB,
  'beta-pkg-2.3.1.tgz': betaPkgTar,
  'lib-vector-0.9.0.tgz': libVectorTar,
});

// Manifests reference the generated artifacts with their real checksums.
const manifestA = {
  repo: 'repo-a.internal',
  label: 'alpha',
  generatedBy: 'scripts/gen-fixtures.mjs',
  packages: [
    { name: 'alpha-core', version: '1.2.0', file: 'alpha-core-1.2.0.tgz', sha256: sha256(fs.readFileSync(path.join(dirA, 'alpha-core-1.2.0.tgz'))) },
    { name: 'alpha-fat', version: '1.2.0', file: 'alpha-fat-1.2.0.tgz', sha256: sha256(fs.readFileSync(path.join(dirA, 'alpha-fat-1.2.0.tgz'))) },
    { name: 'readme', version: '0', file: 'readme.txt', sha256: sha256(fs.readFileSync(path.join(dirA, 'readme.txt'))) },
  ],
};
fs.writeFileSync(path.join(dirA, 'manifest.json'), JSON.stringify(manifestA, null, 2) + '\n');

const manifestB = {
  repo: 'repo-b.internal',
  label: 'beta',
  generatedBy: 'scripts/gen-fixtures.mjs',
  packages: [
    { name: 'beta-pkg', version: '2.3.1', file: 'beta-pkg-2.3.1.tgz', sha256: sha256(fs.readFileSync(path.join(dirB, 'beta-pkg-2.3.1.tgz'))) },
    { name: 'lib-vector', version: '0.9.0', file: 'lib-vector-0.9.0.tgz', sha256: sha256(fs.readFileSync(path.join(dirB, 'lib-vector-0.9.0.tgz'))) },
    { name: 'readme', version: '0', file: 'readme.txt', sha256: sha256(fs.readFileSync(path.join(dirB, 'readme.txt'))) },
  ],
};
fs.writeFileSync(path.join(dirB, 'manifest.json'), JSON.stringify(manifestB, null, 2) + '\n');

// Refresh checksums including manifests.
for (const dir of [dirA, dirB]) {
  const lines = fs.readdirSync(dir)
    .filter((f) => f !== 'checksums.txt')
    .sort()
    .map((f) => `${sha256(fs.readFileSync(path.join(dir, f)))}  ${f}`);
  fs.writeFileSync(path.join(dir, 'checksums.txt'), lines.join('\n') + '\n');
}

console.log('[fixtures] generated:');
for (const dir of [dirA, dirB]) {
  for (const f of fs.readdirSync(dir).sort()) {
    const st = fs.statSync(path.join(dir, f));
    console.log(`  ${path.relative(ROOT, path.join(dir, f))}  ${st.size} bytes`);
  }
}
