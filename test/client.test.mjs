import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { TeslaCamClient, TeslaCamError, TeslaCamErrorCode } from '../index.mjs';
import { TEST_OWNER_KEY_PATH, TEST_OWNER_KEY_PEM } from './helpers.mjs';

const OWNER_KEY_PATH = TEST_OWNER_KEY_PATH;
const OWNER_KEY_PEM = TEST_OWNER_KEY_PEM;

function ffmpegAvailable() {
  try {
    execSync('ffmpeg -version', { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}
const ffmpegSkip = ffmpegAvailable() ? false : 'ffmpeg not installed on PATH';

function grayFrame(width, height) {
  const y = Buffer.alloc(width * height, 128);
  const uv = Buffer.alloc((width * height) / 2, 128);
  return { width, height, data: Buffer.concat([y, uv]) };
}

test('index re-exports the public surface', () => {
  assert.equal(typeof TeslaCamClient, 'function');
  assert.equal(typeof TeslaCamError, 'function');
  assert.equal(TeslaCamErrorCode.AUTH_FAILED, 'auth_failed');
});

test('constructor requires an auth source', () => {
  assert.throws(() => new TeslaCamClient({ vin: 'V', ownerKeyPem: OWNER_KEY_PEM }), /refreshToken, accessToken, or getAccessToken/);
});

test('constructor rejects combining getAccessToken with refreshToken/accessToken', () => {
  assert.throws(
    () => new TeslaCamClient({ accessToken: 't', getAccessToken: async () => 't', vin: 'V', ownerKeyPem: OWNER_KEY_PEM }),
    /cannot be combined/,
  );
  assert.throws(
    () => new TeslaCamClient({ refreshToken: 'r', getAccessToken: async () => 't', vin: 'V', ownerKeyPem: OWNER_KEY_PEM }),
    /cannot be combined/,
  );
});

test('constructor rejects a non-function getAccessToken', () => {
  assert.throws(
    () => new TeslaCamClient({ getAccessToken: 'nope', vin: 'V', ownerKeyPem: OWNER_KEY_PEM }),
    /must be an async function/,
  );
});

test('constructor accepts a getAccessToken provider', () => {
  assert.doesNotThrow(() => new TeslaCamClient({ getAccessToken: async () => 't', vin: 'V', ownerKeyPem: OWNER_KEY_PEM }));
});

test('constructor accepts a refreshToken and self-manages the token lifecycle', () => {
  const client = new TeslaCamClient({ refreshToken: 'r', vin: 'V', ownerKeyPem: OWNER_KEY_PEM });
  assert.equal(client.refreshToken, 'r', 'exposes the current refresh token');
  assert.equal(client._canRefreshToken, true, 'refresh-capable');
});

test('refreshToken may be seeded with an accessToken', () => {
  assert.doesNotThrow(
    () => new TeslaCamClient({ refreshToken: 'r', accessToken: 't', vin: 'V', ownerKeyPem: OWNER_KEY_PEM }),
  );
});

test('static accessToken has no refresh token and is not refresh-capable', () => {
  const client = new TeslaCamClient({ accessToken: 't', vin: 'V', ownerKeyPem: OWNER_KEY_PEM });
  assert.equal(client.refreshToken, null);
  assert.equal(client._canRefreshToken, false);
});

test('constructor requires vin', () => {
  assert.throws(() => new TeslaCamClient({ accessToken: 't', ownerKeyPem: OWNER_KEY_PEM }), /vin is required/);
});

test('constructor requires an owner key (path or pem)', () => {
  assert.throws(() => new TeslaCamClient({ accessToken: 't', vin: 'V' }), /ownerKeyPath or ownerKeyPem is required/);
});

test('constructor rejects passing both owner key forms', () => {
  assert.throws(
    () => new TeslaCamClient({ accessToken: 't', vin: 'V', ownerKeyPath: OWNER_KEY_PATH, ownerKeyPem: OWNER_KEY_PEM }),
    /not both/,
  );
});

test('constructor does no I/O — a nonexistent ownerKeyPath still constructs', () => {
  assert.doesNotThrow(
    () => new TeslaCamClient({ accessToken: 't', vin: 'V', ownerKeyPath: '/does/not/exist.pem' }),
  );
});

test('constructor accepts an inline ownerKeyPem', () => {
  assert.doesNotThrow(() => new TeslaCamClient({ accessToken: 't', vin: 'V', ownerKeyPem: OWNER_KEY_PEM }));
});

// Integration-ish smoke test of the error plumbing through getStillImage: fetch
// is stubbed so wake_up succeeds but the signed_command session handshake returns
// 401, which must surface as a TeslaCamError(auth_failed). No real vehicle, no
// real network, no WebSocket (we fail before Hermes connect).
test('getStillImage surfaces AUTH_FAILED when the session handshake is unauthorized', async () => {
  const client = new TeslaCamClient({ accessToken: 't', vin: 'VIN', ownerKeyPath: OWNER_KEY_PATH });
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/wake_up')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ response: { state: 'online' } }) };
    }
    if (u.includes('/signed_command')) {
      return { ok: false, status: 401, text: async () => 'unauthorized' };
    }
    throw new Error(`unexpected fetch: ${u}`);
  };
  try {
    await assert.rejects(
      () => client.getStillImage({ camera: 'FRONT', timeoutMs: 5000 }),
      (e) => {
        assert.ok(e instanceof TeslaCamError);
        assert.equal(e.code, TeslaCamErrorCode.AUTH_FAILED);
        return true;
      },
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

// With a getAccessToken provider, an AUTH_FAILED bootstrap triggers exactly one
// forceRefresh + retry. We keep signed_command returning 401 so the refresh doesn't
// help — which must surface as REAUTH_REQUIRED (not auth_failed), and the provider
// must have been called twice (normal, then forced).
test('getStillImage refreshes once then throws REAUTH_REQUIRED when refresh does not help', async () => {
  const calls = [];
  const client = new TeslaCamClient({
    getAccessToken: async ({ forceRefresh } = {}) => {
      calls.push(!!forceRefresh);
      return 'token-' + calls.length;
    },
    vin: 'VIN',
    ownerKeyPath: OWNER_KEY_PATH,
  });
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/wake_up')) return { ok: true, status: 200, text: async () => JSON.stringify({ response: {} }) };
    if (u.includes('/signed_command')) return { ok: false, status: 401, text: async () => 'unauthorized' };
    throw new Error(`unexpected fetch: ${u}`);
  };
  try {
    await assert.rejects(() => client.getStillImage({ camera: 'FRONT', timeoutMs: 5000 }), (e) => {
      assert.equal(e.code, TeslaCamErrorCode.REAUTH_REQUIRED);
      assert.match(e.message, /reauthenticate/i);
      return true;
    });
    assert.deepEqual(calls, [false, true], 'provider called normally, then with forceRefresh');
  } finally {
    globalThis.fetch = origFetch;
  }
});

// A static (non-refreshable) token that's rejected stays AUTH_FAILED — reauth_required
// is specifically "we refreshed and it still failed".
test('static token rejection stays AUTH_FAILED (no refresh path)', async () => {
  const client = new TeslaCamClient({ accessToken: 't', vin: 'VIN', ownerKeyPath: OWNER_KEY_PATH });
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/wake_up')) return { ok: true, status: 200, text: async () => JSON.stringify({ response: {} }) };
    if (u.includes('/signed_command')) return { ok: false, status: 403, text: async () => 'forbidden' };
    throw new Error(`unexpected fetch: ${u}`);
  };
  try {
    await assert.rejects(() => client.getStillImage({ camera: 'FRONT', timeoutMs: 5000 }), (e) => {
      assert.equal(e.code, TeslaCamErrorCode.AUTH_FAILED);
      return true;
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('getStills validates count', async () => {
  const client = new TeslaCamClient({ accessToken: 't', vin: 'V', ownerKeyPem: OWNER_KEY_PEM });
  await assert.rejects(() => client.getStills({ count: 0 }), /count must be a positive integer/);
});

// Drives getStills with a fake connect that emits synthetic frames, so we test the
// interval-spaced multi-capture + JPEG encoding without a vehicle. Real ffmpeg.
test('getStills captures `count` interval-spaced JPEGs from one session', { skip: ffmpegSkip }, async () => {
  const client = new TeslaCamClient({ accessToken: 't', vin: 'V', ownerKeyPem: OWNER_KEY_PEM });
  let closed = false;
  // Emit a frame every 15ms; with intervalMs:40 only ~1-in-3 should be grabbed.
  client._connectAndCapture = async (camera, timeoutMs, onFrame) => {
    const timer = setInterval(() => onFrame(grayFrame(64, 48)), 15);
    return {
      webrtcSession: { waitForFirstFrame: () => new Promise(() => {}) },
      close: () => {
        closed = true;
        clearInterval(timer);
      },
    };
  };
  const { images, count, camera } = await client.getStills({ camera: 'FRONT', count: 3, intervalMs: 40, timeoutMs: 5000 });
  assert.equal(count, 3);
  assert.equal(images.length, 3);
  assert.equal(camera, 'FRONT');
  for (const img of images) {
    assert.equal(img.image[0], 0xff, 'JPEG SOI');
    assert.equal(img.image[1], 0xd8);
    assert.equal(img.width, 64);
  }
  // captures are spaced by at least ~intervalMs
  assert.ok(images[1].capturedAt - images[0].capturedAt >= 30);
  assert.ok(closed, 'session closed after capture');
});
