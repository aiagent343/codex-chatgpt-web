"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { pathToFileURL } = require("node:url");
const electronDir = path.join(__dirname, "../electron");
const deny = () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); };
const denied = new Proxy({}, { get: () => deny });
function exportedModule(file, ports = {}) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(electronDir, file), "utf8"), {
    module, Error, AggregateError, Buffer, URL, AbortController,
    process: Object.freeze({ platform: "win32", env: Object.freeze({}) }),
    setTimeout: (resolve, delay) => { if (delay === 0) queueMicrotask(resolve); return 1; }, clearTimeout() {},
    require(name) {
      if (Object.hasOwn(ports, name)) return ports[name];
      assert(["node:fs", "node:path", "node:net", "node:http", "node:crypto", "node:child_process",
        "./atomic-file.cjs", "./system-browser-ownership.cjs", "electron", "./browser-helper-verifier.cjs", "./process-tree.cjs", "./cdp-input.cjs", "./browser-state.cjs"].includes(name), name);
      return denied;
    },
  }, { filename: file });
  return module.exports;
}
async function fixture() {
  const { BrowserHost } = exportedModule("browser-host.cjs");
  const SYSTEM_CHROME_MODE = "SYSTEM_CHROME", ELECTRON_EMBEDDED_MODE = "ELECTRON_EMBEDDED";
  const { registerLoggedIpc } = exportedModule("logging.cjs");
  // Real prototype and operation methods; constructor/native resource ports do not run.
  const host = Object.create(BrowserHost.prototype);
  Object.assign(host, { activeTurn: null, manualOperation: null, authReadinessAbortController: null,
    authConfirmationOperation: null, connectorVerificationOperation: null, startupAuthOperation: null,
    loginOperation: null, recoveryOperation: null });
  const calls = [], failures = [], handlers = new Map();
  const logger = { info() {}, warn() {}, error(_event, detail) { failures.push(detail); } };
  const gate = deferred(), entered = deferred(), counts = { close: 0, navigate: 0, inspect: 0, newTurn: 0 };
  Object.assign(host, { logger, turnTabs: new Map(), state: { authState: "AUTH_READY", authenticated: true }, manualAuthSafeMode: true,
    view: { webContents: { isDestroyed: () => false, setBackgroundThrottling() {},
      session: { async closeAllConnections() { counts.close++; entered.resolve(); await gate.promise; } },
      async loadURL() { counts.navigate++; } } },
    activateHomeSurface() {}, async readComposerText() { return ""; }, syncViewVisibility() {}, snapshot() { return { fixtureOnly: true }; },
    setState(patch) { this.state = { ...this.state, ...patch }; },
    async runSessionInspection() { counts.inspect++; return { authenticated: true, temporary: true }; },
    createTurnTab(traceId, helperPid) { counts.newTurn++; const tab = { id: traceId, traceId, helperPid, status: "running", surfaceId: "fixture" }; this.turnTabs.set(tab.id, tab); return tab; }
  });
  host.destroy = () => calls.push("destroy-original");
  let state = { browserMode: SYSTEM_CHROME_MODE, browserModePreferenceConfirmed: true };
  const stateStore = { read: () => state, update(patch) { calls.push("write-state"); return state = { ...state, ...patch }; } };
  class ReplacementHost {
    constructor() { calls.push("create-replacement"); }
    async refreshAuthentication() { calls.push("refresh-replacement"); }
    snapshot() { return { fixtureOnly: true }; }
  }
  let bootFinished;
  const boot = new Promise(resolve => { bootFinished = resolve; });
  const app = { isPackaged: false, setName() {}, setAppUserModelId() {}, setPath() {},
    getPath: () => "Z:/synthetic-only/app-data", on() {}, commandLine: { appendSwitch() {} },
    exit(code) { assert.equal(code, 0); bootFinished(); }, quit: deny, whenReady: deny };
  const ipcMain = { handle(channel, handler) { assert(!handlers.has(channel)); handlers.set(channel, handler); }, on() {} };
  const sourceRequires = new Set(["./control-server.cjs", "./model-browser-open-admission.cjs", "./autostart.cjs",
    "./runtime.cjs", "./runtime-install.cjs", "./runtime-supervisor.cjs", "./window-state.cjs", "./abandoned-runtime.cjs"]);
  const modules = {
    "node:fs": { mkdirSync() {} }, "node:path": path, "node:url": { pathToFileURL },
    "node:os": { homedir: () => "Z:/synthetic-only/user" }, "node:child_process": denied,
    "node:net": { createServer: () => ({ unref() {}, once() {}, listen(_port, _host, callback) { callback(); },
      address: () => ({ port: 32999 }), close(callback) { callback(); } }) },
    electron: { app, ipcMain },
    "./system-browser.cjs": { SystemBrowserHost: ReplacementHost, SYSTEM_CHROME_MODE, ELECTRON_EMBEDDED_MODE },
    "./browser-host.cjs": { BrowserHost: ReplacementHost },
    "./codex-cli-launcher.cjs": { isolatedCodexPaths: () => Object.freeze({}) },
    "./codex-binary-authority.cjs": { managedCodexExecutablePath: () => "Z:/synthetic-only/codex.exe" },
    "./logging.cjs": { registerLoggedIpc, createLogger: deny,
      createLifecycleLogger: () => ({ info() {}, warn: deny, error() {} }), installProcessDiagnosticGuards() {} },
    "./local-launch-targets.cjs": denied,
    "./model-browser-open-command.cjs": { bindModelBrowserOpenCommand: () => ({ commandOnly: true, forwarded: true }) },
    "./recovery-startup-policy.cjs": { launcherStartupPolicy: () => ({ deferred: false }) },
    "./state.cjs": { nextSessionRefreshReminderAt: () => "synthetic reminder" },
  };
  const context = vm.createContext({ module: { exports: {} }, __dirname: electronDir, Error, AggregateError, Buffer, URL,
    setTimeout: deny, clearTimeout: deny, setInterval: deny, clearInterval: deny,
    process: Object.freeze({ platform: "win32", argv: Object.freeze(["synthetic-launcher"]), env: Object.freeze({}), once() {}, on() {} }),
    require(name) {
      if (Object.hasOwn(modules, name)) return modules[name];
      assert(sourceRequires.has(name), "unexpected main dependency: " + name); return denied;
    }, fixtureHost: host, fixtureState: stateStore, fixtureLogger: logger,
  });
  // Whole original main, including startup; no extracted or rewritten function body.
  new vm.Script(fs.readFileSync(path.join(electronDir, "main.cjs"), "utf8"), { filename: "actual-main.cjs" }).runInContext(context);
  await boot;
  vm.runInContext("browserHost = fixtureHost; browserControl = { descriptor: () => ({ fixtureOnly: true }) };"
    + "registerIpc({logger: fixtureLogger, stateStore: fixtureState, runtimeRootProvider: () => null});", context);
  const invoke = () => handlers.get("launcher:browser-mode")({ fixtureOnly: true }, ELECTRON_EMBEDDED_MODE);
  return { host, calls, failures, invoke, gate, entered, counts, state: () => state, originalMode: SYSTEM_CHROME_MODE,
    currentHost: () => vm.runInContext("browserHost", context) };
}
function deferred() { let resolve, reject; const promise = new Promise((done, fail) => { resolve = done; reject = fail; }); return { promise, resolve, reject }; }

test("actual node recovery excludes real main mode IPC and beginTurn from the first await", async () => {
  const f = await fixture();
  const recovery = f.host.recoverBrowserNode("node-exclusive", 1, 1, "browser_unavailable", 0, 1);
  await f.entered.promise;
  const modeError = await f.invoke().then(() => null, error => error);
  let turnError;
  try { f.host.beginTurn("new-turn", false, 1); } catch (error) { turnError = error; }
  const observed = { modeRejected: Boolean(modeError), turnRejected: Boolean(turnError),
    originalHostRetained: f.currentHost() === f.host, modeEffects: [...f.calls], newTurns: f.counts.newTurn };
  // Release only synthetic tab state so the original pending method can settle on the failing baseline.
  f.host.turnTabs.clear();
  f.gate.resolve();
  const readiness = await recovery;
  console.log(JSON.stringify({ ...observed, calls: f.counts, lockAfter: f.host.manualOperation }));
  assert.deepEqual(observed, { modeRejected: true, turnRejected: true, originalHostRetained: true, modeEffects: [], newTurns: 0 });
  assert.equal(readiness.browser_ready, true); assert.equal(readiness.auth_ready, true);
  assert.equal(f.counts.inspect, 1); assert.equal(f.host.manualOperation, null);
  await f.invoke();
  assert.deepEqual(f.calls, ["destroy-original", "write-state", "create-replacement", "refresh-replacement"]);
});

test("existing lifecycle work refuses node recovery before any connection cleanup", async () => {
  const f = await fixture();
  f.host.manualOperation = "existing-auth-operation";
  f.gate.resolve();
  const result = await f.host.recoverBrowserNode("node-existing", 1, 1, "browser_unavailable", 0, 1).catch(error => error);
  console.log(JSON.stringify({ close: f.counts.close, lock: f.host.manualOperation, error: result.message }));
  assert.match(result.message, /busy/); assert.equal(f.counts.close, 0);
  assert.equal(f.host.manualOperation, "existing-auth-operation");
});

test("settled connection failure keeps original error and releases only its recovery exclusion", async () => {
  const f = await fixture(), original = new Error("synthetic connection cleanup failure");
  const pending = f.host.recoverBrowserNode("node-failure", 1, 1, "browser_unavailable", 0, 1).catch(error => error);
  await f.entered.promise;
  const heldBefore = f.host.manualOperation;
  f.gate.reject(original);
  assert.equal(await pending, original);
  console.log(JSON.stringify({ heldBefore, lockAfter: f.host.manualOperation, calls: f.counts }));
  assert.equal(heldBefore, "browser node recovery"); assert.equal(f.host.manualOperation, null);
  assert.equal(f.counts.close, 1); assert.equal(f.counts.navigate, 0); assert.equal(f.counts.inspect, 0);
});

test("locked recovery still rejects missing authenticated Temporary Chat evidence", async () => {
  const f = await fixture();
  f.host.runSessionInspection = async () => ({ authenticated: false, temporary: true });
  const pending = f.host.recoverBrowserNode("node-auth-evidence", 1, 1, "browser_unavailable", 0, 1).catch(error => error);
  await f.entered.promise; f.gate.resolve();
  const result = await pending;
  assert.match(result.message, /did not prove an authenticated Temporary Chat page/);
  assert.equal(f.host.turnAdmissionReadyAt, 0); assert.equal(f.host.manualOperation, null);
  assert.equal(f.counts.close, 1); assert.equal(f.counts.navigate, 1);
});
