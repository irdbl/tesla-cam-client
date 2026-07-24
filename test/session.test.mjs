import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createECDH, randomBytes } from 'node:crypto';
import { wakeVehicle, sendSignedCommand, establishSession } from '../src/session.mjs';
import { loadOwnerKey } from '../src/crypto.mjs';
import { RoutableMessage, SessionInfo } from '../src/proto.mjs';
import { TeslaCamErrorCode } from '../src/errors.mjs';
import { TEST_OWNER_KEY_PATH } from './helpers.mjs';

const OWNER_KEY_PATH = TEST_OWNER_KEY_PATH;
const BASE = { ownerApiBase: 'https://owner-api.example', accessToken: 'tok', vin: 'VIN123' };

function fakeResp({ ok = true, status = 200, body = '' }) {
  return { ok, status, text: async () => body, json: async () => JSON.parse(body) };
}

// Build a base64 signed_command "response" carrying a SessionInfo, as the
// vehicle would reply. Uses a throwaway vehicle ECDH key for the pubkey.
function makeSessionInfoResponseB64({ counter, clockTime, handle }) {
  const vehicle = createECDH('prime256v1');
  vehicle.generateKeys();
  const si = SessionInfo.encode(
    SessionInfo.create({
      counter,
      publicKey: vehicle.getPublicKey(),
      epoch: randomBytes(16),
      clockTime,
      handle,
    }),
  ).finish();
  const rm = RoutableMessage.encode(RoutableMessage.create({ sessionInfo: si })).finish();
  return Buffer.from(rm).toString('base64');
}

function withFetch(fn, body) {
  return async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = fn;
    try {
      return await body();
    } finally {
      globalThis.fetch = orig;
    }
  };
}

test('wakeVehicle parses ok/status/state/error out of the JSON body', async () => {
  await withFetch(
    async () => fakeResp({ ok: true, status: 200, body: JSON.stringify({ response: { state: 'online' } }) }),
    async () => {
      const r = await wakeVehicle(BASE);
      assert.deepEqual(r, { ok: true, status: 200, state: 'online', error: '' });
    },
  )();
});

test('wakeVehicle tolerates a non-JSON body', async () => {
  await withFetch(
    async () => fakeResp({ ok: false, status: 502, body: 'gateway error' }),
    async () => {
      const r = await wakeVehicle(BASE);
      assert.equal(r.ok, false);
      assert.equal(r.status, 502);
      assert.equal(r.state, '');
    },
  )();
});

test('sendSignedCommand throws AUTH_FAILED on 401/403', async () => {
  await withFetch(
    async () => fakeResp({ ok: false, status: 401, body: 'nope' }),
    async () => {
      await assert.rejects(() => sendSignedCommand(BASE, Buffer.from('x')), (e) => {
        assert.equal(e.code, TeslaCamErrorCode.AUTH_FAILED);
        return true;
      });
    },
  )();
});

test('sendSignedCommand throws SESSION_FAILED on other non-ok status', async () => {
  await withFetch(
    async () => fakeResp({ ok: false, status: 500, body: 'boom' }),
    async () => {
      await assert.rejects(() => sendSignedCommand(BASE, Buffer.from('x')), (e) => {
        assert.equal(e.code, TeslaCamErrorCode.SESSION_FAILED);
        return true;
      });
    },
  )();
});

test('sendSignedCommand throws SESSION_FAILED when the body has no response', async () => {
  await withFetch(
    async () => fakeResp({ ok: true, status: 200, body: JSON.stringify({ foo: 1 }) }),
    async () => {
      await assert.rejects(() => sendSignedCommand(BASE, Buffer.from('x')), (e) => {
        assert.equal(e.code, TeslaCamErrorCode.SESSION_FAILED);
        return true;
      });
    },
  )();
});

test('sendSignedCommand decodes a RoutableMessage response', async () => {
  const b64 = makeSessionInfoResponseB64({ counter: 3, clockTime: 1700000000, handle: 9 });
  await withFetch(
    async () => fakeResp({ ok: true, status: 200, body: JSON.stringify({ response: b64 }) }),
    async () => {
      const rm = await sendSignedCommand(BASE, Buffer.from('x'));
      assert.ok(rm.sessionInfo?.length, 'decoded RoutableMessage carries sessionInfo bytes');
    },
  )();
});

test('establishSession derives a session from a SessionInfo response', async () => {
  const { clientPublicKey, ecdh } = loadOwnerKey(OWNER_KEY_PATH);
  const b64 = makeSessionInfoResponseB64({ counter: 5, clockTime: 1700000000, handle: 7 });
  await withFetch(
    async (url) => {
      assert.match(String(url), /signed_command/);
      return fakeResp({ ok: true, status: 200, body: JSON.stringify({ response: b64 }) });
    },
    async () => {
      const session = await establishSession(
        { ...BASE, clientPublicKey, ecdh, routingAddress: randomBytes(16) },
        { retryMs: 5000 },
      );
      assert.equal(session.sessionK.length, 16);
      assert.equal(session.sessionCounter, 5);
      assert.equal(session.sessionHandle, 7);
      assert.equal(session.sessionClockTime, 1700000000);
    },
  )();
});

test('establishSession surfaces AUTH_FAILED immediately (no retry)', async () => {
  const { clientPublicKey, ecdh } = loadOwnerKey(OWNER_KEY_PATH);
  let calls = 0;
  await withFetch(
    async () => {
      calls++;
      return fakeResp({ ok: false, status: 401, body: 'unauthorized' });
    },
    async () => {
      await assert.rejects(
        () => establishSession({ ...BASE, clientPublicKey, ecdh, routingAddress: randomBytes(16) }, { retryMs: 5000 }),
        (e) => {
          assert.equal(e.code, TeslaCamErrorCode.AUTH_FAILED);
          return true;
        },
      );
      assert.equal(calls, 1, 'auth failure is not retried');
    },
  )();
});

test('establishSession reports VEHICLE_OFFLINE when the vehicle stays offline through the budget', async () => {
  const { clientPublicKey, ecdh } = loadOwnerKey(OWNER_KEY_PATH);
  await withFetch(
    async () => fakeResp({ ok: false, status: 408, body: 'vehicle is offline' }),
    async () => {
      await assert.rejects(
        () => establishSession({ ...BASE, clientPublicKey, ecdh, routingAddress: randomBytes(16) }, { retryMs: 0 }),
        (e) => {
          assert.equal(e.code, TeslaCamErrorCode.VEHICLE_OFFLINE);
          return true;
        },
      );
    },
  )();
});
