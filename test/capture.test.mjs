import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { encodeFrameToJpeg } from '../src/capture-still.mjs';
import { createClipRecorder } from '../src/capture-clip.mjs';

function ffmpegAvailable() {
  try {
    execSync('ffmpeg -version', { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const HAS_FFMPEG = ffmpegAvailable();
const skip = HAS_FFMPEG ? false : 'ffmpeg not installed on PATH';

// A solid-gray I420 frame: Y plane = w*h bytes, U and V planes = w*h/4 each.
function grayFrame(width, height) {
  const y = Buffer.alloc(width * height, 128);
  const u = Buffer.alloc((width * height) / 4, 128);
  const v = Buffer.alloc((width * height) / 4, 128);
  return { width, height, data: Buffer.concat([y, u, v]) };
}

test('encodeFrameToJpeg returns a JPEG buffer for a synthetic frame', { skip }, async () => {
  const jpeg = await encodeFrameToJpeg(grayFrame(64, 48));
  assert.ok(Buffer.isBuffer(jpeg));
  assert.ok(jpeg.length > 0);
  assert.equal(jpeg[0], 0xff, 'JPEG SOI byte 1');
  assert.equal(jpeg[1], 0xd8, 'JPEG SOI byte 2');
});

test('createClipRecorder produces a non-empty MPEG-TS buffer', { skip }, async () => {
  const recorder = createClipRecorder({ durationMs: 400 });
  for (let i = 0; i < 8; i++) recorder.pushFrame(grayFrame(64, 48));
  const clip = await recorder.finished;
  assert.ok(Buffer.isBuffer(clip));
  assert.ok(clip.length > 0, 'clip has bytes');
  // MPEG-TS packets start with the 0x47 sync byte
  assert.equal(clip[0], 0x47, 'MPEG-TS sync byte');
});

test('createClipRecorder tolerates more than MAX_QUEUED_FRAMES without crashing', { skip }, async () => {
  const recorder = createClipRecorder({ durationMs: 400 });
  // MAX_QUEUED_FRAMES is 60; push well past it in a tight loop (backpressure path)
  for (let i = 0; i < 200; i++) recorder.pushFrame(grayFrame(32, 24));
  const clip = await recorder.finished;
  assert.ok(Buffer.isBuffer(clip));
  assert.ok(clip.length > 0);
});

test('createClipRecorder rejects when finished with no frames pushed', { skip }, async () => {
  const recorder = createClipRecorder({ durationMs: 100 });
  recorder.stop();
  await assert.rejects(recorder.finished, /no frames received/);
});

test('pushFrame after the recorder has finished does not throw or crash (EPIPE guard)', { skip }, async () => {
  const recorder = createClipRecorder({ durationMs: 200 });
  for (let i = 0; i < 4; i++) recorder.pushFrame(grayFrame(64, 48));
  await recorder.finished; // ffmpeg has now exited, stdin is closed
  // A late frame arriving after teardown must be a silent no-op, not an unhandled
  // EPIPE that crashes the process.
  assert.doesNotThrow(() => recorder.pushFrame(grayFrame(64, 48)));
  // give any stray async stdin 'error' a tick to fire (it must be swallowed)
  await new Promise((r) => setTimeout(r, 20));
});
