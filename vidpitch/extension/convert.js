// Makes every recording play in Safari and on iPhone.
//
// Chrome's recorder writes a "fragmented" MP4, and on machines without an
// AAC encoder it uses Opus audio. Apple's players reject both. This rewrites
// the file in the browser with ffmpeg (WebAssembly) into a standard MP4:
// H.264 video, AAC audio, index at the front ("faststart").
//
// It always returns a video. The order of attempts:
//   1. Fast: copy the H.264 picture as is, convert only the audio. Seconds.
//   2. Full: re-encode picture and audio. Slower, works on any input.
//   3. Last resort: the original recording, so a video is never lost.
// Each result is checked with mp4check.js before it is accepted.
import { FFmpeg } from './vendor/ffmpeg/index.js';
import { checkMp4 } from './mp4check.js';

let ffmpeg = null;

// Inside the extension files come from the extension; on the website they
// are served from /app/.
const assetUrl = (path) => (globalThis.chrome?.runtime?.getURL
  ? chrome.runtime.getURL(path)
  : new URL(`/app/${path}`, location.origin).href);

function withTimeout(promise, ms, message) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, reject) => { t = setTimeout(() => reject(new Error(message)), ms); }),
  ]).finally(() => clearTimeout(t));
}

async function load() {
  if (ffmpeg) return ffmpeg;
  const ff = new FFmpeg();
  try {
    await withTimeout(ff.load({
      coreURL: assetUrl('vendor/ffmpeg-core/ffmpeg-core.js'),
      wasmURL: assetUrl('vendor/ffmpeg-core/ffmpeg-core.wasm'),
    }), 60000, 'the converter took too long to load');
  } catch (err) {
    try { ff.terminate(); } catch { /* not started */ }
    throw err;
  }
  ffmpeg = ff;
  return ff;
}

// Throw the converter away (after a crash, a time out or a failed try), so
// the next attempt starts from a clean one instead of a broken one.
function reset() {
  const ff = ffmpeg;
  ffmpeg = null;
  try { ff?.terminate(); } catch { /* already gone */ }
}

// Free its memory when it has not been used for a while.
let idleTimer = 0;
function idleLater() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(reset, 2 * 60 * 1000);
}

const IN_DIR = '/rec';
const IN_MEMORY_LIMIT = 300 * 1024 * 1024; // about 15 minutes of recording
const OUT = 'out.mp4';
const COMMON_OUT = ['-tag:v', 'avc1', '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', OUT];

async function run(ff, args, duration, onProgress, limitMs) {
  const onLog = ({ message }) => {
    // "time=00:00:12.34" in ffmpeg's status line tells us how far it got.
    const m = /time=(\d+):(\d+):(\d+\.\d+)/.exec(message);
    if (m && duration > 0 && onProgress) {
      const t = (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]);
      onProgress(Math.min(1, t / duration));
    }
  };
  ff.on('log', onLog);
  try {
    const code = await withTimeout(ff.exec(args), limitMs, 'the conversion took too long');
    if (code !== 0) throw new Error(`ffmpeg exited with code ${code}`);
    const data = await withTimeout(ff.readFile(OUT), 60000, 'the converter did not hand back the video');
    if (!data || !data.length) throw new Error('ffmpeg produced an empty file');
    return data;
  } finally {
    ff.off('log', onLog);
    await withTimeout(ff.deleteFile(OUT), 5000, 'x').catch(() => {});
  }
}

/**
 * @param {Blob} blob the recording
 * @param {string} mimeType what MediaRecorder actually used
 * @param {{ duration?: number, onProgress?: (f: number) => void, onStage?: (s: string) => void }} opts
 * @returns {Promise<{ blob: Blob, safari: boolean, notes: string[] }>}
 */
export async function toUniversalMp4(blob, mimeType, { duration = 0, onProgress, onStage } = {}) {
  const notes = [];
  const type = (mimeType || blob.type || '').toLowerCase();
  const isMp4H264 = type.startsWith('video/mp4') && (type.includes('avc1') || !type.includes('codecs'));
  const hasAac = type.includes('mp4a');
  const name = isMp4H264 ? 'in.mp4' : 'in.webm';
  const input = `${IN_DIR}/${name}`;

  const big = blob.size > IN_MEMORY_LIMIT;
  // Generous limits that still end a stuck run: a minute plus six times the
  // video's length (the full re-encode is the slow one).
  const limitMs = 60000 + Math.max(duration, 10) * 6000;
  clearTimeout(idleTimer);

  let ff = null;
  // A fresh converter with the recording loaded into it.
  const ready = async () => {
    if (ff) return ff;
    const f = await load();
    await f.createDir(IN_DIR).catch(() => {});
    if (big) {
      // Long recordings: read straight from the Blob instead of copying it
      // into WebAssembly memory, so they never run out of memory. Slower.
      await withTimeout(f.mount('WORKERFS', { blobs: [{ name, data: blob }] }, IN_DIR), 30000, 'the converter did not accept the file');
    } else {
      // Most recordings: copy into memory, about 4x faster.
      await withTimeout(f.writeFile(input, new Uint8Array(await blob.arrayBuffer())), 60000, 'the converter did not accept the file');
    }
    ff = f;
    return f;
  };

  const attempt = async (label, args) => {
    try {
      const f = await ready();
      const data = await run(f, args, duration, onProgress, limitMs);
      const check = checkMp4(data);
      if (check.ok) return new Blob([data], { type: 'video/mp4' });
      notes.push(`${label}: ${check.problems.join(', ')}`);
    } catch (err) {
      notes.push(`${label}: ${err.message}`);
      // It may be broken now: start the next try from a clean converter.
      ff = null;
      reset();
    }
    return null;
  };

  try {
    if (isMp4H264) {
      onStage && onStage('fast');
      const out = await attempt('fast', [
        '-i', input, '-map', '0:v:0', '-map', '0:a:0?',
        '-c:v', 'copy',
        ...(hasAac ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '128k']),
        ...COMMON_OUT,
      ]);
      if (out) return { blob: out, safari: true, notes };
    }

    onStage && onStage('full');
    onProgress && onProgress(0);
    const out = await attempt('full', [
      '-i', input, '-map', '0:v:0', '-map', '0:a:0?',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '25',
      '-profile:v', 'main', '-pix_fmt', 'yuv420p',
      '-vf', "scale='trunc(min(1920,iw)/2)*2':-2",
      '-c:a', 'aac', '-b:a', '128k',
      ...COMMON_OUT,
    ]);
    if (out) return { blob: out, safari: true, notes };

    // Never lose a recording: hand back the original.
    return { blob, safari: false, notes };
  } finally {
    if (ff) {
      if (big) await withTimeout(ff.unmount(IN_DIR), 5000, 'x').catch(() => {});
      else await withTimeout(ff.deleteFile(input), 5000, 'x').catch(() => {});
    }
    idleLater();
  }
}

window.VidpitchConvert = { toUniversalMp4 };
