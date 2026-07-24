import { randomUUID } from 'node:crypto';
import { loadOwnerKey, newRoutingAddress, decryptResp } from './crypto.mjs';
import { wakeVehicle, establishSession } from './session.mjs';
import { connectHermes, hermesSendSignedAction, sendWebcamInit, sendVideoRequest, parseHeartbeatIceServers, sendNativeSignal } from './hermes.mjs';
import { createWebrtcSession } from './webrtc.mjs';
import {
  createDashcamSession,
  parseClipList,
  looksLikeClipList,
  looksLikeMetadata,
  parseClipMetadata,
  listEventsCommand,
  metadataCommand,
  playEventCommand,
  DOWNLOAD_BITRATE,
} from './dashcam.mjs';
import { createClipDownloader } from './download-clip.mjs';
import { encodeFrameToJpeg } from './capture-still.mjs';
import { createClipRecorder } from './capture-clip.mjs';
import { iceServersForVehicle, parseSignalJson, normalizeWebcamCameraToken } from './sdp.mjs';
import { RoutableMessage, Response, Action, ProtoMessage } from './proto.mjs';
import { TeslaCamError, TeslaCamErrorCode } from './errors.mjs';
import { TeslaTokenManager } from './token-manager.mjs';

const DEFAULT_OWNER_API = 'https://owner-api.teslamotors.com';
const DEFAULT_HERMES_URI = 'wss://signaling.vn.teslamotors.com:443/v1/mobile';
const DEFAULT_USER_AGENT = 'TeslaApp/4.53.1-2748/android/14';

export class TeslaCamClient {
  constructor({
    accessToken,
    refreshToken,
    getAccessToken,
    onTokenRefresh,
    vin,
    ownerKeyPath,
    ownerKeyPem,
    ownerApiBase,
    hermesUri,
    userAgent,
    debug = false,
  } = {}) {
    // Exactly one auth source. Precedence of the three forms:
    //   - refreshToken  → the client owns the full token lifecycle (builds a
    //                     TeslaTokenManager internally; accessToken may seed it).
    //   - getAccessToken→ caller supplies their own async token provider.
    //   - accessToken   → a single static token (no refresh).
    if (getAccessToken && (refreshToken || accessToken)) {
      throw new TypeError('TeslaCamClient: getAccessToken cannot be combined with refreshToken/accessToken');
    }
    if (!getAccessToken && !refreshToken && !accessToken) {
      throw new TypeError('TeslaCamClient: provide refreshToken, accessToken, or getAccessToken');
    }
    if (getAccessToken && typeof getAccessToken !== 'function') {
      throw new TypeError('TeslaCamClient: getAccessToken must be an async function');
    }
    if (!vin) throw new TypeError('TeslaCamClient: vin is required');
    if (!ownerKeyPath && !ownerKeyPem) {
      throw new TypeError('TeslaCamClient: one of ownerKeyPath or ownerKeyPem is required');
    }
    if (ownerKeyPath && ownerKeyPem) {
      throw new TypeError('TeslaCamClient: pass only one of ownerKeyPath / ownerKeyPem, not both');
    }
    // No disk/network I/O here — owner key parsing and the @roamhq/wrtc import are
    // both deferred to first use, and cached afterward.
    if (refreshToken) {
      // The client manages its own token lifecycle: refreshes on demand, refreshes +
      // retries once on an auth failure, and forwards rotations to onTokenRefresh.
      this._tokenManager = new TeslaTokenManager({
        refreshToken,
        accessToken: accessToken || null,
        onRefresh: onTokenRefresh || null,
      });
      this._getAccessToken = this._tokenManager.getAccessToken;
      this._staticAccessToken = null;
    } else {
      this._tokenManager = null;
      this._getAccessToken = getAccessToken || null;
      this._staticAccessToken = accessToken || null; // static: can't be refreshed
    }
    this._vin = vin;
    this._ownerKeyPath = ownerKeyPath;
    this._ownerKeyPem = ownerKeyPem;
    this._ownerApiBase = ownerApiBase || DEFAULT_OWNER_API;
    this._hermesUri = hermesUri || DEFAULT_HERMES_URI;
    this._userAgent = userAgent || DEFAULT_USER_AGENT;
    this._ownerKey = null;
    this._wrtc = null;
    this._debug = !!debug;
  }

  _log(message) {
    if (this._debug) console.error(`[tesla-cam] ${message}`);
  }

  async _ensureOwnerKey() {
    if (!this._ownerKey) {
      this._ownerKey = loadOwnerKey(this._ownerKeyPath || this._ownerKeyPem, { isPath: !!this._ownerKeyPath });
    }
    return this._ownerKey;
  }

  async _ensureWrtc() {
    if (!this._wrtc) {
      try {
        const mod = await import('@roamhq/wrtc');
        this._wrtc = mod.default || mod;
      } catch (e) {
        throw new TeslaCamError(`failed to load @roamhq/wrtc: ${e.message}`, TeslaCamErrorCode.WEBRTC_TIMEOUT, e);
      }
    }
    return this._wrtc;
  }

  get _canRefreshToken() {
    return !!this._getAccessToken;
  }

  // The current refresh token when the client manages its own lifecycle (may have
  // rotated since construction); null for the static/provider auth forms. Handy for
  // persisting on shutdown if you didn't pass onTokenRefresh.
  get refreshToken() {
    return this._tokenManager ? this._tokenManager.refreshToken : null;
  }

  async _resolveAccessToken({ forceRefresh = false } = {}) {
    if (this._getAccessToken) {
      const token = await this._getAccessToken({ forceRefresh });
      if (!token) throw new TeslaCamError('getAccessToken returned no token', TeslaCamErrorCode.AUTH_FAILED);
      return token;
    }
    return this._staticAccessToken;
  }

  async getStillImage({ camera = 'FRONT', timeoutMs = 70000 } = {}) {
    const startedAt = Date.now();
    let handle = null;
    try {
      const work = (async () => {
        handle = await this._connectAndCapture(camera, timeoutMs, () => {});
        const frame = await handle.webrtcSession.waitForFirstFrame();
        const image = await encodeFrameToJpeg(frame);
        return { image, width: frame.width, height: frame.height, latencyMs: Date.now() - startedAt, camera };
      })();
      return await Promise.race([work, this._timeoutRejection(timeoutMs)]);
    } finally {
      handle?.close();
    }
  }

  async getClip({ camera = 'FRONT', durationMs = 5000, timeoutMs = 70000 } = {}) {
    const startedAt = Date.now();
    let handle = null;
    const recorder = createClipRecorder({ durationMs });
    try {
      const work = (async () => {
        handle = await this._connectAndCapture(camera, timeoutMs, (frame) => recorder.pushFrame(frame));
        const clip = await recorder.finished;
        return { clip, durationMs, latencyMs: Date.now() - startedAt, camera };
      })();
      return await Promise.race([work, this._timeoutRejection(timeoutMs)]);
    } finally {
      recorder.stop();
      handle?.close();
    }
  }

  // Capture several stills from a SINGLE session (one wake/connect), spaced roughly
  // intervalMs apart. Cheaper and faster than N separate getStillImage() calls, and
  // gentler on the vehicle (one wake). Returns JPEGs in capture order.
  async getStills({ camera = 'FRONT', count = 3, intervalMs = 1000, timeoutMs = 70000 } = {}) {
    if (!Number.isInteger(count) || count < 1) throw new TypeError('getStills: count must be a positive integer');
    const startedAt = Date.now();
    let handle = null;
    const grabbed = [];
    let lastAt = 0;
    let resolveDone;
    const done = new Promise((r) => (resolveDone = r));
    try {
      const work = (async () => {
        handle = await this._connectAndCapture(camera, timeoutMs, (frame) => {
          if (grabbed.length >= count) return;
          const now = Date.now();
          if (lastAt !== 0 && now - lastAt < intervalMs) return;
          lastAt = now;
          // Copy the frame — the underlying buffer is reused by the sink after this.
          grabbed.push({ width: frame.width, height: frame.height, data: Buffer.from(frame.data), capturedAt: now });
          if (grabbed.length >= count) resolveDone();
        });
        await done;
        const images = [];
        for (const f of grabbed) {
          images.push({ image: await encodeFrameToJpeg(f), width: f.width, height: f.height, capturedAt: f.capturedAt });
        }
        return { images, count: images.length, latencyMs: Date.now() - startedAt, camera };
      })();
      return await Promise.race([work, this._timeoutRejection(timeoutMs)]);
    } finally {
      handle?.close();
    }
  }

  // Public streaming primitive for continuous consumption (e.g. a live viewer).
  // Connects fresh, invokes onFrame for every decoded I420 frame, and resolves to
  // a handle with close(). Unlike getStillImage/getClip this does not auto-stop —
  // the caller owns the lifetime and must call handle.close() when done.
  async openLiveStream({ camera = 'FRONT', onFrame, timeoutMs = 70000 } = {}) {
    if (typeof onFrame !== 'function') throw new TypeError('openLiveStream: onFrame callback is required');
    const handle = await this._connectAndCapture(camera, timeoutMs, onFrame);
    return { close: handle.close };
  }

  _timeoutRejection(timeoutMs) {
    return new Promise((_, reject) => {
      setTimeout(() => reject(new TeslaCamError('capture timed out', TeslaCamErrorCode.CAPTURE_TIMEOUT)), timeoutMs);
    });
  }

  // One attempt at the token-using bootstrap: resolve access token, wake, establish
  // the signed-command session, connect the Hermes WS. Returns the live ws + session
  // state, or throws (AUTH_FAILED is retryable by the caller with forceRefresh).
  //
  // These network calls have no per-request timeout of their own, so a stalled
  // connection would otherwise leak a socket past the caller's timeout. The
  // AbortController aborts them all at the deadline; it's cleared the moment the WS
  // is open (after which the capture Promise's own timer + cleanup take over).
  async _bootstrap({ ownerKey, deadlineAt, forceRefresh }) {
    const accessToken = await this._resolveAccessToken({ forceRefresh });
    const routingAddress = newRoutingAddress();
    const ac = new AbortController();
    const bootstrapTimer = setTimeout(() => ac.abort(), Math.max(0, deadlineAt - Date.now()));
    try {
      this._log('waking vehicle...');
      await wakeVehicle({ ownerApiBase: this._ownerApiBase, accessToken, vin: this._vin, signal: ac.signal });

      this._log('establishing OAPI session...');
      const sessionState = await establishSession(
        {
          ownerApiBase: this._ownerApiBase,
          accessToken,
          vin: this._vin,
          clientPublicKey: ownerKey.clientPublicKey,
          ecdh: ownerKey.ecdh,
          routingAddress,
          signal: ac.signal,
        },
        { retryMs: Math.max(0, deadlineAt - Date.now()) },
      );

      this._log('session established, connecting to Hermes...');
      const { ws, vehicleJwt } = await connectHermes({
        ownerApiBase: this._ownerApiBase,
        accessToken,
        vin: this._vin,
        publicKeyId: ownerKey.publicKeyId,
        userAgent: this._userAgent,
        hermesUri: this._hermesUri,
        signal: ac.signal,
      });
      return { ws, vehicleJwt, sessionState, routingAddress };
    } finally {
      clearTimeout(bootstrapTimer);
    }
  }

  // Runs the full fresh connect cycle: wake -> OAPI session -> Hermes connect ->
  // createStreamSession -> video-request -> webcam init -> wait for webcam:ready ->
  // create the WebRTC session -> send offer. Resolves once the offer has been sent
  // (video frames arrive asynchronously after that via `onFrame`). No connection
  // state is kept on `this` — every call starts from scratch, per the reconnect-
  // fresh-per-call design (no persistent/kept-alive session between calls).
  async _connectAndCapture(camera, timeoutMs, onFrame) {
    const ownerKey = await this._ensureOwnerKey();
    const wrtc = await this._ensureWrtc();
    // Normalize once (lowercase, underscore->hyphen) so the video-request action and
    // the webcam:signal offer both carry the identical camera token — the vehicle
    // correlates the two by this string, so they must not diverge.
    const cameraParam = normalizeWebcamCameraToken(camera || 'FRONT') || 'front';

    const deadlineAt = Date.now() + timeoutMs;
    const streamSessionId = randomUUID();
    let webrtcSessionId = randomUUID();
    let webcamUuid = randomUUID();

    // Bootstrap with one auth-refresh retry: if the access token has expired and a
    // refresh provider is available, refresh once and reconnect from scratch.
    let boot;
    try {
      boot = await this._bootstrap({ ownerKey, deadlineAt, forceRefresh: false });
    } catch (e) {
      if (e?.code === TeslaCamErrorCode.AUTH_FAILED && this._canRefreshToken) {
        this._log('auth failed; refreshing token and retrying once...');
        try {
          boot = await this._bootstrap({ ownerKey, deadlineAt, forceRefresh: true });
        } catch (e2) {
          // Refreshing didn't help — Owner API still rejects the token (a flagged
          // login session, or a refresh token that's no longer honored). A refresh
          // can't recover this; the caller has to reauthenticate interactively.
          if (e2?.code === TeslaCamErrorCode.AUTH_FAILED) {
            throw new TeslaCamError(
              'Owner API rejected the token even after refreshing — reauthenticate ' +
                'interactively (a fresh login) and update your refresh token.',
              TeslaCamErrorCode.REAUTH_REQUIRED,
              e2,
            );
          }
          throw e2;
        }
      } else {
        throw e;
      }
    }
    const { ws, vehicleJwt, sessionState, routingAddress } = boot;
    this._log('Hermes connected');

    const hermesCtx = { ws, session: sessionState, vin: this._vin, vehicleJwt, routingAddress, streamSessionId };

    return new Promise((resolvePromise, rejectPromise) => {
      let bootstrapSettled = false;
      let cleanedUp = false;
      let webrtcSession = null;
      let iceServers = null;
      let webcamReady = false;

      const overallTimer = setTimeout(() => {
        fail(new TeslaCamError('timed out waiting for webcam:ready/offer', TeslaCamErrorCode.WEBRTC_TIMEOUT));
      }, Math.max(0, deadlineAt - Date.now()));

      function cleanup() {
        if (cleanedUp) return;
        cleanedUp = true;
        clearTimeout(overallTimer);
        ws.removeAllListeners('message');
        ws.removeAllListeners('error');
        ws.removeAllListeners('close');
        try {
          webrtcSession?.close();
        } catch {}
        try {
          ws.close();
        } catch {}
      }

      function fail(err) {
        if (!bootstrapSettled) {
          bootstrapSettled = true;
          cleanup();
          rejectPromise(err);
        } else {
          // Post-connect fatal error (e.g. ICE dropped mid-clip) — just tear down;
          // an in-flight capture (e.g. the clip recorder) degrades gracefully on
          // its own rather than being force-failed here.
          cleanup();
        }
      }

      function succeed(result) {
        if (bootstrapSettled) return;
        bootstrapSettled = true;
        clearTimeout(overallTimer);
        resolvePromise(result);
      }

      ws.on('error', (e) => {
        fail(new TeslaCamError(`Hermes WebSocket error: ${e.message}`, TeslaCamErrorCode.HERMES_CONNECT_FAILED, e));
      });
      ws.on('close', () => {
        fail(new TeslaCamError('Hermes WebSocket closed unexpectedly', TeslaCamErrorCode.HERMES_CONNECT_FAILED));
      });

      ws.on('message', async (data) => {
        let msg;
        try {
          msg = ProtoMessage.decode(Buffer.from(data));
        } catch {
          return;
        }
        const cmd = msg.commandMessage;
        if (!cmd) return;

        const iceFromHeartbeat = parseHeartbeatIceServers(cmd);
        if (iceFromHeartbeat) {
          iceServers = iceFromHeartbeat;
          if (!webcamReady) sendWebcamInit(hermesCtx, webrtcSessionId, webcamUuid, iceServersForVehicle(iceServers));
          return;
        }
        if (cmd.commandType !== 1048 || !cmd.payload?.length) return;

        let rm;
        try {
          rm = RoutableMessage.decode(Buffer.from(cmd.payload));
        } catch {
          return;
        }
        const decrypted = decryptResp(sessionState, this._vin, rm);
        if (!decrypted?.length) return;
        let carResp;
        try {
          carResp = Response.decode(Buffer.from(decrypted));
        } catch {
          return;
        }

        let sm = null;
        if (carResp.streamMessage?.data?.length) {
          const sid = carResp.streamMessage.sessionId || '';
          if (streamSessionId && sid && sid !== streamSessionId) return;
          sm = parseSignalJson(Buffer.from(carResp.streamMessage.data).toString('utf8'));
        } else if (carResp.webrtcResponse?.responseData?.length) {
          sm = parseSignalJson(Buffer.from(carResp.webrtcResponse.responseData).toString('utf8'));
        }
        if (!sm) return;

        if (sm.data_limit_reached) {
          fail(new TeslaCamError('webcam data cap reached', TeslaCamErrorCode.DATA_LIMIT_REACHED));
          return;
        }
        if (sm.msg_type === 'webcam:unavailable') {
          fail(new TeslaCamError(`camera unavailable: ${sm.reason || 'unknown'}`, TeslaCamErrorCode.CAMERA_UNAVAILABLE));
          return;
        }
        if (sm.msg_type === 'webcam:ready') {
          if (webcamReady) return;
          webcamReady = true;
          const receivedUuid = sm.webcam_uuid || sm.webcamUuid || sm.uuid || sm.uid;
          if (receivedUuid) webcamUuid = receivedUuid;
          const receivedUid = sm.uid || sm.session_id || sm.sessionId;
          if (receivedUid) webrtcSessionId = receivedUid;

          this._log('webcam:ready, creating WebRTC offer...');
          let loggedFirstFrame = false;
          webrtcSession = createWebrtcSession({
            wrtc,
            iceServers,
            camera: cameraParam,
            hermesCtx,
            onFrame: (frame) => {
              if (!loggedFirstFrame) {
                loggedFirstFrame = true;
                this._log(`first frame received (${frame.width}x${frame.height})`);
              }
              onFrame(frame);
            },
            onFatalError: fail,
            onDebug: (msg) => this._log(msg),
          });
          try {
            const { videoDirection } = await webrtcSession.sendOffer();
            this._log(`offer sent (video direction requested=${videoDirection})`);
          } catch (e) {
            fail(e instanceof TeslaCamError ? e : new TeslaCamError(`failed to send offer: ${e.message}`, TeslaCamErrorCode.WEBRTC_TIMEOUT, e));
            return;
          }
          succeed({ webrtcSession, close: cleanup });
          return;
        }

        if (webrtcSession) {
          try {
            await webrtcSession.handleSignalResponse(sm);
          } catch {}
        }
      });

      (async () => {
        try {
          const actionBytes = Action.encode(
            Action.create({ vehicleAction: { createStreamSession: { sessionId: streamSessionId } } }),
          ).finish();
          hermesSendSignedAction(hermesCtx, actionBytes, 30);
          sendVideoRequest(hermesCtx, cameraParam);
          sendWebcamInit(hermesCtx, webrtcSessionId, webcamUuid, []);
        } catch (e) {
          fail(e instanceof TeslaCamError ? e : new TeslaCamError(`bootstrap failed: ${e.message}`, TeslaCamErrorCode.SESSION_FAILED, e));
        }
      })();
    });
  }

  // --- Dashcam / sentry clip browsing (native webrtc:signal DataChannel path) ---

  // Open a dashcam session (one wake/connect) exposing list/metadata/download.
  // The caller owns the lifetime and must call handle.close() when done.
  async openDashcam({ timeoutMs = 70000 } = {}) {
    const handle = await this._connectDashcam(timeoutMs);
    const session = handle.session;
    await session.waitForOpen();
    this._log('dashcam channel open');
    const client = this;

    async function listClips({ timeoutMs: t = 60000 } = {}) {
      const p = session.awaitJson((o) => looksLikeClipList(o) || (o && o.Error), t);
      session.sendCommand(listEventsCommand());
      const obj = await p;
      if (obj && obj.Error) throw new TeslaCamError(`dashcam error: ${obj.Error}`, TeslaCamErrorCode.SESSION_FAILED);
      return parseClipList(obj);
    }

    async function getMetadata(eventPath, { timeoutMs: t = 60000 } = {}) {
      const p = session.awaitJson((o) => looksLikeMetadata(o) || (o && o.Error), t);
      session.sendCommand(metadataCommand(eventPath));
      const obj = await p;
      if (obj && obj.Error) throw new TeslaCamError(`dashcam error: ${obj.Error}`, TeslaCamErrorCode.SESSION_FAILED);
      return parseClipMetadata(obj);
    }

    async function downloadClip({ eventPath, camera = 'FRONT', startMs = 0, durationMs, timeoutMs: t = 120000 } = {}) {
      if (!eventPath) throw new TypeError('downloadClip: eventPath is required');
      // The vehicle requires a metadata: request for the clip before it answers
      // play_event: (the app's player screen loads metadata first). It also gives
      // the clip duration.
      const meta = await getMetadata(eventPath, { timeoutMs: Math.min(t, 60000) });
      if (durationMs == null) durationMs = meta.totalDurationMs || 60000;
      const startedAt = Date.now();
      const dl = createClipDownloader({ idleMs: 3000, maxMs: t });
      session.startVideoSink({ onNal: dl.onNal, onEnd: dl.onEnd });
      // The trailing :<bitrate> is only valid on vehicles that advertise flexible
      // dashcam bitrate; on others it's an extra field and the command is dropped.
      // Send with bitrate, and if no video has started shortly after, retry without.
      const retryTimer = setTimeout(() => {
        if (dl.bytesIn === 0) {
          client._log('dashcam: no video with bitrate arg; retrying play_event without bitrate');
          try {
            session.sendCommand(playEventCommand({ eventPath, startMs, durationMs, camera }));
          } catch {}
        }
      }, 4000);
      try {
        session.sendCommand(playEventCommand({ eventPath, startMs, durationMs, camera, bitrate: DOWNLOAD_BITRATE }));
        const video = await Promise.race([dl.finished, client._timeoutRejection(t)]);
        client._log(`dashcam download: ${video.length} bytes (${Date.now() - startedAt}ms)`);
        return { video, camera, eventPath, durationMs, bytes: video.length };
      } finally {
        clearTimeout(retryTimer);
        session.stopVideoSink();
        dl.stop();
      }
    }

    return { listClips, getMetadata, downloadClip, session, close: handle.close };
  }

  // --- Convenience one-shots (each opens + operates + closes a session) ---

  async listClips({ timeoutMs = 70000 } = {}) {
    const dash = await this.openDashcam({ timeoutMs });
    try {
      return await dash.listClips({ timeoutMs });
    } finally {
      dash.close();
    }
  }

  async getClipMetadata(eventPath, { timeoutMs = 70000 } = {}) {
    const dash = await this.openDashcam({ timeoutMs });
    try {
      return await dash.getMetadata(eventPath, { timeoutMs });
    } finally {
      dash.close();
    }
  }

  async downloadClip({ eventPath, camera = 'FRONT', startMs = 0, durationMs, timeoutMs = 120000 } = {}) {
    const dash = await this.openDashcam({ timeoutMs });
    try {
      return await dash.downloadClip({ eventPath, camera, startMs, durationMs, timeoutMs });
    } finally {
      dash.close();
    }
  }

  // Establishes a data-only WebRTC DataChannel session to the dashcam subsystem.
  // Reuses the same wake/session/Hermes bootstrap as the live camera, but signals
  // with the native webrtc:signal envelope and skips createStreamSession/webcam:init.
  async _connectDashcam(timeoutMs) {
    const ownerKey = await this._ensureOwnerKey();
    const wrtc = await this._ensureWrtc();
    const deadlineAt = Date.now() + timeoutMs;
    const uid = randomUUID(); // 36 chars — signaling uid + data-channel prefix

    let boot;
    try {
      boot = await this._bootstrap({ ownerKey, deadlineAt, forceRefresh: false });
    } catch (e) {
      if (e?.code === TeslaCamErrorCode.AUTH_FAILED && this._canRefreshToken) {
        this._log('auth failed; refreshing token and retrying once...');
        try {
          boot = await this._bootstrap({ ownerKey, deadlineAt, forceRefresh: true });
        } catch (e2) {
          if (e2?.code === TeslaCamErrorCode.AUTH_FAILED) {
            throw new TeslaCamError(
              'Owner API rejected the token even after refreshing — reauthenticate interactively.',
              TeslaCamErrorCode.REAUTH_REQUIRED,
              e2,
            );
          }
          throw e2;
        }
      } else {
        throw e;
      }
    }
    const { ws, vehicleJwt, sessionState, routingAddress } = boot;
    this._log('Hermes connected (dashcam)');
    const hermesCtx = { ws, session: sessionState, vin: this._vin, vehicleJwt, routingAddress };

    return new Promise((resolvePromise, rejectPromise) => {
      let settled = false;
      let cleanedUp = false;
      let session = null;
      let offerSent = false;

      const overallTimer = setTimeout(() => {
        fail(new TeslaCamError('timed out establishing dashcam session', TeslaCamErrorCode.WEBRTC_TIMEOUT));
      }, Math.max(0, deadlineAt - Date.now()));

      function cleanup() {
        if (cleanedUp) return;
        cleanedUp = true;
        clearTimeout(overallTimer);
        ws.removeAllListeners('message');
        ws.removeAllListeners('error');
        ws.removeAllListeners('close');
        try {
          session?.close();
        } catch {}
        try {
          ws.close();
        } catch {}
      }
      function fail(err) {
        if (!settled) {
          settled = true;
          cleanup();
          rejectPromise(err);
        } else {
          cleanup();
        }
      }
      function succeed(result) {
        if (settled) return;
        settled = true;
        clearTimeout(overallTimer);
        resolvePromise(result);
      }

      const startSession = (iceServers) => {
        if (offerSent) return;
        offerSent = true;
        this._log('dashcam: creating data-only offer...');
        session = createDashcamSession({
          wrtc,
          iceServers,
          uid,
          protocolV: 3,
          sendSignal: (payload) => sendNativeSignal(hermesCtx, payload),
          onFatalError: fail,
          onDebug: (m) => this._log(`dashcam: ${m}`),
        });
        session.waitForOpen().then(
          () => succeed({ session, close: cleanup }),
          () => {}, // failures surface via onFatalError -> fail()
        );
        session.sendOffer().catch((e) =>
          fail(e instanceof TeslaCamError ? e : new TeslaCamError(`dashcam offer failed: ${e.message}`, TeslaCamErrorCode.WEBRTC_TIMEOUT, e)),
        );
      };

      ws.on('error', (e) => fail(new TeslaCamError(`Hermes WebSocket error: ${e.message}`, TeslaCamErrorCode.HERMES_CONNECT_FAILED, e)));
      ws.on('close', () => fail(new TeslaCamError('Hermes WebSocket closed unexpectedly', TeslaCamErrorCode.HERMES_CONNECT_FAILED)));

      ws.on('message', async (data) => {
        let msg;
        try {
          msg = ProtoMessage.decode(Buffer.from(data));
        } catch {
          return;
        }
        const cmd = msg.commandMessage;
        if (!cmd) return;

        const iceFromHeartbeat = parseHeartbeatIceServers(cmd);
        if (iceFromHeartbeat) {
          startSession(iceFromHeartbeat); // first heartbeat carries ICE config; kick off the offer
          return;
        }
        if (cmd.commandType !== 1048 || !cmd.payload?.length) return;
        let rm;
        try {
          rm = RoutableMessage.decode(Buffer.from(cmd.payload));
        } catch {
          return;
        }
        const decrypted = decryptResp(sessionState, this._vin, rm);
        if (!decrypted?.length) return;
        let carResp;
        try {
          carResp = Response.decode(Buffer.from(decrypted));
        } catch {
          return;
        }
        let sm = null;
        if (carResp.streamMessage?.data?.length) {
          sm = parseSignalJson(Buffer.from(carResp.streamMessage.data).toString('utf8'));
        } else if (carResp.webrtcResponse?.responseData?.length) {
          sm = parseSignalJson(Buffer.from(carResp.webrtcResponse.responseData).toString('utf8'));
        }
        if (!sm) return;

        if (sm.data_limit_reached || (sm.msg_type === 'dashcam' && sm.data_limit_reached)) {
          fail(new TeslaCamError('dashcam data cap reached', TeslaCamErrorCode.DATA_LIMIT_REACHED));
          return;
        }
        if (sm.msg_type === 'dashcam' && sm.rejected) {
          fail(new TeslaCamError(`dashcam rejected: ${sm.reason || 'unknown'}`, TeslaCamErrorCode.CAMERA_UNAVAILABLE));
          return;
        }
        if (session) {
          try {
            await session.handleSignalResponse(sm);
          } catch {}
        }
      });
    });
  }
}
