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
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
function fixture() {
  const notifications = [];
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
        notifyLauncherTurn: (descriptor, payload) => { calls.notifyEnd++; const gate = deferred(); notifications.push({ payload, gate }); return gate.promise; }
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
  function start(id, abortSignal) {
    const state = { settled: false, value: undefined, error: undefined };
    state.promise = client.run({ traceId: id, modelId: "offline", capabilities: {}, abortSignal,
      prepare: async () => ({ text: "OFFLINE_PROTOCOL_ONLY", images: [], release: () => calls.release++ })
    }).then(value => { state.settled = true; state.value = value; }, error => { state.settled = true; state.error = error; });
    return state;
  }
  return { client, children, frames, calls, start, notifications,
    exit(child) { child.exitCode = 0; child.emit("exit", 0, null); },
    frame(child, message) { child.stdout.emit("line", JSON.stringify(message)); },
    close(child) { child.exitCode = 0; child.emit("close", 0, null); }
  };
}

test("normal close waits for its end notification; close joins without releasing the original run", async () => {
  const f = fixture(), original = f.start("end-wait-1"); await tick();
  const child = f.children[0]; f.close(child); await tick();
  let closed = false; const closing = f.client.close().then(() => { closed = true; });
  const fresh = f.start("end-fresh-1"); await tick();
  const before = { settled: original.settled, pending: f.client.pending.has("end-wait-1"),
    childRetained: f.client.child === child, closed, virtualSpawn: f.calls.virtualSpawn,
    freshBlocked: fresh.error?.code === "chatgpt_browser_helper_close_pending" && fresh.error?.retryable === false,
    notifications: f.notifications.length };
  for (const frame of f.frames) if (frame.message.id === "end-fresh-1")
    f.frame(frame.child, { type: "result", id: "end-fresh-1", text: "unexpected replacement" });
  f.notifications[0].gate.resolve();
  await Promise.all([original.promise, fresh.promise, closing]); await tick();
  console.log(JSON.stringify({ before, originalError: original.error?.message, pendingAfter: f.client.pending.size }));
  assert.deepEqual(before, { settled: false, pending: true, childRetained: true, closed: false,
    virtualSpawn: 1, freshBlocked: true, notifications: 1 });
  assert.equal(original.error?.message, "Launcher browser helper closed with status 0");
  assert.equal(original.value, undefined); assert.equal(f.client.pending.size, 0);
  assert.equal(f.client.child, undefined); assert.equal(f.calls.nativeActions, 0);
});
test("failed end notification retains pending and both original errors, rejects fresh runs and close without replay", async () => {
  const f = fixture(), controller = new AbortController();
  const original = f.start("end-failure-2", controller.signal); await tick();
  const child = f.children[0]; f.close(child); await tick();
  controller.abort(); await tick();
  const controlError = new Error("END_RECEIPT_UNKNOWN");
  f.notifications[0].gate.reject(controlError); await original.promise; await tick();
  let closeError; await f.client.close().catch(error => { closeError = error; });
  const fresh = f.start("end-reentry-2"); await tick();
  const failure = original.error;
  const seen = { code: failure?.code, retryable: failure?.retryable,
    originalError: failure?.originalError?.message, sameControlError: failure?.controlError === controlError,
    cleanupConfirmed: failure?.metadata?.cleanupConfirmed, responseRetained: failure?.metadata?.responseRetained,
    retainedPending: f.client.pending.has("end-failure-2"), retainedChild: f.client.child === child,
    freshSame: fresh.error === failure, closeSame: closeError === failure,
    notifications: f.calls.notifyEnd, virtualSpawn: f.calls.virtualSpawn, frames: f.frames.length, native: f.calls.nativeActions };
  for (const frame of f.frames) if (frame.message.id === "end-reentry-2")
    f.frame(frame.child, { type: "result", id: "end-reentry-2", text: "unexpected replacement" });
  await fresh.promise;
  console.log(JSON.stringify(seen));
  assert.deepEqual(seen, { code: "chatgpt_launcher_turn_end_unconfirmed", retryable: false,
    originalError: "Launcher browser helper closed with status 0", sameControlError: true,
    cleanupConfirmed: false, responseRetained: false, retainedPending: true, retainedChild: true,
    freshSame: true, closeSame: true, notifications: 1, virtualSpawn: 1, frames: 1, native: 0 });
});
test("one confirmed end cannot erase another pending failed end on the same closed helper", async () => {
  const f = fixture(), a = f.start("end-multiple-a-3"), b = f.start("end-multiple-b-3"); await tick();
  const child = f.children[0]; f.close(child); await tick();
  assert.equal(f.notifications.length, 2);
  f.notifications.find(x => x.payload.traceId === "end-multiple-a-3").gate.resolve(); await tick();
  const interim = { bSettled: b.settled, childRetained: f.client.child === child };
  const controlError = new Error("SECOND_END_UNKNOWN");
  f.notifications.find(x => x.payload.traceId === "end-multiple-b-3").gate.reject(controlError);
  await Promise.all([a.promise, b.promise]); await tick();
  const seen = { interim, aError: a.error?.message, aRemoved: !f.client.pending.has("end-multiple-a-3"),
    bRetained: f.client.pending.has("end-multiple-b-3"), bCode: b.error?.code,
    bOriginal: b.error?.originalError?.message, controlSame: b.error?.controlError === controlError,
    notifications: f.calls.notifyEnd, native: f.calls.nativeActions };
  console.log(JSON.stringify(seen));
  assert.deepEqual(seen, { interim: { bSettled: false, childRetained: true },
    aError: "Launcher browser helper closed with status 0", aRemoved: true, bRetained: true,
    bCode: "chatgpt_launcher_turn_end_unconfirmed", bOriginal: a.error.message, controlSame: true,
    notifications: 2, native: 0 });
});
