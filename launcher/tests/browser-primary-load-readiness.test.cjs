const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { BrowserHost } = require('../electron/browser-host.cjs');

const empty = { composer: false, accountEntry: false, readyState: 'complete' };
const ready = { ...empty, composer: true };
const signedOut = { ...ready, accountEntry: true };
const settle = async () => { await new Promise(setImmediate); };
function fixture(t, result = empty) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const calls = { probes: 0, marks: 0, revocations: 0, effects: [] };
  const contents = new EventEmitter();
  Object.assign(contents, {
    isDestroyed: () => false,
    getURL: () => 'https://chatgpt.com/?temporary-chat=true',
    setWindowOpenHandler() {},
    loadURL: async () => calls.effects.push('navigate'),
    executeJavaScript: async () => { calls.probes++; return typeof result === 'function' ? result() : result; },
  });
  const host = Object.assign(Object.create(BrowserHost.prototype), {
    view: { webContents: contents }, turnTabs: new Map(), manualOperation: null, authView: null,
    manualAuthSafeMode: true, destroyed: false,
    state: { authenticated: true, authState: 'AUTH_READY', status: 'ready' },
    turnAdmissionReadyAt: 123,
    logger: { info() {}, warn() {}, error() {} },
    syncViewVisibility() {}, applyViewportCss: async () => {},
    markOwnedSurface: async () => { calls.marks++; },
    removeDescriptor() { calls.revocations++; },
    closeAuthView() { calls.effects.push('close'); this.authView = null; },
    setState(patch) { this.state = { ...this.state, ...patch }; }, snapshot() { return this.state; },
  });
  host.bindWebContents();
  const load = async () => { contents.emit('did-finish-load'); await settle(); };
  const advance = async ms => { t.mock.timers.tick(ms); await settle(); };
  t.after(() => { host.destroyed = true; t.mock.timers.reset(); });
  return { host, contents, calls, load, advance, setResult: value => { result = value; } };
}

test('primary load follows late composer hydration without a second navigation or auth confirmation', async t => {
  const f = fixture(t);
  await f.load();
  assert.equal(f.host.state.authenticated, false);
  assert.equal(f.host.state.authState, 'AUTH_READY');
  // The real observation was still hydrating 25 seconds after reload.
  await f.advance(30_000);
  f.setResult(ready);
  await f.advance(1_000);
  assert.equal(f.host.state.authenticated, true);
  assert.equal(f.host.state.status, 'ready');
  assert.equal(f.calls.revocations, 0);
  assert.deepEqual(f.calls.effects, []);
});

test('duplicate finish notifications share the one primary load observation', async t => {
  const f = fixture(t);
  await f.load(); await f.load();
  assert.equal(f.calls.probes, 1);
  assert.equal(f.calls.marks, 1);
  f.setResult(ready); await f.advance(1_000);
  assert.equal(f.host.state.authenticated, true);
});

test('unconfirmed authentication observes a ready home and uses the owned helper without a completion click', async t => {
  const f = fixture(t, ready);
  f.host.state = { authenticated: false, authState: 'MANUAL_AUTH_REQUIRED' };
  let confirmations = 0;
  f.host.confirmManualAuthentication = async () => { confirmations++; return f.host.snapshot(); };
  await f.load(); await f.advance(120_000);
  assert.equal(f.calls.probes, 1);
  assert.equal(f.calls.marks, 0);
  assert.equal(confirmations, 1);
  assert.deepEqual(f.calls.effects, []);
});

test('visible sign-out revokes admission and stops passive observation', async t => {
  const f = fixture(t, signedOut);
  await f.load(); await f.advance(1_000);
  assert.equal(f.host.state.authState, 'MANUAL_AUTH_REQUIRED');
  assert.equal(f.host.state.authenticated, false);
  assert.equal(f.calls.revocations, 1);
  assert.equal(f.calls.probes, 1);
  assert.equal(f.host.turnAdmissionReadyAt, 0);
});

test('passive hydration observation never closes or follows a ready authentication popup', async t => {
  const f = fixture(t);
  f.host.authView = { webContents: { isDestroyed: () => false, executeJavaScript: async () => ready } };
  await f.load();
  assert.deepEqual(f.calls.effects, []);
  f.setResult(ready); await f.advance(1_000);
  assert.equal(f.host.state.authenticated, true);
  assert.deepEqual(f.calls.effects, []);
});

for (const invalidation of ['navigation', 'replacement', 'destroy', 'revocation', 'deadline', 'load-failure', 'renderer-gone']) {
  test(`late primary DOM result cannot publish readiness after ${invalidation}`, async t => {
    let resolve;
    const f = fixture(t, () => new Promise(r => { resolve = r; }));
    await f.load();
    assert.equal(typeof resolve, 'function');
    f.host.state = { ...f.host.state, authenticated: false, status: 'loading' };
    if (invalidation === 'navigation') f.contents.emit('did-start-navigation', {}, f.contents.getURL(), false, true);
    if (invalidation === 'replacement') f.host.view = { webContents: { isDestroyed: () => false } };
    if (invalidation === 'destroy') f.host.destroyed = true;
    if (invalidation === 'revocation') f.host.state.authState = 'AUTH_CHALLENGE_REQUIRED';
    if (invalidation === 'deadline') await f.advance(120_001);
    if (invalidation === 'load-failure') f.contents.emit('did-fail-load', {}, -2, 'local failure', f.contents.getURL(), true);
    if (invalidation === 'renderer-gone') f.contents.emit('render-process-gone', {}, { reason: 'local fixture', exitCode: 1 });
    resolve(ready); await settle();
    assert.equal(f.host.state.authenticated, false);
    assert.deepEqual(f.calls.effects, []);
    await f.advance(1_000);
    assert.equal(f.calls.probes, 1);
  });
}

test('an empty hydrated page exhausts its bound without login, retry, or unbounded timers', async t => {
  const f = fixture(t);
  await f.load();
  await f.advance(120_001);
  const count = f.calls.probes;
  await f.advance(120_000);
  assert.equal(f.calls.probes, count);
  assert.equal(f.host.state.authenticated, false);
  assert.equal(f.host.state.authState, 'AUTH_READY');
  assert.equal(f.calls.revocations, 0);
  assert.deepEqual(f.calls.effects, []);
});

test('main-frame navigation invalidates cached page readiness but not manual authentication authority', async t => {
  const f = fixture(t);
  f.contents.emit('did-start-navigation', {}, f.contents.getURL(), false, true);
  assert.equal(f.host.state.authenticated, false);
  assert.equal(f.host.turnAdmissionReadyAt, 0);
  assert.equal(f.host.state.authState, 'AUTH_READY');
  assert.equal(f.calls.revocations, 0);
});

test('normal 750ms polling exhausts after at most 160 primary reads', async t => {
  const f = fixture(t);
  await f.load();
  for (let i = 0; i < 161; i++) await f.advance(750);
  assert.equal(f.calls.probes, 160);
  assert.equal(f.host.primaryAuthenticationObservation, null);
  assert.equal(f.host.state.authenticated, false);
});
