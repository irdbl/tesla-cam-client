import { spawn } from 'node:child_process';
import { TeslaCamError, TeslaCamErrorCode } from './errors.mjs';

// ~2s of buffer at 30fps — bounded so a slow ffmpeg can't grow memory unboundedly.
// Unlike the bench's continuous live-view pipeline (which silently drops frames on
// backpressure), a bounded clip drops the *oldest* queued frame instead, since the
// window is short and predictable.
const MAX_QUEUED_FRAMES = 60;

// Adapted from startFfmpegRawToMpegts: same ffmpeg args, but stdio is
// ['pipe','pipe','pipe'] instead of piping straight to the parent's stdout, so the
// MPEG-TS output is buffered into memory and resolved as a Buffer instead.
export function createClipRecorder({ durationMs }) {
  let ffmpegProc = null;
  const chunks = [];
  const frameQueue = [];
  let canWrite = true;
  let stopTimer = null;
  let finishCalled = false;
  let ffmpegDone = false; // ffmpeg has exited/errored — stop touching its stdin
  let resolveFinished;
  let rejectFinished;
  const finished = new Promise((resolve, reject) => {
    resolveFinished = resolve;
    rejectFinished = reject;
  });

  function drainQueue() {
    if (ffmpegDone || !ffmpegProc?.stdin?.writable) return;
    while (canWrite && frameQueue.length) {
      canWrite = ffmpegProc.stdin.write(frameQueue.shift());
    }
  }

  function start(width, height) {
    ffmpegProc = spawn(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'rawvideo',
        '-pix_fmt',
        'yuv420p',
        '-s',
        `${width}x${height}`,
        // Timestamp each frame by when it's actually read from the pipe rather than
        // assuming a fixed 30fps input rate — the vehicle's real delivery rate can be
        // well below 30fps, and a fixed -r would encode a clip whose playback duration
        // doesn't match the real elapsed capture window.
        '-use_wallclock_as_timestamps',
        '1',
        '-i',
        '-',
        '-an',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-tune',
        'zerolatency',
        '-f',
        'mpegts',
        '-',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    ffmpegProc.stdout.on('data', (c) => chunks.push(c));
    ffmpegProc.stdin.on('drain', () => {
      canWrite = true;
      drainQueue();
    });
    // A write racing ffmpeg's exit surfaces as an async EPIPE on stdin; without a
    // listener Node would treat it as an uncaught exception and crash the process.
    ffmpegProc.stdin.on('error', () => {
      ffmpegDone = true;
    });
    ffmpegProc.on('exit', (code) => {
      ffmpegDone = true;
      if (code === 0 || chunks.length) {
        resolveFinished(Buffer.concat(chunks));
      } else {
        rejectFinished(new TeslaCamError(`ffmpeg clip encode failed (code=${code})`, TeslaCamErrorCode.CAPTURE_TIMEOUT));
      }
    });
    ffmpegProc.on('error', (e) => {
      ffmpegDone = true;
      rejectFinished(new TeslaCamError(`ffmpeg failed to start: ${e.message}`, TeslaCamErrorCode.CAPTURE_TIMEOUT, e));
    });
    stopTimer = setTimeout(finish, durationMs);
  }

  function pushFrame(frame) {
    if (finishCalled || ffmpegDone) return;
    if (!ffmpegProc) start(frame.width, frame.height);
    frameQueue.push(Buffer.from(frame.data));
    if (frameQueue.length > MAX_QUEUED_FRAMES) frameQueue.shift();
    drainQueue();
  }

  function finish() {
    if (finishCalled) return;
    finishCalled = true;
    if (stopTimer) clearTimeout(stopTimer);
    if (ffmpegProc && !ffmpegDone) {
      try {
        ffmpegProc.stdin.end();
      } catch {}
    } else if (!ffmpegProc) {
      rejectFinished(new TeslaCamError('no frames received before clip finish', TeslaCamErrorCode.CAPTURE_TIMEOUT));
    }
  }

  return { pushFrame, finished, stop: finish };
}
