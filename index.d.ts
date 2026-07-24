/// <reference types="node" />

export type TeslaCamErrorCodeValue =
  | 'auth_failed'
  | 'reauth_required'
  | 'vehicle_offline'
  | 'session_failed'
  | 'hermes_connect_failed'
  | 'webrtc_timeout'
  | 'ice_failed'
  | 'data_limit_reached'
  | 'capture_timeout'
  | 'camera_unavailable';

export const TeslaCamErrorCode: {
  readonly AUTH_FAILED: 'auth_failed';
  readonly REAUTH_REQUIRED: 'reauth_required';
  readonly VEHICLE_OFFLINE: 'vehicle_offline';
  readonly SESSION_FAILED: 'session_failed';
  readonly HERMES_CONNECT_FAILED: 'hermes_connect_failed';
  readonly WEBRTC_TIMEOUT: 'webrtc_timeout';
  readonly ICE_FAILED: 'ice_failed';
  readonly DATA_LIMIT_REACHED: 'data_limit_reached';
  readonly CAPTURE_TIMEOUT: 'capture_timeout';
  readonly CAMERA_UNAVAILABLE: 'camera_unavailable';
};

export class TeslaCamError extends Error {
  code: TeslaCamErrorCodeValue;
  cause?: unknown;
  constructor(message: string, code: TeslaCamErrorCodeValue, cause?: unknown);
}

/** A decoded raw I420 video frame delivered to onFrame callbacks. */
export interface VideoFrame {
  width: number;
  height: number;
  data: Uint8Array;
}

export interface TeslaCamClientOptions {
  /**
   * Owner API refresh token. The client manages its own token lifecycle: it
   * refreshes on demand and refreshes + retries once on an auth failure.
   * Optionally seed with `accessToken` and persist rotations via `onTokenRefresh`.
   */
  refreshToken?: string;
  /** A static/seed Owner API access token. Alone = no refresh; with refreshToken = seed. */
  accessToken?: string;
  /** Called after an internal refresh with the (possibly rotated) tokens, for persistence. */
  onTokenRefresh?: (tokens: { accessToken: string; refreshToken: string; expiresAt: number }) => void | Promise<void>;
  /** Bring-your-own async token provider. Mutually exclusive with refreshToken/accessToken. */
  getAccessToken?: (opts?: { forceRefresh?: boolean }) => Promise<string>;
  /** Vehicle VIN. Required. */
  vin: string;
  /** Path to the ROLE_OWNER PEM. Provide this OR ownerKeyPem. */
  ownerKeyPath?: string;
  /** ROLE_OWNER PEM contents inline. Provide this OR ownerKeyPath. */
  ownerKeyPem?: string;
  /** Defaults to https://owner-api.teslamotors.com */
  ownerApiBase?: string;
  /** Defaults to the production Hermes signaling URL. */
  hermesUri?: string;
  /** X-Tesla-User-Agent value. */
  userAgent?: string;
  /** Log connection progress to stderr. */
  debug?: boolean;
}

export interface StillImageOptions {
  camera?: string;
  timeoutMs?: number;
}
export interface StillImageResult {
  image: Buffer;
  width: number;
  height: number;
  latencyMs: number;
  camera: string;
}

export interface ClipOptions {
  camera?: string;
  durationMs?: number;
  timeoutMs?: number;
}
export interface ClipResult {
  clip: Buffer;
  durationMs: number;
  latencyMs: number;
  camera: string;
}

export interface StillsOptions {
  camera?: string;
  /** How many stills to capture from the one session. Default 3. */
  count?: number;
  /** Minimum spacing between captured stills, ms. Default 1000. */
  intervalMs?: number;
  timeoutMs?: number;
}
export interface StillsResult {
  images: Array<{ image: Buffer; width: number; height: number; capturedAt: number }>;
  count: number;
  latencyMs: number;
  camera: string;
}

export interface LiveStreamOptions {
  camera?: string;
  onFrame: (frame: VideoFrame) => void;
  timeoutMs?: number;
}
export interface LiveStreamHandle {
  close(): void;
}

export class TeslaCamClient {
  constructor(options: TeslaCamClientOptions);
  /** Current refresh token when the client manages its own lifecycle; null otherwise. */
  readonly refreshToken: string | null;
  /** Capture a single still. Returns a JPEG Buffer. Reconnects fresh. */
  getStillImage(options?: StillImageOptions): Promise<StillImageResult>;
  /** Capture a short clip. Returns an MPEG-TS Buffer. Reconnects fresh. */
  getClip(options?: ClipOptions): Promise<ClipResult>;
  /** Capture several stills from one session (one wake). Returns JPEGs in order. */
  getStills(options?: StillsOptions): Promise<StillsResult>;
  /** Connect once and stream frames until handle.close(). Caller owns the lifetime. */
  openLiveStream(options: LiveStreamOptions): Promise<LiveStreamHandle>;
  /**
   * Open a dashcam session (one wake/connect) exposing list/metadata/download.
   * Prefer this when doing several operations; call handle.close() when done.
   */
  openDashcam(options?: { timeoutMs?: number }): Promise<DashcamSession>;
  /** One-shot: list stored dashcam/sentry clips. */
  listClips(options?: { timeoutMs?: number }): Promise<DashcamClip[]>;
  /** One-shot: fetch a clip's metadata. */
  getClipMetadata(eventPath: string, options?: { timeoutMs?: number }): Promise<DashcamClipMetadata>;
  /** One-shot: download a clip segment as MP4. */
  downloadClip(options: DownloadClipOptions): Promise<DownloadClipResult>;
}

export interface DashcamSession {
  listClips(options?: { timeoutMs?: number }): Promise<DashcamClip[]>;
  getMetadata(eventPath: string, options?: { timeoutMs?: number }): Promise<DashcamClipMetadata>;
  downloadClip(options: DownloadClipOptions): Promise<DownloadClipResult>;
  close(): void;
}

export interface DashcamClip {
  /** Path/handle on the vehicle's USB drive (falls back to eventName). */
  eventPath: string;
  /** Folder name, `YYYY-MM-DD_HH-MM-SS`. */
  eventName: string;
  /** 'sentry' | 'saved' | 'emergency' | 'internal'. */
  type: string;
  isSentry: boolean;
  raw?: unknown;
}

export interface DashcamClipMetadata {
  name: string | null;
  city: string | null;
  /** Sentry trigger reason, e.g. "sentry_aware_object_detection". */
  reason: string | null;
  totalDurationMs: number | null;
  earliestClipTimeMs: number | null;
  eventEpochTimeMs: number | null;
  triggerTimeMs: number | null;
  timestampEpochMs: number | null;
  cameras: string[] | null;
  isSentry: boolean;
  /** Estimated event location. */
  lat: number | null;
  lon: number | null;
  /** Clip preview thumbnail (PNG), streamed with the metadata. */
  thumbnail: Buffer | null;
  raw?: unknown;
}

export interface DownloadClipOptions {
  eventPath: string;
  camera?: string;
  startMs?: number;
  /** Defaults to the clip's totalDurationMs (fetched via metadata) if omitted. */
  durationMs?: number;
  timeoutMs?: number;
}
export interface DownloadClipResult {
  video: Buffer; // MP4
  camera: string;
  eventPath: string;
  durationMs: number;
  bytes: number;
}

export interface TeslaTokenManagerOptions {
  /** Owner API refresh token (~90 days). Required. */
  refreshToken: string;
  /** Optional seed access token, reused until near expiry. */
  accessToken?: string | null;
  /** OAuth client id. Defaults to 'ownerapi'. */
  clientId?: string;
  /** OAuth base URL. Defaults to https://auth.tesla.com/oauth2/v3 */
  authBase?: string;
  /** Called after each refresh with the (possibly rotated) tokens, for persistence. */
  onRefresh?: (tokens: { accessToken: string; refreshToken: string; expiresAt: number }) => void | Promise<void>;
  /** Refresh when the cached token is within this many seconds of expiry. Default 300. */
  refreshSkewSec?: number;
}

export class TeslaTokenManager {
  constructor(options: TeslaTokenManagerOptions);
  /** Bound — safe to pass directly as TeslaCamClient's getAccessToken. */
  getAccessToken: (opts?: { forceRefresh?: boolean }) => Promise<string>;
  /** The current refresh token (may have rotated since construction). */
  readonly refreshToken: string;
}
