# pkg-pull — HTTP/2 只读回源代理（两个内网包库）

用 Node.js（仅内置模块，**零依赖**）实现的 HTTP/2 只读回源 API，附带一个本地
HTTPS/HTTP2 源站，模拟两个内网包库 `repo-a.internal` / `repo-b.internal`。
除单文件流式取件外，新增**批量取件 API** `POST /api/v1/batch-pull`（最多 8 项，
沿用同一连接池回源，返回逐件核对长度与 SHA-256 后的流式 tar，包尾清单逐项给出
入包路径或失败原因，支持客户端取消与暂存清理）。
连接池实现了「合格连接优先复用 → 跨域名 DNS + TLS 证书 SAN 双闸门 → 421 专用
SNI 连接重试一次 → 原连接按域名避让」的完整策略，且**握手中 + 已建连接合计
最多 2 条**。

```
                         客户端 (curl / scripts/demo.sh / scripts/selftest.mjs)
                                          │  HTTPS + HTTP/2 (TLS, 同一 demo 证书)
                                          ▼
                     ┌──────────────────────────────────────────────┐
                     │  proxy  src/proxy.js  (:8080, HTTP/2 over TLS)│
                     │  路由 /api/v1/pull/<repo>/<file>             │
                     │  POST /api/v1/batch-pull (1..8 -> 流式 tar)   │
                     │  src/batch.js: 落盘 spool + 长度/SHA-256 核对 │
                     │  包尾 batch-manifest.json；取消即撤件/关流/清理│
                     │  ConnectionPool (src/pool.js)                │
                     │   · 流名额计数 (remote SETTINGS 与配置取小)    │
                     │   · 全局上限 2 (connecting + ready)           │
                     │   · 跨域闸门: DNS 地址 == 远端地址            │
                     │              且已校验证书 SAN 覆盖目标域      │
                     │   · 421 → avoid(domain) + 专用 SNI 新连接重试│
                     └───────────────┬──────────────────────────────┘
                                     │  HTTPS + HTTP/2 GET (只读)
                                     │  SNI = 目标域名；可复用会话覆盖 :authority
                                     ▼
                     ┌──────────────────────────────────────────────┐
                     │  origin src/origin.js (:8443, HTTP/2 over TLS)│
                     │  单源站 + 两个 Docker DNS 别名:               │
                     │    repo-a.internal → data/repo-a             │
                     │    repo-b.internal → data/repo-b             │
                     │  一张 CA 签发、SAN 含两域的证书               │
                     │  maxConcurrentStreams=2, 可注入延迟/421       │
                     └──────────────────────────────────────────────┘
```

## 快速开始（Docker Compose，推荐）

需要 Docker + Docker Compose v2。

```bash
docker compose up -d --build      # 构建镜像并启动 origin + proxy（首次会在镜像内生成证书）
docker compose ps                 # 两个服务均应 healthy
```

代理 API 发布在宿主机 `https://127.0.0.1:18080`，源站调试端口 `https://127.0.0.1:18443`。

跑三个场景的 curl 演示（自动探测 18080/8080；没有 CA 时自动用 `-k`）：

```bash
./scripts/demo.sh
# 或指定 CA 做严格证书校验（从镜像里取出 CA）：
mkdir -p certs && docker compose cp proxy:/app/certs/ca.pem certs/ca.pem
CA_FILE=./certs/ca.pem BASE_URL=https://127.0.0.1:18080 ./scripts/demo.sh
```

运行完整断言套件（在 Compose 网络内访问 `https://proxy:8080`，证书 SAN 含
`proxy`，由镜像内 CA 严格校验）：

```bash
docker compose run --rm tester          # 单文件拉取/连接池/421：68 项断言
docker compose run --rm batch-tester    # 批量 tar API：68 项断言（含取消清理）
```

宿主机上跑批量 API 的 curl 演示（解包核对同名文件/缺件/断流/校验失败 + 取消试跑）：

```bash
./scripts/batch-demo.sh                 # 自动探测 18080/8080，产物在 test-output/batch/
```

查看源站/代理日志（含每条请求的 SNI、`:authority`、源站连接号、421 证据）：

```bash
docker compose logs -f origin
docker compose logs -f proxy
docker compose down -v
```

## 无 Docker 时的本地自测（本仓库已实测）

沙箱/本机没有 Docker 时，用同一套源码直接跑（脚本会生成证书与夹具，并用
`PROXY_HOST_MAP` 把两个域名映射到 `127.0.0.1` 作为 DNS 测试缝；Compose 路径
则走 Docker 内嵌 DNS 的真实别名解析）：

```bash
npm run local          # = scripts/run-local-selftest.sh
```

该脚本依次启动 `src/origin.js`（:8443）与 `src/proxy.js`（:8080），等待健康后
依次运行 `scripts/selftest.mjs`（68 项断言）、`scripts/demo.sh`（15 项核对）、
`scripts/batch-selftest.mjs`（批量 tar API 68 项断言）和 `scripts/batch-demo.sh`
（curl 批量取件 + 解包核对 55 项 + 取消试跑 11 项），日志与输出保存在
`test-output/`（批量暂存目录 `test-output/batch-staging/`，每批结束即清空），
结束自动清理进程。

手动分步：

```bash
npm run certs          # openssl 生成 certs/ca.pem, certs/server.crt, certs/server.key
npm run fixtures       # 生成 data/repo-{a,b} 下的 readme/manifest/真实 tar.gz 包
# 终端 1：
CERT_DIR=$PWD/certs ORIGIN_HOST=127.0.0.1 ORIGIN_DELAY_MS=250 \
  node src/origin.js
# 终端 2：
CERT_DIR=$PWD/certs PROXY_HOST=127.0.0.1 \
  REPO_A_DOMAIN=repo-a.internal REPO_B_DOMAIN=repo-b.internal \
  PROXY_HOST_MAP='repo-a.internal=127.0.0.1,repo-b.internal=127.0.0.1' \
  POOL_MAX_CONNECTIONS=2 POOL_MAX_STREAMS_PER_CONN=1 ORIGIN_DELAY_MS 不用于 proxy \
  node src/proxy.js
# 终端 3：
BASE_URL=https://127.0.0.1:8080 CA_FILE=$PWD/certs/ca.pem node scripts/selftest.mjs
BASE_URL=https://127.0.0.1:8080 CA_FILE=$PWD/certs/ca.pem ./scripts/demo.sh
```

## API 一览

所有接口均为只读回源或池管理/观测；代理对源站只发 `GET`/`HEAD`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/healthz` | 健康检查 + 池快照 |
| GET | `/api/v1` | 接口索引 |
| GET | `/api/v1/pool` | 连接池状态：每条连接的编号、SNI、远端地址、证书 SAN、容量/活跃流、避让域；附两个域名的实时 DNS 解析对照 |
| POST | `/api/v1/admin/pool/reset` | 关闭并清空连接池、重置编号与统计（演示/测试用） |
| GET | `/api/v1/pull/<repo>/<file>` | 回源取件，流式返回文件字节，并带元数据响应头 |
| GET | `/api/v1/pull/<repo>/<file>?format=json` | JSON 信封：元数据 + `sha256` + `contentBase64` |
| GET | `/api/v1/pull/<repo>/<file>?fault=421` | 让源站对**首次跨域尝试**注入 421，演示重试分支 |
| POST | `/api/v1/batch-pull` | **批量取件（最多 8 项）**：逐项回源、收齐后核对长度与 SHA-256，合格文件流式打入 tar，包尾 `batch-manifest.json` 逐项给入包路径或失败原因；支持客户端取消与暂存清理（别名 `/api/v1/pull-batch`、`/api/v1/batch`） |
| GET | `/api/v1/batch/jobs` | 最近 20 个批次的记录（逐项状态、`cancelled`、`stagingCleaned`），用于核对取消/清理 |

`<repo>` 为 `a`（`repo-a.internal` → `data/repo-a`）或 `b`（`repo-b.internal`
→ `data/repo-b`）。文件名仅允许 `[A-Za-z0-9._-]` 且为单层，拒绝路径穿越。

### 回包中的三项必备信息

原始流式响应通过响应头给出（HTTP/2 头名小写）：

```
x-proxy-conn-id: C1            # 最终服务本次取件的连接编号
x-proxy-conn-ids: C1,C2        # 本次实际用过的全部连接（含 421 首试）
x-proxy-handshakes: 1          # 本次取件触发的 TLS 握手次数
x-proxy-fetch-ms: 265          # 取件用时（ms，从请求开始到源站响应头）
x-proxy-attempts: 2            # 源站尝试次数
x-proxy-retried: 1
x-proxy-trace: [{"attempt":1,"connId":"C1","status":421,...}]
```

`?format=json` 响应体对应字段：`connId` / `connIds` / `handshakes` / `fetchMs`
/ `attempts` / `retried` / `originStatuses` / `trace`。

### 手工试跑示例

```bash
# 场景 1：跨域名复用（先 A 后 B，第二次 connId 相同、handshakes=0）
curl --cacert certs/ca.pem -s https://127.0.0.1:18080/api/v1/pull/a/readme.txt?format=json
curl --cacert certs/ca.pem -s https://127.0.0.1:18080/api/v1/pull/b/readme.txt?format=json

# 场景 2：连接繁忙（4 个并发；每连接 1 流名额、上限 2 连接）
for i in 1 2 3 4; do
  curl --cacert certs/ca.pem -D - -o /tmp/p$i.bin \
    https://127.0.0.1:18080/api/v1/pull/a/alpha-fat-1.2.0.tgz &
done; wait

# 场景 3：421 → C2(SNI=repo-b) 专用重试；随后 B 走 C2、A 仍走 C1
curl --cacert certs/ca.pem -s 'https://127.0.0.1:18080/api/v1/pull/b/readme.txt?format=json&fault=421'
curl --cacert certs/ca.pem -s https://127.0.0.1:18080/api/v1/pull/b/readme.txt?format=json
curl --cacert certs/ca.pem -s https://127.0.0.1:18080/api/v1/pull/a/readme.txt?format=json

# 观测池与 DNS/证书闸门数据
curl --cacert certs/ca.pem -s https://127.0.0.1:18080/api/v1/pool | jq .
```

## 批量取件 API（隔离网构建机归档依赖）

为「隔离网构建机靠归档带入依赖」的场景新增 `POST /api/v1/batch-pull`：一次请求
最多 **8 项**，每项写明包库与文件名；代理沿用同一个连接池回源，返回**流式 ustar
tar**（零依赖手写 tar  writer，带背压）。

### 请求

```bash
curl --cacert certs/ca.pem -X POST https://127.0.0.1:18080/api/v1/batch-pull \
  -H 'content-type: application/json' \
  --data @scripts/batch-request.json -o batch.tar
```

```json
{
  "items": [
    { "repo": "a", "file": "readme.txt" },
    { "repo": "b", "file": "readme.txt" },
    { "repo": "a", "file": "alpha-core-1.2.0.tgz" },
    { "repo": "a", "file": "missing-package-9.9.9.tgz" }
  ]
}
```

- `repo` 接受 `a`/`b`（与单文件路由一致）、`repo-a`/`repo-b`、
  `repo-a.internal`/`repo-b.internal` 或标签 `alpha`/`beta`，统一规范化。
- `file` 与单文件接口使用同一个 `safeFileName()`：仅 `[A-Za-z0-9._-]` 单层文件名，
  拒绝路径穿越。
- 请求级错误（体不是 JSON、`items` 非数组、空批、**超过 8 项**、元素不是对象）
  在写出 tar 头之前返回 `400` JSON（`invalid_json_body` /
  `invalid_batch_items` / `empty_batch` / `batch_too_many_items` / `invalid_item`）。
  单项的包库/文件名问题以及回源/校验问题不拒绝整批，而是记入包尾清单。
- 每项可选测试缝 `fault`：`421`（走与单文件相同的专用 SNI 重试）、`truncate`
  （源站只发约 40% 字节后重置流）、`corrupt`（在途翻转 1 字节但仍给真实哈希）、
  `badsha`（字节完好但谎报 SHA-256）、`slow`（响应头前额外延迟，可用 `delayMs`
  覆盖，上限 30s）。

### tar 布局与包尾清单

- 合格文件的归档路径为 `<repoDir>/<file>`，其中 `repoDir` 固定为 `repo-a` /
  `repo-b`（与 `data/repo-a`、`data/repo-b` 对应）。**同名文件按包库分目录**：
  例如 `repo-a/readme.txt` 与 `repo-b/readme.txt` 共存且内容各自正确。
- 每件先在批次暂存目录里**落盘 spool**，边收边计数、边算 SHA-256（分块
  Transform，内存占用与文件大小无关）；收齐后核对源站响应头给出的
  `content-length` 与 `x-origin-sha256`（源站对每个文件都给这两个值）：
  - 字节数 != 源站长度 → `length_mismatch`；
  - 流中断/管道错误 → `origin_stream_interrupted`；
  - 哈希不一致 → `sha256_mismatch`（HTTP 语义记 422，仅清单记录）；
  - 源站非 2xx（如缺件 404）→ `origin_http_<status>`（缺件即 `origin_http_404`）。
  只有全部通过的文件才写入 tar；失败件不入包。
- 合格件**核验通过即入包**，tar 条目顺序是完成顺序而非请求顺序；tar 写链串行化
  并处理 HTTP/2 背压。
- 最后一个 tar 条目是 `batch-manifest.json`（包尾清单，随后是 tar 两个零块），
  顶层含 `batchId/total/okCount/failedCount/cancelled/items[]`；每项给出
  `index/status/tarPath/bytes/originLength/sha256/originSha256/verified/connIds/
  attempts/fetchMs`，失败或取消时给 `error: {code,status,message}`。
- 响应头带 `x-batch-id`、`x-batch-total`、`x-batch-manifest: batch-manifest.json`
  与 `content-disposition: attachment; filename="<batchId>.tar"`。

### 取消与暂存清理

- 客户端断开（curl Ctrl-C / `--max-time`、Node `req.destroy()`、RST_STREAM）时，
  代理在响应 `close` 上把本批 `AbortController` 置中止：**尚未开始的 worker 项
  标记 cancelled 不再取件**；池等待通过 `AbortSignal` 立即退出
  （`POOL_ACQUIRE_ABORTED`）；本批已发出的上游 HTTP/2 流（含仍在等响应头的慢
  请求）与正在泵 tar 的文件流全部 destroy；不再写清单与 tar 结束块。
- 每个批次使用独立暂存目录 `$BATCH_STAGING_DIR/<batchId>/`（默认
  `os.tmpdir()/pkg-pull-batch/<batchId>/`）。无论正常完成还是取消，`finally`
  都递归删除该目录；注册表记录 `stagingCleaned`。
- `GET /api/v1/batch/jobs` 返回最近 20 个批次的公开记录，可核对取消结果与清理
  标志；取消后连接池槽位随上游流 `close` 释放，后续取件正常。

### 试跑与核对脚本

```bash
# 一键：发 8 项标准批次（5 合格 + 缺件 + 断流 + 校验失败），
#       保存/列出/解包 tar，55 项解包核对，再跑取消试跑（11 项核对）
./scripts/batch-demo.sh

# 仅断言套件（68 项：校验/上限/tar/清单/同名分目录/校验失败/别名/8 项边界/取消清理）
BASE_URL=https://127.0.0.1:8080 CA_FILE=$PWD/certs/ca.pem \
  BATCH_STAGING_DIR=$PWD/test-output/batch-staging node scripts/batch-selftest.mjs

# 单独试跑取消（慢批次 1.2s 后销毁请求，轮询 jobs 核对 cancelled+stagingCleaned+磁盘）
BASE_URL=https://127.0.0.1:8080 CA_FILE=$PWD/certs/ca.pem node scripts/batch-cancel.mjs

# 手工 curl 取消（curl 退出码 28 即按时中断；随后查批次记录）
curl --cacert certs/ca.pem --max-time 1 -X POST -H 'content-type: application/json' \
  --data @scripts/batch-cancel-request.json https://127.0.0.1:18080/api/v1/batch-pull
curl --cacert certs/ca.pem https://127.0.0.1:18080/api/v1/batch/jobs | jq .
```

标准请求体见 `scripts/batch-request.json`（8 项），取消试跑请求体见
`scripts/batch-cancel-request.json`（含 `fault:"slow", delayMs:6000`）。
`scripts/batch-verify.mjs` 是解包核对器（被 `batch-demo.sh` 调用，也可单独
`node scripts/batch-verify.mjs test-output/batch`）。

## 策略与需求对照

1. **优先复用有空闲流名额的合格连接**：`ConnectionPool._select()` 只选
   `state=ready`、`capacity-active>0`、未被该域避让的连接；同 SNI 连接优先，
   跨域候选次之（`src/pool.js`）。容量取源站 `SETTINGS_MAX_CONCURRENT_STREAMS`
   与 `POOL_MAX_STREAMS_PER_CONN` 的较小值；槽位在租约授予时即预留，流关闭时释放。
2. **跨域名双闸门**：`acquire()` 先 `resolveAddresses(target)`，复用时
   `_evaluate()` 要求 `normalizeIp(session.socket.remoteAddress)` 命中解析地址，
   且 `extractCertNames(getPeerCertificate())`（SAN/CN）经 `certCoversHost()`
   覆盖目标域；连接还必须 `socket.authorized !== false`（以私有 CA 严格校验）。
   `/api/v1/pool` 的 `resolution` 段把 DNS 结果与每条连接的 `remoteAddress`
   并排暴露，便于核对。
3. **421 一次性专用重试**：首次跨域请求收到 421 后，`pool.markAvoid(C1, domain)`
   把该域加入 C1 的 `avoid` 集合；随后 `acquire({dedicated:true})` 新开一条
   `servername=目标域名` 的连接（严格证书校验）重试一次。重试不再携带故障注入
   头，正常返回文件。
4. **原连接按域避让**：`avoid` 是「连接 × 域名」集合；C1 对 `repo-b` 不再候选，
   但 `repo-a`（同 SNI）照常复用；新 B 连接成为 B 的专用连接。
5. **繁忙等待/另开 + 总量上限 2**：新连接在发起时即计入 `liveCount()`
   （connecting 与 ready 都算）；`liveCount < maxConnections` 才另开，否则请求
   进入 `_waitTick` 等待流释放/连接关闭的广播并重试选择；超时由
   `POOL_REQUEST_TIMEOUT_MS` 控制。
6. **回包可观测**：连接编号、握手次数（按本次 pull 累计）、取件用时、尝试次数、
   轨迹同时出现在响应头与 JSON 体；代理/源站各有一行结构化 JSON 日志。

## 421 是怎么模拟的

真实的 421（RFC 7540 §9.1.2 Misdirected Request）通常由源站按「连接的 SNI/
vhost 绑定」策略返回。本演示源站在正常模式下把两个同 IP、同证书 SAN 的域名
视为可合并（因此跨域复用成功，可演示场景 1）；为确定性地演练 421 分支，源站
支持两种触发方式：

- 请求带 `?fault=421` 或头 `x-test-misdirect: 1`（仅作用于代理的首次尝试，
  见 `src/proxy.js` 中 `fault && attempt === 1`），源站返回 421 JSON；
- 或设置 `ORIGIN_STRICT_SNI=1`，源站对 `:authority` 主机与 TLS SNI 不一致的
  请求自然返回 421（此时跨域复用首试必然 421，同样走重试与避让）。

## 配置项（环境变量）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `CERT_DIR` | `./certs` | 含 `ca.pem` / `server.crt` / `server.key` |
| `PROXY_HOST` / `PROXY_PORT` | `0.0.0.0` / `8080` | 代理前端 HTTPS/HTTP2 监听 |
| `ORIGIN_HOST` / `ORIGIN_PORT` | `0.0.0.0` / `8443` | 源站监听 |
| `REPO_A_DOMAIN` / `REPO_B_DOMAIN` | `repo-a.internal` / `repo-b.internal` | 两个包库域名 |
| `POOL_MAX_CONNECTIONS` | `2` | 全局连接上限（握手中+已建） |
| `POOL_MAX_STREAMS_PER_CONN` | `4` | 每连接流名额上限（再与源站 SETTINGS 取小；Compose 设为 1 以便演示繁忙） |
| `POOL_REQUEST_TIMEOUT_MS` | `15000` | 等待槽位/握手超时 |
| `ORIGIN_MAX_CONCURRENT_STREAMS` | `4` | 源站 HTTP/2 SETTINGS |
| `ORIGIN_DELAY_MS` | `0` | 源站响应前延迟（Compose/本地自测设 250ms） |
| `ORIGIN_STRICT_SNI` | 未设 | `1` 时按 SNI 严格绑定 authority，自然产生 421 |
| `PROXY_HOST_MAP` | 空 | 测试缝：`domain=ip,domain=ip` 同时驱动 DNS 判定与建连 lookup |
| `BATCH_MAX_ITEMS` | `8` | 批量取件每批最多项数（任务要求上限 8） |
| `BATCH_CONCURRENCY` | `4` | 单批内同时进行的取件/落盘 worker 数（源站连接/流上限仍由连接池约束） |
| `BATCH_STAGING_DIR` | `$TMPDIR/pkg-pull-batch` | 批次暂存根目录；每批一个 `<batchId>/` 子目录，完成/取消后删除（Compose 设为 `/tmp/pkg-pull-batch`） |

## 目录结构

```
src/config.js          配置、DNS/IP/证书 SAN 纯函数、文件名校验、host-map 解析缝
src/pool.js            ConnectionPool：资格判定、槽位、上限、等待队列、421 避让/专用重试（等待支持 AbortSignal）
src/origin-client.js   共享的连接池单例 + 单次源站 GET 编排（单文件与批量 API 共用）
src/proxy.js           前端 HTTP/2 TLS API、路由、单文件两次尝试编排、元数据回包、挂载批量路由
src/batch.js           批量 API：请求校验、并发取件、落盘 spool、长度/SHA-256 核对、流式 ustar 写入、
                       包尾清单、取消撤件/关流、暂存清理、批次作业注册表
src/origin.js          本地 HTTPS/HTTP2 包库源站（双域路由、421/truncate/corrupt/badsha/slow 故障夹具、延迟/流设置）
scripts/gen-certs.sh   生成演示 CA 与双域 SAN 服务器证书（Docker 构建时也执行）
scripts/gen-fixtures.mjs  生成确定性夹具（含真实 ustar+gzip 包与校验和）
scripts/healthcheck.mjs Compose/本地健康检查
scripts/selftest.mjs   68 项端到端断言（含纯函数单测，单文件拉取/池/421）
scripts/demo.sh        三场景 curl 演示 + 15 项内置核对
scripts/batch-request.json        标准 8 项批量请求（5 合格 + 缺件 + 断流 + 校验失败）
scripts/batch-cancel-request.json  取消试跑请求（慢件 delayMs=6000）
scripts/batch-lib.mjs  批量测试共用的 HTTP/2 客户端、最小 tar 读取器、作业轮询
scripts/batch-selftest.mjs  批量 API 68 项端到端断言（tar/清单/同名分目录/失败原因/8 项边界/取消清理）
scripts/batch-verify.mjs    解包核对器（字节与校验和、同名文件、清单失败项）
scripts/batch-cancel.mjs    取消试跑 prober（销毁请求并核对 jobs 注册表与磁盘清理）
scripts/batch-demo.sh  批量 curl 演示 + 解包核对 + 取消试跑
scripts/run-local-selftest.sh  无 Docker 时一键起栈+四套测试/演示+清理
Dockerfile             单一镜像（origin/proxy/tester/batch-tester 共用，启动命令不同）
docker-compose.yml     origin(双 DNS 别名)+proxy+tester+batch-tester(profile=test)
data/repo-a|b/         两个包库的夹具文件
```

## 测试

- `node scripts/selftest.mjs`：对运行中的栈断言三大场景与不变量（连接编号、
  握手计数、上限采样、`[421,200]` 轨迹、避让状态、校验和、响应头、错误处理、
  纯函数闸门）。Compose 中用 `docker compose run --rm tester`。
- `./scripts/demo.sh`：面向人的请求演示，末尾用 node 对关键不变量做 PASS/FAIL
  核对并以退出码反映结果。
- `node scripts/batch-selftest.mjs`：批量 tar API 的 68 项断言（请求校验与 8 项
  上限、8 项混合批次的 tar 结构与包尾清单、同名文件按 `repo-a/`、`repo-b/`
  分目录、字节/哈希逐件核对、缺件/断流/校验失败原因、仓库别名、恰好 8 项边界、
  客户端取消后的作业状态与暂存清理、取消后连接池恢复）。Compose 中用
  `docker compose run --rm batch-tester`。
- `./scripts/batch-demo.sh`：curl 实跑标准 8 项批次，`tar` 解包后由
  `scripts/batch-verify.mjs` 做 55 项核对，并运行 `scripts/batch-cancel.mjs`
  做取消试跑（11 项核对）。
- `npm run local`：无 Docker 时一键执行上述全部四套测试/演示（本仓库沙箱已实测，
  结果见 [`REPORT.md`](./REPORT.md)）。
- 最近一次在本仓库沙箱（Node v22.23.4、无 Docker）的实测结果见
  [`REPORT.md`](./REPORT.md)。
