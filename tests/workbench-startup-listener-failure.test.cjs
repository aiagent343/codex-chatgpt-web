"use strict";
// Original Workbench module; all process, network, filesystem, database and timer
// side effects are memory ports. These are not real process-exit/admission tests.
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const ts = require("../node_modules/typescript/lib/typescript.js");
const file = path.resolve(__dirname, "../src/workbench/server.ts");
async function fixture({ bindFailure = true, closeFailure = false, injectedDatabase = false,
  startupFailure, listenerCloseWait, listenerCloseFailure = false, versionWait } = {}) {
  const events = [], timers = new Set();
  const bindError = new Error("synthetic workbench port occupied");
  const closeError = new Error("synthetic database close unconfirmed");
  const startupError = new Error("synthetic synchronous startup " + startupFailure);
  const listenerCloseError = new Error("synthetic listener close unconfirmed");
  let handler;
  let versionChecks = 0, prewarms = 0, closes = 0, listenerStops = 0, coordinator;
  class Empty {}
  class WorkbenchError extends Error {}
  const forbidden = () => { throw new Error("Unexpected offline side effect"); };
  const database = { recoveryDependency: false, getMeta: () => null,
    counts: () => { if (startupFailure === "health") throw startupError; return { conversations: 0, messages: 0 }; },
    close() { closes++; events.push("database.close"); if (closeFailure) throw closeError; } };
  const manager = { installAttachmentService() {}, activeTurnCount: () => 0, activeConversationId: () => null };
  class Runner {
    installApprovalBridge() {}
    async verifyVersion() { versionChecks++; events.push("version.check"); await versionWait; return "0.146.1"; }
    async waitForCatalogInitializationSettlement() {}
    async waitForExecutionSettlement() {} // This fixture never starts a semantic execution.
  }
  const ports = {
    "node:crypto": require("node:crypto"), "node:path": path, "node:os": { homedir: () => "X:/IN_MEMORY" },
    "node:fs": { existsSync: () => true, readFileSync: forbidden },
    "./database": { WorkbenchDatabase: class { constructor() { return database; } },
      MaintenanceProgressTransitionError: class extends Error {} },
    "./importer": { importCodexHistory: forbidden }, "./codex-runner": { ProcessCodexRunner: Empty },
    "./app-server-execution": { ProcessAppServerCodexRunner: Runner, AppServerCatalogAuthenticationError: class extends Error {} },
    "./logging": { redactWorkbenchText: text => text, WorkbenchLogger: Empty },
    "./manager": { ConversationManager: Empty, WorkbenchError, WORKBENCH_LIMITS: {} },
    "./paths": { isolatedCodexHome: () => "X:/IN_MEMORY", WORKBENCH_HOST: "127.0.0.1",
      WORKBENCH_PORT: 19998, workbenchDataDir: () => "X:/IN_MEMORY" },
    "./types": { MAINTENANCE_RUN_STATUSES: [] }, "../version": { VERSION: "offline" },
    "../chatgpt-web-models": { CHATGPT_WEB_MODEL_ROUTES: [] },
    "./artifacts": { ArtifactService: Empty },
    "./mission/journal": { MissionJournalFlusher: class { flush() { return {}; } } },
    "./mission/recovery": { MissionRecoveryCoordinator: class {
      scan() { return { plans: [], skippedLiveLeases: [], journal: {} }; } activeRecoveryCount() { return 0; } } },
    "./runtime/codex-runtime-port": { createAppServerPrimaryRuntimePort: () => ({ capabilities: () => ({}) }),
      createExecPrimaryRuntimePort: forbidden },
    "./runtime/durable-work-turn": { DurableWorkTurnCoordinator: class {
      recoverOnStartup() { return { hardBlocked: [] }; } } },
    "./mission/repository": { MissionRepository: class { recoveryHealth() { return {}; } } },
    "./mission/post-tool-recovery": { installPostToolRecoveryCoordinator(value) {
      coordinator = value; events.push(value ? "coordinator.install" : "coordinator.clear"); },
      phase3RuntimeInstanceId: "offline", PostToolRecoveryCoordinator: Empty },
    "./cwd": { existingAbsoluteDirectory: () => "X:/IN_MEMORY",
      resolveNewConversationCwd: () => ({ cwd: "X:/IN_MEMORY" }) },
    "./known-folders": { async resolveWindowsKnownFolderAsync() {
      prewarms++; events.push("prewarm"); return { name: "Desktop" }; } },
    "./autonomous/controller": { AutonomousModeController: Empty, autonomousEngineerModeEnabled: () => false },
    "./attachments": { AttachmentError: class extends Error {}, AttachmentService: Empty, MAX_ATTACHMENT_BYTES: 1 },
    "./mission/approval": { ApprovalLifecycleError: class extends Error {},
      ApprovalLifecycleService: class { health() { return {}; } }, AppServerApprovalBridge: Empty },
  };
  const context = vm.createContext({ Error, AggregateError, Date, Buffer, Request, Response, Headers, URL,
    process: { env: {}, pid: 1 },
    setInterval(callback, delay) { const timer = { callback, delay, unref() {} }; timers.add(timer); return timer; },
    clearInterval(timer) { timers.delete(timer); }, setTimeout: forbidden, clearTimeout: forbidden,
    Bun: { spawn: forbidden, sleep: forbidden, serve(config) {
      handler = config.fetch;
      events.push("listener.bind");
      if (bindFailure) throw bindError;
      return { port: 19998, async stop() {
        listenerStops++; events.push("listener.stop"); await listenerCloseWait;
        if (listenerCloseFailure) throw listenerCloseError;
      } };
    } },
  });
  const compiled = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    fileName: file, reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } });
  assert.equal(compiled.diagnostics.filter(d => d.category === ts.DiagnosticCategory.Error).length, 0);
  const module = new vm.SourceTextModule(compiled.outputText, { context, identifier: file });
  await module.link(spec => {
    assert.ok(Object.hasOwn(ports, spec), "Unexpected dependency " + spec);
    const values = ports[spec];
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    }, { context });
  });
  await module.evaluate();
  let handle, failure;
  try { handle = module.namespace.launchWorkbench({ manager, ...(injectedDatabase ? { database } : {}),
    dataDir: "X:/IN_MEMORY", assetDir: "X:/IN_MEMORY", logger: { write(_level, name) {
      if (startupFailure === "log" && name === "workbench.started") throw startupError;
    } } }); }
  catch (error) { failure = error; }
  for (let i = 0; i < 5; i++) await Promise.resolve();
  return { handle, failure, bindError, closeError, startupError, listenerCloseError, events,
    request: () => handler(new Request("http://127.0.0.1:19998/", { headers: { host: "127.0.0.1:19998" } })),
    cleanupErrorClass: module.namespace.WorkbenchStartupCleanupError,
    summary: () => ({ versionChecks, prewarms, closes, listenerStops, activeTimers: timers.size,
      coordinatorInstalled: Boolean(coordinator) }) };
}
module.exports = { fixture };
if (require.main === module) {
test("ordinary listener failure closes only its owned database before background activity begins", async () => {
  const f = await fixture();
  console.log("ORDINARY_BIND_FAILURE", JSON.stringify(f.summary()));
  assert.equal(f.failure, f.bindError);
  assert.deepEqual(f.summary(), { versionChecks: 0, prewarms: 0, closes: 1, listenerStops: 0,
    activeTimers: 0, coordinatorInstalled: false });
});
test("database close failure preserves both startup failure and cleanup failure", async () => {
  const f = await fixture({ closeFailure: true });
  assert.ok(f.failure instanceof AggregateError);
  assert.deepEqual(Array.from(f.failure.errors), [f.bindError, f.closeError]);
  assert.equal(f.failure.cause, f.bindError);
  assert.equal(f.summary().closes, 1);
  assert.equal(f.summary().versionChecks, 0);
});
test("failed startup does not close a database supplied by its caller", async () => {
  const f = await fixture({ injectedDatabase: true });
  assert.equal(f.failure, f.bindError);
  assert.equal(f.summary().closes, 0);
  assert.equal(f.summary().activeTimers, 0);
  assert.equal(f.summary().versionChecks, 0);
});
test("successful ordinary startup retains background initialization and normal shutdown", async () => {
  const f = await fixture({ bindFailure: false });
  assert.equal(f.failure, undefined);
  assert.ok(f.events.indexOf("listener.bind") < f.events.indexOf("version.check"));
  assert.ok(f.events.indexOf("listener.bind") < f.events.indexOf("prewarm"));
  assert.equal(f.summary().activeTimers, 3);
  assert.equal(f.summary().coordinatorInstalled, true);
  await f.handle.stop();
  assert.deepEqual(f.summary(), { versionChecks: 1, prewarms: 1, closes: 1, listenerStops: 1,
    activeTimers: 0, coordinatorInstalled: false });
});
}

if (require.main === module) {
for (const stage of ["health", "log"]) test("post-listener " + stage + " failure retains one cleanup and fences requests", async () => {
  const f = await fixture({ bindFailure: false, startupFailure: stage });
  console.log("POST_LISTENER_FAILURE", JSON.stringify({ stage, summary: f.summary() }));
  assert.ok(f.failure instanceof f.cleanupErrorClass);
  assert.equal(f.failure.cause, f.startupError);
  assert.ok(f.failure.cleanup && typeof f.failure.cleanup.then === "function");
  await f.failure.cleanup;
  assert.deepEqual(f.summary(), { versionChecks: 0, prewarms: 0, closes: 1, listenerStops: 1,
    activeTimers: 0, coordinatorInstalled: false });
  assert.equal((await f.request()).status, 503);
});
test("post-listener startup failure keeps caller database ownership", async () => {
  const f = await fixture({ bindFailure: false, injectedDatabase: true, startupFailure: "log" });
  assert.ok(f.failure instanceof f.cleanupErrorClass);
  await f.failure.cleanup;
  assert.equal(f.summary().listenerStops, 1);
  assert.equal(f.summary().closes, 0);
});
test("normal stop also waits for its startup version work", async () => {
  let release; const versionWait = new Promise(r => { release = r; });
  const f = await fixture({ bindFailure: false, versionWait });
  let completed = false; const stop = f.handle.stop().then(() => { completed = true; });
  try { await new Promise(setImmediate); assert.equal(completed, false); assert.equal(f.summary().closes, 0); }
  finally { release(); await stop; }
  assert.equal(f.summary().closes, 1);
});
}
