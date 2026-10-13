"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
function fixture(mode) {
  const calls = [], primary = Object.freeze(new Error("synthetic known setup failure"));
  const stopFailure = Object.freeze(new Error("synthetic rollback stop unproved"));
  const restoreFailure = Object.freeze(new Error("synthetic checkpoint restore failure"));
  const snapshot = Object.freeze({ configured: false, owner: "launcher", serialized: null });
  const checkpoint = Object.freeze({ fixture: "checkpoint" });
  const state = { configuration: "incomplete-install", ownership: "retained" };
  const deny = () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); };
  const denied = new Proxy({}, { get: () => deny });
  const context = vm.createContext({
    module: { exports: {} }, Error, AggregateError, Buffer,
    process: Object.freeze({ platform: "win32", env: Object.freeze({}) }),
    setTimeout: deny, clearTimeout: deny,
    require(name) {
      assert(["node:path", "node:fs", "node:os", "node:crypto", "node:child_process",
        "./atomic-file.cjs", "./runtime-command.cjs", "./logging.cjs", "./process-tree.cjs",
        "./codex-binary-authority.cjs", "./codex-cli-launcher.cjs"].includes(name), name);
      return denied;
    },
  });
  new vm.Script(fs.readFileSync(path.join(__dirname, "../electron/runtime.cjs"), "utf8"),
    { filename: "actual-runtime.cjs" }).runInContext(context);
  const host = Object.create(context.module.exports.RuntimeHost.prototype);
  Object.assign(host, {
    active: null, activeChild: null, lifecycleOperation: null,
    runtimeConfigSnapshot() { calls.push("snapshot"); return snapshot; },
    captureSetupCheckpoint(value) { assert.equal(value, snapshot); calls.push("capture"); return checkpoint; },
    setupCheckpointChanged(value) { assert.equal(value, checkpoint); calls.push("changed"); return true; },
    restoreSetupCheckpoint(value) {
      assert.equal(value, checkpoint); calls.push("restore");
      if (mode === "restore-failure") throw restoreFailure;
      state.configuration = "previous";
    },
    // This is a command-result delegate, not a claim of native process settlement.
    async run(name, args) { assert.equal(name, "first-setup"); assert.deepEqual(args, ["setup"]); calls.push("command"); throw primary; },
    publishOperation() { calls.push("publish"); },
    supervisor: {
      async stopForSetup(reason) {
        calls.push(reason);
        assert(["setup:first-setup", "rollback-first-setup"].includes(reason));
        if (reason === "rollback-first-setup" && mode === "stop-failure") throw stopFailure;
        return { status: "stopped" };
      },
      clearState() { calls.push("clear"); state.ownership = "cleared"; },
      async startIfConfigured() { calls.push("start"); return { status: "not-configured" }; },
    },
  });
  return { host, calls, primary, stopFailure, restoreFailure, state };
}
function includesError(root, wanted, seen = new Set()) {
  if (root === wanted) return true;
  if (!root || typeof root !== "object" || seen.has(root)) return false;
  seen.add(root);
  return includesError(root.cause, wanted, seen)
    || (Array.isArray(root.errors) && root.errors.some(error => includesError(error, wanted, seen)));
}
const emit = (name, value) => console.log(name + " " + Buffer.from(JSON.stringify(value)).toString("base64"));
async function execute(f) {
  return f.host.runSetup("first-setup", ["setup"], {}).then(() => assert.fail("must reject"), error => error);
}
test("actual first rollback stop failure forbids restore clear and recovery", async () => {
  const f = fixture("stop-failure"), failure = await execute(f);
  const result = {
    restoreCalls: f.calls.filter(x => x === "restore").length,
    clearCalls: f.calls.filter(x => x === "clear").length,
    recoveryCalls: f.calls.filter(x => x === "start").length,
    primaryRetained: includesError(failure, f.primary),
    stopFailureRetained: includesError(failure, f.stopFailure),
    configurationPreserved: f.state.configuration === "incomplete-install",
    ownershipPreserved: f.state.ownership === "retained",
    lifecycleCleared: f.host.lifecycleOperation === null,
    calls: f.calls,
  };
  emit("ROLLBACK_STOP", result);
  assert.equal(result.restoreCalls, 0, "failed stop must not authorize checkpoint restoration");
  assert.equal(result.clearCalls, 0); assert.equal(result.recoveryCalls, 0);
  assert(result.primaryRetained && result.stopFailureRetained);
  assert(result.configurationPreserved && result.ownershipPreserved && result.lifecycleCleared);
});
test("actual first rollback restore failure retains state and both failures", async () => {
  const f = fixture("restore-failure"), failure = await execute(f);
  const result = {
    restoreCalls: f.calls.filter(x => x === "restore").length,
    clearCalls: f.calls.filter(x => x === "clear").length,
    recoveryCalls: f.calls.filter(x => x === "start").length,
    primaryRetained: includesError(failure, f.primary),
    restoreFailureRetained: includesError(failure, f.restoreFailure),
    ownershipPreserved: f.state.ownership === "retained",
  };
  emit("ROLLBACK_RESTORE", result);
  assert.equal(result.restoreCalls, 1); assert.equal(result.clearCalls, 0); assert.equal(result.recoveryCalls, 0);
  assert(result.primaryRetained && result.restoreFailureRetained && result.ownershipPreserved);
  assert.equal(f.host.lifecycleOperation, null);
});
test("actual first rollback successful delegates keep ordered recovery and original failure", async () => {
  const f = fixture("success"), failure = await execute(f);
  assert.match(failure.message, /synthetic known setup failure; incomplete first-time setup was rolled back/);
  assert.deepEqual(f.calls, ["snapshot", "capture", "setup:first-setup", "command", "changed", "rollback-first-setup", "restore", "clear", "snapshot", "start", "publish"]);
  assert.equal(f.state.configuration, "previous"); assert.equal(f.state.ownership, "cleared");
  assert.equal(f.host.lifecycleOperation, null);
  emit("ROLLBACK_SUCCESS", { orderPreserved: true, recoveryCalls: 1, setupStillRejected: true, nativeActions: 0 });
});
