const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Exercise the actual exported stop entry and its implementation. Every IO,
// native lifecycle and recovery port is an explicit JS delegate, not evidence
// of native authority, process exit, restored service or durable settlement.
for (const compensationFails of [false, true]) {
  test("actual stop retains primary and compensation objects: " + compensationFails, async () => {
    const source = fs.readFileSync(path.join(__dirname, "../electron/runtime-supervisor.cjs"), "utf8");
    let forbiddenCalls = 0;
    const denied = () => { forbiddenCalls++; throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); };
    const dependency = new Proxy(Object.create(null), { get: () => denied });
    const imports = new Set(["node:fs", "node:net", "node:path", "node:child_process",
      "./atomic-file.cjs", "./logging.cjs", "./process-tree.cjs", "./runtime-command.cjs",
      "./system-proxy.cjs", "./codex-binary-authority.cjs"]);
    const context = vm.createContext({ module: { exports: {} }, Error, AggregateError,
      process: Object.freeze({ platform: "win32" }),
      require(name) { assert(imports.has(name), name); return dependency; },
      setTimeout: denied, clearTimeout: denied,
    });
    new vm.Script(source, { filename: "runtime-supervisor.cjs" }).runInContext(context);
    const supervisor = Object.create(context.module.exports.RuntimeSupervisor.prototype);
    const primary = Object.freeze(Object.assign(new Error("synthetic shutdown outcome unknown"), { code: "FIXTURE_UNKNOWN" }));
    const tunnelFailure = Object.freeze(new Error("synthetic tunnel compensation rejected"));
    const resumeFailure = Object.freeze(new Error("synthetic drain compensation rejected"));
    // A pure branch selector, never passed to a process or native API.
    const daemon = Object.freeze({ pid: 17, fixtureOnly: true });
    const tunnel = Object.freeze({ fixtureOnly: true });
    const config = Object.freeze({ mode: compensationFails ? "full" : "browser-only" });
    const calls = [], states = [], lifecycle = [];
    Object.assign(supervisor, {
      startPromise: null, stopPromise: null, stopping: false,
      daemon, tunnel: compensationFails ? tunnel : null,
      restartTimers: { daemon: null, tunnel: null }, recoveryTasks: new Set(),
      logger: { warn: denied, error: denied },
      lifecycle: {
        info(name, value) { lifecycle.push({ name, value }); },
        error(name, value) { lifecycle.push({ name, value }); },
      },
      readConfig() { calls.push("read-config"); return config; },
      readState() { calls.push("read-state"); return null; },
      stopTunnelMonitor() { calls.push("monitor-stop-delegate"); },
      async proxyHealth(value, timeout, pid) {
        assert.equal(value, config);
        if (pid !== undefined) { assert.equal(pid, 17); assert.equal(timeout, 2000); }
        calls.push(pid === undefined ? "health-delegate" : "matching-health-delegate"); return true;
      },
      async acquireDrain(value) { assert.equal(value, config); calls.push("drain-delegate"); return true; },
      async stopTunnelGracefully(value) {
        assert.equal(value, config); assert.equal(this.tunnel, tunnel);
        calls.push("tunnel-stop-delegate"); this.tunnel = null;
      },
      async shutdownDaemon(value) {
        assert.equal(value, config); calls.push("shutdown-failure-delegate"); throw primary;
      },
      async startTunnel(value) {
        assert.equal(value, config); calls.push("tunnel-compensation-delegate"); throw tunnelFailure;
      },
      async restoreDrainedDaemon(value) {
        assert.equal(value, config); calls.push("resume-compensation-delegate");
        if (compensationFails) throw resumeFailure;
      },
      async ownedRuntimeReady(value) { assert.equal(value, config); calls.push("ready-delegate"); return true; },
      tryWriteState(status, message) { states.push({ status, message }); return true; },
      clearState: denied,
    });
    let failure;
    try { await supervisor.stopForSetup("fixture-stop-error-handoff"); }
    catch (error) { failure = error; }
    const expectedMessage = primary.message + (compensationFails
      ? "; tunnel restart compensation failed: " + tunnelFailure.message
        + "; daemon resume compensation failed: " + resumeFailure.message : "");
    const observation = {
      compensationFails, primaryRetained: failure === primary || failure?.cause === primary,
      exactPrimary: failure === primary, aggregate: failure instanceof AggregateError,
      originalErrorsInOrder: compensationFails && failure instanceof AggregateError
        && failure.errors.length === 3 && failure.errors[0] === primary
        && failure.errors[1] === tunnelFailure && failure.errors[2] === resumeFailure,
      calls, states, lifecycle, errorName: failure?.name, message: failure?.message,
      stopPromiseCleared: supervisor.stopPromise === null, stoppingCleared: supervisor.stopping === false,
      daemonReferenceRetained: supervisor.daemon === daemon, forbiddenCalls,
    };
    console.log("STOP_HANDOFF_OBSERVATION " + Buffer.from(JSON.stringify(observation)).toString("base64"));
    assert.equal(failure?.message, expectedMessage);
    assert.deepEqual(states, [{ status: compensationFails ? "failed" : "ready", message: expectedMessage }]);
    assert.equal(calls.filter(x => x === "shutdown-failure-delegate").length, 1);
    assert.equal(calls.filter(x => x === "resume-compensation-delegate").length, 1);
    assert.equal(calls.filter(x => x === "tunnel-compensation-delegate").length, compensationFails ? 1 : 0);
    assert.equal(calls.filter(x => x === "ready-delegate").length, compensationFails ? 0 : 1);
    assert.equal(lifecycle.at(-1).name, "runtime.supervisor_stop_failed");
    assert.equal(supervisor.stopPromise, null); assert.equal(supervisor.stopping, false);
    assert.equal(supervisor.daemon, daemon); assert.equal(forbiddenCalls, 0);
    assert(observation.primaryRetained, "stop caller must receive the original primary object, directly or as cause");
    if (compensationFails) assert(observation.originalErrorsInOrder, "all compensation errors must retain original identity and order");
    else assert.equal(failure, primary, "successful compensation must not replace the original rejection");
  });
}
