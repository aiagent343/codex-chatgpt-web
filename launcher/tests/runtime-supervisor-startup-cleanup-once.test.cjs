const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

test("passive startup preserves and quarantines the first unproved daemon cleanup across actual callers", async () => {
  const source = fs.readFileSync(path.join(__dirname, "../electron/runtime-supervisor.cjs"), "utf8");
  const denied = () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); };
  const dependency = new Proxy(Object.create(null), { get: () => denied });
  const imports = new Set(["node:fs", "node:net", "node:path", "node:child_process",
    "./atomic-file.cjs", "./logging.cjs", "./process-tree.cjs", "./runtime-command.cjs",
    "./system-proxy.cjs", "./codex-binary-authority.cjs"]);
  const timers = new Set();
  const context = vm.createContext({ module: { exports: {} }, Error, AggregateError,
    process: Object.freeze({ platform: "win32" }),
    require(name) { assert(imports.has(name), name); return dependency; },
    setTimeout(callback, ms) { assert.equal(ms, 45_000); const timer = {}; timers.add(timer); return timer; },
    clearTimeout(timer) { assert(timers.delete(timer)); },
  });
  new vm.Script(source, { filename: "runtime-supervisor.cjs" }).runInContext(context);
  const supervisor = Object.create(context.module.exports.RuntimeSupervisor.prototype);
  const readiness = new Error("original synthetic readiness failure");
  const cleanup = new Error("original synthetic stop outcome unknown");
  const child = Object.freeze({ pid: 17, exitCode: null, signalCode: null, fixtureOnly: true });
  const config = Object.freeze({ releaseVersion: "fixture-version", mode: "browser-only" });
  const calls = [], states = [], operations = [];
  Object.assign(supervisor, {
    recoveryDependency: true, recoveryOwnerOperationIdentity: "fixture-startup-cleanup",
    app: { getVersion: () => config.releaseVersion },
    logger: { warn: denied, error: denied },
    restartHistory: { daemon: [], tunnel: [] }, restartableChildren: new WeakSet(),
    readConfig() { calls.push("read-config"); return config; },
    readState() { calls.push("read-state"); return null; },
    async proxyHealth() { calls.push("health-false"); return false; },
    async startTunnel(value) { assert.equal(value, config); calls.push("no-tunnel"); },
    runtimeCommand(args) { calls.push("command-description"); return { args }; },
    verifyRecoveryPreparation() { calls.push("verify-preparation"); },
    spawnChild(name) {
      assert.equal(name, "daemon"); calls.push("spawn-delegate"); this.daemon = child;
      // Inject missing capture notification plus readiness rejection, without
      // creating a process, capturing an OS identity or resolving owner capture.
      return child;
    },
    async waitForProxy(value) { assert.equal(value, config); calls.push("readiness-failure"); throw readiness; },
    async stopChild(name) { assert.equal(name, "daemon"); assert.equal(this.daemon, child);
      calls.push("stop-unknown"); throw cleanup; },
    tryWriteState(status, message) { states.push({ status, message }); return true; },
    publishOperation(value) { operations.push(value); },
  });
  let failure;
  try { await supervisor.beginRecoveryStartup("fixture-startup-cleanup"); }
  catch (error) { failure = error; }
  const contains = (value, sought, seen = new Set()) => {
    if (value === sought) return true;
    if (!value || typeof value !== "object" || seen.has(value)) return false;
    seen.add(value);
    return contains(value.cause, sought, seen)
      || (Array.isArray(value.errors) && value.errors.some(error => contains(error, sought, seen)));
  };
  const observation = { calls: [...calls], states, operations, readinessRetained: contains(failure, readiness),
    cleanupRetained: contains(failure, cleanup), childRetained: supervisor.daemon === child,
    captureFailed: supervisor.recoveryOwnerCaptureFailed === true, timerCount: timers.size,
    startPromiseSettled: supervisor.startPromise === null, errorName: failure?.name,
    errorMessage: failure?.message, scope: "Whole actual supervisor; five startup/cleanup methods; all OS/IO/spawn/stop/health/state delegates synthetic" };
  console.log("STARTUP_CLEANUP_OBSERVATION_BASE64 " + Buffer.from(JSON.stringify(observation)).toString("base64"));
  assert.equal(calls.filter(x => x === "stop-unknown").length, 1, "unproved first cleanup must not be replayed by outer callers");
  assert(contains(failure, readiness), "original readiness error object must survive");
  assert(contains(failure, cleanup), "original cleanup error object must survive");
  assert.equal(supervisor.daemon, child); assert.equal(timers.size, 0);
  // Same failed supervisor, not a new execution: all later cleanup/start paths
  // must reject the retained original failure before calling delegates again.
  const beforeReentry = [...calls];
  for (const action of [() => supervisor.cleanupFailedStart(config), () => supervisor.startDaemon(config),
    () => supervisor.abortRecoveryStartup("fixture-startup-cleanup", child)])
    await assert.rejects(action, error => error === failure);
  await assert.rejects(() => supervisor.beginRecoveryStartup("fixture-startup-cleanup"), /already consumed/);
  assert.deepEqual(calls, beforeReentry);
  console.log("STARTUP_REENTRY_REFUSED " + JSON.stringify({ sameFailure: true, unchangedCalls: true, stopCalls: 1 }));
});
