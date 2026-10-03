"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { EventEmitter } = require("node:events");
const directory = path.join(__dirname, "../electron"), p = path.win32;
const source = name => fs.readFileSync(path.join(directory, name), "utf8");
const root = "Z:\\memory-exit-candidate", descriptor = p.join(root, "runtime", "browser.json");
const configPath = p.join(root, "config.json"), statePath = p.join(root, "runtime", "launcher-supervisor.json");
const config = { version: 3, mode: "browser-only", browserHost: "launcher", releaseVersion: "2.0.3",
  browserHostDescriptorPath: descriptor, host: "127.0.0.1", port: 28741,
  controlToken: "synthetic_control_token_".repeat(3), contextWindow: 65536, appName: "Memory exit",
  chromeExecutablePath: p.join(root, "inert-browser.exe"), storageStatePath: p.join(root, "storage.json"),
  brokerSocketPath: "\\\\.\\pipe\\memory-exit", headed: true, proAvailable: false,
  autoApproveToolCalls: false, runtimeCommand: [p.join(root, "inert-runtime.exe")] };

// Production modules execute only against memory IO. These PIDs, responses,
// clocks and exit events are branch selectors, not real lifecycle evidence.
function fixture(options = {}) {
  const events = [], files = new Map(), alive = new Set([102]), timers = new Set();
  const deny = (...args) => { events.push(["denied", ...args]); throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); };
  const denied = new Proxy({}, { get: () => deny });
  const scoped = file => { assert(String(file).startsWith(root + "\\"), "foreign path: " + file); return file; };
  if (options.configured !== false) files.set(configPath, JSON.stringify(config));
  if (options.state) files.set(statePath, JSON.stringify(options.state));
  const memoryFs = new Proxy({
    existsSync(file) { return files.has(scoped(file)); },
    readFileSync(file) { assert(files.has(scoped(file))); return files.get(file); },
    rmSync(file) { events.push(["remove", scoped(file)]); files.delete(file); },
  }, { get: (object, key) => object[key] || deny });
  const memoryProcess = { platform: "win32", pid: 101, env: {} };
  let tick = 0, supervisor;
  class Clock extends Date { static now() { return ++tick; } }
  function setTimer(callback, ms) {
    const token = { callback, ms }; timers.add(token);
    // Trigger only the child-exit deadline, never real time or OS work.
    if (ms === 10000) queueMicrotask(() => { if (timers.has(token)) callback(); });
    return token;
  }
  const processTree = {
    DETACH_OWNED_CHILD: false,
    processRunning(pid) { events.push(["memory-liveness", pid]); return alive.has(pid); },
    terminateOwnedProcessTree(child) { events.push(["native-termination-boundary", child.pid]); throw new Error("NATIVE_TERMINATION_DENIED_IN_FIXTURE"); },
  };
  function load(name, extra = {}) {
    const context = vm.createContext({ module: { exports: {} }, Error, AggregateError, Buffer, URL,
      Date: Clock, AbortController, process: memoryProcess, setTimeout: setTimer,
      clearTimeout: token => timers.delete(token), clearInterval: token => timers.delete(token),
      async fetch(url, init) {
        assert(url.startsWith("http://127.0.0.1:28741/admin/"));
        assert.equal(init.method, "POST");
        assert.equal(init.headers.authorization, `Bearer ${config.controlToken}`);
        const action = url.split("/").at(-1); events.push(["memory-http", action]);
        let result;
        if (action === "drain") {
          result = options.drain || { accepting_turns: false, active_http_turns: 0, active_browser_turns: 0 };
          if (result.active_http_turns > 0 || result.active_browser_turns > 0) tick += 20000;
        }
        else if (action === "resume") result = { status: "ok", accepting_turns: true };
        else if (action === "shutdown") {
          if (options.shutdown === "unknown") throw new Error("synthetic shutdown UNKNOWN");
          if (options.shutdown !== "timeout") {
            supervisor.daemon.exitCode = 0; alive.delete(supervisor.daemon.pid);
          }
          result = { status: "ok" };
        } else return deny(action);
        return { ok: true, json: async () => result };
      },
      require(name) {
        if (name in extra) return extra[name];
        if (name === "node:fs") return memoryFs;
        if (name === "node:path") return p;
        if (name === "./process-tree.cjs") return processTree;
        if (name === "./atomic-file.cjs") return { writePrivateFileAtomic(file, bytes) { events.push(["write", scoped(file)]); files.set(file, bytes); } };
        if (name === "node:net") return { createServer() { return {
          unref() {}, once() {}, listen(port, host, ready) { assert.equal(port, config.port); assert.equal(host, config.host); events.push(["memory-port-probe"]); ready(); },
          close(done) { done(); },
        }; } };
        assert(["node:child_process", "./logging.cjs", "./runtime-command.cjs", "./system-proxy.cjs",
          "./codex-binary-authority.cjs", "node:crypto", "electron", "./browser-helper-verifier.cjs",
          "./cdp-input.cjs", "./browser-state.cjs"].includes(name), name);
        return denied;
      } });
    vm.runInContext(source(name), context, { filename: name }); return context.module.exports;
  }
  const { RuntimeSupervisor } = load("runtime-supervisor.cjs");
  supervisor = new RuntimeSupervisor({ app: {}, logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root, coreHome: root, browserDescriptorPath: descriptor });
  if (options.child !== false && options.configured !== false) {
    supervisor.daemon = Object.assign(new EventEmitter(), { pid: 102, exitCode: null, signalCode: null });
  }
  // Health probe is a memory transport delegate. Drain/control/shutdown,
  // stop coordination, config/state validation and compensation remain real.
  supervisor.proxyHealth = async (_config, _timeout, expected) => expected === undefined || expected === 102;
  supervisor.waitForProxy = async () => { events.push(["memory-ready"]); };
  const child = supervisor.daemon;
  return { supervisor, child, events, files, alive, load, deny,
    actions: () => events.filter(e => e[0] === "memory-http").map(e => e[1]),
    assertNoNative() { assert.equal(events.some(e => ["denied", "native-termination-boundary"].includes(e[0])), false); },
  };
}

function quitFixture(f, operation = null) {
  const main = source("main.cjs"), start = main.indexOf("async function requestQuit("), end = main.indexOf("\nasync function start()", start);
  assert(start > 0 && end > start);
  const calls = [];
  const context = vm.createContext({ Error, setImmediate, PRODUCT_DISPLAY_NAME: "Memory candidate", shutdownInProgress: false, exitCommitted: false, quitting: false,
    lifecycle: { info() {}, warn() {}, error() {} }, runtimeHost: { currentOperation: () => operation }, runtimeSupervisor: f.supervisor,
    stopCatalogVerificationMonitor() { calls.push("monitor-stop"); }, browserHost: { destroy() { calls.push("browser-destroy"); } },
    browserControl: { async close() { calls.push("control-close"); } }, commitAppQuit() { calls.push("app-quit-delegate"); },
    showMainWindow() { calls.push("show-failure"); }, publishOperation(value) { calls.push(value.status); },
  });
  vm.runInContext(main.slice(start, end), context);
  return { context, calls, quit: () => vm.runInContext('requestQuit("memory-exit-scope")', context) };
}

test("unconfigured ordinary quit clears only its scoped memory marker and commits in order", async () => {
  const f = fixture({ configured: false }), q = quitFixture(f);
  assert.equal((await q.quit()).ok, true);
  assert.deepEqual(q.calls, ["monitor-stop", "browser-destroy", "control-close", "app-quit-delegate"]);
  assert.deepEqual(f.events, [["remove", statePath]]); f.assertNoNative();
});

test("idle configured ordinary quit uses drain then graceful shutdown without forced termination", async () => {
  const f = fixture(), q = quitFixture(f);
  assert.equal((await q.quit()).ok, true);
  assert.deepEqual(f.actions(), ["drain", "shutdown"]);
  assert.equal(f.supervisor.daemon, null); assert.equal(f.child.exitCode, 0);
  assert.equal(f.files.has(statePath), false); f.assertNoNative();
});

test("active and unknown drain evidence refuse quit before browser destruction or shutdown", async () => {
  for (const drain of [{ accepting_turns: false, active_http_turns: 1, active_browser_turns: 0 },
    { accepting_turns: false, active_http_turns: 0, active_browser_turns: 1 },
    { accepting_turns: false, active_http_turns: null, active_browser_turns: 0 }]) {
    const f = fixture({ drain }), q = quitFixture(f), result = await q.quit();
    assert.equal(result.ok, false); assert.match(result.message, /atomic idleness could not be proven/);
    assert.deepEqual(f.actions(), ["drain", "resume"]);
    assert.deepEqual(q.calls, ["show-failure", "failed"]);
    assert.equal(q.context.exitCommitted, false); assert.equal(f.supervisor.daemon, f.child); f.assertNoNative();
  }
});

test("unknown shutdown and missing child exit refuse quit and preserve original live child", async () => {
  for (const shutdown of ["unknown", "timeout"]) {
    const f = fixture({ shutdown }), q = quitFixture(f), result = await q.quit();
    assert.equal(result.ok, false); assert.match(result.message, /UNKNOWN|did not stop/);
    assert.deepEqual(f.actions(), ["drain", "shutdown", "resume"]);
    assert.equal(f.supervisor.daemon, f.child); assert.deepEqual(q.calls, ["show-failure", "failed"]); f.assertNoNative();
  }
});

test("main refuses active local operation and coalesces concurrent exit requests", async () => {
  const active = fixture(), qa = quitFixture(active, "unsettled local operation");
  assert.equal((await qa.quit()).ok, false); assert.deepEqual(active.events, []); active.assertNoNative();
  const f = fixture(), q = quitFixture(f);
  const first = q.quit(), second = await q.quit();
  assert.equal(second.ok, false); assert.equal((await first).ok, true);
  assert.deepEqual(f.actions(), ["drain", "shutdown"]); f.assertNoNative();
});

test("stale PID without matching health or with another live owner never authorizes shutdown", async () => {
  for (const mismatch of [true, false]) {
    const state = { version: 1, ownerPid: 199, daemonPid: 102, tunnelPid: null, status: "ready", updatedAt: "2026-09-24T00:00:00Z" };
    const f = fixture({ state, child: false }); f.alive.add(199);
    f.supervisor.proxyHealthPayload = async () => mismatch ? { service: "foreign-service", pid: 102 } :
      { service: "codex-chatgpt-web", mode: "browser-only", version: "2.0.3", pid: 102 };
    await assert.rejects(f.supervisor.shutdown(), /matching health|Another launcher/);
    assert.deepEqual(f.actions(), []); f.assertNoNative();
  }
});

test("dead-child compensation reaches a new-start boundary, not an unconditional safe-exit claim", async () => {
  const f = fixture(), calls = [];
  f.child.exitCode = 0; f.alive.delete(102);
  f.supervisor.startDaemon = async () => { calls.push("new-start-boundary"); throw new Error("NEW_START_DENIED_IN_FIXTURE"); };
  await assert.rejects(f.supervisor.restoreDrainedDaemon(config), /NEW_START_DENIED/);
  assert.deepEqual(calls, ["new-start-boundary"]); f.assertNoNative();
});

test("failed startup can reach the unadmitted native termination boundary, without executing it", async () => {
  const f = fixture();
  f.supervisor.daemon = null;
  f.supervisor.runtimeCommand = () => ({ executable: "memory-only" });
  f.supervisor.spawnChild = () => { f.supervisor.daemon = f.child; return f.child; };
  f.supervisor.waitForProxy = async () => { throw new Error("synthetic readiness failure"); };
  await assert.rejects(f.supervisor.startDaemon(config), error => {
    assert(error instanceof AggregateError);
    assert.equal(error.cause.message, "synthetic readiness failure");
    assert.equal(error.errors[0], error.cause);
    assert.match(error.errors[1].message, /NATIVE_TERMINATION_DENIED/);
    return true;
  });
  assert.equal(f.events.filter(e => e[0] === "native-termination-boundary").length, 1);
  assert.equal(f.supervisor.daemon, f.child);
  console.log("EXIT_SCOPE_UNADMITTED_BRANCH startDaemon failure -> stopChild -> denied native termination; real processes=0");
});

test("embedded destroy only removes its own memory descriptor and closes local views once", () => {
  for (const ownerPid of [101, 999]) {
    const f = fixture({ configured: false }), closed = [], removed = [];
    const { BrowserHost } = f.load("browser-host.cjs");
    const host = Object.create(BrowserHost.prototype);
    const view = label => ({ webContents: { isDestroyed: () => false, close() { closed.push(label); } } });
    Object.assign(host, { destroyed: false, descriptorPath: descriptor, surfaceId: "owned-memory-surface", authReadinessAbortController: { abort() { closed.push("abort"); } },
      authView: view("auth"), view: view("home"), turnTabs: new Map([["turn", { view: view("turn") }]]),
      window: { contentView: { removeChildView(value) { removed.push(value); } } },
      syncViewVisibility() {}, logger: { info() {} }, manualOperation: "ChatGPT login",
    });
    f.files.set(descriptor, JSON.stringify({ pid: ownerPid, surfaceId: "owned-memory-surface" }));
    host.destroy(); host.destroy();
    assert.deepEqual(closed, ["abort", "auth", "turn", "home"]); assert.equal(removed.length, 2);
    assert.equal(f.files.has(descriptor), ownerPid !== 101); assert.equal(host.turnTabs.size, 0); f.assertNoNative();
  }
});
