import { rememberSession } from '../core/config.js';
import { paint, paintSession, render } from '../core/bus.js';
import { state, ui, uuid } from '../core/state.js';
import { toast } from '../core/toast.js';
import { syncBadge } from '../core/badge.js';

// 终端会话适配层：把 /agents/* 的 pane 数据接进主 PWA 的 Chat 视图。
// 这里只依赖 core（bus/state/toast），不反向依赖 views/session 或 features/terminal，
// 避免 session.js ↔ terminal.js ↔ 本文件形成导入环。

const TERM = {
  gen: 0,
  lastEventSeq: 0,
  streamCtrl: null,     // /agents/dsh/stream 的 AbortController
  streamRetryTimer: null, // 流断线后的重连定时器
  streamRetryCount: 0,    // 连续重连次数（连上并收到事件后清零）
  poll: null,           // 非 DSH：/chat + /snapshot 2s 轮询
  statusPoll: null,     // DSH：/snapshot 2.5s 轮询
  dshBase: [],          // DSH 持久消息（不含流式中的那条）
  live: null,           // DSH 本轮流式消息 { text, tools }
  localSent: [],        // 非 DSH 已发出但还没进 transcript 的消息
  target: '',           // /agents/prompt 需要的 agent name
  refresh: null,        // 手动刷新当前会话
  lastSendAt: 0,
  prevStatus: '',       // 上一次状态（只用于判断 blocked / working → idle 的跃迁）
  initialized: false,   // 首次拿到状态时只建卡，不补发完成/审批通知
  blockedFetchAt: 0,    // 拉 blockedTail 的节流时间
  hiddenPollAt: 0,      // 后台轮询节流
  screenAt: 0,          // 屏幕审批检测节流（非 DSH）
  screenBusy: false,    // 上一次 /agents/pane 还没回来时不要叠请求
  screenBlocked: false, // blocked 是否来自屏幕识别（快照可能仍报 idle/done）
  snapStatus: '',       // 最近一次快照状态：屏幕解除审批时要参考它
};

// 后台仍然低频拉快照：否则非 DSH 的审批/完成跃迁永远检测不到，也就没有系统通知
const HIDDEN_POLL_MS = 15000;

function termToken() {
  try { return localStorage.getItem('bridge_token') || ''; } catch { return ''; }
}

function headersFor(hasBody) {
  const tk = termToken();
  const h = {};
  if (hasBody) h['content-type'] = 'application/json';
  if (tk) h.Authorization = 'Bearer ' + tk;
  return h;
}

// 同一代的手动刷新、轮询和发送前查询可以共用在途读取，写请求始终独立。
const pendingReads = new Map();
function fetchJson(path, opts = {}) {
  if (opts.method && opts.method !== 'GET') return requestJson(path, opts);
  const key = TERM.gen + ':' + path;
  if (!pendingReads.has(key)) {
    pendingReads.set(key, requestJson(path, opts).finally(() => pendingReads.delete(key)));
  }
  return pendingReads.get(key);
}

async function requestJson(path, opts) {
  const body = opts.body;
  const r = await fetch(path, {
    signal: !opts.method || opts.method === 'GET' ? AbortSignal.timeout(8000) : undefined,
    method: opts.method || 'GET',
    headers: { ...headersFor(!!body), ...(opts.headers || {}) },
    body,
    cache: 'no-store',
  });
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch {}
  if (!r.ok) {
    const raw = data && data.error;
    const msg = (typeof raw === 'string' ? raw : (raw && raw.message)) || ('HTTP ' + r.status);
    const e = new Error(msg);
    e.status = r.status;
    throw e;
  }
  if (!opts.method && !data) throw new Error('终端响应无效');
  return data;
}

function isTerminalSession() {
  return Boolean(state.termPane);
}

// bridge 的 error 有字符串和 { message } 两种形态；统一成可展示的一行
function termErrorText(raw) {
  if (!raw) return '';
  if (typeof raw === 'string') return raw;
  if (typeof raw.message === 'string') return raw.message;
  try { return JSON.stringify(raw); } catch { return String(raw); }
}

function setBusy(on) {
  const next = !!on;
  if (next && !state.busy) state.busySince = Date.now();
  if (!next) state.busySince = 0;
  state.busy = next;
}

// 不同 CLI / herdr 版本对「等确认」的叫法不一样；不统一映射就会漏掉审批卡。
const BLOCKED_STATUSES = new Set([
  'blocked', 'waiting', 'waiting_input', 'needs_approval', 'approval', 'attention', 'confirm', 'paused',
]);
const TERM_PERMISSION_MODES = new Set(['workspace-write', 'danger-full-access']);

function validTermPermission(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return TERM_PERMISSION_MODES.has(s) ? s : '';
}

function normStatus(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (s === 'working') return 'working';
  if (BLOCKED_STATUSES.has(s)) return 'blocked';
  return 'idle';
}

const TERM_APPROVAL_PREFIX = 'term-approval-';

function termApprovalId(pane) {
  return TERM_APPROVAL_PREFIX + pane;
}

function termTitle() {
  return state.sessionTitle || (state.termPane && (state.termPane.title || state.termPane.kind)) || '终端';
}

// 终端文本可能带 ANSI 颜色/光标控制；审批卡只保留末尾 N 行非空内容
function termTail(text, lines = 10) {
  return String(text || '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\r/g, '')
    .split('\n')
    .filter((line) => line.trim())
    .slice(-Math.max(1, lines))
    .join('\n');
}

// 典型 CLI 审批/确认提示。herdr 有时把等待确认的 Gemini/Claude 仍报成 done/idle，
// 所以除了状态字段，还要直接看屏幕最后几行，做一层兜底识别。
const SCREEN_APPROVAL_RES = [
  /\(\s*y\s*\/\s*n\s*\)/i,
  /\[\s*y\s*\/\s*n\s*\]/i,
  /\ballow\s+(?:once|always|for\s+this\s+session|execution|running|this|the)\b/i,
  /\bdo\s+you\s+want\s+to\s+(?:run|execute|proceed|continue|allow)\b/i,
  /\bapprove\b/i,
  /\bpress\s+(?:enter|return)\s+to\s+(?:confirm|continue)\b/i,
  /\bwaiting\s+(?:for\s+)?(?:your\s+)?(?:approval|confirmation|input)\b/i,
  /是否允许|允许一次|总是允许|确认执行|等待确认|需要确认|请确认/,
];
const SCREEN_COMMAND_RE = /\b(?:run|execute)\s+(?:the\s+)?(?:command|shell)\b/i;
const SCREEN_OPTION_RE = /(?:^|\n)\s*[1-9][.)]\s+\S/;

// 纯函数，方便单测：只吃文本，不碰状态。
function detectScreenApproval(rawText) {
  const tail = termTail(rawText, 14);
  if (!tail) return false;
  if (SCREEN_APPROVAL_RES.some((re) => re.test(tail))) return true;
  // 「Run command」后面跟编号选项，也是典型的确认菜单
  return SCREEN_COMMAND_RE.test(tail) && SCREEN_OPTION_RE.test(tail);
}

const TERM_TITLE_MAX = 36;

// 去掉 Markdown / ANSI 残留、折叠空白，截到 36 个字（按码点，避免截断 emoji）
function cleanTermLine(text) {
  let s = String(text || '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/[*_~]{1,3}/g, '')
    .replace(/^\s*(?:[-+*]|\d+[.)])\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(s);
  if (chars.length > TERM_TITLE_MAX) s = chars.slice(0, TERM_TITLE_MAX).join('') + '…';
  return s;
}

function firstLine(text) {
  return String(text || '').split(/\r?\n/).map((x) => x.trim()).find(Boolean) || '';
}

function messageText(m) {
  if (!m) return '';
  let text = String(m.text || '');
  if (!text && Array.isArray(m.blocks)) {
    text = m.blocks.filter((b) => b && b.type === 'text').map((b) => b.text || '').join(' ');
  }
  return text;
}

// 与列表页 extractSummary 保持同一优先级：最后一条用户消息 → 最后一条助手回复首行
function conversationSummary(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (m && m.role === 'user') {
      const t = cleanTermLine(messageText(m));
      if (t) return t;
    }
  }
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (m && m.role !== 'user' && m.role !== 'tool') {
      const t = cleanTermLine(firstLine(messageText(m)));
      if (t) return t;
    }
  }
  return '';
}

// 当前标题还是原生名（gemini-5 / Vibe / 终端 / pane id …）时才自动改成对话概览
function isNativeTermTitle(title) {
  const t = String(title || '').trim();
  if (!t || t === '终端' || /^terminal$/i.test(t)) return true;
  const p = state.termPane;
  if (!p) return false;
  if (p.nativeTitle && t === p.nativeTitle) return true;
  if (p.paneId && t === p.paneId) return true;
  if (TERM.target && t === TERM.target) return true;
  const base = String(p.cwd || '').replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).pop();
  if (base && t === base) return true;
  return /^(?:gemini|agy|claude|dsh|codex|terminal|终端)(?:[-_ ]?\d+)?$/i.test(t);
}

function paintSessionTitle() {
  try {
    const node = document.querySelector('.httltext');
    if (node) node.textContent = state.sessionTitle;
  } catch {}
}

function maybeAutoTitle(text) {
  if (!isNativeTermTitle(state.sessionTitle)) return;
  const title = cleanTermLine(text);
  if (!title) return;
  state.sessionTitle = title;
  paintSessionTitle();
}

function maybeAutoTitleFromMessages(messages) {
  if (!isNativeTermTitle(state.sessionTitle)) return;
  const title = conversationSummary(messages);
  if (!title) return;
  state.sessionTitle = title;
  paintSessionTitle();
}

function removeTermApprovalCard(pane) {
  const id = termApprovalId(pane);
  const before = state.cards.length;
  state.cards = state.cards.filter((c) => c.id !== id);
  if (state.cards.length === before) return;
  paint();
  syncBadge();
}

// 同一 pane 只保留一张卡：轮询反复命中 blocked 时只更新预览，不叠卡
function upsertTermApprovalCard(pane) {
  if (!state.termPane || state.termPane.paneId !== pane) return false;
  const id = termApprovalId(pane);
  const nextTail = state.termPane.blockedTail || '终端正在等待你的确认输入';
  let c = state.cards.find((x) => x.id === id);
  let changed = false;
  if (!c) {
    c = {
      id,
      kind: 'terminal-approval',
      sessionId: state.sessionId,
      paneId: pane,
      title: '工具请求确认',
      tail: nextTail,
      at: Date.now(),
    };
    state.cards.push(c);
    changed = true;
  } else if (c.tail !== nextTail) {
    c.tail = nextTail;
    c.at = Date.now();
    changed = true;
  }
  if (!changed) return false;
  // 节点已经挂上时只换 <pre>，避免每次轮询重建按钮、把正在点的按钮换掉
  if (c._tailEl && c._tailEl.isConnected) c._tailEl.textContent = c.tail;
  else paint();
  syncBadge();
  return true;
}

// 新审批卡出现时，用户原本在底部就把他带回底部，否则卡片在屏幕外根本看不到。
// ui.atBottom 由 paintSession 维护，必须在重绘前读取。
function revealTermApproval() {
  if (!ui || ui.atBottom === false) return;
  try { paintSession({ scroll: 'bottom' }); } catch {}
}

async function fetchBlockedTail(pane, gen) {
  if (!state.termPane || state.termPane.paneId !== pane || state.termPane.status !== 'blocked') return;
  if (TERM.blockedFetchGen === gen) return;
  if (Date.now() - (TERM.blockedFetchAt || 0) < 3500) return;
  TERM.blockedFetchGen = gen;
  TERM.blockedFetchAt = Date.now();
  try {
    // bridge 的读取接口按 id 取 pane（agents/ui.html:634）；pane 参数一并带上，兼容中转层
    const r = await fetch('/agents/pane?pane=' + encodeURIComponent(pane)
      + '&id=' + encodeURIComponent(pane) + '&lines=160', {
      headers: headersFor(false),
      signal: AbortSignal.timeout(8000),
      cache: 'no-store',
    });
    if (!r.ok) return;
    const text = await r.text();
    if (gen !== TERM.gen || !state.termPane || state.termPane.paneId !== pane
      || state.termPane.status !== 'blocked') return;
    const tail = termTail(text);
    if (!tail) return;
    state.termPane.blockedTail = tail;
    upsertTermApprovalCard(pane);
  } catch {} finally {
    if (TERM.blockedFetchGen === gen) TERM.blockedFetchGen = null;
  }
}

async function showSystemNotification(title, body, tag) {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  const opts = { body, tag, renotify: true, data: { sessionId: state.sessionId } };
  try {
    if (navigator.serviceWorker) {
      // ready 在没有 active SW 时可能永远不 resolve：限时后降级到 new Notification
      const reg = await Promise.race([
        navigator.serviceWorker.ready,
        new Promise((resolve) => setTimeout(() => resolve(null), 1500)),
      ]);
      if (reg && typeof reg.showNotification === 'function') {
        await reg.showNotification(title, opts);
        return;
      }
    }
  } catch {}
  try { new Notification(title, opts); } catch {}
}

function lastAssistantSnippet() {
  for (let i = state.messages.length - 1; i >= 0; i--) {
    const m = state.messages[i];
    if (!m || m.role === 'user') continue;
    let text = String(m.text || '').trim();
    if (!text) {
      text = (m.blocks || []).filter((b) => b && b.type === 'text')
        .map((b) => b.text || '').join(' ').trim();
    }
    if (text) return text.replace(/\s+/g, ' ').slice(0, 80);
  }
  return '终端任务已完成';
}

function announceBlocked() {
  const title = termTitle();
  if (!document.hidden) { toast('终端等待确认：' + title); return; }
  const tail = termTail(state.termPane && state.termPane.blockedTail)
    .replace(/\s+/g, ' ').trim().slice(0, 120);
  showSystemNotification('需要确认 · ' + title, tail || '终端正在等待你的确认',
    'term-blocked-' + (state.termPane && state.termPane.paneId));
}

function announceDone() {
  const title = termTitle();
  if (!document.hidden) { toast('已完成：' + title); return; }
  showSystemNotification('已完成 · ' + title, lastAssistantSnippet(),
    'term-done-' + (state.termPane && state.termPane.paneId));
}

// 所有状态写入都走这里：卡片增删、前台 toast、后台系统通知、角标重算只发生一次
function setTermStatus(next, opts = {}) {
  if (!state.termPane) return;
  const pane = state.termPane.paneId;
  const s = normStatus(next);
  state.termPane.status = s;
  if (!TERM.initialized) {
    TERM.initialized = true;
    TERM.prevStatus = s;
    if (s === 'blocked') {
      const added = upsertTermApprovalCard(pane);
      void fetchBlockedTail(pane, TERM.gen);
      if (added) revealTermApproval();
    }
    return;
  }
  const from = TERM.prevStatus || s;
  TERM.prevStatus = s;
  if (s === from) {
    if (s === 'blocked') {
      const changed = upsertTermApprovalCard(pane);
      void fetchBlockedTail(pane, TERM.gen);
      if (changed) revealTermApproval();
    }
    return;
  }
  if (s === 'blocked') {
    const changed = upsertTermApprovalCard(pane);
    void fetchBlockedTail(pane, TERM.gen);
    if (changed) revealTermApproval();
    announceBlocked();
    return;
  }
  if (from === 'blocked') {
    // 下一次阻塞要重新取屏幕，不能复用上一轮的 tail
    state.termPane.blockedTail = '';
    TERM.blockedFetchAt = 0;
  }
  removeTermApprovalCard(pane);
  if (!opts.silent && from === 'working' && s === 'idle') announceDone();
}

function readSnapshot(j, pane) {
  const snap = j && j.result && j.result.snapshot;
  if (!snap) return null;
  const id = pane || (state.termPane && state.termPane.paneId) || '';
  const panes = Array.isArray(snap.panes) ? snap.panes : [];
  const agents = Array.isArray(snap.agents) ? snap.agents : [];
  const p = panes.find((x) => x && x.pane_id === id) || {};
  const a = agents.find((x) => x && x.pane_id === id) || null;
  return {
    cwd: p.cwd || (a && (a.cwd || a.workdir)) || '',
    status: normStatus((a && a.agent_status) || p.agent_status),
    name: (a && (a.name || a.agent)) || '',
  };
}

function refreshChrome() {
  if (!state.termPane) return;
  const same = ui && ui.sessionId === state.sessionId;
  if (same && ui.dot) {
    const offline = state.stream === 'offline';
    const st = offline ? 'offline' : state.termPane.status;
    ui.dot.className = st === 'working' ? 'dot run' : st === 'blocked' ? 'dot pending' : 'dot';
    ui.dot.title = offline ? '离线，重连中…' : st === 'blocked' ? '等你确认' : st === 'working' ? '运行中' : '空闲';
  }
  if (same && typeof ui.paintMeta === 'function') {
    try { ui.paintMeta(); } catch {}
  }
}

function setCwd(cwd) {
  if (!cwd || !state.termPane) return;
  state.termPane.cwd = cwd;
  state.sessionCwd = cwd;
}

function dshMessage(m, pane, i) {
  const text = String((m && m.text) || '');
  return {
    id: 'dsh-' + pane + '-' + i,
    role: m && m.role === 'user' ? 'user' : 'assistant',
    text,
    blocks: text ? [{ type: 'text', text }] : [],
    time: (m && m.time) || '',
  };
}

function liveMessage(pane) {
  const live = TERM.live;
  const text = (live && live.text) || '';
  const blocks = [];
  if (text) blocks.push({ type: 'text', text });
  if (live) for (const t of live.tools) blocks.push(t);
  return { id: 'dsh-live-' + pane, role: 'assistant', text, blocks, time: '' };
}

function syncDshMessages() {
  if (!state.termPane) return;
  const pane = state.termPane.paneId;
  const out = TERM.dshBase.slice();
  if (TERM.live && (TERM.live.text || TERM.live.tools.length)) out.push(liveMessage(pane));
  state.messages = out;
}

function applyDshState(j, pane) {
  if (j.lastEventSeq && j.lastEventSeq < TERM.lastEventSeq) return;
  // 空闲快照已包含完成的回复，忙碌时仍需回放本轮增量。
  if (!j.busy && j.lastEventSeq) {
    TERM.lastEventSeq = j.lastEventSeq;
    TERM.live = null;
  }
  TERM.dshBase = Array.isArray(j && j.messages)
    ? j.messages.map((m, i) => dshMessage(m, pane, i))
    : [];
  if (j && j.cwd) setCwd(j.cwd);
  if (state.termPane) {
    state.termPane.kind = 'dsh';
    // 上一轮失败的原因由 bridge 的 /dsh/state 带回来，供会话页错误条展示
    if (j && j.error) state.termPane.lastError = termErrorText(j.error);
    // 旧版 bridge 不返回 permissionMode：保留本机当前值，默认工作区写入
    const mode = validTermPermission(j && j.permissionMode)
      || validTermPermission(state.termPane.permissionMode)
      || 'workspace-write';
    state.termPane.permissionMode = mode;
    state.permCurrent = mode;
    try { ui.paintPerm?.(); } catch {}
  }
  const recentSend = j.lastEventSeq == null && Date.now() - (TERM.lastSendAt || 0) <= 3000;
  const next = (j && j.busy) ? 'working'
    : (recentSend && state.termPane && state.termPane.status === 'working' ? 'working' : 'idle');
  setBusy(next === 'working');
  syncDshMessages();   // 先落消息再判 idle，完成通知才能取到本轮最后一条回复
  maybeAutoTitleFromMessages(TERM.dshBase);
  if (state.termPane) {
    state.termPane.dshSessionId = (j && j.sessionId) || '';
    setTermStatus(next);
  }
  refreshChrome();
  paint();
}

async function loadDshState(pane, gen) {
  if (gen !== TERM.gen) return null;
  const j = await fetchJson('/agents/dsh/state?pane=' + encodeURIComponent(pane));
  if (gen !== TERM.gen || !state.termPane || state.termPane.paneId !== pane) return j;
  if (j && j.exists) applyDshState(j, pane);
  return j;
}

function handleDshEvent(ev, pane, gen) {
  if (gen !== TERM.gen || !state.termPane || state.termPane.paneId !== pane) return;
  TERM.streamRetryCount = 0;
  if (!ev || ev.type === 'ping') return;
  if (Number.isSafeInteger(ev.seq)) {
    if (ev.seq <= TERM.lastEventSeq) return;
    TERM.lastEventSeq = ev.seq;
  }
  if (!TERM.live) TERM.live = { text: '', tools: [] };
  const t = ev.type;
  if (t === 'text') {
    state.termPane.lastError = '';
    TERM.live.text = (TERM.live.text ? TERM.live.text + '\n\n' : '') + String(ev.text || '');
    setTermStatus('working');
  } else if (t === 'thinking') {
    setTermStatus('working');
  } else if (t === 'tool_call') {
    TERM.live.tools.push({ type: 'tool-call', name: String(ev.tool || ev.name || 'tool'), input: '' });
    setTermStatus('working');
  } else if (t === 'tool_result') {
    TERM.live.tools.push({ type: 'tool-result', name: String(ev.tool || ev.name || ''), input: '' });
  } else if (t === 'status') {
    if (ev.phase === 'step_start') setTermStatus('working');
  } else if (t === 'error') {
    state.termPane.lastError = termErrorText(ev.error || ev.message || ev.text) || '终端返回错误';
  } else if (t === 'final') {
    if (typeof ev.text === 'string' && ev.text) TERM.live.text = ev.text;
  } else if (t === 'done') {
    if (ev.message) {
      TERM.dshBase.push(dshMessage(ev.message, pane, TERM.dshBase.length));
      state.termPane.lastError = '';
    }
    TERM.live = null;
    setBusy(false);
    syncDshMessages();   // 完成通知正文要用刚 push 进来的那条 assistant 回复
    setTermStatus('idle');
    refreshChrome();
    paint();
    loadDshState(pane, gen).catch(() => {});
    return;
  }
  syncDshMessages();
  refreshChrome();
  paint();
}

const STREAM_RETRY_DELAYS = [1500, 3000, 6000];
const STREAM_RETRY_MAX = 5;

function dshPaneCurrent(pane, gen) {
  return gen === TERM.gen && !!state.termPane && state.termPane.paneId === pane
    && state.termPane.kind === 'dsh';
}

// 流异常断开后的退避重连：1.5s → 3s → 6s，最多连续 5 次。
// 只有新事件真正到达（handleDshEvent）或手动刷新才会把计数清零。
function scheduleDshReconnect(pane, gen) {
  if (TERM.streamRetryTimer || TERM.streamCtrl || !dshPaneCurrent(pane, gen)) return;
  if (TERM.streamRetryCount >= STREAM_RETRY_MAX) {
    toast('终端流已断开，请手动刷新');
    return;
  }
  const delay = STREAM_RETRY_DELAYS[Math.min(TERM.streamRetryCount, STREAM_RETRY_DELAYS.length - 1)];
  TERM.streamRetryCount += 1;
  TERM.streamRetryTimer = setTimeout(() => {
    TERM.streamRetryTimer = null;
    if (!dshPaneCurrent(pane, gen) || TERM.streamCtrl) return;
    startDshStream(pane, gen);
    loadDshState(pane, gen).catch(() => {});
  }, delay);
}

function startDshStream(pane, gen) {
  if (TERM.streamCtrl) return;
  const ctrl = new AbortController();
  TERM.streamCtrl = ctrl;
  let watchdog;
  function resetWatchdog() {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => {
      if (TERM.streamCtrl !== ctrl) return;
      if (document.hidden) return resetWatchdog();
      TERM.streamCtrl = null;
      ctrl.abort();
      state.stream = 'offline';
      refreshChrome();
      scheduleDshReconnect(pane, gen);
    }, 45000);
  }
  ctrl.signal.addEventListener('abort', () => clearTimeout(watchdog), { once: true });
  resetWatchdog();
  TERM.refresh = () => {
    // 手动刷新是用户主动动作：清零退避计数并立即重开流
    TERM.streamRetryCount = 0;
    if (TERM.streamRetryTimer) {
      clearTimeout(TERM.streamRetryTimer);
      TERM.streamRetryTimer = null;
    }
    loadDshState(pane, gen).catch(() => {});
    if (!dshPaneCurrent(pane, gen)) return;
    TERM.streamCtrl?.abort();
    TERM.streamCtrl = null;
    startDshStream(pane, gen);
  };
  fetch('/agents/dsh/stream?pane=' + encodeURIComponent(pane), {
    headers: headersFor(false),
    signal: ctrl.signal,
    cache: 'no-store',
  })
    .then(async (r) => {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      if (TERM.streamCtrl !== ctrl || gen !== TERM.gen) { try { ctrl.abort(); } catch {} return; }
      state.stream = 'open';
      refreshChrome();
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done || TERM.streamCtrl !== ctrl) break;
        resetWatchdog();
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line) continue;
          try { handleDshEvent(JSON.parse(line), pane, gen); } catch {}
        }
      }
    })
    .catch(() => {
      // 网络异常或服务端提前断开：统一交给 finally 里的退避重连，不在这里刷 toast
    })
    .finally(() => {
      clearTimeout(watchdog);
      if (TERM.streamCtrl !== ctrl) return;
      TERM.streamCtrl = null;
      if (gen === TERM.gen) loadDshState(pane, gen).catch(() => {});
      if (!ctrl.signal.aborted && dshPaneCurrent(pane, gen)) {
        state.stream = 'offline';
        refreshChrome();
        scheduleDshReconnect(pane, gen);
      }
    });
}

function applySnapshot(j, pane) {
  const info = readSnapshot(j, pane);
  if (!info || !state.termPane) return null;
  if (info.cwd) setCwd(info.cwd);
  if (info.name) TERM.target = info.name;
  TERM.snapStatus = info.status;
  if (state.termPane.kind === 'dsh') {
    // DSH 的 busy 和 blocked 可能同时成立：审批优先，否则永远建不出审批卡
    setTermStatus(info.status === 'blocked' ? 'blocked' : (state.busy ? 'working' : info.status));
  } else {
    // 屏幕识别到的审批比快照更可信：快照仍报 idle/done 时不能把审批卡清掉
    if (info.status === 'working' || info.status === 'blocked') TERM.screenBlocked = false;
    // 刚发完消息的 3 秒内快照可能还是 idle（agent 还没起来），不能当成「已完成」
    const recentSend = Date.now() - (TERM.lastSendAt || 0) <= 3000;
    let next = (info.status === 'idle' && recentSend && state.termPane.status === 'working')
      ? 'working' : info.status;
    if (TERM.screenBlocked && next !== 'working') next = 'blocked';
    setTermStatus(next);
    if (next === 'working') setBusy(true);
    else if (!recentSend) setBusy(false);
  }
  refreshChrome();
  return info;
}

function exclusivePoll(run) {
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    try { await run(); } finally { running = false; }
  };
}

function startSnapshotPoll(pane, gen) {
  const tick = exclusivePoll(async () => {
    if (gen !== TERM.gen || !state.termPane || state.termPane.paneId !== pane) return;
    if (document.hidden) {
      if (Date.now() - (TERM.hiddenPollAt || 0) < HIDDEN_POLL_MS) return;
      TERM.hiddenPollAt = Date.now();
    }
    try {
      const j = await fetchJson('/agents/snapshot');
      if (gen !== TERM.gen || !state.termPane || state.termPane.paneId !== pane) return;
      applySnapshot(j, pane);
      if (!document.hidden) paint();
    } catch {}
  });
  tick();
  TERM.statusPoll = setInterval(tick, 2500);
}

function normalizeChatMessage(m, pane, i) {
  if (!m || typeof m !== 'object') return null;
  const role = m.role === 'user' ? 'user' : m.role === 'tool' ? 'tool' : 'assistant';
  const text = String(m.text || '');
  const tools = Array.isArray(m.tools) ? m.tools : [];
  const blocks = [];
  if (text) blocks.push({ type: 'text', text });
  for (const t of tools) {
    blocks.push({ type: 'tool-call', name: (t && t.name) || 'tool', input: (t && t.input) || '' });
  }
  if (!text && !blocks.length) return null;
  return { id: 'chat-' + pane + '-' + i, role, text, blocks, time: m.time || '' };
}

function mergeLocalSent(msgs) {
  const pending = TERM.localSent.slice();
  const out = [];
  for (const m of msgs) {
    if (m.role === 'user') {
      const idx = pending.findIndex((x) => x.text === m.text);
      if (idx >= 0) pending.splice(idx, 1);
    }
    out.push(m);
  }
  TERM.localSent = pending;
  return out.concat(pending);
}

function applyChat(j, pane) {
  if (!j || !state.termPane) return;
  let msgs = [];
  if (Array.isArray(j.messages) && j.messages.length) {
    msgs = j.messages.map((m, i) => normalizeChatMessage(m, pane, i)).filter(Boolean);
  } else if (j.fallback === 'pane' && j.paneText) {
    const text = String(j.paneText).replace(/\r/g, '').trim();
    if (text) {
      msgs = [{
        id: 'chat-pane-' + pane,
        role: 'assistant',
        text,
        blocks: [{ type: 'text', text }],
        time: '',
      }];
    }
  }
  if (msgs.length || Array.isArray(j.messages)) state.messages = mergeLocalSent(msgs);
  // 顶栏还显示原生名时，用最新对话内容更新标题（列表页的概览标题也会传进来）
  maybeAutoTitleFromMessages(state.messages);
}

async function resolveTarget(pane, gen) {
  if (TERM.target) return TERM.target;
  try {
    const j = await fetchJson('/agents/snapshot');
    if (gen !== TERM.gen) return '';
    const info = readSnapshot(j, pane);
    if (info && info.name) {
      TERM.target = info.name;
      return info.name;
    }
  } catch {}
  return '';
}

// 非 DSH：herdr 可能把「等确认」报成 done/idle，直接看屏幕兜底。
// 只在状态不是 working 时调用（由 startChatPoll 控制），2.5s 节流。
async function checkScreenApproval(pane, gen) {
  if (TERM.screenBusy) return;
  if (gen !== TERM.gen || !state.termPane || state.termPane.paneId !== pane) return;
  TERM.screenBusy = true;
  try {
    const r = await fetch('/agents/pane?pane=' + encodeURIComponent(pane)
      + '&id=' + encodeURIComponent(pane) + '&lines=40', {
      headers: headersFor(false),
      signal: AbortSignal.timeout(8000),
      cache: 'no-store',
    });
    if (!r.ok) return;
    const text = await r.text();
    if (gen !== TERM.gen || !state.termPane || state.termPane.paneId !== pane) return;
    if (detectScreenApproval(text)) {
      TERM.screenBlocked = true;
      const tail = termTail(text);
      if (tail) state.termPane.blockedTail = tail;
      setTermStatus('blocked');
      return;
    }
    if (TERM.screenBlocked) TERM.screenBlocked = false;
    // 屏幕不再像审批提示，且快照也不在 blocked：自动撤卡
    if (TERM.snapStatus && TERM.snapStatus !== 'blocked' && state.termPane.status === 'blocked') {
      setTermStatus('idle');
    }
  } catch {} finally { TERM.screenBusy = false; }
}

function startChatPoll(pane, gen) {
  const tick = exclusivePoll(async () => {
    if (gen !== TERM.gen || !state.termPane || state.termPane.paneId !== pane) return;
    const hidden = document.hidden;
    if (hidden) {
      if (Date.now() - (TERM.hiddenPollAt || 0) < HIDDEN_POLL_MS) return;
      TERM.hiddenPollAt = Date.now();
    }
    // 后台只拉快照（够判断 blocked / idle），不拉整段 chat，避免白耗流量
    const [chatR, snapR] = await Promise.allSettled([
      hidden ? Promise.resolve(null) : fetchJson('/agents/chat?pane=' + encodeURIComponent(pane) + '&limit=200'),
      fetchJson('/agents/snapshot'),
    ]);
    if (gen !== TERM.gen || !state.termPane || state.termPane.paneId !== pane) return;
    if (snapR.status === 'rejected' && (hidden || chatR.status === 'rejected')) {
      state.stream = 'offline';
      if (!hidden) { refreshChrome(); paint(); }
      return;
    }
    if (snapR.status === 'fulfilled') applySnapshot(snapR.value, pane);
    if (!hidden && chatR.status === 'fulfilled') applyChat(chatR.value, pane);
    // 屏幕审批检测：后台也做（否则锁屏时收不到「等你确认」通知）
    if (state.termPane.status !== 'working' && Date.now() - (TERM.screenAt || 0) >= 2500) {
      TERM.screenAt = Date.now();
      await checkScreenApproval(pane, gen);
      if (gen !== TERM.gen) return;
    }
    if (!hidden) {
      state.stream = 'open';
      refreshChrome();
      paint();
    }
  });
  TERM.refresh = tick;
  tick();
  TERM.poll = setInterval(tick, 2000);
}

function startDsh(pane, gen) {
  if (state.termPane) state.termPane.kind = 'dsh';
  rememberSession(state.sessionId, 'terminal', { paneId: pane, kind: 'dsh', title: state.sessionTitle, cwd: state.sessionCwd });
  startDshStream(pane, gen);
  startSnapshotPoll(pane, gen);
}

function startNonDsh(pane, gen) {
  startChatPoll(pane, gen);
}

function openTerminalSession(paneId, meta = {}) {
  if (!paneId) { toast('终端 pane 无效'); return; }
  cleanupTerminalSession(true);
  // 宿主 Chat 的 SSE / 轮询必须先停掉，否则两套数据会互相覆盖
  try { state.live && state.live.close(); } catch {}
  state.live = null;
  clearInterval(state.poll);
  state.poll = null;
  clearInterval(state.subagentPoll);
  state.subagentPoll = null;

  const kind = String(meta.kind || meta.agent || '').toLowerCase();
  const nativeTitle = String(meta.nativeTitle || meta.label || meta.agent || '').trim();
  const permissionMode = validTermPermission(meta.permissionMode) || 'workspace-write';
  state.view = 'session';
  state.sending = false;
  state.sessionGen++;
  state.sessionId = 'term:' + paneId;
  rememberSession(state.sessionId, 'terminal', { paneId, kind, title: meta.title, cwd: meta.cwd });
  state.sessionTitle = meta.title || nativeTitle || kind || '终端';
  state.sessionCwd = meta.cwd || '';
  state.termPane = {
    paneId,
    kind,
    title: meta.title || '',
    nativeTitle,
    cwd: meta.cwd || '',
    status: normStatus(meta.status),
    blockedTail: '',
    dshSessionId: '',
    lastError: '',
    permissionMode,
  };
  state.messages = [];
  state.cards = [];
  state.steps = [];
  state.busy = false;
  state.busySince = 0;
  state.permCurrent = permissionMode;
  state.model = '';
  state.msgLimit = 120;
  state.unseen = 0;
  state.pending = [];
  state.queue = [];
  state.lastSeq = 0;
  state.lastMsgLoad = 0;
  state.stream = 'connecting';
  state.turn = null;
  state.turnStartedAt = 0;
  state.stopSummary = null;
  state.stepsTurn = null;
  state.phase = null;
  state.stepsDone = null;
  state.subagents = [];
  state.subagentsFor = null;
  state.subagentsAt = 0;
  TERM.target = meta.agent || '';
  const gen = TERM.gen;
  render();
  // 注意：这里不拿列表里可能过期的 meta.status 初始化 TERM.prevStatus。
  // 第一次真实快照 / DSH state 才建立基线，避免打开一个「列表说 working、实际已 idle」
  // 的终端时立刻误报「已完成」；首次状态是 blocked 时只建卡，也不发通知。

  (async () => {
    // 列表快照不一定标出 DSH，先探一次真实状态。
    let result, error;
    try { result = await loadDshState(paneId, gen); } catch (e) { error = e; }
    if (gen !== TERM.gen) return;
    if (meta.restoring && ([401, 403, 410].includes(error?.status) ||
        (kind === 'dsh' && (error?.status === 404 || result?.exists === false)))) {
      rememberSession(null);
      cleanupTerminalSession(true);
      state.view = 'list';
      render();
      return;
    }
    if (result?.exists || kind === 'dsh') {
      if (error && !meta.restoring) toast('读取终端会话失败：' + (error.message || error));
      startDsh(paneId, gen);
    } else startNonDsh(paneId, gen);
  })();
}

function cleanupTerminalSession(clearPane = false) {
  TERM.gen += 1;
  if (TERM.streamCtrl) {
    try { TERM.streamCtrl.abort(); } catch {}
    TERM.streamCtrl = null;
  }
  if (TERM.streamRetryTimer) {
    clearTimeout(TERM.streamRetryTimer);
    TERM.streamRetryTimer = null;
  }
  TERM.streamRetryCount = 0;
  clearInterval(TERM.poll);
  TERM.poll = null;
  clearInterval(TERM.statusPoll);
  TERM.statusPoll = null;
  TERM.refresh = null;
  TERM.lastEventSeq = 0;
  TERM.dshBase = [];
  TERM.live = null;
  TERM.localSent = [];
  TERM.target = '';
  TERM.lastSendAt = 0;
  TERM.prevStatus = '';
  TERM.initialized = false;
  TERM.blockedFetchAt = 0;
  TERM.hiddenPollAt = 0;
  TERM.screenAt = 0;
  TERM.screenBusy = false;
  TERM.screenBlocked = false;
  TERM.snapStatus = '';
  if (clearPane) {
    state.termPane = null;
    state.busy = false;
    state.busySince = 0;
    if (state.stream !== 'idle') state.stream = 'idle';
  }
}

async function sendTerminalMessage(text, clientMessageId = uuid()) {
  const t = state.termPane;
  const msg = String(text || '').trim();
  if (!t || !msg) return false;
  t.lastError = '';   // 发新消息即认为上一条错误已翻篇
  const pane = t.paneId;
  const gen = TERM.gen;
  const opt = {
    id: 'term-user-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1000),
    role: 'user',
    text: msg,
    blocks: [{ type: 'text', text: msg }],
    time: new Date().toISOString(),
    pending: true,
  };
  if (t.kind === 'dsh') {
    TERM.dshBase.push(opt);
    syncDshMessages();
  } else {
    TERM.localSent.push(opt);
    state.messages.push(opt);
  }
  paint();

  try {
    if (t.kind === 'dsh') {
      await fetchJson('/agents/dsh/send', {
        method: 'POST',
        body: JSON.stringify({
          pane,
          clientMessageId,
          text: msg,
          cwd: state.sessionCwd || '',
          // 旧版 bridge 会忽略未知字段；新版据此在下一轮 dsh 进程上生效
          permissionMode: t.permissionMode || 'workspace-write',
        }),
      });
    } else {
      const target = await resolveTarget(pane, gen);
      if (gen !== TERM.gen) return false;
      if (!target) throw new Error('这个终端还没有可对话的 Agent');
      await fetchJson('/agents/prompt', {
        method: 'POST',
        body: JSON.stringify({ pane, target, text: msg, clientMessageId }),
      });
    }
    if (gen !== TERM.gen) return true;
    opt.pending = false;
    maybeAutoTitle(msg);
    TERM.lastSendAt = Date.now();
    setBusy(true);
    setTermStatus('working');
    if (t.kind === 'dsh') {
      startDshStream(pane, gen);
      loadDshState(pane, gen).catch(() => {});
    }
    refreshChrome();
    paint();
    return true;
  } catch (e) {
    if (gen !== TERM.gen) return false;
    if (t.kind === 'dsh') {
      TERM.dshBase = TERM.dshBase.filter((m) => m !== opt);
      syncDshMessages();
    } else {
      TERM.localSent = TERM.localSent.filter((m) => m !== opt);
      state.messages = state.messages.filter((m) => m !== opt);
    }
    paint();
    toast('发送失败：' + (e.message || e));
    return false;
  }
}

// 最后一条用户消息重发：失败后点「重试」或菜单「重新生成上一条」都走这里。
async function retryLastTerminalMessage() {
  if (!state.termPane) { toast('没有可重试的消息'); return false; }
  for (let i = state.messages.length - 1; i >= 0; i--) {
    const m = state.messages[i];
    if (!m || m.role !== 'user') continue;
    const text = messageText(m).trim();
    if (!text) continue;
    return sendTerminalMessage(text);
  }
  toast('没有可重试的消息');
  return false;
}

function clearTerminalError() {
  if (!state.termPane) return;
  state.termPane.lastError = '';
  paint();
}

// 只清当前页面的消息展示，不关闭 bridge 里的远端终端 / DSH 进程。
function clearTerminalMessages() {
  if (!state.termPane) return;
  TERM.lastEventSeq = 0;
  TERM.dshBase = [];
  TERM.live = null;
  TERM.localSent = [];
  state.messages = [];
  state.termPane.lastError = '';
  paint();
  toast('已清空当前显示记录');
}

// 终端会话权限：本地立即生效，并同步给 bridge（下一轮 dsh 进程启动时带 --permission-mode）。
// 旧版 bridge 没有 /dsh/permission 时只保留本地值，下次 /dsh/send 会一起带过去。
async function setTerminalPermission(mode) {
  const next = validTermPermission(mode);
  const t = state.termPane;
  if (!t || t.kind !== 'dsh' || !next) return false;
  const pane = t.paneId;
  t.permissionMode = next;
  state.permCurrent = next;
  try { ui.paintPerm?.(); } catch {}
  try {
    await fetchJson('/agents/dsh/permission', {
      method: 'POST',
      body: JSON.stringify({ pane, permissionMode: next }),
    });
    return true;
  } catch (e) {
    if (e && e.status === 404) {
      toast('已切换权限（旧版 bridge 不支持同步，下次发送生效）');
      return false;
    }
    throw e;
  } finally {
    try { ui.paintPerm?.(); } catch {}
  }
}

async function stopTerminalSession() {
  const t = state.termPane;
  if (!t) return;
  try {
    if (t.kind === 'dsh') {
      await fetchJson('/agents/dsh/stop', {
        method: 'POST',
        body: JSON.stringify({ pane: t.paneId }),
      });
    } else {
      await fetchJson('/agents/keys', {
        method: 'POST',
        body: JSON.stringify({ pane: t.paneId, keys: ['ctrl-c'] }),
      });
      toast('已发送 Ctrl-C');
    }
    setBusy(false);
    if (state.termPane && state.termPane.kind === 'dsh') setTermStatus('idle', { silent: true });
    refreshChrome();
    paint();
  } catch (e) {
    toast('停止失败：' + (e.message || e));
  }
}

async function sendTerminalKey(key) {
  const t = state.termPane;
  if (!t || !key) return false;
  try {
    await fetchJson('/agents/keys', {
      method: 'POST',
      body: JSON.stringify({ pane: t.paneId, keys: [String(key)] }),
    });
    return true;
  } catch (e) {
    toast('发送按键失败：' + (e.message || e));
    return false;
  }
}

function refreshTerminalSession() {
  if (!state.termPane) return;
  if (typeof TERM.refresh === 'function') { TERM.refresh(); return; }
  const pane = state.termPane.paneId;
  const gen = TERM.gen;
  loadDshState(pane, gen).catch(() => {});
}

export {
  clearTerminalError,
  clearTerminalMessages,
  cleanupTerminalSession,
  detectScreenApproval,
  isTerminalSession,
  openTerminalSession,
  refreshTerminalSession,
  retryLastTerminalMessage,
  sendTerminalKey,
  sendTerminalMessage,
  setTerminalPermission,
  stopTerminalSession,
};
