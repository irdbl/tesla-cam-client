import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWebrtcSession } from '../src/webrtc.mjs';
import { TeslaCamErrorCode } from '../src/errors.mjs';
import { makeHermesCtx } from './helpers.mjs';

const OFFER_SDP = [
  'v=0',
  'o=- 0 0 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'm=video 9 UDP/TLS/RTP/SAVPF 96 100',
  'a=mid:0',
  'a=sendrecv',
  'a=rtpmap:96 H264/90000',
].join('\r\n');

const ANSWER_SDP = [
  'v=0',
  'o=- 0 0 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'm=video 9 UDP/TLS/RTP/SAVPF 100',
  'a=mid:0',
  'a=sendonly',
].join('\r\n');

// A fake @roamhq/wrtc surface — just enough to drive the offer/answer/candidate
// state machine. Records every call so tests can assert on them.
function makeFakeWrtc() {
  class FakeRTCPeerConnection {
    constructor(config) {
      this.config = config;
      this.signalingState = '';
      this.iceConnectionState = 'new';
      this.connectionState = 'new';
      this.remoteDescription = null;
      this.localDescription = null;
      this.transceivers = [];
      this.setLocalCalls = [];
      this.setRemoteCalls = [];
      this.addIceCalls = [];
      this.closed = false;
      this._receivers = [];
      this.onicecandidate = null;
      this.oniceconnectionstatechange = null;
      this.onconnectionstatechange = null;
      this.ontrack = null;
    }
    addTransceiver(kind, opts) {
      this.transceivers.push({ kind, opts });
    }
    getReceivers() {
      return this._receivers;
    }
    async createOffer() {
      return { type: 'offer', sdp: OFFER_SDP };
    }
    async setLocalDescription(desc) {
      this.localDescription = desc;
      this.setLocalCalls.push(desc);
      this.signalingState = 'have-local-offer';
    }
    async setRemoteDescription(desc) {
      this.setRemoteCalls.push(desc);
      this.remoteDescription = desc;
      this.signalingState = 'stable';
    }
    async addIceCandidate(c) {
      this.addIceCalls.push(c);
    }
    close() {
      this.closed = true;
    }
  }
  class FakeRTCSessionDescription {
    constructor(init) {
      Object.assign(this, init);
    }
  }
  class FakeRTCIceCandidate {
    constructor(init) {
      Object.assign(this, init);
    }
  }
  const sinks = [];
  class FakeRTCVideoSink {
    constructor(track) {
      this.track = track;
      this.onframe = null;
      this.stopped = false;
      sinks.push(this);
    }
    stop() {
      this.stopped = true;
    }
  }
  return {
    RTCPeerConnection: FakeRTCPeerConnection,
    RTCSessionDescription: FakeRTCSessionDescription,
    RTCIceCandidate: FakeRTCIceCandidate,
    nonstandard: { RTCVideoSink: FakeRTCVideoSink },
    _sinks: sinks,
  };
}

function makeSession(extra = {}) {
  const wrtc = makeFakeWrtc();
  const errors = [];
  const session = createWebrtcSession({
    wrtc,
    iceServers: [{ urls: ['turn:host'] }],
    camera: 'FRONT',
    hermesCtx: makeHermesCtx(),
    onFrame: () => {},
    onFatalError: (e) => errors.push(e),
    onDebug: () => {},
    ...extra,
  });
  return { wrtc, session, errors };
}

test('constructor adds a sendrecv video transceiver', () => {
  const { session } = makeSession();
  assert.equal(session.pc.transceivers.length, 1);
  assert.deepEqual(session.pc.transceivers[0], { kind: 'video', opts: { direction: 'sendrecv' } });
});

test('sendOffer injects VP8/100 into the SDP set as local description and sent to hermes', async () => {
  const ctx = makeHermesCtx();
  const { session } = makeSession({ hermesCtx: ctx });
  await session.sendOffer();
  assert.equal(session.pc.setLocalCalls.length, 1);
  const localSdp = session.pc.localDescription.sdp;
  assert.ok(localSdp.includes('a=rtpmap:100 VP8/90000'), 'VP8/100 injected into offer');
  assert.match(session.pc.localDescription.sdp.split('\n').find((l) => l.startsWith('m=video')), /SAVPF 100 96/);
  // the offer went out over hermes (one signed send)
  assert.equal(ctx.ws.sent.length, 1);
});

test('an answer sets the remote description exactly once; duplicates are ignored', async () => {
  const { session } = makeSession();
  await session.sendOffer();
  const answerMsg = { session_description: { type: 'answer', sdp: ANSWER_SDP } };
  await session.handleSignalResponse(answerMsg);
  assert.equal(session.pc.setRemoteCalls.length, 1);
  // pc.signalingState is now 'stable' -> a second answer must be a no-op
  await session.handleSignalResponse(answerMsg);
  assert.equal(session.pc.setRemoteCalls.length, 1, 'duplicate answer ignored');
});

test('candidates before the answer are buffered, then flushed after setRemoteDescription', async () => {
  const { session } = makeSession();
  await session.sendOffer();
  const candMsg = {
    session_description: { candidate: 'candidate:1 1 udp 1 1.2.3.4 5 typ host', sdpMLineIndex: 0, sdpMid: '0' },
  };
  // remoteDescription is still null -> candidate is queued, not applied
  await session.handleSignalResponse(candMsg);
  assert.equal(session.pc.addIceCalls.length, 0, 'candidate buffered before answer');

  await session.handleSignalResponse({ session_description: { type: 'answer', sdp: ANSWER_SDP } });
  assert.equal(session.pc.addIceCalls.length, 1, 'buffered candidate flushed after answer');
});

test('candidates after the answer are applied immediately', async () => {
  const { session } = makeSession();
  await session.sendOffer();
  await session.handleSignalResponse({ session_description: { type: 'answer', sdp: ANSWER_SDP } });
  await session.handleSignalResponse({
    session_description: { candidate: 'candidate:2 1 udp 1 1.2.3.4 6 typ host', sdpMLineIndex: 0, sdpMid: '0' },
  });
  assert.equal(session.pc.addIceCalls.length, 1);
});

test('an empty end-of-candidates marker is ignored', async () => {
  const { session } = makeSession();
  await session.sendOffer();
  await session.handleSignalResponse({ session_description: { type: 'answer', sdp: ANSWER_SDP } });
  await session.handleSignalResponse({ session_description: { candidate: '   ', sdpMLineIndex: 0, sdpMid: '0' } });
  assert.equal(session.pc.addIceCalls.length, 0);
});

test('ICE failed rejects waitForFirstFrame and calls onFatalError with ICE_FAILED', async () => {
  const { session, errors } = makeSession();
  const framePromise = session.waitForFirstFrame();
  session.pc.iceConnectionState = 'failed';
  session.pc.oniceconnectionstatechange();
  await assert.rejects(framePromise, (e) => {
    assert.equal(e.code, TeslaCamErrorCode.ICE_FAILED);
    return true;
  });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, TeslaCamErrorCode.ICE_FAILED);
});

test('ICE disconnected also fails with ICE_FAILED', async () => {
  const { session, errors } = makeSession();
  const framePromise = session.waitForFirstFrame();
  framePromise.catch(() => {});
  session.pc.iceConnectionState = 'disconnected';
  session.pc.oniceconnectionstatechange();
  assert.equal(errors[0].code, TeslaCamErrorCode.ICE_FAILED);
});

test('local ICE candidates are forwarded to hermes', () => {
  const ctx = makeHermesCtx();
  const { session } = makeSession({ hermesCtx: ctx });
  session.pc.onicecandidate({ candidate: { candidate: 'candidate:x', sdpMLineIndex: 0, sdpMid: '0' } });
  assert.equal(ctx.ws.sent.length, 1);
  // a null candidate (end of gathering) is not sent
  session.pc.onicecandidate({ candidate: null });
  assert.equal(ctx.ws.sent.length, 1);
});

test('ontrack video frames resolve waitForFirstFrame and call onFrame', async () => {
  const frames = [];
  const { wrtc, session } = makeSession({ onFrame: (f) => frames.push(f) });
  session.pc.ontrack({ track: { kind: 'video' } });
  assert.equal(wrtc._sinks.length, 1, 'a video sink was attached to the track');

  const frame = { width: 640, height: 480, data: new Uint8Array(640 * 480 * 1.5) };
  wrtc._sinks[0].onframe({ frame });

  const firstFrame = await session.waitForFirstFrame();
  assert.equal(firstFrame.width, 640);
  assert.equal(frames.length, 1, 'onFrame invoked for the delivered frame');
});

test('ontrack ignores non-video tracks and empty frames', async () => {
  const frames = [];
  const { wrtc, session } = makeSession({ onFrame: (f) => frames.push(f) });
  session.pc.ontrack({ track: { kind: 'audio' } });
  assert.equal(wrtc._sinks.length, 0, 'no sink for audio track');

  session.pc.ontrack({ track: { kind: 'video' } });
  // frame with no data/dimensions must be dropped
  wrtc._sinks[0].onframe({ frame: { width: 0, height: 0, data: null } });
  assert.equal(frames.length, 0);
});

test('handleSignalResponse is a no-op after close()', async () => {
  const { session } = makeSession();
  await session.sendOffer();
  session.close();
  await session.handleSignalResponse({ session_description: { type: 'answer', sdp: ANSWER_SDP } });
  assert.equal(session.pc.setRemoteCalls.length, 0, 'closed session ignores signals');
  assert.equal(session.pc.closed, true);
});

const INACTIVE_ANSWER_SDP = [
  'v=0',
  'o=- 0 0 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'm=video 9 UDP/TLS/RTP/SAVPF 100',
  'a=mid:0',
  'a=inactive',
].join('\r\n');

test('a non-media (inactive) answer is ignored so a later media answer is still accepted', async () => {
  const { session } = makeSession();
  await session.sendOffer();
  // first answer is inactive -> must NOT commit setRemoteDescription (stays have-local-offer)
  await session.handleSignalResponse({ session_description: { type: 'answer', sdp: INACTIVE_ANSWER_SDP } });
  assert.equal(session.pc.setRemoteCalls.length, 0, 'inactive answer not committed');
  assert.notEqual(session.pc.signalingState, 'stable', 'still open to a real answer');
  // a subsequent sendonly answer is accepted
  await session.handleSignalResponse({ session_description: { type: 'answer', sdp: ANSWER_SDP } });
  assert.equal(session.pc.setRemoteCalls.length, 1, 'media answer committed');
});

test('close() before the first frame rejects waitForFirstFrame (fails fast, no hang)', async () => {
  const { session } = makeSession();
  await session.sendOffer();
  const framePromise = session.waitForFirstFrame();
  session.close();
  await assert.rejects(framePromise, (e) => {
    assert.equal(e.code, TeslaCamErrorCode.WEBRTC_TIMEOUT);
    return true;
  });
});
