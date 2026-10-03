const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  WindowsReleaseIntegrityError,
  assertArchiveOnlyReleaseEvidence,
  assertFormalInvariantUnchanged,
  assertFormalSnapshotHealthy,
  assertVerifiedFormalRecoveryEvidence,
  beginRollbackBundleTransition,
  completeRollbackBundleTransition,
  ensureFormalUninstallRegistryBinding,
  invalidateRollbackBundle,
  parseUninstallRegistry,
  planWindowsFreshGate,
  safeWindowsReleaseIntegrityError,
  validateRollbackBundle,
} = require("../electron/windows-release-integrity.cjs");

function directoryIndex(root) {
  const rows = [];
  const walk = (directory, relativeDirectory) => {
    const entries = fs.readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name, "en-US"));
    for (const entry of entries) {
      const absolutePath = path.join(directory, entry.name);
      const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(absolutePath, relativePath);
      else {
        const content = fs.readFileSync(absolutePath);
        rows.push({
          relativePath,
          bytes: content.length,
          sha256: crypto.createHash("sha256").update(content).digest("hex").toUpperCase(),
        });
      }
    }
  };
  walk(root, "");
  rows.sort((left, right) => left.relativePath.localeCompare(right.relativePath, "en-US"));
  return {
    exists: true,
    files: rows.length,
    bytes: rows.reduce((sum, row) => sum + row.bytes, 0),
    sha256: crypto.createHash("sha256").update(JSON.stringify(rows)).digest("hex").toUpperCase(),
  };
}

function rollbackFixture() {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "zhiluopan-rollback-integrity-"));
  const rollbackIdentity = "rollback-r1";
  const root = path.join(parent, rollbackIdentity);
  const program = path.join(root, "codex-web-gpt-launcher");
  const managed = path.join(root, "managed");
  const provenance = {
    sourceCommit: "a".repeat(40),
    buildId: "b".repeat(64),
    bundleId: "c".repeat(64),
  };
  const payloadManifest = `${JSON.stringify({ schemaVersion: 1, ...provenance }, null, 2)}\n`;
  fs.mkdirSync(path.join(program, "resources", "runtime"), { recursive: true });
  fs.mkdirSync(managed, { recursive: true });
  fs.writeFileSync(path.join(program, "resources", "runtime", "manifest.json"), payloadManifest);
  fs.writeFileSync(path.join(program, "Codex Web GPT.exe"), "formal-runtime");
  fs.writeFileSync(path.join(managed, "manifest.json"), payloadManifest);
  fs.writeFileSync(path.join(managed, "runtime.bin"), "managed-runtime");
  const manifestSha256 = crypto.createHash("sha256").update(payloadManifest).digest("hex").toUpperCase();
  const manifest = {
    schemaVersion: 1,
    status: "READY",
    rollbackIdentity,
    ...provenance,
    manifestSha256,
    program: directoryIndex(program),
    managed: directoryIndex(managed),
    exactCopyValidated: true,
    hiddenLauncherSmokeRequired: true,
    hiddenLauncherSmokePassed: true,
    consumed: false,
    falseSuccess: 0,
  };
  fs.writeFileSync(path.join(root, "rollback-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return { parent, root, program, managed, manifest, provenance: { ...provenance, manifestSha256 } };
}

test("rollback READY requires manifest-bound program and managed bytes", () => {
  const value = rollbackFixture();
  try {
    const evidence = validateRollbackBundle({
      rollbackRoot: value.root,
      expectedIdentity: value.manifest.rollbackIdentity,
      expectedProvenance: value.provenance,
    });
    assert.equal(evidence.ready, true);
    assert.equal(evidence.manifestReady, true);
    assert.equal(evidence.programReady, true);
    assert.equal(evidence.managedReady, true);
    assert.equal(evidence.payloadShaVerified, true);
    assert.equal(evidence.stateReady, true);
  } finally {
    fs.rmSync(value.parent, { recursive: true, force: true });
  }
});

test("rollback READY rejects missing, partial, or lying program and managed payloads", () => {
  for (const mutation of ["missing-program", "missing-managed", "changed-program", "changed-managed"]) {
    const value = rollbackFixture();
    try {
      if (mutation === "missing-program") fs.rmSync(value.program, { recursive: true, force: true });
      if (mutation === "missing-managed") fs.rmSync(value.managed, { recursive: true, force: true });
      if (mutation === "changed-program") fs.writeFileSync(path.join(value.program, "partial.bin"), "partial");
      if (mutation === "changed-managed") fs.writeFileSync(path.join(value.managed, "partial.bin"), "partial");
      assert.throws(() => validateRollbackBundle({ rollbackRoot: value.root }), error =>
        ["rollback_payload_missing", "rollback_payload_mismatch"].includes(error.code)
        && error.details.installerDispatchCount === 0);
    } finally {
      fs.rmSync(value.parent, { recursive: true, force: true });
    }
  }
});

test("rollback lifecycle commits non-ready state before use and validates bytes before reuse", () => {
  const value = rollbackFixture();
  try {
    const started = beginRollbackBundleTransition({
      rollbackRoot: value.root,
      operationIdentity: "restore-r1",
    });
    assert.equal(started.status, "CONSUMING");
    assert.throws(() => validateRollbackBundle({ rollbackRoot: value.root }), error =>
      error.code === "rollback_state_not_ready");
    assert.throws(() => beginRollbackBundleTransition({
      rollbackRoot: value.root,
      operationIdentity: "restore-r1",
    }), error => error.code === "rollback_transition_in_progress");
    assert.throws(() => beginRollbackBundleTransition({
      rollbackRoot: value.root,
      operationIdentity: "restore-r2",
    }), error => error.code === "rollback_transition_claim_conflict");
    assert.throws(() => completeRollbackBundleTransition({
      rollbackRoot: value.root,
      operationIdentity: "wrong-operation",
      reusable: true,
    }), error => error.code === "rollback_transition_identity_mismatch");
    const ready = completeRollbackBundleTransition({
      rollbackRoot: value.root,
      operationIdentity: "restore-r1",
      reusable: true,
    });
    assert.equal(ready.ready, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(value.root, "rollback-manifest.json"))).status, "READY");
  } finally {
    fs.rmSync(value.parent, { recursive: true, force: true });
  }
});

test("moved rollback payload cannot remain READY and consumed identities cannot replay", () => {
  const value = rollbackFixture();
  try {
    beginRollbackBundleTransition({ rollbackRoot: value.root, operationIdentity: "consume-r1" });
    const consumed = completeRollbackBundleTransition({
      rollbackRoot: value.root,
      operationIdentity: "consume-r1",
      reusable: false,
    });
    assert.equal(consumed.status, "CONSUMED");
    assert.equal(consumed.consumed, true);
    assert.throws(() => validateRollbackBundle({ rollbackRoot: value.root }), error =>
      error.code === "rollback_state_not_ready");
    assert.throws(() => beginRollbackBundleTransition({
      rollbackRoot: value.root,
      operationIdentity: "consume-r1",
    }), error => error.code === "rollback_transition_already_completed");
  } finally {
    fs.rmSync(value.parent, { recursive: true, force: true });
  }
});

test("crash before atomic manifest rename preserves prior truthful READY state", () => {
  const value = rollbackFixture();
  const faultIo = Object.create(fs);
  faultIo.renameSync = () => { const error = new Error("simulated crash"); error.code = "EIO"; throw error; };
  try {
    assert.throws(() => beginRollbackBundleTransition({
      rollbackRoot: value.root,
      operationIdentity: "crash-r1",
      io: faultIo,
    }), error => error.code === "rollback_manifest_transition_failed");
    const manifest = JSON.parse(fs.readFileSync(path.join(value.root, "rollback-manifest.json"), "utf8"));
    assert.equal(manifest.status, "READY");
    assert.equal(validateRollbackBundle({ rollbackRoot: value.root }).ready, true);
  } finally {
    fs.rmSync(value.parent, { recursive: true, force: true });
  }
});

test("crash after READY commit stays protected by the claim and completes idempotently", () => {
  const value = rollbackFixture();
  const faultIo = Object.create(fs);
  faultIo.rmSync = target => {
    if (String(target).endsWith("rollback-transition.claim")) {
      const error = new Error("simulated claim-release crash");
      error.code = "EIO";
      throw error;
    }
    return fs.rmSync(target, { force: true });
  };
  try {
    beginRollbackBundleTransition({ rollbackRoot: value.root, operationIdentity: "restore-r2" });
    assert.throws(() => completeRollbackBundleTransition({
      rollbackRoot: value.root,
      operationIdentity: "restore-r2",
      reusable: true,
      io: faultIo,
    }), error => error.code === "rollback_manifest_transition_failed");
    assert.throws(() => validateRollbackBundle({ rollbackRoot: value.root }), error =>
      error.code === "rollback_state_not_ready");
    const recovered = completeRollbackBundleTransition({
      rollbackRoot: value.root,
      operationIdentity: "restore-r2",
      reusable: true,
    });
    assert.equal(recovered.ready, true);
    assert.equal(recovered.operationIdentity, "restore-r2");
  } finally {
    fs.rmSync(value.parent, { recursive: true, force: true });
  }
});

test("reusable rollback completion rejects bytes changed during restoration", () => {
  const value = rollbackFixture();
  try {
    beginRollbackBundleTransition({ rollbackRoot: value.root, operationIdentity: "restore-r3" });
    fs.writeFileSync(path.join(value.managed, "unexpected.bin"), "changed");
    assert.throws(() => completeRollbackBundleTransition({
      rollbackRoot: value.root,
      operationIdentity: "restore-r3",
      reusable: true,
    }), error => error.code === "rollback_payload_mismatch");
    const manifest = JSON.parse(fs.readFileSync(path.join(value.root, "rollback-manifest.json"), "utf8"));
    assert.equal(manifest.status, "CONSUMING");
    assert.equal(fs.existsSync(path.join(value.root, "rollback-transition.claim")), true);
  } finally {
    fs.rmSync(value.parent, { recursive: true, force: true });
  }
});

test("invalidated rollback never satisfies preflight readiness", () => {
  const value = rollbackFixture();
  try {
    const invalid = invalidateRollbackBundle({ rollbackRoot: value.root });
    assert.deepEqual(invalid, { ready: false, status: "INVALID", consumed: true });
    assert.throws(() => validateRollbackBundle({ rollbackRoot: value.root }), error =>
      error.code === "rollback_state_not_ready");
  } finally {
    fs.rmSync(value.parent, { recursive: true, force: true });
  }
});

function registryFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zhiluopan-registry-recovery-"));
  const executablePath = path.join(root, "Codex Web GPT.exe");
  const uninstallerPath = path.join(root, "Uninstall Codex Web GPT.exe");
  fs.writeFileSync(executablePath, "runtime");
  fs.writeFileSync(uninstallerPath, "verified-uninstaller");
  return {
    root,
    executablePath,
    uninstallerPath,
    uninstallerSha256: crypto.createHash("sha256").update("verified-uninstaller").digest("hex").toUpperCase(),
  };
}

function expectedRegistry(files) {
  return {
    present: true,
    displayName: "智罗盘AI",
    displayIcon: `${files.executablePath},0`,
    uninstallString: `"${files.uninstallerPath}" /currentuser`,
    quietUninstallString: `"${files.uninstallerPath}" /currentuser /S`,
  };
}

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

test("missing rollback uninstall registry is written once and verified against exact restored bytes", async () => {
  const files = registryFixture();
  let registry = { present: false };
  let writes = 0;
  try {
    const result = await ensureFormalUninstallRegistryBinding({
      installRoot: files.root,
      displayName: "智罗盘AI",
      expectedUninstallerSha256: files.uninstallerSha256,
      readRegistry: async () => registry,
      writeRegistry: async expected => {
        writes += 1;
        registry = { present: true, ...expected };
        return { written: true };
      },
    });
    assert.deepEqual(result, {
      restored: true,
      writeCount: 1,
      uninstallerSha256: files.uninstallerSha256,
    });
    assert.equal(writes, 1);
    assert.deepEqual(registry, expectedRegistry(files));
  } finally {
    fs.rmSync(files.root, { recursive: true, force: true });
  }
});

test("exact rollback uninstall registry is idempotent and performs no write", async () => {
  const files = registryFixture();
  let writes = 0;
  try {
    const result = await ensureFormalUninstallRegistryBinding({
      installRoot: files.root,
      displayName: "智罗盘AI",
      expectedUninstallerSha256: files.uninstallerSha256,
      readRegistry: async () => expectedRegistry(files),
      writeRegistry: async () => { writes += 1; return { written: true }; },
    });
    assert.equal(result.restored, true);
    assert.equal(result.writeCount, 0);
    assert.equal(writes, 0);
  } finally {
    fs.rmSync(files.root, { recursive: true, force: true });
  }
});

test("localized DisplayName encoding variance does not rebind exact authoritative registry paths", async () => {
  const files = registryFixture();
  let writes = 0;
  try {
    for (const displayName of ["������AI", "??AI", null]) {
      const result = await ensureFormalUninstallRegistryBinding({
        installRoot: files.root,
        displayName: "智罗盘AI",
        expectedUninstallerSha256: files.uninstallerSha256,
        readRegistry: async () => ({ ...expectedRegistry(files), displayName }),
        writeRegistry: async () => { writes += 1; return { written: true }; },
      });
      assert.equal(result.restored, true);
      assert.equal(result.writeCount, 0);
    }
    assert.equal(writes, 0);
  } finally {
    fs.rmSync(files.root, { recursive: true, force: true });
  }
});

test("redirected rollback uninstall registry is rebound once", async () => {
  const files = registryFixture();
  let registry = { ...expectedRegistry(files), uninstallString: "C:\\capture\\uninstall.exe /S" };
  let writes = 0;
  try {
    const result = await ensureFormalUninstallRegistryBinding({
      installRoot: files.root,
      displayName: "智罗盘AI",
      expectedUninstallerSha256: files.uninstallerSha256,
      readRegistry: async () => registry,
      writeRegistry: async expected => {
        writes += 1;
        registry = { present: true, ...expected };
        return { written: true };
      },
    });
    assert.equal(result.writeCount, 1);
    assert.equal(writes, 1);
    assert.deepEqual(registry, expectedRegistry(files));
  } finally {
    fs.rmSync(files.root, { recursive: true, force: true });
  }
});

test("rollback registry recovery rejects wrong uninstaller bytes and links before any write", async () => {
  const files = registryFixture();
  let writes = 0;
  try {
    await assert.rejects(ensureFormalUninstallRegistryBinding({
      installRoot: files.root,
      displayName: "智罗盘AI",
      expectedUninstallerSha256: "A".repeat(64),
      readRegistry: async () => ({ present: false }),
      writeRegistry: async () => { writes += 1; return { written: true }; },
    }), error => error.code === "formal_uninstaller_hash_mismatch");
    assert.equal(writes, 0);

    const linkedIo = {
      ...fs,
      lstatSync: value => value === files.uninstallerPath
        ? { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => true }
        : fs.lstatSync(value),
    };
    await assert.rejects(ensureFormalUninstallRegistryBinding({
      installRoot: files.root,
      displayName: "智罗盘AI",
      expectedUninstallerSha256: files.uninstallerSha256,
      readRegistry: async () => ({ present: false }),
      writeRegistry: async () => { writes += 1; return { written: true }; },
      io: linkedIo,
    }), error => error.code === "formal_registry_file_invalid");
    assert.equal(writes, 0);
  } finally {
    fs.rmSync(files.root, { recursive: true, force: true });
  }
});

test("rollback registry recovery rejects a relative path escape before reading or writing registry", async () => {
  const files = registryFixture();
  let registryCalls = 0;
  try {
    await assert.rejects(ensureFormalUninstallRegistryBinding({
      installRoot: files.root,
      displayName: "智罗盘AI",
      uninstallerRelativePath: "..\\outside.exe",
      expectedUninstallerSha256: files.uninstallerSha256,
      readRegistry: async () => { registryCalls += 1; return { present: false }; },
      writeRegistry: async () => { registryCalls += 1; return { written: true }; },
    }), error => error.code === "formal_registry_path_escape");
    assert.equal(registryCalls, 0);
  } finally {
    fs.rmSync(files.root, { recursive: true, force: true });
  }
});

test("rollback registry write that does not persist exact values fails closed", async () => {
  const files = registryFixture();
  let reads = 0;
  try {
    await assert.rejects(ensureFormalUninstallRegistryBinding({
      installRoot: files.root,
      displayName: "智罗盘AI",
      expectedUninstallerSha256: files.uninstallerSha256,
      readRegistry: async () => {
        reads += 1;
        return { present: false };
      },
      writeRegistry: async () => ({ written: true }),
    }), error => error.code === "formal_registry_binding_mismatch"
      && error.details.writeCount === 1);
    assert.equal(reads, 2);
  } finally {
    fs.rmSync(files.root, { recursive: true, force: true });
  }
});
