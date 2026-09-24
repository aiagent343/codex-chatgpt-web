"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { EventEmitter } = require("node:events");
const ts = require("../../node_modules/typescript/lib/typescript.js");
assert.equal(process.version, "v24.19.0"); assert.equal(ts.version, "5.9.3");
const sourceRoot = path.join(__dirname, "../../src/adapters/chatgpt-web");
function load(name, imports, extras = {}, tail = "") {
  const out = ts.transpileModule(fs.readFileSync(path.join(sourceRoot, name), "utf8"), {
    fileName: name, reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  });
  assert.equal(out.diagnostics.filter(d => d.category === ts.DiagnosticCategory.Error).length, 0);
  const module = { exports: {} };
  vm.runInNewContext(out.outputText + tail, {
    module, exports: module.exports, Error, DOMException, AbortController, console: { info() {}, warn() {}, error() {} },
    require(name) { assert(Object.hasOwn(imports, name), "UNADMITTED_IMPORT:" + name); return imports[name]; },
    ...extras
  }, { filename: name });
  return module.exports;
}
const errors = load("adapter-error.ts", {});
const writer = load("process-line-writer.ts", {});
const fail = () => { throw new Error("UNADMITTED_NATIVE_SIDE_EFFECT"); };
const clients = load("launcher-helper-client.ts", {
  "node:child_process": { spawn: fail }, "node:readline": { createInterface: fail },
  "../../launcher-browser-host": { notifyLauncherTurn: fail, readLauncherBrowserHostDescriptor: fail },
  "./adapter-error": errors
}, {}, "\nexports.parseForTest = parseHelperMessage;");
function fixture(mode) {
  const frames = [], sent = [], calls = { worker: 0, release: 0, shutdown: 0 };
  const expected = "独立协议文本\r\n\"\\\u0000尾部";
  const cleanup = Object.assign(new errors.ChatGptWebAdapterError("Unconfirmed original cleanup", {
    status: 503, errorType: "server_error", code: "chatgpt_launcher_turn_end_unconfirmed", retryable: false,
    metadata: { traceId: "frame-trace-1", cleanupConfirmed: false, responseRetained: mode === "retained" }
  }), mode === "retained" ? { responseText: expected } : {});
  const input = new EventEmitter(); input.close = fail;
  const stdout = new EventEmitter(), stderr = new EventEmitter();
  let client;
  const child = { killed: false, exitCode: null, signalCode: null, stdin: {
    destroyed: false, writableEnded: false,
    write(encoded, callback) { sent.push(JSON.parse(encoded)); input.emit("line", encoded.trimEnd()); callback(); }
  } };
  stdout.write = (encoded, callback) => {
    frames.push(JSON.parse(encoded));
    if (client) queueMicrotask(() => client.handleLine(child, encoded.trimEnd()));
    callback();
  };
  stderr.write = (_encoded, callback) => callback();
  load("browser-helper-main.ts", {
    "node:readline": { createInterface: () => input }, "node:process": { stdin: {}, stderr, stdout },
    "./adapter-error": errors, "./process-line-writer": writer,
    "./browser-worker": {
      ChatGptBrowserWorker: { forProvider: () => ({ async run() {
        calls.worker++; if (mode === "normal") return expected; throw cleanup;
      } }) },
      closeChatGptBrowserWorkers: () => { calls.shutdown++; return Promise.reject(new Error("UNADMITTED_SHUTDOWN")); }
    }
  }, { process: { once() {}, exit: fail } });
  client = new clients.LauncherBrowserHelperClient({ appName: "offline", browserHostDescriptorPath: "offline" });
  client.child = child; client.ready = Promise.resolve();
  const turn = { traceId: "frame-trace-1", modelId: "offline", capabilities: {},
    prepare: async () => ({ text: "NONBUSINESS_OFFLINE_PROTOCOL_TEST", images: [], release: () => calls.release++ }),
    onTextDelta: fail
  };
  return { client, expected, frames, sent, calls, run: () => client.run(turn) };
}
test("real helper error serialization and client reconstruction preserve exact retained text without resolving success", async () => {
  const f = fixture("retained");
  let resolved = false;
  const error = await f.run().then(() => { resolved = true; }, error => error);
  const frame = f.frames.find(x => x.type === "error");
  const observed = { frameText: frame.responseText === f.expected, callerText: error?.responseText === f.expected,
    failed: !resolved, code: error?.code, retryable: error?.retryable, worker: f.calls.worker, sent: f.sent.length,
    release: f.calls.release, shutdown: f.calls.shutdown };
  console.log(JSON.stringify(observed));
  assert.deepEqual(observed, { frameText: true, callerText: true, failed: true,
    code: "chatgpt_launcher_turn_end_unconfirmed", retryable: false, worker: 1, sent: 1, release: 1, shutdown: 0 });
});
test("cleanup error without a model return stays an error and does not manufacture text", async () => {
  const f = fixture("no-return");
  const error = await f.run().catch(error => error);
  assert.equal(error.responseText, undefined);
  assert.equal(Object.hasOwn(f.frames.find(x => x.type === "error"), "responseText"), false);
  assert.equal(error.code, "chatgpt_launcher_turn_end_unconfirmed");
  assert.equal(error.retryable, false); assert.equal(f.calls.worker, 1);
});
test("claimed retained response without actual string is rejected by the actual parser", () => {
  const malformed = { type: "error", id: "frame-trace-1", message: "cleanup",
    status: 503, errorType: "server_error", code: "chatgpt_launcher_turn_end_unconfirmed", retryable: false,
    metadata: { cleanupConfirmed: false, responseRetained: true } };
  assert.throws(() => clients.parseForTest(JSON.stringify(malformed)), /retained response/i);
  assert.throws(() => clients.parseForTest(JSON.stringify({ ...malformed, responseText: 7 })), /retained response/i);
});
test("normal result frame still resolves exact text through actual run and finish", async () => {
  const f = fixture("normal");
  assert.equal(await f.run(), f.expected);
  assert.equal(f.frames.at(-1).type, "result"); assert.equal(f.client.pending.size, 0);
  assert.equal(f.calls.release, 1); assert.equal(f.calls.worker, 1);
});
