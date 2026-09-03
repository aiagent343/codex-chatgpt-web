const test = require("node:test");
const assert = require("node:assert/strict");

const {
  WindowsReleaseIntegrityError,
  assertArchiveOnlyReleaseEvidence,
  assertFormalInvariantUnchanged,
  assertFormalSnapshotHealthy,
  assertVerifiedFormalRecoveryEvidence,
  parseUninstallRegistry,
  planWindowsFreshGate,
  safeWindowsReleaseIntegrityError,
} = require("../electron/windows-release-integrity.cjs");

function formal(overrides = {}) {
  return {
    present: true,
    appId: "dev.codexwebgpt.launcher",
    uninstallIdentity: "d1a6026a-6210-588e-9a2b-da3936f94e02",
    installRoot: "C:\\Users\\PC\\AppData\\Local\\Programs\\codex-web-gpt-launcher",
    processNamespace: "dev.codexwebgpt.launcher",
    ...overrides,
  };
}

function candidate(overrides = {}) {
  return {
    appId: "dev.codexwebgpt.launcher.fixture",
    uninstallIdentity: "fixture-uninstall-id",
    installRoot: "C:\\fixtures\\candidate",
    processNamespace: "dev.codexwebgpt.launcher.fixture",
    ...overrides,
  };
}

function proof(overrides = {}) {
  return {
    independentAppId: true,
    independentUninstallRoot: true,
    independentInstallRoot: true,
    independentProcessNamespace: true,
    destinationOverrideOnly: false,
    ...overrides,
  };
}

function snapshot(overrides = {}) {
  return {
    formalPresent: true,
    installRoot: "c:\\formal",
    managedRoot: "c:\\managed",
    files: { "resources/runtime/manifest.json": { exists: true, bytes: 10, sha256: "A" } },
    formalRootEvidence: { exists: true, files: 4, bytes: 40, sha256: "ROOT" },
    managedManifest: { exists: true, bytes: 10, sha256: "A" },
    uninstall: {
      present: true,
      key: "hkey_current_user\\uninstall\\app",
      displayName: "智罗盘AI",
      displayIcon: "c:\\formal\\app.exe,0",
      uninstallString: "c:\\formal\\uninstall.exe /currentuser",
      quietUninstallString: "c:\\formal\\uninstall.exe /currentuser /S",
    },
    processes: [{ pid: 41, createdAt: "2026-09-03T00:00:00.000Z", executablePath: "c:\\formal\\app.exe" }],
    services: {
      provider: { reachable: true, status: "ok", pid: 99, uptime: 10, acceptingTurns: true, catalogReady: true },
      workbench: { reachable: true, status: "ok", pid: 99, uptime: 10, acceptingTurns: true, catalogReady: true },
    },
    ...overrides,
  };
}

test("archive-only fresh gates forbid every installer dispatch with or without a formal install", () => {
  for (const present of [true, false]) {
    const plan = planWindowsFreshGate({
      mode: "archive_only",
      installerExecutionRequested: false,
      formal: { present },
      candidate: { appId: "dev.codexwebgpt.launcher" },
    });
    assert.equal(plan.installerDispatchAllowed, false);
    assert.equal(plan.installerDispatchCount, 0);
    assert.equal(plan.requiresFormalInvariantSnapshot, present);
    assert.throws(() => planWindowsFreshGate({
      mode: "archive_only",
      installerExecutionRequested: true,
      formal: { present },
      candidate: { appId: "dev.codexwebgpt.launcher" },
    }), error => error.code === "archive_only_installer_dispatch_forbidden"
      && error.details.installerDispatchCount === 0);
  }
});

test("same AppId or uninstall identity is never isolated by /D or a different directory", () => {
  const cases = [
    { candidate: candidate({ appId: formal().appId }) },
    { candidate: candidate({ uninstallIdentity: formal().uninstallIdentity }) },
    { candidate: candidate({ installRoot: formal().installRoot }) },
    { candidate: candidate({ processNamespace: formal().processNamespace }) },
    { candidate: candidate(), isolationProof: proof({ destinationOverrideOnly: true }) },
  ];
  for (const value of cases) {
    assert.throws(() => planWindowsFreshGate({
      mode: "isolated_nsis",
      installerExecutionRequested: true,
      formal: formal(),
      candidate: value.candidate,
      isolationProof: value.isolationProof ?? proof(),
    }), error => error.code === "nsis_product_isolation_unproved"
      && error.details.installerDispatchCount === 0);
  }
});

test("isolated NSIS is permitted only with four independent namespaces proved", () => {
  const plan = planWindowsFreshGate({
    mode: "isolated_nsis",
    installerExecutionRequested: true,
    formal: formal(),
    candidate: candidate(),
    isolationProof: proof(),
  });
  assert.equal(plan.installerDispatchAllowed, true);
  assert.equal(plan.installerDispatchCount, 0);
  for (const field of [
    "independentAppId",
    "independentUninstallRoot",
    "independentInstallRoot",
    "independentProcessNamespace",
  ]) {
    assert.throws(() => planWindowsFreshGate({
      mode: "isolated_nsis",
      installerExecutionRequested: true,
      formal: formal(),
      candidate: candidate(),
      isolationProof: proof({ [field]: false }),
    }), error => error.code === "nsis_product_isolation_unproved");
  }
});

test("unknown and implicit execution modes fail closed before dispatch", () => {
  assert.throws(() => planWindowsFreshGate({ mode: "UNKNOWN" }), error =>
    error.code === "unknown_release_verification_mode");
  assert.throws(() => planWindowsFreshGate({
    mode: "isolated_nsis",
    installerExecutionRequested: false,
    formal: formal(),
    candidate: candidate(),
    isolationProof: proof(),
  }), error => error.code === "isolated_nsis_dispatch_not_explicit"
    && error.details.installerDispatchCount === 0);
});

test("archive-only evidence requires extraction, launcher smoke, exact comparison at fresh gate, and zero dispatches", () => {
  assert.deepEqual(assertArchiveOnlyReleaseEvidence({
    scope: "fresh_release_gate",
    archiveExtracted: true,
    packagedLauncherSmoke: true,
    directPackagedExact: true,
    installerDispatchCount: 0,
  }), { ok: true, mode: "archive_only", scope: "fresh_release_gate", installerDispatchCount: 0 });
  for (const invalid of [
    { archiveExtracted: false, packagedLauncherSmoke: true, directPackagedExact: true, installerDispatchCount: 0 },
    { archiveExtracted: true, packagedLauncherSmoke: false, directPackagedExact: true, installerDispatchCount: 0 },
    { archiveExtracted: true, packagedLauncherSmoke: true, directPackagedExact: false, installerDispatchCount: 0 },
    { archiveExtracted: true, packagedLauncherSmoke: true, directPackagedExact: true, installerDispatchCount: 1 },
  ]) {
    assert.throws(() => assertArchiveOnlyReleaseEvidence({ scope: "fresh_release_gate", ...invalid }), error =>
      error.code === "archive_only_release_evidence_incomplete");
  }
});

test("repeated archive-only verification stays idempotent and never consumes an installer identity", () => {
  const evidence = {
    scope: "packaged_smoke",
    archiveExtracted: true,
    packagedLauncherSmoke: true,
    installerDispatchCount: 0,
  };
  assert.equal(assertArchiveOnlyReleaseEvidence(evidence).installerDispatchCount, 0);
  assert.equal(assertArchiveOnlyReleaseEvidence(evidence).installerDispatchCount, 0);
});

test("formal bytes, process identity, registry, managed pointer, and service generation are immutable", () => {
  const before = snapshot();
  const later = snapshot({
    services: {
      provider: { ...before.services.provider, uptime: 11 },
      workbench: { ...before.services.workbench, uptime: 12 },
    },
  });
  assert.equal(assertFormalInvariantUnchanged(before, later).ok, true);
  const mutations = [
    snapshot({ files: { "resources/runtime/manifest.json": { exists: true, bytes: 11, sha256: "C" } } }),
    snapshot({ managedManifest: { exists: true, bytes: 10, sha256: "C" } }),
    snapshot({ uninstall: { ...before.uninstall, uninstallString: "c:\\fixture\\uninstall.exe /S" } }),
    snapshot({ processes: [{ ...before.processes[0], pid: 42 }] }),
    snapshot({ services: { ...before.services, provider: { ...before.services.provider, pid: 100 } } }),
    snapshot({ services: { ...before.services, provider: { ...before.services.provider, uptime: 9 } } }),
  ];
  for (const after of mutations) {
    assert.throws(() => assertFormalInvariantUnchanged(before, after), error =>
      error.code === "formal_runtime_invariant_changed"
      && error.details.installerDispatchCount === 0
      && error.details.changedFields.length > 0);
  }
});

test("formal preflight rejects a registry redirected by an alleged isolated target", () => {
  const before = snapshot();
  assert.equal(assertFormalSnapshotHealthy(before).ok, true);
  assert.equal(assertFormalSnapshotHealthy({
    formalPresent: false,
    formalRootEvidence: { exists: false },
    uninstall: { present: false },
  }).formalPresent, false);
  assert.throws(() => assertFormalSnapshotHealthy({
    formalPresent: false,
    formalRootEvidence: { exists: false },
    uninstall: { present: true },
  }), error => error.code === "formal_snapshot_not_healthy"
    && error.details.changedFields.includes("danglingFormalIdentity"));
  assert.throws(() => assertFormalSnapshotHealthy(snapshot({
    uninstall: {
      ...before.uninstall,
      displayIcon: "c:\\fixture\\app.exe,0",
      uninstallString: "c:\\fixture\\uninstall.exe /currentuser",
      quietUninstallString: "c:\\fixture\\uninstall.exe /currentuser /S",
    },
  })), error => error.code === "formal_snapshot_not_healthy"
    && error.details.changedFields.includes("uninstallRegistry")
    && error.details.installerDispatchCount === 0);
});

test("formal recovery is accepted only from exact verified bytes with one warm-up and zero ledger or installer delta", () => {
  const valid = {
    exactCopyVerified: true,
    runtimeRestored: true,
    manifestsEqual: true,
    modelCatalogWarmupRequestCount: 1,
    installerDispatchCount: 0,
    ledgerDelta: { missions: 0, dispatches: 0, operations: 0, artifacts: 0 },
  };
  assert.equal(assertVerifiedFormalRecoveryEvidence(valid).ok, true);
  for (const invalid of [
    { ...valid, exactCopyVerified: false },
    { ...valid, modelCatalogWarmupRequestCount: 2 },
    { ...valid, installerDispatchCount: 1 },
    { ...valid, ledgerDelta: { ...valid.ledgerDelta, operations: 1 } },
  ]) {
    assert.throws(() => assertVerifiedFormalRecoveryEvidence(invalid), error =>
      error.code === "formal_recovery_evidence_incomplete");
  }
});

test("electron-builder uninstall output proves the fixture reused formal product identity", () => {
  const parsed = parseUninstallRegistry(`HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\d1a6026a-6210-588e-9a2b-da3936f94e02\r\n    DisplayName    REG_SZ    智罗盘AI\r\n    DisplayIcon    REG_SZ    C:\\fixtures\\nsis-capture-output\\Codex Web GPT.exe,0\r\n    UninstallString    REG_SZ    \"C:\\fixtures\\nsis-capture-output\\Uninstall Codex Web GPT.exe\" /currentuser\r\n    QuietUninstallString    REG_SZ    \"C:\\fixtures\\nsis-capture-output\\Uninstall Codex Web GPT.exe\" /currentuser /S\r\n`, "智罗盘AI");
  assert.equal(parsed.present, true);
  assert.match(parsed.key, /d1a6026a-6210-588e-9a2b-da3936f94e02$/);
  assert.match(parsed.uninstallString, /nsis-capture-output/i);
});

test("release-integrity diagnostics redact raw errors, registry values, paths, and secrets", () => {
  const error = new WindowsReleaseIntegrityError("formal_runtime_invariant_changed", "token=secret cookie=session", {
    phase: "postflight",
    mode: "archive_only",
    formalPresent: true,
    installerDispatchCount: 0,
    changedFields: ["uninstall.uninstallString"],
    Authorization: "Bearer secret",
    rawRegistry: "C:\\secret",
    unknown: "do not retain",
  });
  const safe = safeWindowsReleaseIntegrityError(error);
  assert.deepEqual(Object.keys(safe).sort(), [
    "changedFields", "code", "conflicts", "formalPresent", "installerDispatchCount", "mode", "name", "phase",
  ]);
  const serialized = JSON.stringify(safe);
  for (const secret of ["Bearer", "token=", "cookie=", "C:\\\\secret", "do not retain"]) {
    assert.doesNotMatch(serialized, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"));
  }
});
