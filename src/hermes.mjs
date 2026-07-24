import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { ProtoMessage, Action } from './proto.mjs';
import { buildAesGcmSigned } from './crypto.mjs';
import { webcamInitPayload, webcamSignalOfferPayload, webcamSignalCandidatePayload, webcamPingPayload } from './sdp.mjs';
import { TeslaCamError, TeslaCamErrorCode } from './errors.mjs';

const PING_MSG_TYPES = ['webcam:ping', 'control:ping'];

export async function connectHermes({ ownerApiBase, accessToken, vin, publicKeyId, userAgent, hermesUri, signal }) {
  const hermesConnId = randomUUID();
  const [vJwtResp, uJwtResp] = await Promise.all([
    fetch(`${ownerApiBase}/api/1/vehicles/${vin}/jwt/hermes?uuid=${hermesConnId}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'X-Tesla-App-Key': publicKeyId },
      signal,
    }),
    fetch(`${ownerApiBase}/api/1/users/jwt/hermes?uuid=${hermesConnId}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'X-Tesla-App-Key': publicKeyId },
      signal,
    }),
  ]);
  if (!vJwtResp.ok || !uJwtResp.ok) {
    // An expired/invalid access token shows up here as 401/403 — surface it as
    // AUTH_FAILED so the client's refresh-and-retry path can catch it.
    const authFailed = [vJwtResp.status, uJwtResp.status].some((s) => s === 401 || s === 403);
    throw new TeslaCamError(
      `Hermes JWT fetch failed: v=${vJwtResp.status} u=${uJwtResp.status}`,
      authFailed ? TeslaCamErrorCode.AUTH_FAILED : TeslaCamErrorCode.HERMES_CONNECT_FAILED,
    );
  }
  const vehicleJwt = (await vJwtResp.json()).token;
  const userJwt = (await uJwtResp.json()).token;

  const ws = new WebSocket(hermesUri, {
    headers: {
      'X-Jwt': userJwt,
      'X-Tesla-User-Agent': userAgent,
      'X-Tesla-App-Key': publicKeyId,
      'X-Connection-Id': hermesConnId,
      'connect_on_demand': 'true',
    },
    perMessageDeflate: false,
  });
  ws.binaryType = 'arraybuffer';

  try {
    await new Promise((resolvePromise, reject) => {
      const onOpen = () => {
        cleanup();
        resolvePromise();
      };
      const onError = (e) => {
        cleanup();
        reject(new TeslaCamError(`Hermes WebSocket connect failed: ${e.message}`, TeslaCamErrorCode.HERMES_CONNECT_FAILED, e));
      };
      const onAbort = () => {
        cleanup();
        reject(new TeslaCamError('Hermes WebSocket connect aborted (timeout)', TeslaCamErrorCode.HERMES_CONNECT_FAILED));
      };
      function cleanup() {
        ws.removeListener('open', onOpen);
        ws.removeListener('error', onError);
        signal?.removeEventListener('abort', onAbort);
      }
      if (signal?.aborted) return onAbort();
      ws.once('open', onOpen);
      ws.once('error', onError);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  } catch (e) {
    // Never leave a half-open socket dangling if the open-wait rejected.
    try {
      ws.close();
    } catch {}
    throw e;
  }

  return { ws, vehicleJwt };
}

// hermesCtx = { ws, session, vin, vehicleJwt, routingAddress, streamSessionId }

export function hermesSendSignedAction(hermesCtx, actionBytes, expirySec = 30) {
  const { ws, session, vin, vehicleJwt, routingAddress } = hermesCtx;
  const signedBytes = buildAesGcmSigned(session, vin, routingAddress, 3, actionBytes);
  const txid = Buffer.from(randomUUID(), 'utf8');
  const topic = Buffer.from(`vehicle_device.${vin}.cmds`, 'utf8');
  const protoMsg = ProtoMessage.create({
    commandMessage: {
      txid,
      topic,
      commandType: 0,
      payload: signedBytes,
      expiry: { seconds: Math.floor(Date.now() / 1000) + expirySec },
      options: { token: Buffer.from(vehicleJwt, 'utf8') },
    },
  });
  try {
    ws.send(ProtoMessage.encode(protoMsg).finish());
    return true;
  } catch {
    return false;
  }
}

function sendStreamSessionJson(hermesCtx, obj) {
  const payload = obj['created:timestamp'] != null ? obj : { ...obj, 'created:timestamp': Date.now() };
  const data = Buffer.from(JSON.stringify(payload), 'utf8');
  const actionBytes = Action.encode(
    Action.create({ vehicleAction: { streamMessage: { sessionId: hermesCtx.streamSessionId, data } } }),
  ).finish();
  return hermesSendSignedAction(hermesCtx, actionBytes, 30);
}

// Native dashcam-viewer signaling. The native webrtc:signal path uses the
// webrtcRequest Action transport (not the webcam streamMessage path); we also send
// it over streamMessage as a belt-and-suspenders fallback during bring-up.
export function sendNativeSignal(hermesCtx, payload, { transport = 'both' } = {}) {
  const stamped = payload['created:timestamp'] != null ? payload : { ...payload, 'created:timestamp': Date.now() };
  const data = Buffer.from(JSON.stringify(stamped), 'utf8');
  let ok = false;
  if (transport === 'webrtc' || transport === 'both') {
    const bytes = Action.encode(Action.create({ webrtcRequest: { requestData: data } })).finish();
    ok = hermesSendSignedAction(hermesCtx, bytes, 30) || ok;
  }
  if (transport === 'stream' || transport === 'both') {
    const bytes = Action.encode(Action.create({ vehicleAction: { streamMessage: { data } } })).finish();
    ok = hermesSendSignedAction(hermesCtx, bytes, 30) || ok;
  }
  return ok;
}

// Winning-path signaling always goes over streamMessage (WEBCAM_LIFECYCLE_STRICT +
// WEBCAM_STRICT_SIGNAL_STREAM_SESSION_ID_MODE=legacy), never webrtcRequest.
export function sendWebcamSignal(hermesCtx, payload) {
  return sendStreamSessionJson(hermesCtx, payload);
}

export function sendWebcamInit(hermesCtx, uid, webcamUuid, iceServersForOffer) {
  // WEBCAM_INIT_STYLE=both: send both the plain and colon-style init payloads.
  sendWebcamSignal(hermesCtx, webcamInitPayload(uid, webcamUuid, false));
  sendWebcamSignal(hermesCtx, webcamInitPayload(uid, webcamUuid, true, iceServersForOffer));
}

export function sendWebcamOffer(hermesCtx, sdp, camera) {
  return sendWebcamSignal(hermesCtx, webcamSignalOfferPayload(sdp, camera));
}

export function sendWebcamCandidate(hermesCtx, candidate) {
  return sendWebcamSignal(hermesCtx, webcamSignalCandidatePayload(candidate));
}

export function sendWebcamPing(hermesCtx) {
  for (const msgType of PING_MSG_TYPES) {
    sendWebcamSignal(hermesCtx, webcamPingPayload(msgType));
  }
}

// --- Video request action (VehicleAction.videoRequestAction=57, VideoRequestAction.url=field 1) ---
// Hand-rolled minimal protobuf encoder — VideoRequestAction isn't in hermes.proto's
// schema (ASM-derived from the decompiled app), and the whole message is just two
// nested length-delimited fields, not worth pulling in a second proto file for.

function encodeVarint(value) {
  let n = Number(value);
  const bytes = [];
  while (n > 0x7f) {
    bytes.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  bytes.push(n);
  return Buffer.from(bytes);
}

function encodeLengthDelimitedField(fieldNumber, payload) {
  return Buffer.concat([encodeVarint((fieldNumber << 3) | 2), encodeVarint(payload.length), payload]);
}

function buildVideoRequestActionBytes(cameraText) {
  const videoRequestMsg = encodeLengthDelimitedField(1, Buffer.from(cameraText, 'utf8'));
  const vehicleActionMsg = encodeLengthDelimitedField(57, videoRequestMsg);
  return encodeLengthDelimitedField(2, vehicleActionMsg);
}

// Tells the vehicle a camera view is being requested — sent once, right after
// createStreamSession, before waiting for webcam:ready.
export function sendVideoRequest(hermesCtx, cameraText) {
  return hermesSendSignedAction(hermesCtx, buildVideoRequestActionBytes(cameraText), 30);
}

// Returns the ICE server list from a STREAMING_CONFIG heartbeat (commandType 1056),
// or null if this command isn't that heartbeat / has no ice_servers yet.
export function parseHeartbeatIceServers(cmd) {
  if (cmd.commandType !== 1056 || !cmd.payload?.length) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cmd.payload).toString('utf8'));
    if (!parsed.ice_servers) return null;
    return parsed.ice_servers.map((s) => ({
      urls: Array.isArray(s.urls) ? s.urls : [s.urls],
      username: s.username || undefined,
      credential: s.credential || undefined,
    }));
  } catch {
    return null;
  }
}
