const test = require("node:test"), assert = require("node:assert/strict");
const { validateWindowsOwnerSample } = require("../electron/windows-recovery-owner-controller.cjs");
const { bootSample } = require("./helpers/windows-boot-fixture.cjs");
const owner = { pid: 42, parentPid: 7, spawnedAfterMs: 1000, executable: "C:\\runtime\\bun.exe",
  args: ["C:\\runtime\\cli.js", "--recovery-dependency", "a b"] };
const request = { servicePid: 42, startedAtMs: 2000, generationSha256: "c".repeat(64) };
const sample = () => ({ complete: true, boot: bootSample(), process: { pid: 42, parentPid: 7,
  createdAtMs: 1100, liveCreatedAtMs: 1100, mainWindowHandle: 0, executable: owner.executable,
  commandLine: 'C:\\runtime\\bun.exe C:\\runtime\\cli.js --recovery-dependency "a b"' } });
test("Windows owner exact sample binds PID/time/argv and keeps command line private", () => {
  const result = validateWindowsOwnerSample(sample(), owner, request);
  assert.equal(result.servicePid, 42); assert.equal(result.serviceCreatedAtMs, 1100);
  assert.equal(result.generationSha256, request.generationSha256); assert.ok(!JSON.stringify(result).includes("runtime"));
});
for (const fault of ["missing", "pid", "parent", "reused", "late", "live-time", "executable", "argv", "window", "boot", "unbalanced"]) {
  test(`Windows owner rejects ${fault}`, () => {
    const v = sample();
    if (fault === "missing") v.complete = false;
    if (fault === "pid") v.process.pid++;
    if (fault === "parent") v.process.parentPid++;
    if (fault === "reused") v.process.createdAtMs = 900;
    if (fault === "late") v.process.createdAtMs = 2100;
    if (fault === "live-time") v.process.liveCreatedAtMs++;
    if (fault === "executable") v.process.executable += "other";
    if (fault === "argv") v.process.commandLine += " extra";
    if (fault === "window") v.process.mainWindowHandle = 1;
    if (fault === "boot") v.boot.bootStartTime = v.boot.cimBootTime = "1970-01-01T00:00:01.5000000Z";
    if (fault === "unbalanced") v.process.commandLine += ' "';
    assert.throws(() => validateWindowsOwnerSample(v, owner, request));
  });
}
