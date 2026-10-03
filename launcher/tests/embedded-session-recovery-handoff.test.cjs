"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { EventEmitter } = require("node:events");
const denied = new Proxy({}, { get: () => () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); } });
function fixture({ navigation = null, close = null, finalize = null, report = null } = {}) {
  const module = { exports: {} };
  const allowed = new Set(["node:fs", "node:path", "node:crypto", "electron", "./atomic-file.cjs",
    "./browser-helper-verifier.cjs", "./process-tree.cjs", "./cdp-input.cjs", "./browser-state.cjs"]);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../electron/browser-host.cjs"), "utf8"), {
    module, Error, AggregateError, Buffer, URL,
    setTimeout: (done, delay) => { if (delay === 0) queueMicrotask(done); return 1; }, clearTimeout() {},
    require(name) { assert(allowed.has(name), name); return denied; }
  }, { filename: "actual-browser-host.cjs" });
  const host = Object.create(module.exports.BrowserHost.prototype);
  const calls = { create: 0, replacementClose: 0, previousClose: 0, final: 0, navigation: 0 };
  const previous = { webContents: { id: 1, destroyed: false, session: { async closeAllConnections() {} },
    isDestroyed() { return this.destroyed; }, close() { calls.previousClose++; this.destroyed = true; this.emit("destroyed"); } } };
  const replacement = { webContents: { id: 2, destroyed: false, isDestroyed() { return this.destroyed; },
    async loadURL() { calls.navigation++; if (navigation) throw navigation; },
    close() { calls.replacementClose++; if (close) throw close; this.destroyed = true; this.emit("destroyed"); } } };
  previous.webContents = Object.assign(new EventEmitter(), previous.webContents);
  replacement.webContents = Object.assign(new EventEmitter(), replacement.webContents);
  Object.assign(host, {
    turnTabs: new Map(), manualOperation: null, view: previous,
    state: { authenticated: true, authState: "AUTH_READY" }, manualAuthSafeMode: true,
    turnAdmissionReadyAt: 0, sessionRecoveryNavigationDelaysMs: [0],
    window: { contentView: { removeChildView() {} } }, activateHomeSurface() {}, async readComposerText() { return ""; },
    createHomeBrowserInstance() { calls.create++; this.view = replacement; return replacement; },
    async runSessionInspection() { return { authenticated: true, temporary: true }; },
    closeAuthView() {}, snapshot() { return {}; }, publishState() {}, writeDescriptor() {},
    syncViewVisibility() { calls.final++; if (finalize) throw finalize; },
    logger: { info() {}, warn() {}, error() { if (report) throw report; } }
  });
  return { host, calls, previous, replacement,
    run: () => host.recoverBrowserSession("session-handoff", 1, 1, "browser_transport_failure") };
}
test("failed replacement rollback retains both failures and original views without replay", async () => {
  const primary = new Error("navigation failed"), cleanup = new Error("replacement close outcome unknown");
  const f = fixture({ navigation: primary, close: cleanup });
  const failure = await f.run().catch(error => error), repeated = await f.run().catch(error => error);
  const observed = { primary: failure.errors?.[0] === primary, cleanup: failure.errors?.[1] === cleanup,
    previous: failure.recoveryViews?.previousView === f.previous,
    replacement: failure.recoveryViews?.replacement === f.replacement,
    retained: f.host.manualOperationFailure === failure, same: repeated === failure,
    create: f.calls.create, replacementClose: f.calls.replacementClose, previousClose: f.calls.previousClose,
    lock: f.host.manualOperation, ready: f.host.turnAdmissionReadyAt };
  console.log(JSON.stringify(observed));
  assert.deepEqual(observed, { primary: true, cleanup: true, previous: true, replacement: true,
    retained: true, same: true, create: 1, replacementClose: 1, previousClose: 0,
    lock: "browser session recovery", ready: 0 });
  assert.throws(() => f.host.beginTurn("blocked", false, 1), /busy/);
});
test("successful session evidence survives finalization failure and is not returned as success", async () => {
  const cleanup = new Error("visibility publication failed"), f = fixture({ finalize: cleanup });
  const failure = await f.run().catch(error => error), repeated = await f.run().catch(error => error);
  const observed = { cleanup: failure.errors?.[0] === cleanup,
    evidence: failure.operationResult?.instance_reset === true && failure.operationResult?.auth_ready === true,
    retained: f.host.manualOperationFailure === failure, same: repeated === failure,
    create: f.calls.create, previousClose: f.calls.previousClose, final: f.calls.final,
    lock: f.host.manualOperation, ready: f.host.turnAdmissionReadyAt };
  console.log(JSON.stringify(observed));
  assert.deepEqual(observed, { cleanup: true, evidence: true, retained: true, same: true,
    create: 1, previousClose: 1, final: 1, lock: "browser session recovery", ready: 0 });
});
test("failed recovery reporting preserves original navigation failure and prevents fresh recovery", async () => {
  const primary = new Error("navigation failed"), report = new Error("failure reporting failed");
  const f = fixture({ navigation: primary, report });
  const failure = await f.run().catch(error => error), repeated = await f.run().catch(error => error);
  const observed = { primary: failure.errors?.[0] === primary, report: failure.errors?.[1] === report,
    originalView: f.host.view === f.previous, same: repeated === failure, create: f.calls.create,
    replacementClose: f.calls.replacementClose, lock: f.host.manualOperation };
  console.log(JSON.stringify(observed));
  assert.deepEqual(observed, { primary: true, report: true, originalView: true, same: true,
    create: 1, replacementClose: 1, lock: "browser session recovery" });
});
test("ordinary navigation rollback still returns original error and restores prior view", async () => {
  const primary = new Error("known navigation failure"), f = fixture({ navigation: primary });
  const result = await f.run().catch(error => error);
  assert.equal(result, primary); assert.equal(f.host.view, f.previous);
  assert.equal(f.host.manualOperation, null); assert.equal(f.calls.create, 1);
  assert.equal(f.calls.replacementClose, 1); assert.equal(f.calls.previousClose, 0);
});
