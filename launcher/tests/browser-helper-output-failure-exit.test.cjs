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
const errors = load("adapter-error.ts", {});
const writer = load("process-line-writer.ts", {});
const deny = () => { throw new Error("UNADMITTED_NATIVE_OR_MODEL_ACTION"); };
function fixture() {
  const input = new EventEmitter(), stdout = new EventEmitter(), stderr = new EventEmitter();
  const signals = new Map(), frames = [], callbacks = [], exits = [];
  const calls = { inputClose: 0, workerClose: 0, workerAdmission: 0 };
  let resolveCleanup;
  const cleanup = new Promise(resolve => { resolveCleanup = resolve; });
  input.close = () => { calls.inputClose++; input.emit("close"); };
  stdout.write = (encoded, callback) => { frames.push(JSON.parse(encoded)); callbacks.push(callback); return true; };
  stderr.write = (_encoded, callback) => { callback(); return true; };
  load("browser-helper-main.ts", {
    "node:readline": { createInterface: () => input },
    "node:process": { stdin: {}, stderr, stdout },
    "./adapter-error": errors, "./process-line-writer": writer,
    "./browser-worker": {
      ChatGptBrowserWorker: { forProvider: () => { calls.workerAdmission++; return deny(); } },
      closeChatGptBrowserWorkers: () => { calls.workerClose++; return cleanup; }
    }
  }, { process: {
    once: (name, callback) => { signals.set(name, callback); },
    exit: code => { exits.push(code); } // Recording port only; never the real process.exit.
  } });
  return { input, stdout, stderr, signals, frames, callbacks, exits, calls, resolveCleanup };
}
const tick = async () => { await Promise.resolve(); await Promise.resolve(); };
for (const channel of ["stdout-callback", "stderr-event"]) {
  test("known " + channel + " failure cannot become zero exit after worker cleanup", async () => {
    const f = fixture();
    const original = Object.assign(new Error("OFFLINE_PIPE_FAILURE_" + channel), { code: "EPIPE" });
    if (channel === "stdout-callback") f.callbacks[0](original);
    else f.stderr.emit("error", original);
    f.signals.get("SIGTERM")();
    f.input.emit("line", JSON.stringify({ type: "run", id: "blocked-new-work" }));
    await tick();
    assert.deepEqual(f.exits, [], "cleanup still pending");
    assert.deepEqual(f.calls, { inputClose: 1, workerClose: 1, workerAdmission: 0 });
    f.resolveCleanup(); await tick();
    console.log(JSON.stringify({ channel, requestedExitCodes: f.exits, calls: f.calls, actualNativeExit: 0 }));
    assert.deepEqual(f.exits, [1]);
  });
}
test("clean EOF keeps zero exit only after the same worker cleanup settles", async () => {
  const f = fixture();
  f.callbacks[0]();
  f.input.emit("close");
  f.signals.get("SIGINT")();
  await tick();
  assert.deepEqual(f.exits, []);
  assert.deepEqual(f.calls, { inputClose: 1, workerClose: 1, workerAdmission: 0 });
  f.resolveCleanup(); await tick();
  assert.deepEqual(f.exits, [0]);
});

