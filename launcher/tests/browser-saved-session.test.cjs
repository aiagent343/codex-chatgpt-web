const test = require('node:test');
const assert = require('node:assert/strict');
const { BrowserHost, IDLE_BROWSER_URL, TEMPORARY_CHAT_URL } = require('../electron/browser-host.cjs');

function fixture(t, page = { composer: true, accountEntry: false }) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const calls = { loads: 0, reads: 0, helpers: 0, clears: 0, stops: 0 };
  let url = IDLE_BROWSER_URL;
  const host = Object.assign(Object.create(BrowserHost.prototype), {
    manualAuthSafeMode: true, turnTabs: new Map(), manualOperation: null, destroyed: false,
    state: { authenticated: false, authState: 'MANUAL_AUTH_REQUIRED' },
    activateHomeSurface() {}, removeDescriptor() {},
    logger: { info() {}, warn() {}, error() {} },
    snapshot() { return this.state; }, setState(patch) { this.state = { ...this.state, ...patch }; },
    view: { webContents: {
      isDestroyed: () => false, getURL: () => url, setBackgroundThrottling() {},
      async loadURL(value) { calls.loads++; url = value; }, stop() { calls.stops++; },
      async executeJavaScript() { calls.reads++; return typeof page === 'function' ? page() : page; },
      session: { async clearStorageData() { calls.clears++; } },
    } },
    async confirmManualAuthentication() {
      calls.helpers++;
      assert.equal(this.manualOperation, null);
      this.setState({ authenticated: true, authState: 'AUTH_READY', status: 'ready' });
      return this.snapshot();
    },
  });
  t.after(() => { host.destroyed = true; t.mock.timers.reset(); });
  return { host, calls, setPage(value) { page = value; }, setUrl(value) { url = value; } };
}

test('startup reuses the saved partition after a passive page check, without user confirmation or clearing storage', async t => {
  const f = fixture(t);
  const result = await f.host.refreshAuthentication('智罗盘AI');
  assert.equal(result.authenticated, true);
  assert.equal(result.authState, 'AUTH_READY');
  assert.equal(f.calls.loads, 1); assert.equal(f.host.view.webContents.getURL(), TEMPORARY_CHAT_URL);
  assert.equal(f.calls.helpers, 1); assert.equal(f.calls.clears, 0);
  await f.host.refreshAuthentication('智罗盘AI');
  assert.equal(f.calls.loads, 1); assert.equal(f.calls.helpers, 1);
});

test('simultaneous startup checks are single flight', async t => {
  let release;
  const f = fixture(t, () => new Promise(resolve => { release = resolve; }));
  const a = f.host.refreshAuthentication(), b = f.host.refreshAuthentication();
  await new Promise(setImmediate);
  assert.equal(typeof release, 'function');
  release({ composer: true, accountEntry: false });
  await Promise.all([a, b]);
  assert.equal(f.calls.loads, 1); assert.equal(f.calls.helpers, 1);
});

for (const [name, page, state] of [
  ['signed out even with an anonymous composer', { composer: true, accountEntry: true }, 'MANUAL_AUTH_REQUIRED'],
  ['a security challenge', { composer: false, accountEntry: false, challenge: true }, 'AUTH_CHALLENGE_REQUIRED'],
]) test(`startup reports ${name} without retrying, solving or clearing it`, async t => {
  const f = fixture(t, page);
  await f.host.refreshAuthentication(); await f.host.refreshAuthentication();
  assert.equal(f.host.state.authState, state); assert.equal(f.host.state.authenticated, false);
  assert.equal(f.calls.loads, 1); assert.equal(f.calls.helpers, 0); assert.equal(f.calls.clears, 0);
});

test('cold page hydration waits before the bounded helper attach', async t => {
  const f = fixture(t, { composer: false, accountEntry: false });
  const operation = f.host.refreshAuthentication(); await new Promise(setImmediate);
  assert.equal(f.calls.helpers, 0);
  f.setPage({ composer: true, accountEntry: false });
  t.mock.timers.tick(750); await new Promise(setImmediate); await operation;
  assert.equal(f.host.state.authenticated, true); assert.equal(f.calls.helpers, 1);
});

for (const kind of ['network', 'deadline', 'revocation', 'destruction']) {
  test(`${kind} cannot turn into a saved-session success or clear cookies`, async t => {
    let release;
    const f = fixture(t, () => new Promise(resolve => { release = resolve; }));
    if (kind === 'network') f.host.view.webContents.loadURL = async () => { throw new Error('ERR_PROXY_CONNECTION_FAILED'); };
    const operation = f.host.refreshAuthentication(); await new Promise(setImmediate);
    if (kind === 'deadline') t.mock.timers.tick(120001);
    if (kind === 'revocation') f.host.state.authState = 'AUTH_CHALLENGE_REQUIRED';
    if (kind === 'destruction') f.host.destroyed = true;
    release?.({ composer: true, accountEntry: false });
    await operation;
    assert.equal(f.calls.helpers, 0); assert.equal(f.calls.clears, 0);
    assert.equal(f.host.state.authenticated, false);
    if (kind === 'network' || kind === 'deadline') assert.equal(f.host.state.authState, 'AUTH_CHECK_FAILED');
    if (kind === 'revocation') assert.equal(f.host.state.authState, 'AUTH_CHALLENGE_REQUIRED');
  });
}

test('active work is neither probed nor navigated and remains untouched', async t => {
  const f = fixture(t); f.host.turnTabs.set('active', { traceId: 'actual-turn', status: 'running' });
  await assert.rejects(f.host.refreshAuthentication(), /running|busy/);
  assert.equal(f.calls.loads, 0); assert.equal(f.calls.reads, 0); assert.equal(f.calls.helpers, 0);
});

test('a cold Electron surface with no committed URL navigates exactly once', async t => {
  const f = fixture(t); const getURL = f.host.view.webContents.getURL;
  f.host.view.webContents.getURL = () => f.calls.loads ? getURL() : '';
  await f.host.refreshAuthentication();
  assert.equal(f.host.state.authState, 'AUTH_READY');
  assert.equal(f.calls.loads, 1); assert.equal(f.calls.helpers, 1);
});

test('opening an already ready browser keeps its authentication and descriptor', async t => {
  const f = fixture(t); let shown = 0, revoked = 0;
  f.host.state = { authenticated: true, authState: 'AUTH_READY' };
  f.host.show = () => shown++; f.host.removeDescriptor = () => revoked++;
  await f.host.openManualAuthWindow();
  assert.equal(shown, 1); assert.equal(revoked, 0);
  assert.equal(f.calls.loads, 0); assert.equal(f.host.state.authenticated, true);
});

test('the real confirmation path requires the existing helper and settles its ownership', async t => {
  const f = fixture(t); let helperCalls = 0, writes = [];
  f.host.confirmManualAuthentication = BrowserHost.prototype.confirmManualAuthentication;
  f.host.postAuthAttachCount = 0;
  Object.assign(f.host.view.webContents, { getTitle: () => 'Local fixture', isLoading: () => false });
  f.host.markOwnedSurface = async () => {};
  f.host.writeDescriptor = options => writes.push(options?.allowManualAuthProbe === true);
  f.host.verifyManualAuthReadinessWithBrowserHelper = async ({ signal }) => {
    helperCalls++; assert.equal(signal.aborted, false);
    assert.equal(f.host.state.authenticated, false);
    return { url: TEMPORARY_CHAT_URL, composerReady: true, modelSelectorReady: true };
  };
  await f.host.refreshAuthentication('Fixture');
  assert.equal(helperCalls, 1); assert.deepEqual(writes, [true, false]);
  assert.equal(f.host.state.authState, 'AUTH_READY');
  assert.equal(f.host.manualOperation, null); assert.equal(f.host.authReadinessAbortController, null);
});

test('unconfirmed helper cleanup stays quarantined; another startup call cannot replay it', async t => {
  const f = fixture(t); const error = new Error('fixture cleanup unconfirmed');
  f.host.confirmManualAuthentication = async () => { f.calls.helpers++; f.host.manualOperationFailure = error; throw error; };
  await assert.rejects(f.host.refreshAuthentication(), e => e === error);
  await assert.rejects(f.host.refreshAuthentication(), e => e === error);
  assert.equal(f.calls.helpers, 1); assert.equal(f.calls.clears, 0);
});

test('a late navigation after deadline cannot attach the helper and is stopped normally', async t => {
  const f = fixture(t); let finishLoad;
  f.host.view.webContents.loadURL = () => new Promise(resolve => { f.calls.loads++; finishLoad = resolve; });
  const pending = f.host.refreshAuthentication(); await new Promise(setImmediate);
  t.mock.timers.tick(120001); await pending;
  assert.equal(f.calls.stops, 1); assert.equal(f.host.state.authState, 'AUTH_CHECK_FAILED');
  finishLoad(); await new Promise(setImmediate);
  assert.equal(f.calls.helpers, 0); assert.equal(f.host.state.authenticated, false);
});

test('startup waits for the actual constructor navigation before opening ChatGPT', async t => {
  const f = fixture(t); let finishInitialization;
  f.host.initializationOperation = new Promise(resolve => { finishInitialization = resolve; });
  const pending = f.host.refreshAuthentication(); await new Promise(setImmediate);
  assert.equal(f.calls.loads, 0); assert.equal(f.calls.helpers, 0);
  finishInitialization(true); await pending;
  assert.equal(f.calls.loads, 1); assert.equal(f.calls.helpers, 1);
  assert.equal(f.host.state.authState, 'AUTH_READY');
});

test('failed or timed-out initialization is not reported as signed out and cannot navigate late', async t => {
  const f = fixture(t); let finishInitialization;
  f.host.initializationOperation = new Promise(resolve => { finishInitialization = resolve; });
  const pending = f.host.refreshAuthentication(); await new Promise(setImmediate);
  t.mock.timers.tick(120001); await pending;
  finishInitialization(true); await new Promise(setImmediate);
  assert.equal(f.calls.loads, 0); assert.equal(f.calls.helpers, 0);
  assert.equal(f.host.state.authState, 'AUTH_CHECK_FAILED');
});

test('one transient startup navigation failure recovers without requiring login', async t => {
  const f = fixture(t), load = f.host.view.webContents.loadURL;
  f.host.view.webContents.loadURL = async url => {
    if (!f.calls.loads) { f.calls.loads++; throw Object.assign(new Error('ERR_TIMED_OUT'), { code: 'ERR_TIMED_OUT' }); }
    return load(url);
  };
  const pending = f.host.refreshAuthentication(); await new Promise(setImmediate);
  t.mock.timers.tick(2000); await new Promise(setImmediate); await pending;
  assert.equal(f.calls.loads, 2); assert.equal(f.calls.helpers, 1);
  assert.equal(f.calls.clears, 0); assert.equal(f.host.state.authState, 'AUTH_READY');
});

test('failed network retry is bounded; ordinary repeated checks do not restart it', async t => {
  const f = fixture(t);
  f.host.view.webContents.loadURL = async () => { f.calls.loads++; throw Object.assign(new Error('ERR_TIMED_OUT'), { code: 'ERR_TIMED_OUT' }); };
  const pending = f.host.refreshAuthentication(); await new Promise(setImmediate);
  t.mock.timers.tick(2000); await new Promise(setImmediate); await pending;
  await f.host.refreshAuthentication();
  assert.equal(f.calls.loads, 2); assert.equal(f.calls.helpers, 0);
  assert.equal(f.host.state.authState, 'AUTH_CHECK_FAILED');
});

test('challenge during network backoff cancels retry and helper attach', async t => {
  const f = fixture(t);
  f.host.view.webContents.loadURL = async () => { f.calls.loads++; throw Object.assign(new Error('ERR_TIMED_OUT'), { code: 'ERR_TIMED_OUT' }); };
  const pending = f.host.refreshAuthentication(); await new Promise(setImmediate);
  f.host.state.authState = 'AUTH_CHALLENGE_REQUIRED';
  t.mock.timers.tick(2000); await new Promise(setImmediate); await pending;
  assert.equal(f.calls.loads, 1); assert.equal(f.calls.helpers, 0);
  assert.equal(f.host.state.authState, 'AUTH_CHALLENGE_REQUIRED');
});

test('explicit recheck recovers an error document instead of attaching a helper to it', async t => {
  const f = fixture(t); f.setUrl('chrome-error://chromewebdata/');
  f.host.state.authState = 'AUTH_CHECK_FAILED'; f.host.savedSessionCheckAttempted = true;
  await f.host.refreshAuthentication('Fixture', { retryFailed: true });
  assert.equal(f.calls.loads, 1); assert.equal(f.calls.helpers, 1);
  assert.equal(f.host.state.authState, 'AUTH_READY');
});

test('explicit recheck does not bypass an actual sign-out or challenge', async t => {
  const f = fixture(t); f.host.savedSessionCheckAttempted = true;
  for (const state of ['MANUAL_AUTH_REQUIRED', 'AUTH_CHALLENGE_REQUIRED']) {
    f.host.state.authState = state;
    await f.host.refreshAuthentication('Fixture', { retryFailed: true });
    assert.equal(f.host.state.authState, state);
  }
  assert.equal(f.calls.loads, 0); assert.equal(f.calls.helpers, 0);
});

test('unexpected page is not evidence of sign-out', async t => {
  const f = fixture(t); f.setUrl('https://example.invalid/');
  await f.host.refreshAuthentication();
  assert.equal(f.host.state.authState, 'AUTH_CHECK_FAILED');
  assert.equal(f.calls.loads, 0); assert.equal(f.calls.helpers, 0);
});

test('helper network failure retains check-failed state, not a request to log in', async t => {
  const f = fixture(t);
  f.host.confirmManualAuthentication = BrowserHost.prototype.confirmManualAuthentication;
  Object.assign(f.host.view.webContents, { getTitle: () => 'Fixture', isLoading: () => false });
  f.host.markOwnedSurface = async () => {}; f.host.writeDescriptor = () => {};
  f.host.verifyManualAuthReadinessWithBrowserHelper = async () => { throw new Error('Unexpected page (chrome-error://chromewebdata/)'); };
  await assert.rejects(f.host.confirmManualAuthentication('Fixture'), /Unexpected page/);
  assert.equal(f.host.state.authState, 'AUTH_CHECK_FAILED');
  assert.equal(f.host.manualOperation, null); assert.equal(f.host.authReadinessAbortController, null);
});

test('certificate/security errors are not retried and expired login still requires a person', async t => {
  const f = fixture(t);
  f.host.view.webContents.loadURL = async () => { f.calls.loads++; throw Object.assign(new Error('ERR_CERT_AUTHORITY_INVALID'), { code: 'ERR_CERT_AUTHORITY_INVALID' }); };
  await f.host.refreshAuthentication();
  assert.equal(f.calls.loads, 1); assert.equal(f.calls.helpers, 0);
  assert.equal(f.host.state.authState, 'AUTH_CHECK_FAILED');
  f.host.savedSessionCheckAttempted = false; f.setUrl('https://auth.openai.com/log-in');
  await f.host.refreshAuthentication();
  assert.equal(f.host.state.authState, 'MANUAL_AUTH_REQUIRED');
});

test('Recheck UI IPC selects the saved-session page check, not a blind helper attach', async () => {
  const fs=require('node:fs'),vm=require('node:vm');
  const main=fs.readFileSync(require.resolve('../electron/main.cjs'),'utf8');
  const start=main.indexOf('handle("launcher:browser-auth-complete",');
  const code=main.slice(start, main.indexOf('handle("launcher:browser-logout",',start));
  let handler,state='AUTH_CHECK_FAILED',checks=0,confirms=0;
  vm.runInNewContext(code,{handle:(_name,fn)=>handler=fn,logger:{info(){}},PRODUCT_DISPLAY_NAME:'Fixture',send(){},
    browserHost:{snapshot:()=>({authState:state}),async refreshAuthentication(name,options){assert.equal(name,'Fixture');assert.equal(options.retryFailed,true);checks++;return {authenticated:false};},async confirmManualAuthentication(){confirms++;return {authenticated:false};}}});
  await handler();assert.equal(checks,1);assert.equal(confirms,0);
  state='MANUAL_AUTH_IN_PROGRESS';await handler();assert.equal(checks,1);assert.equal(confirms,1);
});

// Execute the actual startup wiring, not an IPC handler or a renderer button.
function runStartupAuthenticationWiring({ smoke = false, deferred = false, failure = null } = {}) {
  const fs = require('node:fs'), vm = require('node:vm');
  const main = fs.readFileSync(require.resolve('../electron/main.cjs'), 'utf8');
  const start = main.indexOf('  const launcherSmokeTest = process.argv.includes("--launcher-smoke-test");');
  const end = main.indexOf('  await loadRenderer(mainWindow);', start);
  assert.ok(start >= 0 && end > start, 'normal startup auth hook must precede renderer loading');
  const calls = [], warnings = [];
  vm.runInNewContext(main.slice(start, end), {
    Error,
    process: { argv: smoke ? ['app', '--launcher-smoke-test'] : ['app'] },
    startupPolicy: { deferred }, PRODUCT_DISPLAY_NAME: 'Startup fixture',
    browserHost: { async refreshAuthentication(name) { calls.push(name); if (failure) throw failure; } },
    logger: { warn(event, detail) { warnings.push({ event, detail }); } },
  });
  return { calls, warnings };
}

test('each ordinary launcher startup automatically checks ChatGPT before any renderer or user input', () => {
  for (let start = 0; start < 2; start++) {
    const result = runStartupAuthenticationWiring();
    assert.deepEqual(result.calls, ['Startup fixture']);
    assert.deepEqual(result.warnings, []);
  }
});

test('smoke and explicitly deferred recovery startup do not accidentally open a login check', () => {
  for (const options of [{ smoke: true }, { deferred: true }]) {
    const result = runStartupAuthenticationWiring(options);
    assert.deepEqual(result.calls, []);
  }
});

test('automatic startup check failure is observed once without requiring a renderer or replaying it', async () => {
  const result = runStartupAuthenticationWiring({ failure: new Error('fixture network unavailable') });
  await new Promise(setImmediate);
  assert.deepEqual(result.calls, ['Startup fixture']);
  assert.equal(result.warnings.length, 1);
  assert.equal(result.warnings[0].event, 'browser.session_refresh_failed');
  assert.equal(result.warnings[0].detail.message, 'fixture network unavailable');
});

for (const [name, page, outcome] of [
  ['ready', { composer: true, accountEntry: false }, 'ready'],
  ['signed out', { composer: true, accountEntry: true }, 'login_required'],
  ['challenge', { composer: false, accountEntry: false, challenge: true }, 'challenge_required'],
]) test(`automatic startup records a bounded, private ${name} result without UI inspection`, async t => {
  const f = fixture(t, page), receipts = [];
  f.host.state.message = 'PRIVATE_MESSAGE_NOT_FOR_LOGGING';
  f.host.logger.info = (event, detail) => { if (event === 'browser.saved_session_check_settled') receipts.push(detail); };
  await Promise.all([f.host.refreshAuthentication(), f.host.refreshAuthentication()]);
  await f.host.refreshAuthentication();
  assert.equal(receipts.length, 1);
  assert.deepEqual(receipts[0], { outcome, retryRequested: false, readinessConfirmed: outcome === 'ready',
    messageSubmitted: false, conversationCreated: false });
  assert(!JSON.stringify(receipts).includes('PRIVATE_MESSAGE_NOT_FOR_LOGGING'));
  assert.equal(f.calls.clears, 0);
});

test('startup network failure reports check_failed, not login_required', async t => {
  const f = fixture(t), receipts = [];
  f.host.logger.info = (event, detail) => { if (event === 'browser.saved_session_check_settled') receipts.push(detail); };
  f.host.view.webContents.loadURL = async () => { throw new Error('PRIVATE_NETWORK_DETAIL'); };
  await f.host.refreshAuthentication();
  assert.equal(receipts.length, 1); assert.equal(receipts[0].outcome, 'check_failed');
  assert.equal(receipts[0].readinessConfirmed, false);
  assert(!JSON.stringify(receipts).includes('PRIVATE_NETWORK_DETAIL'));
});

test('cleanup uncertainty and cancellation never produce a ready receipt', async t => {
  const f = fixture(t), receipts = [];
  f.host.logger.info = (event, detail) => { if (event === 'browser.saved_session_check_settled') receipts.push(detail); };
  f.host.confirmManualAuthentication = async () => {
    f.host.state = { authState: 'AUTH_READY', authenticated: true };
    f.host.manualOperationFailure = new Error('PRIVATE_CLEANUP_DETAIL');
    throw f.host.manualOperationFailure;
  };
  await assert.rejects(f.host.refreshAuthentication(), /PRIVATE_CLEANUP_DETAIL/);
  assert.equal(receipts.length, 1); assert.equal(receipts[0].outcome, 'cleanup_unconfirmed');
  assert.equal(receipts[0].readinessConfirmed, false);
  f.host.manualOperationFailure = null; f.host.savedSessionCheckAttempted = false;
  f.host.state = { authState: 'MANUAL_AUTH_REQUIRED', authenticated: false };
  f.host.checkSavedSessionPage = async () => { f.host.destroyed = true; return false; };
  await f.host.refreshAuthentication();
  assert.equal(receipts.length, 2); assert.equal(receipts[1].outcome, 'cancelled');
});

test('diagnostic sink failure cannot change automatic readiness or cause another check', async t => {
  const f = fixture(t); let emitted = 0;
  f.host.logger.info = event => { if (event === 'browser.saved_session_check_settled') { emitted++; throw new Error('log unavailable'); } };
  await f.host.refreshAuthentication(); await f.host.refreshAuthentication();
  assert.equal(emitted, 1); assert.equal(f.host.state.authState, 'AUTH_READY');
  assert.equal(f.calls.helpers, 1); assert.equal(f.calls.loads, 1);
});
