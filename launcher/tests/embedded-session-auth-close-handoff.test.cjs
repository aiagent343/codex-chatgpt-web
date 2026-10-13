"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { EventEmitter } = require("node:events");
const denied = new Proxy({}, { get: () => () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); } });
function deferred() { let resolve; const promise = new Promise(done => resolve = done); return { promise, resolve }; }
function fixture(closeFailure = null) {
  const module = { exports: {} }, deadlines = new Map(), authEntered = deferred();
  let serial = 0, creates = 0;
  class Contents extends EventEmitter {
    constructor(id) { super(); this.id = id; this.destroyed = false; this.closeCalls = 0; this.session = {}; }
    isDestroyed() { return this.destroyed; }
    destroySignal() { this.destroyed = true; this.emit("destroyed"); }
    close() { this.closeCalls++; this.emit("close");
      if (this.id === 3) { authEntered.resolve(); if (closeFailure) throw closeFailure; }
      else this.destroySignal();
    }
    async loadURL() {}
  }
  const allowed = new Set(["node:fs", "node:path", "node:crypto", "electron", "./atomic-file.cjs",
    "./browser-helper-verifier.cjs", "./process-tree.cjs", "./cdp-input.cjs", "./browser-state.cjs"]);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../electron/browser-host.cjs"), "utf8"), {
    module, Error, AggregateError, Buffer, URL,
    setTimeout(done, delay) { const id = ++serial; if (delay === 0) queueMicrotask(done);
      else deadlines.set(id, { done, delay }); return id; },
    clearTimeout(id) { deadlines.delete(id); },
    require(name) { assert(allowed.has(name), name); return denied; }
  }, { filename: "actual-browser-host.cjs" });
  const host = Object.create(module.exports.BrowserHost.prototype);
  const previous = { webContents: new Contents(1) }, replacement = { webContents: new Contents(2) },
    auth = { webContents: new Contents(3) };
  Object.assign(host, { turnTabs: new Map(), manualOperation: null, view: previous, authView: auth,
    state: { authenticated: true, authState: "AUTH_READY" }, manualAuthSafeMode: true,
    turnAdmissionReadyAt: 0, sessionRecoveryNavigationDelaysMs: [0],
    window: { contentView: { removeChildView() {} } }, activateHomeSurface() {}, async readComposerText() { return ""; },
    createHomeBrowserInstance() { creates++; this.view = replacement; return replacement; },
    async runSessionInspection() { return { authenticated: true, temporary: true }; },
    syncViewVisibility() {}, snapshot() { return {}; }, publishState() {}, writeDescriptor() {},
    logger: { info() {}, warn() {}, error() {} }
  });
  auth.webContents.on("close", () => host.closeAuthView(auth, true));
  auth.webContents.on("destroyed", () => host.closeAuthView(auth, false));
  return { host, previous, replacement, auth, authEntered, deadlines, get creates() { return creates; },
    run: () => host.recoverBrowserSession("auth-close-handoff", 1, 1, "browser_transport_failure") };
}
test("actual auth closure completes before old page closure and session readiness", async () => {
  const f = fixture(); let settled = false;
  const run = f.run().then(value => { settled = true; return value; });
  await f.authEntered.promise; await new Promise(setImmediate);
  const before = { settled, oldClose: f.previous.webContents.closeCalls,
    ready: f.host.turnAdmissionReadyAt > 0, lock: f.host.manualOperation, authClose: f.auth.webContents.closeCalls };
  f.auth.webContents.destroySignal(); const result = await run;
  console.log(JSON.stringify(before));
  assert.deepEqual(before, { settled: false, oldClose: 0, ready: false,
    lock: "browser session recovery", authClose: 1 });
  assert.equal(result.instance_reset, true); assert.equal(f.previous.webContents.closeCalls, 1);
  assert.equal(f.host.manualOperation, null); assert.equal(f.deadlines.size, 0);
});
test("auth close throw retains exact auth view and original error without replay", async () => {
  const original = new Error("auth close failed"), f = fixture(original);
  const failure = await f.run().catch(error => error), repeated = await f.run().catch(error => error);
  const observed = { original: failure.errors?.[0] === original,
    authKept: failure.recoveryViews?.authView === f.auth,
    same: repeated === failure, creates: f.creates, authClose: f.auth.webContents.closeCalls,
    oldClose: f.previous.webContents.closeCalls, lock: f.host.manualOperation };
  console.log(JSON.stringify(observed));
  assert.deepEqual(observed, { original: true, authKept: true, same: true, creates: 1,
    authClose: 1, oldClose: 0, lock: "browser session recovery" });
});
test("auth destruction timeout retains its reference and late event does not release failed recovery", async () => {
  const f = fixture(), run = f.run().catch(error => error);
  await f.authEntered.promise; await new Promise(setImmediate);
  for (const timer of [...f.deadlines.values()]) timer.done();
  const failure = await run; f.auth.webContents.destroySignal();
  const repeated = await f.run().catch(error => error);
  const observed = { timeout: /destruction.*unconfirmed/i.test(failure.errors?.[0]?.message || ""),
    authKept: failure.recoveryViews?.authView === f.auth, same: repeated === failure,
    creates: f.creates, authClose: f.auth.webContents.closeCalls, oldClose: f.previous.webContents.closeCalls,
    lock: f.host.manualOperation, ready: f.host.turnAdmissionReadyAt > 0 };
  console.log(JSON.stringify(observed));
  assert.deepEqual(observed, { timeout: true, authKept: true, same: true, creates: 1,
    authClose: 1, oldClose: 0, lock: "browser session recovery", ready: false });
});

test("a new auth surface appearing during closure is preserved and prevents recovery readiness", async () => {
  const f = fixture(), run = f.run().catch(error => error);
  await f.authEntered.promise; await new Promise(setImmediate);
  const newerAuth = { webContents: { id: 4 } };
  f.host.authView = newerAuth; f.auth.webContents.destroySignal();
  const failure = await run;
  const observed = { rejected: /authentication.*changed/i.test(failure.errors?.[0]?.message || ""),
    newerKept: f.host.authView === newerAuth, originalKept: failure.recoveryViews?.authView === f.auth,
    lock: f.host.manualOperation, ready: f.host.turnAdmissionReadyAt > 0 };
  console.log(JSON.stringify(observed));
  assert.deepEqual(observed, { rejected: true, newerKept: true, originalKept: true,
    lock: "browser session recovery", ready: false });
});
