// Central configuration and small pure helpers shared by origin / proxy / tests.
// Zero runtime dependencies — only Node.js built-ins.
import path from 'node:path';
import dns from 'node:dns';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');

function num(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function parseHostMap(raw) {
  const map = {};
  if (!raw) return map;
  for (const pair of raw.split(',')) {
    const [host, ip] = pair.split('=');
    if (host && ip) map[host.trim().toLowerCase()] = ip.trim();
  }
  return map;
}

export const config = {
  certDir: process.env.CERT_DIR || path.join(ROOT, 'certs'),

  // Front-facing proxy API (HTTP/2 over TLS, same demo certificate).
  proxyHost: process.env.PROXY_HOST || '0.0.0.0',
  proxyPort: num('PROXY_PORT', 8080),

  // Local HTTPS/HTTP2 package origin.
  originHost: process.env.ORIGIN_HOST || '0.0.0.0',
  originPort: num('ORIGIN_PORT', 8443),
  originDelayMs: num('ORIGIN_DELAY_MS', 0),
  originMaxConcurrentStreams: num('ORIGIN_MAX_CONCURRENT_STREAMS', 4),
  originStrictSni: process.env.ORIGIN_STRICT_SNI === '1',

  // Connection pool policy.
  maxConnections: num('POOL_MAX_CONNECTIONS', 2),
  maxStreamsPerConn: num('POOL_MAX_STREAMS_PER_CONN', 4),
  requestTimeoutMs: num('POOL_REQUEST_TIMEOUT_MS', 15000),

  // Batch pull API (POST /api/v1/batch-pull).
  batchMaxItems: num('BATCH_MAX_ITEMS', 8),
  batchConcurrency: num('BATCH_CONCURRENCY', 4),
  // Per-batch staging root for spooling verified-before-tar files to disk so
  // proxy memory stays chunk-sized regardless of file size.
  batchStagingDir: process.env.BATCH_STAGING_DIR || path.join(os.tmpdir(), 'pkg-pull-batch'),

  // Test seam: static host -> IP overrides for environments without the
  // Docker DNS aliases (e.g. this build sandbox). In Compose this is unset,
  // so real DNS resolution of repo-a.internal / repo-b.internal is used.
  hostMap: parseHostMap(process.env.PROXY_HOST_MAP),

  // The two internal package repositories. Each is a DNS name served by the
  // single local origin; the demo certificate carries both in SAN.
  repos: {
    a: {
      id: 'a',
      label: 'alpha',
      domain: (process.env.REPO_A_DOMAIN || 'repo-a.internal').toLowerCase(),
      dataDir: path.join(ROOT, 'data', 'repo-a'),
    },
    b: {
      id: 'b',
      label: 'beta',
      domain: (process.env.REPO_B_DOMAIN || 'repo-b.internal').toLowerCase(),
      dataDir: path.join(ROOT, 'data', 'repo-b'),
    },
  },
};

export const REPO_LIST = Object.values(config.repos);

// ---------------------------------------------------------------------------
// Network / certificate helpers (pure where possible, unit-tested by selftest)
// ---------------------------------------------------------------------------

/** Normalize an IP address so IPv4-mapped IPv6 forms compare equal to IPv4. */
export function normalizeIp(ip) {
  if (!ip) return '';
  const s = String(ip).trim();
  const mapped = s.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  return mapped ? mapped[1] : s;
}

/** Does the connection's remote address match any resolved address of host? */
export function ipAddressMatches(remoteAddress, resolvedAddresses) {
  const remote = normalizeIp(remoteAddress);
  if (!remote || !Array.isArray(resolvedAddresses)) return false;
  return resolvedAddresses.some((a) => {
    const addr = typeof a === 'string' ? a : a?.address;
    return normalizeIp(addr) === remote;
  });
}

/**
 * Match a certificate SAN/CN pattern against a hostname. Supports exact names
 * and one-level wildcards such as `*.internal`.
 */
export function hostnameMatches(pattern, host) {
  if (!pattern || !host) return false;
  const p = String(pattern).toLowerCase().trim();
  const h = String(host).toLowerCase().trim();
  if (p.startsWith('*.')) {
    const suffix = p.slice(1); // '.internal'
    return h.endsWith(suffix) && h.length > suffix.length && !h.includes('*');
  }
  return p === h;
}

/** Does the validated peer certificate cover the target hostname? */
export function certCoversHost(certNames, host) {
  return Array.isArray(certNames) && certNames.some((n) => {
    // Tolerate both extracted bare DNS names and raw SAN tokens ("DNS:foo").
    const name = String(n || '').replace(/^DNS:\s*/i, '').trim();
    return hostnameMatches(name, host);
  });
}

/** Extract DNS/IP SANs (and CN fallback) from a Node peer certificate object. */
export function extractCertNames(peerCert) {
  const names = new Set();
  if (!peerCert) return [];
  if (peerCert.subject?.CN) names.add(peerCert.subject.CN);
  const san = peerCert.subjectaltname || '';
  for (const part of san.split(',')) {
    const token = part.trim();
    let m = token.match(/^DNS:(.+)$/i);
    if (m) {
      names.add(m[1].trim());
      continue;
    }
    m = token.match(/^IP Address:(.+)$/i);
    if (m) names.add(m[1].trim());
  }
  return [...names];
}

/**
 * Resolve a target domain to addresses. Uses the static host map test seam
 * first, otherwise the platform resolver (getaddrinfo; Docker's embedded DNS
 * answers the compose network aliases).
 */
export async function resolveAddresses(host) {
  const mapped = config.hostMap[String(host).toLowerCase()];
  if (mapped) return [{ address: mapped, family: 4 }];
  try {
    return await dns.promises.lookup(host, { all: true });
  } catch {
    return [];
  }
}

/**
 * A `dns.lookup`-compatible lookup function for http2.connect / tls.connect,
 * so the same host-map seam drives the actual TCP connection as well as the
 * pool's resolution gate.
 */
export function makeLookup() {
  return function lookup(hostname, options, callback) {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    const mapped = config.hostMap[String(hostname).toLowerCase()];
    if (mapped) {
      if (options?.all) callback(null, [{ address: mapped, family: 4 }]);
      else callback(null, mapped, 4);
      return;
    }
    dns.lookup(hostname, options || {}, callback);
  };
}

/** Validate a requested file name inside a repository data directory. */
export function safeFileName(name) {
  if (!name || typeof name !== 'string') return null;
  let decoded = name;
  try {
    decoded = decodeURIComponent(name);
  } catch {
    return null;
  }
  if (decoded === '.' || decoded === '..') return null;
  if (decoded.includes('\0')) return null;
  // Flat package files only: no separators, no traversal.
  if (decoded.includes('/') || decoded.includes('\\') || decoded.includes('..')) return null;
  if (!/^[A-Za-z0-9._-]+$/.test(decoded)) return null;
  if (decoded.startsWith('.')) return null;
  return decoded;
}
