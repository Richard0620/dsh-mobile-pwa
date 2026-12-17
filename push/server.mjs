/**
 * DSH Push —— 给 PWA 发 Web Push 的小服务。
 *
 * 为什么需要它：iOS/Android 的 Web Push 要求发送方用 VAPID 私钥签名，浏览器只负责转发。
 * 手机不在线时，只有这个服务能主动投递（宿主插件把事件 POST 过来）。
 *
 * 端口 18789，只监听 127.0.0.1，通过 Caddy 的 /push/* 暴露。
 *
 * 环境变量（/etc/dsh-push.env）：
 *   VAPID_PUBLIC / VAPID_PRIVATE   来自 `web-push generate-vapid-keys`
 *   PUSH_SECRET                    宿主插件调 /notify 时带的共享密钥
 */
import http from 'node:http';
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';

const PORT = Number(process.env.PORT || 18789);
const DATA = process.env.DATA_FILE || '/opt/dsh-push/data/subs.json';
const SECRET = process.env.PUSH_SECRET || '';
const PUB = process.env.VAPID_PUBLIC || '';
const PRIV = process.env.VAPID_PRIVATE || '';
const SUBJECT = process.env.VAPID_SUBJECT || 'mailto:admin@easymana.online';

if (!SECRET && process.env.ALLOW_INSECURE_PUSH !== '1') {
  console.error('PUSH_SECRET is required (or explicitly set ALLOW_INSECURE_PUSH=1)');
  process.exit(1);
}
if (!PUB || !PRIV) {
  console.error('缺少 VAPID 环境变量');
  process.exit(1);
}
const { default: webpush } = await import('web-push');
webpush.setVapidDetails(SUBJECT, PUB, PRIV);

// ---------------------------------------------------------------- 订阅存储
let subs = [];   // [{ deviceId, endpoint, keys:{p256dh,auth}, at, ua }]
let active = {}; // { deviceId: lastActiveAt }
let prefs = {};   // { deviceId: { alwaysDone } }

function load() {
  try {
    const j = JSON.parse(readFileSync(DATA, 'utf8'));
    subs = Array.isArray(j.subs) ? j.subs : [];
    active = j.active && typeof j.active === 'object' ? j.active : {};
    prefs = j.prefs && typeof j.prefs === 'object' ? j.prefs : {};
  } catch { subs = []; active = {}; }
}
function save() {
  try {
    mkdirSync(dirname(DATA), { recursive: true });
    const tmp = DATA + '.tmp';
    writeFileSync(tmp, JSON.stringify({ subs, active, prefs, savedAt: Date.now() }));
    renameSync(tmp, DATA);
  } catch (e) { console.error('保存失败', e.message); }
}
load();

// ---------------------------------------------------------------- 工具
function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', (c) => {
      n += c.length;
      if (n > limit) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}
/** 订阅类请求必须带有效的 DSH 设备凭据：向中转的移动 API 验证一次。
 *  否则任何人只要知道这个地址，就能把自己的浏览器订阅进来、收到你的会话标题与审批内容。 */
async function verifyDevice(req) {
  const auth = String(req.headers.authorization || '');
  const inst = String(req.headers['x-dsh-instance'] || '');
  if (!auth.startsWith('Bearer ') || !inst) return false;
  try {
    const r = await fetch('http://127.0.0.1:18788/api/mobile/v1/sessions', {
      headers: { authorization: auth, 'x-dsh-instance': inst },
      signal: AbortSignal.timeout(4000),
    });
    return r.ok;
  } catch { return false; }
}

const json = (res, code, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
};

/** 向所有订阅发一条；失效的（404/410）顺手清掉 */
async function broadcast(payload) {
  const body = JSON.stringify(payload);
  const results = { sent: 0, dropped: 0, failed: 0 };
  const deadEndpoints = new Set();
  for (const s of subs) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, body, { TTL: 3600 });
      results.sent++;
    } catch (e) {
      const code = e && e.statusCode;
      if (code === 404 || code === 410) { deadEndpoints.add(s.endpoint); results.dropped++; continue; }  // 端点已失效
      results.failed++;
      console.error('send failed', code, e && e.message);
    }
  }
  if (deadEndpoints.size) {
    subs = subs.filter(s => !deadEndpoints.has(s.endpoint));
    save();
  }
  return results;
}

// ---------------------------------------------------------------- HTTP
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;

    if (req.method === 'GET' && p === '/push/healthz') {
      // 不公开订阅数：只有带推送密钥的内部调用才看得到
      const authed = SECRET && req.headers['x-push-secret'] === SECRET;
      return json(res, 200, authed
        ? { ok: true, service: 'dsh-push', subs: subs.length }
        : { ok: true, service: 'dsh-push' });
    }
    // 前端拿公钥自己 subscribe
    if (req.method === 'GET' && p === '/push/vapid') {
      return json(res, 200, { ok: true, publicKey: PUB });
    }

    if (req.method === 'POST' && p === '/push/subscribe') {
      if (!(await verifyDevice(req))) return json(res, 401, { ok: false, error: 'device-credential-required' });
      let b;
      try { b = await readBody(req); } catch (e) { return json(res, 400, { ok: false, error: e.message }); }
      if (!b || typeof b !== 'object' || Array.isArray(b)) return json(res, 400, { ok: false, error: 'invalid json object' });
      const sub = b.subscription;
      const deviceId = String(b.deviceId || '').slice(0, 80) || 'unknown';
      if (!sub || !sub.endpoint || !sub.keys) return json(res, 400, { ok: false, error: '缺少 subscription' });
      subs = subs.filter(s => s.endpoint !== sub.endpoint);      // 同一端点只留一条
      subs.push({ deviceId, endpoint: sub.endpoint, keys: sub.keys, at: Date.now(), ua: String(b.ua || '').slice(0, 120) });
      active[deviceId] = Date.now();
      if (typeof b.alwaysDone === 'boolean') prefs[deviceId] = { alwaysDone: b.alwaysDone };
      save();
      return json(res, 200, { ok: true, subs: subs.length });
    }

    if (req.method === 'POST' && p === '/push/unsubscribe') {
      if (!(await verifyDevice(req))) return json(res, 401, { ok: false, error: 'device-credential-required' });
      let b;
      try { b = await readBody(req); } catch (e) { return json(res, 400, { ok: false, error: e.message }); }
      if (!b || typeof b !== 'object' || Array.isArray(b)) return json(res, 400, { ok: false, error: 'invalid json object' });
      const before = subs.length;
      subs = subs.filter(s => s.endpoint !== b.endpoint);
      save();
      return json(res, 200, { ok: true, removed: before - subs.length });
    }

    // PWA 打开时打点：宿主据此判断"人在不在看"
    if (req.method === 'POST' && p === '/push/active') {
      if (!(await verifyDevice(req))) return json(res, 401, { ok: false, error: 'device-credential-required' });
      let b;
      try { b = await readBody(req); } catch (e) { return json(res, 400, { ok: false, error: e.message }); }
      if (!b || typeof b !== 'object' || Array.isArray(b)) return json(res, 400, { ok: false, error: 'invalid json object' });
      const deviceId = String(b.deviceId || '').slice(0, 80) || 'unknown';
      active[deviceId] = Date.now();
      if (typeof b.alwaysDone === 'boolean') prefs[deviceId] = { alwaysDone: b.alwaysDone };
      save();
      return json(res, 200, { ok: true });
    }

    // 宿主插件调用：发推送
    if (req.method === 'POST' && p === '/push/notify') {
      if (SECRET && req.headers['x-push-secret'] !== SECRET) return json(res, 401, { ok: false, error: 'bad secret' });
      let b;
      try { b = await readBody(req); } catch (e) { return json(res, 400, { ok: false, error: e.message }); }
      if (!b || typeof b !== 'object' || Array.isArray(b)) return json(res, 400, { ok: false, error: 'invalid json object' });
      const payload = {
        title: String(b.title || 'DSH').slice(0, 80),
        body: String(b.body || '').slice(0, 240),
        sessionId: b.sessionId || undefined,
        badge: Number.isFinite(b.badge) ? b.badge : undefined,
        tag: b.tag || undefined,
        kind: b.kind || undefined,
      };
      // 门控：默认**全部类型都推**（用户要求：提问也要在 App 内响）。
      // 若将来某类要"只在离开 App 后推"，把它列进 GATED_KINDS 环境变量即可（逗号分隔）。
      {
        const gated = String(process.env.GATED_KINDS || '').split(',').map(s => s.trim()).filter(Boolean);
        const kind = String(payload.kind || '');
        if (gated.includes(kind)) {
          const quietMs = Number(process.env.QUIET_MS || 60000);
          const last = Object.values(active).reduce((a, b) => Math.max(a, Number(b) || 0), 0);
          if (last && Date.now() - last < quietMs) {
            return json(res, 200, { ok: true, skipped: 'in-app', sent: 0, dropped: 0, failed: 0 });
          }
        }
      }
      console.log('[notify]', payload.kind || '-', JSON.stringify(payload.title || ''), 'badge=' + (payload.badge === undefined ? '-' : payload.badge), 'sid=' + (payload.sessionId || '-'));
      const results = await broadcast(payload);
      return json(res, 200, { ok: true, ...results });
    }

    return json(res, 404, { ok: false, error: 'not found' });
  } catch (err) {
    console.error('Push request failed', err);
    if (!res.headersSent) return json(res, 500, { ok: false, error: 'internal server error' });
    res.destroy();
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`dsh-push listening on 127.0.0.1:${PORT} · subs=${subs.length}`);
});
