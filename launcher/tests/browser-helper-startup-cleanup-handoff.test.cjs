"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { Writable, PassThrough } = require("node:stream");
const ts = require("../../node_modules/typescript/lib/typescript.js");
assert.equal(process.version, "v24.19.0"); assert.equal(ts.version, "5.9.3");
const flush = () => new Promise(resolve => setImmediate(resolve));
function compile(name) {
  const r = ts.transpileModule(fs.readFileSync(path.join(__dirname, "../../src/adapters/chatgpt-web", name), "utf8"), {
    fileName: name, reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  });
  assert.equal(r.diagnostics.filter(d => d.category === ts.DiagnosticCategory.Error).length, 0);
  return r.outputText;
}
test("actual startup cleanup failure retains the original child and both failures", async () => {
  const calls = { virtualSpawn: 0, runFrames: 0, shutdownFrames: 0, notifyEnd: 0, nativeActions: 0, release: 0, inputEnd: 0 };
  const cleanupError = new Error("EXACT_STARTUP_CLEANUP_FAILURE");
  let readyTimeout;
  const timerPort = (callback, ms) => { if (ms === 15000) { readyTimeout = callback; return {}; } return setTimeout(callback, ms); };
  const children = [];
  const deny = () => { calls.nativeActions++; throw new Error("NATIVE_PORT_FORBIDDEN"); };
  const globals = { Error, DOMException, Buffer, URL, AbortController, setTimeout: timerPort, clearTimeout,
    process: { env: {}, pid: 42, platform: "win32" }, console: { info() {}, warn() {}, error() {} } };
  const errorModule = { exports: {} };
  vm.runInNewContext(compile("adapter-error.ts"), { ...globals, module: errorModule, exports: errorModule.exports });
  const clientModule = { exports: {} };
  vm.runInNewContext(compile("launcher-helper-client.ts"), {
    ...globals, module: clientModule, exports: clientModule.exports,
    require(name) {
      if (name === "./adapter-error") return errorModule.exports;
      if (name === "node:readline") return require(name);
      if (name === "../../launcher-browser-host") return {
        readLauncherBrowserHostDescriptor: () => ({ helper: { executable: "MEMORY_ONLY", script: "MEMORY_ONLY" } }),
        notifyLauncherTurn: async () => { calls.notifyEnd++; }
      };
      if (name === "node:child_process") return { spawn() {
        calls.virtualSpawn++;
        if (calls.virtualSpawn > 1) throw new Error("REPLACEMENT_SPAWN_ATTEMPT");
        const child = Object.assign(new EventEmitter(), { pid: 41, killed: false, exitCode: null, signalCode: null,
          stdout: new PassThrough(), stderr: new PassThrough(), kill: deny });
        // Explicit child stdin port; not a production method replacement or OS handle.
        child.stdin = Object.assign(new EventEmitter(), {
          destroyed: false, writableEnded: false,
          write() { calls.runFrames++; throw new Error("NO_REQUEST_DURING_STARTUP"); },
          end() { calls.inputEnd++; throw cleanupError; }
        });
        children.push(child);
        return child;
      } };
      throw new Error("UNADMITTED_IMPORT:" + name);
    }
  }, { filename: "actual-full-launcher-helper-client.cjs" });
  const workerModule = { exports: {} };
  const denied = new Proxy({}, { get: (_target, key) => key === "__esModule" ? true : deny });
  vm.runInNewContext(compile("browser-worker.ts"), {
    ...globals, module: workerModule, exports: workerModule.exports,
    require(name) {
      if (name === "./launcher-helper-client") return clientModule.exports;
      if (name === "./adapter-error") return errorModule.exports;
      if (name === "./concurrency") return { MAX_CHATGPT_BROWSER_TABS: 5 };
      return denied;
    }
  }, { filename: "actual-full-browser-worker.cjs" });
  const worker = new workerModule.exports.ChatGptBrowserWorker({ browserHost: "launcher", browserHostDescriptorPath: "MEMORY_ONLY" });
  const turn = { traceId: "startup-cleanup-original", modelId: "memory", async prepare() {
    return { text: "MEMORY_ONLY", images: [], release() { calls.release++; } };
  } };
  const run = worker.run(turn), outcome = run.catch(error => error);
  await flush();
  const child = children[0], client = worker.launcherHelper;
  assert.equal(typeof readyTimeout, "function");
  readyTimeout();
  const failure = await outcome;
  await flush();
  const beforeClose = { childKept: client.child === child,
    runKept: worker.activeRuns.get(turn.traceId) === run,
    code: failure.code ?? null, retryable: failure.retryable ?? null,
    originalMessage: failure.originalError?.message ?? null,
    cleanupSame: failure.cleanupError === cleanupError,
    causeSame: !!failure.originalError && failure.cause === failure.originalError,
    errorChildSame: failure.child === child };
  const closeFailure = await worker.close().catch(error => error);
  child.exitCode = 1; child.stdout.end(); child.stderr.end(); child.emit("close", 1, null);
  await flush();
  const freshFailure = await worker.run({ ...turn, traceId: "must-not-replace-startup" }).catch(error => error);
  const seen = { beforeClose, closeSameFailure: closeFailure === failure,
    freshSameFailure: freshFailure === failure,
    originalRunKeptAfterLateClose: worker.activeRuns.get(turn.traceId) === run,
    childKeptAfterLateClose: client.child === child, calls };
  console.log(JSON.stringify(seen));
  assert.deepEqual(seen, {
    beforeClose: { childKept: true, runKept: true,
      code: "chatgpt_launcher_turn_end_unconfirmed", retryable: false,
      originalMessage: "Launcher browser helper did not become ready",
      cleanupSame: true, causeSame: true, errorChildSame: true },
    closeSameFailure: true, freshSameFailure: true,
    originalRunKeptAfterLateClose: true, childKeptAfterLateClose: true,
    calls: { virtualSpawn: 1, runFrames: 0, shutdownFrames: 0, notifyEnd: 0, nativeActions: 0, release: 1, inputEnd: 1 }
  });
});
