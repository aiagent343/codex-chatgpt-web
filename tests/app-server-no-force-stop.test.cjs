"use strict";
// Actual candidate transport/runner, offline process and storage ports only.
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const ts = require("../node_modules/typescript/lib/typescript.js");
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const capture = p => p.then(value => ({ value }), error => ({ error }));
const tick = () => new Promise(setImmediate);
function load(name, ports, globals = {}) {
  const file = path.join(__dirname, "../src/workbench", name + ".ts");
  const compiled = ts.transpileModule(fs.readFileSync(file, "utf8"), { fileName: file,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } });
  const module = { exports: {} };
  vm.runInNewContext(compiled.outputText, { module, exports: module.exports, Error, AggregateError,
    Buffer, Date, AbortController, TextDecoder, setTimeout, clearTimeout, process: { env: {} },
    require(spec) { if (spec.startsWith("node:")) return require(spec);
      assert(Object.hasOwn(ports, spec), "Unexpected import " + spec); return ports[spec]; }, ...globals }, { filename: file });
  return module.exports;
}
function transportFixture(mode) {
  const exit = deferred(), events = []; let out, err, closed = false;
  const drain = () => { if (!closed) { closed = true; out.close(); err.close(); } };
  const child = { exited: exit.promise,
    stdout: new ReadableStream({ start(c) { out = c; } }), stderr: new ReadableStream({ start(c) { err = c; } }),
    stdin: { end() { events.push("end"); if (mode === "normal") { exit.resolve(0); drain(); }
      if (mode === "drain") exit.resolve(0); }, write() {}, flush: async () => {} },
    kill() { events.push("kill"); exit.resolve(0); drain(); } };
  const { AppServerStdioTransport: Transport } = load("app-server-stdio", { "./app-server-shadow": {} },
    { Bun: { spawn() { events.push("spawn"); return child; } } });
  const transport = new Transport({ executable: "offline-no-process", args: [], cwd: "C:/offline",
    env: { CODEX_WEB_GPT_DISABLE_PROCESS_TREE_TERMINATION: "1" }, stopTimeoutMs: 25 });
  transport.start(); return { transport, events, exit, drain };
}
test("no-force policy retains timeout and never invokes kill or repeats EOF", async () => {
  const f = transportFixture("timeout"), first = f.transport.stop(), again = f.transport.stop();
  const a = await capture(first), b = await capture(again);
  try {
    console.log("NO_FORCE_TIMEOUT", JSON.stringify({ events: f.events, rejected: !!a.error, running: f.transport.running }));
    assert.equal(f.events.includes("kill"), false); assert(a.error); assert.strictEqual(a.error, b.error);
    assert.equal(f.transport.running, true); assert.equal(f.events.filter(x => x === "end").length, 1);
    f.exit.resolve(0); f.drain(); await tick();
    assert.strictEqual((await capture(f.transport.stop())).error, a.error);
    assert.throws(() => f.transport.start(), /already started/);
  } finally { f.exit.resolve(0); f.drain(); }
});
test("cooperative stop waits for exit plus output drain, without kill", async () => {
  const f = transportFixture("drain"); let done = false;
  const stop = f.transport.stop().then(() => { done = true; });
  await tick();
  try { assert.equal(done, false, "exit alone must not discard output tail"); }
  finally { f.drain(); await stop; }
  assert.equal(f.events.includes("kill"), false); assert.equal(f.transport.running, false);
});
function runnerFixture(stopError) {
  const stopped = deferred(), release = deferred(); let count = 0;
  class Transport {
    running = false; boundedStderr = "";
    start() { this.running = true; count++; }
    async send() {}
    async receive() { throw new Error("offline protocol failure"); }
    async stop() { stopped.resolve(); await release.promise; if (stopError) throw stopError; this.running = false; }
  }
  const { ProcessAppServerCodexRunner: Runner } = load("app-server-execution", {
    "./app-server-stdio": { AppServerStdioTransport: Transport },
    "./codex-runner": { isolatedCodexChildEnvironment: e => e, artifactAwarePrompt: () => "offline", withWindowsFileEncodingContext: p => p, SUPPORTED_CODEX_VERSION: "0.146.1" },
    "../chatgpt-web-models": {} });
  const runner = new Runner({ executable: "offline", codexHome: "C:/offline", repository: {},
    postToolRecovery: { markAppServerExecution() {} }, expectedExecutableSha256: null, env: {} });
  runner.verifyVersion = async () => "0.146.1"; runner.installApprovalBridge({});
  const run = () => runner.runTurn({ missionId: "m", stepId: "s", attemptId: "a", cwd: "C:/offline" }, () => {}, new AbortController().signal);
  return { runner, run, stopped, release, count: () => count };
}
test("semantic cleanup failure retains execution authority and blocks shutdown/reentry", async () => {
  const f = runnerFixture(new Error("offline close unconfirmed")), pending = f.run();
  await f.stopped.promise; f.release.resolve(); const result = await pending;
  console.log("SEMANTIC_CLOSE_FAILURE", JSON.stringify({ exitCode: result.exitCode, active: !!f.runner.active }));
  assert.equal(result.exitCode, 1); assert.match(result.stderr, /close unconfirmed/);
  assert.equal(result.executionClosed, false);
  await assert.rejects(f.run(), /active|unconfirmed|settled/);
  await assert.rejects(f.runner.waitForExecutionSettlement(), /close|unconfirmed|settled/);
  assert.equal(f.count(), 1);
});
test("execution settlement waits for the existing run cleanup, not another dispatch", async () => {
  const f = runnerFixture(null), pending = f.run(); await f.stopped.promise;
  let done = false; const settled = f.runner.waitForExecutionSettlement().then(() => { done = true; });
  await tick(); assert.equal(done, false); f.release.resolve(); const result = await pending; await settled;
  assert.equal(result.executionClosed, true);
  assert.equal(f.runner.active, null); assert.equal(f.count(), 1);
});
