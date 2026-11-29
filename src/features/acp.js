import { state } from '../core/state.js';

const ACP_TOKEN_KEY = 'dsh.acp.token';

const ACP_THOUGHT_LEVELS = [
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
  { id: 'xhigh', label: 'Extra' },
];

const ACP_PRESET_MODELS = [
  { agentId: 'agy', id: 'gemini-pro-orchestrator-neon', hasLevels: false, label: 'Orchestrator (Neon)', sub: 'Antigravity · 额度：—' },
  { agentId: 'agy', id: 'gemini-pro-orchestrator', hasLevels: false, label: 'Orchestrator (Carbon)', sub: 'Antigravity · 额度：—' },
  { agentId: 'agy', id: 'gemini-pro-orchestrator-argon', hasLevels: false, label: 'Orchestrator (Argon)', sub: 'Antigravity · 额度：—' },
  { agentId: 'agy', id: 'gemini-4-neon', hasLevels: true, label: 'Gemini 4 Neon', sub: 'Antigravity · 额度：—' },
  { agentId: 'agy', id: 'gemini-4-carbon', hasLevels: true, label: 'Gemini 4 Carbon', sub: 'Antigravity · 额度：—' },
  { agentId: 'agy', id: 'gemini-4-argon', hasLevels: true, label: 'Gemini 4 Argon', sub: 'Antigravity · 额度：—' },
  { agentId: 'agy', id: 'gemini-4-hydrogen', hasLevels: true, label: 'Gemini 4 Hydrogen', sub: 'Antigravity · 额度：—' },
  { agentId: 'agy', id: 'gemini-3.8-flash', hasLevels: true, label: 'Gemini 3.8 Flash', sub: 'Antigravity · 额度：—' },
  { agentId: 'agy', id: 'claude-opus-5-5', hasLevels: true, label: 'Claude Opus 5.5', sub: 'Antigravity · 额度：—' },
  { agentId: 'agy', id: 'claude-sonnet-5-5', hasLevels: true, label: 'Claude Sonnet 5.5', sub: 'Antigravity · 额度：—' },
  { agentId: 'dsh', id: '', hasLevels: false, label: 'DSH (ACP)', sub: 'DeepSeek · 额度：—' },
];

if (typeof location !== 'undefined' && typeof localStorage !== 'undefined') (() => {
  const h = location.hash || '';
  const m = /[#&]acptoken=([^&]+)/.exec(h);
  if (m) {
    try { localStorage.setItem(ACP_TOKEN_KEY, decodeURIComponent(m[1])); } catch {}
    try { history.replaceState(null, '', location.pathname + location.search); } catch {}
  }
})();

async function loadQuota(force = false) {
  if (!acpToken()) return null;
  if (!force && state.quota && Date.now() - (state.quotaAt || 0) < 60000) return state.quota;
  try {
    const res = await fetch('/acp-quota', {
      headers: { authorization: `Bearer ${acpToken()}` },
    });
    if (!res.ok) return state.quota || null;
    const data = await res.json();
    state.quota = data;
    state.quotaAt = Date.now();
    return data;
  } catch {
    return state.quota || null;
  }
}

function formatQuotaSub(kind, q = state.quota) {
  if (kind === 'dsh') {
    const ds = q && q.deepseek;
    if (ds && ds.ok && ds.totalBalance != null) {
      const sym = ds.currency === 'USD' ? '$' : '¥';
      return `余额：${sym}${ds.totalBalance}`;
    }
    return '余额：—';
  }
  const gp = q && q.geminiPool;
  if (gp && gp.running) {
    if (Array.isArray(gp.accounts) && gp.accounts.length) {
      const gPcts = gp.accounts.map(a => a.geminiPct).filter(v => v != null);
      const cPcts = gp.accounts.map(a => a.claudePct).filter(v => v != null);
      const parts = [
        `${gp.activeCount || gp.accounts.length} 账号`,
        gPcts.length ? `Gemini ${gPcts.map(v => `${v}%`).join('/')}` : '',
        cPcts.length ? `Claude ${cPcts.map(v => `${v}%`).join('/')}` : '',
      ].filter(Boolean);
      if (parts.length > 1) return parts.join(' · ');
    }
    return gp.accountCount > 0
      ? `账号池：${gp.activeCount}/${gp.accountCount} 在线`
      : '账号池：已启动（未登录账号）';
  }
  return '额度：—';
}

function acpModelSupportsLevel(modelId) {
  const id = String(modelId || '').trim().toLowerCase();
  if (!id) return false;
  if (id.startsWith('gemini-pro-orchestrator') || id.startsWith('gpt-oss-')) return false;
  return true;
}

function normPath(p) {
  return String(p || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function acpToken() {
  try { return (typeof localStorage !== 'undefined' ? localStorage.getItem(ACP_TOKEN_KEY) : '') || ''; }
  catch { return ''; }
}

function setAcpToken(t) {
  try {
    if (t && t.trim()) localStorage.setItem(ACP_TOKEN_KEY, t.trim());
    else localStorage.removeItem(ACP_TOKEN_KEY);
  } catch {}
}

function isAcpSession(sid) {
  return String(sid || '').startsWith('acp:');
}

function acpTaskIdOf(sid) {
  return String(sid || '').replace(/^acp:/, '');
}

async function acpApi(path, { method = 'GET', body } = {}) {
  const tok = acpToken();
  const res = await fetch('/acp' + path, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(tok ? { authorization: `Bearer ${tok}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch {}
  if (!res.ok) {
    const msg = (data && (data.error || data.message)) || res.statusText || `HTTP ${res.status}`;
    const e = new Error(String(msg));
    e.status = res.status;
    throw e;
  }
  return data;
}

function parseEventData(ev) {
  if (!ev || ev.data == null) return {};
  if (typeof ev.data === 'object') return ev.data;
  try { return JSON.parse(ev.data); } catch { return { text: String(ev.data) }; }
}

function mapTaskToSession(t) {
  const agent = t.agentId || 'acp';
  const badge = agent === 'agy' ? 'AGY' : agent === 'dsh' ? 'DSH·ACP' : agent.toUpperCase();
  const title = (t.title && t.title !== t.id) ? t.title : `${badge} 会话 (${t.id.slice(0, 6)})`;
  const ts = Date.parse(t.last_active_at || t.created_at || '') || Date.now();
  const wf = String(t.workflow_status || '').toLowerCase();
  const running = wf === 'running' || wf === 'busy' || wf === 'in_progress' || wf === 'working';
  return {
    sessionId: 'acp:' + t.id,
    acpTaskId: t.id,
    acpAgentId: agent,
    acpBadge: badge,
    title,
    cwd: t.cwdDisplay || t.cwd || '',
    updatedAt: ts,
    running,
    model: t.model || '',
    lastMessage: t.model ? { text: `${badge} · ${t.model}` } : null,
  };
}

async function loadAcpTasks() {
  if (!acpToken()) {
    state.acpSessions = [];
    state.acpAllTasks = [];
    state.acpError = '';
    return [];
  }
  try {
    const raw = await acpApi('/api/v1/tasks');
    const all = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.tasks) ? raw.tasks : []);
    state.acpAllTasks = all;
    state.acpError = '';
    const rootTask = all.find(t => t && t.isRoot);
    const rootId = rootTask ? rootTask.id : null;
    const top = all.filter(t => t && !t.isRoot && !t.deleted_at && (!t.parent_id || t.parent_id === rootId));
    top.sort((a, b) => (Date.parse(b.last_active_at || b.created_at || '') || 0) - (Date.parse(a.last_active_at || a.created_at || '') || 0));
    state.acpSessions = top.map(mapTaskToSession);
    return state.acpSessions;
  } catch (e) {
    state.acpError = e.status === 401 ? 'ACP Token 无效或已过期，请重新填写' : (e.message || '加载失败');
    return state.acpSessions || [];
  }
}

async function createAcpTask(agentId, cwd) {
  const created = await acpApi('/api/v1/tasks', {
    method: 'POST',
    body: { agentId, ...(cwd ? { cwd } : {}) },
  });
  const t = created.task || created;
  const mapped = mapTaskToSession({
    ...t,
    agentId: t.agentId || agentId,
    cwd: t.cwd || cwd || 'D:/Vibe',
    created_at: t.createdAt || t.created_at || new Date().toISOString(),
  });
  state.acpSessions = [mapped, ...(state.acpSessions || []).filter(x => x.sessionId !== mapped.sessionId)];
  return mapped;
}

async function acpTaskMeta(sid) {
  const taskId = acpTaskIdOf(sid);
  const t = await acpApi(`/api/v1/tasks/${encodeURIComponent(taskId)}`);
  const opts = Array.isArray(t && t.configOptions) ? t.configOptions : [];
  const modelOpt = opts.find(o => o && o.id === 'model');
  const effortOpt = opts.find(o => o && (o.id === 'thought_level' || o.id === 'reasoning_effort' || o.id === 'thinking'));
  const efforts = ((effortOpt && effortOpt.options) || []).map(o => ({
    id: o.value || o.id,
    name: o.name || o.label || o.value || o.id,
  }));
  const rawModels = (modelOpt && Array.isArray(modelOpt.options) && modelOpt.options.length)
    ? modelOpt.options.map(o => {
        const id = o.value || o.id;
        return {
          id,
          name: o.name || o.label || id,
          reasoning: (efforts.length && acpModelSupportsLevel(id)) ? { efforts } : undefined,
        };
      })
    : ACP_PRESET_MODELS.filter(m => m.id).map(m => ({
        id: m.id,
        name: m.label,
        reasoning: (efforts.length && acpModelSupportsLevel(m.id)) ? { efforts } : undefined,
      }));
  const curModel = (modelOpt && modelOpt.currentValue) || (t && t.model) || '';
  const curEffort = acpModelSupportsLevel(curModel) ? ((effortOpt && effortOpt.currentValue) || '') : '';
  const modeOpt = opts.find(o => o && o.id === 'mode');
  const modeOptions = ((modeOpt && modeOpt.options) || []).map(o => ({
    value: o.value || o.id,
    name: o.name || o.label || o.value || o.id,
    description: o.description || '',
  }));
  const modeCurrent = (modeOpt && modeOpt.currentValue) || (t && t.mode) || '';
  return {
    groups: [{ id: 'acp', name: '额度：—', models: rawModels }],
    current: {
      provider: 'acp',
      model: curModel,
      reasoningEffort: curEffort,
      effortConfigId: effortOpt ? effortOpt.id : '',
    },
    modeOptions,
    modeCurrent,
  };
}

async function acpSetMode(sid, value) {
  const taskId = acpTaskIdOf(sid);
  return acpApi(`/api/v1/tasks/${encodeURIComponent(taskId)}/mode`, {
    method: 'PUT',
    body: { value },
  });
}

async function acpSetModel(sid, modelId, reasoningEffort, effortConfigId = '') {
  const taskId = acpTaskIdOf(sid);
  if (modelId) {
    await acpApi(`/api/v1/tasks/${encodeURIComponent(taskId)}/model`, {
      method: 'PUT',
      body: { value: modelId },
    });
  }
  if (reasoningEffort) {
    let cfgId = effortConfigId;
    if (!cfgId) {
      const t = await acpApi(`/api/v1/tasks/${encodeURIComponent(taskId)}`).catch(() => null);
      const opts = Array.isArray(t && t.configOptions) ? t.configOptions : [];
      const found = opts.find(o => o && (o.id === 'thought_level' || o.id === 'reasoning_effort' || o.id === 'thinking'));
      cfgId = (found && found.id) || 'reasoning_effort';
    }
    await acpApi(`/api/v1/tasks/${encodeURIComponent(taskId)}/config/${encodeURIComponent(cfgId)}`, {
      method: 'PUT',
      body: { value: reasoningEffort },
    });
  }
}

async function acpUploadAttachment(sid, file) {
  const taskId = acpTaskIdOf(sid);
  const fd = new FormData();
  fd.append('file', file, file.name || 'file');
  const res = await fetch(`/acp/api/v1/tasks/${encodeURIComponent(taskId)}/attachments`, {
    method: 'POST',
    headers: acpToken() ? { authorization: `Bearer ${acpToken()}` } : {},
    body: fd,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch {}
  if (!res.ok) throw new Error((data && data.error) || `附件上传失败 (${res.status})`);
  const isImg = /^image\//i.test(file.type || '');
  return {
    kind: isImg ? 'image' : 'file',
    attachmentId: data.attachmentId || data.id,
    displayName: data.displayName || file.name || 'file',
    mimeType: data.mimeType || file.type || 'application/octet-stream',
  };
}

function acpOpenStream(sid, { onEvent, onState } = {}) {
  const taskId = acpTaskIdOf(sid);
  let stopped = false;
  let es = null;
  let timer = null;

  async function connect() {
    if (stopped) return;
    try {
      const r = await acpApi('/api/v1/sse-ticket', { method: 'POST', body: {} });
      if (stopped || !r || !r.ticket) return;
      es = new EventSource(`/acp/api/v1/tasks/${encodeURIComponent(taskId)}/events/stream?ticket=${encodeURIComponent(r.ticket)}`);
      es.onopen = () => { if (!stopped) onState?.('open'); };
      es.onmessage = (ev) => {
        if (stopped) return;
        try { onEvent?.(JSON.parse(ev.data)); } catch { onEvent?.({}); }
      };
      es.onerror = () => {
        if (es) { try { es.close(); } catch {} es = null; }
        if (stopped) return;
        onState?.('closed');
        timer = setTimeout(connect, 3000);
      };
    } catch (e) {
      if (stopped) return;
      onState?.('closed', e);
      timer = setTimeout(connect, 4000);
    }
  }
  connect();
  return {
    close() {
      stopped = true;
      clearTimeout(timer);
      if (es) { try { es.close(); } catch {} es = null; }
    },
  };
}

async function acpSend(sid, text, attachments = []) {
  const taskId = acpTaskIdOf(sid);
  return acpApi(`/api/v1/tasks/${encodeURIComponent(taskId)}/prompt`, {
    method: 'POST',
    body: {
      text: text || '(附件)',
      ...(attachments && attachments.length ? { attachments } : {}),
    },
  });
}

async function acpCancel(sid) {
  const taskId = acpTaskIdOf(sid);
  return acpApi(`/api/v1/tasks/${encodeURIComponent(taskId)}/cancel`, {
    method: 'POST',
    body: {},
  });
}

async function acpRespondPermission(taskId, requestId, optionId) {
  return acpApi(`/api/v1/tasks/${encodeURIComponent(taskId)}/permissions/${encodeURIComponent(requestId)}`, {
    method: 'POST',
    body: { optionId },
  });
}

function acpEventsToMessages(events) {
  const out = [];
  for (const ev of (events || [])) {
    const d = parseEventData(ev);
    const id = 'acp-ev-' + (ev.id ?? ev.seq ?? out.length);
    const time = ev.created_at || '';
    if (ev.type === 'user_message') {
      out.push({ id, role: 'user', text: d.text || '', blocks: [], time });
    } else if (ev.type === 'assistant_message') {
      out.push({ id, role: 'assistant', text: d.text || '', blocks: [], time });
    } else if (ev.type === 'tool_call') {
      out.push({
        id,
        role: 'assistant',
        text: '',
        blocks: [{ type: 'tool-call', callId: d.id || id, name: d.title || d.name || 'tool' }],
        time,
      });
    } else if (ev.type === 'system_message') {
      const txt = [d.title ? `**${d.title}**` : '', d.body || ''].filter(Boolean).join('\n');
      if (txt) out.push({ id, role: 'assistant', text: txt, blocks: [], time });
    } else if (ev.type === 'collaboration_prompt') {
      const body = String(d.text || '').split('\n').map(l => `> ${l}`).join('\n');
      if (body) out.push({ id, role: 'assistant', text: `> **子任务回传**\n${body}`, blocks: [], time });
    } else if (ev.type === 'prompt_error') {
      out.push({ id, role: 'assistant', text: `⚠️ ${d.message || d.error || '执行出错'}`, blocks: [], time });
    }
  }
  return out;
}

async function loadAcpSessionData(sid) {
  const taskId = acpTaskIdOf(sid);
  const [evRes, snap] = await Promise.all([
    acpApi(`/api/v1/tasks/${encodeURIComponent(taskId)}/events?thinking=0&limit=150`),
    acpApi(`/api/v1/tasks/${encodeURIComponent(taskId)}/snapshot`),
  ]);
  const events = (evRes && evRes.events) || [];
  const messages = acpEventsToMessages(events);
  const rt = (snap && snap.runtime) || {};
  const busy = !!rt.busy || !!(rt.streaming && (rt.streaming.assistant || rt.streaming.thinking));
  const t = (snap && snap.task) || {};
  return {
    messages,
    busy,
    model: t.model || '',
    cwd: t.cwdDisplay || t.cwd || '',
    contextUsage: rt.contextUsage || null,
    pendingPermissions: rt.pendingPermissions || [],
    lastEventSeq: t.lastEventSeq || 0,
  };
}

function mapAcpChildStatus(t) {
  const wf = String(t.workflow_status || '').toLowerCase();
  if (wf === 'running' || wf === 'busy' || wf === 'in_progress' || wf === 'working') return 'running';
  if (wf === 'failed' || wf === 'error' || wf === 'cancelled') return 'failed';
  return 'completed';
}

async function loadAcpSubagentsFor(sid) {
  const parentTaskId = acpTaskIdOf(sid);
  const raw = await acpApi('/api/v1/tasks');
  const all = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.tasks) ? raw.tasks : []);
  state.acpAllTasks = all;
  return all
    .filter(t => t && !t.deleted_at && t.parent_id === parentTaskId)
    .map(t => ({
      sessionId: 'acp:' + t.id,
      parentSessionId: sid,
      title: `[${t.agentId || 'acp'}] ${(t.title && t.title !== t.id) ? t.title : t.id.slice(0, 8)}`,
      desc: t.model || '',
      mode: 'continuable',
      status: mapAcpChildStatus(t),
      startedAt: Date.parse(t.created_at || '') || 0,
      lastActivityAt: Date.parse(t.last_active_at || t.created_at || '') || 0,
    }));
}

async function loadAcpSubagentMessages(childSid) {
  const taskId = acpTaskIdOf(childSid);
  const evRes = await acpApi(`/api/v1/tasks/${encodeURIComponent(taskId)}/events?thinking=0&limit=150`);
  return acpEventsToMessages((evRes && evRes.events) || []);
}

export {
  ACP_PRESET_MODELS,
  ACP_THOUGHT_LEVELS,
  ACP_TOKEN_KEY,
  acpApi,
  acpCancel,
  acpEventsToMessages,
  acpModelSupportsLevel,
  acpOpenStream,
  acpRespondPermission,
  acpSend,
  acpSetMode,
  acpSetModel,
  acpTaskIdOf,
  acpTaskMeta,
  acpToken,
  acpUploadAttachment,
  createAcpTask,
  formatQuotaSub,
  isAcpSession,
  loadAcpSessionData,
  loadAcpSubagentMessages,
  loadAcpSubagentsFor,
  loadAcpTasks,
  loadQuota,
  normPath,
  setAcpToken,
};
