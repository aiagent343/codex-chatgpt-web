"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { EventEmitter } = require("node:events");
const directory = path.join(__dirname, "../electron");
const sources = Object.fromEntries(["process-tree", "runtime-command", "runtime", "main"]
  .map(name => [name, fs.readFileSync(path.join(directory, name + ".cjs"), "utf8")]));
const policy = "CODEX_WEB_GPT_DISABLE_PROCESS_TREE_TERMINATION";
const p = path.win32, root = "Z:\\memory-termination-candidate";
const drain = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };

// Evaluate the actual modules. Child creation/signalling and all storage are
// in-memory boundaries: this suite must never execute or signal a real process.
function fixture(env = { [policy]: "1" }, platform = "win32") {
  const native = [], spawned = [], reads = [], authority = [], logs = [], operations = [];
  const timers = new Set(), files = new Set();
  const deny = () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); };
  const denied = new Proxy({}, { get: () => deny });
  const resourcesPath = p.join(root, "resources");
  files.add(p.join(resourcesPath, "runtime", "runtime", platform === "win32" ? "bun.exe" : "bun"));
  files.add(p.join(resourcesPath, "runtime", "app", "cli.js"));
  const memoryFs = new Proxy({ existsSync(file) {
    assert(file.startsWith(root + "\\"), "out-of-scope storage read " + file);
    reads.push(file); return files.has(file);
  } }, { get: (target, key) => target[key] || deny });
  const child = Object.assign(new EventEmitter(), {
    pid: 17, exitCode: null, signalCode: null,
    stdout: new EventEmitter(), stderr: new EventEmitter(),
    kill(signal) { native.push({ kind: "child.kill", signal }); return true; },
  });
  const memoryProcess = { platform, env: { ...env }, resourcesPath,
    kill(pid, signal) { native.push({ kind: "process.kill", pid, signal }); return true; } };
  const loaded = {};
  function load(name) {
    if (loaded[name]) return loaded[name];
    const context = vm.createContext({ module: { exports: {} }, Buffer, Error, AggregateError,
      process: memoryProcess,
      setTimeout(fn, ms) { const timer = { fn, ms }; timers.add(timer); return timer; },
      clearTimeout(timer) { timers.delete(timer); },
      require(dependency) {
        if (dependency === "node:path") return p;
        if (dependency === "node:fs") return memoryFs;
        if (dependency === "node:child_process") return {
          spawn(executable, args, options) { spawned.push({ executable, args: [...args], options }); return child; },
          spawnSync(executable, args, options) {
            native.push({ kind: "spawnSync", executable, args: [...args], options }); return { status: 0 };
          },
        };
        if (dependency === "./process-tree.cjs") return load("process-tree");
        if (dependency === "./runtime-command.cjs") return load("runtime-command");
        if (dependency === "./logging.cjs") return { redactText: text => text };
        assert(["node:os", "node:crypto", "./atomic-file.cjs", "./codex-binary-authority.cjs",
          "./codex-cli-launcher.cjs"].includes(dependency), dependency);
        return denied;
      },
    });
    vm.runInContext(sources[name], context, { filename: "actual-" + name + ".cjs" });
    return loaded[name] = context.module.exports;
  }
  const tree = load("process-tree");
  const host = Object.create(load("runtime").RuntimeHost.prototype);
  const logger = Object.fromEntries(["info", "warn", "error"].map(level =>
    [level, (event, detail) => logs.push({ level, event, detail })]));
  Object.assign(host, {
    active: null, activeChild: null, lifecycleOperation: null, platform,
    codexHome: p.join(root, "core", "codex-cli"), desktopCodexHome: p.join(root, "unused-desktop"),
    codexJournalPath: p.join(root, "core", "codex-cli", "integration-journal.json"),
    codexExecutablePath: p.join(root, "core", "codex-cli", "pinned-codex.exe"),
    browserDescriptorPath: p.join(root, "user-data", "browser.json"),
    sourceRoot: p.join(root, "source"), app: { isPackaged: true }, logger,
    codexAuthorityVerifier(executable) { authority.push(executable); return { executable }; },
    publishOperation: operation => operations.push(operation),
    supervisor: new Proxy({}, { get: () => deny }),
  });
  let state = { coreSetupComplete: true, codexCatalogVerified: true };
  return { tree, child, host, native, spawned, reads, authority, timers, logs, operations,
    state: () => state,
    async startupChain() {
      const main = sources.main, marker = "  } else void (async () => {";
      const begin = main.indexOf(marker, main.indexOf("const receipt = await runRecoveryDependencyStartup"));
      const end = main.indexOf('  app.on("activate",', begin);
      const restoreBegin = main.indexOf("async function restoreCodexRouteAfterRuntimeFailure(");
      const restoreEnd = main.indexOf("\nfunction trayImage()", restoreBegin);
      assert(begin > 0 && end > begin && restoreBegin > 0 && restoreEnd > restoreBegin);
      const context = vm.createContext({ Error, runtimeHost: host, runtimeSupervisor: host.supervisor,
        logger, ISOLATED_CODEX: { codexHome: host.codexHome },
        stateStore: { read: () => state, update(patch) { state = { ...state, ...patch }; return state; } },
        send() {}, publishOperation: operation => operations.push(operation),
        startCatalogVerificationMonitor: deny, stopCatalogVerificationMonitor() {},
        shouldRepairRouteAfterFailedStartup: deny, bridgeRouteStartupPlan: deny,
      });
      // Actual main failure handler AND its actual route-restoration helper;
      // restoreBridgeRoute/its quarantine gate are not substituted.
      vm.runInContext(main.slice(restoreBegin, restoreEnd), context);
      return vm.runInContext(main.slice(begin + "  } else void ".length, end), context);
    },
  };
}

test("explicit termination opt-out refuses every signalling branch before native dispatch", () => {
  for (const platform of ["win32", "linux"]) for (const pid of [17, undefined]) {
    const f = fixture({ [policy]: " 1 " }, platform); f.child.pid = pid;
    assert.throws(() => f.tree.terminateOwnedProcessTree(f.child),
      error => error.code === "process_tree_termination_policy_denied" && error.message.includes(policy));
    assert.deepEqual(f.native, []); assert.equal(f.child.exitCode, null); assert.equal(f.child.signalCode, null);
  }
});

test("invalid explicit policies fail closed and no-child remains a no-op", () => {
  for (const value of ["false", "yes", "2"]) {
    const f = fixture({ [policy]: value });
    assert.throws(() => f.tree.terminateOwnedProcessTree(f.child),
      error => error.code === "process_tree_termination_policy_denied" && /must be 0 or 1/.test(error.message));
    assert.deepEqual(f.native, []);
  }
  const empty = fixture(); empty.tree.terminateOwnedProcessTree(null); assert.deepEqual(empty.native, []);
});

test("unset, blank and zero preserve existing termination delegation without real OS calls", () => {
  for (const env of [{}, { [policy]: " " }, { [policy]: "0" }]) {
    const f = fixture(env); f.tree.terminateOwnedProcessTree(f.child);
    assert.equal(f.native.length, 1); assert.equal(f.native[0].kind, "spawnSync");
    assert.deepEqual(f.native[0].args, ["/PID", "17", "/T", "/F"]);
    const fallback = fixture(env); fallback.child.pid = undefined;
    fallback.tree.terminateOwnedProcessTree(fallback.child);
    assert.deepEqual(fallback.native, [{ kind: "child.kill", signal: "SIGTERM" }]);
    const posix = fixture(env, "linux"); posix.tree.terminateOwnedProcessTree(posix.child, "SIGKILL");
    assert.deepEqual(posix.native, [{ kind: "process.kill", pid: -17, signal: "SIGKILL" }]);
  }
});

test("actual ordinary route-status timeout preserves cause, UNKNOWN and late-close exclusion", async () => {
  const f = fixture();
  const pending = f.host.ensureDesktopRouteIsOfficial().then(() => assert.fail("must fail"), error => error);
  await drain();
  assert.equal(f.authority.length, 1); assert.equal(f.spawned.length, 1);
  assert.deepEqual(f.spawned[0].args.slice(1), ["route", "status"]);
  assert.equal(f.spawned[0].options.env.CODEX_HOME, f.host.desktopCodexHome);
  f.child.stdout.emit("data", Buffer.from("original-partial-result"));
  const deadline = [...f.timers].find(timer => timer.ms === 15_000); assert(deadline); deadline.fn();
  await drain();
  console.log("ORDINARY_TIMEOUT_NATIVE_BOUNDARY " + JSON.stringify({ native: f.native, timers: [...f.timers].map(x => x.ms) }));
  assert.deepEqual(f.native, [], "must refuse BEFORE Windows taskkill dispatch");
  const failure = await pending;
  assert.equal(failure.cause.code, "runtime_close_unproved");
  assert.equal(failure.cause.cause.cause.code, "process_tree_termination_policy_denied");
  assert.equal(failure.cause.details.stdout, "original-partial-result");
  assert.equal(failure.cause.details.childCloseObserved, false);
  assert.equal(failure.cause.details.nativeTreeVerified, false);
  assert.equal(failure.cause.details.replayAllowed, false);
  assert.equal(f.host.activeChild, f.child); assert(f.host.currentOperation());
  assert.equal(f.timers.size, 0); assert.equal(f.child.exitCode, null);
  f.child.exitCode = 1; f.child.emit("exit", 1, null); f.child.emit("close", 1, null);
  assert.equal(f.host.activeChild, f.child); assert(f.host.currentOperation());
  await assert.rejects(f.host.ensureDesktopRouteIsOfficial());
  await assert.rejects(f.host.restoreBridgeRoute());
  await assert.rejects(f.host.run("second-command", []));
  assert.equal(f.spawned.length, 1); assert.deepEqual(f.native, []); assert.equal(f.timers.size, 0);
  console.log("ORDINARY_TIMEOUT_QUARANTINE " + JSON.stringify({ code: failure.cause.code,
    details: failure.cause.details, currentOperation: f.host.currentOperation(), lateCloseDidNotReplay: true }));
});

test("actual main startup catch cannot restore or restart after termination denial", async () => {
  const f = fixture(); const pending = f.startupChain(); await drain();
  const deadline = [...f.timers].find(timer => timer.ms === 15_000); assert(deadline); deadline.fn();
  await drain(); assert.deepEqual(f.native, []); await pending;
  assert.equal(f.spawned.length, 1); assert.equal(f.timers.size, 0);
  assert.equal(f.state().coreSetupComplete, false); assert.equal(f.state().codexCatalogVerified, false);
  assert(f.host.currentOperation()); assert.equal(f.host.activeChild, f.child);
  assert.equal(f.operations.some(operation => operation.status === "completed"), false);
  const startupFailure = f.logs.find(log => log.event === "runtime.startup_failed");
  assert(startupFailure); assert.match(startupFailure.detail.message, new RegExp(policy));
  const restorationRefusal = f.logs.find(log => log.event === "bridge.route_restore_after_runtime_failure_failed");
  assert(restorationRefusal); assert.match(restorationRefusal.detail.message, /settlement unproved/);
  f.child.exitCode = 0; f.child.emit("exit", 0, null); f.child.emit("close", 0, null);
  assert(f.host.currentOperation()); assert.equal(f.spawned.length, 1); assert.deepEqual(f.native, []);
  console.log("MAIN_STARTUP_DENIAL " + JSON.stringify({ startupFailure, restorationRefusal,
    spawned: f.spawned.length, nativeCalls: f.native.length, state: f.state(), lateCloseRetained: !!f.host.currentOperation() }));
});

test("cooperative scoped status close still succeeds with termination disabled", async () => {
  const f = fixture(); const pending = f.host.ensureDesktopRouteIsOfficial(); await drain();
  f.child.stdout.emit("data", Buffer.from('{"installed":false,"active":false}'));
  f.child.stdout.emit("end"); f.child.stderr.emit("end");
  f.child.exitCode = 0; f.child.emit("exit", 0, null); f.child.emit("close", 0, null);
  const result = await pending;
  assert.equal(result.changed, false); assert.equal(result.installed, false);
  assert.equal(f.host.currentOperation(), null); assert.equal(f.host.activeChild, null);
  assert.equal(f.timers.size, 0); assert.deepEqual(f.native, []); assert.equal(f.spawned.length, 1);
});
