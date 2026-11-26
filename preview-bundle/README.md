# dsh-mobile-port-preview —— F13「端口预览」宿主侧

让手机上的 DSH Mobile PWA 用**同源 iframe** 打开电脑 `127.0.0.1:<port>` 上跑的 dev server。

```
手机 PWA ──https──▶ Caddy(VPS) ──▶ dsh-relay(中转) ──WSS隧道──▶ 宿主 ctx.webServer ──▶ 127.0.0.1:<port>
                                  ▲ 只认 x-dsh-instance                    ▲ 本 bundle 注册前缀路由
                                  └── sw.js 补这个头（iframe 自己发不出）
```

本目录是**独立 Cordis bundle**：不改 `dsh-mobile-plugin`、不碰中转 / Caddy / VPS，
装上就多两条宿主路由，卸载即恢复。

- 版本：`0.1.0`（`index.js` 里的 `VERSION` 与 `package.json` 必须一致，测试会断言）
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
# → 200 {"ok":true,"version":"0.1.0",...}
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

发 ticket 的响应示例（`expiresIn` 固定 60）：

```json
{"ok":true,"ticket":"8f3c…-…","port":8000,"expiresAt":1764200000000,"expiresIn":60,
 "path":"/api/mobile/v1/preview/8f3c…-…/"}
```

错误一律 `{"ok":false,"error":{"code","message"}}`；反代失败给 iframe 看的是**可读 HTML**
（带 `x-preview-error` 响应头），状态码：`400` 形状/端口不合法 · `401` 票无效/过期/超次 ·
`403` 黑名单端口/无权限 · `404` 上游原样 · `405` 非 GET/HEAD · `502` 上游连不上 ·
`504` 上游超时。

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
- `content-type: text/html` 时在 `<head>` 后注入
  `<base href="/api/mobile/v1/preview/<ticket>/">`，重算 `content-length`、删 `etag`；
  没有 `<head>` 就放最前面（尽力而为）；
- HTML 超过 `maxHtmlBytes`、或无正文状态码（HEAD/204/304）时不注入；
- 上游若无视 `accept-encoding` 仍压缩：gzip/deflate/br 先解再注入，并把 `content-encoding`
  去掉；**认不出的编码就连 `content-encoding` 一起原样转发**（绝不剥头转发压缩字节）；
- 非 HTML 逐块 `pipe`（3MiB 文件也走流式，不整包缓冲）；
- `set-cookie` 的 `Path=/` 改写成本前缀（防御性）。

---

## 7. 配套的 PWA 侧契约（本 bundle 只负责宿主侧）

`sw.js` 里已加好（只影响 `/api/mobile/v1/preview` 前缀，缓存策略一行没动）：

```js
// 页面在拿到 / 切换实例凭据后发一次；token 变了再发一次即可覆盖；退出登录发两个空串
navigator.serviceWorker.controller.postMessage({
  type: 'preview-credentials', instanceId: '<IID>', token: '<TOKEN>',
});
// SW 回执：{ type: 'preview-credentials-ack', ok: true, at: 1764200000000 }
```

UI 侧（另一个分支）要做的：

1. `POST /api/mobile/v1/preview-ticket`，body `{port}`，**用现有的 `api()` 发**
   （它会带 `authorization: Bearer` 与 `x-dsh-instance`，正是 oracle 要的凭据）；
2. iframe 用同源 URL `/api/mobile/v1/preview/<ticket>/`，**不要加 `sandbox`**
   （沙箱会变不透明源，SW 与 cookie 都不生效）；
3. 打开前 `await navigator.serviceWorker.ready` 且 `navigator.serviceWorker.controller` 非空，
   否则提示「刷新一次」。**没有 SW 就没有 `x-dsh-instance`，中转直接 404 `not found`** ——
   提示文案要写清楚，别让人以为是 dev server 挂了；
4. 页面先把 `{instanceId, token}` postMessage 给 SW，再建 iframe。

---

## 8. 本地验证（不用装插件、不用动 profile）

```powershell
cd D:\Vibe\PWA\pwa-l\preview-bundle
node test/host.mjs     # 33 条：宿主侧路由 / ticket / 黑名单 / 405 / base 注入 / 静态资源 / 超时 / 502
node test/sw.mjs       # 14 条：SW 只拦预览前缀、补两个头、绝不写缓存、其它请求照旧
npm test               # 两个都跑（没有外部依赖）
```

两个测试都不需要测试框架、不连真宿主：

- `test/host.mjs` 起一个真实的本地静态 dev server + 一个「宿主 emulator」（按
  `dsh-host-webserver@0.2.2-rc.5` 的 exact → 最长 prefix 匹配顺序实现），再用真实 HTTP 打它；
- `test/sw.mjs` 把 `../../sw.js` 放进 `node:vm`，桩掉 `self` / `fetch` / `caches` / `IndexedDB`。

手工看一眼（宿主已装本 bundle、移动插件在线时）：

```powershell
$base = 'http://127.0.0.1:49849'
curl.exe -s "$base/api/mobile/v1/preview/health"
# 发 ticket（把 <TOKEN> 换成手机那条 Bearer；直连宿主时不需要 x-dsh-instance）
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
- `<base>` 固定指到 ticket 根（任务规定的形状），嵌套子目录页面里的相对资源会指错。
- 不支持 `host` 参数：目标固定 `127.0.0.1` / `::1`（双栈依次试，macOS 上 Vite 只监听 `::1`）。
- 不做端口白名单（只做黑名单）、不开放私网/域名。
- **SW 是硬依赖**：SW 未接管 / 被系统清理 / 用户注销 → 中转 404 `not found`。

## 10. 回滚

- 只回滚插件：`plugin_manager remove_bundle`（或禁用）→ 两条路由消失，宿主行为恢复原状；
- 只回滚 PWA：`git revert` 带 `sw.js` 的那个 commit（预览分支删掉即可，其它逻辑不受影响）；
- 本 bundle 没有迁移、没有落盘状态、没有后台定时器。
