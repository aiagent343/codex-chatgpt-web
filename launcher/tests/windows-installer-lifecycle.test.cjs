const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");

const {
  WindowsInstallerLifecycleError,
  runTrackedWindowsInstaller,
  safeInstallerLifecycleError,
} = require("../electron/windows-installer-lifecycle.cjs");

const INSTALLER = "C:\\candidate\\codex-web-gpt-2.0.3-win-x64.exe";

function row(pid, parentPid, createdAtMs, executablePath = "C:\\candidate\\helper.exe") {
  return { pid, parentPid, createdAtMs, executablePath };
}

function childProcess(pid = 40) {
  const child = new EventEmitter();
  child.pid = pid;
  return child;
}

test("tracked installer waits for exact descendants after the root exits", async () => {
  let clock = 0;
  let spawnCount = 0;
  const evidence = [];
  const child = childProcess();
  const result = await runTrackedWindowsInstaller({
    installerPath: INSTALLER,
    args: ["/S"],
    timeoutMs: 100,
    terminationTimeoutMs: 40,
    pollMs: 10,
    stableAbsentSamples: 2,
    now: () => clock,
    sleep: async delay => {
      clock += delay;
      if (clock === 10) child.emit("close", 0, null);
    },
    spawnImpl: () => { spawnCount += 1; return child; },
    auditProcesses: async () => ({
      queryCompleted: true,
      processes: clock === 0
        ? [row(40, 4, 100, INSTALLER), row(41, 40, 101)]
        : clock === 10 ? [row(41, 40, 101)] : [],
    }),
    terminateIdentities: async () => { throw new Error("must not terminate"); },
    onEvidence: value => evidence.push(value),
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.lifecycleTracked, true);
  assert.equal(result.exactIdentityProved, true);
  assert.equal(result.treeSettled, true);
  assert.equal(result.dispatchCount, 1);
  assert.equal(spawnCount, 1);
  assert.deepEqual(result.trackedIdentities.map(value => [value.pid, value.createdAtMs]), [
    [40, 100], [41, 101],
  ]);
  assert.equal(result.stableAbsentSamples, 2);
  assert.equal(evidence.filter(value => value.type === "installer-dispatched").length, 1);
  assert.equal(evidence.filter(value => value.type === "installer-settled").length, 1);
});

test("tracked installer captures exact root identity immediately after its only dispatch", async () => {
  let clock = 0;
  let captureCount = 0;
  let auditCount = 0;
  let spawnCount = 0;
  const order = [];
  const evidence = [];
  const child = childProcess();
  const result = await runTrackedWindowsInstaller({
    installerPath: INSTALLER,
    args: ["/S"],
    timeoutMs: 100,
    terminationTimeoutMs: 40,
    pollMs: 10,
    stableAbsentSamples: 2,
    now: () => clock,
    sleep: async delay => { clock += delay; },
    spawnImpl: () => { spawnCount += 1; return child; },
    captureRootIdentity: async input => {
      captureCount += 1;
      order.push(`capture:${input.phase}:${input.rootPid}`);
      return {
        queryCompleted: true,
        auditScope: "installer-root-identity-only",
        requestedPid: 40,
        present: true,
        process: row(40, 4, 100, INSTALLER),
      };
    },
    auditProcesses: async () => {
      auditCount += 1;
      order.push(`audit:${auditCount}`);
      if (auditCount === 1) {
        child.emit("close", 0, null);
        return { queryCompleted: true, processes: [
          row(40, 4, 100, INSTALLER), row(41, 40, 101),
        ] };
      }
      return { queryCompleted: true, processes: [] };
    },
    terminateIdentities: async () => { throw new Error("must not terminate"); },
    onEvidence: value => evidence.push(value),
  });
  assert.equal(spawnCount, 1);
  assert.equal(captureCount, 1);
  assert.deepEqual(order.slice(0, 2), ["capture:installer-root-identity:40", "audit:1"]);
  assert.equal(result.installerIdentity.pid, 40);
  assert.equal(result.installerIdentity.createdAtMs, 100);
  assert.deepEqual(result.trackedIdentities.map(value => value.pid), [40, 41]);
  assert.equal(evidence.filter(value => value.type === "installer-dispatched").length, 1);
  assert.equal(evidence.filter(value => value.type === "installer-root-identity-captured").length, 1);
});

test("root capture timeout fails closed after one dispatch and before broad lifecycle sampling", async () => {
  let spawnCount = 0;
  let auditCount = 0;
  const child = childProcess();
  await assert.rejects(runTrackedWindowsInstaller({
    installerPath: INSTALLER,
    args: ["/S"],
    timeoutMs: 100,
    terminationTimeoutMs: 40,
    pollMs: 10,
    spawnImpl: () => { spawnCount += 1; return child; },
    captureRootIdentity: async () => {
      const error = new Error("private");
      error.code = "ETIMEDOUT";
      error.details = { elapsedMs: 10_001, timeoutMs: 10_000 };
      throw error;
    },
    auditProcesses: async () => { auditCount += 1; return { queryCompleted: true, processes: [] }; },
    terminateIdentities: async () => ({ terminated: true }),
  }), error => {
    const safe = safeInstallerLifecycleError(error);
    assert.equal(safe.code, "installer_process_audit_failed");
    assert.equal(safe.details.dispatchCount, 1);
    assert.equal(safe.details.auditPhase, "installer-root-identity");
    assert.equal(safe.details.adapterCode, "ETIMEDOUT");
    assert.equal(safe.details.adapterElapsedMs, 10_001);
    assert.equal(safe.details.adapterTimeoutMs, 10_000);
    assert.equal(JSON.stringify(safe).includes("private"), false);
    return true;
  });
  assert.equal(spawnCount, 1);
  assert.equal(auditCount, 0);
});

test("root capture rejects PID reuse or executable mismatch without a second dispatch", async () => {
  let spawnCount = 0;
  for (const process of [
    row(41, 4, 100, INSTALLER),
    row(40, 4, 100, "C:\\Windows\\other.exe"),
  ]) {
    const child = childProcess();
    await assert.rejects(runTrackedWindowsInstaller({
      installerPath: INSTALLER,
      args: ["/S"],
      timeoutMs: 100,
      terminationTimeoutMs: 40,
      pollMs: 10,
      spawnImpl: () => { spawnCount += 1; return child; },
      captureRootIdentity: async () => ({
        queryCompleted: true,
        auditScope: "installer-root-identity-only",
        requestedPid: 40,
        present: true,
        process,
      }),
      auditProcesses: async () => ({ queryCompleted: true, processes: [] }),
      terminateIdentities: async () => ({ terminated: true }),
    }), error => error.code === "installer_identity_unproved" && error.details.dispatchCount === 1);
  }
  assert.equal(spawnCount, 2);
});

test("tracked installer remains bounded beyond four identity-only lifecycle samples", async () => {
  let clock = 0;
  let spawnCount = 0;
  const phases = [];
  const child = childProcess();
  const result = await runTrackedWindowsInstaller({
    installerPath: INSTALLER,
    args: ["/S"],
    timeoutMs: 120,
    terminationTimeoutMs: 40,
    pollMs: 10,
    stableAbsentSamples: 2,
    now: () => clock,
    sleep: async delay => {
      clock += delay;
      if (clock === 50) child.emit("close", 0, null);
    },
    spawnImpl: () => { spawnCount += 1; return child; },
    auditProcesses: async input => {
      phases.push(input.phase);
      return {
        queryCompleted: true,
        auditScope: "process-identity-only",
        processes: clock < 50
          ? [row(40, 4, 100, INSTALLER), row(41, 40, 101)]
          : [],
      };
    },
    terminateIdentities: async () => { throw new Error("must not terminate"); },
  });
  assert.equal(result.treeSettled, true);
  assert.equal(result.auditSamples, 7);
  assert.equal(result.stableAbsentSamples, 2);
  assert.equal(phases.length, 7);
  assert.equal(phases.every(phase => phase === "installer-running"), true);
  assert.equal(spawnCount, 1);
});

test("natural exit gets one bounded settlement audit when the deadline follows the first absent sample", async () => {
  let clock = 0;
  let auditCount = 0;
  let terminateCount = 0;
  const child = childProcess();
  const evidence = [];
  const result = await runTrackedWindowsInstaller({
    installerPath: INSTALLER,
    args: ["/S"],
    timeoutMs: 100,
    terminationTimeoutMs: 30,
    pollMs: 10,
    stableAbsentSamples: 2,
    now: () => clock,
    sleep: async delay => { clock += delay; },
    spawnImpl: () => child,
    captureRootIdentity: async () => ({
      queryCompleted: true,
      auditScope: "installer-root-identity-only",
      requestedPid: 40,
      present: true,
      process: row(40, 4, 100, INSTALLER),
    }),
    auditProcesses: async input => {
      auditCount += 1;
      clock += 50;
      if (auditCount === 2) child.emit("close", 0, null);
      return {
        queryCompleted: true,
        processes: auditCount === 1 ? [row(40, 4, 100, INSTALLER)] : [],
        phase: input.phase,
      };
    },
    terminateIdentities: async () => {
      terminateCount += 1;
      throw new Error("must not terminate an already absent installer tree");
    },
    onEvidence: value => evidence.push(value),
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.treeSettled, true);
  assert.equal(result.stableAbsentSamples, 2);
  assert.equal(result.auditSamples, 3);
  assert.equal(auditCount, 3);
  assert.equal(terminateCount, 0);
  assert.deepEqual(evidence.filter(value => value.type === "installer-process-tree-sample")
    .map(value => value.phase), [
    "installer-running", "installer-running", "installer-timeout-settlement",
  ]);
  assert.equal(evidence.filter(value => value.type === "installer-settled").length, 1);
});

test("natural exit completes three stable absence samples even when every complete audit exceeds the settlement wall clock", async () => {
  let clock = 0;
  let auditCount = 0;
  let spawnCount = 0;
  let terminateCount = 0;
  const child = childProcess();
  const evidence = [];
  const result = await runTrackedWindowsInstaller({
    installerPath: INSTALLER,
    args: ["/S"],
    timeoutMs: 180,
    terminationTimeoutMs: 30,
    pollMs: 10,
    stableAbsentSamples: 3,
    now: () => clock,
    sleep: async delay => { clock += delay; },
    spawnImpl: () => { spawnCount += 1; return child; },
    captureRootIdentity: async () => ({
      queryCompleted: true,
      auditScope: "installer-root-identity-only",
      requestedPid: 40,
      present: true,
      process: row(40, 4, 100, INSTALLER),
    }),
    auditProcesses: async () => {
      auditCount += 1;
      clock += 55;
      if (auditCount === 3) child.emit("close", 0, null);
      return {
        queryCompleted: true,
        processes: auditCount < 3 ? [row(40, 4, 100, INSTALLER)] : [],
      };
    },
    terminateIdentities: async () => {
      terminateCount += 1;
      throw new Error("must not terminate a naturally exited installer tree");
    },
    onEvidence: value => evidence.push(value),
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stableAbsentSamples, 3);
  assert.equal(result.auditSamples, 5);
  assert.equal(auditCount, 5);
  assert.equal(spawnCount, 1);
  assert.equal(terminateCount, 0);
  assert.deepEqual(evidence.filter(value => value.type === "installer-process-tree-sample")
    .map(value => value.phase), [
    "installer-running", "installer-running", "installer-running",
    "installer-timeout-settlement", "installer-timeout-settlement",
  ]);
  assert.equal(evidence.filter(value => value.type === "installer-settled").length, 1);
});

test("first-seen orphan after parent exit is quarantined without automatic termination", async () => {
  let clock = 0;
  let auditCount = 0;
  let terminated = false;
  let terminateCount = 0;
  const child = childProcess();
  await assert.rejects(runTrackedWindowsInstaller({
    installerPath: INSTALLER,
    args: ["/S"],
    timeoutMs: 100,
    terminationTimeoutMs: 40,
    pollMs: 10,
    stableAbsentSamples: 2,
    now: () => clock,
    sleep: async delay => { clock += delay; },
    spawnImpl: () => child,
    captureRootIdentity: async () => ({
      queryCompleted: true,
      auditScope: "installer-root-identity-only",
      requestedPid: 40,
      present: true,
      process: row(40, 4, 100, INSTALLER),
    }),
    auditProcesses: async () => {
      auditCount += 1;
      clock += terminated ? 5 : 50;
      if (auditCount === 2) child.emit("close", 0, null);
      if (terminated) return { queryCompleted: true, processes: [] };
      if (auditCount === 1) return { queryCompleted: true, processes: [row(40, 4, 100, INSTALLER)] };
      if (auditCount === 2) return { queryCompleted: true, processes: [] };
      return { queryCompleted: true, processes: [row(41, 40, 101)] };
    },
    terminateIdentities: async identities => {
      terminateCount += 1;
      assert.deepEqual(identities.map(value => value.pid), [41]);
      terminated = true;
      return { terminated: true };
    },
  }), error => {
    assert.equal(error.code, "installer_tree_lineage_unproved");
    assert.equal(error.details.terminationCompleted, false);
    assert.equal(error.details.lineageUnproved, true);
    assert.deepEqual(error.details.unprovedIdentities.map(value => value.pid), [41]);
    return true;
  });
  assert.equal(terminateCount, 0);
});

test("a nonzero natural exit proves the tree settled before returning an install failure", async () => {
  let clock = 0;
  let auditCount = 0;
  let terminateCount = 0;
  const child = childProcess();
  await assert.rejects(runTrackedWindowsInstaller({
    installerPath: INSTALLER,
    args: ["/S"],
    timeoutMs: 100,
    terminationTimeoutMs: 30,
    pollMs: 10,
    stableAbsentSamples: 2,
    now: () => clock,
    sleep: async delay => { clock += delay; },
    spawnImpl: () => child,
    captureRootIdentity: async () => ({
      queryCompleted: true,
      auditScope: "installer-root-identity-only",
      requestedPid: 40,
      present: true,
      process: row(40, 4, 100, INSTALLER),
    }),
    auditProcesses: async () => {
      auditCount += 1;
      clock += 50;
      if (auditCount === 2) child.emit("close", 7, null);
      return { queryCompleted: true, processes: auditCount === 1
        ? [row(40, 4, 100, INSTALLER)] : [] };
    },
    terminateIdentities: async () => {
      terminateCount += 1;
      throw new Error("must not terminate an already absent installer tree");
    },
  }), error => {
    assert.equal(error.code, "installer_failed");
    assert.equal(error.details.exitCode, 7);
    assert.equal(error.details.terminationAttempted, false);
    assert.equal(error.details.terminationCompleted, true);
    assert.equal(error.details.stableAbsentSamples, 2);
    return true;
  });
  assert.equal(auditCount, 3);
  assert.equal(terminateCount, 0);
});

test("lifecycle exposes bounded adapter timing when a process identity sample fails", async () => {
  const child = childProcess();
  let auditCount = 0;
  let terminateCount = 0;
  await assert.rejects(runTrackedWindowsInstaller({
    installerPath: INSTALLER,
    args: ["/S"],
    timeoutMs: 100,
    terminationTimeoutMs: 40,
    pollMs: 10,
    spawnImpl: () => child,
    captureRootIdentity: async () => ({
      queryCompleted: true,
      auditScope: "installer-root-identity-only",
      requestedPid: 40,
      present: true,
      process: row(40, 4, 100, INSTALLER),
    }),
    auditProcesses: async () => {
      auditCount += 1;
      if (auditCount === 1) {
        const error = new Error("Bearer private-token");
        error.code = "ETIMEDOUT";
        error.details = {
          elapsedMs: 5_001,
          timeoutMs: 5_000,
          terminationAttempted: true,
          terminationCompleted: true,
          childExitObserved: true,
        };
        throw error;
      }
      return { queryCompleted: true, processes: [] };
    },
    terminateIdentities: async identities => {
      terminateCount += 1;
      assert.deepEqual(identities.map(value => value.pid), [40]);
      return { terminated: true };
    },
  }), error => {
    assert.equal(error.code, "installer_process_audit_failed");
    const safe = safeInstallerLifecycleError(error);
    assert.equal(safe.details.auditPhase, "installer-running");
    assert.equal(safe.details.adapterCode, "ETIMEDOUT");
    assert.equal(safe.details.adapterElapsedMs, 5_001);
    assert.equal(safe.details.adapterTimeoutMs, 5_000);
    assert.equal(safe.details.adapterTerminationAttempted, true);
    assert.equal(safe.details.adapterTerminationCompleted, true);
    assert.equal(safe.details.adapterChildExitObserved, true);
    assert.equal(safe.details.terminationAttempted, true);
    assert.equal(safe.details.terminationCompleted, true);
    assert.equal(JSON.stringify(safe).includes("private-token"), false);
    return true;
  });
  assert.equal(terminateCount, 1);
  assert.equal(auditCount, 3);
});

test("repeated audit failure blocks rollback safety when installer absence cannot be proved", async () => {
  const child = childProcess();
  let terminateCount = 0;
  await assert.rejects(runTrackedWindowsInstaller({
    installerPath: INSTALLER,
    args: ["/S"],
    timeoutMs: 100,
    terminationTimeoutMs: 40,
    pollMs: 10,
    spawnImpl: () => child,
    captureRootIdentity: async () => ({
      queryCompleted: true,
      auditScope: "installer-root-identity-only",
      requestedPid: 40,
      present: true,
      process: row(40, 4, 100, INSTALLER),
    }),
    auditProcesses: async () => {
      const error = new Error("private");
      error.code = "ETIMEDOUT";
      error.details = { elapsedMs: 15_001, timeoutMs: 15_000 };
      throw error;
    },
    terminateIdentities: async identities => {
      terminateCount += 1;
      assert.deepEqual(identities.map(value => value.pid), [40]);
      return { terminated: true };
    },
  }), error => {
    assert.equal(error.code, "installer_tree_termination_failed");
    const safe = safeInstallerLifecycleError(error);
    assert.equal(safe.details.terminationAttempted, true);
    assert.equal(safe.details.terminationCompleted, false);
    return true;
  });
  assert.equal(terminateCount, 1);
});

test("timeout terminates the exact tracked tree once and preserves bounded evidence", async () => {
  let clock = 0;
  let terminated = false;
  let terminateCount = 0;
  const child = childProcess();
  await assert.rejects(runTrackedWindowsInstaller({
    installerPath: INSTALLER,
    args: ["/S"],
    timeoutMs: 20,
    terminationTimeoutMs: 30,
    pollMs: 10,
    now: () => clock,
    sleep: async delay => { clock += delay; },
    spawnImpl: () => child,
    auditProcesses: async () => ({ queryCompleted: true, processes: terminated ? [] : [
      row(40, 4, 100, INSTALLER), row(41, 40, 101), row(42, 41, 102),
    ] }),
    terminateIdentities: async identities => {
      terminateCount += 1;
      assert.deepEqual(identities.map(value => value.pid), [42, 41, 40]);
      terminated = true;
      return { terminated: true };
    },
  }), error => {
    assert.equal(error.code, "installer_exit_timeout");
    const safe = safeInstallerLifecycleError(error);
    assert.equal(safe.details.dispatchCount, 1);
    assert.equal(safe.details.terminationAttempted, true);
    assert.equal(safe.details.terminationCompleted, true);
    assert.deepEqual(safe.details.trackedIdentities.map(value => value.pid), [40, 41, 42]);
    assert.equal(JSON.stringify(safe).includes("candidate\\"), false);
    return true;
  });
  assert.equal(terminateCount, 1);
});

test("PID reuse is not treated as the original installer identity", async () => {
  let clock = 0;
  const child = childProcess();
  const result = await runTrackedWindowsInstaller({
    installerPath: INSTALLER,
    args: ["/S"],
    timeoutMs: 50,
    terminationTimeoutMs: 20,
    pollMs: 10,
    now: () => clock,
    sleep: async delay => {
      clock += delay;
      if (clock === 10) child.emit("close", 0, null);
    },
    spawnImpl: () => child,
    auditProcesses: async () => ({ queryCompleted: true, processes: clock === 0
      ? [row(40, 4, 100, INSTALLER)] : [row(40, 7, 999, "C:\\Windows\\other.exe")] }),
    terminateIdentities: async () => ({ terminated: true }),
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.trackedIdentities.map(value => value.createdAtMs), [100]);
});

test("an installer that exits before exact identity proof fails closed", async () => {
  let clock = 0;
  const child = childProcess();
  await assert.rejects(runTrackedWindowsInstaller({
    installerPath: INSTALLER,
    args: ["/S"],
    timeoutMs: 50,
    terminationTimeoutMs: 20,
    pollMs: 10,
    now: () => clock,
    sleep: async delay => { clock += delay; child.emit("close", 0, null); },
    spawnImpl: () => child,
    auditProcesses: async () => ({ queryCompleted: true, processes: [] }),
    terminateIdentities: async () => ({ terminated: true }),
  }), error => error.code === "installer_identity_unproved"
    && error.details.dispatchCount === 1);
});

test("unproved termination fails closed and never dispatches a second installer", async () => {
  let clock = 0;
  let spawnCount = 0;
  const child = childProcess();
  await assert.rejects(runTrackedWindowsInstaller({
    installerPath: INSTALLER,
    args: ["/S"],
    timeoutMs: 10,
    terminationTimeoutMs: 10,
    pollMs: 5,
    now: () => clock,
    sleep: async delay => { clock += delay; },
    spawnImpl: () => { spawnCount += 1; return child; },
    auditProcesses: async () => ({ queryCompleted: true, processes: [row(40, 4, 100, INSTALLER)] }),
    terminateIdentities: async () => ({ terminated: false }),
  }), error => error.code === "installer_tree_termination_failed");
  assert.equal(spawnCount, 1);
});

test("lifecycle sanitizer drops messages, paths, and unknown fields", () => {
  const secret = "Bearer private-token";
  const error = new WindowsInstallerLifecycleError("installer_exit_timeout", secret, {
    installerName: "setup.exe",
    timeoutMs: 180000,
    dispatchCount: 1,
    terminationAttempted: true,
    terminationCompleted: true,
    rootIdentity: row(40, 4, 100, `C:\\${secret}`),
    trackedIdentities: [row(40, 4, 100, `C:\\${secret}`)],
    authorization: secret,
  });
  const safe = safeInstallerLifecycleError(error);
  assert.equal(safe.code, "installer_exit_timeout");
  assert.equal(safe.details.installerName, "setup.exe");
  assert.equal(JSON.stringify(safe).includes(secret), false);
  assert.equal(safeInstallerLifecycleError(new Error(secret)).code, "installer_adapter_error");
});
