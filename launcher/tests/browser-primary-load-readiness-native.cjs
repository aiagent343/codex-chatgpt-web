'use strict';
// Derived from this repository's browser-session-inspection-readiness-native.cjs (MIT).
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const crypto = require('node:crypto'), { EventEmitter } = require('node:events');
const { app, BrowserWindow, session, webContents } = require('electron');
const out = process.argv[2];
assert(out && path.isAbsolute(out));
const save = (n, v) => fs.writeFileSync(path.join(out, n), JSON.stringify(v, null, 2) + '\n', { flag: 'wx' });
const result = { startedAt: new Date().toISOString(), scope: 'Actual Chromium DOM and production load handler/probe; local about:blank fixtures and virtual URL, no ChatGPT, model or Provider requests.', cases: [], errors: [], networkRequests: 0 };
let win, finished = false, activeHost;
for (const n of ['userData', 'sessionData', 'crashDumps', 'temp']) {
  const p = path.join(out, 'data', n); fs.mkdirSync(p, { recursive: true }); app.setPath(n, p);
}
app.commandLine.appendSwitch('disable-background-networking');
function guard(s) {
  s.setPermissionRequestHandler((_w, _p, cb) => cb(false)); s.setPermissionCheckHandler(() => false);
  s.webRequest.onBeforeRequest((d, cb) => { const allowed = d.url === 'about:blank'; if (!allowed) result.networkRequests++; cb({ cancel: !allowed }); });
}
app.on('session-created', guard); app.on('window-all-closed', () => {});
app.on('quit', (_e, code) => save('native-quit.json', { at: new Date().toISOString(), exitCode: code }));
async function finish(error) {
  if (finished) return; finished = true; clearTimeout(watchdog);
  if (activeHost) activeHost.destroyed = true;
  if (error) result.errors.push(String(error.stack || error));
  try {
    if (win && !win.isDestroyed()) { const closed = new Promise(r => win.once('closed', r)); win.close(); await closed; }
    result.remainingWindows = BrowserWindow.getAllWindows().length;
    result.remainingWebContents = webContents.getAllWebContents().length;
    assert.equal(result.remainingWindows, 0); assert.equal(result.remainingWebContents, 0);
  } catch (e) { result.errors.push(e.message); }
  result.completedAt = new Date().toISOString(); result.passed = result.cases.filter(c => c.passed).length;
  result.status = result.errors.length || result.cases.some(c => !c.passed) ? 'FAIL' : 'PASS';
  save('native-result.json', result); app.quit();
}
const watchdog = setTimeout(() => void finish(new Error('LOCAL_FIXTURE_55_SECOND_BOUND')), 55_000);
process.on('uncaughtException', e => void finish(e)); process.on('unhandledRejection', e => void finish(e));
app.whenReady().then(async () => {
  assert.equal(process.versions.electron, '41.7.1'); guard(session.defaultSession);
  const hostFile = path.resolve(__dirname, '../electron/browser-host.cjs');
  result.hostSha256 = crypto.createHash('sha256').update(fs.readFileSync(hostFile)).digest('hex');
  const { BrowserHost } = require(hostFile);
  win = new BrowserWindow({ show: false, width: 900, height: 700, webPreferences: { partition: 'local-primary-hydration-regression', sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' })); win.webContents.on('will-navigate', e => e.preventDefault());
  await win.loadURL('about:blank');
  const composer = '<form data-chatgpt-composer><div data-composer-markdown contenteditable="true" role="textbox" style="width:400px;height:60px">LOCAL FIXTURE</div></form>';
  for (const spec of [
    { name: 'late-hydration-after-one-load-event', delay: 1_000, ready: true },
    { name: 'hydration-after-thirty-seconds', delay: 30_000, ready: true },
    { name: 'visible-signout-revokes-authority', signedOut: true, ready: false },
    { name: 'manual-confirmation-never-automatic', unconfirmed: true, ready: false },
    { name: 'manual-revocation-during-hydration', delay: 1_000, revoke: true, ready: false },
  ]) {
    await win.webContents.executeJavaScript('document.body.innerHTML=' + JSON.stringify(spec.signedOut ? '<button data-testid="login-button">Log in</button>' : '<main>Loading fixture</main>'));
    const contents = new EventEmitter(); let reads = 0, mutations = 0, revocations = 0, loadEvents = 0;
    Object.assign(contents, {
      getURL: () => 'https://chatgpt.com/?temporary-chat=true', isDestroyed: () => win.webContents.isDestroyed(),
      setWindowOpenHandler() {},
      loadURL: async () => { mutations++; throw new Error('PASSIVE_NAVIGATION_FORBIDDEN'); },
      executeJavaScript: (...args) => { reads++; return win.webContents.executeJavaScript(...args); },
    });
    const host = Object.assign(Object.create(BrowserHost.prototype), {
      view: { webContents: contents }, surfaceId: 'local-primary-readiness-fixture', destroyed: false,
      manualAuthSafeMode: true, turnTabs: new Map(), manualOperation: null, authView: null,
      state: { authState: spec.unconfirmed ? 'MANUAL_AUTH_REQUIRED' : 'AUTH_READY', authenticated: !spec.unconfirmed },
      logger: { info() {}, error() {}, warn() {} }, syncViewVisibility() {}, applyViewportCss: async () => {},
      setState(patch) { Object.assign(this.state, patch); }, snapshot() { return { ...this.state }; },
      removeDescriptor() { revocations++; }, closeAuthView() { mutations++; },
    });
    activeHost = host; host.bindWebContents();
    if (spec.delay) await win.webContents.executeJavaScript('globalThis.fixtureTimer=setTimeout(()=>{document.body.innerHTML=' + JSON.stringify(composer) + '},' + spec.delay + ');void 0');
    const started = Date.now(); contents.emit('did-finish-load'); loadEvents++;
    const revoke = spec.revoke ? setTimeout(() => { host.state.authState = 'AUTH_CHALLENGE_REQUIRED'; }, 100) : null;
    await host.primaryAuthenticationObservation?.promise; clearTimeout(revoke);
    const elapsedMs = Date.now() - started;
    const checks = {
      expectedReadiness: host.state.authenticated === spec.ready,
      onlyOneLoadEvent: loadEvents === 1,
      noNavigationOrPopupMutation: mutations === 0,
      delayedReads: !spec.ready || reads >= 3,
      delayActuallyElapsed: !spec.ready || elapsedMs >= spec.delay,
      noUnconfirmedRead: !spec.unconfirmed || reads === 0,
      signoutRevokes: !spec.signedOut || (revocations === 1 && host.state.authState === 'MANUAL_AUTH_REQUIRED'),
      revokedNotRestored: !spec.revoke || host.state.authState === 'AUTH_CHALLENGE_REQUIRED',
    };
    result.cases.push({ name: spec.name, passed: Object.values(checks).every(Boolean), checks, elapsedMs, reads, revocations, state: host.state });
    host.destroyed = true; activeHost = null;
    await win.webContents.executeJavaScript("clearTimeout(globalThis.fixtureTimer);document.body.innerHTML='';");
  }
  assert.equal(result.networkRequests, 0); await finish();
}).catch(finish);
