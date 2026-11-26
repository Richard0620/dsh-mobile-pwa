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
 * | `/api/mobile/v1/preview-ticket` | exact | POST | 发 ticket；body `{port}` |
 * | `/api/mobile/v1/preview` | prefix | GET/HEAD | 反代；`/preview/<ticket>/<path...>` |
 * | `/api/mobile/v1/preview/health` | （前缀内） | GET/HEAD | 自检，不要 ticket |
 *
 * 自检是前缀路由内的一个特判（`/preview/health` 不会和 ticket 混淆，因为 ticket 是
 * `randomUUID()` 生成的，不可能等于 `health`）。
 *
 * ## ticket 语义：一次性 → 「60s 内可复用 N 次」
 *
 * 最初的设计是「认完即删」的一次性 ticket。但 iframe 打开一个页面会并发拉十几个子资源
 * （html/css/js/png/字体），全部同属一个 ticket；一次性会让除了首帧之外的请求全 401，
 * 页面裸奔。所以改成：**ticket 绑定端口，在 TTL（默认 60s）内最多复用 N 次（默认 500），
 * 到期或超次即作废**。`N=500` 是「一个页面约几十个资源 + 重试」的余量；60s 之后即使
 * 预算没用完也失效，避免一张票长期挂着。超过预算后该 ticket 立即从表里删掉，再用回 401。
 *
 * 这也意味着 ticket 不是「一次授权」而是「60s 的只读窗口」——所以下面的安全边界
 * （端口黑名单 + 只 GET/HEAD + 只拨环回 + 60s）必须同时成立。
 *
 * ## 安全边界（刻意比原生预览更严）
 *
 * - 目标主机固定 `127.0.0.1` / `::1`（双栈依次试，macOS 上 Vite 只监听 `::1`），不接受
 *   客户端指定 host；URL 里也没有 port 段，端口只从 ticket 记录里取（这就是「端口一致」：
 *   客户端没有任何地方能改端口）。
 * - 只转发 `GET`/`HEAD`，其它方法 `405`。
 * - 端口黑名单：常见管理端口 + 中转/push/Caddy/agents 端口 + **`ctx.webServer.port`
 *   本身**（DSH 的 web 端口，按身份动态取，和 `dsh-mobile-plugin` 的 protectedPorts 同一条理由）。
 * - 发 ticket 默认要求设备凭据（`requireCredential: true`）：拿客户端带来的
 *   `x-dsh-device-credential` / `Authorization: Bearer` 向本机回环
 *   `GET /api/mobile/v1/sessions` 问一次（30s 缓存），200/403/401 分别对应
 *   放行/无权限/无效。**中转不校验凭据**（见 REPORT E3），所以这一道是必要的：
 *   否则任何知道实例号的人都能通过中转把本机任意非黑名单端口打开。
 *   宿主没装移动插件（oracle 不可达）时**fail closed**（503），不会静默放开。
 *
 * ## 响应改写
 *
 * - 剥 `x-frame-options`、`content-security-policy`（report-only 也剥）：目标页自己带
 *   `DENY` / `frame-ancestors 'none'` 时，不剥就是白屏。
 * - `content-type: text/html` 时在 `<head>` 后注入
 *   `<base href="/api/mobile/v1/preview/<ticket>/">`；没有 `<head>` 就放最前面（尽力而为）。
 *   HTML 最多缓冲默认 2MiB，超过就原样流式回写（不注入），逐块 pipe，不整包缓冲。
 * - 请求侧剥掉 `accept-encoding`：让上游一定回明文，注入不会踩 gzip。若上游仍然自行
 *   压缩（无视 accept-encoding），能解的（gzip/deflate/br）先解再注入；解不开的就把
 *   `content-encoding` 原样留着转发——绝不做「剥掉头却转发压缩字节」这种会把页面弄花的事。
 * - `set-cookie` 里 `Path=/` 改写成本前缀（防御性：dev server 万一下发 cookie，不会污染整站）。
 * - 上游 4xx/5xx 状态码原样透传。
 *
 * ## 已知边界（P1 不做）
 *
 * - 不转发写请求（Vite 的 HMR/WS 不保证）。
 * - 只对**相对路径**有效：`/app.js` 这种根绝对路径会打到站点根（见 REPORT §4.4）。
 * - 嵌套页面也用 ticket 根做 `<base>`（任务规定的形状），子目录页面里的相对资源会指错。
 * - 不做端口白名单，不做域名/私网目标。
 */

import { createHash, randomUUID } from 'node:crypto'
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
const VERSION = '0.1.0'

const PREFIX = '/api/mobile/v1/preview'
const TICKET_PATH = `${PREFIX}-ticket`
const HEALTH_PATH = `${PREFIX}/health`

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

/** 请求侧要转发的头：剥逐跳、宿主头、cookie、accept-encoding，加 x-forwarded-*。 */
function requestHeadersFor(req, ticket) {
  const headers = {}
  for (const [rawName, value] of Object.entries(req.headers)) {
    const name = rawName.toLowerCase()
    if (value === undefined) continue
    if (HOP_BY_HOP.has(name)) continue
    if (name === 'host' || name === 'cookie' || name === 'accept-encoding') continue
    if (name.startsWith('x-dsh-') || name.startsWith('x-forwarded-')) continue
    headers[name] = value
  }
  headers['x-forwarded-prefix'] = `${PREFIX}/${encodeURIComponent(ticket)}`
  if (req.headers.host) headers['x-forwarded-host'] = req.headers.host
  return headers
}

/**
 * 响应侧要回给浏览器的头：剥逐跳/框架限制/二次压缩，改写 set-cookie 的 Path。
 * @param raw 上游响应头
 * @param base 本前缀（cookie Path 用）
 */
function responseHeadersFor(raw, base) {
  const headers = {}
  for (const [rawName, value] of Object.entries(raw)) {
    if (value === undefined) continue
    const name = rawName.toLowerCase()
    if (HOP_BY_HOP.has(name)) continue
    if (name === 'x-frame-options') continue
    if (name === 'content-security-policy' || name === 'content-security-policy-report-only') continue
    headers[name] = value
  }
  if (headers['set-cookie']) {
    const list = Array.isArray(headers['set-cookie']) ? headers['set-cookie'] : [headers['set-cookie']]
    // dev server 一般不发 cookie；发了也只让它落在预览前缀上，不污染整站。
    headers['set-cookie'] = list.map((line) => String(line).replace(/;\s*Path=\/(?=;|$)/i, `; Path=${base}/`))
  }
  headers['x-preview-proxy'] = 'dsh-mobile-port-preview'
  return headers
}

/* --------------------------------------------------------------- 服务实现 */

/**
 * 一条 ticket 记录。
 * @typedef {{ port: number, expiresAt: number, remaining: number }} TicketRecord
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

  /** 发一张 ticket：绑端口、60s、可复用 N 次（见文件头）。 */
  function issueTicket(port) {
    pruneTickets()
    while (tickets.size >= options.maxTickets) {
      // 表已满：先清过期，再丢最老的（Map 迭代顺序 = 插入顺序）。
      const oldest = tickets.keys().next()
      if (oldest.done) break
      tickets.delete(oldest.value)
    }
    const ticket = randomUUID()
    const expiresAt = Date.now() + options.ticketTtlMs
    tickets.set(ticket, { port, expiresAt, remaining: options.ticketReuseLimit })
    return { ticket, expiresAt }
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

  /* ------------------------------------------------------------ 发 ticket */

  async function handleTicket(req, res) {
    if (req.method !== 'POST') {
      sendJson(res, 405, {
        ok: false,
        error: { code: 'method-not-allowed', message: '发 ticket 只接受 POST' },
      }, { allow: 'POST' })
      return
    }

    if (options.requireCredential) {
      const credential = credentialOf(req)
      if (!credential) {
        sendJson(res, 401, {
          ok: false,
          error: { code: 'unauthorized', message: '缺少设备凭据（Authorization: Bearer 或 x-dsh-device-credential）' },
        })
        return
      }
      const verdict = await verifyCredential(credential)
      if (verdict === 'invalid') {
        sendJson(res, 401, { ok: false, error: { code: 'unauthorized', message: '设备凭据无效或已吊销' } })
        return
      }
      if (verdict === 'forbidden') {
        sendJson(res, 403, { ok: false, error: { code: 'permission-denied', message: '这枚设备凭据没有查看权限' } })
        return
      }
      if (verdict !== 'ok') {
        sendJson(res, 503, {
          ok: false,
          error: {
            code: 'auth-unavailable',
            message: `无法向宿主 ${options.authOraclePath} 校验设备凭据（移动插件没装或没起？），预览 ticket 暂不发放`,
          },
        })
        return
      }
    }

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

    const { ticket, expiresAt } = issueTicket(verdict.port)
    log('info', '[%s] ticket %s → 127.0.0.1:%d（%ds / %d 次）',
      name, ticket.slice(0, 8), verdict.port, Math.round(options.ticketTtlMs / 1000), options.ticketReuseLimit)
    sendJson(res, 200, {
      ok: true,
      ticket,
      port: verdict.port,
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
      routes: [TICKET_PATH, `${PREFIX}/<ticket>/<path...>`, HEALTH_PATH],
      ticketTtlSec: Math.round(options.ticketTtlMs / 1000),
      ticketReuseLimit: options.ticketReuseLimit,
      requireCredential: Boolean(options.requireCredential),
      upstreamTimeoutMs: options.upstreamTimeoutMs,
      maxHtmlBytes: options.maxHtmlBytes,
      minPort: options.minPort,
      activeTickets: tickets.size,
      dshWebPort: ownWebPort(),
      blockedPorts: [...blockedPorts()].sort((a, b) => a - b),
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

  function forward(req, res, record, ticket, upstreamPath) {
    const headers = requestHeadersFor(req, ticket)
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
      const outHeaders = responseHeadersFor(upstreamRes.headers, `${PREFIX}/${ticket}`)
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
          const injected = Buffer.from(injectBase(decoded.toString('utf8'), `${PREFIX}/${ticket}/`), 'utf8')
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
      upstreamReq.end()
    }

    attempt(0)
  }

  async function handlePreview(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendPreviewPage(res, 405, 'method-not-allowed', '预览只转发 GET/HEAD（P1 不转发写请求）。', { allow: 'GET, HEAD' })
      return
    }

    const target = new URL(req.url || '/', 'http://preview.invalid')
    if (target.pathname === HEALTH_PATH) {
      sendJson(res, 200, healthPayload(), {}, req.method === 'HEAD')
      return
    }

    const parsed = parsePreviewPath(target.pathname)
    if (parsed === null) {
      sendPreviewPage(res, 400, 'bad-preview-path', '预览地址形状不对，应该是 /api/mobile/v1/preview/<ticket>/<path>。')
      return
    }

    const verdict = redeemTicket(parsed.ticket)
    if (!verdict.ok) {
      log('info', '[%s] 拒票：%s（%s）', name, verdict.code, parsed.ticket ? parsed.ticket.slice(0, 8) : '-')
      sendPreviewPage(res, verdict.status, verdict.code, verdict.message)
      return
    }

    const record = verdict.record
    forward(req, res, record, parsed.ticket, parsed.upstreamPath)
  }

  return {
    options,
    handleTicket,
    handlePreview,
    healthPayload,
    /** 卸载时清干净，不留 ticket/凭据缓存。 */
    dispose() {
      tickets.clear()
      credentialCache.clear()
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
    handler: (req, res) => gateway.handleTicket(req, res),
  }))
  guard(PREFIX, () => ctx.webServer.register({
    kind: 'prefix',
    path: PREFIX,
    handler: (req, res) => gateway.handlePreview(req, res),
  }))

  ctx.effect(() => () => gateway.dispose(), `${name}: 清 ticket 表`)

  ctx.logger?.info?.(
    '[%s] 已注册 %s 与 %s（凭据校验：%s；ticket %ds / %d 次）',
    name, TICKET_PATH, `${PREFIX}/<ticket>/<path>`,
    gateway.options.requireCredential ? '开' : '关',
    Math.round(gateway.options.ticketTtlMs / 1000), gateway.options.ticketReuseLimit,
  )

  // 注意：apply 不能返回普通对象 —— Cordis 会把返回值当 effect/disposer 校验，
  // 非函数非空的对象会抛 "Invalid effect"，整个插件起不来。这里什么也不返回。
}
