const test = require('node:test');
const assert = require('node:assert/strict');
const { BrowserHost, TEMPORARY_CHAT_URL } = require('../electron/browser-host.cjs');
const flush = () => new Promise(setImmediate);
function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  let url = TEMPORARY_CHAT_URL, page = { networkError: true, composer: false, accountEntry: false, challenge: false, readyState: 'complete' };
  const calls = { loads: 0, helpers: 0, reads: 0, clears: 0 }, events = [];
  const host = Object.assign(Object.create(BrowserHost.prototype), {
    manualAuthSafeMode: true, destroyed: false, turnTabs: new Map(), manualOperation: null, savedSessionCheckAttempted: true,
    state: { authState: 'AUTH_CHECK_FAILED', authenticated: false },
    snapshot() { return { ...this.state }; }, setState(patch) { Object.assign(this.state, patch); },
    activateHomeSurface() {}, removeDescriptor() {},
    logger: Object.fromEntries(['info', 'warn', 'error'].map(level => [level, (event, detail) => events.push({ event, detail: structuredClone(detail) })])),
    view: { webContents: {
      isDestroyed: () => false, getURL: () => url, setBackgroundThrottling() {}, stop() {},
      async loadURL(next) { calls.loads++; url = next; page = { networkError: false, composer: true }; },
      async executeJavaScript() { calls.reads++; return page; },
      session: { clearStorageData() { calls.clears++; } },
    } },
    async confirmManualAuthentication() { calls.helpers++; this.setState({ authState: 'AUTH_READY', authenticated: true }); return this.snapshot(); },
  });
  t.after(() => { host.destroyed = true; t.mock.timers.reset(); });
  return { host, calls, events, setUrl(v) { url = v; }, setPage(v) { page = v; }, retry: () => host.refreshAuthentication('Fixture', { retryFailed: true }) };
}
test('recheck recognizes actual Chromium error document behind retained ChatGPT URL', async t => {
  const f = fixture(t), op = f.retry(); await flush();
  // Advancing the existing deadline makes the unpatched implementation fail deterministically.
  t.mock.timers.tick(120001); await op;
  assert.equal(f.calls.loads, 1); assert.equal(f.calls.helpers, 1); assert.equal(f.calls.clears, 0);
  assert.equal(f.host.state.authState, 'AUTH_READY');
});
test('ordinary repeated checks never navigate an error document', async t => {
  const f = fixture(t); await f.host.refreshAuthentication(); await f.host.refreshAuthentication();
  assert.equal(f.calls.loads, 0); assert.equal(f.calls.reads, 0);
});
test('automatic check fails an existing error document promptly, not by waiting for hydration', async t => {
  const f = fixture(t); f.host.savedSessionCheckAttempted = false;
  const op = f.host.refreshAuthentication(); await flush(); t.mock.timers.tick(120001); await op;
  const d = f.events.find(x => x.event === 'browser.saved_session_check_failed').detail;
  assert.equal(d.reason, 'network_error_document'); assert.equal(d.elapsedMs, 0);
  assert.equal(f.calls.loads, 0); assert.equal(f.calls.helpers, 0);
});
for (const [name, page, state, helpers] of [
  ['saved composer or draft', { composer: true }, 'AUTH_READY', 1],
  ['visible login', { accountEntry: true, composer: true }, 'MANUAL_AUTH_REQUIRED', 0],
  ['visible human challenge', { challenge: true }, 'AUTH_CHALLENGE_REQUIRED', 0],
]) test(`recheck preserves ${name} without navigation`, async t => {
  const f = fixture(t); f.setPage(page); await f.retry();
  assert.equal(f.calls.loads, 0); assert.equal(f.calls.helpers, helpers); assert.equal(f.host.state.authState, state);
});
test('a changed navigation invalidates a late error-document read', async t => {
  const f = fixture(t); let release;
  f.host.view.webContents.executeJavaScript = () => new Promise(r => { release = r; });
  const op = f.retry(); await flush(); f.setUrl('https://chatgpt.com/c/local-fixture');
  release({ networkError: true }); await flush(); t.mock.timers.tick(120001); await op;
  assert.equal(f.calls.loads, 0); assert.equal(f.calls.helpers, 0); assert.equal(f.host.state.authState, 'AUTH_CHECK_FAILED');
});
test('a late error-document read after deadline cannot navigate', async t => {
  const f = fixture(t); let release;
  f.host.view.webContents.executeJavaScript = () => new Promise(r => { release = r; });
  const op = f.retry(); await flush(); t.mock.timers.tick(120001); await op;
  release({ networkError: true }); await flush(); assert.equal(f.calls.loads, 0); assert.equal(f.calls.helpers, 0);
});
test('recovery uses only the existing two-GET network budget and never loops on repeated recheck calls', async t => {
  const f = fixture(t); f.host.view.webContents.loadURL = async () => { f.calls.loads++; throw Object.assign(new Error('ERR_CONNECTION_CLOSED'), { code: 'ERR_CONNECTION_CLOSED' }); };
  const a = f.retry(), b = f.retry(); await flush(); t.mock.timers.tick(2000); await flush(); t.mock.timers.tick(120001); await Promise.all([a,b]);
  await f.host.refreshAuthentication(); assert.equal(f.calls.loads, 2); assert.equal(f.calls.helpers, 0); assert.equal(f.calls.clears, 0);
});
test('error document returned by recovery load cannot create another navigation budget', async t => {
  const f = fixture(t); f.host.view.webContents.loadURL = async () => { f.calls.loads++; };
  const op = f.retry(); await flush(); t.mock.timers.tick(120001); await op;
  assert.equal(f.calls.loads, 1); assert.equal(f.calls.helpers, 0);
  assert.equal(f.events.find(x => x.event === 'browser.saved_session_check_failed').detail.reason, 'network_error_document');
});
test('active work rejects recovery without inspecting or navigating its surface', async t => {
  const f = fixture(t); f.host.turnTabs.set('busy', { traceId: 'busy', status: 'running' });
  await assert.rejects(f.retry(), /running|busy/); assert.equal(f.calls.loads, 0); assert.equal(f.calls.reads, 0);
});
