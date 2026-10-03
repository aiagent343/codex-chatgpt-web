"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const crypto = require("node:crypto"), { pathToFileURL } = require("node:url");
const electronDir = path.join(__dirname, "../electron");
const deny = () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); };
const denied = new Proxy({}, { get: () => deny });
function load(file, ports) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(electronDir, file), "utf8"), {
    module, Buffer, Error, process: { platform: "win32", env: {} },
    require(name) { assert(Object.hasOwn(ports, name), name); return ports[name]; },
  }, { filename: file });
  return module.exports;
}
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
async function fixture({ failConstruction = true, pauseAdmission = false } = {}) {
  const calls = { oldAdmission: 0, oldBegin: 0, newAdmission: 0, newBegin: 0, destroy: 0, constructions: 0 };
  const admission = deferred(), enteredAdmission = deferred();
  const logger = { info() {}, warn() {}, error() {} };
  const { BrowserControlServer } = load("control-server.cjs", {
    "node:crypto": crypto,
    // No listening socket; original constructor and handle still execute.
    "node:http": { createServer: () => ({ on() {} }) },
  });
  const { registerLoggedIpc } = load("logging.cjs", { "node:fs": denied, "node:path": path, "./atomic-file.cjs": denied });
  const stopped = new Error("synthetic startup checkpoint after control callback capture");
  const constructionFailure = new Error("synthetic replacement construction failure");
  let control;
  class CapturedControl extends BrowserControlServer {
    async start() { control = this; throw stopped; }
  }
  class ReplacementHost {
    constructor() { calls.constructions++; if (failConstruction) throw constructionFailure; }
    async refreshAuthentication() {}
    snapshot() { return { fixtureOnly: true }; }
    async ensureTurnAdmissionReady() { calls.newAdmission++; }
    beginTurn() { calls.newBegin++; return { fixtureOnly: true }; }
  }
  const originalHost = { activeTraceId: null, destroy() { calls.destroy++; },
    async ensureTurnAdmissionReady() { calls.oldAdmission++; enteredAdmission.resolve(); if (pauseAdmission) await admission.promise; },
    beginTurn() { calls.oldBegin++; return { fixtureOnly: true }; } };
  let state = { browserMode: "SYSTEM_CHROME", browserModePreferenceConfirmed: true,
    sessionRefreshReminderAt: "synthetic reminder", coreSetupComplete: false, onboardingComplete: false };
  const stateStore = { read: () => state, update(patch) { state = { ...state, ...patch }; return state; } };
  const handlers = new Map(), boot = deferred();
  const app = { isPackaged: false, setName() {}, setAppUserModelId() {}, setPath() {},
    getPath: () => "Z:/synthetic-only/app-data", on() {}, commandLine: { appendSwitch() {} },
    whenReady: async () => {}, exit(code) { boot.resolve(code); }, quit: deny };
  const ipcMain = { on() {}, handle(channel, handler) { assert(!handlers.has(channel)); handlers.set(channel, handler); } };
  class InertWindow {
    constructor() { this.webContents = { on() {}, setWindowOpenHandler() {}, isDestroyed: () => false, send() {} }; }
    setMenuBarVisibility() {} on() {} once() {} isDestroyed() { return false; }
  }
  const sourceRequires = new Set(["./model-browser-open-admission.cjs", "./runtime.cjs", "./runtime-install.cjs", "./runtime-supervisor.cjs"]);
  const modules = {
    "node:fs": { mkdirSync() {}, appendFileSync(_file, text) { assert(text.includes(stopped.message)); } },
    "node:path": path, "node:url": { pathToFileURL }, "node:os": { homedir: () => "Z:/synthetic-only/user" },
    "node:child_process": denied,
    "node:net": { createServer: () => ({ unref() {}, once() {}, listen(_port, _host, callback) { callback(); },
      address: () => ({ port: 32999 }), close(callback) { callback(); } }) },
    electron: { app, ipcMain, BrowserWindow: InertWindow, nativeTheme: {}, screen: { getAllDisplays: () => [] },
      dialog: { showErrorBox(_title, message) { assert.equal(message, stopped.message); } } },
    "./system-browser.cjs": { SystemBrowserHost: ReplacementHost, SYSTEM_CHROME_MODE: "SYSTEM_CHROME", ELECTRON_EMBEDDED_MODE: "ELECTRON_EMBEDDED" },
    "./browser-host.cjs": { BrowserHost: ReplacementHost }, "./control-server.cjs": { BrowserControlServer: CapturedControl },
    "./codex-cli-launcher.cjs": { isolatedCodexPaths: () => ({}) },
    "./codex-binary-authority.cjs": { managedCodexExecutablePath: () => "Z:/synthetic-only/codex.exe" },
    "./logging.cjs": { registerLoggedIpc, createLogger: () => logger, createLifecycleLogger: () => logger, installProcessDiagnosticGuards() {} },
    "./local-launch-targets.cjs": denied,
    "./model-browser-open-command.cjs": { bindModelBrowserOpenCommand: () => ({ gotLock: true }) },
    "./recovery-startup-policy.cjs": { launcherStartupPolicy: () => ({ deferred: false }) },
    "./autostart.cjs": { getAutostart: () => ({ supported: false }) },
    "./state.cjs": { createStateStore: () => stateStore, nextSessionRefreshReminderAt: () => "synthetic reminder" },
    "./window-state.cjs": { MIN_WINDOW_BOUNDS: { width: 1, height: 1 },
      readWindowState: () => ({ bounds: { width: 10, height: 10 } }), trackWindowState() {} },
  };
  const context = vm.createContext({ module: { exports: {} }, __dirname: electronDir, Error, Buffer, URL,
    setTimeout: deny, clearTimeout: deny, setInterval: deny, clearInterval: deny,
    process: { platform: "win32", argv: ["synthetic-launcher"], env: {}, once() {}, on() {} },
    require(name) { if (Object.hasOwn(modules, name)) return modules[name]; assert(sourceRequires.has(name), name); return denied; },
    fixtureHost: originalHost, fixtureState: stateStore, fixtureLogger: logger,
  });
  // Full unmodified main starts through its actual control-server construction.
  // An explicit sentinel at the inert control start stops before browser/runtime creation.
  vm.runInContext(fs.readFileSync(path.join(electronDir, "main.cjs"), "utf8"), context, { filename: "actual-main.cjs" });
  assert.equal(await boot.promise, 1); assert(control, "real main callback must be captured");
  vm.runInContext("browserHost = fixtureHost; browserControl = { descriptor: () => ({ fixtureOnly: true }) };"
    + "registerIpc({logger: fixtureLogger, stateStore: fixtureState, runtimeRootProvider: () => null});", context);
  const switchMode = () => handlers.get("launcher:browser-mode")({ fixtureOnly: true }, "ELECTRON_EMBEDDED");
  async function requestStart() {
    const request = { method: "POST", url: "/v1/turn/start", headers: { authorization: "Bearer " + control.token },
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ traceId: "fixture-trace", helperPid: 1 })); } };
    let status, body;
    await control.handle(request, { writeHead(code) { status = code; }, end(bytes) { body = JSON.parse(String(bytes)); } });
    return { status, body };
  }
  return { control, calls, admission, enteredAdmission, switchMode, requestStart, constructionFailure };
}

test("real main callback excludes failed mode transition before control readiness or start", async () => {
  const f = await fixture();
  assert.equal(await f.switchMode().catch(error => error), f.constructionFailure);
  const response = await f.requestStart();
  const observed = { unavailable: f.control.getBrowserHost() === null, status: response.status,
    admission: f.calls.oldAdmission, begin: f.calls.oldBegin };
  console.log(JSON.stringify(observed));
  assert.deepEqual(observed, { unavailable: true, status: 400, admission: 0, begin: 0 });
});

test("control rechecks actual main host admission after readiness await before beginTurn", async () => {
  const f = await fixture({ pauseAdmission: true });
  const pending = f.requestStart();
  await f.enteredAdmission.promise;
  assert.equal(await f.switchMode().catch(error => error), f.constructionFailure);
  f.admission.resolve();
  const response = await pending;
  const observed = { status: response.status, admission: f.calls.oldAdmission, begin: f.calls.oldBegin };
  console.log(JSON.stringify(observed));
  assert.deepEqual(observed, { status: 400, admission: 1, begin: 0 });
});

test("completed mode transition admits exactly the current new host through original control", async () => {
  const f = await fixture({ failConstruction: false });
  await f.switchMode();
  const response = await f.requestStart();
  assert.equal(response.status, 200); assert.equal(response.body.ok, true);
  assert.deepEqual(f.calls, { oldAdmission: 0, oldBegin: 0, newAdmission: 1, newBegin: 1, destroy: 1, constructions: 1 });
});
