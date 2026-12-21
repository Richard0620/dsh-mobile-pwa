import { render } from '../core/bus.js';
import { api } from '../core/api.js';
import { state } from '../core/state.js';
import { el } from '../core/dom.js';
import { toast } from '../core/toast.js';
import { openSheet } from '../components/sheet.js';

// ---------------------------------------------------------------- F13 端口预览
// 设计稿：docs/design/F13-port-preview/flow-final.html（v3，8 帧）
// 宿主接口：preview-bundle/README.md
//   GET  /api/mobile/v1/preview/ports             {ok, ports:[{port,pid,process,ok,status,title?}], enumError?}
//   POST /api/mobile/v1/preview-ticket {port,writable?}  {ok, ticket, writable, expiresIn, path}
//   GET  /api/mobile/v1/preview/<ticket>/        反代（同源 iframe，不要 sandbox）
//
// F14：按端口可开启「可交互」写操作（默认仍只读）。界面用 Map 记住每个端口的
// 允许写窗口（10 分钟），票过期重发时自动带上 writable: true；离开预览不主动清，
// 这样 10 分钟内回来还是可交互。表单提交只在当前票 writable 时直接放行。
//
// 三段状态机：
//   ① 端口页：自动列表（扫描中 / 有结果 / 没结果 / 枚举失败四态分开）+ 手动兜底 + 最近用过
//   ② 准备：SW 闸（ready ≤1.5s → 没有 controller 才自动 reload 一次 → 仍没有才落独立兜底页）
//   ③ 预览：iframe + 两颗 36×36 圆钮（⟳ / ✕）+ 外链拦截 + 资源 404 黄条
//
// 约束：只用 token；按压态沿用 .srow / .ico / .btn 的既有规则；圆钮 = .ico 规格（36×36 / r11）。

const PORTS_KEY = 'dsh.preview.ports';
const RECENT_KEY = 'dsh.preview.recent';
const AUTO_RELOAD_KEY = 'dsh.preview.autoReloaded';
const TICKET_PATH = '/api/mobile/v1/preview-ticket';
const PREVIEW_PREFIX = '/api/mobile/v1/preview/';
// 预览环境部署在子路径（如 /preview/f13/），SW 的 scope 只覆盖那个子路径，
// iframe 用绝对 /api/... 会落在 scope 外 → 没人补 x-dsh-instance → 中转回 404 not found。
// 所以 iframe/预检一律走 scope 内的相对前缀，由 SW 重写成 /api/mobile/v1/preview/<ticket>/ 再补头。
const PREVIEW_FRAME_SEG = '__preview/';
const COMMON_PORTS = [8000, 5173, 3000, 8080];
const MAX_ROWS = 7;
const MAX_RECENT = 5;
const MAX_DIAG = 3;
const READY_TIMEOUT_MS = 1500;      // serviceWorker.ready 只等这么久，别把准备页卡死
const CONTROLLER_WAIT_MS = 3000;    // 首次安装的 SW 可能要 claim 一下
const PREP_DEADLINE_MS = 8000;      // 准备阶段总预算，超了才落「这个浏览器开不了预览」
const FIRST_FRAME_MS = 8000;        // 首帧预检超时
const FRAME_LOAD_MS = 14000;        // iframe 首帧兜底（只提示，不强制失败）
const GEST_MS = 3000;               // 「从左缘右滑关闭」提示显示时长
const WRITABLE_TTL_MS = 600000;     // 每个端口「允许交互」记忆 10 分钟

const BACK = '<svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg>';
const CHEV = '<svg viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></svg>';
const REFRESH = '<svg viewBox="0 0 24 24"><path d="M19 12a7 7 0 11-2-4.9M19 4v4h-4"/></svg>';
const CLOSE = '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>';
const KEYBOARD = '<svg viewBox="0 0 24 24"><rect x="3" y="6" width="18" height="12" rx="2"/>'
  + '<path d="M7 10h.01M11 10h.01M15 10h.01M7 13.5h10"/></svg>';

// 模块级 DOM / 任务句柄：离开预览时必须全部拆掉（iframe 不拆会在后台接着跑）
let frameEl = null;          // 当前 iframe
let frameDoc = null;         // 已绑定拦截事件的 iframe document
let frameUi = null;          // {stage, warn, diag, diagList, veil, gest, ctl}
let frameProbe = 0;          // 早期 document 探测定时器
let frameLoadTimer = 0;
let frameToastTimer = 0;
let gestTimer = 0;
let prepRun = 0;             // 自增 token：异步流程发现它变了就放弃
let historyPushed = false;   // 进预览时压了一条 history 占位
let loadAbort = null;        // 首帧预检的 AbortController

// 每端口允许写操作的过期时间（毫秒时间戳）。只存在内存里：刷新页面就回到默认只读，
// 但同一会话内换个端口再回来，10 分钟内仍然记得。
const writableUntil = new Map();

function writableUntilOf(port) {
  const at = Number(writableUntil.get(port)) || 0;
  if (at <= Date.now()) {
    if (at) writableUntil.delete(port);
    return 0;
  }
  return at;
}

function isWritablePort(port) {
  return writableUntilOf(port) > 0;
}

function markWritablePort(port) {
  writableUntil.set(port, Date.now() + WRITABLE_TTL_MS);
}

function clearWritablePort(port) {
  writableUntil.delete(port);
}

function ticketBody(port) {
  return { port, writable: isWritablePort(port) };
}

const pv = () => state.preview;
const isLive = () => state.view === 'preview' && !!state.preview;
const runOk = (run) => isLive() && run === prepRun;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// app 根：location.pathname 去掉最后一段（'/' 或 '/preview/f13/'）。
function appRootPath() {
  try { return location.pathname.replace(/[^/]*$/, '') || '/'; } catch { return '/'; }
}

// iframe / 首帧预检的地址：生产 → /__preview/<ticket>/；预览环境 → /preview/f13/__preview/<ticket>/
function previewFrameSrc(ticket) {
  return appRootPath() + PREVIEW_FRAME_SEG + encodeURIComponent(ticket) + '/';
}

// 页面里算不算「预览内部地址」：兼容生产 /api/... 与预览环境 <root>__preview/... 两种形状
function isPreviewPath(pathname) {
  if (!pathname) return false;
  if (pathname.startsWith(PREVIEW_PREFIX)) return true;
  try { return pathname.startsWith(appRootPath() + PREVIEW_FRAME_SEG); } catch { return false; }
}

function portOk(n) {
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

function readLS(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeLS(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch {}
}

function autoReloaded() {
  try { return sessionStorage.getItem(AUTO_RELOAD_KEY) === '1'; } catch { return false; }
}

function markAutoReloaded() {
  try { sessionStorage.setItem(AUTO_RELOAD_KEY, '1'); } catch {}
}

function clearAutoReloaded() {
  try { sessionStorage.removeItem(AUTO_RELOAD_KEY); } catch {}
}

// ---------------------------------------------------------------- 本地缓存：端口列表 / 最近用过
// 打开先画上次的列表（秒开），再打接口覆盖；接口失败时不把「有缓存」误判成「没有服务」。

function readPortsCache() {
  const c = readLS(PORTS_KEY, null);
  if (!c || !Array.isArray(c.ports)) return null;
  return { ports: c.ports, at: Number(c.at) || 0 };
}

function writePortsCache(ports) {
  writeLS(PORTS_KEY, { at: Date.now(), ports: (ports || []).slice(0, 20) });
}

function readRecent() {
  const list = readLS(RECENT_KEY, []);
  if (!Array.isArray(list)) return [];
  return list
    .filter((x) => x && portOk(Number(x.port)))
    .slice(0, MAX_RECENT)
    .map((x) => ({ port: Number(x.port), at: Number(x.at) || 0 }));
}

function writeRecent(list) {
  writeLS(RECENT_KEY, list.slice(0, MAX_RECENT));
}

function rememberRecent(port) {
  const list = readRecent().filter((x) => x.port !== port);
  list.unshift({ port, at: Date.now() });
  writeRecent(list);
}

function dropRecent(port) {
  writeRecent(readRecent().filter((x) => x.port !== port));
}

function fmtAgo(at) {
  if (!at) return '';
  const diff = Date.now() - at;
  if (diff < 0) return '刚刚';
  if (diff < 45000) return '刚刚';
  if (diff < 3600000) return Math.max(1, Math.round(diff / 60000)) + ' 分钟前';
  const d = new Date(at);
  const hh = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (at >= today) return Math.round(diff / 3600000) + ' 小时前';
  if (at >= today - 86400000) return '昨天 ' + hh;
  const days = Math.ceil((today - at) / 86400000);
  if (days <= 6) return days + ' 天前';
  return (d.getMonth() + 1) + ' 月 ' + d.getDate() + ' 日';
}

// ---------------------------------------------------------------- history / URL
// 进预览压一条占位：系统返回（popstate）先关预览，而不是退出 App。
// 自动 reload 的恢复 URL 只带 ?preview=<port>，不带 ?session=（reload 本来就会丢会话上下文）。

function previewUrl(port) {
  try {
    const u = new URL(location.href);
    u.searchParams.delete('session');
    u.searchParams.set('preview', String(port));
    u.hash = '';
    return u.pathname + (u.search || '');
  } catch {
    return '?preview=' + port;
  }
}

function stripPreviewParam() {
  try {
    const u = new URL(location.href);
    if (!u.searchParams.has('preview')) return;
    u.searchParams.delete('preview');
    history.replaceState(history.state, '', u.pathname + (u.search || '') + u.hash);
  } catch {}
}

function pushHistory() {
  if (historyPushed) return;
  try {
    history.pushState({ dshPreview: 1 }, '', location.href);
    historyPushed = true;
  } catch {}
}

// 启动时读 ?preview=<port>（自动 reload 的恢复入口）；读到就清参数，交给 openPortPreview。
// 与 ?session= 的关系：preview 优先——reload 会丢会话上下文，所以顺手把 session 参数也清掉，
// 主 main.js 里 session 分支同时跳过，两者不会互相抢跳转。
function consumePreviewResume() {
  let port = 0;
  try {
    const raw = new URLSearchParams(location.search).get('preview');
    port = raw ? Number(raw) : 0;
  } catch {
    port = 0;
  }
  if (!portOk(port)) {
    if (port) stripPreviewParam();
    return 0;
  }
  try {
    const u = new URL(location.href);
    u.searchParams.delete('preview');
    u.searchParams.delete('session');
    history.replaceState(history.state, '', u.pathname + (u.search || '') + u.hash);
  } catch {}
  return port;
}

// ---------------------------------------------------------------- 拆卸
// 关预览 / 离开预览必须做：iframe 置 about:blank（停掉页面里的音频与定时器）+ 移节点 + 解监听。

function unbindFrameDoc() {
  if (!frameDoc) return;
  try {
    frameDoc.removeEventListener('click', onFrameClick, true);
    frameDoc.removeEventListener('submit', onFrameSubmit, true);
    frameDoc.removeEventListener('error', onFrameError, true);
    if (frameDoc.defaultView) frameDoc.defaultView.removeEventListener('error', onFrameError, true);
  } catch {}
  frameDoc = null;
}

function teardownFrame() {
  clearInterval(frameProbe);
  clearTimeout(frameLoadTimer);
  clearTimeout(frameToastTimer);
  clearTimeout(gestTimer);
  frameProbe = 0;
  frameLoadTimer = 0;
  frameToastTimer = 0;
  gestTimer = 0;
  unbindFrameDoc();
  if (frameEl) {
    try { frameEl.src = 'about:blank'; } catch {}
    try { frameEl.remove(); } catch {}
  }
  frameEl = null;
  frameUi = null;
  if (loadAbort) {
    try { loadAbort.abort(); } catch {}
    loadAbort = null;
  }
}

// main.js 的 render() 在离开预览时调用：async 流程全部作废、iframe 拆掉、resume 标记清掉。
function disposePreview() {
  const had = !!state.preview || historyPushed || !!frameEl;
  prepRun++;
  teardownFrame();
  document.querySelectorAll('.pv-leave').forEach((n) => n.remove());
  if (!had) return;
  historyPushed = false;
  stripPreviewParam();
  clearAutoReloaded();
}

function finishClose() {
  prepRun++;
  teardownFrame();
  document.querySelectorAll('.pv-leave').forEach((n) => n.remove());
  state.preview = null;
  state.view = 'list';
  clearAutoReloaded();
  stripPreviewParam();
  render();
}

function closePreview() {
  if (state.view !== 'preview') return;
  prepRun++;
  teardownFrame();
  if (historyPushed) {
    historyPushed = false;
    try { history.back(); } catch { finishClose(); return; }
    // popstate 没来（某些 WebView）也要收尾，别停在黑屏
    setTimeout(() => { if (state.view === 'preview') finishClose(); }, 400);
    return;
  }
  finishClose();
}

if (typeof window !== 'undefined') {
  window.addEventListener('popstate', () => {
    if (state.view !== 'preview') return;
    historyPushed = false;
    finishClose();
  });
}

// ---------------------------------------------------------------- 入口 / 启动
function freshState(port) {
  return {
    view: 'ports',
    port: port || 0,
    ports: null,          // [{port,pid,process,ok,title?}]；null = 还没结果（区分空数组）
    scannedAt: 0,
    scanning: false,      // 正在扫（已缓存的列表照画）
    refreshing: false,
    enumError: '',
    manualOpen: false,
    manualPort: '',
    focusManual: false,
    prepStep: 1,
    prepText: '检查 Service Worker',
    ticket: '',
    writable: false,       // 当前票是否可写（由宿主 ticket 响应决定）
    loadingPort: 0,
    frameSrc: '',
    frameLoaded: false,
    loadCount: 0,
    ticketRetried: false,
    diag: [],             // 最多 3 条失败资源
    warnOn: false,
    diagDismissed: false,
    gestShown: false,
    error: null,          // {kind,badge,title,why,foot,retry,alt}
  };
}

function openPortPreview(port) {
  const want = Number(port) || 0;
  prepRun++;
  teardownFrame();
  state.preview = freshState(portOk(want) ? want : 0);
  state.view = 'preview';
  pushHistory();
  render();
  if (portOk(want)) prepare(want);
  else loadPorts(false);
}

// ---------------------------------------------------------------- ① 端口页：拉列表（缓存先画）
async function loadPorts(force) {
  const p = pv();
  if (!p) return;
  const cached = readPortsCache();
  if (cached && !p.ports) {
    p.ports = cached.ports;
    p.scannedAt = cached.at;
    p.refreshing = true;
  }
  p.scanning = true;
  p.enumError = '';
  if (p.view === 'ports') render();

  let data = null;
  let err = null;
  try {
    data = await api('/api/mobile/v1/preview/ports' + (force ? '?refresh=1' : ''), { logoutOn401:false });
  } catch (e) {
    err = e;
  }
  // 期间用户可能已点端口 / 退出预览：晚到的响应一律丢掉
  if (!isLive() || pv() !== p || p.view !== 'ports') return;

  p.scanning = false;
  p.refreshing = false;
  if (err) {
    p.enumError = err.status === 401 || err.status === 404
      ? `端口预览插件可能未生效（HTTP ${err.status}）。请确认插件已启用并重启桌面端。`
      : err.message || '读取端口列表失败';
  } else if (data && data.enumError) {
    // enumError 有值 = 枚举失败，不是「电脑上没有服务」：保留已缓存的列表，绝不画空态
    p.enumError = String(data.enumError);
    if (Array.isArray(data.ports) && data.ports.length) p.ports = data.ports;
  } else {
    p.ports = Array.isArray(data && data.ports) ? data.ports : [];
    p.scannedAt = Number(data && data.scannedAt) || Date.now();
    p.enumError = '';
    writePortsCache(p.ports);
  }
  render();
}

// 端口页的行：真实 .srow，标题是「端口 · 进程名」（等宽），副标是页面标题
// 降噪：临时端口段（≥49152）与 IDE/浏览器/agent 的内部服务默认不显示——它们几乎不可能是
// 你要预览的网页，混在列表里只会把真正想点的那个挤下去。底部给一行「显示」可以展开。
const NOISE_PROCESS = /agent-browser|language_server|antigravity|msedge|firefox|chrome/i;
const EPHEMERAL_MIN = 49152;

function isNoisePort(item) {
  const port = Number(item.port);
  if (port >= EPHEMERAL_MIN) return true;
  const proc = String(item.process || '');
  return Boolean(proc) && NOISE_PROCESS.test(proc);
}

function portRows(ports, showNoise) {
  const list = (ports || []).filter((x) => x && x.ok !== false && portOk(Number(x.port)));
  const rows = [];
  let hidden = 0;
  for (const item of list) {
    if (!showNoise && isNoisePort(item)) { hidden += 1; continue; }
    rows.push(item);
  }
  return { rows: rows.slice(0, MAX_ROWS), hidden, total: list.length };
}

function portLabel(item) {
  const proc = String(item.process || '').trim();
  return proc ? item.port + ' · ' + proc : String(item.port);
}

function portsPage(p) {
  const page = el('div', { class:'pv' });
  const hero = el('div', { class:'hero hero-back' },
    el('button', { class:'ico', type:'button', 'aria-label':'返回', html:BACK, onclick: closePreview }),
    el('div', { class:'hero-main' },
      el('h1', { text:'端口预览' }),
      el('div', { class:'sub2', text:'电脑上的 127.0.0.1 · 默认只读，可按端口开启交互' })));
  const body = el('div', { class:'pvbody' });
  const { rows, hidden, total } = portRows(p.ports, Boolean(p.showNoise));
  const hasList = rows.length > 0;
  const recents = readRecent();

  // 列表头：有结果才算「N 个 · 刚刚扫到」；扫描/失败各自有独立标识
  if (hasList || (p.scanning && !p.enumError)) {
    let right = '';
    if (p.scanning) right = p.ports ? '正在刷新…' : '扫描中';
    else if (p.enumError) right = '读取失败';
    else {
      const ago = fmtAgo(p.scannedAt);
      right = rows.length + ' 个 · ' + (ago === '刚刚' ? '刚刚扫到' : ago);
    }
    body.append(el('div', { class:'pvlisth' },
      el('b', { text:'检测到的服务' }),
      el('span', { text: right })));
  }

  // 扫描中：骨架 3 行 + 「正在查找…」；兜底入口此刻就可点
  if (p.scanning) {
    body.append(el('div', { class:'pvscan' },
      el('span', { class:'d' }),
      el('span', { text: p.ports ? '正在刷新电脑上的服务…' : '正在查找电脑上的服务…' })));
    if (!hasList) {
      const sk = el('div', { class:'pvsk' });
      for (let i = 0; i < 3; i++) {
        sk.append(el('div', { class:'r' },
          el('span', { class:'b p' }),
          el('span', { class:'b t' })));
      }
      body.append(sk);
    }
  }

  // 枚举失败：灰字 + 重试，绝不显示「没有服务」；有缓存就照旧列出来
  if (p.enumError) {
    const reason = String(p.enumError).trim();
    const msg = el('span', {},
      el('b', { text:'读取端口列表失败。' }));
    if (reason) msg.append(el('div', { class:'pvwhy', text: reason.slice(0, 140) }));
    body.append(el('div', { class:'pvenum' },
      el('span', { class:'w', text:'!' }),
      msg));
    if (hasList) {
      body.append(el('div', { class:'pvlisth' },
        el('b', { text:'上次的结果' }),
        el('span', { text: rows.length + ' 个 · ' + fmtAgo(p.scannedAt) })));
    }
  }

  // 有结果
  if (hasList) {
    const card = el('div', { class:'groupcard' });
    for (const it of rows) {
      card.append(el('button', { class:'srow pvsrow', type:'button', onclick: () => prepare(Number(it.port)) },
        el('div', { class:'st' },
          el('b', { class:'mono', text: portLabel(it) }),
          it.title ? el('span', { text: String(it.title) }) : null),
        el('span', { class:'schev', 'aria-hidden':'true', html:CHEV })));
    }
    body.append(card);
  }

  // 降噪提示：默认藏起来的内部服务，给一行能展开的入口（别让人以为列表不全）
  if (!p.scanning && !p.enumError && total > 0 && (hidden > 0 || p.showNoise)) {
    body.append(el('button', { class:'pvnoise', type:'button', onclick: () => { p.showNoise = !p.showNoise; render(); } },
      el('span', { text: p.showNoise
        ? '隐藏 IDE / 浏览器 / 临时端口的内部服务'
        : '已隐藏 ' + hidden + ' 个内部服务（IDE / 浏览器 / 临时端口）' })));
  }

  // 没结果（扫描结束、枚举成功、确实没有服务）：整块空态 + 能照抄的命令
  if (!p.scanning && !p.enumError && p.ports && !hasList) {
    const onlyNoise = hidden > 0;
    body.append(el('div', { class:'pvzero' },
      el('div', { class:'pic', html:
        '<svg viewBox="0 0 24 24"><rect x="3" y="4.5" width="18" height="15" rx="2.5"/>'
        + '<path d="M7 9.5l2.4 2.4L7 14.3M12 14.8h4.5"/></svg>' }),
      el('h3', { text: onlyNoise ? '没找到可预览的网页' : '电脑上还没有服务在跑' }),
      el('p', { text: onlyNoise
        ? '只找到 IDE / 浏览器这类内部服务，先把它们藏起来了'
        : '在电脑上起一个静态服务，这里就会自动出现' }),
      onlyNoise ? null : el('code', { text:'python -m http.server 8000' }),
      el('button', { class: onlyNoise ? 'btn' : 'btn primary', type:'button', text:'手动输入端口', onclick: openManual })));
  }

  // 底部折叠区：手动兜底（扫描中也能点）
  if (p.manualOpen) body.append(manualCard(p, recents));
  else body.append(moreCard(p, recents));

  body.append(el('div', { class:'pvsafe', html:
    '只访问本机 <b>127.0.0.1</b> · 默认<b>只读</b>，可按端口开启交互 · 写操作 10 分钟内有效' }));
  page.append(hero, body);
  return page;
}

function moreCard(p, recents) {
  const card = el('div', { class:'pvmore' });
  // 枚举失败时给一条重试；手动入口始终在
  if (p.enumError) {
    card.append(el('button', { class:'mr', type:'button', onclick: () => loadPorts(true) },
      el('span', { class:'g', html:REFRESH }),
      el('span', { class:'t', text:'重试' }),
      el('span', { class:'chev', text:'›' })));
  }
  card.append(el('button', { class:'mr', type:'button', onclick: openManual },
    el('span', { class:'g', html:KEYBOARD }),
    el('span', { class:'t' }, '找不到？', el('b', { text:'手动输入端口' })),
    el('span', { class:'chev', text:'›' })));
  if (recents.length) {
    card.append(el('button', { class:'mr', type:'button', onclick: openManual },
      el('span', { class:'g', html:KEYBOARD }),
      el('span', { class:'t', text:'最近用过' }),
      el('span', { class:'sv', text: recents.length + ' 个' }),
      el('span', { class:'chev', text:'›' })));
  }
  return card;
}

function openManual() {
  const p = pv();
  if (!p) return;
  p.manualOpen = true;
  // 默认取最近一次用过的端口（设计稿：127.0.0.1 + 4 位数字，默认取最近一次）
  if (!p.manualPort) {
    const recents = readRecent();
    if (recents.length) p.manualPort = String(recents[0].port);
  }
  render();
}

// 手动兜底：数字键盘 + 127.0.0.1 灰前缀 + 常用 chips + 最近用过（可删）
function manualCard(p, recents) {
  const card = el('div', { class:'pvcard' },
    el('div', { class:'lab', text:'端口' }),
    el('div', { class:'pvline' },
      el('span', { class:'host', text:'127.0.0.1' }),
      el('span', { class:'colon', text:':' })));
  const inp = el('input', {
    class:'pvnum', type:'text', inputmode:'numeric', maxlength:'5',
    autocomplete:'off', spellcheck:'false', placeholder:'8000',
    'aria-label':'端口号', value: p.manualPort || '',
  });
  card.querySelector('.pvline').append(inp);
  card.append(el('div', { class:'hint' },
    el('span', { class:'pvkbd', text:'123' }),
    el('span', { text:' 数字键盘 · 1024–65535 · 默认取最近一次' })));

  // 常用端口
  card.append(el('div', { class:'pvslabel' }, el('span', { text:'常用' })));
  const chips = el('div', { class:'pvchips' });
  const syncChips = () => {
    const cur = Number(inp.value);
    chips.querySelectorAll('.pvchip').forEach((c) => {
      c.classList.toggle('on', Number(c.textContent) === cur);
    });
  };
  for (const n of COMMON_PORTS) {
    chips.append(el('button', {
      class: 'pvchip' + (Number(p.manualPort) === n ? ' on' : ''),
      type: 'button', text: String(n),
      onclick: () => { inp.value = String(n); syncOpen(); inp.focus({ preventScroll:true }); },
    }));
  }
  card.append(chips);

  // 最近用过
  if (recents.length) {
    card.append(el('div', { class:'pvslabel' },
      el('span', { text:'最近用过' }),
      el('span', { class:'pvcount', text: recents.length + '/' + MAX_RECENT })));
    const rec = el('div', { class:'pvrec' });
    for (const r of recents) {
      const row = el('div', { class:'r' },
        el('span', { class:'n', text: String(r.port) }),
        el('span', { class:'w', text: fmtAgo(r.at) }),
        el('button', { class:'x', type:'button', 'aria-label':'删除这条记录', text:'✕',
          onclick: (e) => {
            e.stopPropagation();
            dropRecent(r.port);
            render();
          } }));
      row.addEventListener('click', () => {
        inp.value = String(r.port);
        syncOpen();
        inp.focus({ preventScroll:true });
      });
      rec.append(row);
    }
    card.append(rec);
  }

  // 打开
  const openBtn = el('button', { class:'btn primary', type:'button', text:'打开' });
  card.append(el('div', { class:'pvacts pvopenact' }, openBtn));

  function doOpen() {
    const n = Number(String(inp.value || '').replace(/\D/g, ''));
    if (!portOk(n)) { toast('端口号不对'); inp.focus({ preventScroll:true }); return; }
    prepare(n);
  }
  function syncOpen() {
    const clean = String(inp.value || '').replace(/\D/g, '').slice(0, 5);
    if (clean !== inp.value) inp.value = clean;
    p.manualPort = clean;
    const n = Number(clean);
    const ok = portOk(n);
    openBtn.disabled = !ok;
    openBtn.textContent = ok ? '打开 ' + n : '打开';
    syncChips();
  }
  inp.addEventListener('input', syncOpen);
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); doOpen(); }
  });
  openBtn.addEventListener('click', doOpen);
  syncOpen();

  // 收起
  card.append(el('div', { class:'pvmore pvcollapse' },
    el('button', { class:'mr', type:'button', onclick: () => { p.manualOpen = false; render(); } },
      el('span', { class:'t', text:'收起手动输入' }),
      el('span', { class:'chev', text:'⌃' }))));
  return card;
}

// ---------------------------------------------------------------- ② 准备：SW 闸
// 三道顺序：ready ≤1.5s → controller 必须有 → 没有就自动 reload *一次*（sessionStorage 防循环）。
// reload 回来仍没有 controller 才落「这个浏览器开不了预览」；这段文案与端口失败页分开写。
async function prepare(port) {
  const p = pv();
  if (!p) return;
  const run = ++prepRun;
  teardownFrame();
  p.port = port;
  p.view = 'prep';
  p.error = null;
  p.prepStep = 1;
  p.prepText = '检查 Service Worker';
  p.ticket = '';
  p.writable = false;
  p.frameSrc = '';
  p.frameLoaded = false;
  p.loadCount = 0;
  p.ticketRetried = false;
  p.diag = [];
  p.warnOn = false;
  p.diagDismissed = false;
  render();

  const deadline = Date.now() + PREP_DEADLINE_MS;
  if (!('serviceWorker' in navigator) || !navigator.serviceWorker) { failSw(port); return; }

  // ① serviceWorker.ready：注册/激活通常一瞬间；超时就不等了，直接看 controller
  try {
    await Promise.race([navigator.serviceWorker.ready, sleep(READY_TIMEOUT_MS).then(() => null)]);
  } catch {}
  if (!runOk(run)) return;

  // ② 只有 controller 完全为空才触发自动 reload（「有 controller 但某次请求失败」不算未接管）
  let controller = navigator.serviceWorker.controller;
  if (!controller) {
    p.prepStep = 2;
    p.prepText = '等 Service Worker 接管';
    render();
    controller = await waitController(Math.min(CONTROLLER_WAIT_MS, Math.max(0, deadline - Date.now())), run);
    if (!runOk(run)) return;
  }

  if (!controller) {
    if (!autoReloaded()) {
      // 第一道闸：整个 session 只自动 reload 一次；URL 带 ?preview=<port>，启动时直接重进准备流程
      markAutoReloaded();
      try { history.replaceState(history.state, '', previewUrl(port)); } catch { try { location.search = '?preview=' + port; } catch {} }
      location.reload();
      return;
    }
    // 第二道闸已用过：等满预算还不行才落独立兜底页，不再 reload
    const left = deadline - Date.now();
    if (left > 0) await sleep(left);
    if (!runOk(run)) return;
    failSw(port);
    return;
  }

  clearAutoReloaded();

  // ③ 先把 {instanceId, token} 推给 SW（iframe 发不出自定义头，中转只认实例头），再发券
  p.prepStep = 2;
  p.prepText = '给预览补齐凭据';
  render();
  await publishCredentials();
  if (!runOk(run)) return;

  p.prepStep = 3;
  p.prepText = '换取预览入口';
  render();
  await loadTicketFlow(port, run, false, false);
}

function waitController(ms, run) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ctrl) => {
      if (done) return;
      done = true;
      cleanup();
      resolve(ctrl);
    };
    const onChange = () => {
      let ctrl = null;
      try { ctrl = navigator.serviceWorker.controller; } catch {}
      if (ctrl) finish(ctrl);
    };
    const timer = setTimeout(() => finish(navigator.serviceWorker.controller || null), Math.max(0, ms));
    function cleanup() {
      clearTimeout(timer);
      try { navigator.serviceWorker.removeEventListener('controllerchange', onChange); } catch {}
    }
    try { navigator.serviceWorker.addEventListener('controllerchange', onChange); } catch {}
    if (navigator.serviceWorker.controller) finish(navigator.serviceWorker.controller);
    else if (run !== prepRun) finish(null);
  });
}

// 页面 → SW 的凭据协议（sw.js 里的 preview-credentials）。等回执再发券，别让首帧裸奔丢头。
function publishCredentials() {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      cleanup();
      resolve(!!ok);
    };
    const onMsg = (e) => {
      const d = e.data || {};
      if (d.type === 'preview-credentials-ack') finish(d.ok !== false);
    };
    const timer = setTimeout(() => finish(false), 1200);
    function cleanup() {
      clearTimeout(timer);
      try { navigator.serviceWorker.removeEventListener('message', onMsg); } catch {}
    }
    try {
      navigator.serviceWorker.addEventListener('message', onMsg);
      if (!navigator.serviceWorker.controller) { finish(false); return; }
      navigator.serviceWorker.controller.postMessage({
        type: 'preview-credentials',
        instanceId: state.instanceId || '',
        token: state.token || '',
      });
    } catch {
      finish(false);
    }
  });
}

// ---------------------------------------------------------------- ③ 发券 + 首帧预检 + 挂 iframe
async function loadTicketFlow(port, run, retried, quiet, notice) {
  const p = pv();
  if (!p || !runOk(run)) return;
  if (!quiet) {
    p.view = 'loading';
    p.loadingPort = port;
    p.frameLoaded = false;
    p.error = null;
    render();
  }

  // 发券（用现有 api()：自带 authorization + x-dsh-instance）；按端口记忆决定是否要可写票。
  let ticket = '';
  let writable = false;
  try {
    const d = await api(TICKET_PATH, { method:'POST', body: ticketBody(port) });
    ticket = d && d.ticket ? String(d.ticket) : '';
    writable = !!(d && d.writable);
    if (!ticket) throw new Error('宿主没有返回 ticket');
  } catch (e) {
    if (!runOk(run)) return;
    if (e && e.status === 403) failKind('blocked', port);
    else failTicketError(e, port);
    return;
  }
  if (!runOk(run)) return;
  p.ticket = ticket;
  p.writable = writable;
  // 走 SW scope 内的相对前缀（生产/预览环境都能被 SW 接管；见 previewFrameSrc 的注释）
  const src = previewFrameSrc(ticket);

  // 首帧预检：同源 fetch（也走 SW），只为拿状态码 / x-preview-error 决定落哪个失败页。
  // iframe 自己还会再拉一次（含子资源），所以这里拿到结果就把 body 取消，别白下整页。
  let res = null;
  let err = null;
  loadAbort = new AbortController();
  const ctl = loadAbort;
  const timer = setTimeout(() => { try { ctl.abort(); } catch {} }, FIRST_FRAME_MS);
  try {
    res = await fetch(src, { cache:'no-store', signal: ctl.signal });
  } catch (e) {
    err = e;
  }
  clearTimeout(timer);
  if (loadAbort === ctl) loadAbort = null;
  if (!runOk(run)) return;

  if (err) {
    if (err.name === 'AbortError') failKind('timeout', port);
    else failKind('network', port, err.message || '请求没有发出去');
    return;
  }

  const code = String(res.headers.get('x-preview-error') || '').trim();
  const status = res.status;

  // SW 没拿到实例号时会给响应打标：请求其实没到宿主，不能当正常页面
  if (res.headers.get('x-preview-no-instance') === '1') {
    try { if (res.body) res.body.cancel(); } catch {}
    failKind('noinstance', port);
    return;
  }

  // SW 没接管 __preview/ 前缀时，请求会落到静态服务器/中转，回一个纯文本 404「not found」。
  // 这不是「端口没监听」，也不是目标页的 404，必须单独给「请求没到宿主」的文案。
  if (status === 404) {
    try {
      const ct = String(res.headers.get('content-type') || '');
      if (/html/i.test(ct)) {
        try { if (res.body) res.body.cancel(); } catch {}
      } else {
        const bodyText = (await res.text()).trim();
        if (/^not found$/i.test(bodyText)) {
          failKind('noinstance', port);
          return;
        }
      }
    } catch {}
  } else {
    try { if (res.body) res.body.cancel(); } catch {}
  }

  // 401 / 票类错误：首帧静默重发一次券，第二次才落失败页
  if (status === 401 || /ticket|unknown/.test(code)) {
    if (!retried) { await loadTicketFlow(port, run, true, true, notice); return; }
    failKind('ticket', port, code);
    return;
  }
  if (status === 403 || code === 'port-blocked' || code === 'permission-denied') {
    failKind('blocked', port, code);
    return;
  }
  if (code === 'upstream-refused') { failKind('refused', port, code); return; }
  if (code === 'upstream-timeout') { failKind('timeout', port, code); return; }
  if (status >= 400 || code) {
    failKind('upstream', port, status >= 400 ? String(status) : code);
    return;
  }

  // 成功：挂 iframe（不要 sandbox：同源才能读 DOM 做外链拦截）
  p.view = 'ready';
  p.frameSrc = src;
  p.frameLoaded = false;
  p.loadCount = 0;
  p.diag = [];
  p.warnOn = false;
  p.diagDismissed = false;
  render();
  if (notice) toast(notice);
}

function failTicketError(e, port) {
  if (!e) { failKind('network', port, '请求失败'); return; }
  if (e.status === 401) return;   // api() 已经清凭据并回到配对页，这里不再画失败页
  const code = String(e.code || '');
  if (e.status === 403 || code === 'port-blocked' || code === 'permission-denied' || code === 'port-below-minimum') {
    failKind('blocked', port, code);
    return;
  }
  failKind('network', port, e.message || '请求失败');
}

// ---------------------------------------------------------------- 失败页：同一容器，四种端口失败 + 票 + 网络 + SW 兜底
function buildError(kind, port, extra) {
  const host = port ? '127.0.0.1:' + port : '127.0.0.1';
  switch (kind) {
    case 'blocked':
      return {
        kind, badge:'✕', title:'这个端口不能预览',
        why: host + ' 被预览黑名单拦下了\n403 · ' + (extra || 'port-blocked'),
        foot: '数据库、系统服务和 DSH 自己的端口都是硬边界，换一个 dev 端口试试',
        retry: false, alt: true,
      };
    case 'timeout':
      return {
        kind, badge:'✕', title:'首帧超时',
        why: host + ' 连上了但没有回 HTTP\n504 · 8 秒超时',
        foot: '电脑上的 dev server 可能卡住了，等它缓过来再重试',
        retry: true, alt: true,
      };
    case 'upstream':
      return {
        kind, badge:'✕', title:'目标页报错了',
        why: host + ' 自己返回了 ' + (extra || '错误状态') + '\n不是预览代理的问题',
        foot: '目标页自己的错误页，修好再重试',
        retry: true, alt: true,
      };
    case 'ticket':
      return {
        kind, badge:'✕', title:'入场券过期了',
        why: '预览入口只有 60 秒有效\n旧入场券已作废',
        foot: '点重试会重新发一张票，页面内容不会丢',
        retry: true, alt: true,
      };
    case 'network':
      return {
        kind, badge:'✕', title:'连不上电脑',
        why: String(extra || '请求没有发出去').slice(0, 140),
        foot: '确认手机和电脑还在一起、DSH 还在跑',
        retry: true, alt: true,
      };
    case 'noinstance':
      return {
        kind, badge:'✕', title:'请求没到宿主',
        why: '预览环境的 Service Worker 没接管到这个地址\n实例号缺失，中转直接回了 not found',
        foot: '点重试会重新准备一次（重发实例号）；一直这样说明这个预览环境的 SW 还是旧的',
        retry: true, alt: false,
      };
    case 'sw':
      return {
        kind, badge:'!', title:'这个浏览器开不了预览',
        why: 'Service Worker 没有接管这个页面。\n无痕模式、禁用了网站数据、或浏览器太老都会这样。',
        foot: '换普通窗口打开，或把 App 添加到主屏幕后再试',
        retry: true, alt: false,
      };
    case 'refused':
    default:
      return {
        kind: 'refused', badge:'✕', title:'这个端口没有服务',
        why: host + ' 和 [::1]:' + (port || '') + ' 都连不上\nECONNREFUSED · 502',
        foot: '回到电脑上确认服务还在跑\n比如 python -m http.server ' + (port || ''),
        retry: true, alt: true,
      };
  }
}

function failKind(kind, port, extra) {
  const p = pv();
  if (!p) return;
  prepRun++;
  teardownFrame();
  p.port = port || p.port;
  p.view = 'fail';
  p.loadingPort = 0;
  p.error = buildError(kind, p.port, extra);
  render();
}

function failSw(port) {
  const p = pv();
  if (!p) return;
  prepRun++;
  teardownFrame();
  p.port = port || p.port;
  p.view = 'fail';
  p.loadingPort = 0;
  p.error = buildError('sw', p.port);
  render();
}

function retryFromFail() {
  const p = pv();
  if (!p || !p.error) return;
  if (!p.error.retry) return;
  if (p.error.kind === 'sw' || p.error.kind === 'noinstance'
      || !navigator.serviceWorker || !navigator.serviceWorker.controller) {
    prepare(p.port || 0);
    return;
  }
  const run = ++prepRun;
  loadTicketFlow(p.port, run, false, false);
}

// 失败页「换个端口」：回端口页并展开手动输入（列表还在就直接点）
function backToPorts() {
  const p = pv();
  if (!p) return;
  prepRun++;
  teardownFrame();
  p.view = 'ports';
  p.error = null;
  p.ticket = '';
  p.writable = false;
  p.frameSrc = '';
  p.loadingPort = 0;
  if (!p.ports) p.manualOpen = true;
  p.focusManual = !!p.manualOpen;
  render();
  if (!p.ports && !p.scanning) loadPorts(false);
}

// ---------------------------------------------------------------- 页面渲染入口
function renderPreview(wrap) {
  const p = pv();
  if (!p) {
    state.view = 'list';
    render();
    return;
  }
  teardownFrame();
  const page = el('div', { class:'pv' });
  if (p.view === 'prep') page.append(prepPage(p));
  else if (p.view === 'loading') page.append(loadingPage(p));
  else if (p.view === 'ready') page.append(readyPage(p));
  else if (p.view === 'fail') page.append(failPage(p));
  else page.append(portsPage(p));
  wrap.append(page);

  if (p.view === 'ports' && p.focusManual) {
    p.focusManual = false;
    setTimeout(() => {
      if (!isLive()) return;
      const n = document.querySelector('.pvnum');
      if (n) { try { n.focus({ preventScroll:true }); } catch {} }
    }, 40);
  }
}

function prepPage(p) {
  const steps = el('div', { class:'pvsteps' });
  for (let i = 1; i <= 3; i++) steps.append(el('i', { class: i <= p.prepStep ? 'on' : '' }));
  steps.append(el('span', { text: p.prepStep + '/3 · ' + (p.prepText || '检查 Service Worker') }));
  return el('div', { class:'pv' },
    el('div', { class:'pvprep' },
      el('div', { class:'pvspin' }),
      el('h3', { text:'正在准备预览…' }),
      el('p', { html:'正在确认 Service Worker 已接管<br>通常不到 1 秒，不用点任何东西' }),
      steps));
}

function loadingPage(p) {
  const port = p.loadingPort || p.port;
  return el('div', { class:'pv' },
    el('div', { class:'pvloading' },
      el('div', { class:'pvbar' }, el('i', { class:'a' }), el('i', { class:'b' })),
      el('div', { class:'pvhead' },
        el('span', { class:'d' }),
        el('span', { class:'t', html:'正在打开 <b>127.0.0.1:' + port + '</b>' }),
        el('button', { class:'pvstop', type:'button', text:'停止', onclick: stopLoading })),
      el('div', { class:'pvblank' },
        el('div', { class:'pvwait' },
          el('b', { text:'等首帧' }),
          el('span', { html:'SW 正在给请求补实例头<br>这一跳比普通页面慢半拍' })))));
}

function stopLoading() {
  const p = pv();
  if (!p) return;
  prepRun++;
  teardownFrame();
  p.view = 'ports';
  p.loadingPort = 0;
  render();
}

function failPage(p) {
  const e = p.error || buildError('network', p.port, '');
  const swFail = e.kind === 'sw';
  const host = p.port ? '127.0.0.1:' + p.port : '端口预览';
  const hero = el('div', { class:'hero hero-back' },
    el('button', { class:'ico', type:'button', 'aria-label':'返回', html:BACK,
      onclick: () => (swFail ? closePreview() : backToPorts()) }),
    el('div', { class:'hero-main' },
      el('h1', { text: swFail ? '端口预览' : host }),
      el('div', { class:'sub2', text: swFail ? '无法准备预览' : '预览未打开' })));
  const retryBtn = el('button', {
    class: 'btn' + (e.retry ? ' primary' : ''),
    type: 'button', text: '重试',
    onclick: retryFromFail,
  });
  if (!e.retry) retryBtn.disabled = true;
  const acts = el('div', { class:'pvacts' }, retryBtn,
    e.alt ? el('button', {
      class: 'btn' + (!e.retry ? ' primary' : ''),
      type: 'button', text: '换个端口',
      onclick: backToPorts,
    }) : null);
  return el('div', { class:'pv' },
    hero,
    el('div', { class:'pvfail' },
      el('div', { class:'pvbadge', text: e.badge || '✕' }),
      el('h2', { text: e.title }),
      el('p', { class:'why', text: e.why }),
      acts,
      e.foot ? el('p', { class:'foot', text: e.foot }) : null));
}

// ---------------------------------------------------------------- ③ 预览：iframe + 两颗圆钮
function readyPage(p) {
  const stage = el('div', { class:'pvstage' });

  // 资源 404 黄条（这个页面可能有绝对路径或热更新）
  const warnMsg = el('span', {},
    '这个页面可能有', el('b', { text:'绝对路径' }), '或', el('b', { text:'热更新' }),
    '，预览只支持静态页面');
  const warn = el('div', { class:'pvwarn' },
    el('span', { class:'w', text:'⚠' }),
    warnMsg,
    el('button', { class:'x', type:'button', 'aria-label':'关闭提示', text:'✕' }));
  warn.querySelector('.x').addEventListener('click', () => {
    p.warnOn = false;
    p.diagDismissed = true;
    paintDiag(p);
  });

  // 诊断卡：最多 3 条失败请求
  const diag = el('div', { class:'pvdiag' },
    el('div', { class:'dt', text:'没加载成功的请求' }),
    el('div', { class:'dl' }));

  // iframe：同源、inset 0、不要 sandbox（外链拦截要靠读它的 DOM）
  const frameWrap = el('div', { class:'pvframe' });
  const frame = el('iframe', {
    class:'pvf', title:'端口预览', src: p.frameSrc, referrerpolicy:'no-referrer',
  });
  frameEl = frame;
  frame.addEventListener('load', onFrameLoad);
  frameWrap.append(frame);

  // 首帧前的遮罩：细条 + 等首帧（真实进度拿不到，不做假百分比）
  const veil = el('div', { class:'pvveil' },
    el('div', { class:'pvbar' }, el('i', { class:'a' }), el('i', { class:'b' })),
    el('div', { class:'pvwait' },
      el('b', { text:'等首帧' }),
      el('span', { html:'SW 正在给请求补实例头<br>这一跳比普通页面慢半拍' })));

  const ctl = el('div', { class:'pvctl' },
    el('button', {
      class: 'drbtn pvperm' + (p.writable ? ' on' : ''),
      type: 'button',
      'aria-pressed': p.writable ? 'true' : 'false',
      'aria-label': p.writable ? '关闭交互模式' : '开启交互模式',
      title: p.writable ? '当前可交互，点按切回只读' : '当前只读，点按开启交互',
      text: p.writable ? '可交互' : '只读',
      onclick: () => toggleWritable(p),
    }),
    el('button', { class:'knob', type:'button', 'aria-label':'刷新预览', title:'刷新预览', html:REFRESH, onclick: () => reloadFrame() }),
    el('button', { class:'knob bad', type:'button', 'aria-label':'关闭预览', title:'关闭预览', html:CLOSE, onclick: closePreview }));

  // 常驻返回钮（左上角）：子页面里也能退回去。iframe 内有历史就后退一页，
  // 否则退出到端口列表（✕ 才是彻底关闭，两者语义分开）。
  const backCtl = el('div', { class:'pvback' },
    el('button', { class:'knob', type:'button', 'aria-label':'返回上一页', title:'返回上一页', html:BACK, onclick: frameGoBack }));

  const gest = el('div', { class:'pvgest', text:'‹ 从屏幕左缘右滑关闭预览' });

  stage.append(warn, frameWrap, veil, diag, backCtl, ctl, gest, edgeStrip());
  frameUi = { stage, warn, frameWrap, diag, diagList: diag.querySelector('.dl'), veil, gest, ctl, backCtl };

  // 早期就把 listener 挂上：子资源 error 在 load 之前就发生，晚挂会漏
  const probeDeadline = Date.now() + 15000;
  frameProbe = setInterval(() => {
    if (Date.now() >= probeDeadline) {
      clearInterval(frameProbe);
      frameProbe = 0;
      return;
    }
    const doc = safeDoc(frame);
    if (doc && doc !== frameDoc) bindFrameDoc(doc);
  }, 50);

  // iframe 迟迟不 load：只提示（不强行判失败），预检已经确认过首帧可达
  clearTimeout(frameToastTimer);
  frameToastTimer = setTimeout(() => {
    if (!isLive() || !frameEl || (pv() && pv().frameLoaded)) return;
    toast('页面加载较慢，可以点 ✕ 换一个端口');
  }, FRAME_LOAD_MS);

  return el('div', { class:'pv' }, stage);
}

// 左缘 24px 触摸条：iframe 会吞掉页面手势，所以要在它上面盖一条窄带才能接住「右滑关闭」。
function edgeStrip() {
  const edge = el('div', { class:'pvedge', 'aria-hidden':'true' });
  let sx = 0, sy = 0, tracking = false;
  edge.addEventListener('touchstart', (e) => {
    if (!e.touches || e.touches.length !== 1) return;
    const t = e.touches[0];
    if (t.clientX > 32) return;
    sx = t.clientX; sy = t.clientY; tracking = true;
  }, { passive: true });
  edge.addEventListener('touchmove', (e) => {
    if (!tracking) return;
    const t = e.touches && e.touches[0];
    if (!t) return;
    const dx = t.clientX - sx, dy = t.clientY - sy;
    if (Math.abs(dy) > 60 && Math.abs(dy) > Math.abs(dx)) tracking = false;
  }, { passive: true });
  edge.addEventListener('touchend', (e) => {
    if (!tracking) return;
    tracking = false;
    const t = e.changedTouches && e.changedTouches[0];
    if (t && t.clientX - sx > 70) closePreview();
  }, { passive: true });
  edge.addEventListener('touchcancel', () => { tracking = false; }, { passive: true });
  return edge;
}

function safeDoc(frame) {
  try { return frame.contentDocument || null; } catch { return null; }
}

function reloadFrame(notice) {
  const p = pv();
  if (!p || !p.port) return;
  const run = ++prepRun;
  p.ticketRetried = false;
  loadTicketFlow(p.port, run, false, false, notice);
}

// 开启交互：先弹确认，再把该端口记 10 分钟并重新换可写票 / 刷新 iframe。
function askWritable(p) {
  if (!p || !portOk(p.port)) return;
  openSheet([
    { label: '允许交互（10 分钟）', icon: '🔓', run: () => enableWritable(p) },
  ], `允许向本机端口 :${p.port} 提交数据（POST/PUT/PATCH/DELETE）？10 分钟内有效`);
}

function enableWritable(p) {
  if (!p || !isLive() || pv() !== p || !portOk(p.port)) return;
  markWritablePort(p.port);
  reloadFrame('已开启交互，请重新提交');
}

function disableWritable(p) {
  if (!p || !isLive() || pv() !== p || !portOk(p.port)) return;
  clearWritablePort(p.port);
  p.writable = false;
  reloadFrame('已切回只读');
}

// 顶栏「只读 / 可交互」切换：开着点一下直接关，关着点一下先确认。
function toggleWritable(p) {
  if (!p || !portOk(p.port)) return;
  if (p.writable) disableWritable(p);
  else askWritable(p);
}

// 左上角常驻返回：iframe 内有历史就后退一页（子页面 → 上一页），
// 已经是第一页就退回端口列表。彻底关闭仍然只有右上角的 ✕。
function frameGoBack() {
  const doc = safeDoc(frameEl);
  try {
    const win = doc && doc.defaultView;
    if (win && win.history && win.history.length > 1) {
      win.history.back();
      return;
    }
  } catch {
    /* 读不到 history（极端情况）就当没有历史 */
  }
  backToPorts();
}

function showGest(p) {
  if (p.gestShown) return;
  p.gestShown = true;
  if (!frameUi || !frameUi.gest) return;
  requestAnimationFrame(() => {
    if (frameUi && frameUi.gest) frameUi.gest.classList.add('on');
  });
  gestTimer = setTimeout(() => {
    if (frameUi && frameUi.gest) frameUi.gest.classList.remove('on');
  }, GEST_MS);
}

function onFrameLoad() {
  const p = pv();
  if (!p || p.view !== 'ready') return;
  const frame = frameEl;
  if (!frame) return;
  // 初始 about:blank 的那次 load 不算
  try { if (frame.contentWindow && frame.contentWindow.location.href === 'about:blank') return; } catch {}

  clearInterval(frameProbe);
  frameProbe = 0;
  clearTimeout(frameToastTimer);
  frameToastTimer = 0;
  p.frameLoaded = true;
  p.loadCount += 1;
  if (frameUi && frameUi.veil) {
    frameUi.veil.classList.add('off');
    const veil = frameUi.veil;
    frameUi.veil = null;
    setTimeout(() => { try { veil.remove(); } catch {} }, 200);
  }

  const doc = safeDoc(frame);
  if (!doc) { toast('预览页面不在同一来源，无法拦截外链'); return; }
  bindFrameDoc(doc);

  // 首帧预检漏掉的代理错误页（同源可读，靠标题 + <code> 识别）
  const pe = detectProxyError(doc);
  if (pe) {
    if (pe.ticket && !p.ticketRetried && p.loadCount <= 1) {
      p.ticketRetried = true;
      silentReissue(p);
      return;
    }
    failKind(pe.kind, p.port, pe.code);
    return;
  }

  probeResources(doc, p);
  showGest(p);
}

function detectProxyError(doc) {
  try {
    // 兜底：SW 没接管时 iframe 里会是中转/静态服务器的纯文本 404「not found」
    const body = doc.body ? String(doc.body.textContent || '').trim() : '';
    if (/^not found$/i.test(body)) return { kind:'noinstance', code:'not-found' };
    if (String(doc.title || '').trim() !== '端口预览') return null;
    const codeEl = doc.querySelector('main code') || doc.querySelector('code');
    const code = codeEl ? String(codeEl.textContent || '').trim() : '';
    if (!code) return null;
    if (/ticket|unknown/.test(code)) return { ticket:true, kind:'ticket', code };
    if (code === 'upstream-refused') return { kind:'refused', code };
    if (code === 'upstream-timeout') return { kind:'timeout', code };
    if (code === 'port-blocked' || code === 'permission-denied') return { kind:'blocked', code };
    return { kind:'upstream', code };
  } catch {
    return null;
  }
}

// 首帧 401：静默重发一次券并重挂 iframe（不落失败页）
async function silentReissue(p) {
  try {
    const d = await api(TICKET_PATH, { method:'POST', body: ticketBody(p.port) });
    if (!p || !isLive() || !d || !d.ticket) throw new Error('宿主没有返回 ticket');
    p.ticket = String(d.ticket);
    p.writable = !!d.writable;
    p.frameSrc = previewFrameSrc(p.ticket);
    p.frameLoaded = false;
    p.diag = [];
    p.warnOn = false;
    p.diagDismissed = false;
    render();
  } catch (e) {
    if (!isLive()) return;
    failTicketError(e, p.port);
  }
}

// ---------------------------------------------------------------- iframe 内拦截：外链 / 根路径 / 非 GET
function bindFrameDoc(doc) {
  if (!doc || doc === frameDoc) return;
  unbindFrameDoc();
  frameDoc = doc;
  doc.addEventListener('click', onFrameClick, true);
  doc.addEventListener('submit', onFrameSubmit, true);
  doc.addEventListener('error', onFrameError, true);
  try {
    if (doc.defaultView) doc.defaultView.addEventListener('error', onFrameError, true);
  } catch {}
}

function onFrameClick(e) {
  const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
  if (!a) return;
  const raw = String(a.getAttribute('href') || '').trim();
  if (!raw || raw.startsWith('#') || /^(javascript|mailto|tel):/i.test(raw)) return;

  let url = null;
  try { url = new URL(a.href, location.href); } catch { return; }
  const external = url.origin !== location.origin;

  // 根绝对路径 /xxx：会打到 PWA 自己（站点根），拦下来、不弹询问
  if (!external && raw.startsWith('/') && !raw.startsWith('//')) {
    e.preventDefault();
    toast('预览只支持相对路径');
    return;
  }
  if (external || raw.startsWith('//')) {
    e.preventDefault();
    // 协议相对但同源：仍然会打到站点根，按根绝对路径处理
    if (!external) { toast('预览只支持相对路径'); return; }
    askLeave(url.href, url.host);
    return;
  }
  // 同源但不在预览前缀里：同样等于打到站点根
  if (!isPreviewPath(url.pathname)) {
    e.preventDefault();
    toast('预览只支持相对路径');
    return;
  }
  // 新标签页拿不到票：统一改成在 iframe 内打开
  if (a.target && a.target !== '_self') {
    e.preventDefault();
    if (frameEl) { try { frameEl.src = url.href; } catch {} }
  }
}

function onFrameSubmit(e) {
  const form = e.target;
  if (!form || !form.tagName) return;
  const method = String(form.method || 'get').toLowerCase();
  if (method === 'get' || method === 'head') return;
  const p = pv();
  // 当前票已经可写：直接放行，交给 iframe 原生提交（SW / 反代负责补头与转发）。
  if (p && p.writable) return;
  e.preventDefault();
  if (!p) return;
  // 只读态：先确认，确认后换可写票刷新，再让用户重新提交（表单数据拿不回来）。
  askWritable(p);
}

function onFrameError(e) {
  const p = pv();
  if (!p) return;
  const t = e.target;
  if (!t || t.nodeType !== 1) return;
  const tag = String(t.tagName || '').toLowerCase();
  let url = '';
  if (tag === 'script' || tag === 'img' || tag === 'iframe' || tag === 'source' || tag === 'video' || tag === 'audio') {
    url = t.getAttribute('src') || t.currentSrc || '';
  } else if (tag === 'link') {
    url = t.getAttribute('href') || '';
  }
  if (url) addDiag(url, '失败');
}

// 外链询问 sheet（复用 .mask / .sheet / .btn）
function askLeave(href, host) {
  if (document.querySelector('.pv-leave')) return;
  const mask = el('div', { class:'mask pv-leave' });
  const sheet = el('div', { class:'sheet' },
    el('div', { class:'grab' }),
    el('div', { class:'pvleavetitle', text:'要离开预览去 ' + host + ' 吗？' }),
    el('div', { class:'asksub', text:'预览只负责本机页面，外链会用 Safari 打开。' }),
    el('div', { class:'askacts' },
      el('button', { class:'btn', type:'button', text:'留在这里', onclick: () => mask.remove() }),
      el('button', { class:'btn primary', type:'button', text:'在 Safari 打开', onclick: () => {
        mask.remove();
        try { window.open(href, '_blank', 'noopener'); } catch {}
      } })));
  mask.addEventListener('click', (e) => { if (e.target === mask) mask.remove(); });
  mask.append(sheet);
  document.body.append(mask);
}

// ---------------------------------------------------------------- 资源 404 探针
// 去掉预览前缀，只露页面里的路径。两种形状都要认：
//   生产：      /api/mobile/v1/preview/<ticket>/assets/x.png
//   预览环境：  /preview/f13/__preview/<ticket>/assets/x.png（根随部署变）
function stripPreviewPrefix(path) {
  let m = /^\/api\/mobile\/v1\/preview\/[^/]+\/(.*)$/.exec(path);
  if (m) return '/' + m[1];
  m = /(?:^|\/)__preview\/[^/]+\/(.*)$/.exec(path);
  if (m) return '/' + m[1];
  return path;
}

// iframe 里的元素给的是相对地址时要对 iframe 的 baseURI 解析，不能拿父页面 location 解
function resolveResourceUrl(raw) {
  const s = String(raw || '');
  if (!s) return '';
  try {
    const base = frameDoc && frameDoc.baseURI ? frameDoc.baseURI : location.href;
    return new URL(s, base).href;
  } catch {
    return s;
  }
}

function shortenUrl(raw) {
  const s = resolveResourceUrl(raw);
  if (!s || /^data:|^blob:/i.test(s)) return '';
  try {
    const url = new URL(s, location.href);
    let path = stripPreviewPrefix(url.pathname) + (url.search || '');
    return path.length > 64 ? path.slice(0, 61) + '…' : path;
  } catch {
    return s.slice(0, 64);
  }
}

function addDiag(raw, code) {
  const p = pv();
  if (!p || !frameUi) return;
  if (p.diagDismissed) return;
  const url = shortenUrl(raw);
  if (!url) return;
  if (p.diag.some((d) => d.url === url)) return;
  if (p.diag.length >= MAX_DIAG) return;
  p.diag.push({ url, code: code || '失败' });
  p.warnOn = true;
  paintDiag(p);
}

function paintDiag(p) {
  if (!frameUi) return;
  const list = frameUi.diagList;
  if (list) {
    list.replaceChildren();
    for (const d of p.diag) {
      list.append(el('div', { class:'dg' },
        el('span', { class:'u', text:d.url }),
        el('span', { class:'c', text:d.code })));
    }
  }
  const on = !!p.warnOn && !p.diagDismissed;
  if (frameUi.warn) frameUi.warn.classList.toggle('on', on);
  if (frameUi.diag) frameUi.diag.classList.toggle('on', on);
  if (frameUi.stage) frameUi.stage.classList.toggle('warned', on);
}

function probeResources(doc, p) {
  try {
    // 热更新：/@vite/client 一定 404，命中就直接顶黄条
    const scripts = doc.querySelectorAll('script[src]');
    for (const s of scripts) {
      const src = s.getAttribute('src') || '';
      if (/\/@vite\/client/.test(src)) addDiag(src, '404');
    }
    // 图片加载失败：complete 但 naturalWidth 是 0
    const imgs = doc.querySelectorAll('img');
    for (const img of imgs) {
      if (img.complete && img.naturalWidth === 0) {
        addDiag(img.getAttribute('src') || img.currentSrc || '', '失败');
      }
    }
    // 样式表加载失败：失败时 Chrome 也会给一个空 sheet，所以再验一次状态码（只验空表，避免误报）
    const links = doc.querySelectorAll('link[rel~="stylesheet"]');
    for (const l of links) {
      let empty = true;
      try { empty = !l.sheet || (l.sheet.cssRules && l.sheet.cssRules.length === 0); } catch { empty = true; }
      const href = l.getAttribute('href') || '';
      if (!href || !empty) continue;
      verifyResource(doc, href);
    }
  } catch {}
  if (p.diag.length && !p.warnOn) {
    p.warnOn = true;
    paintDiag(p);
  }
}

// 对「疑似加载失败」的同源资源补一次状态码校验（只用于样式表这种 DOM 上看不出成败的）
function verifyResource(doc, raw) {
  let url = null;
  try {
    const base = doc.baseURI || location.href;
    url = new URL(raw, base);
  } catch {
    return;
  }
  if (url.origin !== location.origin) return;
  let win = null;
  try { win = doc.defaultView; } catch {}
  if (!win || typeof win.fetch !== 'function') return;
  win.fetch(url.href, { method:'GET', cache:'no-store' }).then((res) => {
    try { if (res.body) res.body.cancel(); } catch {}
    if (!isLive() || !pv() || pv().view !== 'ready') return;
    if (!res.ok) addDiag(url.href, String(res.status));
  }).catch(() => {});
}

export { consumePreviewResume, disposePreview, openPortPreview, renderPreview };
