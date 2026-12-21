// agent-bridge.mjs - local HTTP bridge in front of herdr's CLI.
// Phase-2 lab: read panes + send input, plus a small built-in UI.
// Binds 127.0.0.1 only. Bearer token (header or ?token=) except / and /health.
import http from "node:http";
import net from "node:net";
import { execFile, spawn } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, lstatSync, statSync, renameSync, cpSync, copyFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, basename, resolve } from "node:path";
import { homedir, networkInterfaces } from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));
const HERDR = process.env.HERDR_BIN || join(process.env.LOCALAPPDATA || "", "Programs", "herdr", "herdr.exe");
const UI_FILE = process.env.UI_FILE || join(HERE, "ui.html");
const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT || 18888);
const TOKEN = process.env.BRIDGE_TOKEN || "";
if (!TOKEN && process.env.ALLOW_NO_AUTH !== "1") {
  console.error("BRIDGE_TOKEN is required (or explicitly set ALLOW_NO_AUTH=1)");
  process.exit(1);
}

function run(args, timeout = 20000) {
  return new Promise((resolve, reject) => {
    execFile(HERDR, args, { timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, out, errOut) => {
      if (err) {
        const e = new Error((errOut && errOut.trim()) || err.message);
        e.code = err.code;
        return reject(e);
      }
      resolve(out);
    });
  });
}

const CLAUDE_ROOT = join(process.env.USERPROFILE || homedir(), ".claude", "projects");
const GEMINI_HOME = join(process.env.USERPROFILE || homedir(), ".gemini");
const AGY_BRAIN_ROOTS = [
  join(GEMINI_HOME, "antigravity-cli", "brain"),
  join(GEMINI_HOME, "antigravity", "brain"),
];
const GEMINI_TMP_ROOT = join(GEMINI_HOME, "tmp");
const SUPPORTED_AGENT_KINDS = new Set(["claude", "agy", "gemini"]);

// ---- DSH chat: one persisted headless session per pane, driven by this bridge ----
const DSH_CHAT_FILE = join(process.env.LOCALAPPDATA || "", "agents-bridge", "dsh-chat.json");
const DSH_BIN = join(process.env.APPDATA || "", "npm", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
// Terminal chats run in an isolated DSH home so their sessions/workspaces never
// show up in the mobile gateway (the one the PWA session list reads).
const MAIN_DSH_HOME = process.env.DSH_HOME || join(process.env.USERPROFILE || homedir(), ".dsh");
const TERM_DSH_HOME = process.env.AGENTS_DSH_HOME || join(process.env.LOCALAPPDATA || "", "agents-bridge", "dsh-home");
function ensureTermDshHome() {
  try {
    mkdirSync(join(TERM_DSH_HOME, "profiles"), { recursive: true });
    const profSrc = join(MAIN_DSH_HOME, "profiles", "headless");
    const profDst = join(TERM_DSH_HOME, "profiles", "headless");
    if (existsSync(profSrc) && !existsSync(profDst)) cpSync(profSrc, profDst, { recursive: true });
    for (const f of [".env", ".credentials.yaml"]) {
      const s = join(MAIN_DSH_HOME, f);
      const d = join(TERM_DSH_HOME, f);
      if (existsSync(s) && !existsSync(d)) copyFileSync(s, d);
    }
  } catch {}
}
const DSH_MAX_MESSAGES = 200;
const DSH_MAX_CONCURRENT = 1;
const DSH_TIMEOUT_MS = 5 * 60 * 1000;
const dshChildren = new Map(); // pane -> { child, timer, stopped }
const dshQueue = [];
const dshTurns = new Map(); // pane -> { seq, events: [], subs: Set<res> }
let dshRunning = 0;

// `dsh --profile headless` natively accepts these presets. Keep the allow-list
// in one place so /send, /permission and /state always agree.
const DSH_PERMISSION_MODES = new Set(["workspace-write", "danger-full-access"]);
const DSH_DEFAULT_PERMISSION = "workspace-write";
function normDshPermission(v) {
  const s = String(v == null ? "" : v).trim().toLowerCase();
  return DSH_PERMISSION_MODES.has(s) ? s : "";
}
function dshPermissionOf(entry) {
  return normDshPermission(entry && entry.permissionMode) || DSH_DEFAULT_PERMISSION;
}

const acceptedDsh = new Map();

function dshTurnState(pane) {
  let t = dshTurns.get(pane);
  if (!t) { t = { seq: Date.now() * 1000, events: [], subs: new Set() }; dshTurns.set(pane, t); }
  return t;
}
function dshEmit(pane, ev) {
  if (!pane) return;
  const t = dshTurnState(pane);
  ev = { ...ev, seq: ++t.seq };
  t.events.push(ev);
  if (t.events.length > 500) t.events.shift();
  const line = JSON.stringify(ev) + "\n";
  for (const sub of t.subs) {
    try { sub.write(line); } catch {}
  }
}
let dshStore = {};
try { dshStore = JSON.parse(readFileSync(DSH_CHAT_FILE, "utf8")) || {}; } catch { dshStore = {}; }
function saveDshStore() {
  try {
    for (const e of Object.values(dshStore)) {
      if (Array.isArray(e.messages) && e.messages.length > DSH_MAX_MESSAGES) e.messages = e.messages.slice(-DSH_MAX_MESSAGES);
    }
    mkdirSync(dirname(DSH_CHAT_FILE), { recursive: true });
    const tmp = DSH_CHAT_FILE + ".tmp";
    writeFileSync(tmp, JSON.stringify(dshStore));
    renameSync(tmp, DSH_CHAT_FILE);
  } catch {}
}
const interruptedDshEntries = Object.values(dshStore).filter((entry) => entry?.busy === true);
for (const entry of interruptedDshEntries) entry.busy = false;
if (interruptedDshEntries.length) saveDshStore();

function killTree(pid, child) {
  if (!pid) return;
  const fallback = () => {
    try { child.kill(); } catch {}
    child.stdout.destroy();
    child.stderr.destroy();
  };
  if (process.platform === "win32") {
    execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, (err) => {
      if (err) fallback();
    });
  } else {
    fallback();
  }
}

function cancelDshWork(pane) {
  for (let i = dshQueue.length - 1; i >= 0; i--) {
    if (dshQueue[i].pane === pane) dshQueue.splice(i, 1);
  }
  const rec = dshChildren.get(pane);
  if (rec && !rec.stopped) {
    rec.stopped = true;
    killTree(rec.child.pid, rec.child);
  }
  return rec;
}

function dshTurn(entry, text, pane, onEvent) {
  return new Promise((resolve) => {
    const args = [DSH_BIN, "--profile", "headless", "--json"];
    // Pass the per-pane preset before the positional prompt text.
    const perm = normDshPermission(entry && entry.permissionMode);
    if (perm) args.push("--permission-mode", perm);
    if (entry.sessionId) args.push("--session-id", entry.sessionId);
    args.push(text);
    let child;
    try {
      ensureTermDshHome();
      child = spawn(process.execPath, args, { cwd: entry.cwd || process.cwd(), windowsHide: true, env: { ...process.env, DSH_HOME: TERM_DSH_HOME } });
    } catch (e) {
      return resolve({ text: "", sid: "", err: String(e), code: -1, stopped: false });
    }
    let buf = "";
    let err = "";
    let sid = "";
    let final = null;
    let timedOut = false;
    const handle = (o) => {
      if (!o || typeof o !== "object") return;
      if (o.type === "session" && o.sessionId) sid = o.sessionId;
      if (o.type === "final") final = o;
      if (onEvent) { try { onEvent(o); } catch {} }
    };
    const rec = { child, stopped: false };
    if (pane) dshChildren.set(pane, rec);
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid, child);
    }, DSH_TIMEOUT_MS);
    child.stdout.on("data", (d) => {
      buf += d.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, "");
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        try { handle(JSON.parse(line)); } catch {}
      }
    });
    child.stderr.on("data", (d) => { err += d.toString("utf8"); });
    child.on("error", (e) => {
      clearTimeout(timer);
      if (dshChildren.get(pane) === rec) dshChildren.delete(pane);
      resolve({ text: "", sid, err: String(e), code: -1, stopped: !!rec.stopped });
    });
    child.on("close", (code) => {
      if (buf.trim()) { try { handle(JSON.parse(buf)); } catch {} }
      clearTimeout(timer);
      if (dshChildren.get(pane) === rec) dshChildren.delete(pane);
      if (timedOut) err = (err ? err + "\n" : "") + "timeout after " + Math.round(DSH_TIMEOUT_MS / 60000) + " min";
      resolve({ text: (final && final.text) || "", sid, err, code, stopped: !!rec.stopped });
    });
  });
}

const notifyFile = join(dirname(DSH_CHAT_FILE), "notify-pref.json");
let notifyEnabled = true;
try { notifyEnabled = JSON.parse(readFileSync(notifyFile, "utf8")).enabled !== false; } catch {}

async function notifyDshDone(job, message, failed) {
  if (!notifyEnabled || job.notified) return;
  job.notified = true;
  try {
    const { url, secret } = JSON.parse(readFileSync(join(MAIN_DSH_HOME, "webpush.json"), "utf8"));
    if (typeof url !== "string" || !url.trim() || typeof secret !== "string" || !secret.trim()) return;
    const sessionId = "term:" + job.pane;
    await fetch(url, {
      method: "POST", signal: AbortSignal.timeout(5000),
      headers: { "content-type": "application/json", "x-push-secret": secret },
      body: JSON.stringify({
        sessionId, kind: failed ? "failed" : "done", tag: "dsh-done-" + sessionId + "-" + Date.now(),
        title: "终端 DSH · " + (failed ? "失败" : "已完成"),
        body: message.trim().slice(0, 200),
      }),
    });
  } catch {} // 未配置或推送服务不可用时不影响对话
}

function drainDshQueue() {
  if (dshRunning >= DSH_MAX_CONCURRENT) return;
  const job = dshQueue.shift();
  if (!job) return;
  dshRunning++;
  (async () => {
    try {
      const isCurrent = () => dshStore[job.pane] === job.entry;
      const emit = (ev) => { if (isCurrent()) dshEmit(job.pane, ev); };
      let r = await dshTurn(job.entry, job.text, job.pane, emit);
      if (!isCurrent()) return;
      // Sessions created before the isolated DSH home existed are unknown there;
      // retry once without --session-id so the pane keeps working.
      if (!r.stopped && r.err && /does not exist/i.test(r.err) && /session/i.test(r.err) && job.entry.sessionId) {
        delete job.entry.sessionId;
        saveDshStore();
        r = await dshTurn(job.entry, job.text, job.pane, emit);
      }
      if (!isCurrent()) return;
      if (r.sid) job.entry.sessionId = r.sid;
      if (r.text) {
        job.entry.messages.push({ role: "assistant", text: r.text, time: new Date().toISOString() });
      } else {
        const msg = r.stopped ? "\u5DF2\u505C\u6B62" : ((r.err || "").trim() || ("exit " + r.code));
        job.entry.error = msg.slice(0, 4000);
        job.entry.messages.push({ role: "assistant", text: "\u26A0\uFE0F " + msg, time: new Date().toISOString() });
      }
      job.entry.busy = false;
      saveDshStore();
      const message = job.entry.messages.at(-1);
      dshEmit(job.pane, { type: "done", message });
      void notifyDshDone(job, message.text, !r.text || !!r.code);
    } catch (err) {
      console.error("DSH job failed", err);
      if (dshStore[job.pane] === job.entry) {
        job.entry.busy = false;
        job.entry.error = "DSH job failed";
        saveDshStore();
        dshEmit(job.pane, { type: "done", message: null });
        void notifyDshDone(job, job.entry.error, true);
      }
    } finally {
      dshRunning = Math.max(0, dshRunning - 1);
      drainDshQueue();
    }
  })();
}

function enqueueDsh(entry, text, pane) {
  dshQueue.push({ entry, text, pane });
  drainDshQueue();
}

function encodeProjectDir(cwd) {
  return String(cwd || "").replace(/[\\/:]/g, "-");
}

function findSessionFile(cwd, sid) {
  if (!sid) return "";
  const name = sid + ".jsonl";
  const cands = [];
  if (cwd) cands.push(join(CLAUDE_ROOT, encodeProjectDir(cwd), name));
  try {
    for (const d of readdirSync(CLAUDE_ROOT)) cands.push(join(CLAUDE_ROOT, d, name));
  } catch {}
  for (const p of cands) {
    try { if (existsSync(p)) return p; } catch {}
  }
  return "";
}

function findAgyTranscript(sid) {
  if (!sid) return "";
  for (const root of AGY_BRAIN_ROOTS) {
    const p = join(root, sid, ".system_generated", "logs", "transcript.jsonl");
    try { if (existsSync(p)) return p; } catch {}
  }
  return "";
}

const agyPaneSession = new Map(); // pane -> sid
const lastPromptByTarget = new Map(); // target -> { text, at }

// shortcut: heuristic match when herdr omits agent_session; upgrade if herdr exposes native agy session_id
function findAgyTranscriptFallback(pane, agentName, cwd) {
  if (pane && agyPaneSession.has(pane)) {
    const cached = findAgyTranscript(agyPaneSession.get(pane));
    if (cached) return { sid: agyPaneSession.get(pane), file: cached };
    agyPaneSession.delete(pane);
  }
  const root = AGY_BRAIN_ROOTS[0];
  let dirs = [];
  try {
    for (const d of readdirSync(root)) {
      const p = join(root, d, ".system_generated", "logs", "transcript.jsonl");
      try {
        const st = statSync(p);
        if (st.isFile()) dirs.push({ sid: d, file: p, mtime: st.mtimeMs });
      } catch {}
    }
  } catch { return null; }
  dirs.sort((a, b) => b.mtime - a.mtime);
  const used = new Set();
  for (const [k, v] of agyPaneSession.entries()) if (k !== pane) used.add(v);
  const prompt = lastPromptByTarget.get(agentName) || lastPromptByTarget.get(pane);
  const normCwd = String(cwd || "").replace(/[\\/]+$/, "").toLowerCase();
  for (const item of dirs.slice(0, 12)) {
    if (used.has(item.sid)) continue;
    let head = "";
    try { head = readFileSync(item.file, "utf8").slice(0, 16384); } catch { continue; }
    if (prompt && prompt.text) {
      const escaped = JSON.stringify(prompt.text).slice(1, -1);
      if (head.includes(prompt.text) || head.includes(escaped)) {
        if (pane) agyPaneSession.set(pane, item.sid);
        return item;
      }
    }
    if (normCwd && Date.now() - item.mtime < 30 * 60 * 1000) {
      const normHead = head.replace(/\\\\/g, "\\").toLowerCase();
      if (normHead.includes("workspace: " + normCwd)) {
        if (pane) agyPaneSession.set(pane, item.sid);
        return item;
      }
    }
  }
  return null;
}

function findGeminiSessionFile(sid) {
  if (!sid) return "";
  const prefix = sid.slice(0, 8);
  try {
    for (const d of readdirSync(GEMINI_TMP_ROOT)) {
      const chatsDir = join(GEMINI_TMP_ROOT, d, "chats");
      if (!existsSync(chatsDir)) continue;
      for (const f of readdirSync(chatsDir)) {
        if (!f.endsWith(".json")) continue;
        if (f.includes(sid) || (prefix && f.includes(prefix))) return join(chatsDir, f);
      }
    }
  } catch {}
  return "";
}

function stripUserRequestTags(raw) {
  const s = String(raw || "");
  const m = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  return (m ? m[1] : s).trim();
}

function normalizeAgyTranscript(lines, limit) {
  const out = [];
  for (const line of lines) {
    if (!line) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const time = o.created_at || o.timestamp || "";
    if (o.type === "USER_INPUT") {
      const text = stripUserRequestTags(o.content || o.text || "");
      if (text) out.push({ role: "user", text, time });
    } else if (o.type === "PLANNER_RESPONSE" || o.type === "ASSISTANT_RESPONSE" || o.type === "MODEL_RESPONSE") {
      const text = String(o.response || o.content || o.text || "").trim();
      const tools = Array.isArray(o.tool_calls)
        ? o.tool_calls.map((tc) => ({ name: tc.name || "tool", input: summarizeInput(tc.args || tc.input) }))
        : [];
      if (text || tools.length) out.push({ role: "assistant", text, tools, time });
    }
  }
  return out.slice(-limit);
}

function normalizeGeminiJson(raw, limit) {
  let j;
  try { j = JSON.parse(raw); } catch { return []; }
  const msgs = Array.isArray(j && j.messages) ? j.messages : [];
  const out = [];
  for (const m of msgs) {
    if (!m || typeof m !== "object") continue;
    const t = String(m.type || m.role || "").toLowerCase();
    const time = m.timestamp || m.time || "";
    let text = "";
    if (typeof m.content === "string") text = m.content.trim();
    else if (Array.isArray(m.content)) {
      text = m.content.map((b) => (typeof b === "string" ? b : (b && b.text) || "")).join("\n").trim();
    } else if (typeof m.text === "string") text = m.text.trim();
    if (t === "user") {
      if (text) out.push({ role: "user", text, time });
    } else if (t === "gemini" || t === "assistant" || t === "model") {
      const tools = Array.isArray(m.toolCalls)
        ? m.toolCalls.map((tc) => ({ name: tc.name || "tool", input: summarizeInput(tc.args || tc.input) }))
        : [];
      if (text || tools.length) out.push({ role: "assistant", text, tools, time });
    }
  }
  return out.slice(-limit);
}

async function readPaneRecent(paneId, lines = "120") {
  try {
    return await run(["pane", "read", paneId, "--lines", String(lines), "--source", "recent-unwrapped"]);
  } catch {
    return await run(["pane", "read", paneId, "--lines", String(lines), "--source", "recent"]);
  }
}

async function startInteractiveAgent(paneId, kind, tabNumber, customName) {
  const k = String(kind || "claude").trim().toLowerCase();
  if (!SUPPORTED_AGENT_KINDS.has(k)) {
    throw new Error("unsupported agent kind: " + k);
  }
  const prefix = k === "agy" ? "gemini" : k;
  let name = customName || (prefix + "-" + (tabNumber || "x"));
  try {
    await run(["agent", "start", name, "--kind", k, "--pane", paneId]);
  } catch (e) {
    if (!/agent_name_taken/.test(String((e && e.message) || e))) throw e;
    name = name + "-" + Date.now().toString(36).slice(-4);
    await run(["agent", "start", name, "--kind", k, "--pane", paneId]);
  }
  return { name, kind: k };
}

function summarizeInput(input) {
  try {
    const s = typeof input === "string" ? input : JSON.stringify(input);
    return s.length > 400 ? s.slice(0, 400) + "\u2026" : s;
  } catch { return ""; }
}

function normalizeChat(lines, limit) {
  const out = [];
  for (const line of lines) {
    if (!line) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.type !== "user" && o.type !== "assistant") continue;
    const m = o.message || {};
    const content = m.content;
    const time = o.timestamp || "";
    if (o.type === "user") {
      if (typeof content === "string") {
        out.push({ role: "user", text: content, time });
      } else if (Array.isArray(content)) {
        const texts = content.filter((b) => b && b.type === "text").map((b) => b.text || "").join("\n").trim();
        const results = content.filter((b) => b && b.type === "tool_result").length;
        if (texts) out.push({ role: "user", text: texts, time });
        else if (results) out.push({ role: "tool", text: "(" + results + " tool result)", time });
      }
    } else {
      const blocks = Array.isArray(content) ? content : [];
      const texts = blocks.filter((b) => b && b.type === "text").map((b) => b.text || "").join("\n").trim();
      const tools = blocks.filter((b) => b && b.type === "tool_use").map((b) => ({ name: b.name || "tool", input: summarizeInput(b.input) }));
      if (texts || tools.length) out.push({ role: "assistant", text: texts, tools, time });
    }
  }
  return out.slice(-limit);
}

// Cache the endpoint maximum so callers can vary limit without reparsing.
const historyCache = new Map();
function readHistory(file, claude, limit) {
  const { mtimeMs, size } = statSync(file);
  let hit = historyCache.get(file);
  if (!hit || hit.mtimeMs !== mtimeMs || hit.size !== size || hit.claude !== claude) {
    const raw = readFileSync(file, "utf8");
    const messages = claude ? normalizeChat(raw.split(/\r?\n/), 500)
      : file.endsWith(".json") ? normalizeGeminiJson(raw, 500)
      : normalizeAgyTranscript(raw.split(/\r?\n/), 500);
    hit = { mtimeMs, size, claude, messages };
    historyCache.set(file, hit);
    if (historyCache.size > 32) historyCache.delete(historyCache.keys().next().value);
  }
  return hit.messages.slice(-limit);
}

function readBody(req, limit = 65536) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function send(res, code, body, type = "application/json; charset=utf-8") {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  res.writeHead(code, { "content-type": type, "content-length": buf.length, "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" });
  res.end(buf);
}

const LAN_PORT = Number(process.env.LAN_PORT || 8443);
const LAN_REFRESH_SCRIPT = resolve(HERE, "..", "lan-refresh.ps1");
const LAN_IPS_FILE = join(process.env.LOCALAPPDATA || "", "agents-bridge", "lan-ips.txt");
let lanEnsureInFlight = null;
let lanEnsureLast = { key: null, at: 0, result: null };

function getLocalLanIps() {
  const ips = new Set();
  const nets = networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const info of list || []) {
      if (info.family !== "IPv4" || info.internal) continue;
      if (/^(127\.|169\.254\.|198\.1[89]\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(info.address)) continue;
      ips.add(info.address);
    }
  }
  return [...ips].sort();
}

function probeLocalPort(port, timeout = 500) {
  return new Promise((resolvePort) => {
    const sock = net.connect({ host: "127.0.0.1", port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      resolvePort(ok);
    };
    sock.setTimeout(timeout);
    sock.once("connect", () => finish(true));
    sock.once("timeout", () => finish(false));
    sock.once("error", () => finish(false));
  });
}

async function ensureLanServer() {
  const ips = getLocalLanIps();
  const key = ips.join(",");
  let prev = "";
  try { prev = readFileSync(LAN_IPS_FILE, "utf8").trim(); } catch {}
  const listening = await probeLocalPort(LAN_PORT);
  if (listening && key && key === prev) {
    return { ok: true, listening: true, refreshed: false, ips, port: LAN_PORT };
  }
  if (lanEnsureInFlight) return lanEnsureInFlight;
  if (lanEnsureLast.key === key && Date.now() - lanEnsureLast.at < 15000 && lanEnsureLast.result) {
    return { ...lanEnsureLast.result, cached: true };
  }
  if (!existsSync(LAN_REFRESH_SCRIPT)) {
    return { ok: false, listening, refreshed: false, ips, port: LAN_PORT, error: "lan-refresh.ps1 not found" };
  }
  lanEnsureInFlight = (async () => {
    try {
      await new Promise((resolveExec, rejectExec) => {
        execFile(
          "powershell.exe",
          ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", LAN_REFRESH_SCRIPT],
          { timeout: 25000, windowsHide: true },
          (err, _out, errOut) => {
            if (err) rejectExec(new Error((errOut && errOut.trim()) || err.message));
            else resolveExec();
          }
        );
      });
      let up = false;
      for (let i = 0; i < 5; i++) {
        up = await probeLocalPort(LAN_PORT);
        if (up) break;
        await new Promise((r) => setTimeout(r, 300));
      }
      const res = { ok: Boolean(up), listening: up, refreshed: true, ips: getLocalLanIps(), port: LAN_PORT };
      lanEnsureLast = { key, at: Date.now(), result: res };
      return res;
    } catch (e) {
      const up = await probeLocalPort(LAN_PORT);
      const res = { ok: false, listening: up, refreshed: false, ips, port: LAN_PORT, error: String((e && e.message) || e) };
      lanEnsureLast = { key, at: Date.now(), result: res };
      return res;
    } finally {
      lanEnsureInFlight = null;
    }
  })();
  return lanEnsureInFlight;
}

function unauthorized(req, url) {
  if (!TOKEN) return false;
  const h = req.headers["authorization"] || "";
  if (h === `Bearer ${TOKEN}`) return false;
  if (url && url.searchParams.get("token") === TOKEN) return false;
  return true;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  try {
    if (url.pathname === "/health") {
      return send(res, 200, JSON.stringify({ ok: true, service: "agent-bridge", herdr: HERDR }));
    }
    if (url.pathname === "/" || url.pathname === "/index.html") {
      return send(res, 200, readFileSync(UI_FILE), "text/html; charset=utf-8");
    }
    if (url.pathname === "/favicon.ico") {
      res.writeHead(204).end();
      return;
    }
    if (unauthorized(req, url)) {
      return send(res, 401, JSON.stringify({ error: "unauthorized" }));
    }
    if (req.method === "POST" && url.pathname === "/lan/ensure") {
      return send(res, 200, JSON.stringify(await ensureLanServer()));
    }
    if (req.method === "GET" && url.pathname === "/snapshot") {
      return send(res, 200, await run(["api", "snapshot"]));
    }
    if (req.method === "GET" && url.pathname === "/panes") {
      return send(res, 200, await run(["pane", "list"]), "text/plain; charset=utf-8");
    }
    if (req.method === "GET" && url.pathname === "/agents") {
      return send(res, 200, await run(["agent", "list"]), "text/plain; charset=utf-8");
    }
    if (req.method === "GET" && url.pathname === "/fs/listing") {
      // 只读目录列表：DSH 桌面端插件关闭 / 凭据失效时，给 PWA 文件抽屉兜底。
      // path 为空时用 bridge 自己的工作目录；最多返回 300 条（目录在前、按名称排序）。
      const raw = (url.searchParams.get("path") || "").trim();
      const resolvedDir = resolve(raw || process.cwd());
      let dirents;
      try {
        dirents = readdirSync(resolvedDir, { withFileTypes: true });
      } catch (e) {
        return send(res, 400, JSON.stringify({ ok: false, error: String((e && e.message) || e) }));
      }
      const entries = [];
      let statCount = 0;
      for (const isDirectory of [true, false]) {
        for (const d of dirents) {
          if (statCount >= 400) break;
          if (d.isSymbolicLink() || (isDirectory ? !d.isDirectory() : !d.isFile())) continue;
          statCount++;
          const fullPath = join(resolvedDir, d.name);
          let st;
          try { st = lstatSync(fullPath); } catch { continue; }   // 权限/竞态/断链：读不到就过滤掉
          const isDir = st.isDirectory();
          if (!isDir && !st.isFile()) continue;                  // 管道、设备等特殊文件不展示
          entries.push({ name: d.name, path: fullPath, isDir, size: isDir ? 0 : (st.size || 0) });
        }
      }
      entries.sort((a, b) => (Number(b.isDir) - Number(a.isDir))
        || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
      return send(res, 200, JSON.stringify({
        ok: true,
        path: resolvedDir,
        parent: dirname(resolvedDir),
        entries: entries.slice(0, 300),
      }));
    }
    if (req.method === "GET" && url.pathname === "/pane") {
      const id = url.searchParams.get("id");
      if (!id) return send(res, 400, JSON.stringify({ error: "id required" }));
      const lines = url.searchParams.get("lines") || "160";
      let out;
      try {
        out = await run(["pane", "read", id, "--lines", lines, "--source", "recent-unwrapped"]);
      } catch {
        out = await run(["pane", "read", id, "--lines", lines, "--source", "recent"]);
      }
      return send(res, 200, out, "text/plain; charset=utf-8");
    }
    if (req.method === "POST" && url.pathname === "/send") {
      const body = JSON.parse((await readBody(req)) || "{}");
      if (!body.pane) return send(res, 400, JSON.stringify({ error: "pane required" }));
      if (typeof body.text !== "string") return send(res, 400, JSON.stringify({ error: "text required" }));
      await run(["pane", "send-text", body.pane, body.text]);
      if (body.enter !== false) await run(["pane", "send-keys", body.pane, "enter"]);
      return send(res, 200, JSON.stringify({ ok: true }));
    }
    if (req.method === "POST" && url.pathname === "/keys") {
      const body = JSON.parse((await readBody(req)) || "{}");
      if (!body.pane || !Array.isArray(body.keys) || !body.keys.length) {
        return send(res, 400, JSON.stringify({ error: "pane and keys required" }));
      }
      await run(["pane", "send-keys", body.pane, ...body.keys.map(String)]);
      return send(res, 200, JSON.stringify({ ok: true }));
    }
    if (req.method === "POST" && url.pathname === "/prompt") {
      const body = JSON.parse((await readBody(req)) || "{}");
      if (!body.target || typeof body.text !== "string") {
        return send(res, 400, JSON.stringify({ error: "target and text required" }));
      }
      const args = ["agent", "prompt", body.target, body.text];
      if (body.wait) args.push("--wait");
      await run(args);
      lastPromptByTarget.set(String(body.target), { text: body.text.trim(), at: Date.now() });
      return send(res, 200, JSON.stringify({ ok: true }));
    }
    if (req.method === "POST" && url.pathname === "/agent/start") {
      const body = JSON.parse((await readBody(req)) || "{}");
      if (!body.pane) return send(res, 400, JSON.stringify({ error: "pane required" }));
      const kind = String(body.kind || "claude").trim().toLowerCase();
      if (!SUPPORTED_AGENT_KINDS.has(kind)) {
        return send(res, 400, JSON.stringify({ error: "unsupported agent kind: " + kind }));
      }
      const snap = JSON.parse(await run(["api", "snapshot"])).result.snapshot;
      const p = (snap.panes || []).find((x) => x.pane_id === body.pane) || {};
      const t = (snap.tabs || []).find((x) => x.tab_id === p.tab_id) || {};
      const resStart = await startInteractiveAgent(body.pane, kind, t.number, body.name);
      return send(res, 200, JSON.stringify({ ok: true, name: resStart.name, kind: resStart.kind }));
    }
    if (req.method === "POST" && url.pathname === "/tab/create") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const cwd = body.cwd;
      if (!cwd) return send(res, 400, JSON.stringify({ error: "cwd required" }));
      const label = body.label || basename(cwd) || "term";
      const startKind = typeof body.startKind === "string"
        ? body.startKind.trim().toLowerCase()
        : (body.startAgent === true ? "claude" : "");
      if (startKind && startKind !== "dsh" && !SUPPORTED_AGENT_KINDS.has(startKind)) {
        return send(res, 400, JSON.stringify({ error: "unsupported startKind: " + startKind }));
      }
      let before = JSON.parse(await run(["api", "snapshot"])).result.snapshot;
      let beforeTabs = new Set((before.tabs || []).map((t) => t.tab_id));
      try {
        await run(["tab", "create", "--cwd", cwd, "--label", label, "--no-focus"]);
      } catch (e) {
        // Fresh herdr server (e.g. right after reboot) has no workspace; create one and retry.
        if (!/workspace_not_found|no active workspace/i.test(String((e && e.message) || e))) throw e;
        await run(["workspace", "create", "--cwd", cwd, "--label", label, "--no-focus"]);
        before = JSON.parse(await run(["api", "snapshot"])).result.snapshot;
        beforeTabs = new Set((before.tabs || []).map((t) => t.tab_id));
        await run(["tab", "create", "--cwd", cwd, "--label", label, "--no-focus"]);
      }
      const after = JSON.parse(await run(["api", "snapshot"])).result.snapshot;
      const tab = (after.tabs || []).find((t) => !beforeTabs.has(t.tab_id));
      if (!tab) return send(res, 500, JSON.stringify({ error: "tab created but not found in snapshot" }));
      const pane = (after.panes || []).find((p) => p.tab_id === tab.tab_id);
      let started = false;
      let startErr = "";
      if (pane && startKind === "dsh") {
        dshStore[pane.pane_id] = { cwd: pane.cwd || cwd, sessionId: "", messages: [], busy: false, error: "", startedAt: Date.now(), permissionMode: normDshPermission(body.permissionMode) || DSH_DEFAULT_PERMISSION };
        saveDshStore();
        started = true;
      } else if (pane && startKind) {
        try {
          await startInteractiveAgent(pane.pane_id, startKind, tab.number);
          started = true;
        } catch (e) {
          const msg = String((e && e.message) || e);
          if (/agent_not_ready/.test(msg)) started = true;
          else startErr = msg;
        }
      }
      return send(res, 200, JSON.stringify({ ok: true, tabId: tab.tab_id, paneId: pane ? pane.pane_id : "", started, startKind, startErr }));
    }
    if (req.method === "GET" && url.pathname === "/chat") {
      const pane = url.searchParams.get("pane");
      const limit = Math.min(500, Number(url.searchParams.get("limit") || 200));
      let sid = url.searchParams.get("session") || "";
      let cwd = url.searchParams.get("cwd") || "";
      let agentKind = "";
      let agentName = "";
      if (!sid && pane) {
        const snap = JSON.parse(await run(["api", "snapshot"])).result.snapshot;
        const a = (snap.agents || []).find((x) => x.pane_id === pane);
        if (!a) return send(res, 404, JSON.stringify({ error: "no agent in this pane" }));
        sid = (a.agent_session && a.agent_session.value) || "";
        cwd = a.cwd || cwd;
        agentKind = String(a.agent || a.kind || "").toLowerCase();
        agentName = a.name || a.agent || "";
      }
      if (sid.includes("..") || sid.includes("/") || sid.includes("\\")) {
        return send(res, 400, JSON.stringify({ error: "invalid session id" }));
      }
      if (!sid && !pane) return send(res, 400, JSON.stringify({ error: "pane or session required" }));
      let file = "";
      let messages = [];
      if (agentKind === "agy" || agentKind === "gemini") {
        file = agentKind === "agy" ? (findAgyTranscript(sid) || findGeminiSessionFile(sid)) : (findGeminiSessionFile(sid) || findAgyTranscript(sid));
        if (!file && agentKind === "agy") {
          const fb = findAgyTranscriptFallback(pane, agentName, cwd);
          if (fb) { sid = fb.sid; file = fb.file; }
        }
      } else {
        file = findSessionFile(cwd, sid);
      }
      if (file) messages = readHistory(file, agentKind !== "agy" && agentKind !== "gemini", limit);
      if (file && (messages.length > 0 || agentKind === "claude" || !agentKind)) {
        let mtime = 0;
        try { mtime = statSync(file).mtimeMs; } catch {}
        return send(res, 200, JSON.stringify({ sessionId: sid, agent: agentKind, name: agentName, file, mtime, messages }));
      }
      if (pane && (agentKind === "agy" || agentKind === "gemini" || !sid)) {
        let paneText = "";
        try { paneText = await readPaneRecent(pane, "120"); } catch {}
        return send(res, 200, JSON.stringify({ sessionId: sid, agent: agentKind, name: agentName, file: "", fallback: "pane", paneText, messages: [] }));
      }
      return send(res, 200, JSON.stringify({ sessionId: sid, agent: agentKind, name: agentName, file: "", messages: [] }));
    }
    if (req.method === "POST" && url.pathname === "/tab/close") {
      const body = JSON.parse((await readBody(req)) || "{}");
      if (!body.tabId) return send(res, 400, JSON.stringify({ error: "tabId required" }));
      await run(["tab", "close", body.tabId]);
      return send(res, 200, JSON.stringify({ ok: true }));
    }
    if (req.method === "POST" && url.pathname === "/dsh/notify-pref") {
      const { enabled } = JSON.parse((await readBody(req)) || "{}");
      if (typeof enabled !== "boolean") return send(res, 400, JSON.stringify({ error: "enabled must be boolean" }));
      mkdirSync(dirname(notifyFile), { recursive: true });
      writeFileSync(notifyFile, JSON.stringify({ enabled }));
      notifyEnabled = enabled;
      return send(res, 200, JSON.stringify({ enabled }));
    }
    if (req.method === "GET" && url.pathname === "/dsh/state") {
      const pane = url.searchParams.get("pane") || "";
      const e = dshStore[pane];
      if (!e) return send(res, 200, JSON.stringify({ exists: false }));
      return send(res, 200, JSON.stringify({ exists: true, pane, lastEventSeq: dshTurns.get(pane)?.seq || 0, sessionId: e.sessionId || "", cwd: e.cwd || "", busy: !!e.busy, error: e.error || "", permissionMode: dshPermissionOf(e), messages: (e.messages || []).slice(-200) }));
    }
    if (req.method === "GET" && url.pathname === "/dsh/stream") {
      const pane = url.searchParams.get("pane") || "";
      if (!pane) return send(res, 400, JSON.stringify({ error: "pane required" }));
      res.writeHead(200, {
        "content-type": "application/x-ndjson; charset=utf-8",
        "cache-control": "no-cache",
        "connection": "keep-alive",
        "x-accel-buffering": "no",
        "referrer-policy": "no-referrer",
      });
      const t = dshTurnState(pane);
      for (const ev of t.events) { try { res.write(JSON.stringify(ev) + "\n"); } catch {} }
      t.subs.add(res);
      const ka = setInterval(() => { try { res.write(JSON.stringify({ type: "ping" }) + "\n"); } catch {} }, 15000);
      res.on("close", () => { clearInterval(ka); t.subs.delete(res); });
      return;
    }
    if (req.method === "POST" && url.pathname === "/dsh/start") {
      const body = JSON.parse((await readBody(req)) || "{}");
      if (!body.pane) return send(res, 400, JSON.stringify({ error: "pane required" }));
      let e = dshStore[body.pane];
      if (!e) {
        let cwd = body.cwd || "";
        if (!cwd) {
          const snap = JSON.parse(await run(["api", "snapshot"])).result.snapshot;
          const p = (snap.panes || []).find((x) => x.pane_id === body.pane);
          cwd = (p && p.cwd) || process.cwd();
        }
        e = { cwd, sessionId: "", messages: [], busy: false, error: "", startedAt: Date.now(), permissionMode: normDshPermission(body.permissionMode) || DSH_DEFAULT_PERMISSION };
        dshStore[body.pane] = e;
        saveDshStore();
      }
      return send(res, 200, JSON.stringify({ ok: true, exists: true, pane: body.pane, sessionId: e.sessionId || "", cwd: e.cwd || "", busy: !!e.busy, permissionMode: dshPermissionOf(e), messages: (e.messages || []).slice(-200) }));
    }
    if (req.method === "POST" && url.pathname === "/dsh/send") {
      const body = JSON.parse((await readBody(req)) || "{}");
      if (!body.pane || typeof body.text !== "string" || !body.text.trim()) {
        return send(res, 400, JSON.stringify({ error: "pane and text required" }));
      }
      const e = dshStore[body.pane];
      if (!e) return send(res, 404, JSON.stringify({ error: "dsh not started in this pane" }));
      const id = body.clientMessageId;
      const key = typeof id === "string" && id ? JSON.stringify([body.pane, id]) : null;
      if (key) {
        const now = Date.now();
        for (const [k, v] of acceptedDsh) {
          if (v.until > now) break;
          acceptedDsh.delete(k);
        }
        const hit = acceptedDsh.get(key);
        if (hit) return send(res, 200, hit.result);
      }
      if (e.busy) return send(res, 409, JSON.stringify({ error: "busy" }));
      const perm = normDshPermission(body.permissionMode);
      if (perm) e.permissionMode = perm;
      e.busy = true;
      e.error = "";
      e.messages.push({ role: "user", text: body.text, time: new Date().toISOString() });
      saveDshStore();
      const entry = e;
      dshTurnState(body.pane).events = [];
      enqueueDsh(entry, body.text, body.pane);
      const result = JSON.stringify({ ok: true, busy: true, permissionMode: dshPermissionOf(e) });
      if (key) {
        acceptedDsh.set(key, { until: Date.now() + 300000, result });
        if (acceptedDsh.size > 1000) acceptedDsh.delete(acceptedDsh.keys().next().value);
      }
      return send(res, 200, result);
    }
    if (req.method === "POST" && url.pathname === "/dsh/permission") {
      const body = JSON.parse((await readBody(req)) || "{}");
      if (!body.pane) return send(res, 400, JSON.stringify({ error: "pane required" }));
      const perm = normDshPermission(body.permissionMode);
      if (!perm) {
        return send(res, 400, JSON.stringify({ error: "permissionMode must be workspace-write or danger-full-access" }));
      }
      const e = dshStore[body.pane];
      if (!e) return send(res, 404, JSON.stringify({ error: "dsh not started in this pane" }));
      e.permissionMode = perm;
      saveDshStore();
      return send(res, 200, JSON.stringify({ ok: true, pane: body.pane, permissionMode: perm }));
    }
    if (req.method === "POST" && url.pathname === "/dsh/reset") {
      const body = JSON.parse((await readBody(req)) || "{}");
      if (!body.pane) return send(res, 400, JSON.stringify({ error: "pane required" }));
      const e = dshStore[body.pane];
      cancelDshWork(body.pane);
      if (e) {
        dshStore[body.pane] = { ...e, sessionId: "", messages: [], busy: false, error: "" };
        const turn = dshTurns.get(body.pane);
        if (turn) turn.events = [];
        saveDshStore();
      }
      return send(res, 200, JSON.stringify({ ok: true }));
    }
    if (req.method === "POST" && url.pathname === "/dsh/close") {
      const body = JSON.parse((await readBody(req)) || "{}");
      if (!body.pane) return send(res, 400, JSON.stringify({ error: "pane required" }));
      cancelDshWork(body.pane);
      delete dshStore[body.pane];
      const turn = dshTurns.get(body.pane);
      dshTurns.delete(body.pane);
      if (turn) {
        for (const res of turn.subs) res.end();
        turn.subs.clear();
      }
      saveDshStore();
      return send(res, 200, JSON.stringify({ ok: true }));
    }
    if (req.method === "POST" && url.pathname === "/dsh/stop") {
      const body = JSON.parse((await readBody(req)) || "{}");
      if (!body.pane) return send(res, 400, JSON.stringify({ error: "pane required" }));
      const e = dshStore[body.pane];
      if (!e) return send(res, 404, JSON.stringify({ error: "no dsh session" }));
      if (!cancelDshWork(body.pane)) {
        e.busy = false;
        dshEmit(body.pane, { type: "done", message: null });
      }
      e.error = "stopped";
      saveDshStore();
      return send(res, 200, JSON.stringify({ ok: true }));
    }
    return send(res, 404, JSON.stringify({ error: "not found" }));
  } catch (e) {
    return send(res, 500, JSON.stringify({ error: String((e && e.message) || e) }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`agent-bridge listening on http://${HOST}:${PORT} (auth=${TOKEN ? "on" : "off"})`);
});
