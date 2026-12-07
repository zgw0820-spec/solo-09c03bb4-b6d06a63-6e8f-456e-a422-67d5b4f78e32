# 交付报告：HTTP/2 双内网包库只读回源代理

日期：2026-12-06　分支：`main`（工作区改动，未提交——用户未要求 commit）

## 1. 任务要求与交付对应

| 要求 | 落地位置 | 状态 |
| --- | --- | --- |
| Node.js 实现 HTTP/2 只读回源 API | `src/proxy.js`：前端即为 HTTP/2 over TLS（Node 内置 `http2`，零依赖），对源站只发 GET | ✅ 已实测 |
| 附本地 HTTPS 源站 | `src/origin.js`：HTTP/2 over TLS 源站，服务 `data/repo-a`、`data/repo-b` | ✅ 已实测 |
| 两个内网包库 / 两个域名 | `repo-a.internal`、`repo-b.internal`；Compose 中作为 origin 的两个网络别名，本地用 host-map 缝 | ✅ |
| 有空闲流名额的合格连接优先复用 | `src/pool.js` `_select()`：ready + `capacity-active>0` + 未避让；同 SNI 优先 | ✅ 已实测 |
| 跨域复用：目标域解析到该连接远端地址 | `resolveAddresses()` + `ipAddressMatches(session.socket.remoteAddress)`；`/api/v1/pool.resolution` 并排暴露 | ✅ 已实测 |
| 跨域复用：已校验 TLS 证书覆盖目标域 | 连接以私有 CA `rejectUnauthorized:true` 建立；`extractCertNames(getPeerCertificate())` + `certCoversHost()`（SAN/CN、通配符） | ✅ 已实测 |
| 跨域遇 421：目标域名作 SNI，专用连接重试一次 | `proxy.js` 两次尝试循环；`pool.acquire({dedicated:true})` → `_open(host,port,host)` 显式 `servername=目标域` | ✅ 已实测 |
| 原连接以后避开该域名，其他域名照常用 | `entry.avoid`（连接×域名集合）；421 后 C1 排除 repo-b、仍服务 repo-a | ✅ 已实测 |
| 连接忙可等待或另开；握手中+已建合计 ≤ 2 | 全局 `maxConnections=2`，connecting 条目发起即计数；满则条件等待队列 + 超时 | ✅ 已实测（采样峰值=2） |
| 回包列出连接编号、本次握手次数、取件用时 | 响应头 `x-proxy-conn-id(s)`/`x-proxy-handshakes`/`x-proxy-fetch-ms` 等；JSON 体同名字段 + trace | ✅ 已实测 |
| Docker Compose 启动 | `Dockerfile` + `docker-compose.yml`（origin/proxy/tester，健康检查，端口 18080/18443） | ⚠️ 文件已校验，本机无 Docker 未运行（见第 5 节） |
| 附可试跑跨域复用/繁忙/421 的请求 | `scripts/demo.sh`（curl 三场景 + 15 项核对）、`scripts/selftest.mjs`（68 项断言）、`docker compose run --rm tester` | ✅ 已实测 |
| 收尾核对改动并自测，写清实现/结果/未完成项 | 本文件 + 最终汇报 | ✅ |

## 2. 实现内容

### 2.1 源站 `src/origin.js`
- `http2.createSecureServer` 加载 `certs/server.crt|key`，发送 `SETTINGS_MAX_CONCURRENT_STREAMS=ORIGIN_MAX_CONCURRENT_STREAMS`（Compose/本地自测设 2）。
- 单监听器按 `:authority` 主机名路由：`repo-a.internal → data/repo-a`，`repo-b.internal → data/repo-b`；路径限定 `/files/<单层文件名>`，防穿越，流式返回并记录 sha256。
- 每个 TLS 连接在 `secureConnection` 上打源站连接号 `O1,O2,...`；每条请求输出结构化日志（源站连接号、**SNI**、authority、路径、状态、耗时）。
- 故障夹具：`?fault=421` 或请求头 `x-test-misdirect:1` 确定性返回 421 JSON；另支持 `ORIGIN_STRICT_SNI=1` 按 SNI 严格绑定 authority 自然产生 421。
- `ORIGIN_DELAY_MS` 在响应前注入延迟（自测/Compose 设 250ms），让流槽排队可观测。

### 2.2 连接池 `src/pool.js`（核心）
- 连接条目状态机 `connecting → ready | failed | closed`，记录 `id(C1..)`、`servername(SNI)`、`remoteAddress`、`certNames`、`socketAuthorized`、`active/capacity`、`avoid:Set`、握手耗时；关闭条目保留最近 20 条 history。
- 资格判定 `_evaluate()`：
  1. ready、会话未关闭、有空闲流槽、目标域不在该连接 avoid 集；
  2. SNI/host 等于目标域 → `same-sni`；
  3. 否则跨域双闸门：DNS 解析地址集合命中 `remoteAddress`（含 `::ffff:v4` 归一化）；TLS 已授权且证书 SAN/CN 覆盖目标域（支持 `*.internal`）。
- 槽位在 `_reserve()` 授予租约时即 `active++`，源站流 `close` 时幂等释放并广播等待者——避免「握手未完成/响应未回」期间的超卖。
- `acquire()`：先解析域名；命中合格连接立即租用（`handshakes:0`）；否则只要 `liveCount()<2` 就同步开新连接（新条目在同一同步临界区入表，connecting 即占名额，返回 `handshakes:1`）；上限已满则进入等待队列，被流释放/连接就绪/关闭广播唤醒后重判，受 `POOL_REQUEST_TIMEOUT_MS` 约束。
- `acquire({dedicated:true})`：421 重试专用，强制新开 `SNI=目标域` 连接（容量满时等名额），计数 `dedicatedRetries`。
- `markAvoid()` 写入连接级域名避让；`reset()` 销毁全部会话并重置编号/统计（演示隔离）。
- `snapshot()` + `resolution()` 供 `/api/v1/pool` 观测。

### 2.3 代理 API `src/proxy.js`
- 前端 `http2.createSecureServer`（同一张双域 SAN 证书），`0.0.0.0:8080`；路由：`/healthz`、`/api/v1/pool`、`POST /api/v1/admin/pool/reset`、`GET /api/v1/pull/:repo/:file`（及 `/pull/...` 别名）、`/api/v1` 索引。
- 取件编排最多两次尝试：首次走池（可能跨域复用）；仅当首次响应 **421** 且 attempt=1 时，排空 421 体 → 标记避让 → 专用 SNI 连接重试一次；其他错误不重试，直接透传/502。故障注入头只在首次尝试发送（修复了首版重试也带故障头的问题）。
- 回包元数据：`x-proxy-conn-id`（最终服务连接）、`x-proxy-conn-ids`（实际全部连接）、`x-proxy-handshakes`（本次 pull 握手总数）、`x-proxy-fetch-ms`（开始→最终响应头）、`x-proxy-attempts/retried/trace`；`?format=json` 额外给 `status/bytes/sha256/contentBase64/originStatuses`。原始模式 `pipe` 透传字节与 `content-length/content-type`。
- 启动时读取 `certs/ca.pem` 作为池的信任锚，`rejectUnauthorized:true`。

### 2.4 配套
- `scripts/gen-certs.sh`：OpenSSL 生成 demo CA + 服务器证书，SAN = `repo-a.internal, repo-b.internal, localhost, proxy, origin, tester, 127.0.0.1, ::1`（覆盖宿主机 curl、Compose 服务名、网络别名三种访问方式）。Docker 构建时在镜像内执行，`docker compose up` 无需宿主机证书。
- `scripts/gen-fixtures.mjs`：确定性生成两个仓库的 readme、manifest、checksums 和**真实 ustar+gzip tar 包**（含 131372 字节的 `alpha-fat-1.2.0.tgz` 用于繁忙压测）。
- `Dockerfile`（node:22-bookworm-slim + openssl，零 npm 依赖）与 `docker-compose.yml`：`origin` 带双网络别名并发布 18443；`proxy` 发布 18080，环境固定 `POOL_MAX_CONNECTIONS=2`、`POOL_MAX_STREAMS_PER_CONN=1`、源站 `maxConcurrentStreams=2`、`ORIGIN_DELAY_MS=250`；两服务带 HTTP/2 健康检查；`tester`（profile `test`）在网络内用 `https://proxy:8080` + 镜像 CA 跑断言。
- `scripts/selftest.mjs`（68 项）、`scripts/demo.sh`（三场景 curl + 15 项自动核对）、`scripts/run-local-selftest.sh`（无 Docker 一键起栈/测试/演示/清理）、`scripts/healthcheck.mjs`。

## 3. 实测环境与方法

- 沙箱：Linux 7.0.0-42-generic x86_64 容器；`node v22.23.4`、`npm 10.9.9`、`openssl 3.0.22`、`curl`、`jq`；**无 docker / podman / sudo**。
- 实现前用 `/tmp/h2probe/probe.mjs` 验证了三个关键 Node 行为：① `http2.connect` 的 `lookup` 选项支持 `all:true` 回调并可强制地址；② 复用会话时逐请求覆盖 `:authority` 有效而 TLS SNI 保持建连域名；③ 客户端 `session.socket` 可读 `remoteAddress/servername/getPeerCertificate().subjectaltname`，服务端 `req.socket.servername` 可读 SNI。
- 静态检查：7 个 JS 文件 `node --check` 全部 OK；3 个 shell 脚本 `bash -n` OK；生成的 tgz 经 `tar tzf` 可列内容；`docker-compose.yml` 用真实 YAML 解析器（`yaml@2`，仅装在 `/tmp`）解析成功，服务/别名/端口/profile 结构正确。
- 端到端：`bash scripts/run-local-selftest.sh`（内部以 `PROXY_HOST_MAP='repo-a.internal=127.0.0.1,repo-b.internal=127.0.0.1'` 运行与镜像相同的源码），产物日志在 `test-output/`。

## 4. 实测结果（全绿）

最终一次运行：**`scripts/selftest.mjs` → `[selftest] RESULT: 68 passed, 0 failed`，进程退出 0；`scripts/demo.sh` → 15 项 `PASS` + `# DEMO OK ... 全部核对通过`，退出 0； harness 汇总 `selftest rc=0, demo rc=0 / ALL CHECKS PASSED`。**

### 4.1 场景一：跨域名复用（`test-output/demo.log`、`test-output/selftest.log` 第 2 节）

- reset 后 `GET /pull/a/readme.txt?format=json`：`connId=C1, handshakes=1, fetchMs=261, attempts=1`，`sha256=6fc8e231…28a14` 与 `data/repo-a/readme.txt` 一致。
- 紧接 `GET /pull/b/readme.txt?format=json`：**`connId=C1`（同一连接）、`handshakes=0`**，`sha256=12491c5e…6f18ce9` 与 repo-b 文件一致。
- `/api/v1/pool`：C1 `state=ready, remoteAddress=127.0.0.1, certAuthorized=true`，`certNames` 同时含 `repo-a.internal` 与 `repo-b.internal`；`resolution.a/b.addresses` 均为 `127.0.0.1`，与 C1 远端地址匹配；`stats.crossDomainReuses>=1`。
- 源站日志铁证（同一条源站连接 O1 上两个流）：
  ```
  conn=O1 sni="repo-a.internal" authority="repo-a.internal" path=/files/readme.txt status=200
  conn=O1 sni="repo-a.internal" authority="repo-b.internal" path=/files/readme.txt status=200
  ```

### 4.2 场景二：连接繁忙（4 并发 × 131372 字节包，延迟 250ms，每连接容量 1、上限 2）

demo 原始响应头汇总（第二次全绿运行）：

| 请求 | 状态 | 最终连接 | x-proxy-handshakes | x-proxy-fetch-ms | 字节 |
| --- | --- | --- | --- | --- | --- |
| #1 | 200 | C2 | 0（排队后复用） | 486 | 131372 |
| #2 | 200 | C1 | 0（排队后复用） | 480 | 131372 |
| #3 | 200 | C1 | **1（开 C1）** | 265 | 131372 |
| #4 | 200 | C2 | **1（开 C2）** | 268 | 131372 |

- 不同连接数 = 2；4 个请求握手数之和 = **2**；后台 20ms 采样器记录 `max totalConnections = 2`（不变量「握手中+已建 ≤ 2」成立）。
- 排队请求耗时 ~480–486ms（约两个延迟周期），开启连接的请求 ~265–268ms（一个延迟 + 握手 ~18–24ms），符合「忙时等待」语义。
- 结束后池快照：`totalConnections=2`，两连接均 `state=ready, capacity=1, activeStreams=0, freeSlots=1`（槽位全部释放）；4 个体 sha256 均等于夹具 `bdf9950f…d1d8`。
- selftest 另用 20ms 轮询 `/api/v1/pool` 采样并断言峰值 ≤2、墙钟时间 ≥1.5×延迟、恰好两个请求各付 1 次握手。

### 4.3 场景三：421 → 专用 SNI 重试 + 原连接按域避让

demo/selftest 序列（`?fault=421` 作用于首次跨域尝试）：

- 3a 取 A：`C1, handshakes=1`。
- 3b 跨域取 B + 故障：返回 JSON 元数据 `attempts=2, retried=true, originStatuses=[421,200], connIds=["C1","C2"], connId=C2, handshakes=1`，trace 记录「421 from C1; added repo-b.internal to avoid-set; retrying with SNI=repo-b.internal on a dedicated connection」；重试飞体 sha 等于 repo-b readme。
- 源站日志完整对应（selftest 轮次 O10/O11；demo 轮次 O4/O5）：
  ```
  conn=O10 sni="repo-a.internal" authority="repo-a.internal" status=200   # 建 C1
  conn=O10 sni="repo-a.internal" authority="repo-b.internal" status=421 fault=true  # 跨域首试被拒
  conn=O11 sni="repo-b.internal" authority="repo-b.internal" status=200  # 专用 SNI 重试成功
  conn=O11 sni="repo-b.internal" authority="repo-b.internal" status=200 # 后续 B 走专用连接
  conn=O10 sni="repo-a.internal" authority="repo-a.internal" status=200  # 原 C1 照常服务 A
  ```
- 池终态：`C1.servername=repo-a.internal, avoidedDomains=["repo-b.internal"]`；`C2.servername=repo-b.internal, avoidedDomains=[]`，两证书均覆盖双域；`totalConnections=2`；`stats={opens:2, handshakesOk:2, crossDomainReuses:1, dedicatedRetries:1, avoidedMarks:1, reuses:3}`。
- 3c 再取 B → `connId=C2, handshakes=0, attempts=1`；3d 再取 A → `connId=C1, handshakes=0`。selftest 第 4 节 21 项断言全绿。

### 4.4 其他自测

- 第 0 节纯函数 8 项（精确/通配匹配、SAN 覆盖、`::ffff:` 归一化、地址匹配）全过。
- 第 5 节原始流式：无 `format=json` 时状态 200、字节与夹具逐字节一致、`x-proxy-conn-id/x-proxy-handshakes=1/x-proxy-fetch-ms/x-proxy-conn-ids` 头齐全。
- 第 6 节：未知 repo → 404；`/pull/a/..%2F..%2Fetc%2Fpasswd` → 400；缺失包 → 源站 404 透传；reset → 空池。
- 首版自测曾出现 **64 passed / 4 failed**，定位并修复 3 个问题后达到 68/68：
  1. 故障头被附加到两次尝试，导致专用重试也收到 421（轨迹 `[421,421]`）→ 改为仅首次尝试注入（`fault && attempt === 1`）；
  2. 单测给 `certCoversHost` 传了带 `DNS:` 前缀的原始 SAN token，而生产路径传的是去前缀名称 → 让 `certCoversHost` 兼容前缀；
  3. 池统计 `stats.reuses` 未递增 → 补计数。

## 5. 未完成项 / 限制（如实说明）

1. **Docker Compose 未在本沙箱实际运行**：环境中没有 `docker`/`docker compose` 二进制，也没有 sudo 或容器运行时；尝试下载独立 compose 二进制做 `config` 离线校验时网络过慢（31MB 仅下载约 8MB 超时）。已完成的替代验证：YAML 真实解析、服务/别名/端口/profile 结构核对、Compose 引用的全部文件与命令存在性核对、Dockerfile 用到的 `openssl`/`bash`/`node:22-bookworm-slim` 方式与本地实测一致。**Compose 启动路径需在有 Docker 的环境执行 `docker compose up -d --build` 与 `docker compose run --rm tester` 做最终确认**——这是本次唯一未做运行时验证的部分。
2. **本地 DNS 用了测试缝而非 Docker 内嵌 DNS**：沙箱无法写 `/etc/hosts`、无 root，故本地自测通过 `PROXY_HOST_MAP` 同时驱动资格判定的解析与建连 `lookup`；被测试的比较/闸门逻辑与生产一致，但「Docker DNS 把两个网络别名解析到 origin 容器 IP」这一段真实解析未在本机跑过（标准 Node `dns.lookup` 行为，风险低）。
3. **421 为确定性故障注入**：演示源站正常模式模拟「同 IP + 同 SAN 证书可合并」的源站（所以跨域复用成功），421 由 `?fault=421`/头触发；另提供 `ORIGIN_STRICT_SNI=1` 让源站按 SNI 绑定自然返回 421。未对接真实第三方包库的策略性 421。
4. **演示级加固未做**：无认证/鉴权、mTLS、限流、审计；JSON 模式缓冲上限 8MiB；文件名限定单层安全字符；证书为本地演示 CA（10 年有效期），`certs/` 已 gitignore 且镜像构建时重新生成，私钥不应用于真实环境。
5. **未提交 git**：按惯例未在用户未要求时创建 commit；全部改动在工作区（`git status` 可见 `src/ scripts/ data/ Dockerfile docker-compose.yml package.json README.md REPORT.md .gitignore .dockerignore` 等新增项；`certs/`、`test-output/` 已忽略）。
6. 可继续的方向：在 Docker CI 中跑 `compose up + tester`；增加 >100 流的多路复用/排队压测与 Prometheus 指标；把 `PROXY_HOST_MAP` 换成内置轻量 DNS 桩做更贴近 Compose 的本地验证；为代理增加可选的仓库清单聚合接口。

## 6. 复现实验命令

```bash
# 有 Docker：
docker compose up -d --build
./scripts/demo.sh                       # 自动探测 https://127.0.0.1:18080
docker compose run --rm tester          # 68 项断言（容器网络内严格 TLS）
docker compose logs origin proxy

# 无 Docker（本报告的实测路径，Node >= 20）：
npm run local                            # 一键：证书+夹具+起栈+selftest+demo+清理
# 产物：test-output/selftest.log、test-output/demo.log、test-output/proxy.log、test-output/origin.log
```
