"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { pathToFileURL } = require("node:url");
const dir = path.join(__dirname, "../electron");

test("actual main shares the first runtime preparation failure across snapshots and runtime callers", async t => {
  const deny = () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); };
  const denied = new Proxy({}, { get: () => deny });
  const handlers = new Map(), initialization = [], failures = [], providers = [], warnings = [];
  let preparations = 0;
  const primary = new Error("copied payload mismatch");
  const cleanup = new Error("temporary cleanup unproved");
  const original = new AggregateError([primary, cleanup], "preparation and cleanup failed", { cause: primary });
  const record = name => () => { initialization.push(name); };
  const state = { sessionRefreshReminderAt: "2099-01-01T00:00:00Z", onboardingComplete: true,
    coreSetupComplete: false, codexCatalogVerified: false, browserMode: "SYSTEM_CHROME", bridgeEnabled: false };
  const stateStore = { read: () => ({ ...state }), update: deny };
  const logger = { info() {}, warn(event, detail) { warnings.push({ event, detail }); }, error(event, detail) { failures.push({ event, detail }); }, recent: () => [] };
  const app = { isPackaged: true, getVersion: () => "2.0.3",
    setName: record("name"), setAppUserModelId: record("id"), setPath: record("path"),
    getPath: () => "Z:/explicit-memory-only", on: record("app-handler"),
    commandLine: { appendSwitch: record("switch") }, async whenReady() {}, quit: deny, exit: deny };
  const ipcMain = { handle(channel, handler) {
    assert.ok(!handlers.has(channel)); handlers.set(channel, handler);
  }, on: record("ipc-on") };
  class Window {
    constructor() { this.webContents = { on() {}, setWindowOpenHandler() {}, isDestroyed: () => false, send: deny }; }
    setMenuBarVisibility() {}
    on() {}
    once() {}
    isDestroyed() { return false; }
    async loadFile() { initialization.push("renderer-loaded"); }
  }
  class Control { async start() { return this; } descriptor() { return {}; } }
  class Browser { async refreshAuthentication() {} snapshot() { return { fixtureOnly: true }; } }
  class Tray { setToolTip() {} setContextMenu() {} on() {} }
  const modules = {
    "node:fs": { mkdirSync: record("memory-mkdir"), existsSync: () => false, appendFileSync: deny },
    "node:path": path, "node:url": { pathToFileURL }, "node:os": { homedir: () => "Z:/explicit-memory-only" },
    "node:child_process": denied,
    "node:net": { createServer: () => ({ unref() {}, once() {}, listen(_p, _h, callback) { callback(); },
      address: () => ({ port: 32997 }), close(callback) { callback(); } }) },
    electron: { app, ipcMain, BrowserWindow: Window, nativeTheme: {}, screen: { getAllDisplays: () => [] },
      Tray, Menu: { buildFromTemplate: () => [] }, nativeImage: { createFromPath: () => ({ resize: () => ({}) }) },
      shell: denied, dialog: denied },
    "./browser-host.cjs": { BrowserHost: Browser },
    "./system-browser.cjs": { SystemBrowserHost: Browser, SYSTEM_CHROME_MODE: "SYSTEM_CHROME",
      ELECTRON_EMBEDDED_MODE: "ELECTRON_EMBEDDED" },
    "./control-server.cjs": { BrowserControlServer: Control },
    "./model-browser-open-command.cjs": { bindModelBrowserOpenCommand: () => ({ gotLock: true, commandOnly: false }) },
    "./model-browser-open-admission.cjs": denied,
    "./codex-cli-launcher.cjs": { isolatedCodexPaths: () => ({}) },
    "./codex-binary-authority.cjs": { managedCodexExecutablePath: () => "Z:/explicit-memory-only/codex.exe" },
    "./autostart.cjs": { getAutostart: () => ({ supported: false }), setAutostart: deny },
    "./logging.cjs": { registerLoggedIpc: (ipc, _logger, channel, handler) => ipc.handle(channel, handler),
      createLogger: () => logger, createLifecycleLogger: () => logger, installProcessDiagnosticGuards() {} },
    "./runtime.cjs": { RuntimeHost: function ({ runtimeRootProvider }) {
      providers.push(runtimeRootProvider);
      return { async ensureDesktopRouteIsOfficial() { return { changed: false }; },
        async upgradeManagedRuntime() { return { updated: false }; },
        async bridgeStatus() { return { installed: true, active: false, catalogActive: false }; },
        mcpCredentialsConfigured: () => false, currentOperation: () => null };
    } },
    "./runtime-supervisor.cjs": { RuntimeSupervisor: function ({ runtimeRootProvider }) {
      providers.push(runtimeRootProvider); return { startIfConfigured: deny };
    } },
    "./local-launch-targets.cjs": denied,
    "./abandoned-runtime.cjs": denied,
    "./runtime-install.cjs": { ensurePackagedRuntime(options) {
      assert.equal(options.allowMaterialization, true);
      const detail = { code: "runtime_backup_cleanup_deferred", path: "memory-only-backup" };
      options.onCleanupWarning(detail);
      assert.ok(warnings.some(row => row.event === "runtime.backup_cleanup_deferred" && row.detail === detail));
      preparations++; throw original;
    } },
    "./recovery-startup-policy.cjs": { launcherStartupPolicy: () => ({ deferred: false }) },
    "./state.cjs": { createStateStore: () => stateStore, shouldRepairRouteAfterFailedStartup: () => false,
      bridgeRouteStartupPlan: () => ({ shouldStartRuntime: false }) },
    "./window-state.cjs": { MIN_WINDOW_BOUNDS: { width: 1, height: 1 },
      readWindowState: () => ({ bounds: { width: 100, height: 100 } }), trackWindowState() {} },
  };
  const context = vm.createContext({ module: { exports: {} }, __dirname: dir, Error, AggregateError, Buffer, URL,
    setTimeout: deny, clearTimeout: deny, setInterval: deny, clearInterval: deny,
    process: { platform: "win32", argv: ["memory-launcher"], env: {}, resourcesPath: "Z:/explicit-memory-only/resources",
      once: record("process-once"), on: record("process-on") },
    require(name) { assert.ok(Object.hasOwn(modules, name), name); return modules[name]; },
  });
  // Entire unchanged main source. Constructors, network, Electron, filesystem and
  // materialization endpoints are explicit memory delegates; no real handles exist.
  new vm.Script(fs.readFileSync(path.join(dir, "main.cjs"), "utf8"), { filename: "actual-main.cjs" }).runInContext(context);
  for (let turn = 0; turn < 50; turn++) await Promise.resolve();
  assert.ok(initialization.includes("renderer-loaded"));
  assert.deepEqual(failures, []);
  assert.equal(providers.length, 2);
  assert.equal(providers[0], providers[1], "both runtime consumers share actual startup closure");
  const invoke = handlers.get("launcher:snapshot"); assert.equal(typeof invoke, "function");
  assert.throws(() => providers[0](), error => error === original);
  const snapshot1 = await invoke({ fixtureOnly: true });
  const snapshot2 = await invoke({ fixtureOnly: true });
  assert.throws(() => providers[1](), error => error === original);
  t.diagnostic(JSON.stringify({ preparationAttempts: preparations, snapshots: 2,
    snapshotIdentity: snapshot2.buildIdentity, originalCauseRetained: original.cause === primary,
    sameRuntimeProvider: providers[0] === providers[1] }));
  assert.equal(preparations, 1, "snapshot and later runtime callers must not repeat failed preparation");
  assert.equal(JSON.stringify(snapshot1.buildIdentity), JSON.stringify({ sourceCommit: null, buildId: null, bundleId: null }));
  assert.equal(JSON.stringify(snapshot2.buildIdentity), JSON.stringify(snapshot1.buildIdentity));
  assert.deepEqual(original.errors, [primary, cleanup]);
});
