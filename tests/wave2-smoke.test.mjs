import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { state } from '../src/core/state.js';
import { registerHooks } from '../src/core/bus.js';
import { rememberSession, readLastSession } from '../src/core/config.js';
import { openTerminalSession, cleanupTerminalSession, refreshTerminalSession } from '../src/features/terminal-session.js';

const noop = () => {};
const flush = () => new Promise(resolve => setImmediate(resolve));
function section(file, from, to) {
  const code = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const start = code.indexOf(from), end = code.indexOf(to, start);
  assert.ok(start >= 0 && end > start, from);
  return code.slice(start, end);
}

test('DSH replays once, ping resets foreground watchdog and timeout reconnects', async t => {
  registerHooks({ render: noop, paint: noop, paintSession: noop });
  globalThis.document = { hidden: false, querySelector: () => ({ classList: { add: noop, remove: noop } }) };
  t.after(() => { cleanupTerminalSession(true); delete globalThis.document; });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const streams = [];
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    if (url.includes('/dsh/state')) {
      reads++;
      return Response.json({ exists: true, busy: reads < 3, messages: reads < 3 ? [] : [{ role: 'assistant', text: 'hello' }] });
    }
    if (!url.includes('/dsh/stream')) return Response.json({});
    return new Response(new ReadableStream({ start(controller) {
      streams.push({ signal, emit: event => controller.enqueue(new TextEncoder().encode(JSON.stringify(event) + '\n')) });
    }}));
  });
  openTerminalSession('one', { kind: 'dsh' });
  await flush();
  const events = [{ seq: 1, type: 'text', text: 'hello' }, { seq: 2, type: 'tool_call', tool: 'ls' }];
  events.forEach(streams[0].emit);
  await flush();
  t.mock.timers.tick(40000);
  streams[0].emit({ type: 'ping' });
  await flush();
  t.mock.timers.tick(44000);
  assert.equal(streams[0].signal.aborted, false);
  document.hidden = true;
  t.mock.timers.tick(1000);
  assert.equal(streams[0].signal.aborted, false);
  document.hidden = false;
  t.mock.timers.tick(45000);
  assert.equal(streams[0].signal.aborted, true);
  t.mock.timers.tick(1500);
  await flush();
  events.forEach(streams[1].emit);
  await flush();
  assert.equal(state.messages.at(-1).text, 'hello');
  assert.equal(state.messages.at(-1).blocks.length, 2);
  const done = { seq: 3, type: 'done', message: { role: 'assistant', text: 'hello' } };
  const before = reads;
  streams[1].emit(done);
  await flush();
  assert.equal(reads, before + 1);
  refreshTerminalSession();
  await flush();
  assert.ok(streams[1].signal.aborted);
  const refreshed = reads;
  [...events, done].forEach(streams[2].emit);
  await flush();
  assert.equal(reads, refreshed);
  assert.equal(state.messages.length, 1);
});

test('standalone terminal skips replayed text, tools and completed turns', () => {
  let done = 0;
  const context = {
    dshLive: { text: '', tools: [] }, lastEventSeq: 0,
    renderDshLive: noop, stopDshStream: noop, chatTick: () => done++,
  };
  const emit = runInNewContext(section('agents/ui.html', 'function onDshEvent', 'function renderDshLive') + 'onDshEvent', context);
  const events = [{ type: 'text', text: 'one', seq: 1 }, { type: 'tool_call', seq: 2 }];
  [...events, ...events].forEach(emit);
  assert.equal(context.dshLive.text, 'one');
  assert.equal(context.dshLive.tools.length, 1);
  emit({ type: 'done', seq: 3 });
  context.dshLive = { text: '', tools: [] };
  emit({ type: 'done', seq: 3 });
  assert.equal(done, 1);
});

test('bridge /dsh/send accepts once per pane and id even while busy, expires after five minutes', async () => {
  const file = 'agents/bridge.mjs';
  const setup = section(file, 'const acceptedDsh', 'let dshStore');
  const route = section(file, 'if (req.method === "POST" && url.pathname === "/dsh/send"', 'if (req.method === "POST" && url.pathname === "/dsh/permission"');
  const dshStore = { a: { messages: [] }, b: { messages: [] } };
  let jobs = 0, now = 0;
  class Clock extends Date { static now() { return now; } }
  const { post, dshEmit, dshTurnState } = runInNewContext(setup +
    '({dshEmit, dshTurnState, post: async req => {' + route + '}})', {
    Date: Clock, dshStore, url: { pathname: '/dsh/send' }, res: {},
    readBody: JSON.stringify, send: (_, status, body) => ({ status, body }),
    normDshPermission: noop, dshPermissionOf: noop, saveDshStore: noop, enqueueDsh: () => jobs++,
    dshTurns: new Map(),
  });
  const req = { method: 'POST', pane: 'a', text: 'hello', clientMessageId: 'stable' };
  const first = await post(req);
  assert.equal(first.status, 200);
  assert.deepEqual(await post(req), first);
  assert.equal((await post({ ...req, clientMessageId: 'other' })).status, 409);
  assert.equal((await post({ ...req, pane: 'b' })).status, 200);
  assert.equal(jobs, 2);
  assert.equal(dshStore.a.messages.length, 1);
  const turn = dshTurnState('a'), live = [];
  turn.subs.add({ write: line => live.push(JSON.parse(line)) });
  dshEmit('a', { type: 'text' });
  dshStore.a.busy = false;
  now += 300001;
  await post(req);
  assert.equal(jobs, 3);
  dshEmit('a', { type: 'done' });
  assert.ok(live[1].seq > live[0].seq);
  assert.equal(turn.events[0].seq, live[1].seq);
});

test('cold start respects deep links, fresh lists, rejected entries and explicit back', async t => {
  const storage = new Map();
  globalThis.localStorage = { getItem: k => storage.get(k), setItem: (k,v) => storage.set(k,v), removeItem: k => storage.delete(k) };
  t.after(() => { delete globalThis.localStorage; });
  const main = 'src/main.js';
  const context = {
    state: { view: 'list', sessionGen: 0 }, rememberSession, readLastSession,
    loadTermAgents: async () => [{ paneId: 'p' }], loadAcpTasks: async () => [{ sessionId: 'acp:a' }],
    openTerminalSession: pane => calls.push(pane), openSession: s => calls.push(s.sessionId),
    URLSearchParams, location: {}, consumePreviewResume: () => context.preview,
    clearInterval, cleanupTerminalSession: noop, ui: {}, render: noop, refreshAll: noop,
  };
  const calls = [];
  const restore = runInNewContext(section(main, 'async function restoreLastSession', '(async () => {') + 'restoreLastSession', context);
  const boot = runInNewContext('() => {' + section(main, 'const resumePreview =', 'let hostList;') + 'return saved;}', context);
  rememberSession('s', 'host');
  context.location.search = '?session=link';
  assert.equal(boot(), null);
  context.location.search = '';
  context.preview = 8080;
  assert.equal(boot(), null);
  context.preview = null;
  const waiting = restore(boot(), Promise.resolve([{ sessionId: 's' }]));
  context.state.sessionGen = 1; // push opened another session while waiting
  await waiting;
  assert.deepEqual(calls, []);
  context.state.sessionGen = 0;
  await restore(boot(), [{ sessionId: 's' }]);
  for (const list of [[], [{ sessionId: 's', archived: true }], [{ sessionId: 's', accessible: false }]]) {
    rememberSession('s', 'host');
    await restore(boot(), list);
    assert.equal(readLastSession(), null);
  }
  rememberSession('acp:a', 'acp');
  await restore(boot());
  rememberSession('term:p', 'terminal', { paneId: 'p' });
  await restore(boot());
  runInNewContext(section('src/views/session.js', 'const leave =', 'const back =') + 'leave()', context);
  assert.equal(boot(), null);
  assert.deepEqual(calls, ['s', 'acp:a', 'p']);
});

for (const terminal of [false, true]) test((terminal ? 'terminal' : 'host') + ' retry keeps payload and leaves new draft alone', async () => {
  const file = 'src/views/session.js';
  const code = section(file, 'const failures =', '// contenteditable 没有');
  const failedSends = new Map(), sent = [];
  const ta = { text: 'original', blur: noop };
  const state = { sessionGen: 1, sessionId: 's', pending: terminal ? [] : [{ uploadId: 'image', mediaType: 'image/png' }], messages: [] };
  const send = runInNewContext(code + 'send', {
    ta, state, ui: { ta }, gen: 1, sid: 's', failedSends, el: noop, sendBtn: {}, takeoverLocked: false,
    getText: () => ta.text, clearText: () => { ta.text = ''; }, current: () => true,
    saveDraft: noop, renderAttach: noop, syncInputButtons: noop, syncSendDisabled: noop, toast: noop,
    paintSession: noop, markBusy: noop, loadMessages: noop, isAcpSession: () => false,
    isTerminalSession: () => terminal, uuid: () => 'id-' + sent.length,
    sendTerminalMessage: async (text, id) => { sent.push({ text, id }); return sent.length > 1; },
    api: async (_, { body }) => { sent.push(body); if (sent.length === 1) throw Error('offline'); },
  });
  const pending = send();
  ta.text = 'new draft';
  state.pending.push({ name: 'new attachment' });
  await pending;
  assert.equal(failedSends.size, 1);
  await send([...failedSends.values()][0]);
  assert.deepEqual(sent[1], sent[0]);
  if (!terminal) assert.equal(sent[1].content[1].uploadId, 'image');
  assert.equal(failedSends.size, 0);
  assert.equal(ta.text, 'new draft');
  assert.equal(state.pending[0].name, 'new attachment');
});
