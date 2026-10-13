'use strict';
// Local regression derived from browser-primary-load-readiness-native.cjs (repository MIT).
// Unlike that fixture, native WebContents events and methods are not wrapped or emitted by this test.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { app, BrowserWindow, session, webContents } = require('electron');
const out = process.argv[2];
assert(out && path.isAbsolute(out));
const save = (name, value) => fs.writeFileSync(path.join(out, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
const result = {
  startedAt: new Date().toISOString(), cases: [], errors: [], blockedRequests: 0, localResponses: 0,
  scope: 'Isolated Electron native navigation/load events, unwrapped WebContents and production BrowserHost. HTTPS responses supplied entirely by an in-memory local protocol handler; no real ChatGPT, authentication, Provider or model requests. Not ordinary UI acceptance.',
};
const localUrl = 'https://chatgpt.com/?temporary-chat=true';
const composer = '<form data-chatgpt-composer><div data-composer-markdown contenteditable="true" role="textbox" style="width:400px;height:60px">LOCAL FIXTURE</div></form>';
let win, activeHost, finished = false, responseSpec = { delay: 1000 }, fixtureSession;
for (const name of ['userData', 'sessionData', 'crashDumps', 'temp']) {
  const dir = path.join(out, 'data', name); fs.mkdirSync(dir, { recursive: true }); app.setPath(name, dir);
}
app.commandLine.appendSwitch('disable-background-networking');
function guard(s) {
  s.setPermissionRequestHandler((_w, _p, cb) => cb(false)); s.setPermissionCheckHandler(() => false);
  s.webRequest.onBeforeRequest((details, cb) => {
    const allowed = s === fixtureSession && details.url.split('#')[0] === localUrl;
    if (!allowed) result.blockedRequests++;
    cb({ cancel: !allowed });
  });
}
app.on('session-created', guard); app.on('window-all-closed', () => {});
app.on('quit', (_event, exitCode) => save('native-quit.json', { at: new Date().toISOString(), exitCode }));
async function closeFixture() {
  if (activeHost) activeHost.destroyed = true;
  if (win && !win.isDestroyed()) {
    const closed = new Promise(resolve => win.once('closed', resolve)); win.close(); await closed;
  }
  await activeHost?.primaryAuthenticationObservation?.promise;
  activeHost = null; win = null;
}
async function finish(error) {
  if (finished) return; finished = true; clearTimeout(watchdog);
  if (error) result.errors.push(String(error.stack || error));
  try {
    await closeFixture();
    result.remainingWindows = BrowserWindow.getAllWindows().length;
    result.remainingWebContents = webContents.getAllWebContents().length;
    assert.equal(result.remainingWindows, 0); assert.equal(result.remainingWebContents, 0);
  } catch (error) { result.errors.push(error.message); }
  result.completedAt = new Date().toISOString(); result.passed = result.cases.filter(c => c.passed).length;
  result.status = result.errors.length || result.cases.some(c => !c.passed) ? 'FAIL' : 'PASS';
  save('native-result.json', result); app.quit();
}
const watchdog = setTimeout(() => void finish(new Error('NATIVE_EVENT_FIXTURE_30_SECOND_BOUND')), 30000);
process.on('uncaughtException', error => void finish(error));
process.on('unhandledRejection', error => void finish(error));
const waitUntil = async (predicate, timeoutMs = 5000) => {
  const end = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20));
  assert(predicate(), 'native event condition did not become true within its bound');
};
app.whenReady().then(async () => {
  assert.equal(process.versions.electron, '41.7.1'); result.electron = process.versions.electron;
  guard(session.defaultSession);
  fixtureSession = session.fromPartition('local-native-primary-events'); guard(fixtureSession);
  // No net.fetch or fallback exists: every allowed HTTPS response is this local fixture.
  fixtureSession.protocol.handle('https', request => {
    assert.equal(request.url.split('#')[0], localUrl); result.localResponses++;
    const spec = responseSpec;
    const initial = spec.ready ? composer : '<main>Loading local fixture</main>';
    const script = spec.delay ? 'setTimeout(()=>{document.body.innerHTML=' + JSON.stringify(composer) + '},' + spec.delay + ')' : '';
    return new Response('<!doctype html><html><head><title>Local fixture</title></head><body>' + initial + '<script>' + script + '</script></body></html>', {
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'" },
    });
  });
  const hostFile = path.resolve(__dirname, '../electron/browser-host.cjs');
  result.hostSha256 = crypto.createHash('sha256').update(fs.readFileSync(hostFile)).digest('hex');
  const { BrowserHost } = require(hostFile);
  const { createLogger } = require('../electron/logging.cjs');
  const diagnosticLogger = createLogger({ filePath: path.join(out, 'primary-receipts.jsonl') });
  async function fixture(spec = {}) {
    responseSpec = spec;
    win = new BrowserWindow({ show: false, width: 900, height: 700, webPreferences: {
      session: fixtureSession, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    } });
    win.webContents.on('will-navigate', event => event.preventDefault());
    const events = [], transitions = [], receipts = []; let revocations = 0;
    const host = Object.assign(Object.create(BrowserHost.prototype), {
      view: { webContents: win.webContents }, surfaceId: 'local-native-events-fixture', destroyed: false,
      manualAuthSafeMode: true, turnTabs: new Map(), manualOperation: null, authView: null,
      primaryNavigationRevision: 0, turnAdmissionReadyAt: 123,
      state: { authState: spec.unconfirmed ? 'MANUAL_AUTH_REQUIRED' : 'AUTH_READY', authenticated: !spec.unconfirmed },
      logger: {
        info(event, detail) {
          if (event.startsWith('browser.primary_')) receipts.push(diagnosticLogger.info(event, detail));
        }, error() {}, warn() {},
      }, syncViewVisibility() {}, applyViewportCss: async () => {},
      setState(patch) {
        Object.assign(this.state, patch);
        transitions.push({ at: Date.now(), revision: this.primaryNavigationRevision, authenticated: this.state.authenticated, authState: this.state.authState, status: this.state.status });
      },
      snapshot() { return { ...this.state }; }, removeDescriptor() { revocations++; },
      closeAuthView() { throw new Error('PASSIVE_AUTH_POPUP_MUTATION_FORBIDDEN'); },
    });
    activeHost = host; host.bindWebContents();
    assert.equal(host.view.webContents, win.webContents);
    win.webContents.on('did-start-navigation', (details, _url, inPlace, mainFrame) => events.push({
      type: 'start', at: Date.now(), detailsMainFrame: details.isMainFrame, detailsSameDocument: details.isSameDocument,
      positionalMainFrame: mainFrame, positionalInPlace: inPlace, revision: host.primaryNavigationRevision,
      authenticated: host.state.authenticated, admissionReadyAt: host.turnAdmissionReadyAt,
    }));
    win.webContents.on('did-finish-load', () => events.push({ type: 'finish', at: Date.now(), revision: host.primaryNavigationRevision, observationCreated: Boolean(host.primaryAuthenticationObservation) }));
    await win.loadURL(localUrl);
    return { host, events, transitions, receipts, getRevocations: () => revocations };
  }
  async function record(name, check) {
    const started = Date.now();
    const facts = await check();
    result.cases.push({ name, elapsedMs: Date.now() - started, ...facts, passed: Object.values(facts.checks).every(Boolean) });
    await closeFixture();
  }
  await record('native-full-navigation-and-delayed-composer', async () => {
    const f = await fixture({ delay: 1000 });
    const pendingAtLoad = !f.host.state.authenticated && Boolean(f.host.primaryAuthenticationObservation);
    await f.host.primaryAuthenticationObservation?.promise;
    return { checks: {
      directNativeStartAndFinish: f.events.length === 2 && f.events[0].type === 'start' && f.events[1].type === 'finish',
      bothNativeEventSignaturesPresent: f.events[0].detailsMainFrame === true && f.events[0].positionalMainFrame === true && f.events[0].positionalInPlace === false,
      revisionInvalidatesReadiness: f.events[0].revision === 1 && !f.events[0].authenticated && f.events[0].admissionReadyAt === 0,
      pendingAtLoad, lateComposerReady: f.host.state.authenticated === true && f.host.state.status === 'ready',
      manualAuthorityPreserved: f.host.state.authState === 'AUTH_READY' && f.getRevocations() === 0,
      readinessReceipt: f.receipts.some(r => r.event === 'browser.primary_readiness_settled' && r.detail.authenticated === true),
    }, events: f.events, transitions: f.transitions, receipts: f.receipts };
  });
  await record('native-same-document-navigation-keeps-hydration-generation', async () => {
    const f = await fixture({ delay: 1000 });
    const observation = f.host.primaryAuthenticationObservation;
    await win.webContents.executeJavaScript("location.hash='fixture';void 0");
    await waitUntil(() => f.events.filter(e => e.type === 'start').length === 2);
    const retained = f.host.primaryAuthenticationObservation === observation;
    await observation.promise;
    const hash = f.events.filter(e => e.type === 'start')[1];
    return { checks: {
      actualSameDocument: hash.detailsSameDocument === true && hash.positionalInPlace === true,
      noGenerationIncrement: hash.revision === 1, originalObservationRetained: retained,
      lateComposerReady: f.host.state.authenticated === true, onlyOneDocumentFinished: f.events.filter(e => e.type === 'finish').length === 1,
    }, events: f.events };
  });
  await record('production-reload-path-with-native-electron-events', async () => {
    const f = await fixture({ ready: true });
    await f.host.primaryAuthenticationObservation?.promise;
    responseSpec = { delay: 1000 };
    const returned = await f.host.navigate('reload');
    const pendingAtLoad = !returned.authenticated && Boolean(f.host.primaryAuthenticationObservation);
    await f.host.primaryAuthenticationObservation?.promise;
    return { checks: {
      twoRealDocuments: f.events.filter(e => e.type === 'finish').length === 2,
      nativeReloadGeneration: f.host.primaryNavigationRevision === 2,
      reloadDoesNotPromiseHydration: pendingAtLoad, operationReleased: f.host.manualOperation === null,
      subsequentlyReady: f.host.state.authenticated === true && f.host.state.status === 'ready',
      refreshReceiptSequence: f.receipts.filter(r => r.event.startsWith('browser.primary_refresh')).map(r => r.event).join(',') === 'browser.primary_refresh_requested,browser.primary_refresh_navigation_started,browser.primary_refresh_settled',
      refreshDoesNotLogHydrationSuccess: f.receipts.some(r => r.event === 'browser.primary_refresh_settled' && r.detail.succeeded === true && r.detail.authenticated === false),
    }, events: f.events, transitions: f.transitions, receipts: f.receipts };
  });
  await record('second-native-full-navigation-cancels-old-hydration', async () => {
    const f = await fixture({ delay: 10000 });
    const old = f.host.primaryAuthenticationObservation;
    await waitUntil(() => f.host.state.status === 'loading');
    responseSpec = { delay: 1500 };
    await win.loadURL(localUrl);
    const current = f.host.primaryAuthenticationObservation;
    const started = Date.now(); await old.promise;
    const oldElapsedMs = Date.now() - started;
    const oldDidNotPublishReady = !f.host.state.authenticated;
    const currentStillOwned = f.host.primaryAuthenticationObservation === current;
    await current.promise;
    return { checks: {
      distinctGeneration: current !== old && current.revision === 2 && old.revision === 1,
      oldCancelledBeforeNewHydration: oldElapsedMs < 1300, oldDidNotPublishReady, currentStillOwned,
      newDocumentReady: f.host.state.authenticated === true,
      exactlyTwoFullStarts: f.events.filter(e => e.type === 'start' && !e.detailsSameDocument).length === 2,
      oldReceiptNotReady: f.receipts.some(r => r.event === 'browser.primary_readiness_settled' && r.detail.revision === 1 && r.detail.current === false && r.detail.authenticated === false),
    }, events: f.events, oldElapsedMs, receipts: f.receipts };
  });
  await record('native-finish-does-not-auto-confirm-manual-authentication', async () => {
    const f = await fixture({ ready: true, unconfirmed: true });
    const marked = await win.webContents.executeJavaScript('Boolean(globalThis.__CODEX_WEB_GPT_SURFACE_ID__)');
    return { checks: {
      nativeDocumentFinished: f.events.some(e => e.type === 'finish'), noObservation: !f.host.primaryAuthenticationObservation,
      noOwnedSurfaceMutation: marked === false, notAuthenticated: !f.host.state.authenticated,
      manualAuthStillRequired: f.host.state.authState === 'MANUAL_AUTH_REQUIRED',
      noReadinessReceipt: f.receipts.length === 0,
    }, events: f.events };
  });
  result.receipts = diagnosticLogger.recent(300);
  assert(result.receipts.length > 0);
  for (const receipt of result.receipts) {
    assert.equal(typeof receipt.at, 'string');
    assert(Object.values(receipt.detail).every(value => typeof value === 'boolean' || typeof value === 'number'));
  }
  await finish();
}).catch(finish);
