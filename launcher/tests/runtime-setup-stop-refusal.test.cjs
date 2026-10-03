"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
function fixture(stopFails) {
  const calls = [], stopFailure = Object.freeze(new Error("synthetic initial stop refused"));
  const config = Object.freeze({ browserHost: "launcher", mode: "browser-only", revision: "previous" });
  const checkpoint = Object.freeze({ fixture: "captured-before-stop" });
  const commandResult = Object.freeze({ code: 0, stdout: "synthetic setup result", stderr: "" });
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
      assert.equal(snapshot.owner, "launcher"); assert.equal(snapshot.serialized, JSON.stringify(config));
      return checkpoint;
    },
    setupCheckpointChanged(value) { assert.equal(value, checkpoint); calls.push("changed"); return false; },
    restoreSetupCheckpoint(value) { assert.equal(value, checkpoint); calls.push("restore"); },
    // Commands, stops and starts below are explicit delegates, not real processes.
    async run(name, args) {
      assert.equal(name, "stop-boundary-setup"); assert.deepEqual(args, ["setup"]);
      calls.push("command"); return commandResult;
    },
    publishOperation() { calls.push("publish"); },
    supervisor: {
      readSetupConfig() { calls.push("read-setup"); return config; },
      readConfig() { calls.push("read-config"); return config; },
      async stopForSetup(reason) {
        assert.equal(reason, "setup:stop-boundary-setup"); calls.push("stop");
        if (stopFails) throw stopFailure;
        return { status: "stopped" };
      },
      async startIfConfigured() { calls.push("start"); return { status: "ready" }; },
      clearState: deny,
    },
  });
  return { host, calls, stopFailure, commandResult };
}
const emit = (name, value) => console.log(name + " " + Buffer.from(JSON.stringify(value)).toString("base64"));
test("actual initial stop refusal cannot authorize rollback or recovery before setup", async () => {
  const f = fixture(true);
  const failure = await f.host.runSetup("stop-boundary-setup", ["setup"], {}).then(() => assert.fail("must reject"), error => error);
  const result = {
    commandCalls: f.calls.filter(x => x === "command").length,
    checkpointChecks: f.calls.filter(x => x === "changed").length,
    restorationCalls: f.calls.filter(x => x === "restore").length,
    recoveryCalls: f.calls.filter(x => x === "start").length,
    exactStopFailureRetained: failure === f.stopFailure,
    lifecycleCleared: f.host.lifecycleOperation === null,
    calls: f.calls,
  };
  emit("INITIAL_STOP_REFUSED", result);
  assert.equal(result.commandCalls, 0);
  assert.equal(result.restorationCalls, 0, "refused stop before setup cannot authorize file rollback");
  assert.equal(result.recoveryCalls, 0); assert.equal(result.checkpointChecks, 0);
  assert(result.exactStopFailureRetained && result.lifecycleCleared);
});
test("actual successful initial stop preserves setup result and ordered startup", async () => {
  const f = fixture(false), result = await f.host.runSetup("stop-boundary-setup", ["setup"], {});
  assert.equal(result, f.commandResult);
  assert.deepEqual(f.calls, ["read-setup", "read-config", "capture", "stop", "command", "start"]);
  assert.equal(f.host.lifecycleOperation, null);
  emit("INITIAL_STOP_ACCEPTED", { resultIdentityRetained: true, commandCalls: 1, startCalls: 1, restorationCalls: 0, nativeActions: 0 });
});

