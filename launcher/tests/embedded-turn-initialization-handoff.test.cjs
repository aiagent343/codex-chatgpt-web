"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { EventEmitter } = require("node:events");
const denied = new Proxy({}, { get: () => () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); } });
function fixture(fault) {
  const original = new Error("turn initialization interrupted at " + fault);
  const calls = { creates: 0, attaches: 0, binds: 0, loads: 0, throttles: 0, pidChecks: 0 };
  const attached = [], module = { exports: {} }; let serial = 0;
  class Contents extends EventEmitter {
    isDestroyed() { return false; }
    setWindowOpenHandler() { calls.binds++; }
    on(event, listener) {
      super.on(event, listener);
      if (fault === "partial-binding" && event === "did-stop-loading") throw original;
      return this;
    }
    loadURL() { calls.loads++; return Promise.resolve(); }
    setBackgroundThrottling() { calls.throttles++; }
    getURL() { return "about:blank"; }
  }
  class View {
    constructor() { calls.creates++; this.webContents = new Contents(); }
    setBounds() {}
    setVisible() {}
  }
  const allowed = new Set(["node:fs", "node:path", "node:crypto", "electron", "./atomic-file.cjs",
    "./browser-helper-verifier.cjs", "./process-tree.cjs", "./cdp-input.cjs", "./browser-state.cjs"]);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../electron/browser-host.cjs"), "utf8"), {
    module, Error, AggregateError, Buffer, URL,
    require(name) {
      assert(allowed.has(name), name);
      if (name === "electron") return { WebContentsView: View, shell: denied };
      if (name === "node:crypto") return { randomBytes: () => ({ toString: () => "surface-" + (++serial) }) };
      if (name === "./process-tree.cjs") return { processRunning() { calls.pidChecks++; return false; } };
      return denied;
    }
  }, { filename: "actual-browser-host.cjs" });
  const host = Object.create(module.exports.BrowserHost.prototype);
  Object.assign(host, { turnTabs: new Map(), manualOperation: null, manualAuthSafeMode: true,
    state: { authState: "AUTH_READY" }, selectedTabId: "home", bounds: {},
    window: { contentView: { addChildView(view) {
      calls.attaches++; attached.push(view); if (fault === "attachment") throw original;
    } } },
    syncViewVisibility() {}, snapshot() { return {}; }, publishState() {}, writeDescriptor() {},
    logger: { info() {}, warn() {}, error() {} }
  });
  const run = (helper = 41) => {
    try { return { result: host.beginTurn("initialization-handoff", false, helper) }; }
    catch (error) { return { error }; }
  };
  return { host, original, calls, attached, run };
}
test("attachment failure keeps allocated view and original failure instead of returning a surface on reentry", () => {
  const f = fixture("attachment"), first = f.run(), tab = [...f.host.turnTabs.values()][0];
  const repeated = f.run(), otherHelper = f.run(42);
  const seen = { firstOriginal: first.error === f.original, repeatedOriginal: repeated.error === f.original,
    otherOriginal: otherHelper.error === f.original, originalViewKept: tab.view === f.attached[0],
    helper: tab.helperPid, status: tab.status, calls: f.calls };
  console.log(JSON.stringify(seen));
  assert.equal(seen.firstOriginal, true); assert.equal(seen.repeatedOriginal, true);
  assert.equal(seen.otherOriginal, true); assert.equal(seen.originalViewKept, true);
  assert.equal(seen.helper, 41); assert.equal(seen.status, "error");
  assert.deepEqual(f.calls, { creates: 1, attaches: 1, binds: 0, loads: 0, throttles: 0, pidChecks: 0 });
});
test("partially installed actual event bindings cannot be promoted to a usable turn on reentry", () => {
  const f = fixture("partial-binding"), first = f.run(), tab = [...f.host.turnTabs.values()][0];
  tab.view.webContents.emit("did-stop-loading");
  const repeated = f.run();
  const seen = { firstOriginal: first.error === f.original, repeatedOriginal: repeated.error === f.original,
    originalViewKept: tab.view === f.attached[0], status: tab.status, listenerCount: tab.view.webContents.listenerCount("did-start-loading"),
    loads: f.calls.loads, creates: f.calls.creates, throttles: f.calls.throttles };
  console.log(JSON.stringify(seen));
  assert.equal(seen.firstOriginal, true); assert.equal(seen.repeatedOriginal, true);
  assert.equal(seen.originalViewKept, true); assert.equal(seen.status, "error");
  assert.equal(seen.listenerCount, 1); assert.equal(seen.loads, 0);
  assert.equal(seen.creates, 1); assert.equal(seen.throttles, 0);
});
test("successful actual synchronous initialization still returns and reuses the original turn surface", async () => {
  const f = fixture(null), first = f.run(), repeated = f.run();
  assert.equal(first.error, undefined); assert.equal(repeated.error, undefined);
  assert.deepEqual(first.result, repeated.result);
  assert.equal(f.calls.creates, 1); assert.equal(f.calls.loads, 1);
  assert.equal(f.calls.binds, 1); assert.equal(f.calls.throttles, 1);
  assert.equal([...f.host.turnTabs.values()][0].status, "running");
  await Promise.resolve();
});
