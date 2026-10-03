const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { checkpointSample } = require("./helpers/recovery-checkpoint-fixture.cjs");
const { validateAuditResult } = require("../electron/windows-process-audit.cjs");
const {
  createBoundedReadOnlyProcessAudit,
  mappedModuleOwners,
  planOwnedProcesses,
  probeRenameRoundTrip,
  runWindowsInstallTransaction,
  safeControllerErrorEvidence,
  safeModelCatalogWarmupError,
} = require("../electron/windows-install-controller.cjs");
const {
  prepareActivationReservation,
  verifyPreparedActivationReservation,
} = require("../electron/windows-install-preparation.cjs");
const {
  WindowsInstallerLifecycleError,
} = require("../electron/windows-installer-lifecycle.cjs");

const MAIN = "C:\\Program Files\\ZhiluopanAI\\Codex Web GPT.exe";
const BUN = "C:\\Users\\PC\\.codex-chatgpt-web\\versions\\2.0.3-win32-x64\\runtime\\bun.exe";
const D3D = "C:\\Program Files\\ZhiluopanAI\\d3dcompiler_47.dll";
const PROFILE = "C:\\Users\\PC\\AppData\\Local\\ZhiluopanAI\\ModelBrowserProfile";
const IDENTITY = Object.freeze({ sourceCommit: "a".repeat(40), buildId: "b".repeat(64), bundleId: "c".repeat(64) });
const UNINSTALLER_SHA256 = crypto.createHash("sha256").update("uninstaller").digest("hex").toUpperCase();

function readiness(overrides = {}) {
  return {
    providerReady: true,
    workbenchReady: true,
    browserReady: true,
    authReady: true,
    modelReady: true,
    dedicatedBrowserReady: true,
    sqliteIntegrity: "ok",
    sourceProvenanceReady: true,
    packageProvenanceReady: true,
    rollbackReady: true,
    rollbackManifestReady: true,
    rollbackProgramReady: true,
    rollbackManagedReady: true,
    rollbackPayloadShaVerified: true,
    rollbackStateReady: true,
    schemaReady: true,
    maintenanceLockPresent: false,
    activeTurns: 0,
    activeMissions: 0,
    activeRecoveries: 0,
    staleLeases: 0,
    orphanAttempts: 0,
    activeAttempts: 0,
    validLeases: 0,
    outbox: 0,
    currentUnknown: 0,
    currentAmbiguous: 0,
    visibleOwnedWindowCount: 0,
    ...overrides,
  };
}

function catalogWarmup(overrides = {}) {
  return {
    ok: true,
    method: "GET",
    endpoint: "/v1/models?client_version=0.146.1",
    httpStatus: 200,
    catalogReady: true,
    readOnly: true,
    requestCount: 1,
    readinessPolls: 2,
    stableReadySamples: 2,
    servicePid: 4242,
    serviceUptimeStart: 10,
    serviceUptimeEnd: 11,
    ...overrides,
  };
}

function processAudit({ afterStop = false, mapped = false } = {}) {
  return {
    queryCompleted: true,
    moduleAuditComplete: true,
    processes: [
      ...afterStop ? [] : [
        { pid: 10, parentPid: 1, createdAtMs: 100, executablePath: MAIN, commandLine: `"${MAIN}" --hidden`, modules: mapped ? [MAIN, D3D] : [] },
        { pid: 11, parentPid: 10, createdAtMs: 110, executablePath: BUN, commandLine: `"${BUN}" serve`, modules: [] },
        { pid: 12, parentPid: 11, createdAtMs: 120, executablePath: "C:\\Windows\\System32\\conhost.exe", commandLine: "conhost", modules: [] },
      ],
      { pid: 20, parentPid: 1, createdAtMs: 200, executablePath: "C:\\Program Files\\Google\\Chrome\\chrome.exe", commandLine: `chrome --user-data-dir=${PROFILE}`, modules: [] },
      { pid: 21, parentPid: 20, createdAtMs: 210, executablePath: "C:\\Program Files\\Google\\Chrome\\chrome.exe", commandLine: "chrome --type=renderer", modules: [] },
    ],
  };
}

function fileFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zhiluopan-install-controller-"));
  const payload = path.join(root, "payload");
  const installed = path.join(root, "installed");
  const staged = path.join(root, "stage-r1");
  const displaced = path.join(root, "displaced-r1");
  fs.mkdirSync(payload);
  fs.mkdirSync(installed);
  for (const [name, bytes] of [["Codex Web GPT.exe", "electron"], ["d3dcompiler_47.dll", "d3d"], ["manifest.json", "candidate"]]) {
    fs.writeFileSync(path.join(payload, name), bytes);
    fs.writeFileSync(path.join(installed, name), `old-${bytes}`);
  }
  return { root, payload, installed, staged, displaced };
}

function copyPayload(value, { omit = null } = {}) {
  fs.rmSync(value.installed, { recursive: true, force: true });
  fs.mkdirSync(value.installed);
  for (const name of fs.readdirSync(value.payload)) {
    if (name !== omit) fs.copyFileSync(path.join(value.payload, name), path.join(value.installed, name));
  }
  fs.writeFileSync(path.join(value.installed, "Uninstall Codex Web GPT.exe"), "uninstaller");
}

function materializePayload(value, { omit = null } = {}) {
  fs.mkdirSync(value.staged);
  for (const name of fs.readdirSync(value.payload)) {
    if (name !== omit) fs.copyFileSync(path.join(value.payload, name), path.join(value.staged, name));
  }
  fs.copyFileSync(path.join(value.installed, "Uninstall Codex Web GPT.exe"),
    path.join(value.staged, "Uninstall Codex Web GPT.exe"));
}

function activatePayload(value) {
  fs.renameSync(value.installed, value.displaced);
  fs.renameSync(value.staged, value.installed);
}

function controllerFixture(overrides = {}) {
  const files = fileFixture();
  const calls = [];
  let audits = 0;
  const adapters = {
    preflight: async input => {
      calls.push(`preflight:${input.locked}`);
      return readiness({ maintenanceLockPresent: input.locked, maintenanceLockOwned: input.locked });
    },
    verifyPreparedActivation: async input => {
      calls.push("prepared");
      return { prepared: true, operationIdentity: input.operationIdentity, stagedRoot: input.stagedRoot };
    },
    listProcesses: async input => { calls.push(`audit:${input.phase}`); audits += 1; return processAudit({ afterStop: audits > 1 }); },
    acquireMaintenanceLock: async () => { calls.push("lock"); },
    releaseMaintenanceLock: async () => { calls.push("unlock"); },
    stopProcesses: async pids => { calls.push(`stop:${pids.join(",")}`); },
    waitForProcessExit: async () => { calls.push("wait"); return []; },
    claimOperationIdentity: async () => { calls.push("claim"); return true; },
    runInstaller: async () => {
      calls.push("installer");
      copyPayload(files, { omit: "d3dcompiler_47.dll" });
      return {
        exitCode: 0,
        lifecycleTracked: true,
        exactIdentityProved: true,
        treeSettled: true,
        dispatchCount: 1,
        auditSamples: 2,
        installerIdentity: { pid: 30, createdAtMs: 300 },
      };
    },
    materializeCandidate: async () => { calls.push("materialize"); materializePayload(files); return { ok: true }; },
    activateCandidate: async () => { calls.push("activate"); activatePayload(files); return { ok: true }; },
    startRuntime: async () => { calls.push("start"); },
    warmModelCatalog: async input => { calls.push(`warm:${input.phase}`); return catalogWarmup(); },
    postflight: async () => { calls.push("postflight"); return readiness({
      maintenanceLockPresent: true,
      maintenanceLockOwned: true,
      installedManifest: IDENTITY,
      managedManifest: IDENTITY,
      manifestsMatch: true,
    }); },
    restorePreviousRuntime: async () => { calls.push("restore-previous"); },
    verifyPreviousRuntime: async () => {
      calls.push("verify-previous");
      return { restored: true, readiness: readiness({ maintenanceLockPresent: true, maintenanceLockOwned: true }) };
    },
    stopNewRuntime: async () => { calls.push("stop-new"); },
    beginRollbackTransition: async () => ({
      status: "CONSUMING",
      operationIdentity: "tp14-controller-fixture-r1",
    }),
    rollback: async () => { calls.push("rollback"); },
    verifyRollback: async () => { calls.push("verify-rollback"); return { restored: true }; },
    completeRollbackTransition: async () => ({
      ready: true,
      status: "READY",
      operationIdentity: "tp14-controller-fixture-r1",
    }),
    ...overrides.adapters,
  };
  const input = {
    mode: "INSTALL",
    operationIdentity: "tp14-controller-fixture-r1",
    expectedIdentity: IDENTITY,
    expectedPayloadFiles: 3,
    payloadRoot: files.payload,
    installedRoot: files.installed,
    stagedRoot: files.staged,
    requiredRelativePaths: ["Codex Web GPT.exe", "d3dcompiler_47.dll"],
    allowedInstalledExtras: ["Uninstall Codex Web GPT.exe"],
    expectedInstalledExtraSha256: { "Uninstall Codex Web GPT.exe": UNINSTALLER_SHA256 },
    stoppableExecutablePaths: [MAIN, BUN],
    preservedCommandMarkers: [PROFILE],
    requiredModulePaths: [path.join(files.installed, "Codex Web GPT.exe"), path.join(files.installed, "d3dcompiler_47.dll")],
    adapters,
    ...overrides.input,
  };
  return { files, calls, input };
}

function passiveHealth() {
  const sample = { observedAtMs: Date.now(), providerHttpStatus: 200, workbenchHttpStatus: 200,
    provider: { service: 'codex-chatgpt-web', status: 'ok', shutdown_state: 'idle', startup_mode: 'recovery-dependency',
      pid: 4242, uptime: 10, accepting_turns: false, provider_ready: false, model_turns_ready: false,
      catalog_ready: false, model_catalog_tool_capable: false, successful_model_catalog_requests: 0,
      last_model_catalog_http_status: null, active_http_turns: 0, active_browser_turns: 0,
      active_native_relay_turns: 0, cached_native_relay_runs: 0 },
    workbench: { service: 'codex-web-workbench', status: 'degraded', startupMode: 'recovery-dependency',
      pid: 4242, uptime: 10, acceptingTurns: false, executionAuthority: 'app_server', appServerMode: 'execution_authority',
      activeTurns: 0, activeMissions: 0, activeRecoveries: 0, staleLeases: 0, orphanAttempts: 0 } };
  return { samples: [sample, structuredClone(sample)] };
}

function recoveryDependencyFixture({ browser = false, adapters: overrides = {} } = {}) {
  const fixture = controllerFixture();
  const { input, calls } = fixture;
  Object.assign(input, { purpose: "BROWSER_RECOVERY_DEPENDENCY", startupMode: "DEFER_BROWSER_RECOVERY",
    previousIdentity: IDENTITY, browserSession: { executable: "C:\\Program Files\\Google\\Chrome\\chrome.exe",
      profilePath: PROFILE, port: 50418, saved: { pid: 99, createdAtMs: 90, debugPort: 50418 } } });
  if (browser) input.browserSession.saved = { pid: 20, createdAtMs: 200, debugPort: 50418 };
  const browserProcesses = () => !browser ? [] : processAudit().processes.filter(row => row.pid >= 20).map(row =>
    row.pid === 20 ? { ...row, commandLine: `"${input.browserSession.executable}" --user-data-dir="${PROFILE}" --remote-debugging-address=127.0.0.1 --remote-debugging-port=50418` }
      : row);
  const evidence = () => ({ complete: true, processes: browserProcesses().map(row => ({ ...row, executable: row.executablePath })),
    listeners: browser ? [{ pid: 20, port: 50418, address: "127.0.0.1" }] : [] });
  const ready = locked => readiness({ browserReady: false, authReady: false, modelReady: false,
    dedicatedBrowserReady: false, historyUnchanged: true, uninstallRegistryReady: true, managedPointerReady: true,
    maintenanceLockPresent: locked, maintenanceLockOwned: locked, installedManifest: IDENTITY, managedManifest: IDENTITY, manifestsMatch: true });
  const passiveReady = () => ({ ...ready(true), providerReady: false, workbenchReady: false,
    recoveryServiceHealth: passiveHealth() });
  Object.assign(input.adapters, {
    readRecoveryCheckpoint: async value => {
      calls.push(`checkpoint:${value.boundary}`);
      assert.equal(value.readOnly, true);
      return checkpointSample({ ...value, handoff: value.boundary.endsWith("-handoff") });
    },
    verifyPreparedStartup: async value => ({ ...value, prepared: true, identity: value.expectedIdentity,
      method: "launcher_deferred", planSha256: "d".repeat(64), byteIdentityVerified: true,
      browserStartupActions: 0, automaticSetupActions: 0, modelWarmupRequests: 0 }),
    preflight: async value => { calls.push(`preflight:${value.locked}`); return ready(value.locked); },
    listProcesses: async ({ phase }) => { calls.push(`audit:${phase}`); return { queryCompleted: true, moduleAuditComplete: true,
      processes: [...(phase === "after-stop" ? [] : processAudit().processes.filter(row => row.pid < 20)), ...browserProcesses()] }; },
    readBrowserOwnership: async ({ phase }) => { calls.push(`browser:${phase}`); return evidence(); },
    stopProcesses: async (pids, proof) => { calls.push(`stop:${pids.join(",")}`);
      assert.deepEqual(proof.identities.map(row => [row.pid, row.createdAtMs]), [[10, 100], [11, 110], [12, 120]]);
      return { exactIdentitiesChecked: true, operationIdentity: proof.operationIdentity }; },
    verifyStartupHandoff: async value => { calls.push(`handoff:${value.phase}`); return { ...value,
      browserStartupActions: 0, automaticSetupActions: 0, modelWarmupRequests: 0, visibleOwnedWindowCount: 0, historyUnchanged: true,
      servicePid: 4242, serviceCreatedAtMs: 4000, stableSamples: 2, uptimeStart: 10, uptimeEnd: 11, generationUnchanged: true }; },
    warmModelCatalog: async () => { calls.push("FORBIDDEN-WARMUP"); throw new Error("No live Browser warm-up allowed"); },
    postflight: async () => { calls.push("postflight"); return passiveReady(); },
    verifyRollback: async () => { calls.push("verify-rollback"); return { restored: true,
      readiness: { ...passiveReady(), rollbackReady: false, rollbackStateReady: false, rollbackState: "CONSUMING" } }; },
    verifyPreviousRuntime: async () => { calls.push("verify-previous"); return { restored: true, readiness: passiveReady() }; },
    restoreRollbackRegistry: async () => { calls.push("registry"); return { restored: true, writeCount: 0 }; },
    startRollbackRuntime: async value => { calls.push(`rollback-start:${value.operationIdentity}`); },
    completeRollbackTransition: async value => { assert.equal(value.reusable, false);
      return { ready: false, status: "CONSUMED", operationIdentity: value.operationIdentity }; },
    ...overrides,
  });
  return { ...fixture, evidence, ready, passiveReady };
}

function distinctRestoreFixture(scenario = "candidate") {
  const f = recoveryDependencyFixture();
  const targets = {
    candidate: { sourceCommit: "1".repeat(40), buildId: "2".repeat(64), bundleId: "3".repeat(64) },
    rollback: { sourceCommit: "4".repeat(40), buildId: "5".repeat(64), bundleId: "6".repeat(64) },
    "previous-runtime": { sourceCommit: "7".repeat(40), buildId: "8".repeat(64), bundleId: "9".repeat(64) },
  };
  f.input.expectedIdentity = structuredClone(targets.candidate);
  f.input.recoveryPhaseIdentities = {
    rollback: structuredClone(targets.rollback),
    "previous-runtime": structuredClone(targets["previous-runtime"]),
  };
  const observed = [];
  f.input.adapters.readRecoveryCheckpoint = async value => {
    // Independently model actual baseline or actual handoff, not the requested identity.
    const phase = Object.keys(targets).find(key => value.boundary === key + "-handoff");
    const actual = phase ? targets[phase] : IDENTITY;
    observed.push({ boundary: value.boundary, expected: value.expectedIdentity, actual });
    return checkpointSample({ ...value, expectedIdentity: actual, handoff: Boolean(phase) });
  };
  const prepare = f.input.adapters.verifyPreparedStartup;
  f.input.adapters.verifyPreparedStartup = async value => ({
    ...await prepare(value), identity: targets[value.phase],
  });
  const readyFor = phase => ({ ...f.passiveReady(),
    installedManifest: targets[phase], managedManifest: targets[phase] });
  f.input.adapters.postflight = async () => ({ ...readyFor("candidate"),
    manifestsMatch: scenario !== "rollback" });
  f.input.adapters.verifyRollback = async () => ({ restored: true,
    readiness: { ...readyFor("rollback"), rollbackReady: false, rollbackStateReady: false, rollbackState: "CONSUMING" } });
  f.input.adapters.verifyPreviousRuntime = async () => ({ restored: true, readiness: readyFor("previous-runtime") });
  if (scenario === "previous-runtime") f.input.adapters.waitForProcessExit = async () => [11];
  return { ...f, targets, observed };
}

for (const phase of ['candidate', 'rollback', 'previous-runtime']) {
  test(`real passive health is mandatory for ${phase} and cannot be replaced by ready booleans`, async () => {
    const f = recoveryDependencyFixture();
    const invalid = () => ({ ...f.ready(true), historyUnchanged: true });
    if (phase === 'candidate') f.input.adapters.postflight = async () => invalid();
    if (phase === 'rollback') {
      f.input.adapters.postflight = async () => { throw new Error('candidate failure'); };
      f.input.adapters.verifyRollback = async () => ({ restored: true, readiness: {
        ...invalid(), rollbackReady: false, rollbackStateReady: false, rollbackState: 'CONSUMING' } });
    }
    if (phase === 'previous-runtime') {
      f.input.adapters.waitForProcessExit = async () => [11];
      f.input.adapters.verifyPreviousRuntime = async () => ({ restored: true, readiness: invalid() });
    }
    await assert.rejects(runWindowsInstallTransaction(f.input), error => {
      assert.equal(error.code, phase === 'candidate' ? 'recovery_service_readiness_unproved'
        : phase === 'rollback' ? 'rollback_failed' : 'previous_runtime_restore_failed');
      assert.equal(error.details.installerDispatchCount, phase === 'previous-runtime' ? 0 : 1);
      assert.equal(error.details.lockRetainedForSafety, phase !== 'candidate');
      return true;
    });
    assert.equal(f.calls.filter(x => x === 'installer').length, phase === 'previous-runtime' ? 0 : 1);
    assert.equal(f.calls.includes('FORBIDDEN-WARMUP'), false);
  });
}

for (const field of ['providerReady', 'workbenchReady']) {
  test(`healthy release still rejects ${field}=false even with passive evidence`, async () => {
    const f = controllerFixture();
    f.input.adapters.preflight = async () => readiness({ [field]: false, recoveryServiceHealth: passiveHealth() });
    await assert.rejects(runWindowsInstallTransaction(f.input), { code: 'install_readiness_failed' });
    assert.equal(f.calls.includes('installer'), false);
    assert.equal(f.calls.includes('lock'), false);
  });
}

for (const scenario of ["candidate", "rollback", "previous-runtime"]) {
  test(`distinct authorized restore identities preserve the baseline in ${scenario} path`, async () => {
    const f = distinctRestoreFixture(scenario);
    try {
      if (scenario === "candidate") {
        const result = await runWindowsInstallTransaction(f.input);
        assert.equal(result.status, "DEPENDENCY_INSTALLED_PENDING_LIVE_BROWSER_RECOVERY");
      } else {
        await assert.rejects(runWindowsInstallTransaction(f.input), error => {
          assert.equal(error.code, scenario === "rollback" ? "post_install_provenance_failed" : "process_quiescence_failed");
          assert.equal(error.details.lockRetainedForSafety, false);
          return true;
        });
      }
      for (const row of f.observed) assert.deepEqual(row.expected, row.actual, row.boundary);
      assert.deepEqual(f.observed.find(row => row.boundary === "prepare").expected, IDENTITY);
      assert.deepEqual(f.observed.find(row => row.boundary === scenario + "-handoff").actual, f.targets[scenario]);
      assert.equal(f.calls.filter(value => value === "installer").length, scenario === "previous-runtime" ? 0 : 1);
      assert.ok(f.calls.includes("unlock") && !f.calls.includes("FORBIDDEN-WARMUP"));
    } finally { fs.rmSync(f.files.root, { recursive: true, force: true }); }
  });
}

for (const fault of ["missing-phase", "extra-phase", "malformed-source", "malformed-build",
  "malformed-bundle", "uppercase-source", "extra-identity-field", "null", "array", "healthy", "dry-run"]) {
  test(`explicit restore identity contract rejects ${fault} before adapter calls`, async () => {
    const f = distinctRestoreFixture();
    try {
      const phases = f.input.recoveryPhaseIdentities;
      if (fault === "missing-phase") delete phases.rollback;
      if (fault === "extra-phase") phases.candidate = f.targets.candidate;
      if (fault === "malformed-source") phases.rollback.sourceCommit = "not-a-source";
      if (fault === "malformed-build") phases.rollback.buildId = 42;
      if (fault === "malformed-bundle") phases.rollback.bundleId = "";
      if (fault === "uppercase-source") phases.rollback.sourceCommit = "A".repeat(40);
      if (fault === "extra-identity-field") phases.rollback.model = "not-a-runtime-identity";
      if (fault === "null") f.input.recoveryPhaseIdentities = null;
      if (fault === "array") f.input.recoveryPhaseIdentities = [];
      if (fault === "healthy") f.input.purpose = "HEALTHY_RELEASE";
      if (fault === "dry-run") f.input.mode = "DRY_RUN";
      await assert.rejects(runWindowsInstallTransaction(f.input), error => error.code === "invalid_install_contract");
      assert.deepEqual(f.calls, []);
    } finally { fs.rmSync(f.files.root, { recursive: true, force: true }); }
  });
}

for (const fault of ["unbound-restore", "wrong-rollback", "wrong-previous", "baseline-replaced"]) {
  test(`distinct restore proof rejects ${fault} before claim/lock/drain`, async () => {
    const f = distinctRestoreFixture();
    try {
      if (fault === "unbound-restore") delete f.input.recoveryPhaseIdentities;
      if (fault === "wrong-rollback") f.input.recoveryPhaseIdentities.rollback = f.targets.candidate;
      if (fault === "wrong-previous") f.input.recoveryPhaseIdentities["previous-runtime"] = f.targets.rollback;
      if (fault === "baseline-replaced") f.input.previousIdentity = f.targets.rollback;
      await assert.rejects(runWindowsInstallTransaction(f.input));
      assert.ok(!f.calls.some(value => ["claim", "lock", "installer"].includes(value) || value.startsWith("stop:")));
    } finally { fs.rmSync(f.files.root, { recursive: true, force: true }); }
  });
}

test("restore identity copies cannot be changed while asynchronous admission is pending", async () => {
  const f = distinctRestoreFixture("rollback");
  try {
    const original = f.input.adapters.preflight;
    f.input.adapters.preflight = async value => {
      f.input.recoveryPhaseIdentities.rollback.sourceCommit = "f".repeat(40);
      f.input.recoveryPhaseIdentities["previous-runtime"].buildId = "e".repeat(64);
      return original(value);
    };
    await assert.rejects(runWindowsInstallTransaction(f.input), error =>
      error.code === "post_install_provenance_failed" && error.details.lockRetainedForSafety === false);
    assert.ok(f.calls.includes("unlock"));
  } finally { fs.rmSync(f.files.root, { recursive: true, force: true }); }
});

for (const phase of ["rollback", "previous-runtime"]) {
  test(`authorized ${phase} cannot accept a different installed identity at postflight`, async () => {
    const f = distinctRestoreFixture(phase);
    try {
      const method = phase === "rollback" ? "verifyRollback" : "verifyPreviousRuntime";
      const original = f.input.adapters[method];
      f.input.adapters[method] = async () => {
        const proof = await original();
        return { ...proof, readiness: { ...proof.readiness, installedManifest: IDENTITY, managedManifest: IDENTITY } };
      };
      await assert.rejects(runWindowsInstallTransaction(f.input), error => error.details.lockRetainedForSafety === true);
      assert.ok(!f.calls.includes("unlock"));
    } finally { fs.rmSync(f.files.root, { recursive: true, force: true }); }
  });
}

for (const browser of [false, true]) test(`recovery dependency preserves ${browser ? "owned Browser" : "proved Browser absence"} without claiming readiness`, async () => {
  const f = recoveryDependencyFixture({ browser });
  try {
    let start;
    f.input.adapters.startRuntime = async value => { start = value; f.calls.push("start"); };
    const result = await runWindowsInstallTransaction(f.input);
    assert.equal(result.status, "DEPENDENCY_INSTALLED_PENDING_LIVE_BROWSER_RECOVERY");
    assert.equal(result.postflight.browserReady, false);
    assert.equal(result.catalogWarmup.requestCount, 0);
    assert.equal(result.installerDispatchCount, 1);
    assert.equal(start.startupMode, "DEFER_BROWSER_RECOVERY");
    assert.match(start.operationIdentity, /^recovery-[a-f0-9]{64}$/);
    assert.equal(f.calls.filter(v => v === "installer").length, 1);
    assert.ok(!f.calls.includes("FORBIDDEN-WARMUP"));
    assert.equal(result.history.at(-1).state, result.status);
    assert.equal(result.history.some(row => row.state === "COMPLETED"), false);
  } finally { fs.rmSync(f.files.root, { recursive: true, force: true }); }
});

test("browser-absent recovery passes the real audit validator after all owned processes exit", async () => {
  const f = recoveryDependencyFixture();
  const list = f.input.adapters.listProcesses;
  let normalizedAfterStop = false;
  f.input.adapters.listProcesses = async request => {
    const value = await list(request);
    const ownedProcessCount = value.processes.length;
    const processes = [...value.processes.map(row => ({ ...row, mainWindowHandle: 0 })),
      { pid: 100, parentPid: 1, createdAtMs: 10, executablePath: "C:\\Windows\\explorer.exe",
        commandLine: "explorer.exe", modules: [], mainWindowHandle: 0 }];
    const result = validateAuditResult({ ...value, processes, processCount: processes.length, ownedProcessCount,
      moduleAuditScope: "owned-processes-plus-exact-rename-round-trip", stageTimings: { totalMs: 1 } });
    if (request.phase === "after-stop") {
      assert.equal(result.ownedProcessCount, 0);
      normalizedAfterStop = true;
    }
    return result;
  };
  try {
    const result = await runWindowsInstallTransaction(f.input);
    assert.equal(normalizedAfterStop, true);
    assert.equal(result.installerDispatchCount, 1);
    for (const state of ["OWNED_PROCESSES_STOPPED", "MODULES_RELEASED", "FILE_LOCKS_PROVED"])
      assert.ok(result.history.some(event => event.state === state));
    assert.equal(result.status, "DEPENDENCY_INSTALLED_PENDING_LIVE_BROWSER_RECOVERY");
    assert.equal(result.postflight.browserReady, false);
    assert.equal(result.catalogWarmup.requestCount, 0);
  } finally { fs.rmSync(f.files.root, { recursive: true, force: true }); }
});

for (const mutation of ["incomplete", "foreign-port", "reused-pid", "missing-command", "snapshot-mismatch", "unknown-launch"]) {
  test(`recovery dependency rejects ${mutation} before lock/stop/dispatch`, async () => {
    const f = recoveryDependencyFixture();
    try {
      f.input.adapters.readBrowserOwnership = async () => {
        const e = f.evidence();
        if (mutation === "incomplete") e.complete = false;
        if (mutation === "foreign-port") e.listeners.push({ pid: 3, port: 50418, address: "127.0.0.1" });
        if (mutation === "reused-pid") e.processes.push({ pid: 99, createdAtMs: 1000, executable: "C:\\Windows\\notepad.exe", commandLine: "notepad" });
        if (["missing-command", "snapshot-mismatch"].includes(mutation)) e.processes.push({ pid: 80, createdAtMs: 80,
          executable: f.input.browserSession.executable, commandLine: mutation === "missing-command" ? "" : `"${f.input.browserSession.executable}" --type=renderer` });
        if (mutation === "unknown-launch") throw new Error("UNKNOWN secret-token");
        return e;
      };
      await assert.rejects(runWindowsInstallTransaction(f.input));
      assert.ok(!f.calls.some(v => v === "lock" || v.startsWith("stop:") || v === "installer"));
    } finally { fs.rmSync(f.files.root, { recursive: true, force: true }); }
  });
}

for (const key of ["historyUnchanged", "uninstallRegistryReady", "managedPointerReady", "schemaReady", "rollbackPayloadShaVerified", "currentUnknown", "validLeases"]) {
  test(`recovery dependency retains mandatory ${key} gate`, async () => {
    const f = recoveryDependencyFixture();
    try {
      f.input.adapters.preflight = async () => ({ ...f.ready(false), [key]: key === "currentUnknown" || key === "validLeases" ? 1 : false });
      await assert.rejects(runWindowsInstallTransaction(f.input), error => error.code === "install_readiness_failed");
      assert.ok(!f.calls.includes("lock"));
    } finally { fs.rmSync(f.files.root, { recursive: true, force: true }); }
  });
}

test("recovery dependency failure restores once, defers warmup and consumes rollback", async () => {
  const f = recoveryDependencyFixture();
  try {
    f.input.adapters.postflight = async () => ({ ...f.passiveReady(), manifestsMatch: false });
    await assert.rejects(runWindowsInstallTransaction(f.input), error => {
      assert.equal(error.code, "post_install_provenance_failed");
      assert.equal(error.details.installerDispatchCount, 1);
      assert.equal(error.details.lockRetainedForSafety, false);
      return true;
    });
    assert.equal(f.calls.filter(v => v === "installer").length, 1);
    assert.equal(f.calls.filter(v => v === "rollback").length, 1);
    assert.ok(f.calls.includes("handoff:rollback") && f.calls.includes("unlock"));
    assert.ok(!f.calls.includes("FORBIDDEN-WARMUP"));
  } finally { fs.rmSync(f.files.root, { recursive: true, force: true }); }
});

test("recovery dependency UNKNOWN installer retains lock and does not restore or replay", async () => {
  const f = recoveryDependencyFixture();
  try {
    f.input.adapters.runInstaller = async () => { f.calls.push("installer"); throw new Error("UNKNOWN secret-token"); };
    await assert.rejects(runWindowsInstallTransaction(f.input), error => {
      assert.equal(error.code, "installer_tree_settlement_unproved");
      assert.equal(error.details.lockRetainedForSafety, true);
      assert.ok(!JSON.stringify(error).includes("secret-token")); return true;
    });
    assert.equal(f.calls.filter(v => v === "installer").length, 1);
    assert.ok(!f.calls.includes("rollback") && !f.calls.includes("unlock"));
  } finally { fs.rmSync(f.files.root, { recursive: true, force: true }); }
});

test("recovery dependency failed candidate stop prevents rollback mutation and retains lock", async () => {
  const f = recoveryDependencyFixture();
  try {
    f.input.adapters.postflight = async () => ({ ...f.passiveReady(), manifestsMatch: false });
    f.input.adapters.stopNewRuntime = async () => { throw new Error("not stopped"); };
    await assert.rejects(runWindowsInstallTransaction(f.input), error => error.code === "rollback_failed" && error.details.lockRetainedForSafety);
    assert.ok(!f.calls.includes("rollback") && !f.calls.includes("unlock"));
  } finally { fs.rmSync(f.files.root, { recursive: true, force: true }); }
});

for (const phase of ["candidate", "rollback", "previous-runtime"]) test(`dependency rejects unsupported ${phase} startup plan before draining`, async () => {
  const f = recoveryDependencyFixture();
  try {
    const original = f.input.adapters.verifyPreparedStartup;
    f.input.adapters.verifyPreparedStartup = async value => value.phase === phase ? { prepared: false } : original(value);
    await assert.rejects(runWindowsInstallTransaction(f.input), error => error.code === "recovery_startup_plan_unproved");
    assert.ok(!f.calls.some(v => ["lock", "claim", "installer"].includes(v) || v.startsWith("stop:")));
  } finally { fs.rmSync(f.files.root, { recursive: true, force: true }); }
});

test("dependency rollback Browser ownership change retains lock instead of declaring recovery", async () => {
  const f = recoveryDependencyFixture();
  try {
    f.input.adapters.postflight = async () => ({ ...f.passiveReady(), manifestsMatch: false });
    const original = f.input.adapters.readBrowserOwnership;
    f.input.adapters.readBrowserOwnership = async value => value.phase === "rollback-postflight" ? { complete: false } : original(value);
    await assert.rejects(runWindowsInstallTransaction(f.input), error => error.code === "rollback_failed" && error.details.lockRetainedForSafety);
    assert.ok(f.calls.includes("rollback") && !f.calls.includes("unlock"));
  } finally { fs.rmSync(f.files.root, { recursive: true, force: true }); }
});

test("duplicate dependency identity fails before a second lock or process drain", async () => {
  const f = recoveryDependencyFixture();
  try {
    f.input.adapters.claimOperationIdentity = async () => false;
    await assert.rejects(runWindowsInstallTransaction(f.input), error => error.code === "duplicate_installer_operation");
    assert.ok(!f.calls.some(v => v === "lock" || v.startsWith("stop:") || v === "installer"));
  } finally { fs.rmSync(f.files.root, { recursive: true, force: true }); }
});

test("dependency dry-run proves absence without lock, claim, installer, warmup or startup", async () => {
  const f = recoveryDependencyFixture();
  try {
    f.input.mode = "DRY_RUN";
    const result = await runWindowsInstallTransaction(f.input);
    assert.equal(result.status, "DEPENDENCY_PREFLIGHT_READY_NOT_INSTALLED");
    assert.deepEqual(result.preservedPids, []);
    assert.ok(!f.calls.some(v => ["lock", "claim", "installer", "start", "FORBIDDEN-WARMUP"].includes(v)));
  } finally { fs.rmSync(f.files.root, { recursive: true, force: true }); }
});

for (const field of ["startupMode", "startupOperationIdentity", "browserStartupActions", "modelWarmupRequests", "visibleOwnedWindowCount", "historyUnchanged", "generationUnchanged", "stableSamples"]) {
  test(`dependency startup receipt ${field} mismatch cannot settle successful install`, async () => {
    const f = recoveryDependencyFixture();
    try {
      const original = f.input.adapters.verifyStartupHandoff;
      f.input.adapters.verifyStartupHandoff = async value => {
        const proof = await original(value);
        return value.phase === "candidate" ? { ...proof, [field]: null } : proof;
      };
      await assert.rejects(runWindowsInstallTransaction(f.input), error => error.code === "recovery_startup_handoff_unproved");
      assert.equal(f.calls.filter(v => v === "installer").length, 1);
      assert.equal(f.calls.filter(v => v === "rollback").length, 1);
      assert.ok(!f.calls.includes("FORBIDDEN-WARMUP"));
    } finally { fs.rmSync(f.files.root, { recursive: true, force: true }); }
  });
}

test("dependency pre-dispatch quiescence failure restores previous runtime with zero catalog requests", async () => {
  const f = recoveryDependencyFixture();
  try {
    f.input.adapters.waitForProcessExit = async () => [11];
    await assert.rejects(runWindowsInstallTransaction(f.input), error => error.code === "process_quiescence_failed");
    assert.ok(f.calls.includes("restore-previous") && f.calls.includes("handoff:previous-runtime"));
    assert.ok(!f.calls.includes("installer") && !f.calls.includes("FORBIDDEN-WARMUP"));
  } finally { fs.rmSync(f.files.root, { recursive: true, force: true }); }
});

for (const boundary of ["prepare", "before-claim", "before-lock", "before-stop"]) {
  test(`checkpoint ${boundary} mismatch rejects before any process stop or installer`, async () => {
    const f = recoveryDependencyFixture();
    try {
      const original = f.input.adapters.readRecoveryCheckpoint;
      f.input.adapters.readRecoveryCheckpoint = async value => {
        const s = await original(value);
        if (value.boundary === boundary) {
          if (boundary === "prepare") s.after.tables[0].rows++;
          else { s.before.tables[0].rows++; s.after.tables[0].rows++; }
        }
        return s;
      };
      await assert.rejects(runWindowsInstallTransaction(f.input), error => /^recovery_checkpoint_/.test(error.code));
      assert.ok(!f.calls.some(v => v.startsWith("stop:") || v === "installer" || v === "restore-previous"));
      if (boundary === "before-stop") assert.ok(f.calls.includes("unlock"));
      else assert.ok(!f.calls.includes("lock"));
    } finally { fs.rmSync(f.files.root, { recursive: true, force: true }); }
  });
}

test("dependency refuses a legacy adapter with only prepared/history booleans", async () => {
  const f = recoveryDependencyFixture();
  try {
    delete f.input.adapters.readRecoveryCheckpoint;
    await assert.rejects(runWindowsInstallTransaction(f.input), { code: "invalid_install_contract" });
    assert.equal(f.calls.length, 0);
  } finally { fs.rmSync(f.files.root, { recursive: true, force: true }); }
});

for (const phase of ["candidate", "rollback", "previous-runtime"]) {
  test(`checkpoint binding missing from ${phase} startup proof refuses before claim or lock`, async () => {
    const f = recoveryDependencyFixture();
    try {
      const original = f.input.adapters.verifyPreparedStartup;
      f.input.adapters.verifyPreparedStartup = async value => {
        const proof = await original(value);
        if (value.phase === phase) delete proof.checkpointStateSha256;
        return proof;
      };
      await assert.rejects(runWindowsInstallTransaction(f.input), { code: "recovery_checkpoint_plan_mismatch" });
      assert.ok(!f.calls.some(v => ["claim", "lock", "installer"].includes(v) || v.startsWith("stop:")));
    } finally { fs.rmSync(f.files.root, { recursive: true, force: true }); }
  });
}

test("checkpoint is propagated to candidate and independently checked on both sides of lock", async () => {
  const f = recoveryDependencyFixture();
  try {
    let start;
    f.input.adapters.startRuntime = async value => { start = value; f.calls.push("start"); };
    const result = await runWindowsInstallTransaction(f.input);
    assert.match(start.checkpointStateSha256, /^[a-f0-9]{64}$/);
    assert.equal(start.startupPlanSha256, "d".repeat(64));
    const at = name => f.calls.indexOf(name);
    assert.ok(at("checkpoint:before-lock") < at("lock"));
    assert.ok(at("lock") < at("checkpoint:before-stop") && at("checkpoint:before-stop") < at("stop:10,11,12"));
    assert.ok(at("wait") < at("checkpoint:before-installer") && at("checkpoint:before-installer") < at("installer"));
    assert.ok(at("checkpoint:candidate-before-start") < at("start") && at("start") < at("checkpoint:candidate-handoff"));
    assert.equal(result.installerDispatchCount, 1);
  } finally { fs.rmSync(f.files.root, { recursive: true, force: true }); }
});

test("shutdown history drift is rejected before installer dispatch and cannot authorize old startup", async () => {
  const f = recoveryDependencyFixture();
  try {
    let stopped = false;
    const stop = f.input.adapters.stopProcesses;
    f.input.adapters.stopProcesses = async (...args) => { const receipt = await stop(...args); stopped = true; return receipt; };
    const original = f.input.adapters.readRecoveryCheckpoint;
    f.input.adapters.readRecoveryCheckpoint = async value => {
      const s = await original(value);
      if (stopped) { s.before.tables[0].rows++; s.after.tables[0].rows++; }
      return s;
    };
    await assert.rejects(runWindowsInstallTransaction(f.input), error =>
      error.code === "previous_runtime_restore_failed" && error.details.lockRetainedForSafety);
    assert.ok(f.calls.includes("checkpoint:before-installer"));
    assert.ok(!f.calls.includes("installer") && !f.calls.includes("restore-previous") && !f.calls.includes("unlock"));
  } finally { fs.rmSync(f.files.root, { recursive: true, force: true }); }
});

test("checkpoint failure before candidate startup permits only a separately unchanged rollback checkpoint", async () => {
  const f = recoveryDependencyFixture();
  try {
    const original = f.input.adapters.readRecoveryCheckpoint;
    f.input.adapters.readRecoveryCheckpoint = async value => {
      if (value.boundary === "candidate-before-start") throw new Error("unavailable sample secret-token");
      return original(value);
    };
    await assert.rejects(runWindowsInstallTransaction(f.input), error => {
      assert.equal(error.code, "recovery_checkpoint_adapter_failed");
      assert.ok(!JSON.stringify(error).includes("secret-token"));
      assert.equal(error.details.lockRetainedForSafety, false); return true;
    });
    assert.ok(!f.calls.includes("start"));
    assert.ok(f.calls.includes("checkpoint:rollback-before-start") && f.calls.includes("checkpoint:rollback-handoff"));
    assert.equal(f.calls.filter(v => v === "installer").length, 1);
  } finally { fs.rmSync(f.files.root, { recursive: true, force: true }); }
});

test("history drift after candidate start cannot be waived by historyUnchanged=true or by file rollback", async () => {
  const f = recoveryDependencyFixture();
  try {
    let changed = false;
    f.input.adapters.startRuntime = async () => { changed = true; f.calls.push("start"); };
    const original = f.input.adapters.readRecoveryCheckpoint;
    f.input.adapters.readRecoveryCheckpoint = async value => {
      const s = await original(value);
      if (changed) { s.before.tables[0].rows++; s.after.tables[0].rows++; }
      return s;
    };
    await assert.rejects(runWindowsInstallTransaction(f.input), error => error.code === "rollback_failed" && error.details.lockRetainedForSafety);
    assert.ok(!f.calls.some(v => v.startsWith("rollback-start:")) && !f.calls.includes("unlock"));
    assert.equal(f.calls.filter(v => v === "installer").length, 1);
  } finally { fs.rmSync(f.files.root, { recursive: true, force: true }); }
});

test("pre-installer previous-runtime recovery must verify the same checkpoint before startup", async () => {
  const f = recoveryDependencyFixture();
  try {
    f.input.adapters.waitForProcessExit = async () => [11];
    await assert.rejects(runWindowsInstallTransaction(f.input), { code: "process_quiescence_failed" });
    assert.ok(f.calls.indexOf("checkpoint:previous-runtime-before-start") < f.calls.indexOf("restore-previous"));
    assert.ok(f.calls.includes("checkpoint:previous-runtime-handoff"));
    assert.ok(!f.calls.includes("installer"));
  } finally { fs.rmSync(f.files.root, { recursive: true, force: true }); }
});

for (const field of ["checkpointStateSha256", "startupPlanSha256"]) test(`reject swapped ${field} at candidate handoff and validate rollback independently`, async () => {
  const f = recoveryDependencyFixture();
  try {
    const original = f.input.adapters.verifyStartupHandoff;
    f.input.adapters.verifyStartupHandoff = async value => {
      const proof = await original(value);
      if (value.phase === "candidate") proof[field] = "f".repeat(64);
      return proof;
    };
    await assert.rejects(runWindowsInstallTransaction(f.input), { code: "recovery_checkpoint_handoff_mismatch" });
    assert.ok(f.calls.includes("checkpoint:rollback-handoff") && f.calls.includes("unlock"));
  } finally { fs.rmSync(f.files.root, { recursive: true, force: true }); }
});

test("process ownership follows descendants while preserving the dedicated browser tree", () => {
  const plan = planOwnedProcesses({
    processes: processAudit(),
    stoppableExecutablePaths: [MAIN, BUN],
    preservedCommandMarkers: [PROFILE],
  });
  assert.deepEqual(plan.stoppable.map(record => record.pid), [10, 11, 12]);
  assert.deepEqual(plan.preserved.map(record => record.pid), [20, 21]);
});

test("process ownership rejects a child older than its claimed parent pid", () => {
  const audit = processAudit();
  audit.processes.find(record => record.pid === 11).createdAtMs = 90;
  assert.throws(() => planOwnedProcesses({
    processes: audit,
    stoppableExecutablePaths: [MAIN, BUN],
    preservedCommandMarkers: [PROFILE],
  }), error => {
    assert.equal(error.code, "process_audit_invalid");
    return true;
  });
});

test("bounded read-only process audit retries only ETIMEDOUT and preserves bounded evidence", async () => {
  const evidence = [];
  const inputs = [];
  let calls = 0;
  const audit = createBoundedReadOnlyProcessAudit({
    maxAttempts: 2,
    retryDelayMs: 1,
    sleep: async delayMs => assert.equal(delayMs, 1),
    onEvidence: record => evidence.push(record),
    audit: async input => {
      inputs.push(input);
      calls += 1;
      if (calls === 1) {
        const error = new Error("PowerShell output with Bearer secret");
        error.code = "ETIMEDOUT";
        throw error;
      }
      return processAudit();
    },
  });
  const result = await audit({ phase: "activation-sample-2" });
  assert.equal(result.queryCompleted, true);
  assert.deepEqual(inputs.map(input => [input.phase, input.readOnly, input.auditAttempt]), [
    ["activation-sample-2", true, 1],
    ["activation-sample-2", true, 2],
  ]);
  assert.deepEqual(evidence, [
    { type: "read-only-process-audit-attempt", phase: "activation-sample-2", attempt: 1,
      result: "RETRYING", code: "ETIMEDOUT" },
    { type: "read-only-process-audit-attempt", phase: "activation-sample-2", attempt: 2,
      result: "PASS", code: null },
  ]);
  assert.equal(JSON.stringify(evidence).includes("secret"), false);
});

test("bounded read-only process audit does not retry unknown or incomplete evidence", async () => {
  let unknownCalls = 0;
  const unknown = createBoundedReadOnlyProcessAudit({
    retryDelayMs: 0,
    audit: async () => {
      unknownCalls += 1;
      throw new Error("unknown secret");
    },
  });
  await assert.rejects(unknown({ phase: "before-stop" }), error => {
    assert.equal(error.code, "read_only_process_audit_failed");
    assert.deepEqual(error.details, { phase: "before-stop", attempts: 1, lastCode: "UNKNOWN" });
    assert.equal(JSON.stringify(error).includes("secret"), false);
    return true;
  });
  assert.equal(unknownCalls, 1);

  let incompleteCalls = 0;
  const incomplete = createBoundedReadOnlyProcessAudit({
    retryDelayMs: 0,
    audit: async () => {
      incompleteCalls += 1;
      return { queryCompleted: false, moduleAuditComplete: false, processes: [] };
    },
  });
  await assert.rejects(incomplete({ phase: "after-stop" }), error => {
    assert.equal(error.code, "process_audit_incomplete");
    return true;
  });
  assert.equal(incompleteCalls, 1);
});

test("bounded read-only process audit exhausts timeout without unbounded replay", async () => {
  let calls = 0;
  const audit = createBoundedReadOnlyProcessAudit({
    maxAttempts: 2,
    retryDelayMs: 0,
    audit: async () => {
      calls += 1;
      const error = new Error("private process output");
      error.code = "ETIMEDOUT";
      throw error;
    },
  });
  await assert.rejects(audit({ phase: "activation-sample-3" }), error => {
    assert.equal(error.code, "read_only_process_audit_timeout");
    assert.deepEqual(error.details, {
      phase: "activation-sample-3",
      attempts: 2,
      lastCode: "ETIMEDOUT",
    });
    assert.equal(JSON.stringify(error).includes("private process output"), false);
    return true;
  });
  assert.equal(calls, 2);
  assert.throws(() => createBoundedReadOnlyProcessAudit({ audit: async () => processAudit(), maxAttempts: 3 }),
    error => {
      assert.equal(error.code, "invalid_install_contract");
      return true;
    });
});

test("activation reservation is prepared once and verified before installer dispatch", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zhiluopan-activation-preparation-"));
  const activationRoot = path.join(root, "activation");
  const activationParent = path.join(activationRoot, "install-r3");
  fs.mkdirSync(activationRoot);
  const input = {
    activationRoot,
    stagedRoot: path.join(activationParent, "staged"),
    displacedRoot: path.join(activationParent, "displaced"),
    operationIdentity: "formal-install-r3-unique",
  };
  try {
    const prepared = prepareActivationReservation(input);
    assert.equal(prepared.reservation.installerDispatchCount, 0);
    assert.deepEqual(verifyPreparedActivationReservation(input).reservation, prepared.reservation);
    assert.throws(() => prepareActivationReservation(input), error => {
      assert.equal(error.code, "prepared_activation_identity_claimed");
      return true;
    });
    assert.throws(() => verifyPreparedActivationReservation({ ...input, operationIdentity: "different" }), error => {
      assert.equal(error.code, "prepared_activation_reservation_mismatch");
      return true;
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("activation reservation rejects missing, escaped, and linked parents with stable codes", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zhiluopan-activation-invalid-"));
  const activationRoot = path.join(root, "activation");
  fs.mkdirSync(activationRoot);
  const parent = path.join(activationRoot, "install-r4");
  const input = {
    activationRoot,
    stagedRoot: path.join(parent, "staged"),
    displacedRoot: path.join(parent, "displaced"),
    operationIdentity: "formal-install-r4-unique",
  };
  try {
    assert.throws(() => verifyPreparedActivationReservation(input), error => {
      assert.equal(error.code, "prepared_activation_parent_missing");
      return true;
    });
    assert.throws(() => prepareActivationReservation({
      ...input,
      stagedRoot: path.join(root, "escaped", "staged"),
    }), error => {
      assert.equal(error.code, "invalid_activation_preparation_contract");
      return true;
    });
    prepareActivationReservation(input);
    const linkedIo = Object.create(fs);
    linkedIo.lstatSync = target => target === parent
      ? { isDirectory: () => true, isSymbolicLink: () => true }
      : fs.lstatSync(target);
    assert.throws(() => verifyPreparedActivationReservation(input, linkedIo), error => {
      assert.equal(error.code, "prepared_activation_parent_invalid");
      return true;
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("dry-run records the exact stop plan without lock, stop, rename, claim, install, or rollback", async () => {
  const value = controllerFixture({ input: { mode: "DRY_RUN" } });
  try {
    const result = await runWindowsInstallTransaction(value.input);
    assert.equal(result.ok, true);
    assert.deepEqual(result.stoppablePids, [10, 11, 12]);
    assert.deepEqual(result.preservedPids, [20, 21]);
    assert.deepEqual(value.calls, ["preflight:false", "audit:dry-run"]);
    assert.equal(result.history.at(-1).state, "DRY_RUN_READY");
  } finally {
    fs.rmSync(value.files.root, { recursive: true, force: true });
  }
});

test("install transaction recovers one after-stop ETIMEDOUT without replaying installer or runtime effects", async () => {
  let audits = 0;
  const evidence = [];
  const value = controllerFixture({
    input: {
      processAuditMaxAttempts: 2,
      processAuditRetryDelayMs: 0,
      processAuditSleep: async () => {},
      onReadOnlyProcessAuditEvidence: record => evidence.push(record),
    },
    adapters: {
      listProcesses: async input => {
        value.calls.push(`audit:${input.phase}:${input.auditAttempt}`);
        audits += 1;
        if (audits === 1) return processAudit();
        if (audits === 2) {
          const error = new Error("PowerShell process snapshot timed out with private output");
          error.code = "ETIMEDOUT";
          throw error;
        }
        return processAudit({ afterStop: true });
      },
    },
  });
  try {
    const result = await runWindowsInstallTransaction(value.input);
    assert.equal(result.ok, true);
    assert.equal(result.installerDispatchCount, 1);
    assert.equal(value.calls.filter(call => call === "installer").length, 1);
    assert.equal(value.calls.filter(call => call === "start").length, 1);
    assert.equal(value.calls.filter(call => call === "warm:candidate").length, 1);
    assert.deepEqual(value.calls.filter(call => call.startsWith("audit:")), [
      "audit:before-stop:1",
      "audit:after-stop:1",
      "audit:after-stop:2",
    ]);
    assert.deepEqual(evidence.map(record => [record.phase, record.attempt, record.result]), [
      ["before-stop", 1, "PASS"],
      ["after-stop", 1, "RETRYING"],
      ["after-stop", 2, "PASS"],
    ]);
    assert.equal(JSON.stringify(result).includes("private output"), false);
  } finally {
    fs.rmSync(value.files.root, { recursive: true, force: true });
  }
});

test("activation barrier retries one read-only audit timeout without duplicating any side effect", async () => {
  let activationAudits = 0;
  const value = controllerFixture({ adapters: {
    activateCandidate: async () => {
      value.calls.push("activate");
      const boundedAudit = createBoundedReadOnlyProcessAudit({
        maxAttempts: 2,
        retryDelayMs: 0,
        audit: async input => {
          value.calls.push(`activation-audit:${input.auditAttempt}`);
          activationAudits += 1;
          if (activationAudits === 1) {
            const error = new Error("frozen full-machine module enumeration timed out");
            error.code = "ETIMEDOUT";
            throw error;
          }
          return processAudit({ afterStop: true });
        },
      });
      await boundedAudit({ phase: "activation-sample-2" });
      activatePayload(value.files);
      return { ok: true };
    },
  } });
  try {
    const result = await runWindowsInstallTransaction(value.input);
    assert.equal(result.ok, true);
    assert.equal(result.installerDispatchCount, 1);
    for (const call of ["installer", "activate", "start", "warm:candidate"]) {
      assert.equal(value.calls.filter(value => value === call).length, 1);
    }
    assert.deepEqual(value.calls.filter(call => call.startsWith("activation-audit:")), [
      "activation-audit:1", "activation-audit:2",
    ]);
  } finally {
    fs.rmSync(value.files.root, { recursive: true, force: true });
  }
});

test("activation barrier timeout exhaustion rolls back exactly once without runtime or warm-up dispatch", async () => {
  const value = controllerFixture({ adapters: {
    activateCandidate: async () => {
      value.calls.push("activate");
      const boundedAudit = createBoundedReadOnlyProcessAudit({
        maxAttempts: 2,
        retryDelayMs: 0,
        audit: async input => {
          value.calls.push(`activation-audit:${input.auditAttempt}`);
          const error = new Error("private PowerShell output");
          error.code = "ETIMEDOUT";
          throw error;
        },
      });
      await boundedAudit({ phase: "activation-sample-2" });
      throw new Error("unreachable");
    },
  } });
  try {
    await assert.rejects(runWindowsInstallTransaction(value.input), error => {
      assert.equal(error.code, "read_only_process_audit_timeout");
      assert.equal(error.details.installerDispatchCount, 1);
      assert.deepEqual(error.details.originalDetails, {
        phase: "activation-sample-2", attempts: 2, lastCode: "ETIMEDOUT",
      });
      assert.equal(JSON.stringify(error).includes("private PowerShell output"), false);
      return true;
    });
    assert.equal(value.calls.filter(call => call === "installer").length, 1);
    assert.equal(value.calls.filter(call => call === "rollback").length, 1);
    assert.equal(value.calls.filter(call => call === "verify-rollback").length, 1);
    assert.equal(value.calls.includes("start"), false);
    assert.equal(value.calls.includes("warm:candidate"), false);
  } finally {
    fs.rmSync(value.files.root, { recursive: true, force: true });
  }
});

test("current UNKNOWN blocks before lock or process enumeration", async () => {
  const value = controllerFixture({ adapters: {
    preflight: async () => { value.calls.push("preflight:false"); return readiness({ currentUnknown: 1 }); },
  } });
  try {
    await assert.rejects(runWindowsInstallTransaction(value.input), error => {
      assert.equal(error.code, "install_readiness_failed");
      assert.equal(error.details.installerDispatchCount, 0);
      return true;
    });
    assert.deepEqual(value.calls, ["preflight:false"]);
  } finally {
    fs.rmSync(value.files.root, { recursive: true, force: true });
  }
});

test("incomplete rollback byte evidence blocks before maintenance or installer dispatch", async () => {
  for (const field of [
    "rollbackManifestReady",
    "rollbackProgramReady",
    "rollbackManagedReady",
    "rollbackPayloadShaVerified",
    "rollbackStateReady",
  ]) {
    const value = controllerFixture({ adapters: {
      preflight: async () => {
        value.calls.push("preflight:false");
        return readiness({ [field]: false });
      },
    } });
    try {
      await assert.rejects(runWindowsInstallTransaction(value.input), error => {
        assert.equal(error.code, "install_readiness_failed");
        assert.equal(error.details.installerDispatchCount, 0);
        return true;
      });
      assert.deepEqual(value.calls, ["preflight:false"]);
    } finally {
      fs.rmSync(value.files.root, { recursive: true, force: true });
    }
  }
});

test("missing prepared activation parent fails before lock and installer dispatch", async () => {
  const value = controllerFixture({ adapters: {
    verifyPreparedActivation: async () => {
      value.calls.push("prepared");
      const error = new (require("../electron/windows-install-controller.cjs").WindowsInstallControllerError)(
        "prepared_activation_parent_missing", "reserved parent missing");
      throw error;
    },
  } });
  try {
    await assert.rejects(runWindowsInstallTransaction(value.input), error => {
      assert.equal(error.code, "prepared_activation_parent_missing");
      assert.equal(error.details.installerDispatchCount, 0);
      return true;
    });
    assert.deepEqual(value.calls, ["preflight:false", "prepared"]);
    assert.equal(value.calls.includes("lock"), false);
    assert.equal(value.calls.includes("installer"), false);
  } finally {
    fs.rmSync(value.files.root, { recursive: true, force: true });
  }
});

test("an incomplete module audit fails closed in dry-run", async () => {
  const value = controllerFixture({ input: { mode: "DRY_RUN" }, adapters: {
    listProcesses: async () => ({ queryCompleted: true, moduleAuditComplete: false, processes: [] }),
  } });
  try {
    await assert.rejects(runWindowsInstallTransaction(value.input), error => {
      assert.equal(error.code, "process_audit_incomplete");
      return true;
    });
    assert.equal(value.calls.includes("lock"), false);
  } finally {
    fs.rmSync(value.files.root, { recursive: true, force: true });
  }
});

test("controller and mapped-module consumer reject non-array modules instead of calling array methods", async () => {
  const malformed = processAudit({ afterStop: true });
  malformed.processes[0].modules = {};
  const value = controllerFixture({ input: { mode: "DRY_RUN" }, adapters: {
    listProcesses: async () => malformed,
  } });
  try {
    await assert.rejects(runWindowsInstallTransaction(value.input), error => {
      assert.equal(error.code, "process_audit_invalid");
      return true;
    });
    assert.throws(() => mappedModuleOwners(malformed.processes, value.input.requiredModulePaths), error => {
      assert.equal(error.code, "process_audit_invalid");
      return true;
    });
    assert.equal(value.calls.includes("lock"), false);
    assert.equal(value.calls.includes("installer"), false);
  } finally {
    fs.rmSync(value.files.root, { recursive: true, force: true });
  }
});

test("rename probe proves and restores each required file", () => {
  const value = fileFixture();
  try {
    const required = [path.join(value.installed, "Codex Web GPT.exe"), path.join(value.installed, "d3dcompiler_47.dll")];
    assert.deepEqual(probeRenameRoundTrip(required).map(record => record.released), [true, true]);
    for (const filePath of required) assert.equal(fs.existsSync(filePath), true);
    assert.deepEqual(fs.readdirSync(value.installed).filter(name => name.includes("install-probe")), []);
  } finally {
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test("rename probe rejects a missing required file with a stable fail-closed code", () => {
  const value = fileFixture();
  try {
    const missing = path.join(value.installed, "missing.dll");
    assert.throws(() => probeRenameRoundTrip([missing]), error => {
      assert.equal(error.code, "file_lock_probe_failed");
      return true;
    });
  } finally {
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test("happy install dispatches once, verifies exact bytes, preserves browser, and releases the lock", async () => {
  const value = controllerFixture();
  try {
    const result = await runWindowsInstallTransaction(value.input);
    assert.equal(result.ok, true);
    assert.equal(result.installerDispatchCount, 1);
    assert.equal(result.payload.payloadFiles, 3);
    assert.deepEqual(result.catalogWarmup, catalogWarmup());
    assert.deepEqual(value.calls, [
      "preflight:false", "prepared", "lock", "preflight:true", "audit:before-stop", "stop:10,11,12", "wait",
      "audit:after-stop", "claim", "installer", "materialize", "activate", "start", "warm:candidate",
      "postflight", "unlock",
    ]);
    assert.deepEqual(result.history.slice(-3).map(record => record.state), [
      "POST_INSTALL_VERIFIED", "LOCK_RELEASED", "COMPLETED",
    ]);
  } finally {
    fs.rmSync(value.files.root, { recursive: true, force: true });
  }
});

test("mapped required module fails closed before claim or installer dispatch", async () => {
  let audits = 0;
  const value = controllerFixture({ adapters: {
    listProcesses: async () => { audits += 1; return audits === 1 ? processAudit() : processAudit({ afterStop: true, mapped: true }); },
  } });
  value.input.adapters.listProcesses = async input => {
    value.calls.push(`audit:${input.phase}`);
    audits += 1;
    if (audits === 1) return processAudit();
    const audit = processAudit({ afterStop: true });
    audit.processes.push({ pid: 99, parentPid: 1, createdAtMs: 300, executablePath: "C:\\Other\\observer.exe", commandLine: "observer", modules: value.input.requiredModulePaths });
    return audit;
  };
  try {
    await assert.rejects(runWindowsInstallTransaction(value.input), error => {
      assert.equal(error.code, "module_quiescence_failed");
      assert.equal(error.details.installerDispatchCount, 0);
      return true;
    });
    assert.equal(value.calls.includes("claim"), false);
    assert.equal(value.calls.includes("installer"), false);
    assert.equal(value.calls.includes("rollback"), false);
    assert.equal(value.calls.filter(call => call === "restore-previous").length, 1);
    assert.equal(value.calls.filter(call => call === "warm:previous-runtime").length, 1);
    assert.equal(value.calls.filter(call => call === "verify-previous").length, 1);
    assert.equal(value.calls.at(-1), "unlock");
  } finally {
    fs.rmSync(value.files.root, { recursive: true, force: true });
  }
});

test("duplicate operation identity cannot start the installer", async () => {
  const value = controllerFixture({ adapters: {
    claimOperationIdentity: async () => { value.calls.push("claim"); return false; },
  } });
  try {
    await assert.rejects(runWindowsInstallTransaction(value.input), error => {
      assert.equal(error.code, "duplicate_installer_operation");
      assert.equal(error.details.installerDispatchCount, 0);
      return true;
    });
    assert.equal(value.calls.includes("installer"), false);
    assert.equal(value.calls.includes("rollback"), false);
    assert.equal(value.calls.filter(call => call === "restore-previous").length, 1);
    assert.equal(value.calls.filter(call => call === "warm:previous-runtime").length, 1);
    assert.equal(value.calls.filter(call => call === "verify-previous").length, 1);
  } finally {
    fs.rmSync(value.files.root, { recursive: true, force: true });
  }
});

test("failure before installer dispatch is terminal when the previous runtime cannot be restored", async () => {
  const value = controllerFixture({ adapters: {
    claimOperationIdentity: async () => { value.calls.push("claim"); return false; },
    verifyPreviousRuntime: async () => { value.calls.push("verify-previous"); return { restored: false }; },
  } });
  try {
    await assert.rejects(runWindowsInstallTransaction(value.input), error => {
      assert.equal(error.code, "previous_runtime_restore_failed");
      assert.equal(error.details.history.at(-1).state, "FAILED_CLOSED");
      return true;
    });
    assert.equal(value.calls.includes("installer"), false);
    assert.equal(value.calls.filter(call => call === "restore-previous").length, 1);
    assert.equal(value.calls.filter(call => call === "rollback").length, 0);
  } finally {
    fs.rmSync(value.files.root, { recursive: true, force: true });
  }
});

test("staged payload mismatch stops before activation and rolls back exactly once", async () => {
  const value = controllerFixture({ adapters: {
    materializeCandidate: async () => {
      value.calls.push("materialize");
      materializePayload(value.files, { omit: "d3dcompiler_47.dll" });
      return { ok: true };
    },
  } });
  try {
    await assert.rejects(runWindowsInstallTransaction(value.input), error => {
      assert.equal(error.code, "installed_payload_mismatch");
      assert.equal(error.details.installerDispatchCount, 1);
      assert.equal(error.details.history.at(-1).state, "FAILED_CLOSED");
      return true;
    });
    assert.equal(value.calls.filter(call => call === "installer").length, 1);
    assert.equal(value.calls.includes("activate"), false);
    assert.equal(value.calls.filter(call => call === "stop-new").length, 1);
    assert.equal(value.calls.filter(call => call === "rollback").length, 1);
    assert.ok(value.calls.indexOf("stop-new") < value.calls.indexOf("rollback"));
    assert.equal(value.calls.at(-1), "unlock");
  } finally {
    fs.rmSync(value.files.root, { recursive: true, force: true });
  }
});

test("an unproved rollback remains fail closed and is never described as restored", async () => {
  const value = controllerFixture({ adapters: {
    runInstaller: async () => {
      value.calls.push("installer");
      throw new WindowsInstallerLifecycleError("installer_failed", "settled failure", {
        terminationCompleted: true,
      });
    },
    verifyRollback: async () => { value.calls.push("verify-rollback"); return { restored: false }; },
  } });
  try {
    await assert.rejects(runWindowsInstallTransaction(value.input), error => {
      assert.equal(error.code, "rollback_failed");
      assert.equal(error.details.history.at(-1).state, "FAILED_CLOSED");
      return true;
    });
    assert.equal(value.calls.filter(call => call === "installer").length, 1);
    assert.equal(value.calls.filter(call => call === "rollback").length, 1);
    assert.equal(value.calls.filter(call => call === "warm:rollback").length, 1);
  } finally {
    fs.rmSync(value.files.root, { recursive: true, force: true });
  }
});

for (const [label, warmup] of [
  ["401", catalogWarmup({ ok: false, httpStatus: 401, catalogReady: false })],
  ["403", catalogWarmup({ ok: false, httpStatus: 403, catalogReady: false })],
  ["5xx", catalogWarmup({ ok: false, httpStatus: 503, catalogReady: false })],
  ["missing credentials", catalogWarmup({ ok: false, httpStatus: null, catalogReady: false })],
  ["catalog false", catalogWarmup({ catalogReady: false })],
  ["duplicate request", catalogWarmup({ requestCount: 2 })],
]) {
  test(`candidate model catalog warm-up rejects ${label} and rolls back without installer replay`, async () => {
    const value = controllerFixture({ adapters: {
      warmModelCatalog: async input => {
        value.calls.push(`warm:${input.phase}`);
        return input.phase === "candidate" ? warmup : catalogWarmup();
      },
    } });
    try {
      await assert.rejects(runWindowsInstallTransaction(value.input), error => {
        assert.equal(error.code, "model_catalog_warmup_failed");
        assert.equal(error.details.installerDispatchCount, 1);
        assert.equal(error.details.history.at(-1).state, "FAILED_CLOSED");
        return true;
      });
      assert.equal(value.calls.filter(call => call === "installer").length, 1);
      assert.equal(value.calls.filter(call => call === "warm:candidate").length, 1);
      assert.equal(value.calls.filter(call => call === "rollback").length, 1);
      assert.equal(value.calls.filter(call => call === "warm:rollback").length, 1);
      assert.equal(value.calls.filter(call => call === "verify-rollback").length, 1);
      assert.equal(value.calls.includes("postflight"), false);
    } finally {
      fs.rmSync(value.files.root, { recursive: true, force: true });
    }
  });
}

test("model catalog warm-up timeout redacts adapter secrets and still verifies one rollback", async () => {
  const secret = "Bearer tp14-secret-must-not-appear";
  const value = controllerFixture({ adapters: {
    warmModelCatalog: async input => {
      value.calls.push(`warm:${input.phase}`);
      if (input.phase === "candidate") throw new Error(`timeout ${secret}`);
      return catalogWarmup();
    },
  } });
  try {
    await assert.rejects(runWindowsInstallTransaction(value.input), error => {
      assert.equal(error.code, "model_catalog_warmup_failed");
      assert.equal(error.details.history.find(record => record.state === "ROLLBACK_REQUIRED")?.details.code,
        "model_catalog_warmup_failed");
      assert.equal(JSON.stringify(error).includes(secret), false);
      assert.equal(JSON.stringify(error.details).includes(secret), false);
      return true;
    });
    assert.equal(value.calls.filter(call => call === "installer").length, 1);
    assert.equal(value.calls.filter(call => call === "rollback").length, 1);
    assert.equal(value.calls.filter(call => call === "verify-rollback").length, 1);
  } finally {
    fs.rmSync(value.files.root, { recursive: true, force: true });
  }
});

test("model catalog adapter preserves only allowlisted diagnostic evidence", async () => {
  const secret = "Bearer tp14-secret-must-not-appear";
  const value = controllerFixture({ adapters: {
    warmModelCatalog: async input => {
      value.calls.push(`warm:${input.phase}`);
      if (input.phase !== "candidate") return catalogWarmup();
      const error = new Error(`transport reset ${secret}`);
      error.name = "ModelCatalogWarmupError";
      error.code = "model_catalog_transport_failed";
      error.details = {
        phase: "model-request",
        httpStatus: null,
        readinessPolls: 17,
        modelRequestCount: 1,
        lastHealthStatus: 200,
        lastServicePid: 4242,
        lastServiceUptime: 12.5,
        stableReadySamples: 2,
        requiredStableReadySamples: 2,
        authorization: secret,
        unknownSecretField: secret,
      };
      throw error;
    },
  } });
  try {
    await assert.rejects(runWindowsInstallTransaction(value.input), error => {
      assert.equal(error.code, "model_catalog_warmup_failed");
      const required = error.details.history.find(record => record.state === "ROLLBACK_REQUIRED");
      assert.equal(required.details.code, "model_catalog_warmup_failed");
      assert.equal(JSON.stringify(error).includes(secret), false);
      return true;
    });
    assert.equal(value.calls.filter(call => call === "installer").length, 1);
    assert.equal(value.calls.filter(call => call === "rollback").length, 1);
  } finally {
    fs.rmSync(value.files.root, { recursive: true, force: true });
  }
});

test("model catalog diagnostic sanitizer preserves bounded fields and drops messages and unknown secrets", () => {
  const secret = "Bearer diagnostic-secret";
  const error = new Error(`transport ${secret}`);
  error.name = "ModelCatalogWarmupError";
  error.code = "model_catalog_transport_failed";
  error.details = {
    phase: "model-request",
    httpStatus: 503,
    readinessPolls: 17,
    modelRequestCount: 1,
    lastHealthStatus: 200,
    lastServicePid: 4242,
    lastServiceUptime: 12.5,
    stableReadySamples: 2,
    requiredStableReadySamples: 2,
    readyServicePid: 4242,
    readyServiceUptime: 12,
    failureOrigin: "upstream-transport",
    authorization: secret,
    unknownSecretField: secret,
  };
  const safe = safeModelCatalogWarmupError(error, "candidate");
  assert.deepEqual(safe, {
    name: "ModelCatalogWarmupError",
    code: "model_catalog_transport_failed",
    phase: "candidate",
    adapterPhase: "model-request",
    httpStatus: 503,
    readinessPolls: 17,
    modelRequestCount: 1,
    lastHealthStatus: 200,
    lastServicePid: 4242,
    lastServiceUptime: 12.5,
    stableReadySamples: 2,
    requiredStableReadySamples: 2,
    generationValid: null,
    catalogReady: null,
    readyServicePid: 4242,
    readyServiceUptime: 12,
    failureOrigin: "upstream-transport",
  });
  assert.equal(JSON.stringify(safe).includes(secret), false);
});

test("model catalog diagnostic sanitizer collapses unknown codes and invalid fields", () => {
  const safe = safeModelCatalogWarmupError({
    name: "UnexpectedError",
    code: "unknown-secret-code",
    details: { phase: "other", httpStatus: "200", readinessPolls: -1,
      failureOrigin: "Bearer secret", token: "secret" },
  }, "rollback");
  assert.equal(safe.name, "Error");
  assert.equal(safe.code, "model_catalog_adapter_error");
  assert.equal(safe.phase, "rollback");
  assert.equal(safe.adapterPhase, null);
  assert.equal(safe.httpStatus, null);
  assert.equal(safe.failureOrigin, null);
  assert.equal(JSON.stringify(safe).includes("secret"), false);
});

test("controller settlement sanitizer exposes only already-sanitized model warm-up evidence", () => {
  const secret = "Bearer settlement-secret";
  const error = new (require("../electron/windows-install-controller.cjs").WindowsInstallControllerError)(
    "model_catalog_warmup_failed", `secret ${secret}`, {
      phase: "rollback",
      adapterThrew: true,
      adapterError: { name: "ModelCatalogWarmupError", code: "model_catalog_http_failed", httpStatus: 503,
        adapterPhase: "model-request", failureOrigin: "upstream-response", unknownSecret: secret },
    });
  const safe = safeControllerErrorEvidence(error);
  assert.equal(safe.code, "model_catalog_warmup_failed");
  assert.equal(safe.details.adapterError.httpStatus, 503);
  assert.equal(safe.details.adapterError.failureOrigin, "upstream-response");
  assert.equal(JSON.stringify(safe).includes(secret), false);
  const unknown = safeControllerErrorEvidence(new Error(`secret ${secret}`));
  assert.deepEqual(unknown, { name: "Error", code: "adapter_error", details: null });
});

test("unknown candidate activation adapter failures retain a safe phase without leaking messages", async () => {
  const value = controllerFixture({ adapters: {
    activateCandidate: async () => { throw new Error("Bearer private-activation-secret"); },
  } });
  try {
    await assert.rejects(runWindowsInstallTransaction(value.input), error => {
      assert.equal(error.code, "candidate_activation_adapter_error");
      assert.equal(error.details.originalCode, "candidate_activation_adapter_error");
      assert.equal(error.details.originalFailure, "candidate_activation_adapter_error");
      assert.deepEqual(error.details.originalDetails, {
        phase: "candidate-activation",
        adapterCode: "UNKNOWN",
      });
      assert.equal(JSON.stringify(error).includes("private-activation-secret"), false);
      return true;
    });
    assert.equal(value.calls.filter(call => call === "installer").length, 1);
    assert.equal(value.calls.filter(call => call === "rollback").length, 1);
    assert.equal(value.calls.filter(call => call === "verify-rollback").length, 1);
    assert.equal(value.calls.at(-1), "unlock");
  } finally {
    fs.rmSync(value.files.root, { recursive: true, force: true });
  }
});

test("previous-runtime model catalog failure preserves bounded evidence without starting installer", async () => {
  let audits = 0;
  const value = controllerFixture({ adapters: {
    listProcesses: async input => {
      value.calls.push(`audit:${input.phase}`);
      audits += 1;
      if (audits === 1) return processAudit();
      const audit = processAudit({ afterStop: true });
      audit.processes.push({ pid: 99, parentPid: 1, createdAtMs: 300,
        executablePath: "C:\\Other\\observer.exe", commandLine: "observer", modules: value.input.requiredModulePaths });
      return audit;
    },
    warmModelCatalog: async input => {
      value.calls.push(`warm:${input.phase}`);
      const error = new Error("redacted transport");
      error.name = "ModelCatalogWarmupError";
      error.code = "model_catalog_transport_failed";
      error.details = { phase: "start-readiness", readinessPolls: 9, modelRequestCount: 0,
        lastHealthStatus: null, lastServicePid: null, lastServiceUptime: null,
        stableReadySamples: 0, requiredStableReadySamples: 2 };
      throw error;
    },
  } });
  try {
    await assert.rejects(runWindowsInstallTransaction(value.input), error => {
      assert.equal(error.code, "previous_runtime_restore_failed");
      assert.equal(error.details.settlementFailure, "model_catalog_warmup_failed");
      assert.equal(error.details.settlementDetails.phase, "previous-runtime");
      assert.equal(error.details.settlementDetails.adapterError.code, "model_catalog_transport_failed");
      return true;
    });
    assert.equal(value.calls.includes("installer"), false);
    assert.equal(value.calls.filter(call => call === "warm:previous-runtime").length, 1);
  } finally {
    fs.rmSync(value.files.root, { recursive: true, force: true });
  }
});

test("rollback model catalog adapter error remains bounded in settlement evidence", async () => {
  const value = controllerFixture({ adapters: {
    warmModelCatalog: async input => {
      value.calls.push(`warm:${input.phase}`);
      if (input.phase === "candidate") return catalogWarmup({ ok: false, httpStatus: 503, catalogReady: false });
      const error = new Error("redacted rollback transport");
      error.name = "ModelCatalogWarmupError";
      error.code = "model_catalog_transport_failed";
      error.details = { phase: "model-request", readinessPolls: 11, modelRequestCount: 1,
        lastHealthStatus: 200, lastServicePid: 4242, lastServiceUptime: 10,
        stableReadySamples: 2, requiredStableReadySamples: 2 };
      throw error;
    },
  } });
  try {
    await assert.rejects(runWindowsInstallTransaction(value.input), error => {
      assert.equal(error.code, "rollback_failed");
      assert.equal(error.details.settlementFailure, "model_catalog_warmup_failed");
      assert.equal(error.details.settlementDetails.phase, "rollback");
      assert.equal(error.details.settlementDetails.adapterError.modelRequestCount, 1);
      return true;
    });
    assert.equal(value.calls.filter(call => call === "installer").length, 1);
    assert.equal(value.calls.filter(call => call === "rollback").length, 1);
  } finally {
    fs.rmSync(value.files.root, { recursive: true, force: true });
  }
});

test("rollback model catalog warm-up failure remains rollback_failed and never replays the installer", async () => {
  const value = controllerFixture({ adapters: {
    warmModelCatalog: async input => {
      value.calls.push(`warm:${input.phase}`);
      return catalogWarmup({ ok: false, httpStatus: input.phase === "candidate" ? 503 : 401, catalogReady: false });
    },
  } });
  try {
    await assert.rejects(runWindowsInstallTransaction(value.input), error => {
      assert.equal(error.code, "rollback_failed");
      assert.equal(error.details.installerDispatchCount, 1);
      assert.equal(error.details.history.at(-1).state, "FAILED_CLOSED");
      return true;
    });
    assert.equal(value.calls.filter(call => call === "installer").length, 1);
    assert.equal(value.calls.filter(call => call === "rollback").length, 1);
    assert.equal(value.calls.filter(call => call === "verify-rollback").length, 0);
  } finally {
    fs.rmSync(value.files.root, { recursive: true, force: true });
  }
});

test("installer lifecycle timeout evidence survives settlement without secrets or a second dispatch", async () => {
  const secret = "Bearer installer-private-output";
  const value = controllerFixture({ adapters: {
    runInstaller: async () => {
      value.calls.push("installer");
      throw new WindowsInstallerLifecycleError("installer_exit_timeout", secret, {
        installerName: "setup.exe",
        timeoutMs: 180_000,
        terminationTimeoutMs: 30_000,
        dispatchCount: 1,
        auditSamples: 19,
        stableAbsentSamples: 2,
        terminationAttempted: true,
        terminationCompleted: true,
        rootIdentity: { pid: 40, parentPid: 4, createdAtMs: 100, executableName: "setup.exe" },
        trackedIdentities: [
          { pid: 40, parentPid: 4, createdAtMs: 100, executableName: "setup.exe" },
          { pid: 41, parentPid: 40, createdAtMs: 101, executableName: "old-uninstaller.exe" },
        ],
        authorization: secret,
      });
    },
  } });
  try {
    await assert.rejects(runWindowsInstallTransaction(value.input), error => {
      assert.equal(error.code, "installer_exit_timeout");
      assert.equal(error.details.installerDispatchCount, 1);
      assert.equal(error.details.originalFailure, "installer_exit_timeout");
      assert.equal(error.details.originalDetails.terminationCompleted, true);
      assert.deepEqual(error.details.originalDetails.trackedIdentities.map(row => row.pid), [40, 41]);
      assert.equal(JSON.stringify(error.details).includes(secret), false);
      return true;
    });
    assert.equal(value.calls.filter(call => call === "installer").length, 1);
    assert.equal(value.calls.filter(call => call === "rollback").length, 1);
    assert.equal(value.calls.filter(call => call === "warm:rollback").length, 1);
  } finally {
    fs.rmSync(value.files.root, { recursive: true, force: true });
  }
});

test("a zero exit without exact installer tree evidence blocks rollback and retains the lock", async () => {
  const value = controllerFixture({ adapters: {
    runInstaller: async () => {
      value.calls.push("installer");
      return { exitCode: 0 };
    },
  } });
  try {
    await assert.rejects(runWindowsInstallTransaction(value.input), error => {
      assert.equal(error.code, "installer_tree_settlement_unproved");
      assert.equal(error.details.installerDispatchCount, 1);
      assert.equal(error.details.originalFailure, "installer_lifecycle_unproved");
      assert.equal(error.details.lockRetainedForSafety, true);
      assert.equal(error.details.history.some(record =>
        record.state === "ROLLBACK_BLOCKED_INSTALLER_TREE_UNSETTLED"), true);
      assert.equal(error.details.history.at(-2).state, "LOCK_RETAINED_INSTALLER_TREE_UNSETTLED");
      return true;
    });
    assert.equal(value.calls.filter(call => call === "installer").length, 1);
    assert.equal(value.calls.filter(call => call === "rollback").length, 0);
    assert.equal(value.calls.filter(call => call === "warm:rollback").length, 0);
    assert.equal(value.calls.filter(call => call === "unlock").length, 0);
  } finally {
    fs.rmSync(value.files.root, { recursive: true, force: true });
  }
});

test("unproved installer lineage cannot unlock or start recovery from an unsettled tree", async () => {
  const value = controllerFixture({ adapters: {
    runInstaller: async () => {
      value.calls.push("installer");
      throw new WindowsInstallerLifecycleError("installer_tree_lineage_unproved", "ownership unproved", {
        terminationCompleted: false, terminationAttempted: false, lineageUnproved: true,
        unprovedIdentities: [{ pid: 42, parentPid: 41, createdAtMs: 120, executableName: "helper.exe" }],
      });
    },
  } });
  try {
    await assert.rejects(runWindowsInstallTransaction(value.input), error => {
      assert.equal(error.code, "installer_tree_settlement_unproved");
      assert.equal(error.details.originalFailure, "installer_tree_lineage_unproved");
      assert.equal(error.details.originalDetails.lineageUnproved, true);
      assert.equal(error.details.originalDetails.terminationCompleted, false);
      assert.equal(error.details.lockRetainedForSafety, true);
      assert.equal(error.details.installerDispatchCount, 1);
      return true;
    });
    assert.equal(value.calls.filter(call => call === "installer").length, 1);
    assert.equal(value.calls.includes("rollback"), false);
    assert.equal(value.calls.includes("warm:rollback"), false);
    assert.equal(value.calls.includes("unlock"), false);
  } finally {
    fs.rmSync(value.files.root, { recursive: true, force: true });
  }
});

test("explicit rollback restores registry before starting and warming the restored runtime", async () => {
  const value = controllerFixture({ adapters: {
    runInstaller: async () => {
      value.calls.push("installer");
      throw new WindowsInstallerLifecycleError("installer_failed", "settled failure", {
        terminationCompleted: true,
      });
    },
    restoreRollbackRegistry: async () => {
      value.calls.push("restore-registry");
      return { restored: true, writeCount: 1 };
    },
    startRollbackRuntime: async input => {
      value.calls.push("start-rollback");
      assert.equal(input.hidden, true);
    },
  } });
  try {
    await assert.rejects(runWindowsInstallTransaction(value.input), error => {
      assert.equal(error.code, "installer_failed");
      assert.equal(error.details.installerDispatchCount, 1);
      return true;
    });
    assert.ok(value.calls.indexOf("rollback") < value.calls.indexOf("restore-registry"));
    assert.ok(value.calls.indexOf("restore-registry") < value.calls.indexOf("start-rollback"));
    assert.ok(value.calls.indexOf("start-rollback") < value.calls.indexOf("warm:rollback"));
    assert.equal(value.calls.filter(call => call === "installer").length, 1);
    const states = [];
    value.input.onStateChange = state => states.push(state.state);
    assert.equal(value.calls.filter(call => call === "restore-registry").length, 1);
  } finally {
    fs.rmSync(value.files.root, { recursive: true, force: true });
  }
});

test("rollback bytes cannot be touched until their manifest is atomically non-ready", async () => {
  const value = controllerFixture({ adapters: {
    runInstaller: async () => {
      value.calls.push("installer");
      throw new WindowsInstallerLifecycleError("installer_failed", "settled failure", {
        terminationCompleted: true,
      });
    },
    beginRollbackTransition: async () => ({
      status: "READY",
      operationIdentity: value.input.operationIdentity,
    }),
  } });
  try {
    await assert.rejects(runWindowsInstallTransaction(value.input), error => {
      assert.equal(error.code, "rollback_failed");
      assert.equal(error.details.settlementFailure, "rollback_transition_not_started");
      assert.equal(error.details.installerDispatchCount, 1);
      return true;
    });
    assert.equal(value.calls.includes("rollback"), false);
    assert.equal(value.calls.includes("verify-rollback"), false);
    assert.equal(value.calls.filter(call => call === "installer").length, 1);
  } finally {
    fs.rmSync(value.files.root, { recursive: true, force: true });
  }
});

test("rollback remains fail closed when restored bytes are not revalidated as READY", async () => {
  const value = controllerFixture({ adapters: {
    runInstaller: async () => {
      value.calls.push("installer");
      throw new WindowsInstallerLifecycleError("installer_failed", "settled failure", {
        terminationCompleted: true,
      });
    },
    completeRollbackTransition: async () => ({
      ready: false,
      status: "CONSUMING",
      operationIdentity: value.input.operationIdentity,
    }),
  } });
  try {
    await assert.rejects(runWindowsInstallTransaction(value.input), error => {
      assert.equal(error.code, "rollback_failed");
      assert.equal(error.details.settlementFailure, "rollback_transition_not_completed");
      assert.equal(error.details.installerDispatchCount, 1);
      return true;
    });
    assert.equal(value.calls.filter(call => call === "rollback").length, 1);
    assert.equal(value.calls.filter(call => call === "verify-rollback").length, 1);
  } finally {
    fs.rmSync(value.files.root, { recursive: true, force: true });
  }
});

test("rollback registry restoration failure stays explicit and blocks runtime start", async () => {
  const secret = "C:\\private\\registry-secret";
  const value = controllerFixture({ adapters: {
    runInstaller: async () => {
      value.calls.push("installer");
      throw new WindowsInstallerLifecycleError("installer_failed", "settled failure", {
        terminationCompleted: true,
      });
    },
    restoreRollbackRegistry: async () => {
      value.calls.push("restore-registry");
      const error = new Error(secret);
      error.code = "formal_registry_write_failed";
      error.details = { writeCount: 1, rawRegistry: secret };
      throw error;
    },
    startRollbackRuntime: async () => { value.calls.push("start-rollback"); },
  } });
  try {
    await assert.rejects(runWindowsInstallTransaction(value.input), error => {
      assert.equal(error.code, "rollback_failed");
      assert.equal(error.details.settlementFailure, "rollback_registry_restore_failed");
      assert.deepEqual(error.details.settlementDetails, {
        phase: "rollback-registry",
        adapterCode: "formal_registry_write_failed",
        restored: false,
        writeCount: 1,
      });
      assert.equal(JSON.stringify(error.details).includes(secret), false);
      return true;
    });
    assert.equal(value.calls.includes("start-rollback"), false);
    assert.equal(value.calls.includes("warm:rollback"), false);
    assert.equal(value.calls.filter(call => call === "installer").length, 1);
  } finally {
    fs.rmSync(value.files.root, { recursive: true, force: true });
  }
});

test("rollback registry and runtime adapters must be supplied as an atomic pair", async () => {
  const value = controllerFixture({ adapters: {
    restoreRollbackRegistry: async () => ({ restored: true, writeCount: 0 }),
  } });
  try {
    await assert.rejects(runWindowsInstallTransaction(value.input), error => {
      assert.equal(error.code, "invalid_install_contract");
      return true;
    });
    assert.deepEqual(value.calls, []);
  } finally {
    fs.rmSync(value.files.root, { recursive: true, force: true });
  }
});
