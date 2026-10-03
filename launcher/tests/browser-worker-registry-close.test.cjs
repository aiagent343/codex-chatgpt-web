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
const tick = async () => { for (let i = 0; i < 18; i++) await Promise.resolve(); };
function observe(promise) {
  const state = { settled: false, error: undefined };
  state.promise = promise.then(value => { state.settled = true; state.value = value; },
    error => { state.settled = true; state.error = error; });
  return state;
}
function fixture() {
  const errorModule = { exports: {} }; vm.runInNewContext(errorCode, { module: errorModule, exports: errorModule.exports, Error });
  const module = { exports: {} };
  const allowed = new Set(["node:crypto", "node:fs", "node:path", "playwright-core", "../../config", "../image",
    "./markdown", "./model", "./prompt", "./lossless-transport", "./usage", "../../chatgpt-session",
    "../../browser-login", "../../launcher-browser-host", "../../chatgpt-web-models", "./launcher-helper-client",
    "./concurrency", "./adapter-error", "./stall-supervisor", "./selector-readiness"]);
  const context = vm.createContext({
    module, exports: module.exports, Error, AggregateError, DOMException, Buffer, URL, AbortController,
    process: { pid: 41, env: {} }, console: { warn() {}, info() {}, error() {} },
    require(name) {
      assert(allowed.has(name), name);
      if (name === "./adapter-error") return errorModule.exports;
      if (name === "./concurrency") return { MAX_CHATGPT_BROWSER_TABS: 5 };
      if (name === "node:path") return path;
      if (name === "../../config") return { expandUserPath: value => value };
      return denied;
    }
  });
  vm.runInContext(workerCode, context, { filename: "actual-full-browser-worker-registry.cjs" });
  const api = module.exports;
  function provider(name) { return { chatgptWeb: { appName: name, browserHost: "launcher",
    browserHostDescriptorPath: "OFFLINE_DESCRIPTOR", storageStatePath: "OFFLINE_STORAGE", chromeExecutablePath: "OFFLINE_EXECUTABLE" } }; }
  function owned(name) {
    const p = provider(name), worker = api.ChatGptBrowserWorker.forProvider(p), gate = deferred();
    const calls = { close: 0 };
    const helper = { close() { calls.close++; return gate.promise; } };
    worker.launcherHelper = helper;
    return { provider: p, worker, gate, calls, helper };
  }
  function lookup(p) { try { return { worker: api.ChatGptBrowserWorker.forProvider(p) }; } catch (error) { return { error }; } }
  // Read-only test observation of the actual module's lexical map; no product test export or mutation.
  const entries = () => [...vm.runInContext("workers", context).values()];
  return { api, owned, provider, lookup, entries };
}
test("global close retains both original workers, rejects replacement and shares one shutdown result", async () => {
  const f = fixture(), a = f.owned("registry-a-1"), b = f.owned("registry-b-1");
  const firstPromise = f.api.closeChatGptBrowserWorkers(), first = observe(firstPromise);
  const repeatedPromise = f.api.closeChatGptBrowserWorkers(), repeated = observe(repeatedPromise);
  const originalLookup = f.lookup(a.provider), newLookup = f.lookup(f.provider("registry-new-1"));
  const direct = observe(a.worker.run({ traceId: "old-reference-1" }));
  await tick();
  const before = { samePromise: firstPromise === repeatedPromise, firstSettled: first.settled, repeatedSettled: repeated.settled,
    keptA: f.entries().includes(a.worker), keptB: f.entries().includes(b.worker),
    replacementBlocked: [originalLookup, newLookup].every(x => x.error?.code === "chatgpt_browser_workers_shutdown" && x.error.retryable === false),
    oldReferenceBlocked: direct.error?.code === "chatgpt_browser_worker_closing",
    closeCalls: [a.calls.close, b.calls.close] };
  a.gate.resolve(); await tick();
  const partial = { removedA: !f.entries().includes(a.worker), keptB: f.entries().includes(b.worker), completed: first.settled };
  b.gate.resolve(); await Promise.all([first.promise, repeated.promise, direct.promise]);
  const finalLookup = f.lookup(a.provider);
  const seen = { before, partial, empty: f.entries().length === 0, failed: !!first.error,
    stillNoReplacement: finalLookup.error?.code === "chatgpt_browser_workers_shutdown" };
  console.log(JSON.stringify(seen));
  assert.deepEqual(seen, { before: { samePromise: true, firstSettled: false, repeatedSettled: false,
    keptA: true, keptB: true, replacementBlocked: true, oldReferenceBlocked: true, closeCalls: [1, 1] },
    partial: { removedA: true, keptB: true, completed: false }, empty: true, failed: false, stillNoReplacement: true });
});
test("failed global close retains failed worker and original aggregate across repeated close without releasing a new identity", async () => {
  const f = fixture(), failed = f.owned("registry-failed-2"), confirmed = f.owned("registry-confirmed-2");
  const originalError = new Error("ORIGINAL_WORKER_CLOSE_UNKNOWN");
  const firstPromise = f.api.closeChatGptBrowserWorkers(), first = observe(firstPromise);
  failed.gate.reject(originalError); confirmed.gate.resolve(); await first.promise;
  const againPromise = f.api.closeChatGptBrowserWorkers(), again = observe(againPromise); await again.promise;
  const lookup = f.lookup(failed.provider), fresh = f.lookup(f.provider("registry-fresh-after-failure-2"));
  const seen = { failedRetained: f.entries().includes(failed.worker), confirmedRemoved: !f.entries().includes(confirmed.worker),
    originalHelper: failed.worker.launcherHelper === failed.helper,
    samePromise: againPromise === firstPromise, sameFailure: again.error === first.error,
    originalReason: first.error instanceof AggregateError && first.error.errors.length === 1 && first.error.errors[0] === originalError,
    noReplacement: [lookup, fresh].every(x => x.error?.code === "chatgpt_browser_workers_shutdown" && x.error.retryable === false),
    closeCalls: [failed.calls.close, confirmed.calls.close] };
  console.log(JSON.stringify(seen));
  assert.deepEqual(seen, { failedRetained: true, confirmedRemoved: true, originalHelper: true,
    samePromise: true, sameFailure: true, originalReason: true, noReplacement: true, closeCalls: [1, 1] });
});
