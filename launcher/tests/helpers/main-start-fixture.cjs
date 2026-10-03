const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm"), assert = require("node:assert/strict");
const { launcherStartupPolicy, runRecoveryDependencyStartup } = require("../../electron/recovery-startup-policy.cjs");
// Executes the actual complete main.start source. Host/Electron boundaries are explicit fixture inputs.
// This helper must never be called a packaged Electron acceptance.
async function mainStartFixture(argv, { onboarded = true, tray = true, userData = "C:\\fixture",
  realIO = false, runtimeRoot = "C:\\fixture\\runtime", sourceRoot = "C:\\fixture", coreHome = userData,
  codex = {}, browserDescriptorPath = "C:\\fixture\\browser.json", SupervisorOverride, loadPreparation,
} = {}) {
  const source = fs.readFileSync(path.join(__dirname, "../../electron/main.cjs"), "utf8");
  const startSource = source.slice(source.indexOf("async function start() {"), source.indexOf("\nvoid start().catch"));
  const calls = [], files = new Map(), events = new Map();
  let state = { onboardingComplete: onboarded, autoStart: false, sessionRefreshReminderAt: 1,
    browserMode: "system-chrome", coreSetupComplete: true, codexCatalogVerified: true };
  class Supervisor {
    constructor(options) { calls.push(`supervisor:${options.recoveryDependency}`); if (options.recoveryDependency) {
      assert.equal(options.recoveryDatabaseCheckpoint, "AB".repeat(32)); assert.equal(options.recoveryStorageCheckpoint, "CD".repeat(32));
    } }
    async startIfConfigured() { calls.push("runtime-start"); return { status: "ready", daemonPid: 321 }; }
    runtimeCommand() { return { executable: "fixture", args: [], cwd: "C:\\fixture" }; }
    readConfig() { return { mode: "browser-only" }; }
  }
  class Host {
    async ensureDesktopRouteIsOfficial() { calls.push("desktop-migration"); return { changed: false }; }
    async upgradeManagedRuntime() { calls.push("upgrade"); return { updated: false }; }
    async bridgeStatus() { calls.push("route-read"); return { installed: true, active: true, catalogActive: true }; }
  }
  const logger = { info() {}, warn() {}, error() {} };
  const context = vm.createContext({
    launcherStartupPolicy, runRecoveryDependencyStartup,
    loadLauncherCheckpointPreparation: loadPreparation || (() => ({ recoveryDatabaseCheckpoint: "AB".repeat(32), recoveryStorageCheckpoint: "CD".repeat(32), verifyRecoveryPreparation() {} })),
    process: { argv, platform: "win32", pid: 100, env: { CODEX_WEB_GPT_SMOKE_FILE: "C:\\fixture\\smoke.json" }, once() {} },
    app: { isPackaged: true, commandLine: { appendSwitch() {} }, requestSingleInstanceLock: () => true,
      whenReady: async () => {}, getPath: () => userData, getVersion: () => "2.0.3", on: (name, fn) => events.set(name, fn) },
    path: path.win32, fs: realIO ? fs : { existsSync: () => true, mkdirSync() {}, writeFileSync(name, body, options) {
      if (options?.flag === "wx" && files.has(name)) throw new Error("EEXIST"); files.set(name, body);
    } }, findFreePort: async () => 50419, ensurePackagedRuntime: () => runtimeRoot,
    CORE_HOME: coreHome, SOURCE_ROOT: sourceRoot, DESKTOP_CODEX_HOME: "C:\\desktop",
    ISOLATED_CODEX: codex, MANAGED_CODEX_EXECUTABLE: codex.executablePath || "C:\\fixture\\codex.exe", BROWSER_DESCRIPTOR_PATH: browserDescriptorPath,
    PRODUCT_DISPLAY_NAME: "Fixture", SYSTEM_CHROME_MODE: "system-chrome", nativeTheme: {},
    createStateStore: () => ({ read: () => state, update: patch => (state = { ...state, ...patch }) }),
    getAutostart: () => ({ supported: true, enabled: false }), setAutostart: () => calls.push("autostart"),
    createLogger: () => logger, lifecycle: logger,
    createWindow: options => { calls.push(`hidden:${options.startHidden}`); return { once: name => calls.push(`window-event:${name}`), destroy() {} }; },
    BrowserControlServer: class { constructor(options) { this.options = options; } async start() { return this; } async close() {} },
    createConfiguredBrowserHost: () => ({ refreshAuthentication: async () => calls.push("browser-auth"), destroy() {} }),
    RuntimeSupervisor: SupervisorOverride || Supervisor, RuntimeHost: Host, registerIpc() {}, createTray: () => tray,
    showMainWindow: () => calls.push("window-show"), loadRenderer: async () => calls.push("renderer"), publishOperation() {},
    spawnSync: () => ({ status: 0, stdout: "2.0.3", stderr: "" }), commitAppQuit: () => calls.push("quit"),
    shouldRepairRouteAfterFailedStartup: () => false, bridgeRouteStartupPlan: () => ({ shouldStartRuntime: true }),
    send() {}, startCatalogVerificationMonitor: () => calls.push("catalog-monitor"), stopCatalogVerificationMonitor() {},
    restoreCodexRouteAfterRuntimeFailure: async () => { calls.push("FORBIDDEN-RESTORE"); return {}; }, requestQuit() {},
  });
  vm.runInContext(`${startSource}\nglobalThis.fixtureStart=start;`, context);
  await context.fixtureStart();
  await new Promise(resolve => setImmediate(resolve));
  return { calls, files, context };
}

module.exports = { mainStartFixture };
