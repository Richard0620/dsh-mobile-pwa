/**
 * dsh-mobile-port-preview —— 「端口预览」的宿主侧反代（F13）。
 *
 * 目标：手机上的 PWA 用同源 iframe 打开电脑 `127.0.0.1:<port>` 上跑的 dev server。
 *
 * ## 为什么需要这个 bundle
 *
 * 手机 → Caddy（VPS）→ 中转 `dsh-relay` → WSS 隧道 → 宿主 `ctx.webServer`。
 * 中转**不校验凭据**，只按 `x-dsh-instance` 头选路；宿主的 `/api/*` 也不拦新前缀。
 * 于是「手机上打开本机端口」只差一条前缀反代：本 bundle 注册
 * `POST /api/mobile/v1/preview-ticket`（发 ticket）与 `prefix /api/mobile/v1/preview`（反代）。
 *
 * **硬前置：iframe 发不出自定义头。** 中转要求每个请求都带 `x-dsh-instance`，而 iframe 的
 * 文档请求和全部子资源请求（css/js/png…）都带不出这个头。所以 PWA 的 `sw.js` 必须在
 * `/api/mobile/v1/preview` 前缀上补 `x-dsh-instance` 与 `authorization`。本 bundle 的
 * ticket 只解决「反代路由自己认什么」，不解决中转选路——SW 没接管时整条链会在中转 404。
 *
 * ## 路由
 *
 * | 路由 | kind | 方法 | 说明 |
 * |---|---|---|---|
 * | `/api/mobile/v1/preview-ticket` | exact | POST | 发 ticket；body `{port, writable?}` |
 * | `/api/mobile/v1/preview` | prefix | GET/HEAD/OPTIONS（可写票再加 POST/PUT/PATCH/DELETE） | 反代；`/preview/<ticket>/<path...>` |
 * | `/api/mobile/v1/preview/health` | （前缀内） | GET/HEAD | 自检，不要 ticket |
 * | `/api/mobile/v1/preview/ports` | （前缀内） | GET/HEAD | 枚举本机在监听、能 HTTP 打开的端口 |
 *
 * 自检与端口枚举都是前缀路由内的特判（`/preview/health`、`/preview/ports` 不会和 ticket
 * 混淆，因为 ticket 是 `randomUUID()` 生成的）。`ports` 与发 ticket 同级：同一份凭据校验，
 * 失败同样 fail closed。
 *
 * ## 端口枚举（GET /preview/ports）
 *
 * 目标：用户不用手输端口，打开配置页就列出「电脑上已经起的服务」。
 *
 * - 跨平台：win32 用 `netstat -ano`（LISTENING）拿到端口，`tasklist` 与 PowerShell
 *   `Get-Process` **同时跑**（0.6s / 剩余预算，谁先成功用谁）补进程名；netstat 一回来就
 *   开始 HTTP 探测，**进程名与探测重叠**，冷启动省 ~1s；
 *   darwin/linux 用 `lsof -nP -iTCP -sTCP:LISTEN`，失败退 `ss -ltnp`。所有命令共享
 *   `scanTimeoutMs`（默认 2s）总预算；枚举失败返回 `{ok:true, ports:[], enumError}`，
 *   **不抛也不 5xx**——前端要能区分「没有服务」和「枚举失败」。
 * - 过滤（顺序）：只留 `127.0.0.1 / 0.0.0.0 / ::1 / ::` → 丢掉 `<1024` → 丢掉黑名单
 *   （与发券/反代共用 `blockedPorts()`，含 `ctx.webServer.port`）→ 同端口 v4/v6 去重。
 * - 探测：HEAD `/`（0.6s、不跟随重定向、非 2xx/3xx 视为不通），通了且是 HTML 再 GET
 *   读前 4KB 抓 `<title>`（拿不到就空串）。默认只回 `ok:true`；`?all=1` 回全部候选并带
 *   `reason: 'blacklist' | 'probe-failed'`（调试用，**不探测**黑名单端口）。
 * - 排序：常见 dev 端口（3000/3001/4173/5000/5173/8000/8080/8888）按表内顺序优先，
 *   其余按端口号升序。
 * - 缓存：3s（`?refresh=1` 跳过）；并发的请求共用同一次扫描；探测并发上限 8。
 *
 * ## ticket 语义：一次性 → 「60s 内可复用 N 次」
 *
 * 最初的设计是「认完即删」的一次性 ticket。但 iframe 打开一个页面会并发拉十几个子资源
 * （html/css/js/png/字体），全部同属一个 ticket；一次性会让除了首帧之外的请求全 401，
 * 页面裸奔。所以改成：**ticket 绑定端口，在 TTL（默认 60s）内最多复用 N 次（默认 500），
 * 到期或超次即作废**。`N=500` 是「一个页面约几十个资源 + 重试」的余量；60s 之后即使
 * 预算没用完也失效，避免一张票长期挂着。超过预算后该 ticket 立即从表里删掉，再用回 401。
 *
 * 这也意味着 ticket 不是「一次授权」而是「60s 的只读/可写窗口」——所以下面的安全边界
 * （端口黑名单 + 方法白名单 + 只拨环回 + 60s）必须同时成立。F14 起，发 ticket 时显式带
 * `writable: true` 才会放行写方法；默认仍是只读。可写票额外透传请求体（10MiB 上限）与
 * cookie 等业务头，并把 Set-Cookie / 3xx Location 关进当前 ticket 前缀。
 *
 * ## 安全边界（刻意比原生预览更严）
 *
 * - 目标主机固定 `127.0.0.1` / `::1`（双栈依次试，macOS 上 Vite 只监听 `::1`），不接受
 *   客户端指定 host；URL 里也没有 port 段，端口只从 ticket 记录里取（这就是「端口一致」：
 *   客户端没有任何地方能改端口）。
 * - 只读 ticket 只转发 `GET`/`HEAD`/`OPTIONS`，其它方法 `405`；可写 ticket 额外放行
 *   `POST`/`PUT`/`PATCH`/`DELETE`（F14）。
 * - 端口黑名单：常见管理端口 + 中转/push/Caddy/agents 端口 + **`ctx.webServer.port`
 *   本身**（DSH 的 web 端口，按身份动态取，和 `dsh-mobile-plugin` 的 protectedPorts 同一条理由）。
 * - 发 ticket 默认要求设备凭据（`requireCredential: true`）：拿客户端带来的
 *   `x-dsh-device-credential` / `Authorization: Bearer` 向本机回环
 *   `GET /api/mobile/v1/sessions` 问一次（30s 缓存），200/403/401 分别对应
 *   放行/无权限/无效。**端口枚举走同一道闸门**。**中转不校验凭据**（见 REPORT E3），
 *   所以这一道是必要的：否则任何知道实例号的人都能通过中转把本机任意非黑名单端口打开、
 *   或看到本机在跑什么。宿主没装移动插件（oracle 不可达）时**fail closed**（503），
 *   不会静默放开。
 *
 * ## 响应改写
 *
 * - 剥 `x-frame-options`、`content-security-policy`（report-only 也剥）：目标页自己带
 *   `DENY` / `frame-ancestors 'none'` 时，不剥就是白屏。
 * - `content-type: text/html` 时在 `<head>` 后注入 **`<base href="./">`**（相对 base）：
 *   页面里的相对资源就会解析到 iframe 当前地址（生产 `/api/mobile/v1/preview/<ticket>/`，
 *   预览环境 `/preview/f13/__preview/<ticket>/`），再由 SW 补头/改写。没有 `<head>` 就放最前面。
 *   HTML 最多缓冲默认 2MiB，超过就原样流式回写（不注入），逐块 pipe，不整包缓冲。
 * - 请求侧剥掉 `accept-encoding`：让上游一定回明文，注入不会踩 gzip。若上游仍然自行
 *   压缩（无视 accept-encoding），能解的（gzip/deflate/br）先解再注入；解不开的就把
 *   `content-encoding` 原样留着转发——绝不做「剥掉头却转发压缩字节」这种会把页面弄花的事。
 * - `set-cookie` 统一去掉 `Domain`、把 `Path` 改写成当前 ticket 前缀；没有 `Path` 就补上。
 * - 3xx 的 `Location`：根绝对路径与本机环回绝对地址改写回 ticket 前缀，外部域名原样保留。
 * - 上游 4xx/5xx 状态码原样透传。
 *
 * ## 已知边界（P1 不做）
 *
 * - 不转发 WebSocket / HMR 升级请求（Vite 的 HMR/WS 不保证）。
 * - 只对**相对路径**有效：`<script src="/app.js">` 这种根绝对路径会打到站点根（Caddy）。
 *   `<base href="./">` 是相对 base，嵌套子目录页面里的相对资源能正确解析（不再固定指 ticket 根）。
 * - 不做端口白名单，不做域名/私网目标。
 */

import { createHash, randomUUID } from 'node:crypto'
import { execFile as nodeExecFile } from 'node:child_process'
import http from 'node:http'
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib'

export const name = 'dsh-mobile-port-preview'

/**
 * 只等宿主 webServer。路由由 `ctx.webServer.register` 挂，不读 sessions / 模型任何东西。
 * 宿主 0.2.2-rc.5 的签名（`dsh-host-webserver/src/index.ts:445`）：
 *   register(route: WebRoute): () => void
 *   WebRoute = { kind: 'exact'|'prefix'; path: string; handler(req, res) }
 * 重复 (kind, path) 抛错；handler 拥有完整响应生命周期。
 */
export const inject = ['webServer']

/** 与 package.json 的 version 保持一致（test/host.mjs 会断言两者相等）。 */
const VERSION = '0.2.0'

const PREFIX = '/api/mobile/v1/preview'
const TICKET_PATH = `${PREFIX}-ticket`
const HEALTH_PATH = `${PREFIX}/health`
const PORTS_PATH = `${PREFIX}/ports`

/** 只读 ticket 放行的方法（OPTIONS 也放行，方便上游自己处理预检）。 */
const READONLY_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
/** 可写 ticket 放行的方法（F14：按端口开启交互后才会发这种票）。 */
const WRITABLE_METHODS = new Set([...READONLY_METHODS, 'POST', 'PUT', 'PATCH', 'DELETE'])
const READONLY_ALLOW = 'GET, HEAD, OPTIONS'
const WRITABLE_ALLOW = 'GET, HEAD, OPTIONS, POST, PUT, PATCH, DELETE'
/** 需要改写的 3xx 状态码。 */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

const DEFAULTS = {
  /** 发 ticket 前是否要求设备凭据（见文件头「安全边界」）。 */
  requireCredential: true,
  /** ticket 有效期。 */
  ticketTtlMs: 60_000,
  /** 一张 ticket 在有效期内最多能用多少次（iframe 子资源全靠它）。 */
  ticketReuseLimit: 500,
  /** 上游 socket 空闲超时：HEAD / 静态资源。 */
  upstreamTimeoutMs: 30_000,
  /** 需要注入 <base> 的 HTML 最多缓冲多少字节，超过就原样流式回写。 */
  maxHtmlBytes: 2 * 1024 * 1024,
  /** 可写 ticket 转发请求体的大小上限（超过回 413）。 */
  maxBodyBytes: 10 * 1024 * 1024,
  /** 允许的最小端口。默认 1（任务口径 1–65535）；想按 REPORT 收紧到 1024 就改这里。 */
  minPort: 1,
  /** 同时存在的 ticket 上限（防刷；超出时先清过期、再丢最老的）。 */
  maxTickets: 64,
  /** 凭据校验结果缓存多久（按凭据 sha256）。 */
  credentialCacheTtlMs: 30_000,
  /** 用哪条宿主路由当「凭据 oracle」。 */
  authOraclePath: '/api/mobile/v1/sessions',
  /** 追加黑名单（与内置名单取并集）。 */
  extraBlockedPorts: [],

  /* ---- 端口枚举（GET /api/mobile/v1/preview/ports） ---- */
  /** 用哪个平台的枚举策略；默认 process.platform。测试可覆盖。 */
  platform: process.platform,
  /** 跑外部命令的函数；默认 node:child_process.execFile。测试可注入。 */
  execFile: nodeExecFile,
  /** 一次枚举（netstat/lsof + tasklist 全部命令）的总超时。 */
  scanTimeoutMs: 2_000,
  /** 单个端口的 HEAD / GET 探测超时（本机端口要么秒连要么秒拒）。 */
  probeTimeoutMs: 600,
  /** 端口列表缓存多久（?refresh=1 跳过）。 */
  portsCacheTtlMs: 3_000,
  /** 同时探测的端口数上限。 */
  probeConcurrency: 8,
}

/**
 * 内置端口黑名单。取并集：
 * - 系统/远程管理：22(ssh) 135(rpc) 139/445(smb) 3389(rdp) 5900(vnc)
 * - 数据库/缓存：1433 1521 3306 5432 6379 9042 11211 27017 27018
 * - 中间件/搜索：2375/2376(docker) 2379(etcd) 5672/15672(rabbitmq) 8500/8600(consul)
 *   9200/9300(es) 5601(kibana) 2181(zk) 7001(weblogic)
 * - DSH 自身这条链：80/443 8443(Caddy) 18787(LAN) 18788(中转) 18789(push) 18888(agents)
 *
 * 刻意**不**拦 3000/4173/5173/8000/8080/8888 等常见 dev 端口。
 */
const BLOCKED_PORTS = new Set([
  22, 80, 135, 139, 443, 445, 1433, 1521, 2049, 2181, 2375, 2376, 2379,
  3306, 3389, 5432, 5601, 5672, 5900, 6379, 7001, 8443, 8500, 8600,
  9042, 9200, 9300, 11211, 15672, 18787, 18788, 18789, 18888, 27017, 27018,
])

/** 逐跳头，转发时两边都剥。 */
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
])

/* ------------------------------------------------------------------ 纯函数 */

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ))
}

/** `<head>` 后插 base；没有 head 就放最前面（尽力而为，见文件头）。 */
function injectBase(html, baseHref) {
  const tag = `<base href="${escapeHtml(baseHref)}">`
  const match = /<head(\s[^>]*)?>/i.exec(html)
  if (match === null) return tag + html
  const at = match.index + match[0].length
  return html.slice(0, at) + tag + html.slice(at)
}

function isHtmlType(contentType) {
  const value = String(contentType || '')
  return /^text\/html\b/i.test(value) || /^application\/xhtml\+xml\b/i.test(value)
}

/** 能解就解；解不开的编码交给调用方原样转发。 */
function decoderFor(encoding) {
  switch (encoding) {
    case 'gzip':
    case 'x-gzip':
      return (buf) => gunzipSync(buf)
    case 'deflate':
      return (buf) => inflateSync(buf)
    case 'br':
      return (buf) => brotliDecompressSync(buf)
    default:
      return null
  }
}

/** 拨号失败（换下一个环回地址重试），其它错误直接报。 */
function isDialFailure(error) {
  const code = error && error.code
  return code === 'ECONNREFUSED' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH'
    || code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT' || code === 'ENOTFOUND'
}

/* ----------------------------------------------------- 端口枚举（跨平台） */

/**
 * 允许出现在候选里的监听地址：本机回环 + 通配。
 * 别的地址（局域网 IP、域名）一律丢掉——预览只承诺「电脑自己」。
 */
const ALLOWED_LISTEN_HOSTS = new Set(['127.0.0.1', '0.0.0.0', '::1', '::'])

/** 常见 dev 端口：列表越靠前越优先，其余按端口号升序。 */
const COMMON_PORTS = [3000, 3001, 4173, 5000, 5173, 8000, 8080, 8888]

/** 统一监听地址写法：去 zone、`*`→0.0.0.0、IPv4-mapped→127.0.0.1。 */
function normalizeListenHost(host) {
  let value = String(host || '').trim().toLowerCase()
  const zone = value.indexOf('%')
  if (zone !== -1) value = value.slice(0, zone)
  if (value === '*' || value === '') return '0.0.0.0'
  if (value === '::ffff:127.0.0.1') return '127.0.0.1'
  return value
}

/** `127.0.0.1:8000` / `[::1]:8000` / `*:8000` / `[::]:8000` → {host, port}。 */
function splitListenAddress(text) {
  const value = String(text || '').trim()
  if (!value) return null
  const bracketed = /^\[([^\]]+)\]:(\d+)$/.exec(value)
  if (bracketed) return { host: normalizeListenHost(bracketed[1]), port: Number(bracketed[2]) }
  const wildcard = /^\*:(\d+)$/.exec(value)
  if (wildcard) return { host: '0.0.0.0', port: Number(wildcard[1]) }
  const plain = /^([^:]+):(\d+)$/.exec(value)
  if (plain) return { host: normalizeListenHost(plain[1]), port: Number(plain[2]) }
  // 兜底：不带方括号的 IPv6 / 其它写法，按最后一个冒号切。
  const at = value.lastIndexOf(':')
  if (at === -1) return null
  const port = Number(value.slice(at + 1))
  if (!Number.isInteger(port)) return null
  return { host: normalizeListenHost(value.slice(0, at).replace(/^\[|\]$/g, '')), port }
}

/**
 * Windows `netstat -ano`：只认 TCP + LISTENING 行。
 * 形如 `TCP    127.0.0.1:8000    0.0.0.0:0    LISTENING    1234`
 * 这里拿不到进程名（PID 交给 tasklist 补）。
 */
export function parseNetstatOutput(stdout) {
  const rows = []
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const text = line.trim()
    if (!text) continue
    const fields = text.split(/\s+/)
    if (fields.length < 4 || !/^TCP$/i.test(fields[0])) continue
    if (!fields.some((field) => /^LISTENING$/i.test(field))) continue
    const local = splitListenAddress(fields[1])
    if (local === null) continue
    const pid = Number(fields[fields.length - 1])
    rows.push({ host: local.host, port: local.port, pid: Number.isInteger(pid) ? pid : null, process: '' })
  }
  return rows
}

/** Windows `tasklist /FO CSV /NH`：`"node.exe","1234",...` → Map(pid → 进程名)。 */
export function parseTasklistOutput(stdout) {
  const names = new Map()
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const match = /^"([^"]*)","(\d+)"/.exec(line.trim())
    if (match === null) continue
    names.set(Number(match[2]), match[1])
  }
  return names
}

/** Windows PowerShell 兜底：`Get-Process | ForEach-Object { "$($_.Id),$($_.ProcessName)" }` → Map(pid → 进程名)。 */
export function parsePowerShellProcessOutput(stdout) {
  const names = new Map()
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const match = /^(\d+),(.+)$/.exec(line.trim())
    if (match === null) continue
    names.set(Number(match[1]), match[2].trim())
  }
  return names
}

/** macOS `lsof -nP -iTCP -sTCP:LISTEN`：`node 1234 user 23u IPv4 ... TCP 127.0.0.1:3000 (LISTEN)`。 */
export function parseLsofOutput(stdout) {
  const rows = []
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const text = line.trim()
    if (!text.endsWith('(LISTEN)')) continue
    const fields = text.split(/\s+/)
    if (fields.length < 3) continue
    const local = splitListenAddress(fields[fields.length - 2])
    if (local === null) continue
    const pid = Number(fields[1])
    rows.push({ host: local.host, port: local.port, pid: Number.isInteger(pid) ? pid : null, process: fields[0] })
  }
  return rows
}

/**
 * Linux `ss -ltnp`：`LISTEN 0 128 127.0.0.1:3000 0.0.0.0:* users:(("node",pid=1234,fd=20))`。
 * 进程名/ PID 需要权限才看得见；拿不到就留空，不影响端口列表。
 */
export function parseSsOutput(stdout) {
  const rows = []
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const text = line.trim()
    if (!/^LISTEN\b/.test(text)) continue
    const fields = text.split(/\s+/)
    if (fields.length < 4) continue
    const local = splitListenAddress(fields[3])
    if (local === null) continue
    const proc = /users:\(\("([^"]+)",pid=(\d+)/.exec(text)
    rows.push({
      host: local.host,
      port: local.port,
      pid: proc ? Number(proc[2]) : null,
      process: proc ? proc[1] : '',
    })
  }
  return rows
}

/** 4KB 以内抓 `<title>`；拿不到就空串（不报错），最多 120 字符。 */
export function extractTitle(text, limit = 120) {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(String(text || ''))
  if (match === null) return ''
  const title = match[1]
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()
  return title.slice(0, limit)
}

/** 跑一条命令，自带超时（不依赖 execFile 的 timeout 选项，方便测试注入）；永不 reject。 */
function runCommand(exec, file, args, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false
    let child = null
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => {
      try { child?.kill?.() } catch {}
      finish({ ok: false, code: null, stdout: '', error: `timeout after ${timeoutMs}ms` })
    }, Math.max(1, timeoutMs))
    try {
      child = exec(file, args, { timeout: Math.max(1, timeoutMs), windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
        if (error) {
          finish({
            ok: false,
            code: typeof error.code === 'number' ? error.code : null,
            stdout: String(stdout || ''),
            error: String(error.message || error),
          })
          return
        }
        finish({ ok: true, code: 0, stdout: String(stdout || ''), error: '' })
      })
    } catch (error) {
      finish({ ok: false, code: null, stdout: '', error: String(error?.message || error) })
    }
  })
}

/** 并发上限为 limit 的 map（探测最多同时 8 个）。 */
async function mapLimit(items, limit, worker) {
  const results = new Array(items.length)
  let next = 0
  const size = Math.min(Math.max(1, limit), items.length)
  const runners = Array.from({ length: size }, async () => {
    for (;;) {
      const index = next
      next += 1
      if (index >= items.length) return
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

/** 解析 `/api/mobile/v1/preview/<ticket>/<path...>`；不是这个形状返回 null。 */
function parsePreviewPath(pathname) {
  if (pathname === PREFIX || pathname === `${PREFIX}/`) {
    return { ticket: '', upstreamPath: '/' }
  }
  if (!pathname.startsWith(`${PREFIX}/`)) return null
  const rest = pathname.slice(PREFIX.length + 1)
  const slash = rest.indexOf('/')
  let ticket = slash === -1 ? rest : rest.slice(0, slash)
  const upstreamPath = slash === -1 ? '/' : rest.slice(slash)
  try {
    ticket = decodeURIComponent(ticket)
  } catch {
    return null
  }
  return { ticket, upstreamPath }
}

/**
 * 请求侧要转发的头：剥逐跳、宿主头、authorization、accept-encoding，加 x-forwarded-*。
 * 只读请求保持原有边界（不带 cookie）；可写 ticket 才把 cookie 等业务头透传给上游，
 * 否则 dev server 上的登录态/表单 CSRF 拿不到。
 */
function requestHeadersFor(req, ticket, { forwardCookie = false } = {}) {
  const headers = {}
  for (const [rawName, value] of Object.entries(req.headers)) {
    const name = rawName.toLowerCase()
    if (value === undefined) continue
    if (HOP_BY_HOP.has(name)) continue
    if (name === 'host' || name === 'authorization' || name === 'accept-encoding') continue
    if (name === 'cookie' && !forwardCookie) continue
    if (name.startsWith('x-dsh-') || name.startsWith('x-forwarded-')) continue
    headers[name] = value
  }
  headers['x-forwarded-prefix'] = `${PREFIX}/${encodeURIComponent(ticket)}`
  if (req.headers.host) headers['x-forwarded-host'] = req.headers.host
  return headers
}

/**
 * 把上游 Set-Cookie 关进当前 ticket 的路径里：
 * - 去掉 Domain=...（否则 dev server 的 cookie 会串到别的端口/票）；
 * - Path=... 一律改写成 `<base>/`；原本没有 Path 就补一条。
 */
function rewriteSetCookie(line, cookiePath) {
  const parts = String(line).split(';').map((part) => part.trim()).filter(Boolean)
  if (parts.length === 0) return String(line)
  const out = [parts[0]]
  let hasPath = false
  for (const attr of parts.slice(1)) {
    if (/^domain\s*=/i.test(attr)) continue
    if (/^path\s*=/i.test(attr)) {
      if (!hasPath) {
        out.push(`Path=${cookiePath}`)
        hasPath = true
      }
      continue
    }
    out.push(attr)
  }
  if (!hasPath) out.push(`Path=${cookiePath}`)
  return out.join('; ')
}

/**
 * 3xx Location 改写（只改写「会回到预览代理」的两类地址）：
 * - 根绝对路径 `/x`（非 `//`）→ `${base}/x`；
 * - `http://127.0.0.1:<port>/...` / `http://localhost:<port>/...` → `${base}<path+query>`；
 * 外部域名保持原样。
 */
function rewriteLocation(location, base, port) {
  const raw = String(location || '')
  if (!raw) return raw
  if (raw.startsWith('/') && !raw.startsWith('//')) return `${base}${raw}`
  let url = null
  try {
    url = new URL(raw)
  } catch {
    return raw
  }
  if (url.protocol !== 'http:') return raw
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost'
  if (!loopback || Number(url.port) !== Number(port)) return raw
  return `${base}${url.pathname}${url.search}${url.hash}`
}

/**
 * 响应侧要回给浏览器的头：剥逐跳/框架限制/二次压缩，改写 set-cookie 的 Path 与 3xx Location。
 * @param raw 上游响应头
 * @param base 本前缀 `/api/mobile/v1/preview/<ticket>`（不带尾斜杠）
 * @param meta 当前票的状态码与端口（Location 改写用）
 */
function responseHeadersFor(raw, base, { status = 0, port = 0 } = {}) {
  const headers = {}
  for (const [rawName, value] of Object.entries(raw)) {
    if (value === undefined) continue
    const name = rawName.toLowerCase()
    if (HOP_BY_HOP.has(name)) continue
    if (name === 'x-frame-options') continue
    if (name === 'content-security-policy' || name === 'content-security-policy-report-only') continue
    headers[name] = value
  }
  const cookiePath = base.endsWith('/') ? base : `${base}/`
  if (headers['set-cookie']) {
    const list = Array.isArray(headers['set-cookie']) ? headers['set-cookie'] : [headers['set-cookie']]
    // 不同端口/票的 cookie 天然隔离：Path 固定在当前 ticket 前缀上，并去掉 Domain。
    headers['set-cookie'] = list.map((line) => rewriteSetCookie(line, cookiePath))
  }
  if (REDIRECT_STATUSES.has(Number(status)) && headers.location) {
    headers.location = Array.isArray(headers.location)
      ? headers.location.map((value) => rewriteLocation(value, base, port))
      : rewriteLocation(headers.location, base, port)
  }
  headers['x-preview-proxy'] = 'dsh-mobile-port-preview'
  return headers
}

/* --------------------------------------------------------------- 服务实现 */

/**
 * 一条 ticket 记录。
 * @typedef {{ port: number, writable: boolean, expiresAt: number, remaining: number }} TicketRecord
 */

/**
 * 建立这套反代的运行时状态。状态放在 apply 闭包里（不进模块级），
 * 这样同一进程里多次 apply（测试 / 换代）互不串。
 */
function createGateway(ctx, config = {}) {
  const options = {
    ...DEFAULTS,
    ...config,
    extraBlockedPorts: Array.isArray(config.extraBlockedPorts) ? config.extraBlockedPorts : DEFAULTS.extraBlockedPorts,
  }
  const log = (level, ...args) => {
    try {
      const fn = ctx.logger && ctx.logger[level]
      if (typeof fn === 'function') fn.call(ctx.logger, ...args)
    } catch {
      /* 日志失败不影响请求 */
    }
  }

  /** @type {Map<string, TicketRecord>} */
  const tickets = new Map()
  /** @type {Map<string, { verdict: string, at: number }>} */
  const credentialCache = new Map()
  /** 端口枚举：3s 缓存；并发的请求共用同一次扫描（前端一刷新不会打两次 netstat）。 */
  let portsCache = null
  let portsInflight = null

  const ownWebPort = () => (Number.isInteger(ctx.webServer?.port) ? ctx.webServer.port : null)

  function blockedPorts() {
    const set = new Set(BLOCKED_PORTS)
    for (const port of options.extraBlockedPorts) {
      if (Number.isInteger(port)) set.add(port)
    }
    const own = ownWebPort()
    if (own !== null) set.add(own)
    return set
  }

  function validatePort(value) {
    const port = typeof value === 'number' ? value
      : (typeof value === 'string' && /^\s*\d+\s*$/.test(value) ? Number(value) : NaN)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, status: 400, code: 'invalid-port', message: 'port 必须是 1–65535 的整数' }
    }
    if (port < options.minPort) {
      return { ok: false, status: 403, code: 'port-below-minimum', message: `端口 ${port} 低于允许的下限 ${options.minPort}` }
    }
    if (blockedPorts().has(port)) {
      const own = ownWebPort()
      const why = port === own ? '这是 DSH 自己的 web 端口' : '这是系统/管理端口或 DSH 链路端口'
      return { ok: false, status: 403, code: 'port-blocked', message: `端口 ${port} 不允许从预览打开（${why}）` }
    }
    return { ok: true, port }
  }

  function pruneTickets(now = Date.now()) {
    for (const [ticket, record] of tickets) {
      if (now >= record.expiresAt || record.remaining <= 0) tickets.delete(ticket)
    }
  }

  /** 发一张 ticket：绑端口、60s、可复用 N 次（见文件头）；writable 决定是否放行写方法。 */
  function issueTicket(port, writable) {
    pruneTickets()
    while (tickets.size >= options.maxTickets) {
      // 表已满：先清过期，再丢最老的（Map 迭代顺序 = 插入顺序）。
      const oldest = tickets.keys().next()
      if (oldest.done) break
      tickets.delete(oldest.value)
    }
    const ticket = randomUUID()
    const expiresAt = Date.now() + options.ticketTtlMs
    const record = { port, writable: !!writable, expiresAt, remaining: options.ticketReuseLimit }
    tickets.set(ticket, record)
    return { ticket, expiresAt, writable: record.writable }
  }

  /**
   * 认票：存在 → 未过期 → 还有预算 → 端口仍允许 → 扣一次预算。
   * 返回 `{ ok:true, record }` 或 `{ ok:false, status, code, message }`。
   */
  function redeemTicket(ticket) {
    if (!ticket) {
      return { ok: false, status: 401, code: 'missing-ticket', message: '这个预览地址里没有 ticket：先 POST /api/mobile/v1/preview-ticket 换一张' }
    }
    const record = tickets.get(ticket)
    if (!record) {
      return { ok: false, status: 401, code: 'unknown-ticket', message: 'ticket 不存在（可能已经用过、过期或被清理）：重新换一张' }
    }
    if (Date.now() >= record.expiresAt) {
      tickets.delete(ticket)
      return { ok: false, status: 401, code: 'ticket-expired', message: `ticket 已过期（有效期 ${Math.round(options.ticketTtlMs / 1000)}s）：重新换一张` }
    }
    if (record.remaining <= 0) {
      tickets.delete(ticket)
      return { ok: false, status: 401, code: 'ticket-exhausted', message: `ticket 的使用次数已用完（上限 ${options.ticketReuseLimit} 次）：重新换一张` }
    }
    const verdict = validatePort(record.port)
    if (!verdict.ok) return verdict
    record.remaining -= 1
    return { ok: true, record }
  }

  /* ------------------------------------------------------------ 凭据 oracle */

  function credentialOf(req) {
    const device = req.headers['x-dsh-device-credential']
    if (typeof device === 'string' && device.trim()) {
      return { name: 'x-dsh-device-credential', value: device.trim() }
    }
    const auth = req.headers.authorization
    if (typeof auth === 'string' && /^Bearer\s+\S/i.test(auth.trim())) {
      return { name: 'authorization', value: auth.trim() }
    }
    return null
  }

  /**
   * 拿客户端的凭据向本机回环问一次 `/api/mobile/v1/sessions`：
   * 200 = 有效；403 = 有效但没 view 权限；401 = 无效/吊销；其它/连不上 = 检测不了。
   * 结果按 sha256(头名 + 值) 缓存 30s，避免每个 ticket 都回环一次。
   */
  function askCredentialOracle(port, credential) {
    return new Promise((resolve) => {
      let settled = false
      const finish = (verdict) => {
        if (settled) return
        settled = true
        resolve(verdict)
      }
      const oracleReq = http.request({
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: options.authOraclePath,
        headers: { [credential.name]: credential.value, accept: 'application/json' },
      }, (oracleRes) => {
        const status = oracleRes.statusCode || 0
        oracleRes.resume() // 只要状态码，不下载正文
        if (status === 200) finish('ok')
        else if (status === 403) finish('forbidden')
        else if (status === 401) finish('invalid')
        else finish('unavailable')
      })
      oracleReq.setTimeout(3_000, () => oracleReq.destroy(new Error('credential oracle timeout')))
      oracleReq.on('error', () => finish('unavailable'))
      oracleReq.end()
    })
  }

  async function verifyCredential(credential) {
    const key = createHash('sha256').update(`${credential.name}\u0000${credential.value}`).digest('hex')
    const hit = credentialCache.get(key)
    if (hit && Date.now() - hit.at < options.credentialCacheTtlMs) return hit.verdict
    const port = ownWebPort()
    const verdict = port === null ? 'unavailable' : await askCredentialOracle(port, credential)
    credentialCache.set(key, { verdict, at: Date.now() })
    return verdict
  }

  /** 同一个凭据校验给 ticket 与 ports 复用；false = 已经回过错误响应。 */
  async function authorize(req, res, what) {
    if (!options.requireCredential) return true
    const credential = credentialOf(req)
    if (!credential) {
      sendJson(res, 401, {
        ok: false,
        error: { code: 'unauthorized', message: '缺少设备凭据（Authorization: Bearer 或 x-dsh-device-credential）' },
      })
      return false
    }
    const verdict = await verifyCredential(credential)
    if (verdict === 'invalid') {
      sendJson(res, 401, { ok: false, error: { code: 'unauthorized', message: '设备凭据无效或已吊销' } })
      return false
    }
    if (verdict === 'forbidden') {
      sendJson(res, 403, { ok: false, error: { code: 'permission-denied', message: '这枚设备凭据没有查看权限' } })
      return false
    }
    if (verdict !== 'ok') {
      sendJson(res, 503, {
        ok: false,
        error: {
          code: 'auth-unavailable',
          message: `无法向宿主 ${options.authOraclePath} 校验设备凭据（移动插件没装或没起？），${what}暂不可用`,
        },
      })
      return false
    }
    return true
  }

  /* ---------------------------------------------------------- 端口枚举实现 */

  /** 探测用哪个环回地址：候选行是 ::1 / :: 就拨 ::1，否则 127.0.0.1。 */
  function probeHostFor(host) {
    return host === '::1' || host === '::' ? '::1' : '127.0.0.1'
  }

  /**
   * 跨平台枚举「谁在监听」。
   * - win32：`netstat -ano` 解析 LISTENING；`tasklist` 与 PowerShell `Get-Process` **同时跑**
   *   （各给 0.6s / 剩余预算，谁先成功用谁），只为了补进程名。
   * - darwin/linux：`lsof -nP -iTCP -sTCP:LISTEN` 优先，失败退 `ss -ltnp`。
   *
   * 返回值：`{ rows, error, enrich }`。win32 的 `enrich` 是一个还没完成的 Promise<Map>：
   * netstat 一回来就把 rows 交出去，让调用方**先开始 HTTP 探测**，进程名在路上补——
   * 冷启动时探测和进程名查询重叠，省掉 ~1s。
   */
  async function listListeningPorts() {
    const deadline = Date.now() + options.scanTimeoutMs
    const run = (file, args, budgetMs) => {
      const left = Math.min(deadline - Date.now(), typeof budgetMs === 'number' ? budgetMs : Infinity)
      if (left <= 0) return Promise.resolve({ ok: false, code: null, stdout: '', error: '枚举总预算已用完' })
      return runCommand(options.execFile, file, args, left)
    }

    if (options.platform === 'win32') {
      const stamp = (promise) => promise.then((result) => ({ result, at: Date.now() }))
      const netstatPromise = run('netstat', ['-ano'])
      const tasklistPromise = stamp(run('tasklist', ['/FO', 'CSV', '/NH'], 600))
      const powershellPromise = stamp(run(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', 'Get-Process | ForEach-Object { $_.Id.ToString() + "," + $_.ProcessName }'],
        Math.max(300, deadline - Date.now()),
      ))

      const netstat = await netstatPromise
      if (!netstat.ok) {
        // 名称查询还在跑：别让它们拖住失败返回；反正调用方会忽略 enrich。
        Promise.allSettled([tasklistPromise, powershellPromise])
        return { rows: [], error: `netstat -ano 失败：${netstat.error}`, enrich: null }
      }
      const rows = parseNetstatOutput(netstat.stdout)
      const enrich = (async () => {
        const [tasklistSettled, powershellSettled] = await Promise.all([tasklistPromise, powershellPromise])
        // 谁先回用谁；两个都失败时，tasklist 被 0.6s 掐断前已打印的部分也照用。
        const candidates = [
          { at: tasklistSettled.at, names: tasklistSettled.result.ok ? parseTasklistOutput(tasklistSettled.result.stdout) : null },
          { at: powershellSettled.at, names: powershellSettled.result.ok ? parsePowerShellProcessOutput(powershellSettled.result.stdout) : null },
        ].filter((item) => item.names !== null).sort((a, b) => a.at - b.at)
        return candidates.length > 0
          ? candidates[0].names
          : new Map(parseTasklistOutput(tasklistSettled.result.stdout))
      })()
      return { rows, error: '', enrich }
    }

    const lsof = await run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'])
    // lsof 没有匹配时退出码是 1（不是「跑不了」）；其它失败才退 ss。
    if (lsof.ok || lsof.code === 1) return { rows: parseLsofOutput(lsof.stdout), error: '', enrich: null }
    const ss = await run('ss', ['-ltnp'])
    if (ss.ok) return { rows: parseSsOutput(ss.stdout), error: '', enrich: null }
    return { rows: [], error: `lsof 与 ss 都不可用（lsof: ${lsof.error || `exit ${lsof.code}`}；ss: ${ss.error}）`, enrich: null }
  }

  /** GET / 读前 4KB 抓 <title>；失败/超时/没有 title 都回空串，不抛。 */
  function readTitle(host, port) {
    return new Promise((resolve) => {
      let settled = false
      let request = null
      const chunks = []
      let size = 0
      const finish = (title) => {
        if (settled) return
        settled = true
        resolve(title || '')
      }
      const stop = () => {
        try { request?.destroy() } catch {}
      }
      try {
        request = http.request({
          host, port, method: 'GET', path: '/', headers: { accept: 'text/html,*/*' }, agent: false,
        }, (response) => {
          if ((response.statusCode || 0) >= 400) {
            response.resume()
            finish('')
            return
          }
          response.on('data', (chunk) => {
            chunks.push(chunk)
            size += chunk.length
            const found = extractTitle(Buffer.concat(chunks).toString('utf8'))
            if (found) {
              finish(found)
              stop()
              return
            }
            if (size >= 4096) {
              finish('')
              stop()
            }
          })
          response.on('end', () => finish(extractTitle(Buffer.concat(chunks).toString('utf8'))))
          response.on('error', () => finish(''))
        })
        request.setTimeout(options.probeTimeoutMs, () => {
          stop()
          finish('')
        })
        request.on('error', () => finish(''))
        request.end()
      } catch {
        finish('')
      }
    })
  }

  /** HEAD / 探活（不跟随重定向，非 2xx/3xx 视为不通）；通了再 GET 一次抓标题。 */
  function probePort(entry) {
    const host = probeHostFor(entry.host)
    return new Promise((resolve) => {
      let settled = false
      let request = null
      const finish = (value) => {
        if (settled) return
        settled = true
        resolve(value)
      }
      try {
        request = http.request({
          host, port: entry.port, method: 'HEAD', path: '/', headers: { accept: 'text/html,*/*' }, agent: false,
        }, (response) => {
          const status = response.statusCode || 0
          const contentType = String(response.headers['content-type'] || '')
          response.resume()
          if (status < 200 || status >= 400) {
            finish({ ok: false, status })
            return
          }
          // 明显不是 HTML（json / 图片 / 二进制）就不用再发一次 GET 找 title 了。
          if (contentType !== '' && !isHtmlType(contentType)) {
            finish({ ok: true, status, title: '' })
            return
          }
          readTitle(host, entry.port).then(
            (title) => finish({ ok: true, status, title }),
            () => finish({ ok: true, status, title: '' }),
          )
        })
        request.setTimeout(options.probeTimeoutMs, () => {
          request.destroy(Object.assign(new Error('probe timeout'), { code: 'PROBE_TIMEOUT' }))
        })
        request.on('error', () => finish({ ok: false }))
        request.end()
      } catch {
        finish({ ok: false })
      }
    })
  }

  /** 枚举 → 过滤 → 去重 → 探测 → 排序。返回全部候选（含黑名单/探测失败，带 reason）。 */
  async function collectPorts() {
    const listed = await listListeningPorts()
    const entries = []
    const byPort = new Map()

    for (const row of listed.rows) {
      const host = normalizeListenHost(row.host)
      if (!ALLOWED_LISTEN_HOSTS.has(host)) continue
      if (!Number.isInteger(row.port) || row.port < 1024 || row.port > 65535) continue
      const existing = byPort.get(row.port)
      if (existing) {
        // 同一端口 IPv4/IPv6 两条（netstat/lsof/ss 都会）：只留一条，优先回环 IPv4。
        if (existing.host !== '127.0.0.1' && host === '127.0.0.1') existing.host = host
        if (!existing.process && row.process) existing.process = row.process
        if (existing.pid === null && row.pid !== null) existing.pid = row.pid
        continue
      }
      const entry = { port: row.port, pid: row.pid ?? null, process: row.process || '', host, ok: false, reason: '' }
      byPort.set(row.port, entry)
      entries.push(entry)
    }

    // 黑名单（与发券/反代共用 blockedPorts()，含 ctx.webServer.port）不探测，直接标 reason。
    const blocked = blockedPorts()
    const probes = []
    for (const entry of entries) {
      if (blocked.has(entry.port)) entry.reason = 'blacklist'
      else probes.push(entry)
    }
    await mapLimit(probes, options.probeConcurrency, async (entry) => {
      const result = await probePort(entry)
      if (result.ok) {
        entry.ok = true
        entry.status = result.status
        if (result.title) entry.title = result.title
        entry.reason = ''
      } else {
        entry.reason = 'probe-failed'
      }
    })

    // win32 的进程名和 HTTP 探测是重叠跑的：这里先等探测，再用「已经在路上」的名称补。
    if (listed.enrich && entries.length > 0) {
      const names = await listed.enrich.catch(() => null)
      if (names) {
        for (const entry of entries) {
          if (!entry.process && entry.pid !== null) entry.process = names.get(entry.pid) || ''
        }
      }
    }

    const rank = (port) => {
      const index = COMMON_PORTS.indexOf(port)
      return index === -1 ? COMMON_PORTS.length : index
    }
    entries.sort((a, b) => rank(a.port) - rank(b.port) || a.port - b.port)
    return { entries, scannedAt: Date.now(), enumError: listed.error }
  }

  /** 3s 缓存 + 同一次扫描去重；refresh=1 跳过缓存。 */
  async function snapshotPorts({ refresh }) {
    if (!refresh && portsCache && Date.now() - portsCache.at < options.portsCacheTtlMs) {
      return { ...portsCache, cached: true }
    }
    if (portsInflight) return portsInflight
    portsInflight = (async () => {
      try {
        const scanned = await collectPorts()
        portsCache = {
          at: Date.now(),
          entries: scanned.entries,
          scannedAt: scanned.scannedAt,
          enumError: scanned.enumError,
        }
        return { ...portsCache, cached: false }
      } catch (error) {
        // 兜底：枚举/探测里任何没被兜住的异常都不能变成 500，按「枚举失败」返回。
        const failed = {
          at: 0,
          entries: [],
          scannedAt: Date.now(),
          enumError: `枚举失败：${error?.message || error}`,
        }
        return { ...failed, cached: false }
      } finally {
        portsInflight = null
      }
    })()
    return portsInflight
  }

  /** 默认只回 ok:true；?all=1 给全部候选并带 reason。 */
  function portsPayload(snapshot, all) {
    const ports = snapshot.entries
      .filter((entry) => (all ? true : entry.ok))
      .map((entry) => {
        const item = { port: entry.port, pid: entry.pid, process: entry.process, ok: entry.ok }
        if (entry.status) item.status = entry.status
        if (entry.title) item.title = entry.title
        if (all && entry.reason) item.reason = entry.reason
        return item
      })
    const payload = { ok: true, scannedAt: snapshot.scannedAt, cached: Boolean(snapshot.cached), ports }
    if (snapshot.enumError) payload.enumError = snapshot.enumError
    return payload
  }

  async function handlePorts(req, res, searchParams) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, {
        ok: false,
        error: { code: 'method-not-allowed', message: '端口枚举只接受 GET' },
      }, { allow: 'GET, HEAD' })
      return
    }
    if (!(await authorize(req, res, '端口枚举'))) return
    const snapshot = await snapshotPorts({ refresh: searchParams.get('refresh') === '1' })
    sendJson(res, 200, portsPayload(snapshot, searchParams.get('all') === '1'), {}, req.method === 'HEAD')
  }

  /* --------------------------------------------------------------- 小工具 */

  function sendJson(res, status, payload, extra = {}, head = false) {
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': String(body.length),
      ...extra,
    })
    res.end(head ? undefined : body)
  }

  /** 反代失败给 iframe 看的是可读的 HTML，不是 JSON。 */
  function sendPreviewPage(res, status, code, message, extra = {}) {
    const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
      + '<meta name="viewport" content="width=device-width,initial-scale=1">'
      + '<title>端口预览</title><style>'
      + 'html,body{margin:0;min-height:100%;background:#111;color:#eee;'
      + 'font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}'
      + 'main{max-width:34rem;margin:0 auto;padding:22vh 1.4rem 3rem}'
      + 'h1{font-size:1.05rem;margin:0 0 .6rem;color:#fff}'
      + 'p{margin:0 0 .8rem;color:#b9b9b9}code{display:inline-block;padding:.1rem .4rem;'
      + 'border-radius:.3rem;background:#222;color:#8ab4f8;font-size:.82em}'
      + '</style></head><body><main><h1>端口预览打不开</h1>'
      + `<p>${escapeHtml(message)}</p><p><code>${escapeHtml(code)}</code></p>`
      + '</main></body></html>'
    const body = Buffer.from(html, 'utf8')
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': String(body.length),
      'x-preview-error': code,
      ...extra,
    })
    res.end(body)
  }

  function readJsonBody(req, limit = 4096) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > limit) {
          reject(Object.assign(new Error('请求体过大'), { code: 'body-too-large' }))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8').trim()
        if (!text) {
          reject(Object.assign(new Error('请求体是空的'), { code: 'empty-body' }))
          return
        }
        try {
          resolve(JSON.parse(text))
        } catch {
          reject(Object.assign(new Error('请求体不是 JSON'), { code: 'bad-json' }))
        }
      })
      req.on('error', reject)
    })
  }

  /**
   * 可写 ticket 的请求体：整包缓冲到 maxBodyBytes（默认 10MiB），超限回 413。
   * 超限后继续把剩余字节读掉（丢弃），避免把客户端连接卡在上传半路。
   */
  function readRequestBody(req, limit = options.maxBodyBytes) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      let settled = false
      const cleanup = () => {
        req.off('data', onData)
        req.off('end', onEnd)
        req.off('error', onError)
      }
      function onData(chunk) {
        if (settled) return
        size += chunk.length
        if (size > limit) {
          settled = true
          reject(Object.assign(
            new Error(`请求体超过 ${Math.round(limit / 1024 / 1024)} MiB 上限`),
            { code: 'body-too-large', status: 413 },
          ))
          return
        }
        chunks.push(chunk)
      }
      function onEnd() {
        if (settled) return
        settled = true
        cleanup()
        resolve(Buffer.concat(chunks))
      }
      function onError(error) {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
      req.on('data', onData)
      req.on('end', onEnd)
      req.on('error', onError)
    })
  }

  /* ------------------------------------------------------------ 发 ticket */

  async function handleTicket(req, res) {
    if (req.method !== 'POST') {
      sendJson(res, 405, {
        ok: false,
        error: { code: 'method-not-allowed', message: '发 ticket 只接受 POST' },
      }, { allow: 'POST' })
      return
    }

    if (!(await authorize(req, res, '预览 ticket'))) return

    let body
    try {
      body = await readJsonBody(req)
    } catch (error) {
      sendJson(res, 400, { ok: false, error: { code: error.code || 'bad-body', message: error.message } })
      return
    }

    const verdict = validatePort(body && body.port)
    if (!verdict.ok) {
      sendJson(res, verdict.status, {
        ok: false,
        error: { code: verdict.code, message: verdict.message },
      })
      return
    }

    const writable = !!(body && body.writable)
    const { ticket, expiresAt, writable: grantedWritable } = issueTicket(verdict.port, writable)
    log('info', '[%s] ticket %s → 127.0.0.1:%d（%ds / %d 次 / %s）',
      name, ticket.slice(0, 8), verdict.port, Math.round(options.ticketTtlMs / 1000), options.ticketReuseLimit,
      grantedWritable ? '可写' : '只读')
    sendJson(res, 200, {
      ok: true,
      ticket,
      port: verdict.port,
      writable: grantedWritable,
      expiresAt,
      expiresIn: Math.max(1, Math.round((expiresAt - Date.now()) / 1000)),
      path: `${PREFIX}/${ticket}/`,
    })
  }

  /* --------------------------------------------------------------- 健康检查 */

  function healthPayload() {
    return {
      ok: true,
      version: VERSION,
      service: name,
      routes: [TICKET_PATH, `${PREFIX}/<ticket>/<path...>`, HEALTH_PATH, PORTS_PATH],
      ticketTtlSec: Math.round(options.ticketTtlMs / 1000),
      ticketReuseLimit: options.ticketReuseLimit,
      requireCredential: Boolean(options.requireCredential),
      upstreamTimeoutMs: options.upstreamTimeoutMs,
      maxHtmlBytes: options.maxHtmlBytes,
      maxBodyBytes: options.maxBodyBytes,
      methods: {
        readonly: [...READONLY_METHODS],
        writable: [...WRITABLE_METHODS],
      },
      minPort: options.minPort,
      activeTickets: tickets.size,
      dshWebPort: ownWebPort(),
      blockedPorts: [...blockedPorts()].sort((a, b) => a - b),
      portsScan: {
        platform: options.platform,
        scanTimeoutMs: options.scanTimeoutMs,
        probeTimeoutMs: options.probeTimeoutMs,
        cacheTtlMs: options.portsCacheTtlMs,
        probeConcurrency: options.probeConcurrency,
        commonPorts: [...COMMON_PORTS],
      },
    }
  }

  /* ------------------------------------------------------------------ 反代 */

  function failUpstream(req, res, error) {
    if (res.headersSent || res.destroyed || res.writableEnded) {
      if (!res.destroyed) res.destroy()
      return
    }
    const code = error && error.code
    if (code === 'PREVIEW_TIMEOUT') {
      log('warn', '[%s] 上游超时：%s', name, error.message)
      sendPreviewPage(res, 504, 'upstream-timeout',
        `电脑上的 dev server 30s 没有响应（${error.message}）。它在跑吗？`)
      return
    }
    log('warn', '[%s] 上游失败：%s', name, error && (error.message || error))
    sendPreviewPage(res, 502, 'upstream-refused',
      `电脑上这个端口没有服务（${error.message || '连接失败'}）。回到电脑上确认服务还在跑，端口没写错。`)
  }

  function forward(req, res, record, ticket, upstreamPath, body) {
    const headers = requestHeadersFor(req, ticket, { forwardCookie: record.writable })
    if (body !== null) headers['content-length'] = String(body.length)
    else if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
      // 可写 ticket 的空提交也明确告诉上游 body 长度为 0，别让它等一个不存在的包体。
      headers['content-length'] = '0'
    }
    const base = `${PREFIX}/${ticket}`
    const targets = ['127.0.0.1', '::1']
    const search = new URL(req.url || '/', 'http://preview.invalid').search
    const path = upstreamPath + search
    let responseStarted = false
    let liveRequest = null
    let clientGone = false

    res.on('close', () => {
      clientGone = true
      if (liveRequest) liveRequest.destroy()
    })

    const onResponse = (upstreamRes) => {
      if (clientGone) {
        upstreamRes.destroy()
        return
      }
      responseStarted = true
      const status = upstreamRes.statusCode || 502
      const outHeaders = responseHeadersFor(upstreamRes.headers, base, {
        status,
        port: record.port,
      })
      const contentEncoding = String(outHeaders['content-encoding'] || '').toLowerCase().trim()
      const html = isHtmlType(outHeaders['content-type'])
      const decoder = decoderFor(contentEncoding)

      // HEAD / 无正文状态码 / 非 HTML：直接回头，非 HTML 逐块 pipe（大文件也走这条）。
      const bodyless = req.method === 'HEAD' || status === 204 || status === 304 || status < 200
      if (bodyless || !html) {
        res.writeHead(status, outHeaders)
        if (bodyless) {
          upstreamRes.destroy()
          res.end()
          return
        }
        upstreamRes.on('error', () => res.destroy())
        upstreamRes.pipe(res)
        return
      }

      // 认不出的编码：连 content-encoding 一起原样转发，绝不剥头转发压缩字节。
      if (contentEncoding !== '' && contentEncoding !== 'identity' && decoder === null) {
        res.writeHead(status, outHeaders)
        upstreamRes.pipe(res)
        return
      }

      const chunks = []
      let size = 0
      let decided = false
      const cap = options.maxHtmlBytes
      const cleanup = () => {
        upstreamRes.off('data', onData)
        upstreamRes.off('end', onEnd)
        upstreamRes.off('error', onError)
      }
      const flushAsIs = () => {
        if (decided) return
        decided = true
        cleanup()
        if (clientGone) {
          upstreamRes.destroy()
          return
        }
        res.writeHead(status, outHeaders)
        for (const chunk of chunks) res.write(chunk)
        upstreamRes.pipe(res)
      }
      const onData = (chunk) => {
        chunks.push(chunk)
        size += chunk.length
        if (size > cap) flushAsIs()
      }
      const onError = (error) => {
        if (decided) return
        decided = true
        cleanup()
        failUpstream(req, res, error)
      }
      const onEnd = () => {
        if (decided) return
        decided = true
        cleanup()
        if (clientGone) {
          upstreamRes.destroy()
          return
        }
        const wire = Buffer.concat(chunks)
        try {
          const decoded = decoder ? decoder(wire) : wire
          // 相对 base：生产（/api/mobile/v1/preview/<ticket>/）与预览
          // （/preview/f13/__preview/<ticket>/）都能用；绝对 base 只对生产成立。
          const injected = Buffer.from(injectBase(decoded.toString('utf8'), './'), 'utf8')
          delete outHeaders['content-encoding']
          delete outHeaders['etag']
          outHeaders['content-length'] = String(injected.length)
          res.writeHead(status, outHeaders)
          res.end(injected)
        } catch (error) {
          // 解压/注入失败：宁可原样回上游字节，也不把页面弄花。
          log('warn', '[%s] HTML 注入失败，原样回写：%s', name, error && (error.message || error))
          outHeaders['content-length'] = String(wire.length)
          res.writeHead(status, outHeaders)
          res.end(wire)
        }
      }

      upstreamRes.on('data', onData)
      upstreamRes.on('end', onEnd)
      upstreamRes.on('error', onError)
      upstreamRes.on('close', () => {
        if (!decided && !upstreamRes.complete) onError(Object.assign(new Error('上游提前断开'), { code: 'ECONNRESET' }))
      })
    }

    const attempt = (index) => {
      const upstreamReq = http.request({
        host: targets[index],
        port: record.port,
        method: req.method,
        path,
        headers,
      }, onResponse)
      liveRequest = upstreamReq
      upstreamReq.setTimeout(options.upstreamTimeoutMs, () => {
        upstreamReq.destroy(Object.assign(
          new Error(`${targets[index]}:${record.port} 超时 ${Math.round(options.upstreamTimeoutMs / 1000)}s`),
          { code: 'PREVIEW_TIMEOUT' },
        ))
      })
      upstreamReq.on('error', (error) => {
        if (!responseStarted && isDialFailure(error) && index + 1 < targets.length) {
          attempt(index + 1)
          return
        }
        if (!responseStarted && isDialFailure(error)) {
          // 两个环回地址都试过了：把两个目标都写进错误里，手机上看得懂。
          error.message = `127.0.0.1:${record.port} / [::1]:${record.port} 都连不上（${error.code}）`
        }
        failUpstream(req, res, error)
      })
      upstreamReq.end(body === null ? undefined : body)
    }

    attempt(0)
  }

  async function handlePreview(req, res) {
    const target = new URL(req.url || '/', 'http://preview.invalid')
    if (target.pathname === PORTS_PATH) {
      // 端口枚举和发券同级：同一份凭据校验，失败 fail closed。
      await handlePorts(req, res, target.searchParams)
      return
    }
    if (target.pathname === HEALTH_PATH) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, {
          ok: false,
          error: { code: 'method-not-allowed', message: '健康检查只接受 GET' },
        }, { allow: 'GET, HEAD' })
        return
      }
      sendJson(res, 200, healthPayload(), {}, req.method === 'HEAD')
      return
    }

    const parsed = parsePreviewPath(target.pathname)
    if (parsed === null) {
      sendPreviewPage(res, 400, 'bad-preview-path', '预览地址形状不对，应该是 /api/mobile/v1/preview/<ticket>/<path>。')
      return
    }

    // 先按票的 writable 标记做方法闸门（不消耗 ticket）：只读票的写方法保持原来的 405。
    const peeked = tickets.get(parsed.ticket)
    const ticketWritable = !!(peeked && peeked.writable)
    const allowed = ticketWritable ? WRITABLE_METHODS : READONLY_METHODS
    if (!allowed.has(req.method)) {
      // 不接受的方法不读 body，但要把已到的字节排空，避免连接卡在上传半路。
      req.resume()
      sendPreviewPage(res, 405, 'method-not-allowed',
        ticketWritable
          ? `这个预览只放行 ${WRITABLE_ALLOW}。`
          : '只读预览只放行 GET/HEAD/OPTIONS；要提交表单，先在预览顶栏点「只读」开启交互。',
        { allow: ticketWritable ? WRITABLE_ALLOW : READONLY_ALLOW })
      return
    }

    const verdict = redeemTicket(parsed.ticket)
    if (!verdict.ok) {
      log('info', '[%s] 拒票：%s（%s）', name, verdict.code, parsed.ticket ? parsed.ticket.slice(0, 8) : '-')
      sendPreviewPage(res, verdict.status, verdict.code, verdict.message)
      return
    }

    const record = verdict.record
    // 只有可写 ticket 才读请求体；只读请求保持原来的流式转发（GET/HEAD 不缓冲）。
    let body = null
    const contentLength = Number(req.headers['content-length'])
    const hasBody = Boolean(req.headers['transfer-encoding']) || (Number.isFinite(contentLength) && contentLength > 0)
    if (record.writable && hasBody) {
      try {
        body = await readRequestBody(req)
      } catch (error) {
        if (res.headersSent || res.destroyed || res.writableEnded) return
        const tooLarge = error && error.code === 'body-too-large'
        sendPreviewPage(res, tooLarge ? 413 : 400, tooLarge ? 'body-too-large' : 'bad-body',
          tooLarge
            ? `请求体超过 ${Math.round(options.maxBodyBytes / 1024 / 1024)} MiB 上限，预览代理没有把它转给上游。`
            : `读取请求体失败：${error && (error.message || error)}`,
          { connection: 'close' })
        return
      }
      if (res.headersSent || res.destroyed || res.writableEnded) return
    }

    forward(req, res, record, parsed.ticket, parsed.upstreamPath, body)
  }

  return {
    options,
    handleTicket,
    handlePreview,
    healthPayload,
    /** 卸载时清干净，不留 ticket/凭据/端口缓存。 */
    dispose() {
      tickets.clear()
      credentialCache.clear()
      portsCache = null
      portsInflight = null
    },
  }
}

/* --------------------------------------------------------------- 插件入口 */

export function apply(ctx, config = {}) {
  const gateway = createGateway(ctx, config || {})
  const guard = (label, factory) => {
    // 一条路由挂不上只丢这一条：重复 (kind, path) 是 register 的抛错路径，
    // 让它抛出去会带走整个 fiber（连同别家插件的路由常识）。日志留路径。
    try {
      return ctx.effect(() => {
        try {
          return factory()
        } catch (error) {
          ctx.logger?.warn?.(`[${name}] 路由 ${label} 没挂上：${error?.message || error}`)
          return () => {}
        }
      }, `${name}: ${label}`)
    } catch (error) {
      ctx.logger?.warn?.(`[${name}] 路由 ${label} 没挂上：${error?.message || error}`)
      return () => {}
    }
  }

  guard(TICKET_PATH, () => ctx.webServer.register({
    kind: 'exact',
    path: TICKET_PATH,
    auth: 'anonymous',
    handler: (req, res) => gateway.handleTicket(req, res),
  }))
  guard(PREFIX, () => ctx.webServer.register({
    kind: 'prefix',
    path: PREFIX,
    auth: 'anonymous',
    handler: (req, res) => gateway.handlePreview(req, res),
  }))

  ctx.effect(() => () => gateway.dispose(), `${name}: 清 ticket 与端口缓存`)

  ctx.logger?.info?.(
    '[%s] 已注册 %s、%s 与 %s（凭据校验：%s；ticket %ds / %d 次；端口枚举：%s）',
    name, TICKET_PATH, `${PREFIX}/<ticket>/<path>`, PORTS_PATH,
    gateway.options.requireCredential ? '开' : '关',
    Math.round(gateway.options.ticketTtlMs / 1000), gateway.options.ticketReuseLimit,
    gateway.options.platform,
  )

  // 注意：apply 不能返回普通对象 —— Cordis 会把返回值当 effect/disposer 校验，
  // 非函数非空的对象会抛 "Invalid effect"，整个插件起不来。这里什么也不返回。
}
