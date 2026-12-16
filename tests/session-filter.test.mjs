import test from 'node:test';
import assert from 'node:assert/strict';
import { filterDesktopSessions } from '../src/features/sync.js';

test('filterDesktopSessions keeps only registered non-subagent sessions when workspaces have sessionIds', () => {
  const sessions = [
    { sessionId: 's1', title: 'main 1' },
    { sessionId: 's2', title: 'main 2' },
    { sessionId: 'sub-origin', origin: 'subagent' },
    { sessionId: 'sub-parent', parentSessionId: 's1' },
    { sessionId: 'legacy-agent', title: 'unregistered agent/cli' },
  ];
  const workspaces = [
    { id: 'w1', sessionIds: ['s1', 'sub-origin', 'sub-parent'] },
    { id: 'w2', sessionIds: ['s2'] },
  ];

  const out = filterDesktopSessions(sessions, workspaces);
  assert.deepEqual(out.map(s => s.sessionId), ['s1', 's2']);
});

test('filterDesktopSessions hides subagents but keeps other sessions when workspaces lack sessionIds', () => {
  const sessions = [
    { sessionId: 's1' },
    { sessionId: 's2', parentSessionId: 's1' },
    { sessionId: 's3', origin: 'subagent' },
    { sessionId: 's4' },
  ];

  assert.deepEqual(filterDesktopSessions(sessions, []).map(s => s.sessionId), ['s1', 's4']);
  assert.deepEqual(filterDesktopSessions(sessions, [{ id: 'w1' }]).map(s => s.sessionId), ['s1', 's4']);
  assert.deepEqual(filterDesktopSessions(sessions, [{ id: 'w1', sessionIds: [] }, { id: 'w2' }]).map(s => s.sessionId), ['s1', 's4']);
});
