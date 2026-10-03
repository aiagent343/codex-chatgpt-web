"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { EventEmitter } = require("node:events");
const denied = new Proxy({}, { get: () => () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); } });
const privateDraft = "synthetic-private-draft";
function deferred() { let resolve; const promise = new Promise(done => resolve = done); return { promise, resolve }; }
function fixture({ draft = "", readError = null, afterConnections = null, afterInspection = null, readGate = null } = {}) {
  const module = { exports: {} }, logs = [], deadlines = new Map();
  let timerId = 0;
  const allowed = new Set(["node:fs", "node:path", "node:crypto", "electron", "./atomic-file.cjs",
    "./browser-helper-verifier.cjs", "./process-tree.cjs", "./cdp-input.cjs", "./browser-state.cjs"]);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../electron/browser-host.cjs"), "utf8"), {
    module, Error, AggregateError, Buffer, URL,
    setTimeout(done, delay) { const id = ++timerId; if (delay === 0) queueMicrotask(done);
      else deadlines.set(id, { done, delay }); return id; }, clearTimeout(id) { deadlines.delete(id); },
    require(name) { assert(allowed.has(name), name); return denied; }
  }, { filename: "actual-browser-host.cjs" });
  const host = Object.create(module.exports.BrowserHost.prototype);
  const calls = { create: 0, previousClose: 0, replacementClose: 0, connections: 0, homeNavigation: 0,
    replacementNavigation: 0, inspect: 0, reads: 0 };
  const previous = { webContents: { id: 1, draft, destroyed: false, isDestroyed() { return this.destroyed; }, setBackgroundThrottling() {},
    session: { async closeAllConnections() { calls.connections++; afterConnections?.(previous); } },
    async loadURL() { calls.homeNavigation++; }, close() { calls.previousClose++; this.destroyed = true; },
    async executeJavaScript(script) {
      calls.reads++;
      if (readGate) { readGate.entered.resolve(); await readGate.gate.promise; }
      if (readError) throw readError;
      // Execute the actual production composer reader against an inert DOM, not a replacement reader.
      const composer = this.draft === null ? null : { value: this.draft, getBoundingClientRect: () => ({ width: 300, height: 50 }) };
      return vm.runInNewContext(script, { document: { querySelectorAll: () => composer ? [composer] : [] },
        getComputedStyle: () => ({ display: "block", visibility: "visible" }) });
    }
  } };
  const replacement = { webContents: { id: 2, destroyed: false, isDestroyed() { return this.destroyed; },
    async loadURL() { calls.replacementNavigation++; }, close() { calls.replacementClose++; this.destroyed = true; } } };
  previous.webContents = Object.assign(new EventEmitter(), previous.webContents);
  replacement.webContents = Object.assign(new EventEmitter(), replacement.webContents);
  Object.assign(host, { turnTabs: new Map(), manualOperation: null, view: previous,
    state: { authenticated: true, authState: "AUTH_READY" }, manualAuthSafeMode: true,
    turnAdmissionReadyAt: 0, sessionRecoveryNavigationDelaysMs: [0],
    window: { contentView: { removeChildView() {} } }, activateHomeSurface() {},
    createHomeBrowserInstance() { calls.create++; this.view = replacement; return replacement; },
    async runSessionInspection() { calls.inspect++; afterInspection?.(previous); return { authenticated: true, temporary: true }; },
    closeAuthView() {}, snapshot() { return {}; }, publishState() {}, writeDescriptor() {}, syncViewVisibility() {},
    setState(patch) { this.state = { ...this.state, ...patch }; },
    logger: Object.fromEntries(["info", "warn", "error"].map(level => [level, (...args) => logs.push(args)])) });
  return { host, previous, replacement, calls, logs, deadlines,
    run: kind => kind === "node" ? host.recoverBrowserNode("draft-guard", 1, 1, "browser_unavailable", 0, 2)
      : host.recoverBrowserSession("draft-guard", 1, 1, "browser_transport_failure") };
}
for (const kind of ["node", "session"]) {
  test(`${kind}: existing draft blocks recovery before destructive ports, without leaking its text`, async () => {
    const f = fixture({ draft: privateDraft });
    await assert.rejects(f.run(kind), error => error.code === "BROWSER_HOME_DRAFT_PRESENT");
    assert.equal(f.calls.connections, 0); assert.equal(f.calls.create, 0);
    assert.equal(f.calls.homeNavigation, 0); assert.equal(f.calls.previousClose, 0);
    assert.equal(f.previous.webContents.draft, privateDraft); assert.equal(f.host.view, f.previous);
    assert.equal(f.host.manualOperation, null); assert.equal(f.host.manualOperationFailure, undefined);
    assert.equal(f.host.turnAdmissionReadyAt, 0); assert(!JSON.stringify(f.logs).includes(privateDraft));
    f.previous.webContents.draft = "";
    assert.equal((await f.run(kind)).auth_ready, true);
  });
  test(`${kind}: missing composer blocks recovery without claiming an empty draft`, async () => {
    const f = fixture({ draft: null });
    await assert.rejects(f.run(kind), error => error.code === "BROWSER_HOME_DRAFT_UNKNOWN");
    assert.equal(f.calls.connections, 0); assert.equal(f.calls.create, 0);
    assert.equal(f.calls.homeNavigation, 0); assert.equal(f.calls.previousClose, 0);
    assert.equal(f.host.manualOperation, null);
  });
  test(`${kind}: failed draft read retains its cause but uses a redacted diagnostic`, async () => {
    const original = new Error(privateDraft), f = fixture({ readError: original });
    await assert.rejects(f.run(kind), error => error.code === "BROWSER_HOME_DRAFT_UNKNOWN" && error.cause === original
      && !error.message.includes(privateDraft));
    assert.equal(f.calls.connections, 0); assert.equal(f.calls.create, 0);
    assert(!JSON.stringify(f.logs).includes(privateDraft)); assert.equal(f.host.manualOperation, null);
  });
  test(`${kind}: verified empty composer retains normal recovery`, async () => {
    const f = fixture({ draft: "  \r\n" }), result = await f.run(kind);
    assert.equal(result.auth_ready, true); assert.equal(f.host.manualOperation, null);
    assert.equal(kind === "node" ? f.calls.homeNavigation : f.calls.previousClose, 1);
  });
  test(`${kind}: admission is held while the draft check is pending`, async () => {
    const readGate = { entered: deferred(), gate: deferred() }, f = fixture({ readGate, draft: privateDraft });
    const run = f.run(kind).catch(error => error);
    const entered = await Promise.race([readGate.entered.promise.then(() => true), run.then(() => false)]);
    assert.equal(entered, true, "recovery completed without checking the draft");
    assert.throws(() => f.host.beginTurn("concurrent", false, 1), /busy/);
    assert.equal(f.calls.connections, 0); assert.equal(f.calls.create, 0);
    readGate.gate.resolve(); assert.equal((await run).code, "BROWSER_HOME_DRAFT_PRESENT");
  });
  test(`${kind}: an unresponsive draft read is bounded and its late completion cannot start recovery`, async () => {
    const readGate = { entered: deferred(), gate: deferred() }, f = fixture({ readGate });
    const run = f.run(kind).catch(error => error);
    await readGate.entered.promise;
    const timers = [...f.deadlines.values()];
    assert.equal(timers.length, 1); assert.equal(timers[0].delay, 5000);
    timers[0].done();
    assert.equal((await run).code, "BROWSER_HOME_DRAFT_UNKNOWN");
    assert.equal(f.host.manualOperation, null); assert.equal(f.deadlines.size, 0);
    readGate.gate.resolve(); await new Promise(setImmediate);
    assert.equal(f.calls.connections, 0); assert.equal(f.calls.create, 0);
    assert.equal(f.calls.homeNavigation, 0); assert.equal(f.calls.previousClose, 0);
    assert.equal(f.host.turnAdmissionReadyAt, 0);
  });
}
test("node: draft entered during recovery backoff prevents navigation and does not consume more probes", async () => {
  const f = fixture({ afterConnections: view => { view.webContents.draft = privateDraft; } });
  await assert.rejects(f.run("node"), error => error.code === "BROWSER_HOME_DRAFT_PRESENT");
  assert.equal(f.calls.connections, 1); assert.equal(f.calls.homeNavigation, 0);
  assert.equal(f.calls.inspect, 0); assert.equal(f.host.manualOperation, null);
});
test("session: a late draft on the original view rolls back the replacement without closing the draft", async () => {
  const f = fixture({ afterInspection: view => { view.webContents.draft = privateDraft; } });
  await assert.rejects(f.run("session"), error => error.code === "BROWSER_HOME_DRAFT_PRESENT");
  assert.equal(f.calls.create, 1); assert.equal(f.calls.previousClose, 0); assert.equal(f.calls.replacementClose, 1);
  assert.equal(f.host.view, f.previous); assert.equal(f.previous.webContents.draft, privateDraft);
  assert.equal(f.host.manualOperation, null); assert.equal(f.host.turnAdmissionReadyAt, 0);
});
