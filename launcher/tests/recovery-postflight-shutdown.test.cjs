"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { fixture, settle } = require("../../tests/provider-shutdown-handoff.test.cjs");
const readiness = require("../electron/recovery-service-readiness.cjs");

test("actual install postflight rejects a closing passive Provider before later install gates", async () => {
  const provider = await fixture({ startupMode: "recovery-dependency" });
  let externalCalls = 0;
  const forbidden = () => { externalCalls++; throw new Error("UNADMITTED_INSTALL_OR_NATIVE_IO"); };
  const denied = new Proxy(Object.create(null), { get: () => forbidden });
  const allowed = new Set(["node:fs", "node:path", "node:crypto", "./install-integrity.cjs",
    "./windows-installer-lifecycle.cjs", "./system-browser-ownership.cjs", "./recovery-checkpoint.cjs",
    "./windows-recovery-startup-adapters.cjs", "./windows-recovery-owner-controller.cjs"]);
  const context = vm.createContext({ module: { exports: {} }, Error, AggregateError, Date,
    require(name) {
      if (name === "./recovery-startup-policy.cjs") return {
        RECOVERY_DEPENDENCY: "BROWSER_RECOVERY_DEPENDENCY", DEFERRED_STARTUP: "DEFER_BROWSER_RECOVERY" };
      if (name === "./recovery-service-readiness.cjs") return readiness;
      assert(allowed.has(name), name); return denied;
    } });
  new vm.Script(fs.readFileSync(path.join(__dirname, "../electron/windows-install-controller.cjs"), "utf8"),
    { filename: "windows-install-controller.cjs" }).runInContext(context);
  async function sample() {
    return { observedAtMs: Date.now(), providerHttpStatus: 200, workbenchHttpStatus: 200,
      provider: await provider.health(), workbench: {
        service: "codex-web-workbench", status: "degraded", startupMode: "recovery-dependency",
        pid: 1, uptime: 0, acceptingTurns: false, executionAuthority: "app_server", appServerMode: "execution_authority",
        activeTurns: 0, activeMissions: 0, activeRecoveries: 0, staleLeases: 0, orphanAttempts: 0 } };
  }
  async function gate() {
    context.sampleInput = { recoveryServiceHealth: { samples: [await sample(), await sample()] } };
    context.syntheticHandoff = { status: "DEFERRED_PENDING_LIVE_BROWSER_RECOVERY", requestCount: 0,
      servicePid: 1, serviceCreatedAtMs: Date.now() - 1000 };
    try {
      // Original lexical function of the fully evaluated module, not an extracted
      // or reimplemented function. Never run the install transaction or forge its gates.
      vm.runInContext('assertPostflight(sampleInput, {}, "BROWSER_RECOVERY_DEPENDENCY", false, syntheticHandoff)', context);
      return "UNEXPECTED_INSTALL_PASS";
    } catch (error) { return error.code; }
  }
  const idleResult = await gate();
  assert.equal(idleResult, "install_readiness_failed", "idle health must not fake full installation proof");
  assert.equal((await provider.request("/admin/shutdown")).status, 200);
  const closingResult = await gate();
  const providerShutdownState = (await provider.health()).shutdown_state;
  for (const callback of provider.timers.splice(0)) callback();
  await settle();
  console.log("RECOVERY_POSTFLIGHT_SHUTDOWN", JSON.stringify({ idleResult, closingResult,
    providerShutdownState, externalCalls, scope: "original Provider -> original controller postflight -> original readiness guard; no install" }));
  assert.equal(closingResult, "recovery_service_readiness_unproved",
    "closing health must be rejected before independent installation/provenance gates");
  assert.equal(externalCalls, 0);
});
