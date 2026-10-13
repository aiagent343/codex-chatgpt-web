"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { EventEmitter } = require("node:events");
function fixture(failingPort) {
  const calls = [], operations = [];
  const denied = () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); };
  const deniedDependency = new Proxy({}, { get: () => denied });
  const failure = Object.freeze(new Error("synthetic start report failed"));
  const child = Object.assign(new EventEmitter(), {
    pid: 37, exitCode: null, signalCode: null, stdout: new EventEmitter(), stderr: new EventEmitter(),
  });
  const context = vm.createContext({
    module: { exports: {} }, Buffer, Error, AggregateError,
    process: Object.freeze({ platform: "win32", env: Object.freeze({}) }),
    setTimeout: denied, clearTimeout: denied,
    require(name) {
      if (name === "node:path") return path.posix;
      if (name === "node:child_process") return { spawn() {
        calls.push("spawn-delegate");
        queueMicrotask(() => { child.exitCode = 0; child.emit("close", 0, null); });
        return child;
      } };
      if (name === "./logging.cjs") return { redactText: value => value };
      if (name === "./process-tree.cjs") return { DETACH_OWNED_CHILD: false, terminateOwnedProcessTree: denied };
      assert(["node:fs", "node:os", "node:crypto", "./atomic-file.cjs", "./runtime-command.cjs",
        "./codex-binary-authority.cjs", "./codex-cli-launcher.cjs"].includes(name), name);
      return deniedDependency;
    },
  });
  new vm.Script(fs.readFileSync(path.join(__dirname, "../electron/runtime.cjs"), "utf8"),
    { filename: "actual-runtime.cjs" }).runInContext(context);
  const host = Object.create(context.module.exports.RuntimeHost.prototype);
  const snapshot = { configured: true, owner: "launcher", serialized: "fixture" };
  Object.assign(host, {
    active: null, activeChild: null, lifecycleOperation: null,
    runtimeConfigSnapshot: () => snapshot, captureSetupCheckpoint: () => [],
    command(args) { calls.push("command-delegate"); return { executable: "never-executed", args, cwd: "fixture" }; },
    logger: {
      info(event) {
        calls.push(event);
        if (failingPort === "logger" && event === "runtime.operation_started") throw failure;
      },
      warn: denied, error(event) { calls.push(event); },
    },
    publishOperation(operation) {
      operations.push(operation); calls.push("publish-" + operation.status);
      if (failingPort === "operation" && operation.status === "running") throw failure;
    },
    supervisor: {
      async stopForSetup() { calls.push("stop-delegate"); },
      async startIfConfigured() { calls.push("start-delegate"); return { status: "ready" }; },
    },
  });
  // runSetup, run, checkpoint checking/restoring and restorePreviousRuntime
  // are the actual exported implementations; no RuntimeHost constructor runs.
  return { host, calls, operations, failure };
}
function emit(name, value) {
  console.log(name + " " + Buffer.from(JSON.stringify(value)).toString("base64"));
}
test("actual setup start notification failure clears only its own active lock", async () => {
  const f = fixture("operation");
  const failure = await f.host.runSetup("setup-core", ["setup"], {}).then(
    () => assert.fail("must reject"), error => error);
  const observation = {
    active: f.host.active, lifecycle: f.host.lifecycleOperation, currentOperation: f.host.currentOperation(),
    child: f.host.activeChild, commandCalls: f.calls.filter(x => x === "command-delegate").length,
    spawnCalls: f.calls.filter(x => x === "spawn-delegate").length,
    stopCalls: f.calls.filter(x => x === "stop-delegate").length,
    existingRecoveryCalls: f.calls.filter(x => x === "start-delegate").length,
    failurePreserved: failure.message === f.failure.message,
    order: f.calls,
  };
  emit("START_SETUP", observation);
  assert.equal(observation.active, null, "pre-dispatch reporting failure must release the local active lock");
  assert.equal(observation.lifecycle, null); assert.equal(observation.currentOperation, null);
  assert.equal(observation.child, null); assert.equal(observation.commandCalls, 0); assert.equal(observation.spawnCalls, 0);
  assert.equal(observation.stopCalls, 1); assert.equal(observation.existingRecoveryCalls, 1);
  assert.equal(observation.failurePreserved, true);
  assert(f.calls.indexOf("stop-delegate") < f.calls.indexOf("publish-running"));
  assert(f.calls.indexOf("start-delegate") > f.calls.indexOf("runtime.operation_failed"));
});
test("actual run start logger failure releases lock and retains original cause without dispatch", async () => {
  const f = fixture("logger");
  const failure = await f.host.run("doctor", ["doctor"]).then(
    () => assert.fail("must reject"), error => error);
  assert.equal(failure.cause, f.failure);
  assert.equal(f.host.active, null); assert.equal(f.host.currentOperation(), null);
  assert.equal(f.host.activeChild, null);
  assert.deepEqual(f.calls, ["publish-running", "runtime.operation_started", "runtime.operation_failed", "publish-failed"]);
  emit("START_LOGGER", { activeReleased: true, causePreserved: true, commandCalls: 0, spawnCalls: 0, recoveryCalls: 0 });
});
test("actual setup normal start keeps existing order and single fake child dispatch", async () => {
  const f = fixture();
  const result = await f.host.runSetup("setup-core", ["setup"], {});
  assert.equal(result.code, 0); assert.equal(f.host.currentOperation(), null);
  assert.deepEqual(f.calls, ["stop-delegate", "publish-running", "runtime.operation_started", "command-delegate",
    "spawn-delegate", "runtime.operation_completed", "publish-completed", "start-delegate"]);
  emit("START_NORMAL", { orderPreserved: true, fakeChildDispatches: 1, nativeActions: 0 });
});

