'use strict';
// Offline regression using the real BrowserHost constructor and WebContentsView.
// Model verification is a spy; this is not proof of a usable real ChatGPT account.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { app, BrowserWindow, session, webContents } = require('electron');
const out = process.argv[2];
assert(out && path.isAbsolute(out) && fs.existsSync(out));
const save = (name, value) => fs.writeFileSync(path.join(out, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
const result = { startedAt: new Date().toISOString(), cases: [], errors: [], externalNetworkAllowed: false,
  scope: 'Real BrowserHost constructor, initialization, native child-view layout, device emulation and startup DOM classification; in-memory fixture responses, no real ChatGPT requests, login data or model calls.', blockedRequests: 0, localResponses: 0 };
for (const name of ['userData', 'sessionData', 'crashDumps', 'temp']) {
  const dir = path.join(out, 'data', name); fs.mkdirSync(dir, { recursive: true }); app.setPath(name, dir);
}
app.commandLine.appendSwitch('disable-background-networking');
let fixtureSession, win, host, finished = false, responseSpec;
function guard(s) {
  s.setPermissionRequestHandler((_w, _p, cb) => cb(false)); s.setPermissionCheckHandler(() => false);
  s.webRequest.onBeforeRequest((details, cb) => {
    const allowed = details.url === 'about:blank' || (s === fixtureSession && details.url === 'https://chatgpt.com/?temporary-chat=true');
    if (!allowed) result.blockedRequests++;
    cb({ cancel: !allowed });
  });
}
app.on('session-created', guard); app.on('window-all-closed', () => {});
app.on('quit', (_event, exitCode) => save('native-quit.json', { at: new Date().toISOString(), exitCode }));
async function closeFixture() {
  if (host) {
    const contents = host.view.webContents;
    const destroyed = contents.isDestroyed() ? Promise.resolve() : new Promise(resolve => contents.once('destroyed', resolve));
    host.destroy(); await destroyed; host = null;
  }
  if (win && !win.isDestroyed()) {
    const closed = new Promise(resolve => win.once('closed', resolve)); win.close(); await closed;
  }
  win = null;
}
async function finish(error) {
  if (finished) return; finished = true; clearTimeout(watchdog);
  if (error) result.errors.push(String(error.stack || error));
  try { await closeFixture(); result.remainingWindows = BrowserWindow.getAllWindows().length;
    result.remainingWebContents = webContents.getAllWebContents().length;
    assert.equal(result.remainingWindows, 0); assert.equal(result.remainingWebContents, 0);
  } catch (e) { result.errors.push(e.message); }
  result.completedAt = new Date().toISOString(); result.passed = result.cases.filter(c => c.passed).length;
  result.status = result.errors.length || result.cases.some(c => !c.passed) ? 'FAIL' : 'PASS';
  save('native-result.json', result); app.quit();
}
const watchdog = setTimeout(() => void finish(new Error('OFFLINE_VIEW_FIXTURE_45_SECOND_BOUND')), 45000);
process.on('uncaughtException', e => void finish(e)); process.on('unhandledRejection', e => void finish(e));
app.whenReady().then(async () => {
  assert.equal(process.versions.electron, '41.7.1'); result.electron = process.versions.electron;
  guard(session.defaultSession);
  fixtureSession = session.fromPartition('persist:codex-web-gpt-chatgpt'); guard(fixtureSession);
  const composer = '<form data-chatgpt-composer><div data-composer-markdown contenteditable="true" role="textbox" style="width:400px;height:60px">LOCAL FIXTURE</div></form>';
  fixtureSession.protocol.handle('https', request => {
    assert.equal(request.url, 'https://chatgpt.com/?temporary-chat=true'); result.localResponses++;
    const spec = responseSpec;
    const html = spec.signout ? composer + '<button data-testid="login-button">Log in</button>'
      : spec.challenge ? '<h1>请验证您是真人</h1>' : spec.delay ? '<main>Loading fixture</main>' : composer;
    const script = spec.delay ? 'setTimeout(()=>{document.body.innerHTML=' + JSON.stringify(composer) + '},1000)' : '';
    return new Response('<!doctype html><html><head><title>Offline view fixture</title></head><body>' + html + '<script>' + script + '</script></body></html>', {
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'" },
    });
  });
  const source = path.resolve(__dirname, '../electron/browser-host.cjs');
  result.hostSha256 = crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex');
  const { BrowserHost } = require(source);
  for (const spec of [
    { name: 'constructor-before-shell-bounds', expected: 'AUTH_READY' },
    { name: 'hidden-shell-after-bounds', bounds: true, expected: 'AUTH_READY' },
    { name: 'hidden-shell-resize-before-hydration', bounds: true, resize: true, delay: true, expected: 'AUTH_READY' },
    { name: 'inactive-browser-surface', bounds: true, inactive: true, delay: true, expected: 'AUTH_READY' },
    { name: 'anonymous-composer-not-admitted', signout: true, expected: 'MANUAL_AUTH_REQUIRED' },
    { name: 'explicit-human-verification-not-admitted', challenge: true, expected: 'AUTH_CHALLENGE_REQUIRED' },
  ]) {
    responseSpec = spec; const receipts = [], events = []; let helpers = 0;
    win = new BrowserWindow({ show: false, width: 1120, height: 720, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
    host = new BrowserHost({ window: win, descriptorPath: path.join(out, spec.name + '-descriptor.json'),
      cdpPort: 1, control: {}, helper: {}, manualAuthSafeMode: true, publishState() {},
      logger: { info(event, detail) { receipts.push({ event, detail }); }, warn(event, detail) { receipts.push({ event, detail }); }, error(event, detail) { receipts.push({ event, detail }); } },
    });
    host.confirmManualAuthentication = async function () { helpers++; this.setState({ authenticated: true, authState: 'AUTH_READY' }); return this.snapshot(); };
    const contents = host.view.webContents;
    contents.on('did-finish-load', () => events.push({ kind: 'finish', revision: host.primaryNavigationRevision, primaryRendererReady: host.primaryRendererReady }));
    if (spec.bounds) host.setBounds({ x: 280, y: 64, width: 840, height: 620 });
    if (spec.inactive) host.setSurfaceActive(false);
    const operation = host.refreshAuthentication('Offline layout fixture');
    if (spec.resize) { win.setSize(1280, 800); host.setBounds({ x: 280, y: 64, width: 1000, height: 736 }); }
    await operation;
    const beforeSecondCall = result.localResponses; await host.refreshAuthentication('Offline layout fixture');
    const metrics = await contents.executeJavaScript(`(() => {
      const e=document.querySelector('[data-composer-markdown]'),r=e?.getBoundingClientRect();
      return {width:innerWidth,height:innerHeight,visibility:document.visibilityState,
        readyState:document.readyState,editorWidth:r?.width||0,editorHeight:r?.height||0};
    })()`);
    const checks = { expectedState: host.state.authState === spec.expected,
      helperOnlyForComposer: helpers === (spec.expected === 'AUTH_READY' ? 1 : 0),
      nativeRendererReady: host.primaryRendererReady === true,
      sufficientViewport: metrics.width >= 800 && metrics.height >= 600,
      expectedEditorDimensions: spec.challenge || (metrics.editorWidth === 400 && metrics.editorHeight === 60),
      noDuplicateStartup: beforeSecondCall === result.localResponses,
      oneSettledReceipt: receipts.filter(e => e.event === 'browser.saved_session_check_settled').length === 1,
      operationReleased: host.manualOperation === null && host.startupAuthOperation === null,
      actualChildViewAttached: win.contentView.children.includes(host.view),
    };
    result.cases.push({ name: spec.name, checks, passed: Object.values(checks).every(Boolean), metrics,
      bounds: host.view.getBounds(), emulation: host.primaryDeviceEmulationViewport, events, helpers, receipts });
    await closeFixture();
  }
  assert.equal(result.localResponses, 6); await finish();
}).catch(finish);
