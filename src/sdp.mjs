// Pure SDP/signal-payload helpers extracted from refactor-in-progress/live-webcam.mjs.
// Only the winning-path behavior is kept: WEBCAM_SDP_MODE=none (no-op mungeOfferSdp,
// so it isn't ported at all), WEBCAM_SIGNAL_TYPE_STYLE=none, WEBCAM_SIGNAL_MINIMAL=false,
// WEBCAM_SIGNAL_INCLUDE_CTX=true/IDS=false/V=false, WEBCAM_INIT_STYLE=both,
// NATIVE_WEBRTC_MODE excluded entirely.

export function candidateType(candidateLine) {
  return candidateLine?.match(/ typ (\w+)/)?.[1] || '?';
}

export function sdpVideoDirection(sdp) {
  if (!sdp) return 'unknown';
  const lines = sdp.split(/\r?\n/).map((l) => l.trim());
  let inVideo = false;
  for (const line of lines) {
    if (line.startsWith('m=')) {
      inVideo = line.startsWith('m=video ');
      continue;
    }
    if (!inVideo) continue;
    if (line === 'a=sendrecv') return 'sendrecv';
    if (line === 'a=sendonly') return 'sendonly';
    if (line === 'a=recvonly') return 'recvonly';
    if (line === 'a=inactive') return 'inactive';
  }
  return 'unknown';
}

// Adapted from Tesla app's sdpInjectVP8100 (f096837), confirmed against decompiled
// app v4.58.6-4430: truncates the m=video payload-type list to just 100, then splices
// in fixed VP8/PT100 rtpmap + rtcp-fb lines, stripping any conflicting native PT 100
// entries. This is called unconditionally in the app and in the confirmed working run.
export function sdpInjectVP8100(sdp) {
  if (!sdp) return sdp;
  const lines = sdp.split('\n');
  const result = [];
  let injected = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '');
    if (line.startsWith('m=video') && !injected) {
      injected = true;
      const parts = line.split(' ');
      const prefix = parts.slice(0, 3);
      const pts = parts.slice(3).filter((p) => p !== '100');
      prefix.push('100');
      result.push([...prefix, ...pts].join(' '));
      result.push('a=rtpmap:100 VP8/90000');
      result.push('a=rtcp-fb:100 goog-remb');
      result.push('a=rtcp-fb:100 transport-cc');
      result.push('a=rtcp-fb:100 ccm fir');
      result.push('a=rtcp-fb:100 nack');
      result.push('a=rtcp-fb:100 nack pli');
    } else if (injected && /^a=(rtpmap|rtcp-fb|fmtp):100\b/.test(line)) {
      continue;
    } else {
      result.push(line);
    }
  }
  return result.join('\n');
}

export function classifyWebcamSignalResponse(msg) {
  if (!msg) return 'other';
  const { sd } = normalizeSessionDescription(msg);
  const payloadType = msg.payload_type || msg.payloadType || msg.signal_type || msg.signalType;
  if (
    msg.type === 'answer' ||
    msg.type === 4 ||
    msg.type === 6 || // ASM-verified: WebrtcSignalingTypes.ANSWER = 6
    payloadType === 'answer' ||
    sd?.type === 'answer' ||
    typeof sd?.sdp === 'string'
  ) {
    return 'answer';
  }
  if (
    msg.type === 'candidate' ||
    msg.type === 7 ||
    payloadType === 'candidate' ||
    typeof sd?.candidate === 'string'
  ) {
    return 'candidate';
  }
  return 'other';
}

export function parseMidsFromSdp(sdp) {
  const mids = [];
  if (!sdp) return mids;
  let currentM = -1;
  for (const raw of sdp.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('m=')) {
      currentM++;
      mids[currentM] = null;
    } else if (line.startsWith('a=mid:') && currentM >= 0) {
      mids[currentM] = line.slice('a=mid:'.length);
    }
  }
  return mids;
}

export function normalizeRemoteCandidate(c, midsByMLineIndex = []) {
  if (!c?.candidate) return null;
  const idx = Number.isInteger(c.sdpMLineIndex) ? c.sdpMLineIndex : 0;
  const midFromSdp = midsByMLineIndex[idx] != null ? String(midsByMLineIndex[idx]) : null;
  const mid = c.sdpMid != null ? String(c.sdpMid) : midFromSdp || String(idx);
  const out = { candidate: c.candidate, sdpMLineIndex: idx, sdpMid: mid };
  if (c.usernameFragment) out.usernameFragment = c.usernameFragment;
  return out;
}

export function iceServersForVehicle(servers) {
  return (servers || []).map((s) => ({
    urls: Array.isArray(s.urls) ? s.urls : [s.urls],
    username: s.username,
    credential: s.credential,
  }));
}

// WEBCAM_INIT_STYLE=both means sendWebcamInit calls this twice: once with
// colonStyle=false ('webcamInitData'), once with colonStyle=true ('webcam:initData').
export function webcamInitPayload(uid, webcamUuid, colonStyle, servers) {
  const payload = { msg_type: colonStyle ? 'webcam:initData' : 'webcamInitData' };
  payload.uid = uid;
  payload.webcam_uuid = webcamUuid;
  payload.webcamUuid = webcamUuid;
  payload.v = 1;
  if (colonStyle) payload.session_id = uid;
  if (servers?.length) payload.ice_servers = servers;
  return payload;
}

export function normalizeWebcamCameraToken(camera) {
  const raw = String(camera || '').trim();
  if (!raw) return '';
  return raw.toLowerCase().replace(/_/g, '-');
}

export function webcamSignalOfferPayload(sdp, camera) {
  const payload = { msg_type: 'webcam:signal', session_description: { type: 'offer', sdp }, ctx: 'summon' };
  const normalizedCamera = normalizeWebcamCameraToken(camera);
  if (normalizedCamera) payload.camera = normalizedCamera;
  return payload;
}

export function webcamSignalCandidatePayload(candidate) {
  return {
    msg_type: 'webcam:signal',
    session_description: {
      candidate: candidate.candidate,
      sdpMLineIndex: candidate.sdpMLineIndex,
      sdpMid: candidate.sdpMid,
      usernameFragment: candidate.usernameFragment,
    },
    ctx: 'summon',
  };
}

export function webcamPingPayload(msgType) {
  return { msg_type: msgType };
}

export function parseSignalJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {}
  const i = text.indexOf('{');
  const j = text.lastIndexOf('}');
  if (i >= 0 && j > i) {
    try {
      return JSON.parse(text.slice(i, j + 1));
    } catch {}
  }
  return null;
}

export function normalizeSessionDescription(msg) {
  if (!msg || typeof msg !== 'object') return { msg, sd: null };
  let sd = msg.session_description ?? msg.sessionDescription ?? null;
  if (typeof sd === 'string') {
    const parsed = parseSignalJson(sd);
    if (parsed && typeof parsed === 'object') {
      sd = parsed;
      return { msg: { ...msg, session_description: parsed }, sd };
    }
    return { msg, sd: null };
  }
  if (sd && typeof sd === 'object') return { msg, sd };
  const topLevelCandidate =
    typeof msg.candidate === 'string'
      ? {
          candidate: msg.candidate,
          sdpMLineIndex: Number.isInteger(msg.sdpMLineIndex) ? msg.sdpMLineIndex : 0,
          sdpMid: msg.sdpMid,
          usernameFragment: msg.usernameFragment,
        }
      : msg.candidate && typeof msg.candidate === 'object' && typeof msg.candidate.candidate === 'string'
        ? msg.candidate
        : null;
  if (topLevelCandidate) return { msg: { ...msg, session_description: topLevelCandidate }, sd: topLevelCandidate };
  return { msg, sd: null };
}
