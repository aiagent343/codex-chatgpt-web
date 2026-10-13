const test = require('node:test');
const assert = require('node:assert/strict');
const { BrowserHost, IDLE_BROWSER_URL, TEMPORARY_CHAT_URL } = require('../electron/browser-host.cjs');

function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  let url = IDLE_BROWSER_URL;
  const calls = { loads: 0, reads: 0, helpers: 0, stops: 0, clears: 0 };
  const events = [];
  const host = Object.assign(Object.create(BrowserHost.prototype), {
    manualAuthSafeMode: true, destroyed: false, turnTabs: new Map(), manualOperation: null,
    state: { authState: 'MANUAL_AUTH_REQUIRED', authenticated: false },
    snapshot() { return { ...this.state }; }, setState(patch) { Object.assign(this.state, patch); },
    activateHomeSurface() {}, removeDescriptor() {},
    logger: Object.fromEntries(['info', 'warn', 'error'].map(level => [level, (event, detail) => events.push({ level, event, detail: structuredClone(detail) })])),
    view: { webContents: {
      isDestroyed: () => false, getURL: () => url, setBackgroundThrottling() {},
      async loadURL(next) { calls.loads++; url = next; }, stop() { calls.stops++; },
      async executeJavaScript() { calls.reads++; return { composer: true, accountEntry: false, challenge: false, readyState: 'complete' }; },
      session: { async clearStorageData() { calls.clears++; } },
    } },
    async confirmManualAuthentication() {
      calls.helpers++;
      this.setState({ authState: 'AUTH_READY', authenticated: true });
      return this.snapshot();
    },
  });
  t.after(() => { host.destroyed = true; t.mock.timers.reset(); });
  return { host, calls, events, setUrl(next) { url = next; },
    failure() { const rows = events.filter(r => r.event === 'browser.saved_session_check_failed'); assert.equal(rows.length, 1); return rows[0].detail; },
  };
}
const flush = () => new Promise(setImmediate);

test('failed initialization is recorded before any navigation and never requested again', async t => {
  const f = fixture(t); f.host.initializationOperation = Promise.resolve(false);
  await f.host.refreshAuthentication(); await f.host.refreshAuthentication();
  const d = f.failure(); assert.equal(d.stage, 'initialization'); assert.equal(d.reason, 'initialization_failed');
  assert.equal(d.navigationAttempts, 0); assert.equal(d.pageReads, 0); assert.equal(d.lastPage, null);
  assert.equal(f.calls.loads, 0); assert.equal(f.calls.helpers, 0);
});

for (const stage of ['initialization', 'navigation', 'page_read']) {
  test(`a deadline identifies the pending ${stage} await and ignores late success`, async t => {
    const f = fixture(t); let release;
    const pending = () => new Promise(resolve => { release = resolve; });
    if (stage === 'initialization') f.host.initializationOperation = pending();
    if (stage === 'navigation') f.host.view.webContents.loadURL = () => { f.calls.loads++; return pending(); };
    if (stage === 'page_read') f.host.view.webContents.executeJavaScript = () => { f.calls.reads++; return pending(); };
    const operation = f.host.refreshAuthentication(); await flush();
    t.mock.timers.tick(120001); await operation;
    const d = f.failure(); assert.equal(d.stage, stage); assert.equal(d.reason, 'deadline_exceeded');
    assert.equal(d.elapsedMs, 120001); assert.equal(d.lastPage, null);
    assert.equal(f.calls.stops, stage === 'navigation' ? 1 : 0);
    release(stage === 'page_read' ? { composer: true, accountEntry: false } : true); await flush();
    await f.host.refreshAuthentication();
    assert.equal(f.calls.helpers, 0); assert.equal(f.host.state.authenticated, false);
    assert.deepEqual(f.failure(), d); assert.equal(f.calls.clears, 0);
  });
}

test('hydration timeout records the last bounded page flags, not its text or extra data', async t => {
  const f = fixture(t);
  f.host.view.webContents.executeJavaScript = async () => ({ composer: false, accountEntry: false, challenge: false, readyState: 'complete', text: 'PRIVATE_PAGE_TEXT' });
  const op = f.host.refreshAuthentication(); await flush(); t.mock.timers.tick(120001); await op;
  const d = f.failure(); assert.equal(d.stage, 'page_wait'); assert.equal(d.reason, 'deadline_exceeded');
  assert.equal(d.pageReads, 1); assert.equal(d.navigationAttempts, 1);
  assert.deepEqual(d.lastPage, { composer: false, accountEntry: false, challenge: false, readyState: 'complete' });
  assert(!JSON.stringify(d).includes('PRIVATE')); assert.equal(f.calls.helpers, 0);
});

test('failed DOM inspection is distinguishable from a completed page without a composer', async t => {
  const f = fixture(t);
  f.host.view.webContents.executeJavaScript = async () => { throw new Error('PRIVATE_DOM_ERROR'); };
  const op = f.host.refreshAuthentication(); await flush(); t.mock.timers.tick(120001); await op;
  const d = f.failure(); assert.equal(d.stage, 'page_wait'); assert.equal(d.lastPage.readyState, 'unknown');
  assert.equal(d.reason, 'deadline_exceeded'); assert(!JSON.stringify(d).includes('PRIVATE'));
});

for (const code of ['ERR_CONNECTION_RESET', 'ERR_CERT_AUTHORITY_INVALID', 'PRIVATE_UNTRUSTED_CODE']) {
  test(`navigation failure only records allowlisted code (${code}) and preserves retry policy`, async t => {
    const f = fixture(t);
    f.host.view.webContents.loadURL = async () => { f.calls.loads++; throw Object.assign(new Error('PRIVATE_URL_AND_TOKEN'), { code }); };
    const op = f.host.refreshAuthentication(); await flush();
    if (code === 'ERR_CONNECTION_RESET') { t.mock.timers.tick(2000); await flush(); }
    await op; await f.host.refreshAuthentication();
    const d = f.failure(); assert.equal(d.stage, 'navigation'); assert.equal(d.reason, 'navigation_failed');
    assert.equal(d.networkCode, code.startsWith('PRIVATE') ? null : code);
    assert.equal(d.navigationAttempts, code === 'ERR_CONNECTION_RESET' ? 2 : 1);
    assert.equal(f.calls.loads, d.navigationAttempts); assert.equal(f.calls.helpers, 0);
    assert(!JSON.stringify(d).includes('PRIVATE'));
  });
}

test('unexpected page records a fixed cause without exposing its private URL', async t => {
  const f = fixture(t); f.setUrl('https://chatgpt.com/c/PRIVATE_CONVERSATION');
  await f.host.refreshAuthentication(); const d = f.failure();
  assert.equal(d.stage, 'page_location'); assert.equal(d.reason, 'unexpected_page');
  assert(!JSON.stringify(d).includes('PRIVATE')); assert.equal(f.calls.loads, 0); assert.equal(f.calls.reads, 0);
});

test('helper failure cannot be mistaken for page readiness failure or trigger another attach', async t => {
  const f = fixture(t);
  f.host.confirmManualAuthentication = async () => { f.calls.helpers++; throw new Error('PRIVATE_HELPER_ERROR'); };
  await Promise.all([f.host.refreshAuthentication(), f.host.refreshAuthentication()]);
  await f.host.refreshAuthentication(); const d = f.failure();
  assert.equal(d.stage, 'helper_verification'); assert.equal(d.reason, 'helper_verification_failed');
  assert.equal(d.lastPage.composer, true); assert.equal(f.calls.helpers, 1);
  assert(!JSON.stringify(d).includes('PRIVATE')); assert.equal(f.host.state.authState, 'AUTH_CHECK_FAILED');
});

test('cleanup uncertainty keeps quarantine even when the failure logger is unavailable', async t => {
  const f = fixture(t), failure = new Error('PRIVATE_UNSETTLED_CLEANUP');
  f.host.confirmManualAuthentication = async () => { f.calls.helpers++; f.host.manualOperationFailure = failure; throw failure; };
  f.host.logger.warn = () => { throw new Error('logger unavailable'); };
  await assert.rejects(f.host.refreshAuthentication(), e => e === failure);
  await assert.rejects(f.host.refreshAuthentication(), e => e === failure);
  assert.equal(f.calls.helpers, 1); assert.equal(f.calls.clears, 0);
});

test('failure logging cannot change a settled failed check or cause replay', async t => {
  const f = fixture(t);
  f.host.view.webContents.loadURL = async () => { f.calls.loads++; throw new Error('PRIVATE'); };
  f.host.logger.warn = () => { throw new Error('logger unavailable'); };
  await f.host.refreshAuthentication(); await f.host.refreshAuthentication();
  assert.equal(f.host.state.authState, 'AUTH_CHECK_FAILED'); assert.equal(f.calls.loads, 1); assert.equal(f.calls.helpers, 0);
});

test('navigation-race observations are not reported as current page evidence', async t => {
  const f = fixture(t); let release, n = 0;
  f.setUrl(TEMPORARY_CHAT_URL);
  f.host.view.webContents.executeJavaScript = () => {
    n++;
    if (n === 1) return new Promise(resolve => { release = resolve; });
    return new Promise(() => {});
  };
  const op = f.host.refreshAuthentication(); await flush();
  f.host.primaryNavigationRevision = 1;
  release({ composer: true, accountEntry: false, readyState: 'complete' }); await flush();
  t.mock.timers.tick(120001); await op;
  assert.equal(f.failure().lastPage, null); assert.equal(f.failure().pageReads, 2); assert.equal(f.calls.helpers, 0);
});
