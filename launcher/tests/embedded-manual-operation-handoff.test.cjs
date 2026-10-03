"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const denied = new Proxy({}, { get: () => () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); } });
function fixture({ primary = null, report = null, cleanup = null } = {}) {
  const module = { exports: {} };
  const allowed = new Set(["node:fs", "node:path", "node:crypto", "electron", "./atomic-file.cjs",
    "./browser-helper-verifier.cjs", "./process-tree.cjs", "./cdp-input.cjs", "./browser-state.cjs"]);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../electron/browser-host.cjs"), "utf8"), {
    module, Error, AggregateError, Buffer, URL,
    setTimeout: (done, delay) => { if (delay === 0) queueMicrotask(done); return 1; }, clearTimeout() {},
    require(name) { assert(allowed.has(name), name); return denied; }
  }, { filename: "actual-browser-host.cjs" });
  const { BrowserHost } = module.exports, host = Object.create(BrowserHost.prototype);
  const calls = { cleanup: 0, close: 0, inspect: 0, report: 0 };
  Object.assign(host, {
    turnTabs: new Map(), manualOperation: null, state: { authenticated: true, authState: "AUTH_READY" },
    manualAuthSafeMode: true, turnAdmissionReadyAt: 0,
    logger: { info() {}, warn() {}, error() {} }, activateHomeSurface() {}, async readComposerText() { return ""; },
    view: { webContents: { isDestroyed: () => false,
      setBackgroundThrottling(value) { if (value) { calls.cleanup++; if (cleanup) throw cleanup; } },
      session: { async closeAllConnections() { calls.close++; if (primary) throw primary; } },
      async loadURL() {}
    } },
    setState(patch) { calls.report++; if (report) throw report; this.state = { ...this.state, ...patch }; },
    async runSessionInspection() { calls.inspect++; return { authenticated: true, temporary: true }; }
  });
  return { host, calls, run: () => host.recoverBrowserNode("node-handoff", 1, 1, "browser_unavailable", 0, 1) };
}
test("node recovery preserves original failure together with reporting failure", async () => {
  const primary = new Error("original cleanup connection failure"), report = new Error("state publication failed");
  const f = fixture({ primary, report }), result = await f.run().catch(error => error);
  const observed = { aggregated: result instanceof AggregateError, primaryKept: result.errors?.[0] === primary,
    reportKept: result.errors?.[1] === report, causeKept: result.cause === primary, lock: f.host.manualOperation };
  console.log(JSON.stringify(observed));
  assert.deepEqual(observed, { aggregated: true, primaryKept: true, reportKept: true, causeKept: true, lock: null });
  assert.equal(result.cleanupConfirmed, true); assert.equal(f.calls.close, 1);
});
test("successful node result survives failed cleanup and original failure blocks reentry", async () => {
  const cleanup = new Error("background restoration not confirmed"), f = fixture({ cleanup });
  const result = await f.run().catch(error => error);
  const repeated = await f.run().catch(error => error);
  const observed = { aggregated: result instanceof AggregateError, cleanupKept: result.errors?.[0] === cleanup,
    readinessKept: result.operationResult?.browser_ready === true && result.operationResult?.page_ready === true
      && result.operationResult?.auth_ready === true,
    retained: f.host.manualOperationFailure === result, sameFailure: repeated === result,
    lock: f.host.manualOperation, close: f.calls.close, cleanupCalls: f.calls.cleanup };
  console.log(JSON.stringify(observed));
  assert.deepEqual(observed, { aggregated: true, cleanupKept: true, readinessKept: true, retained: true,
    sameFailure: true, lock: "browser node recovery", close: 1, cleanupCalls: 1 });
  assert.equal(result.cleanupConfirmed, false);
  assert.throws(() => f.host.beginTurn("blocked-turn", false, 1), /busy/);
});
test("failed node action and failed cleanup both remain on original host", async () => {
  const primary = new Error("original node failure"), cleanup = new Error("cleanup failed");
  const f = fixture({ primary, cleanup }), result = await f.run().catch(error => error);
  const observed = { primaryKept: result.errors?.[0] === primary, cleanupKept: result.errors?.[1] === cleanup,
    causeKept: result.cause === primary, retained: f.host.manualOperationFailure === result,
    lock: f.host.manualOperation, close: f.calls.close, cleanupCalls: f.calls.cleanup };
  console.log(JSON.stringify(observed));
  assert.deepEqual(observed, { primaryKept: true, cleanupKept: true, causeKept: true, retained: true,
    lock: "browser node recovery", close: 1, cleanupCalls: 1 });
  assert.equal(result.cleanupConfirmed, false);
});

test("pre-action background setup failure is retained without starting or retrying node recovery", async () => {
  const f = fixture(), original = new Error("background setup outcome unconfirmed");
  let setupCalls = 0;
  f.host.view.webContents.setBackgroundThrottling = () => { setupCalls++; throw original; };
  const first = await f.run().catch(error => error), repeated = await f.run().catch(error => error);
  const observed = { firstPreserved: first === original, repeatedPreserved: repeated === original,
    retained: f.host.manualOperationFailure === original, setupCalls, close: f.calls.close, lock: f.host.manualOperation };
  console.log(JSON.stringify(observed));
  assert.deepEqual(observed, { firstPreserved: true, repeatedPreserved: true, retained: true,
    setupCalls: 1, close: 0, lock: "browser node recovery" });
});
