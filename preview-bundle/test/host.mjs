/**
 * 宿主侧测试（不需要 DSH、不装插件）：`node test/host.mjs`
 *
 * 做法：
 * 1. 起一个本地静态 dev server（等价于 `python -m http.server`），带 HTML/CSS/PNG/大文件/gzip/
 *    自带 XFO+CSP/慢响应/302 这些上游客厅。
 * 2. 起一个「宿主 emulator」：它按 `dsh-host-webserver@0.2.2-rc.5` 的匹配顺序
 *    （exact → 最长 prefix → fallback）把请求交给 `apply(ctx)` 里注册的 handler，
 *    并在 `/api/mobile/v1/sessions` 上扮演移动插件的凭据 oracle。
 * 3. 用真实 HTTP 打这个 emulator，逐条断言。
 *
 * 没有任何测试框架，只用 node:assert。
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { gzipSync } from 'node:zlib'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import { apply, extractTitle, parseLsofOutput, parseNetstatOutput, parseSsOutput, parseTasklistOutput } from '../index.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG = JSON.parse(await readFile(path.join(HERE, '..', 'package.json'), 'utf8'))

let passed = 0
let failed = 0

function check(label, fn) {
  try {
    fn()
    passed += 1
    console.log(`PASS  ${label}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL  ${label}`)
    console.log(`      ${String(error && error.message || error).split('\n').join('\n      ')}`)
  }
}

async function checkAsync(label, fn) {
  try {
    await fn()
    passed += 1
    console.log(`PASS  ${label}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL  ${label}`)
    console.log(`      ${String(error && error.message || error).split('\n').join('\n      ')}`)
  }
}

/* ------------------------------------------------------------------ 小工具 */

function request(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const req = http.request({
      host: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      method,
      headers,
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }))
      res.on('error', reject)
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

const text = (res) => res.body.toString('utf8')
const json = (res) => {
  try {
    return JSON.parse(text(res))
  } catch {
    throw new Error(`不是 JSON（HTTP ${res.status}）：${text(res).slice(0, 120)}`)
  }
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
}

/* ------------------------------------------------------- 上游 dev server */

const INDEX_HTML = [
  '<!doctype html>',
  '<html><head><meta charset="utf-8"><title>dev</title>',
  '<link rel="stylesheet" href="style.css"></head>',
  '<body><h1>hello preview</h1><img src="pic.png"></body></html>',
].join('\n')

const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5f0000000049454e44ae426082',
  'hex',
)
const BIG = Buffer.alloc(3 * 1024 * 1024)
for (let i = 0; i < BIG.length; i += 1) BIG[i] = i % 251

async function startUpstream() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://upstream')
    const pathname = url.pathname

    if (pathname === '/echo' || pathname.startsWith('/echo/')) {
      const payload = JSON.stringify({ url: req.url, method: req.method, headers: req.headers })
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) })
      res.end(payload)
      return
    }
    if (pathname === '/' || pathname === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': String(Buffer.byteLength(INDEX_HTML)) })
      res.end(INDEX_HTML)
      return
    }
    if (pathname === '/no-head.html') {
      const body = '<p>片段，没有 head</p>'
      res.writeHead(200, { 'content-type': 'text/html', 'content-length': String(Buffer.byteLength(body)) })
      res.end(body)
      return
    }
    if (pathname === '/style.css') {
      const body = 'body{background:#000;color:#fff}'
      res.writeHead(200, { 'content-type': 'text/css', 'content-length': String(Buffer.byteLength(body)) })
      res.end(body)
      return
    }
    if (pathname === '/pic.png') {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(PNG.length) })
      res.end(PNG)
      return
    }
    if (pathname === '/big.bin') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(BIG.length) })
      res.end(BIG)
      return
    }
    if (pathname === '/missing') {
      const body = '<h1>404 from dev server</h1>'
      res.writeHead(404, { 'content-type': 'text/html', 'content-length': String(Buffer.byteLength(body)) })
      res.end(body)
      return
    }
    if (pathname === '/boom') {
      res.writeHead(500, { 'content-type': 'text/plain' })
      res.end('boom')
      return
    }
    if (pathname === '/headers.html') {
      const body = '<html><head><title>x</title></head><body>locked</body></html>'
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': String(Buffer.byteLength(body)),
        'x-frame-options': 'DENY',
        'content-security-policy': "frame-ancestors 'none'",
        'set-cookie': ['sid=abc; Path=/; HttpOnly', 'theme=dark; Path=/; Max-Age=60'],
      })
      res.end(body)
      return
    }
    if (pathname === '/gzip.html') {
      // 故意无视 accept-encoding 一律 gzip：验证「连 content-encoding 一起解掉再注入」。
      const body = gzipSync(Buffer.from('<html><head><title>gz</title></head><body>gzip 页面</body></html>'))
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-encoding': 'gzip',
        'content-length': String(body.length),
      })
      res.end(body)
      return
    }
    if (pathname === '/slow') {
      setTimeout(() => {
        const body = '<html><head></head><body>slow</body></html>'
        res.writeHead(200, { 'content-type': 'text/html', 'content-length': String(Buffer.byteLength(body)) })
        res.end(body)
      }, 400)
      return
    }
    if (pathname === '/echo-body') {
      const chunks = []
      req.on('data', (chunk) => chunks.push(chunk))
      req.on('end', () => {
        const payload = JSON.stringify({
          url: req.url,
          method: req.method,
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        })
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) })
        res.end(payload)
      })
      return
    }
    if (pathname === '/cookies') {
      res.writeHead(200, {
        'content-type': 'text/plain',
        'set-cookie': [
          'sid=abc; Domain=127.0.0.1; Path=/; HttpOnly',
          'theme=dark; Domain=localhost; Max-Age=60',
        ],
      })
      res.end('cookies')
      return
    }
    if (pathname === '/redirect') {
      // F14：根绝对路径必须改写回 ticket 前缀。
      res.writeHead(302, { location: '/dashboard' })
      res.end()
      return
    }
    if (pathname === '/redirect-loopback') {
      // F14：上游自己拼了环回绝对地址，也要改写回 ticket 前缀。
      res.writeHead(302, { location: `http://127.0.0.1:${req.socket.localPort}/ok?x=1` })
      res.end()
      return
    }
    if (pathname === '/redirect-external') {
      // 外部域名保持原样。
      res.writeHead(302, { location: 'https://example.com/help' })
      res.end()
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('upstream 404')
  })
  const port = await listen(server)
  return { server, port }
}

/* --------------------------------------------------------- 宿主 emulator */

/**
 * 按 dsh-host-webserver 0.2.2-rc.5 的 `match()`（src/index.ts:654）实现：
 * exact 先查，再遍历 prefix 取最长，最后 fallback（这里没有 fallback，回 404）。
 */
async function startHost({ logger } = {}) {
  const exact = new Map()
  const prefixes = new Map()

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://x').pathname
    let route = exact.get(pathname)
    if (!route) {
      let best = null
      for (const [prefix, candidate] of prefixes) {
        if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) continue
        if (best === null || prefix.length > best.prefix.length) best = { prefix, route: candidate }
      }
      route = best && best.route
    }
    if (!route) {
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('not found')
      return
    }
    Promise.resolve()
      .then(() => route.handler(req, res))
      .catch(() => {
        if (!res.headersSent) {
          res.writeHead(400)
          res.end()
        } else res.destroy()
      })
  })

  const port = await listen(server)
  const registered = []

  const webServer = {
    port,
    host: '127.0.0.1',
    protocol: 'http:',
    register(route) {
      const table = route.kind === 'exact' ? exact : prefixes
      if (table.has(route.path)) throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`)
      table.set(route.path, route)
      registered.push(`${route.kind}:${route.path}`)
      return () => table.delete(route.path)
    },
  }

  const disposers = []
  const ctx = {
    webServer,
    logger: logger || { info() {}, warn() {}, error() {} },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
  }

  /** 移动插件的凭据 oracle：`/api/mobile/v1/sessions`。 */
  const oracle = (req, res) => {
    const auth = String(req.headers.authorization || '')
    const device = String(req.headers['x-dsh-device-credential'] || '')
    if (auth === 'Bearer good-token' || device === 'good-cred') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true,"sessions":[]}')
    } else if (auth === 'Bearer viewless') {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end('{"ok":false,"error":{"code":"permission-denied"}}')
    } else {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end('{"ok":false,"error":{"code":"unauthorized"}}')
    }
  }
  exact.set('/api/mobile/v1/sessions', { kind: 'exact', path: '/api/mobile/v1/sessions', handler: oracle })

  return {
    port,
    ctx,
    registered,
    base: `http://127.0.0.1:${port}`,
    close() {
      for (const dispose of disposers) {
        try { dispose() } catch {}
      }
      return new Promise((resolve) => server.close(resolve))
    },
  }
}

async function bootGateway(upstreamPort, config = {}) {
  const warnings = []
  const host = await startHost({ logger: { info() {}, warn: (...args) => warnings.push(args.join(' ')), error() {} } })
  const gateway = await apply(host.ctx, { upstreamTimeoutMs: 5000, ...config })
  return { host, gateway, warnings }
}

async function issueTicket(host, port, { token = 'good-token', writable } = {}) {
  const body = writable === undefined ? { port } : { port, writable }
  const res = await request(`${host.base}/api/mobile/v1/preview-ticket`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return res
}

function previewUrl(host, ticket, rest = '/') {
  return `${host.base}/api/mobile/v1/preview/${ticket}${rest}`
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/* -------------------------------------------------------------------- 主流程 */

const upstream = await startUpstream()
const { port: upPort } = upstream

console.log(`# 上游 dev server: 127.0.0.1:${upPort}`)

/* ── 场景 A：默认配置 ─────────────────────────────────────────────── */
console.log('\n# A. 默认配置（requireCredential: true，ticket 60s / 500 次）')
const A = await bootGateway(upPort)
check('两条路由都挂上了（exact + prefix）', () => {
  assert.deepEqual(A.host.registered, [
    'exact:/api/mobile/v1/preview-ticket',
    'prefix:/api/mobile/v1/preview',
  ])
})

const health = await request(`${A.host.base}/api/mobile/v1/preview/health`)
check('health 200 且不需要 ticket', () => {
  assert.equal(health.status, 200)
  const payload = json(health)
  assert.equal(payload.ok, true)
  assert.equal(payload.version, PKG.version)
  assert.equal(payload.ticketTtlSec, 60)
  assert.equal(payload.ticketReuseLimit, 500)
  assert.equal(payload.requireCredential, true)
  assert.ok(payload.routes.includes('/api/mobile/v1/preview/ports'), 'health 应列出 ports 路由')
  assert.ok(payload.blockedPorts.includes(6379), '黑名单应含 6379')
  assert.ok(payload.blockedPorts.includes(A.host.port), '黑名单应含 DSH 自己的 web 端口')
})

const noCred = await request(`${A.host.base}/api/mobile/v1/preview-ticket`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ port: upPort }),
})
check('无凭据发 ticket → 401 unauthorized', () => {
  assert.equal(noCred.status, 401)
  assert.equal(json(noCred).error.code, 'unauthorized')
})

const badCred = await issueTicket(A.host, upPort, { token: 'wrong-token' })
check('凭据无效 → 401', () => assert.equal(badCred.status, 401))

const viewless = await issueTicket(A.host, upPort, { token: 'viewless' })
check('凭据有效但无权限 → 403 permission-denied', () => {
  assert.equal(viewless.status, 403)
  assert.equal(json(viewless).error.code, 'permission-denied')
})

const ticketRes = await issueTicket(A.host, upPort)
const ticketBody = json(ticketRes)
check('有效凭据发 ticket → 200 {ticket, expiresIn: 60}', () => {
  assert.equal(ticketRes.status, 200)
  assert.equal(ticketBody.ok, true)
  assert.match(ticketBody.ticket, /^[0-9a-f-]{36}$/)
  assert.equal(ticketBody.port, upPort)
  assert.equal(ticketBody.expiresIn, 60)
  assert.equal(ticketBody.path, `/api/mobile/v1/preview/${ticketBody.ticket}/`)
})
const ticket = ticketBody.ticket

// 子资源复用：同一张 ticket 连续拉多个资源（这就是「一次性」改成「复用 N 次」的原因）
const subresources = ['/', '/style.css', '/pic.png', '/big.bin', '/']
const subResults = []
for (const rest of subresources) subResults.push(await request(previewUrl(A.host, ticket, rest)))
check('同一 ticket 连续 5 个子资源请求全部 200（复用语义）', () => {
  assert.deepEqual(subResults.map((r) => r.status), [200, 200, 200, 200, 200])
})

const page = await request(previewUrl(A.host, ticket, '/'))
check('HTML 在 <head> 后注入相对 <base href="./">（生产/预览 scope 都成立）', () => {
  assert.equal(page.status, 200)
  const html = text(page)
  const expected = '<head><base href="./">'
  assert.ok(html.includes(expected), `应包含 ${expected}`)
  assert.ok(html.indexOf(expected) < html.indexOf('</head>'))
  assert.ok(!html.includes(`href="/api/mobile/v1/preview/${ticket}/"`), '不应再注入绝对 base')
  assert.equal(Number(page.headers['content-length']), page.body.length, 'content-length 应重算')
  assert.match(String(page.headers['content-type']), /^text\/html/)
})

const css = await request(previewUrl(A.host, ticket, '/style.css'))
check('CSS 200 且字节原样（非 HTML 不注入）', () => {
  assert.equal(css.status, 200)
  assert.equal(text(css), 'body{background:#000;color:#fff}')
  assert.match(String(css.headers['content-type']), /^text\/css/)
  assert.equal(css.headers['x-preview-proxy'], 'dsh-mobile-port-preview')
})

const png = await request(previewUrl(A.host, ticket, '/pic.png'))
check('PNG 200 且字节完全一致', () => {
  assert.equal(png.status, 200)
  assert.equal(png.body.length, PNG.length)
  assert.ok(png.body.equals(PNG))
})

const big = await request(previewUrl(A.host, ticket, '/big.bin'))
check('3MiB 大文件 200 且逐块透传（字节一致）', () => {
  assert.equal(big.status, 200)
  assert.equal(big.body.length, BIG.length)
  assert.ok(big.body.equals(BIG))
})

const headRes = await request(previewUrl(A.host, ticket, '/'), { method: 'HEAD' })
check('HEAD 200、有 content-length、无正文', () => {
  assert.equal(headRes.status, 200)
  assert.ok(Number(headRes.headers['content-length']) > 0)
  assert.equal(headRes.body.length, 0)
})

const missing = await request(previewUrl(A.host, ticket, '/missing'))
check('上游 404 原样透传（状态码 + 正文）', () => {
  assert.equal(missing.status, 404)
  assert.match(text(missing), /404 from dev server/)
})

const boom = await request(previewUrl(A.host, ticket, '/boom'))
check('上游 500 原样透传', () => {
  assert.equal(boom.status, 500)
  assert.equal(text(boom), 'boom')
})

const noHead = await request(previewUrl(A.host, ticket, '/no-head.html'))
check('没有 <head> 的 HTML：base 放最前面（相对 base）', () => {
  assert.equal(noHead.status, 200)
  assert.ok(text(noHead).startsWith('<base href="./">'))
})

const locked = await request(previewUrl(A.host, ticket, '/headers.html'))
check('剥掉上游 X-Frame-Options / CSP；Set-Cookie 的 Path 改写到前缀', () => {
  assert.equal(locked.status, 200)
  assert.equal(locked.headers['x-frame-options'], undefined)
  assert.equal(locked.headers['content-security-policy'], undefined)
  const cookies = [].concat(locked.headers['set-cookie'] || [])
  assert.equal(cookies.length, 2)
  for (const cookie of cookies) {
    assert.ok(cookie.includes(`Path=/api/mobile/v1/preview/${ticket}/`), cookie)
    assert.ok(!/;\s*Path=\/;/i.test(cookie), cookie)
  }
})

const gz = await request(previewUrl(A.host, ticket, '/gzip.html'))
check('上游无视 accept-encoding 仍 gzip：解压后注入，响应不再带 content-encoding', () => {
  assert.equal(gz.status, 200)
  assert.equal(gz.headers['content-encoding'], undefined)
  const html = text(gz)
  assert.ok(html.includes('<base href="./">'))
  assert.ok(html.includes('gzip 页面'))
  assert.equal(Number(gz.headers['content-length']), gz.body.length)
})

const echo = await request(previewUrl(A.host, ticket, '/echo/deep?x=1&y=2'), {
  headers: {
    cookie: 'sid=should-not-forward',
    'x-dsh-instance': 'should-not-forward',
    'x-dsh-device-credential': 'should-not-forward',
    'accept-encoding': 'gzip, br',
    'user-agent': 'f13-test',
  },
})
check('路径/查询串原样给上游；剥 cookie、x-dsh-*、accept-encoding，加 x-forwarded-prefix', () => {
  const payload = json(echo)
  assert.equal(payload.url, '/echo/deep?x=1&y=2')
  assert.equal(payload.headers['user-agent'], 'f13-test')
  assert.equal(payload.headers.cookie, undefined)
  assert.equal(payload.headers['x-dsh-instance'], undefined)
  assert.equal(payload.headers['x-dsh-device-credential'], undefined)
  assert.equal(payload.headers['accept-encoding'], undefined, 'accept-encoding 必须剥掉')
  assert.equal(payload.headers['x-forwarded-prefix'], `/api/mobile/v1/preview/${ticket}`)
})

const redirect = await request(previewUrl(A.host, ticket, '/redirect'))
check('302 状态保留，根绝对 Location 改写到 ticket 前缀', () => {
  assert.equal(redirect.status, 302)
  assert.equal(redirect.headers.location, `/api/mobile/v1/preview/${ticket}/dashboard`)
})

const method405 = await request(previewUrl(A.host, ticket, '/'), { method: 'POST' })
check('只读 ticket 的 POST → 405 + Allow: GET, HEAD, OPTIONS', () => {
  assert.equal(method405.status, 405)
  assert.equal(method405.headers.allow, 'GET, HEAD, OPTIONS')
  assert.equal(method405.headers['x-preview-error'], 'method-not-allowed')
})

const noTicket = await request(`${A.host.base}/api/mobile/v1/preview/`)
check('没有 ticket → 401 missing-ticket', () => {
  assert.equal(noTicket.status, 401)
  assert.equal(noTicket.headers['x-preview-error'], 'missing-ticket')
})

const unknown = await request(`${A.host.base}/api/mobile/v1/preview/00000000-0000-0000-0000-000000000000/`)
check('不存在的 ticket → 401 unknown-ticket', () => {
  assert.equal(unknown.status, 401)
  assert.equal(unknown.headers['x-preview-error'], 'unknown-ticket')
})

const blocked = await request(`${A.host.base}/api/mobile/v1/preview-ticket`, {
  method: 'POST',
  headers: { authorization: 'Bearer good-token', 'content-type': 'application/json' },
  body: JSON.stringify({ port: 6379 }),
})
check('黑名单端口 6379 → 403 port-blocked', () => {
  assert.equal(blocked.status, 403)
  assert.equal(json(blocked).error.code, 'port-blocked')
})

const dshPort = await request(`${A.host.base}/api/mobile/v1/preview-ticket`, {
  method: 'POST',
  headers: { authorization: 'Bearer good-token', 'content-type': 'application/json' },
  body: JSON.stringify({ port: A.host.port }),
})
check('DSH 自己的 web 端口 → 403 port-blocked', () => {
  assert.equal(dshPort.status, 403)
  assert.equal(json(dshPort).error.code, 'port-blocked')
})

for (const [label, value] of [['0', 0], ['65536', 65536], ['非数字', 'abc'], ['小数', 80.5]]) {
  const res = await request(`${A.host.base}/api/mobile/v1/preview-ticket`, {
    method: 'POST',
    headers: { authorization: 'Bearer good-token', 'content-type': 'application/json' },
    body: JSON.stringify({ port: value }),
  })
  check(`端口 ${label} → 400 invalid-port`, () => {
    assert.equal(res.status, 400)
    assert.equal(json(res).error.code, 'invalid-port')
  })
}

// 502：先把一个端口开出来再关掉，保证没人监听
const probe = http.createServer((_req, res) => res.end('x'))
const closedPort = await listen(probe)
await new Promise((resolve) => probe.close(resolve))
const closedTicket = json(await issueTicket(A.host, closedPort))
const refused = await request(previewUrl(A.host, closedTicket.ticket, '/'))
check('端口没人监听 → 502 upstream-refused（HTML 错误页）', () => {
  assert.equal(refused.status, 502)
  assert.equal(refused.headers['x-preview-error'], 'upstream-refused')
  assert.match(text(refused), /127\.0\.0\.1/)
})

/* ── 场景 A2：F14 可写 ticket（方法 / 请求体 / Set-Cookie / Location） ── */
console.log('\n# A2. F14 可写 ticket')

const readonlyTicketRes = json(await issueTicket(A.host, upPort))
check('发 ticket 默认 writable:false', () => {
  assert.equal(readonlyTicketRes.writable, false)
})
const readonlyPost = await request(previewUrl(A.host, readonlyTicketRes.ticket, '/echo-body'), {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ nope: true }),
})
check('默认只读 ticket 的 POST 仍 → 405', () => {
  assert.equal(readonlyPost.status, 405)
  assert.equal(readonlyPost.headers['x-preview-error'], 'method-not-allowed')
  assert.equal(readonlyPost.headers.allow, 'GET, HEAD, OPTIONS')
})

const writableRes = await issueTicket(A.host, upPort, { writable: true })
const writableBody = json(writableRes)
check('writable:true 的 ticket 响应回 writable:true', () => {
  assert.equal(writableRes.status, 200)
  assert.equal(writableBody.writable, true)
  assert.equal(writableBody.port, upPort)
})
const writableTicket = writableBody.ticket

const postJsonRes = await request(previewUrl(A.host, writableTicket, '/echo-body'), {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-requested-with': 'XMLHttpRequest',
    'x-csrf-token': 'csrf-1',
    cookie: 'sid=ticket-cookie',
    authorization: 'Bearer should-not-forward',
    'x-dsh-instance': 'should-not-forward',
  },
  body: JSON.stringify({ hello: 'world' }),
})
check('可写 ticket POST JSON：body 与 cookie/业务头透传给上游', () => {
  assert.equal(postJsonRes.status, 200)
  const payload = json(postJsonRes)
  assert.equal(payload.method, 'POST')
  assert.equal(payload.body, '{"hello":"world"}')
  assert.equal(payload.headers['content-type'], 'application/json')
  assert.equal(payload.headers['x-requested-with'], 'XMLHttpRequest')
  assert.equal(payload.headers['x-csrf-token'], 'csrf-1')
  assert.equal(payload.headers.cookie, 'sid=ticket-cookie')
  assert.equal(payload.headers.authorization, undefined, 'authorization 仍必须过滤')
  assert.equal(payload.headers['x-dsh-instance'], undefined, 'x-dsh-* 仍必须过滤')
})

const postFormRes = await request(previewUrl(A.host, writableTicket, '/echo-body'), {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: 'a=1&b=2',
})
check('可写 ticket POST form body 原样转发', () => {
  assert.equal(postFormRes.status, 200)
  const payload = json(postFormRes)
  assert.equal(payload.method, 'POST')
  assert.equal(payload.body, 'a=1&b=2')
  assert.equal(payload.headers['content-type'], 'application/x-www-form-urlencoded')
})

const putRes = await request(previewUrl(A.host, writableTicket, '/echo-body'), {
  method: 'PUT',
  headers: { 'content-type': 'text/plain' },
  body: 'put-payload',
})
check('可写 ticket PUT 正常转发', () => {
  assert.equal(putRes.status, 200)
  const payload = json(putRes)
  assert.equal(payload.method, 'PUT')
  assert.equal(payload.body, 'put-payload')
})

const delRes = await request(previewUrl(A.host, writableTicket, '/echo-body'), { method: 'DELETE' })
check('可写 ticket DELETE 正常转发', () => {
  assert.equal(delRes.status, 200)
  assert.equal(json(delRes).method, 'DELETE')
})

const cookieRes = await request(previewUrl(A.host, writableTicket, '/cookies'))
const setCookies = [].concat(cookieRes.headers['set-cookie'] || [])
check('Set-Cookie 移除 Domain，Path 改写到当前 ticket 前缀（原本没有 Path 也补上）', () => {
  assert.equal(cookieRes.status, 200)
  assert.equal(setCookies.length, 2)
  const expected = `Path=/api/mobile/v1/preview/${writableTicket}/`
  for (const cookie of setCookies) {
    assert.ok(!/;\s*Domain=/i.test(cookie), `不应保留 Domain：${cookie}`)
    assert.ok(cookie.includes(expected), `Path 应改写到 ticket：${cookie}`)
  }
  assert.match(setCookies[0], /^sid=abc;/)
  assert.match(setCookies[1], /^theme=dark;/)
  assert.ok(setCookies[1].includes('Max-Age=60'))
})

const loopbackRedirect = await request(previewUrl(A.host, writableTicket, '/redirect-loopback'))
check('302 环回绝对 Location 改写到 ticket 前缀（保留 path+query）', () => {
  assert.equal(loopbackRedirect.status, 302)
  assert.equal(loopbackRedirect.headers.location, `/api/mobile/v1/preview/${writableTicket}/ok?x=1`)
})

const externalRedirect = await request(previewUrl(A.host, writableTicket, '/redirect-external'))
check('外部域名 Location 保持原样', () => {
  assert.equal(externalRedirect.status, 302)
  assert.equal(externalRedirect.headers.location, 'https://example.com/help')
})

/* ── 场景 B：复用次数用尽 ─────────────────────────────────────────── */
console.log('\n# B. ticketReuseLimit: 2（证明预算用完即废）')
const B = await bootGateway(upPort, { ticketReuseLimit: 2 })
const bt = json(await issueTicket(B.host, upPort)).ticket
const r1 = await request(previewUrl(B.host, bt, '/'))
const r2 = await request(previewUrl(B.host, bt, '/style.css'))
const r3 = await request(previewUrl(B.host, bt, '/pic.png'))
check('第 1、2 次 200，第 3 次 401 ticket-exhausted', () => {
  assert.equal(r1.status, 200)
  assert.equal(r2.status, 200)
  assert.equal(r3.status, 401)
  assert.equal(r3.headers['x-preview-error'], 'ticket-exhausted')
})
await B.host.close()

/* ── 场景 C：60s 过期（用 120ms 代表） ────────────────────────────── */
console.log('\n# C. ticketTtlMs: 120（证明到期即废）')
const C = await bootGateway(upPort, { ticketTtlMs: 120, ticketReuseLimit: 500 })
const ct = json(await issueTicket(C.host, upPort)).ticket
const beforeExpiry = await request(previewUrl(C.host, ct, '/'))
await wait(250)
const afterExpiry = await request(previewUrl(C.host, ct, '/'))
check('过期前 200，过期后 401 ticket-expired', () => {
  assert.equal(beforeExpiry.status, 200)
  assert.equal(afterExpiry.status, 401)
  assert.equal(afterExpiry.headers['x-preview-error'], 'ticket-expired')
})
await C.host.close()

/* ── 场景 D：上游超时 ────────────────────────────────────────────── */
console.log('\n# D. upstreamTimeoutMs: 150 + 上游 400ms 才回 → 504')
const D = await bootGateway(upPort, { upstreamTimeoutMs: 150 })
const dt = json(await issueTicket(D.host, upPort)).ticket
const slow = await request(previewUrl(D.host, dt, '/slow'))
check('上游超时 → 504 upstream-timeout', () => {
  assert.equal(slow.status, 504)
  assert.equal(slow.headers['x-preview-error'], 'upstream-timeout')
})
await D.host.close()

/* ── 场景 E：关掉凭据校验（本地手工验证用） ──────────────────────── */
console.log('\n# E. requireCredential: false')
const E = await bootGateway(upPort, { requireCredential: false })
const noAuthRes = await request(`${E.host.base}/api/mobile/v1/preview-ticket`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ port: upPort }),
})
check('不带凭据也能发 ticket（仅当显式关掉校验）', () => {
  assert.equal(noAuthRes.status, 200)
  assert.equal(json(noAuthRes).ok, true)
})
await E.host.close()

/* ── 场景 F：端口枚举（win32 假命令 + 真实 HTTP 探测） ───────────── */
console.log('\n# F. GET /preview/ports（win32 假 netstat/tasklist + 真实探测）')

const titledServer = http.createServer((req, res) => {
  if (req.method === 'HEAD') {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end()
    return
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end('<!doctype html><html><head><title>Vite + React</title></head><body>hi</body></html>')
})
const titledPort = await listen(titledServer)
const hangServer = http.createServer(() => { /* 故意不回包：验证探测超时 = 不通 */ })
const hangPort = await listen(hangServer)

const fakeNetstat = [
  '  TCP    0.0.0.0:445            0.0.0.0:0              LISTENING       4',
  '  TCP    127.0.0.1:6379         0.0.0.0:0              LISTENING       999',
  '  TCP    127.0.0.1:7897         0.0.0.0:0              LISTENING       777',
  '  TCP    127.0.0.1:8000         0.0.0.0:0              LISTENING       1234',
  '  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       1235',
  `  TCP    127.0.0.1:${titledPort}         0.0.0.0:0              LISTENING       2001`,
  `  TCP    [::1]:${titledPort}             [::]:0                 LISTENING       2001`,
  `  TCP    127.0.0.1:${hangPort}         0.0.0.0:0              LISTENING       2002`,
  '  UDP    0.0.0.0:500             *:*                                    1234',
].join('\r\n')

const fakeTasklist = [
  '"System","4","Services","0","1,234 K"',
  '"redis-server.exe","999","Console","1","1,234 K"',
  '"node.exe","777","Console","1","1,234 K"',
  '"node.exe","1234","Console","1","1,234 K"',
  '"node.exe","1235","Console","1","1,234 K"',
  '"node.exe","2001","Console","1","1,234 K"',
  '"python.exe","2002","Console","1","1,234 K"',
].join('\r\n')

const scanCounter = { netstat: 0, tasklist: 0 }
const fakeExec = (file, args, options, callback) => {
  const name = String(file).toLowerCase()
  setImmediate(() => {
    if (name.includes('netstat')) {
      scanCounter.netstat += 1
      callback(null, fakeNetstat, '')
      return
    }
    if (name.includes('tasklist')) {
      scanCounter.tasklist += 1
      callback(null, fakeTasklist, '')
      return
    }
    callback(Object.assign(new Error(`spawn ${file} ENOENT`), { code: 'ENOENT' }))
  })
  return { kill() {} }
}

const F = await bootGateway(upPort, {
  platform: 'win32',
  execFile: fakeExec,
  probeTimeoutMs: 150,
  portsCacheTtlMs: 3000,
})

async function getPorts(host, query = '', { token = 'good-token', auth = true } = {}) {
  return request(`${host.base}/api/mobile/v1/preview/ports${query}`, {
    headers: auth ? { authorization: `Bearer ${token}` } : {},
  })
}

const portsNoAuth = await getPorts(F.host, '', { auth: false })
check('端口枚举与发券同级：无凭据 → 401', () => {
  assert.equal(portsNoAuth.status, 401)
  assert.equal(json(portsNoAuth).error.code, 'unauthorized')
})

const portsRes = await getPorts(F.host)
const portsPayload = json(portsRes)
check('默认只回 HTTP 可打开的端口，带 pid/进程名/title，且 v4+v6 同端口只留一条', () => {
  assert.equal(portsRes.status, 200)
  assert.equal(portsPayload.ok, true)
  assert.ok(typeof portsPayload.scannedAt === 'number')
  assert.equal(portsPayload.enumError, undefined)
  assert.deepEqual(portsPayload.ports.map((p) => p.port), [titledPort])
  const only = portsPayload.ports[0]
  assert.equal(only.ok, true)
  assert.equal(only.pid, 2001)
  assert.equal(only.process, 'node.exe')
  assert.equal(only.title, 'Vite + React')
  assert.equal(only.status, 200)
})

check('默认过滤：445(<1024)、6379(黑名单)、DSH 自己端口、7897/8000/5173(不通)、不回包端口都不出现', () => {
  const ports = portsPayload.ports.map((p) => p.port)
  for (const port of [445, 6379, 7897, 8000, 5173, hangPort, F.host.port, upPort]) {
    assert.ok(!ports.includes(port), `不该出现 ${port}`)
  }
})

const portsAllRes = await getPorts(F.host, '?all=1')
const portsAll = json(portsAllRes)
check('?all=1：黑名单带 reason=blacklist，探测不通带 probe-failed，445 仍排除', () => {
  const byPort = new Map(portsAll.ports.map((p) => [p.port, p]))
  assert.equal(byPort.get(6379).ok, false)
  assert.equal(byPort.get(6379).reason, 'blacklist')
  for (const port of [7897, 8000, 5173, hangPort]) {
    assert.equal(byPort.get(port).ok, false, `${port} 应 ok:false`)
    assert.equal(byPort.get(port).reason, 'probe-failed', `${port} 的 reason 应为 probe-failed`)
  }
  assert.equal(byPort.get(titledPort).ok, true)
  assert.equal(byPort.get(titledPort).reason, undefined)
  assert.ok(!byPort.has(445), '445 小于 1024，任何模式都不出现')
})

check('排序：常见 dev 端口优先（5173 在 8000 前），其余按端口号升序', () => {
  const ports = portsAll.ports.map((p) => p.port)
  assert.deepEqual(ports.slice(0, 2), [5173, 8000])
  const rest = ports.slice(2)
  assert.deepEqual(rest, [...rest].sort((a, b) => a - b))
})

check('缓存：3s 内第二次调用不重跑枚举，cached: true', () => {
  const cached = json(portsAllRes)
  assert.equal(scanCounter.netstat, 1)
  assert.equal(cached.cached, true)
})

const refreshRes = await getPorts(F.host, '?refresh=1')
check('?refresh=1 跳过缓存：重新枚举（netstat/tasklist 各多跑一次）', () => {
  assert.equal(scanCounter.netstat, 2)
  assert.equal(scanCounter.tasklist, 2)
  assert.equal(json(refreshRes).cached, false)
})

for (const [headStatus, type, body, title] of [
  [501, 'text/html', '<title>本地预览</title>', '本地预览'],
  [404, 'application/json', '{"ok":true}', undefined],
  [405, 'text/html', 'x'.repeat(4096) + '<title>超出范围</title>', undefined],
  [400, 'text/html', '<title>Dev</title>', 'Dev'],
]) {
  const methods = []
  titledServer.removeAllListeners('request')
  titledServer.on('request', (req, res) => {
    methods.push(req.method)
    if (req.method === 'HEAD') return res.writeHead(headStatus).end()
    res.writeHead(200, { 'content-type': type }).end(body)
  })
  const refreshed = await getPorts(F.host, '?refresh=1')
  check(`HEAD ${headStatus} → GET 200：只回退一次，标题限前 4KB`, () => {
    const item = json(refreshed).ports.find((p) => p.port === titledPort)
    assert.deepEqual(methods, ['HEAD', 'GET'])
    assert.equal(item.ok, true)
    assert.equal(item.status, 200)
    assert.equal(item.title, title)
  })
}

await F.host.close()
await new Promise((resolve) => titledServer.close(resolve))
hangServer.closeAllConnections?.()
await new Promise((resolve) => hangServer.close(resolve))

/* ── 场景 G：枚举失败 vs 没有服务 ────────────────────────────────── */
console.log('\n# G. 枚举失败：命令不存在 / 超时 → enumError，不抛不 5xx')

const failingExec = (file, args, options, callback) => {
  setImmediate(() => callback(Object.assign(new Error(`spawn ${file} ENOENT`), { code: 'ENOENT' })))
  return { kill() {} }
}
const G1 = await bootGateway(upPort, { platform: 'win32', execFile: failingExec, probeTimeoutMs: 100 })
const g1 = await getPorts(G1.host)
check('命令不存在 → 200 + ports: [] + enumError（不抛、不 5xx）', () => {
  assert.equal(g1.status, 200)
  const payload = json(g1)
  assert.equal(payload.ok, true)
  assert.deepEqual(payload.ports, [])
  assert.match(payload.enumError, /netstat/)
})
await G1.host.close()

const hangingExec = () => ({ kill() {} }) // 永不回调
const G2 = await bootGateway(upPort, {
  platform: 'linux',
  execFile: hangingExec,
  scanTimeoutMs: 120,
  probeTimeoutMs: 100,
})
const g2 = await getPorts(G2.host)
check('命令超时 → 200 + ports: [] + enumError（lsof/ss 共享 3s 总预算，测试里 120ms）', () => {
  assert.equal(g2.status, 200)
  const payload = json(g2)
  assert.equal(payload.ok, true)
  assert.deepEqual(payload.ports, [])
  assert.match(payload.enumError, /lsof|ss/)
})
await G2.host.close()

/* ── 场景 H：三个平台的解析器（纯函数，直接喂样例输出） ──────────── */
console.log('\n# H. 跨平台解析：netstat / tasklist / lsof / ss / <title>')

check('macOS lsof：IPv4、IPv6、通配、非 LISTEN 行', () => {
  const rows = parseLsofOutput([
    'node    1234 richard   23u  IPv4 0x1234  0t0  TCP 127.0.0.1:3000 (LISTEN)',
    'node    1234 richard   24u  IPv6 0x1235  0t0  TCP [::1]:3000 (LISTEN)',
    'python3 5678 richard    3u  IPv4 0x1236  0t0  TCP *:8000 (LISTEN)',
    'sshd       1 root       3u  IPv4 0x1237  0t0  TCP 0.0.0.0:22 (LISTEN)',
    'node    1234 richard   25u  IPv4 0x1238  0t0  TCP 127.0.0.1:3000->1.2.3.4:5555 (ESTABLISHED)',
  ].join('\n'))
  assert.deepEqual(rows, [
    { host: '127.0.0.1', port: 3000, pid: 1234, process: 'node' },
    { host: '::1', port: 3000, pid: 1234, process: 'node' },
    { host: '0.0.0.0', port: 8000, pid: 5678, process: 'python3' },
    { host: '0.0.0.0', port: 22, pid: 1, process: 'sshd' },
  ])
})

check('Linux ss -ltnp：地址列、users:(("name",pid=…))、无进程信息', () => {
  const rows = parseSsOutput([
    'State  Recv-Q Send-Q Local Address:Port  Peer Address:Port Process',
    'LISTEN 0      511    127.0.0.1:3000      0.0.0.0:*      users:(("node",pid=1234,fd=20))',
    'LISTEN 0      511    [::1]:3000          [::]:*         users:(("node",pid=1234,fd=21))',
    'LISTEN 0      128    *:8000              *:*            users:(("python3",pid=5678,fd=4))',
    'LISTEN 0      128    0.0.0.0:9000        0.0.0.0:*      ',
  ].join('\n'))
  assert.equal(rows.length, 4)
  assert.deepEqual(rows[0], { host: '127.0.0.1', port: 3000, pid: 1234, process: 'node' })
  assert.deepEqual(rows[2], { host: '0.0.0.0', port: 8000, pid: 5678, process: 'python3' })
  assert.equal(rows[3].pid, null)
  assert.equal(rows[3].process, '')
})

check('Windows netstat/tasklist：只认 TCP LISTENING、进程名按 PID 补上', () => {
  const rows = parseNetstatOutput([
    '  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       1235',
    '  TCP    [::1]:5173             [::]:0                 LISTENING       1235',
    '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       4',
    '  UDP    0.0.0.0:500            *:*                                    1234',
    '  TCP    127.0.0.1:6000         127.0.0.1:5555         ESTABLISHED     1234',
  ].join('\r\n'))
  assert.equal(rows.length, 3)
  assert.deepEqual(rows[0], { host: '127.0.0.1', port: 5173, pid: 1235, process: '' })
  assert.deepEqual(rows[1], { host: '::1', port: 5173, pid: 1235, process: '' })
  const names = parseTasklistOutput('"node.exe","1235","Console","1","1,234 K"\r\n')
  assert.equal(names.get(1235), 'node.exe')
})

check('extractTitle：实体解码、空白折叠、没有 title 回空串', () => {
  assert.equal(extractTitle('<html><head><title> Vite &amp; React  </title></head></html>'), 'Vite & React')
  assert.equal(extractTitle('<html><head></head></html>'), '')
})

/* ── 场景 I：性能——桩命令延迟 0.8s 仍在 2s 内返回 ────────────────── */
console.log('\n# I. 性能：三条桩命令都延迟 0.8s，仍在 scanTimeoutMs(2s) 内返回')

const closedProbe = http.createServer((_req, res) => res.end('x'))
const slowClosedPort = await listen(closedProbe)
await new Promise((resolve) => closedProbe.close(resolve))

const slowStats = { netstat: 0, tasklist: 0, powershell: 0 }
const delayedExec = (file, args, options, callback) => {
  const name = String(file).toLowerCase()
  const timer = setTimeout(() => {
    if (name.includes('netstat')) {
      slowStats.netstat += 1
      callback(null, `  TCP    127.0.0.1:${slowClosedPort}         0.0.0.0:0              LISTENING       2001`, '')
      return
    }
    if (name.includes('tasklist')) {
      slowStats.tasklist += 1
      callback(null, '"node.exe","2001","Console","1","1,234 K"', '')
      return
    }
    slowStats.powershell += 1
    callback(null, `2001,node`, '')
  }, 800)
  return { kill() { clearTimeout(timer) } }
}
const I = await bootGateway(upPort, {
  platform: 'win32',
  execFile: delayedExec,
  probeTimeoutMs: 600,
})
const slowStartedAt = Date.now()
const slowPorts = await getPorts(I.host, '?refresh=1')
const slowElapsed = Date.now() - slowStartedAt
check('延迟 0.8s 的命令：2s 内返回，且不报 enumError', () => {
  assert.equal(slowPorts.status, 200)
  assert.ok(slowElapsed < 2000, `实际耗时 ${slowElapsed}ms，应 < 2000ms`)
  assert.ok(slowElapsed >= 700, `实际耗时 ${slowElapsed}ms，桩延迟应生效`)
  const payload = json(slowPorts)
  assert.equal(payload.ok, true)
  assert.equal(payload.enumError, undefined)
  assert.equal(slowStats.netstat, 1)
})
await I.host.close()

/* ── 场景 J：扫描进行中并发进来的第二个请求共用同一次扫描 ────────── */
console.log('\n# J. 并发请求共用同一次扫描（只跑一次枚举）')

const concurrencyStats = { netstat: 0 }
const slowNetstatExec = (file, args, options, callback) => {
  const name = String(file).toLowerCase()
  if (name.includes('netstat')) {
    concurrencyStats.netstat += 1
    setTimeout(() => {
      callback(null, `  TCP    127.0.0.1:${slowClosedPort}         0.0.0.0:0              LISTENING       2001`, '')
    }, 250)
    return { kill() {} }
  }
  if (name.includes('tasklist')) {
    setTimeout(() => callback(null, '"node.exe","2001","Console","1","1,234 K"', ''), 10)
    return { kill() {} }
  }
  setTimeout(() => callback(Object.assign(new Error('spawn powershell ENOENT'), { code: 'ENOENT' })), 5)
  return { kill() {} }
}
const J = await bootGateway(upPort, { platform: 'win32', execFile: slowNetstatExec, probeTimeoutMs: 600 })
const [concurrentA, concurrentB] = await Promise.all([getPorts(J.host), getPorts(J.host)])
const payloadA = json(concurrentA)
const payloadB = json(concurrentB)
check('两个并发请求只跑一次 netstat，且 scannedAt 相同', () => {
  assert.equal(concurrentA.status, 200)
  assert.equal(concurrentB.status, 200)
  assert.equal(concurrencyStats.netstat, 1, `netstat 实际跑了 ${concurrencyStats.netstat} 次`)
  assert.equal(payloadA.scannedAt, payloadB.scannedAt)
  assert.equal(payloadA.cached, false)
  assert.equal(payloadB.cached, false)
})
await J.host.close()

/* ── 收尾 ───────────────────────────────────────────────────────── */
await A.host.close()
await new Promise((resolve) => upstream.server.close(resolve))

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
