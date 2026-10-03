"use strict";
// Actual CLI main and Provider module; preparation, Workbench failure and all OS
// boundaries are in-memory ports. No real service, process, browser or task runs.
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const ts = require("../node_modules/typescript/lib/typescript.js");
const { fixture, settle } = require("./provider-shutdown-handoff.test.cjs");
const { fixture: workbenchFixture } = require("./workbench-startup-listener-failure.test.cjs");
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const forbidden = () => { throw new Error("Unexpected offline side effect"); };
async function cliFailure(options = {}) {
  const startupError = options.workbenchFailure ?? new Error("offline Workbench bind failure"), providerOptions = { ...options };
  const f = await fixture(providerOptions);
  const file = path.resolve(__dirname, "../src/cli.ts"), source = fs.readFileSync(file, "utf8");
  const helpers = source.slice(source.indexOf("function takeOption("), source.indexOf("async function confirm("))
    + source.slice(source.indexOf("function assertNoArgs("), source.indexOf("async function setupCommand("));
  const main = source.slice(source.indexOf("async function main():"), source.indexOf("\nmain().catch"));
  assert.ok(main.includes("prepareRuntimeStartup(startupMode)"));
  const compiled = ts.transpileModule(helpers + main, { fileName: file, reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } });
  assert.equal(compiled.diagnostics.filter(d => d.category === ts.DiagnosticCategory.Error).length, 0);
  const context = vm.createContext({ Error, AggregateError,
    WorkbenchStartupCleanupError: options.workbenchCleanupErrorClass ?? class extends AggregateError {},
    process: { argv: ["bun", "cli.ts", "serve"], env: {}, cwd: forbidden }, stdout: { write: forbidden },
    takeRuntimeStartupMode: () => options.startupMode ?? "normal", takeRecoveryDatabaseCheckpoint: () => undefined,
    takeRecoveryStorageCheckpoint: () => undefined, takeRecoveryOwnerPreparation: () => undefined,
    applySystemProxyEnvironment() {},
    prepareRuntimeStartup: () => ({ config: { mode: options.mode ?? "browser-only" }, reconciled: { changed: false } }),
    prepareWorkbenchBrowserProvider: () => options.prepareBrowserProvider?.(),
    startServer(_config, dependencies) { options.onProvider?.(dependencies); providerOptions.onShutdown = dependencies.onShutdown; return f.server; },
    launchWorkbench(dependencies) { options.onWorkbench?.(dependencies); throw startupError; }, launchPreparedWorkbench: forbidden,
  });
  const operation = vm.runInContext(compiled.outputText + "\nmain()", context);
  let completed = false;
  const outcome = operation.then(() => { completed = true; return {}; }, error => { completed = true; return { error }; });
  return { f, startupError, outcome, completed: () => completed };
}

test("normal CLI shares one prepared Browser configuration with Provider and Workbench", async () => {
  const prepared = {}, events = [];
  const c = await cliFailure({ prepareBrowserProvider() { events.push("prepare"); return prepared; },
    onProvider(o) { events.push("provider"); assert.equal(o.browserProvider, prepared); },
    onWorkbench(o) { events.push("workbench"); assert.equal(o.browserProvider, prepared); } });
  assert.equal((await c.outcome).error, c.startupError);
  assert.deepEqual(events, ["prepare", "provider", "workbench"]);
});

test("passive recovery and full mode do not prepare or inject a local Browser catalog", async () => {
  for (const option of [{ startupMode: "recovery-dependency" }, { mode: "full" }]) {
    const c = await cliFailure({ ...option, prepareBrowserProvider: forbidden,
      onProvider: o => assert.equal(o.browserProvider, undefined),
      onWorkbench: o => assert.equal(o.browserProvider, undefined) });
    assert.equal((await c.outcome).error, c.startupError);
  }
});

test("CLI startup failure awaits Provider resource cleanup before stopping its listener", async () => {
  const c = await cliFailure(), { error } = await c.outcome;
  console.log("CLI_STARTUP_CLEANUP", JSON.stringify({ events: c.f.events, stopped: c.f.stops() }));
  assert.equal(error, c.startupError);
  assert.deepEqual(c.f.events, ["session.clear", "relay.clear", "state.flush", "browser.close", "broker.close", "workbench.stop", "listener.stop"]);
  assert.equal((await c.f.health()).shutdown_state, "stopped");
});

test("CLI startup failure remains pending until Provider browser cleanup settles", async () => {
  const close = deferred(), c = await cliFailure({ browserCloseWait: close.promise });
  try {
    await settle();
    assert.equal(c.completed(), false);
    assert.equal(c.f.stops(), 0);
    assert.equal((await c.f.health()).accepting_turns, false);
    assert.equal((await c.f.request("/admin/resume")).status, 409);
  } finally { close.resolve(); await c.outcome; }
  assert.equal(c.f.stops(), 1);
});

test("CLI preserves startup and cleanup errors without closing the last Provider listener", async () => {
  const closeError = new Error("offline browser cleanup unconfirmed"), c = await cliFailure({ browserError: closeError });
  const { error } = await c.outcome;
  assert.ok(error instanceof AggregateError);
  assert.equal(error.cause, c.startupError);
  assert.equal(error.errors[0], c.startupError);
  assert.ok(error.errors[1] instanceof AggregateError);
  assert.deepEqual(Array.from(error.errors[1].errors), [closeError]);
  assert.equal(c.f.stops(), 0);
  assert.equal((await c.f.health()).shutdown_state, "failed");
  c.f.signals.SIGTERM(); await settle();
  assert.equal(c.f.callbacks(), 1);
  assert.equal(c.f.stops(), 0);
});

test("unconfirmed Workbench startup cleanup is handed to Provider without false terminal close", async () => {
  const wb = await workbenchFixture({ closeFailure: true });
  assert.equal(wb.summary().closes, 1);
  const c = await cliFailure({ workbenchFailure: wb.failure, workbenchCleanupErrorClass: wb.cleanupErrorClass });
  const { error } = await c.outcome;
  console.log("WORKBENCH_STARTUP_UNKNOWN", JSON.stringify({ events: c.f.events, stops: c.f.stops() }));
  assert.equal(c.f.stops(), 0);
  assert.equal(error.cause, wb.failure);
  assert.equal(error.errors[0], wb.failure);
  assert.equal(error.errors[1].errors[0], wb.failure);
  assert.equal((await c.f.health()).shutdown_state, "failed");
  assert.equal((await c.f.request("/admin/resume")).status, 409);
  c.f.signals.SIGTERM(); await settle();
  assert.equal(c.f.callbacks(), 1);
  assert.equal(c.f.stops(), 0);
  assert.equal(wb.summary().closes, 1);
});

test("post-listener Workbench cleanup keeps CLI and Provider pending until settlement", async () => {
  const gate = deferred(), wb = await workbenchFixture({ bindFailure: false, startupFailure: "log", listenerCloseWait: gate.promise });
  const c = await cliFailure({ workbenchFailure: wb.failure, workbenchCleanupErrorClass: wb.cleanupErrorClass });
  try {
    await settle();
    assert.equal(c.completed(), false);
    assert.equal(c.f.stops(), 0);
    assert.equal(wb.summary().closes, 0);
    assert.equal((await c.f.request("/admin/resume")).status, 409);
    assert.equal((await wb.request()).status, 503);
  } finally { gate.resolve(); await c.outcome; }
  assert.equal(wb.summary().closes, 1);
  assert.equal(wb.summary().listenerStops, 1);
  assert.equal(c.f.stops(), 1);
  assert.equal((await c.outcome).error, wb.failure);
});

test("post-listener Workbench cleanup rejection remains UNKNOWN in CLI and Provider", async () => {
  const wb = await workbenchFixture({ bindFailure: false, startupFailure: "health", listenerCloseFailure: true });
  const c = await cliFailure({ workbenchFailure: wb.failure, workbenchCleanupErrorClass: wb.cleanupErrorClass });
  const { error } = await c.outcome;
  assert.equal(c.f.stops(), 0);
  assert.equal(wb.summary().closes, 0);
  assert.equal(error.cause, wb.failure);
  assert.equal(error.errors[1].errors[0], wb.listenerCloseError);
  assert.equal((await wb.request()).status, 503);
  c.f.signals.SIGTERM(); await settle();
  assert.equal(c.f.stops(), 0);
  assert.equal(wb.summary().listenerStops, 1);
});
