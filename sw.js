/* DSH Mobile 的 service worker。
   做五件事：
   1. 让页面可安装（Android 上 WebAPK 需要 SW + fetch handler）
   2. 对静态外壳做离线兜底（API 与 SSE 一律不缓存、不拦截）
   3. 接收 Web Push：即使 App 已被杀掉，也能被推送唤醒并弹通知、点角标
   4. 记住"通知对应的会话"，让点击后能真正跳过去
      —— iOS 上点击通知只会用 start_url 拉起 App，URL 参数传不进来，
         notification.data 也不保证保留，所以必须自己持久化。
   5. 【F13 端口预览】只给 /api/mobile/v1/preview 这一条前缀补
      x-dsh-instance + Authorization（iframe 发不出自定义头，中转只认实例头）。
      这一条**只影响预览前缀**：静态外壳缓存策略、/api/ /push/ /agents/ /__lan_pair
      的豁免列表全部保持原样，预览请求也绝不写缓存。详见文件下方「端口预览」一节。 */
const CACHE = 'dsh-mobile-v290';
const SHELL = ['./', './index.html', './manifest.webmanifest'];

const OPEN_CACHE = 'dsh-open';
const PENDING_KEY = './__pending-open';
const LAST_PUSH_KEY = './__last-push';

// F13 端口预览（只影响下面这一条前缀，见文件末尾「端口预览」一节）
const PREVIEW_PATH = '/api/mobile/v1/preview';
/** 预览环境（SW scope 是 /preview/f13/）iframe 用的 scope 内前缀标记。 */
const PREVIEW_RELATIVE_MARKER = '__preview/';
const PREVIEW_CREDS_DB = 'dsh-preview';
const PREVIEW_CREDS_STORE = 'preview-creds';
const PREVIEW_CREDS_KEY = 'current';
// 预览凭据的内存 memo（2s）：页面改凭据会走 postMessage，写入时同步刷新，不会读到旧值。
let previewCredsMemo = null;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      // 只清旧外壳缓存；dsh-open 里存的是「点通知要打开的会话」便条，不能一起删
      .then(keys => Promise.all(keys.filter(k => k !== CACHE && k !== OPEN_CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // F13/F14 端口预览：GET/HEAD 与可写交互方法（POST/PUT/PATCH/DELETE/OPTIONS）都需要补头并改写 __preview/ 前缀。
  // 只读 vs 可写的最终门禁在宿主 preview-bundle（未授权的写请求由宿主返回 405），SW 绝不写缓存。
  const m = e.request.method;
  if (m === 'GET' || m === 'HEAD' || m === 'POST' || m === 'PUT' || m === 'PATCH' || m === 'DELETE' || m === 'OPTIONS') {
    const inScopePrefix = previewScopePath() + PREVIEW_RELATIVE_MARKER;
    if (url.pathname.startsWith(inScopePrefix)) {
      const rest = url.pathname.slice(inScopePrefix.length) + url.search;
      e.respondWith(previewProxyFetch(e.request, new URL(PREVIEW_PATH + '/' + rest, url.origin).href));
      return;
    }
    if (url.pathname === PREVIEW_PATH || url.pathname.startsWith(PREVIEW_PATH + '/')) {
      e.respondWith(previewProxyFetch(e.request));
      return;
    }
  }
  // API / 推送 / 配对 / 流式一律直通网络（绝不缓存，绝不吃掉 SSE）
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/push/')
      || url.pathname.startsWith('/__lan_pair') || url.pathname.startsWith('/agents/')
      || url.pathname.startsWith('/acp/') || url.pathname === '/acp-quota') return;
  if (e.request.method !== 'GET') return;

  e.respondWith(
    fetch(e.request)
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(e.request, copy)).catch(() => {});
        return res;
      })
      .catch(() => caches.match(e.request).then(hit => hit || caches.match('./index.html'))),
  );
});

// ---------------------------------------------------------------- 端口预览
/* 【只影响 /api/mobile/v1/preview 与 <scope>__preview/ 两条入口】
   为什么必须由 SW 补头：中转 dsh-relay 只按 x-dsh-instance 选路、不看路径，而 iframe 的
   文档请求与 css/js/png 子资源请求都发不出自定义头。宿主侧的反代路由
   （preview-bundle）自己认 ticket，但请求得先能穿过中转 —— 这一步只能靠 SW。

   两条入口：
   1. 生产：绝对路径 /api/mobile/v1/preview/<ticket>/...（scope 是 /，拦得到）；
   2. 预览：SW 注册在 /preview/f13/ 时拦不到 /api/*，所以 iframe 改走 scope 内相对前缀
      <scope>__preview/<ticket>/...，SW 在这里把它改写成 /api/mobile/v1/preview/<ticket>/...
      再补头。两条规则互不吞，且都只处理 GET/HEAD。

   这里只做三件事：读凭据 → 克隆/改写请求补两个头 → fetch。**不写缓存、不碰 caches**；
   其它 /api/、/push/、/__lan_pair、/agents/ 与静态外壳的原有逻辑一行没动。

   凭据协议（页面 → SW）：
     sw.postMessage({ type: 'preview-credentials', instanceId, token })
   收到后覆盖写入 IndexedDB 的 preview-creds store（key 固定 current），SW 每次预览请求
   都读最新一份，所以 token 轮换后只要页面再发一次就行；退出登录发两个空串即清空。
   SW 回执：{ type: 'preview-credentials-ack', ok, at }。
   注意：首次安装时 SW 还没 claim 当前页（controller 为空），此时 iframe 不会被拦——
   页面应 await navigator.serviceWorker.ready 并检查 controller，没有就提示刷新一次。 */

/** 当前 SW 的 scope 路径（生产 `/`，预览 `/preview/f13/`），保证以 `/` 结尾。 */
function previewScopePath() {
  try {
    const scope = new URL(self.registration.scope).pathname;
    return scope.endsWith('/') ? scope : scope + '/';
  } catch {
    return '/';
  }
}

function openPreviewCredsDb() {
  return new Promise((resolve, reject) => {
    if (!self.indexedDB) { reject(new Error('no indexedDB')); return; }
    const req = self.indexedDB.open(PREVIEW_CREDS_DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(PREVIEW_CREDS_STORE)) {
        db.createObjectStore(PREVIEW_CREDS_STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('indexedDB open failed'));
    req.onblocked = () => reject(new Error('indexedDB blocked'));
  });
}

async function readPreviewCreds() {
  // 一个页面会并发几十个子资源请求，每次开一次 IDB 连接不划算；内存里留 2s 的最新一份。
  // 页面改凭据走 postMessage，写入时同步更新这份 memo，所以不会读到旧的。
  if (previewCredsMemo && Date.now() - previewCredsMemo.at < 2000) return previewCredsMemo.value;
  let db;
  try { db = await openPreviewCredsDb(); } catch { return null; }
  try {
    const record = await new Promise((resolve, reject) => {
      const tx = db.transaction(PREVIEW_CREDS_STORE, 'readonly');
      const req = tx.objectStore(PREVIEW_CREDS_STORE).get(PREVIEW_CREDS_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error || new Error('indexedDB get failed'));
    });
    const value = record && typeof record === 'object' ? record : null;
    previewCredsMemo = { value: value, at: Date.now() };
    return value;
  } catch { return null; }
  finally { try { db.close(); } catch {} }
}

async function writePreviewCreds(instanceId, token) {
  let db;
  try { db = await openPreviewCredsDb(); } catch { return false; }
  try {
    const record = {
      id: PREVIEW_CREDS_KEY,
      instanceId: instanceId || '',
      token: token || '',
      updatedAt: Date.now(),
    };
    await new Promise((resolve, reject) => {
      const tx = db.transaction(PREVIEW_CREDS_STORE, 'readwrite');
      const req = tx.objectStore(PREVIEW_CREDS_STORE).put(record);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error || new Error('indexedDB put failed'));
    });
    previewCredsMemo = { value: record, at: Date.now() };
    return true;
  } catch { return false; }
  finally { try { db.close(); } catch {} }
}

/**
 * 给预览请求补 x-dsh-instance + Authorization，然后直接 fetch（不缓存）。
 * @param {Request} request 浏览器发来的（scope 内）请求
 * @param {string} [targetUrl] 需要改写的绝对地址（预览环境的 __preview/ 入口）；
 *   不传就按原 URL 发（生产绝对前缀）。
 */
async function previewProxyFetch(request, targetUrl) {
  const creds = await readPreviewCreds();
  const headers = new Headers(request.headers);
  if (creds && creds.instanceId) headers.set('x-dsh-instance', creds.instanceId);
  if (creds && creds.token) headers.set('authorization', 'Bearer ' + creds.token);

  let forwarded = request;
  try {
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
    if (!hasBody && targetUrl === undefined) {
      forwarded = new Request(request, { headers });
    } else {
      const init = {
        method: request.method,
        headers,
        redirect: 'follow',
        credentials: request.credentials,
      };
      if (hasBody) {
        const buf = await request.clone().arrayBuffer();
        if (buf && buf.byteLength) init.body = buf;
      }
      forwarded = new Request(targetUrl === undefined ? request.url : targetUrl, init);
    }
  } catch {}

  let response;
  try {
    response = await fetch(forwarded);
  } catch (error) {
    // 网络本身断了（不是中转 404）：给 iframe 一个能读懂的页面，别只留浏览器默认错误页。
    return new Response(
      '<!doctype html><meta charset="utf-8"><title>端口预览</title>'
      + '<p style="font:16px/1.6 system-ui;padding:2rem;color:#ddd;background:#111">'
      + '连不上宿主（网络断了？）。确认手机在线，再试一次。</p>',
      { status: 502, headers: { 'content-type': 'text/html; charset=utf-8', 'x-preview-sw-error': 'fetch-failed' } },
    );
  }

  if (creds && creds.instanceId) return response;
  // 没拿到实例号：请求会到中转就 404。标一个头，页面据此提示「刷新一次让 SW 接管」。
  try {
    const marked = new Headers(response.headers);
    marked.set('x-preview-no-instance', '1');
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers: marked });
  } catch {
    return response;
  }
}

self.addEventListener('message', (e) => {
  const data = e.data;
  if (!data || data.type !== 'preview-credentials') return;
  const task = writePreviewCreds(
    typeof data.instanceId === 'string' ? data.instanceId : '',
    typeof data.token === 'string' ? data.token : '',
  ).then((ok) => {
    if (e.source && typeof e.source.postMessage === 'function') {
      try { e.source.postMessage({ type: 'preview-credentials-ack', ok: ok, at: Date.now() }); } catch {}
    }
  });
  if (typeof e.waitUntil === 'function') e.waitUntil(task);
});

// ---------------------------------------------------------------- 推送

async function setBadge(n) {
  try {
    if (typeof n === 'number' && self.navigator && self.navigator.setAppBadge) {
      if (n > 0) await self.navigator.setAppBadge(n);
      else if (self.navigator.clearAppBadge) await self.navigator.clearAppBadge();
    }
  } catch {}
}

/** 记住最近一条推送对应的会话（按 tag 也存一份，便于点击时按 tag 回查） */
async function rememberPush(tag, sessionId) {
  try {
    const c = await caches.open(OPEN_CACHE);
    const rec = JSON.stringify({ tag: tag || '', sessionId: sessionId || '', at: Date.now() });
    await c.put(new Request(LAST_PUSH_KEY), new Response(rec));
    if (tag) await c.put(new Request(PENDING_KEY + '?tag=' + encodeURIComponent(tag)), new Response(rec));
  } catch {}
}

async function lookupPush(tag) {
  try {
    const c = await caches.open(OPEN_CACHE);
    const key = tag ? PENDING_KEY + '?tag=' + encodeURIComponent(tag) : '';
    const hit = key ? await c.match(new Request(key)) : null;
    const res = hit || await c.match(new Request(LAST_PUSH_KEY));
    if (!res) return '';
    const j = await res.json().catch(() => null);
    if (!j || !j.sessionId) return '';
    if (Date.now() - (j.at || 0) > 10 * 60 * 1000) return '';   // 太老的记录不用
    return j.sessionId;
  } catch { return ''; }
}

/** 给页面留一张"待打开会话"的便条：不管 App 是冷启还是已在后台，页面自会来取 */
async function writePendingOpen(sessionId) {
  try {
    const c = await caches.open(OPEN_CACHE);
    await c.put(new Request(PENDING_KEY),
      new Response(JSON.stringify({ sessionId: sessionId || '', at: Date.now() })));
  } catch {}
}

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; }
  catch { d = { title: 'DSH', body: e.data ? e.data.text() : '' }; }

  const title = d.title || 'DSH';
  const tag = d.tag || ('dsh-' + Date.now());
  const sessionId = d.sessionId || '';
  const opts = {
    body: d.body || '',
    tag,
    renotify: true,
    icon: './icon-192.png',
    badge: './icon-192.png',
    data: { sessionId, url: './' },
  };

  e.waitUntil((async () => {
    await rememberPush(tag, sessionId);
    await self.registration.showNotification(title, opts);
    await setBadge(typeof d.badge === 'number' ? d.badge : undefined);
  })());
});

self.addEventListener('notificationclick', (e) => {
  const n = e.notification;
  n.close();
  const dataSid = (n.data && n.data.sessionId) || '';

  e.waitUntil((async () => {
    const sid = dataSid || await lookupPush(n.tag);
    await writePendingOpen(sid);

    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    // 独立终端页和预览 iframe 不处理 PWA 的 open-session 消息。
    const wins = sid.startsWith('term:') ? windows.filter(c => c.frameType !== 'nested'
      && !new URL(c.url).pathname.startsWith('/agents/')) : windows;
    if (wins.length) {
      // App 已在（后台/前台）：聚焦并先试一次 postMessage；页面也会在回到前台时读便条
      for (const c of wins) {
        try {
          await c.focus();
          if (sid) c.postMessage({ type: 'open-session', sessionId: sid });
        } catch {}
      }
      return;
    }
    // 冷启动：iOS 会按 start_url 打开 App，参数传不进去 —— 靠上面写的便条
    try { await self.clients.openWindow(sid.startsWith('term:') ? './?session=' + encodeURIComponent(sid) : './'); } catch {}
  })());
});
