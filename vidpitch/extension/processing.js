// Shown right after you stop, like Loom opening the video page. Follows one
// upload (?job=ID), then signs you in to your library and lands on the video
// page. Several of these pages can be open at once, one per recording.
import { loadFailed, clearFailed } from './failed-store.js';

const $ = (sel) => document.querySelector(sel);
const jobId = new URLSearchParams(location.search).get('job') || '';
let handedOff = false;

async function handoff(video) {
  if (handedOff) return;
  handedOff = true;
  const { serverUrl, token } = await chrome.storage.local.get(['serverUrl', 'token']);
  chrome.runtime.sendMessage({ type: 'vp:finish', jobId }).catch(() => {});
  clearFailed(jobId).catch(() => {});
  // Sign in with the access key so the video page opens in owner mode.
  const form = $('#handoff');
  form.action = `${serverUrl}/login`;
  form.key.value = token;
  form.next.value = `/v/${video.id}?new=1`;
  form.submit();
}

function showFailed(title, message, canRetry) {
  $('#working').hidden = true;
  $('#failed').hidden = false;
  $('#failed-title').textContent = title;
  $('#error').textContent = message;
  $('#retry').hidden = !canRetry;
  // Only offer to save when there is a recording to save.
  loadFailed(jobId).then((rec) => { $('#save').hidden = !rec?.blob; }).catch(() => { $('#save').hidden = true; });
}

function render(job) {
  if (!job) {
    showFailed('Nothing to show', 'This recording is no longer being prepared. Your videos are in your library.', false);
    return;
  }
  if (job.title) { $('#title').textContent = job.title; document.title = `${job.title} | Vidpitch`; }
  if (job.phase === 'done' && job.result) return handoff(job.result);
  if (job.phase === 'failed') {
    showFailed(job.canRetry ? 'Upload failed' : 'Not recorded', job.error || 'Something went wrong.', !!job.canRetry);
    return;
  }
  $('#working').hidden = false;
  $('#failed').hidden = true;
  const p = job.progress || { stage: 'Preparing your video', pct: 0 };
  $('#stage').textContent = p.stage === 'Uploading' ? `Uploading ${p.pct}%` : p.stage;
  $('#bar').style.width = `${p.pct || 0}%`;
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'vp:job' && msg.job?.id === jobId) render(msg.job);
});

// Ask now, and again every few seconds in case a message was missed.
async function refresh() {
  if (handedOff) return;
  try {
    const res = await chrome.runtime.sendMessage({ type: 'vp:get-job', jobId });
    render(res?.job);
  } catch { /* the background is waking up; the next try will work */ }
}
refresh();
setInterval(refresh, 3000);

$('#retry').addEventListener('click', () => {
  $('#working').hidden = false;
  $('#failed').hidden = true;
  $('#stage').textContent = 'Trying again';
  $('#bar').style.width = '0%';
  chrome.runtime.sendMessage({ type: 'vp:retry', jobId }).catch(() => {});
});

$('#save').addEventListener('click', async () => {
  const rec = await loadFailed(jobId).catch(() => null);
  if (!rec?.blob) { $('#error').textContent = 'The recording is no longer available.'; return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(rec.blob);
  a.download = `${(rec.title || 'recording').replace(/[\\/:*?"<>|]+/g, ' ').trim()}.${rec.blob.type.includes('mp4') ? 'mp4' : 'webm'}`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
});
