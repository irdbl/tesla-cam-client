import {
  classifyWebcamSignalResponse,
  normalizeSessionDescription,
  parseMidsFromSdp,
  normalizeRemoteCandidate,
} from './sdp.mjs';
import { TeslaCamError, TeslaCamErrorCode } from './errors.mjs';

// Dashcam/sentry clip browsing rides a data-only WebRTC PeerConnection with one
// ordered DataChannel labeled "ordered", signaled over Hermes with the native
// webrtc:signal envelope (type 3 = SDP, 7 = ICE). Every data-channel message is
// prefixed with the 36-byte session uid. Control/video come back NAL-framed:
//   00 00 00 01 <nalType> <uint32 size> <payload...>
// NAL type 0x1E carries a JSON payload (uint32 len + JSON, optional trailing PNG),
// which is how list/metadata responses arrive.

const CLOSE_PACKET = Buffer.from([0x12, 0x34, 0x56, 0x78]);
const START_CODE = Buffer.from([0x00, 0x00, 0x00, 0x01]);
const NAL_H264_CONTAINER = 0x1b; // 27 — payload is already annex-B H.264 (start-code framed)
const NAL_JSON_PAYLOAD = 0x1e; // 30
const NAL_FRAME_META = 0x1f; // 31 (streaming frame metadata)
const NAL_PREVIEW_META = 0x1c; // 28
// Standard H.264 NAL unit types are 1..23; Tesla's custom control NALs are >= 24.
const isStandardH264 = (t) => t >= 1 && t <= 23;

function nativeOfferPayload(uid, sdp, v) {
  return { msg_type: 'webrtc:signal', uid, type: 3, session_description: { type: 'offer', sdp }, v };
}
function nativeCandidatePayload(uid, c, v) {
  return {
    msg_type: 'webrtc:signal',
    uid,
    type: 7,
    session_description: { type: 'candidate', candidate: c.candidate, sdpMLineIndex: c.sdpMLineIndex, sdpMid: c.sdpMid },
    v,
  };
}

// Flatten the list_events response ({SentryClips, SavedClips, EmergencyClips,
// InternalClips}) into a single ordered array of clip descriptors.
// The vehicle's list_events entries carry only EventName; the app reconstructs the
// path the metadata:/play_event: commands expect as "<CategoryKey>/<EventName>".
const TYPE_TO_CATEGORY = { sentry: 'SentryClips', saved: 'SavedClips', emergency: 'EmergencyClips', internal: 'InternalClips' };

function mapClip(c, type) {
  const eventName = c.EventName || c.eventName;
  const category = TYPE_TO_CATEGORY[type] || 'SavedClips';
  return {
    eventPath: c.EventPath || c.eventPath || (eventName ? `${category}/${eventName}` : null),
    eventName,
    type,
    isSentry: !!(c.IsSentry ?? c.isSentry) || type === 'sentry',
    raw: c,
  };
}

// Flatten a list_events response into a single ordered array of clip descriptors.
// Handles both the categorized object ({SentryClips, SavedClips, ...}) and a bare
// array of clip entries.
export function parseClipList(obj) {
  const out = [];
  if (obj && obj.__clipList) return obj.clips.map((c) => ({ ...c, raw: c }));
  if (Array.isArray(obj)) {
    for (const c of obj) out.push(mapClip(c, 'saved'));
    return out;
  }
  const cats = { SentryClips: 'sentry', SavedClips: 'saved', EmergencyClips: 'emergency', InternalClips: 'internal' };
  let matchedCategory = false;
  for (const [key, type] of Object.entries(cats)) {
    if (Array.isArray(obj[key])) {
      matchedCategory = true;
      for (const c of obj[key]) out.push(mapClip(c, type));
    }
  }
  if (!matchedCategory) {
    // Unknown shape — collect any nested arrays of clip-like entries.
    for (const v of Object.values(obj)) {
      if (Array.isArray(v)) for (const c of v) if (c && (c.EventName || c.eventName)) out.push(mapClip(c, 'saved'));
    }
  }
  return out;
}

// Does a parsed JSON value look like a clip list response?
export function looksLikeClipList(o) {
  if (o && o.__clipList) return true;
  if (Array.isArray(o)) return o.some((c) => c && (c.EventName || c.eventName));
  if (o && typeof o === 'object') {
    if (['SentryClips', 'SavedClips', 'EmergencyClips', 'InternalClips', 'Error'].some((k) => k in o)) return true;
    return Object.values(o).some((v) => Array.isArray(v) && v.some((c) => c && (c.EventName || c.eventName)));
  }
  return false;
}

// Lenient clip extractor for the list_events text stream. The response arrives as
// chunked UTF-8 whose leading `{"SavedClips":[` wrapper can be missing on the wire,
// so instead of strict JSON we scan for category markers and EventName entries in
// order. Returns { clips, complete } — complete once the trailing "Error" field
// (which terminates the response) has arrived.
const CATEGORY_MARKERS = [
  ['SentryClips', 'sentry'],
  ['SavedClips', 'saved'],
  ['EmergencyClips', 'emergency'],
  ['InternalClips', 'internal'],
];
export function extractClipsFromText(text) {
  const clips = [];
  const tokenRe = /"(SentryClips|SavedClips|EmergencyClips|InternalClips)"\s*:\s*\[|"EventName"\s*:\s*"([^"]+)"|"EventPath"\s*:\s*"([^"]+)"/g;
  let currentType = 'saved'; // the lost wrapper is SavedClips
  let cur = null;
  const flush = () => {
    if (cur && cur.eventName) clips.push(cur);
    cur = null;
  };
  let m;
  while ((m = tokenRe.exec(text))) {
    if (m[1]) {
      flush();
      currentType = CATEGORY_MARKERS.find(([k]) => k === m[1])[1];
    } else if (m[2]) {
      flush();
      const category = TYPE_TO_CATEGORY[currentType] || 'SavedClips';
      cur = { eventPath: `${category}/${m[2]}`, eventName: m[2], type: currentType, isSentry: currentType === 'sentry' };
    } else if (m[3]) {
      if (cur) cur.eventPath = m[3];
    }
  }
  flush();
  const complete = /"Error"\s*:/.test(text);
  return { clips, complete };
}

export function createDashcamSession({
  wrtc,
  iceServers,
  uid,
  protocolV = 3,
  sendSignal,
  onFatalError,
  onDebug = () => {},
}) {
  const pc = new wrtc.RTCPeerConnection({
    iceServers: iceServers?.length ? iceServers : [{ urls: ['stun:stun.l.google.com:19302'] }],
  });
  const dc = pc.createDataChannel('ordered', { ordered: true });
  dc.binaryType = 'arraybuffer';

  const uuidPrefix = Buffer.from(uid, 'ascii'); // 36 ascii bytes
  const pendingRemoteCandidates = [];
  let midsByMLineIndex = [];
  let closed = false;

  // JSON payload subscribers: [{predicate, resolve, timer}]
  const jsonWaiters = [];
  let openResolve;
  let openReject;
  const openPromise = new Promise((res, rej) => {
    openResolve = res;
    openReject = rej;
  });

  function fail(err) {
    if (openReject) openReject(err);
    for (const w of jsonWaiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(err);
    }
    onFatalError?.(err);
  }

  function deliverJson(obj) {
    onDebug(`json payload keys: ${Object.keys(obj).join(',')}`);
    for (const w of [...jsonWaiters]) {
      if (w.predicate(obj)) {
        clearTimeout(w.timer);
        jsonWaiters.splice(jsonWaiters.indexOf(w), 1);
        w.resolve(obj);
      }
    }
  }

  function awaitJson(predicate, timeoutMs) {
    return new Promise((resolve, reject) => {
      const w = { predicate, resolve, reject };
      w.timer = setTimeout(() => {
        const i = jsonWaiters.indexOf(w);
        if (i >= 0) jsonWaiters.splice(i, 1);
        reject(new TeslaCamError('timed out waiting for dashcam response', TeslaCamErrorCode.CAPTURE_TIMEOUT));
      }, timeoutMs);
      jsonWaiters.push(w);
    });
  }

  dc.onopen = () => {
    onDebug('data channel open');
    openResolve();
  };
  dc.onerror = (e) => onDebug(`data channel error: ${e?.error?.message || e?.message || 'unknown'}`);

  // Video NAL sink (download / streaming): { onNal(annexBBuffer), onEnd() }.
  let videoSink = null;
  let lastCameraIndex = -1;

  // The data channel is a byte STREAM: each message is [36-byte uuid][payload], and
  // a single NAL (video frame, or a list/metadata JSON) can span many messages —
  // continuation messages carry raw bytes with no framing. So concatenate payloads
  // into a running buffer and parse whole NALs (00 00 00 01 <type> <uint32 size>
  // <data>) out of it, keeping any partial trailing NAL for the next message.
  const MAX_NAL = 16 * 1024 * 1024;
  // Optional NAL-level trace for protocol debugging: set TESLA_DASHCAM_DEBUG=1.
  const nalTrace = process.env.TESLA_DASHCAM_DEBUG === '1';
  let nalDbg = 0;
  let streamBuf = Buffer.alloc(0);

  let videoNalCount = 0;
  function handleNal(nalType, nalPayload) {
    if (nalType === NAL_H264_CONTAINER) {
      // Container whose payload is already annex-B H.264 (00 00 00 01 <h264type> ...).
      if (videoNalCount++ === 0) onDebug(`first video container (${nalPayload.length}B)`);
      videoSink?.onNal?.(nalPayload);
    } else if (isStandardH264(nalType)) {
      videoSink?.onNal?.(Buffer.concat([START_CODE, nalPayload]));
    } else if (nalType === NAL_JSON_PAYLOAD && nalPayload.length >= 4) {
      const jlen = nalPayload.readUInt32BE(0);
      if (nalPayload.length >= 4 + jlen) {
        try {
          const obj = JSON.parse(nalPayload.subarray(4, 4 + jlen).toString('utf8'));
          // Metadata responses append a thumbnail PNG after the JSON.
          const tail = nalPayload.subarray(4 + jlen);
          if (tail.length >= 8 && tail[0] === 0x89 && tail[1] === 0x50 && tail[2] === 0x4e && tail[3] === 0x47) {
            obj.__thumbnailPng = Buffer.from(tail);
          }
          deliverJson(obj);
        } catch {}
      }
    } else if ((nalType === NAL_FRAME_META || nalType === NAL_PREVIEW_META) && nalPayload.length > 20) {
      lastCameraIndex = nalPayload[20];
    }
    // gap markers (0x1D/0x1A) and unknown control NALs are ignored
  }

  function indexOfStartCode(b, from) {
    for (let i = from; i + 4 <= b.length; i++) {
      if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 0 && b[i + 3] === 1) return i;
    }
    return -1;
  }

  function parseStream() {
    let off = 0;
    while (streamBuf.length - off >= 9) {
      if (streamBuf[off] !== 0 || streamBuf[off + 1] !== 0 || streamBuf[off + 2] !== 0 || streamBuf[off + 3] !== 1) {
        // Desync — resync to the next start code instead of dropping everything.
        const next = indexOfStartCode(streamBuf, off + 1);
        if (next < 0) {
          // keep only a possible partial start code at the tail
          off = Math.max(off, streamBuf.length - 3);
          break;
        }
        onDebug(`stream resync: skipped ${next - off} bytes`);
        off = next;
        continue;
      }
      const size = streamBuf.readUInt32BE(off + 5);
      if (size > MAX_NAL) {
        onDebug(`bad NAL size ${size}; resyncing`);
        const next = indexOfStartCode(streamBuf, off + 4);
        if (next < 0) {
          streamBuf = Buffer.alloc(0);
          return;
        }
        off = next;
        continue;
      }
      if (streamBuf.length - off - 9 < size) break; // NAL not fully arrived yet
      if (nalTrace && nalDbg++ < 20) {
        const first = streamBuf.subarray(off + 9, off + 9 + Math.min(size, 12)).toString('hex');
        onDebug(`NAL type=0x${streamBuf[off + 4].toString(16)} size=${size} first=${first}`);
      }
      handleNal(streamBuf[off + 4], streamBuf.subarray(off + 9, off + 9 + size));
      off += 9 + size;
    }
    streamBuf = off >= streamBuf.length ? Buffer.alloc(0) : streamBuf.subarray(off);
  }

  dc.onmessage = (ev) => {
    if (closed) return;
    const buf = Buffer.from(ev.data);
    if (buf.length < 36) return;
    const payload = buf.subarray(36);
    // Standalone control packets only appear at a stream boundary.
    if (streamBuf.length === 0) {
      if (payload.length === 4 && payload.equals(CLOSE_PACKET)) {
        onDebug('close packet');
        videoSink?.onEnd?.();
        return;
      }
      if (payload.length >= 5 && payload.subarray(0, 5).toString('latin1') === 'pong:') return;
    }
    streamBuf = streamBuf.length === 0 ? payload : Buffer.concat([streamBuf, payload]);
    parseStream();
  };

  pc.onicecandidate = (e) => {
    if (e.candidate) sendSignal(nativeCandidatePayload(uid, e.candidate, protocolV));
  };
  pc.oniceconnectionstatechange = () => {
    const s = String(pc.iceConnectionState || '');
    onDebug(`ICE: ${s}`);
    if (s === 'failed' || s === 'disconnected' || s === 'closed') {
      fail(new TeslaCamError(`ICE ${s}`, TeslaCamErrorCode.ICE_FAILED));
    }
  };

  async function sendOffer() {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    onDebug('data-only offer sent');
    sendSignal(nativeOfferPayload(uid, offer.sdp, protocolV));
  }

  async function handleSignalResponse(msg) {
    if (closed) return;
    const { sd } = normalizeSessionDescription(msg);
    const kind = classifyWebcamSignalResponse(msg);
    if (kind === 'answer' && sd?.sdp) {
      if (String(pc.signalingState || '') === 'stable') return;
      midsByMLineIndex = parseMidsFromSdp(sd.sdp);
      try {
        await pc.setRemoteDescription(new wrtc.RTCSessionDescription({ type: 'answer', sdp: sd.sdp }));
        onDebug('answer set');
      } catch (e) {
        fail(new TeslaCamError(`setRemoteDescription failed: ${e.message}`, TeslaCamErrorCode.WEBRTC_TIMEOUT, e));
        return;
      }
      while (pendingRemoteCandidates.length) {
        try {
          await pc.addIceCandidate(new wrtc.RTCIceCandidate(pendingRemoteCandidates.shift()));
        } catch {}
      }
    } else if (kind === 'candidate' && sd && typeof sd.candidate === 'string') {
      if (!sd.candidate.trim()) return;
      const n = normalizeRemoteCandidate(sd, midsByMLineIndex);
      if (!n) return;
      if (!pc.remoteDescription) {
        pendingRemoteCandidates.push(n);
        return;
      }
      try {
        await pc.addIceCandidate(new wrtc.RTCIceCandidate(n));
      } catch {}
    }
  }

  function sendCommand(cmd) {
    if (dc.readyState !== 'open') {
      throw new TeslaCamError(`dashcam data channel not open (${dc.readyState})`, TeslaCamErrorCode.WEBRTC_TIMEOUT);
    }
    dc.send(Buffer.concat([uuidPrefix, Buffer.from(cmd + '\n', 'utf8')]));
    onDebug(`sent command: ${cmd}`);
  }

  function startVideoSink(sink) {
    videoSink = sink;
  }
  function stopVideoSink() {
    videoSink = null;
  }

  function close() {
    if (closed) return;
    closed = true;
    videoSink = null;
    // Detach handlers before closing so no wrtc callback fires mid-teardown.
    try {
      dc.onmessage = null;
      dc.onopen = null;
      dc.onerror = null;
    } catch {}
    try {
      pc.onicecandidate = null;
      pc.oniceconnectionstatechange = null;
    } catch {}
    // Close the peer connection only (it closes the data channel). Explicitly
    // closing the DataChannel first races wrtc's SCTP teardown and can crash.
    try {
      pc.close();
    } catch {}
  }

  return {
    pc,
    sendOffer,
    handleSignalResponse,
    sendCommand,
    awaitJson,
    startVideoSink,
    stopVideoSink,
    get lastCameraIndex() {
      return lastCameraIndex;
    },
    waitForOpen: () => openPromise,
    close,
  };
}

// Command builders (source-verified formats).
export function listEventsCommand() {
  return 'list_events';
}
export function metadataCommand(eventPaths) {
  const paths = Array.isArray(eventPaths) ? eventPaths : [eventPaths];
  return `metadata:${paths.join(',')}`;
}
export function playEventCommand({ eventPath, startMs = 0, durationMs, camera, bitrate }) {
  const cam = String(camera || 'front')
    .toLowerCase()
    .replace(/-/g, '_'); // Android-native wire uses underscores
  let cmd = `play_event:${eventPath}:${Math.round(startMs)}:${Math.round(durationMs)}:${cam}`;
  if (bitrate) cmd += `:${Math.round(bitrate)}`;
  return cmd;
}

export const STREAMING_BITRATE = 700000;
export const DOWNLOAD_BITRATE = 4000000;

export function looksLikeMetadata(o) {
  return (
    !!o &&
    typeof o === 'object' &&
    ('TotalDurationMs' in o || 'TotalAvailableCameras' in o || 'City' in o || 'Reason' in o || 'Name' in o)
  );
}

export function parseClipMetadata(obj) {
  // City/Reason/lat/lon live under the nested EventMetadata object.
  const em = obj.EventMetadata || {};
  const thumbnail = obj.__thumbnailPng || (obj.ThumbnailBase64 ? Buffer.from(obj.ThumbnailBase64, 'base64') : null);
  const { __thumbnailPng, ...raw } = obj; // keep the PNG out of the JSON-ish raw blob
  return {
    name: obj.Name ?? null,
    city: em.City ?? obj.City ?? null,
    reason: em.Reason ?? obj.Reason ?? null,
    totalDurationMs: obj.TotalDurationMs ?? null,
    earliestClipTimeMs: obj.EarliestClipTimeMs ?? null,
    eventEpochTimeMs: obj.EventEpochTimeMs ?? null,
    triggerTimeMs: em.TriggerTimeMs ?? obj.TriggerTimeMs ?? null,
    timestampEpochMs: em.TimestampEpochMs ?? obj.TimestampEpochMs ?? null,
    cameras: obj.TotalAvailableCameras ?? (em.Camera ? [em.Camera] : null),
    isSentry: !!(em.IsSentry ?? obj.IsSentry),
    lat: em.Est_lat ?? obj.Est_lat ?? null,
    lon: em.Est_lon ?? obj.Est_lon ?? null,
    thumbnail,
    raw,
  };
}
