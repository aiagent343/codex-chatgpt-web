"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const ts = require("../../node_modules/typescript/lib/typescript.js");
assert.equal(process.version, "v24.19.0"); assert.equal(ts.version, "5.9.3");
const root = path.join(__dirname, "../../src");
function compile(file) {
  const result = ts.transpileModule(fs.readFileSync(path.join(root, file), "utf8"), {
    fileName: file, reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  });
  assert.equal(result.diagnostics.filter(d => d.category === ts.DiagnosticCategory.Error).length, 0);
  return result.outputText;
}
const denied = new Proxy({}, { get: (_target, key) => key === "__esModule" ? true : () => {
  throw new Error("UNADMITTED_REAL_SIDE_EFFECT:" + String(key));
} });
const tick = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
test("actual acquisition timeout retains late cleanup failure and prevents end, retry and false close", async () => {
  const calls = { start: 0, end: 0, connect: 0, close: 0, prepare: 0, release: 0, recovery: 0 };
  const primary = new Error("ORIGINAL_SELECTION_FAILURE"), cleanup = new Error("ORIGINAL_DISCONNECT_UNKNOWN");
  let rejectClose;
  const closeGate = new Promise((_resolve, reject) => { rejectClose = reject; });
  const browser = { contexts() { throw primary; }, close() { calls.close++; return closeGate; } };
  const timers = new Set();
  const globals = { Error, AggregateError, DOMException, Buffer, URL, AbortController, performance,
    process: { pid: 41, platform: "win32", env: { CODEX_CHATGPT_WEB_BROWSER_HELPER_PROCESS: "1" } },
    console: { info() {}, warn() {}, error() {} },
    setTimeout(callback, ms) { const timer = { callback, ms }; timers.add(timer); return timer; },
    clearTimeout(timer) { timers.delete(timer); }
  };
  const descriptor = { version: 1, kind: "codex-web-gpt-launcher", pid: 41,
    endpoint: "http://127.0.0.1:29991", control: { endpoint: "http://127.0.0.1:29992", token: "x".repeat(40) },
    helper: { executable: "F:/memory/helper.exe", script: "F:/memory/helper.cjs" },
    browserMode: "SYSTEM_CHROME", partition: "system:zhiluopan-ai-model-browser", idleUrl: "https://chatgpt.com/",
    surfaceId: "s".repeat(32), createdAt: "2026-09-23T00:00:00Z" };
  const launcher = { exports: {} };
  vm.runInNewContext(compile("launcher-browser-host.ts"), {
    ...globals, module: launcher, exports: launcher.exports,
    async fetch(url) {
      if (url === descriptor.endpoint + "/json/version") return { ok: true, async json() {
        return { webSocketDebuggerUrl: "ws://127.0.0.1:29991/memory-only" };
      } };
      const phase = url === descriptor.control.endpoint + "/v1/turn/start" ? "start"
        : url === descriptor.control.endpoint + "/v1/turn/end" ? "end" : null;
      assert(phase, "unadmitted fetch " + url); calls[phase]++;
      return { ok: true, async json() { return { surfaceId: descriptor.surfaceId }; } };
    },
    require(name) {
      if (name === "node:fs") return { existsSync: () => true, statSync: () => ({ isFile: () => true }),
        readFileSync: () => JSON.stringify(descriptor) };
      if (name === "node:path") return path;
      if (name === "./config") return { expandUserPath: value => value };
      if (name === "./process") return { processRunning: () => true };
      if (name === "playwright-core") return { chromium: { async connectOverCDP() { calls.connect++; return browser; } } };
      throw new Error("unadmitted import " + name);
    }
  }, { filename: "actual-full-launcher-browser-host.cjs" });
  const adapterError = { exports: {} };
  vm.runInNewContext(compile("adapters/chatgpt-web/adapter-error.ts"), { ...globals, module: adapterError, exports: adapterError.exports });
  const workerModule = { exports: {} };
  vm.runInNewContext(compile("adapters/chatgpt-web/browser-worker.ts"), {
    ...globals, module: workerModule, exports: workerModule.exports,
    require(name) {
      if (name === "../../launcher-browser-host") return launcher.exports;
      if (name === "./adapter-error") return adapterError.exports;
      if (name === "node:path") return path;
      if (name === "node:crypto") return { randomUUID: () => "memory-only-uuid" };
      if (name === "../../config") return { getConfigDir: () => "F:/memory/config" };
      if (name === "./concurrency") return { MAX_CHATGPT_BROWSER_TABS: 5 };
      if (name === "./model") return { resolveChatGptWebModelMode: () => ({ effort: "high" }) };
      if (name === "./usage") return { estimateCompiledChatGptWebInputTokens: () => 1 };
      if (name === "../../chatgpt-web-models") return { resolveChatGptWebContextLimits: () => ({ contextWindow: 1000 }) };
      return denied;
    }
  }, { filename: "actual-full-browser-worker.cjs" });
  const worker = new workerModule.exports.ChatGptBrowserWorker({ browserHost: "launcher", browserHostDescriptorPath: "F:/memory/descriptor.json" });
  const turn = { traceId: "acquisition-original", modelId: "memory-model", async prepare() {
    calls.prepare++; return { text: "memory only", images: [], release() { calls.release++; } };
  } };
  const originalRun = worker.run(turn);
  const outcome = originalRun.catch(error => error);
  await tick(); assert.equal(calls.close, 1, "first disconnect is pending");
  const deadline = [...timers].find(timer => timer.ms === 60000);
  assert(deadline, "actual browser_page timer must exist"); deadline.callback(); await tick();
  const failure = await outcome;
  const beforeLate = { end: calls.end, retained: worker.activeRuns.get(turn.traceId) === originalRun,
    code: failure.code, retryable: failure.retryable, actionRetained: !!failure.acquisitionPromise };
  rejectClose(cleanup); await tick();
  const late = failure.acquisitionPromise ? await failure.acquisitionPromise.catch(error => error) : undefined;
  const repeat = await worker.run({ ...turn, traceId: "acquisition-fresh-must-refuse" }).catch(error => error);
  const closing = await worker.close().catch(error => error);
  const verifying = await worker.verifyConnector().catch(error => error);
  const seen = { beforeLate, originalKept: late?.originalError === primary, cleanupKept: late?.cleanupError === cleanup,
    connectionKept: late?.browser === browser, repeatSame: repeat === failure, closeSame: closing === failure,
    verifySame: verifying === failure, originalRunKept: worker.activeRuns.get(turn.traceId) === originalRun, calls };
  console.log(JSON.stringify(seen));
  assert.deepEqual(seen, { beforeLate: { end: 0, retained: true, code: "chatgpt_launcher_turn_end_unconfirmed",
    retryable: false, actionRetained: true }, originalKept: true, cleanupKept: true, connectionKept: true,
    repeatSame: true, closeSame: true, verifySame: true, originalRunKept: true,
    calls: { start: 1, end: 0, connect: 1, close: 1, prepare: 1, release: 1, recovery: 0 } });
});
