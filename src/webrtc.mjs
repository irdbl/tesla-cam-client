import {
  sdpInjectVP8100,
  sdpVideoDirection,
  classifyWebcamSignalResponse,
  normalizeSessionDescription,
  parseMidsFromSdp,
  normalizeRemoteCandidate,
} from './sdp.mjs';
import { sendWebcamOffer, sendWebcamCandidate } from './hermes.mjs';
import { TeslaCamError, TeslaCamErrorCode } from './errors.mjs';

// Reshaped from startWebcam()/handleSignalResponse() in the bench. Pure
// peer-connection logic only — no knowledge of webcam:ready/heartbeat/
// data_limit_reached, that dispatch lives one level up in client.mjs.
//
// Video direction is hardcoded sendrecv (the confirmed winning value — the app
// itself just does offerToReceiveVideo:true with no forced transceiver direction,
// but sendrecv is what got a real `sendonly` answer in the confirmed working run).
// sdpInjectVP8100 is called unconditionally, matching the real app's behavior.
export function createWebrtcSession({ wrtc, iceServers, camera, hermesCtx, onFrame, onFatalError, onDebug = () => {} }) {
  const effectiveIceServers = iceServers?.length ? iceServers : [{ urls: ['stun:stun.l.google.com:19302'] }];
  const pc = new wrtc.RTCPeerConnection({ iceServers: effectiveIceServers });

  let videoSink = null;
  let firstFramePromiseSettled = false;
  let resolveFirstFrame;
  let rejectFirstFrame;
  const firstFramePromise = new Promise((resolve, reject) => {
    resolveFirstFrame = resolve;
    rejectFirstFrame = reject;
  });
  // getStillImage() awaits this promise; getClip() does not. Attaching a no-op
  // catch guarantees a rejection (e.g. from close()/ICE failure) is always
  // "observed" so it can never surface as an unhandledRejection process crash.
  // Real awaiters still receive the rejection — multiple reactions all fire.
  firstFramePromise.catch(() => {});

  const pendingRemoteCandidates = [];
  let midsByMLineIndex = [];
  let closed = false;

  function fail(err) {
    if (!firstFramePromiseSettled) {
      firstFramePromiseSettled = true;
      rejectFirstFrame(err);
    }
    onFatalError?.(err);
  }

  function attachVideoTrack(track) {
    if (videoSink || track.kind !== 'video') return;
    videoSink = new wrtc.nonstandard.RTCVideoSink(track);
    videoSink.onframe = ({ frame }) => {
      if (!frame?.data || !frame.width || !frame.height) return;
      if (!firstFramePromiseSettled) {
        firstFramePromiseSettled = true;
        resolveFirstFrame(frame);
      }
      onFrame(frame);
    };
  }

  function attachFirstReceiverVideoTrack() {
    if (videoSink) return;
    const receivers = pc.getReceivers ? pc.getReceivers() : [];
    const track = receivers.map((r) => r?.track).find((t) => t?.kind === 'video');
    if (track) attachVideoTrack(track);
  }

  pc.addTransceiver('video', { direction: 'sendrecv' });

  pc.onicecandidate = (ev) => {
    if (!ev.candidate) return;
    sendWebcamCandidate(hermesCtx, ev.candidate);
  };
  pc.oniceconnectionstatechange = () => {
    const state = String(pc.iceConnectionState || '');
    onDebug(`ICE: ${state}`);
    if (state === 'failed') {
      fail(new TeslaCamError('ICE connection failed', TeslaCamErrorCode.ICE_FAILED));
    } else if (state === 'disconnected' || state === 'closed') {
      fail(new TeslaCamError(`ICE connection ${state}`, TeslaCamErrorCode.ICE_FAILED));
    }
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') attachFirstReceiverVideoTrack();
  };
  pc.ontrack = (ev) => {
    if (ev.track) attachVideoTrack(ev.track);
  };

  async function sendOffer() {
    let offer;
    try {
      offer = await pc.createOffer({ offerToReceiveVideo: true });
    } catch {
      offer = await pc.createOffer();
    }
    const injectedSdp = sdpInjectVP8100(offer.sdp);
    offer = { type: 'offer', sdp: injectedSdp };
    await pc.setLocalDescription(offer);
    sendWebcamOffer(hermesCtx, offer.sdp, camera);
    return { videoDirection: sdpVideoDirection(offer.sdp) };
  }

  async function handleSignalResponse(msg) {
    if (closed) return;
    const { sd } = normalizeSessionDescription(msg);
    const kind = classifyWebcamSignalResponse(msg);

    if (kind === 'answer' && sd?.sdp) {
      if (String(pc.signalingState || '') === 'stable') return; // ignore duplicate answers
      const answerSdp = sd.sdp;
      // The vehicle can send a non-media (inactive/recvonly) answer first and a
      // real sendonly/sendrecv one shortly after (the documented baseline). Don't
      // commit setRemoteDescription to a non-media answer — that would flip
      // signalingState to 'stable' and the duplicate-answer guard above would then
      // drop the good answer. Leave the connection in have-local-offer and wait.
      const direction = sdpVideoDirection(answerSdp);
      if (direction !== 'sendonly' && direction !== 'sendrecv') {
        onDebug(`ignoring non-media answer (direction=${direction}); waiting for sendonly/sendrecv`);
        return;
      }
      midsByMLineIndex = parseMidsFromSdp(answerSdp);
      try {
        await pc.setRemoteDescription(new wrtc.RTCSessionDescription({ type: 'answer', sdp: answerSdp }));
        onDebug(`answer received, video direction=${sdpVideoDirection(answerSdp)}`);
      } catch (e) {
        fail(new TeslaCamError(`setRemoteDescription failed: ${e.message}`, TeslaCamErrorCode.WEBRTC_TIMEOUT, e));
        return;
      }
      attachFirstReceiverVideoTrack();
      while (pendingRemoteCandidates.length) {
        const cand = pendingRemoteCandidates.shift();
        try {
          await pc.addIceCandidate(new wrtc.RTCIceCandidate(cand));
        } catch {}
      }
      return { videoDirection: sdpVideoDirection(answerSdp) };
    }

    if (kind === 'candidate' && sd && typeof sd.candidate === 'string') {
      if (!sd.candidate.trim()) return; // end-of-candidates marker
      const normalized = normalizeRemoteCandidate(sd, midsByMLineIndex);
      if (!normalized) return;
      if (!pc.remoteDescription) {
        pendingRemoteCandidates.push(normalized);
        return;
      }
      try {
        await pc.addIceCandidate(new wrtc.RTCIceCandidate(normalized));
      } catch {}
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    // If we're torn down before the first frame (e.g. the Hermes WS dropped
    // post-offer), reject the first-frame waiter so getStillImage() fails fast
    // instead of blocking until its overall timeout.
    if (!firstFramePromiseSettled) {
      firstFramePromiseSettled = true;
      rejectFirstFrame(new TeslaCamError('connection closed before first frame', TeslaCamErrorCode.WEBRTC_TIMEOUT));
    }
    try {
      videoSink?.stop();
    } catch {}
    try {
      pc.close();
    } catch {}
  }

  return {
    pc,
    sendOffer,
    handleSignalResponse,
    waitForFirstFrame: () => firstFramePromise,
    close,
  };
}
