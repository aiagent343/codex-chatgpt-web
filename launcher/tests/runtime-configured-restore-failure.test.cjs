"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
function fixture(restoreFails) {
  const calls = [], primary = Object.freeze(new Error("synthetic configured setup failure"));
  const restoreFailure = Object.freeze(new Error("synthetic ancillary checkpoint restoration failed"));
  const previous = Object.freeze({ browserHost: "launcher", mode: "browser-only", revision: "previous" });
  const replacement = Object.freeze({ browserHost: "launcher", mode: "browser-only", revision: "replacement" });
  const state = { config: previous, ancillary: "previous", runtimeStartedWithPartialCheckpoint: false };
  const checkpoint = Object.freeze({ fixture: "configured-checkpoint" });
  const deny = () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); };
  const denied = new Proxy({}, { get: () => deny });
  const context = vm.createContext({
    module: { exports: {} }, Error, AggregateError, Buffer, structuredClone,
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
    active: null, activeChild: null, lifecycleOperation: null, platform: "win32",
    captureSetupCheckpoint(snapshot) {
      calls.push("capture"); assert.equal(snapshot.configured, true);
      assert.equal(snapshot.owner, "launcher"); assert.equal(snapshot.serialized, JSON.stringify(previous));
      return checkpoint;
    },
    setupCheckpointChanged(value) { assert.equal(value, checkpoint); calls.push("changed"); return true; },
    restoreSetupCheckpoint(value) {
      assert.equal(value, checkpoint); calls.push("restore");
      // Explicit partial-file-restoration delegate: main config may already match,
      // while another checkpoint file failed. No real file is restored here.
      state.config = previous;
      if (restoreFails) throw restoreFailure;
      state.ancillary = "previous";
    },
    async run(name, args) {
      assert.equal(name, "configured-setup"); assert.deepEqual(args, ["setup"]);
      calls.push("command"); state.config = replacement; state.ancillary = "replacement";
      // Known command-result delegate, not real process settlement evidence.
      throw primary;
    },
    publishOperation(value) { calls.push("publish"); assert.equal(value.status, "failed"); },
    supervisor: {
      readSetupConfig() { calls.push("read-setup"); return state.config; },
      readConfig() { calls.push("read-config"); return state.config; },
      async stopForSetup(reason) { assert.equal(reason, "setup:configured-setup"); calls.push("stop"); },
      async startIfConfigured() {
        calls.push("start");
        state.runtimeStartedWithPartialCheckpoint = state.ancillary !== "previous";
        return { status: "ready" };
      },
      clearState: deny,
    },
  });
  return { host, calls, primary, restoreFailure, state, previous };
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
  return f.host.runSetup("configured-setup", ["setup"], {}).then(() => assert.fail("must reject"), error => error);
}
test("actual configured partial restore failure forbids compensation despite matching main config", async () => {
  const f = fixture(true), failure = await execute(f);
  const result = {
    restorationCalls: f.calls.filter(x => x === "restore").length,
    recoveryCalls: f.calls.filter(x => x === "start").length,
    mainConfigurationRestored: f.state.config === f.previous,
    ancillaryStillUnrestored: f.state.ancillary === "replacement",
    runtimeStartedWithPartialCheckpoint: f.state.runtimeStartedWithPartialCheckpoint,
    primaryRetained: includesError(failure, f.primary),
    restorationFailureRetained: includesError(failure, f.restoreFailure),
    lifecycleCleared: f.host.lifecycleOperation === null,
    calls: f.calls,
  };
  emit("CONFIGURED_RESTORE_FAILURE", result);
  assert.equal(result.recoveryCalls, 0, "incomplete checkpoint must not authorize previous-runtime recovery");
  assert.equal(result.restorationCalls, 1);
  assert(result.mainConfigurationRestored && result.ancillaryStillUnrestored);
  assert.equal(result.runtimeStartedWithPartialCheckpoint, false);
  assert(result.primaryRetained && result.restorationFailureRetained && result.lifecycleCleared);
});
test("actual configured completed restore retains ordered recovery and failed setup result", async () => {
  const f = fixture(false), failure = await execute(f);
  assert.match(failure.message, /synthetic configured setup failure/);
  assert.deepEqual(f.calls, ["read-setup", "read-config", "capture", "stop", "command", "changed", "restore", "read-setup", "read-config", "start", "publish"]);
  assert.equal(f.state.config, f.previous); assert.equal(f.state.ancillary, "previous");
  assert.equal(f.state.runtimeStartedWithPartialCheckpoint, false); assert.equal(f.host.lifecycleOperation, null);
  emit("CONFIGURED_RESTORE_SUCCESS", { orderPreserved: true, recoveryCalls: 1, setupStillRejected: true, nativeActions: 0 });
});

