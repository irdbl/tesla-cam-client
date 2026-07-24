import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  candidateType,
  sdpVideoDirection,
  sdpInjectVP8100,
  classifyWebcamSignalResponse,
  parseMidsFromSdp,
  normalizeRemoteCandidate,
  iceServersForVehicle,
  webcamInitPayload,
  normalizeWebcamCameraToken,
  webcamSignalOfferPayload,
  webcamSignalCandidatePayload,
  webcamPingPayload,
  parseSignalJson,
  normalizeSessionDescription,
} from '../src/sdp.mjs';

const OFFER_SDP = [
  'v=0',
  'o=- 0 0 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'm=video 9 UDP/TLS/RTP/SAVPF 96 97 100',
  'a=mid:0',
  'a=sendrecv',
  'a=rtpmap:96 H264/90000',
  'a=rtpmap:100 H264/90000',
  'a=rtcp-fb:100 nack',
].join('\r\n');

test('candidateType extracts the typ token', () => {
  assert.equal(candidateType('candidate:1 1 udp 2 1.2.3.4 5 typ host'), 'host');
  assert.equal(candidateType('candidate:1 1 udp 2 1.2.3.4 5 typ relay'), 'relay');
  assert.equal(candidateType('candidate with no type token'), '?');
  assert.equal(candidateType(null), '?');
});

test('sdpVideoDirection reads the direction inside the video m-section', () => {
  assert.equal(sdpVideoDirection(OFFER_SDP), 'sendrecv');
  assert.equal(sdpVideoDirection('m=video 9 x\r\na=recvonly'), 'recvonly');
  assert.equal(sdpVideoDirection('m=video 9 x\r\na=inactive'), 'inactive');
  assert.equal(sdpVideoDirection(''), 'unknown');
  // an audio-only direction must not leak into video reading
  assert.equal(sdpVideoDirection('m=audio 9 x\r\na=sendrecv'), 'unknown');
});

test('sdpInjectVP8100 forces PT 100 to VP8 and dedupes conflicting PT100 lines', () => {
  const out = sdpInjectVP8100(OFFER_SDP);
  const mLine = out.split('\n').find((l) => l.startsWith('m=video'));
  // 100 is hoisted to the front of the payload list, kept exactly once
  assert.equal(mLine.replace(/\r$/, ''), 'm=video 9 UDP/TLS/RTP/SAVPF 100 96 97');
  assert.ok(out.includes('a=rtpmap:100 VP8/90000'), 'VP8 rtpmap injected');
  assert.ok(out.includes('a=rtcp-fb:100 nack pli'), 'rtcp-fb injected');
  // the original conflicting H264 PT100 rtpmap must be stripped
  assert.ok(!out.includes('a=rtpmap:100 H264/90000'), 'conflicting PT100 rtpmap removed');
  // exactly one VP8 rtpmap
  assert.equal(out.match(/a=rtpmap:100 VP8\/90000/g).length, 1);
});

test('sdpInjectVP8100 is a no-op on empty/nullish input', () => {
  assert.equal(sdpInjectVP8100(''), '');
  assert.equal(sdpInjectVP8100(null), null);
});

test('classifyWebcamSignalResponse recognises answers, candidates, and other', () => {
  assert.equal(classifyWebcamSignalResponse({ session_description: { type: 'answer', sdp: 'x' } }), 'answer');
  assert.equal(classifyWebcamSignalResponse({ type: 6 }), 'answer'); // ASM ANSWER enum
  assert.equal(classifyWebcamSignalResponse({ type: 'answer' }), 'answer');
  assert.equal(classifyWebcamSignalResponse({ session_description: { candidate: 'candidate:1 ...' } }), 'candidate');
  assert.equal(classifyWebcamSignalResponse({ type: 7 }), 'candidate');
  assert.equal(classifyWebcamSignalResponse({ msg_type: 'webcam:ready' }), 'other');
  assert.equal(classifyWebcamSignalResponse(null), 'other');
});

test('parseMidsFromSdp maps m-line index to mid', () => {
  const sdp = 'm=audio 9 x\r\na=mid:0\r\nm=video 9 x\r\na=mid:1\r\n';
  assert.deepEqual(parseMidsFromSdp(sdp), ['0', '1']);
  assert.deepEqual(parseMidsFromSdp('m=video 9 x'), [null]);
  assert.deepEqual(parseMidsFromSdp(''), []);
});

test('normalizeRemoteCandidate fills mid from sdpMid, then sdp map, then index', () => {
  assert.deepEqual(
    normalizeRemoteCandidate({ candidate: 'c', sdpMLineIndex: 1, sdpMid: 'video' }),
    { candidate: 'c', sdpMLineIndex: 1, sdpMid: 'video' },
  );
  // no sdpMid -> falls back to mids-by-mline map
  assert.deepEqual(
    normalizeRemoteCandidate({ candidate: 'c', sdpMLineIndex: 1 }, ['0', 'v']),
    { candidate: 'c', sdpMLineIndex: 1, sdpMid: 'v' },
  );
  // no sdpMid and no map entry -> stringified index
  assert.deepEqual(
    normalizeRemoteCandidate({ candidate: 'c', sdpMLineIndex: 2 }),
    { candidate: 'c', sdpMLineIndex: 2, sdpMid: '2' },
  );
  // usernameFragment carried through when present
  assert.equal(normalizeRemoteCandidate({ candidate: 'c', usernameFragment: 'uf' }).usernameFragment, 'uf');
  assert.equal(normalizeRemoteCandidate({}), null);
  assert.equal(normalizeRemoteCandidate(null), null);
});

test('iceServersForVehicle normalises urls to arrays', () => {
  assert.deepEqual(
    iceServersForVehicle([{ urls: 'turn:host', username: 'u', credential: 'c' }]),
    [{ urls: ['turn:host'], username: 'u', credential: 'c' }],
  );
  assert.deepEqual(
    iceServersForVehicle([{ urls: ['turn:a', 'turn:b'] }]),
    [{ urls: ['turn:a', 'turn:b'], username: undefined, credential: undefined }],
  );
  assert.deepEqual(iceServersForVehicle(null), []);
});

test('webcamInitPayload plain vs colon style', () => {
  const plain = webcamInitPayload('uid1', 'uuid1', false);
  assert.equal(plain.msg_type, 'webcamInitData');
  assert.equal(plain.uid, 'uid1');
  assert.equal(plain.webcam_uuid, 'uuid1');
  assert.equal(plain.webcamUuid, 'uuid1');
  assert.equal(plain.v, 1);
  assert.equal(plain.session_id, undefined);
  assert.equal(plain.ice_servers, undefined);

  const colon = webcamInitPayload('uid1', 'uuid1', true, [{ urls: ['turn:x'] }]);
  assert.equal(colon.msg_type, 'webcam:initData');
  assert.equal(colon.session_id, 'uid1');
  assert.deepEqual(colon.ice_servers, [{ urls: ['turn:x'] }]);
});

test('normalizeWebcamCameraToken lowercases and dashes', () => {
  assert.equal(normalizeWebcamCameraToken('FRONT'), 'front');
  assert.equal(normalizeWebcamCameraToken('LEFT_REPEATER'), 'left-repeater');
  assert.equal(normalizeWebcamCameraToken('  Rear_View '), 'rear-view');
  assert.equal(normalizeWebcamCameraToken(''), '');
  assert.equal(normalizeWebcamCameraToken(null), '');
});

test('webcamSignalOfferPayload embeds offer and normalised camera', () => {
  const p = webcamSignalOfferPayload('the-sdp', 'LEFT_REPEATER');
  assert.equal(p.msg_type, 'webcam:signal');
  assert.equal(p.ctx, 'summon');
  assert.deepEqual(p.session_description, { type: 'offer', sdp: 'the-sdp' });
  assert.equal(p.camera, 'left-repeater');
  // no camera key emitted when camera is blank
  assert.equal('camera' in webcamSignalOfferPayload('sdp', ''), false);
});

test('webcamSignalCandidatePayload wraps candidate fields', () => {
  const p = webcamSignalCandidatePayload({ candidate: 'c', sdpMLineIndex: 0, sdpMid: '0', usernameFragment: 'uf' });
  assert.equal(p.msg_type, 'webcam:signal');
  assert.equal(p.ctx, 'summon');
  assert.deepEqual(p.session_description, { candidate: 'c', sdpMLineIndex: 0, sdpMid: '0', usernameFragment: 'uf' });
});

test('webcamPingPayload', () => {
  assert.deepEqual(webcamPingPayload('webcam:ping'), { msg_type: 'webcam:ping' });
});

test('parseSignalJson parses clean, embedded, and rejects garbage', () => {
  assert.deepEqual(parseSignalJson('{"a":1}'), { a: 1 });
  // leading/trailing noise around a JSON object still extracted
  assert.deepEqual(parseSignalJson('prefix {"a":1} suffix'), { a: 1 });
  assert.equal(parseSignalJson('not json at all'), null);
  assert.equal(parseSignalJson(''), null);
  assert.equal(parseSignalJson(null), null);
});

test('normalizeSessionDescription handles object, JSON string, and top-level candidate', () => {
  // object sd passes through
  const objSd = { type: 'answer', sdp: 'x' };
  assert.deepEqual(normalizeSessionDescription({ session_description: objSd }).sd, objSd);

  // stringified sd is parsed
  const parsed = normalizeSessionDescription({ session_description: '{"type":"answer","sdp":"x"}' });
  assert.deepEqual(parsed.sd, { type: 'answer', sdp: 'x' });

  // unparseable stringified sd -> sd null
  assert.equal(normalizeSessionDescription({ session_description: 'garbage' }).sd, null);

  // top-level candidate string is lifted into an sd
  const lifted = normalizeSessionDescription({ candidate: 'candidate:1 ...', sdpMLineIndex: 2, sdpMid: '2' });
  assert.equal(lifted.sd.candidate, 'candidate:1 ...');
  assert.equal(lifted.sd.sdpMLineIndex, 2);

  assert.deepEqual(normalizeSessionDescription(null), { msg: null, sd: null });
});
