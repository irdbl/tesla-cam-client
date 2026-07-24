import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseHeartbeatIceServers,
  hermesSendSignedAction,
  sendWebcamInit,
  sendWebcamOffer,
  sendWebcamCandidate,
  sendWebcamPing,
  sendVideoRequest,
  connectHermes,
} from '../src/hermes.mjs';
import { TeslaCamErrorCode } from '../src/errors.mjs';
import { makeFakeWs, makeHermesCtx } from './helpers.mjs';

test('parseHeartbeatIceServers extracts ice_servers from a 1056 heartbeat', () => {
  const payload = Buffer.from(
    JSON.stringify({ ice_servers: [{ urls: 'turn:host:3478', username: 'u', credential: 'c' }] }),
    'utf8',
  );
  const servers = parseHeartbeatIceServers({ commandType: 1056, payload });
  assert.deepEqual(servers, [{ urls: ['turn:host:3478'], username: 'u', credential: 'c' }]);
});

test('parseHeartbeatIceServers normalises an array urls entry and missing creds', () => {
  const payload = Buffer.from(JSON.stringify({ ice_servers: [{ urls: ['stun:a', 'stun:b'] }] }), 'utf8');
  assert.deepEqual(parseHeartbeatIceServers({ commandType: 1056, payload }), [
    { urls: ['stun:a', 'stun:b'], username: undefined, credential: undefined },
  ]);
});

test('parseHeartbeatIceServers returns null for non-1056, empty, or ice-less payloads', () => {
  assert.equal(parseHeartbeatIceServers({ commandType: 1048, payload: Buffer.from('{}') }), null);
  assert.equal(parseHeartbeatIceServers({ commandType: 1056, payload: Buffer.alloc(0) }), null);
  assert.equal(
    parseHeartbeatIceServers({ commandType: 1056, payload: Buffer.from(JSON.stringify({ foo: 1 })) }),
    null,
  );
  assert.equal(parseHeartbeatIceServers({ commandType: 1056, payload: Buffer.from('not json') }), null);
});

test('hermesSendSignedAction sends one framed message and returns true', () => {
  const ctx = makeHermesCtx();
  const ok = hermesSendSignedAction(ctx, Buffer.from('action-bytes'), 30);
  assert.equal(ok, true);
  assert.equal(ctx.ws.sent.length, 1);
  assert.ok(Buffer.isBuffer(ctx.ws.sent[0]) || ctx.ws.sent[0] instanceof Uint8Array);
});

test('hermesSendSignedAction returns false when ws.send throws', () => {
  const ws = makeFakeWs();
  ws.send = () => {
    throw new Error('socket gone');
  };
  const ctx = makeHermesCtx({ ws });
  assert.equal(hermesSendSignedAction(ctx, Buffer.from('x'), 30), false);
});

test('sendWebcamInit (style=both) emits two signals', () => {
  const ctx = makeHermesCtx();
  sendWebcamInit(ctx, 'uid', 'uuid', [{ urls: ['turn:x'] }]);
  assert.equal(ctx.ws.sent.length, 2);
});

test('sendWebcamOffer / sendWebcamCandidate / sendVideoRequest each emit one signal', () => {
  const ctx = makeHermesCtx();
  assert.equal(sendWebcamOffer(ctx, 'sdp', 'FRONT'), true);
  assert.equal(sendWebcamCandidate(ctx, { candidate: 'c', sdpMLineIndex: 0, sdpMid: '0' }), true);
  assert.equal(sendVideoRequest(ctx, 'front'), true);
  assert.equal(ctx.ws.sent.length, 3);
});

test('sendWebcamPing emits one signal per ping msg type', () => {
  const ctx = makeHermesCtx();
  sendWebcamPing(ctx);
  assert.equal(ctx.ws.sent.length, 2); // webcam:ping + control:ping
});

test('connectHermes maps a 401/403 JWT fetch to AUTH_FAILED (refreshable)', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 403, json: async () => ({}) });
  try {
    await assert.rejects(
      () =>
        connectHermes({
          ownerApiBase: 'https://owner-api.example',
          accessToken: 'tok',
          vin: 'VIN',
          publicKeyId: 'pkid',
          userAgent: 'ua',
          hermesUri: 'wss://example/never',
        }),
      (err) => {
        assert.equal(err.code, TeslaCamErrorCode.AUTH_FAILED);
        assert.match(err.message, /JWT fetch failed/);
        return true;
      },
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('connectHermes maps a non-auth JWT fetch failure to HERMES_CONNECT_FAILED', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
  try {
    await assert.rejects(
      () =>
        connectHermes({
          ownerApiBase: 'https://owner-api.example',
          accessToken: 'tok',
          vin: 'VIN',
          publicKeyId: 'pkid',
          userAgent: 'ua',
          hermesUri: 'wss://example/never',
        }),
      (err) => {
        assert.equal(err.code, TeslaCamErrorCode.HERMES_CONNECT_FAILED);
        return true;
      },
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});
