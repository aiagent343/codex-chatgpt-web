"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { EventEmitter } = require("node:events");
const denied = new Proxy({}, { get: () => () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); } });
function fixture(fault) {
  const module = { exports: {} }, deadlines = new Map(); let serial = 0;
  const original = new Error("terminal preparation failed: " + fault);
  const calls = { throttle: 0, completedLog: 0, releasedLog: 0, detach: 0, close: 0, newTab: 0 };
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
    setBackgroundThrottling() { calls.throttle++; if (fault === "throttle") throw original; }
    close() { calls.close++; this.destroyed = true; this.emit("destroyed"); }
  }
  const tab = { id: "terminal-tab", traceId: "terminal-preparation", helperPid: 41,
    surfaceId: "original-surface", status: "running", view: { webContents: new Contents() } };
  const host = Object.create(module.exports.BrowserHost.prototype);
  Object.assign(host, { turnTabs: new Map([[tab.id, tab]]), closedTurnOwners: new Map(),
    manualOperation: null, manualAuthSafeMode: true, state: { authState: "AUTH_READY" }, selectedTabId: tab.id,
    window: { contentView: { removeChildView() { calls.detach++; } } },
    syncViewVisibility() {}, snapshot() { return {}; }, publishState() {}, writeDescriptor() {}, hide() {},
    createTurnTab() { calls.newTab++; return { id: "duplicate", surfaceId: "duplicate" }; },
    logger: { info(event) {
      if (event === "browser.tab_completed") { calls.completedLog++; if (fault === "completed-log") throw original; }
      if (event === "browser.tab_released") calls.releasedLog++;
    }, warn() {}, error() {} }
  });
  return { host, tab, original, calls, deadlines,
    end: (status = "completed", message = "first result") => host.endTurn(tab.traceId, tab.helperPid, status, false, message),
    begin() { try { return { result: host.beginTurn(tab.traceId, false, tab.helperPid) }; }
      catch (error) { return { error }; } } };
}
async function checkFailure(fault, completedLog) {
  const f = fixture(fault);
  const first = await f.end().catch(error => error);
  const repeated = await f.end("failed", "later status must not replace original").catch(error => error);
  const begin = f.begin();
  const seen = { firstOriginal: first === f.original, repeatedOriginal: repeated === f.original,
    beginOriginal: begin.error === f.original, retained: f.host.turnTabs.get(f.tab.id) === f.tab,
    originalStatus: f.tab.status, originalMessage: f.tab.message, active: f.host.activeTraceId, calls: f.calls };
  console.log(JSON.stringify(seen));
  assert.deepEqual(seen, { firstOriginal: true, repeatedOriginal: true, beginOriginal: true, retained: true,
    originalStatus: "ready", originalMessage: "Task completed", active: f.tab.traceId,
    calls: { throttle: 1, completedLog, releasedLog: 0, detach: 0, close: 0, newTab: 0 } });
}
test("endTurn throttling failure retains original terminal result without reexecuting preparation", async () => {
  await checkFailure("throttle", 0);
});
test("endTurn completion logging failure cannot be erased by a conflicting later terminal result", async () => {
  await checkFailure("completed-log", 1);
});
test("normal failed-result preparation still closes once and preserves its original status and message", async () => {
  const f = fixture(null);
  await f.end("failed", "original provider failure");
  assert.equal(f.tab.status, "error"); assert.equal(f.tab.message, "original provider failure");
  assert.equal(f.host.turnTabs.size, 0); assert.equal(f.host.activeTraceId, null);
  assert.equal(f.deadlines.size, 0);
  assert.deepEqual(f.calls, { throttle: 1, completedLog: 0, releasedLog: 1, detach: 1, close: 1, newTab: 0 });
});
