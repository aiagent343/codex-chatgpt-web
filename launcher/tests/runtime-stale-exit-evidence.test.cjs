const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Exercise actual supervisor methods, with all OS, network, process and state IO denied.
// Synthetic absent PIDs are observations, never evidence of a clean historical exit.
function fixture({ status = "ready", daemonPid = 17, configured = true, version = "fixture" } = {}) {
  const denied = () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); };
  const dependency = new Proxy(Object.create(null), { get: () => denied });
  const imports = new Set(["node:fs", "node:net", "node:path", "node:child_process",
    "./atomic-file.cjs", "./logging.cjs", "./process-tree.cjs", "./runtime-command.cjs",
    "./system-proxy.cjs", "./codex-binary-authority.cjs"]);
  const context = vm.createContext({ module: { exports: {} }, Error,
    process: Object.freeze({ platform: "win32", pid: 42 }),
    require(name) {
      assert(imports.has(name), name);
      return name === "./process-tree.cjs"
        ? { processRunning: () => false, terminateOwnedProcessTree: denied }
        : dependency;
    },
  });
  new vm.Script(fs.readFileSync(path.join(__dirname, "../electron/runtime-supervisor.cjs"), "utf8"),
    { filename: "runtime-supervisor.cjs" }).runInContext(context);
  const supervisor = Object.create(context.module.exports.RuntimeSupervisor.prototype);
  const original = Object.freeze({ version: 1, ownerPid: 16, daemonPid, tunnelPid: null,
    status, updatedAt: "2026-09-28T16:27:50.887Z" });
  let marker = original;
  const calls = [];
  const config = Object.freeze({ releaseVersion: version, mode: "browser-only", port: 28741 });
  Object.assign(supervisor, {
    daemon: null, tunnel: null, app: { getVersion: () => "fixture" },
    logger: { info() {}, warn() {}, error: denied },
    restartHistory: {},
    readConfig: () => configured ? config : null,
    readState: () => marker,
    proxyHealth: async () => false,
    proxyHealthPayload: async () => null,
    clearState() { calls.push("clear"); marker = null; },
    writeState(nextStatus) { calls.push("write:" + nextStatus); marker = { status: nextStatus }; },
    async startTunnel() { calls.push("start-tunnel"); },
    async startDaemon() { calls.push("start-daemon"); },
    stopTunnelMonitor() {}, restartTimers: {}, recoveryTasks: new Set(),
    tryWriteState(nextStatus) { calls.push("try-write:" + nextStatus); marker = { status: nextStatus }; },
    ownedRuntimeReady: async () => false,
  });
  return { supervisor, config, original, calls, marker: () => marker };
}

test("absent stale ready process does not authorize clearing its exit evidence", async () => {
  const f = fixture();
  await assert.rejects(() => f.supervisor.stopStaleOwnedRuntime(f.config), /exit is unconfirmed/);
  assert.equal(f.marker(), f.original);
  assert.deepEqual(f.calls, []);
});

test("ordinary startup preserves failed child evidence and refuses a second runtime", async () => {
  const f = fixture({ status: "failed" });
  const result = await f.supervisor.startConfigured();
  assert.equal(result.status, "external");
  assert.match(result.detail, /exit is unconfirmed/);
  assert.equal(f.marker(), f.original);
  assert.deepEqual(f.calls, []);
});

test("version mismatch cannot overwrite disappeared ready ownership as external", async () => {
  const f = fixture({ version: "previous-version" });
  const result = await f.supervisor.startConfigured();
  assert.equal(result.status, "external");
  assert.match(result.detail, /exit is unconfirmed/);
  assert.equal(f.marker(), f.original);
  assert.deepEqual(f.calls, []);
});

test("missing config does not erase unsettled runtime ownership", async () => {
  const f = fixture({ configured: false });
  const result = await f.supervisor.startConfigured();
  assert.equal(result.status, "external");
  assert.match(result.detail, /unsettled/);
  assert.equal(f.marker(), f.original);
  assert.deepEqual(f.calls, []);
});

test("empty inactive failed marker still has no child exit evidence to retain", async () => {
  const f = fixture({ configured: false, status: "failed", daemonPid: null });
  const result = await f.supervisor.startConfigured();
  assert.equal(result.status, "not-configured");
  assert.equal(f.marker(), null);
  assert.deepEqual(f.calls, ["clear"]);
});

test("verified graceful shutdown still settles the original matched child", async () => {
  const f = fixture();
  f.supervisor.proxyHealthPayload = async () => ({ service: "codex-chatgpt-web",
    mode: "browser-only", version: "fixture", pid: 17 });
  f.supervisor.acquireDrain = async () => { f.calls.push("drain"); return true; };
  f.supervisor.control = async (_config, action) => { f.calls.push(action); return { status: "ok" }; };
  f.supervisor.waitForProcessExit = async () => { f.calls.push("exit"); };
  f.supervisor.waitForPortRelease = async () => { f.calls.push("port"); };
  assert.equal(await f.supervisor.stopStaleOwnedRuntime(f.config), true);
  assert.equal(f.marker(), null);
  assert.deepEqual(f.calls, ["drain", "shutdown", "exit", "port", "clear"]);
});

test("mismatching live health cannot settle a different recorded child", async () => {
  const f = fixture();
  f.supervisor.proxyHealthPayload = async () => ({ service: "codex-chatgpt-web",
    mode: "browser-only", version: "fixture", pid: 18 });
  await assert.rejects(() => f.supervisor.stopStaleOwnedRuntime(f.config), /does not match/);
  assert.equal(f.marker(), f.original);
  assert.deepEqual(f.calls, []);
});

test("external migration does not erase disappeared child exit evidence", () => {
  const f = fixture();
  assert.throws(() => f.supervisor.prepareExternalMigration(), /unsettled/);
  assert.equal(f.marker(), f.original);
  assert.deepEqual(f.calls, []);
});

test("ordinary close with missing config preserves the prior unsettled marker", async () => {
  const f = fixture({ configured: false });
  await assert.rejects(() => f.supervisor.stopForSetup(), /unsettled/);
  assert.equal(f.marker(), f.original);
  assert.deepEqual(f.calls, []);
});

test("ordinary close rejection cannot replace a previous marker with empty failed state", async () => {
  const f = fixture();
  await assert.rejects(() => f.supervisor.stopForSetup(), /exit is unconfirmed/);
  assert.equal(f.marker(), f.original);
  assert.deepEqual(f.calls, []);
});
