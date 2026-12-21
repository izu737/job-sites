// Vidpitch background.
//
// Deliberately small. Recording happens entirely inside one Vidpitch
// recorder window (recorder.html, a shell that loads the recorder from the site) using Chrome's own share picker, so there
// is no recording state here that could get out of step or stuck. This file
// only:
//   * opens the recorder window, or brings it to the front if it is open,
//   * shows REC on the toolbar icon while the recorder says it is recording,
//   * answers Gmail when you paste a video link (for the GIF preview).

const RECORDER_URL = chrome.runtime.getURL('recorder.html');
const WELCOME_URL = chrome.runtime.getURL('welcome.html');
const WIDTH = 440;
const HEIGHT = 720;

async function findRecorder() {
  const [tab] = await chrome.tabs.query({ url: `${RECORDER_URL}*` });
  return tab || null;
}

// One recorder window at a time. Clicking the icon again brings it forward.
async function openRecorder() {
  const existing = await findRecorder();
  if (existing) {
    await chrome.windows.update(existing.windowId, { focused: true, state: 'normal' }).catch(() => {});
    await chrome.tabs.update(existing.id, { active: true }).catch(() => {});
    return;
  }
  // A small window at the top right of the window you are in, like Loom's.
  const current = await chrome.windows.getLastFocused().catch(() => null);
  const opts = { url: RECORDER_URL, type: 'popup', width: WIDTH, height: HEIGHT, focused: true };
  if (current && current.left != null && current.width) {
    opts.left = Math.max(0, current.left + current.width - WIDTH - 24);
    opts.top = Math.max(0, (current.top || 0) + 80);
  }
  try {
    await chrome.windows.create(opts);
  } catch {
    // Some screens reject the position: let Chrome place it.
    await chrome.windows.create({ url: RECORDER_URL, type: 'popup', width: WIDTH, height: HEIGHT, focused: true });
  }
}

async function openWelcome(section = '') {
  const [existing] = await chrome.tabs.query({ url: `${WELCOME_URL}*` });
  const url = `${WELCOME_URL}${section ? `#${section}` : ''}`;
  if (existing) {
    await chrome.tabs.update(existing.id, { active: true, url });
    await chrome.windows.update(existing.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
}

async function onInvoke() {
  const { serverUrl, token } = await chrome.storage.local.get(['serverUrl', 'token']);
  if (!serverUrl || !token) return openWelcome(); // first run: connect once
  return openRecorder();
}

chrome.action.onClicked.addListener(() => { onInvoke().catch((err) => console.warn('Vidpitch:', err)); });
chrome.commands.onCommand.addListener((cmd) => {
  if (cmd === 'toggle-recorder') onInvoke().catch((err) => console.warn('Vidpitch:', err));
});

function setBadge(text) {
  chrome.action.setBadgeText({ text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: text === '❚❚' ? '#6b6e76' : '#e5484d' }).catch(() => {});
}

// The recorder window closed: nothing can be recording any more.
chrome.tabs.onRemoved.addListener(async () => {
  if (!(await findRecorder())) setBadge('');
});

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  setBadge('');
  if (reason === 'install') openWelcome(); // connect and allow camera and microphone, once
  // Gmail tabs that were already open: switch the link-to-preview feature
  // on now, so no refresh is needed.
  const gmailTabs = await chrome.tabs.query({ url: 'https://mail.google.com/*' }).catch(() => []);
  for (const t of gmailTabs) chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['gmail.js'] }).catch(() => {});
});
chrome.runtime.onStartup.addListener(() => setBadge(''));

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  (async () => {
    switch (msg?.type) {
      case 'vp:badge': setBadge(msg.text || ''); return reply({ ok: true });
      case 'vp:open-recorder': await openRecorder(); return reply({ ok: true });
      case 'vp:welcome-done':
        // Connected and camera allowed: close the welcome page, open the recorder.
        await openRecorder();
        if (sender.tab) chrome.tabs.remove(sender.tab.id).catch(() => {});
        return reply({ ok: true });
      case 'vp:open-welcome': await openWelcome(msg.section || ''); return reply({ ok: true });
      // Gmail asks for a video's email block when you paste its link.
      case 'vidpitch:lookup': return reply(await lookup(msg.id));
      case 'vidpitch:recipient': return reply(await saveRecipient(msg));
      default: return reply(undefined);
    }
  })().catch((err) => {
    try { reply({ ok: false, error: err.message || String(err) }); } catch { /* already answered */ }
  });
  return true; // async reply
});

// Gmail is sending a video to these people: remember who the link's code belongs to.
async function saveRecipient({ token, videoId, recipients, channel }) {
  const { serverUrl, token: key } = await chrome.storage.local.get(['serverUrl', 'token']);
  if (!serverUrl || !key) return { ok: false, error: 'not-connected' };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`${serverUrl}/api/recipients`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, videoId, recipients, channel }),
        signal: AbortSignal.timeout(15000),
      });
      if (res.ok || res.status < 500) return { ok: res.ok };
    } catch { /* try again */ }
    await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
  }
  return { ok: false };
}

async function lookup(id) {
  const { serverUrl, token } = await chrome.storage.local.get(['serverUrl', 'token']);
  if (!serverUrl || !token) return { ok: false, error: 'not-connected' };
  try {
    const res = await fetch(`${serverUrl}/api/videos/${encodeURIComponent(id)}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return { ok: false, error: `status-${res.status}` };
    return { ok: true, emailHtml: (await res.json()).emailHtml };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}
