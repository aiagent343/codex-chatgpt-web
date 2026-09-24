const test = require("node:test"), assert = require("node:assert/strict");
const { ownerNeed, atOwnerStage, ownerFailureDiagnostic, ownerCommandEvidence } = require("../electron/recovery-owner-diagnostics.cjs");
const { validateWindowsOwnerSample } = require("../electron/windows-recovery-owner-controller.cjs");
const { bootSample } = require("./helpers/windows-boot-fixture.cjs");
const owner = { pid: 42, parentPid: 7, spawnedAfterMs: 1000, executable: "C:\\runtime\\bun.exe",
  args: ["C:\\runtime\\cli.js", "secret-token-never-record"] };
const request = { servicePid: 42, startedAtMs: 2000, generationSha256: "c".repeat(64) };
const sample = () => ({ complete: true, boot: bootSample(), process: { pid: 42, parentPid: 7,
  createdAtMs: 1100, liveCreatedAtMs: 1100, mainWindowHandle: 0, executable: owner.executable,
  commandLine: 'C:\\runtime\\bun.exe C:\\runtime\\cli.js secret-token-never-record' } });
const faults = {
  SAMPLE_INCOMPLETE: v => { v.complete = false; },
  BOOT_INVALID: v => { v.boot = {}; },
  PROCESS_ABSENT: v => { delete v.process; },
  PID_MISMATCH: v => { v.process.pid++; },
  PARENT_MISMATCH: v => { v.process.parentPid++; },
  CREATION_BEFORE_SPAWN: v => { v.process.createdAtMs = 900; },
  CREATION_AFTER_REQUEST: v => { v.process.createdAtMs = 2100; },
  CREATION_INVALID: v => { v.process.createdAtMs = 1100.5; },
  LIVE_CREATION_MISMATCH: v => { v.process.liveCreatedAtMs++; },
  VISIBLE_WINDOW: v => { v.process.mainWindowHandle = 1; },
  EXECUTABLE_MISMATCH: v => { v.process.executable += "-secret"; },
  ARGV_PARSE: v => { v.process.commandLine += ' "'; },
  ARGV_MISMATCH: v => { v.process.commandLine += " extra-secret"; },
};
for (const [reason, mutate] of Object.entries(faults)) test("sanitized owner branch: " + reason, () => {
  const v = sample(); mutate(v);
  assert.throws(() => atOwnerStage("OS_SAMPLE_VALIDATE", () => validateWindowsOwnerSample(v, owner, request)), error => {
    assert.deepEqual(ownerFailureDiagnostic(error), { stage: "OS_SAMPLE_VALIDATE", reason });
    assert.equal(error.message, "Windows recovery owner confirmation failed closed");
    assert(!JSON.stringify(error).includes("secret")); return true;
  });
});
test("diagnostics preserve passing owner identity; no new permission", () => {
  const value = validateWindowsOwnerSample(sample(), owner, request);
  assert.equal(value.servicePid, 42); assert.equal(value.productionPermission, undefined);
  assert(!JSON.stringify(value).includes("secret"));
});
test("nested async collection keeps the precise inner stage and rejects", async () => {
  await assert.rejects(atOwnerStage("CHECKPOINT_COLLECTION", async () => atOwnerStage("OS_COMMAND_RESULT",
    async () => ownerNeed(false, "COMMAND_TIMEOUT"))), error => {
    assert.deepEqual(ownerFailureDiagnostic(error), { stage: "OS_COMMAND_RESULT", reason: "COMMAND_TIMEOUT" });
    return true;
  });
});
test("foreign error data cannot forge diagnostic stage/reason or leak", () => {
  for (const foreign of [Object.assign(Error("SECRET argv/env"), { stage: "SECRET", reason: "COMMAND_TIMEOUT", details: "SECRET" }),
    "SECRET", null, new SyntaxError("SECRET JSON"), Object.assign(Error("SECRET"), { code: "EACCES" })]) {
    try { atOwnerStage("CONFIRMATION_PUBLISH", () => { throw foreign; }); } catch (e) {
      const v = ownerFailureDiagnostic(e);
      assert.equal(v.stage, "CONFIRMATION_PUBLISH");
      assert.notEqual(v.reason, "COMMAND_TIMEOUT"); assert(!JSON.stringify(v).includes("SECRET"));
    }
  }
});
test("command evidence includes bounded metrics but no raw output, args, env or PID", () => {
  const e = ownerCommandEvidence({ status: 1, stdout: '{"ownerDiagnosticVersion":1,"failed":true,"stage":"BOOT_QUERY"}',
    stderr: "SECRET", args: ["SECRET"], env: { SECRET: "x" }, processId: 99,
    timedOut: true, outputExceeded: true, elapsedMs: 6001, stdoutBytes: 90, stderrBytes: 100,
    terminationAttempted: true, terminationCompleted: false, childExitObserved: true });
  assert.deepEqual(e, { queryStage: "BOOT_QUERY", status: 1, timedOut: true, outputExceeded: true, elapsedMs: 6001,
    stdoutBytes: 90, stderrBytes: 100, terminationAttempted: true, terminationCompleted: false, childExitObserved: true });
  assert(Object.isFrozen(e)); assert(!JSON.stringify(e).includes("SECRET"));
});
test("unknown/extra/oversized query labels and metrics stay non-authoritative", () => {
  for (const stdout of ['{"ownerDiagnosticVersion":1,"failed":true,"stage":"SECRET"}',
    '{"ownerDiagnosticVersion":1,"failed":true,"stage":"BOOT_QUERY","secret":"x"}', "SECRET".repeat(1000)]) {
    const e = ownerCommandEvidence({ stdout, status: 1, elapsedMs: Infinity, stdoutBytes: -1, stderrBytes: "SECRET" });
    assert.equal(e.queryStage, null); assert.equal(e.elapsedMs, null); assert.equal(e.stdoutBytes, null);
    assert.equal(e.stderrBytes, null); assert(!JSON.stringify(e).includes("SECRET"));
  }
});
