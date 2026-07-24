export const TeslaCamErrorCode = Object.freeze({
  AUTH_FAILED: 'auth_failed',
  // A refresh happened but Owner API still rejected the token — the login session
  // is likely flagged, or the refresh token is no longer honored. A refresh can't
  // fix this; the caller must reauthenticate interactively (a fresh login session).
  REAUTH_REQUIRED: 'reauth_required',
  VEHICLE_OFFLINE: 'vehicle_offline',
  SESSION_FAILED: 'session_failed',
  HERMES_CONNECT_FAILED: 'hermes_connect_failed',
  WEBRTC_TIMEOUT: 'webrtc_timeout',
  ICE_FAILED: 'ice_failed',
  DATA_LIMIT_REACHED: 'data_limit_reached',
  CAPTURE_TIMEOUT: 'capture_timeout',
  CAMERA_UNAVAILABLE: 'camera_unavailable',
});

export class TeslaCamError extends Error {
  constructor(message, code, cause) {
    super(message);
    this.name = 'TeslaCamError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
    Error.captureStackTrace?.(this, TeslaCamError);
  }
}
