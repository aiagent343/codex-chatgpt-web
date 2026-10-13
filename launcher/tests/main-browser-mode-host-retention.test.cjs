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
async function fixture() {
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
  const logger = { info() {}, error(_event, detail) { failures.push(detail); } };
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
    "./runtime.cjs", "./runtime-install.cjs", "./runtime-supervisor.cjs", "./window-state.cjs",
    // Imported by current main; exercising real process/storage reconciliation
    // is forbidden in this synthetic mode-switch fixture (denied proxy below).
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
  const invoke = () => handlers.get("launcher:browser-mode")({ fixtureOnly: true }, ELECTRON_EMBEDDED_MODE);
  return { host, calls, failures, invoke, state: () => state, originalMode: SYSTEM_CHROME_MODE,
    currentHost: () => vm.runInContext("browserHost", context) };
}
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }

test("mode replacement cannot discard original connector operation during admission or after unknown cleanup", async () => {
  const f = await fixture(), admission = deferred();
  const originalFailure = new AggregateError([new Error("original cleanup unknown")], "helper cleanup unconfirmed");
  originalFailure.code = "BROWSER_HELPER_CLEANUP_UNCONFIRMED";
  originalFailure.helperProcess = { fixtureOnly: true };
  originalFailure.verificationResult = { fixtureOnly: true };
  f.host.ensureTurnAdmissionReady = () => admission.promise;
  f.host.verifyConnectorWithBrowserHelper = async () => { throw originalFailure; };
  const verification = f.host.verifyConnector("fixture connector").catch(error => error);
  const originalRecord = f.host.connectorVerificationOperation;
  assert(originalRecord); assert.equal(f.host.manualOperation, null);
  const during = await f.invoke().then(() => null, error => error);
  admission.resolve();
  assert.equal(await verification, originalFailure);
  const after = await f.invoke().then(() => null, error => error);
  const retainedFailure = await f.host.verifyConnector("fixture connector").catch(error => error);
  const observation = { duringRejected: Boolean(during), afterRejected: Boolean(after),
    originalHostRetained: f.currentHost() === f.host, originalRecordRetained: f.host.connectorVerificationOperation === originalRecord,
    originalFailureRetained: retainedFailure === originalFailure, unchangedMode: f.state().browserMode === f.originalMode,
    sideEffects: f.calls, loggedRefusals: f.failures.length };
  console.log(JSON.stringify(observation));
  assert.deepEqual(observation, { duringRejected: true, afterRejected: true, originalHostRetained: true,
    originalRecordRetained: true, originalFailureRetained: true, unchangedMode: true, sideEffects: [], loggedRefusals: 2 });
});

test("settled original verification permits the existing idle mode replacement path", async () => {
  const f = await fixture();
  const result = { fixtureOnly: true };
  f.host.ensureTurnAdmissionReady = async () => {};
  f.host.verifyConnectorWithBrowserHelper = async () => result;
  assert.equal(await f.host.verifyConnector("settled connector"), result);
  assert.equal(f.host.connectorVerificationOperation, null); assert.equal(f.host.manualOperation, null);
  await f.invoke();
  assert.deepEqual(f.calls, ["destroy-original", "write-state", "create-replacement", "refresh-replacement"]);
  assert.notEqual(f.currentHost(), f.host); assert.notEqual(f.state().browserMode, f.originalMode);
  assert.equal(f.failures.length, 0);
});
