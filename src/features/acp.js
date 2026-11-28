import { state } from '../core/state.js';

const ACP_TOKEN_KEY = 'dsh.acp.token';

if (typeof location !== 'undefined' && typeof localStorage !== 'undefined') (() => {
  const h = location.hash || '';
  const m = /[#&]acptoken=([^&]+)/.exec(h);
  if (m) {
    try { localStorage.setItem(ACP_TOKEN_KEY, decodeURIComponent(m[1])); } catch {}
    try { history.replaceState(null, '', location.pathname + location.search); } catch {}
  }
})();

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
  const badge = agent === 'agy' ? 'Gemini' : agent === 'dsh' ? 'DSH' : agent.toUpperCase();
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

async function acpSend(sid, text) {
  const taskId = acpTaskIdOf(sid);
  return acpApi(`/api/v1/tasks/${encodeURIComponent(taskId)}/prompt`, {
    method: 'POST',
    body: { text },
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
  ACP_TOKEN_KEY,
  acpApi,
  acpCancel,
  acpEventsToMessages,
  acpRespondPermission,
  acpSend,
  acpTaskIdOf,
  acpToken,
  createAcpTask,
  isAcpSession,
  loadAcpSessionData,
  loadAcpSubagentMessages,
  loadAcpSubagentsFor,
  loadAcpTasks,
  setAcpToken,
};
