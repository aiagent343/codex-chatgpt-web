"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const directory = path.join(__dirname, "../electron");
const main = fs.readFileSync(path.join(directory, "main.cjs"), "utf8");
const targetsSource = fs.readFileSync(path.join(directory, "local-launch-targets.cjs"), "utf8");
const admissionSource = fs.readFileSync(path.join(directory, "model-browser-open-admission.cjs"), "utf8");
const providerPort = 28741, workbenchPort = 28742;

// These are production call-site/module executions with explicit memory ports.
// No socket, Electron app, browser opener, provider, or task is started.
function fixture(env = {}, config = { port: providerPort }) {
  const reads = [], opens = [], starts = [], denied = [];
  const child = { pid: 1234, exitCode: null, signalCode: null };
  const p = { service: "codex-chatgpt-web", status: "ok", pid: child.pid, port: providerPort,
    startup_mode: "normal", active_http_turns: 0, active_browser_turns: 0, active_native_relay_turns: 0 };
  const w = { service: "codex-web-workbench", status: "ok", pid: child.pid, port: workbenchPort,
    startupMode: "normal", activeTurns: 0, activeMissions: 0, activeRecoveries: 0, staleLeases: 0, orphanAttempts: 0 };
  let mode = "workbench", handler, binding;
  const deny = () => { denied.push(true); throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); };
  const context = vm.createContext({ module: { exports: {} }, Error, URL, AbortController,
    process: { env, argv: ["synthetic-launcher"] },
    // The fake transport settles immediately; no real timers or network are needed.
    setTimeout: () => ({ unref() {} }), clearTimeout() {},
    fetch: async (url, options) => {
      reads.push({ url, redirect: options.redirect });
      const port = Number(new URL(url).port);
      return { ok: true, url, headers: { get: () => "application/json" },
        json: async () => mode === "workbench" ? { ...w, port }
          : (port === providerPort || port === 17841 ? p : w) };
    },
    require: deny,
  });
  vm.runInContext(targetsSource, context);
  const targets = context.module.exports;
  const admissionContext = vm.createContext({ module: { exports: {} }, Error, AbortController,
    fetch: context.fetch, setTimeout: context.setTimeout, clearTimeout: context.clearTimeout,
    require(name) { assert.equal(name, "./local-launch-targets.cjs"); return targets; },
  });
  vm.runInContext(admissionSource, admissionContext);
  const admission = admissionContext.module.exports;
  Object.assign(context, targets, admission, {
    handle(name, callback) { assert.equal(name, "launcher:open-workbench"); handler = callback; },
    runtimeHost: { currentOperation: () => null },
    runtimeSupervisor: { daemon: child, readConfig: () => config,
      async startIfConfigured() { starts.push(true); return { status: "ready" }; } },
    shell: { async openExternal(url) { opens.push(url); } }, logger: { info() {} },
    app: { getPath: () => "synthetic-user-data" },
    bindModelBrowserOpenCommand(options) { binding = options; return {}; },
    openModelBrowser: deny, showMainWindow: deny, lifecycle: { info() {} },
  });
  function openWorkbench() {
    const begin = main.indexOf('  handle("launcher:open-workbench",');
    const end = main.indexOf('  handle("launcher:browser-bounds",', begin);
    assert(begin > 0 && end > begin);
    vm.runInContext(main.slice(begin, end), context);
    return handler();
  }
  function preflight() {
    mode = "admission";
    const begin = main.indexOf("  const instance = bindModelBrowserOpenCommand({");
    const end = main.indexOf("\n  if (instance.commandOnly)", begin);
    assert(begin > 0 && end > begin);
    vm.runInContext(main.slice(begin, end), context);
    return binding.assertBusinessIdle();
  }
  return { reads, opens, starts, denied, child, p, w, targets, admission, openWorkbench, preflight,
    admissionMode() { mode = "admission"; } };
}

test("ordinary Workbench IPC uses the explicitly configured port, not the formal default", async () => {
  const f = fixture({ CODEX_WEB_GPT_WORKBENCH_PORT: String(workbenchPort) });
  const result = await f.openWorkbench();
  assert.equal(result.url, `http://127.0.0.1:${workbenchPort}/`);
  assert.deepEqual(f.reads.map(read => read.url), [`http://127.0.0.1:${workbenchPort}/healthz`]);
  assert.deepEqual(f.opens, [result.url]);
  assert.equal(f.starts.length, 1);
  assert.equal(f.denied.length, 0);
});

test("ordinary Workbench IPC preserves defaults and rejects invalid configuration before starting", async () => {
  for (const env of [{}, { CODEX_WEB_GPT_WORKBENCH_PORT: "  " }]) {
    const f = fixture(env);
    assert.equal((await f.openWorkbench()).url, "http://127.0.0.1:17842/");
  }
  for (const value of ["0", "65536", "not-a-port", "17842/path"]) {
    const f = fixture({ CODEX_WEB_GPT_WORKBENCH_PORT: value });
    await assert.rejects(f.openWorkbench(), /CODEX_WEB_GPT_WORKBENCH_PORT/);
    assert.equal(f.starts.length + f.reads.length + f.opens.length, 0);
  }
});

test("real admission uses custom Provider and Workbench ports while preserving idle checks", async () => {
  const f = fixture(); f.admissionMode();
  const options = { getRuntime: () => f.child, providerPort, workbenchPort };
  await f.admission.assertModelBrowserOpenIdle(options);
  assert.deepEqual(f.reads.map(read => read.url), [
    `http://127.0.0.1:${providerPort}/healthz`, `http://127.0.0.1:${workbenchPort}/healthz`,
  ]);
  f.w.activeMissions = 1;
  await assert.rejects(f.admission.assertModelBrowserOpenIdle(options), /activeMissions/);
  f.w.activeMissions = 0; f.p.pid++;
  await assert.rejects(f.admission.assertModelBrowserOpenIdle(options), /generation/);
  assert.equal(f.denied.length, 0);
});

test("actual main command binding supplies current Provider config and Workbench env port", async () => {
  const f = fixture({ CODEX_WEB_GPT_WORKBENCH_PORT: String(workbenchPort) });
  await f.preflight();
  assert.deepEqual(f.reads.map(read => read.url), [
    `http://127.0.0.1:${providerPort}/healthz`, `http://127.0.0.1:${workbenchPort}/healthz`,
  ]);
  assert.equal(f.opens.length + f.starts.length + f.denied.length, 0);
});

test("missing current Provider config does not fall back to the formal endpoint", async () => {
  const f = fixture({}, null); f.p.port = 17841; f.w.port = 17842;
  await assert.rejects(f.preflight(), /port/i);
  assert.equal(f.reads.length + f.opens.length, 0);
});

test("invalid explicit admission ports fail before any health request", async () => {
  for (const ports of [{ providerPort: null, workbenchPort }, { providerPort: 0, workbenchPort },
    { providerPort, workbenchPort: "28742" }, { providerPort, workbenchPort: 65536 }]) {
    const f = fixture(); f.admissionMode();
    await assert.rejects(f.admission.assertModelBrowserOpenIdle({ getRuntime: () => f.child, ...ports }), /port/i);
    assert.equal(f.reads.length, 0);
  }
});
