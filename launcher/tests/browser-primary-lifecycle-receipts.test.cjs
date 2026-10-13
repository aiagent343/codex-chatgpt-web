const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { BrowserHost } = require('../electron/browser-host.cjs');
const temporary = 'https://chatgpt.com/?temporary-chat=true&PRIVATE_QUERY=secret';
function fixture(t, { composer = false } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const logs = [], contents = new EventEmitter(); let reloads = 0;
  Object.assign(contents, {
    getURL: () => temporary, isDestroyed: () => false, setWindowOpenHandler() {},
    executeJavaScript: async () => ({ composer, accountEntry: false, readyState: 'complete' }),
    reloadIgnoringCache() { reloads++; }, stop() {},
  });
  const host = Object.assign(Object.create(BrowserHost.prototype), {
    view: { webContents: contents }, turnTabs: new Map(), manualOperation: null, authView: null,
    manualAuthSafeMode: true, destroyed: false, primaryNavigationRevision: 0,
    state: { authenticated: true, authState: 'AUTH_READY' },
    logger: { info(event, data) { logs.push({ event, data }); }, error() {}, warn() {} },
    syncViewVisibility() {}, applyViewportCss: async () => {}, markOwnedSurface: async () => {},
    setState(patch) { Object.assign(this.state, patch); }, snapshot() { return { ...this.state }; },
  });
  host.bindWebContents();
  t.after(() => { host.destroyed = true; t.mock.timers.reset(); });
  const start = () => contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }, temporary, false, true);
  const settle = () => new Promise(setImmediate);
  return { host, contents, logs, start, settle, reloads: () => reloads };
}
function receiptLogs(f) { return f.logs.filter(l => l.event.startsWith('browser.primary_')); }
function assertRedacted(logs) {
  for (const log of logs) {
    assert(log.data && Object.values(log.data).every(value => typeof value === 'number' || typeof value === 'boolean'));
    assert(!JSON.stringify(log).includes('PRIVATE'));
    assert(!JSON.stringify(log).includes('secret'));
  }
}
test('refresh has once-only dispatch, native-start and settlement receipts without claiming hydration', async t => {
  const f = fixture(t); const pending = f.host.navigate('reload');
  assert.equal(f.reloads(), 1);
  assert.throws(() => f.host.navigate('reload'), /locked/);
  f.start(); f.start(); f.contents.emit('did-stop-loading'); await pending;
  const logs = receiptLogs(f);
  assert.deepEqual(logs.map(l => l.event), ['browser.primary_refresh_requested', 'browser.primary_refresh_navigation_started', 'browser.primary_refresh_settled']);
  assert.equal(logs[0].data.revision, 0);
  assert.equal(logs[1].data.revision, 1);
  assert.equal(logs[2].data.navigationStarted, true);
  assert.equal(logs[2].data.succeeded, true);
  assert.equal(logs[2].data.authenticated, false);
  assertRedacted(logs);
});
test('synchronous refresh failure is retained as a redacted failure, never a successful dispatch', async t => {
  const f = fixture(t); f.contents.reloadIgnoringCache = () => { throw new Error('PRIVATE_RESPONSE secret'); };
  await assert.rejects(f.host.navigate('reload'), /PRIVATE_RESPONSE/);
  const logs = receiptLogs(f);
  assert.deepEqual(logs.map(l => l.event), ['browser.primary_refresh_requested', 'browser.primary_refresh_settled']);
  assert.equal(logs[1].data.succeeded, false); assert.equal(logs[1].data.navigationStarted, false);
  assert.equal(f.host.manualOperation, null); assertRedacted(logs);
});
test('readiness receipts distinguish ready completion from load completion', async t => {
  const f = fixture(t, { composer: true }); f.start(); f.contents.emit('did-finish-load');
  await f.host.primaryAuthenticationObservation.promise;
  const logs = receiptLogs(f);
  assert.deepEqual(logs.map(l => l.event), ['browser.primary_readiness_started', 'browser.primary_readiness_settled']);
  assert.equal(logs[1].data.current, true); assert.equal(logs[1].data.authenticated, true);
  assert.equal(logs[1].data.failed, false); assert.equal(logs[1].data.timedOut, false); assertRedacted(logs);
});
test('superseded and timed-out readiness receipts cannot claim readiness', async t => {
  const f = fixture(t); f.start(); f.contents.emit('did-finish-load');
  const old = f.host.primaryAuthenticationObservation; await f.settle(); f.start();
  t.mock.timers.tick(750); await old.promise;
  let last = receiptLogs(f).at(-1);
  assert.equal(last.event, 'browser.primary_readiness_settled');
  assert.equal(last.data.current, false); assert.equal(last.data.authenticated, false);
  f.contents.emit('did-finish-load'); const current = f.host.primaryAuthenticationObservation; await f.settle();
  t.mock.timers.tick(120001); await current.promise;
  last = receiptLogs(f).at(-1);
  assert.equal(last.data.current, false); assert.equal(last.data.timedOut, true); assert.equal(last.data.authenticated, false);
  assertRedacted(receiptLogs(f));
});
test('manual authentication gate starts no readiness observation or receipt', async t => {
  const f = fixture(t); f.host.state.authState = 'MANUAL_AUTH_REQUIRED';
  f.start(); f.contents.emit('did-finish-load'); await f.settle();
  assert.equal(receiptLogs(f).length, 0); assert.equal(f.host.primaryAuthenticationObservation, undefined);
});

test('diagnostic sink failure cannot change reload settlement or readiness', async t => {
  const f = fixture(t, { composer: true });
  const original = f.host.logger.info;
  f.host.logger.info = (event, data) => {
    if (event.startsWith('browser.primary_')) throw new Error('diagnostic sink unavailable');
    original(event, data);
  };
  const pending = f.host.navigate('reload'); f.start(); f.contents.emit('did-finish-load');
  await pending; await f.host.primaryAuthenticationObservation?.promise;
  assert.equal(f.host.manualOperation, null); assert.equal(f.host.state.authenticated, true);
  assert.equal(f.host.primaryAuthenticationObservation, null);
});
