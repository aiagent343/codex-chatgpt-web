"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { EventEmitter } = require("node:events");
const flush = () => new Promise(setImmediate);

// Real supervisor methods with a deterministic clock and explicitly synthetic
// child events. No process, HTTP, native termination, disk state or model runs.
function fixture(options = {}) {
  const calls = [], timers = new Set(); let now = 0, deniedCalls = 0;
  const denied = () => { deniedCalls++; throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); };
  const dependency = new Proxy({}, { get: () => denied });
  const imports = new Set(["node:fs", "node:net", "node:path", "node:child_process",
    "./atomic-file.cjs", "./logging.cjs", "./process-tree.cjs", "./runtime-command.cjs",
    "./system-proxy.cjs", "./codex-binary-authority.cjs"]);
  const context = vm.createContext({ module: { exports: {} }, Error, AggregateError,
    process: Object.freeze({ platform: "win32" }),
    require(name) { assert(imports.has(name), name); return dependency; },
    setTimeout(callback, ms) { const token = { callback, at: now + ms, ms }; timers.add(token); return token; },
    clearTimeout(token) { timers.delete(token); },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../electron/runtime-supervisor.cjs"), "utf8"), context);
  const supervisor = Object.create(context.module.exports.RuntimeSupervisor.prototype);
  const child = Object.assign(new EventEmitter(), { pid: 17, exitCode: null, signalCode: null });
  const config = Object.freeze({ mode: "browser-only", fixtureOnly: true });
  Object.assign(supervisor, {
    daemon: child, tunnel: null, startPromise: null, stopPromise: null,
    recoveryTasks: new Set(), restartTimers: { daemon: null, tunnel: null },
    logger: { warn: denied },
    readConfig() { return config; }, readState() { return null; }, stopTunnelMonitor() {},
    async proxyHealth() { return true; }, async acquireDrain(value) { assert.equal(value, config); calls.push("drain"); return true; },
    async control(value, action) {
      assert.equal(value, config); calls.push(action);
      assert.equal(action, "shutdown");
      return { status: options.acknowledgement || "ok" };
    },
    async waitForPortRelease(value) {
      assert.equal(value, config); calls.push("port-release");
      if (options.portError) throw options.portError;
    },
    async restoreDrainedDaemon() { calls.push("compensation"); throw new Error("synthetic shutdown is not resumable"); },
    tryWriteState(status) { calls.push("state-" + status); },
    clearState() { calls.push("clear-state"); },
  });
  async function advance(to) {
    await flush();
    for (;;) {
      const next = [...timers].filter(x => x.at <= to).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      now = next.at; timers.delete(next); next.callback(); await flush();
    }
    now = to; await flush();
  }
  function exit() { child.exitCode = 0; child.emit("exit", 0, null); }
  function observe(promise) {
    const state = { status: "pending" };
    const settled = promise.then(value => Object.assign(state, { status: "fulfilled", value }),
      error => Object.assign(state, { status: "rejected", error }));
    return { state, settled };
  }
  return { supervisor, child, config, calls, timers, advance, exit, observe,
    assertNoNative() { assert.equal(deniedCalls, 0); } };
}

for (const completedAt of [21_153, 30_001]) {
  test(`ordinary stop keeps ownership until synthetic drain completes at ${completedAt}ms`, async () => {
    const f = fixture(), observed = f.observe(f.supervisor.shutdown("fixture-semantic-drain"));
    await f.advance(10_001);
    assert.equal(observed.state.status, "pending", "outer deadline must not undercut the inner 30000ms drain");
    assert.equal(f.supervisor.daemon, f.child);
    assert.deepEqual(f.calls, ["drain", "shutdown"]);
    await f.advance(completedAt); f.exit(); await observed.settled;
    assert.equal(observed.state.status, "fulfilled");
    assert.equal(observed.state.value.status, "stopped");
    assert.deepEqual(f.calls, ["drain", "shutdown", "port-release", "clear-state"]);
    assert.equal(f.supervisor.daemon, null); assert.equal(f.timers.size, 0); f.assertNoNative();
  });
}

test("missing exit still fails at the bounded outer deadline and retains the child", async () => {
  const f = fixture(), observed = f.observe(f.supervisor.shutdown("fixture-no-exit"));
  await f.advance(34_999); assert.equal(observed.state.status, "pending");
  await f.advance(35_000); await observed.settled;
  assert.equal(observed.state.status, "rejected");
  assert.match(observed.state.error.message, /did not stop within 35000ms/);
  assert.equal(f.supervisor.daemon, f.child);
  assert.deepEqual(f.calls, ["drain", "shutdown", "compensation", "state-failed"]);
  assert.equal(f.child.listenerCount("exit"), 0); assert.equal(f.child.listenerCount("close"), 0);
  f.assertNoNative();
});

test("an explicit shorter diagnostic deadline remains honored without force or replay", async () => {
  const f = fixture(), observed = f.observe(f.supervisor.shutdownDaemon(f.config, 500));
  await f.advance(500); await observed.settled;
  assert.equal(observed.state.status, "rejected"); assert.match(observed.state.error.message, /within 500ms/);
  assert.equal(f.supervisor.daemon, f.child); assert.deepEqual(f.calls, ["shutdown"]); f.assertNoNative();
});

test("shutdown acknowledgement refusal never starts the exit window", async () => {
  const f = fixture({ acknowledgement: "refused" });
  await assert.rejects(f.supervisor.shutdownDaemon(f.config), /did not acknowledge/);
  assert.equal(f.supervisor.daemon, f.child); assert.equal(f.timers.size, 0);
  assert.deepEqual(f.calls, ["shutdown"]); f.assertNoNative();
});

test("real exit is not enough if the port-release delegate fails", async () => {
  const error = new Error("synthetic port retained"), f = fixture({ portError: error });
  const observed = f.observe(f.supervisor.shutdownDaemon(f.config));
  await f.advance(1); f.exit(); await observed.settled;
  assert.equal(observed.state.status, "rejected"); assert.equal(observed.state.error, error);
  assert.equal(f.supervisor.daemon, f.child); assert.deepEqual(f.calls, ["shutdown", "port-release"]); f.assertNoNative();
});
