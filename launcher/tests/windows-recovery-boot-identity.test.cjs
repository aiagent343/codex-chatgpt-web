const test = require("node:test"), assert = require("node:assert/strict");
const { validateWindowsBootSample } = require("../electron/windows-recovery-boot-identity.cjs");
const { validatePreviousRuntimeExitSample } = require("../electron/windows-recovery-owner-controller.cjs");
const { digest } = require("../electron/recovery-checkpoint.cjs");
const { bootSample } = require("./helpers/windows-boot-fixture.cjs");
// Frozen structured OS evidence, NOT a claim that a synthetic clock change ran.
const frozen = () => ({ ...bootSample(), bootRecordId: 763140,
  bootStartTime: "2026-09-14T17:11:46.5000000Z", cimBootTime: "2026-09-14T17:11:44.2301480Z",
  adjustments: [
    { recordId: 764334, oldTime: "2026-09-15T11:26:45.6277654Z", newTime: "2026-09-15T11:26:43.3580848Z", reason: 1, processId: 8692, processName: "svchost.exe" },
    { recordId: 764337, oldTime: "2026-09-15T11:26:43.3588923Z", newTime: "2026-09-15T11:26:43.3587211Z", reason: 1, processId: 8692, processName: "svchost.exe" },
  ] });
test("frozen calibration reproduces old false reboot and keeps stable event identity", () => {
  const after = frozen(), before = { ...after, cimBootTime: after.bootStartTime, adjustments: [] };
  assert.notEqual(digest({ bootAtMs: Date.parse(before.cimBootTime) }), digest({ bootAtMs: Date.parse(after.cimBootTime) }));
  const a = validateWindowsBootSample(before), b = validateWindowsBootSample(after);
  assert.deepEqual(a, b); assert(Object.isFrozen(b));
  const prior = { servicePid: 1234, bootIdentitySha256: a.bootIdentitySha256 };
  assert.doesNotThrow(() => validatePreviousRuntimeExitSample({ complete: true, queriedPid: 1234, boot: after, processes: [] }, prior));
  assert.throws(() => validatePreviousRuntimeExitSample({ complete: true, queriedPid: 1234, boot: after, processes: [] },
    { ...prior, bootIdentitySha256: digest({ bootAtMs: Date.parse(before.cimBootTime) }) }));
});
test("new boot record or start cannot reuse the prior receipt", () => {
  const old = bootSample(), prior = { servicePid: 42, bootIdentitySha256: validateWindowsBootSample(old).bootIdentitySha256 };
  for (const boot of [{ ...old, bootRecordId: 2 }, { ...old, bootStartTime: "1970-01-01T00:00:00.2000000Z", cimBootTime: "1970-01-01T00:00:00.2000000Z" }])
    assert.throws(() => validatePreviousRuntimeExitSample({ complete: true, queriedPid: 42, boot, processes: [] }, prior));
});
for (const fault of ["missing", "version", "provider", "guid", "channel", "id", "record", "fractional-record", "invalid-date", "zone", "extra", "missing-adjustments", "missing-event", "duplicate", "reordered", "before-boot", "delta-field", "cim-disagreement", "cim-submicrosecond", "too-many", "negative-time"]) {
  test(`boot evidence fails closed: ${fault}`, () => {
    const s = frozen();
    if (fault === "missing") delete s.bootStartTime;
    if (fault === "version") s.version = 1;
    if (fault === "provider") s.provider = "another-provider";
    if (fault === "guid") s.providerGuid = "another-guid";
    if (fault === "channel") s.channel = "Application";
    if (fault === "id") s.eventId = 1;
    if (fault === "record") s.bootRecordId = 0;
    if (fault === "fractional-record") s.bootRecordId = 1.5;
    if (fault === "invalid-date") s.bootStartTime = "2026-02-30T17:11:46.5000000Z";
    if (fault === "zone") s.bootStartTime = s.bootStartTime.replace("Z", "+00:00");
    if (fault === "extra") s.allowClockDrift = true;
    if (fault === "missing-adjustments") s.adjustments = null;
    if (fault === "missing-event") s.adjustments.pop();
    if (fault === "duplicate") s.adjustments.push({ ...s.adjustments[1] });
    if (fault === "reordered") s.adjustments.reverse();
    if (fault === "before-boot") s.adjustments[0].recordId = s.bootRecordId;
    if (fault === "delta-field") delete s.adjustments[0].newTime;
    if (fault === "cim-disagreement") s.cimBootTime = "2026-09-14T17:11:44.2301490Z";
    if (fault === "cim-submicrosecond") s.cimBootTime = "2026-09-14T17:11:44.2301482Z";
    if (fault === "too-many") s.adjustments = Array(257).fill(s.adjustments[0]);
    if (fault === "negative-time") s.bootStartTime = "1969-01-01T00:00:00.0000000Z";
    assert.throws(() => validateWindowsBootSample(s));
  });
}
test("positive clock step and exact microsecond precision are supported without a tolerance", () => {
  const s = bootSample(), original = validateWindowsBootSample(s);
  s.adjustments = [{ recordId: 2, oldTime: "1970-01-01T00:01:00.0000000Z", newTime: "1970-01-01T00:01:05.0000002Z", reason: 1, processId: 4, processName: "" }];
  s.cimBootTime = "1970-01-01T00:00:05.1000000Z";
  assert.deepEqual(validateWindowsBootSample(s), original);
});
const wakeChanges = () => [
  [764810, "2026-09-15T16:04:09.2762877Z", "2026-09-15T16:04:41.5000000Z"],
  [764838, "2026-09-15T16:05:38.1591393Z", "2026-09-15T19:05:38.5000000Z"],
  [764854, "2026-09-15T19:05:45.5068179Z", "2026-09-15T22:05:42.5000000Z"],
  [764872, "2026-09-15T22:05:49.6441312Z", "2026-09-15T22:59:32.5000000Z"],
  [764902, "2026-09-15T23:15:09.1105969Z", "2026-09-15T23:34:57.5000000Z"],
].map(([recordId, oldTime, newTime]) => ({ recordId, oldTime, newTime, reason: 2, processId: 4, processName: "" }));
test("frozen overnight RTC wake events do not shift CIM boot time or reuse another boot", () => {
  const before = frozen(), after = frozen(); after.adjustments.push(...wakeChanges());
  assert.deepEqual(validateWindowsBootSample(before), validateWindowsBootSample(after));
  const wrong = structuredClone(after); for (const row of wrong.adjustments) row.reason = 1;
  assert.throws(() => validateWindowsBootSample(wrong));
  const changed = structuredClone(after); changed.cimBootTime = "2026-09-14T17:11:44.2301490Z";
  assert.throws(() => validateWindowsBootSample(changed));
  assert.throws(() => validatePreviousRuntimeExitSample({ complete: true, queriedPid: 123, boot: after, processes: [] },
    { servicePid: 123, bootIdentitySha256: validateWindowsBootSample({ ...after, bootRecordId: 763139 }).bootIdentitySha256 }));
});
for (const fault of ["reason-missing", "reason-unknown", "reason-string", "pid-missing", "rtc-non-kernel", "rtc-named-process", "bad-time", "duplicate", "extra"]) {
  test(`RTC wake evidence rejects ${fault}`, () => {
    const sample = frozen(), rows = wakeChanges(), row = rows[0];
    sample.adjustments.push(...rows);
    if (fault === "reason-missing") delete row.reason;
    if (fault === "reason-unknown") row.reason = 0;
    if (fault === "reason-string") row.reason = "2";
    if (fault === "pid-missing") delete row.processId;
    if (fault === "rtc-non-kernel") row.processId = 12;
    if (fault === "rtc-named-process") row.processName = "untrusted.exe";
    if (fault === "bad-time") row.oldTime = "invalid";
    if (fault === "duplicate") rows[1].recordId = row.recordId;
    if (fault === "extra") row.ignore = true;
    assert.throws(() => validateWindowsBootSample(sample));
  });
}
test("actual default Windows PowerShell collector binds two OS samples without module repair", { skip: process.platform !== "win32", timeout: 15000 }, async () => {
  const { readWindowsBootEvidence } = require("../electron/windows-recovery-boot-identity.cjs");
  const first = await readWindowsBootEvidence(), second = await readWindowsBootEvidence();
  assert.equal(first.bootIdentitySha256, second.bootIdentitySha256);
  assert.equal(first.evidence.bootRecordId, second.evidence.bootRecordId);
  assert.equal(first.evidence.provider, "Microsoft-Windows-Kernel-General");
  assert(first.bootAtMs > 0);
});
