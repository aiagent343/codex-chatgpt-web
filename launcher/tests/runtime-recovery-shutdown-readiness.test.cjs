"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { fixture, settle } = require("../../tests/provider-shutdown-handoff.test.cjs");

test("actual passive Provider shutdown reservation is not a prepared recovery dependency", async () => {
  const provider = await fixture({ startupMode: "recovery-dependency",
    onShutdown() { throw new Error("offline original cleanup failure"); } });
  const forbidden = () => { throw new Error("UNADMITTED_NATIVE_OR_IO_PORT"); };
  const dependency = new Proxy(Object.create(null), { get: () => forbidden });
  const imports = new Set(["node:fs", "node:net", "node:path", "node:child_process",
    "./atomic-file.cjs", "./logging.cjs", "./process-tree.cjs", "./runtime-command.cjs",
    "./system-proxy.cjs", "./codex-binary-authority.cjs"]);
  const context = vm.createContext({ module: { exports: {} }, Error, AggregateError,
    process: Object.freeze({ platform: "win32" }),
    require(name) { assert(imports.has(name), name); return dependency; } });
  new vm.Script(fs.readFileSync(path.join(__dirname, "../electron/runtime-supervisor.cjs"), "utf8"),
    { filename: "runtime-supervisor.cjs" }).runInContext(context);
  // No constructor, subprocess, timer, process handle or native identity.
  const supervisor = Object.create(context.module.exports.RuntimeSupervisor.prototype);
  const config = Object.freeze({ mode: "browser-only", releaseVersion: "offline" });
  Object.assign(supervisor, { recoveryDependency: true,
    daemon: Object.freeze({ pid: 1, exitCode: null, signalCode: null, fixtureOnly: true }),
    proxyHealthPayload: () => provider.health() });
  const idle = await supervisor.ownedRuntimeReady(config);
  assert.equal(idle, true, "idle passive readiness must remain available");
  const ack = await provider.request("/admin/shutdown");
  assert.equal(ack.status, 200);
  const pending = await provider.health();
  const passiveReady = await supervisor.ownedRuntimeReady(config);
  supervisor.recoveryDependency = false;
  const normalReady = await supervisor.ownedRuntimeReady(config);
  for (const callback of provider.timers.splice(0)) callback();
  await settle();
  supervisor.recoveryDependency = true;
  const failedReady = await supervisor.ownedRuntimeReady(config);
  console.log("RECOVERY_SHUTDOWN_READINESS", JSON.stringify({ idle, pending, passiveReady,
    normalReady, failedReady, listenerStops: provider.stops(), cleanupCalls: provider.callbacks(),
    scope: "whole original Provider health and supervisor readiness; all external ports offline" }));
  assert.equal(passiveReady, false, "closing Provider must not be certified as a prepared passive dependency");
  assert.equal(normalReady, false);
  assert.equal(failedReady, false);
  assert.equal(provider.stops(), 0);
  assert.equal(provider.callbacks(), 1);
});
