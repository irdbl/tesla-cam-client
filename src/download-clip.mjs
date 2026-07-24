import { spawn } from 'node:child_process';
import { TeslaCamError, TeslaCamErrorCode } from './errors.mjs';

// Collects the H.264 NAL stream of a dashcam clip and muxes it to a fragmented MP4
// (via ffmpeg -c:v copy — no re-encode) so it can be resolved as a Buffer over a
// pipe. Completes on an explicit end (close packet), an idle gap after data starts,
// or an overall cap.
export function createClipDownloader({ idleMs = 3000, maxMs = 120000 } = {}) {
  let ffmpeg = null;
  const chunks = [];
  let bytesIn = 0;
  let started = false;
  let done = false;
  let idleTimer = null;
  let maxTimer = null;
  let resolveFinished;
  let rejectFinished;
  const finished = new Promise((res, rej) => {
    resolveFinished = res;
    rejectFinished = rej;
  });

  function clearTimers() {
    if (idleTimer) clearTimeout(idleTimer);
    if (maxTimer) clearTimeout(maxTimer);
  }

  function start() {
    started = true;
    ffmpeg = spawn(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'h264',
        '-i',
        '-',
        '-c:v',
        'copy',
        // fragmented MP4 so a streamed/piped output needs no seekable moov rewrite
        '-movflags',
        'frag_keyframe+empty_moov+default_base_moof',
        '-f',
        'mp4',
        'pipe:1',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    ffmpeg.stdout.on('data', (c) => chunks.push(c));
    ffmpeg.stdin.on('error', () => {}); // swallow EPIPE if ffmpeg exits first
    ffmpeg.on('exit', (code) => {
      done = true;
      clearTimers();
      if (chunks.length) resolveFinished(Buffer.concat(chunks));
      else rejectFinished(new TeslaCamError(`clip mux produced no output (ffmpeg ${code})`, TeslaCamErrorCode.CAPTURE_TIMEOUT));
    });
    ffmpeg.on('error', (e) => {
      done = true;
      clearTimers();
      rejectFinished(new TeslaCamError(`ffmpeg failed to start: ${e.message}`, TeslaCamErrorCode.CAPTURE_TIMEOUT, e));
    });
    maxTimer = setTimeout(finish, maxMs);
  }

  function bumpIdle() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(finish, idleMs);
  }

  function onNal(annexB) {
    if (done) return;
    if (!started) start();
    bytesIn += annexB.length;
    if (ffmpeg?.stdin?.writable) ffmpeg.stdin.write(annexB);
    bumpIdle();
  }

  function onEnd() {
    finish();
  }

  function finish() {
    if (done) return;
    clearTimers();
    if (!started) {
      done = true;
      rejectFinished(new TeslaCamError('no clip video received', TeslaCamErrorCode.CAPTURE_TIMEOUT));
      return;
    }
    try {
      ffmpeg.stdin.end();
    } catch {}
  }

  return {
    onNal,
    onEnd,
    finished,
    stop: finish,
    get bytesIn() {
      return bytesIn;
    },
  };
}
