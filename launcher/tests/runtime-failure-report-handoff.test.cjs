"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { EventEmitter } = require("node:events");
const drain = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };
function fixture({ loggerFails = false, operationFails = false } = {}) {
  const denied = () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); };
  const deniedDependency = new Proxy({}, { get: () => denied });
  const calls = [], timers = new Set(), logs = [], operations = [];
  const primary = Object.freeze(new Error("synthetic failure sk-SYNTHETIC_NOT_REAL_12345"));
  const logFailure = Object.freeze(new Error("synthetic log publisher failure"));
  const operationFailure = Object.freeze(new Error("synthetic operation publisher failure"));
  const child = Object.assign(new EventEmitter(), {
    pid: 31, exitCode: null, signalCode: null, stdout: new EventEmitter(), stderr: new EventEmitter(),
  });
  const fakeFs = {
    readFileSync: () => "", mkdirSync() {}, statSync: () => undefined,
    appendFileSync(_file, value) { logs.push(JSON.parse(value)); },
  };
  // Load the complete exported logger, with only its IO and publish ports replaced.
  const loggingContext = vm.createContext({
    module: { exports: {} }, Error,
    require(name) {
      if (name === "node:fs") return fakeFs;
      if (name === "node:path") return path.posix;
      assert.equal(name, "./atomic-file.cjs"); return { renameAtomicFile: denied };
    },
  });
  new vm.Script(fs.readFileSync(path.join(__dirname, "../electron/logging.cjs"), "utf8"),
    { filename: "actual-logging.cjs" }).runInContext(loggingContext);
  const logging = loggingContext.module.exports;
  const logger = logging.createLogger({ filePath: "/fixture-only/no-real-log", publish(record) {
    if (record.event !== "runtime.operation_failed") return;
    calls.push("failure-log-publish");
    if (loggerFails) throw logFailure;
  } });
  const context = vm.createContext({
    module: { exports: {} }, Buffer, Error, AggregateError,
    process: Object.freeze({ platform: "win32", env: Object.freeze({}) }),
    require(name) {
      if (name === "node:path") return path.posix;
      if (name === "node:child_process") return { spawn() { calls.push("spawn-delegate"); return child; } };
      if (name === "./logging.cjs") return logging;
      if (name === "./process-tree.cjs") return { DETACH_OWNED_CHILD: false, terminateOwnedProcessTree: denied };
      assert(["node:fs", "node:os", "node:crypto", "./atomic-file.cjs", "./runtime-command.cjs",
        "./codex-binary-authority.cjs", "./codex-cli-launcher.cjs"].includes(name), name);
      return deniedDependency;
    },
    setTimeout(fn, ms) { const value = { fn, ms }; timers.add(value); return value; },
    clearTimeout(value) { timers.delete(value); },
  });
  new vm.Script(fs.readFileSync(path.join(__dirname, "../electron/runtime.cjs"), "utf8"),
    { filename: "actual-runtime.cjs" }).runInContext(context);
  const host = Object.create(context.module.exports.RuntimeHost.prototype);
  Object.assign(host, {
    active: null, activeChild: null, lifecycleOperation: null, logger,
    publishOperation(value) {
      operations.push(value);
      if (value.status !== "failed") return;
      calls.push("failure-operation-publish");
      if (operationFails) throw operationFailure;
    },
    command: args => ({ executable: "never-executed", args, cwd: "fixture" }),
    runtimeConfigSnapshot: () => ({ configured: true, owner: "launcher", serialized: "fixture" }),
    captureSetupCheckpoint: () => [], setupCheckpointChanged: denied,
    restoreSetupCheckpoint: denied, restorePreviousRuntime: denied,
    supervisor: { async stopForSetup() { calls.push("stop-delegate"); }, startIfConfigured: denied },
  });
  const start = () => host.runSetup("setup-core", ["setup"], { timeoutMs: 100 });
  const fail = async () => {
    const pending = start().then(() => assert.fail("must reject"), error => error);
    await drain();
    // Unterminated captured output is retained without invoking a streaming reporter.
    child.stdout.emit("data", Buffer.from("captured-output"));
    child.emit("error", primary);
    return pending;
  };
  return { host, child, calls, logs, operations, timers, primary, logFailure, operationFailure, start, fail };
}
function emit(name, value) {
  console.log(name + " " + Buffer.from(JSON.stringify(value)).toString("base64"));
}
async function assertUnknownRetained(f, failure) {
  assert.equal(failure.cause.cause, f.primary);
  assert.equal(failure.cause.code, "runtime_close_unproved");
  assert.equal(failure.cause.details.stdout, "captured-output");
  assert.equal(failure.cause.details.nativeTreeVerified, false);
  assert.equal(f.host.active, null); assert.equal(f.host.lifecycleOperation, null);
  assert(f.host.currentOperation()); assert.equal(f.host.activeChild, f.child);
  assert.equal(f.timers.size, 0);
  const before = [...f.calls];
  await assert.rejects(f.start()); assert.deepEqual(f.calls, before);
  // Do not re-run old close/cleanup cases. This package proves failure-report handoff only.
}
test("actual failure reporting preserves primary and both failing reporters", async () => {
  const f = fixture({ loggerFails: true, operationFails: true });
  const failure = await f.fail();
  const observation = {
    primaryRetained: failure.cause?.cause === f.primary,
    aggregate: failure instanceof AggregateError,
    logFailureRetained: Boolean(failure.errors?.includes(f.logFailure)),
    operationFailureRetained: Boolean(failure.errors?.includes(f.operationFailure)),
    failureLogCalls: f.calls.filter(x => x === "failure-log-publish").length,
    failureOperationCalls: f.calls.filter(x => x === "failure-operation-publish").length,
    unknownStillExcluded: Boolean(f.host.currentOperation()), childRetained: f.host.activeChild === f.child,
    redactedMessage: failure.message === "synthetic failure [runtime-key]",
  };
  emit("REPORT_BOTH", observation);
  assert.equal(observation.primaryRetained, true, "report failure must not replace the original operation failure");
  assert.equal(observation.aggregate, true);
  assert.deepEqual([...failure.errors], [failure.cause, f.logFailure, f.operationFailure]);
  assert.equal(observation.failureLogCalls, 1); assert.equal(observation.failureOperationCalls, 1);
  assert.equal(observation.redactedMessage, true);
  await assertUnknownRetained(f, failure);
});
test("actual failure reporting retains operation publisher failure after healthy logger", async () => {
  const f = fixture({ operationFails: true }); const failure = await f.fail();
  assert(failure instanceof AggregateError);
  assert.deepEqual([...failure.errors], [failure.cause, f.operationFailure]);
  assert.equal(f.logs.filter(x => x.event === "runtime.operation_failed").length, 1);
  assert.equal(f.operations.filter(x => x.status === "failed").length, 1);
  await assertUnknownRetained(f, failure);
  emit("REPORT_OPERATION", { primaryRetained: true, operationFailureRetained: true, loggerRecordOnce: true });
});
test("actual failure reporting keeps existing redacted error contract with healthy reporters", async () => {
  const f = fixture(); const failure = await f.fail();
  assert(failure instanceof Error); assert(!(failure instanceof AggregateError));
  assert.equal(failure.message, "synthetic failure [runtime-key]");
  assert.equal(f.logs.at(-1).detail.message, failure.message);
  assert.equal(f.operations.at(-1).message, failure.message);
  await assertUnknownRetained(f, failure);
  emit("REPORT_HEALTHY", { primaryRetained: true, redacted: true, aggregate: false });
});

