#!/usr/bin/env node
// Thin CLI around TeslaCamClient. This is the ONLY file in the package that loads
// .env or calls process.exit() — the library itself never does either.
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { resolve, dirname, isAbsolute } from 'node:path';
import { TeslaCamClient, TeslaTokenManager, TeslaCamError } from '../index.mjs';

// Resolved in main() from --env / TESLA_CAM_ENV / ./.env, so the CLI isn't pinned
// to being run from the exact directory that holds .env + owner-key.pem.
let env = {};
let envPath = null;

function loadEnvFile(path) {
  if (!existsSync(path)) return {};
  return Object.fromEntries(
    readFileSync(path, 'utf8')
      .trim()
      .split('\n')
      .filter((l) => l.includes('=') && !l.trimStart().startsWith('#'))
      .map((l) => {
        const i = l.indexOf('=');
        return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
      }),
  );
}

// Persist rotated tokens back into the .env file, preserving other keys/order.
function saveEnvTokens(path, { accessToken, refreshToken }) {
  if (!path) return;
  const existing = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const lines = existing.length ? existing.replace(/\n$/, '').split('\n') : [];
  const setKey = (key, value) => {
    const idx = lines.findIndex((l) => l.startsWith(`${key}=`));
    if (idx >= 0) lines[idx] = `${key}=${value}`;
    else lines.push(`${key}=${value}`);
  };
  setKey('TESLA_ACCESS_TOKEN', accessToken);
  if (refreshToken) setKey('TESLA_REFRESH_TOKEN', refreshToken);
  writeFileSync(path, lines.join('\n') + '\n');
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-o' || a === '--output') args.output = argv[++i];
    else if (a === '--camera') args.camera = argv[++i];
    else if (a === '--duration') args.duration = Number(argv[++i]);
    else if (a === '--count') args.count = Number(argv[++i]);
    else if (a === '--interval') args.interval = Number(argv[++i]);
    else if (a === '--timeout') args.timeout = Number(argv[++i]);
    else if (a === '--env') args.env = argv[++i];
    else args._.push(a);
  }
  return args;
}

function resolveOwnerKeyPath() {
  const raw = env.OWNER_KEY_PATH || 'owner-key.pem';
  if (isAbsolute(raw)) return raw;
  // Relative owner-key paths resolve next to the .env file (falling back to cwd),
  // so `tesla-cam-cli --env /path/to/.env still` works from anywhere.
  const base = envPath ? dirname(resolve(envPath)) : process.cwd();
  return resolve(base, raw);
}

function makeClient() {
  if (!env.VIN) fail('VIN not set in .env/environment');
  const ownerKeyPath = resolveOwnerKeyPath();
  if (!existsSync(ownerKeyPath)) fail(`owner key not found at ${ownerKeyPath} (set OWNER_KEY_PATH)`);

  const common = {
    vin: env.VIN,
    ownerKeyPath,
    ownerApiBase: env.OWNER_API,
    hermesUri: env.HERMES_URI,
    userAgent: env.TESLA_USER_AGENT,
    debug: env.TESLA_CAM_QUIET !== '1',
  };

  // Prefer auto-refresh when a refresh token is available so long-running polling
  // survives the ~8h access-token expiry; persist rotated tokens back to .env.
  if (env.TESLA_REFRESH_TOKEN) {
    const tokens = new TeslaTokenManager({
      refreshToken: env.TESLA_REFRESH_TOKEN,
      accessToken: env.TESLA_ACCESS_TOKEN || null,
      onRefresh: (t) => saveEnvTokens(envPath, t),
    });
    return new TeslaCamClient({ ...common, getAccessToken: tokens.getAccessToken });
  }
  if (!env.TESLA_ACCESS_TOKEN) {
    fail('set TESLA_REFRESH_TOKEN (recommended) or TESLA_ACCESS_TOKEN in .env/environment');
  }
  return new TeslaCamClient({ ...common, accessToken: env.TESLA_ACCESS_TOKEN });
}

function fail(message, code) {
  console.error(`Error: ${message}`);
  process.exit(typeof code === 'number' ? code : 1);
}

function exitCodeForError(err) {
  if (!(err instanceof TeslaCamError)) return 1;
  if (err.code === 'data_limit_reached') return 2;
  if (err.code === 'reauth_required') return 3;
  return 1;
}

async function cmdStill(args) {
  const client = makeClient();
  const { image, width, height, latencyMs } = await client.getStillImage({
    camera: args.camera || 'FRONT',
    timeoutMs: args.timeout || 70000,
  });
  console.error(`still image: ${width}x${height}, ${image.length} bytes, latency=${latencyMs}ms`);
  if (args.output) {
    writeFileSync(args.output, image);
    console.error(`wrote ${args.output}`);
  } else {
    process.stdout.write(image);
  }
}

async function cmdClip(args) {
  const client = makeClient();
  const { clip, latencyMs } = await client.getClip({
    camera: args.camera || 'FRONT',
    durationMs: args.duration || 5000,
    timeoutMs: args.timeout || 70000,
  });
  console.error(`clip: ${clip.length} bytes, latency=${latencyMs}ms`);
  if (args.output) {
    writeFileSync(args.output, clip);
    console.error(`wrote ${args.output}`);
  } else {
    process.stdout.write(clip);
  }
}

async function cmdStills(args) {
  const client = makeClient();
  const count = args.count || 3;
  const { images, latencyMs } = await client.getStills({
    camera: args.camera || 'FRONT',
    count,
    intervalMs: args.interval || 1000,
    timeoutMs: args.timeout || 70000,
  });
  console.error(`stills: ${images.length} captured, latency=${latencyMs}ms`);
  // Output prefix from -o: writes <prefix>-0.jpg, <prefix>-1.jpg, ... Defaults to "still".
  const prefix = (args.output || 'still').replace(/\.jpe?g$/i, '');
  images.forEach((img, i) => {
    const name = `${prefix}-${i}.jpg`;
    writeFileSync(name, img.image);
    console.error(`wrote ${name} (${img.width}x${img.height}, ${img.image.length} bytes)`);
  });
}

// CLI-only continuous mode: NOT built on getClip() in a loop (that would
// reconnect every iteration). Reuses the client's internal connect step
// directly and pipes ffmpeg's continuous MPEG-TS stdout straight through.
async function cmdWatch(args) {
  const client = makeClient();
  let ffmpegProc = null;
  const onFrame = (frame) => {
    if (!ffmpegProc) {
      console.error(`watch: starting ffmpeg (${frame.width}x${frame.height} yuv420p)`);
      ffmpegProc = spawn(
        'ffmpeg',
        [
          '-hide_banner', '-loglevel', 'error',
          '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${frame.width}x${frame.height}`,
          // Timestamp by arrival rather than assuming 30fps — the vehicle delivers
          // frames well below 30fps, so a fixed -r would play back too fast.
          '-use_wallclock_as_timestamps', '1',
          '-i', '-',
          '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
          '-f', 'mpegts', '-',
        ],
        { stdio: ['pipe', process.stdout, process.stderr] },
      );
      ffmpegProc.stdin.on('error', () => {}); // swallow EPIPE if ffmpeg dies
      ffmpegProc.on('exit', (code) => console.error(`watch: ffmpeg exited (${code})`));
    }
    if (ffmpegProc.stdin.writable) ffmpegProc.stdin.write(Buffer.from(frame.data));
  };
  const handle = await client.openLiveStream({ camera: args.camera || 'FRONT', onFrame, timeoutMs: args.timeout || 70000 });
  console.error('watch: connected, streaming — Ctrl+C to stop');
  const stop = () => {
    console.error('watch: stopping');
    try {
      ffmpegProc?.stdin?.end();
    } catch {}
    handle.close();
    process.exit(0);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

async function main() {
  const [subcommand, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);

  // Resolve the .env location, then layer real env vars on top so either source works.
  envPath = args.env || process.env.TESLA_CAM_ENV || '.env';
  env = { ...loadEnvFile(envPath), ...process.env };

  try {
    if (subcommand === 'still') await cmdStill(args);
    else if (subcommand === 'stills') await cmdStills(args);
    else if (subcommand === 'clip') await cmdClip(args);
    else if (subcommand === 'watch') return await cmdWatch(args); // stays alive until SIGINT
    else {
      console.error(
        'Usage: tesla-cam-cli <still|stills|clip|watch> [--camera FRONT] [-o file|prefix]\n' +
          '  still   one JPEG            [--timeout ms]\n' +
          '  stills  N JPEGs, one session [--count 3] [--interval ms]\n' +
          '  clip    MPEG-TS clip        [--duration ms]\n' +
          '  watch   continuous to stdout (| mpv -)\n' +
          '  common: [--env path/to/.env] [--timeout ms]',
      );
      process.exit(1);
    }
    process.exit(0);
  } catch (e) {
    if (e instanceof TeslaCamError) {
      console.error(`Error [${e.code}]: ${e.message}`);
      if (e.code === 'reauth_required') {
        console.error('\n  → Log in again to start a fresh session, e.g. a Tesla ownerapi OAuth login,');
        console.error('    then update TESLA_ACCESS_TOKEN / TESLA_REFRESH_TOKEN in your .env and retry.');
      }
      process.exit(exitCodeForError(e));
    }
    console.error(`Error: ${e.stack || e.message}`);
    process.exit(1);
  }
}

main();
