const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { launcherStartupPolicy, runRecoveryDependencyStartup } = require("../electron/recovery-startup-policy.cjs");
const { RuntimeSupervisor } = require("../electron/runtime-supervisor.cjs");

test("normal hidden, smoke and explicit deferred startup are separate policies", () => {
  assert.equal(launcherStartupPolicy(["--hidden"], { packaged: true }).deferred, false);
  assert.equal(launcherStartupPolicy(["--hidden", "--launcher-smoke-test"], { packaged: true }).smoke, true);
  assert.equal(launcherStartupPolicy(["--hidden", "--recovery-dependency=fixture-001"], { packaged: true }).deferred, true);
  for (const argv of [["--recovery-dependency=fixture-001"], ["--hidden", "--recovery-dependency"],
    ["--hidden", "--recovery-dependency=../escape"], ["--hidden", "--recovery-dependency=a"],
    ["--hidden", "--recovery-dependency=fixture-001", "--recovery-dependency=fixture-002"],
    ["--hidden", "--recovery-dependency=fixture-001", "--launcher-smoke-test"]]) {
    assert.throws(() => launcherStartupPolicy(argv, { packaged: true }));
  }
  assert.throws(() => launcherStartupPolicy(["--hidden", "--recovery-dependency=fixture-001"], { packaged: false }));
});

test("actual supervisor start path passes the deferred mode to the child CLI before spawning", async () => {
  for (const deferred of [false, true]) {
    const captured = [];
    const supervisor = new RuntimeSupervisor({ app: { isPackaged: false, getVersion: () => "2.0.3" },
      sourceRoot: "C:\\fixture", coreHome: "C:\\fixture", recoveryDependency: deferred,
      logger: { info() {}, warn() {}, error() {} }, systemProxyEnvironment: () => ({}),
      spawnProcess(executable, args, options) {
        captured.push({ executable, args, options });
        throw new Error("NO_NATIVE_SPAWN_BOUNDARY");
      } });
    supervisor.readConfig = () => ({ mode: "browser-only", releaseVersion: "2.0.3" });
    supervisor.readState = () => null; supervisor.proxyHealth = async () => false;
    supervisor.tryWriteState = () => true;
    await assert.rejects(supervisor.startIfConfigured(), /NO_NATIVE_SPAWN_BOUNDARY/);
    assert.equal(captured.length, 1);
    assert.deepEqual(captured[0].args.slice(2), deferred ? ["serve", "--recovery-dependency"] : ["serve"]);
    assert.equal(captured[0].options.cwd, "C:\\fixture");
    assert.equal(captured[0].options.windowsHide, true);
    if (deferred) {
      await assert.rejects(supervisor.startIfConfigured(), /consumed/);
      assert.equal(captured.length, 1);
    }
  }
});

function supervisorFixture() {
  const calls = [];
  const supervisor = new RuntimeSupervisor({ app: { getVersion: () => "2.0.3" }, coreHome: "C:\\fixture",
    recoveryDependency: true, logger: { info() {}, warn() {}, error() {} } });
  supervisor.readConfig = () => ({ mode: "browser-only", releaseVersion: "2.0.3" });
  supervisor.readState = () => null;
  supervisor.proxyHealth = async () => false;
  supervisor.startTunnel = async () => calls.push("tunnel-noop");
  supervisor.startDaemon = async () => { calls.push("daemon"); supervisor.daemon = { pid: 321 }; };
  supervisor.writeState = () => calls.push("write-owned-state");
  supervisor.stopStaleOwnedRuntime = async () => { calls.push("FORBIDDEN-STOP"); throw new Error("forbidden"); };
  return { supervisor, calls };
}

test("deferred supervisor admits one start and no retry or stale-owner stop", async () => {
  const { supervisor, calls } = supervisorFixture();
  const policy = launcherStartupPolicy(["--hidden", "--recovery-dependency=fixture-001"], { packaged: true });
  const [a, b] = await Promise.all([runRecoveryDependencyStartup({ policy, runtimeSupervisor: supervisor }),
    runRecoveryDependencyStartup({ policy, runtimeSupervisor: supervisor })]);
  assert.equal(a.runtimePid, 321); assert.equal(b.runtimePid, 321);
  assert.equal(a.liveBrowserVerified, false); assert.equal(a.modelWarmupRequests, 0);
  assert.equal(calls.filter(v => v === "daemon").length, 1);
  await assert.rejects(supervisor.startIfConfigured(), /consumed/);
  supervisor.scheduleRecovery("daemon");
  assert.equal(supervisor.restartTimers.daemon, null);
  assert.ok(!calls.includes("FORBIDDEN-STOP"));
});

for (const fault of ["missing-config", "different-release", "full-mode", "existing-runtime", "unknown-owner", "launch-unknown"]) {
  test(`deferred supervisor fails closed on ${fault} without setup/stop/retry`, async () => {
    const { supervisor, calls } = supervisorFixture();
    if (fault === "missing-config") supervisor.readConfig = () => null;
    if (fault === "different-release") supervisor.readConfig = () => ({ mode: "browser-only", releaseVersion: "1.0.0" });
    if (fault === "full-mode") supervisor.readConfig = () => ({ mode: "full", releaseVersion: "2.0.3" });
    if (fault === "existing-runtime") supervisor.proxyHealth = async () => true;
    if (fault === "unknown-owner") supervisor.readState = () => ({ daemonPid: process.pid, daemonExecutable: "C:\\unknown.exe" });
    if (fault === "launch-unknown") {
      supervisor.startDaemon = async () => { calls.push("daemon-unknown"); throw new Error("UNKNOWN"); };
      supervisor.cleanupFailedStart = async () => calls.push("bounded-cleanup");
      supervisor.tryWriteState = () => {};
    }
    const policy = launcherStartupPolicy(["--hidden", "--recovery-dependency=fixture-001"], { packaged: true });
    await assert.rejects(runRecoveryDependencyStartup({ policy, runtimeSupervisor: supervisor }));
    await assert.rejects(supervisor.startIfConfigured(), /consumed/);
    assert.ok(!calls.includes("FORBIDDEN-STOP"));
    if (fault !== "launch-unknown") assert.ok(!calls.includes("daemon"));
  });
}

// Execute the complete actual start() function, with only external host boundaries replaced.
// No Electron/Chrome/NSIS is launched; GUI visibility still needs a packaged live check.
const { mainStartFixture } = require("./helpers/main-start-fixture.cjs");
test("actual main normal hidden startup still refreshes Browser and runs normal migration path", async () => {
  const { calls } = await mainStartFixture(["--hidden"]);
  for (const name of ["hidden:true", "browser-auth", "desktop-migration", "upgrade", "runtime-start", "catalog-monitor"]) assert.ok(calls.includes(name), name);
});
test("actual main smoke exits without Browser or normal runtime startup", async () => {
  const { calls } = await mainStartFixture(["--hidden", "--launcher-smoke-test"]);
  assert.ok(calls.includes("quit"));
  for (const name of ["browser-auth", "desktop-migration", "upgrade", "runtime-start", "catalog-monitor"]) assert.ok(!calls.includes(name), name);
});
test("actual main deferred startup bypasses Browser, setup, route repair and no-tray show; claims once", async () => {
  const f = await mainStartFixture(["--hidden", "--recovery-dependency=fixture-001"], { onboarded: false, tray: false });
  assert.ok(f.calls.includes("runtime-start") && f.calls.includes("hidden:true"));
  for (const name of ["browser-auth", "desktop-migration", "upgrade", "route-read", "catalog-monitor", "autostart", "window-show", "window-event:ready-to-show", "FORBIDDEN-RESTORE", "quit"]) assert.ok(!f.calls.includes(name), name);
  const receipt = [...f.files.entries()].find(([name]) => name.includes("startup-fixture"));
  assert.equal(JSON.parse(receipt[1]).liveBrowserVerified, false);
  await assert.rejects(f.context.fixtureStart(), /EEXIST/);
  assert.equal(f.calls.filter(v => v === "runtime-start").length, 1);
});
