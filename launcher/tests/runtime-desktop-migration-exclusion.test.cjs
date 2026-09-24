"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const source = fs.readFileSync(path.join(__dirname, "../electron/runtime.cjs"), "utf8");
const deny = () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); };
function fixture(hasJournal = true) {
  const calls = [], denied = new Proxy({}, { get: () => deny });
  const journalPath = path.join("Z:/synthetic-only", "isolated-cli", "integration-journal.json");
  const desktopHome = path.join("Z:/synthetic-only", "desktop");
  const memoryFs = new Proxy({
    existsSync(value) { assert.equal(value, journalPath); calls.push("memory-journal-absent"); return false; },
  }, { get(target, key) { return target[key] || deny; } });
  const context = vm.createContext({ module: { exports: {} }, Error, AggregateError, Buffer,
    process: { platform: "win32", env: {} }, setTimeout: deny, clearTimeout: deny,
    require(name) {
      assert(["node:path", "node:fs", "node:os", "node:crypto", "node:child_process",
        "./atomic-file.cjs", "./runtime-command.cjs", "./logging.cjs", "./process-tree.cjs",
        "./codex-binary-authority.cjs", "./codex-cli-launcher.cjs"].includes(name), name);
      if (name === "node:path") return path;
      if (name === "node:fs") return memoryFs;
      return denied;
    },
  });
  // Complete real module; no constructor or private-state injection.
  new vm.Script(source, { filename: "actual-runtime.cjs" }).runInContext(context);
  const host = Object.create(context.module.exports.RuntimeHost.prototype);
  let rejectStop, enteredStop;
  const stop = new Promise((_resolve, reject) => { rejectStop = reject; });
  const entered = new Promise(resolve => { enteredStop = resolve; });
  Object.assign(host, {
    active: null, activeChild: null, lifecycleOperation: null, platform: "win32",
    codexJournalPath: hasJournal ? journalPath : null,
    codexHome: path.join("Z:/synthetic-only", "isolated-cli"), desktopCodexHome: desktopHome,
    app: denied, logger: denied, launcherControlEnvironment: deny,
    async run(name, args) {
      calls.push(name + ":" + args.join(" "));
      if (name === "desktop-route-migration") {
        assert.deepEqual([...args], ["route", "status"]);
        return { stdout: JSON.stringify({ installed: true, active: true,
          configPath: path.join(desktopHome, "config.toml"), errors: [] }) };
      }
      assert.equal(name, "bridge-disconnect");
      assert.equal(args[0], "route"); assert(["status", "disconnect"].includes(args[1]));
      return { stdout: JSON.stringify({ installed: true, active: args[1] === "status" }) };
    },
    supervisor: {
      async stopForSetup(reason) {
        calls.push("stop:" + reason);
        if (reason === "desktop-route-migration") { enteredStop(); return await stop; }
        assert.equal(reason, "bridge-disconnect");
      },
      startIfConfigured: deny,
    },
  });
  return { host, calls, entered, rejectStop };
}
const emit = (name, value) => console.log(name + " " + Buffer.from(JSON.stringify(value)).toString("base64"));
test("actual desktop migration excludes competing route during drain and after refused drain", async () => {
  const f = fixture(), primary = Object.freeze(new Error("synthetic migration drain unsettled"));
  const migration = f.host.ensureDesktopRouteIsOfficial().then(value => ({ value }), error => ({ error }));
  await f.entered;
  const pendingGate = f.host.currentOperation(), pendingBoundary = f.calls.length;
  const competing = await f.host.setBridgeEnabled(false).then(value => ({ value }), error => ({ error }));
  const pendingNewCalls = f.calls.slice(pendingBoundary);
  f.rejectStop(primary); const original = await migration;
  const failedGate = f.host.currentOperation(), failedBoundary = f.calls.length;
  const later = await f.host.setBridgeEnabled(false).then(value => ({ value }), error => ({ error }));
  let retained; try { f.host.cleanupEphemeralSecrets(); } catch (error) { retained = error; }
  const result = { pendingGate, pendingNewCalls, competingRejected: Boolean(competing.error),
    failedGate, failedNewCalls: f.calls.slice(failedBoundary), laterRejected: Boolean(later.error),
    originalErrorRetained: original.error === primary, privateFailureIsPrimary: retained === primary,
    lifecycleCleared: f.host.lifecycleOperation === null, calls: f.calls,
    explicitNativeActions: 0, businessInputs: 0 };
  emit("DESKTOP_MIGRATION_EXCLUSION", result);
  assert.equal(pendingNewCalls.length, 0, "pending migration drain must exclude another route stop/disconnect");
  assert.equal(pendingGate, "desktop-route-migration"); assert(result.competingRejected);
  assert.equal(result.failedNewCalls.length, 0); assert(result.laterRejected);
  assert.equal(failedGate, "previous runtime operation settlement unproved");
  assert(result.originalErrorRetained && result.privateFailureIsPrimary && result.lifecycleCleared);
  assert.deepEqual(f.calls, ["memory-journal-absent", "desktop-route-migration:route status", "stop:desktop-route-migration"]);
});
test("actual non-migrating return releases only its own operation and respects a busy entry", async () => {
  const f = fixture(false), result = await f.host.ensureDesktopRouteIsOfficial();
  assert.equal(result.changed, false); assert.equal(result.installed, false);
  assert.equal(f.host.currentOperation(), null); assert.deepEqual(f.calls, []);
  f.host.lifecycleOperation = "pre-existing-operation";
  await assert.rejects(f.host.ensureDesktopRouteIsOfficial(), /pre-existing-operation/);
  assert.equal(f.host.currentOperation(), "pre-existing-operation"); assert.deepEqual(f.calls, []);
  emit("DESKTOP_MIGRATION_EARLY_RETURN", { idleGate: null, existingGateRetained: true, delegateCalls: 0 });
});
