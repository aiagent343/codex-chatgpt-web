'use strict';
// Local Chromium fixture, derived from browser-primary-load-readiness-native.cjs (MIT).
// This does not authenticate ChatGPT or replace a real saved-session restart test.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { app, BrowserWindow, session, webContents } = require('electron');
const [out, phase] = process.argv.slice(2);
assert(out && path.isAbsolute(out) && ['seed', 'restart'].includes(phase));
const save = (name, value) => fs.writeFileSync(path.join(out, phase + '-' + name + '.json'), JSON.stringify(value, null, 2), { flag: 'wx' });
const result = { startedAt: new Date().toISOString(), phase, scope: 'Local DOM + synthetic persistent cookie; real production startup check; readiness helper is a spy, no ChatGPT/model requests.', cases: [], deniedRequests: 0, errors: [] };
let win, activeHost, finished = false;
for (const name of ['userData', 'sessionData', 'crashDumps', 'temp']) {
  const target = path.join(out, 'data', name); fs.mkdirSync(target, { recursive: true }); app.setPath(name, target);
}
app.commandLine.appendSwitch('disable-background-networking');
function guard(s) {
  s.setPermissionRequestHandler((_w, _p, callback) => callback(false)); s.setPermissionCheckHandler(() => false);
  s.webRequest.onBeforeRequest((details, callback) => { const allowed = details.url === 'about:blank'; if (!allowed) result.deniedRequests++; callback({ cancel: !allowed }); });
}
app.on('session-created', guard); app.on('window-all-closed', () => {});
app.on('quit', (_e, code) => save('quit', { at: new Date().toISOString(), exitCode: code }));
async function finish(error) {
  if (finished) return; finished = true; clearTimeout(watchdog);
  if (activeHost) activeHost.destroyed = true;
  if (error) result.errors.push(String(error.stack || error));
  try {
    if (win && !win.isDestroyed()) { const closed = new Promise(resolve => win.once('closed', resolve)); win.close(); await closed; }
    result.remainingWindows = BrowserWindow.getAllWindows().length; result.remainingWebContents = webContents.getAllWebContents().length;
    assert.equal(result.remainingWindows, 0); assert.equal(result.remainingWebContents, 0);
  } catch (e) { result.errors.push(e.message); }
  result.completedAt = new Date().toISOString(); result.passed = result.errors.length === 0 && result.cases.every(x => x.passed);
  save('result', result); app.quit();
}
const watchdog = setTimeout(() => void finish(new Error('LOCAL_FIXTURE_45_SECOND_BOUND')), 45000);
process.on('uncaughtException', error => void finish(error)); process.on('unhandledRejection', error => void finish(error));
app.whenReady().then(async () => {
  assert.equal(process.versions.electron, '41.7.1'); guard(session.defaultSession);
  const { BrowserHost, IDLE_BROWSER_URL, TEMPORARY_CHAT_URL } = require('../electron/browser-host.cjs');
  const partition = session.fromPartition('persist:local-saved-session-regression'); guard(partition);
  const fixtureCookie = { url: 'https://session-fixture.invalid', name: 'synthetic-local-fixture', value: 'not-authentication-data', expirationDate: Math.floor(Date.now()/1000) + 86400 };
  if (phase === 'seed') { await partition.cookies.set(fixtureCookie); await partition.cookies.flushStore(); }
  const stored = await partition.cookies.get({ url: fixtureCookie.url, name: fixtureCookie.name });
  assert.equal(stored.length, 1); assert.equal(stored[0].value, fixtureCookie.value);
  result.syntheticCookieRetained = true; // Never read a real account's cookies.
  win = new BrowserWindow({ show: false, width: 900, height: 700, webPreferences: { session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' })); win.webContents.on('will-navigate', event => event.preventDefault());
  await win.loadURL('about:blank');
  const composer = '<form data-chatgpt-composer><div data-composer-markdown contenteditable="true" role="textbox" style="width:400px;height:60px">LOCAL FIXTURE</div></form>';
  for (const spec of [
    { name: 'saved-composer', html: composer, expected: 'AUTH_READY' },
    { name: 'cold-hydration', html: '<main>Loading</main>', delay: 1000, expected: 'AUTH_READY' },
    { name: 'self-resolving-wait-page-not-a-human-prompt', title: 'Just a moment...', html: '<h1>请稍候</h1>', delay: 1000, expected: 'AUTH_READY' },
    { name: 'anonymous-composer-with-login', html: composer + '<button data-testid="login-button">Log in</button>', expected: 'MANUAL_AUTH_REQUIRED' },
    { name: 'localized-account-entry', html: composer + '<button>  登录  </button>', expected: 'MANUAL_AUTH_REQUIRED' },
    { name: 'human-challenge', html: '<h1>请验证您是真人</h1>', expected: 'AUTH_CHALLENGE_REQUIRED' },
  ]) {
    await win.webContents.executeJavaScript('document.title=' + JSON.stringify(spec.title || 'Local fixture') + ';document.body.innerHTML=' + JSON.stringify(spec.html));
    let url = IDLE_BROWSER_URL, loads = 0, reads = 0, helpers = 0;
    const host = Object.assign(Object.create(BrowserHost.prototype), {
      manualAuthSafeMode: true, turnTabs: new Map(), manualOperation: null, destroyed: false,
      state: { authenticated: false, authState: 'MANUAL_AUTH_REQUIRED' },
      logger: { info() {}, warn() {}, error() {} }, activateHomeSurface() {}, removeDescriptor() {},
      setState(patch) { Object.assign(this.state, patch); }, snapshot() { return { ...this.state }; },
      view: { webContents: { isDestroyed: () => win.webContents.isDestroyed(), getURL: () => url,
        setBackgroundThrottling: value => win.webContents.setBackgroundThrottling(value),
        loadURL: async value => { loads++; url = value; },
        executeJavaScript: (...args) => { reads++; return win.webContents.executeJavaScript(...args); },
      } },
      async confirmManualAuthentication() { helpers++; this.setState({ authenticated: true, authState: 'AUTH_READY' }); return this.snapshot(); },
    });
    activeHost = host;
    if (spec.delay) await win.webContents.executeJavaScript('globalThis.fixtureTimer=setTimeout(()=>{document.body.innerHTML=' + JSON.stringify(composer) + '},' + spec.delay + ');void 0');
    await host.refreshAuthentication('Local fixture'); await host.refreshAuthentication('Local fixture');
    const checks = { expectedState: host.state.authState === spec.expected, expectedHelper: helpers === (spec.expected === 'AUTH_READY' ? 1 : 0), exactlyOneNavigation: loads === 1, temporaryUrl: url === TEMPORARY_CHAT_URL };
    result.cases.push({ name: spec.name, checks, passed: Object.values(checks).every(Boolean), reads, helpers, loads });
    host.destroyed = true; activeHost = null;
    await win.webContents.executeJavaScript('clearTimeout(globalThis.fixtureTimer);document.body.innerHTML="";');
  }
  assert.equal(result.deniedRequests, 0); await partition.cookies.flushStore(); await finish();
}).catch(finish);
