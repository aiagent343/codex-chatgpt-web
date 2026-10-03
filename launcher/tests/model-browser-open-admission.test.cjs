const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { assertModelBrowserOpenIdle } = require("../electron/model-browser-open-admission.cjs");

function fixture() {
  const child = { pid: 1234, exitCode: null, signalCode: null };
  const p = { service: "codex-chatgpt-web", status: "ok", pid: child.pid, port: 17841, startup_mode: "normal",
    browser_ready: false, account_ready: false, active_http_turns: 0, active_browser_turns: 0, active_native_relay_turns: 0 };
  const w = { service: "codex-web-workbench", status: "ok", pid: child.pid, port: 17842, startupMode: "normal",
    activeTurns: 0, activeMissions: 0, activeRecoveries: 0, staleLeases: 0, orphanAttempts: 0 };
  const f = { p, w, child, current: child, reads: [] };
  f.options = { getRuntime: () => f.current, fetchImpl: async (url, options) => {
    f.reads.push({ url, options });
    return { ok: true, url, headers: { get: () => "application/json" },
      json: async () => url.includes(":17841/") ? p : w };
  } };
  return f;
}

test("idle unready runtime admits opening, without requiring login or performing any write", async () => {
  const f = fixture(); await assertModelBrowserOpenIdle(f.options);
  assert.equal(f.reads.length, 2);
  for (const r of f.reads) { assert.equal(r.options.method, "GET"); assert.equal(r.options.redirect, "error"); }
  assert.equal(f.p.browser_ready, false); assert.equal(f.p.account_ready, false);
});

test("active work between browser requests and missing/invalid activity values fail closed", async () => {
  for (const [role, fields] of [["p", ["active_http_turns", "active_browser_turns", "active_native_relay_turns"]],
    ["w", ["activeTurns", "activeMissions", "activeRecoveries", "staleLeases", "orphanAttempts"]]]) {
    for (const field of fields) for (const value of [1, undefined, "0", -1]) {
      const f = fixture(); f[role][field] = value;
      await assert.rejects(assertModelBrowserOpenIdle(f.options), /active or unknown/);
    }
  }
});

test("health must describe the same live supervised runtime in normal startup", async () => {
  for (const mutate of [f => { f.p.pid++; }, f => { f.w.pid++; }, f => { f.p.startup_mode = "recovery-dependency"; },
    f => { f.w.startupMode = "recovery-dependency"; }, f => { f.w.service = "other"; },
    f => { f.child.exitCode = 0; }, f => { f.current = null; }]) {
    const f = fixture(); mutate(f); await assert.rejects(assertModelBrowserOpenIdle(f.options));
  }
  const f = fixture(), original = f.options.fetchImpl;
  f.options.fetchImpl = async (...args) => { const response = await original(...args); f.current = { ...f.child }; return response; };
  await assert.rejects(assertModelBrowserOpenIdle(f.options), /changed/);
});

test("transport errors, unexpected destinations, non-JSON and bounded timeout deny opening", async () => {
  for (const response of [{ ok: false }, { ok: true, url: "https://example.invalid/" },
    { ok: true, url: "http://127.0.0.1:17841/healthz", headers: { get: () => "text/html" } }]) {
    const f = fixture(); f.options.fetchImpl = async () => response;
    await assert.rejects(assertModelBrowserOpenIdle(f.options), /transport/);
  }
  const f = fixture(); const original = new Error("connection refused");
  f.options.fetchImpl = async () => { throw original; };
  await assert.rejects(assertModelBrowserOpenIdle(f.options), error => error === original);
  f.options.timeoutMs = 15;
  f.options.fetchImpl = (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  await assert.rejects(assertModelBrowserOpenIdle(f.options), { name: "AbortError" });
});

test("actual main command binding invokes the real preflight before the shared opener", async () => {
  const source = fs.readFileSync(path.join(__dirname, "../electron/main.cjs"), "utf8");
  const start = source.indexOf("  const instance = bindModelBrowserOpenCommand({");
  const end = source.indexOf("\n  if (instance.commandOnly)", start);
  assert.ok(start > 0 && end > start);
  const f = fixture();
  class SystemBrowserHost {}
  const host = new SystemBrowserHost(); host.activeTraceId = null;
  let binding;
  const context = vm.createContext({ app: { getPath: () => "memory-only" }, process: { argv: ["launcher.exe"] },
    bindModelBrowserOpenCommand: options => { binding = options; return {}; },
    assertModelBrowserOpenIdle: options => assertModelBrowserOpenIdle({ ...options, fetchImpl: f.options.fetchImpl }),
    configuredWorkbenchPort: () => require("../electron/local-launch-targets.cjs").configuredWorkbenchPort({}),
    runtimeSupervisor: { daemon: f.child, readConfig: () => ({ port: 17841 }) },
    modelBrowserCommandReady: true, startupPolicy: { deferred: false },
    shutdownInProgress: false, quitting: false, exitCommitted: false, runtimeHost: { currentOperation: () => null },
    SystemBrowserHost, browserHost: host, openModelBrowser() {}, showMainWindow() {}, lifecycle: { info() {} } });
  vm.runInContext(source.slice(start, end), context);
  assert.equal(binding.isAvailable(), true);
  f.w.activeMissions = 1;
  await assert.rejects(binding.assertBusinessIdle(), /activeMissions/);
  f.w.activeMissions = 0; await binding.assertBusinessIdle();
});
