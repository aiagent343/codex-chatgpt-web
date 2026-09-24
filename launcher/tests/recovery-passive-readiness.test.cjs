const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const os = require("node:os"), path = require("node:path");
const { RuntimeSupervisor } = require("../electron/runtime-supervisor.cjs");
const config = { mode: "browser-only", releaseVersion: "2.0.3", host: "127.0.0.1" };
const passive = { service: "codex-chatgpt-web", status: "ok", shutdown_state: "idle", mode: "browser-only", version: "2.0.3", pid: 4242,
  startup_mode: "recovery-dependency", accepting_turns: false, provider_ready: false, model_turns_ready: false,
  active_http_turns: 0, active_browser_turns: 0, active_native_relay_turns: 0 };
const supervisor = options => new RuntimeSupervisor({ app: {}, coreHome: path.join(os.tmpdir(), "unused-readiness"),
  logger: { info() {}, warn() {}, error() {} }, ...options });

test("real HTTP readiness separates passive dependency from accepting normal runtime", async () => {
  let health = { ...passive }, requests = [];
  const server = http.createServer((req, res) => { requests.push(req.url); res.setHeader("content-type", "application/json"); res.end(JSON.stringify(health)); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const c = { ...config, port: server.address().port }, p = supervisor({ recoveryDependency: true }), normal = supervisor({});
    p.daemon = { pid: 4242 }; await p.waitForProxy(c, 1000);
    assert.equal(await normal.startupProxyHealth(c, 1000, 4242), false);
    await assert.rejects(p.control(c, "resume"), /cannot resume/);
    assert.deepEqual(requests.filter(v => v !== "/healthz"), []);
    for (const [key, value] of [["startup_mode", "normal"], ["pid", 1], ["accepting_turns", true], ["provider_ready", true],
      ["model_turns_ready", true], ["active_http_turns", 1], ["active_browser_turns", 1], ["active_native_relay_turns", 1],
      ["version", "wrong"], ["status", "failed"]]) {
      health = { ...passive, [key]: value }; assert.equal(await p.startupProxyHealth(c, 1000, 4242), false, key);
    }
    health = { ...passive, startup_mode: "normal", accepting_turns: true };
    assert.equal(await normal.startupProxyHealth(c, 1000, 4242), true);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test("checkpoint forwarding is explicit, immutable, passive-only and exact", async () => {
  for (const [mode, checkpoint] of [[false, "a".repeat(64)], [true, "bad"], [true, "a".repeat(64) + " --unsafe"]]) {
    assert.throws(() => supervisor({ recoveryDependency: mode, recoveryDatabaseCheckpoint: checkpoint }));
  }
  let captured;
  const p = supervisor({ recoveryDependency: true, recoveryDatabaseCheckpoint: "ab".repeat(32),
    recoveryStorageCheckpoint: "cd".repeat(32),
    runtimeInvocationFactory: ({ args }) => { captured = args; throw new Error("BEFORE_SPAWN"); } });
  await assert.rejects(p.startDaemon(config), /BEFORE_SPAWN/);
  assert.deepEqual(captured, ["serve", "--recovery-dependency", "--recovery-database-checkpoint", "AB".repeat(32),
    "--recovery-storage-checkpoint", "CD".repeat(32)]);
  assert.equal(Object.getOwnPropertyDescriptor(p, "recoveryDatabaseCheckpoint").writable, false);
  assert.equal(Object.getOwnPropertyDescriptor(p, "recoveryStorageCheckpoint").writable, false);
  for (const options of [{ recoveryDatabaseCheckpoint: "A".repeat(64) }, { recoveryStorageCheckpoint: "C".repeat(64) },
    { recoveryDatabaseCheckpoint: "A".repeat(64), recoveryStorageCheckpoint: "bad" }]) {
    assert.throws(() => supervisor({ recoveryDependency: true, ...options }), /paired/);
  }
});

test("same-owner phase flags travel through actual supervisor without extra spawn", async () => {
  let args;
  const p = supervisor({ recoveryDependency: true, recoveryDatabaseCheckpoint: "A".repeat(64),
    recoveryStorageCheckpoint: "C".repeat(64), verifyRecoveryPreparation() {},
    recoveryOwnerOperationIdentity: "synthetic-owner", recoveryOwnerDirectory: os.tmpdir(),
    runtimeInvocationFactory: invocation => { args = invocation.args; throw Error("BEFORE_SPAWN"); } });
  await assert.rejects(p.startDaemon(config), /BEFORE_SPAWN/);
  assert.deepEqual(args.slice(-4), ["--recovery-owner-operation", "synthetic-owner", "--recovery-owner-directory", os.tmpdir()]);
  assert.throws(() => supervisor({ recoveryOwnerOperationIdentity: "synthetic-owner", recoveryOwnerDirectory: os.tmpdir() }));
});

test("same-owner supervisor allows bounded confirmation before waiting for passive health", async () => {
  const p = supervisor({ recoveryDependency: true, recoveryDatabaseCheckpoint: "A".repeat(64),
    recoveryStorageCheckpoint: "C".repeat(64), verifyRecoveryPreparation() {},
    recoveryOwnerOperationIdentity: "synthetic-owner", recoveryOwnerDirectory: os.tmpdir(),
    runtimeInvocationFactory: () => ({ executable: "never-executed", args: [], cwd: os.tmpdir() }) });
  let spawns = 0, deadline;
  p.spawnChild = () => { spawns++; return p.daemon = { pid: 4242 }; };
  p.waitForProxy = async (_config, timeoutMs) => { deadline = timeoutMs; };
  await p.startDaemon(config); assert.equal(spawns, 1); assert.equal(deadline, 45_000);
});

test("owner capture refuses missing/wrong identity, duplicate entry and setup-only completion", async () => {
  const p = supervisor({ recoveryDependency: true, recoveryDatabaseCheckpoint: "A".repeat(64),
    recoveryStorageCheckpoint: "C".repeat(64), verifyRecoveryPreparation() {},
    recoveryOwnerOperationIdentity: "synthetic-owner", recoveryOwnerDirectory: os.tmpdir() });
  await assert.rejects(p.beginRecoveryStartup("wrong-owner"), /missing/);
  p.startIfConfigured = async () => ({ status: "needs-setup" });
  await assert.rejects(p.beginRecoveryStartup("synthetic-owner"), /without a captured owner/);
  await assert.rejects(p.beginRecoveryStartup("synthetic-owner"), /consumed/);
  assert.equal(p.daemon, null);
  assert.equal(p.recoveryOwnerCaptureFailed, true);
});
