import { TeslaCamError, TeslaCamErrorCode } from './errors.mjs';

const DEFAULT_AUTH_BASE = 'https://auth.tesla.com/oauth2/v3';
const DEFAULT_CLIENT_ID = 'ownerapi';

// Decode a JWT's `exp` (seconds since epoch) without verifying — we only use it to
// decide when to refresh proactively, never for trust. Returns 0 if unparseable.
function decodeJwtExp(jwt) {
  try {
    const payload = JSON.parse(Buffer.from(String(jwt).split('.')[1], 'base64url').toString());
    return Number(payload.exp) || 0;
  } catch {
    return 0;
  }
}

// Owner-API OAuth token manager. Optional batteries-included helper: hand its
// bound `getAccessToken` to TeslaCamClient and it keeps a valid access token
// available, refreshing via the refresh-token grant when the current one is
// missing, near expiry, or force-refreshed after an auth failure.
//
// Tesla access tokens last ~8h; refresh tokens ~90 days and may rotate on refresh.
// Provide `onRefresh` to persist the (possibly rotated) tokens so restarts survive.
export class TeslaTokenManager {
  constructor({
    refreshToken,
    accessToken = null,
    clientId = DEFAULT_CLIENT_ID,
    authBase = DEFAULT_AUTH_BASE,
    onRefresh = null,
    refreshSkewSec = 300, // deprecated/ignored — proactive refresh disabled (see getAccessToken)
  } = {}) {
    if (!refreshToken) throw new TypeError('TeslaTokenManager: refreshToken is required');
    this._refreshToken = refreshToken;
    this._accessToken = accessToken;
    this._expEpoch = accessToken ? decodeJwtExp(accessToken) : 0;
    this._clientId = clientId;
    this._authBase = authBase;
    this._onRefresh = onRefresh;
    this._refreshInFlight = null;
    // Bind so it can be passed as a bare function: getAccessToken: mgr.getAccessToken
    this.getAccessToken = this.getAccessToken.bind(this);
  }

  // Returns a valid access token. Uses the cached token until it actually expires
  // and only refreshes on demand (forceRefresh, i.e. after an auth failure) or when
  // there is no usable token at all.
  //
  // Deliberately NO proactive "refresh within a skew window": Owner API currently
  // rejects refresh_token-derived tokens outright (only interactive-login tokens are
  // accepted), so refreshing a still-valid token would swap a working token for a
  // rejected one — and rotate away the good refresh token. Refresh is kept as a
  // best-effort last resort that, when it fails, surfaces as reauth_required upstream.
  async getAccessToken({ forceRefresh = false } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const usable = this._accessToken && this._expEpoch > now + 10; // 10s guard
    if (!forceRefresh && usable) return this._accessToken;
    await this._refresh();
    return this._accessToken;
  }

  // The current refresh token (may have rotated since construction).
  get refreshToken() {
    return this._refreshToken;
  }

  async _refresh() {
    // Dedupe concurrent refreshes so N in-flight captures trigger one network call.
    if (this._refreshInFlight) return this._refreshInFlight;
    this._refreshInFlight = (async () => {
      let resp;
      try {
        resp = await fetch(`${this._authBase}/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: this._clientId,
            refresh_token: this._refreshToken,
          }),
        });
      } catch (e) {
        throw new TeslaCamError(`token refresh request failed: ${e.message}`, TeslaCamErrorCode.AUTH_FAILED, e);
      }
      const text = await resp.text();
      if (!resp.ok) {
        throw new TeslaCamError(
          `token refresh failed: ${resp.status} ${text.slice(0, 200)}`,
          TeslaCamErrorCode.AUTH_FAILED,
        );
      }
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        throw new TeslaCamError(`token refresh returned non-JSON: ${text.slice(0, 200)}`, TeslaCamErrorCode.AUTH_FAILED);
      }
      if (!data.access_token) {
        throw new TeslaCamError('token refresh response had no access_token', TeslaCamErrorCode.AUTH_FAILED);
      }
      this._accessToken = data.access_token;
      this._expEpoch = decodeJwtExp(data.access_token);
      if (data.refresh_token) this._refreshToken = data.refresh_token; // Tesla may rotate it
      if (this._onRefresh) {
        await this._onRefresh({
          accessToken: this._accessToken,
          refreshToken: this._refreshToken,
          expiresAt: this._expEpoch,
        });
      }
    })();
    try {
      await this._refreshInFlight;
    } finally {
      this._refreshInFlight = null;
    }
  }
}
