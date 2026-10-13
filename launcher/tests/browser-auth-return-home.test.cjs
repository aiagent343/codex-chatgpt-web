const test = require('node:test');
const assert = require('node:assert/strict');
const { BrowserHost, TEMPORARY_CHAT_URL } = require('../electron/browser-host.cjs');

function fixture(t, url = 'https://chatgpt.com/', page = { composer: true, accountEntry: false }) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const calls = { loads: 0, reads: 0, helpers: 0, marks: 0, writes: [], clears: 0 };
  const host = Object.assign(Object.create(BrowserHost.prototype), {
    manualAuthSafeMode: true, savedSessionCheckAttempted: true, destroyed: false,
    turnTabs: new Map(), manualOperation: null, postAuthAttachCount: 0,
    state: { authenticated: false, authState: 'AUTH_CHECK_FAILED' },
    logger: { info() {}, warn() {}, error() {} },
    snapshot() { return { ...this.state }; }, setState(patch) { Object.assign(this.state, patch); },
    activateHomeSurface() {}, removeDescriptor() {}, writeDescriptor(options) { calls.writes.push(options?.allowManualAuthProbe === true); },
    async markOwnedSurface() { calls.marks++; },
    view: { webContents: {
      isDestroyed: () => false, getURL: () => url, getTitle: () => 'Fixture', isLoading: () => false,
      setBackgroundThrottling() {}, stop() {},
      async loadURL(next) { calls.loads++; url = next; },
      async executeJavaScript() { calls.reads++; return page; },
      session: { async clearStorageData() { calls.clears++; } },
    } },
    async verifyManualAuthReadinessWithBrowserHelper({ signal }) {
      calls.helpers++; assert.equal(signal.aborted, false);
      assert.equal(this.state.authenticated, false);
      return { url, composerReady: true, modelSelectorReady: true };
    },
  });
  t.after(() => { host.destroyed = true; t.mock.timers.reset(); });
  return { host, calls, setUrl(next) { url = next; } };
}

test('login returning to the exact ChatGPT home can be rechecked by the existing owned helper without navigation', async t => {
  const f = fixture(t);
  await f.host.refreshAuthentication('Fixture', { retryFailed: true });
  assert.equal(f.host.state.authState, 'AUTH_READY');
  assert.equal(f.calls.helpers, 1); assert.equal(f.calls.reads, 1);
  assert.deepEqual(f.calls.writes, [true, false]);
  assert.equal(f.calls.loads, 0); assert.equal(f.calls.clears, 0);
  await f.host.refreshAuthentication('Fixture', { retryFailed: true });
  assert.equal(f.calls.helpers, 1);
});

test('ownership-mark timeout followed by login return is not trapped in immediate URL rejection', async t => {
  const f = fixture(t, TEMPORARY_CHAT_URL); let releaseMark;
  f.host.state.authState = 'MANUAL_AUTH_IN_PROGRESS';
  f.host.markOwnedSurface = () => new Promise(resolve => { releaseMark = resolve; });
  const pending = f.host.confirmManualAuthentication('Fixture');
  const rejected = assert.rejects(pending, /readiness timed out/);
  await new Promise(setImmediate); t.mock.timers.tick(8001);
  f.setUrl('https://chatgpt.com/'); releaseMark(); await rejected;
  assert.equal(f.host.postAuthAttachCount, 0); assert.equal(f.calls.helpers, 0);
  assert.equal(f.host.manualOperation, null);
  f.host.markOwnedSurface = async () => { f.calls.marks++; };
  await f.host.refreshAuthentication('Fixture', { retryFailed: true });
  assert.equal(f.host.state.authState, 'AUTH_READY');
  assert.equal(f.calls.helpers, 1); assert.equal(f.calls.loads, 0);
});

for (const [name, page, expected] of [
  ['anonymous home', { composer: true, accountEntry: true }, 'MANUAL_AUTH_REQUIRED'],
  ['security challenge', { composer: false, accountEntry: false, challenge: true }, 'AUTH_CHALLENGE_REQUIRED'],
]) test(`${name} remains blocked on home and is never retried automatically`, async t => {
  const f = fixture(t, 'https://chatgpt.com/', page);
  await f.host.refreshAuthentication('Fixture', { retryFailed: true });
  await f.host.refreshAuthentication('Fixture', { retryFailed: true });
  assert.equal(f.host.state.authState, expected); assert.equal(f.calls.helpers, 0);
  assert.equal(f.calls.reads, 1); assert.equal(f.calls.loads, 0); assert.equal(f.calls.clears, 0);
});

test('home composer alone cannot mark ready when helper validation fails', async t => {
  const f = fixture(t);
  f.host.verifyManualAuthReadinessWithBrowserHelper = async () => { f.calls.helpers++; throw new Error('fixture model control absent'); };
  await f.host.refreshAuthentication('Fixture', { retryFailed: true });
  assert.equal(f.calls.helpers, 1); assert.equal(f.host.state.authState, 'AUTH_CHECK_FAILED');
  assert.equal(f.host.state.authenticated, false); assert.deepEqual(f.calls.writes, [true]);
});

for (const url of ['https://chatgpt.com/c/existing-conversation', 'https://chatgpt.com/?other=1',
  'https://chatgpt.com.evil.invalid/', 'http://chatgpt.com/']) {
  test(`unexpected page is not broadened into home readiness: ${url}`, async t => {
    const f = fixture(t, url);
    await f.host.refreshAuthentication('Fixture', { retryFailed: true });
    assert.equal(f.host.state.authState, 'AUTH_CHECK_FAILED');
    assert.equal(f.calls.reads, 0); assert.equal(f.calls.helpers, 0); assert.equal(f.calls.loads, 0);
  });
}

test('active work prevents even a home readiness read', async t => {
  const f = fixture(t); f.host.turnTabs.set('active', { traceId: 'fixture', status: 'running' });
  await assert.rejects(f.host.refreshAuthentication('Fixture', { retryFailed: true }), /busy|running/);
  assert.equal(f.calls.reads, 0); assert.equal(f.calls.helpers, 0); assert.equal(f.calls.loads, 0);
});
