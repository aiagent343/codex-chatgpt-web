"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
function fixture(outcome) {
  const calls = [], startupFailure = Object.freeze(new Error("synthetic startup cleanup settlement unproved"));
  const previous = Object.freeze({ browserHost: "launcher", mode: "browser-only", revision: "previous" });
  const replacement = Object.freeze({ browserHost: "launcher", mode: "browser-only", revision: "replacement" });
  const state = { config: previous, live: false, restoredWhileLive: false };
  const checkpoint = Object.freeze({ fixture: "configured-post-start-checkpoint" });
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
      calls.push("capture"); assert.equal(snapshot.owner, "launcher");
      assert.equal(snapshot.serialized, JSON.stringify(previous)); return checkpoint;
    },
    setupCheckpointChanged(value) { assert.equal(value, checkpoint); calls.push("changed"); return true; },
    restoreSetupCheckpoint(value) {
      assert.equal(value, checkpoint); calls.push("restore");
      state.restoredWhileLive = state.live; state.config = previous;
    },
    async run(name, args) {
      assert.equal(name, "post-start-setup"); assert.deepEqual(args, ["setup"]);
      calls.push("command"); state.config = replacement; return commandResult;
    },
    publishOperation() { calls.push("publish"); },
    supervisor: {
      readSetupConfig() { calls.push("read-setup"); return state.config; },
      readConfig() { calls.push("read-config"); return state.config; },
      async stopForSetup(reason) {
        calls.push("stop"); assert.equal(reason, "setup:post-start-setup");
        // Any second stop would repeat a lifecycle action without new evidence.
        assert.equal(calls.filter(x => x === "stop").length, 1);
        return { status: "stopped" };
      },
      async startIfConfigured() {
        calls.push("start"); state.live = true;
        if (calls.filter(x => x === "start").length > 1) return { status: "ready" };
        if (outcome === "throw") throw startupFailure;
        return outcome === "ready" ? { status: "ready" }
          : { status: "external", detail: "synthetic cleanup settlement unproved" };
      },
      clearState: deny,
    },
  });
  return { host, calls, startupFailure, commandResult, state, replacement };
}
const emit = (name, value) => console.log(name + " " + Buffer.from(JSON.stringify(value)).toString("base64"));
async function failed(f) {
  return f.host.runSetup("post-start-setup", ["setup"], {}).then(() => assert.fail("must reject"), error => error);
}
function observation(f) {
  return {
    stops: f.calls.filter(x => x === "stop").length,
    starts: f.calls.filter(x => x === "start").length,
    restores: f.calls.filter(x => x === "restore").length,
    restoredWhileLive: f.state.restoredWhileLive,
    replacementPreserved: f.state.config === f.replacement,
    currentOperation: f.host.currentOperation(),
    lifecycleCleared: f.host.lifecycleOperation === null, calls: f.calls,
  };
}
test("actual configured external startup cannot authorize rollback or another lifecycle action", async () => {
  const f = fixture("external"), error = await failed(f), result = observation(f);
  emit("CONFIGURED_START_UNPROVED", result);
  assert.equal(result.restores, 0, "unproved startup settlement cannot authorize checkpoint writes");
  assert.equal(result.starts, 1); assert.equal(result.stops, 1);
  assert.equal(result.restoredWhileLive, false); assert(result.replacementPreserved && result.lifecycleCleared);
  assert.equal(result.currentOperation, "previous runtime operation settlement unproved");
  assert.match(error.message, /launcher-owned runtime is external/);
});
test("actual configured thrown startup failure retains its identity and exclusion", async () => {
  const f = fixture("throw"), error = await failed(f), result = observation(f);
  assert.equal(error, f.startupFailure);
  assert.equal(result.restores, 0); assert.equal(result.starts, 1); assert.equal(result.stops, 1);
  assert(result.replacementPreserved && result.lifecycleCleared);
  assert.equal(result.currentOperation, "previous runtime operation settlement unproved");
  emit("CONFIGURED_START_THROWN", { exactFailureRetained: true, ...result });
});
test("actual configured ready startup keeps command result and releases normal operation", async () => {
  const f = fixture("ready"), result = await f.host.runSetup("post-start-setup", ["setup"], {});
  assert.equal(result, f.commandResult);
  assert.deepEqual(f.calls, ["read-setup", "read-config", "capture", "stop", "command", "start"]);
  assert.equal(f.host.currentOperation(), null);
  emit("CONFIGURED_START_READY", { exactResultRetained: true, stops: 1, starts: 1, restores: 0, nativeActions: 0 });
});
