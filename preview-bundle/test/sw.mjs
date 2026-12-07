/**
 * Service Worker 测试（不需要浏览器）：`node test/sw.mjs`
 *
 * 把 `../../sw.js` 放进 node:vm 里跑，桩掉 self / fetch / caches / indexedDB：
 * - 预览前缀的请求会被拦截，补上 x-dsh-instance + Authorization，且从不写缓存；
 * - 凭据通过 postMessage 写入 IndexedDB 的 preview-creds store，token 变了能覆盖；
 * - 其它 /api/、/agents/、静态资源仍走原逻辑（该直通的直通，该缓存外壳的照旧缓存）。
 *
 * 没有测试框架，只用 node:assert。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SW_PATH = path.join(HERE, '..', '..', 'sw.js')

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

/* --------------------------------------------------------- 桩：IndexedDB */

function fakeIndexedDB() {
  const databases = new Map()

  function makeStore(map) {
    return {
      get(key) {
        const req = {}
        setTimeout(() => {
          req.result = map.get(key)
          if (req.onsuccess) req.onsuccess({ target: req })
        }, 0)
        return req
      },
      put(value) {
        const req = {}
        setTimeout(() => {
          map.set(value.id, value)
          if (req.onsuccess) req.onsuccess({ target: req })
        }, 0)
        return req
      },
    }
  }

  function makeDb(name) {
    const stores = new Map()
    return {
      name,
      objectStoreNames: { contains: (store) => stores.has(store) },
      createObjectStore(store) {
        const map = new Map()
        stores.set(store, map)
        return makeStore(map)
      },
      transaction(store) {
        const map = stores.get(store)
        return { objectStore: () => makeStore(map) }
      },
      close() {},
    }
  }

  return {
    open(name) {
      const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null }
      setTimeout(() => {
        const created = !databases.has(name)
        if (created) databases.set(name, makeDb(name))
        req.result = databases.get(name)
        if (created && req.onupgradeneeded) req.onupgradeneeded({ target: req })
        if (req.onsuccess) req.onsuccess({ target: req })
      }, 0)
      return req
    },
  }
}

/* -------------------------------------------------- 加载 sw.js 到 vm 沙箱 */

const source = await readFile(SW_PATH, 'utf8')

const handlers = new Map()
const cacheWrites = []
const fetchCalls = []
const acks = []

const self = {
  addEventListener(type, handler) { handlers.set(type, handler) },
  indexedDB: fakeIndexedDB(),
  navigator: {},
  clients: {
    claim: async () => {},
    matchAll: async () => [],
  },
  skipWaiting: async () => {},
  registration: { scope: 'https://dsh.example/', showNotification: async () => {} },
}

const caches = {
  open: async (name) => ({
    addAll: async () => {},
    put: async (request) => { cacheWrites.push({ name, url: String(request.url) }) },
    match: async () => undefined,
  }),
  keys: async () => [],
  delete: async () => true,
  match: async () => undefined,
}

let nextResponse = () => new Response('hello', { status: 200, headers: { 'content-type': 'text/html' } })

async function fakeFetch(request) {
  const headers = {}
  for (const [name, value] of request.headers) headers[name] = value
  fetchCalls.push({ url: String(request.url), method: request.method, headers, mode: request.mode })
  return nextResponse()
}

const sandbox = {
  self,
  caches,
  fetch: fakeFetch,
  indexedDB: self.indexedDB,
  Request,
  Response,
  Headers,
  URL,
  console,
  setTimeout,
  clearTimeout,
}
vm.createContext(sandbox)
vm.runInContext(source, sandbox, { filename: 'sw.js' })

const onFetch = handlers.get('fetch')
const onMessage = handlers.get('message')
assert.equal(typeof onFetch, 'function', 'sw.js 应注册 fetch 监听')
assert.equal(typeof onMessage, 'function', 'sw.js 应注册 message 监听')

function dispatchFetch(request) {
  let responded = null
  let respondedCount = 0
  const event = {
    request,
    respondWith(promise) { respondedCount += 1; responded = promise },
    waitUntil() {},
  }
  onFetch(event)
  return { event, responded, respondedCount }
}

async function dispatchMessage(data) {
  const waits = []
  const event = {
    data,
    source: { postMessage: (message) => acks.push(message) },
    waitUntil(promise) { waits.push(promise) },
  }
  onMessage(event)
  await Promise.all(waits)
}

const tick = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms))

/* ------------------------------------------------------------------ 断言 */

check('sw.js 语法通过 node --check', () => {
  execFileSync(process.execPath, ['--check', SW_PATH], { stdio: 'pipe' })
})

// 1) 没有凭据：仍拦截、补标记头、不写缓存
{
  const request = new Request('https://dsh.example/api/mobile/v1/preview/abc/index.html')
  const { responded } = dispatchFetch(request)
  assert.ok(responded, '预览请求应被 respondWith 拦截')
  const response = await responded
  const call = fetchCalls.at(-1)
  check('无凭据：预览请求被 SW 补上标记头，仍照常直通', () => {
    assert.equal(call.url, 'https://dsh.example/api/mobile/v1/preview/abc/index.html')
    assert.equal(call.headers['x-dsh-instance'], undefined)
    assert.equal(call.headers['authorization'], undefined)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('x-preview-no-instance'), '1')
  })
}

// 2) 页面 postMessage 写凭据 → 回执
await dispatchMessage({ type: 'preview-credentials', instanceId: 'iid-1', token: 'tok-1' })
check('message 写入凭据并回执 preview-credentials-ack', () => {
  const ack = acks.at(-1)
  assert.equal(ack && ack.type, 'preview-credentials-ack')
  assert.equal(ack.ok, true)
})

// 3) 带凭据：补 x-dsh-instance + Authorization
{
  const request = new Request('https://dsh.example/api/mobile/v1/preview/abc/style.css')
  const { responded } = dispatchFetch(request)
  const response = await responded
  const call = fetchCalls.at(-1)
  check('预览请求补 x-dsh-instance 与 Authorization: Bearer', () => {
    assert.equal(call.headers['x-dsh-instance'], 'iid-1')
    assert.equal(call.headers['authorization'], 'Bearer tok-1')
    assert.equal(response.headers.get('x-preview-no-instance'), null)
  })
}

// 4) 页面请求里自带的旧实例头会被覆盖
{
  const request = new Request('https://dsh.example/api/mobile/v1/preview/abc/app.js', {
    headers: { 'x-dsh-instance': 'stale-iid', authorization: 'Bearer stale-token' },
  })
  const { responded } = dispatchFetch(request)
  await responded
  const call = fetchCalls.at(-1)
  check('请求自带的旧头被最新一份凭据覆盖（不会出现两个值）', () => {
    assert.equal(call.headers['x-dsh-instance'], 'iid-1')
    assert.equal(call.headers['authorization'], 'Bearer tok-1')
  })
}

// 5) token 轮换：再发一次消息就覆盖
await dispatchMessage({ type: 'preview-credentials', instanceId: 'iid-2', token: 'tok-2' })
{
  const request = new Request('https://dsh.example/api/mobile/v1/preview/abc/')
  const { responded } = dispatchFetch(request)
  await responded
  const call = fetchCalls.at(-1)
  check('token / instanceId 变了能覆盖（取最新一份）', () => {
    assert.equal(call.headers['x-dsh-instance'], 'iid-2')
    assert.equal(call.headers['authorization'], 'Bearer tok-2')
  })
}

// 6) 退出登录：两个空串清掉，恢复成「无实例号」形态
await dispatchMessage({ type: 'preview-credentials', instanceId: '', token: '' })
{
  const request = new Request('https://dsh.example/api/mobile/v1/preview/abc/')
  const { responded } = dispatchFetch(request)
  const response = await responded
  const call = fetchCalls.at(-1)
  check('清空凭据后不再补头，并回到「需要刷新」的标记', () => {
    assert.equal(call.headers['x-dsh-instance'], undefined)
    assert.equal(call.headers['authorization'], undefined)
    assert.equal(response.headers.get('x-preview-no-instance'), '1')
  })
}

// 7) 预览请求一次都没写缓存
check('预览前缀的请求从不写缓存（caches 里没有预览 URL）', () => {
  assert.equal(cacheWrites.filter((entry) => entry.url.includes('/api/mobile/v1/preview')).length, 0)
})

// 7b) 端口枚举也在预览前缀下：同样补头，不缓存（UI 的地址列表请求就靠这条）
{
  await dispatchMessage({ type: 'preview-credentials', instanceId: 'iid-3', token: 'tok-3' })
  const request = new Request('https://dsh.example/api/mobile/v1/preview/ports?all=1')
  const { responded } = dispatchFetch(request)
  await responded
  const call = fetchCalls.at(-1)
  check('/api/mobile/v1/preview/ports 走预览前缀：补头且不写缓存', () => {
    assert.equal(call.headers['x-dsh-instance'], 'iid-3')
    assert.equal(call.headers['authorization'], 'Bearer tok-3')
    assert.equal(cacheWrites.filter((entry) => entry.url.includes('/preview/ports')).length, 0)
  })
}

// 7c) 生产 scope（/）下，根上的 __preview/ 也要能被拦截并改写。
{
  const request = new Request('https://dsh.example/__preview/abc/x.js')
  const { responded } = dispatchFetch(request)
  await responded
  const call = fetchCalls.at(-1)
  check('生产 scope(/): /__preview/<ticket>/x.js 也被改写并补头', () => {
    assert.equal(call.url, 'https://dsh.example/api/mobile/v1/preview/abc/x.js')
    assert.equal(call.headers['x-dsh-instance'], 'iid-3')
    assert.equal(call.headers['authorization'], 'Bearer tok-3')
  })
}

// 7d) 预览环境：SW 注册在 /preview/f13/ 时，iframe 走 scope 内 __preview/ 前缀，
//     SW 把它改写成宿主的绝对前缀再补头（生产用的绝对前缀规则继续保留）。
{
  self.registration.scope = 'https://dsh.example/preview/f13/'
  const request = new Request('https://dsh.example/preview/f13/__preview/abc/x.js')
  const { responded } = dispatchFetch(request)
  await responded
  const call = fetchCalls.at(-1)
  check('预览 scope：/preview/f13/__preview/<ticket>/x.js → /api/.../<ticket>/x.js + 补头', () => {
    assert.equal(call.url, 'https://dsh.example/api/mobile/v1/preview/abc/x.js')
    assert.equal(call.headers['x-dsh-instance'], 'iid-3')
    assert.equal(call.headers['authorization'], 'Bearer tok-3')
    assert.equal(cacheWrites.filter((entry) => entry.url.includes('/__preview/')).length, 0)
  })
}

{
  const request = new Request('https://dsh.example/preview/f13/__preview/abc/')
  const { responded } = dispatchFetch(request)
  await responded
  const call = fetchCalls.at(-1)
  check('预览 scope：文档根 /preview/f13/__preview/<ticket>/ → /api/.../<ticket>/', () => {
    assert.equal(call.url, 'https://dsh.example/api/mobile/v1/preview/abc/')
  })
}

{
  const request = new Request('https://dsh.example/preview/f13/__preview/abc/echo?x=1&y=2')
  const { responded } = dispatchFetch(request)
  await responded
  const call = fetchCalls.at(-1)
  check('预览 scope：query 原样带到改写后的 URL', () => {
    assert.equal(call.url, 'https://dsh.example/api/mobile/v1/preview/abc/echo?x=1&y=2')
  })
}

{
  const request = new Request('https://dsh.example/api/mobile/v1/preview/abc/style.css')
  const { responded } = dispatchFetch(request)
  await responded
  const call = fetchCalls.at(-1)
  check('预览 scope 下生产用的绝对前缀仍被拦截（两条规则不互吞）', () => {
    assert.equal(call.url, 'https://dsh.example/api/mobile/v1/preview/abc/style.css')
    assert.equal(call.headers['x-dsh-instance'], 'iid-3')
    assert.equal(call.headers['authorization'], 'Bearer tok-3')
  })
}

{
  const post = new Request('https://dsh.example/preview/f13/__preview/abc/x', { method: 'POST', body: '1' })
  const { responded } = dispatchFetch(post)
  assert.ok(responded, 'F14: __preview/ POST 应被拦截改写并补头')
  await responded
  const call = fetchCalls.at(-1)
  check('F14: __preview/ POST 改写到宿主前缀并补凭据头', () => {
    assert.equal(call.url, 'https://dsh.example/api/mobile/v1/preview/abc/x')
    assert.equal(call.headers['x-dsh-instance'], 'iid-3')
    assert.equal(call.headers['authorization'], 'Bearer tok-3')
  })
}

{
  // scope 仍是 /preview/f13/：这条会被外壳缓存分支接住，但**不能**被改写成预览请求。
  const request = new Request('https://dsh.example/preview/f13/__previewx/abc')
  const { responded } = dispatchFetch(request)
  await responded
  const call = fetchCalls.at(-1)
  check('__previewx 不被改写成预览请求（前缀边界）', () => {
    assert.equal(call.url, 'https://dsh.example/preview/f13/__previewx/abc')
  })
}

self.registration.scope = 'https://dsh.example/'

// 8) 前缀边界：不能误伤 /api/mobile/v1/previewx 和 preview-ticket
for (const [label, url] of [
  ['/api/mobile/v1/previewx', 'https://dsh.example/api/mobile/v1/previewx'],
  ['/api/mobile/v1/preview-ticket (POST)', 'https://dsh.example/api/mobile/v1/preview-ticket'],
]) {
  const { respondedCount } = dispatchFetch(new Request(url, { method: 'POST', body: '{}' }))
  check(`${label} 不被 SW 拦截（前缀边界正确）`, () => assert.equal(respondedCount, 0))
}

// 9) 其它 /api/ 与 /agents/ 照旧直通
for (const url of ['https://dsh.example/api/mobile/v1/sessions', 'https://dsh.example/agents/x.js']) {
  const { respondedCount } = dispatchFetch(new Request(url))
  check(`${url.replace('https://dsh.example', '')} 照旧直通（不拦截）`, () => assert.equal(respondedCount, 0))
}

// 10) 静态外壳的缓存逻辑没动
{
  const request = new Request('https://dsh.example/index.html')
  const { responded } = dispatchFetch(request)
  await responded
  await tick()
  check('静态资源仍走原有「fetch + 写 CACHE」逻辑', () => {
    assert.ok(cacheWrites.some((entry) => entry.url === 'https://dsh.example/index.html'))
  })
}

// 11) 非预览消息被忽略（不产生额外回执/写入）
{
  const before = acks.length
  await dispatchMessage({ type: 'open-session', sessionId: 's1' })
  check('非 preview-credentials 消息被忽略', () => assert.equal(acks.length, before))
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
