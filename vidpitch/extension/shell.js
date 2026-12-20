// Hosts the recorder, which loads from the Vidpitch site inside this window.
// Updating the site updates the recorder: no new extension zip needed.
// The recorder asks this window (over postMessage) for the few things only an
// extension can do: storage, the toolbar badge, focusing this window, opening
// the video page and inserting into Gmail. If the site cannot be reached, the
// copy of the recorder bundled with the extension is used instead.
const LOCAL = 'recorder-app.html';
const iframe = document.getElementById('app');
let serverUrl = '';
let serverOrigin = '';
let token = '';
let fallbackTimer = null;

function ready() {
  clearTimeout(fallbackTimer);
  document.body.classList.add('ready');
}

function useLocal() {
  clearTimeout(fallbackTimer);
  serverOrigin = '';
  iframe.addEventListener('load', ready, { once: true });
  iframe.src = LOCAL;
}

async function start() {
  ({ serverUrl = '', token = '' } = await chrome.storage.local.get(['serverUrl', 'token']));
  try { serverOrigin = serverUrl && token ? new URL(serverUrl).origin : ''; } catch { serverOrigin = ''; }
  if (!serverOrigin) return useLocal(); // not connected yet: the bundled recorder shows the connect form
  // No answer from the site within a few seconds of loading (or at all): use the bundled copy.
  fallbackTimer = setTimeout(useLocal, 12000);
  iframe.addEventListener('load', () => {
    if (!document.body.classList.contains('ready') && serverOrigin) {
      clearTimeout(fallbackTimer);
      fallbackTimer = setTimeout(useLocal, 4000);
    }
  });
  iframe.src = `${serverOrigin}/app/recorder.html?embed=1`;
}

async function focusSelf() {
  const tab = await chrome.tabs.getCurrent();
  await chrome.windows.update(tab.windowId, { focused: true });
  await chrome.tabs.update(tab.id, { active: true });
}

function openVideo(id) {
  // Sign in to the website with the access key, then land on the video page.
  const form = document.createElement('form');
  form.method = 'post';
  form.action = `${serverUrl}/login`;
  form.target = '_blank';
  form.innerHTML = '<input type="hidden" name="key"><input type="hidden" name="next">';
  form.key.value = token;
  form.next.value = `/v/${encodeURIComponent(id)}?new=1`;
  document.body.append(form);
  form.submit();
  form.remove();
}

async function insertIntoGmail(html) {
  const tabs = await chrome.tabs.query({ url: 'https://mail.google.com/*' });
  if (!tabs.length) return { message: 'Open Gmail and start a new email. The video is copied, so just paste it in.' };
  tabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  const tab = tabs[0];
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
  const message = { type: 'vidpitch:insert', html };
  try {
    await chrome.tabs.sendMessage(tab.id, message);
  } catch {
    // Gmail was open before the extension was installed: add the script now.
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['gmail.js'] });
      await chrome.tabs.sendMessage(tab.id, message);
    } catch {
      return { message: 'Could not reach Gmail. Reload the Gmail tab, or paste with Ctrl+V or Cmd+V.' };
    }
  }
  return { ok: true };
}

const HANDLERS = {
  'store-get': (keys) => chrome.storage.local.get(Array.isArray(keys) ? keys : []),
  'store-set': async (obj) => { await chrome.storage.local.set(obj || {}); return true; },
  badge: async (text) => { await chrome.runtime.sendMessage({ type: 'vp:badge', text: String(text || '') }); return true; },
  focus: async () => { await focusSelf(); return true; },
  title: (text) => { document.title = String(text || 'Vidpitch Recorder'); return true; },
  'open-video': ({ id } = {}) => { openVideo(String(id || '')); return true; },
  'insert-gmail': ({ html } = {}) => insertIntoGmail(String(html || '')),
  reload: () => { setTimeout(() => location.reload(), 50); return true; },
};

window.addEventListener('message', async (e) => {
  if (!serverOrigin || e.source !== iframe.contentWindow || e.origin !== serverOrigin) return;
  const m = e.data || {};
  if (m.vp === 'hello') {
    ready();
    iframe.contentWindow.postMessage({ vp: 'ready' }, serverOrigin);
    return;
  }
  if (m.vp !== 'call' || !HANDLERS[m.type]) return;
  let result;
  let error;
  try { result = await HANDLERS[m.type](m.data); } catch (err) { error = err?.message || String(err); }
  iframe.contentWindow.postMessage({ vp: 'reply', id: m.id, result, error }, serverOrigin);
});

start();
