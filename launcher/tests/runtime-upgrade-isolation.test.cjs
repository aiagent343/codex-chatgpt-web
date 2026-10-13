"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const directory = path.join(__dirname, "../electron");
const runtimeSource = fs.readFileSync(path.join(directory, "runtime.cjs"), "utf8");
const supervisorSource = fs.readFileSync(path.join(directory, "runtime-supervisor.cjs"), "utf8");
const main = fs.readFileSync(path.join(directory, "main.cjs"), "utf8");
const root = "Z:\\memory-candidate", p = path.win32;
const descriptor = p.join(root, "user-data", "browser.json");
const configPath = p.join(root, "core", "config.json");
const cliHome = p.join(root, "core", "codex-cli"), desktopHome = p.join(root, "desktop-unused");
const journal = p.join(cliHome, "integration-journal.json");

function config(releaseVersion = "2.0.2", patch = {}) {
  return { version: 3, mode: "browser-only", browserHost: "launcher", releaseVersion,
    browserHostDescriptorPath: descriptor, host: "127.0.0.1", port: 28741,
    controlToken: "synthetic_control_token_".repeat(3), contextWindow: 65536, appName: "Memory candidate",
    chromeExecutablePath: p.join(root, "inert-browser.exe"), storageStatePath: p.join(root, "storage.json"),
    brokerSocketPath: "\\\\.\\pipe\\memory-candidate", headed: true, proAvailable: false,
    autoApproveToolCalls: false, runtimeCommand: [p.join(root, "inert-runtime.exe")], ...patch };
}

// Complete RuntimeHost and Supervisor modules, actual configuration readers and
// validators. All process and file writes are denied or recorded in memory.
function fixture(saved = config(), env = {}) {
  const calls = [], reads = [], commands = [], writes = [], failures = [], files = new Map();
  if (saved !== null) files.set(configPath, JSON.stringify(saved));
  const deny = () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); };
  const denied = new Proxy({}, { get: () => deny });
  const scoped = file => { assert(file.startsWith(root + "\\"), "out-of-scope path " + file); return file; };
  const memoryFs = new Proxy({
    existsSync(file) { reads.push(scoped(file)); return files.has(file); },
    readFileSync(file) { reads.push(scoped(file)); assert(files.has(file)); return files.get(file); },
    readdirSync(file) { reads.push(scoped(file)); return []; },
  }, { get(target, key) { return target[key] || (() => { writes.push(key); return deny(); }); } });
  function load(source) {
    const context = vm.createContext({ module: { exports: {} }, Error, AggregateError, Buffer, structuredClone,
      process: { platform: "win32", env }, setTimeout: deny, clearTimeout: deny,
      require(name) {
        if (name === "node:fs") return memoryFs;
        if (name === "node:path") return p;
        assert(["node:net", "node:os", "node:crypto", "node:child_process", "./atomic-file.cjs",
          "./runtime-command.cjs", "./logging.cjs", "./process-tree.cjs", "./codex-binary-authority.cjs",
          "./codex-cli-launcher.cjs", "./system-proxy.cjs"].includes(name), name);
        return denied;
      } });
    vm.runInContext(source, context); return context.module.exports;
  }
  const supervisor = Object.create(load(supervisorSource).RuntimeSupervisor.prototype);
  Object.assign(supervisor, { configPath, browserDescriptorPath: descriptor,
    async stopForSetup() { calls.push("stop"); return deny(); } });
  const { RuntimeHost } = load(runtimeSource);
  const host = new RuntimeHost({ app: { getVersion: () => "2.0.3", getPath: () => p.join(root, "user-data") },
    logger: { info() {}, warn() {} }, sourceRoot: p.join(root, "source"), browserDescriptorPath: descriptor,
    codexHome: cliHome, desktopCodexHome: desktopHome, codexJournalPath: journal,
    codexExecutablePath: p.join(cliHome, "pinned-codex.exe"), launchAgentsDir: p.join(root, "unused-agents"),
    supervisor, codexAuthorityVerifier() { calls.push("verify-authority"); return {}; } });
  host.run = async (name, args, options = {}) => {
    commands.push({ name, args: [...args], env: options.env });
    assert.deepEqual([...args], ["route", "status"]);
    if (name === "desktop-route-migration") {
      assert.equal(options.env.CODEX_HOME, desktopHome);
      assert.equal(options.env.CODEX_CHATGPT_WEB_CODEX_JOURNAL, p.join(root, "core", "codex", "integration-journal.json"));
      return { stdout: JSON.stringify({ installed: false, active: false }) };
    }
    assert.equal(name, "runtime-upgrade-route");
    return { stdout: JSON.stringify({ installed: true, active: true, errors: [] }) };
  };
  host.runSetup = async (name, args) => { calls.push("setup"); commands.push({ name, args: [...args] }); return { stdout: "memory-result" }; };
  return { host, supervisor, calls, reads, commands, writes, failures, files,
    async startupChain() {
      const marker = "  } else void (async () => {";
      const begin = main.indexOf(marker, main.indexOf("const receipt = await runRecoveryDependencyStartup"));
      const end = main.indexOf('  app.on("activate",', begin);
      assert(begin > 0 && end > begin);
      let state = { coreSetupComplete: true, codexCatalogVerified: true };
      const context = vm.createContext({ Error, runtimeHost: host, runtimeSupervisor: supervisor,
        logger: { info() {}, warn() {}, error(_event, detail) { failures.push(detail.message); } },
        ISOLATED_CODEX: { codexHome: cliHome },
        stateStore: { read: () => state, update(patch) { state = { ...state, ...patch }; return state; } },
        send() {}, publishOperation() {}, startCatalogVerificationMonitor: deny, stopCatalogVerificationMonitor() {},
        shouldRepairRouteAfterFailedStartup: () => false, bridgeRouteStartupPlan: () => ({ shouldStartRuntime: false }),
        async restoreCodexRouteAfterRuntimeFailure() { calls.push("restore-after-failure"); return { restored: false }; },
      });
      return vm.runInContext(main.slice(begin + "  } else void ".length, end), context);
    },
    async startupPrefix() {
      const begin = main.indexOf("    const desktopMigration = await runtimeHost.ensureDesktopRouteIsOfficial();");
      const end = main.indexOf("    if (upgrade.updated)", begin);
      assert(begin > 0 && end > begin);
      const context = vm.createContext({ runtimeHost: host, logger: { info() {} }, ISOLATED_CODEX: { codexHome: cliHome } });
      return vm.runInContext(`(async () => {${main.slice(begin, end)}return upgrade;})()`, context);
    } };
}

test("disabled runtime upgrade rejects an old owned config before route, setup or restart", async () => {
  const f = fixture(config(), { CODEX_WEB_GPT_DISABLE_RUNTIME_UPGRADE: "1" });
  await assert.rejects(f.host.upgradeManagedRuntime(), /CODEX_WEB_GPT_DISABLE_RUNTIME_UPGRADE/);
  assert.deepEqual(f.calls, ["verify-authority"]); assert.deepEqual(f.commands, []); assert.deepEqual(f.writes, []);
});

test("normal main startup prefix honors opt-out after scoped non-migrating status", async () => {
  const f = fixture(config(), { CODEX_WEB_GPT_DISABLE_RUNTIME_UPGRADE: " 1 " });
  await assert.rejects(f.startupPrefix(), /CODEX_WEB_GPT_DISABLE_RUNTIME_UPGRADE/);
  assert.deepEqual(f.calls, ["verify-authority"]);
  assert.equal(f.commands.length, 1); assert.equal(f.commands[0].name, "desktop-route-migration");
  assert.equal(f.host.currentOperation(), null); assert.deepEqual(f.writes, []);
});

test("no config, current version and external ownership remain non-upgrading", async () => {
  for (const saved of [null, config("2.0.3"), config("2.0.2", { browserHost: "managed-chrome" })]) {
    const f = fixture(saved, { CODEX_WEB_GPT_DISABLE_RUNTIME_UPGRADE: "1" });
    assert.equal((await f.startupPrefix()).updated, false);
    assert.deepEqual(f.calls, ["verify-authority"]);
    assert.equal(f.commands.length, 1); assert.deepEqual(f.writes, []);
  }
});

test("invalid explicit upgrade policy fails closed even without a configured runtime", async () => {
  for (const value of ["yes", "false", "2"]) {
    const f = fixture(null, { CODEX_WEB_GPT_DISABLE_RUNTIME_UPGRADE: value });
    await assert.rejects(f.host.upgradeManagedRuntime(), /CODEX_WEB_GPT_DISABLE_RUNTIME_UPGRADE/);
    assert.deepEqual(f.commands, []); assert.deepEqual(f.writes, []);
  }
});

test("complete startup failure chain does not turn a policy refusal into route repair", async () => {
  for (const value of ["1", "invalid-policy"]) {
    const f = fixture(config(), { CODEX_WEB_GPT_DISABLE_RUNTIME_UPGRADE: value });
    await f.startupChain();
    assert.equal(f.calls.includes("setup"), false);
    assert.equal(f.calls.includes("restore-after-failure"), false);
    assert.match(f.failures[0] || "", /CODEX_WEB_GPT_DISABLE_RUNTIME_UPGRADE/);
    assert.equal(f.commands.length, 1); assert.deepEqual(f.writes, []);
  }
});

test("ordinary non-policy startup failures retain the existing route-restoration handling", async () => {
  const f = fixture();
  f.host.upgradeManagedRuntime = async () => { throw new Error("synthetic ordinary failure"); };
  await f.startupChain();
  assert.deepEqual(f.calls, ["restore-after-failure"]);
  assert.deepEqual(f.failures, ["synthetic ordinary failure"]);
});

test("opt-out never bypasses activity, binary authority or config/foreign-journal rejection", async () => {
  const env = { CODEX_WEB_GPT_DISABLE_RUNTIME_UPGRADE: "1" };
  const busy = fixture(config(), env); busy.host.activeChild = { exitCode: null, signalCode: null };
  await assert.rejects(busy.host.upgradeManagedRuntime(), /previous runtime process shutdown/);
  assert.deepEqual(busy.calls, []);
  const authority = fixture(null, env);
  authority.host.codexAuthorityVerifier = () => { throw new Error("bad pinned bytes"); };
  await assert.rejects(authority.host.upgradeManagedRuntime(), /bad pinned bytes/);
  const invalid = fixture(config("2.0.2", { browserHostDescriptorPath: "Z:\\foreign\\browser.json" }), env);
  await assert.rejects(invalid.host.upgradeManagedRuntime(), /different launcher browser host/);
  const foreign = fixture(null, env);
  foreign.files.set(journal, JSON.stringify({ configPath: "Z:\\foreign\\config.toml" }));
  await assert.rejects(foreign.startupPrefix(), /target is foreign/);
  for (const f of [busy, authority, invalid, foreign]) { assert.equal(f.commands.length, 0); assert.deepEqual(f.writes, []); }
});

test("without explicit opt-out the existing upgrade request still includes restart-service", async () => {
  for (const env of [{}, { CODEX_WEB_GPT_DISABLE_RUNTIME_UPGRADE: " " }, { CODEX_WEB_GPT_DISABLE_RUNTIME_UPGRADE: "0" }]) {
    const f = fixture(config(), env);
    assert.equal((await f.host.upgradeManagedRuntime()).updated, true);
    assert.deepEqual(f.calls, ["verify-authority", "setup"]);
    assert(f.commands[1].args.includes("--restart-service"));
    assert.equal(f.commands[1].name, "runtime-upgrade"); assert.deepEqual(f.writes, []);
  }
});
