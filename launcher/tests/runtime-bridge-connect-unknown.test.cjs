"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { EventEmitter } = require("node:events");
const drain = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };
function fixture() {
  const calls = [], children = [], timers = new Set(), observed = { runFailure: null };
  const denied = () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); };
  const deniedDependency = new Proxy({}, { get: () => denied });
  const original = Object.freeze(new Error("synthetic connect child outcome unknown"));
  function finish(child, code, stdout, stderr = "") {
    if (stdout) child.stdout.emit("data", Buffer.from(stdout));
    if (stderr) child.stderr.emit("data", Buffer.from(stderr));
    child.stdout.emit("end"); child.stderr.emit("end");
    child.exitCode = code; child.emit("close", code, null);
  }
  const context = vm.createContext({
    module: { exports: {} }, Buffer, Error, AggregateError,
    process: Object.freeze({ platform: "win32", env: Object.freeze({}) }),
    setTimeout(fn, ms) { const timer = { fn, ms }; timers.add(timer); return timer; },
    clearTimeout(timer) { timers.delete(timer); },
    require(name) {
      if (name === "node:path") return path.posix;
      if (name === "node:child_process") return { spawn(_exe, args) {
        assert.equal(args[0], "route"); assert(["status", "connect"].includes(args[1]));
        calls.push("spawn-" + args[1]);
        const child = Object.assign(new EventEmitter(), {
          pid: 41 + children.length, exitCode: null, signalCode: null,
          stdout: new EventEmitter(), stderr: new EventEmitter(),
        });
        children.push(child);
        if (args[1] === "status") queueMicrotask(() => finish(child, 0, JSON.stringify({ installed: true, active: false, catalogActive: false })));
        return child;
      } };
      if (name === "./runtime-command.cjs") return {
        embeddedRuntimeInvocation: ({ args }) => ({ executable: "never-executed", args, cwd: "fixture" }),
        runtimeInvocation: denied,
      };
      if (name === "./logging.cjs") return { redactText: value => value };
      if (name === "./process-tree.cjs") return { DETACH_OWNED_CHILD: false, terminateOwnedProcessTree: denied };
      assert(["node:fs", "node:os", "node:crypto", "./atomic-file.cjs", "./codex-binary-authority.cjs",
        "./codex-cli-launcher.cjs"].includes(name), name); return deniedDependency;
    },
  });
  new vm.Script(fs.readFileSync(path.join(__dirname, "../electron/runtime.cjs"), "utf8"),
    { filename: "actual-runtime.cjs" }).runInContext(context);
  const prototype = context.module.exports.RuntimeHost.prototype, host = Object.create(prototype);
  Object.assign(host, {
    active: null, activeChild: null, lifecycleOperation: null,
    logger: { info() {}, warn() {}, error() {} }, publishOperation() {},
    supervisor: {
      async startIfConfigured() { calls.push("start-delegate"); return { status: "ready" }; },
      async stopForSetup(reason) { assert.equal(reason, "bridge-connect-failure-cleanup"); calls.push("cleanup-stop-delegate"); },
    },
  });
  // Capture the original exported run failure without replacing its execution.
  host.run = (...args) => prototype.run.apply(host, args).catch(error => { observed.runFailure = error; throw error; });
  return { host, calls, children, timers, observed, original, finish };
}
function emit(name, value) {
  console.log(name + " " + Buffer.from(JSON.stringify(value)).toString("base64"));
}
test("actual connect UNKNOWN cannot authorize compensating stop", async () => {
  const f = fixture();
  const pending = f.host.setBridgeEnabled(true).then(() => assert.fail("must reject"), error => error);
  await drain(); assert.equal(f.children.length, 2);
  const connect = f.children[1];
  connect.stdout.emit("data", Buffer.from("partial-connect-output"));
  connect.emit("error", f.original);
  const failure = await pending;
  const observation = {
    cleanupStops: f.calls.filter(x => x === "cleanup-stop-delegate").length,
    primaryIdentityRetained: failure === f.observed.runFailure,
    childCauseRetained: failure.cause?.cause === f.original,
    outputRetained: failure.cause?.details?.stdout === "partial-connect-output",
    exclusionRetained: f.host.currentOperation() === "previous runtime operation settlement unproved",
    childRetained: f.host.activeChild === connect,
    lifecycleCleared: f.host.lifecycleOperation === null,
    calls: f.calls,
  };
  emit("CONNECT_UNKNOWN", observation);
  assert.equal(observation.cleanupStops, 0, "UNKNOWN connect must not authorize a compensating service stop");
  assert(observation.primaryIdentityRetained && observation.childCauseRetained && observation.outputRetained);
  assert(observation.exclusionRetained && observation.childRetained && observation.lifecycleCleared);
  assert.equal(f.timers.size, 0);
  const before = [...f.calls];
  await assert.rejects(f.host.setBridgeEnabled(true)); assert.deepEqual(f.calls, before);
});
test("actual connect known failure keeps existing single compensation", async () => {
  const f = fixture();
  const pending = f.host.setBridgeEnabled(true).then(() => assert.fail("must reject"), error => error);
  await drain(); f.finish(f.children[1], 1, "", "synthetic known connect failure");
  const failure = await pending;
  assert.equal(failure, f.observed.runFailure);
  assert.deepEqual(f.calls, ["spawn-status", "start-delegate", "spawn-connect", "cleanup-stop-delegate"]);
  assert.equal(f.host.currentOperation(), null); assert.equal(f.host.activeChild, null); assert.equal(f.timers.size, 0);
  emit("CONNECT_KNOWN", { primaryRetained: true, cleanupStops: 1, currentOperation: null });
});
test("actual connect success returns validated route without compensation", async () => {
  const f = fixture(); const pending = f.host.setBridgeEnabled(true);
  await drain(); f.finish(f.children[1], 0, JSON.stringify({ active: true, catalogActive: true }));
  const result = await pending; assert.equal(result.active, true); assert.equal(result.catalogActive, true);
  assert.deepEqual(f.calls, ["spawn-status", "start-delegate", "spawn-connect"]);
  assert.equal(f.host.currentOperation(), null); assert.equal(f.host.activeChild, null); assert.equal(f.timers.size, 0);
  emit("CONNECT_SUCCESS", { active: true, cleanupStops: 0, fakeChildDispatches: 2 });
});
