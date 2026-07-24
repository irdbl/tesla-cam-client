import { spawn } from 'node:child_process';
import { TeslaCamError, TeslaCamErrorCode } from './errors.mjs';

// New code (not ported) — a still doesn't need the continuous mpegts transcoder,
// just a one-shot ffmpeg fed a single raw I420 frame.
export function encodeFrameToJpeg(frame) {
  return new Promise((resolve, reject) => {
    const { width, height } = frame;
    const proc = spawn(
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
        '-i',
        '-',
        '-vframes',
        '1',
        '-f',
        'image2',
        '-c:v',
        'mjpeg',
        '-',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    const chunks = [];
    let stderr = '';
    proc.stdout.on('data', (c) => chunks.push(c));
    proc.stderr.on('data', (c) => {
      stderr += c.toString();
    });
    proc.on('error', (e) => {
      reject(new TeslaCamError(`ffmpeg failed to start: ${e.message}`, TeslaCamErrorCode.CAPTURE_TIMEOUT, e));
    });
    proc.on('exit', (code) => {
      if (code === 0 && chunks.length) {
        resolve(Buffer.concat(chunks));
      } else {
        reject(
          new TeslaCamError(
            `ffmpeg still-image encode failed (code=${code}): ${stderr.slice(0, 300)}`,
            TeslaCamErrorCode.CAPTURE_TIMEOUT,
          ),
        );
      }
    });
    proc.stdin.write(Buffer.from(frame.data));
    proc.stdin.end();
  });
}
