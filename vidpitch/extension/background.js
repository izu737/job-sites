// Vidpitch background coordinator.
//
// The flow mirrors Loom's Chrome extension:
//   1. Click the toolbar icon: a recorder panel and your camera bubble appear
//      on the page you are on (overlay.js).
//   2. Start Recording: Chrome asks for the window or screen (current tab
//      needs no picker), then a 3, 2, 1 countdown plays on that page.
//   3. The recording itself runs in a hidden offscreen document
//      (offscreen.js), so it survives tab switches and page reloads.
//   4. A control bar (stop, timer, pause, restart, cancel) stays on the page
//      and follows you to whichever tab you switch to.
//   5. Stop: the video page opens in a new tab while it uploads.
//
// Reliability rules this file follows:
//   * The recording (state) and the uploads (jobs) are kept apart. An upload
//     finishing never touches a recording in progress, so you can record
//     again straight away.
//   * Every wait has a time limit.
//   * Before talking to a page, the page is checked. If its controls are
//     missing (the page reloaded, or an older copy of the extension left a
//     dead one behind), they are put back.
//   * If the saved state says "recording" but the recorder is not actually
//     recording, the state is repaired instead of getting stuck.

const RECORDER_URL = chrome.runtime.getURL('recorder.html');
const WELCOME_URL = chrome.runtime.getURL('welcome.html');
const PROCESSING_URL = chrome.runtime.getURL('processing.html');
const OFFSCREEN_URL = 'offscreen.html';
const VERSION = chrome.runtime.getManifest().version;

const ACTIVE = ['countdown', 'starting', 'recording', 'paused', 'stopping'];
const LIVE = ['recording', 'paused'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// No step may hang: every wait has a limit and a clear message.
function withTimeout(promise, ms, message = 'timeout') {
  let t;
  return Promise.race([
    promise,
    new Promise((_, reject) => { t = setTimeout(() => reject(new Error(message)), ms); }),
  ]).finally(() => clearTimeout(t));
}

// ---------- saved state ----------
// state: the one recording that can be in progress.
// jobs:  recordings that have stopped and are being prepared and uploaded.
let state = { phase: 'idle' };
let jobs = {};
const ready = chrome.storage.session.get(['vpState', 'vpJobs']).then((s) => {
  if (s.vpState) state = s.vpState;
  if (s.vpJobs) jobs = s.vpJobs;
  // States from an older version of the extension.
  if (!['idle', ...ACTIVE].includes(state.phase)) state = { ...state, phase: 'idle' };
});

async function setState(patch) {
  const changed = patch.phase && patch.phase !== state.phase;
  state = { ...state, ...patch, ...(changed ? { phaseAt: Date.now() } : {}) };
  await chrome.storage.session.set({ vpState: state });
  const badge = { recording: 'REC', paused: '❚❚', countdown: '…', starting: '…' }[state.phase] || '';
  chrome.action.setBadgeText({ text: badge }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: state.phase === 'paused' ? '#6b6e76' : '#e5484d' }).catch(() => {});
  tellOverlay({ type: 'vp:state', state });
}

function saveJobs() {
  // Forget finished uploads after a day.
  const old = Date.now() - 24 * 3600 * 1000;
  for (const [id, j] of Object.entries(jobs)) if ((j.at || 0) < old) delete jobs[id];
  return chrome.storage.session.set({ vpJobs: jobs });
}

async function updateJob(id, patch) {
  jobs[id] = { id, at: Date.now(), ...(jobs[id] || {}), ...patch };
  await saveJobs();
  chrome.runtime.sendMessage({ type: 'vp:job', job: jobs[id] }).catch(() => {});
  return jobs[id];
}

// ---------- pages: welcome, recorder tab, processing ----------
// The welcome page: connect your account and allow camera and microphone,
// once. When it is done it sends you back to the tab you came from.
async function openWelcome(section = '', returnTabId = null) {
  await chrome.storage.session.set({ welcomeReturnTab: returnTabId });
  const [existing] = await chrome.tabs.query({ url: `${WELCOME_URL}*` });
  const url = `${WELCOME_URL}${section ? `#${section}` : ''}`;
  if (existing) {
    await chrome.tabs.update(existing.id, { active: true, url });
    await chrome.windows.update(existing.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
}

async function openRecorderTab() {
  const [existing] = await chrome.tabs.query({ url: RECORDER_URL });
  if (existing) {
    await chrome.tabs.update(existing.id, { active: true });
    await chrome.windows.update(existing.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: RECORDER_URL });
  }
}

// Make sure the page for an upload is open (you may have closed it).
async function showJobPage(id, { activate = true } = {}) {
  const job = jobs[id];
  if (!job) return null; // already handed off to the video page
  const existing = job.tabId ? await chrome.tabs.get(job.tabId).catch(() => null) : null;
  if (existing) return existing; // still open (or already on its way to the video page)
  // While a new recording is running, open it quietly in the background.
  const active = activate && !ACTIVE.includes(state.phase);
  const tab = await chrome.tabs.create({ url: `${PROCESSING_URL}?job=${encodeURIComponent(id)}`, active });
  if (jobs[id]) await updateJob(id, { tabId: tab.id });
  return tab;
}

// ---------- the page overlay (panel, bubble, countdown, controls) ----------
const injectable = (url) => /^(https?|file):/.test(url || '') && !/^https:\/\/chromewebstore\.google\.com/.test(url) && !/^https:\/\/chrome\.google\.com\/webstore/.test(url);

// Right after a click or a reload the tab may still be swapping pages.
// Wait (a little) for the new page, so the overlay goes into the right one.
async function settledTab(tabId, ms = 4000) {
  const until = Date.now() + ms;
  for (;;) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab || tab.status === 'complete' || Date.now() > until) return tab;
    await sleep(120);
  }
}

async function pingOverlay(tabId) {
  try {
    const res = await withTimeout(chrome.tabs.sendMessage(tabId, { type: 'vp:ping' }, { frameId: 0 }), 800);
    return res?.pong === true && res.v === VERSION;
  } catch {
    return false;
  }
}

// One overlay per tab at a time, even if several callers ask together.
const ensuring = new Map();
function ensureOverlay(tabId) {
  if (!ensuring.has(tabId)) {
    ensuring.set(tabId, doEnsureOverlay(tabId).finally(() => ensuring.delete(tabId)));
  }
  return ensuring.get(tabId);
}

async function doEnsureOverlay(tabId) {
  const tab = await settledTab(tabId);
  if (!tab || !injectable(tab.url)) throw new Error('This page cannot show the recorder.');
  if (await pingOverlay(tabId)) return;
  // Nothing answered: clear anything left behind by a dead copy (for example
  // after the extension was reloaded), then put a fresh overlay in.
  await chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    func: () => {
      try { window.__vidpitchOverlay?.dispose?.(); } catch { /* dead copy */ }
      window.__vidpitchOverlay = null;
      document.querySelectorAll('vidpitch-recorder').forEach((el) => el.remove());
    },
  });
  await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['overlay.js'] });
  if (!(await pingOverlay(tabId))) throw new Error('The recorder did not load on this page.');
}

async function sendOverlay(tabId, msg) {
  await ensureOverlay(tabId);
  await withTimeout(chrome.tabs.sendMessage(tabId, msg, { frameId: 0 }), 2000);
}

// Tell the page with the controls. If its overlay is gone while recording
// (the page reloaded), put it back first.
function tellOverlay(msg) {
  chrome.runtime.sendMessage(msg).catch(() => {}); // extension pages
  const tabId = state.overlayTabId;
  if (!tabId) return;
  chrome.tabs.sendMessage(tabId, msg, { frameId: 0 }).catch(() => {
    if (LIVE.includes(state.phase) && tabId === state.overlayTabId) {
      sendOverlay(tabId, { type: 'vp:state', state }).catch(() => {});
    }
  });
}

function removeOverlay(tabId) {
  if (tabId) chrome.tabs.sendMessage(tabId, { type: 'vp:teardown' }, { frameId: 0 }).catch(() => {});
}

// ---------- offscreen document (the actual recorder) ----------
// It stays open: closing and reopening it was a source of races. The camera
// and microphone are switched off inside it when not in use, so the camera
// light still goes off.
let creating = null;
async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (contexts.length) return;
  creating ||= chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['USER_MEDIA', 'DISPLAY_MEDIA', 'WORKERS', 'WEB_RTC'],
    justification: 'Record the screen, camera and microphone, show the camera bubble, then prepare and upload the video.',
  }).catch((err) => {
    if (!/single offscreen/i.test(err.message)) throw err; // already open: fine
  }).finally(() => { creating = null; });
  await creating;
}

async function toOffscreen(type, data = {}, ms = 8000, message = 'The recorder did not respond.') {
  await withTimeout(ensureOffscreen(), 8000, 'The recorder did not start. Reload the extension and try again.');
  const msg = { target: 'offscreen', type, ...data };
  try {
    return await withTimeout(chrome.runtime.sendMessage(msg), ms, message);
  } catch (err) {
    // The document was still loading: try once more.
    if (!/Receiving end does not exist/i.test(err.message)) throw err;
    await sleep(300);
    return withTimeout(chrome.runtime.sendMessage(msg), ms, message);
  }
}

// ---------- repair a stuck state ----------
// The saved state can say "recording" when nothing is: Chrome restarted the
// background, the recorder crashed, or a step never reported back. Ask the
// recorder what it is really doing and fix the state to match.
async function healState() {
  if (!ACTIVE.includes(state.phase)) return;
  const status = await toOffscreen('status', {}, 2000).catch(() => null);
  const live = !!status && LIVE.includes(status.recorder);
  const age = Date.now() - (state.phaseAt || 0);
  let stuck = false;
  if (LIVE.includes(state.phase)) stuck = !live;
  else if (state.phase === 'countdown') stuck = age > 15000 || !status?.prepared;
  else stuck = age > 25000 && !live; // starting or stopping that never finished
  if (!stuck) return;
  await toOffscreen('cancel', {}, 4000).catch(() => {});
  removeOverlay(state.overlayTabId);
  await setState({ phase: 'idle', overlayTabId: null, startedAt: 0 });
}

// ---------- 1. toolbar click / keyboard shortcut ----------
async function onInvoke(tab) {
  await ready;
  await healState();
  // Like Loom: clicking the icon while recording stops it.
  if (LIVE.includes(state.phase)) return control('stop');
  if (['countdown', 'starting'].includes(state.phase)) return control('cancel');
  if (state.phase === 'stopping') return;

  const { serverUrl, token } = await chrome.storage.local.get(['serverUrl', 'token']);
  if (!serverUrl || !token) return openWelcome('', tab?.id ?? null); // first run: connect once
  if (!tab || !injectable(tab.url)) {
    // A page Chrome does not let extensions touch (chrome://, the Web
    // Store): use the full recorder tab instead.
    return openRecorderTab();
  }
  if (state.overlayTabId && state.overlayTabId !== tab.id) removeOverlay(state.overlayTabId);
  await setState({ phase: 'idle', overlayTabId: tab.id, recordTabId: tab.id });
  try {
    await sendOverlay(tab.id, { type: 'vp:toggle-panel' });
  } catch {
    openRecorderTab();
  }
}

chrome.action.onClicked.addListener((tab) => { onInvoke(tab).catch((err) => console.warn('Vidpitch:', err)); });
chrome.commands.onCommand.addListener(async (cmd, tab) => {
  if (cmd !== 'toggle-recorder') return;
  const target = tab || (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  onInvoke(target).catch((err) => console.warn('Vidpitch:', err));
});
chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  if (reason === 'install') openWelcome(); // connect and allow camera and microphone, once
  // Gmail tabs that were already open: switch the link-to-preview feature
  // on now, so no refresh is needed.
  const gmailTabs = await chrome.tabs.query({ url: 'https://mail.google.com/*' }).catch(() => []);
  for (const t of gmailTabs) chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['gmail.js'] }).catch(() => {});
});
// Chrome itself restarted: nothing can still be recording.
chrome.runtime.onStartup.addListener(async () => {
  await ready;
  await setState({ phase: 'idle', overlayTabId: null, startedAt: 0 });
});

function pickDesktop(kind) {
  const sources = { screen: ['screen', 'audio'], window: ['window'], any: ['tab', 'window', 'screen', 'audio'] }[kind];
  return new Promise((resolve) => {
    // No target tab: the stream is then usable by the extension's own recorder.
    chrome.desktopCapture.chooseDesktopMedia(sources, (streamId, options) => resolve({ streamId, audio: !!options?.canRequestAudioTrack }));
  });
}

// Chrome lets only one capture hold a tab. Make sure the last one (for
// example a cancelled recording) has let go, then ask; retry once.
async function tabStreamId(tabId) {
  await toOffscreen('release', {}, 3000).catch(() => {});
  try {
    return await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  } catch (first) {
    await sleep(400);
    await toOffscreen('release', {}, 3000).catch(() => {});
    try {
      return await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
    } catch {
      throw first;
    }
  }
}

function titleFor(tab) {
  const date = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  const base = (tab?.title || 'Untitled').replace(/\s+/g, ' ').trim().slice(0, 90);
  return `${base} - ${date}`;
}

// ---------- 2. Start Recording ----------
let startBusy = false;
async function start(tab, opts) {
  await ready;
  if (!tab?.id) return { ok: false, error: 'Open the recorder on a page first.' };
  if (startBusy) return { ok: false, error: 'Already starting. One moment.' };
  await healState();
  if (state.phase !== 'idle') return { ok: false, error: 'A recording is already running. Stop it first.' };
  startBusy = true;
  try {
    return await doStart(tab, opts);
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  } finally {
    startBusy = false;
  }
}

async function doStart(tab, opts) {
  const mode = ['tab', 'window', 'screen', 'camera'].includes(opts.mode) ? opts.mode : 'tab';
  let streamId = '';
  let desktopAudio = false;
  let source = mode; // what the recorder actually receives
  let tabError = '';
  await withTimeout(ensureOffscreen(), 8000, 'The recorder did not start. Reload the extension and try again.');
  if (mode === 'tab') {
    try {
      streamId = await tabStreamId(tab.id);
    } catch (err) {
      // Chrome refused the tab. Offer Chrome's own picker so recording can
      // still start, and say why if that is closed too.
      tabError = err.message || String(err);
      source = 'any';
    }
  }
  if (source !== 'tab' && source !== 'camera') {
    const picked = await pickDesktop(source);
    if (!picked.streamId) {
      if (!tabError) return { ok: false, cancelled: true };
      return { ok: false, error: /invoked/i.test(tabError)
        ? 'Chrome needs a fresh click: click the Vidpitch icon on this page again, then Start Recording.'
        : `Chrome would not record this tab (${tabError}). Reload the page and try again, or choose Window or Full screen.` };
    }
    streamId = picked.streamId;
    desktopAudio = picked.audio;
    source = 'desktop';
  }

  const title = titleFor(tab);
  const { serverUrl, token } = await chrome.storage.local.get(['serverUrl', 'token']);
  const prepare = (extra) => toOffscreen('prepare', {
    mode: source === 'desktop' ? 'screen' : mode, streamId, desktopAudio,
    mic: opts.mic, micId: opts.micId, camId: opts.camId,
    title, serverUrl, token, ...extra,
  }, 12000, 'Your camera or microphone did not respond. Close other apps using them (Zoom, Teams) and try again.')
    .catch((err) => ({ ok: false, error: err.message }));
  let prep = await prepare({});
  if (prep?.needsPermission) {
    openWelcome('permissions', tab.id);
    return { ok: false, needsPermission: true, error: 'Allow your camera and microphone in the Vidpitch tab that just opened. You will be brought straight back here.' };
  }
  if (!prep?.ok && source === 'tab') {
    // Each capture id works once. Ask Chrome for a fresh one and try again,
    // then once more without the tab's own sound (some computers have no
    // audio output to capture; your microphone is still recorded).
    for (const extra of [{}, { noTabAudio: true }]) {
      try {
        streamId = await tabStreamId(tab.id);
        prep = await prepare(extra);
        if (prep?.ok) break;
      } catch (err) {
        prep = { ok: false, error: err.message };
      }
    }
  }
  if (!prep?.ok) {
    await toOffscreen('release', {}, 3000).catch(() => {});
    return { ok: false, error: prep?.error || 'Could not start recording.' };
  }

  const seconds = opts.countdown === false ? 0 : 3;
  await setState({ phase: 'countdown', mode, title, recordTabId: tab.id, overlayTabId: tab.id, startedAt: 0, pausedMs: 0, pausedAt: 0 });
  startCountdown(tab.id, seconds);
  return { ok: true };
}

// The page shows 3, 2, 1 and reports back. If it never does (the page
// reloaded, or went to sleep in the background), start anyway.
let countdownGuard = 0;
function startCountdown(tabId, seconds) {
  clearTimeout(countdownGuard);
  countdownGuard = setTimeout(() => { begin().catch(() => {}); }, seconds * 1000 + 2500);
  sendOverlay(tabId, { type: 'vp:countdown', seconds }).catch(() => {}); // the guard covers a failure
}

let beginning = false;
async function begin() {
  clearTimeout(countdownGuard);
  if (state.phase !== 'countdown' || beginning) return;
  beginning = true;
  try {
    await setState({ phase: 'starting' });
    const res = await toOffscreen('begin', {}, 6000).catch(() => null);
    if (state.phase !== 'starting') return; // cancelled meanwhile
    if (!res?.ok) {
      await toOffscreen('cancel', {}, 4000).catch(() => {});
      await teardown();
      return;
    }
    await setState({ phase: 'recording', startedAt: res.startedAt, pausedMs: 0, pausedAt: 0 });
  } finally {
    beginning = false;
  }
}

// ---------- 3. controls ----------
async function control(action) {
  await ready;
  if (action === 'pause' && state.phase === 'recording') {
    await toOffscreen('pause', {}, 4000).catch(() => {});
    return setState({ phase: 'paused', pausedAt: Date.now() });
  }
  if (action === 'resume' && state.phase === 'paused') {
    await toOffscreen('resume', {}, 4000).catch(() => {});
    return setState({ phase: 'recording', pausedMs: (state.pausedMs || 0) + (Date.now() - state.pausedAt), pausedAt: 0 });
  }
  if (action === 'restart' && LIVE.includes(state.phase)) {
    await toOffscreen('restart', {}, 6000).catch(() => {});
    await setState({ phase: 'countdown', startedAt: 0, pausedMs: 0, pausedAt: 0 });
    return startCountdown(state.overlayTabId || state.recordTabId, 3);
  }
  if (action === 'cancel') {
    clearTimeout(countdownGuard);
    // The recorder stops and lets go of the tab and devices, but stays
    // ready, so recording again right away just works.
    await toOffscreen('cancel', {}, 5000).catch(() => {});
    return teardown();
  }
  if (action === 'stop') {
    if (state.phase === 'countdown' || state.phase === 'starting') return control('cancel');
    if (!LIVE.includes(state.phase)) return;
    return stop();
  }
}

async function stop() {
  const { title, overlayTabId } = state;
  await setState({ phase: 'stopping' }); // a second click does nothing
  removeOverlay(overlayTabId);
  const res = await toOffscreen('stop', {}, 20000).catch((err) => ({ ok: false, error: err.message }));
  // The recorder is free again: you can start the next recording now,
  // while this one uploads.
  await setState({ phase: 'idle', overlayTabId: null, startedAt: 0 });
  const id = res?.jobId || `local-${Date.now()}`;
  const known = jobs[id]?.phase; // the recorder may already have reported progress
  await updateJob(id, {
    title,
    ...(known ? {} : res?.ok
      ? { phase: 'processing', progress: { stage: 'Preparing your video', pct: 0 } }
      : { phase: 'failed', error: res?.error || 'The recording was empty.', canRetry: false }),
  });
  await showJobPage(id);
}

async function teardown() {
  removeOverlay(state.overlayTabId);
  await setState({ phase: 'idle', overlayTabId: null, startedAt: 0 });
}

// Panel closed or its page went away: switch the camera and microphone off.
async function releaseHub() {
  if (state.phase !== 'idle') return;
  await setState({ overlayTabId: null });
  await toOffscreen('hub-close', {}, 3000).catch(() => {});
}

// ---------- 4. follow the user across tabs, and survive reloads ----------
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  await ready;
  if (!LIVE.includes(state.phase)) return;
  if (state.mode === 'tab') return; // a tab recording only shows its own tab
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !injectable(tab.url) || tabId === state.overlayTabId) return;
  removeOverlay(state.overlayTabId);
  await setState({ overlayTabId: tabId });
  sendOverlay(tabId, { type: 'vp:state', state }).catch(() => {});
});

chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (info.status !== 'complete') return;
  await ready;
  if (tabId !== state.overlayTabId) return;
  if (LIVE.includes(state.phase)) {
    // The page reloaded or navigated while recording: put the controls back.
    sendOverlay(tabId, { type: 'vp:state', state }).catch(() => {});
  } else if (state.phase === 'idle' && !(await pingOverlay(tabId))) {
    // The page reloaded while the panel was open: the panel is gone, so
    // switch the camera off. Clicking the icon opens it again.
    releaseHub();
  }
  // During the countdown the guard timer starts the recording, and the
  // controls appear as soon as it does.
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ready;
  if (tabId === state.recordTabId && state.mode === 'tab' && LIVE.includes(state.phase)) return control('stop');
  if (tabId === state.recordTabId && state.mode === 'tab' && ['countdown', 'starting'].includes(state.phase)) return control('cancel');
  if (tabId === state.overlayTabId && state.phase === 'idle') return releaseHub();
  if (tabId === state.overlayTabId && LIVE.includes(state.phase)) {
    // The controls' tab closed: show them on whichever tab you are on now.
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (active && injectable(active.url)) {
      await setState({ overlayTabId: active.id });
      sendOverlay(active.id, { type: 'vp:state', state }).catch(() => {});
    } else {
      await setState({ overlayTabId: null });
    }
  }
});

// ---------- messages ----------
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg?.target === 'offscreen') return; // not ours
  if (msg?.type === 'vp:level' || msg?.type === 'vp:job' || msg?.type === 'vp:state') return; // broadcasts for pages
  (async () => {
    await ready;
    switch (msg?.type) {
      case 'vp:start': return reply(await start(sender.tab, msg.opts || {}));
      case 'vp:countdown-done': await begin(); return reply({ ok: true });
      case 'vp:control': await control(msg.action); return reply({ ok: true });
      case 'vp:get-state': return reply({ state });
      case 'vp:panel-close':
        if (sender.tab) removeOverlay(sender.tab.id);
        await releaseHub();
        return reply({ ok: true });
      // The panel and the bubble get camera, microphone and devices from the
      // hidden recorder, never from the website.
      case 'vp:hub-open':
        try {
          return reply(await toOffscreen('hub-open', msg.prefs || {}, 10000, 'Your camera or microphone did not respond.'));
        } catch (err) {
          return reply({ ok: false, error: err.message });
        }
      case 'vp:rtc-offer':
        try {
          return reply(await toOffscreen('rtc-offer', { offer: msg.offer }, 8000, 'The camera link did not connect.'));
        } catch (err) {
          return reply({ ok: false, error: err.message });
        }
      case 'vp:open-welcome': await openWelcome(msg.section || '', sender.tab?.id ?? null); return reply({ ok: true });
      case 'vp:welcome-done': {
        // Back to where you were, ready to record.
        const { welcomeReturnTab } = await chrome.storage.session.get('welcomeReturnTab');
        chrome.runtime.sendMessage({ type: 'vp:permissions-changed' }).catch(() => {});
        if (welcomeReturnTab) {
          const back = await chrome.tabs.get(welcomeReturnTab).catch(() => null);
          if (back) {
            await chrome.tabs.update(back.id, { active: true });
            await chrome.windows.update(back.windowId, { focused: true });
            if (sender.tab) chrome.tabs.remove(sender.tab.id).catch(() => {});
            if (msg.openPanel && injectable(back.url) && state.phase === 'idle') {
              await setState({ overlayTabId: back.id, recordTabId: back.id });
              sendOverlay(back.id, { type: 'vp:open-panel' }).catch(() => {});
            }
          }
        }
        await chrome.storage.session.set({ welcomeReturnTab: null });
        return reply({ ok: true });
      }
      case 'vp:open-library': {
        const { serverUrl } = await chrome.storage.local.get('serverUrl');
        if (serverUrl) chrome.tabs.create({ url: serverUrl });
        return reply({ ok: true });
      }
      case 'vp:open-settings': await openWelcome('', sender.tab?.id ?? null); return reply({ ok: true });

      // from the offscreen recorder
      case 'vp:track-ended':
        // Chrome's own "Stop sharing" button, or the shared window closed.
        await control(LIVE.includes(state.phase) ? 'stop' : 'cancel');
        return reply({ ok: true });
      case 'vp:progress':
        if (jobs[msg.jobId]?.phase !== 'done') await updateJob(msg.jobId, { phase: 'processing', progress: msg.progress });
        return reply({ ok: true });
      case 'vp:uploaded':
        await updateJob(msg.jobId, { phase: 'done', result: msg.video, progress: { stage: 'Done', pct: 100 } });
        showJobPage(msg.jobId).catch(() => {}); // reopen it if you closed it, so the video still opens
        return reply({ ok: true });
      case 'vp:failed':
        await updateJob(msg.jobId, { phase: 'failed', error: msg.error, canRetry: true });
        showJobPage(msg.jobId, { activate: false }).catch(() => {});
        return reply({ ok: true });

      // from the processing page
      case 'vp:get-job': return reply({ job: jobs[msg.jobId] || null });
      case 'vp:retry': {
        await updateJob(msg.jobId, { phase: 'processing', error: null, progress: { stage: 'Trying again', pct: 0 } });
        const res = await toOffscreen('retry', { jobId: msg.jobId }, 5000).catch((err) => ({ ok: false, error: err.message }));
        if (!res?.ok) await updateJob(msg.jobId, { phase: 'failed', error: res?.error || 'Could not try again.', canRetry: false });
        return reply({ ok: true });
      }
      case 'vp:finish': delete jobs[msg.jobId]; await saveJobs(); return reply({ ok: true });

      // Gmail asks for a video's email block when you paste its link.
      case 'vidpitch:lookup': return reply(await lookup(msg.id));
      default: return reply(undefined);
    }
  })().catch((err) => {
    try { reply({ ok: false, error: err.message || String(err) }); } catch { /* already answered */ }
  });
  return true; // async reply
});

async function lookup(id) {
  const { serverUrl, token } = await chrome.storage.local.get(['serverUrl', 'token']);
  if (!serverUrl || !token) return { ok: false, error: 'not-connected' };
  try {
    const res = await fetch(`${serverUrl}/api/videos/${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) return { ok: false, error: `status-${res.status}` };
    return { ok: true, emailHtml: (await res.json()).emailHtml };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}
