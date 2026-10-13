"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { EventEmitter } = require("node:events");
const source = fs.readFileSync(path.join(__dirname, "../electron/browser-host.cjs"), "utf8");
const temporary = "https://chatgpt.com/?temporary-chat=true";
const newEvents = new Set(["browser.session_recovery_navigation_completed", "browser.session_recovery_probe_timing"]);
function fixture({ navMs = 0, readyAfterMs = 0, navError, revoke, signedOut, throwDiagnostics = false, attempts = 1 } = {}) {
  let now = 1000, inspectionEpoch = 0, creates = 0, navigations = 0, probes = 0;
  const records = [], module = { exports: {} };
  class ClockDate extends Date { static now() { return now; } }
  const denied = new Proxy({}, { get: () => () => { throw new Error("UNADMITTED_SIDE_EFFECT"); } });
  vm.runInNewContext(source, {
    module, Error, AggregateError, Buffer, URL, Date: ClockDate,
    setTimeout(done, delay) { if (delay <= 200) { now += delay; queueMicrotask(done); } return 1; }, clearTimeout() {},
    require(name) { assert(["node:fs", "node:path", "node:crypto", "electron", "./atomic-file.cjs",
      "./browser-helper-verifier.cjs", "./process-tree.cjs", "./cdp-input.cjs", "./browser-state.cjs"].includes(name)); return denied; },
  });
  class Contents extends EventEmitter {
    constructor(id) { super(); this.id = id; this.destroyed = false; this.session = {}; }
    isDestroyed() { return this.destroyed; }
    getURL() { return temporary; }
    close() { this.destroyed = true; this.emit("destroyed"); }
    async loadURL() { navigations++; now += navMs; inspectionEpoch = now; if (navError) throw navError; }
  }
  const previous = { webContents: new Contents(1) }, replacement = { webContents: new Contents(2) };
  const record = (event, detail) => {
    if (newEvents.has(event) && throwDiagnostics) throw new Error("diagnostic sink unavailable");
    records.push({ event, detail: JSON.parse(JSON.stringify(detail)) });
  };
  const host = Object.assign(Object.create(module.exports.BrowserHost.prototype), {
    view: previous, state: { authState: "AUTH_READY", authenticated: true, url: "PRIVATE_URL_SENTINEL", title: "PRIVATE_TITLE_SENTINEL", message: "PRIVATE_BODY_SENTINEL" },
    manualAuthSafeMode: true, manualOperation: null, turnTabs: new Map(), destroyed: false,
    sessionRecoveryNavigationDelaysMs: Array(attempts).fill(0), window: { contentView: { removeChildView() {} } },
    activateHomeSurface() {}, async readComposerText() { return ""; },
    createHomeBrowserInstance() { creates++; this.view = replacement; return replacement; },
    async probeAuthentication() {
      probes++;
      this.state.authenticated = now - inspectionEpoch >= readyAfterMs;
      this.state.status = this.state.authenticated ? "ready" : "loading";
      if (revoke || signedOut) { this.state.authState = "MANUAL_AUTH_REQUIRED"; this.state.authenticated = false; }
      if (signedOut) this.state.status = "signed-out";
      return this.state;
    },
    logger: { info: record, warn: record, error: record }, snapshot() { return { ...this.state }; },
    syncViewVisibility() {}, publishState() {}, writeDescriptor() {},
  });
  return { host, previous, records, newRecords: () => records.filter(r => newEvents.has(r.event)),
    counts: () => ({ creates, navigations, probes }),
    run: () => host.recoverBrowserSession("phase-fixture", 1, 1, "model_response_failure") };
}
function timing(f) { return f.newRecords().find(r => r.event.endsWith("probe_timing")).detail; }
test("slow navigation is separated from a promptly ready page, not called an inspection timeout", async () => {
  const f = fixture({ navMs: 12000 });
  assert.equal((await f.run()).instance_reset, true);
  const t = timing(f);
  assert.equal(t.stage, "validated"); assert.equal(t.outcome, "ready");
  assert.equal(t.navigationElapsedMs, 12000); assert.equal(t.inspectionElapsedMs, 0); assert.equal(t.elapsedMs, 12000);
  assert.equal(f.counts().navigations, 1);
});
test("post-navigation delayed hydration is attributed to inspection", async () => {
  const f = fixture({ navMs: 200, readyAfterMs: 4800 });
  assert.equal((await f.run()).instance_reset, true);
  const t = timing(f);
  assert.equal(t.navigationElapsedMs, 200); assert.equal(t.inspectionElapsedMs, 4800); assert.equal(t.elapsedMs, 5000);
  assert.equal(t.stage, "validated"); assert.equal(f.counts().probes, 25);
});
test("unready page records phase before rollback without admitting recovery or extra attempts", async () => {
  const f = fixture({ navMs: 12000, readyAfterMs: Infinity });
  await assert.rejects(f.run(), /not ready after 8 seconds/);
  const t = timing(f);
  assert.equal(t.stage, "inspection"); assert.equal(t.outcome, "failed");
  assert.equal(t.navigationElapsedMs, 12000); assert.equal(t.inspectionElapsedMs, 8000); assert.equal(t.elapsedMs, 20000);
  assert.equal(t.authenticated, false); assert.equal(t.pageLoading, true); assert.equal(t.signedOut, false);
  assert.equal(f.host.view, f.previous); assert.equal(f.host.turnAdmissionReadyAt, 0); assert.equal(f.counts().navigations, 1);
});
test("navigation failure never invents inspection duration or duplicates its original error", async () => {
  const original = new Error("PRIVATE_ERROR_SENTINEL"), f = fixture({ navMs: 13000, navError: original });
  assert.equal(await f.run().catch(e => e), original);
  const t = timing(f);
  assert.equal(t.stage, "navigation"); assert.equal(t.navigationElapsedMs, null); assert.equal(t.inspectionElapsedMs, null);
  assert.equal(t.elapsedMs, 13000); assert.equal(f.counts().probes, 0);
  assert(!JSON.stringify(f.newRecords()).includes("SENTINEL"));
});
for (const kind of ["revoke", "signedOut"]) {
  test(kind + " retains failed manual-auth evidence before rollback", async () => {
    const f = fixture({ [kind]: true });
    await assert.rejects(f.run(), /authentication must be confirmed/);
    const t = timing(f);
    assert.equal(t.stage, "inspection"); assert.equal(t.outcome, "failed"); assert.equal(t.manualAuthConfirmed, false);
    assert.equal(t.authenticated, false); assert.equal(t.signedOut, kind === "signedOut");
    assert.equal(f.host.turnAdmissionReadyAt, 0);
  });
}
test("new diagnostic sink failures cannot change success or replace navigation failure", async () => {
  const success = fixture({ throwDiagnostics: true });
  assert.equal((await success.run()).instance_reset, true);
  const original = new Error("navigation failed"), failure = fixture({ navError: original, throwDiagnostics: true });
  assert.equal(await failure.run().catch(e => e), original);
  assert.equal(failure.host.view, failure.previous);
});
test("diagnostics are fixed-shape and bounded by existing attempts; no private page fields", async () => {
  const f = fixture({ readyAfterMs: Infinity, attempts: 3 });
  await assert.rejects(f.run(), /not ready after 8 seconds/);
  const records = f.newRecords(); assert.equal(records.length, 6);
  assert.deepEqual(f.counts(), { creates: 1, navigations: 3, probes: 123 });
  assert(!JSON.stringify(records).includes("SENTINEL"));
  for (const r of records) {
    assert.deepEqual(Object.keys(r.detail).sort(), (r.event.endsWith("navigation_completed")
      ? ["traceId", "probe", "navigationElapsedMs"]
      : ["traceId", "probe", "stage", "outcome", "elapsedMs", "navigationElapsedMs", "inspectionElapsedMs", "authenticated", "manualAuthConfirmed", "pageLoading", "signedOut", "replacementCurrent", "hostDestroyed"]).sort());
  }
});
