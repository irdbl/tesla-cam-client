import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createECDH, randomBytes } from 'node:crypto';
import {
  loadOwnerKey,
  newRoutingAddress,
  deriveSessionKey,
  createSessionState,
  getVehicleTime,
  buildAesGcmSigned,
  decryptResp,
} from '../src/crypto.mjs';
import { RoutableMessage } from '../src/proto.mjs';
import { makeSyntheticSession, TEST_OWNER_KEY_PATH } from './helpers.mjs';

const OWNER_KEY_PATH = TEST_OWNER_KEY_PATH;

test('loadOwnerKey derives an uncompressed pubkey + sha1 id from the real PEM', () => {
  const key = loadOwnerKey(OWNER_KEY_PATH);
  assert.equal(key.clientPublicKey[0], 0x04, 'uncompressed EC point prefix');
  assert.equal(key.clientPublicKey.length, 65, '1 + 32 + 32 bytes for P-256');
  assert.match(key.publicKeyId, /^[0-9a-f]{40}$/, 'sha1 hex digest');
  assert.ok(key.ecdh, 'ecdh handle present');
});

test('loadOwnerKey isPath:false parses a PEM string without reading a file', () => {
  const pem = readFileSync(OWNER_KEY_PATH, 'utf8');
  const fromString = loadOwnerKey(pem, { isPath: false });
  const fromPath = loadOwnerKey(OWNER_KEY_PATH);
  assert.deepEqual(fromString.clientPublicKey, fromPath.clientPublicKey);
  assert.equal(fromString.publicKeyId, fromPath.publicKeyId);
});

test('newRoutingAddress returns 16 random bytes, distinct each call', () => {
  const a = newRoutingAddress();
  const b = newRoutingAddress();
  assert.equal(a.length, 16);
  assert.equal(b.length, 16);
  assert.notDeepEqual(a, b);
});

test('deriveSessionKey is a symmetric 16-byte ECDH->sha1 key', () => {
  const client = createECDH('prime256v1');
  client.generateKeys();
  const vehicle = createECDH('prime256v1');
  vehicle.generateKeys();

  const clientSide = deriveSessionKey(client, vehicle.getPublicKey());
  const vehicleSide = deriveSessionKey(vehicle, client.getPublicKey());
  assert.equal(clientSide.length, 16);
  assert.deepEqual(clientSide, vehicleSide, 'both peers derive the same key');
});

test('createSessionState returns a zeroed session shell', () => {
  const s = createSessionState();
  assert.equal(s.sessionK, null);
  assert.equal(s.sessionCounter, 0);
  assert.equal(s.sessionHandle, 0);
});

test('getVehicleTime tracks local elapsed time from the sync point', () => {
  const now = Math.floor(Date.now() / 1000);
  const session = { sessionClockTime: 1000, sessionClockLocal: now - 5 };
  // ~5s have elapsed locally since the clock was synced at t=1000
  assert.ok(Math.abs(getVehicleTime(session) - 1005) <= 1);
});

test('buildAesGcmSigned -> decryptResp round-trips the plaintext', () => {
  const session = makeSyntheticSession({ sessionCounter: 0 });
  const vin = '5YJ3E1EA4NF000000';
  const routingAddress = randomBytes(16);
  const plaintext = Buffer.from('hello vehicle, this is a signed action', 'utf8');

  const signedBytes = buildAesGcmSigned(session, vin, routingAddress, 3, plaintext);
  assert.equal(session.sessionCounter, 1, 'counter incremented exactly once');

  // The vehicle would decode the RoutableMessage envelope, then reply; here we
  // just decode our own envelope and feed it back through decryptResp with the
  // same session key to prove the AES-GCM/AAD framing is self-consistent.
  const resp = RoutableMessage.decode(signedBytes);
  const decrypted = decryptResp(session, vin, resp);
  assert.ok(decrypted, 'decryptResp returned a buffer');
  assert.deepEqual(Buffer.from(decrypted), plaintext);
});

test('decryptResp returns null for null/empty payloads', () => {
  const session = makeSyntheticSession();
  assert.equal(decryptResp(session, 'VIN', null), null);
  assert.equal(decryptResp(session, 'VIN', { protobufMessageAsBytes: Buffer.alloc(0) }), null);
});

test('decryptResp returns raw bytes when there is no AES-GCM signature block', () => {
  const session = makeSyntheticSession();
  const raw = Buffer.from('plaintext-passthrough');
  const out = decryptResp(session, 'VIN', { protobufMessageAsBytes: raw, signatureData: {} });
  assert.deepEqual(Buffer.from(out), raw);
});

test('decryptResp returns null when the session key is wrong (bad auth tag)', () => {
  const session = makeSyntheticSession();
  const vin = '5YJ3E1EA4NF000000';
  const signedBytes = buildAesGcmSigned(session, vin, randomBytes(16), 3, Buffer.from('secret'));
  const resp = RoutableMessage.decode(signedBytes);

  const wrongSession = makeSyntheticSession(); // different random sessionK
  assert.equal(decryptResp(wrongSession, vin, resp), null);
});
