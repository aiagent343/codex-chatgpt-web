"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { EventEmitter } = require("node:events");
const denied = new Proxy({}, { get: () => () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); } });
function deferred() { let resolve; const promise = new Promise(done => resolve = done); return { promise, resolve }; }
function fixture(closeError = null) {
  const module = { exports: {} }, entered = deferred(), deadlines = new Map();
  const calls = { close: 0, detach: 0, throttle: 0, newTab: 0 }; let serial = 0;
  const allowed = new Set(["node:fs", "node:path", "node:crypto", "electron", "./atomic-file.cjs",
    "./browser-helper-verifier.cjs", "./process-tree.cjs", "./cdp-input.cjs", "./browser-state.cjs"]);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../electron/browser-host.cjs"), "utf8"), {
    module, Error, AggregateError, Buffer, URL,
    setTimeout(done, delay) { const id = ++serial; deadlines.set(id, { done, delay }); return id; },
    clearTimeout(id) { deadlines.delete(id); },
    require(name) { assert(allowed.has(name), name); return denied; }
  }, { filename: "actual-browser-host.cjs" });
  class Contents extends EventEmitter {
    constructor() { super(); this.destroyed = false; }
    isDestroyed() { return this.destroyed; }
    setBackgroundThrottling() { calls.throttle++; }
    close() { calls.close++; entered.resolve(); if (closeError) throw closeError; }
    destroySignal() { this.destroyed = true; this.emit("destroyed"); }
  }
  const contents = new Contents(), tab = { id: "turn-tab", traceId: "turn-close-handoff", helperPid: 41,
    surfaceId: "original-surface", status: "running", view: { webContents: contents } };
  const host = Object.create(module.exports.BrowserHost.prototype);
  Object.assign(host, { turnTabs: new Map([[tab.id, tab]]), closedTurnOwners: new Map(),
    manualOperation: null, manualAuthSafeMode: true, state: { authState: "AUTH_READY" }, selectedTabId: tab.id,
    window: { contentView: { removeChildView() { calls.detach++; } } },
    syncViewVisibility() {}, snapshot() { return {}; }, publishState() {}, writeDescriptor() {}, hide() {},
    createTurnTab() { calls.newTab++; return { id: "duplicate", surfaceId: "duplicate" }; },
    logger: { info() {}, warn() {}, error() {} }
  });
  return { host, tab, contents, entered, deadlines, calls,
    end: () => host.endTurn(tab.traceId, tab.helperPid, "completed", false),
    begin() { try { return { result: host.beginTurn(tab.traceId, false, tab.helperPid) }; }
      catch (error) { return { error }; } } };
}
test("endTurn retains original tab until destruction and concurrent end shares one close", async () => {
  const f = fixture(); let settled = false;
  const run = f.end().then(value => { settled = true; return value; });
  await f.entered.promise; await new Promise(setImmediate);
  const repeated = f.end().catch(error => error), begin = f.begin();
  const seen = { settled, retained: f.host.turnTabs.get(f.tab.id) === f.tab,
    active: f.host.activeTraceId, beginRejected: !!begin.error, close: f.calls.close, newTab: f.calls.newTab };
  f.contents.destroySignal(); await run; await repeated;
  console.log(JSON.stringify(seen));
  assert.deepEqual(seen, { settled: false, retained: true, active: f.tab.traceId,
    beginRejected: true, close: 1, newTab: 0 });
  assert.equal(f.host.turnTabs.size, 0); assert.equal(f.host.activeTraceId, null);
  assert.equal(f.deadlines.size, 0); assert.equal(f.calls.detach, 1);
});
test("close throw keeps original view and error; repeated end and begin never replay", async () => {
  const original = new Error("turn close failed"), f = fixture(original);
  const first = await f.end().catch(error => error), repeated = await f.end().catch(error => error);
  const begin = f.begin();
  const seen = { firstOriginal: first === original, same: repeated === first,
    beginOriginal: begin.error === original, retained: f.host.turnTabs.get(f.tab.id) === f.tab,
    active: f.host.activeTraceId, close: f.calls.close, detach: f.calls.detach, newTab: f.calls.newTab };
  console.log(JSON.stringify(seen));
  assert.deepEqual(seen, { firstOriginal: true, same: true, beginOriginal: true,
    retained: true, active: f.tab.traceId, close: 1, detach: 1, newTab: 0 });
});
test("unconfirmed destruction remains failed after late destroyed without replay or slot release", async () => {
  const f = fixture(), run = f.end().catch(error => error);
  await f.entered.promise; await new Promise(setImmediate);
  for (const timer of [...f.deadlines.values()]) timer.done();
  const failure = await run; f.contents.destroySignal();
  const repeated = await f.end().catch(error => error), begin = f.begin();
  const seen = { timeout: /destruction.*unconfirmed/i.test(failure?.message || ""),
    same: repeated === failure, beginOriginal: begin.error === failure,
    retained: f.host.turnTabs.get(f.tab.id) === f.tab, active: f.host.activeTraceId,
    close: f.calls.close, newTab: f.calls.newTab };
  console.log(JSON.stringify(seen));
  assert.deepEqual(seen, { timeout: true, same: true, beginOriginal: true,
    retained: true, active: f.tab.traceId, close: 1, newTab: 0 });
});
test("closeTab awaits the same destruction barrier before publishing aborted owner receipt", async () => {
  const f = fixture(); let settled = false;
  const run = Promise.resolve(f.host.closeTab(f.tab.id)).then(value => { settled = true; return value; });
  await f.entered.promise; await new Promise(setImmediate);
  const seen = { settled, retained: f.host.turnTabs.get(f.tab.id) === f.tab,
    receiptBeforeDestroyed: f.host.closedTurnOwners.has(f.tab.traceId), close: f.calls.close };
  f.contents.destroySignal(); await run;
  console.log(JSON.stringify(seen));
  assert.deepEqual(seen, { settled: false, retained: true, receiptBeforeDestroyed: false, close: 1 });
  assert.equal(f.host.turnTabs.size, 0); assert.equal(f.tab.status, "aborted");
  assert.equal(f.host.closedTurnOwners.get(f.tab.traceId), f.tab.helperPid);
});
