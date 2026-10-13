"use strict";
// Real candidate HTTP handler -> runner -> stdio transport, with explicit offline
// process/health/storage ports. This is not a live catalog or native lifecycle proof.
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const ts = require("../node_modules/typescript/lib/typescript.js");
const root = path.resolve(__dirname, "../src/workbench");
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const forbidden = () => { throw new Error("Unexpected offline side effect"); };
async function fixture(mode = "ready", options = {}) {
  const events = [], lifecycle = [], logs = [], timeoutDelays = [], exit = deferred(), releaseCatalog = deferred(), releaseHealth = deferred();
  let healthCalls = 0;
  let output, errors, handler, catalog = false, runner;
  const child = {
    stdout: new ReadableStream({ start(c) { output = c; } }),
    stderr: new ReadableStream({ start(c) { errors = c; } }),
    exited: exit.promise,
    kill: forbidden,
    stdin: {
      write(line) {
        const message = JSON.parse(line); events.push(message.method);
        const reply = value => output.enqueue(new TextEncoder().encode(JSON.stringify(value) + "\n"));
        if (message.method === "initialize") reply({ id: message.id, result: { userAgent: "offline/0.146.1" } });
        else if (message.method === "account/read") {
          assert.deepEqual(message.params, { refreshToken: false });
          reply({ id: message.id, result: options.accountResponse ?? {
            account: { type: "chatgpt" }, requiresOpenaiAuth: true,
          } });
        }
        else if (message.method === "model/list") {
          const respond = () => {
            if (mode === "reverse-rpc") reply({ id: 99, method: "item/commandExecution/requestApproval", params: {} });
            else if (mode === "rpc-error" || mode === "rpc-close-error") reply({ id: message.id, error: { code: -32000, message: "offline credential unavailable" } });
            else {
              catalog = mode !== "health-stays-cold";
              reply({ id: message.id, result: { data: [{ id: "offline-metadata-only" }], nextCursor: null } });
            }
          };
          if (mode === "concurrent") void releaseCatalog.promise.then(respond); else respond();
        } else assert.equal(message.method, "initialized", "metadata must not start a thread/turn/tool");
      },
      flush: async () => {},
      end() {
        events.push("stdin.end");
        if (mode === "close-unknown" || mode === "rpc-close-error") throw new Error(options.closeError ?? "offline input-close failure");
        if (mode !== "drain-pending") {
          output.close();
          if (options.stderrReadError) errors.error(options.stderrReadError);
          else errors.close();
        }
        exit.resolve(options.exitCode ?? 0); events.push("process.exit");
      }
    }
  };
  class Empty {}
  class WorkbenchError extends Error { constructor(message, status, code) { super(message); this.status = status; this.code = code; } }
  const manager = { installAttachmentService() {}, activeTurnCount: () => 0, activeConversationId: () => null,
    async submitTurn() { events.push("submitTurn"); return { runId: "offline", userMessage: { content: "offline", metadata: {} } }; } };
  const database = { recoveryDependency: false, getMeta: () => null, counts: () => ({ conversations: 0, messages: 0 }),
    close() { lifecycle.push("database.close"); } };
  const ports = {
    "node:crypto": require("node:crypto"), "node:path": require("node:path"), "node:os": { homedir: () => "C:/offline" },
    "node:fs": { existsSync: () => true, readFileSync: () => "__WORKBENCH_CSRF__" },
    "./database": { WorkbenchDatabase: Empty, MaintenanceProgressTransitionError: class extends Error {} },
    "./importer": { importCodexHistory: forbidden },
    "./codex-runner": { ProcessCodexRunner: Empty, resolveCodexExecutable: () => "offline-not-launched",
      PINNED_CODEX_SHA256: "offline", SUPPORTED_CODEX_VERSION: "0.146.1", isolatedCodexChildEnvironment: () => ({}),
      artifactAwarePrompt: forbidden, withWindowsFileEncodingContext: forbidden },
    "./logging": { redactWorkbenchText: options.redact ?? (text => text), WorkbenchLogger: Empty },
    "./manager": { ConversationManager: Empty, WorkbenchError, WORKBENCH_LIMITS: {} },
    "./paths": { isolatedCodexHome: () => "C:/offline", WORKBENCH_HOST: "127.0.0.1", WORKBENCH_PORT: 17842, workbenchDataDir: () => "C:/offline" },
    "./types": { MAINTENANCE_RUN_STATUSES: [] }, "../version": { VERSION: "offline" },
    "../chatgpt-web-models": { CHATGPT_WEB_MODEL_ROUTES: [], codexModelIdForChatGptWebRoute: forbidden,
      isChatGptWebCodexModelAlias: forbidden, isChatGptWebModelSlug: forbidden },
    "./artifacts": { ArtifactService: Empty },
    "./mission/journal": { MissionJournalFlusher: class { flush() { return {}; } } },
    "./mission/recovery": { MissionRecoveryCoordinator: class { scan() { return { plans: [], skippedLiveLeases: [], journal: {} }; } activeRecoveryCount() { return 0; } } },
    "./runtime/codex-runtime-port": { createAppServerPrimaryRuntimePort(r) { runner = r; return { capabilities: () => ({}) }; }, createExecPrimaryRuntimePort: forbidden },
    "./runtime/durable-work-turn": { DurableWorkTurnCoordinator: class { recoverOnStartup() { return { hardBlocked: [] }; } } },
    "./mission/repository": { MissionRepository: class { recoveryHealth() { return {}; } } },
    "./mission/post-tool-recovery": { installPostToolRecoveryCoordinator() {}, phase3RuntimeInstanceId: "offline", PostToolRecoveryCoordinator: Empty },
    "./cwd": { existingAbsoluteDirectory: () => "C:/offline", resolveNewConversationCwd: () => ({ cwd: "C:/offline" }) },
    "./known-folders": { resolveWindowsKnownFolderAsync: async () => ({ name: "Desktop" }) },
    "./autonomous/controller": { AutonomousModeController: Empty, autonomousEngineerModeEnabled: () => false },
    "./attachments": { AttachmentError: class extends Error {}, AttachmentService: Empty, MAX_ATTACHMENT_BYTES: 1 },
    "./mission/approval": { ApprovalLifecycleError: class extends Error {}, ApprovalLifecycleService: class { health() { return {}; } }, AppServerApprovalBridge: Empty },
    "./app-server-shadow": { AppServerShadowHandshake: Empty }
  };
  const context = vm.createContext({ Error, AggregateError, Date, Buffer, AbortController, Request, Response, Headers, URL,
    TextDecoder, setTimeout(callback, delay, ...args) {
      timeoutDelays.push(delay);
      // Offline deadline test only; never changes native/product timers.
      const actual = options.closeTimerScaleMs !== undefined && (delay === 2_000 || delay === 30_000)
        ? options.closeTimerScaleMs : delay;
      return setTimeout(callback, actual, ...args);
    }, clearTimeout, setInterval: () => ({ unref() {} }), clearInterval() {},
    process: { env: {}, pid: 1 }, Bun: {
      spawn(args) { options.onSpawn?.(args); events.push("spawn"); return child; },
      serve(config) { handler = config.fetch; return { port: 17842, stop: async () => {
        lifecycle.push("server.stop"); if (options.stopError) throw options.stopError;
      } }; }
    } });
  const cache = new Map();
  async function load(name) {
    if (cache.has(name)) return cache.get(name);
    const file = path.join(root, name + ".ts");
    const compiled = ts.transpileModule(fs.readFileSync(file, "utf8"), { fileName: file, reportDiagnostics: true,
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } });
    assert.equal(compiled.diagnostics.filter(d => d.category === ts.DiagnosticCategory.Error).length, 0);
    const module = new vm.SourceTextModule(compiled.outputText, { context, identifier: file }); cache.set(name, module);
    await module.link(async specifier => {
      if (["./app-server-execution", "./app-server-stdio"].includes(specifier)) return load(specifier.slice(2));
      assert(Object.hasOwn(ports, specifier), "Unexpected import " + specifier);
      const values = ports[specifier];
      return new vm.SyntheticModule(Object.keys(values), function () { for (const [k, v] of Object.entries(values)) this.setExport(k, v); }, { context });
    });
    return module;
  }
  const server = await load("server"); await server.evaluate();
  cache.get("app-server-execution").namespace.ProcessAppServerCodexRunner.prototype.verifyVersion = async function () {
    this.cliVersion = "0.146.1"; return "0.146.1"; // Offline version port, not executable proof.
  };
  const handle = server.namespace.launchWorkbench({ database, manager, dataDir: "C:/offline", assetDir: "C:/offline",
    browserProvider: options.browserProvider,
    logger: { write(level, name, fields) { lifecycle.push(name); logs.push({ level, name, fields }); } }, turnAdmissionCheck: async () => {
      if (++healthCalls === options.holdHealthAt) { lifecycle.push("health.wait"); await releaseHealth.promise; }
      events.push("health:" + catalog);
      if (mode === "browser-unready") return { ready: false, code: "chatgpt_browser_not_ready" };
      return catalog ? { ready: true } : { ready: false, code: "codex_model_catalog_not_ready", message: "offline cold catalog" };
    } });
  const origin = "http://127.0.0.1:17842";
  const index = await handler(new Request(origin, { headers: { host: "127.0.0.1:17842" } }));
  const csrf = await index.text(), cookie = index.headers.get("set-cookie").split(";")[0];
  const submit = () => handler(new Request(origin + "/api/conversations/12345678-1234-1234-1234-123456789abc/turns", {
    method: "POST", headers: { host: "127.0.0.1:17842", origin, cookie, "x-workbench-csrf": csrf }, body: JSON.stringify({ prompt: "offline" }) }));
  return { events, lifecycle, logs, timeoutDelays, submit, handle, runner, releaseCatalog, releaseHealth, exit,
    finishDrain() { output.close(); errors.close(); } };
}

module.exports = { fixture };
if (require.main === module) {
test("normal Workbench submission initializes cold metadata before existing admission and submit", async () => {
  const f = await fixture();
  try {
    const response = await f.submit();
    console.log("CATALOG_NORMAL_CHAIN", JSON.stringify({ status: response.status, events: f.events, nativeProcesses: 0, modelCalls: 0 }));
    assert.equal(response.status, 202);
    assert.deepEqual(f.events, ["health:false", "spawn", "initialize", "initialized", "account/read", "model/list", "stdin.end", "process.exit", "health:true", "submitTurn"]);
  } finally { await f.handle.stop(); }
});

if (process.env.CATALOG_TEST_PHASE !== "before") {
  for (const mode of ["health-stays-cold", "rpc-error", "reverse-rpc", "close-unknown"]) {
    test("catalog preflight fails closed and never replays: " + mode, async () => {
      const f = await fixture(mode);
      try {
        const a = await f.submit(), b = await f.submit();
        assert.equal(a.status, 409); assert.equal(b.status, 409);
        assert.equal(f.events.filter(x => x === "model/list").length, 1);
        assert.equal(f.events.includes("submitTurn"), false);
        if (mode === "close-unknown") {
          await assert.rejects(f.runner.runTurn({}, () => {}, new AbortController().signal), /catalog|active|initializ/i);
          f.exit.resolve(0); // Late process exit must not clear an UNKNOWN quarantine.
          await Promise.resolve();
          await assert.rejects(f.runner.runTurn({}, () => {}, new AbortController().signal), /catalog|active|initializ/i);
        }
      } finally {
        if (mode === "close-unknown") await assert.rejects(f.handle.stop(), /unconfirmed/);
        else await f.handle.stop();
      }
    });
  }
  test("concurrent admission shares one metadata operation and excludes semantic startup", async () => {
    const f = await fixture("concurrent");
    try {
      const a = f.submit(), b = f.submit();
      for (let i = 0; i < 30 && !f.events.includes("model/list"); i++) await new Promise(setImmediate);
      assert.equal(f.events.filter(x => x === "spawn").length, 1);
      await assert.rejects(f.runner.runTurn({}, () => {}, new AbortController().signal), /catalog|active|initializ/i);
      f.releaseCatalog.resolve();
      assert.equal((await a).status, 202); assert.equal((await b).status, 202);
      assert.equal(f.events.filter(x => x === "model/list").length, 1);
    } finally { await f.handle.stop(); }
  });
  test("browser admission failure does not start catalog initialization", async () => {
    const f = await fixture("browser-unready");
    try {
      assert.equal((await f.submit()).status, 409);
      assert.deepEqual(f.events, ["health:false"]);
    } finally { await f.handle.stop(); }
  });
  test("exit without pipe drain does not release catalog ownership or admit a new turn", async () => {
    const f = await fixture("drain-pending");
    try {
      const first = f.submit();
      for (let i = 0; i < 30 && !f.events.includes("process.exit"); i++) await new Promise(setImmediate);
      assert(f.events.includes("process.exit"));
      assert.equal((await f.submit()).status, 409);
      assert.equal(f.events.includes("submitTurn"), false);
      f.finishDrain(); assert.equal((await first).status, 202);
    } finally { await f.handle.stop(); }
  });
  test("shutdown during metadata initialization never submits the pending user request", async () => {
    const f = await fixture("concurrent"), first = f.submit();
    for (let i = 0; i < 30 && !f.events.includes("model/list"); i++) await new Promise(setImmediate);
    const stopping = f.handle.stop(); f.releaseCatalog.resolve(); await stopping;
    assert.equal((await first).status, 409);
    assert.equal(f.events.includes("submitTurn"), false);
  });
}
}
