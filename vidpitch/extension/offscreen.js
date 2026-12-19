// The recorder engine and media hub. Runs in a hidden offscreen document.
//
// Why everything media related lives here:
//   * It runs under the extension's own identity, so the camera and
//     microphone permission is granted once (on the welcome page) and never
//     asked for again on any website.
//   * The panel gets the device list and the live microphone level from
//     here, and the camera bubble on the page receives the camera picture
//     from here over a local WebRTC link. Nothing on a website ever calls
//     getUserMedia, so no website ever shows a permission prompt.
//   * The recording keeps going while you switch tabs.
// A hidden page cannot show a permission prompt, so this file never asks:
// it checks the permission first and reports when it is missing.
import { startPreviewCapture } from './preview.js';
import { toUniversalMp4 } from './convert.js';
import { saveFailed } from './failed-store.js';

const PART_SIZE = 20 * 1024 * 1024; // the free Worker plan accepts up to 100 MB per request

// S is the one recording in progress. When it stops, everything it needs
// for the upload moves into a job (see JOBS below) and S is cleared, so the
// next recording can start at once, even while the last one uploads.
const S = {
  screen: null, audioCtx: null, videoTrack: null, audioTracks: [],
  recorder: null, chunks: [], mime: '', preview: null, previewAbort: null,
  title: '', serverUrl: '', token: '', startedAt: 0, pausedAt: 0, pausedTotal: 0,
};

// Uploads in progress or failed (kept so you can try again), by id.
const JOBS = new Map();

// The media hub: one camera stream and one microphone stream, shared by the
// bubble, the panel's level meter and the recording.
const H = { cam: null, camId: '', mic: null, micId: '', pcs: new Set(), meterCtx: null, meterTimer: 0 };

const send = (type, data = {}) => chrome.runtime.sendMessage({ type, ...data }).catch(() => {});

// Progress for one upload. Only real changes are sent, so the background is
// not flooded while ffmpeg reports many times a second.
function progressFor(job) {
  let last = '';
  return (stage, pct = 0) => {
    const key = `${stage}|${pct}`;
    if (key === last) return;
    last = key;
    send('vp:progress', { jobId: job.id, progress: { stage, pct } });
  };
}

// ---------- permissions (checked, never prompted from here) ----------
async function permState(name) {
  try { return (await navigator.permissions.query({ name })).state; } catch { return 'prompt'; }
}
async function perms() {
  return { camera: await permState('camera'), microphone: await permState('microphone') };
}

async function devices() {
  const list = await navigator.mediaDevices.enumerateDevices();
  return list
    .filter((d) => (d.kind === 'videoinput' || d.kind === 'audioinput') && d.deviceId !== 'communications')
    .map((d) => ({ kind: d.kind, deviceId: d.deviceId, label: d.label }));
}

// ---------- camera ----------
function stopCam() {
  H.cam?.getTracks().forEach((t) => t.stop());
  H.cam = null;
  for (const pc of H.pcs) pc.getSenders().forEach((s) => s.replaceTrack(null).catch(() => {}));
}

async function setCamera(id) {
  if (H.cam && H.camId === (id || '') && H.cam.getVideoTracks()[0]?.readyState === 'live') return true;
  const want = (deviceId) => navigator.mediaDevices.getUserMedia({
    video: { deviceId: deviceId ? { exact: deviceId } : undefined, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
  });
  let stream;
  try {
    stream = await want(id);
  } catch (err) {
    if (!id || err.name === 'NotAllowedError') throw err;
    stream = await want(''); // the saved camera is gone: use the default one
  }
  const old = H.cam;
  H.cam = stream;
  H.camId = id || '';
  const track = stream.getVideoTracks()[0];
  for (const pc of H.pcs) pc.getSenders().forEach((s) => s.replaceTrack(track).catch(() => {}));
  old?.getTracks().forEach((t) => t.stop());
  return true;
}

// ---------- microphone and its live level ----------
// Live level for the blue bar in the panel, about 12 times a second. Only
// while the panel is open: it stops when recording starts.
function stopMeter() {
  clearInterval(H.meterTimer);
  H.meterTimer = 0;
  H.meterCtx?.close().catch(() => {});
  H.meterCtx = null;
}

function startMeter() {
  if (H.meterTimer || !H.mic) return;
  const ctx = new AudioContext();
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 512;
  ctx.createMediaStreamSource(H.mic).connect(analyser);
  const data = new Uint8Array(analyser.fftSize);
  H.meterCtx = ctx;
  H.meterTimer = setInterval(() => {
    analyser.getByteTimeDomainData(data);
    let peak = 0;
    for (const v of data) peak = Math.max(peak, Math.abs(v - 128));
    send('vp:level', { level: Math.min(1, (peak / 128) * 2.6) });
  }, 80);
}

function stopMic() {
  stopMeter();
  H.mic?.getTracks().forEach((t) => t.stop());
  H.mic = null;
}

async function setMic(id) {
  if (H.mic && H.micId === (id || '') && H.mic.getAudioTracks()[0]?.readyState === 'live') return true;
  const want = (deviceId) => navigator.mediaDevices.getUserMedia({
    audio: { deviceId: deviceId ? { exact: deviceId } : undefined, echoCancellation: true, noiseSuppression: true },
  });
  let stream;
  try {
    stream = await want(id);
  } catch (err) {
    if (!id || err.name === 'NotAllowedError') throw err;
    stream = await want('');
  }
  stopMic();
  H.mic = stream;
  H.micId = id || '';
  return true;
}

/** Called when the panel opens or its settings change. */
async function hubOpen(msg) {
  if (recording()) return { ok: false, error: 'A recording is running.' };
  const p = await perms();
  const errors = {};
  if (msg.camOn && p.camera === 'granted') await setCamera(msg.camId).catch((e) => { errors.camera = e.message; });
  else stopCam();
  if (msg.micOn && p.microphone === 'granted') {
    await setMic(msg.micId).then(startMeter).catch((e) => { errors.microphone = e.message; });
  } else stopMic();
  return { ok: true, perms: p, devices: await devices(), errors, camId: H.camId, micId: H.micId };
}

const recording = () => !!S.recorder && S.recorder.state !== 'inactive';

function hubClose() {
  if (recording() || S.videoTrack) return { ok: true }; // never while recording or about to
  stopCam();
  stopMic();
  for (const pc of H.pcs) pc.close();
  H.pcs.clear();
  return { ok: true };
}

// ---------- camera picture to the bubble over local WebRTC ----------
function gathered(pc, ms = 2000) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); resolve(); } };
    const t = setTimeout(resolve, ms);
    pc.addEventListener('icegatheringstatechange', done);
  });
}

async function rtcOffer(msg) {
  const pc = new RTCPeerConnection();
  H.pcs.add(pc);
  pc.addEventListener('connectionstatechange', () => {
    if (['failed', 'closed'].includes(pc.connectionState)) { H.pcs.delete(pc); pc.close(); }
  });
  // Use the video channel the bubble's offer creates. (A channel added
  // before reading the offer would never be attached to it.)
  await pc.setRemoteDescription(msg.offer);
  const transceiver = pc.getTransceivers().find((t) => t.receiver.track.kind === 'video') || pc.getTransceivers()[0];
  transceiver.direction = 'sendonly';
  const track = H.cam?.getVideoTracks()[0] || null;
  if (track) await transceiver.sender.replaceTrack(track);
  await pc.setLocalDescription(await pc.createAnswer());
  await gathered(pc);
  return { ok: true, answer: { type: pc.localDescription.type, sdp: pc.localDescription.sdp } };
}

// ---------- recording ----------
function pickMimeType() {
  return [
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4;codecs=avc1,mp4a',
    'video/mp4;codecs=avc1,opus',
    'video/mp4',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ].find((t) => MediaRecorder.isTypeSupported(t)) || '';
}

function stopScreen() {
  S.previewAbort?.abort(); // the GIF builder's copy of the video lets go too
  S.previewAbort = null;
  S.screen?.getTracks().forEach((t) => t.stop());
  S.screen = null;
  S.audioCtx?.close().catch(() => {});
  S.audioCtx = null;
  S.videoTrack = null;
  S.audioTracks = [];
}

// Grab every stream before the countdown, so recording starts instantly.
async function prepare(msg) {
  stopScreen();
  S.title = msg.title;
  // Offscreen documents can only use chrome.runtime, not chrome.storage,
  // so the background hands over where to upload.
  S.serverUrl = msg.serverUrl;
  S.token = msg.token;

  const p = await perms();
  if (msg.mic && p.microphone !== 'granted') return { ok: false, needsPermission: true, error: 'Vidpitch needs your microphone.' };
  if (msg.mode === 'camera' && p.camera !== 'granted') return { ok: false, needsPermission: true, error: 'Vidpitch needs your camera.' };

  const cap = { maxWidth: 1920, maxHeight: 1080, maxFrameRate: 30 };
  if (msg.mode === 'tab') {
    const video = { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: msg.streamId, ...cap } };
    const audio = msg.noTabAudio ? false : { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: msg.streamId } };
    S.screen = await navigator.mediaDevices.getUserMedia({ video, audio });
  } else if (msg.mode === 'window' || msg.mode === 'screen') {
    S.screen = await navigator.mediaDevices.getUserMedia({
      video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: msg.streamId, ...cap } },
      audio: msg.desktopAudio ? { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: msg.streamId } } : false,
    });
  } else {
    await setCamera(msg.camId);
    S.screen = new MediaStream([H.cam.getVideoTracks()[0].clone()]);
  }

  if (msg.mic) await setMic(msg.micId);
  stopMeter(); // the panel is gone; no need for the level any more

  const track = S.screen.getVideoTracks()[0];
  S.videoTrack = track;
  // Chrome's "Stop sharing" button. Only for the current recording: a track
  // from an earlier one must never stop a new one.
  track.addEventListener('ended', () => { if (S.videoTrack === track) send('vp:track-ended'); });

  const sources = [S.screen, msg.mic ? H.mic : null].filter((s) => s && s.getAudioTracks().length);
  if (sources.length) {
    const ctx = new AudioContext();
    const dest = ctx.createMediaStreamDestination();
    sources.forEach((s) => ctx.createMediaStreamSource(s).connect(dest));
    // Capturing a tab mutes it for you; play its sound back so you can hear it.
    if (msg.mode === 'tab' && S.screen.getAudioTracks().length) ctx.createMediaStreamSource(S.screen).connect(ctx.destination);
    S.audioCtx = ctx;
    S.audioTracks = dest.stream.getAudioTracks();
  }
  S.mime = pickMimeType();
  return { ok: true };
}

// Called the instant the countdown leaves the screen.
function begin() {
  if (!S.videoTrack) return { ok: false, error: 'The recording was not prepared.' };
  S.chunks = [];
  const recorder = new MediaRecorder(new MediaStream([S.videoTrack, ...S.audioTracks]), {
    mimeType: S.mime || undefined,
    videoBitsPerSecond: 2_500_000,
  });
  recorder.ondataavailable = (e) => { if (e.data && e.data.size) S.chunks.push(e.data); };
  recorder.start(1000);
  S.recorder = recorder;
  S.previewAbort = new AbortController();
  S.preview = startPreviewCapture(S.videoTrack, { signal: S.previewAbort.signal });
  S.preview.catch(() => {});
  S.startedAt = Date.now();
  S.pausedTotal = 0;
  S.pausedAt = 0;
  return { ok: true, startedAt: S.startedAt };
}

function elapsed() {
  const end = S.pausedAt || Date.now();
  return (end - S.startedAt - S.pausedTotal) / 1000;
}

function stopRecorder() {
  return new Promise((resolve) => {
    const r = S.recorder;
    if (!r || r.state === 'inactive') return resolve();
    r.onstop = () => resolve();
    r.stop();
  });
}

function endAll() {
  S.preview = null;
  stopScreen();
  S.recorder = null;
  S.chunks = [];
  hubClose();
}

async function stop() {
  if (!recording()) {
    endAll();
    return { ok: false, error: 'Stopped before the recording started.' };
  }
  const duration = elapsed();
  const recordedMime = S.recorder.mimeType || S.mime;
  const preview = S.preview;
  await stopRecorder();
  const blob = new Blob(S.chunks, { type: (S.mime || 'video/webm').split(';')[0] });
  const job = {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    title: S.title, serverUrl: S.serverUrl, token: S.token,
    blob, recordedMime, duration, preview, final: null,
  };
  // The preview stops reading the video here. If the recording was shorter
  // than 3 seconds it uses what it has.
  S.previewAbort?.abort();
  S.previewAbort = null;
  endAll();
  if (!blob.size || duration < 0.5) return { ok: false, error: 'That recording was too short. Record for at least a second.' };
  JOBS.set(job.id, job);
  enqueue(job);
  return { ok: true, jobId: job.id };
}

// One upload at a time: ffmpeg can only work on one video, and it keeps
// the computer responsive while you record the next one.
let queue = Promise.resolve();
let queued = 0;
function enqueue(job) {
  if (queued > 0) send('vp:progress', { jobId: job.id, progress: { stage: 'Waiting for your previous video', pct: 0 } });
  queued += 1;
  queue = queue.then(() => process(job)).catch(() => {}).finally(() => { queued -= 1; });
}

// ---------- after stopping: Safari proof MP4, then upload ----------
function putWithProgress(url, token, body, contentType, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    if (contentType) xhr.setRequestHeader('Content-Type', contentType);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded); };
    xhr.onload = () => {
      let res = null;
      try { res = JSON.parse(xhr.responseText); } catch { /* ignore */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(res);
      else reject(new Error(res?.error || `Server answered ${xhr.status}.`));
    };
    xhr.onerror = () => reject(new Error('Could not reach Vidpitch. Check your internet connection, then click Try again.'));
    xhr.ontimeout = () => reject(new Error('The upload stalled. Check your connection.'));
    xhr.timeout = 10 * 60 * 1000;
    xhr.send(body);
  });
}

async function api(serverUrl, token, path, body) {
  let res;
  try {
    res = await fetch(serverUrl + path, {
      method: 'POST',
      signal: AbortSignal.timeout(60000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw new Error(err.name === 'TimeoutError'
      ? 'Vidpitch took too long to answer. Click Try again.'
      : 'Could not reach Vidpitch. Check your internet connection, then click Try again.');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `Server answered ${res.status}`);
  return data;
}

async function process(job) {
  const { serverUrl, token } = job;
  const progress = progressFor(job);
  let created = null;
  try {
    if (!serverUrl || !token) throw new Error('Vidpitch is not connected. Open the welcome page to connect.');
    if (!job.final) {
      progress('Making it play on every device', 0);
      const result = await toUniversalMp4(job.blob, job.recordedMime, {
        duration: job.duration,
        onProgress: (f) => progress('Making it play on every device', Math.round(f * 100)),
      });
      job.final = result.blob;
    }
    const previews = await withTimeout(job.preview, 30000, 'The preview image did not finish.');
    if (!previews) throw new Error('The preview image is missing.');
    created = await api(serverUrl, token, '/api/videos', {
      title: job.title, duration: Number(job.duration.toFixed(2)), videoType: job.final.type, gifWidth: previews.gifWidth,
    });
    const base = `${serverUrl}/api/videos/${created.id}`;
    progress('Uploading', 0);
    await Promise.all([
      putWithProgress(`${base}/files/preview.gif`, token, previews.gif, 'image/gif'),
      putWithProgress(`${base}/files/poster.jpg`, token, previews.poster, 'image/jpeg'),
      putWithProgress(`${base}/files/og.jpg`, token, previews.og, 'image/jpeg'),
    ]);
    const total = job.final.size;
    const parts = [];
    let sent = 0;
    for (let n = 1, offset = 0; offset < total; n++, offset += PART_SIZE) {
      const chunk = job.final.slice(offset, Math.min(offset + PART_SIZE, total));
      const part = await putWithProgress(`${base}/parts/${n}?uploadId=${encodeURIComponent(created.uploadId)}`, token, chunk, 'application/octet-stream',
        (loaded) => progress('Uploading', Math.round(((sent + loaded) / total) * 100)));
      parts.push({ partNumber: part.partNumber, etag: part.etag });
      sent += chunk.size;
    }
    progress('Finishing', 100);
    const video = await api(serverUrl, token, `/api/videos/${created.id}/complete`, { uploadId: created.uploadId, parts });
    JOBS.delete(job.id); // done: free the memory
    send('vp:uploaded', { jobId: job.id, video });
  } catch (err) {
    if (created) api(serverUrl, token, `/api/videos/${created.id}/abort`, { uploadId: created.uploadId }).catch(() => {});
    await saveFailed(job.id, job.final || job.blob, job.title).catch(() => {});
    send('vp:failed', { jobId: job.id, error: err.message });
  }
}

function withTimeout(promise, ms, message) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, reject) => { t = setTimeout(() => reject(new Error(message)), ms); }),
  ]).finally(() => clearTimeout(t));
}

// ---------- messages from the background, panel and bubble ----------
const handlers = {
  'hub-open': hubOpen,
  'hub-close': async () => hubClose(),
  'rtc-offer': rtcOffer,
  // Let go of any previous screen or tab capture before a new one.
  release: async () => {
    if (recording()) return { ok: false, busy: true };
    stopScreen();
    return { ok: true };
  },
  // What is really happening, so the background can repair a stuck state.
  status: async () => ({ ok: true, recorder: S.recorder?.state || 'inactive', prepared: !!S.videoTrack, jobs: JOBS.size, meter: !!H.meterTimer, camera: !!H.cam }),
  prepare,
  begin: async () => (recording() ? { ok: true, startedAt: S.startedAt } : begin()),
  pause: async () => { if (S.recorder?.state === 'recording') { S.recorder.pause(); S.pausedAt = Date.now(); } return { ok: true }; },
  resume: async () => {
    if (S.recorder?.state === 'paused') { S.recorder.resume(); S.pausedTotal += Date.now() - S.pausedAt; S.pausedAt = 0; }
    return { ok: true };
  },
  restart: async () => { // throw away what was recorded, keep the streams, count down again
    S.previewAbort?.abort();
    if (S.recorder) { S.recorder.ondataavailable = null; await stopRecorder(); }
    S.recorder = null;
    S.chunks = [];
    return { ok: true };
  },
  cancel: async () => {
    if (S.recorder) { S.recorder.ondataavailable = null; await stopRecorder(); }
    endAll();
    return { ok: true };
  },
  stop,
  retry: async (msg) => {
    const job = JOBS.get(msg.jobId);
    if (!job) return { ok: false, error: 'This recording can no longer be uploaded from here. Use Save recording to keep it.' };
    enqueue(job);
    return { ok: true };
  },
};

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.target !== 'offscreen') return;
  const fn = handlers[msg.type];
  if (!fn) return;
  fn(msg).then(reply, (err) => reply({ ok: false, error: err.message || String(err) }));
  return true;
});
