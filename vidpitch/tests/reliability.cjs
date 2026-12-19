// Every way the extension used to freeze, run end to end in real Chrome.
// Run: start the Worker locally (wrangler dev --local --port 8787, API_TOKEN=testtoken),
// serve a page at http://127.0.0.1:8790/target.html, then: node tests/reliability.cjs [profileDir] [1,2,...]
// Camera only mode (headless Chrome cannot capture tabs).
const { chromium } = require('playwright'); const { spawn } = require('child_process'); const path = require('path');
const EXT = path.resolve(__dirname, '../extension'); const S = process.argv[2] || require('os').tmpdir(); const TARGET = 'http://127.0.0.1:8790/target.html';
const ONLY = process.argv[3] ? process.argv[3].split(',') : null;
const results = [];
const pass = (name, ok, info = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const chromeProc = spawn('/opt/pw-browsers/chromium-1243/chrome-linux64/chrome', ['--headless=new', '--no-sandbox', '--remote-debugging-port=9339', `--user-data-dir=${path.join(S, 'prof-rel-' + Date.now())}`,
    '--enable-unsafe-extension-debugging', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--window-size=1360,760', '--no-first-run', 'about:blank'], { stdio: 'ignore' });
  await sleep(4000);
  const browser = await chromium.connectOverCDP('http://127.0.0.1:9339');
  const ctx = browser.contexts()[0];
  const b = await browser.newBrowserCDPSession();
  const { id } = await b.send('Extensions.loadUnpacked', { path: EXT });
  const getSw = async () => ctx.serviceWorkers().find((w) => w.url().includes(id)) || ctx.waitForEvent('serviceworker', { predicate: (w) => w.url().includes(id), timeout: 15000 });
  let sw = await getSw();
  await sw.evaluate(() => chrome.storage.local.set({ serverUrl: 'http://localhost:8787', token: 'testtoken', publicUrl: 'http://localhost:8787', mode: 'camera' }));
  await sleep(1500);
  for (const p of ctx.pages()) if (p.url().includes('welcome.html')) await p.close();
  const page = await ctx.newPage(); await page.setViewportSize({ width: 1360, height: 760 }); await page.goto(TARGET);

  const click = async () => {
    const { targetInfos } = await b.send('Target.getTargets', { filter: [{ type: 'tab' }] });
    await b.send('Extensions.triggerAction', { id, targetId: targetInfos.find((x) => x.url.includes('target.html')).targetId });
  };
  const panel = page.frameLocator('vidpitch-recorder iframe.panel');
  const phase = () => sw.evaluate(() => state.phase);
  const status = () => sw.evaluate(() => chrome.runtime.sendMessage({ target: 'offscreen', type: 'status' }));
  const bar = page.locator('vidpitch-recorder .bar');
  const hosts = () => page.locator('vidpitch-recorder').count();

  async function openPanel() {
    await page.bringToFront();
    await click();
    return panel.locator('#start').waitFor({ timeout: 10000 }).then(() => true).catch(() => false);
  }
  async function startRec({ open = true } = {}) {
    if (open && !(await openPanel())) return 'panel did not open';
    await page.waitForTimeout(1200);
    await panel.locator('#start').click();
    const ok = await bar.waitFor({ timeout: 12000 }).then(() => true).catch(() => false);
    if (!ok) return `no control bar (phase ${await phase()}, panel error: ${await panel.locator('#error').textContent().catch(() => '-')})`;
    return '';
  }
  // Stop and wait for the processing page; returns that page.
  async function stopRec(how = 'bar') {
    const pageP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('processing.html'), timeout: 25000 });
    if (how === 'bar') await bar.locator('[data-act=stop]').click();
    else await click();
    return pageP;
  }
  async function reachesVideo(p, ms = 90000) {
    if (p.isClosed()) return false;
    return p.waitForURL(/localhost:8787\/v\//, { timeout: ms }).then(() => true).catch(() => false);
  }

  const want = (n) => !ONLY || ONLY.includes(n);

  // 1. Two recordings back to back on the same tab, both reach their video page.
  if (want('1')) {
    let e = await startRec(); await sleep(3000);
    const p1 = await stopRec();
    const v1 = await reachesVideo(p1);
    e += await startRec(); await sleep(3000);
    const p2 = await stopRec();
    const v2 = await reachesVideo(p2);
    pass('1 two recordings back to back', !e && v1 && v2 && (await phase()) === 'idle', e || `video1=${v1} video2=${v2}`);
    await p1.close().catch(() => {}); await p2.close().catch(() => {});
  }

  // 2. Start a new recording while the previous one is still uploading.
  if (want('2')) {
    let e = await startRec(); await sleep(4000);
    const p1 = await stopRec();
    const busy = await sw.evaluate(() => Object.values(jobs).filter((j) => j.phase === 'processing').length);
    e += await startRec(); await sleep(3000);
    const stillUploadingAtStart = busy;
    const ph = await phase();
    const p2 = await stopRec();
    const [v1, v2] = await Promise.all([reachesVideo(p1), reachesVideo(p2)]);
    pass('2 record again while the last one uploads', !e && ph === 'recording' && v1 && v2,
      e || `uploads busy when 2nd started=${stillUploadingAtStart} phase during 2nd=${ph} video1=${v1} video2=${v2}`);
    await p1.close().catch(() => {}); await p2.close().catch(() => {});
  }

  // 3. Refresh the page, then open the recorder.
  if (want('3')) {
    await page.bringToFront(); await page.reload();
    const ok = await openPanel();
    pass('3 refresh then open the panel', ok && (await hosts()) === 1);
    await panel.locator('#close').click(); await sleep(800);
  }

  // 4. Refresh while the panel is open: camera switches off, panel opens again.
  if (want('4')) {
    await openPanel(); await sleep(1500);
    const camBefore = (await status()).camera;
    await page.reload(); await sleep(2500);
    const st = await status();
    const ovl = await sw.evaluate(() => state.overlayTabId);
    const e = await startRec(); await sleep(2500);
    const p = await stopRec();
    const v = await reachesVideo(p);
    pass('4 refresh with the panel open', camBefore && !st.camera && ovl === null && !e && v, e || `camera before=${camBefore} after reload=${st.camera} overlayTab=${ovl} video=${v}`);
    await p.close().catch(() => {});
  }

  // 5. Refresh during the 3, 2, 1.
  if (want('5')) {
    await openPanel(); await page.waitForTimeout(1200);
    await panel.locator('#start').click();
    await page.locator('vidpitch-recorder .countdown').waitFor({ timeout: 8000 });
    await page.reload();
    const back = await bar.waitFor({ timeout: 15000 }).then(() => true).catch(() => false);
    const ph = await phase();
    await sleep(1500);
    const p = back ? await stopRec() : null;
    const v = p ? await reachesVideo(p) : false;
    pass('5 refresh during the countdown', back && ph === 'recording' && v, `controls back=${back} phase=${ph} video=${v}`);
    await p?.close().catch(() => {});
  }

  // 6. Refresh while recording: controls come back, the timer keeps going, stop works.
  if (want('6')) {
    const e = await startRec(); await sleep(3000);
    await page.reload();
    const back = await bar.waitFor({ timeout: 10000 }).then(() => true).catch(() => false);
    await sleep(1200);
    const time = back ? await bar.locator('.time').textContent() : '';
    await page.reload(); // twice
    const back2 = await bar.waitFor({ timeout: 10000 }).then(() => true).catch(() => false);
    const p = back2 ? await stopRec() : null;
    const v = p ? await reachesVideo(p) : false;
    pass('6 refresh while recording (twice)', !e && back && back2 && time !== '0:00' && (await hosts()) <= 1 && v, e || `controls back=${back}/${back2} timer=${time} video=${v}`);
    await p?.close().catch(() => {});
  }

  // 7. Stop by clicking the toolbar icon, and a double click on stop.
  if (want('7')) {
    let e = await startRec(); await sleep(2500);
    const p = await stopRec('icon');
    const v = await reachesVideo(p);
    e += await startRec(); await sleep(2500);
    let count = 0; const onPage = () => { count += 1; }; ctx.on('page', onPage);
    const pageP = ctx.waitForEvent('page', { predicate: (x) => x.url().includes('processing.html'), timeout: 25000 });
    await bar.locator('[data-act=stop]').click(); await bar.locator('[data-act=stop]').click({ timeout: 1500 }).catch(() => {});
    const p2 = await pageP; await sleep(3000); ctx.off('page', onPage);
    const v2 = await reachesVideo(p2);
    pass('7 stop from the icon, double click on stop', !e && v && v2 && count === 1, e || `icon video=${v} processing pages after double click=${count} video=${v2}`);
    await p.close().catch(() => {}); await p2.close().catch(() => {});
  }

  // 8. Close the processing page before the upload is done: it comes back and opens the video.
  if (want('8')) {
    const e = await startRec(); await sleep(3000);
    const p = await stopRec();
    const reopened = ctx.waitForEvent('page', { predicate: (x) => x.url().includes('processing.html'), timeout: 90000 });
    await p.close();
    const p2 = await reopened.catch(() => null);
    const v = p2 ? await reachesVideo(p2) : false;
    pass('8 processing page closed early', !e && !!p2 && v, e || `reopened=${!!p2} video=${v}`);
    await p2?.close().catch(() => {});
  }

  // 9. Stale state: the saved state says recording, but nothing is.
  if (want('9')) {
    await sw.evaluate(() => setState({ phase: 'recording', startedAt: Date.now() - 5000, overlayTabId: null }));
    const ok = await openPanel();
    const e = ok ? await startRec({ open: false }) : 'panel did not open';
    await sleep(2000);
    const p = e ? null : await stopRec();
    const v = p ? await reachesVideo(p) : false;
    pass('9 stuck "recording" state repairs itself', ok && !e && v, e || `video=${v}`);
    await p?.close().catch(() => {});
  }

  // 10. Microphone meter stops while recording, cancel leaves nothing behind.
  if (want('10')) {
    await openPanel(); await sleep(1500);
    const before = await status();
    await startRec({ open: false }); await sleep(1500);
    const during = await status();
    await bar.locator('[data-act=cancel]').click(); await sleep(300); await bar.locator('[data-act=cancel]').click(); await sleep(1500);
    const after = await status();
    pass('10 meter off while recording; cancel cleans up', before.meter && !during.meter && after.recorder === 'inactive' && !after.camera && !after.prepared && (await phase()) === 'idle' && (await hosts()) === 0,
      `meter panel=${before.meter} recording=${during.meter}; after cancel camera=${after.camera} prepared=${after.prepared}`);
  }

  // 11. The extension is reloaded (or updated) while its panel is on the page.
  if (want('11')) {
    await openPanel(); await sleep(1000);
    const before = await hosts();
    const again = await b.send('Extensions.loadUnpacked', { path: EXT });
    if (again.id !== id) throw new Error('extension id changed');
    await sleep(2500);
    const orphan = await page.locator('vidpitch-recorder iframe.panel').count();
    console.log(`   after reload: old panel still on page=${orphan > 0} (hosts before=${before})`);
    const ok = await openPanel();
    const { targetInfos: ti } = await b.send('Target.getTargets');
    console.log('   targets:', ti.filter((t) => t.url.includes(id)).map((t) => `${t.type} ${t.url.split('/').pop()}`).join(' | '), 'panel ok', ok);
    sw = await getSw().catch(() => null);
    if (!sw) { await b.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => {}); sw = ctx.serviceWorkers().find((w) => w.url().includes(id)); console.log('   sw after autoattach', !!sw); }
    console.log(`   hosts after opening again=${await hosts()}`);
    const e = ok ? await startRec({ open: false }) : 'panel did not open';
    await sleep(2500);
    const p = e ? null : await stopRec();
    const v = p ? await reachesVideo(p) : false;
    pass('11 extension reloaded with a panel on the page', ok && !e && v && (await hosts()) <= 1, e || `video=${v}`);
    await p?.close().catch(() => {});
  }

  // 12. Five quick recordings in a row (start, stop, start, stop...).
  if (want('12')) {
    const pages = []; let e = '';
    for (let i = 0; i < 5; i++) {
      e += await startRec(); if (e) break;
      await sleep(1500);
      pages.push(await stopRec());
    }
    const vids = await Promise.all(pages.map((p) => reachesVideo(p, 150000)));
    pass('12 five recordings in a row', !e && vids.length === 5 && vids.every(Boolean), e || `videos=${vids.join(',')}`);
    for (const p of pages) await p.close().catch(() => {});
  }

  // 13. Chrome stops the extension's background in the middle of a recording
  // (it does this to idle extensions after about 30 seconds).
  if (want('13')) {
    const T = (pr, ms) => Promise.race([pr, sleep(ms).then(() => 'timeout')]);
    const e = await startRec(); await sleep(2000);
    console.log('   recording, phase', await phase());
    const cdp = await ctx.newCDPSession(page);
    await T(cdp.send('ServiceWorker.enable'), 5000);
    console.log('   stop workers:', await T(cdp.send('ServiceWorker.stopAllWorkers').then(() => 'sent'), 5000));
    await sleep(1500);
    const { targetInfos: ti } = await b.send('Target.getTargets');
    const alive = ti.some((t) => t.type === 'service_worker' && t.url.includes(id));
    console.log('   background still running after stop:', alive);
    const pageP = ctx.waitForEvent('page', { predicate: (x) => x.url().includes('processing.html'), timeout: 25000 });
    await bar.locator('[data-act=stop]').click();
    const p = await pageP.catch(() => null);
    console.log('   processing page opened:', !!p);
    sw = await T(getSw(), 8000);
    const v = p ? await reachesVideo(p) : false;
    const ph = sw && sw !== 'timeout' ? await T(phase(), 3000) : 'unknown';
    pass('13 background stopped mid recording', !e && v && ph === 'idle', e || `background stopped=${!alive} video=${v} phase=${ph}`);
    await p?.close().catch(() => {});
  }

  // 14. The upload fails (server unreachable): clear message, Try again and
  // Save work, and the next recording still works.
  if (want('14')) {
    await sw.evaluate(() => chrome.storage.local.set({ serverUrl: 'http://localhost:8799' }));
    let e = await startRec(); await sleep(2500);
    const p = await stopRec();
    const failedShown = await p.locator('#failed').waitFor({ state: 'visible', timeout: 90000 }).then(() => true).catch(() => false);
    const msg = failedShown ? await p.locator('#error').textContent() : '';
    const canSave = failedShown && await p.locator('#save').isVisible();
    await p.locator('#retry').click();
    const failedAgain = await p.locator('#failed').waitFor({ state: 'visible', timeout: 90000 }).then(() => true).catch(() => false);
    await sw.evaluate(() => chrome.storage.local.set({ serverUrl: 'http://localhost:8787' }));
    e += await startRec(); await sleep(2500);
    const p2 = await stopRec();
    const v = await reachesVideo(p2);
    pass('14 failed upload, then record again', failedShown && canSave && failedAgain && !e && v, e || `failed page=${failedShown} message="${msg}" save button=${canSave} retry ends cleanly=${failedAgain} next video=${v}`);
    await p.close().catch(() => {}); await p2.close().catch(() => {});
  }

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  await browser.close(); chromeProc.kill();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('CRASHED', e.message.split('\n')[0]); require('child_process').spawnSync('pkill', ['-f', 'remote-debugging-port=9339']); process.exit(2); });
