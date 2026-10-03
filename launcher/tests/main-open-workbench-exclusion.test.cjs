"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { pathToFileURL } = require("node:url");
const electronDir = path.join(__dirname, "../electron");
const deny = () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); };
const denied = new Proxy({}, { get: () => deny });
function exportedModule(file) {
  const context = vm.createContext({
    module: { exports: {} }, Error, AggregateError, Buffer, structuredClone,
    process: Object.freeze({ platform: "win32", env: Object.freeze({}) }),
    setTimeout: deny, clearTimeout: deny,
    require(name) {
      assert(["node:fs", "node:path", "node:os", "node:crypto", "node:child_process",
        "./atomic-file.cjs", "./runtime-command.cjs", "./logging.cjs", "./process-tree.cjs",
        "./codex-binary-authority.cjs", "./codex-cli-launcher.cjs"].includes(name), name);
      return denied;
    },
  });
  new vm.Script(fs.readFileSync(path.join(electronDir, file), "utf8"), { filename: file }).runInContext(context);
  return context.module.exports;
}
async function fixture(pending, ready = true) {
  // Load full real modules; constructors and real filesystem/process ports never run.
  const { RuntimeHost } = exportedModule("runtime.cjs");
  const { registerLoggedIpc } = exportedModule("logging.cjs");
  const host = Object.create(RuntimeHost.prototype);
  Object.assign(host, { active: null, lifecycleOperation: null,
    activeChild: pending ? { exitCode: null, signalCode: null } : null });
  const calls = [], failures = [], handlers = new Map(), initialization = [];
  const result = Object.freeze({ url: "http://127.0.0.1:17842/", fixtureOnly: true });
  const logger = {
    info(event) { calls.push(event); },
    error(event, detail) { failures.push({ event, channel: detail.channel, message: detail.message }); },
  };
  let bootFinished;
  const boot = new Promise(resolve => { bootFinished = resolve; });
  const record = name => () => { initialization.push(name); };
  const app = {
    isPackaged: false,
    setName: record("setName"), setAppUserModelId: record("setAppUserModelId"),
    setPath: record("setPath"), getPath: () => "Z:/synthetic-only/app-data",
    on: record("app.on"), commandLine: { appendSwitch: record("appendSwitch") },
    exit(code) { assert.equal(code, 0); initialization.push("synthetic-exit"); bootFinished(); },
    quit: deny, whenReady: deny,
  };
  const ipcMain = {
    handle(channel, handler) { assert(!handlers.has(channel)); handlers.set(channel, handler); },
    on: record("ipc.on"),
  };
  const sourceRequires = new Set([
    "./browser-host.cjs", "./system-browser.cjs", "./control-server.cjs",
    "./model-browser-open-admission.cjs", "./autostart.cjs", "./runtime.cjs",
    "./runtime-install.cjs", "./runtime-supervisor.cjs", "./state.cjs", "./window-state.cjs",
  ]);
  const modules = {
    "node:fs": { mkdirSync: record("synthetic-mkdir") },
    "node:path": path, "node:url": { pathToFileURL },
    "node:os": { homedir: () => "Z:/synthetic-only/user" },
    "node:child_process": denied,
    "node:net": { createServer() {
      // Synchronous in-memory delegates: no socket, port, timer or native resource.
      initialization.push("synthetic-server");
      return { unref() {}, once() {}, listen(_port, _host, callback) { callback(); },
        address: () => ({ port: 32999 }), close(callback) { callback(); } };
    }},
    electron: { app, ipcMain, shell: {
      async openExternal(url) { assert.equal(url, result.url); calls.push("open-external"); },
    }},
    "./codex-cli-launcher.cjs": { isolatedCodexPaths: () => Object.freeze({}) },
    "./codex-binary-authority.cjs": { managedCodexExecutablePath: () => "Z:/synthetic-only/codex.exe" },
    "./logging.cjs": { registerLoggedIpc, createLogger: deny,
      createLifecycleLogger: () => ({ info: record("lifecycle.info"), warn: deny, error: record("lifecycle.error") }),
      installProcessDiagnosticGuards: record("diagnostic-guards") },
    "./local-launch-targets.cjs": {
      configuredWorkbenchPort: () => require("../electron/local-launch-targets.cjs").configuredWorkbenchPort({}),
      async openTrustedWorkbench({ openExternal }) {
      calls.push("trusted-open"); await openExternal(result.url); return result;
    }},
    "./model-browser-open-command.cjs": { bindModelBrowserOpenCommand: () => ({ commandOnly: true, forwarded: true }) },
    "./recovery-startup-policy.cjs": { launcherStartupPolicy: () => ({ deferred: false }) },
  };
  const context = vm.createContext({
    module: { exports: {} }, __dirname: electronDir, Error, AggregateError, Buffer, URL,
    setTimeout: deny, clearTimeout: deny, setInterval: deny, clearInterval: deny,
    process: Object.freeze({ platform: "win32", argv: Object.freeze(["synthetic-launcher"]),
      env: Object.freeze({}), once: record("process.once"), on: record("process.on") }),
    require(name) {
      if (Object.hasOwn(modules, name)) return modules[name];
      assert(sourceRequires.has(name), "unexpected main dependency: " + name);
      return denied;
    },
    fixtureHost: host, fixtureLogger: logger, fixtureState: denied,
    fixtureSupervisor: { async startIfConfigured() {
      calls.push("start"); return ready ? { status: "ready" } : { status: "external", detail: "synthetic nonready" };
    }},
  });
  // Unchanged whole main module, including startup. All initialization endpoints
  // above are substitutes; the synthetic command-only branch ends the bootstrap.
  new vm.Script(fs.readFileSync(path.join(electronDir, "main.cjs"), "utf8"),
    { filename: "actual-main.cjs" }).runInContext(context);
  await boot;
  new vm.Script("runtimeHost = fixtureHost; runtimeSupervisor = fixtureSupervisor;"
    + "registerIpc({ logger: fixtureLogger, stateStore: fixtureState, runtimeRootProvider: () => null });")
    .runInContext(context);
  assert.equal(initialization.filter(x => x === "synthetic-exit").length, 1);
  const handler = handlers.get("launcher:open-workbench"); assert.equal(typeof handler, "function");
  return { invoke: () => handler({ fixtureOnly: true }), host, calls, failures, result };
}
const emit = (name, value) => console.log(name + " " + Buffer.from(JSON.stringify(value)).toString("base64"));
test("actual open-workbench IPC refuses an unsettled RuntimeHost before starting or opening", async () => {
  const f = await fixture(true);
  const blockedBefore = f.host.currentOperation();
  const outcome = await f.invoke().then(value => ({ value }), error => ({ error }));
  const observation = {
    blockedBefore, blockedAfter: f.host.currentOperation(),
    starts: f.calls.filter(x => x === "start").length,
    trustedOpens: f.calls.filter(x => x === "trusted-open").length,
    externalOpens: f.calls.filter(x => x === "open-external").length,
    rejected: Boolean(outcome.error), ipcFailureLogged: f.failures.some(x => x.channel === "launcher:open-workbench"),
    calls: f.calls,
  };
  emit("OPEN_WORKBENCH_UNSETTLED", observation);
  assert.equal(blockedBefore, "previous runtime process shutdown");
  assert.equal(observation.starts, 0, "IPC must consult the existing host exclusion before lifecycle effects");
  assert.equal(observation.trustedOpens, 0); assert.equal(observation.externalOpens, 0);
  assert(observation.rejected && observation.ipcFailureLogged);
  assert.equal(observation.blockedAfter, blockedBefore);
  assert.match(outcome.error.message, /previous runtime process shutdown/);
});
test("actual open-workbench IPC keeps the idle ready path and original result", async () => {
  const f = await fixture(false), result = await f.invoke();
  assert.equal(result, f.result);
  assert.deepEqual(f.calls, ["start", "trusted-open", "open-external", "workbench.opened_by_user"]);
  assert.equal(f.failures.length, 0);
  emit("OPEN_WORKBENCH_READY", { exactResultRetained: true, starts: 1, trustedOpens: 1, externalOpens: 1 });
});
test("actual open-workbench IPC still rejects nonready runtime before opening", async () => {
  const f = await fixture(false, false);
  await assert.rejects(f.invoke(), /Local runtime is external: synthetic nonready/);
  assert.deepEqual(f.calls, ["start"]); assert.equal(f.failures.length, 1);
  emit("OPEN_WORKBENCH_NONREADY", { starts: 1, trustedOpens: 0, externalOpens: 0, rejected: true });
});
