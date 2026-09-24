"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { EventEmitter } = require("node:events");
const ts = require("../../node_modules/typescript/lib/typescript.js");
assert.equal(process.version, "v24.19.0"); assert.equal(ts.version, "5.9.3");
function compile(name) {
  const r = ts.transpileModule(fs.readFileSync(path.join(__dirname, "../../src/adapters/chatgpt-web", name), "utf8"), {
    fileName: name, reportDiagnostics: true, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  });
  assert.equal(r.diagnostics.filter(x => x.category === ts.DiagnosticCategory.Error).length, 0); return r.outputText;
}
const clientCode = compile("launcher-helper-client.ts"), errorCode = compile("adapter-error.ts");
const tick = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
function fixture() {
  const children = [], frames = [], calls = { virtualSpawn: 0, notifyEnd: 0, nativeActions: 0, release: 0 };
  const denied = () => { calls.nativeActions++; throw new Error("UNADMITTED_NATIVE_ACTION"); };
  const errorModule = { exports: {} }; vm.runInNewContext(errorCode, { module: errorModule, exports: errorModule.exports, Error });
  const module = { exports: {} };
  vm.runInNewContext(clientCode, { module, exports: module.exports, Error, DOMException, setTimeout, clearTimeout,
    process: { env: {} }, console: { info() {}, error() {} },
    require(name) {
      if (name === "./adapter-error") return errorModule.exports;
      if (name === "../../launcher-browser-host") return {
        readLauncherBrowserHostDescriptor: () => ({ helper: { executable: "VIRTUAL_ONLY", script: "VIRTUAL_ONLY" } }),
        notifyLauncherTurn: async () => { calls.notifyEnd++; }
      };
      if (name === "node:readline") return { createInterface: ({ input }) => input };
      if (name === "node:child_process") return { spawn: () => {
        calls.virtualSpawn++;
        const child = Object.assign(new EventEmitter(), { pid: 41, exitCode: null, signalCode: null, killed: false,
          stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: new EventEmitter(), kill: denied });
        Object.assign(child.stdin, { destroyed: false, writableEnded: false, end: denied,
          write(line, callback) { frames.push({ child, message: JSON.parse(line) }); callback(); } });
        children.push(child); queueMicrotask(() => child.stdout.emit("line", JSON.stringify({ type: "ready" })));
        return child;
      } };
      throw new Error("UNADMITTED_IMPORT:" + name);
    }
  }, { filename: "actual-launcher-helper-client.cjs" });
  const client = new module.exports.LauncherBrowserHelperClient({ appName: "offline", browserHostDescriptorPath: "offline" });
  function start(id) {
    const state = { settled: false, value: undefined, error: undefined };
    state.promise = client.run({ traceId: id, modelId: "offline", capabilities: {},
      prepare: async () => ({ text: "OFFLINE_PROTOCOL_ONLY", images: [], release: () => calls.release++ })
    }).then(value => { state.settled = true; state.value = value; }, error => { state.settled = true; state.error = error; });
    return state;
  }
  return { client, children, frames, calls, start,
    exit(child) { child.exitCode = 0; child.emit("exit", 0, null); },
    frame(child, message) { child.stdout.emit("line", JSON.stringify(message)); },
    close(child) { child.emit("close", 0, null); }
  };
}
test("actual exit callback keeps original run and accepts its final result before close", async () => {
  const f = fixture(), run = f.start("tail-result-1"); await tick();
  const child = f.children[0]; assert.equal(f.frames.length, 1);
  f.exit(child); await tick();
  const beforeTail = { unsettled: !run.settled, sameChild: f.client.child === child,
    pending: f.client.pending.has("tail-result-1"), notifyEnd: f.calls.notifyEnd };
  f.frame(child, { type: "result", id: "tail-result-1", text: "EXACT FINAL TAIL\n末尾" });
  f.close(child); await run.promise;
  const seen = { beforeTail, result: run.value, failed: !!run.error, frames: f.frames.length, native: f.calls.nativeActions };
  console.log(JSON.stringify(seen));
  assert.deepEqual(seen, { beforeTail: { unsettled: true, sameChild: true, pending: true, notifyEnd: 0 },
    result: "EXACT FINAL TAIL\n末尾", failed: false, frames: 1, native: 0 });
});
test("fresh trace cannot replace an exited helper while its original output remains open", async () => {
  const f = fixture(), original = f.start("tail-original-2"); await tick();
  const child = f.children[0]; f.exit(child); await tick();
  const fresh = f.start("tail-fresh-2"); await tick();
  const beforeClose = { sameChild: f.client.child === child, virtualSpawn: f.calls.virtualSpawn,
    blocked: fresh.settled && fresh.error?.code === "chatgpt_browser_helper_close_pending",
    retryable: fresh.error?.retryable };
  for (const frame of f.frames) f.frame(frame.child, { type: "result", id: frame.message.id, text: "TAIL-" + frame.message.id });
  for (const c of f.children) f.close(c);
  await Promise.all([original.promise, fresh.promise]);
  console.log(JSON.stringify(beforeClose));
  assert.deepEqual(beforeClose, { sameChild: true, virtualSpawn: 1, blocked: true, retryable: false });
  assert.equal(original.value, "TAIL-tail-original-2"); assert.equal(f.calls.nativeActions, 0);
});
test("structured failed-cleanup tail keeps retained text and nonretryability after exit", async () => {
  const f = fixture(), run = f.start("tail-error-3"); await tick();
  const child = f.children[0]; f.exit(child); await tick();
  f.frame(child, { type: "error", id: "tail-error-3", message: "cleanup unconfirmed",
    status: 503, errorType: "server_error", code: "chatgpt_launcher_turn_end_unconfirmed", retryable: false,
    metadata: { cleanupConfirmed: false, responseRetained: true }, responseText: "RETAINED TAIL" });
  f.close(child); await run.promise;
  assert.equal(run.error?.responseText, "RETAINED TAIL");
  assert.equal(run.error?.retryable, false);
  assert.equal(run.error?.code, "chatgpt_launcher_turn_end_unconfirmed");
  assert.equal(f.calls.notifyEnd, 0); assert.equal(f.calls.nativeActions, 0);
});
