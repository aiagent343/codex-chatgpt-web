"use strict";
// Complete original Provider module; OS listener, signals and dependencies are ports.
// No actual socket, browser, subprocess, metadata connection or native lifecycle test.
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const ts = require("../node_modules/typescript/lib/typescript.js");
const { fixture: workbenchFixture } = require("./workbench-model-catalog-initialization.test.cjs");
const tick = () => new Promise(setImmediate);
async function settle() { for (let i = 0; i < 8; i++) await tick(); }
async function fixture(options = {}) {
  const events = [], logs = [], signals = {}, timers = [];
  let handler, callbackCount = 0, listenerStops = 0;
  const processPort = { env: {}, platform: "win32", pid: 1, exitCode: 0,
    once(name, callback) { signals[name] = callback; } };
  const overrides = {
    "node:crypto": require("node:crypto"),
    "./adapters/chatgpt-web": { chatGptNativeRelayRuns: {
      activeCount: () => 0, cachedCount: () => 0, clear() { events.push("relay.clear"); return 0; } } },
    "./adapters/chatgpt-web/turn-execution": { chatGptTurnSessions: {
      activeCount: () => 0, clear() { events.push("session.clear"); return 0; } } },
    "./adapters/chatgpt-web/browser-worker": { closeChatGptBrowserWorkers() {
      events.push("browser.close"); if (options.browserError) throw options.browserError;
      return options.browserCloseWait;
    } },
    "./adapters/chatgpt-web/turn-broker": { closeTurnBrokers() { events.push("broker.close"); } },
    "./responses/state": { flushResponseState() {
      events.push("state.flush"); if (options.flushError) throw options.flushError;
      if (options.reenter && events.filter(x => x === "state.flush").length === 1) signals.SIGTERM();
    } },
    "./version": { VERSION: "offline" },
    "./launcher-browser-host": { launcherBrowserHostReadiness: () => ({ ready: options.browserReady ?? true }) },
    "./bridge": { responseStreamCompletion: () => undefined,
      formatErrorResponse: (status, type, message) => Response.json({ error: { type, message } }, { status }) }
  };
  const allowed = new Set(["./adapters/chatgpt-web", "./adapters/chatgpt-web/browser-worker",
    "./adapters/chatgpt-web/turn-broker", "node:crypto", "./adapters/chatgpt-web/turn-execution",
    "./bridge", "./config", "./event-queue", "./http-body", "./lib/errors", "./model-catalog",
    "./adapters/chatgpt-web/prompt", "./codex-integration", "./chatgpt-web-models",
    "./native-passthrough", "./responses/compaction", "./responses/parser", "./responses/state",
    "./types", "./version", "./launcher-browser-host"]);
  const file = path.resolve(__dirname, "../src/server.ts"), source = fs.readFileSync(file, "utf8");
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true), imports = new Map();
  for (const statement of parsed.statements) {
    if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly) continue;
    const names = statement.importClause?.namedBindings, spec = statement.moduleSpecifier.text;
    if (!names || !ts.isNamedImports(names)) continue;
    assert(allowed.has(spec), "Unexpected dependency " + spec);
    const values = {};
    for (const name of names.elements) if (!name.isTypeOnly) {
      const key = (name.propertyName ?? name.name).text;
      values[key] = overrides[spec]?.[key] ?? (() => { throw new Error("Forbidden offline port " + spec + ":" + key); });
    }
    imports.set(spec, values);
  }
  const context = vm.createContext({ Error, AggregateError, Date, Buffer, URL, Request, Response, Headers,
    process: processPort, console: { error(...args) { logs.push(args); } },
    setTimeout(callback, ms) { assert.equal(ms, 0); timers.push(callback); return 1; },
    Bun: { serve(config) { handler = config.fetch; return { port: 17841, async stop() { listenerStops++; events.push("listener.stop"); } }; } } });
  const compiled = ts.transpileModule(source, { fileName: file, reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } });
  assert.equal(compiled.diagnostics.filter(d => d.category === ts.DiagnosticCategory.Error).length, 0);
  const module = new vm.SourceTextModule(compiled.outputText, { context, identifier: file });
  await module.link(spec => {
    assert(imports.has(spec)); const values = imports.get(spec);
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    }, { context });
  });
  await module.evaluate();
  const server = module.namespace.startServer({ mode: "browser-only", browserHost: "launcher", host: "127.0.0.1",
    port: 17841, controlToken: "offline-control" }, { startupMode: options.startupMode, browserProvider: options.browserProvider, onShutdown() {
      callbackCount++; events.push("workbench.stop"); return options.onShutdown?.();
    } });
  const request = (pathname, method = "POST") => Promise.resolve(handler(new Request("http://127.0.0.1:17841" + pathname,
    { method, headers: { authorization: "Bearer offline-control" } })));
  return { server, events, logs, signals, timers, request, processPort, stops: () => listenerStops, callbacks: () => callbackCount,
    health: async () => (await request("/healthz", "GET")).json() };
}

module.exports = { fixture, settle };
if (require.main === module) {
test("real Workbench unknown catalog shutdown keeps Provider alive and fenced", async () => {
  const wb = await workbenchFixture("close-unknown"); assert.equal((await wb.submit()).status, 409);
  const f = await fixture({ onShutdown: () => wb.handle.stop() });
  f.signals.SIGTERM(); await settle();
  console.log("PROVIDER_UNKNOWN_CLOSE", JSON.stringify({ events: f.events, health: await f.health(), exitCode: f.processPort.exitCode }));
  assert.equal(f.stops(), 0, "unsettled Workbench must not be followed by Provider listener close");
  assert.equal((await f.health()).shutdown_state, "failed");
  assert.equal((await f.request("/admin/resume")).status, 409);
  assert.equal((await f.request("/admin/shutdown")).status, 409);
  f.signals.SIGINT(); await settle();
  assert.equal(f.callbacks(), 1); assert.equal(f.stops(), 0);
  assert.equal(wb.lifecycle.includes("database.close"), false);
});

test("admin shutdown reservation cannot be resumed before timer or during original pending close", async () => {
  const wb = await workbenchFixture("concurrent"), request = wb.submit();
  for (let i = 0; i < 40 && !wb.events.includes("model/list"); i++) await tick();
  assert(wb.events.includes("model/list"));
  const f = await fixture({ onShutdown: () => wb.handle.stop() });
  try {
    await f.request("/admin/drain"); assert.equal((await f.request("/admin/shutdown")).status, 200);
    const beforeTimer = await f.request("/admin/resume");
    console.log("RESUME_BEFORE_SHUTDOWN_TIMER", beforeTimer.status);
    for (const timer of f.timers.splice(0)) timer();
    await settle();
    assert.equal(beforeTimer.status, 409);
    assert.equal(f.stops(), 0); assert.equal((await f.request("/admin/resume")).status, 409);
    assert.equal((await f.health()).accepting_turns, false);
  } finally {
    for (const timer of f.timers.splice(0)) timer();
    wb.releaseCatalog.resolve(); await request; await settle();
  }
  assert.equal((await request).status, 409); assert.equal(f.stops(), 1); assert.equal(f.callbacks(), 1);
});

test("synchronous cleanup rejection is captured while other existing cleanup callbacks settle once", async () => {
  const original = new Error("offline browser close unknown"), f = await fixture({ browserError: original });
  f.signals.SIGTERM(); await settle(); f.signals.SIGINT(); await settle();
  assert.equal(f.callbacks(), 1, "sync throw must not skip Workbench settlement");
  assert.equal(f.events.filter(x => x === "broker.close").length, 1);
  assert.equal(f.stops(), 0); assert.equal((await f.health()).shutdown_state, "failed");
});

test("synchronous pre-cleanup failure stays quarantined across signal reentry", async () => {
  const f = await fixture({ flushError: new Error("offline state flush failed") });
  let escaped; try { f.signals.SIGTERM(); } catch (error) { escaped = error; }
  await settle();
  console.log("FLUSH_HANDOFF", JSON.stringify({ escaped: escaped?.message, events: f.events, exitCode: f.processPort.exitCode }));
  assert.equal(escaped, undefined, "signal failure must reach the retained shutdown operation");
  f.signals.SIGINT(); await settle();
  assert.equal(f.events.filter(x => x === "state.flush").length, 1);
  assert.equal((await f.request("/admin/resume")).status, 409); assert.equal(f.stops(), 0);
});

test("synchronous signal reentry shares one successful shutdown operation", async () => {
  const f = await fixture({ reenter: true }); f.signals.SIGTERM(); await settle();
  assert.equal(f.callbacks(), 1); assert.equal(f.events.filter(x => x === "state.flush").length, 1);
  assert.equal(f.stops(), 1);
});
}
