"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const crypto = require("node:crypto");
const denied = new Proxy({}, { get: () => () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); } });
function load(file, ports) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../electron", file), "utf8"), {
    module, Buffer, Error, URL, setTimeout: resolve => { queueMicrotask(resolve); return 1; },
    require(name) { assert(Object.hasOwn(ports, name), name); return ports[name]; },
  }, { filename: file });
  return module.exports;
}
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
function fixture(kind) {
  const gate = deferred(), entered = deferred(), info = [];
  const calls = { originalRecovery: 0, replacementRecovery: 0, navigation: 0, admission: 0 };
  const logger = { info(name) { info.push(name); }, warn() {}, error() {} };
  const { BrowserControlServer } = load("control-server.cjs", {
    "node:crypto": crypto, "node:http": { createServer: () => ({ on() {} }) },
  });
  const { BrowserHost } = load("browser-host.cjs", {
    "node:fs": denied, "node:path": path, "node:crypto": crypto,
    electron: denied, "./atomic-file.cjs": denied, "./browser-helper-verifier.cjs": denied,
    "./process-tree.cjs": denied, "./cdp-input.cjs": denied, "./browser-state.cjs": denied,
  });
  const readiness = { browser_ready: true, page_ready: true, auth_ready: true };
  const original = Object.create(BrowserHost.prototype);
  Object.defineProperty(original, "activeTraceId", { value: null });
  Object.assign(original, { logger, turnAdmissionReadyAt: 0,
    view: { webContents: { session: { async closeAllConnections() { entered.resolve(); await gate.promise; } },
      async loadURL() { calls.navigation++; } } },
    async ensureTurnAdmissionReady() { calls.admission++; return readiness; },
    recoverBrowserNode(...args) { calls.originalRecovery++; return BrowserHost.prototype.recoverBrowserNode.call(this, ...args, 0, 1); },
    // Session lifecycle is deliberately a substituted port; only control handoff is exercised here.
    async recoverBrowserSession() { calls.originalRecovery++; entered.resolve(); await gate.promise;
      return { ...readiness, instance_reset: true, session_healthy: true, failure_kind: "model_response_failure" }; },
  });
  const replacement = { recoverBrowserNode() { calls.replacementRecovery++; throw new Error("replacement must not run"); },
    recoverBrowserSession() { calls.replacementRecovery++; throw new Error("replacement must not run"); } };
  let current = original;
  const control = new BrowserControlServer({ logger, getBrowserHost: () => current, getPreferences: () => ({}) });
  async function request() {
    const body = { traceId: "fixture-recovery", helperPid: 1, attempt: 1,
      ...(kind === "node" ? { reasonCode: "browser_unavailable" } : { failureKind: "model_response_failure" }) };
    const input = { method: "POST", url: `/v1/${kind}/recover`, headers: { authorization: "Bearer " + control.token },
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); } };
    let status, response;
    await control.handle(input, { writeHead(code) { status = code; }, end(bytes) { response = JSON.parse(String(bytes)); } });
    return { status, response };
  }
  return { gate, entered, calls, info, original, request, replace() { current = replacement; }, withdraw() { current = null; } };
}

test("actual embedded node recovery result cannot mark a replaced control host ready", async () => {
  const f = fixture("node"), pending = f.request();
  await f.entered.promise;
  // Actual node method has not acquired an exclusion at this first awaited port.
  assert.equal(f.original.manualOperation, undefined);
  assert.equal(f.original.recoveryOperation, undefined);
  f.replace(); f.gate.resolve();
  const result = await pending;
  const observed = { status: result.status, successLogged: f.info.includes("browser.node_recovered"), ...f.calls };
  console.log(JSON.stringify(observed));
  assert.deepEqual(observed, { status: 400, successLogged: false, originalRecovery: 1, replacementRecovery: 0, navigation: 1, admission: 1 });
  assert.match(result.response.error, /host changed or became unavailable/);
});

test("session completion cannot publish readiness after owner admission is withdrawn", async () => {
  const f = fixture("session"), pending = f.request();
  await f.entered.promise; f.withdraw(); f.gate.resolve();
  const result = await pending;
  const observed = { status: result.status, successLogged: f.info.includes("browser.session_recovered"), originalRecovery: f.calls.originalRecovery, replacementRecovery: f.calls.replacementRecovery };
  console.log(JSON.stringify(observed));
  assert.deepEqual(observed, { status: 400, successLogged: false, originalRecovery: 1, replacementRecovery: 0 });
  assert.match(result.response.error, /host changed or became unavailable/);
});

test("unchanged admitted host still returns its actual node recovery result once", async () => {
  const f = fixture("node"), pending = f.request();
  await f.entered.promise; f.gate.resolve();
  const result = await pending;
  assert.equal(result.status, 200);
  assert.deepEqual(result.response, { browser_ready: true, page_ready: true, auth_ready: true });
  assert.equal(f.info.filter(name => name === "browser.node_recovered").length, 1);
  assert.equal(f.calls.originalRecovery, 1); assert.equal(f.calls.replacementRecovery, 0);
});
