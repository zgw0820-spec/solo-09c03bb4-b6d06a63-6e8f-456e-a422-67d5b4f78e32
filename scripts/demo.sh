#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# Demo requests for the pkg-pull HTTP/2 proxy.
#
# Exercises the three required scenarios against a running stack:
#   1. cross-domain reuse      (repo-a connection reused for repo-b)
#   2. connection busy          (4 parallel pulls, 1 stream/conn, cap 2)
#   3. 421 -> dedicated SNI retry + per-connection domain avoidance
#
# Usage:
#   ./scripts/demo.sh                       # auto-detect local :8080 / compose :18080
#   BASE_URL=https://127.0.0.1:18080 ./scripts/demo.sh
#   CA_FILE=./certs/ca.pem ./scripts/demo.sh
#
# Exit code is non-zero if the built-in headline checks fail.
# ---------------------------------------------------------------------------
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="${WORK_DIR:-$ROOT/test-output/demo}"
export WORK
mkdir -p "$WORK/busy"

CA_FILE="${CA_FILE:-$ROOT/certs/ca.pem}"
CURL_TLS=()
if [[ -f "$CA_FILE" ]]; then
  CURL_TLS=(--cacert "$CA_FILE")
  echo "[demo] using CA $CA_FILE"
else
  CURL_TLS=(-k)
  echo "[demo] CA not found ($CA_FILE); using curl -k (proxy still verifies origin strictly)"
fi

# Pretty-print JSON with node (available wherever this repo runs).
pp() {
  node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.stringify(JSON.parse(s),null,2))}catch{process.stdout.write(s)}})'
}

# Auto-detect the proxy base URL.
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
  echo "[demo] ERROR: proxy not reachable. Start it with `docker compose up -d --build`" >&2
  echo "[demo]        or `npm run local` (local self-test harness)." >&2
  exit 2
fi
echo "[demo] BASE_URL=$BASE_URL"

# Wait for readiness (up to ~30s).
for i in $(seq 1 60); do
  if curl -s "${CURL_TLS[@]}" --max-time 2 "$BASE_URL/healthz" >/dev/null 2>&1; then break; fi
  sleep 0.5
done

FAIL=0
assert_eq() { # name expected actual
  local name="$1" expected="$2" actual="$3"
  if [[ "$actual" == "$expected" ]]; then
    echo "  PASS: $name = $actual"
  else
    echo "  FAIL: $name (expected=$expected actual=$actual)"
    FAIL=1
  fi
}
json_field() { # file field
  node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); const f=process.argv[2].split("."); let v=j; for(const k of f){v=v?.[k];} process.stdout.write(v===undefined?"":String(v));' "$1" "$2"
}

echo
echo "########################################################################"
echo "# 场景 1/3：跨域名复用（repo-a 的连接带双域 SAN 证书且同 IP）"
echo "########################################################################"
curl -s "${CURL_TLS[@]}" -X POST "$BASE_URL/api/v1/admin/pool/reset" >/dev/null

echo; echo "--- 1a) 取 repo-a/readme.txt（首次：握手 1 次，连接应为 C1）---"
curl -s "${CURL_TLS[@]}" "$BASE_URL/api/v1/pull/a/readme.txt?format=json" > "$WORK/s1a.json"
pp < "$WORK/s1a.json"
A_CONN="$(json_field "$WORK/s1a.json" connId)"
A_HS="$(json_field "$WORK/s1a.json" handshakes)"
assert_eq "1a repo-a connId" "C1" "$A_CONN"
assert_eq "1a repo-a handshakes" "1" "$A_HS"

echo; echo "--- 1b) 取 repo-b/readme.txt（跨域名复用 C1：握手 0 次）---"
curl -s "${CURL_TLS[@]}" "$BASE_URL/api/v1/pull/b/readme.txt?format=json" > "$WORK/s1b.json"
pp < "$WORK/s1b.json" | head -40
B_CONN="$(json_field "$WORK/s1b.json" connId)"
B_HS="$(json_field "$WORK/s1b.json" handshakes)"
assert_eq "1b repo-b reuses connId" "$A_CONN" "$B_CONN"
assert_eq "1b cross-domain handshakes" "0" "$B_HS"

echo; echo "--- 1c) 连接池快照（C1 远端地址 + 证书 SAN 覆盖两个域名 + DNS 解析对照）---"
curl -s "${CURL_TLS[@]}" "$BASE_URL/api/v1/pool" > "$WORK/pool1.json"
node -e '
const p=JSON.parse(require("fs").readFileSync(process.env.WORK+"/pool1.json","utf8"));
for (const c of p.connections) console.log(JSON.stringify({id:c.id,state:c.state,servername:c.servername,remoteAddress:c.remoteAddress,certNames:c.certNames,capacity:c.capacity,activeStreams:c.activeStreams,avoidedDomains:c.avoidedDomains}));
console.log("resolution:", JSON.stringify(p.resolution,null,2));
'

echo
echo "########################################################################"
echo "# 场景 2/3：连接繁忙（每连接流名额=1，握手+已建合计上限=2，4 个并发）"
echo "########################################################################"
curl -s "${CURL_TLS[@]}" -X POST "$BASE_URL/api/v1/admin/pool/reset" >/dev/null
rm -f "$WORK/busy"/h*.txt "$WORK/busy"/b*.bin "$WORK/busy"/samples.txt

# Best-effort sampler of live connection count during the burst.
( for _ in $(seq 1 80); do
    curl -s "${CURL_TLS[@]}" --max-time 2 "$BASE_URL/api/v1/pool" 2>/dev/null \
      | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).totalConnections)}catch{}})' \
      >> "$WORK/busy/samples.txt" 2>/dev/null || true
    sleep 0.05
  done ) &
SAMPLER_PID=$!

PIDS=()
for i in 1 2 3 4; do
  curl -s "${CURL_TLS[@]}" -D "$WORK/busy/h$i.txt" -o "$WORK/busy/b$i.bin" \
    "$BASE_URL/api/v1/pull/a/alpha-fat-1.2.0.tgz?i=$i" &
  PIDS+=($!)
done
for pid in "${PIDS[@]}"; do wait "$pid"; done
kill "$SAMPLER_PID" 2>/dev/null || true

node - "$WORK/busy" <<'EOF'
const fs = require('fs');
const dir = process.argv[2];
const rows = [];
for (let i = 1; i <= 4; i++) {
  const txt = fs.readFileSync(`${dir}/h${i}.txt`, 'utf8');
  const get = (k) => { const m = txt.match(new RegExp('^' + k + ':\\s*(.+)$', 'im')); return m ? m[1].trim() : null; };
  rows.push({
    req: `#${i}`,
    status: (txt.match(/^HTTP\/\S+\s+(\d+)/m) || [])[1],
    conn: get('x-proxy-conn-id'),
    ids: get('x-proxy-conn-ids'),
    handshakes: Number(get('x-proxy-handshakes') || 0),
    fetchMs: Number(get('x-proxy-fetch-ms') || 0),
    attempts: get('x-proxy-attempts'),
    bytes: fs.statSync(`${dir}/b${i}.bin`).size,
  });
}
console.table(rows);
const distinct = [...new Set(rows.map((r) => r.conn))];
const hsSum = rows.reduce((a, r) => a + r.handshakes, 0);
const samples = fs.existsSync(`${dir}/samples.txt`)
  ? fs.readFileSync(`${dir}/samples.txt`, 'utf8').trim().split('\n').map(Number).filter(Boolean) : [];
const maxSampled = samples.length ? Math.max(...samples) : 'n/a';
console.log(`distinct final connections: ${distinct.join(',')} (max allowed 2)`);
console.log(`sum of per-request handshakes: ${hsSum} (expected 2)`);
console.log(`max totalConnections sampled during burst: ${maxSampled} (must be <= 2)`);
let bad = false;
if (rows.some((r) => r.status !== '200')) { console.log('FAIL: non-200 in burst'); bad = true; }
if (distinct.length > 2) { console.log('FAIL: more than 2 connections used'); bad = true; }
if (hsSum !== 2) { console.log('FAIL: handshake sum != 2'); bad = true; }
if (maxSampled !== 'n/a' && maxSampled > 2) { console.log('FAIL: pool exceeded cap during burst'); bad = true; }
process.exit(bad ? 1 : 0);
EOF
BUSY_RC=$?
[[ "$BUSY_RC" -eq 0 ]] && echo "  PASS: busy-burst invariants" || FAIL=1

echo; echo "--- 2b) 繁忙结束后的池快照（两个连接、active=0、capacity=1）---"
curl -s "${CURL_TLS[@]}" "$BASE_URL/api/v1/pool" | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const p=JSON.parse(s); console.log("totalConnections=",p.totalConnections,"stats=",JSON.stringify(p.stats)); for(const c of p.connections) console.log(JSON.stringify({id:c.id,state:c.state,servername:c.servername,capacity:c.capacity,activeStreams:c.activeStreams,freeSlots:c.freeSlots,handshakeMs:c.handshakeMs}));});'

echo
echo "########################################################################"
echo "# 场景 3/3：跨域名取件遇 421 -> 目标域名 SNI 专用连接重试一次"
echo "#          原连接此后避开 repo-b，其他域名（repo-a）照常使用"
echo "########################################################################"
curl -s "${CURL_TLS[@]}" -X POST "$BASE_URL/api/v1/admin/pool/reset" >/dev/null

echo; echo "--- 3a) 先取 repo-a，建立 C1（SNI=repo-a.internal）---"
curl -s "${CURL_TLS[@]}" "$BASE_URL/api/v1/pull/a/readme.txt?format=json" > "$WORK/s3a.json"
node -e 'const j=JSON.parse(require("fs").readFileSync(process.env.WORK+"/s3a.json","utf8")); console.log(JSON.stringify({connId:j.connId,handshakes:j.handshakes},null,2));'
C1="$(json_field "$WORK/s3a.json" connId)"
assert_eq "3a initial connId" "C1" "$C1"

echo; echo "--- 3b) 跨域名取 repo-b 并注入 421（?fault=421）---"
curl -s "${CURL_TLS[@]}" "$BASE_URL/api/v1/pull/b/readme.txt?format=json&fault=421" > "$WORK/s3b.json"
pp < "$WORK/s3b.json"
R_CONN="$(json_field "$WORK/s3b.json" connId)"
R_HS="$(json_field "$WORK/s3b.json" handshakes)"
R_ATTEMPTS="$(json_field "$WORK/s3b.json" attempts)"
R_STATUSES="$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(JSON.stringify(j.originStatuses))' "$WORK/s3b.json")"
assert_eq "3b attempts" "2" "$R_ATTEMPTS"
assert_eq "3b origin statuses trace" "[421,200]" "$R_STATUSES"
assert_eq "3b retry handshake count" "1" "$R_HS"
if [[ "$R_CONN" != "$C1" ]]; then echo "  PASS: retry used a new dedicated connection ($R_CONN != $C1)"; else echo "  FAIL: retry reused $C1"; FAIL=1; fi

echo; echo "--- 3c) 再取 repo-b（应走专用 C2，0 握手，不再 421）---"
curl -s "${CURL_TLS[@]}" "$BASE_URL/api/v1/pull/b/readme.txt?format=json" > "$WORK/s3c.json"
B2_CONN="$(json_field "$WORK/s3c.json" connId)"
B2_HS="$(json_field "$WORK/s3c.json" handshakes)"
assert_eq "3c repo-b now on dedicated conn" "$R_CONN" "$B2_CONN"
assert_eq "3c repo-b handshakes" "0" "$B2_HS"

echo; echo "--- 3d) 再取 repo-a（原 C1 照常服务，仅避开 repo-b）---"
curl -s "${CURL_TLS[@]}" "$BASE_URL/api/v1/pull/a/readme.txt?format=json" > "$WORK/s3d.json"
A2_CONN="$(json_field "$WORK/s3d.json" connId)"
A2_HS="$(json_field "$WORK/s3d.json" handshakes)"
assert_eq "3d repo-a still on original C1" "$C1" "$A2_CONN"
assert_eq "3d repo-a handshakes" "0" "$A2_HS"

echo; echo "--- 3e) 最终连接池状态（C1.avoidedDomains 含 repo-b；C2 SNI=repo-b）---"
curl -s "${CURL_TLS[@]}" "$BASE_URL/api/v1/pool" > "$WORK/pool3.json"
node -e '
const p=JSON.parse(require("fs").readFileSync(process.env.WORK+"/pool3.json","utf8"));
console.log("totalConnections=",p.totalConnections,"stats=",JSON.stringify(p.stats));
for (const c of p.connections) console.log(JSON.stringify({id:c.id,state:c.state,servername:c.servername,remoteAddress:c.remoteAddress,certNames:c.certNames,avoidedDomains:c.avoidedDomains,activeStreams:c.activeStreams}));
const c1=p.connections.find(c=>c.id==="'$C1'"); const c2=p.connections.find(c=>c.id==="'$R_CONN'");
let bad=false;
if (!c1 || !c1.avoidedDomains.includes("repo-b.internal")) { console.log("FAIL: C1 did not avoid repo-b"); bad=true; }
if (!c1 || c1.servername!=="repo-a.internal") { console.log("FAIL: C1 SNI changed"); bad=true; }
if (!c2 || c2.servername!=="repo-b.internal") { console.log("FAIL: C2 is not SNI=repo-b"); bad=true; }
if (p.totalConnections!==2) { console.log("FAIL: expected exactly 2 connections after 421 flow"); bad=true; }
process.exit(bad?1:0);
'
POOL3_RC=$?
[[ "$POOL3_RC" -eq 0 ]] && echo "  PASS: avoidance + dedicated SNI + cap invariants" || FAIL=1

echo
echo "########################################################################"
if [[ "$FAIL" -eq 0 ]]; then
  echo "# DEMO OK: 跨域名复用 / 连接繁忙 / 421 重试与避让 全部核对通过"
else
  echo "# DEMO FAILED: 见上方 FAIL 行（详细 JSON 保存在 $WORK）"
fi
echo "# 源站侧证据: docker compose logs origin   （本地运行见 test-output/origin.log）"
echo "# 代理侧日志: docker compose logs proxy    （本地运行见 test-output/proxy.log）"
echo "########################################################################"
exit "$FAIL"
