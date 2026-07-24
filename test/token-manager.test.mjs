import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TeslaTokenManager, TeslaCamError, TeslaCamErrorCode } from '../index.mjs';

// Build a fake JWT whose exp is `secondsFromNow` in the future (only the payload
// segment matters — the manager decodes exp without verifying the signature).
function jwtWithExp(secondsFromNow) {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + secondsFromNow })).toString('base64url');
  return `h.${payload}.s`;
}

function stubFetch(handler) {
  const orig = globalThis.fetch;
  globalThis.fetch = handler;
  return () => {
    globalThis.fetch = orig;
  };
}

test('requires a refreshToken', () => {
  assert.throws(() => new TeslaTokenManager({}), /refreshToken is required/);
});

test('returns a cached, still-fresh access token without hitting the network', async () => {
  let fetched = 0;
  const restore = stubFetch(async () => {
    fetched++;
    return { ok: true, status: 200, text: async () => '{}' };
  });
  try {
    const mgr = new TeslaTokenManager({ refreshToken: 'r', accessToken: jwtWithExp(3600) });
    const tok = await mgr.getAccessToken();
    assert.match(tok, /^h\./);
    assert.equal(fetched, 0, 'no refresh when the token is comfortably fresh');
  } finally {
    restore();
  }
});

test('refreshes when there is no cached access token', async () => {
  const newAccess = jwtWithExp(3600);
  let body = null;
  const restore = stubFetch(async (url, opts) => {
    body = opts.body.toString();
    return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: newAccess, refresh_token: 'r2' }) };
  });
  try {
    const mgr = new TeslaTokenManager({ refreshToken: 'r1' });
    const tok = await mgr.getAccessToken();
    assert.equal(tok, newAccess);
    assert.match(body, /grant_type=refresh_token/);
    assert.match(body, /refresh_token=r1/);
    assert.equal(mgr.refreshToken, 'r2', 'rotated refresh token is retained');
  } finally {
    restore();
  }
});

test('does NOT proactively refresh a still-valid near-expiry token', async () => {
  let fetched = 0;
  const restore = stubFetch(async () => {
    fetched++;
    return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: jwtWithExp(3600) }) };
  });
  try {
    // token expires in 60s but is still valid — must be used as-is, not refreshed
    // (Owner API rejects refresh-derived tokens, so proactive refresh is harmful).
    const near = jwtWithExp(60);
    const mgr = new TeslaTokenManager({ refreshToken: 'r', accessToken: near });
    assert.equal(await mgr.getAccessToken(), near);
    assert.equal(fetched, 0, 'no proactive refresh of a still-valid token');
  } finally {
    restore();
  }
});

test('refreshes an actually-expired token', async () => {
  const newAccess = jwtWithExp(3600);
  let fetched = 0;
  const restore = stubFetch(async () => {
    fetched++;
    return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: newAccess }) };
  });
  try {
    const mgr = new TeslaTokenManager({ refreshToken: 'r', accessToken: jwtWithExp(-10) });
    assert.equal(await mgr.getAccessToken(), newAccess);
    assert.equal(fetched, 1);
  } finally {
    restore();
  }
});

test('forceRefresh bypasses a fresh cached token', async () => {
  const newAccess = jwtWithExp(3600);
  let fetched = 0;
  const restore = stubFetch(async () => {
    fetched++;
    return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: newAccess }) };
  });
  try {
    const mgr = new TeslaTokenManager({ refreshToken: 'r', accessToken: jwtWithExp(3600) });
    await mgr.getAccessToken({ forceRefresh: true });
    assert.equal(fetched, 1);
  } finally {
    restore();
  }
});

test('fires onRefresh with the new tokens for persistence', async () => {
  const newAccess = jwtWithExp(3600);
  const persisted = [];
  const restore = stubFetch(async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ access_token: newAccess, refresh_token: 'rotated' }),
  }));
  try {
    const mgr = new TeslaTokenManager({ refreshToken: 'r', onRefresh: (t) => persisted.push(t) });
    await mgr.getAccessToken();
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].accessToken, newAccess);
    assert.equal(persisted[0].refreshToken, 'rotated');
    assert.ok(persisted[0].expiresAt > Math.floor(Date.now() / 1000));
  } finally {
    restore();
  }
});

test('a failed refresh throws AUTH_FAILED', async () => {
  const restore = stubFetch(async () => ({ ok: false, status: 400, text: async () => 'login_required' }));
  try {
    const mgr = new TeslaTokenManager({ refreshToken: 'bad' });
    await assert.rejects(() => mgr.getAccessToken(), (e) => {
      assert.ok(e instanceof TeslaCamError);
      assert.equal(e.code, TeslaCamErrorCode.AUTH_FAILED);
      return true;
    });
  } finally {
    restore();
  }
});

test('concurrent getAccessToken calls dedupe to a single refresh', async () => {
  const newAccess = jwtWithExp(3600);
  let fetched = 0;
  const restore = stubFetch(async () => {
    fetched++;
    await new Promise((r) => setTimeout(r, 20));
    return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: newAccess }) };
  });
  try {
    const mgr = new TeslaTokenManager({ refreshToken: 'r' });
    await Promise.all([mgr.getAccessToken(), mgr.getAccessToken(), mgr.getAccessToken()]);
    assert.equal(fetched, 1, 'three concurrent callers share one refresh');
  } finally {
    restore();
  }
});
