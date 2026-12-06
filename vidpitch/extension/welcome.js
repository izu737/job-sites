// Welcome and setup: connect once, allow camera and microphone once.
// Allowing here grants the permission to the extension itself, so the
// hidden recorder can use them and no website ever has to ask.
(() => {
  const $ = (sel) => document.querySelector(sel);
  const returning = location.hash === '#permissions';
  let connected = false;
  let mediaOk = false;
  let preview = null;
  let meter = null;

  function render() {
    $('#step-connect').classList.toggle('done', connected);
    $('#step-connect').classList.toggle('current', !connected);
    $('#connect-form').hidden = connected;
    $('#connect-done').hidden = !connected;
    $('#step-media').classList.toggle('done', mediaOk);
    $('#step-media').classList.toggle('current', connected && !mediaOk);
    $('#media-ask').hidden = mediaOk || !connected;
    $('#media-done').hidden = !mediaOk;
    $('#step-ready').classList.toggle('current', connected && mediaOk);
    const allDone = connected && mediaOk;
    $('#back-btn').hidden = !(allDone && returning);
    if (allDone) {
      $('#heading').textContent = returning ? 'All set' : "You're ready";
      $('#subheading').textContent = returning ? 'Taking you back to your tab…' : 'Open any website and click the Vidpitch icon to record.';
    }
  }

  // ---------- 1. connect ----------
  async function check(serverUrl, token) {
    const res = await fetch(`${serverUrl}/api/me`, { headers: { Authorization: `Bearer ${token}` } });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error(res.status === 401 ? 'That access key is not right.' : (body?.error || `Server answered ${res.status}`));
    return body;
  }

  $('#connect-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('#connect-error').hidden = true;
    $('#connect-btn').disabled = true;
    $('#connect-btn').textContent = 'Connecting…';
    const serverUrl = $('#server-url').value.trim().replace(/\/+$/, '');
    const token = $('#api-token').value.trim();
    try {
      const me = await check(serverUrl, token);
      await chrome.storage.local.set({ serverUrl, token, publicUrl: me.publicUrl || serverUrl });
      $('#owner-name').textContent = me.ownerName;
      connected = true;
    } catch (err) {
      $('#connect-error').textContent = /fetch/i.test(err.message) ? `Could not reach ${serverUrl}. Check the address.` : err.message;
      $('#connect-error').hidden = false;
    }
    $('#connect-btn').disabled = false;
    $('#connect-btn').textContent = 'Connect';
    render();
    if (connected && !mediaOk) $('#allow-btn').focus();
    maybeFinish();
  });

  $('#change-account').addEventListener('click', () => { connected = false; render(); $('#api-token').focus(); });

  // ---------- 2. camera and microphone ----------
  async function state(name) {
    try { return (await navigator.permissions.query({ name })).state; } catch { return 'prompt'; }
  }

  function showLive(stream) {
    preview?.getTracks().forEach((t) => t.stop());
    preview = stream;
    $('#preview').srcObject = stream;
    const cam = stream.getVideoTracks()[0];
    const mic = stream.getAudioTracks()[0];
    $('#cam-name').textContent = cam ? cam.label.replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, '') : 'none found';
    $('#mic-name').textContent = mic ? mic.label.replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, '') : 'none found';
    if (mic) {
      const ctx = new AudioContext();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      ctx.createMediaStreamSource(stream).connect(analyser);
      const data = new Uint8Array(analyser.fftSize);
      clearInterval(meter);
      meter = setInterval(() => {
        analyser.getByteTimeDomainData(data);
        let peak = 0;
        for (const v of data) peak = Math.max(peak, Math.abs(v - 128));
        $('#level').style.width = `${Math.min(100, (peak / 128) * 260)}%`;
      }, 80);
    }
  }

  async function allow() {
    $('#media-error').hidden = true;
    $('#allow-btn').disabled = true;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
    } catch (err) {
      if (err.name === 'NotFoundError') {
        // No camera on this computer: the microphone alone is fine.
        try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch (e) { err = e; }
      }
      if (!stream) {
        $('#media-error').textContent = err.name === 'NotAllowedError'
          ? 'Chrome blocked it. Click the camera icon at the right end of the address bar, choose Always allow, then click the button again.'
          : err.name === 'NotReadableError'
            ? 'Your camera or microphone is busy. Close Zoom, Teams or other apps using it, then click again.'
            : `Could not open your camera or microphone (${err.message}).`;
        $('#media-error').hidden = false;
        $('#allow-btn').disabled = false;
        return;
      }
    }
    mediaOk = true;
    showLive(stream);
    $('#allow-btn').disabled = false;
    render();
    chrome.runtime.sendMessage({ type: 'vp:permissions-changed' }).catch(() => {});
    maybeFinish();
  }
  $('#allow-btn').addEventListener('click', allow);

  // ---------- 3. back to where you were ----------
  let finishing = false;
  function maybeFinish() {
    if (!returning || !connected || !mediaOk || finishing) return;
    finishing = true;
    setTimeout(finish, 1200); // a moment to see the camera working
  }
  function finish() {
    clearInterval(meter);
    preview?.getTracks().forEach((t) => t.stop());
    chrome.runtime.sendMessage({ type: 'vp:welcome-done', openPanel: true }).catch(() => {});
  }
  $('#back-btn').addEventListener('click', finish);

  addEventListener('pagehide', () => { clearInterval(meter); preview?.getTracks().forEach((t) => t.stop()); });

  // ---------- boot: skip whatever is already done ----------
  (async () => {
    const { serverUrl, token } = await chrome.storage.local.get(['serverUrl', 'token']);
    if (serverUrl) $('#server-url').value = serverUrl;
    if (serverUrl && token) {
      try {
        const me = await check(serverUrl, token);
        $('#owner-name').textContent = me.ownerName;
        connected = true;
      } catch { /* show the form */ }
    }
    const [cam, mic] = await Promise.all([state('camera'), state('microphone')]);
    if (mic === 'granted') {
      mediaOk = true;
      try {
        showLive(await navigator.mediaDevices.getUserMedia({ video: cam === 'granted', audio: true }));
      } catch { /* devices busy: the permission is what matters */ }
    }
    render();
    if (connected && !mediaOk && returning) $('#allow-btn').focus();
    maybeFinish();
  })();
})();
