#!/usr/bin/env bash
# Local end-to-end harness for environments WITHOUT Docker.
#
# Runs the exact same src/origin.js + src/proxy.js code used by the Compose
# image, generates certs/fixtures, maps both repo domains to 127.0.0.1 via the
# PROXY_HOST_MAP resolver seam (the Compose path uses real Docker DNS aliases),
# then runs scripts/selftest.mjs and scripts/demo.sh.
#
# Logs and captured output land in test-output/. Teardown is automatic.
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$ROOT/test-output"
mkdir -p "$OUT"
cd "$ROOT"

echo "[local] root=$ROOT"
if [[ ! -f "$ROOT/certs/ca.pem" || ! -f "$ROOT/certs/server.crt" ]]; then
  echo "[local] generating TLS certs"
  bash "$ROOT/scripts/gen-certs.sh" > "$OUT/certs.log" 2>&1
fi
node "$ROOT/scripts/gen-fixtures.mjs" > "$OUT/fixtures.log" 2>&1
echo "[local] fixtures ready (see $OUT/fixtures.log)"

ORIGIN_PORT="${ORIGIN_PORT:-8443}"
PROXY_PORT="${PROXY_PORT:-8080}"
DELAY="${EXPECT_BUSY_DELAY_MS:-250}"

# Free any stale listeners from a previous aborted run (best effort).
for port in "$ORIGIN_PORT" "$PROXY_PORT"; do
  fuser -k "${port}/tcp" 2>/dev/null || true
done
sleep 0.5

echo "[local] starting origin on 127.0.0.1:$ORIGIN_PORT"
CERT_DIR="$ROOT/certs" \
ORIGIN_HOST=127.0.0.1 ORIGIN_PORT="$ORIGIN_PORT" \
ORIGIN_MAX_CONCURRENT_STREAMS=2 ORIGIN_DELAY_MS="$DELAY" \
  node "$ROOT/src/origin.js" > "$OUT/origin.log" 2>&1 &
ORIGIN_PID=$!

echo "[local] starting proxy on 127.0.0.1:$PROXY_PORT (host-map DNS seam)"
export BATCH_STAGING_DIR="$OUT/batch-staging"
rm -rf "$BATCH_STAGING_DIR"
mkdir -p "$BATCH_STAGING_DIR"
CERT_DIR="$ROOT/certs" \
PROXY_HOST=127.0.0.1 PROXY_PORT="$PROXY_PORT" \
ORIGIN_PORT="$ORIGIN_PORT" \
REPO_A_DOMAIN=repo-a.internal REPO_B_DOMAIN=repo-b.internal \
PROXY_HOST_MAP='repo-a.internal=127.0.0.1,repo-b.internal=127.0.0.1' \
POOL_MAX_CONNECTIONS=2 POOL_MAX_STREAMS_PER_CONN=1 \
POOL_REQUEST_TIMEOUT_MS=20000 \
BATCH_STAGING_DIR="$BATCH_STAGING_DIR" \
  node "$ROOT/src/proxy.js" > "$OUT/proxy.log" 2>&1 &
PROXY_PID=$!

cleanup() {
  echo "[local] tearing down (pids $PROXY_PID $ORIGIN_PID)"
  kill "$PROXY_PID" "$ORIGIN_PID" 2>/dev/null || true
  sleep 0.5
  kill -9 "$PROXY_PID" "$ORIGIN_PID" 2>/dev/null || true
}
trap cleanup EXIT

echo "[local] waiting for proxy healthz"
READY=0
for i in $(seq 1 60); do
  if CA_FILE="$ROOT/certs/ca.pem" HEALTH_URL="https://127.0.0.1:$PROXY_PORT/healthz" \
       node "$ROOT/scripts/healthcheck.mjs" 2>/dev/null; then
    READY=1
    break
  fi
  if ! kill -0 "$PROXY_PID" 2>/dev/null; then
    echo "[local] proxy exited early; tail of $OUT/proxy.log:"
    tail -50 "$OUT/proxy.log"
    exit 1
  fi
  sleep 0.25
done
if [[ "$READY" != "1" ]]; then
  echo "[local] proxy did not become ready; proxy log:"
  tail -80 "$OUT/proxy.log"
  exit 1
fi
echo "[local] stack is healthy"

echo
echo "################################################################"
echo "# RUN 1/4: scripts/selftest.mjs"
echo "################################################################"
set +e
BASE_URL="https://127.0.0.1:$PROXY_PORT" CA_FILE="$ROOT/certs/ca.pem" EXPECT_BUSY_DELAY_MS="$DELAY" \
  node "$ROOT/scripts/selftest.mjs" 2>&1 | tee "$OUT/selftest.log"
ST_RC="${PIPESTATUS[0]}"

echo
echo "################################################################"
echo "# RUN 2/4: scripts/demo.sh"
echo "################################################################"
BASE_URL="https://127.0.0.1:$PROXY_PORT" CA_FILE="$ROOT/certs/ca.pem" \
  bash "$ROOT/scripts/demo.sh" 2>&1 | tee "$OUT/demo.log"
DEMO_RC="${PIPESTATUS[0]}"

echo
echo "################################################################"
echo "# RUN 3/4: scripts/batch-selftest.mjs (batch tar API assertions)"
echo "################################################################"
BASE_URL="https://127.0.0.1:$PROXY_PORT" CA_FILE="$ROOT/certs/ca.pem" \
BATCH_STAGING_DIR="$BATCH_STAGING_DIR" \
  node "$ROOT/scripts/batch-selftest.mjs" 2>&1 | tee "$OUT/batch-selftest.log"
BATCH_RC="${PIPESTATUS[0]}"

echo
echo "################################################################"
echo "# RUN 4/4: scripts/batch-demo.sh (curl tar + unpack verify + cancel)"
echo "################################################################"
BASE_URL="https://127.0.0.1:$PROXY_PORT" CA_FILE="$ROOT/certs/ca.pem" \
BATCH_STAGING_DIR="$BATCH_STAGING_DIR" \
  bash "$ROOT/scripts/batch-demo.sh" 2>&1 | tee "$OUT/batch-demo.log"
BATCH_DEMO_RC="${PIPESTATUS[0]}"
set -e

echo
echo "[local] selftest rc=$ST_RC, demo rc=$DEMO_RC, batch-selftest rc=$BATCH_RC, batch-demo rc=$BATCH_DEMO_RC"
echo "[local] logs: $OUT/selftest.log $OUT/demo.log $OUT/batch-selftest.log $OUT/batch-demo.log $OUT/proxy.log $OUT/origin.log"
if [[ "$ST_RC" -ne 0 || "$DEMO_RC" -ne 0 || "$BATCH_RC" -ne 0 || "$BATCH_DEMO_RC" -ne 0 ]]; then
  echo "[local] SELF-TEST FAILED"
  exit 1
fi
echo "[local] ALL CHECKS PASSED"
exit 0
