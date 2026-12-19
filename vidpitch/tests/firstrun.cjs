// First run, like a fresh install: the welcome page opens, you paste the key,
// allow the camera and microphone, and the recorder window opens.
// Run like tests/e2e.cjs (local Worker on :8787 with API_TOKEN=testtoken).
const { chromium } = require('playwright'); const { spawn, spawnSync } = require('child_process'); const path = require('path');
const EXT = path.resolve(__dirname, '../extension'); const S = process.argv[2] || require('os').tmpdir();
const PORT = 9351; const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const args = ['--no-sandbox', `--remote-debugging-port=${PORT}`, `--user-data-dir=${path.join(S, 'prof-first-' + Date.now())}`,
    '--enable-unsafe-extension-debugging', '--use-fake-device-for-media-stream', '--no-first-run', 'about:blank'];
  if (!process.env.HEADED) args.unshift('--headless=new');
  const proc = spawn('/opt/pw-browsers/chromium-1243/chrome-linux64/chrome', args, { stdio: 'ignore' });
  await sleep(4000);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`); const ctx = browser.contexts()[0];
  const b = await browser.newBrowserCDPSession();
  const welcomeP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('welcome.html'), timeout: 15000 });
  const { id } = await b.send('Extensions.loadUnpacked', { path: EXT });
  const w = await welcomeP; const out = [];
  out.push(['welcome opens on install', true]);
  await w.locator('#server-url').fill('http://localhost:8787');
  await w.locator('#api-token').fill('testtoken');
  await w.locator('#connect-btn').click();
  const connected = await w.locator('#allow-btn').waitFor({ state: 'visible', timeout: 10000 }).then(() => true).catch(() => false);
  out.push(['connect with the key', connected]);
  // Clicking Allow in Chrome's prompt.
  await b.send('Browser.grantPermissions', { origin: `chrome-extension://${id}`, permissions: ['videoCapture', 'audioCapture'] });
  await w.locator('#allow-btn').click();
  const openBtn = await w.locator('#back-btn').waitFor({ state: 'visible', timeout: 10000 }).then(() => true).catch(() => false);
  out.push(['allow camera and microphone', openBtn]);
  const recP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('recorder.html'), timeout: 10000 });
  await w.locator('#back-btn').click();
  const r = await recP.catch(() => null);
  const ready = r ? await r.locator('[data-view="ready"]').waitFor({ state: 'visible', timeout: 15000 }).then(() => true).catch(() => false) : false;
  await sleep(1500);
  out.push(['recorder window opens, ready to record', ready]);
  out.push(['welcome page closed itself', w.isClosed()]);
  const cam = r ? await r.evaluate(() => document.querySelector('#cam-preview').dataset.on) : '';
  out.push(['camera preview on without asking again', cam === 'true']);
  for (const [n, ok] of out) console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}`);
  const bad = out.filter((x) => !x[1]).length; console.log(`\n${out.length - bad}/${out.length} passed`);
  await browser.close().catch(() => {}); proc.kill(); spawnSync('pkill', ['-f', `remote-debugging-port=${PORT}`]);
  process.exitCode = bad ? 1 : 0;
})().catch((e) => { console.error('CRASHED', e.message.split('\n')[0]); spawnSync('pkill', ['-f', `remote-debugging-port=${PORT}`]); process.exit(2); });
