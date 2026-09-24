"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
test("actual setup stop refusal quarantines later ordinary setup entry", async () => {
  const calls = [], primary = Object.freeze(new Error("synthetic pre-setup stop unsettled"));
  const deny = () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); };
  const denied = new Proxy({}, { get: () => deny });
  const context = vm.createContext({
    module: { exports: {} }, Error, AggregateError, Buffer, structuredClone,
    process: Object.freeze({ platform: "win32", env: Object.freeze({}) }),
    setTimeout: deny, clearTimeout: deny,
    require(name) {
      assert(["node:path", "node:fs", "node:os", "node:crypto", "node:child_process",
        "./atomic-file.cjs", "./runtime-command.cjs", "./logging.cjs", "./process-tree.cjs",
        "./codex-binary-authority.cjs", "./codex-cli-launcher.cjs"].includes(name), name);
      return denied;
    },
  });
  // Entire unchanged module, constructor never called. No private map injection.
  new vm.Script(fs.readFileSync(path.join(__dirname, "../electron/runtime.cjs"), "utf8"),
    { filename: "actual-runtime.cjs" }).runInContext(context);
  const host = Object.create(context.module.exports.RuntimeHost.prototype);
  const config = Object.freeze({ browserHost: "launcher", mode: "browser-only" });
  Object.assign(host, {
    active: null, activeChild: null, lifecycleOperation: null,
    codexExecutablePath: null, browserDescriptorPath: "synthetic-memory-only",
    platform: "win32", app: denied,
    captureSetupCheckpoint(snapshot) {
      assert.equal(snapshot.owner, "launcher"); calls.push("capture"); return null;
    },
    async run() { calls.push("command"); throw new Error("UNEXPECTED_COMMAND_DELEGATE"); },
    restoreSetupCheckpoint: deny, restorePreviousRuntime: deny, publishOperation: deny,
    supervisor: {
      readSetupConfig() { calls.push("read-setup"); return config; },
      readConfig() { calls.push("read-config"); return config; },
      async stopForSetup(reason) {
        assert.equal(reason, "setup:core-setup"); calls.push("stop"); throw primary;
      },
      startIfConfigured: deny, prepareExternalMigration: deny,
    },
  });
  // Both calls use the actual ordinary setup wrapper and actual runSetup.
  const first = await host.setupCore().then(() => assert.fail("must reject"), e => e);
  const gate = host.currentOperation(), baselineCalls = [...calls];
  const second = await host.setupCore().then(() => null, e => e);
  let privateFailure;
  try { host.cleanupEphemeralSecrets(); } catch (e) { privateFailure = e; }
  const observation = {
    firstIsPrimary: first === primary, secondRejected: Boolean(second),
    secondIsPrimary: second === primary, privateFailureIsPrimary: privateFailure === primary,
    lifecycleCleared: host.lifecycleOperation === null, gate,
    baselineCalls, newCalls: calls.slice(baselineCalls.length),
    stopCalls: calls.filter(x => x === "stop").length,
    commandCalls: calls.filter(x => x === "command").length,
    explicitNativeActions: 0, businessInputs: 0,
  };
  console.log("SETUP_STOP_REENTRY " + Buffer.from(JSON.stringify(observation)).toString("base64"));
  assert.equal(observation.newCalls.length, 0, "an unproved stop must not authorize another setup stop");
  assert.equal(gate, "previous runtime operation settlement unproved");
  assert(observation.firstIsPrimary && observation.privateFailureIsPrimary);
  assert(observation.secondRejected && observation.lifecycleCleared);
  assert.equal(observation.stopCalls, 1); assert.equal(observation.commandCalls, 0);
});
