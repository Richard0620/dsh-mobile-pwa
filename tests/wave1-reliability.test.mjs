import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getEventListeners } from 'node:events';
import { runInNewContext } from 'node:vm';
import { registerHooks } from '../src/core/bus.js';
import { state, ui, isTermSession } from '../src/core/state.js';
import { loadMessages, openSession } from '../src/features/sync.js';
import { openTerminalSession, refreshTerminalSession, cleanupTerminalSession } from '../src/features/terminal-session.js';
import { applyNetMode, resolveNetMode } from '../src/core/net.js';

registerHooks({ render() {}, paintSession() {} });

// Run the actual global handler without booting the rest of the browser app.
function foreground(t) {
  const main = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
  const listener = main.match(/document\.addEventListener\('visibilitychange',[\s\S]*?^\}\);/m)[0];
  const document = Object.assign(new EventTarget(), { querySelector: () => null });
  globalThis.document = document;
  t.after(() => { delete globalThis.document; });
  const calls = [];
  const noop = () => {};
  runInNewContext(listener, {
    document, state, isTermSession, loadMessages: force => calls.push(force),
    subscribeSession: noop, applyNetMode: noop, consumePendingOpenSoon: noop,
    refreshAll: async () => {}, consumePendingOpen: noop, syncBadge: noop, pushHeartbeat: noop,
  });
  return { document, calls };
}

test('ten session opens leave one foreground refresh listener', async t => {
  const { document, calls } = foreground(t);
  state.token = 'test';
  t.mock.method(globalThis, 'setInterval', () => 0);
  t.mock.method(globalThis, 'fetch', () => new Promise(() => {}));
  for (let i = 0; i < 10; i++) openSession({ sessionId: 's' + i });
  assert.equal(getEventListeners(document, 'visibilitychange').length, 1);
  document.dispatchEvent(new Event('visibilitychange'));
  await Promise.resolve();
  assert.deepEqual(calls, [true]);
});

test('terminal foreground and direct refresh skip host messages', async t => {
  const { document, calls } = foreground(t);
  Object.assign(state, { view: 'session', sessionId: 'term:1', token: 'test' });
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  document.dispatchEvent(new Event('visibilitychange'));
  await loadMessages(true);
  assert.deepEqual(calls, []);
  assert.equal(fetch.mock.callCount(), 0);
});

test('late responses, stale generations and smaller sequences cannot replace newer messages', async t => {
  Object.assign(state, { view: 'session', sessionId: 'host', lastSeq: 0 });
  ui.atBottom = false;
  const replies = [];
  t.mock.method(globalThis, 'fetch', () => new Promise(resolve => replies.push(
    (lastSeq, id) => resolve(Response.json({ lastSeq, items: [{ id }] }))
  )));
  const old = loadMessages(), recent = loadMessages();
  replies[1](9, 'new');
  await recent;
  replies[0](9, 'old');
  await old;
  const lower = loadMessages();
  replies[2](7, 'lower');
  await lower;
  const previous = loadMessages();
  state.sessionGen++;
  replies[3](10, 'previous');
  await previous;
  assert.equal(state.lastSeq, 9);
  assert.equal(state.messages[0].id, 'new');
});

test('LAN selection finishes while a slow candidate is still pending', async t => {
  Object.assign(state, { mode: 'auto', lanBase: 'https://slow.test', lanName: '', lanPort: '8443' });
  let finishSlow;
  const slow = new Promise(resolve => { finishSlow = resolve; });
  let started = false;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/connection-info')) return Response.json({ lanCandidates: ['http://fast.test'] });
    if (url.startsWith('https://slow.test/')) { started = true; return slow; }
    return Response.json({ ok: true });
  });
  try {
    const result = await Promise.race([resolveNetMode(), new Promise(resolve => setImmediate(resolve))]);
    assert.ok(started);
    assert.equal(result?.base, 'https://fast.test:8443');
  } finally {
    finishSlow(Response.json({ ok: false }));
  }
});

test('switching to relay restores only ordinary host session streams', async t => {
  const calls = [];
  registerHooks({
    paintConnPills() {}, refreshAll() {},
    subscribeDevice: () => calls.push('device'),
    subscribeSession: () => calls.push('session'),
    loadMessages: force => calls.push(force),
  });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }));
  for (const sessionId of ['host', 'acp:1', 'term:1']) {
    Object.assign(state, { sessionId, view: 'session', booted: true, token: 'test',
      apiBase: 'https://lan.test', mode: 'relay' });
    calls.length = 0;
    await applyNetMode({ silent: true });
    assert.deepEqual(calls, sessionId === 'host' ? ['device', 'session', true] : ['device']);
  }
});

test('terminal refresh shares the active poll and double failure stays offline', async t => {
  registerHooks({ paint() {} });
  globalThis.document = { hidden: false };
  t.after(() => { cleanupTerminalSession(true); delete globalThis.document; });
  t.mock.method(globalThis, 'setInterval', () => 0);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (url.includes('/dsh/state')) return Response.json({ exists: false });
    return new Promise((_, reject) => requests.push({ url, signal: opts.signal, reject }));
  });
  openTerminalSession('pane1');
  await new Promise(resolve => setImmediate(resolve));
  refreshTerminalSession();
  refreshTerminalSession();
  assert.equal(requests.length, 2);
  for (const { signal, reject } of requests) {
    assert.ok(signal instanceof AbortSignal);
    reject(new Error('offline'));
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.stream, 'offline');
});
