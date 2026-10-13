const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { BrowserHost, TEMPORARY_CHAT_URL } = require('../electron/browser-host.cjs');
const settle = () => new Promise(setImmediate);

function fixture(t, reason = 'deadline_exceeded') {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  let release, page = { composer: false, accountEntry: false, challenge: false };
  const gate = new Promise(resolve => { release = resolve; });
  const calls = { reads: 0, helpers: 0, loads: 0 }, events = [];
  const contents = new EventEmitter();
  Object.assign(contents, {
    isDestroyed: () => false, getURL: () => TEMPORARY_CHAT_URL,
    setWindowOpenHandler() {}, setBackgroundThrottling() {},
    loadURL: async () => { calls.loads++; },
    executeJavaScript: async () => { calls.reads++; return page; },
  });
  const host = Object.assign(Object.create(BrowserHost.prototype), {
    manualAuthSafeMode: true, destroyed: false, view: { webContents: contents },
    turnTabs: new Map(), primaryNavigationRevision: 1, authView: null,
    state: { authState: 'MANUAL_AUTH_REQUIRED', authenticated: false },
    logger: { info: (event, detail) => events.push({ event, detail }), warn() {}, error() {} },
    snapshot() { return { ...this.state }; }, setState(patch) { Object.assign(this.state, patch); },
    syncViewVisibility() {}, writeDescriptor() {}, removeDescriptor() {},
    async checkSavedSessionPage(diagnostic) {
      this.setState({ authState: 'AUTH_READINESS_CHECK' });
      diagnostic.stage = 'page_wait'; diagnostic.reason = reason;
      await gate;
      if (reason === 'ready') return true;
      if (reason === 'signed-out') { this.setState({ authState: 'MANUAL_AUTH_REQUIRED' }); return false; }
      if (reason === 'challenge') { this.enterAuthChallengeRequired({}, 'fixture'); return false; }
      throw new Error('controlled page check failure');
    },
    async confirmManualAuthentication(_name, { isCurrent } = {}) {
      calls.helpers++;
      assert(!isCurrent || isCurrent());
      if (reason === 'helper_failure') throw new Error('controlled helper failure');
      this.setState({ authState: 'AUTH_READY', authenticated: true });
      return this.snapshot();
    },
  });
  if (reason === 'helper_failure') host.checkSavedSessionPage = async function (diagnostic) {
    this.setState({ authState: 'AUTH_READINESS_CHECK' }); await gate; return true;
  };
  host.bindWebContents();
  t.after(() => { host.destroyed = true; t.mock.timers.reset(); });
  return { host, contents, calls, events, release, setPage: value => { page = value; } };
}

test('load observed during startup is handed off once after a clean page-wait deadline', async t => {
  const f = fixture(t), operation = f.host.refreshAuthentication(); await settle();
  f.contents.emit('did-finish-load'); f.contents.emit('did-finish-load'); await settle();
  assert.equal(f.calls.reads, 0); assert.equal(f.calls.helpers, 0);
  f.release(); await operation; await settle();
  assert(f.host.authReturnObservation, 'retain actual load notification instead of losing it at the startup lock');
  assert.equal(f.calls.reads, 1); assert.equal(f.calls.helpers, 0);
  f.setPage({ composer: true, accountEntry: false, challenge: false });
  t.mock.timers.tick(750); await settle();
  assert.equal(f.host.state.authState, 'AUTH_READY'); assert.equal(f.calls.helpers, 1);
  assert.equal(f.events.filter(e => e.event === 'browser.startup_load_handoff').length, 1);
  await f.host.observeAuthenticationReturnAfterLoad(f.contents);
  assert.equal(f.calls.helpers, 1); assert.equal(f.calls.loads, 0);
});

for (const boundary of ['no-load', 'stale-navigation', 'active-turn', 'cleanup-unconfirmed', 'destroyed', 'auth-view']) {
  test('deferred load respects ' + boundary, async t => {
    const f = fixture(t), operation = f.host.refreshAuthentication(); await settle();
    if (boundary !== 'no-load') f.contents.emit('did-finish-load');
    if (boundary === 'stale-navigation') f.contents.emit('did-start-navigation', {}, TEMPORARY_CHAT_URL, false, true);
    if (boundary === 'active-turn') f.host.turnTabs.set('active', { traceId: 'active', status: 'running' });
    if (boundary === 'cleanup-unconfirmed') f.host.manualOperationFailure = new Error('unknown cleanup');
    if (boundary === 'destroyed') f.host.destroyed = true;
    if (boundary === 'auth-view') f.host.authView = {};
    f.setPage({ composer: true, accountEntry: false }); f.release();
    if (boundary === 'cleanup-unconfirmed') await assert.rejects(operation, /unknown cleanup/); else await operation;
    await settle(); assert.equal(f.calls.reads, 0); assert.equal(f.calls.helpers, 0);
    assert.equal(f.host.pendingStartupAuthLoad == null, true);
  });
}

for (const reason of ['ready', 'signed-out', 'challenge', 'navigation_failed', 'helper_failure']) {
  test('does not replay settled startup outcome ' + reason, async t => {
    const f = fixture(t, reason), operation = f.host.refreshAuthentication(); await settle();
    f.contents.emit('did-finish-load'); f.setPage({ composer: true, accountEntry: false });
    f.release(); await operation; await settle();
    assert.equal(f.calls.reads, 0); assert.equal(f.calls.helpers, ['ready', 'helper_failure'].includes(reason) ? 1 : 0);
    assert.equal(f.host.pendingStartupAuthLoad == null, true);
  });
}

test('empty deferred observation is bounded; duplicate events do not begin another observation', async t => {
  const f = fixture(t), operation = f.host.refreshAuthentication(); await settle();
  f.contents.emit('did-finish-load'); f.release(); await operation; await settle();
  assert(f.host.authReturnObservation);
  t.mock.timers.tick(120001); await f.host.authReturnObservation.promise;
  const reads = f.calls.reads; f.contents.emit('did-finish-load'); await settle();
  assert.equal(f.calls.reads, reads); assert.equal(f.calls.helpers, 0); assert.equal(f.calls.loads, 0);
});
