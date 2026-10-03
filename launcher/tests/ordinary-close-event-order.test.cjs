"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const main = fs.readFileSync(path.join(__dirname, "../electron/main.cjs"), "utf8");
function sliceBetween(start, end) {
  const first = main.indexOf(start), last = main.indexOf(end, first);
  assert(first >= 0 && last > first, "main source boundary changed");
  return main.slice(first, last);
}

// Electron41.7.1 EventEmitter::Emit calls CallMethodWithArgs, whose
// kRunMicrotasks scope finishes before Emit returns defaultPrevented.
// NativeWindow then sends WindowCloseCancelled, clearing Browser::is_quitting_.
// Model only that documented/source-confirmed order; no Electron/OS/UI/IO
// lifecycle success is inferred from this memory fixture.
function fixture(options = {}) {
  const immediates = [];
  const context = vm.createContext({
    options,
    setImmediate(callback) { immediates.push(callback); },
  }, { microtaskMode: "afterEvaluate" });
  vm.runInContext(`
    var trace = [], nativeQuitting = false, nativeWindowPending = false;
    var exitCommitted = false, shutdownInProgress = false, quitting = false;
    var closeListener, resolveShutdown, operation = options.operation || null;
    var PRODUCT_DISPLAY_NAME = "memory candidate";
    var event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    var lifecycle = {
      info(name) { trace.push(name); }, warn(name) { trace.push(name); }, error(name) { trace.push(name); }
    };
    var stateStore = { read() { return { keepRunningOnClose: options.keepRunning === true }; } };
    var tray = {};
    var window = {
      on(name, listener) { if (name !== "close") throw Error("Unexpected listener"); closeListener = listener; },
      hide() { trace.push("window.hide"); }
    };
    var runtimeHost = { currentOperation() { return operation; } };
    var runtimeSupervisor = { async shutdown() {
      trace.push("supervisor.shutdown");
      if (options.failShutdown) throw Error("unsettled shutdown");
      if (options.slowShutdown) await new Promise(resolve => { resolveShutdown = resolve; });
    } };
    var browserHost = { destroy() { trace.push("browser.destroy"); } };
    var browserControl = { async close() { trace.push("control.close"); } };
    function stopCatalogVerificationMonitor() { trace.push("monitor.stop"); }
    function showMainWindow() { trace.push("window.show"); }
    function publishOperation(value) { trace.push("operation." + value.status); }
    var app = { quit() {
      trace.push("native.quit"); nativeQuitting = true;
      const innerEvent = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      closeListener(innerEvent);
      if (innerEvent.defaultPrevented) nativeQuitting = false;
      else nativeWindowPending = true;
    } };
  `, context);
  vm.runInContext(
    sliceBetween("function commitAppQuit(", "\nfunction commitAppExit(") +
    sliceBetween("async function requestQuit(", "\nasync function start()") +
    sliceBetween('  window.on("close", (event) => {', '  window.on("closed",'), context);
  function emitClose() {
    // The checkpoint runs requestQuit's immediately resolved async chain before
    // the native emitter consumes the original event's cancellation.
    vm.runInContext("closeListener(event)", context);
    vm.runInContext('if (event.defaultPrevented) { nativeQuitting = false; trace.push("native.close_cancelled"); }', context);
  }
  function flushImmediate() {
    const count = immediates.length;
    for (let i = 0; i < count; i++) {
      context.pendingImmediate = immediates.shift();
      vm.runInContext("pendingImmediate()", context);
    }
  }
  function finishWindowClose() {
    vm.runInContext(`
      if (nativeWindowPending) {
        trace.push(nativeQuitting ? "native.will_quit" : "native.window_all_closed");
        nativeWindowPending = false;
      }
    `, context);
  }
  return { context, emitClose, flushImmediate, finishWindowClose,
    run: code => vm.runInContext(code, context),
    trace: () => Array.from(context.trace),
    count: name => context.trace.filter(value => value === name).length,
  };
}

test("fast unconfigured close cannot commit app.quit before native close cancellation", () => {
  const f = fixture(); f.emitClose(); f.flushImmediate(); f.finishWindowClose();
  const events = f.trace();
  assert(events.indexOf("native.close_cancelled") < events.indexOf("native.quit"), JSON.stringify(events));
  assert.equal(f.count("native.will_quit"), 1, JSON.stringify(events));
  assert.equal(f.count("native.window_all_closed"), 0);
  assert.equal(f.count("supervisor.shutdown"), 1);
});

test("pending runtime shutdown also commits after native cancellation", () => {
  const f = fixture({ slowShutdown: true }); f.emitClose(); f.flushImmediate();
  assert.equal(f.count("native.quit"), 0);
  f.run("resolveShutdown()"); f.finishWindowClose();
  assert.equal(f.count("native.will_quit"), 1);
});

test("duplicate close requests are coalesced before the event-loop deferral", () => {
  const f = fixture(); f.emitClose(); f.emitClose(); f.flushImmediate(); f.finishWindowClose();
  assert.equal(f.count("supervisor.shutdown"), 1);
  assert.equal(f.count("native.quit"), 1);
  assert.equal(f.count("native.will_quit"), 1);
});

test("background close still hides without starting cleanup", () => {
  const f = fixture({ keepRunning: true }); f.emitClose(); f.flushImmediate(); f.finishWindowClose();
  assert.equal(f.count("window.hide"), 1);
  assert.equal(f.count("supervisor.shutdown"), 0);
  assert.equal(f.count("native.quit"), 0);
});

test("active operation and failed shutdown refuse app.quit and retain failure reporting", () => {
  for (const options of [{ operation: "active operation" }, { failShutdown: true }]) {
    const f = fixture(options); f.emitClose(); f.flushImmediate(); f.finishWindowClose();
    assert.equal(f.count("native.quit"), 0);
    assert.equal(f.context.exitCommitted, false);
    assert.equal(f.count("operation.failed"), 1);
    assert.equal(f.count("window.show"), 1);
  }
});

