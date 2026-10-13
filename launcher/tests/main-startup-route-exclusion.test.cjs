"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { pathToFileURL } = require("node:url");
const dir = path.join(__dirname, "../electron");
const deny = () => { throw new Error("UNADMITTED_SIDE_EFFECT"); };
const denied = new Proxy({}, { get: () => deny });
function load(file) {
  const context = vm.createContext({ module: { exports: {} }, Error, AggregateError, Buffer,
    structuredClone, process: { platform: "win32", env: {} }, setTimeout: deny, clearTimeout: deny,
    require(name) {
      assert(["node:fs", "node:path", "node:os", "node:crypto", "node:child_process",
        "./atomic-file.cjs", "./runtime-command.cjs", "./logging.cjs", "./process-tree.cjs",
        "./codex-binary-authority.cjs", "./codex-cli-launcher.cjs"].includes(name), name);
      return denied;
    },
  });
  new vm.Script(fs.readFileSync(path.join(dir, file), "utf8"), { filename: file }).runInContext(context);
  return context.module.exports;
}
async function startup(kind, { isolated = false, recoveryFailure = false, refusalCode = null } = {}) {
  const { RuntimeHost } = load("runtime.cjs"), { registerLoggedIpc } = load("logging.cjs");
  const stateFunctions = load("state.cjs");
  const calls = [], logs = [], operations = [], fatal = [], initialization = [];
  const handlers = new Map(), appEvents = new Map();
  const primary = Object.freeze(new Error("route status failed before settlement"));
  const host = Object.create(RuntimeHost.prototype);
  Object.assign(host, { active: null, activeChild: null, lifecycleOperation: null,
    async ensureDesktopRouteIsOfficial() { calls.push("migration"); return { changed: false }; },
    async upgradeManagedRuntime() { calls.push("upgrade"); return { updated: false }; },
    async run(name) {
      calls.push(name);
      if (kind === "disabled") return { stdout: '{"installed":true,"active":false,"catalogActive":false}' };
      if (kind === "pending") host.activeChild = { exitCode: null, signalCode: null };
      throw primary;
    },
  });
  let state = { sessionRefreshReminderAt: "2099-01-01T00:00:00Z", onboardingComplete: true,
    coreSetupComplete: true, codexCatalogVerified: true, browserMode: isolated ? "ELECTRON_EMBEDDED" : "SYSTEM_CHROME", bridgeEnabled: true };
  const stateStore = { read: () => ({ ...state }), update(patch) { state = { ...state, ...patch }; return { ...state }; } };
  const logger = Object.fromEntries(["info", "warn", "error", "debug"].map(level =>
    [level, (event, detail) => logs.push({ level, event, detail })]));
  logger.recent = () => logs.slice();
  const record = name => () => { initialization.push(name); };
  const app = { isPackaged: false, setName: record("app-name"), setAppUserModelId: record("app-id"),
    setPath: record("app-path"), getPath: () => "Z:/synthetic-only",
    on(name, handler) { appEvents.set(name, handler); }, commandLine: { appendSwitch: record("switch") },
    async whenReady() {}, quit: record("app-quit"), exit(code) { fatal.push(code); }, getVersion: () => "fixture" };
  const ipcMain = { handle(name, handler) { handlers.set(name, handler); }, on: record("ipc-on") };
  class Window {
    constructor() { initialization.push("window-created"); this.webContents = { on: record("web-handler"), setWindowOpenHandler: record("window-handler"),
      isDestroyed: () => false, send(channel, value) { if (channel === "launcher:operation") operations.push(value); } }; }
    setMenuBarVisibility() {}
    on() {}
    once() {}
    isDestroyed() { return false; }
    async loadFile() { initialization.push("renderer-loaded"); }
  }
  class Control { async start() { initialization.push("control-start"); return this; } descriptor() { return {}; } }
  class Browser { constructor() { initialization.push("browser-created"); } async refreshAuthentication() { initialization.push("synthetic-auth-refresh"); } }
  class Tray { setToolTip() {} setContextMenu() {} on() {} }
  const modules = {
    "node:fs": { mkdirSync: record("synthetic-mkdir"), appendFileSync: record("synthetic-fatal-log") },
    "node:path": path, "node:url": { pathToFileURL }, "node:os": { homedir: () => "Z:/synthetic-only" },
    "node:child_process": denied,
    "node:net": { createServer: () => ({ unref() {}, once() {}, listen(_p, _h, cb) { cb(); },
      address: () => ({ port: 32998 }), close(cb) { cb(); } }) },
    electron: { app, ipcMain, BrowserWindow: Window, nativeTheme: {}, screen: { getAllDisplays: () => [] },
      Tray, Menu: { buildFromTemplate: () => [] }, nativeImage: { createFromPath: () => ({ resize: () => ({}) }) },
      shell: denied, dialog: { showErrorBox: record("synthetic-error-box") } },
    "./browser-host.cjs": { BrowserHost: Browser },
    "./system-browser.cjs": { SystemBrowserHost: Browser, SYSTEM_CHROME_MODE: "SYSTEM_CHROME",
      ELECTRON_EMBEDDED_MODE: "ELECTRON_EMBEDDED" },
    "./control-server.cjs": { BrowserControlServer: Control },
    "./model-browser-open-command.cjs": { bindModelBrowserOpenCommand: () => ({ gotLock: true, commandOnly: false }) },
    "./model-browser-open-admission.cjs": denied,
    "./codex-cli-launcher.cjs": { isolatedCodexPaths: () => ({}) },
    "./codex-binary-authority.cjs": { managedCodexExecutablePath: () => "Z:/synthetic-only/codex.exe" },
    "./autostart.cjs": { getAutostart: () => ({ supported: false }), setAutostart: deny },
    "./logging.cjs": { registerLoggedIpc, createLogger: () => logger, createLifecycleLogger: () => logger,
      installProcessDiagnosticGuards: record("diagnostic-delegate") },
    "./runtime.cjs": { RuntimeHost: function () { return host; } },
    "./local-launch-targets.cjs": { configuredWorkbenchPort: () => 28742 }, "./runtime-install.cjs": denied,
    "./abandoned-runtime.cjs": { async reconcileUnusedRuntime(options) {
      assert(isolated, "default/formal startup must not reconcile candidate ownership");
      initialization.push("unused-reconciliation");
      assert.equal(options.workbenchPort, 28742);
      assert.equal(options.browserMode, "ELECTRON_EMBEDDED");
      if (recoveryFailure) throw Object.assign(new Error("candidate runtime remains unconfirmed"), { code: refusalCode });
      return { recovered: true, fixtureOnly: true, historicalExitCode: null };
    } },
    "./runtime-supervisor.cjs": { RuntimeSupervisor: function () {
      return { async startIfConfigured() { calls.push("start"); return { status: "ready" }; },
        async shutdown() { calls.push("shutdown"); },
        readConfig: () => ({ mode: "full" }) };
    }},
    "./recovery-startup-policy.cjs": { launcherStartupPolicy: () => ({ deferred: false }) },
    "./state.cjs": { ...stateFunctions, createStateStore: () => stateStore },
    "./window-state.cjs": { MIN_WINDOW_BOUNDS: { width: 1, height: 1 },
      readWindowState: () => ({ bounds: { width: 100, height: 100 } }), trackWindowState: record("window-state-delegate") },
  };
  const context = vm.createContext({ module: { exports: {} }, __dirname: dir, Error, AggregateError, Buffer, URL,
    setTimeout: deny, clearTimeout: deny, setImmediate,
    setInterval() { initialization.push("synthetic-interval"); return { unref() {} }; },
    clearInterval: record("synthetic-clear-interval"),
    process: { platform: "win32", argv: ["synthetic-launcher"], env: isolated ? {
      CODEX_WEB_GPT_LAUNCHER_DATA_DIR: "Z:/synthetic-only/launcher",
      CODEX_WEB_GPT_WORKBENCH_HOME: "Z:/synthetic-only/workbench",
    } : {},
      once: record("process-once"), on: record("process-on") },
    require(name) { assert(Object.hasOwn(modules, name), name); return modules[name]; },
  });
  // Execute unchanged full main, including its real start() and chained failure
  // handling. External initialization ports are in-memory substitutes only.
  new vm.Script(fs.readFileSync(path.join(dir, "main.cjs"), "utf8"), { filename: "actual-main.cjs" }).runInContext(context);
  // This fixture has only immediately resolved delegates, not real I/O/timers.
  for (let turn = 0; turn < 50; turn++) await Promise.resolve();
  if (recoveryFailure) return { fatal, initialization, calls, handlers, appEvents, operations, state };
  assert.deepEqual(fatal, [], "synthetic initialization must reach the real startup chain");
  assert(initialization.includes("renderer-loaded"));
  assert.deepEqual(calls.slice(0, 3), ["migration", "upgrade", "bridge-status"]);
  return { calls, logs, operations, host, primary, state, initialization };
}
const emit = (name, data) => console.log(name + " " + Buffer.from(JSON.stringify(data)).toString("base64"));
test("actual auto-start refuses the unsettled route failure without losing its primary error", async () => {
  const f = await startup("pending");
  const failure = f.operations.find(x => x.name === "runtime-start" && x.status === "failed");
  const observation = { starts: f.calls.filter(x => x === "start").length, commandCalls: f.calls,
    gate: f.host.currentOperation(), failureMessage: failure?.message ?? null,
    primary: f.primary.message, startupFailureLogged: f.logs.some(x => x.event === "runtime.startup_failed"),
    restorationRefused: f.logs.some(x => x.event === "bridge.route_restore_after_runtime_failure_failed") };
  emit("AUTO_START_UNSETTLED", observation);
  assert.equal(observation.starts, 0, "unsettled route failure must not authorize Supervisor startup");
  assert.equal(observation.gate, "previous runtime process shutdown");
  assert.equal(f.calls.length, 3, "outer recovery must not dispatch a replacement route command");
  assert(failure.message.startsWith(f.primary.message));
  assert(observation.startupFailureLogged && observation.restorationRefused);
  assert.equal(f.state.coreSetupComplete, false);
});
test("actual auto-start retains the settled route-error fallback", async () => {
  const f = await startup("settled");
  assert.equal(f.calls.filter(x => x === "start").length, 1);
  assert.equal(f.host.currentOperation(), null);
  assert(f.logs.some(x => x.event === "bridge.route_status_failed"));
  assert.equal(f.operations.length, 0);
  assert(f.initialization.includes("synthetic-interval"));
  emit("AUTO_START_SETTLED", { starts: 1, gate: null, failureOperations: 0 });
});
test("actual auto-start retains the disabled route plan", async () => {
  const f = await startup("disabled");
  assert.equal(f.calls.filter(x => x === "start").length, 0);
  assert.equal(f.operations.length, 0); assert.equal(f.state.bridgeEnabled, false);
  assert(!f.logs.some(x => x.event === "bridge.route_status_failed"));
  emit("AUTO_START_DISABLED", { starts: 0, bridgeEnabled: false, failureOperations: 0 });
});
test("isolated actual main reconciles before creating a window or starting its runtime", async () => {
  const f = await startup("settled", { isolated: true });
  assert.equal(f.initialization.filter(x => x === "unused-reconciliation").length, 1);
  assert(f.initialization.indexOf("unused-reconciliation") < f.initialization.indexOf("window-created"));
  assert.equal(f.calls.filter(x => x === "start").length, 1);
});
test("reconciliation refusal in actual main never allocates a window or starts runtime", async () => {
  const f = await startup("settled", { isolated: true, recoveryFailure: true });
  assert.deepEqual(f.fatal, [1]);
  assert.equal(f.initialization.includes("window-created"), false);
  assert.equal(f.calls.includes("start"), false);
});
test("known unconfirmed recovery opens the real read-only main window without starting any runtime", async () => {
  const f = await startup("settled", { isolated: true, recoveryFailure: true,
    refusalCode: "abandoned_runtime_unconfirmed" });
  assert.deepEqual(f.fatal, []);
  assert(f.initialization.includes("window-created"));
  assert(f.initialization.includes("renderer-loaded"));
  for (const name of ["control-start", "browser-created", "synthetic-auth-refresh", "synthetic-interval"])
    assert(!f.initialization.includes(name), name);
  assert.deepEqual(f.calls, []);
  const snapshot = await f.handlers.get("launcher:snapshot")({});
  assert.equal(snapshot.browser, null);
  assert.equal(snapshot.operation.status, "failed");
  assert.match(snapshot.operation.message, /candidate runtime remains unconfirmed/);
  assert.equal(snapshot.state.coreSetupComplete, true, "do not fabricate setup flags");
  for (const [name, handler] of f.handlers) {
    if (["launcher:snapshot", "launcher:logs", "launcher:window-state"].includes(name)) continue;
    await assert.rejects(() => handler({}), /candidate runtime remains unconfirmed/, name);
  }
  assert.deepEqual(f.calls, [], "mutation IPC cannot start, stop or repair anything");
  let prevented = false;
  f.appEvents.get("before-quit")({ preventDefault() { prevented = true; } });
  await new Promise(setImmediate);
  assert(prevented);
  assert(f.initialization.includes("app-quit"));
  assert.deepEqual(f.calls, [], "closing the read-only window must not shut down an unconfirmed runtime");
});
