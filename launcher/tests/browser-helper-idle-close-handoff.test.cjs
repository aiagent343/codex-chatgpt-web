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
test("actual idle helper close retains shutdown and cleanup failures without replay", async () => {
  const calls = { virtualSpawn: 0, runFrames: 0, shutdownFrames: 0, notifyEnd: 0, nativeActions: 0, release: 0, inputEnd: 0 };
  const originalError = new Error("EXACT_SHUTDOWN_WRITE_FAILURE");
  const cleanupError = new Error("EXACT_IDLE_CLOSE_CLEANUP_FAILURE");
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
        if (calls.virtualSpawn > 1) throw new Error("REPLACEMENT_SPAWN_ATTEMPT");
        const child = Object.assign(new EventEmitter(), { pid: 41, killed: false, exitCode: null, signalCode: null,
          stdout: new PassThrough(), stderr: new PassThrough(), kill: deny });
        // Explicit memory stdin port, no OS handle or production-method override.
        child.stdin = Object.assign(new EventEmitter(), {
          destroyed: false, writableEnded: false,
          write(bytes, callback) {
            const message = JSON.parse(String(bytes));
            if (message.type === "run") { calls.runFrames++; child.message = message; }
            else { calls.shutdownFrames++; callback(originalError); return; }
            callback();
          },
          end() { calls.inputEnd++; throw cleanupError; }
        });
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
  const turn = { traceId: "idle-close-original", modelId: "memory", async prepare() {
    return { text: "MEMORY_ONLY", images: [], release() { calls.release++; } };
  } };
  const run = worker.run(turn), outcome = run.catch(error => error);
  await flush();
  const child = children[0], client = worker.launcherHelper;
  // An ordinary terminal failure settles the request before the idle close under test.
  child.stdout.write(JSON.stringify({ type: "error", id: turn.traceId, message: "EXACT_SETTLED_TURN_ERROR" }) + "\n");
  const turnError = await outcome;
  assert.equal(turnError.message, "EXACT_SETTLED_TURN_ERROR");
  await flush();
  assert.equal(client.pending.size, 0); assert.equal(client.admittedRuns, 0);
  assert.equal(worker.activeRuns.size, 0);
  const ready = client.ready;
  const close = worker.close(), failure = await close.catch(error => error);
  const sameParentClose = worker.close() === close;
  child.exitCode = 1; child.stdout.end(); child.stderr.end(); child.emit("close", 1, null);
  await flush();
  const clientFailure = await client.close().catch(error => error);
  const clientRunFailure = await client.run({ ...turn, traceId: "must-not-replace-idle-close" }).catch(error => error);
  const workerRunFailure = await worker.run({ ...turn, traceId: "must-not-reopen-idle-worker" }).catch(error => error);
  const seen = {
    code: failure?.code ?? null, retryable: failure?.retryable ?? null,
    shutdownOutcome: failure?.metadata?.shutdownOutcome ?? null,
    originalSame: failure?.originalError === originalError, cleanupSame: failure?.cleanupError === cleanupError,
    causeSame: failure?.cause === originalError, errorChildSame: failure?.child === child,
    childKept: client.child === child, readyKept: client.ready === ready,
    workerHelperKept: worker.launcherHelper === client,
    sameParentClose, clientSameFailure: clientFailure === failure,
    clientRunSameFailure: clientRunFailure === failure, workerRunSameFailure: workerRunFailure === failure,
    workerCloseStatus: worker.closeState.status, calls
  };
  console.log(JSON.stringify(seen));
  assert.deepEqual(seen, {
    code: "chatgpt_launcher_turn_end_unconfirmed", retryable: false, shutdownOutcome: "UNKNOWN",
    originalSame: true, cleanupSame: true, causeSame: true, errorChildSame: true,
    childKept: true, readyKept: true, workerHelperKept: true,
    sameParentClose: true, clientSameFailure: true, clientRunSameFailure: true, workerRunSameFailure: true,
    workerCloseStatus: "failed",
    calls: { virtualSpawn: 1, runFrames: 1, shutdownFrames: 1, notifyEnd: 0, nativeActions: 0, release: 1, inputEnd: 1 }
  });
});
