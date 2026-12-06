// The camera bubble on the page. It does not open the camera itself (that
// would make the website ask for permission): it receives the picture from
// the hidden recorder over a local WebRTC link inside Chrome.
(() => {
  const video = document.getElementById('v');
  const msg = document.getElementById('msg');
  let pc = null;
  let attempt = 0;
  let retryTimer = 0;

  function gathered(conn, ms = 2000) {
    if (conn.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      conn.addEventListener('icegatheringstatechange', () => {
        if (conn.iceGatheringState === 'complete') { clearTimeout(t); resolve(); }
      });
    });
  }

  async function connect() {
    const mine = ++attempt;
    clearTimeout(retryTimer);
    pc?.close();
    const conn = new RTCPeerConnection();
    pc = conn;
    conn.addTransceiver('video', { direction: 'recvonly' });
    conn.addEventListener('track', (e) => { video.srcObject = new MediaStream([e.track]); });
    conn.addEventListener('connectionstatechange', () => {
      if (mine === attempt && ['failed', 'disconnected'].includes(conn.connectionState)) retry();
    });
    try {
      await conn.setLocalDescription(await conn.createOffer());
      await gathered(conn);
      const res = await chrome.runtime.sendMessage({ type: 'vp:rtc-offer', offer: { type: conn.localDescription.type, sdp: conn.localDescription.sdp } });
      if (mine !== attempt) return;
      if (!res?.ok) throw new Error(res?.error || 'no answer');
      await conn.setRemoteDescription(res.answer);
    } catch {
      if (mine === attempt) retry();
    }
  }

  // If the link drops (the recorder restarted), reconnect quietly.
  let tries = 0;
  function retry() {
    if (tries++ > 6) { msg.hidden = false; return; }
    retryTimer = setTimeout(connect, 600 * tries);
  }

  video.addEventListener('playing', () => { msg.hidden = true; tries = 0; });

  chrome.storage.local.get(['flipCam']).then((p) => document.body.classList.toggle('unflipped', !!p.flipCam));
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.flipCam) document.body.classList.toggle('unflipped', !!changes.flipCam.newValue);
  });
  // Camera allowed or changed: link up again.
  chrome.runtime.onMessage.addListener((m) => { if (m?.type === 'vp:permissions-changed') { tries = 0; connect(); } });

  addEventListener('pagehide', () => pc?.close());
  connect();
})();
