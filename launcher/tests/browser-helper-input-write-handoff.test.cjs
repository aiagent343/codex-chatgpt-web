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
test("actual parent worker retains sent run after write callback and stream error until externally reconciled", async () => {
  const calls = { virtualSpawn: 0, runFrames: 0, notifyEnd: 0, nativeActions: 0, prepare: 0, release: 0, streamErrors: 0 };
  const children = [];
  const primary = new Error("INPUT_WRITE_OUTCOME_UNKNOWN");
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
          assert.equal(message.type, "run"); calls.runFrames++; child.message = message; child.writeDone = done;
        } });
        child.stdin.on("error", () => { calls.streamErrors++; });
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
  const turn = { traceId: "write-error-original", modelId: "memory", async prepare() {
    calls.prepare++; return { text: "MEMORY_ONLY", images: [], release() { calls.release++; } };
  } };
  const originalRun = worker.run(turn), outcome = originalRun.catch(error => error);
  await flush();
  const child = children[0], client = worker.launcherHelper, originalPending = client.pending.get(turn.traceId);
  assert.equal(calls.runFrames, 1);
  // Virtual process exit does not close stdout; actual Node Writable owns callback/error ordering.
  child.exitCode = 0; child.emit("exit", 0, null);
  child.writeDone(primary);
  await flush();
  const failure = await outcome;
  const beforeTail = { originalPendingKept: client.pending.get(turn.traceId) === originalPending,
    childKept: client.child === child, runKept: worker.activeRuns.get(turn.traceId) === originalRun,
    notifyEnd: calls.notifyEnd, code: failure.code ?? null, retryable: failure.retryable ?? null };
  child.stdout.write(JSON.stringify({ type: "result", id: turn.traceId, text: "EXACT_LATE_RESPONSE" }) + "\n");
  await flush();
  child.stdout.end(); child.stderr.end(); child.emit("close", 0, null);
  await flush();
  const fresh = worker.run({ ...turn, traceId: "write-error-fresh-must-refuse" }).catch(error => error);
  await flush();
  for (const replacement of children.slice(1)) {
    replacement.writeDone();
    replacement.stdout.write(JSON.stringify({ type: "result", id: replacement.message.id, text: "UNEXPECTED_REPLACEMENT" }) + "\n");
    replacement.exitCode = 0; replacement.stdout.end(); replacement.stderr.end(); replacement.emit("close", 0, null);
  }
  const freshResult = await fresh;
  const closeResult = await worker.close().catch(error => error);
  const seen = { beforeTail, originalErrorKept: failure.originalError === primary,
    lateText: originalPending.terminalMessage?.text ?? null, samePendingAfterClose: client.pending.get(turn.traceId) === originalPending,
    sameChildAfterClose: client.child === child, sameRunAfterClose: worker.activeRuns.get(turn.traceId) === originalRun,
    freshSameFailure: freshResult === failure, closeSameFailure: closeResult === failure, calls };
  console.log(JSON.stringify(seen));
  assert.deepEqual(seen, { beforeTail: { originalPendingKept: true, childKept: true, runKept: true,
    notifyEnd: 0, code: "chatgpt_launcher_turn_end_unconfirmed", retryable: false },
    originalErrorKept: true, lateText: "EXACT_LATE_RESPONSE", samePendingAfterClose: true,
    sameChildAfterClose: true, sameRunAfterClose: true, freshSameFailure: true, closeSameFailure: true,
    calls: { virtualSpawn: 1, runFrames: 1, notifyEnd: 0, nativeActions: 0, prepare: 1, release: 1, streamErrors: 1 } });
});

