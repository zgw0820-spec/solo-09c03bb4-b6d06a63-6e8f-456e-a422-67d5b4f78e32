#!/usr/bin/env node
// Tiny HTTP/2-over-TLS health check used by Docker Compose healthchecks and
// the local harness. Exits 0 when HEALTH_URL returns 2xx, else 1.
import http2 from 'node:http2';
import fs from 'node:fs';

const target = process.env.HEALTH_URL || 'https://127.0.0.1:8080/healthz';
const caFile = process.env.CA_FILE;
const ca = caFile && fs.existsSync(caFile) ? fs.readFileSync(caFile) : undefined;

const url = new URL(target);
const client = http2.connect(url.origin, ca ? { ca } : { rejectUnauthorized: false });
const timer = setTimeout(() => process.exit(1), 4000);
timer.unref?.();

client.on('error', () => process.exit(1));
client.on('connect', () => {
  const req = client.request({ ':method': 'GET', ':path': url.pathname || '/healthz' });
  req.on('response', (headers) => {
    const status = Number(headers[':status'] || 0);
    client.close();
    clearTimeout(timer);
    process.exit(status >= 200 && status < 300 ? 0 : 1);
  });
  req.on('error', () => process.exit(1));
  req.end();
});
