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
    setTimeout: deny, clearTimeout: deny,
    require(name) {
      if (Object.hasOwn(ports, name)) return ports[name];
      assert(["node:fs", "node:path", "node:net", "node:http", "node:crypto", "node:child_process",
        "./atomic-file.cjs", "./system-browser-ownership.cjs"].includes(name), name);
      return denied;
    },
  }, { filename: file });
  return module.exports;
}
async function fixture({ failConstruction = false, pauseRefresh = false } = {}) {
  const { SystemBrowserHost, SYSTEM_CHROME_MODE, ELECTRON_EMBEDDED_MODE } = exportedModule("system-browser.cjs", {
    "./browser-helper-verifier.cjs": { BROWSER_HELPER_CLEANUP_UNCONFIRMED: "BROWSER_HELPER_CLEANUP_UNCONFIRMED" },
  });
  const { registerLoggedIpc } = exportedModule("logging.cjs");
  // Real prototype and operation methods; constructor/native resource ports do not run.
  const host = Object.create(SystemBrowserHost.prototype);
  Object.assign(host, { activeTurn: null, manualOperation: null, authReadinessAbortController: null,
    authConfirmationOperation: null, connectorVerificationOperation: null, startupAuthOperation: null,
    loginOperation: null, recoveryOperation: null });
  const calls = [], failures = [], handlers = new Map();
  const originalFailure = new Error("synthetic constructor failed after config write");
  const refresh = deferred();
  const logger = { info() {}, error(_event, detail) { failures.push(detail); } };
  host.destroy = () => calls.push("destroy-original");
  let state = { browserMode: SYSTEM_CHROME_MODE, browserModePreferenceConfirmed: true };
  const stateStore = { read: () => state, update(patch) { calls.push("write-state"); return state = { ...state, ...patch }; } };
  class ReplacementHost {
    constructor() { calls.push("create-replacement"); if (failConstruction) throw originalFailure; }
    async refreshAuthentication() { calls.push("refresh-replacement"); if (pauseRefresh) await refresh.promise; }
    snapshot() { return { fixtureOnly: true }; }
  }
  let bootFinished;
  const boot = new Promise(resolve => { bootFinished = resolve; });
  const app = { isPackaged: false, setName() {}, setAppUserModelId() {}, setPath() {},
    getPath: () => "Z:/synthetic-only/app-data", on() {}, commandLine: { appendSwitch() {} },
    exit(code) { assert.equal(code, 0); bootFinished(); }, quit: deny, whenReady: deny };
  const ipcMain = { handle(channel, handler) { assert(!handlers.has(channel)); handlers.set(channel, handler); }, on() {} };
  const sourceRequires = new Set(["./control-server.cjs", "./model-browser-open-admission.cjs", "./autostart.cjs",
    "./runtime.cjs", "./runtime-install.cjs", "./runtime-supervisor.cjs", "./window-state.cjs",
    // Recognize the current import, but retain the throwing dependency proxy;
    // these tests must never run real process/storage reconciliation.
    "./abandoned-runtime.cjs"]);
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
  const invoke = (mode = ELECTRON_EMBEDDED_MODE) => handlers.get("launcher:browser-mode")({ fixtureOnly: true }, mode);
  return { host, calls, failures, invoke, originalFailure, refresh, state: () => state, originalMode: SYSTEM_CHROME_MODE,
    operation: () => vm.runInContext("typeof browserModeOperation === \"undefined\" ? null : browserModeOperation", context),
    currentHost: () => vm.runInContext("browserHost", context) };
}
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }


test("constructor failure cannot become same-mode success or replay under another mode", async () => {
  const f = await fixture({ failConstruction: true });
  const first = await f.invoke().catch(error => error);
  const callsAfterFailure = [...f.calls];
  const same = await f.invoke().catch(error => error);
  const other = await f.invoke(f.originalMode).catch(error => error);
  const operation = f.operation();
  const observation = {
    originalFailure: first === f.originalFailure,
    sameFailure: same === first, differentModeRefused: other instanceof Error,
    noReplay: JSON.stringify(f.calls) === JSON.stringify(callsAfterFailure),
    originalHostRetained: operation?.previousHost === f.host,
    failedHostNotReplaced: f.currentHost() === f.host,
    changedConfigNotSuccess: f.state().browserMode !== f.originalMode && same instanceof Error,
  };
  console.log(JSON.stringify({ observation, calls: f.calls }));
  assert.deepEqual(observation, { originalFailure: true, sameFailure: true, differentModeRefused: true,
    noReplay: true, originalHostRetained: true, failedHostNotReplaced: true, changedConfigNotSuccess: true });
  assert.deepEqual(callsAfterFailure, ["destroy-original", "write-state", "create-replacement"]);
});

test("same-mode request joins pending refresh and only receives its eventual original result", async () => {
  const f = await fixture({ pauseRefresh: true });
  const first = f.invoke();
  let secondSettled = false;
  const second = f.invoke().then(value => { secondSettled = true; return value; });
  await new Promise(resolve => setImmediate(resolve));
  const settledBeforeRefresh = secondSettled;
  f.refresh.resolve();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  const observation = { settledBeforeRefresh, exactOriginalResult: firstResult === secondResult,
    modeOperationReleased: f.operation() === null, calls: f.calls };
  console.log(JSON.stringify(observation));
  assert.deepEqual(observation, { settledBeforeRefresh: false, exactOriginalResult: true,
    modeOperationReleased: true, calls: ["destroy-original", "write-state", "create-replacement", "refresh-replacement"] });
});
