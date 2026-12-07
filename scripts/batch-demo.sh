#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# Batch pull API demo + verification.
#
#   ./scripts/batch-demo.sh
#
#   1. POSTs scripts/batch-request.json (8 items: valid files from both repos,
#      same basename readme.txt x2, one missing file, one truncated stream,
#      one checksum-corrupt item) to POST /api/v1/batch-pull.
#   2. Saves the streaming tar to test-output/batch/batch.tar, lists it and
#      unpacks into a fresh extract/ directory.
#   3. Runs scripts/batch-verify.mjs: byte/checksum identity, repo-a/ vs
#      repo-b/ same-name separation, tail manifest failure reasons.
#   4. Runs scripts/batch-cancel.mjs: cancels a slow batch mid-flight and
#      checks the server-side job record + staging cleanup.
#
# Env: BASE_URL (auto-detect 18080/8080), CA_FILE, WORK_DIR,
#      BATCH_STAGING_DIR (filesystem cleanup cross-check).
# Exit code is non-zero if any verification/cancel check fails.
# ---------------------------------------------------------------------------
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="${WORK_DIR:-$ROOT/test-output/batch}"
export WORK
mkdir -p "$WORK"
EXTRACT="$WORK/extract"

CA_FILE="${CA_FILE:-$ROOT/certs/ca.pem}"
CURL_TLS=()
if [[ -f "$CA_FILE" ]]; then
  CURL_TLS=(--cacert "$CA_FILE")
  echo "[batch-demo] using CA $CA_FILE"
else
  CURL_TLS=(-k)
  echo "[batch-demo] CA not found ($CA_FILE); using curl -k"
fi

BASE_URL="${BASE_URL:-}"
if [[ -z "$BASE_URL" ]]; then
  for candidate in "https://127.0.0.1:18080" "https://127.0.0.1:8080"; do
    if curl -s "${CURL_TLS[@]}" --max-time 3 "$candidate/healthz" >/dev/null 2>&1; then
      BASE_URL="$candidate"
      break
    fi
  done
fi
if [[ -z "$BASE_URL" ]]; then
  echo "[batch-demo] ERROR: proxy not reachable. Start with `docker compose up -d --build` or `npm run local`." >&2
  exit 2
fi
echo "[batch-demo] BASE_URL=$BASE_URL"

for i in $(seq 1 60); do
  if curl -s "${CURL_TLS[@]}" --max-time 2 "$BASE_URL/healthz" >/dev/null 2>&1; then break; fi
  sleep 0.5
done

FAIL=0

echo
echo "########################################################################"
echo "# 1) 批量取件：8 项 -> 流式 tar（5 合格入包 / 缺件+断流+校验失败入清单）"
echo "########################################################################"
rm -f "$WORK/batch.tar" "$WORK/batch.headers"
curl -sS "${CURL_TLS[@]}" --http2 \
  -D "$WORK/batch.headers" \
  -H 'content-type: application/json' \
  --data @"$ROOT/scripts/batch-request.json" \
  -o "$WORK/batch.tar" \
  "$BASE_URL/api/v1/batch-pull"
CURL_RC=$?
if [[ "$CURL_RC" -ne 0 ]]; then
  echo "  FAIL: curl batch request exited $CURL_RC"
  FAIL=1
else
  echo "--- response headers ---"
  grep -iE '^HTTP/|content-type|x-batch|content-disposition' "$WORK/batch.headers" || true
  echo "--- tar contents (tar tvf) ---"
  tar tvf "$WORK/batch.tar" || { echo "  FAIL: batch.tar is not a readable tar"; FAIL=1; }
  echo "--- unpack into fresh $EXTRACT ---"
  rm -rf "$EXTRACT"
  mkdir -p "$EXTRACT"
  tar -xf "$WORK/batch.tar" -C "$EXTRACT" || { echo "  FAIL: tar extract failed"; FAIL=1; }
  echo "--- extracted tree ---"
  (cd "$EXTRACT" && find . -type f | sort | sed 's#^./##')
  echo "--- tail manifest (batch-manifest.json) ---"
  node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); for(const i of m.items) console.log(JSON.stringify({i:i.index,status:i.status,tarPath:i.tarPath,bytes:i.bytes,sha256:i.sha256&&i.sha256.slice(0,16),error:i.error&&i.error.code+": "+i.error.message}));' \
    "$EXTRACT/batch-manifest.json" 2>/dev/null || true

  echo
  echo "--- unpack verification (same-name dirs / checksums / failure reasons) ---"
  BASE_URL="$BASE_URL" CA_FILE="$CA_FILE" node "$ROOT/scripts/batch-verify.mjs" "$WORK"
  VERIFY_RC=$?
  [[ "$VERIFY_RC" -eq 0 ]] && echo "  PASS: batch tar verification" || { echo "  FAIL: batch tar verification (rc=$VERIFY_RC)"; FAIL=1; }
fi

echo
echo "########################################################################"
echo "# 2) 取消试跑：慢批次进行中销毁请求，核对撤件/关流/暂存清理"
echo "########################################################################"
BASE_URL="$BASE_URL" CA_FILE="$CA_FILE" \
  BATCH_STAGING_DIR="${BATCH_STAGING_DIR:-}" \
  node "$ROOT/scripts/batch-cancel.mjs"
CANCEL_RC=$?
[[ "$CANCEL_RC" -eq 0 ]] && echo "  PASS: cancel trial" || { echo "  FAIL: cancel trial (rc=$CANCEL_RC)"; FAIL=1; }

echo
echo "########################################################################"
if [[ "$FAIL" -eq 0 ]]; then
  echo "# BATCH DEMO OK: 同名分目录 / 长度+SHA-256 核对 / 缺件断流校验失败清单 / 取消清理 全部通过"
else
  echo "# BATCH DEMO FAILED: 见上方 FAIL 行（产物在 $WORK）"
fi
echo "# 手工重试:"
echo "#   curl --cacert $CA_FILE -X POST -H 'content-type: application/json' \\"
echo "#     --data @$ROOT/scripts/batch-request.json -o batch.tar $BASE_URL/api/v1/batch-pull"
echo "#   tar tvf batch.tar && tar xf batch.tar && cat batch-manifest.json | jq ."
echo "# 代理日志: test-output/proxy.log（本地）或 docker compose logs proxy"
echo "########################################################################"
exit "$FAIL"
