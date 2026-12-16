import test from 'node:test';
import assert from 'node:assert/strict';

function setupEnv({ bridgeToken = 'tok_bridge', mode = 'auto' } = {}) {
  const store = new Map([
    ['dsh.token', 'tok_dsh'],
    ['dsh.inst', 'inst_1'],
    ['dsh.mode', mode],
    ['dsh.lanPort', '8443'],
  ]);
  if (bridgeToken) store.set('bridge_token', bridgeToken);
  const prevLS = globalThis.localStorage;
  const prevFetch = globalThis.fetch;
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  return {
    store,
    restore() {
      if (prevLS === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = prevLS;
      globalThis.fetch = prevFetch;
    },
  };
}

test('resolveNetMode skips /agents/lan/ensure when initial LAN probe succeeds', async () => {
  const env = setupEnv({ bridgeToken: 'tok_bridge' });
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('/api/mobile/v1/connection-info')) {
      return new Response(JSON.stringify({ lanCandidates: ['http://192.168.71.210:18787'] }), { status: 200 });
    }
    if (String(url) === 'https://192.168.71.210:8443/api/mobile/v1/health') {
      return new Response(JSON.stringify({ ok: true, instanceId: 'inst_1' }), { status: 200 });
    }
    throw new Error('unexpected fetch: ' + url);
  };
  try {
    const { resolveNetMode, _resetLanEnsureCooldown } = await import(`../src/core/net.js?t=${Date.now()}_1`);
    _resetLanEnsureCooldown();
    const res = await resolveNetMode();
    assert.equal(res.channel, 'lan');
    assert.equal(res.base, 'https://192.168.71.210:8443');
    assert.equal(calls.some((u) => u.includes('/agents/lan/ensure')), false);
  } finally {
    env.restore();
  }
});

test('resolveNetMode skips /agents/lan/ensure when bridge_token is missing', async () => {
  const env = setupEnv({ bridgeToken: '' });
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('/api/mobile/v1/connection-info')) {
      return new Response(JSON.stringify({ lanCandidates: ['http://192.168.71.210:18787'] }), { status: 200 });
    }
    throw new Error('Failed to fetch');
  };
  try {
    const { resolveNetMode, _resetLanEnsureCooldown } = await import(`../src/core/net.js?t=${Date.now()}_2`);
    _resetLanEnsureCooldown();
    const res = await resolveNetMode();
    assert.equal(res.channel, 'relay');
    assert.equal(calls.some((u) => u.includes('/agents/lan/ensure')), false);
  } finally {
    env.restore();
  }
});

test('resolveNetMode wakes host LAN via /agents/lan/ensure and switches to LAN on retry', async () => {
  const env = setupEnv({ bridgeToken: 'tok_bridge' });
  const calls = [];
  let lanUp = false;
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    calls.push(u);
    if (u.includes('/api/mobile/v1/connection-info')) {
      return new Response(JSON.stringify({ lanCandidates: ['http://192.168.71.210:18787'] }), { status: 200 });
    }
    if (u === '/agents/lan/ensure') {
      assert.equal(opts.method, 'POST');
      assert.equal(opts.headers.Authorization, 'Bearer tok_bridge');
      lanUp = true;
      return new Response(JSON.stringify({ ok: true, listening: true, refreshed: true, ips: ['192.168.71.210'], port: 8443 }), { status: 200 });
    }
    if (u === 'https://192.168.71.210:8443/api/mobile/v1/health') {
      if (!lanUp) throw new Error('Failed to fetch');
      return new Response(JSON.stringify({ ok: true, instanceId: 'inst_1' }), { status: 200 });
    }
    throw new Error('unexpected fetch: ' + u);
  };
  try {
    const { resolveNetMode, _resetLanEnsureCooldown } = await import(`../src/core/net.js?t=${Date.now()}_3`);
    _resetLanEnsureCooldown();
    const res = await resolveNetMode();
    assert.equal(res.channel, 'lan');
    assert.equal(res.base, 'https://192.168.71.210:8443');
    assert.equal(calls.filter((u) => u === '/agents/lan/ensure').length, 1);
    assert.equal(calls.filter((u) => u === 'https://192.168.71.210:8443/api/mobile/v1/health').length, 2);
  } finally {
    env.restore();
  }
});

test('resolveNetMode short-circuits second probe when host LAN was already listening with same IP (outside LAN)', async () => {
  const env = setupEnv({ bridgeToken: 'tok_bridge' });
  const calls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.includes('/api/mobile/v1/connection-info')) {
      return new Response(JSON.stringify({ lanCandidates: ['http://192.168.71.210:18787'] }), { status: 200 });
    }
    if (u === '/agents/lan/ensure') {
      return new Response(JSON.stringify({ ok: true, listening: true, refreshed: false, ips: ['192.168.71.210'], port: 8443 }), { status: 200 });
    }
    if (u === 'https://192.168.71.210:8443/api/mobile/v1/health') {
      throw new Error('Failed to fetch');
    }
    throw new Error('unexpected fetch: ' + u);
  };
  try {
    const { resolveNetMode, _resetLanEnsureCooldown } = await import(`../src/core/net.js?t=${Date.now()}_4`);
    _resetLanEnsureCooldown();
    const res = await resolveNetMode();
    assert.equal(res.channel, 'relay');
    assert.equal(calls.filter((u) => u === '/agents/lan/ensure').length, 1);
    assert.equal(calls.filter((u) => u === 'https://192.168.71.210:8443/api/mobile/v1/health').length, 1);
  } finally {
    env.restore();
  }
});

test('resolveNetMode falls back to /healthz on health 401 and resolves LAN', async () => {
  const env = setupEnv({ bridgeToken: 'tok_bridge' });
  const calls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.includes('/api/mobile/v1/connection-info')) {
      return new Response(JSON.stringify({ lanCandidates: ['http://192.168.71.210:18787'] }), { status: 200 });
    }
    if (u === 'https://192.168.71.210:8443/api/mobile/v1/health') {
      return new Response('Unauthorized', { status: 401 });
    }
    if (u === 'https://192.168.71.210:8443/healthz') {
      return new Response('ok', { status: 200 });
    }
    throw new Error('unexpected fetch: ' + u);
  };
  try {
    const { resolveNetMode, _resetLanEnsureCooldown } = await import(`../src/core/net.js?t=${Date.now()}_6`);
    _resetLanEnsureCooldown();
    const res = await resolveNetMode();
    assert.equal(res.channel, 'lan');
    assert.equal(res.base, 'https://192.168.71.210:8443');
    assert.equal(calls.includes('https://192.168.71.210:8443/healthz'), true);
    assert.equal(calls.some((u) => u.includes('/agents/lan/ensure')), false);
  } finally {
    env.restore();
  }
});

test('resolveNetMode falls back to relay when health is 401 and /healthz is 502', async () => {
  const env = setupEnv({ bridgeToken: 'tok_bridge' });
  const calls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.includes('/api/mobile/v1/connection-info')) {
      return new Response(JSON.stringify({ lanCandidates: ['http://192.168.71.210:18787'] }), { status: 200 });
    }
    if (u === '/agents/lan/ensure') {
      return new Response(JSON.stringify({ ok: true, listening: false, refreshed: false, ips: ['192.168.71.210'], port: 8443 }), { status: 200 });
    }
    if (u === 'https://192.168.71.210:8443/api/mobile/v1/health') {
      return new Response('Unauthorized', { status: 401 });
    }
    if (u === 'https://192.168.71.210:8443/healthz') {
      return new Response('Bad Gateway', { status: 502 });
    }
    throw new Error('unexpected fetch: ' + u);
  };
  try {
    const { resolveNetMode, _resetLanEnsureCooldown } = await import(`../src/core/net.js?t=${Date.now()}_7`);
    _resetLanEnsureCooldown();
    const res = await resolveNetMode();
    assert.equal(res.channel, 'relay');
    assert.equal(calls.includes('https://192.168.71.210:8443/healthz'), true);
  } finally {
    env.restore();
  }
});

test('resolveNetMode respects 60s cooldown for /agents/lan/ensure across consecutive failures', async () => {
  const env = setupEnv({ bridgeToken: 'tok_bridge' });
  let ensureCount = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/mobile/v1/connection-info')) {
      return new Response(JSON.stringify({ lanCandidates: ['http://192.168.71.210:18787'] }), { status: 200 });
    }
    if (u === '/agents/lan/ensure') {
      ensureCount++;
      return new Response(JSON.stringify({ ok: true, listening: false, refreshed: false, ips: ['192.168.71.210'], port: 8443 }), { status: 200 });
    }
    throw new Error('Failed to fetch');
  };
  try {
    const { resolveNetMode, _resetLanEnsureCooldown } = await import(`../src/core/net.js?t=${Date.now()}_5`);
    _resetLanEnsureCooldown();
    const r1 = await resolveNetMode();
    const r2 = await resolveNetMode();
    assert.equal(r1.channel, 'relay');
    assert.equal(r2.channel, 'relay');
    assert.equal(ensureCount, 1);
  } finally {
    env.restore();
  }
});
