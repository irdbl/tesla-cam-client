import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import {
  parseClipList,
  looksLikeClipList,
  extractClipsFromText,
  looksLikeMetadata,
  parseClipMetadata,
  metadataCommand,
  playEventCommand,
  DOWNLOAD_BITRATE,
} from '../src/dashcam.mjs';
import { createClipDownloader } from '../src/download-clip.mjs';

test('parseClipList flattens the categorized response', () => {
  const clips = parseClipList({
    SentryClips: [{ EventName: 'a', EventPath: '/p/a', IsSentry: true }],
    SavedClips: [{ EventName: 'b', EventPath: '/p/b' }],
    EmergencyClips: [],
    InternalClips: [],
    Error: '',
  });
  assert.equal(clips.length, 2);
  assert.deepEqual(
    clips.map((c) => [c.eventName, c.type, c.isSentry]),
    [['a', 'sentry', true], ['b', 'saved', false]],
  );
});

test('parseClipList passes through the lenient __clipList shape', () => {
  const clips = parseClipList({ __clipList: true, clips: [{ eventName: 'x', eventPath: 'x', type: 'saved', isSentry: false }] });
  assert.equal(clips.length, 1);
  assert.equal(clips[0].eventName, 'x');
});

test('looksLikeClipList recognizes the response shapes', () => {
  assert.equal(looksLikeClipList({ SavedClips: [] }), true);
  assert.equal(looksLikeClipList({ __clipList: true, clips: [] }), true);
  assert.equal(looksLikeClipList([{ EventName: 'a' }]), true);
  assert.equal(looksLikeClipList({ foo: 1 }), false);
});

// The real wire stream arrives chunked and can be missing its leading wrapper —
// the extractor must still recover the clips and track categories.
test('extractClipsFromText recovers clips from a wrapper-less chunked stream', () => {
  // mimics the observed wire: leading `{"SavedClips":[{...}` lost, ends with Error
  const wire =
    ',{"EventName":"2026-07-15_05-56-17"},{"EventName":"2026-07-15_05-55-14"}],' +
    '"SentryClips":[{"EventName":"2026-07-14_20-00-00"}],"EmergencyClips":[],"InternalClips":[],"Error":""}';
  const { clips, complete } = extractClipsFromText(wire);
  assert.equal(complete, true);
  assert.equal(clips.length, 3);
  // the two before the SentryClips marker default to 'saved'; the third is sentry
  assert.equal(clips[0].type, 'saved');
  assert.equal(clips[2].type, 'sentry');
  assert.equal(clips[2].isSentry, true);
  assert.equal(clips[0].eventName, '2026-07-15_05-56-17');
});

test('extractClipsFromText reports incomplete until the Error terminator', () => {
  const partial = ',{"EventName":"2026-07-15_05-56-17"},{"EventName":"2026-07-15_05-55-14"}';
  const { complete } = extractClipsFromText(partial);
  assert.equal(complete, false);
});

test('metadataCommand joins paths', () => {
  assert.equal(metadataCommand('/p/a'), 'metadata:/p/a');
  assert.equal(metadataCommand(['/p/a', '/p/b']), 'metadata:/p/a,/p/b');
});

test('playEventCommand formats args and normalizes camera to underscores', () => {
  assert.equal(
    playEventCommand({ eventPath: '/p/a', startMs: 0, durationMs: 3000, camera: 'LEFT-REPEATER', bitrate: DOWNLOAD_BITRATE }),
    'play_event:/p/a:0:3000:left_repeater:4000000',
  );
  // no bitrate -> command ends at camera
  assert.equal(
    playEventCommand({ eventPath: '/p/a', startMs: 500, durationMs: 1500, camera: 'FRONT' }),
    'play_event:/p/a:500:1500:front',
  );
});

test('looksLikeMetadata + parseClipMetadata', () => {
  const obj = {
    City: 'Los Angeles',
    Reason: 'sentry_aware_object_detection',
    TotalDurationMs: 60000,
    TotalAvailableCameras: ['front', 'back', 'left_repeater'],
    ThumbnailBase64: Buffer.from('hello').toString('base64'),
    IsSentry: true,
    Est_lat: 34.0,
    Est_lon: -118.2,
  };
  assert.equal(looksLikeMetadata(obj), true);
  assert.equal(looksLikeMetadata({ foo: 1 }), false);
  const m = parseClipMetadata(obj);
  assert.equal(m.city, 'Los Angeles');
  assert.equal(m.totalDurationMs, 60000);
  assert.deepEqual(m.cameras, ['front', 'back', 'left_repeater']);
  assert.equal(m.isSentry, true);
  assert.ok(Buffer.isBuffer(m.thumbnail));
  assert.equal(m.thumbnail.toString(), 'hello');
});

function ffmpegAvailable() {
  try {
    execSync('ffmpeg -version', { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}
const ffmpegSkip = ffmpegAvailable() ? false : 'ffmpeg not installed';

// Feed the downloader a real (tiny) H.264 elementary stream, split into NAL units
// the way the data channel delivers them, and confirm it muxes to a valid MP4.
test('createClipDownloader muxes an H.264 NAL stream into an MP4 buffer', { skip: ffmpegSkip }, async () => {
  const h264 = execSync(
    'ffmpeg -hide_banner -loglevel error -f lavfi -i testsrc=size=128x96:rate=10:duration=0.6 -c:v libx264 -bsf:v h264_mp4toannexb -f h264 -',
    { maxBuffer: 8 * 1024 * 1024 },
  );
  // split on 00 00 00 01 start codes into individual NALs
  const nals = [];
  let last = -1;
  for (let i = 0; i + 4 <= h264.length; i++) {
    if (h264[i] === 0 && h264[i + 1] === 0 && h264[i + 2] === 0 && h264[i + 3] === 1) {
      if (last >= 0) nals.push(h264.subarray(last, i));
      last = i;
    }
  }
  if (last >= 0) nals.push(h264.subarray(last));
  assert.ok(nals.length > 3, 'produced several NALs');

  const dl = createClipDownloader({ idleMs: 500, maxMs: 10000 });
  for (const nal of nals) dl.onNal(Buffer.from(nal));
  dl.onEnd();
  const mp4 = await dl.finished;
  assert.ok(Buffer.isBuffer(mp4) && mp4.length > 0);
  assert.equal(mp4.subarray(4, 8).toString('latin1'), 'ftyp', 'valid MP4 ftyp box');
});

test('createClipDownloader rejects when no video arrives', async () => {
  const dl = createClipDownloader({ idleMs: 200, maxMs: 1000 });
  dl.onEnd();
  await assert.rejects(dl.finished, /no clip video/);
});
