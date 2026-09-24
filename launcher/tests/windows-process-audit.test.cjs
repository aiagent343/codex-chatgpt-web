const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const {
  createWindowsInstallerLifecycleAuditAdapter,
  createWindowsInstallerRootIdentityCaptureAdapter,
  createWindowsProcessAuditAdapter,
  processIdentityAuditPowerShellScript,
  processRootIdentityAuditPowerShellScript,
  runBoundedCommand,
  runBoundedWindowsProcessIdentityAudit,
  runBoundedWindowsProcessRootIdentityAudit,
  runBoundedWindowsProcessAudit,
  processAuditPowerShellScript,
  terminateExactProcessIdentities,
  validateAuditResult,
} = require("../electron/windows-process-audit.cjs");
const { runWindowsInstallTransaction } = require("../electron/windows-install-controller.cjs");

const roots = ["C:\\Program Files\\Zhiluopan", "C:\\Users\\PC\\.codex-chatgpt-web\\versions\\2.0.3-win32-x64"];
const markers = ["C:\\Users\\PC\\AppData\\Local\\ZhiluopanAI\\ModelBrowserProfile"];
const modules = ["C:\\Program Files\\Zhiluopan\\Zhiluopan.exe", "C:\\Program Files\\Zhiluopan\\d3dcompiler_47.dll"];
const auditValue = () => ({
  queryCompleted: true,
  moduleAuditComplete: true,
  moduleAuditScope: "owned-processes-plus-exact-rename-round-trip",
  stageTimings: { cimMs: 1, ownedWindowMs: 2, ownedModuleMs: 3, serializationMs: 1, totalMs: 7 },
  processCount: 2,
  ownedProcessCount: 1,
  processes: [
    { pid: 10, parentPid: 1, createdAtMs: 100, executablePath: roots[0], commandLine: "", modules: [], mainWindowHandle: 0 },
    { pid: 20, parentPid: 1, createdAtMs: 100, executablePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", commandLine: markers[0], modules: [], mainWindowHandle: 0 },
  ],
});
const identityAuditValue = () => ({
  queryCompleted: true,
  auditScope: "process-identity-only",
  stageTimings: { cimMs: 2, serializationMs: 1, totalMs: 3 },
  processCount: 2,
  processes: [
    { pid: 40, parentPid: 4, createdAtMs: 100, executablePath: "C:\\candidate\\installer.exe" },
    { pid: 41, parentPid: 40, createdAtMs: 101, executablePath: "C:\\candidate\\helper.exe" },
  ],
});

function emptyOwnedAudit() {
  return { ...auditValue(), ownedProcessCount: 0, processCount: 1,
    processes: [{ pid: 50, parentPid: 1, createdAtMs: 500,
      executablePath: "C:\\Windows\\explorer.exe", commandLine: "explorer.exe", modules: [], mainWindowHandle: 0 }] };
}

test("completed process audit accepts proved zero owned processes after quiescence", () => {
  const result = validateAuditResult(emptyOwnedAudit());
  assert.equal(result.ownedProcessCount, 0);
  assert.equal(result.processCount, 1);
  assert.equal(result.moduleAuditScope, "owned-processes-plus-exact-rename-round-trip");
  assert.equal(Object.isFrozen(result.processes), true);
});

test("zero owned processes never masks incomplete, empty or malformed OS evidence", () => {
  for (const change of [
    { queryCompleted: false }, { moduleAuditComplete: false }, { moduleAuditScope: "unknown" },
    { ownedProcessCount: -1 }, { ownedProcessCount: undefined }, { ownedProcessCount: 0.5 },
    { ownedProcessCount: 2 }, { processCount: 0, processes: [] }, { processCount: 2 },
    { processes: [{ ...emptyOwnedAudit().processes[0], pid: 0 }] },
    { processes: [{ ...emptyOwnedAudit().processes[0], modules: ["relative.dll"] }] },
  ]) assert.throws(() => validateAuditResult({ ...emptyOwnedAudit(), ...change }),
    error => error.code === "process_audit_incomplete");
});

test("real Windows collector proves an absent isolated process namespace without stopping anything", {
  skip: process.platform !== "win32",
}, async () => {
  const root = path.join(os.tmpdir(), `zhiluopan-absent-process-${randomUUID()}`);
  const value = await runBoundedWindowsProcessAudit({
    powershellExecutable: process.env.ZHILUOPAN_REAL_PROCESS_AUDIT_POWERSHELL ?? "powershell.exe",
    ownedExecutableRoots: [root], preservedCommandMarkers: [path.join(root, "ModelBrowserProfile")],
    requiredModulePaths: [path.join(root, "Codex Web GPT.exe"), path.join(root, "d3dcompiler_47.dll")],
    phase: "isolated-absent-namespace", timeoutMs: 15000,
  });
  assert.equal(value.queryCompleted, true);
  assert.equal(value.moduleAuditComplete, true);
  assert.equal(value.ownedProcessCount, 0);
  assert.ok(value.processCount > 0);
  assert.ok(value.processes.every(row => row.modules.length === 0 && row.mainWindowHandle === 0));
});

test("PowerShell process audit limits module enumeration to owned processes and binds exact rename scope", () => {
  const script = processAuditPowerShellScript();
  assert.match(script, /Get-CimInstance Win32_Process/);
  assert.equal((script.match(/foreach\(\$pidValue in @\(\$owned\.Keys\)\)/g) ?? []).length, 2);
  assert.match(script, /owned-processes-plus-exact-rename-round-trip/);
  assert.equal((script.match(/\$live\.Modules/g) ?? []).length, 1);
  assert.match(script, /\$recordModules=\[object\[\]\]@\(\)/);
  assert.match(script, /\$recordModules=\[object\[\]\]@\(\$modulesByPid\[\$pidValue\]\)/);
  assert.match(script, /modules=\$recordModules/);
  assert.doesNotMatch(script, /modules=if\(/);
  for (const value of [...roots, ...markers, ...modules]) assert.equal(script.includes(value), false);
});

test("PowerShell 5.1 empty, singleton, and plural module shapes normalize to frozen arrays", async () => {
  const legacy = auditValue();
  legacy.processes = [
    { ...legacy.processes[0], modules: {} },
    { ...legacy.processes[1], modules: modules[0] },
    { pid: 30, parentPid: 1, createdAtMs: 300, executablePath: roots[1], commandLine: "runtime", modules, mainWindowHandle: 0 },
  ];
  legacy.processCount = legacy.processes.length;
  const value = await runBoundedWindowsProcessAudit({
    ownedExecutableRoots: roots,
    preservedCommandMarkers: markers,
    requiredModulePaths: modules,
    runCommand: async () => ({
      stdout: JSON.stringify(legacy), stderr: "", stdoutBytes: 1, stderrBytes: 0,
      status: 0, signal: null, timedOut: false, outputExceeded: false,
      processId: 41, processStartedAt: "2026-09-09T00:00:00.000Z", elapsedMs: 8,
    }),
  });
  assert.deepEqual(value.processes.map(process => process.modules), [[], [modules[0]], modules]);
  assert.equal(Object.isFrozen(value), true);
  assert.equal(Object.isFrozen(value.processes), true);
  assert.equal(value.processes.every(process => Object.isFrozen(process) && Object.isFrozen(process.modules)), true);
});

test("all Windows process collectors emit UTF-8 to match the bounded byte decoder", () => {
  for (const script of [processAuditPowerShellScript(), processIdentityAuditPowerShellScript(), processRootIdentityAuditPowerShellScript()]) {
    assert.match(script, /\[Console\]::OutputEncoding=\[Text\.UTF8Encoding\]::new\(\$false\)/);
    assert.ok(script.indexOf("[Console]::OutputEncoding") < script.indexOf("Get-CimInstance"));
  }
});

test("real Windows audit preserves a Chinese ownership marker and settles its exact inert child", {
  skip: process.platform !== "win32",
}, async () => {
  const marker = `智罗盘进程归属-${randomUUID()}`;
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", marker], { windowsHide: true, stdio: "ignore" });
  try {
    const result = await runBoundedWindowsProcessAudit({
      powershellExecutable: process.env.ZHILUOPAN_REAL_PROCESS_AUDIT_POWERSHELL ?? "powershell.exe",
      ownedExecutableRoots: [path.join(os.tmpdir(), marker)], preservedCommandMarkers: [marker],
      requiredModulePaths: [process.execPath], phase: "unicode-owned-command", timeoutMs: 15000,
    });
    const owner = result.processes.find(row => row.pid === child.pid);
    assert.ok(owner);
    assert.ok(owner.commandLine.includes(marker));
    assert.equal(owner.mainWindowHandle, 0);
    assert.equal(path.normalize(owner.executablePath).toLowerCase(), path.normalize(process.execPath).toLowerCase());
    assert.ok(owner.modules.every(value => !value.includes("\ufffd")));
  } finally {
    // The retained ChildProcess handle is this test's only child; never kill by name.
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once("exit", resolve));
      child.kill();
      await exited;
    }
  }
});

test("module collection normalization rejects ambiguous, unsafe, and oversized process audit rows", () => {
  const base = auditValue();
  const invalidModules = [undefined, null, { 0: modules[0] }, [42], ["relative.dll"], Array(513).fill(modules[0])];
  for (const moduleValue of invalidModules) {
    const candidate = structuredClone(base);
    if (moduleValue === undefined) delete candidate.processes[0].modules;
    else candidate.processes[0].modules = moduleValue;
    assert.throws(() => validateAuditResult(candidate), error => {
      assert.equal(error.code, "process_audit_incomplete");
      return true;
    });
  }
  const duplicate = structuredClone(base);
  duplicate.processes[1].pid = duplicate.processes[0].pid;
  assert.throws(() => validateAuditResult(duplicate), error => error.code === "process_audit_incomplete");
  const invalidIdentity = structuredClone(base);
  invalidIdentity.processes[0].pid = 0;
  assert.throws(() => validateAuditResult(invalidIdentity), error => error.code === "process_audit_incomplete");
  const oversized = structuredClone(base);
  oversized.processCount = 16_385;
  oversized.processes = Array.from({ length: oversized.processCount }, (_, index) => ({
    pid: index + 1, parentPid: 0, createdAtMs: index, executablePath: "", commandLine: "", modules: {}, mainWindowHandle: 0,
  }));
  assert.throws(() => validateAuditResult(oversized), error => error.code === "process_audit_incomplete");
});

test("installer lifecycle audit script reads only process identity fields and never enumerates modules", () => {
  const script = processIdentityAuditPowerShellScript();
  assert.match(script, /Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,ExecutablePath/);
  assert.match(script, /auditScope='process-identity-only'/);
  assert.doesNotMatch(script, /Get-Process/);
  assert.doesNotMatch(script, /\.Modules/);
  assert.doesNotMatch(script, /CommandLine/);
  assert.doesNotMatch(script, /ZHILUOPAN_PROCESS_AUDIT_CONTRACT_B64/);
});

test("installer root identity script targets one PID without broad process or module inspection", () => {
  const script = processRootIdentityAuditPowerShellScript();
  assert.match(script, /ZHILUOPAN_INSTALLER_ROOT_PID/);
  assert.match(script, /-Filter "ProcessId = \$rootPid"/);
  assert.match(script, /auditScope='installer-root-identity-only'/);
  assert.doesNotMatch(script, /Get-Process/);
  assert.doesNotMatch(script, /\.Modules/);
  assert.doesNotMatch(script, /CommandLine/);
});

test("bounded installer lifecycle audit emits identity-only evidence", async () => {
  const evidence = [];
  const value = await runBoundedWindowsProcessIdentityAudit({
    phase: "installer-lifecycle-sample-5",
    onEvidence: item => evidence.push(item),
    runCommand: async (_command, args) => {
      const encoded = args.at(-1);
      const script = Buffer.from(encoded, "base64").toString("utf16le");
      assert.equal(script, processIdentityAuditPowerShellScript());
      return {
        stdout: JSON.stringify(identityAuditValue()), stderr: "", stdoutBytes: 1, stderrBytes: 0,
        status: 0, signal: null, timedOut: false, outputExceeded: false,
        processId: 46, processStartedAt: "2026-09-08T00:00:00.000Z", elapsedMs: 4,
      };
    },
  });
  assert.deepEqual(value, identityAuditValue());
  assert.deepEqual(evidence, [{
    type: "windows-process-identity-audit", phase: "installer-lifecycle-sample-5",
    result: "PASS", code: null, processId: 46, elapsedMs: 4,
    processCount: 2, auditScope: "process-identity-only",
    stageTimings: identityAuditValue().stageTimings,
  }]);
});

test("measured 5.819 second PowerShell 5.1 identity audit fits the evidence-backed default deadline", async () => {
  let receivedTimeout = null;
  const evidence = [];
  const value = await runBoundedWindowsProcessIdentityAudit({
    phase: "frozen-ps51-5819ms-reproduction",
    onEvidence: item => evidence.push(item),
    runCommand: async (_command, _args, options) => {
      receivedTimeout = options.timeoutMs;
      return {
        stdout: JSON.stringify(identityAuditValue()), stderr: "", stdoutBytes: 1, stderrBytes: 0,
        status: 0, signal: null, timedOut: false, outputExceeded: false,
        processId: 46, processStartedAt: "2026-09-08T00:00:00.000Z", elapsedMs: 5_819,
      };
    },
  });
  assert.equal(receivedTimeout, 15_000);
  assert.equal(value.auditScope, "process-identity-only");
  assert.equal(evidence[0].elapsedMs, 5_819);
  assert.equal(evidence[0].stageTimings.totalMs, 3);
});

test("default identity deadline still fails closed at the measured hard bound", async () => {
  const evidence = [];
  await assert.rejects(runBoundedWindowsProcessIdentityAudit({
    phase: "hung-ps51-audit",
    onEvidence: item => evidence.push(item),
    runCommand: async (_command, _args, options) => ({
      stdout: "partial secret", stderr: "private", stdoutBytes: 14, stderrBytes: 7,
      status: 1, signal: null, timedOut: true, outputExceeded: false,
      processId: 46, processStartedAt: "2026-09-08T00:00:00.000Z",
      elapsedMs: options.timeoutMs + 1,
    }),
  }), error => error.code === "ETIMEDOUT" && error.details.timeoutMs === 15_000
    && error.details.elapsedMs === 15_001 && JSON.stringify(error).includes("secret") === false);
  assert.equal(evidence[0].timeoutMs, 15_000);
  assert.equal(evidence[0].code, "ETIMEDOUT");
});

test("installer root identity capture is PID-scoped, bounded, and emits stage timings", async () => {
  const evidence = [];
  let contract;
  const adapter = createWindowsInstallerRootIdentityCaptureAdapter({
    timeoutMs: 10_000,
    onEvidence: item => evidence.push(item),
    runCommand: async (_command, args, options) => {
      contract = {
        rootPid: options.env.ZHILUOPAN_INSTALLER_ROOT_PID,
        script: Buffer.from(args.at(-1), "base64").toString("utf16le"),
        timeoutMs: options.timeoutMs,
      };
      return {
        stdout: JSON.stringify({
          queryCompleted: true,
          auditScope: "installer-root-identity-only",
          requestedPid: 40,
          present: true,
          stageTimings: { cimMs: 220, serializationMs: 1, totalMs: 221 },
          process: identityAuditValue().processes[0],
        }),
        stderr: "", stdoutBytes: 1, stderrBytes: 0, status: 0, signal: null,
        timedOut: false, outputExceeded: false, processId: 47,
        processStartedAt: "2026-09-08T00:00:00.000Z", elapsedMs: 3_200,
      };
    },
  });
  const value = await adapter({ phase: "installer-root-identity", rootPid: 40 });
  assert.deepEqual(contract, {
    rootPid: "40", script: processRootIdentityAuditPowerShellScript(), timeoutMs: 10_000,
  });
  assert.equal(value.process.createdAtMs, 100);
  assert.deepEqual(evidence, [{
    type: "windows-installer-root-identity-audit", phase: "installer-root-identity",
    result: "PASS", code: null, rootPid: 40, present: true, processId: 47,
    elapsedMs: 3_200, timeoutMs: 10_000,
    stageTimings: { cimMs: 220, serializationMs: 1, totalMs: 221 },
  }]);
});

test("installer root identity capture fails closed on timeout or mismatched PID", async () => {
  await assert.rejects(runBoundedWindowsProcessRootIdentityAudit({
    rootPid: 40,
    runCommand: async () => ({
      stdout: "partial secret", stderr: "private", stdoutBytes: 14, stderrBytes: 7,
      status: 1, signal: null, timedOut: true, outputExceeded: false,
      processId: 48, processStartedAt: "2026-09-08T00:00:00.000Z", elapsedMs: 10_001,
    }),
  }), error => error.code === "ETIMEDOUT" && error.details.timeoutMs === 10_000
    && JSON.stringify(error).includes("secret") === false);
  await assert.rejects(runBoundedWindowsProcessRootIdentityAudit({
    rootPid: 40,
    runCommand: async () => ({
      stdout: JSON.stringify({
        queryCompleted: true, auditScope: "installer-root-identity-only", requestedPid: 41,
        present: true, stageTimings: { cimMs: 1, serializationMs: 1, totalMs: 2 },
        process: identityAuditValue().processes[0],
      }),
      stderr: "", stdoutBytes: 1, stderrBytes: 0, status: 0, signal: null,
      timedOut: false, outputExceeded: false, processId: 48,
      processStartedAt: "2026-09-08T00:00:00.000Z", elapsedMs: 4,
    }),
  }), error => error.code === "process_identity_audit_incomplete");
});

test("identity audit rejects malformed per-stage timing evidence", async () => {
  const malformed = identityAuditValue();
  malformed.stageTimings = { cimMs: 4, serializationMs: 2, totalMs: 3 };
  await assert.rejects(runBoundedWindowsProcessIdentityAudit({
    runCommand: async () => ({
      stdout: JSON.stringify(malformed), stderr: "", stdoutBytes: 1, stderrBytes: 0,
      status: 0, signal: null, timedOut: false, outputExceeded: false,
      processId: 49, processStartedAt: "2026-09-08T00:00:00.000Z", elapsedMs: 4,
    }),
  }), error => error.code === "process_identity_audit_incomplete");
});

test("installer lifecycle audit adapter preserves per-sample phases", async () => {
  const phases = [];
  const adapter = createWindowsInstallerLifecycleAuditAdapter({
    onEvidence: item => phases.push(item.phase),
    runCommand: async () => ({
      stdout: JSON.stringify(identityAuditValue()), stderr: "", stdoutBytes: 1, stderrBytes: 0,
      status: 0, signal: null, timedOut: false, outputExceeded: false,
      processId: 47, processStartedAt: "2026-09-08T00:00:00.000Z", elapsedMs: 4,
    }),
  });
  for (let sample = 1; sample <= 7; sample += 1) {
    const value = await adapter({ phase: `installer-lifecycle-sample-${sample}` });
    assert.equal(value.auditScope, "process-identity-only");
  }
  assert.deepEqual(phases, Array.from({ length: 7 }, (_, index) => `installer-lifecycle-sample-${index + 1}`));
});

test("installer lifecycle audit timeout fails closed with bounded timing and no output", async () => {
  const evidence = [];
  await assert.rejects(runBoundedWindowsProcessIdentityAudit({
    timeoutMs: 5_000,
    phase: "installer-lifecycle-sample-6",
    onEvidence: item => evidence.push(item),
    runCommand: async () => ({
      stdout: "Bearer secret", stderr: "private", stdoutBytes: 13, stderrBytes: 7,
      status: 1, signal: null, timedOut: true, outputExceeded: false,
      processId: 48, processStartedAt: "2026-09-08T00:00:00.000Z", elapsedMs: 5_001,
      deadlineElapsedMs: 5_000, terminationAttempted: true, terminationCompleted: true,
      terminationElapsedMs: 37, childExitObserved: true,
    }),
  }), error => {
    assert.equal(error.code, "ETIMEDOUT");
    assert.deepEqual(error.details, {
      phase: "installer-lifecycle-sample-6", timeoutMs: 5_000,
      processId: 48, processStartedAt: "2026-09-08T00:00:00.000Z",
      elapsedMs: 5_001, stdoutBytes: 13, stderrBytes: 7,
      deadlineElapsedMs: 5_000, terminationAttempted: true, terminationCompleted: true,
      terminationElapsedMs: 37, childExitObserved: true,
    });
    assert.equal(JSON.stringify(error).includes("secret"), false);
    assert.equal(JSON.stringify(error).includes("private"), false);
    return true;
  });
  assert.deepEqual(evidence, [{
    type: "windows-process-identity-audit", phase: "installer-lifecycle-sample-6",
    result: "FAIL_CLOSED", code: "ETIMEDOUT", timeoutMs: 5_000,
    processId: 48, elapsedMs: 5_001,
  }]);
});

test("bounded audit accepts complete owned-scope evidence and emits stage diagnostics", async () => {
  const evidence = [];
  const value = await runBoundedWindowsProcessAudit({
    ownedExecutableRoots: roots,
    preservedCommandMarkers: markers,
    requiredModulePaths: modules,
    phase: "preflight",
    onEvidence: item => evidence.push(item),
    runCommand: async (_command, _args, options) => {
      const contract = JSON.parse(Buffer.from(options.env.ZHILUOPAN_PROCESS_AUDIT_CONTRACT_B64, "base64").toString("utf8"));
      assert.deepEqual(contract, { ownedExecutableRoots: roots, preservedCommandMarkers: markers, requiredModulePaths: modules });
      return { stdout: JSON.stringify(auditValue()), stderr: "", stdoutBytes: 1, stderrBytes: 0, status: 0, signal: null, timedOut: false, outputExceeded: false, processId: 42, processStartedAt: "2026-09-08T00:00:00.000Z", elapsedMs: 8 };
    },
  });
  assert.equal(value.processes.length, 2);
  assert.deepEqual(evidence, [{
    type: "windows-process-audit", phase: "preflight", result: "PASS", code: null,
    processId: 42, elapsedMs: 8, processCount: 2, ownedProcessCount: 1,
    moduleAuditScope: "owned-processes-plus-exact-rename-round-trip",
    stageTimings: auditValue().stageTimings,
  }]);
});

test("one awaited bounded adapter drives preflight and controller dry-run before any mutable install phase", async () => {
  const phases = [];
  const adapter = createWindowsProcessAuditAdapter({
    ownedExecutableRoots: roots,
    preservedCommandMarkers: markers,
    requiredModulePaths: modules,
    onEvidence: item => phases.push(item.phase),
    runCommand: async () => ({
      stdout: JSON.stringify(auditValue()), stderr: "", stdoutBytes: 1, stderrBytes: 0,
      status: 0, signal: null, timedOut: false, outputExceeded: false,
      processId: 43, processStartedAt: "2026-09-08T00:00:00.000Z", elapsedMs: 8,
    }),
  });
  let installerDispatchCount = 0;
  let lockCount = 0;
  const ready = {
    providerReady: true, workbenchReady: true, browserReady: true, authReady: true,
    modelReady: true, dedicatedBrowserReady: true, sqliteIntegrity: "ok",
    sourceProvenanceReady: true, packageProvenanceReady: true, rollbackReady: true,
    rollbackManifestReady: true, rollbackProgramReady: true, rollbackManagedReady: true,
    rollbackPayloadShaVerified: true, rollbackStateReady: true,
    schemaReady: true, maintenanceLockPresent: false,
    activeTurns: 0, activeMissions: 0, activeRecoveries: 0, staleLeases: 0,
    orphanAttempts: 0, activeAttempts: 0, validLeases: 0, outbox: 0,
    currentUnknown: 0, currentAmbiguous: 0, visibleOwnedWindowCount: 0,
  };
  const result = await runWindowsInstallTransaction({
    mode: "DRY_RUN",
    operationIdentity: "process-audit-remediation-dry-run-r1",
    expectedIdentity: { sourceCommit: "a".repeat(40), buildId: "b".repeat(64), bundleId: "c".repeat(64) },
    expectedPayloadFiles: 1,
    payloadRoot: "C:\\candidate",
    installedRoot: "C:\\formal",
    requiredRelativePaths: ["Codex Web GPT.exe"],
    allowedInstalledExtras: [],
    stoppableExecutablePaths: [roots[0]],
    preservedCommandMarkers: markers,
    requiredModulePaths: modules,
    adapters: {
      preflight: async () => {
        const audit = await adapter({ phase: "preflight" });
        assert.equal(audit.moduleAuditScope, "owned-processes-plus-exact-rename-round-trip");
        return ready;
      },
      listProcesses: adapter,
      acquireMaintenanceLock: async () => { lockCount += 1; },
      runInstaller: async () => { installerDispatchCount += 1; },
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.history.at(-1).state, "DRY_RUN_READY");
  assert.deepEqual(phases, ["preflight", "dry-run"]);
  assert.equal(lockCount, 0);
  assert.equal(installerDispatchCount, 0);
});

test("timeout fails closed with spawn identity and redacts partial output", async () => {
  const evidence = [];
  await assert.rejects(runBoundedWindowsProcessAudit({
    ownedExecutableRoots: roots, preservedCommandMarkers: markers, requiredModulePaths: modules,
    phase: "before-stop", onEvidence: item => evidence.push(item),
    runCommand: async () => ({ stdout: "Bearer secret", stderr: "private", stdoutBytes: 13, stderrBytes: 7, status: 1, signal: null, timedOut: true, outputExceeded: false, processId: 44, processStartedAt: "2026-09-08T00:00:00.000Z", elapsedMs: 15001, deadlineElapsedMs: 15000, terminationAttempted: true, terminationCompleted: true, terminationElapsedMs: 41, childExitObserved: true }),
  }), error => {
    assert.equal(error.code, "ETIMEDOUT");
    assert.deepEqual(error.details, { phase: "before-stop", timeoutMs: 15000, processId: 44, processStartedAt: "2026-09-08T00:00:00.000Z", elapsedMs: 15001, stdoutBytes: 13, stderrBytes: 7, deadlineElapsedMs: 15000, terminationAttempted: true, terminationCompleted: true, terminationElapsedMs: 41, childExitObserved: true });
    assert.equal(JSON.stringify(error).includes("secret"), false);
    return true;
  });
  assert.deepEqual(evidence, [{ type: "windows-process-audit", phase: "before-stop", result: "FAIL_CLOSED", code: "ETIMEDOUT", timeoutMs: 15000, processId: 44, elapsedMs: 15001 }]);
});

test("invalid or unsuccessful audit output fails closed without raw stderr", async () => {
  for (const value of [
    { stdout: "not-json", stderr: "Bearer secret", status: 0 },
    { stdout: "{}", stderr: "private", status: 1 },
  ]) {
    await assert.rejects(runBoundedWindowsProcessAudit({
      ownedExecutableRoots: roots, preservedCommandMarkers: markers, requiredModulePaths: modules,
      runCommand: async () => ({ stdoutBytes: value.stdout.length, stderrBytes: value.stderr.length, signal: null, timedOut: false, outputExceeded: false, processId: 45, processStartedAt: "2026-09-08T00:00:00.000Z", elapsedMs: 10, ...value }),
    }), error => {
      assert.equal(JSON.stringify(error).includes("secret"), false);
      assert.equal(JSON.stringify(error).includes("private"), false);
      return true;
    });
  }
});

test("bounded command terminates a timed-out Windows parent and descendant without touching a guard", async () => {
  if (process.platform !== "win32") return;
  const guard = spawn(process.execPath, ["-e", "setInterval(()=>{},30000)"], { windowsHide: true, stdio: "ignore" });
  await new Promise((resolve, reject) => { guard.once("spawn", resolve); guard.once("error", reject); });
  try {
    const parent = "const{spawn}=require('node:child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},30000)'],{stdio:'ignore'});process.stdout.write(String(c.pid));setInterval(()=>{},30000)";
    const result = await runBoundedCommand(process.execPath, ["-e", parent], { timeoutMs: 1500 });
    const childPid = Number(result.stdout);
    assert.equal(result.timedOut, true);
    assert.equal(result.terminationAttempted, true);
    assert.equal(result.terminationCompleted, true);
    assert.equal(result.childExitObserved, true);
    assert.equal(Number.isFinite(result.deadlineElapsedMs), true);
    assert.equal(Number.isFinite(result.terminationElapsedMs), true);
    assert.equal(result.elapsedMs < 8_000, true);
    assert.equal(Number.isInteger(result.processId), true);
    assert.equal(Number.isInteger(childPid), true);
    for (const pid of [result.processId, childPid]) assert.throws(() => process.kill(pid, 0));
    assert.doesNotThrow(() => process.kill(guard.pid, 0));
  } finally {
    guard.kill();
  }
});

test("exact installer tree termination verifies PID creation time before every kill", async () => {
  const live = new Map([[40, 100], [41, 101], [42, 102]]);
  const killed = [];
  const auditProcesses = async () => ({
    queryCompleted: true,
    processes: [...live].map(([pid, createdAtMs]) => ({ pid, parentPid: pid - 1, createdAtMs })),
  });
  const result = await terminateExactProcessIdentities([
    { pid: 42, createdAtMs: 102 },
    { pid: 41, createdAtMs: 101 },
    { pid: 40, createdAtMs: 100 },
  ], {
    auditProcesses,
    runCommand: async (_command, args) => {
      const pid = Number(args[1]);
      killed.push(pid);
      live.delete(pid);
      return { status: 0, timedOut: false, outputExceeded: false };
    },
  });
  assert.deepEqual(killed, [42, 41, 40]);
  assert.deepEqual(result, {
    terminated: true,
    requestedCount: 3,
    killCount: 3,
    alreadyAbsentCount: 0,
    remainingCount: 0,
  });
});

test("exact installer tree termination never kills a reused PID", async () => {
  let commandCount = 0;
  const result = await terminateExactProcessIdentities([{ pid: 40, createdAtMs: 100 }], {
    auditProcesses: async () => ({
      queryCompleted: true,
      processes: [{ pid: 40, parentPid: 4, createdAtMs: 999 }],
    }),
    runCommand: async () => { commandCount += 1; return { status: 0 }; },
  });
  assert.equal(result.killCount, 0);
  assert.equal(result.alreadyAbsentCount, 1);
  assert.equal(commandCount, 0);
});

test("exact installer tree termination fails when a killed identity remains live", async () => {
  await assert.rejects(terminateExactProcessIdentities([{ pid: 40, createdAtMs: 100 }], {
    auditProcesses: async () => ({
      queryCompleted: true,
      processes: [{ pid: 40, parentPid: 4, createdAtMs: 100 }],
    }),
    runCommand: async () => ({ status: 0, timedOut: false, outputExceeded: false }),
  }), error => error.code === "process_tree_termination_failed"
    && error.details.remaining[0].pid === 40);
});

test("real Windows audit stays bounded and sees formal and dedicated browser ownership", async () => {
  if (process.platform !== "win32" || !process.env.ZHILUOPAN_REAL_PROCESS_AUDIT) return;
  const value = await runBoundedWindowsProcessAudit({
    powershellExecutable: process.env.ZHILUOPAN_REAL_PROCESS_AUDIT_POWERSHELL ?? "powershell.exe",
    ownedExecutableRoots: [
      "C:/Users/PC/AppData/Local/Programs/codex-web-gpt-launcher",
      "C:/Users/PC/.codex-chatgpt-web/versions/2.0.3-win32-x64",
    ],
    preservedCommandMarkers: ["C:/Users/PC/AppData/Local/ZhiluopanAI/ModelBrowserProfile"],
    requiredModulePaths: [
      "C:/Users/PC/AppData/Local/Programs/codex-web-gpt-launcher/Codex Web GPT.exe",
      "C:/Users/PC/AppData/Local/Programs/codex-web-gpt-launcher/d3dcompiler_47.dll",
    ],
    timeoutMs: 15000,
    phase: "real-read-only-probe",
  });
  assert.equal(value.processes.some(row => /codex-web-gpt-launcher/i.test(row.executablePath)), true);
  assert.equal(value.processes.some(row => /ModelBrowserProfile/i.test(row.commandLine)), true);
  assert.equal(value.processes.every(row => Array.isArray(row.modules) && Object.isFrozen(row.modules)), true);
  assert.equal(value.stageTimings.totalMs < 15000, true);
});
