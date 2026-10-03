"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const denied = new Proxy({}, { get: () => () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); } });
function fixture({ attachFailure = null } = {}) {
  const module = { exports: {} }, allocations = [], order = [];
  class InertView {
    constructor(options) {
      allocations.push(this); order.push("allocate");
      assert.equal(options.webPreferences.sandbox, true);
      this.webContents = { id: 2, session: {}, isDestroyed: () => false,
        close() { throw new Error("close not admitted by this fixture"); } };
    }
    setBounds(bounds) { assert.deepEqual({ ...bounds }, { x: 1001, y: 701, width: 1000, height: 700 }); order.push("bounds"); }
    setVisible(value) { assert.equal(value, true); order.push("offscreen-visible"); }
  }
  const allowed = new Set(["node:fs", "node:path", "node:crypto", "./atomic-file.cjs",
    "./browser-helper-verifier.cjs", "./process-tree.cjs", "./cdp-input.cjs", "./browser-state.cjs"]);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../electron/browser-host.cjs"), "utf8"), {
    module, Error, AggregateError, Buffer, URL,
    setTimeout() { return 1; }, clearTimeout() {},
    require(name) { if (name === "electron") return { WebContentsView: InertView };
      assert(allowed.has(name), name); return denied; }
  }, { filename: "actual-browser-host.cjs" });
  const host = Object.create(module.exports.BrowserHost.prototype), previous = { webContents: { id: 1, session: {} } };
  Object.assign(host, {
    turnTabs: new Map(), manualOperation: null, manualAuthSafeMode: true, view: previous,
    state: { authenticated: true, authState: "AUTH_READY" }, turnAdmissionReadyAt: 0,
    bounds: { x: 0, y: 0, width: 1, height: 1 },
    window: { getContentSize: () => [1000, 700], contentView: { addChildView(view) { assert.equal(view, allocations[0]); order.push("attach");
      if (attachFailure) throw attachFailure; } } },
    activateHomeSurface() {}, async readComposerText() { return ""; }, syncViewVisibility() {}, snapshot() { return {}; },
    publishState() {}, writeDescriptor() {}, logger: { info() {}, warn() {}, error() {} },
    bindWebContents() { assert.equal(this.view, allocations[0]); order.push("bind"); }
  });
  return { host, previous, allocations, order,
    recover: () => host.recoverBrowserSession("creation-handoff", 1, 1, "browser_transport_failure") };
}
test("allocated replacement remains with original host when attachment fails before factory returns", async () => {
  const primary = new Error("attachment outcome unknown"), f = fixture({ attachFailure: primary });
  const failure = await f.recover().catch(error => error), repeated = await f.recover().catch(error => error);
  const observed = { primary: failure.errors?.[0] === primary, cause: failure.cause === primary,
    previousKept: failure.recoveryViews?.previousView === f.previous,
    replacementKept: failure.recoveryViews?.replacement === f.allocations[0],
    currentViewKept: f.host.view === f.allocations[0], same: repeated === failure,
    retained: f.host.manualOperationFailure === failure, allocations: f.allocations.length,
    lock: f.host.manualOperation, ready: f.host.turnAdmissionReadyAt };
  console.log(JSON.stringify(observed));
  assert.deepEqual(observed, { primary: true, cause: true, previousKept: true,
    replacementKept: true, currentViewKept: true, same: true, retained: true,
    allocations: 1, lock: "browser session recovery", ready: 0 });
  assert.deepEqual(f.order, ["allocate", "attach"]);
});
test("ordinary home factory returns the same allocated view after attachment geometry and binding", () => {
  const f = fixture(), result = f.host.createHomeBrowserInstance();
  assert.equal(result, f.allocations[0]); assert.equal(f.host.view, result);
  assert.deepEqual(f.order, ["allocate", "attach", "bounds", "offscreen-visible", "bind"]);
  assert.equal(f.allocations.length, 1); assert.equal(f.host.manualOperation, null);
});
