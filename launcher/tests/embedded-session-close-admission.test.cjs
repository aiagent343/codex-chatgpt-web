"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { EventEmitter } = require("node:events");
const denied = new Proxy({}, { get: () => () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); } });
function deferred() { let resolve; const promise = new Promise(done => resolve = done); return { promise, resolve }; }
function fixture(navigationError = null) {
  const module = { exports: {} }, deadlines = new Map(), entered = deferred();
  let timerId = 0, createCalls = 0;
  class Contents extends EventEmitter {
    constructor(id) { super(); this.id = id; this.destroyed = false; this.closeCalls = 0; this.session = {}; }
    isDestroyed() { return this.destroyed; }
    close() { this.closeCalls++; entered.resolve(this); }
    destroySignal() { this.destroyed = true; this.emit("destroyed"); }
    async loadURL() { if (navigationError) throw navigationError; }
  }
  const allowed = new Set(["node:fs", "node:path", "node:crypto", "electron", "./atomic-file.cjs",
    "./browser-helper-verifier.cjs", "./process-tree.cjs", "./cdp-input.cjs", "./browser-state.cjs"]);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../electron/browser-host.cjs"), "utf8"), {
    module, Error, AggregateError, Buffer, URL,
    setTimeout(done, delay) { const id = ++timerId; if (delay === 0) queueMicrotask(done);
      else deadlines.set(id, { done, delay }); return id; },
    clearTimeout(id) { deadlines.delete(id); },
    require(name) { assert(allowed.has(name), name); return denied; }
  }, { filename: "actual-browser-host.cjs" });
  const host = Object.create(module.exports.BrowserHost.prototype);
  const previous = { webContents: new Contents(1) }, replacement = { webContents: new Contents(2) };
  Object.assign(host, { turnTabs: new Map(), manualOperation: null, manualAuthSafeMode: true,
    view: previous, state: { authenticated: true, authState: "AUTH_READY" }, turnAdmissionReadyAt: 0,
    sessionRecoveryNavigationDelaysMs: [0], activateHomeSurface() {}, async readComposerText() { return ""; },
    window: { contentView: { removeChildView() {} } }, closeAuthView() {},
    createHomeBrowserInstance() { createCalls++; this.view = replacement; return replacement; },
    async runSessionInspection() { return { authenticated: true, temporary: true }; },
    syncViewVisibility() {}, snapshot() { return {}; }, publishState() {}, writeDescriptor() {},
    logger: { info() {}, warn() {}, error() {} }
  });
  return { host, previous, replacement, entered, deadlines, get creates() { return createCalls; },
    run: () => host.recoverBrowserSession("close-admission", 1, 1, "browser_transport_failure") };
}
test("session readiness and lock remain pending until original WebContents reports destroyed", async () => {
  const f = fixture(); let settled = false;
  const run = f.run().then(value => { settled = true; return value; }, error => { settled = true; throw error; });
  const closing = await f.entered.promise; await new Promise(setImmediate);
  const observed = { settledBeforeDestroyed: settled, lock: f.host.manualOperation,
    readyBeforeDestroyed: f.host.turnAdmissionReadyAt > 0, closeCalls: closing.closeCalls,
    destroyedListener: closing.listenerCount("destroyed") };
  closing.destroySignal();
  const result = await run;
  console.log(JSON.stringify(observed));
  assert.deepEqual(observed, { settledBeforeDestroyed: false, lock: "browser session recovery",
    readyBeforeDestroyed: false, closeCalls: 1, destroyedListener: 1 });
  assert.equal(result.instance_reset, true); assert.equal(f.host.manualOperation, null);
  assert.equal(closing.listenerCount("destroyed"), 0); assert.equal(f.deadlines.size, 0);
});
test("rollback destruction timeout keeps original failure and blocks replay even after late destroyed", async () => {
  const primary = new Error("navigation failed"), f = fixture(primary);
  const run = f.run().catch(error => error);
  const closing = await f.entered.promise; await new Promise(setImmediate);
  const scheduled = [...f.deadlines.values()];
  for (const deadline of scheduled) deadline.done();
  const failure = await run;
  closing.destroySignal();
  const repeated = await f.run().catch(error => error);
  const observed = { primary: failure.errors?.[0] === primary,
    timeout: /destruction.*unconfirmed/i.test(failure.errors?.[1]?.message || ""),
    retained: f.host.manualOperationFailure === failure, same: repeated === failure,
    creates: f.creates, closeCalls: closing.closeCalls, lock: f.host.manualOperation,
    readiness: f.host.turnAdmissionReadyAt, deadlines: scheduled.length,
    listenerCount: closing.listenerCount("destroyed") };
  console.log(JSON.stringify(observed));
  assert.deepEqual(observed, { primary: true, timeout: true, retained: true, same: true,
    creates: 1, closeCalls: 1, lock: "browser session recovery", readiness: 0,
    deadlines: 1, listenerCount: 0 });
  assert.equal(scheduled[0].delay, 5000);
});

test("synchronous destroyed followed by a throwing close still preserves the close failure", async () => {
  const original = new Error("close threw after destroyed callback"), f = fixture();
  f.previous.webContents.close = function () {
    this.closeCalls++; this.destroySignal(); throw original;
  };
  const failure = await f.run().catch(error => error);
  const observed = { original: failure.errors?.[0] === original,
    retained: f.host.manualOperationFailure === failure,
    lock: f.host.manualOperation, ready: f.host.turnAdmissionReadyAt > 0,
    closeCalls: f.previous.webContents.closeCalls, timers: f.deadlines.size };
  console.log(JSON.stringify(observed));
  assert.deepEqual(observed, { original: true, retained: true, lock: "browser session recovery",
    ready: false, closeCalls: 1, timers: 0 });
});
