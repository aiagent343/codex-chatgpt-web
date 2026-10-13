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
function fixture({ browserFails = false, cleanupFails = false } = {}) {
  const calls = { start: 0, end: 0, browser: 0, recovery: 0, consoleError: 0 };
  const cleanupError = new Error("original end notification unavailable"), responseText = "EXACT OFFLINE RETURN\nTAIL";
  const errorModule = { exports: {} };
  vm.runInNewContext(errorCode, { module: errorModule, exports: errorModule.exports, Error });
  const { ChatGptWebAdapterError } = errorModule.exports;
  const originalError = new ChatGptWebAdapterError("original browser failure", {
    status: 503, errorType: "server_error", code: "chatgpt_browser_transport_error", retryable: cleanupFails
  });
  const module = { exports: {} };
  const allowed = new Set(["node:crypto", "node:fs", "node:path", "playwright-core", "../../config", "../image",
    "./markdown", "./model", "./prompt", "./lossless-transport", "./usage", "../../chatgpt-session",
    "../../browser-login", "../../launcher-browser-host", "../../chatgpt-web-models", "./launcher-helper-client",
    "./concurrency", "./adapter-error", "./stall-supervisor", "./selector-readiness"]);
  vm.runInNewContext(workerCode, {
    module, exports: module.exports, Error, AggregateError, DOMException, Buffer, URL, AbortController,
    process: { pid: 41, env: { CODEX_CHATGPT_WEB_BROWSER_HELPER_PROCESS: "1" } },
    console: { warn() {}, info() {}, error() { calls.consoleError++; } },
    require(name) {
      assert(allowed.has(name), name);
      if (name === "./adapter-error") return errorModule.exports;
      if (name === "./concurrency") return { MAX_CHATGPT_BROWSER_TABS: 5 };
      if (name === "../../launcher-browser-host") return { async notifyLauncherTurn(_path, activity) {
        calls[activity.phase]++;
        if (activity.phase === "end" && cleanupFails) throw cleanupError;
        return activity.phase === "start" ? { surfaceId: "owned-surface" } : {};
      } };
      return denied;
    }
  }, { filename: "actual-full-browser-worker.cjs" });
  const worker = Object.create(module.exports.ChatGptBrowserWorker.prototype);
  Object.assign(worker, { config: { browserHost: "launcher", browserHostDescriptorPath: "offline-only" },
    activeRuns: new Map(), verificationTail: Promise.resolve(),
    async runBrowserTurn() { calls.browser++; if (browserFails) throw originalError; return responseText; },
    async recoverSession() { calls.recovery++; }, async recoverNode() { calls.recovery++; }
  });
  return { worker, calls, cleanupError, originalError, responseText,
    run: (traceId = "end-result-handoff") => worker.run({ traceId }) };
}
test("completed text survives failed end notification and same worker rejects a fresh trace without replay", async () => {
  const f = fixture({ cleanupFails: true });
  const failure = await f.run().catch(error => error);
  const repeated = await f.run("fresh-trace-must-not-replay").catch(error => error);
  const seen = { textKept: failure.responseText === f.responseText, cleanupKept: failure.controlError === f.cleanupError,
    code: failure.code, retryable: failure.retryable, same: repeated === failure,
    originalRunKept: f.worker.activeRuns.has("end-result-handoff"), calls: f.calls };
  console.log(JSON.stringify(seen));
  assert.deepEqual(seen, { textKept: true, cleanupKept: true, code: "chatgpt_launcher_turn_end_unconfirmed",
    retryable: false, same: true, originalRunKept: true,
    calls: { start: 1, end: 1, browser: 1, recovery: 0, consoleError: 0 } });
});
test("browser error and end error are both retained and actual recovery wrappers do not retry", async () => {
  const f = fixture({ browserFails: true, cleanupFails: true });
  const failure = await f.run().catch(error => error);
  const seen = { originalKept: failure.originalError === f.originalError, cleanupKept: failure.controlError === f.cleanupError,
    responseAbsent: failure.responseText === undefined, code: failure.code, retryable: failure.retryable,
    originalRunKept: f.worker.activeRuns.has("end-result-handoff"), calls: f.calls };
  console.log(JSON.stringify(seen));
  assert.deepEqual(seen, { originalKept: true, cleanupKept: true, responseAbsent: true,
    code: "chatgpt_launcher_turn_end_unconfirmed", retryable: false, originalRunKept: true,
    calls: { start: 1, end: 1, browser: 1, recovery: 0, consoleError: 0 } });
});
test("confirmed end still returns exact text and releases the original active-run entry", async () => {
  const f = fixture();
  assert.equal(await f.run(), f.responseText); assert.equal(f.worker.activeRuns.size, 0);
  assert.deepEqual(f.calls, { start: 1, end: 1, browser: 1, recovery: 0, consoleError: 0 });
});
test("confirmed end preserves the original nonretryable browser error and normal release", async () => {
  const f = fixture({ browserFails: true });
  assert.equal(await f.run().catch(error => error), f.originalError);
  assert.equal(f.worker.activeRuns.size, 0);
  assert.deepEqual(f.calls, { start: 1, end: 1, browser: 1, recovery: 0, consoleError: 0 });
});
