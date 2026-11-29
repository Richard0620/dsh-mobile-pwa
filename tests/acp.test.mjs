import test from 'node:test';
import assert from 'node:assert/strict';
import { acpEventsToMessages, acpModelSupportsLevel, formatQuotaSub, normPath } from '../src/features/acp.js';

test('formatQuotaSub renders DeepSeek balance and CLIProxyAPI account quotas', () => {
  const q1 = {
    deepseek: { ok: true, currency: 'CNY', totalBalance: '325.52' },
    geminiPool: { running: true, accountCount: 1, activeCount: 1, accounts: [{ email: 'a@g.com', geminiPct: 10, claudePct: 100 }] },
  };
  const q2 = {
    geminiPool: {
      running: true,
      accountCount: 2,
      activeCount: 2,
      accounts: [
        { email: 'a@g.com', geminiPct: 10, claudePct: 100 },
        { email: 'b@g.com', geminiPct: 100, claudePct: 80 },
      ],
    },
  };
  const qFallback = { geminiPool: { running: true, accountCount: 2, activeCount: 2 } };
  assert.equal(formatQuotaSub('dsh', q1), '余额：¥325.52');
  assert.equal(formatQuotaSub('agy', q1), '1 账号 · Gemini 10% · Claude 100%');
  assert.equal(formatQuotaSub('agy', q2), '2 账号 · Gemini 10%/100% · Claude 100%/80%');
  assert.equal(formatQuotaSub('agy', qFallback), '账号池：2/2 在线');
  assert.equal(formatQuotaSub('dsh', null), '余额：—');
  assert.equal(formatQuotaSub('agy', null), '额度：—');
});

test('acpModelSupportsLevel rejects orchestrator and gpt-oss models', () => {
  assert.equal(acpModelSupportsLevel('gemini-pro-orchestrator-neon'), false);
  assert.equal(acpModelSupportsLevel('gemini-pro-orchestrator'), false);
  assert.equal(acpModelSupportsLevel('gpt-oss-120b-medium'), false);
  assert.equal(acpModelSupportsLevel('gemini-4-neon'), true);
  assert.equal(acpModelSupportsLevel('claude-sonnet-5-5'), true);
});

test('normPath normalizes Windows and POSIX workspace paths', () => {
  assert.equal(normPath('D:\\Vibe\\PWA\\pwa\\'), 'd:/vibe/pwa/pwa');
  assert.equal(normPath('  d:/Vibe/PWA/pwa '), 'd:/vibe/pwa/pwa');
});

test('acpEventsToMessages maps user, assistant, tool, system, collaboration, and error events', () => {
  const msgs = acpEventsToMessages([
    { id: 1, type: 'user_message', data: JSON.stringify({ text: 'hi' }), created_at: '2026-11-28T00:00:00Z' },
    { id: 2, type: 'tool_call', data: JSON.stringify({ id: 'c1', title: 'read_file' }) },
    { id: 3, type: 'system_message', data: JSON.stringify({ title: 'Created task', body: 'ok' }) },
    { id: 4, type: 'collaboration_prompt', data: JSON.stringify({ text: 'done' }) },
    { id: 5, type: 'assistant_message', data: JSON.stringify({ text: 'summary' }) },
    { id: 6, type: 'prompt_error', data: JSON.stringify({ message: 'boom' }) },
  ]);
  assert.equal(msgs.length, 6);
  assert.equal(msgs[0].role, 'user');
  assert.equal(msgs[0].text, 'hi');
  assert.equal(msgs[1].blocks[0].type, 'tool-call');
  assert.equal(msgs[1].blocks[0].name, 'read_file');
  assert.match(msgs[2].text, /Created task/);
  assert.match(msgs[3].text, /子任务回传/);
  assert.equal(msgs[4].text, 'summary');
  assert.match(msgs[5].text, /boom/);
});
