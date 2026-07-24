import { readFileSync } from 'node:fs';
import { createPrivateKey, createHash, createECDH, randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { RoutableMessage } from './proto.mjs';

// Deterministic from the key file — safe to parse once and cache on a client instance.
// Never reads a file itself unless isPath=true; pass the raw PEM string to avoid I/O.
export function loadOwnerKey(ownerKeyPemOrPath, { isPath = true } = {}) {
  const pemData = isPath ? readFileSync(ownerKeyPemOrPath, 'utf8') : ownerKeyPemOrPath;
  const privKeyObj = createPrivateKey(pemData);
  const jwk = privKeyObj.export({ format: 'jwk' });
  const privKeyD = Buffer.from(jwk.d, 'base64url');
  const pubKeyX = Buffer.from(jwk.x, 'base64url');
  const pubKeyY = Buffer.from(jwk.y, 'base64url');
  const clientPublicKey = Buffer.concat([Buffer.from([0x04]), pubKeyX, pubKeyY]);
  const publicKeyId = createHash('sha1').update(clientPublicKey).digest('hex');
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(privKeyD);
  return { clientPublicKey, publicKeyId, ecdh };
}

// A fresh random routing address per session, not derived from the key — generate
// a new one for every connectAndCapture() call rather than reusing one across calls.
export function newRoutingAddress() {
  return randomBytes(16);
}

// ECDH shared-secret -> AES-128 session key, derived from the vehicle's SessionInfo
// response public key once per fresh session.
export function deriveSessionKey(ecdh, vehiclePublicKeyBytes) {
  return createHash('sha1').update(ecdh.computeSecret(Buffer.from(vehiclePublicKeyBytes))).digest().subarray(0, 16);
}

export function createSessionState() {
  return {
    sessionK: null,
    sessionEpoch: null,
    sessionCounter: 0,
    sessionClockTime: 0,
    sessionClockLocal: 0,
    sessionHandle: 0,
  };
}

export function getVehicleTime(session) {
  return session.sessionClockTime + Math.floor(Date.now() / 1000) - session.sessionClockLocal;
}

function tlvEncode(tag, value) {
  const b = Buffer.alloc(2 + value.length);
  b[0] = tag;
  b[1] = value.length;
  value.copy(b, 2);
  return b;
}

function serializeMetadata(entries) {
  entries.sort((a, b) => a.tag - b.tag);
  return Buffer.concat([...entries.map((e) => tlvEncode(e.tag, e.value)), Buffer.from([0xff])]);
}

function uint32BE(val) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(val);
  return b;
}

// AES-GCM signed command envelope for the infotainment domain (domain=3).
// Mutates session.sessionCounter (increments per call) — session is owned by the
// caller for the lifetime of one connectAndCapture() call, never module-level state.
export function buildAesGcmSigned(session, vin, routingAddress, domain, plaintextProtoBytes) {
  session.sessionCounter++;
  const expiresAt = getVehicleTime(session) + 10;
  const metadata = serializeMetadata([
    { tag: 0, value: Buffer.from([5]) },
    { tag: 1, value: Buffer.from([domain]) },
    { tag: 2, value: Buffer.from(vin, 'ascii') },
    { tag: 3, value: session.sessionEpoch },
    { tag: 4, value: uint32BE(expiresAt) },
    { tag: 5, value: uint32BE(session.sessionCounter) },
  ]);
  const aad = createHash('sha256').update(metadata).digest();
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-128-gcm', session.sessionK, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintextProtoBytes), cipher.final()]);
  const tag = cipher.getAuthTag();
  return RoutableMessage.encode(
    RoutableMessage.create({
      toDestination: { domain },
      fromDestination: { routingAddress },
      protobufMessageAsBytes: ciphertext,
      signatureData: {
        signerIdentity: { handle: session.sessionHandle },
        AES_GCM_PersonalizedData: {
          epoch: session.sessionEpoch,
          nonce,
          counter: session.sessionCounter,
          expiresAt,
          tag,
        },
      },
      uuid: randomBytes(16),
    }),
  ).finish();
}

// Returns null (not a throw) on any decrypt failure — this mirrors a signed-response
// stream where isolated undecryptable messages are expected/skippable, not fatal.
export function decryptResp(session, vin, resp) {
  if (!resp?.protobufMessageAsBytes?.length) return null;
  const gcm = resp.signatureData?.AES_GCM_PersonalizedData || resp.signatureData?.AES_GCM_ResponseData;
  if (!gcm) return Buffer.from(resp.protobufMessageAsBytes);
  const signedFault = resp?.signedMessageStatus?.signedMessageFault;
  try {
    const sigType = resp.signatureData.AES_GCM_PersonalizedData ? 5 : 9;
    const baseEntries = [
      { tag: 0, value: Buffer.from([sigType]) },
      { tag: 1, value: Buffer.from([resp.fromDestination?.domain || 3]) },
      { tag: 2, value: Buffer.from(vin, 'ascii') },
    ];
    if (sigType === 5) {
      baseEntries.push(
        { tag: 3, value: Buffer.from(gcm.epoch) },
        { tag: 4, value: uint32BE(gcm.expiresAt) },
        { tag: 5, value: uint32BE(gcm.counter) },
      );
    } else {
      baseEntries.push({ tag: 5, value: uint32BE(gcm.counter) }, { tag: 7, value: uint32BE(resp.flags || 0) });
    }
    const entrySets = [baseEntries];
    if (Number.isInteger(signedFault)) {
      entrySets.push([...baseEntries, { tag: 9, value: uint32BE(signedFault) }]);
    }
    for (const entries of entrySets) {
      try {
        const aad = createHash('sha256').update(serializeMetadata(entries)).digest();
        const d = createDecipheriv('aes-128-gcm', session.sessionK, Buffer.from(gcm.nonce));
        d.setAAD(aad);
        d.setAuthTag(Buffer.from(gcm.tag));
        return Buffer.concat([d.update(Buffer.from(resp.protobufMessageAsBytes)), d.final()]);
      } catch {}
    }
  } catch {
    // fall through — caller treats a null return as "couldn't decrypt this message"
  }
  return null;
}
