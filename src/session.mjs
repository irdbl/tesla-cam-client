import { randomBytes } from 'node:crypto';
import { RoutableMessage, SessionInfo } from './proto.mjs';
import { createSessionState, deriveSessionKey } from './crypto.mjs';
import { TeslaCamError, TeslaCamErrorCode } from './errors.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Best-effort wake — never throws. A transient network failure here is tolerated
// (returns ok:false); the subsequent signed-command session step has its own
// offline-retry loop, so a failed wake must not abort the whole capture.
export async function wakeVehicle({ ownerApiBase, accessToken, vin, signal }) {
  try {
    const resp = await fetch(`${ownerApiBase}/api/1/vehicles/${vin}/wake_up`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
      signal,
    });
    const text = await resp.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {}
    return {
      ok: resp.ok,
      status: resp.status,
      state: parsed?.response?.state || '',
      error: parsed?.error || parsed?.error_description || '',
    };
  } catch (e) {
    return { ok: false, status: 0, state: '', error: e.message };
  }
}

export async function sendSignedCommand({ ownerApiBase, accessToken, vin, signal }, routableBytes) {
  const resp = await fetch(`${ownerApiBase}/api/1/vehicles/${vin}/signed_command`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ routable_message: Buffer.from(routableBytes).toString('base64') }),
    signal,
  });
  const text = await resp.text();
  if (resp.status === 401 || resp.status === 403) {
    throw new TeslaCamError(`signed_command auth failed: ${resp.status} ${text.slice(0, 200)}`, TeslaCamErrorCode.AUTH_FAILED);
  }
  if (!resp.ok) {
    throw new TeslaCamError(`signed_command failed: ${resp.status} ${text.slice(0, 200)}`, TeslaCamErrorCode.SESSION_FAILED);
  }
  const json = JSON.parse(text);
  if (!json.response) {
    throw new TeslaCamError(`signed_command missing response: ${text.slice(0, 200)}`, TeslaCamErrorCode.SESSION_FAILED);
  }
  return RoutableMessage.decode(Buffer.from(json.response, 'base64'));
}

function isVehicleOfflineError(err) {
  const msg = String(err?.message || err || '');
  return msg.includes('signed_command failed: 408') || /vehicle is offline/i.test(msg);
}

// Establishes a fresh OAPI signed-command session: retries through "vehicle is
// offline" responses (with periodic wake pokes) up to retryMs, then derives the
// AES-GCM session key from the vehicle's SessionInfo response. Returns a plain
// session-state object — never module-level mutable state.
export async function establishSession(
  { ownerApiBase, accessToken, vin, clientPublicKey, ecdh, routingAddress, signal },
  { retryMs = 90000, retryIntervalMs = 3000, wakePokeMs = 15000 } = {},
) {
  const retryDeadlineMs = Date.now() + retryMs;
  let lastWakePokeMs = 0;
  let sessionResp;
  while (true) {
    const reqUuid = randomBytes(16);
    const sessionReq = RoutableMessage.encode(
      RoutableMessage.create({
        toDestination: { domain: 3 },
        fromDestination: { routingAddress },
        sessionInfoRequest: { publicKey: clientPublicKey, challenge: reqUuid },
        uuid: reqUuid,
      }),
    ).finish();
    try {
      sessionResp = await sendSignedCommand({ ownerApiBase, accessToken, vin, signal }, sessionReq);
      break;
    } catch (e) {
      // An aborted fetch (deadline hit) is fatal — don't retry against it.
      if (signal?.aborted || e?.name === 'AbortError') {
        throw new TeslaCamError('session establish aborted (timeout)', TeslaCamErrorCode.SESSION_FAILED, e);
      }
      const now = Date.now();
      const remaining = Math.max(0, retryDeadlineMs - now);
      const offline = isVehicleOfflineError(e);
      if (e.code === TeslaCamErrorCode.AUTH_FAILED || !offline || remaining <= 0) {
        // Gave up because the vehicle stayed offline for the whole retry budget →
        // report that specifically rather than a generic session failure.
        if (offline && remaining <= 0) {
          throw new TeslaCamError('vehicle stayed offline through the retry budget', TeslaCamErrorCode.VEHICLE_OFFLINE, e);
        }
        if (e instanceof TeslaCamError) throw e;
        throw new TeslaCamError(`session establish failed: ${e.message}`, TeslaCamErrorCode.SESSION_FAILED, e);
      }
      if (wakePokeMs > 0 && (lastWakePokeMs === 0 || now - lastWakePokeMs >= wakePokeMs)) {
        lastWakePokeMs = now;
        await wakeVehicle({ ownerApiBase, accessToken, vin, signal });
      }
      await sleep(Math.min(retryIntervalMs, remaining));
    }
  }

  if (!sessionResp?.sessionInfo) {
    throw new TeslaCamError('session failed: no sessionInfo in response', TeslaCamErrorCode.SESSION_FAILED);
  }
  const info = SessionInfo.decode(Buffer.from(sessionResp.sessionInfo));
  const session = createSessionState();
  session.sessionK = deriveSessionKey(ecdh, info.publicKey);
  session.sessionEpoch = Buffer.from(info.epoch);
  session.sessionCounter = info.counter;
  session.sessionClockTime = info.clockTime;
  session.sessionClockLocal = Math.floor(Date.now() / 1000);
  session.sessionHandle = info.handle;
  return session;
}
