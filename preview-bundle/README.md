# dsh-mobile-port-preview —— F13「端口预览」宿主侧

让手机上的 DSH Mobile PWA 用**同源 iframe** 打开电脑 `127.0.0.1:<port>` 上跑的 dev server。

```
手机 PWA ──https──▶ Caddy(VPS) ──▶ dsh-relay(中转) ──WSS隧道──▶ 宿主 ctx.webServer ──▶ 127.0.0.1:<port>
                                  ▲ 只认 x-dsh-instance                    ▲ 本 bundle 注册前缀路由
                                  └── sw.js 补这个头（iframe 自己发不出）
```

本目录是**独立 Cordis bundle**：不改 `dsh-mobile-plugin`、不碰中转 / Caddy / VPS，
装上就多三条宿主路由（发券、反代、端口枚举），卸载即恢复。

- 版本：`0.2.0`（`index.js` 里的 `VERSION` 与 `package.json` 必须一致，测试会断言）
- 依赖：无（只用 node 内置模块；`dsh.bundle.patch` 里只插一条自己的插件行）
- 已核到的宿主接口：`@deepseek-ai/dsh-host-webserver@0.2.2-rc.5`
  - `register(route): () => void`（`src/index.ts:445`），`route = { kind: 'exact'|'prefix', path, handler(req,res) }`
  - 重复 `(kind, path)` 抛错；匹配顺序 exact → 最长 prefix → fallback
  - `ctx.webServer.port` 是监听端口 getter（拿它做「DSH 自己的端口」黑名单）

---

## 1. 安装 / 卸载

安装（主会话用 `plugin_manager`，**不要手改 profile 的 `package.json` / `cordis.patch.yml`**）：

```text
plugin_manager install_bundle  target = D:\Vibe\PWA\pwa-l\preview-bundle
# 或桌面端：Plugins → Add plugin → 选这个目录
```

装完确认：

```powershell
# 宿主的 /api 闸门是一条更短的前缀路由；本前缀注册后，health 应回 200 而不是 401
curl.exe -s -i http://127.0.0.1:49849/api/mobile/v1/preview/health
# → 200 {"ok":true,"version":"0.2.0",...}
```

（没装时这条路径会被宿主的 `/api` 兜底闸门回 `401 unauthorized`，这是正常现象。）

卸载：`plugin_manager remove_bundle`（或 Plugins 里禁用）。路由随 disposer 一起摘掉，
内存里的 ticket 表也在 `ctx.effect` 的清理回调里清空，不留后台状态。

> 前置：`requireCredential: true`（默认）时需要**移动插件在线**——它会用客户端凭据向
> 本机回环 `/api/mobile/v1/sessions` 问一次。没装 `dsh-mobile-plugin` 时发 ticket 会
> fail closed（`503 auth-unavailable`），不会静默放开。

---

## 2. 路由

| # | 路由 | kind | 方法 | 说明 |
|---|---|---|---|---|
| 1 | `/api/mobile/v1/preview-ticket` | `exact` | POST | body `{"port": 8000}` → `{ok, ticket, port, expiresAt, expiresIn, path}` |
| 2 | `/api/mobile/v1/preview` | `prefix` | GET / HEAD | 反代：`/preview/<ticket>/<path...>` |
| 3 | `/api/mobile/v1/preview/health` | （前缀内特判） | GET / HEAD | 自检，不需要 ticket |
| 4 | `/api/mobile/v1/preview/ports` | （前缀内特判） | GET / HEAD | 枚举本机在监听、能 HTTP 打开的端口（同一份凭据校验） |

发 ticket 的响应示例（`expiresIn` 固定 60）：

```json
{"ok":true,"ticket":"8f3c…-…","port":8000,"expiresAt":1764200000000,"expiresIn":60,
 "path":"/api/mobile/v1/preview/8f3c…-…/"}
```

错误一律 `{"ok":false,"error":{"code","message"}}`；反代失败给 iframe 看的是**可读 HTML**
（带 `x-preview-error` 响应头），状态码：`400` 形状/端口不合法 · `401` 票无效/过期/超次 ·
`403` 黑名单端口/无权限 · `404` 上游原样 · `405` 非 GET/HEAD · `502` 上游连不上 ·
`504` 上游超时。

### 2.1 端口枚举 `GET /api/mobile/v1/preview/ports`

用户不用手输端口：打开配置页就列出「电脑上已经起的服务」。**和发券同级**——同一份设备凭据校验，
失败同样 fail closed（401/403/503）。

```json
{
  "ok": true,
  "scannedAt": 1795712345678,
  "cached": false,
  "ports": [
    {"port": 5173, "pid": 1234, "process": "node", "ok": true, "status": 200, "title": "Vite + React"},
    {"port": 8000, "pid": 5678, "process": "python", "ok": true, "status": 200, "title": "Directory listing for /"}
  ]
}
```

（上面是本机真实跑出来的一条精简样本，另外还带了 `cached` 字段；`?all=1` 时每条会多一个
`reason`。）

查询参数：

| 参数 | 说明 |
|---|---|
| `refresh=1` | 跳过 3s 缓存，强制重新枚举 + 探测 |
| `all=1` | 调试：返回**全部候选**（含黑名单、探测不通），每条带 `reason: "blacklist" \| "probe-failed"`；黑名单端口**不探测** |

过滤顺序（与发券/反代**共用同一份 `blockedPorts()`**，没有第二份黑名单）：

1. 只留监听地址 `127.0.0.1` / `0.0.0.0` / `::1` / `::`（`*` 归一成 `0.0.0.0`，
   `::ffff:127.0.0.1` 归一成 `127.0.0.1`）；
2. 丢掉 `port < 1024`（`?all=1` 也不返回，系统服务没有预览价值）；
3. 丢掉 `blockedPorts()`：内置黑名单 + `extraBlockedPorts` + **`ctx.webServer.port`**；
4. 同一端口 IPv4/IPv6 两条（netstat/lsof/ss 都会）只留一条，优先回环 IPv4；
5. 探测：HEAD `/`（**0.6s**、**不跟随重定向**、非 2xx/3xx 视为不通）→ 通了且
   `content-type` 是 HTML（或没给）再 GET 读前 4KB 抓 `<title>`（拿不到就留空，不报错）；
   并发上限 8；
6. 排序：常见 dev 端口（3000/3001/4173/5000/5173/8000/8080/8888）按表内顺序优先，其余按端口号升序。

跨平台：

| 平台 | 枚举 | 进程名 |
|---|---|---|
| Windows | `netstat -ano` 取 TCP + LISTENING | `tasklist /FO CSV /NH`（主，最多等 **0.6s**）与 `powershell -NoProfile Get-Process`（实测 ~0.95s）**同时跑**，谁先成功用谁；tasklist 被掐断时**已输出的部分也照用**。netstat 一回来就交 rows 开始探测，进程名在路上补（两者重叠，冷启动省 ~1s） |
| macOS | `lsof -nP -iTCP -sTCP:LISTEN`（退出码 1 = 没有匹配，不算失败） | lsof 的 COMMAND 列 |
| Linux | 同上，lsof 不可用才退 `ss -ltnp` | lsof COMMAND / `ss` 的 `users:(("name",pid=…))`（无权限时留空） |

所有命令共享 `scanTimeoutMs`（默认 **2s**）总预算；枚举**整体**失败（比如没装 netstat / 命令超时）
时返回 **HTTP 200 + `ports: []` + `enumError: "..."`**，不抛、不 5xx。

### 2.2 轻量首屏：前端可以先画缓存，再后台刷新

前端会用 `localStorage` 缓存上次结果先画。服务端这边约定好三条，两边就不会打架：

1. **不带参数** `GET /preview/ports`：允许走 3s 服务端缓存（命中时 `cached: true`）。
   首屏/回到前台时用它——最快，而且不会每次都真的去跑 netstat。
2. **`?refresh=1`**：强制重扫（跳过 3s 缓存，也跳过进行中的扫描之外的任何复用）。
   只在用户「下拉 / 点刷新」时用，不要 focus 一次就发一次。
3. **扫描进行中**并发进来的第二个请求**共用同一次扫描**（不会打两次 netstat），
   两个响应带同一个 `scannedAt`；测试里有断言（打桩计数 netstat == 1）。

推荐的 UI 顺序：`localStorage` 先画 → `GET /preview/ports`（不带参数，快）→ 用户主动刷新才
`?refresh=1`；`cached`/`scannedAt` 可以显示「刚刚扫描 / 缓存」。

**前端如何区分「没有服务」与「枚举失败」**（字段级建议）：

```js
const d = await api('/api/mobile/v1/preview/ports');
if (d.enumError) {
  // 枚举失败：命令缺失/超时/权限。显示「读取端口列表失败」+ 重试按钮，别显示「没有服务」
  showError(d.enumError);
} else if (d.ports.length === 0) {
  // 枚举成功，但电脑上没有可预览的 HTTP 服务（或都在黑名单/1024 以下）
  showEmpty('电脑上还没有可预览的服务，先在电脑上把 dev server 起起来');
} else {
  showList(d.ports); // 每条 port/pid/process/title 都可用；点一条就直接去发 ticket
}
```

- **别把顶层 `ok` 当「有服务」**：`ok: true` 只表示 HTTP 请求成功（枚举失败也是 true）；
  有没有服务看 `ports.length`，枚举失败看 `enumError` 是否存在。
- `cached: true` 表示 3s 内复用；`scannedAt` 是枚举时刻（可显示「刚刚扫描」）。
- 用户点「刷新」时请带 `?refresh=1`，否则可能拿到 3s 内的旧列表。
- `?all=1` 只给调试页用：`reason` 区分 `blacklist` / `probe-failed`，普通列表不要展示这些噪音。

---

## 3. ticket 语义（重要）

任务最初写的是「一次性 ticket、消费即失效」，实现时按任务里的修正**改成**：

> **ticket 绑定端口，在 TTL（默认 60s）内最多复用 N 次（默认 500），到期或超次即作废。**

原因：iframe 打开一个页面会并发拉十几个子资源（html / css / js / png / 字体），它们全属
同一张 ticket；一次性会让除首帧外的请求全部 401，页面裸奔。

- 端口只从 ticket 记录里取；URL 形状是 `/preview/<ticket>/<path...>`，**没有任何 port 段**，
  客户端无法改端口——这就是「端口一致」的落实方式。
- 每次代理请求扣 1 次预算；预算用尽后该 ticket 立即从 Map 删除，后续请求 `401 ticket-exhausted`。
- 过期判断用 `Date.now() >= expiresAt`，过期即删（`401 ticket-expired`）。
- 表上限默认 64 张，超出先清过期、再丢最老的；`credentialCache` 单独 30s。
- 想验证「只能用一次」：把 `ticketReuseLimit` 配成 1（或 2），第二/三次请求就是 401。

想恢复严格一次性：`ticketReuseLimit: 1`（但 iframe 子资源会 401，只能用于 API 形态的调试）。

---

## 4. 端口黑名单

内置（与 `extraBlockedPorts` 取并集，另加**动态的 `ctx.webServer.port`**）：

```
22 80 135 139 443 445 1433 1521 2049 2181 2375 2376 2379 3306 3389 5432 5601 5672
5900 6379 7001 8443 8500 8600 9042 9200 9300 11211 15672 18787 18788 18789 18888
27017 27018
```

- 系统/远程管理：22 135 139 445 3389 5900
- 数据库/缓存：1433 1521 3306 5432 6379 9042 11211 27017 27018
- 中间件/搜索：2375/2376(docker) 2379(etcd) 5672/15672(rabbitmq) 8500/8600(consul)
  9200/9300(es) 5601(kibana) 2181(zk) 7001(weblogic) 2049(nfs)
- DSH 这条链：80/443 8443(Caddy) 18787(LAN) 18788(中转) 18789(push) 18888(agents)
- **动态**：`ctx.webServer.port`（当前 49849）——DSH 自己的 web 端口，永远拒绝

**刻意不拦** 3000 / 4173 / 5173 / 8000 / 8080 / 8888 等常见 dev 端口。

端口范围按任务口径 `1–65535`；想按 REPORT §4.1 收紧到 1024 以上，配 `minPort: 1024`。

---

## 5. 配置项（都可写在 `cordis.patch.yml` 的 `config:` 里）

| 字段 | 默认 | 说明 |
|---|---|---|
| `requireCredential` | `true` | 发 ticket 前用客户端凭据打本机 `/api/mobile/v1/sessions` 验一次 |
| `ticketTtlMs` | `60000` | ticket 有效期 |
| `ticketReuseLimit` | `500` | 一张票的复用预算（见 §3） |
| `upstreamTimeoutMs` | `30000` | 上游 socket 空闲超时（HEAD / 静态资源） |
| `maxHtmlBytes` | `2097152` | 需要注入 `<base>` 的 HTML 缓冲上限，超过就原样流式回写 |
| `minPort` | `1` | 允许的最小端口 |
| `maxTickets` | `64` | 同时存在的 ticket 上限 |
| `credentialCacheTtlMs` | `30000` | 凭据校验结果缓存（按 sha256） |
| `authOraclePath` | `/api/mobile/v1/sessions` | 当作凭据 oracle 的宿主路由 |
| `extraBlockedPorts` | `[]` | 追加黑名单端口 |
| `platform` | `process.platform` | 端口枚举用哪个平台策略（测试注入用，YAML 里一般不用写） |
| `execFile` | `node:child_process.execFile` | 跑外部命令的函数（测试注入用，YAML 里写不了） |
| `scanTimeoutMs` | `2000` | 一次枚举（netstat/lsof/tasklist…）的总超时预算 |
| `probeTimeoutMs` | `600` | 单个端口 HEAD / GET 的超时 |
| `portsCacheTtlMs` | `3000` | 端口列表缓存时长（`?refresh=1` 跳过） |
| `probeConcurrency` | `8` | 同时探测的端口数上限 |

---

## 6. 响应改写与请求改写

请求侧（转发给 dev server 之前）：

- 剥掉逐跳头、`host`、`cookie`、`accept-encoding`（让上游回明文，注入不踩 gzip）、
  所有 `x-dsh-*` 与 `x-forwarded-*`（防止宿主/中转的头漏给 dev server）；
- 加上 `x-forwarded-prefix: /api/mobile/v1/preview/<ticket>`、`x-forwarded-host`；
- 路径 `<path...>` 与 query 原样给上游（不做二次编码/解码）。

响应侧（回浏览器之前）：

- 剥 `x-frame-options`、`content-security-policy`、`content-security-policy-report-only`；
- 加 `x-preview-proxy: dsh-mobile-port-preview`（便于确认请求真的走了反代）；
- `content-type: text/html` 时在 `<head>` 后注入 **`<base href="./">`**（相对 base），
  重算 `content-length`、删 `etag`；没有 `<head>` 就放最前面（尽力而为）。
  相对 base 让页面里的相对资源解析到 iframe 当前地址——生产是
  `/api/mobile/v1/preview/<ticket>/`，预览环境是 `/preview/f13/__preview/<ticket>/`，
  两边都不需要知道绝对前缀（绝对 `/api/...` base 在预览 scope 里会被中转 404）；
- HTML 超过 `maxHtmlBytes`、或无正文状态码（HEAD/204/304）时不注入；
- 上游若无视 `accept-encoding` 仍压缩：gzip/deflate/br 先解再注入，并把 `content-encoding`
  去掉；**认不出的编码就连 `content-encoding` 一起原样转发**（绝不剥头转发压缩字节）；
- 非 HTML 逐块 `pipe`（3MiB 文件也走流式，不整包缓冲）；
- `set-cookie` 的 `Path=/` 改写成本前缀（防御性）。

---

## 7. 配套的 PWA 侧契约（本 bundle 只负责宿主侧）

`sw.js` 里已加好（只影响 `/api/mobile/v1/preview` 与 `<scope>__preview/` 两条入口，缓存策略一行没动）：

```js
// 页面在拿到 / 切换实例凭据后发一次；token 变了再发一次即可覆盖；退出登录发两个空串
navigator.serviceWorker.controller.postMessage({
  type: 'preview-credentials', instanceId: '<IID>', token: '<TOKEN>',
});
// SW 回执：{ type: 'preview-credentials-ack', ok: true, at: 1764200000000 }
```

UI 侧（另一个分支）要做的：

1. `GET /api/mobile/v1/preview/ports`（**用 `api()`**，自带凭据）拿「电脑上已经起的服务」，
   按 §2.1 的字段区分空列表与 `enumError`；用户点某一条再去发 ticket；
2. `POST /api/mobile/v1/preview-ticket`，body `{port}`，**用现有的 `api()` 发**
   （它会带 `authorization: Bearer` 与 `x-dsh-instance`，正是 oracle 要的凭据）；
3. iframe 用**相对 SW scope 的 URL**，**不要加 `sandbox`**（沙箱会变不透明源，SW 与 cookie 都不生效）：
   - 生产（scope `/`）：`/api/mobile/v1/preview/<ticket>/`；
   - 预览环境（scope `/preview/f13/`）：`/preview/f13/__preview/<ticket>/`，
     即 `new URL('__preview/' + ticket + '/', registration.scope)`。
   SW 会把 scope 内 `__preview/` 改写成宿主的绝对前缀再补 `x-dsh-instance`；
   **必须在 scope 内**，否则 SW 拦不到，中转直接 404 `not found`；
4. 打开前 `await navigator.serviceWorker.ready` 且 `navigator.serviceWorker.controller` 非空，
   否则提示「刷新一次」。**没有 SW 就没有 `x-dsh-instance`，中转直接 404 `not found`** ——
   提示文案要写清楚，别让人以为是 dev server 挂了；
5. 页面先把 `{instanceId, token}` postMessage 给 SW，再调 `ports` / 建 iframe。

---

## 8. 本地验证（不用装插件、不用动 profile）

```powershell
cd D:\Vibe\PWA\pwa-l\preview-bundle
node test/host.mjs     # 48 条：路由 / ticket / 反代改写 / 端口枚举 / 黑名单 / 跨平台解析 / 性能 / 并发
node test/sw.mjs       # 22 条：SW 拦两条入口（绝对前缀 / scope 内 __preview）、补头、改写、绝不写缓存
npm test               # 两个都跑（没有外部依赖）
```

两个测试都不需要测试框架、不连真宿主：

- `test/host.mjs` 起一个真实的本地静态 dev server + 一个「宿主 emulator」（按
  `dsh-host-webserver@0.2.2-rc.5` 的 exact → 最长 prefix 匹配顺序实现），再用真实 HTTP 打它；
  端口枚举部分注入假的 `netstat/tasklist` 输出、起一个真 200+title 的 server 和一个「不回包」
  的 server 来验探测/超时；
- `test/sw.mjs` 把 `../../sw.js` 放进 `node:vm`，桩掉 `self` / `fetch` / `caches` / `IndexedDB`。

手工看一眼（宿主已装本 bundle、移动插件在线时）：

```powershell
$base = 'http://127.0.0.1:49849'
curl.exe -s "$base/api/mobile/v1/preview/health"
# 端口枚举（<TOKEN> = 手机那条 Bearer；直连宿主时不需要 x-dsh-instance）
curl.exe -s "$base/api/mobile/v1/preview/ports" -H "authorization: Bearer <TOKEN>"
curl.exe -s "$base/api/mobile/v1/preview/ports?all=1&refresh=1" -H "authorization: Bearer <TOKEN>"
# 发 ticket
$t = (curl.exe -s -X POST "$base/api/mobile/v1/preview-ticket" `
      -H "authorization: Bearer <TOKEN>" -H "content-type: application/json" `
      -d '{"port":8123}' | ConvertFrom-Json).ticket
# 注意：curl 直连宿主不经过中转，所以能直接打开；手机上是靠 SW 补 x-dsh-instance 才通的
curl.exe -s -i "$base/api/mobile/v1/preview/$t/"
```

---

## 9. P1 明确的边界（没做的）

- 只转发 `GET`/`HEAD`：**不转发写请求**，Vite 的 HMR / WebSocket 不保证
  （宿主 webServer 的 upgrade 表是精确路径，`.../preview/<t>/ws` 没有属主）。
- 只对**相对路径**有效：`<script src="/app.js">` 这种根绝对路径会打到站点根（Caddy），
  不在本前缀内——这是 REPORT §4.4 / §5 的已知限制。
- `<base href="./">` 是相对 base：生产与预览 scope 都成立，嵌套子目录页面里的相对资源也能
  正确解析；但页面若自己做 `history.pushState('/login')` 这类根绝对跳转仍会跳出前缀。
- 预览环境（SW scope `/preview/f13/`）必须让 iframe 地址留在 scope 内
  （`<scope>__preview/<ticket>/`），否则 SW 拦不到、中转 404。
- 不支持 `host` 参数：目标固定 `127.0.0.1` / `::1`（双栈依次试，macOS 上 Vite 只监听 `::1`）。
- 不做端口白名单（只做黑名单）、不开放私网/域名。
- 端口枚举只看 `127.0.0.1 / 0.0.0.0 / ::1 / ::`，且 `port < 1024` 一律不返回；
  进程名在极端情况下可能为空（tasklist 超时且 PowerShell 兜底也不可用）——`pid` 仍然准确。
- 枚举 + 探测是实打实的本机操作：本机 59 个候选（48 个不通）冷启动实测 **1.4–1.6s**
  （netstat 与进程名查询、HTTP 探测重叠；单端口 0.6s 超时）；3s 内重复打开走缓存（~5ms）。
  候选特别多的机器会更慢（并发上限 8、单端口 0.6s），这是刻意的限流。
- **SW 是硬依赖**：SW 未接管 / 被系统清理 / 用户注销 → 中转 404 `not found`。

## 10. 回滚

- 只回滚插件：`plugin_manager remove_bundle`（或禁用）→ 三条路由消失，宿主行为恢复原状；
- 只回滚 PWA：`git revert` 带 `sw.js` 的那个 commit（预览分支删掉即可，其它逻辑不受影响）；
- 本 bundle 没有迁移、没有落盘状态、没有后台定时器。
