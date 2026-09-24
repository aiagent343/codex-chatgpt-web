"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { EventEmitter } = require("node:events");
const drain = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };
function fixture({ cleanupFails = false } = {}) {
  const source = fs.readFileSync(path.join(__dirname, "../electron/runtime.cjs"), "utf8");
  const denied = () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); };
  const deniedDependency = new Proxy({}, { get: () => denied });
  const calls = [], files = new Map(), timers = new Set(), observed = { primary: null };
  const transportError = new Error("synthetic child outcome unknown");
  const cleanupError = new Error("synthetic input cleanup denied");
  const child = Object.assign(new EventEmitter(), {
    pid: 29, exitCode: null, signalCode: null, stdout: new EventEmitter(), stderr: new EventEmitter(),
  });
  const fakeFs = {
    mkdirSync() { calls.push("mkdir-delegate"); }, chmodSync() { calls.push("chmod-delegate"); },
    writeFileSync(file, value, options) {
      assert.equal(options.flag, "wx"); assert(!files.has(file)); files.set(file, value); calls.push("write-delegate");
    },
    rmSync(file) {
      calls.push("remove-delegate");
      if (cleanupFails) throw cleanupError;
      assert(files.has(file)); files.delete(file);
    },
    readdirSync() { calls.push("readdir-delegate"); return [...files.keys()].map(file => ({ name: path.posix.basename(file) })); },
  };
  const context = vm.createContext({
    module: { exports: {} }, Buffer, Error, AggregateError,
    process: Object.freeze({ platform: "win32", env: Object.freeze({}) }),
    require(name) {
      if (name === "node:fs") return fakeFs;
      if (name === "node:path") return path.posix;
      if (name === "node:crypto") return { randomBytes: size => Buffer.alloc(size, 0x42) };
      if (name === "node:child_process") return { spawn(_exe, args) {
        const keyPath = args[args.indexOf("--runtime-key-file") + 1];
        assert(files.has(keyPath)); calls.push("spawn-delegate"); return child;
      } };
      if (name === "./process-tree.cjs") return { DETACH_OWNED_CHILD: false, terminateOwnedProcessTree: denied };
      if (name === "./logging.cjs") return { redactText: value => value };
      assert(["node:os", "./atomic-file.cjs", "./runtime-command.cjs", "./codex-binary-authority.cjs", "./codex-cli-launcher.cjs"].includes(name), name);
      return deniedDependency;
    },
    setTimeout(fn, ms) { const value = { fn, ms }; timers.add(value); return value; },
    clearTimeout(value) { timers.delete(value); },
  });
  new vm.Script(source, { filename: "actual-runtime.cjs" }).runInContext(context);
  const prototype = context.module.exports.RuntimeHost.prototype, host = Object.create(prototype);
  Object.assign(host, {
    active: null, activeChild: null, lifecycleOperation: null,
    app: { getPath: () => "/fixture-only-never-written" }, browserDescriptorPath: "fixture-descriptor",
    mcpCredentialsConfigured: () => false,
    logger: { info() {}, warn() {}, error() {} }, publishOperation() {},
    command: args => ({ executable: "never-executed", args, cwd: "fixture" }),
    runtimeConfigSnapshot: () => ({ configured: true, owner: "launcher", serialized: "fixture" }),
    captureSetupCheckpoint: () => [], setupCheckpointChanged: () => false,
    restoreSetupCheckpoint() { calls.push("checkpoint-restore-delegate"); },
    async restorePreviousRuntime() { calls.push("runtime-restore-delegate"); },
    supervisor: {
      async stopForSetup() { calls.push("stop-for-setup-delegate"); },
      async startIfConfigured() { calls.push("start-after-setup-delegate"); return { status: "ready" }; },
    },
  });
  // Observe the original exported runSetup result without replacing its implementation.
  host.runSetup = (...args) => prototype.runSetup.apply(host, args).catch(error => { observed.primary = error; throw error; });
  const start = () => host.setupMcp({
    tunnelId: "tunnel_" + "a".repeat(32), runtimeKey: "SYNTHETIC-NOT-A-CREDENTIAL-" + "x".repeat(8), replace: true,
  });
  const finish = code => {
    child.exitCode = code; child.emit("exit", code, null);
    child.stdout.emit("end"); child.stderr.emit("end"); child.emit("close", code, null);
  };
  return { host, child, calls, files, timers, observed, transportError, cleanupError, start, finish };
}
function emit(name, value) {
  console.log(name + " " + Buffer.from(JSON.stringify(value)).toString("base64"));
}
test("actual MCP setup retains borrowed input on unproved child outcome", async () => {
  const f = fixture();
  const pending = f.start().then(() => assert.fail("must fail"), error => error);
  await drain(); assert.equal(f.files.size, 1);
  f.child.emit("error", f.transportError);
  const failure = await pending;
  const observation = {
    deleteCalls: f.calls.filter(call => call === "remove-delegate").length,
    inputRetained: f.files.size === 1, originalFailureRetained: failure === f.observed.primary,
    originalChildCauseRetained: failure.cause.cause === f.transportError,
    currentOperation: Boolean(f.host.currentOperation()), childRetained: f.host.activeChild === f.child,
  };
  emit("MCP_UNKNOWN_INPUT", observation);
  assert.equal(observation.deleteCalls, 0, "unproved child outcome must not authorize input deletion");
  assert.equal(observation.inputRetained, true);
  assert.equal(observation.originalFailureRetained, true);
  assert.equal(observation.originalChildCauseRetained, true);
  const priorCalls = [...f.calls];
  assert.throws(() => f.host.cleanupEphemeralSecrets());
  assert.deepEqual(f.calls, priorCalls, "same-host sweeper must refuse before file access");
  f.finish(1);
  assert.equal(f.files.size, 1, "late close cannot authorize input cleanup");
  assert.throws(() => f.start()); assert.throws(() => f.host.cleanupEphemeralSecrets());
  assert.deepEqual(f.calls, priorCalls);
  assert.equal(f.timers.size, 0);
});
test("actual MCP setup removes only its created input after ordinary successful completion", async () => {
  const f = fixture(); const pending = f.start();
  await drain(); assert.equal(f.files.size, 1);
  f.finish(0); const result = await pending;
  assert.equal(result.code, 0); assert.equal(f.files.size, 0);
  assert.equal(f.calls.filter(call => call === "remove-delegate").length, 1);
  assert(f.calls.indexOf("remove-delegate") > f.calls.indexOf("start-after-setup-delegate"));
  assert.equal(f.host.currentOperation(), null); assert.equal(f.timers.size, 0);
  emit("MCP_KNOWN_INPUT", { removedOnce: true, afterSetupCompletion: true, realFileActions: 0 });
});
test("actual MCP setup preserves primary failure when settled input cleanup also fails", async () => {
  const f = fixture({ cleanupFails: true });
  const pending = f.start().then(() => assert.fail("must fail"), error => error);
  await drain(); f.finish(1); const failure = await pending;
  assert(failure instanceof AggregateError);
  assert.equal(failure.cause, f.observed.primary);
  assert.deepEqual([...failure.errors], [f.observed.primary, f.cleanupError]);
  assert.equal(f.files.size, 1); assert.equal(f.calls.filter(call => call === "remove-delegate").length, 1);
  assert.equal(f.timers.size, 0);
  emit("MCP_CLEANUP_FAILURE", { originalFailureRetained: true, cleanupFailureRetained: true, cleanupAttempts: 1 });
});
