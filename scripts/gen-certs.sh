#!/usr/bin/env bash
# Generate a local demo CA + server certificate whose SAN covers both package
# repo domains, the compose service names and loopback addresses.
# Used by `npm run certs`, the local self-test harness and the Docker image
# build (CERT_DIR=/app/certs).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIR="${CERT_DIR:-$ROOT/certs}"
DAYS="${CERT_DAYS:-3650}"
mkdir -p "$DIR"
cd "$DIR"

echo "[gen-certs] writing TLS material to $DIR"

if [[ ! -f "$DIR/ca.pem" || ! -f "$DIR/ca.key" ]]; then
  openssl genrsa -out "$DIR/ca.key" 2048 2>/dev/null
  openssl req -x509 -new -nodes -key "$DIR/ca.key" -sha256 -days "$DAYS" \
    -subj "/CN=pkg-pull-demo-ca/O=pkg-pull-demo" \
    -out "$DIR/ca.pem"
  echo "[gen-certs] CA created"
else
  echo "[gen-certs] CA already present, reusing"
fi

cat > "$DIR/san.cnf" <<'EOF'
[req]
default_bits       = 2048
prompt             = no
default_md         = sha256
distinguished_name = dn
req_extensions     = v3_req

[dn]
CN = repo-a.internal

[v3_req]
subjectAltName = @san
basicConstraints = CA:FALSE
keyUsage = digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth

[san]
DNS.1 = repo-a.internal
DNS.2 = repo-b.internal
DNS.3 = localhost
DNS.4 = proxy
DNS.5 = origin
DNS.6 = tester
IP.1  = 127.0.0.1
IP.2  = ::1
EOF

openssl genrsa -out "$DIR/server.key" 2048 2>/dev/null
openssl req -new -key "$DIR/server.key" -out "$DIR/server.csr" -config "$DIR/san.cnf"
openssl x509 -req -in "$DIR/server.csr" \
  -CA "$DIR/ca.pem" -CAkey "$DIR/ca.key" -CAcreateserial \
  -out "$DIR/server.crt" -days "$DAYS" -sha256 \
  -extensions v3_req -extfile "$DIR/san.cnf"

chmod 600 "$DIR/server.key" "$DIR/ca.key" 2>/dev/null || true
rm -f "$DIR/server.csr"

echo "[gen-certs] server certificate:"
openssl x509 -in "$DIR/server.crt" -noout -subject -issuer -ext subjectAltName
echo "[gen-certs] done"
