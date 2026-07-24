import { randomBytes, generateKeyPairSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// An ephemeral P-256 owner key generated per test run — the tests only need a
// well-formed key to exercise loadOwnerKey/crypto, not the real registered key,
// so the suite is self-contained and doesn't depend on any repo-root secret.
const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
export const TEST_OWNER_KEY_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });
export const TEST_OWNER_KEY_PATH = path.join(tmpdir(), `tesla-cam-test-key-${process.pid}.pem`);
writeFileSync(TEST_OWNER_KEY_PATH, TEST_OWNER_KEY_PEM);

// A synthetic AES-GCM session compatible with crypto.buildAesGcmSigned /
// decryptResp — never touches a real vehicle. sessionK is a random AES-128 key,
// epoch a random 16-byte blob. The clock fields are set so getVehicleTime()
// returns roughly "now".
export function makeSyntheticSession(overrides = {}) {
  return {
    sessionK: randomBytes(16),
    sessionEpoch: randomBytes(16),
    sessionCounter: 0,
    sessionClockTime: Math.floor(Date.now() / 1000),
    sessionClockLocal: Math.floor(Date.now() / 1000),
    sessionHandle: 42,
    ...overrides,
  };
}

// A drop-in for `ws` that records every send() payload.
export function makeFakeWs() {
  const sent = [];
  return {
    sent,
    send(bytes) {
      sent.push(bytes);
    },
    close() {},
    removeAllListeners() {},
    on() {},
    once() {},
  };
}

// A hermesCtx wired to a synthetic session + fake ws — enough for the send*
// helpers and the webrtc offer/candidate path, which reach hermes.send under
// the hood.
export function makeHermesCtx(overrides = {}) {
  const ws = overrides.ws || makeFakeWs();
  return {
    ws,
    session: overrides.session || makeSyntheticSession(),
    vin: overrides.vin || '5YJ3E1EA4NF000000',
    vehicleJwt: overrides.vehicleJwt || 'fake.jwt.token',
    routingAddress: overrides.routingAddress || randomBytes(16),
    streamSessionId: overrides.streamSessionId || 'stream-session-id',
    ...overrides,
    // keep the resolved ws even if overrides didn't include one
    ...(overrides.ws ? {} : { ws }),
  };
}
