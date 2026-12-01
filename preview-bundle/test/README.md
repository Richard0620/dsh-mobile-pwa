# 本地测试（不需要 DSH / 不装插件 / 无测试框架）

```powershell
cd D:\Vibe\PWA\pwa-l\preview-bundle
node test/host.mjs       # 宿主侧 48 条
node test/sw.mjs         # Service Worker 22 条
```

都是普通 Node ESM 脚本（Node 18+，实测 v24.10.0），只用 `node:assert` / `node:http` /
`node:vm`；有失败时进程退出码为 1。输出一行一个 `PASS` / `FAIL`。

## host.mjs —— 宿主侧路由

1. 起一个**真实**的本地静态 dev server（`127.0.0.1:<随机端口>`），提供：
   - `/`、`/index.html`（带 `<head>` 的 HTML）、`/no-head.html`（无 head 片段）
   - `/style.css`、`/pic.png`、`/big.bin`（3 MiB，验证流式）
   - `/missing`（上游 404）、`/boom`（上游 500）、`/redirect`（302）
   - `/headers.html`（自带 `X-Frame-Options: DENY` + CSP + `Set-Cookie: Path=/`）
   - `/gzip.html`（无视 `accept-encoding` 一律 gzip）
   - `/slow`（400ms 才回，用于 504）、`/echo/**`（回显路径与请求头）
2. 起一个**宿主 emulator**：按 `@deepseek-ai/dsh-host-webserver@0.2.2-rc.5` 的匹配顺序
   （`exact` → 最长 `prefix` → fallback，见 `src/index.ts:445` 与 `:654`）调 handler；
   `register` 重复 `(kind, path)` 抛错，和真宿主一致。它同时扮演移动插件的凭据 oracle
   （`/api/mobile/v1/sessions`：`Bearer good-token` → 200，`Bearer viewless` → 403，其它 401）。
3. 用**真实 HTTP** 逐条断言：路由挂载、health、凭据三态、ticket 复用/超次/过期、
   黑名单与非法端口、DSH 自己端口、405、HTML `<base>` 注入（含 `<head>` 缺失与
   `content-length` 重算）、CSS/PNG/3MiB 字节一致、HEAD、上游 404/500/302 透传、
   XFO/CSP 剥除、`Set-Cookie` Path 改写、gzip 解码再注入、路径+query 原样、
   剥 `cookie`/`x-dsh-*`/`accept-encoding`、`x-forwarded-prefix`、502、504、
   以及关掉凭据校验的场景。
4. 端口枚举（场景 F–H）：
   - 注入**假的 win32 命令**：8 条 netstat（含 445、6379、7897、8000、5173、同一端口的
     v4/v6 两条、一个不回包的端口）+ tasklist，配一个真 200+`<title>` 的 server 和一个
     「接受连接但永不回包」的 server；
   - 断言：只返回 HTTP 可打开的那一个（`ok/title/pid/process/status` 全对）、默认过滤 445/6379/
     DSH 自己端口/探测不通端口、v4+v6 去重、`?all=1` 带 `blacklist`/`probe-failed`、
     常见端口优先 + 其余升序、`cached` 与 `?refresh=1` 的枚举次数（打桩计数）；
   - 枚举失败：命令不存在 / 命令超时（`scanTimeoutMs: 120`）→ 200 + `ports: []` + `enumError`；
   - 三个平台的解析器直接喂样例输出（macOS lsof / Linux ss / Windows netstat+tasklist）
     以及 `<title>` 实体解码。
5. 性能与并发（场景 I–J）：
   - 三条桩命令都延迟 800ms → 仍能在 `scanTimeoutMs`（2s）内返回、不报 `enumError`
     （tasklist 0.6s 宽限被掐断，netstat/PowerShell 的 0.8s 决定上界，远小于 2s）；
   - 扫描进行中并发发两个请求 → `netstat` 只跑 1 次，两个响应的 `scannedAt` 相同、
     `cached` 都是 `false`。

## sw.mjs —— Service Worker

把 `../../sw.js` 放进 `node:vm`，桩掉 `self` / `fetch` / `caches` / `IndexedDB`：

- 预览前缀（含子路径）被拦截，并补 `x-dsh-instance` + `Authorization: Bearer`；
  `/api/mobile/v1/preview/ports`（UI 的地址列表）也走这条前缀，同样补头、不缓存；
- **scope 内 `__preview/` 入口**：生产 scope（`/`）下 `/__preview/<ticket>/x.js` 被改写；
  把 `self.registration.scope` 改成 `https://dsh.example/preview/f13/` 后，
  `/preview/f13/__preview/<ticket>/x.js`、文档根、带 query 三种请求都被改写成
  `/api/mobile/v1/preview/<ticket>/...` 并补头；scope 内 `__previewx` 不被误改写；
  同一 scope 下生产用的绝对 `/api/mobile/v1/preview/...` 仍被拦截（两条规则不互吞）；
  `__preview/` 的 POST 原样放行；
- 页面请求里自带的旧头会被最新凭据覆盖；
- `postMessage({type:'preview-credentials'})` 写入 IDB（key `current`），token 变了能覆盖，
  回执 `preview-credentials-ack`；空串 = 清除；
- 无凭据时补 `x-preview-no-instance: 1`（页面据此提示刷新）；
- 预览请求**一次都没有** `caches.put`；
- 前缀边界：`/api/mobile/v1/previewx`、`/api/mobile/v1/preview-ticket` 不被误拦；
- `/api/**`、`/agents/**` 照旧直通；静态 `/index.html` 照旧走「fetch + 写 CACHE」；
- 非 `preview-credentials` 的 message 被忽略。
