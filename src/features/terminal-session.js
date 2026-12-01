import { paint, render } from '../core/bus.js';
import { state, ui } from '../core/state.js';
import { toast } from '../core/toast.js';

// 终端会话适配层：把 /agents/* 的 pane 数据接进主 PWA 的 Chat 视图。
// 这里只依赖 core（bus/state/toast），不反向依赖 views/session 或 features/terminal，
// 避免 session.js ↔ terminal.js ↔ 本文件形成导入环。

const TERM = {
  gen: 0,
  streamCtrl: null,     // /agents/dsh/stream 的 AbortController
  poll: null,           // 非 DSH：/chat + /snapshot 2s 轮询
  statusPoll: null,     // DSH：/snapshot 2.5s 轮询
  dshBase: [],          // DSH 持久消息（不含流式中的那条）
  live: null,           // DSH 本轮流式消息 { text, tools }
  localSent: [],        // 非 DSH 已发出但还没进 transcript 的消息
  target: '',           // /agents/prompt 需要的 agent name
  refresh: null,        // 手动刷新当前会话
  lastSendAt: 0,
};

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

async function fetchJson(path, opts = {}) {
  const body = opts.body;
  const r = await fetch(path, {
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
  return data;
}

function isTerminalSession() {
  return Boolean(state.termPane);
}

function setBusy(on) {
  const next = !!on;
  if (next && !state.busy) state.busySince = Date.now();
  if (!next) state.busySince = 0;
  state.busy = next;
}

function normStatus(v) {
  const s = String(v || '').toLowerCase();
  if (s === 'working' || s === 'blocked') return s;
  return 'idle';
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
    const st = state.termPane.status;
    ui.dot.className = st === 'working' ? 'dot run' : st === 'blocked' ? 'dot pending' : 'dot';
    ui.dot.title = st === 'blocked' ? '等你确认' : st === 'working' ? '运行中' : '空闲';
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
  TERM.dshBase = Array.isArray(j && j.messages)
    ? j.messages.map((m, i) => dshMessage(m, pane, i))
    : [];
  if (j && j.cwd) setCwd(j.cwd);
  if (state.termPane) {
    state.termPane.dshSessionId = (j && j.sessionId) || '';
    state.termPane.status = j && j.busy ? 'working' : 'idle';
  }
  setBusy(!!(j && j.busy));
  syncDshMessages();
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
  if (!ev || ev.type === 'ping') return;
  if (!TERM.live) TERM.live = { text: '', tools: [] };
  const t = ev.type;
  if (t === 'text') {
    TERM.live.text = (TERM.live.text ? TERM.live.text + '\n\n' : '') + String(ev.text || '');
    state.termPane.status = 'working';
  } else if (t === 'thinking') {
    state.termPane.status = 'working';
  } else if (t === 'tool_call') {
    TERM.live.tools.push({ type: 'tool-call', name: String(ev.tool || ev.name || 'tool'), input: '' });
    state.termPane.status = 'working';
  } else if (t === 'tool_result') {
    TERM.live.tools.push({ type: 'tool-result', name: String(ev.tool || ev.name || ''), input: '' });
  } else if (t === 'status') {
    if (ev.phase === 'step_start') state.termPane.status = 'working';
  } else if (t === 'final') {
    if (typeof ev.text === 'string' && ev.text) TERM.live.text = ev.text;
  } else if (t === 'done') {
    if (ev.message) TERM.dshBase.push(dshMessage(ev.message, pane, TERM.dshBase.length));
    TERM.live = null;
    setBusy(false);
    if (state.termPane) state.termPane.status = 'idle';
    syncDshMessages();
    refreshChrome();
    paint();
    loadDshState(pane, gen).catch(() => {});
    return;
  }
  syncDshMessages();
  refreshChrome();
  paint();
}

function startDshStream(pane, gen) {
  if (TERM.streamCtrl) return;
  const ctrl = new AbortController();
  TERM.streamCtrl = ctrl;
  TERM.refresh = () => { loadDshState(pane, gen).catch(() => {}); };
  fetch('/agents/dsh/stream?pane=' + encodeURIComponent(pane), {
    headers: headersFor(false),
    signal: ctrl.signal,
    cache: 'no-store',
  })
    .then(async (r) => {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      if (gen !== TERM.gen) { try { ctrl.abort(); } catch {} return; }
      state.stream = 'open';
      refreshChrome();
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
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
    .catch((e) => {
      if (ctrl.signal.aborted) return;
      if (gen === TERM.gen) toast('终端流断开：' + (e.message || e));
    })
    .finally(() => {
      if (TERM.streamCtrl === ctrl) TERM.streamCtrl = null;
      if (gen === TERM.gen) loadDshState(pane, gen).catch(() => {});
    });
}

function applySnapshot(j, pane) {
  const info = readSnapshot(j, pane);
  if (!info || !state.termPane) return null;
  if (info.cwd) setCwd(info.cwd);
  if (info.name) TERM.target = info.name;
  if (state.termPane.kind === 'dsh') {
    state.termPane.status = state.busy ? 'working' : info.status;
  } else {
    state.termPane.status = info.status;
    if (info.status === 'working') {
      setBusy(true);
    } else if (Date.now() - (TERM.lastSendAt || 0) > 3000) {
      setBusy(false);
    }
  }
  refreshChrome();
  return info;
}

function startSnapshotPoll(pane, gen) {
  const tick = async () => {
    if (document.hidden) return;
    if (gen !== TERM.gen || !state.termPane || state.termPane.paneId !== pane) return;
    try {
      const j = await fetchJson('/agents/snapshot');
      if (gen !== TERM.gen || !state.termPane || state.termPane.paneId !== pane) return;
      applySnapshot(j, pane);
      paint();
    } catch {}
  };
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
}

async function resolveTarget(pane) {
  if (TERM.target) return TERM.target;
  try {
    const j = await fetchJson('/agents/snapshot');
    const info = readSnapshot(j, pane);
    if (info && info.name) {
      TERM.target = info.name;
      return info.name;
    }
  } catch {}
  return '';
}

function startChatPoll(pane, gen) {
  const tick = async () => {
    if (document.hidden) return;
    if (gen !== TERM.gen || !state.termPane || state.termPane.paneId !== pane) return;
    const [chatR, snapR] = await Promise.allSettled([
      fetchJson('/agents/chat?pane=' + encodeURIComponent(pane) + '&limit=200'),
      fetchJson('/agents/snapshot'),
    ]);
    if (gen !== TERM.gen || !state.termPane || state.termPane.paneId !== pane) return;
    if (snapR.status === 'fulfilled') applySnapshot(snapR.value, pane);
    if (chatR.status === 'fulfilled') applyChat(chatR.value, pane);
    state.stream = 'open';
    refreshChrome();
    paint();
  };
  TERM.refresh = tick;
  tick();
  TERM.poll = setInterval(tick, 2000);
}

function startDsh(pane, gen) {
  if (state.termPane) state.termPane.kind = 'dsh';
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
  state.view = 'session';
  state.sessionId = 'term:' + paneId;
  state.sessionTitle = meta.title || meta.kind || '终端';
  state.sessionCwd = meta.cwd || '';
  state.termPane = {
    paneId,
    kind,
    title: meta.title || '',
    cwd: meta.cwd || '',
    status: normStatus(meta.status),
    blockedTail: '',
    dshSessionId: '',
  };
  state.messages = [];
  state.cards = [];
  state.steps = [];
  state.busy = false;
  state.busySince = 0;
  state.permCurrent = '';
  state.model = '';
  state.msgLimit = 120;
  state.unseen = 0;
  state.pending = [];
  state.queue = [];
  state.lastSeq = 0;
  state.lastMsgLoad = 0;
  state.stream = 'open';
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

  (async () => {
    if (kind === 'dsh') {
      try {
        await loadDshState(paneId, gen);
      } catch (e) {
        if (gen === TERM.gen) toast('读取终端会话失败：' + (e.message || e));
      }
      if (gen !== TERM.gen) return;
      startDsh(paneId, gen);
      return;
    }
    // 列表快照不一定带得出 DSH：先探一次 /dsh/state，存在就按 DSH 接。
    try {
      const j = await fetchJson('/agents/dsh/state?pane=' + encodeURIComponent(paneId));
      if (gen !== TERM.gen) return;
      if (j && j.exists) {
        applyDshState(j, paneId);
        startDsh(paneId, gen);
        return;
      }
    } catch {}
    if (gen !== TERM.gen) return;
    startNonDsh(paneId, gen);
  })();
}

function cleanupTerminalSession(clearPane = false) {
  TERM.gen += 1;
  if (TERM.streamCtrl) {
    try { TERM.streamCtrl.abort(); } catch {}
    TERM.streamCtrl = null;
  }
  clearInterval(TERM.poll);
  TERM.poll = null;
  clearInterval(TERM.statusPoll);
  TERM.statusPoll = null;
  TERM.refresh = null;
  TERM.dshBase = [];
  TERM.live = null;
  TERM.localSent = [];
  TERM.target = '';
  TERM.lastSendAt = 0;
  if (clearPane) {
    state.termPane = null;
    state.busy = false;
    state.busySince = 0;
    if (state.stream !== 'idle') state.stream = 'idle';
  }
}

async function sendTerminalMessage(text) {
  const t = state.termPane;
  const msg = String(text || '').trim();
  if (!t || !msg) return false;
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
        body: JSON.stringify({ pane, text: msg, cwd: state.sessionCwd || '' }),
      });
    } else {
      const target = await resolveTarget(pane);
      if (gen !== TERM.gen) return false;
      if (!target) throw new Error('这个终端还没有可对话的 Agent');
      await fetchJson('/agents/prompt', {
        method: 'POST',
        body: JSON.stringify({ pane, target, text: msg }),
      });
    }
    if (gen !== TERM.gen) return true;
    opt.pending = false;
    TERM.lastSendAt = Date.now();
    setBusy(true);
    if (state.termPane) state.termPane.status = 'working';
    if (t.kind === 'dsh') startDshStream(pane, gen);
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
        body: JSON.stringify({ pane: t.paneId, keys: ['C-c'] }),
      });
      toast('已发送 Ctrl-C');
    }
    setBusy(false);
    if (state.termPane && state.termPane.kind === 'dsh') state.termPane.status = 'idle';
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
  cleanupTerminalSession,
  isTerminalSession,
  openTerminalSession,
  refreshTerminalSession,
  sendTerminalKey,
  sendTerminalMessage,
  stopTerminalSession,
};
