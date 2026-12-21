import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, statSync, utimesSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { runInNewContext } from 'node:vm';
import { spawnSync } from 'node:child_process';

const source = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const bridge = source('agents/bridge.mjs');
function section(code, from, to) {
  const i = code.indexOf(from), j = code.indexOf(to, i);
  assert.ok(i >= 0 && j > i, from);
  return code.slice(i, j);
}
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wave3-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('history reuses parsing across limits, invalidates on mtime or size and caps entries', t => {
  let reads = 0;
  const ctx = { statSync, readFileSync(...args) { reads++; return readFileSync(...args); } };
  const cache = runInNewContext(section(bridge, 'function normalizeChat(', 'function readBody(') + 'historyCache', ctx);
  const file = join(temp(t), 'chat.jsonl');
  const line = content => JSON.stringify({ type: 'user', message: { content } });
  const write = (text, time) => {
    writeFileSync(file, line('a') + '\n' + line(text));
    utimesSync(file, time, time);
  };
  write('b', 100);
  assert.equal(ctx.readHistory(file, true, 1)[0].text, 'b');
  assert.equal(ctx.readHistory(file, true, 2).length, 2);
  assert.equal(reads, 1);
  write('c', 101);
  assert.equal(ctx.readHistory(file, true, 1)[0].text, 'c');
  write('longer', 101);
  assert.equal(ctx.readHistory(file, true, 1)[0].text, 'longer');
  for (let i = 0; i < 32; i++) {
    writeFileSync(file + i, line('x'));
    ctx.readHistory(file + i, true, 1);
  }
  assert.equal(cache.size, 32);
  assert.ok(!cache.has(file));
});

test('DSH notification skips missing/incomplete config, sends once per job and honors saved preference', async t => {
  const dir = temp(t), config = join(dir, 'webpush.json'), calls = [];
  const code = section(bridge, 'const notifyFile', 'function drainDshQueue');
  const ctx = { MAIN_DSH_HOME: dir, DSH_CHAT_FILE: join(dir, 'chat.json'), join, dirname,
    readFileSync, AbortSignal, fetch: (url, opts) => calls.push([url, opts]) };
  const notify = runInNewContext(code + 'notifyDshDone', { ...ctx });
  await notify({}, 'ok', false);
  writeFileSync(config, '{"url":"https://example.test"}');
  await notify({}, 'ok', false);
  assert.equal(calls.length, 0);
  writeFileSync(config, '{"url":"https://example.test","secret":"abc"}');
  const job = { pane: 'a' };
  await Promise.all([notify(job, 'ok', false), notify(job, 'ok', false)]);
  await notify({ pane: 'a' }, 'error', true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0][1].headers['x-push-secret'], 'abc');
  assert.equal(JSON.parse(calls[0][1].body).sessionId, 'term:a');
  assert.equal(JSON.parse(calls[0][1].body).body, 'ok');
  assert.equal(JSON.parse(calls[1][1].body).kind, 'failed');
  writeFileSync(join(dir, 'notify-pref.json'), '{"enabled":false}');
  await runInNewContext(code + 'notifyDshDone', { ...ctx })({ pane: 'a' }, 'ok', false);
  assert.equal(calls.length, 2);
});

test('push router preserves pane ids, skips duplicate opens and keeps host routing', () => {
  const calls = [], state = { sessions: [] };
  const route = runInNewContext(section(source('src/features/push.js'), 'function openPushSession', 'async function consumePendingOpen') + 'openPushSession',
    { state, openTerminalSession: id => calls.push(['terminal', id]), openSession: s => calls.push(['host', s.sessionId]) });
  route('term:p:1');
  Object.assign(state, { view: 'session', sessionId: 'term:p:1' });
  route('term:p:1');
  route('abc');
  assert.deepEqual(calls, [['terminal', 'p:1'], ['host', 'abc']]);
});

test('notification click keeps terminal id in cold and warm starts', async () => {
  const sw = source('sw.js');
  let click, pending, opened, posted, task;
  const windows = [{ url: 'https://example.test/agents/' }];
  const clients = { matchAll: () => windows, openWindow: url => { opened = url; } };
  runInNewContext(sw.slice(sw.indexOf("self.addEventListener('notificationclick'")), {
    URL, self: { clients, addEventListener: (_, fn) => { click = fn; } },
    writePendingOpen: id => { pending = id; },
  });
  const event = { notification: { close() {}, data: { sessionId: 'term:p:1' } }, waitUntil(p) { task = p; } };
  click(event);
  await task;
  assert.equal(pending, 'term:p:1');
  assert.equal(opened, './?session=term%3Ap%3A1');
  windows.push({ url: 'https://example.test/', focus() {}, postMessage(m) { posted = m; } });
  click(event);
  await task;
  assert.equal(posted.type, 'open-session');
  assert.equal(posted.sessionId, pending);
});

test('terminal polls serially, reuses state, adapts delay and pauses when hidden', async () => {
  let loads = 0, delay;
  const ctx = {
    document: { hidden: false }, paneGen: 0, viewMode: 'chat', busy: false, startingKind: '',
    dshState: { busy: true }, currentAgent: () => null, load: async () => { loads++; },
    chatTick: refresh => assert.equal(refresh, false),
    clearTimeout() { delay = null; }, setTimeout(_, ms) { delay = ms; },
  };
  runInNewContext(section(source('agents/ui.html'), 'let pollTimer', 'function boot()'), ctx);
  await Promise.all([ctx.poll(), ctx.poll()]);
  assert.equal(loads, 1);
  assert.equal(delay, 1500);
  ctx.dshState.busy = false;
  await ctx.poll();
  assert.equal(delay, 4000);
  ctx.document.hidden = true;
  await ctx.poll();
  assert.equal(delay, null);
  assert.equal(loads, 2);
});

test('all terminal inline scripts pass node --check', () => {
  const scripts = [...source('agents/ui.html').matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.ok(scripts.length);
  for (const [, input] of scripts) {
    const r = spawnSync(process.execPath, ['--check'], { input, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }
});
