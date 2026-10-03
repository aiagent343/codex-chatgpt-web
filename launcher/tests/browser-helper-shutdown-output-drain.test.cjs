"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { EventEmitter } = require("node:events");
const ts = require("../../node_modules/typescript/lib/typescript.js");
assert.equal(process.version, "v24.19.0"); assert.equal(ts.version, "5.9.3");
const sourceRoot = path.join(__dirname, "../../src/adapters/chatgpt-web");
function load(name, imports, extras = {}) {
  const out = ts.transpileModule(fs.readFileSync(path.join(sourceRoot, name), "utf8"), {
    fileName: name, reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  });
  assert.equal(out.diagnostics.filter(d => d.category === ts.DiagnosticCategory.Error).length, 0);
  const module = { exports: {} };
  vm.runInNewContext(out.outputText, {
    module, exports: module.exports, Error, DOMException, AbortController,
    console: { info() {}, warn() {}, error() {} },
    require(name) { assert(Object.hasOwn(imports, name), "UNADMITTED_IMPORT:" + name); return imports[name]; },
    ...extras
  }, { filename: name });
  return module.exports;
}
const errors = load("adapter-error.ts", {}), writer = load("process-line-writer.ts", {});
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b; }); return { promise, resolve, reject }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture() {
  const input = new EventEmitter(), stdout = new EventEmitter(), stderr = new EventEmitter();
  const operation = deferred(), cleanup = deferred(), writes = [], diagnostics = [], exits = [], timers = new Map();
  const signals = new Map(), calls = { close: 0, admission: 0, inputClose: 0 };
  let timerId = 0;
  input.close = () => { calls.inputClose++; input.emit("close"); };
  stdout.write = (encoded, done) => {
    const frame = JSON.parse(encoded);
    if (frame.type === "ready") done();
    else writes.push({ frame, done });
    return true;
  };
  stderr.write = (encoded, done) => { diagnostics.push({ encoded, done }); return true; };
  load("browser-helper-main.ts", {
    "node:readline": { createInterface: () => input }, "node:process": { stdin: {}, stdout, stderr },
    "./adapter-error": errors, "./process-line-writer": writer,
    "./browser-worker": {
      ChatGptBrowserWorker: { forProvider: () => {
        calls.admission++; return { verifyConnector: () => operation.promise };
      } },
      closeChatGptBrowserWorkers: () => { calls.close++; return cleanup.promise; }
    }
  }, {
    process: { once: (event, fn) => signals.set(event, fn), exit: code => exits.push(code) },
    setTimeout: (fn, ms) => { const id=++timerId; timers.set(id,{fn,ms}); return id; },
    clearTimeout: id => timers.delete(id)
  });
  const start = () => input.emit("line", JSON.stringify({
    type: "verify", id: "offline-tail-1", config: { appName: "offline", browserHostDescriptorPath: "offline" }
  }));
  const shutdown = () => { input.emit("line", '{"type":"shutdown"}'); signals.get("SIGTERM")(); };
  const expireDrain = () => {
    const found = [...timers].find(([,v]) => v.ms === 2000);
    if (!found) return false;
    timers.delete(found[0]); found[1].fn(); return true;
  };
  return { start, shutdown, operation, cleanup, writes, diagnostics, exits, timers, calls, expireDrain, input };
}
test("accepted verification tail is written during cleanup and exit waits for its write callback", async () => {
  const f=fixture(); f.start(); f.shutdown();
  f.operation.resolve("OFFLINE_TAIL_RESULT"); await tick();
  const tail=f.writes.find(w => w.frame.type === "result");
  f.cleanup.resolve(); await tick();
  const before={tail:tail?.frame.text, exits:[...f.exits], close:f.calls.close};
  tail?.done(); await tick();
  console.log(JSON.stringify({before, after:f.exits, nativeExits:0}));
  assert.deepEqual(before,{tail:"OFFLINE_TAIL_RESULT",exits:[],close:1});
  assert.deepEqual(f.exits,[0]); assert.equal(f.timers.size,0);
  f.start(); assert.equal(f.calls.admission,1);
});
test("late queued write failure during shutdown does not get suppressed by writer close", async () => {
  const f=fixture(); f.start(); f.operation.resolve("OFFLINE_BEFORE_SHUTDOWN"); await tick();
  const tail=f.writes[0]; assert(tail);
  f.shutdown(); f.cleanup.resolve(); await tick();
  const before=[...f.exits];
  tail.done(Object.assign(new Error("OFFLINE_LATE_EPIPE"),{code:"EPIPE"})); await tick();
  console.log(JSON.stringify({before,after:f.exits,nativeExits:0}));
  assert.deepEqual(before,[]); assert.deepEqual(f.exits,[1]);
  assert.equal(f.calls.close,1); assert.equal(f.timers.size,0);
});
test("unacknowledged queued output hits cooperative drain timeout and never zero exit", async () => {
  const f=fixture(); f.start(); f.operation.resolve("OFFLINE_UNACKNOWLEDGED"); await tick();
  f.shutdown(); f.cleanup.resolve(); await tick();
  const before=[...f.exits], expired=f.expireDrain(); await tick();
  assert.deepEqual(before,[]); assert.equal(expired,true); assert.deepEqual(f.exits,[1]);
  f.writes[0].done(); await tick(); assert.deepEqual(f.exits,[1]);
});
test("Worker cleanup rejection writes its diagnostic and waits for that callback before failure exit", async () => {
  const f=fixture(); f.shutdown(); f.cleanup.reject(new Error("OFFLINE_CLEANUP_REJECTION")); await tick();
  const before=[...f.exits], diagnostic=f.diagnostics[0];
  diagnostic?.done(); await tick();
  assert.match(diagnostic?.encoded || "",/OFFLINE_CLEANUP_REJECTION/);
  assert.deepEqual(before,[]); assert.deepEqual(f.exits,[1]); assert.equal(f.timers.size,0);
});


