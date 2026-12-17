import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../', import.meta.url));

for (const [script, secret, override] of [
  ['agents/bridge.mjs', 'BRIDGE_TOKEN', 'ALLOW_NO_AUTH'],
  ['push/server.mjs', 'PUSH_SECRET', 'ALLOW_INSECURE_PUSH'],
]) {
  test(script + ' requires a secret at startup', () => {
    const env = { ...process.env, [secret]: '' };
    delete env[override];
    const result = spawnSync(process.execPath, [script], {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: 1500,
      windowsHide: true,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, new RegExp(secret + ' is required'));
  });
}

test('LAN proxy rejects unlisted origins and forwards allowed origins', { timeout: 3000 }, async (t) => {
  const upstream = http.createServer((_req, res) => res.end('mock upstream'));
  t.after(() => {
    upstream.closeAllConnections();
    upstream.close();
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');

  const args = ['--port', '0', '--host', '127.0.0.1', '--no-mdns', '--upstream',
    '127.0.0.1:' + upstream.address().port];
  const bootstrap = [
    "const { Server } = require('node:http');",
    "const listen = Server.prototype.listen;",
    "Server.prototype.listen = function (...args) {",
    "  this.once('listening', () => process.send(this.address().port));",
    "  return listen.apply(this, args);",
    "};",
    "process.argv = [process.execPath, 'lan-server.mjs', ..." + JSON.stringify(args) + "];",
    "import('./lan-server.mjs');",
  ].join(' ');
  const child = spawn(process.execPath, ['--eval', bootstrap], {
    cwd: root,
    env: { ...process.env, LAN_CORS_ORIGINS: '' },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    windowsHide: true,
  });
  t.after(() => child.kill());
  const [port] = await once(child, 'message', { signal: AbortSignal.timeout(1500) });
  const url = 'http://127.0.0.1:' + port + '/api/mobile/v1/health';
  const request = (origin) => fetch(url, {
    headers: { origin },
    signal: AbortSignal.timeout(700),
  });

  const rejected = await request('https://evil.example');
  assert.equal(rejected.status, 403);
  assert.equal(await rejected.text(), 'Forbidden');

  const origin = 'https://dsh.easymana.online:8443';
  const allowed = await request(origin);
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get('access-control-allow-origin'), origin);
  assert.equal(await allowed.text(), 'mock upstream');
});
