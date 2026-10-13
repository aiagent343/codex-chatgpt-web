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
test("actual worker close refuses before actual helper discards a sent pending request", async () => {
  const calls = { virtualSpawn: 0, runFrames: 0, shutdownFrames: 0, notifyEnd: 0, nativeActions: 0, release: 0 };
  const children = [];
  const deny = () => { calls.nativeActions++; throw new Error("NATIVE_PORT_FORBIDDEN"); };
  const globals = { Error, DOMException, Buffer, URL, AbortController, setTimeout, clearTimeout,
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
        const child = Object.assign(new EventEmitter(), { pid: 41, killed: false, exitCode: null, signalCode: null,
          stdout: new PassThrough(), stderr: new PassThrough(), kill: deny });
        child.stdin = new Writable({ write(bytes, encoding, done) {
          const message = JSON.parse(String(bytes));
          if (message.type === "run") { calls.runFrames++; child.message = message; }
          else {
            assert.equal(message.type, "shutdown"); calls.shutdownFrames++;
            // Explicit memory process port: shutdown exits before stdout is drained.
            // No OS process, signal or production-method replacement is involved.
            child.exitCode = 0; child.emit("exit", 0, null);
          }
          done();
        } });
        children.push(child);
        queueMicrotask(() => child.stdout.write('{"type":"ready"}\n'));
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
  const turn = { traceId: "pending-close-original", modelId: "memory", async prepare() {
    return { text: "MEMORY_ONLY", images: [], release() { calls.release++; } };
  } };
  let runSettled = false;
  const run = worker.run(turn), outcome = run.then(value => { runSettled = true; return value; },
    error => { runSettled = true; return error; });
  await flush();
  const child = children[0], client = worker.launcherHelper, pending = client.pending.get(turn.traceId);
  assert(pending.sent);
  const closing = worker.close(), failure = await closing.catch(error => error);
  const beforeTail = { runSettled, childKept: client.child === child,
    pendingKept: client.pending.get(turn.traceId) === pending, helperKept: worker.launcherHelper === client,
    runKept: worker.activeRuns.get(turn.traceId) === run, code: failure?.code ?? null,
    retryable: failure?.retryable ?? null, shutdownFrames: calls.shutdownFrames };
  // A negative terminal frame from the original request, not a model-success fixture.
  child.stdout.write(JSON.stringify({ type: "error", id: turn.traceId, message: "EXACT_LATE_ORIGINAL_ERROR" }) + "\n");
  const originalFailure = await outcome;
  await flush();
  const repeatedClose = worker.close();
  const repeatFailure = await repeatedClose.catch(error => error);
  const freshFailure = await worker.run({ ...turn, traceId: "must-not-replace-on-close-failure" }).catch(error => error);
  const seen = { beforeTail, originalMessage: originalFailure.message,
    pendingSettledByOwnFrame: !client.pending.has(turn.traceId), runSettledByOwnFrame: !worker.activeRuns.has(turn.traceId),
    sameClosePromise: closing === repeatedClose, sameCloseFailure: repeatFailure === failure,
    freshSameFailure: freshFailure === failure, calls };
  // Close only the explicit memory streams after observing the complete handoff.
  child.exitCode = 0; child.stdout.end(); child.stderr.end(); child.emit("close", 0, null);
  await flush();
  console.log(JSON.stringify(seen));
  assert.deepEqual(seen, {
    beforeTail: { runSettled: false, childKept: true, pendingKept: true, helperKept: true,
      runKept: true, code: "chatgpt_browser_helper_close_pending", retryable: false, shutdownFrames: 0 },
    originalMessage: "EXACT_LATE_ORIGINAL_ERROR", pendingSettledByOwnFrame: true, runSettledByOwnFrame: true,
    sameClosePromise: true, sameCloseFailure: true, freshSameFailure: true,
    calls: { virtualSpawn: 1, runFrames: 1, shutdownFrames: 0, notifyEnd: 0, nativeActions: 0, release: 1 }
  });
});
