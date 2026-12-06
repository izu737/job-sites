// The recorder panel on the page. It never calls getUserMedia itself: the
// hidden recorder (the media hub) owns the camera and microphone under the
// extension's own permission, so websites never show a permission prompt.
(() => {
  const $ = (sel) => document.querySelector(sel);
  const MODES = { tab: 'Current tab', window: 'Window', screen: 'Full screen', camera: 'Camera only' };
  const prefs = { mode: 'tab', camOn: true, micOn: true, camId: '', micId: '', countdownOn: true, flipCam: false };
  let devices = [];
  let perms = { camera: 'prompt', microphone: 'prompt' };
  let starting = false;

  const post = (data) => parent.postMessage({ vp: true, ...data }, '*');
  const send = (msg) => chrome.runtime.sendMessage(msg);

  // Tell the page how tall the panel is, so its frame fits exactly.
  new ResizeObserver(() => post({ kind: 'resize', height: $('#panel').offsetHeight })).observe($('#panel'));

  function setError(text) {
    $('#error').textContent = text || '';
    $('#error').hidden = !text;
  }

  // ---------- menus ----------
  function closeMenus() {
    document.querySelectorAll('.menu').forEach((m) => { m.hidden = true; });
    document.querySelectorAll('[aria-expanded]').forEach((b) => b.setAttribute('aria-expanded', 'false'));
  }
  function toggleMenu(btn, menu) {
    const open = menu.hidden;
    closeMenus();
    menu.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
  }
  document.addEventListener('click', (e) => { if (!e.target.closest('.row-wrap')) closeMenus(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenus(); });

  // ---------- capture source ----------
  function renderSource() {
    $('#source-label').textContent = MODES[prefs.mode];
    $('#source-menu').querySelectorAll('li').forEach((li) => li.setAttribute('aria-selected', String(li.dataset.mode === prefs.mode)));
  }
  $('#source-btn').addEventListener('click', () => toggleMenu($('#source-btn'), $('#source-menu')));
  $('#source-menu').addEventListener('click', (e) => {
    const li = e.target.closest('li');
    if (!li) return;
    prefs.mode = li.dataset.mode;
    chrome.storage.local.set({ mode: prefs.mode });
    renderSource();
    closeMenus();
  });

  // ---------- devices (listed by the hub) ----------
  const cleanLabel = (label, fallback) => (label || fallback).replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, '');

  function fillMenu(menu, list, selectedId, offLabel, onPick) {
    menu.replaceChildren();
    list.forEach((d, i) => {
      const li = document.createElement('li');
      li.textContent = cleanLabel(d.label, `${d.kind === 'videoinput' ? 'Camera' : 'Microphone'} ${i + 1}`);
      li.setAttribute('role', 'option');
      li.setAttribute('aria-selected', String(d.deviceId === selectedId));
      li.addEventListener('click', () => onPick(d.deviceId));
      menu.append(li);
    });
    const off = document.createElement('li');
    off.textContent = offLabel;
    off.setAttribute('role', 'option');
    off.addEventListener('click', () => onPick(null));
    menu.append(off);
  }

  function renderDevices() {
    const cams = devices.filter((d) => d.kind === 'videoinput');
    const mics = devices.filter((d) => d.kind === 'audioinput');
    const cam = cams.find((d) => d.deviceId === prefs.camId) || cams[0];
    const mic = mics.find((d) => d.deviceId === prefs.micId) || mics.find((d) => d.deviceId === 'default') || mics[0];
    $('#cam-label').textContent = prefs.camOn ? cleanLabel(cam?.label, 'Camera') : 'No camera';
    $('#mic-label').textContent = prefs.micOn ? cleanLabel(mic?.label, 'Microphone') : 'No microphone';
    $('#cam-toggle').textContent = prefs.camOn ? 'On' : 'Off';
    $('#cam-toggle').setAttribute('aria-pressed', String(prefs.camOn));
    $('#mic-toggle').textContent = prefs.micOn ? 'On' : 'Off';
    $('#mic-toggle').setAttribute('aria-pressed', String(prefs.micOn));
    $('.mic-row').classList.toggle('off', !prefs.micOn);
    if (!prefs.micOn) $('#mic-level').style.width = '0';
    fillMenu($('#cam-menu'), cams, cam?.deviceId, 'No camera', (id) => {
      prefs.camOn = !!id; if (id) prefs.camId = id;
      chrome.storage.local.set({ camOn: prefs.camOn, camId: prefs.camId });
      closeMenus(); renderDevices(); openHub();
    });
    fillMenu($('#mic-menu'), mics, mic?.deviceId, 'No microphone', (id) => {
      prefs.micOn = !!id; if (id) prefs.micId = id;
      chrome.storage.local.set({ micOn: prefs.micOn, micId: prefs.micId });
      closeMenus(); renderDevices(); openHub();
    });
  }

  $('#cam-btn').addEventListener('click', () => toggleMenu($('#cam-btn'), $('#cam-menu')));
  $('#mic-btn').addEventListener('click', () => toggleMenu($('#mic-btn'), $('#mic-menu')));
  $('#cam-toggle').addEventListener('click', () => {
    prefs.camOn = !prefs.camOn;
    chrome.storage.local.set({ camOn: prefs.camOn });
    renderDevices();
    openHub();
  });
  $('#mic-toggle').addEventListener('click', () => {
    prefs.micOn = !prefs.micOn;
    chrome.storage.local.set({ micOn: prefs.micOn });
    renderDevices();
    openHub();
  });

  // ---------- the hub: camera, microphone, device names, live level ----------
  // Only ask for what this computer actually has (no camera: no bubble).
  const hasCamera = () => devices.length === 0 || devices.some((d) => d.kind === 'videoinput');
  function needsPermission() {
    return (prefs.micOn && perms.microphone !== 'granted') || (prefs.camOn && hasCamera() && perms.camera !== 'granted');
  }

  async function openHub() {
    let res;
    try {
      res = await send({ type: 'vp:hub-open', prefs: { camOn: prefs.camOn, camId: prefs.camId, micOn: prefs.micOn, micId: prefs.micId } });
    } catch (err) {
      res = { ok: false, error: err.message };
    }
    if (!res?.ok) { setError(res?.error || 'The recorder did not respond.'); return; }
    setError('');
    perms = res.perms;
    devices = res.devices || [];
    if (prefs.camOn && !hasCamera()) { prefs.camOn = false; chrome.storage.local.set({ camOn: false }); }
    $('#allow').hidden = !needsPermission();
    const problem = res.errors?.camera || res.errors?.microphone;
    if (problem && !needsPermission()) setError(/NotReadable|Could not start|in use/i.test(problem)
      ? 'Your camera or microphone is busy. Close Zoom, Teams or other apps using it.'
      : problem);
    renderDevices();
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'vp:level' && prefs.micOn) $('#mic-level').style.width = `${Math.round(msg.level * 100)}%`;
    if (msg?.type === 'vp:permissions-changed') openHub();
  });

  $('#allow-btn').addEventListener('click', () => send({ type: 'vp:open-welcome', section: 'permissions' }));

  // ---------- footer ----------
  function renderFooter() {
    $('#countdown').setAttribute('aria-pressed', String(prefs.countdownOn));
    $('#countdown-label').textContent = prefs.countdownOn ? '3s timer' : 'No timer';
    $('#flip').setAttribute('aria-pressed', String(prefs.flipCam));
  }
  $('#countdown').addEventListener('click', () => {
    prefs.countdownOn = !prefs.countdownOn;
    chrome.storage.local.set({ countdownOn: prefs.countdownOn });
    renderFooter();
  });
  $('#flip').addEventListener('click', () => {
    prefs.flipCam = !prefs.flipCam;
    chrome.storage.local.set({ flipCam: prefs.flipCam });
    renderFooter();
  });
  $('#library').addEventListener('click', () => send({ type: 'vp:open-library' }));
  $('#home').addEventListener('click', () => send({ type: 'vp:open-library' }));
  $('#settings').addEventListener('click', () => send({ type: 'vp:open-settings' }));
  $('#close').addEventListener('click', () => send({ type: 'vp:panel-close' }));

  // ---------- start ----------
  function setStarting(label) {
    starting = !!label;
    $('#start').disabled = starting;
    $('#start').textContent = label || 'Start Recording';
  }

  $('#start').addEventListener('click', async () => {
    if (starting) return;
    setError('');
    if (needsPermission()) {
      send({ type: 'vp:open-welcome', section: 'permissions' });
      setError('Allow your camera and microphone in the Vidpitch tab that just opened. You will come straight back here.');
      return;
    }
    setStarting(prefs.mode === 'window' || prefs.mode === 'screen' ? 'Choose what to share…' : 'Starting…');
    let res;
    try {
      res = await send({
        type: 'vp:start',
        opts: { mode: prefs.mode, mic: prefs.micOn, micId: prefs.micId, camId: prefs.camId, countdown: prefs.countdownOn },
      });
    } catch (err) {
      res = { ok: false, error: err.message };
    }
    setStarting('');
    if (!res?.ok && !res?.cancelled) setError(res?.error || 'Could not start recording. Try again.');
  });

  // ---------- boot ----------
  (async () => {
    const p = await chrome.storage.local.get(['mode', 'camOn', 'micOn', 'camId', 'micId', 'countdownOn', 'flipCam']);
    Object.assign(prefs, {
      mode: MODES[p.mode] ? p.mode : 'tab',
      camOn: p.camOn !== false, micOn: p.micOn !== false,
      camId: p.camId || '', micId: p.micId || '',
      countdownOn: p.countdownOn !== false, flipCam: !!p.flipCam,
    });
    renderSource();
    renderFooter();
    renderDevices();
    openHub();
  })();
})();
