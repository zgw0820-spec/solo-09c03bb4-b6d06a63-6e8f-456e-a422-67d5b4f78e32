// Shared helpers for the batch API test/demo scripts (zero dependencies).
import http2 from 'node:http2';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..');
export const BASE_URL = process.env.BASE_URL || 'https://127.0.0.1:8080';
export const CA_FILE = process.env.CA_FILE || path.join(ROOT, 'certs', 'ca.pem');

export function loadCa() {
  return fs.existsSync(CA_FILE) ? fs.readFileSync(CA_FILE) : undefined;
}

export function connectClient() {
  const ca = loadCa();
  const client = http2.connect(BASE_URL, ca ? { ca } : { rejectUnauthorized: false });
  client.on('error', (err) => {
    // Long-lived clients also see late stream errors; the callers attach their
    // own request handlers. A client-level error here is fatal for the suite.
    console.error('[batch-lib] http2 client error:', err?.message || err);
  });
  return client;
}

export function waitConnected(client, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    if (client.closed) return reject(new Error('http2 client already closed'));
    const timer = setTimeout(() => reject(new Error('http2 connect timeout')), timeoutMs);
    timer.unref?.();
    client.once('connect', () => { clearTimeout(timer); resolve(); });
    client.once('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

/** Generic request; resolves with { status, headers, body: Buffer }. */
export function request(client, method, p, { headers = {}, body = null, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = client.request({ ':method': method, ':path': p, ...headers });
    const chunks = [];
    let timer = null;
    if (timeoutMs) {
      timer = setTimeout(() => {
        req.destroy(new Error(`request timeout after ${timeoutMs}ms: ${method} ${p}`));
      }, timeoutMs);
      timer.unref?.();
    }
    req.on('response', (h) => {
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (timer) clearTimeout(timer);
        resolve({ status: Number(h[':status'] || 0), headers: h, body: Buffer.concat(chunks) });
      });
    });
    req.on('error', (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    if (body != null) req.end(body);
    else req.end();
  });
}

export async function jsonRequest(client, method, p, opts) {
  const r = await request(client, method, p, opts);
  let parsed = null;
  try { parsed = JSON.parse(r.body.toString('utf8')); } catch { /* non-json */ }
  return { ...r, json: parsed };
}

export function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha256File(relOrAbs) {
  const p = path.isAbsolute(relOrAbs) ? relOrAbs : path.join(ROOT, relOrAbs);
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

/**
 * Minimal ustar/pax-ish tar reader for archives our own TarStreamWriter emits
 * (flat <100-byte names, regular files, 512-byte blocks). Returns entries in
 * archive order: { name, size, type, data: Buffer }.
 */
export function readTar(buf) {
  const entries = [];
  let off = 0;
  while (off + 512 <= buf.length) {
    const header = buf.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break; // zero block (end marker)
    const rawName = header.toString('utf8', 0, 100);
    const name = rawName.split('\0')[0];
    const sizeField = header.toString('ascii', 124, 136).replace(/[^0-7]/g, '');
    const size = parseInt(sizeField || '0', 8);
    const type = String.fromCharCode(header[156]) || '0';
    const dataStart = off + 512;
    const data = Buffer.from(buf.subarray(dataStart, dataStart + size));
    entries.push({ name, size, type, data });
    off = dataStart + Math.ceil(size / 512) * 512;
  }
  return entries;
}

export async function waitForJob(client, batchId, { timeoutMs = 10000, intervalMs = 150, requireCleaned = true } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  for (;;) {
    const r = await jsonRequest(client, 'GET', '/api/v1/batch/jobs');
    last = (r.json?.jobs || []).find((j) => j.batchId === batchId) || null;
    if (last && last.finishedAt && (!requireCleaned || last.stagingCleaned)) return last;
    if (Date.now() > deadline) return last;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
