"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { pathToFileURL } = require("node:url");
const ts = require("typescript"), jsxRuntime = require("react/jsx-runtime");
const root = path.resolve(__dirname, "..");
const deny = () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); };
const denied = new Proxy({}, { get: () => deny });

async function mainFixture() {
  const handlers = new Map(), events = [], failures = [], initialization = [];
  let setupCalls = 0, smokeCalls = 0, destroyedHosts = 0;
  const record = name => () => { initialization.push(name); };
  const state = { sessionRefreshReminderAt: "2099-01-01T00:00:00Z", onboardingComplete: true,
    coreSetupComplete: false, codexCatalogVerified: false, browserMode: "ELECTRON_EMBEDDED",
    browserModePreferenceConfirmed: true, bridgeEnabled: false,
    browserSmokePassed: false, browserSmokeVersion: null };
  const stateStore = { read: () => ({ ...state }), update: patch => { Object.assign(state, patch); return { ...state }; } };
  const logger = { info() {}, warn() {}, error(event, detail) { failures.push({ event, detail }); }, recent: () => [] };
  const app = { isPackaged: true, getVersion: () => "2.0.3",
    setName: record("name"), setAppUserModelId: record("id"), setPath: record("path"),
    getPath: () => "Z:/explicit-memory-only", on: record("app-handler"),
    commandLine: { appendSwitch: record("switch") }, async whenReady() {}, quit: deny, exit: deny };
  const ipcMain = { handle(channel, handler) {
    assert.ok(!handlers.has(channel)); handlers.set(channel, handler);
  }, on: record("ipc-on") };
  class Window {
    constructor() { this.webContents = { on() {}, setWindowOpenHandler() {}, isDestroyed: () => false,
      send(channel, value) { events.push([channel, value]); } }; }
    setMenuBarVisibility() {}
    on() {}
    once() {}
    isDestroyed() { return false; }
    async loadFile() { initialization.push("renderer-loaded"); }
  }
  class Control { async start() { return this; } descriptor() { return {}; } }
  class Browser {
    async refreshAuthentication() {}
    snapshot() { return { fixtureOnly: true }; }
    async smokeTest() {
      assert.equal(state.browserMode, "ELECTRON_EMBEDDED", "system host does not implement the legacy smoke action");
      smokeCalls++; return { fixtureOnly: true };
    }
    async probeAuthentication() { return { authenticated: true, fixtureOnly: true }; }
    destroy() { destroyedHosts++; }
  }
  class Tray { setToolTip() {} setContextMenu() {} on() {} }
  const modules = {
    "node:fs": { mkdirSync: record("memory-mkdir"), existsSync: () => false, appendFileSync: deny, readFileSync: deny },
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
    "./runtime.cjs": { RuntimeHost: function () {
      return { async ensureDesktopRouteIsOfficial() { return { changed: false }; },
        async upgradeManagedRuntime() { return { updated: false }; },
        async bridgeStatus() { return { installed: true, active: false, catalogActive: false }; },
        mcpCredentialsConfigured: () => false, currentOperation: () => null,
        async setupCore() { setupCalls++; throw new Error("MEMORY_INSTALL_PORT_REACHED"); } };
    } },
    "./runtime-supervisor.cjs": { RuntimeSupervisor: function () { return { startIfConfigured: deny }; } },
    "./local-launch-targets.cjs": denied,
    "./runtime-install.cjs": { ensurePackagedRuntime: deny },
    "./recovery-startup-policy.cjs": { launcherStartupPolicy: () => ({ deferred: false }) },
    "./state.cjs": { createStateStore: () => stateStore, shouldRepairRouteAfterFailedStartup: () => false,
      nextSessionRefreshReminderAt: () => "2099-01-02T00:00:00Z",
      bridgeRouteStartupPlan: () => ({ shouldStartRuntime: false }) },
    "./window-state.cjs": { MIN_WINDOW_BOUNDS: { width: 1, height: 1 },
      readWindowState: () => ({ bounds: { width: 100, height: 100 } }), trackWindowState() {} },
  };
  // Full main source; all external effects are explicit memory ports or denied.
  vm.runInNewContext(fs.readFileSync(path.join(root, "electron/main.cjs"), "utf8"), {
    module: { exports: {} }, __dirname: path.join(root, "electron"), Error, AggregateError, Buffer, URL,
    setTimeout: deny, clearTimeout: deny, setInterval: deny, clearInterval: deny,
    process: { platform: "win32", argv: ["memory-launcher"], env: {}, resourcesPath: "Z:/explicit-memory-only/resources",
      once: record("process-once"), on: record("process-on") },
    require(name) { assert.ok(Object.hasOwn(modules, name), name); return modules[name]; },
  });
  for (let turn = 0; turn < 50; turn++) await Promise.resolve();
  assert.deepEqual(failures, []);
  assert.ok(initialization.includes("renderer-loaded"));
  return { state, events,
    invoke: (channel, ...args) => handlers.get(channel)({ fixtureOnly: true }, ...args),
    counts: () => ({ setupCalls, smokeCalls, destroyedHosts }) };
}

async function rendererFixture(snapshot) {
  const invocations = [], subscriptions = new Map();
  let api;
  vm.runInNewContext(fs.readFileSync(path.join(root, "electron/preload.cjs"), "utf8"), {
    require(name) {
      assert.equal(name, "electron");
      return { contextBridge: { exposeInMainWorld(key, value) { assert.equal(key, "codexWebLauncher"); api = value; } },
        ipcRenderer: {
          async invoke(channel, ...args) {
            invocations.push([channel, ...args]); assert.equal(channel, "launcher:snapshot"); return structuredClone(snapshot);
          },
          on(channel, listener) { assert.ok(!subscriptions.has(channel)); subscriptions.set(channel, listener); },
          removeListener(channel, listener) { assert.equal(subscriptions.get(channel), listener); subscriptions.delete(channel); },
          send: deny,
        } };
    },
  });
  let assetBases = 0;
  const sourcePath = path.join(root, "src/App.tsx");
  const output = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    fileName: sourcePath,
    compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    reportDiagnostics: true,
    transformers: { before: [context => {
      const visit = node => {
        if (ts.isPropertyAccessExpression(node) && ts.isMetaProperty(node.expression)
          && node.expression.keywordToken === ts.SyntaxKind.ImportKeyword
          && node.expression.name.text === "meta" && node.name.text === "url") {
          assetBases++;
          return context.factory.createStringLiteral(pathToFileURL(sourcePath).href);
        }
        return ts.visitEachChild(node, visit, context);
      };
      return source => ts.visitNode(source, visit);
    }] },
  });
  assert.equal(assetBases, 3);
  assert.deepEqual(output.diagnostics.filter(d => d.category === ts.DiagnosticCategory.Error), []);
  const slots = [], effects = [];
  let cursor = 0, firstRender = true;
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (firstRender) slots[index] = initial;
      return [slots[index], value => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
    },
    useEffect(effect) { if (firstRender) effects.push(effect); },
    useCallback: callback => callback, useLayoutEffect: deny, useMemo: deny, useRef: deny,
  };
  const modules = {
    react: hooks, "react/jsx-runtime": jsxRuntime, "motion/react": { AnimatePresence: () => null },
    "./i18n": { copyFor: () => ({}) }, "./icons": { Icon: deny }, "./auth-confirmation": { runSingleFlight: deny },
  };
  const exports = {};
  // Full App and preload. Only import.meta asset bases are adapted for the loader.
  // Inspect actual App output props; this is not a DOM or native UI test.
  vm.runInNewContext(output.outputText, {
    exports, URL, Error, window: { codexWebLauncher: api },
    require(name) { assert.ok(Object.hasOwn(modules, name), name); return modules[name]; },
  });
  const render = () => { cursor = 0; const element = exports.App(); firstRender = false; return element; };
  const findShell = node => {
    if (Array.isArray(node)) return node.map(findShell).find(Boolean);
    if (!node || typeof node !== "object") return null;
    if (node.type?.name === "LauncherShell") return node.props;
    return findShell(node.props?.children);
  };
  render();
  assert.equal(effects.length, 1);
  const cleanup = effects[0]();
  for (let turn = 0; turn < 12; turn++) await Promise.resolve();
  assert.equal(findShell(render()).snapshot.smokePassed, true, "fixture prior pass only");
  return {
    props: () => findShell(render()),
    receive: state => subscriptions.get("launcher:state-changed")({}, structuredClone(state)),
    close() {
      cleanup();
      assert.equal(subscriptions.size, 0);
      assert.deepEqual(invocations, [["launcher:snapshot"]], "no automatic retry or other IPC action");
    },
  };
}

test("actual mode revocation removes prior smoke admission in main and both App state paths", async t => {
  const main = await mainFixture();
  // Prime previous success through the actual handler, but the smoke port is memory-only.
  // This does not establish a real browser, authentication, smoke or installation pass.
  await main.invoke("launcher:browser-smoke");
  const prior = await main.invoke("launcher:snapshot");
  assert.equal(prior.smokePassed, true);
  const eventRenderer = await rendererFixture(prior);
  const resultRenderer = await rendererFixture(prior);
  const next = await main.invoke("launcher:browser-mode", "SYSTEM_CHROME");
  const stateEvents = main.events.filter(([channel]) => channel === "launcher:state-changed");
  assert.equal(stateEvents.length, 1);
  eventRenderer.receive(stateEvents[0][1]);
  resultRenderer.props().updateState(next);
  const current = await main.invoke("launcher:snapshot");
  let setupError = null;
  try { await main.invoke("launcher:setup-core"); } catch (error) { setupError = error.message; }
  const observed = {
    persistedPass: main.state.browserSmokePassed,
    eventProjection: eventRenderer.props().snapshot.smokePassed,
    returnedStateProjection: resultRenderer.props().snapshot.smokePassed,
    snapshotPass: current.smokePassed,
    ...main.counts(), setupError,
  };
  eventRenderer.close(); resultRenderer.close();
  t.diagnostic(JSON.stringify(observed));
  assert.deepEqual(observed, {
    persistedPass: false, eventProjection: false, returnedStateProjection: false, snapshotPass: false,
    setupCalls: 0, smokeCalls: 1, destroyedHosts: 1,
    setupError: "Run the browser smoke test before installing the Codex integration",
  });
});
