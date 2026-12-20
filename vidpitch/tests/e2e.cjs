// End to end tests for the Vidpitch extension, recording a real Chrome tab
// through Chrome's share picker (answered automatically by the tab's title).
//
// Run: start the Worker locally (wrangler dev --local --port 8787 with
// API_TOKEN=testtoken), serve a page titled "Acme | Pricing" at
// http://127.0.0.1:8790/target.html, then:
//   node tests/e2e.cjs [profileDir] [1,2,...]          (headless)
//   HEADED=1 xvfb-run -a node tests/e2e.cjs ...        (visible Chrome)
const { chromium } = require('playwright'); const { spawn, spawnSync } = require('child_process'); const path = require('path');
const EXT = path.resolve(__dirname, '../extension');
const S = process.argv[2] || require('os').tmpdir();
const ONLY = process.argv[3] ? process.argv[3].split(',') : null;
const TARGET = 'http://127.0.0.1:8790/target.html';
const PORT = 9350;
const results = [];
const pass = (name, ok, info = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const want = (n) => !ONLY || ONLY.includes(String(n));

(async () => {
  const args = ['--no-sandbox', `--remote-debugging-port=${PORT}`, `--user-data-dir=${path.join(S, 'prof-e2e-' + Date.now())}`,
    '--enable-unsafe-extension-debugging', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
    '--auto-select-tab-capture-source-by-title=Acme', '--no-first-run', 'about:blank'];
  if (!process.env.HEADED) args.unshift('--headless=new');
  const proc = spawn('/opt/pw-browsers/chromium-1243/chrome-linux64/chrome', args, { stdio: 'ignore' });
  const kill = () => { try { proc.kill(); } catch { /* gone */ } spawnSync('pkill', ['-f', `remote-debugging-port=${PORT}`]); };
  await sleep(4000);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
  const ctx = browser.contexts()[0];
  const b = await browser.newBrowserCDPSession();
  const { id } = await b.send('Extensions.loadUnpacked', { path: EXT });
  const sw = ctx.serviceWorkers().find((w) => w.url().includes(id)) || await ctx.waitForEvent('serviceworker', { predicate: (w) => w.url().includes(id) });
  await sw.evaluate(() => chrome.storage.local.set({ serverUrl: 'http://localhost:8787', token: 'testtoken', publicUrl: 'http://localhost:8787' }));
  await sleep(1500);
  for (const p of ctx.pages()) if (p.url().includes('welcome.html')) await p.close();
  const page = await ctx.newPage(); await page.goto(TARGET);
  const errors = [];

  const click = async () => {
    const { targetInfos } = await b.send('Target.getTargets', { filter: [{ type: 'tab' }] });
    const t = targetInfos.find((x) => x.url.includes('target.html')) || targetInfos.find((x) => x.url.startsWith('http'));
    await b.send('Extensions.triggerAction', { id, targetId: t.targetId });
  };
  const recorders = () => ctx.pages().filter((p) => p.url().includes('recorder.html'));
  // The window is a shell; the recorder runs in its frame (loaded from the site, or the bundled copy).
  const F = (r) => r.frames().find((f) => f !== r.mainFrame() && /recorder(-app)?\.html/.test(f.url())) || r.mainFrame();
  const waitReady = async (r) => {
    for (let i = 0; i < 60 && F(r) === r.mainFrame(); i++) await sleep(250);
    await F(r).locator('[data-view="ready"]').waitFor({ state: 'visible', timeout: 20000 });
  };
  const badge = () => sw.evaluate(() => chrome.action.getBadgeText({}));
  async function openRecorder() {
    const existing = recorders()[0];
    if (existing) { await click(); await sleep(500); return existing; }
    const pp = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('recorder.html'), timeout: 10000 });
    await click();
    const r = await pp;
    r.on('pageerror', (e) => errors.push(e.message));
    r.on('dialog', (d) => d.accept());
    await waitReady(r);
    return r;
  }
  const view = (r) => F(r).evaluate(() => document.body.dataset.screen);
  async function record(r, ms = 3000) {
    await F(r).locator('#start').click();
    const ok = await F(r).locator('[data-view="recording"]').waitFor({ state: 'visible', timeout: 20000 }).then(() => true).catch(() => false);
    if (!ok) return `did not start (screen=${await view(r)}, error="${await F(r).locator('#ready-error').textContent()}")`;
    await sleep(ms);
    return '';
  }
  // Stop and wait for the video page; returns it (or null).
  async function stopToVideo(r, how = 'button') {
    const vp = ctx.waitForEvent('page', { predicate: (p) => /localhost:8787\/(v\/|login)/.test(p.url()), timeout: 120000 }).catch(() => null);
    if (how === 'button') await F(r).locator('#stop').click();
    const v = await vp;
    if (!v) return null;
    const ok = await v.waitForURL(/localhost:8787\/v\//, { timeout: 30000 }).then(() => true).catch(() => false);
    await F(r).locator('[data-view="done"]').waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
    return ok ? v : null;
  }
  const closeVideo = async (v) => { await v?.close().catch(() => {}); };

  try {
    // 1. Icon opens one small recorder window; clicking again brings it back.
    if (want(1)) {
      const r = await openRecorder();
      const win = await sw.evaluate(async () => { const [t] = await chrome.tabs.query({ url: chrome.runtime.getURL('recorder.html') }); const w = await chrome.windows.get(t.windowId); return { w: w.width, h: w.height, type: w.type }; });
      await click(); await sleep(800); await click(); await sleep(800);
      const src = F(r).url();
      pass('1 icon opens one recorder window', recorders().length === 1 && win.type === 'popup' && win.w <= 480 && src.startsWith('http://localhost:8787/app/recorder.html'), `window ${win.type} ${win.w}x${win.h}, recorders=${recorders().length}, recorder from ${src}`);
    }

    // 2. Record a real tab and land on the video page. Badge shows REC.
    if (want(2)) {
      const r = await openRecorder();
      const e = await record(r);
      const b1 = await badge();
      const v = await stopToVideo(r);
      const b2 = await badge();
      pass('2 record a tab, video page opens', !e && !!v && b1 === 'REC' && b2 === '', e || `badge while recording="${b1}" after="${b2}" video=${v?.url()}`);
      await closeVideo(v);
    }

    // 3. Five recordings in a row, no freezing.
    if (want(3)) {
      const r = await openRecorder(); let e = ''; let n = 0;
      for (let i = 0; i < 5; i++) {
        if (await view(r) === 'done') await F(r).locator('#new-recording').click();
        e = await record(r, 1500); if (e) break;
        const v = await stopToVideo(r); if (!v) { e = `recording ${i + 1} did not reach its video page`; break; }
        n += 1; await closeVideo(v);
      }
      pass('3 five recordings in a row', !e && n === 5, e || `${n}/5`);
    }

    // 4. Refresh and navigate the recorded page while recording.
    if (want(4)) {
      const r = await openRecorder();
      if (await view(r) === 'done') await F(r).locator('#new-recording').click();
      const e = await record(r, 2000);
      await page.reload(); await sleep(1500);
      await page.goto(TARGET + '?step=2'); await sleep(1500);
      await page.reload(); await sleep(1500);
      const still = await view(r);
      const t = await F(r).locator('#timer').textContent();
      const v = await stopToVideo(r);
      pass('4 refresh and navigate during recording', !e && still === 'recording' && !!v, e || `still recording=${still === 'recording'} timer=${t} video=${!!v}`);
      await closeVideo(v);
    }

    // 5. Cancel during the 3, 2, 1, then record.
    if (want(5)) {
      const r = await openRecorder();
      if (await view(r) === 'done') await F(r).locator('#new-recording').click();
      await F(r).locator('#start').click();
      await F(r).locator('.count-cancel').click({ timeout: 15000 });
      await sleep(800);
      const back = await view(r);
      const e = await record(r, 1500);
      const v = await stopToVideo(r);
      pass('5 cancel during the countdown, then record', back === 'ready' && !e && !!v, e || `after cancel screen=${back} video=${!!v}`);
      await closeVideo(v);
    }

    // 6. Discard while recording: nothing uploads, recording again works.
    if (want(6)) {
      const r = await openRecorder();
      if (await view(r) === 'done') await F(r).locator('#new-recording').click();
      const before = (await (await fetch('http://localhost:8787/api/videos', { headers: { Authorization: 'Bearer testtoken' } })).json()).videos.length;
      let e = await record(r, 1500);
      await F(r).locator('#discard').click(); await sleep(1500);
      const back = await view(r);
      const after = (await (await fetch('http://localhost:8787/api/videos', { headers: { Authorization: 'Bearer testtoken' } })).json()).videos.length;
      e += await record(r, 1500);
      const v = await stopToVideo(r);
      pass('6 discard, then record', back === 'ready' && before === after && !e && !!v && (await badge()) === '', e || `screen=${back} uploads added by discard=${after - before} video=${!!v}`);
      await closeVideo(v);
    }

    // 7. The recorded tab is closed mid recording: Stop still saves the video.
    // (Chrome keeps the capture open when its tab closes, so you stop it from
    // the recorder window, which stays usable.)
    if (want(7)) {
      const r = await openRecorder();
      if (await view(r) === 'done') await F(r).locator('#new-recording').click();
      const e = await record(r, 2000);
      await page.close(); await sleep(1500);
      const still = await view(r);
      const v = await stopToVideo(r);
      pass('7 recorded tab closed, Stop still saves it', !e && still === 'recording' && !!v, e || `recorder usable=${still === 'recording'} video=${!!v}`);
      await closeVideo(v);
    }

    // 8. Closing the share picker is not an error and does not block the next try.
    if (want(8)) {
      if (!ctx.pages().some((p) => p.url().includes('target.html'))) { const p = await ctx.newPage(); await p.goto(TARGET); }
      const r = await openRecorder();
      if (await view(r) === 'done') await F(r).locator('#new-recording').click();
      await F(r).evaluate(() => {
        const real = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getDisplayMedia = async () => { navigator.mediaDevices.getDisplayMedia = real; throw new DOMException('Permission denied', 'NotAllowedError'); };
      });
      await F(r).locator('#start').click(); await sleep(800);
      const err = await F(r).locator('#ready-error').isVisible();
      const enabled = await F(r).locator('#start').isEnabled();
      const e = await record(r, 1500);
      const v = await stopToVideo(r);
      pass('8 picker closed, then record', !err && enabled && !e && !!v, e || `error shown=${err} button usable=${enabled} video=${!!v}`);
      await closeVideo(v);
    }

    // 9. Close the recorder window, open it again, record.
    if (want(9)) {
      for (const p of recorders()) await p.close();
      await sleep(800);
      const r = await openRecorder();
      const e = await record(r, 1500);
      const v = await stopToVideo(r);
      pass('9 recorder closed and reopened', !e && !!v && recorders().length === 1, e || `video=${!!v}`);
      await closeVideo(v);
    }

    // 10. A failed upload offers Try again, Save and a way back to recording.
    if (want(10)) {
      for (const p of recorders()) await p.close();
      await sw.evaluate(() => chrome.storage.local.set({ serverUrl: 'http://localhost:8799' }));
      // The recorder checks the server when it opens, so open it while the
      // address is good, then break it.
      await sw.evaluate(() => chrome.storage.local.set({ serverUrl: 'http://localhost:8787' }));
      const r = await openRecorder();
      await F(r).evaluate(() => { const f = window.fetch; window.fetch = (u, o) => (String(u).includes('/api/videos') && o?.method === 'POST' ? Promise.reject(new TypeError('Failed to fetch')) : f(u, o)); });
      let e = await record(r, 1500);
      await F(r).locator('#stop').click();
      const failed = await F(r).locator('#upload-actions').waitFor({ state: 'visible', timeout: 90000 }).then(() => true).catch(() => false);
      const msg = failed ? await F(r).locator('#upload-error').textContent() : '';
      await F(r).locator('#upload-new').click(); await sleep(800);
      const back = await view(r);
      await r.reload(); await sleep(500); await waitReady(r);
      e += await record(r, 1500);
      const v = await stopToVideo(r);
      pass('10 failed upload, then record again', failed && back === 'ready' && !e && !!v, e || `failed view=${failed} message="${msg}" back=${back} video=${!!v}`);
      await closeVideo(v);
    }

    // 11. The site cannot be reached: the bundled recorder opens instead.
    if (want(11)) {
      for (const p of recorders()) await p.close();
      await sw.evaluate(() => chrome.storage.local.set({ serverUrl: 'http://localhost:8798' }));
      const pp = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('recorder.html'), timeout: 10000 });
      await click();
      const r = await pp; const t0 = Date.now();
      let src = '';
      for (let i = 0; i < 80; i++) { src = F(r).url(); if (src.includes('recorder-app.html')) break; await sleep(250); }
      await F(r).locator('[data-view="setup"], [data-view="ready"]').first().waitFor({ state: 'visible', timeout: 20000 }).catch(() => {});
      const screen = await view(r).catch(() => '');
      pass('11 site unreachable, bundled recorder opens', src.includes('recorder-app.html') && !!screen, `after ${Math.round((Date.now() - t0) / 1000)}s src=${src.split('/').pop()} screen=${screen}`);
      await sw.evaluate(() => chrome.storage.local.set({ serverUrl: 'http://localhost:8787' }));
      await r.close();
    }

    pass('no script errors in the recorder', errors.length === 0, errors.slice(0, 3).join(' | '));
  } finally {
    const failedN = results.filter((r) => !r.ok).length;
    console.log(`\n${results.length - failedN}/${results.length} passed`);
    await browser.close().catch(() => {}); kill();
    process.exitCode = failedN ? 1 : 0;
  }
})().catch((e) => { console.error('CRASHED', e.message.split('\n')[0]); spawnSync('pkill', ['-f', `remote-debugging-port=${PORT}`]); process.exit(2); });
