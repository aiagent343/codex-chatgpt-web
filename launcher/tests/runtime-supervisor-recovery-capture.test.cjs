const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Execute the complete current production module with no native delegates.
// Only the two async collaborators of beginRecoveryStartup are replaced below.
function captureFixture(cleanupFails) {
  const source = fs.readFileSync(path.join(__dirname, "../electron/runtime-supervisor.cjs"), "utf8");
  const forbidden = () => { throw new Error("UNADMITTED_DEPENDENCY_CALL"); };
  const dependency = new Proxy(Object.create(null), { get: () => forbidden });
  const imports = new Set(["node:fs", "node:net", "node:path", "node:child_process",
    "./atomic-file.cjs", "./logging.cjs", "./process-tree.cjs", "./runtime-command.cjs",
    "./system-proxy.cjs", "./codex-binary-authority.cjs"]);
  const timers = new Set();
  const context = vm.createContext({ module: { exports: {} }, Error, AggregateError,
    process: Object.freeze({ platform: "win32" }),
    require(name) { assert(imports.has(name), `Unexpected import: ${name}`); return dependency; },
    setTimeout(callback, milliseconds) {
      assert.equal(milliseconds, 45_000);
      const timer = {}; timers.add(timer); return timer;
    },
    clearTimeout(timer) { assert(timers.delete(timer)); },
  });
  new vm.Script(source, { filename: "runtime-supervisor.cjs" }).runInContext(context);
  const supervisor = Object.create(context.module.exports.RuntimeSupervisor.prototype);
  const primary = new Error("original owner capture failure");
  const cleanup = new Error("original cleanup failure");
  const calls = { start: 0, stop: 0 };
  Object.assign(supervisor, {
    recoveryDependency: true,
    recoveryOwnerOperationIdentity: "capture-error-only",
    startIfConfigured() { calls.start += 1; return Promise.reject(primary); },
    async stopChild(kind) {
      assert.equal(kind, "daemon"); calls.stop += 1;
      if (cleanupFails) throw cleanup;
    },
  });
  return { supervisor, primary, cleanup, calls, timers };
}

test("recovery capture retains the original failure when cleanup returns", async () => {
  const f = captureFixture(false);
  await assert.rejects(f.supervisor.beginRecoveryStartup("capture-error-only"), error => error === f.primary);
  assert.deepEqual(f.calls, { start: 1, stop: 1 });
  assert.equal(f.supervisor.recoveryOwnerCaptureFailed, true);
  assert.equal(f.supervisor.recoverySpawnObserver, null);
  assert.equal(f.timers.size, 0);
});

test("recovery capture keeps both original errors and consumes cleanup once", async () => {
  const f = captureFixture(true);
  let rejected;
  try { await f.supervisor.beginRecoveryStartup("capture-error-only"); }
  catch (error) { rejected = error; }
  assert(rejected instanceof AggregateError, "cleanup must not replace the capture failure");
  assert.equal(rejected.cause, f.primary);
  assert.equal(rejected.errors.length, 2);
  assert.equal(rejected.errors[0], f.primary);
  assert.equal(rejected.errors[1], f.cleanup);
  assert.equal(f.supervisor.recoveryOwnerCaptureFailed, true);
  assert.equal(f.supervisor.recoverySpawnObserver, null);
  assert.equal(f.timers.size, 0);
  await assert.rejects(f.supervisor.beginRecoveryStartup("capture-error-only"), /already consumed/);
  assert.deepEqual(f.calls, { start: 1, stop: 1 });
});
