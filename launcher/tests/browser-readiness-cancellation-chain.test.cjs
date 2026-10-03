"use strict";
// Offline-only: source reads + in-memory VM/streams. No child_process, Electron or network imports.
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const assert = require("node:assert/strict"), crypto = require("node:crypto");
const { stripTypeScriptTypes } = require("node:module");
const { PassThrough } = require("node:stream");
const { EventEmitter } = require("node:events");
const readline = require("node:readline");
const startedAt = new Date().toISOString();
const root = path.resolve(__dirname, "../..");
const files = {
  host: "launcher/electron/browser-host.cjs",
  verifier: "launcher/electron/browser-helper-verifier.cjs",
  worker: "src/adapters/chatgpt-web/browser-worker.ts",
  main: "src/adapters/chatgpt-web/browser-helper-main.ts",
};
const sources = {}, provenance = [];
for (const [key, relative] of Object.entries(files)) {
  const bytes = fs.readFileSync(path.join(root, relative));
  sources[key] = bytes.toString("utf8");
  provenance.push({ file: relative, sha256: crypto.createHash("sha256").update(bytes).digest("hex") });
}
const results = [];
function between(source, start, end) {
  const i = source.indexOf(start), j = source.indexOf(end, i + start.length);
  assert(i >= 0 && j > i && source.indexOf(start, i + 1) < 0, "unique bounded extraction");
  return source.slice(i, j);
}
class Clock {
  now = 0; sequence = 0; timers = new Map();
  set = (fn, ms) => { const id = ++this.sequence; this.timers.set(id, { at: this.now + ms, fn }); return id; };
  clear = id => this.timers.delete(id);
  async flush() {
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await new Promise(resolve => setImmediate(resolve));
    for (let i = 0; i < 20; i++) await Promise.resolve();
  }
  async to(target) {
    assert(target >= this.now);
    for (;;) {
      await this.flush();
      const first = [...this.timers.entries()].filter(([, t]) => t.at <= target)
        .sort((a,b) => a[1].at-b[1].at || a[0]-b[0])[0];
      if (!first) break;
      this.now = first[1].at; this.timers.delete(first[0]); first[1].fn();
    }
    this.now = target; await this.flush();
  }
}
function fixture(options = {}) {
  const { composerAt = Infinity, modelAt = 0, pageAt = 0, disconnectAt = 0 } = options;
  const clock = new Clock(), events = [];
  const calls = { simulatedSpawns: 0, simulatedShutdowns: 0, simulatedExits: 0,
    realIoAttempts: 0, killAttempts: 0, workerVerifications: 0, browserCloses: 0 };
  const event = (name, extra = {}) => events.push({ at: clock.now, name, ...extra });
  const deniedCall = () => { calls.realIoAttempts++; throw Error("REAL_IO_FORBIDDEN"); };
  const denied = new Proxy({}, { get: () => deniedCall });
  class FakeDate extends Date { static now() { return clock.now; } }
  class ParentAbort extends AbortController {
    abort(reason) { event("parent_abort", { code: reason?.code ?? null }); super.abort(reason); }
  }
  class WorkerError extends Error { constructor(message, details) { super(message); Object.assign(this, details); } }
  const environment = { Date: FakeDate, Buffer, URL, Error, AggregateError, DOMException,
    Map, Promise, AbortController: ParentAbort, setTimeout: clock.set, clearTimeout: clock.clear,
    process: { env: { CODEX_WEB_GPT_DISABLE_PROCESS_TREE_TERMINATION: "1" } } };
  const cjs = (source, ports) => {
    const module = { exports: {} };
    vm.runInNewContext(source, { ...environment, module, exports: module.exports,
      require(name) { if (Object.hasOwn(ports, name)) return ports[name]; return deniedCall(); },
    }, { timeout: 1000 });
    return module.exports;
  };
  const workerMethods =
    between(sources.worker, "  verifyManualAuthReadiness(", "  private async runStage<") +
    between(sources.worker, "  private async activeComposer(", "  private async waitForSubmissionAccepted(") +
    between(sources.worker, "  private async verifyManualAuthReadinessExclusive(", "  private async attachFiles(");
  const workerCode = stripTypeScriptTypes("class ExtractedWorker {\n" + workerMethods + "\n}", { mode: "transform" });
  const workerModule = { exports: {} };
  vm.runInNewContext(workerCode + "\nmodule.exports=ExtractedWorker;", {
    ...environment, module: workerModule, ChatGptWebAdapterError: WorkerError,
    throwIfChatGptSecurityChallenge: async () => {},
    assertNoVisibleChatGptAccountEntry: async () => {},
    assertAuthenticatedChatGptWebPage: async () => {},
    chatGptSessionFailureAlert: () => ({ isVisible: async () => false }),
    CHATGPT_COMPOSER_SELECTOR: "composer", CHATGPT_REASONING_CONTROL_SELECTOR: "model",
  }, { timeout: 1000 });
  const worker = new workerModule.exports();
  const page = { url: () => "https://chatgpt.com/?temporary-chat=true",
    locator(selector) {
      if (selector === "composer") return { filter: () => ({
        count: async () => clock.now >= composerAt ? 1 : 0, first: () => ({ fixture: true }),
      }) };
      assert.equal(selector, "model");
      return { filter: () => ({ first: () => ({ isVisible: async () => clock.now >= modelAt }) }) };
    },
  };
  const until = at => clock.now >= at ? Promise.resolve() : new Promise(resolve => clock.set(resolve, at - clock.now));
  Object.assign(worker, {
    activeRuns: new Map(), verificationTail: Promise.resolve(),
    ensurePage: async () => {
      await until(pageAt);
      worker.page = page; worker.context = {};
      worker.browser = { close: async () => { calls.browserCloses++; event("browser_close_started"); await until(disconnectAt); event("browser_close_finished"); } };
      return page;
    },
  });
  let child, helperRegistry;
  const spawn = () => {
    calls.simulatedSpawns++; event("simulated_spawn");
    child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null,
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    child.kill = () => { calls.killAttempts++; throw Error("KILL_FORBIDDEN"); };
    const originalWrite = child.stdin.write.bind(child.stdin);
    child.stdin.write = (bytes, ...args) => {
      const message = JSON.parse(String(bytes));
      if (message.type === "shutdown") { calls.simulatedShutdowns++; event("shutdown_protocol_received"); }
      return originalWrite(bytes, ...args);
    };
    class HelperAbort extends AbortController {
      abort(reason) { event("helper_readiness_abort"); super.abort(reason); }
    }
    const helperProcess = new EventEmitter();
    helperProcess.env = environment.process.env;
    helperProcess.exit = code => {
      calls.simulatedExits++; event("simulated_exit", { code });
      child.exitCode = code; child.emit("exit", code, null);
      child.stdout.end(); child.stderr.end(); child.emit("close", code, null);
    };
    // Whole modified helper-main input/shutdown path, with import ports injected.
    // Output writer drain is cooperative synthetic; real OS pipe/drain remains out of scope.
    const mainCode = stripTypeScriptTypes(sources.main, { mode: "transform" }).replace(/^import .*;\s*$/gm, "");
    const helperContext = {
      ...environment, AbortController: HelperAbort, process: helperProcess,
      stdin: child.stdin, stdout: child.stdout, stderr: child.stderr,
      console: {}, createInterface: readline.createInterface,
      createProcessLineWriter: stream => ({
        write: line => { stream.write(line + "\n"); return true; },
        close: async () => {},
      }),
      ChatGptWebAdapterError: WorkerError,
      ChatGptBrowserWorker: { forProvider: () => {
        calls.workerVerifications++; event("helper_worker_selected"); return worker;
      } },
      closeChatGptBrowserWorkers: () => worker.close(),
      exposeRegistry: registry => { helperRegistry = registry; },
    };
    vm.runInNewContext(mainCode + "\nexposeRegistry(abortControllers);", helperContext, { timeout: 1000 });
    return child;
  };
  const verifier = cjs(sources.verifier, {
    "node:child_process": { spawn }, "node:crypto": { randomBytes: n => Buffer.alloc(n, 1) },
    "node:readline": readline,
  });
  const { BrowserHost } = cjs(sources.host, {
    "node:fs": denied, "node:path": path, "node:crypto": { randomBytes: n => Buffer.alloc(n, 2) },
    electron: denied, "./atomic-file.cjs": denied, "./browser-helper-verifier.cjs": verifier,
    "./process-tree.cjs": denied, "./cdp-input.cjs": denied, "./browser-state.cjs": denied,
  });
  const host = Object.create(BrowserHost.prototype);
  Object.assign(host, {
    manualAuthSafeMode: true, state: { authenticated: false, authState: "MANUAL_AUTH_IN_PROGRESS" },
    turnTabs: new Map(), manualOperation: null, manualOperationFailure: null,
    authReadinessAbortController: null, postAuthAttachCount: 0,
    helper: { executable: "MEMORY_ONLY", script: "MEMORY_ONLY" }, descriptorPath: "MEMORY_ONLY",
    view: { webContents: { getURL: page.url, getTitle: () => "fixture", isLoading: () => false } },
    logger: { info: name => event(name), warn: name => event(name) },
    setState(patch) { this.state = { ...this.state, ...patch }; return this.snapshot(); },
    snapshot() { return { ...this.state }; }, async markOwnedSurface() {},
    writeDescriptor() { return true; }, removeDescriptor() {},
    verifyManualAuthReadinessWithBrowserHelper: verifier.verifyManualAuthReadinessWithBrowserHelper,
  });
  const invoke = () => host.confirmManualAuthentication("memory-fixture")
    .then(value => ({ kind: "success", value }), error => ({ kind: "failure", error }));
  return { clock, events, calls, host, worker, invoke, child: () => child,
    registry: () => helperRegistry, event, verifier };
}
function safe(f) {
  assert.equal(f.calls.simulatedSpawns, 1);
  assert.equal(f.calls.simulatedShutdowns, 1);
  assert.equal(f.calls.realIoAttempts, 0); assert.equal(f.calls.killAttempts, 0);
  assert.equal(f.calls.workerVerifications, 1); assert.equal(f.clock.timers.size, 0);
}
async function cancellationCase(name, options) {
  const f = fixture(options); let result;
  void f.invoke().then(value => { result = value; f.event("parent_settled", { kind: value.kind }); });
  await f.clock.to(7999); assert.equal(result, undefined); assert.equal(f.registry().size, 1);
  await f.clock.to(8050);
  assert.equal(result.kind, "failure");
  assert.equal(result.error.code, "BROWSER_HELPER_READINESS_TIMEOUT");
  assert.equal(result.error.message, "ChatGPT manual-auth readiness timed out");
  assert.equal(f.child().exitCode, 0); assert.equal(f.registry().size, 0);
  assert.equal(f.host.manualOperationFailure, null); assert.equal(f.host.manualOperation, null);
  assert.equal(f.host.state.authenticated, false); safe(f);
  return { name, status: "PASS", code: result.error.code, calls: f.calls, events: f.events };
}
async function readyCase() {
  const f = fixture({ composerAt: 1000 }); let result;
  void f.invoke().then(value => { result = value; f.event("parent_settled", { kind: value.kind }); });
  await f.clock.to(1000);
  assert.equal(result.kind, "success"); assert.equal(result.value.authState, "AUTH_READY");
  assert.equal(f.host.manualOperation, null); assert.equal(f.registry().size, 0); safe(f);
  return { name: "early-ready-synthetic-control", status: "PASS", calls: f.calls, events: f.events };
}
async function unconfirmedCase(name, options) {
  const f = fixture(options); let result;
  void f.invoke().then(value => { result = value; f.event("parent_settled", { kind: value.kind }); });
  await f.clock.to(8500); assert.equal(result.kind, "failure");
  const error = result.error;
  assert.equal(error.code, "BROWSER_HELPER_CLEANUP_UNCONFIRMED");
  assert.equal(error.errors[0].code, "BROWSER_HELPER_READINESS_TIMEOUT");
  assert.equal(error.errors[1].code, "process_tree_termination_policy_denied");
  assert.equal(error.helperProcess, f.child()); assert.equal(f.child().exitCode, null);
  assert.equal(f.host.manualOperationFailure, error);
  assert.equal((await f.invoke()).error, error);
  await f.clock.to(10000);
  assert.equal(f.child().exitCode, 0); assert.equal((await f.invoke()).error, error);
  assert.equal(f.host.manualOperationFailure, error); assert(f.host.manualOperation);
  assert.equal(f.host.state.authenticated, false); assert.equal(f.registry().size, 0); safe(f);
  return { name, status: "PASS_UNKNOWN_RETAINED", code: error.code, calls: f.calls, events: f.events };
}
(async () => {
  try {
    assert.equal(process.version, "v24.19.0");
    // Parse the entire two TS copies without resolving/importing their dependencies.
    stripTypeScriptTypes(sources.worker, { mode: "transform" }); stripTypeScriptTypes(sources.main, { mode: "transform" });
    for (const [name, run] of [
      ["missing-composer-cancels", () => cancellationCase("missing-composer-cancels", {})],
      ["missing-model-cancels", () => cancellationCase("missing-model-cancels", { composerAt: 0, modelAt: Infinity })],
      ["deadline-visibility-race-no-success", () => cancellationCase("deadline-visibility-race-no-success", { composerAt: 8000 })],
      ["early-ready", readyCase],
      ["pending-acquisition-remains-unknown", () => unconfirmedCase("pending-acquisition-remains-unknown", { pageAt: 10000 })],
      ["pending-disconnect-remains-unknown", () => unconfirmedCase("pending-disconnect-remains-unknown", { disconnectAt: 10000 })],
    ]) {
      try { results.push(await run()); }
      catch (error) { results.push({ name, status: "FAIL", error: error.message }); throw error; }
    }
    console.log("RESULT_JSON=" + JSON.stringify({ status: "PASS_OFFLINE_FIX_VALIDATION", startedAt,
      finishedAt: new Date().toISOString(), node: process.version, cases: results, provenance,
      realHelperStarts: 0, realBrowserStarts: 0, realNetworkRequests: 0, productRuntimeWrites: 0,
      limitations: ["Synthetic authentication/model/UI dependencies; not real login or model evidence.",
        "No real CDP acquisition/disconnect or OS process/pipe-drain tested.",
        "Uninterruptible acquisition/request/disconnect may still be UNKNOWN; retained, not hidden.",
        "Live account-load root cause remains UNKNOWN; no existing runtime state changed."] }));
  } catch (error) {
    console.log("RESULT_JSON=" + JSON.stringify({ status: "FAIL_OFFLINE_FIX_VALIDATION", startedAt,
      finishedAt: new Date().toISOString(), error: { message: error.message, stack: error.stack }, cases: results, provenance }));
    process.exitCode = 1;
  }
})();
