"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const ts = require("../../node_modules/typescript/lib/typescript.js");
assert.equal(process.version, "v24.19.0"); assert.equal(ts.version, "5.9.3");
const sourceRoot = path.join(__dirname, "../../src/adapters/chatgpt-web");
const denied = new Proxy({}, { get: (_target, key) => {
  if (key === "__esModule") return true;
  return () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT:" + String(key)); };
} });
function compile(name) {
  const result = ts.transpileModule(fs.readFileSync(path.join(sourceRoot, name), "utf8"), {
    fileName: name, reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  });
  assert.equal(result.diagnostics.filter(d => d.category === ts.DiagnosticCategory.Error).length, 0);
  return result.outputText;
}
const workerCode = compile("browser-worker.ts"), errorCode = compile("adapter-error.ts");

function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const tick = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };
function fixture() {
  const helperGate = deferred(), browserGate = deferred();
  const calls = { helperClose: 0, helperRun: 0, replacement: 0, browserClose: 0, verify: 0, recovery: 0 };
  const errorModule = { exports: {} }; vm.runInNewContext(errorCode, { module: errorModule, exports: errorModule.exports, Error });
  const module = { exports: {} };
  const allowed = new Set(["node:crypto", "node:fs", "node:path", "playwright-core", "../../config", "../image",
    "./markdown", "./model", "./prompt", "./lossless-transport", "./usage", "../../chatgpt-session",
    "../../browser-login", "../../launcher-browser-host", "../../chatgpt-web-models", "./launcher-helper-client",
    "./concurrency", "./adapter-error", "./stall-supervisor", "./selector-readiness"]);
  vm.runInNewContext(workerCode, {
    module, exports: module.exports, Error, AggregateError, DOMException, Buffer, URL, AbortController,
    process: { pid: 41, env: {} }, console: { warn() {}, info() {}, error() {} },
    require(name) {
      assert(allowed.has(name), name);
      if (name === "./adapter-error") return errorModule.exports;
      if (name === "./concurrency") return { MAX_CHATGPT_BROWSER_TABS: 5 };
      if (name === "./launcher-helper-client") return { LauncherBrowserHelperClient: class {
        constructor() { calls.replacement++; }
        async run() { calls.helperRun++; return "UNEXPECTED_REPLACEMENT"; }
      } };
      if (name === "../../launcher-browser-host") return {
        async recoverLauncherBrowserSession() { calls.recovery++; return {}; },
        async recoverLauncherBrowserNode() { calls.recovery++; return {}; }
      };
      return denied;
    }
  }, { filename: "actual-full-browser-worker-close.cjs" });
  const worker = new module.exports.ChatGptBrowserWorker({ browserHost: "launcher", browserHostDescriptorPath: "offline-only" });
  const helper = { close() { calls.helperClose++; return helperGate.promise; },
    async run() { calls.helperRun++; return "UNEXPECTED_ORIGINAL_RUN"; } };
  const browser = { close() { calls.browserClose++; return browserGate.promise; } };
  worker.launcherHelper = helper;
  worker.verifyConnectorExclusive = async () => { calls.verify++; return "UNEXPECTED_VERIFY"; };
  worker.verifyManualAuthReadinessExclusive = async () => { calls.verify++; return {}; };
  function observe(promise) {
    const state = { settled: false, error: undefined };
    state.promise = promise.then(value => { state.settled = true; state.value = value; },
      error => { state.settled = true; state.error = error; });
    return state;
  }
  return { worker, helper, browser, helperGate, browserGate, calls, observe };
}
test("pending helper close retains ownership, joins concurrent close, and blocks all worker admission", async () => {
  const f = fixture(), first = f.observe(f.worker.close()), second = f.observe(f.worker.close()); await tick();
  const attempt = f.observe(f.worker.run({ traceId: "close-admission-1" }));
  const verify = f.observe(f.worker.verifyConnector()), auth = f.observe(f.worker.verifyManualAuthReadiness());
  const recovery = f.observe(f.worker.recoverSession({ traceId: "close-recovery-1", attempt: 1, failureKind: "browser_transport_failure" }));
  await tick();
  const nodeRecovery = f.observe(f.worker.recoverNode({ ownerTraceId: "close-node-1", traceId: "close-node-1", attempt: 1, reasonCode: "offline" }));
  await tick();
  const seen = { helperRetained: f.worker.launcherHelper === f.helper, firstSettled: first.settled,
    secondSettled: second.settled, admissionsBlocked: [attempt, verify, auth, recovery, nodeRecovery]
      .every(x => x.error?.code === "chatgpt_browser_worker_closing" && x.error.retryable === false),
    calls: { ...f.calls } };
  f.helperGate.resolve(); await Promise.all([first.promise, second.promise, attempt.promise, verify.promise, auth.promise, recovery.promise, nodeRecovery.promise]);
  console.log(JSON.stringify(seen));
  assert.deepEqual(seen, { helperRetained: true, firstSettled: false, secondSettled: false, admissionsBlocked: true,
    calls: { helperClose: 1, helperRun: 0, replacement: 0, browserClose: 0, verify: 0, recovery: 0 } });
  assert.equal(f.worker.launcherHelper, undefined);
});
test("failed close keeps original helper and error and repeated close or new run cannot retry it", async () => {
  const f = fixture(), originalError = new Error("ORIGINAL_HELPER_CLOSE_UNKNOWN");
  const first = f.observe(f.worker.close()); await tick(); f.helperGate.reject(originalError); await first.promise;
  const second = f.observe(f.worker.close()), attempt = f.observe(f.worker.run({ traceId: "close-failed-2" }));
  await Promise.all([second.promise, attempt.promise]);
  const seen = { retained: f.worker.launcherHelper === f.helper, original: first.error === originalError,
    repeatSame: second.error === originalError, runSame: attempt.error === originalError, calls: f.calls };
  console.log(JSON.stringify(seen));
  assert.deepEqual(seen, { retained: true, original: true, repeatSame: true, runSame: true,
    calls: { helperClose: 1, helperRun: 0, replacement: 0, browserClose: 0, verify: 0, recovery: 0 } });
});
test("already queued run and verification recheck closing before dispatch, and closed worker cannot reopen", async () => {
  const f = fixture();
  const run = f.observe(f.worker.run({ traceId: "queued-before-close-3" }));
  const verify = f.observe(f.worker.verifyConnector()), auth = f.observe(f.worker.verifyManualAuthReadiness());
  const closing = f.observe(f.worker.close()); await tick();
  const queued = { runBlocked: run.error?.code === "chatgpt_browser_worker_closing",
    verifyBlocked: verify.error?.code === "chatgpt_browser_worker_closing",
    authBlocked: auth.error?.code === "chatgpt_browser_worker_closing" };
  f.helperGate.resolve(); await Promise.all([run.promise, verify.promise, auth.promise, closing.promise]);
  const later = f.observe(f.worker.run({ traceId: "after-closed-3" })); await later.promise;
  console.log(JSON.stringify({ queued, laterCode: later.error?.code, calls: f.calls }));
  assert.deepEqual(queued, { runBlocked: true, verifyBlocked: true, authBlocked: true });
  assert.equal(later.error?.code, "chatgpt_browser_worker_closed");
  assert.equal(later.error?.retryable, false);
  assert.deepEqual(f.calls, { helperClose: 1, helperRun: 0, replacement: 0, browserClose: 0, verify: 0, recovery: 0 });
});
test("browser close failure keeps its original connection fields and is not called again", async () => {
  const f = fixture(); f.worker.launcherHelper = undefined;
  f.worker.browser = f.browser;
  const context = {}, page = {}, readiness = Promise.resolve({});
  Object.assign(f.worker, { context, page, managedBrowserReady: readiness });
  const first = f.observe(f.worker.close()); await tick();
  const pendingRetained = f.worker.browser === f.browser && f.worker.context === context
    && f.worker.page === page && f.worker.managedBrowserReady === readiness;
  const originalError = new Error("ORIGINAL_BROWSER_DISCONNECT_UNKNOWN");
  f.browserGate.reject(originalError); await first.promise;
  const second = f.observe(f.worker.close()); await second.promise;
  const seen = { pendingRetained, retained: f.worker.browser === f.browser && f.worker.context === context
    && f.worker.page === page && f.worker.managedBrowserReady === readiness,
    firstSame: first.error === originalError, secondSame: second.error === originalError, calls: f.calls };
  console.log(JSON.stringify(seen));
  assert.deepEqual(seen, { pendingRetained: true, retained: true, firstSame: true, secondSame: true,
    calls: { helperClose: 0, helperRun: 0, replacement: 0, browserClose: 1, verify: 0, recovery: 0 } });
});
