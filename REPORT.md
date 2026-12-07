# 交付报告：批量取件 API（流式校验 tar + 取消/清理）

日期：2026-12-07　分支：`main`（工作区改动，**未提交**——用户未要求 commit）
运行环境：Linux 7.0.0-42-generic x86_64 容器；Node `v22.23.4`、npm `10.9.9`、
openssl `3.0.22`、GNU tar `1.34`、curl/jq 可用；**无 docker / podman / sudo**。

本次任务在既有「HTTP/2 双内网包库只读回源代理 + 连接池 + 本地源站」基线之上，
新增**批量取件 API**，并对既有单文件链路做了等价重构与全量回归。基线的 68 项
断言与 15 项 demo 核对在重构后仍然全绿。

## 1. 任务要求与交付对应

| 要求（原话要点） | 落地位置 | 实测 |
| --- | --- | --- |
| 加批量取件 API，最多 8 项，每项写明包库和文件名 | `POST /api/v1/batch-pull`（别名 `/api/v1/pull-batch`、`/api/v1/batch`）；请求体 `{"items":[{repo,file},...]}`；`BATCH_MAX_ITEMS=8` | 9 项 → 400 `batch_too_many_items`；恰好 8 项 → 200 全 ok（B0/B3 断言） |
| 代理沿用现有连接池回源 | 新增 `src/origin-client.js` 持有**唯一** `ConnectionPool` 单例；`src/proxy.js` 与 `src/batch.js` 都经 `originAttempt()` 走同一池/槽位/421 避让/reset | 批量请求日志 `connId=C1/C2`；批量后池 `totalConnections<=2`、`activeStreams=0`；reset 端点同时重置两条链路 |
| 返回流式 tar | `src/batch.js` 内零依赖 ustar 写入器 `TarStreamWriter`（512 字节头、校验和、填充、`drain` 背压）；响应 `content-type: application/x-tar`，边取边写 | curl 在取消前已收到 1024 字节；12MB 文件 0.57s 流式回传；`tar tvf`/`tar xf` 正常，内层 `.tgz` 可 `tar tzf` |
| 每件收齐后核对源站给出的长度和 SHA-256，通过才入包 | 每件落盘 spool（分块 Transform 计数+哈希），收齐后比对响应头 `content-length` 与 `x-origin-sha256`；通过才由串行 tar 链写入 | 缺件 404、`truncate` 断流、`corrupt` 翻字节三种失败均未入包；5 个合格件哈希与 `data/` 夹具逐字节一致 |
| 同名文件按包库分目录 | tar 路径 `<repoDir>/<file>`，`repoDir` 规范化为 `repo-a`/`repo-b`（接受 `a`/`repo-a`/`repo-a.internal`/`alpha` 等别名） | `repo-a/readme.txt` 与 `repo-b/readme.txt` 共存、内容分别为 ALPHA/BETA marker；`repo-a/manifest.json`、`repo-b/manifest.json` 同理 |
| 缺件/回源中断/校验失败时余项照常入包，包尾清单逐项给路径或原因 | 失败只记 item 记录；`batch-manifest.json` 作为**最后一个 tar 条目**，每项含 `status/tarPath` 或 `error.code/message` | 标准 8 项批次 = 5 ok + 3 failed，tar 恰含 5 文件 + 清单；清单末位；`batch-verify.mjs` 55 项核对全过 |
| 合格文件可先发，入包顺序不限，缓冲内存不随文件大小增长 | worker 完成即把已核验 staging 文件挂到串行 tar 写链（完成顺序≠请求顺序）；源→staging→tar 全程分块流，无整文件 Buffer 聚合 | 12MiB 单件批次代理 RSS 68,776→73,196 KB（+4.4MB，V8/TLS 基线波动量级），结果逐字节正确 |
| 客户端取消时撤掉本批待发取件、关闭本批仍在读的流 | 每批 `AbortController` + 有界 worker 游标；取消后未开始项标 cancelled；`pool.acquire` 等待支持 `AbortSignal`；`originAttempt` 把 signal 接到上游流 destroy（含等响应头窗口）；tar 泵随 signal 销毁读流 | 程序化取消与 `curl --max-time 1` 均验证：慢件 `cancelled`、作业 `cancelled=true`、上游源站日志 `request-aborted`、取消后普通 pull 与池槽位正常 |
| 完成或取消都清理暂存 | 每批独立目录 `$BATCH_STAGING_DIR/<batchId>/`；handler `finally` 递归删除；注册表记 `stagingCleaned`；`GET /api/v1/batch/jobs` 可查 |  harness 跑完 `batch-staging/` 内 0 个条目；取消作业 `stagingCleaned=true` 且磁盘目录不存在 |
| 用 Docker Compose 启动 | `docker-compose.yml` 的 proxy 增加 `BATCH_STAGING_DIR=/tmp/pkg-pull-batch` 等；新增 `batch-tester`（profile `test`）跑 `scripts/batch-selftest.mjs`；Dockerfile 整目录 COPY `scripts/ src/ data/`，新文件自动入镜像 | YAML 经 `yaml@2` 真实解析通过，4 服务/命令/环境/网络结构正确；**本机无 Docker，未实际 `compose up`**（见第 5 节） |
| 附能解包核对同名文件和断流缺件、也能试跑取消的 API 请求 | `scripts/batch-request.json`（8 项标准请求）、`scripts/batch-cancel-request.json`（慢件取消请求）、`scripts/batch-demo.sh`（curl+解包+核对+取消）、`scripts/batch-verify.mjs`、`scripts/batch-cancel.mjs` | `./scripts/batch-demo.sh` 退出 0：解包核对 55/0、取消 prober `CANCEL PATH OK` |
| 交付前核对改动并自测，据实说明 | 全部 JS `node --check`、全部 sh `bash -n`；完整 `npm run local` 四阶段全绿；本报告 + 最终汇报 | 见第 3、4 节 |

## 2. 实现内容

### 2.1 新增 `src/batch.js`（批量编排 + tar + 作业注册表，约 740 行）

- **请求校验分层**：请求级契约错误（体非 JSON、顶层非对象、`items` 非数组、
  0 项、>8 项、元素非对象、body >256KiB）在 `writeHead(200)` 之前返回 400 JSON；
  单项的 repo 无法识别、文件名非法、回源失败、长度/哈希不符都转为清单里的失败项，
  不影响其余项。
- **仓库规范化 `normalizeRepo()`**：`a/b`、`repo-a/repo-b`、
  `repo-a.internal/repo-b.internal`、标签 `alpha/beta` 均映射到 `config.repos`，
  tar 目录统一用 `repo-<id>`。
- **流式 ustar 写入器 `TarStreamWriter`**：手写 512 字节 ustar 头（含校验和、
  `ustar\0` magic、确定性 mtime=0、`pkg-pull` owner），`addFileFromPath()` 用
  `fs.createReadStream` + `for await` 分块写并在每块间处理 `res.write()` 背压
  （`drain`/`close`/abort 竞速），自动补 512 对齐块；`addBuffer()` 写清单；
  `finish()` 写两个零块。
- **每件流水线 `processItem()`**：
  1. 经共享 `originAttempt()` 发 GET（支持 `faultMode/delayMs/attempt/signal`）；
     收到 421 时与单文件链路同策略：`pool.markAvoid()` + 排空 421 体 +
     `attempt=2` 专用 SNI 新连接重试一次（重试不带故障）。
  2. 非 2xx：排空至多 64KiB 错误体并解析 `error/reason/message`，记
     `origin_http_<status>`（缺件即源站 404）。
  3. 2xx：`stream.pipeline(originReq → 计数/哈希 Transform → 暂存写流)`，
     字节计数与 `sha256` 分块更新；暂存路径 `<stagingDir>/<index>-<file>`。
  4. 收齐后四项核对：管道是否出错（`origin_stream_interrupted`）、
     `content-length` 是否存在且 `bytes===advertisedLength`（`length_mismatch`）、
     `x-origin-sha256` 是否存在、`computed===advertised`（`sha256_mismatch`）。
  5. 全部通过才把 `{tarName: repo-<id>/<file>, stagingPath, size}` 交给
     `emitVerified()`；tar 写链 `chain` 串行化、失败不阻断后续条目，写完即删
     该件暂存。
- **并发与顺序**：`BATCH_CONCURRENCY`（默认 4）个 worker 通过共享 cursor 取项；
  源站侧并发仍由连接池全局上限 2 与每连接流名额（Compose/本地自测为 1，源站
  SETTINGS=2）约束排队。tar 条目按核验完成顺序落盘，请求顺序只体现在清单 `index`。
- **取消**：响应头立即发出（含 `x-batch-id/x-batch-total`）；`res`/`req` 的
  `close` 在 `!res.writableEnded` 时触发 `job.cancelled=true` +
  `AbortController.abort()` + destroy 已登记的活动上游流。worker 循环在取新项前
  检查中止标志；池等待、握手等待、响应头等待、tar 泵均响应 abort。取消后不写
  清单/结束块，handler `finally` 删除整批暂存目录并置 `stagingCleaned`。
- **作业注册表**：内存保留最近 20 个批次的公开快照（`listBatchJobs()`），
  `GET /api/v1/batch/jobs` 输出逐项状态/路径/哈希/错误码与 `cancelled/
  stagingCleaned`，供测试与运维核对。

### 2.2 重构 `src/origin-client.js`（新增，约 150 行）

- 把原 `proxy.js` 内的 CA 加载与 `new ConnectionPool({ca})` 提为**进程级单例
  `pool`**，单文件路由与批量路由共用；`POST /api/v1/admin/pool/reset` 因此对
  两条链路同一生效。
- `originAttempt()` 承接原 `attemptOrigin()` 的全部行为（租约、`readyPromise`、
  `:authority`、故障头、流关闭释放槽位），并新增：`faultMode`（查询串
  `?fault=<mode>`）、`misdirect`（旧的 `x-test-misdirect` 头形式）、
  `delayMs`（`x-test-delay-ms`）、`signal`（透传池 acquire；握手与响应头等待
  可中止；abort 时 destroy 上游流）。
- 修复了自测中发现的一个取消挂起：客户端侧 `originReq.destroy()`（无 error）
  只触发 `close` 不触发 `error`，旧的响应头 Promise 只听 `response/error` 会
  永久 pending；现增加 `close` 且未收到响应时以 `origin_stream_closed` reject，
  使批次 worker 能 unwind 到清理。

### 2.3 `src/pool.js`：等待可取消

- 新增 `PoolAbortError`（`name=AbortError, code=POOL_ACQUIRE_ABORTED`）；
  `_waitTick(timeoutMs, signal)` 支持 `AbortSignal`：中止时把 waiter 从
  `this.waiters` 移除、清定时器并 reject；`acquire()` 在解析 DNS 后、专用/普通
  两条等待路径都透传 signal，并在入口与 DNS 后检查 aborted。既有等待/超时/唤醒
  语义不变（原 68 项断言全过）。

### 2.4 `src/proxy.js`：挂载新路由（行为保持）

- 删除本地池/CA/`attemptOrigin`/`UpstreamAttemptError`，改为从
  `./origin-client.js` 导入；`handlePull` 的两次尝试循环、421 避让重试、
  原始流 pipe 与 `?format=json` 缓冲信封逻辑原样保留（调用改为
  `originAttempt({misdirect: ...})`）。
- 新增路由：`POST /api/v1/batch-pull|pull-batch|batch` → `handleBatchPull`；
  `GET /api/v1/batch/jobs` → 注册表；`/api/v1` 索引补充两个端点。

### 2.5 `src/origin.js`：批量所需故障夹具（默认路径行为不变）

- 新增 `?fault=truncate|corrupt|badsha|slow`（也认 `x-test-fault` 头），与既有
  `fault=421`/`x-test-misdirect` 并存：
  - `truncate`：响应头仍声明完整 `content-length` 与真实 `x-origin-sha256`，
    只发前 40% 字节后 `res.destroy(...)` 重置流（模拟回源中断）；
  - `corrupt`：经 accounting Transform 在哈希原字节后翻转首块首字节
    （模拟在途损坏，源站给出的仍是真实哈希）；
  - `badsha`：字节完好但 `x-origin-sha256` 给 64 个 0（模拟源站长度/哈希声明
    与内容不符）；
  - `slow`：写头前额外延迟，时长取 `x-test-delay-ms`/`delayMs`/默认 8000ms，
    上限 30s（取消试跑用 6000ms）。
- 新增 `res 'close'` 未正常结束时的 `request-aborted` 结构化日志，以及延迟结束
  后 `res.destroyed` 守卫（避免向已取消流写头）。正常文件服务、HEAD、421、
  250ms 基线延迟等行为不变。

### 2.6 测试与演示资产（`scripts/`，全部零依赖）

- `batch-request.json`：标准 8 项（a/b 同名 readme、3 个真实 tgz、1 个缺失件、
  truncate、corrupt）。
- `batch-cancel-request.json`：2 项（快速 readme + `slow/6000ms` 的 fat 包）。
- `batch-lib.mjs`：HTTP/2 客户端连接（严格 CA）、通用 request/JSON、最小 ustar
  读取器 `readTar()`、`sha256File/Buffer`、`waitForJob()`（轮询到
  `finishedAt && stagingCleaned`）。
- `batch-selftest.mjs`：**68 项断言**，分 B0 校验/上限、B1 标准混合批次
  （tar 结构、末位清单、5 合格件逐字节+哈希+长度、同名分目录、3 类失败码与
  无路径、重复合法条目只入一次、共享池上限/槽位、jobs 记录、磁盘清理）、
  B2 别名规范化、B3 恰好 8 项边界（含两仓 `manifest.json` 同名分目录）、
  B4 程序化取消（200+id+已流式字节、作业 cancelled/cleaned、慢件 cancelled、
  磁盘目录消失、取消后 pull 与池槽位恢复）。
- `batch-verify.mjs`：面向解包目录的 **55 项核对器**（被 `batch-demo.sh` 调用）。
- `batch-cancel.mjs`：取消试跑 prober（1.2s 后 `req.destroy()`，轮询 jobs +
  可选 `BATCH_STAGING_DIR` 磁盘核对 + 取消后 pull 验证）。
- `batch-demo.sh`：自动探测 18080/8080 与 CA；curl POST 存 `batch.tar`、
  `tar tvf`、解包到全新 `extract/`、跑 `batch-verify.mjs`、跑
  `batch-cancel.mjs`；退出码反映全部核对。
- `run-local-selftest.sh`：扩为 4 阶段（selftest → demo → batch-selftest →
  batch-demo），代理注入 `BATCH_STAGING_DIR=$OUT/batch-staging`（启动前清空），
  子测试继承该变量做磁盘核对，结尾汇总四个 rc 并自动 kill 栈。
- `package.json` 增加 `batch:selftest / batch:cancel / batch:verify /
  batch:demo / compose:batch-test` 脚本。
- `docker-compose.yml`：proxy 增加 `BATCH_STAGING_DIR`、`BATCH_CONCURRENCY`；
  新增 `batch-tester` 服务（profile `test`，`node scripts/batch-selftest.mjs`，
  网络内 `https://proxy:8080` + 镜像 CA）。
- `README.md`：新增「批量取件 API」整节（契约/tar 布局/清单 schema/核对规则/
  失败码/取消清理/脚本命令），更新 API 表、配置项表、目录结构、测试节与架构图。

## 3. 实测方法与结果（本沙箱，全部为真实运行）

### 3.1 静态核对

- `node --check`：`src/config.js src/pool.js src/origin-client.js src/batch.js
  src/proxy.js src/origin.js` 与 `scripts/*.mjs`（含 4 个新测试脚本）全部通过。
- `bash -n`：`scripts/batch-demo.sh`、`scripts/batch-cancel` 无关、
  `demo.sh`、`gen-certs.sh`、`run-local-selftest.sh` 全部通过。
- `docker-compose.yml` 用临时安装在 `/tmp/yamlcheck` 的 `yaml@2` 解析成功：
  服务 `origin,proxy,tester,batch-tester`；proxy 环境含
  `BATCH_STAGING_DIR=/tmp/pkg-pull-batch`；`batch-tester` 命令为
  `node scripts/batch-selftest.mjs`；引用的 `src/origin.js`、`src/proxy.js`、
  `scripts/selftest.mjs`、`scripts/batch-selftest.mjs` 在仓库中均存在。
- 生成的夹具未改动语义（重跑 `gen-fixtures.mjs`，尺寸/哈希与既有 manifest/
  checksums 一致）；临时 12MB 大文件测试后已从 `data/repo-a/` 删除。

### 3.2 一键全量自测（权威结果）

命令：`npm run local`（脚本自动生成证书/夹具、起 origin:8443 与 proxy:8080，
用 `PROXY_HOST_MAP` 把两域映射到 127.0.0.1，池参数与 Compose 一致：
`POOL_MAX_CONNECTIONS=2 POOL_MAX_STREAMS_PER_CONN=1`、源站
`MAX_CONCURRENT_STREAMS=2 DELAY=250`，结束自动清理进程）。

主日志 `test-output/full-local-run.log` 结尾：

```
[local] selftest rc=0, demo rc=0, batch-selftest rc=0, batch-demo rc=0
[local] ALL CHECKS PASSED
[local] tearing down (pids 989 986)
HARNESS_EXIT=0
```

各阶段产物（`test-output/`）：

| 阶段 | 日志 | 结果 |
| --- | --- | --- |
| 基线断言 | `selftest.log` | `[selftest] RESULT: 68 passed, 0 failed` |
| 基线 curl 演示 | `demo.log` | 15 项 `PASS:`，`# DEMO OK ...`，rc=0 |
| 批量断言 | `batch-selftest.log` | `[batch-selftest] RESULT: 68 passed, 0 failed` |
| 批量 curl 演示 | `batch-demo.log` | `[batch-verify] RESULT: 55 passed, 0 failed`；`[cancel] RESULT: CANCEL PATH OK`；`# BATCH DEMO OK ...`，rc=0 |

harness 代理日志中标准批次（`batch-mxd0onjv-...`）的生命周期：
`batch-start items=8` → 约 1.0s 后 `batch-done total=8 ok=5 failed=3
durationMs=1015` → `batch-cleanup cancelled=false removed=true`；两次取消批次
（batch-selftest B4 与 batch-demo 各一）均为 `batch-cancel` 后 **1ms 内**
`batch-cleanup cancelled=true removed=true`。harness 结束后
`test-output/batch-staging/` 内条目数为 0，无残留 node 服务进程；
`proxy.log/origin.log` 无 `handler-fatal/unhandledRejection/EADDR/handler-error`。

### 3.3 关键场景的独立证据

- **标准 8 项 tar 实物**（`test-output/batch/batch.tar`，curl 产物）：
  `tar tvf` 列出 6 个条目——`repo-a/readme.txt`(233)、`repo-b/readme.txt`(244)、
  `repo-a/alpha-core-1.2.0.tgz`(304)、`repo-b/beta-pkg-2.3.1.tgz`(250)、
  `repo-a/alpha-fat-1.2.0.tgz`(131372)、`batch-manifest.json`(6110，末位)；
  解包后两个 readme 分别含 `ALPHA-README-MARKER-7f3a-9c21` /
  `BETA-README-MARKER-9c21-4b88`；3 个内层 tgz `tar tzf` 均可列出
  `package.json`/`index.js`/`bundle.bin`/`lib.js`。
  清单失败码：#5 `origin_http_404`（missing-package-9.9.9.tgz）、
  #6 `origin_stream_interrupted`（truncate 的 lib-vector，源站 RST
  `NGHTTP2_INTERNAL_ERROR`；长度也必然不符，两条防线都在）、
  #7 `sha256_mismatch`（corrupt 的 alpha-core，计算
  `327d1d67…0943f05` ≠ 源站声明 `b4f245b7…ff5c18`）。
- **12 MiB 流式与内存**：临时放入 `data/repo-a/large-blob-12mb.bin`（12MiB 零字节，
   sha `cfadd44a…e723`），单元素批次 0.570s 完成（含 250ms 注入延迟），
  解包文件 sha 与源一致、清单 `verified=true bytes=12582912`；代理 RSS
  68,776→73,196 KB（+4.4MB），证明没有按文件大小聚合 Buffer（路径为
  分块 Transform + 磁盘 spool + 分块 tar 泵）。测试后已删除该临时文件。
- **原生 curl 取消**：`curl --max-time 1 … --data @scripts/batch-cancel-request.json`
  对运行中的栈返回 `curl: (28) Operation timed out after 1000 milliseconds
  with 1024 bytes received`（退出 28，即客户端撤流）；`GET /api/v1/batch/jobs`
  中该批次 `cancelled=true, stagingCleaned=true, finishedAt=...`，慢件
  `alpha-fat-1.2.0.tgz(fault=slow)` 状态 `cancelled`；源站日志对应
  `fault-slow delayMs=6000` 后约 1s 出现 `request-aborted ms≈992~1202`。
- **迭代中发现并修复的两个真实问题**（均有回归断言锁定）：
  1. 首跑 batch-selftest 61/64：失败清单把计算哈希放在 `computedSha256`
     而清单字段是 `sha256`（已统一字段并补 `bytesReceived`）；B4 测试误把
     items 数组直接当请求体（测试脚本修正为 `{items:[...]}`）。
  2. 取消首跑暴露服务端挂起：取消时上游流被无 error `destroy()`，响应头 Promise
     不 settle，worker 卡在 `await originAttempt`，导致不写终态/不清暂存。
     修复为响应头等待同时监听 `close` 并 reject、signal 直接销毁上游流、
     `waitForJob` 等待 `stagingCleaned` 终态；修复后取消清理在 1ms 级完成，
     B4 与独立 cancel prober 全绿。

## 4. 复现实验命令

```bash
# 有 Docker（本次未在沙箱执行；Compose 文件已校验）：
docker compose up -d --build
./scripts/batch-demo.sh                         # 自动探测 https://127.0.0.1:18080
docker compose run --rm batch-tester            # 批量 API 68 项断言（容器网络严格 TLS）
docker compose run --rm tester                  # 既有单文件/池/421 68 项断言
docker compose logs -f proxy origin

# 无 Docker（本报告全部结果的实测路径，Node >= 20）：
npm run local                                   # 证书+夹具+起栈+四套测试/演示+清理
# 或分步：
npm run certs && npm run fixtures
CERT_DIR=$PWD/certs ORIGIN_HOST=127.0.0.1 ORIGIN_DELAY_MS=250 \
  ORIGIN_MAX_CONCURRENT_STREAMS=2 node src/origin.js &
CERT_DIR=$PWD/certs PROXY_HOST=127.0.0.1 PROXY_PORT=8080 ORIGIN_PORT=8443 \
  REPO_A_DOMAIN=repo-a.internal REPO_B_DOMAIN=repo-b.internal \
  PROXY_HOST_MAP='repo-a.internal=127.0.0.1,repo-b.internal=127.0.0.1' \
  POOL_MAX_CONNECTIONS=2 POOL_MAX_STREAMS_PER_CONN=1 \
  BATCH_STAGING_DIR=$PWD/test-output/batch-staging node src/proxy.js &
BASE_URL=https://127.0.0.1:8080 CA_FILE=$PWD/certs/ca.pem \
  BATCH_STAGING_DIR=$PWD/test-output/batch-staging node scripts/batch-selftest.mjs
./scripts/batch-demo.sh
```

## 5. 未完成项 / 限制（如实说明）

1. **Docker Compose 运行时未在本沙箱验证**：环境无 `docker`/`docker compose`
   二进制、无容器运行时、无 sudo。已做的替代验证：Compose YAML 真实解析、
   服务/别名/端口/profile/环境/命令结构核对、Dockerfile `COPY` 引用的目录与
   脚本入口存在性核对、镜像构建方式（node:22-bookworm-slim + openssl +
   零 npm 依赖 + 构建期 gen-certs）与本地实测一致；`batch-tester` 与 `tester`
   跑的是同一批脚本。**在有 Docker 的机器上仍应执行一次
   `docker compose up -d --build && docker compose run --rm batch-tester`
   做最终确认**——这是本次唯一未做运行时验证的交付路径（风险低：新代码无新
   依赖，且本地用同一份 `src/` 全量跑通）。
2. **Docker 内嵌 DNS 别名未实测**：本地通过 `PROXY_HOST_MAP` 测试缝把
   `repo-a.internal/repo-b.internal` 同时驱动资格判定解析与建连 lookup 到
   127.0.0.1；被验证的双闸门/比较逻辑与生产一致，但「Docker DNS 把两个别名
   解析到 origin 容器 IP」这一段标准 `dns.lookup` 行为未在本机走过（基线报告
   同样如此）。
3. **故障为确定性注入夹具**：`truncate/corrupt/badsha/slow/421` 是为可重复
   自测内置的测试缝（与既有 `?fault=421` 同一设计取向），不是对真实第三方包库
   故障的对接；生产使用时不应依赖这些参数。
4. **资源与规模边界**：每批硬上限 8 项、请求体 256KiB、并发 worker 默认 4；
   内存有界（分块），但暂存磁盘占用约等于本批待核/已核文件大小之和（合格件
   入 tar 后即删，失败件与取消批次由整目录 `finally` 清理）；默认暂存根为
   `os.tmpdir()/pkg-pull-batch`，Compose 显式设为 `/tmp/pkg-pull-batch`，
   需保证该目录可写且空间充足。注册表仅留最近 20 个批次、进程重启即失。
5. **取消的一个小延迟**：源站 `slow` 夹具的延迟定时器在流被取消后仍会走完
   （最长 6s 级测试值；生产无此夹具），但已加 `res.destroyed` 守卫不会向死流
   写头，且不持有 HTTP/2 流槽/代理租约（代理侧流关闭即释放槽位，已由
   `activeStreams=0` 断言）。
6. **演示级安全**：新接口与既有接口一样无认证/鉴权/限流/审计；TLS 用本地演示
   CA（10 年），`certs/` 被 gitignore、镜像构建时重新生成，私钥不可用于真实
   环境；批量接口未做每个客户端的配额。
7. **Git 状态**：按惯例未在用户未要求时创建 commit；全部改动在工作区。仓库
   初始基线的 git 索引呈现「旧文件 staged 删除 + 同名新文件 untracked」的归档
   状态，本次未改动 git 索引；交付文件可直接 `docker compose` 构建或拷贝使用。
8. 可继续方向：在 Docker CI 跑 `compose up + tester + batch-tester`；为批量
   接口加可选的每批最大字节/总暂存配额与指标；把 `BATCH_STAGING_DIR` 放到
   独立卷并加启动清理；支持 tar 之外的 zip/逐件 JSON 打包；为批次增加
   `Idempotency-Key` 与可查询的批次状态持久化。
