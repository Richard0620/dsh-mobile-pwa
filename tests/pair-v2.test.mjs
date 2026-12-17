import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { openPairV2, parsePairingInput, sealPairV2 } from '../src/views/pair.js';

test('parses QR JSON, URLs, query strings, hashes and legacy pairing codes', () => {
  const expected = { kind: 'v2', ticket: 'abc-_', instanceId: 'host-1' };
  for (const input of [
    '{"type":"dsh-pair","ticket":"abc-_","instanceId":"host-1"}',
    'https://example.test/pair?ticket=abc-_&instanceId=host-1',
    'ticket=abc-_&inst=host-1',
    '#ticket=abc-_&inst=host-1',
  ]) assert.deepEqual(parsePairingInput(input), expected);
  assert.deepEqual(parsePairingInput(' 012345 '), { kind: 'code', code: '012345' });
  for (const input of ['', null, '12345', '1234567', 'ticket=abc', 'inst=host-1', '{"ticket":"abc"}']) {
    assert.equal(parsePairingInput(input), null);
  }
});

test('pair v2 interoperates in both directions with Node AES-256-GCM', async () => {
  const ticket = randomBytes(32).toString('base64url');
  const instanceId = 'host-配对';
  const device = { deviceId: 'device-1', name: 'DSH PWA' };
  const request = await sealPairV2({ ticket, instanceId, device });
  assert.equal(request.proto, 2);
  assert.equal(request.instanceId, instanceId);
  const packet = Buffer.from(request.sealed, 'base64');
  assert.equal(request.sealed, packet.toString('base64'));
  const key = Buffer.from(hkdfSync('sha256', Buffer.from(ticket, 'base64url'), instanceId, 'dsh-pair-v2', 32));
  const aad = Buffer.from('pair|v2|' + instanceId);
  const decipher = createDecipheriv('aes-256-gcm', key, packet.subarray(0, 12));
  decipher.setAAD(aad);
  decipher.setAuthTag(packet.subarray(-16));
  const decoded = JSON.parse(Buffer.concat([decipher.update(packet.subarray(12, -16)), decipher.final()]));
  assert.deepEqual(decoded.device, device);
  assert.match(decoded.deviceKey, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(Buffer.from(decoded.deviceKey, 'base64url').length, 32);
  assert.match(decoded.keyId, /^[a-f0-9]{16}$/);
  assert.deepEqual(await openPairV2({ ticket, instanceId, sealed: request.sealed }), decoded);

  const reply = { deviceCredential: 'credential', instanceId };
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const sealed = Buffer.concat([iv, cipher.update(JSON.stringify(reply)), cipher.final(), cipher.getAuthTag()]).toString('base64');
  assert.deepEqual(await openPairV2({ ticket, instanceId, sealed }), reply);
  await assert.rejects(openPairV2({ ticket, instanceId: 'other-host', sealed }));
});
