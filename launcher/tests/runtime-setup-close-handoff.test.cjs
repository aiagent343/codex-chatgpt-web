const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");

const drain = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
function fixture() {
  const source = fs.readFileSync(path.join(__dirname, "../electron/runtime.cjs"), "utf8");
  const denied = () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); };
  const deniedDependency = new Proxy({}, { get: () => denied });
  const child = Object.assign(new EventEmitter(), {
    pid: 17, exitCode: null, signalCode: null,
    stdout: new EventEmitter(), stderr: new EventEmitter(), fixtureOnly: true,
  });
  const timers = new Set(), calls = [], operations = [];
  const stopError = new Error("synthetic termination outcome unknown");
  const context = vm.createContext({ module: { exports: {} }, Buffer, Error, AggregateError,
    process: Object.freeze({ platform: "win32", env: Object.freeze({}) }),
    require(name) {
      if (name === "node:child_process") return { spawn() { calls.push("spawn"); return child; } };
      if (name === "./process-tree.cjs") return { DETACH_OWNED_CHILD: false,
        terminateOwnedProcessTree() { calls.push("terminate-delegate"); throw stopError; } };
      if (name === "./logging.cjs") return { redactText: value => value };
      assert(["node:path", "node:fs", "node:os", "node:crypto", "./atomic-file.cjs",
        "./runtime-command.cjs", "./codex-binary-authority.cjs", "./codex-cli-launcher.cjs"].includes(name), name);
      return deniedDependency;
    },
    setTimeout(fn, ms) { const timer = { fn, ms }; timers.add(timer); return timer; },
    clearTimeout(timer) { timers.delete(timer); },
  });
  new vm.Script(source, { filename: "actual-runtime.cjs" }).runInContext(context);
  const prototype = context.module.exports.RuntimeHost.prototype;
  const host = Object.create(prototype);
  Object.assign(host, {
    active: null, activeChild: null, lifecycleOperation: null,
    logger: { info() {}, warn() {}, error() {} },
    publishOperation: value => operations.push(value),
    command: () => ({ executable: "never-executed", args: [], cwd: "fixture" }),
    runtimeConfigSnapshot: () => ({ configured: true, owner: "launcher", serialized: "fixture" }),
    captureSetupCheckpoint: () => [],
    setupCheckpointChanged() { calls.push("checkpoint-check"); return false; },
    restoreSetupCheckpoint() { calls.push("checkpoint-restore"); },
    async restorePreviousRuntime() { calls.push("runtime-restore"); },
    supervisor: {
      async stopForSetup() { calls.push("stop-for-setup-delegate"); },
      async startIfConfigured() { calls.push("start-after-setup"); return { status: "ready" }; },
    },
  });
  return { host, child, calls, operations, timers, stopError, prototype };
}

test("actual setup waits for output close before successor startup", async () => {
  const f = fixture(); let settled = false;
  const pending = f.host.runSetup("fixture-setup", [], { timeoutMs: 75_000 });
  pending.then(() => { settled = true; }, () => { settled = true; });
  await drain();
  f.child.stdout.emit("data", Buffer.from('{"结果":"'));
  f.child.exitCode = 0; f.child.emit("exit", 0, null);
  await drain();
  const atExit = { settled, calls: [...f.calls], currentOperation: f.host.currentOperation(),
    childRetained: f.host.activeChild === f.child };
  f.child.stdout.emit("data", Buffer.from('完整"}\n'));
  f.child.stderr.emit("data", Buffer.from("尾部诊断\n"));
  f.child.stdout.emit("end"); f.child.stderr.emit("end");
  f.child.emit("close", 0, null);
  const result = await pending;
  const observation = { atExit, result, calls: f.calls, timerCount: f.timers.size,
    completedCount: f.operations.filter(x => x.status === "completed").length };
  console.log("SETUP_CLOSE_HANDOFF " + JSON.stringify(observation));
  assert.equal(atExit.settled, false, "exit alone must not complete actual runSetup");
  assert.equal(atExit.calls.includes("start-after-setup"), false, "successor startup must wait for close");
  assert.equal(atExit.currentOperation, "fixture-setup");
  assert.equal(atExit.childRetained, true);
  assert.equal(result.stdout, '{"结果":"完整"}\n');
  assert.equal(result.stderr, "尾部诊断\n");
  assert.equal(f.calls.filter(x => x === "start-after-setup").length, 1);
  assert.equal(f.calls.includes("terminate-delegate"), false);
  assert.equal(f.host.activeChild, null); assert.equal(f.timers.size, 0);
});

test("setup close deadline retains unknown and forbids recovery even after late close", async () => {
  const f = fixture();
  const pending = f.host.runSetup("fixture-drain", [], { timeoutMs: 75_000 });
  const failurePending = pending.then(() => assert.fail("must not succeed"), error => error);
  await drain();
  f.child.stdout.emit("data", Buffer.from("original-tail-prefix"));
  f.child.exitCode = 0; f.child.emit("exit", 0, null);
  await drain();
  const closeTimer = [...f.timers].find(timer => timer.ms === 2_000);
  assert(closeTimer, "bounded cooperative close wait must exist");
  closeTimer.fn();
  const failure = await failurePending;
  assert.equal(failure.cause.code, "runtime_close_unproved");
  assert.equal(failure.cause.details.stdout, "original-tail-prefix");
  assert.equal(f.calls.includes("start-after-setup"), false);
  assert.equal(f.calls.includes("checkpoint-restore"), false);
  assert.equal(f.calls.includes("runtime-restore"), false);
  assert.equal(f.calls.includes("terminate-delegate"), false);
  f.child.stdout.emit("end"); f.child.stderr.emit("end"); f.child.emit("close", 0, null);
  assert.equal(f.host.activeChild, f.child, "late close must not automatically clear unknown");
  assert(f.host.currentOperation());
  const before = [...f.calls];
  await assert.rejects(() => f.host.run("second", []));
  await assert.rejects(() => f.host.runSetup("second-setup", [], {}));
  assert.throws(() => f.prototype.restoreSetupCheckpoint.call(f.host, []));
  await assert.rejects(() => f.prototype.restorePreviousRuntime.call(f.host, {}, "second"));
  await assert.rejects(() => f.prototype.rollbackFirstSetup.call(f.host, []));
  assert.deepEqual(f.calls, before); assert.equal(f.timers.size, 0);
  console.log("SETUP_CLOSE_UNKNOWN " + JSON.stringify({ calls: f.calls, code: failure.cause.code,
    raw: failure.cause.details, lateCloseDidNotReplay: true }));
});

test("actual setup retains original pre-close termination failure without restoration", async () => {
  const f = fixture();
  const pending = f.host.runSetup("fixture-timeout", [], { timeoutMs: 75_000 });
  const failurePending = pending.then(() => assert.fail("must not succeed"), error => error);
  await drain();
  [...f.timers].find(timer => timer.ms === 75_000).fn();
  const failure = await failurePending;
  assert.equal(failure.cause.code, "runtime_close_unproved");
  assert.equal(failure.cause.cause.cause, f.stopError);
  assert.equal(f.calls.filter(x => x === "terminate-delegate").length, 1);
  assert.equal(f.calls.includes("checkpoint-restore"), false);
  assert.equal(f.calls.includes("runtime-restore"), false);
  assert.equal(f.calls.includes("start-after-setup"), false);
  f.child.exitCode = 1; f.child.emit("exit", 1, null); f.child.emit("close", 1, null);
  assert(f.host.currentOperation()); assert.equal(f.timers.size, 0);
  console.log("SETUP_TIMEOUT_UNKNOWN " + JSON.stringify({ calls: f.calls, originalCauseRetained: true }));
});
