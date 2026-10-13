const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), crypto = require("node:crypto");
const { checkpointSample } = require("./helpers/recovery-checkpoint-fixture.cjs");
const { prepareRecoveryCheckpoint } = require("../electron/recovery-checkpoint.cjs");
const { STARTUP_DATABASE_ALGORITHM, STARTUP_STORAGE_ALGORITHM } = require("../electron/recovery-checkpoint-reader.cjs");
const { launcherStartupPolicy, createLauncherCheckpointPreparation, loadLauncherCheckpointPreparation } = require("../electron/recovery-startup-policy.cjs");
const { RuntimeSupervisor } = require("../electron/runtime-supervisor.cjs");
const { mainStartFixture } = require("./helpers/main-start-fixture.cjs");
const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
function fixture(t, phase = "candidate") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "launcher-preparation-test-"));
  t.after(() => { assert(path.basename(root).startsWith("launcher-preparation-test-")); fs.rmSync(root, { recursive: true }); });
  const runtimeRoot = path.join(root, "runtime"); fs.mkdirSync(runtimeRoot);
  const targetIdentity = { sourceCommit: "a".repeat(40), buildId: "b".repeat(64), bundleId: "c".repeat(64) };
  const manifest = JSON.stringify(targetIdentity), config = '{"synthetic":true}';
  fs.writeFileSync(path.join(runtimeRoot, "manifest.json"), manifest); fs.writeFileSync(path.join(root, "config.json"), config);
  const nowMs = Date.now(), installationOperationIdentity = "synthetic-" + crypto.randomUUID();
  const sample = checkpointSample({ operationIdentity: installationOperationIdentity, boundary: "prepare", expectedIdentity: targetIdentity, nowMs });
  const checkpointReceipt = prepareRecoveryCheckpoint(sample, { operationIdentity: installationOperationIdentity, boundary: "prepare", expectedIdentity: targetIdentity, nowMs });
  const before = { state: sample.before, databaseAlgorithm: STARTUP_DATABASE_ALGORITHM, databaseCheckpointSha256: "AB".repeat(32),
    storageAlgorithm: STARTUP_STORAGE_ALGORITHM, storageCheckpointSha256: "CD".repeat(32) };
  const preparation = createLauncherCheckpointPreparation({ installationOperationIdentity, phase, targetIdentity, runtimeRoot,
    manifestSha256: hash(manifest), configSha256: hash(config), checkpointSample: sample, checkpointReceipt, before, after: structuredClone(before) }, nowMs);
  const argv = ["--hidden", "--recovery-dependency=" + preparation.operationIdentity];
  const policy = launcherStartupPolicy(argv, { packaged: true });
  const filename = path.join(root, `recovery-dependency-prepared-${preparation.operationIdentity}.json`);
  const write = () => fs.writeFileSync(filename, JSON.stringify(preparation)); write();
  const options = { policy, userData: root, runtimeRoot, configPath: path.join(root, "config.json"), now: () => nowMs };
  return { root, runtimeRoot, preparation, policy, argv, filename, write, options, nowMs };
}

test("fixed owned preparation produces only exact database binding, not canonical runtime/state hashes", t => {
  const f = fixture(t), binding = loadLauncherCheckpointPreparation(f.options);
  assert.equal(binding.recoveryDatabaseCheckpoint, "AB".repeat(32));
  assert.equal(binding.recoveryStorageCheckpoint, "CD".repeat(32));
  assert.notEqual(binding.recoveryDatabaseCheckpoint.toLowerCase(), f.preparation.checkpointReceipt.stateSha256);
  assert.notEqual(binding.recoveryDatabaseCheckpoint.toLowerCase(), f.preparation.checkpointReceipt.runtimeSha256);
  assert.equal(binding.productionPermission, undefined); assert(Object.isFrozen(binding)); binding.verifyRecoveryPreparation();
});
for (const fault of ["missing", "wrong-operation", "wrong-phase", "wrong-target", "wrong-root", "state-drift", "runtime-drift", "db-drift", "algorithm", "storage-missing", "storage-algorithm", "storage-drift", "expired", "forged-expiry", "extra-permit", "manifest", "config", "hardlink", "symlink"]) {
  test(`preparation rejects ${fault} before supervisor construction`, async t => {
    const f = fixture(t);
    if (fault === "missing") fs.unlinkSync(f.filename);
    else if (fault === "manifest") fs.appendFileSync(path.join(f.runtimeRoot, "manifest.json"), " ");
    else if (fault === "config") fs.appendFileSync(f.options.configPath, " ");
    else if (fault === "hardlink") fs.linkSync(f.filename, path.join(f.root, "linked.json"));
    else if (fault === "symlink") {
      // Directory junction does not require administrator privileges on Windows.
      const link = path.join(f.root, "junction"); fs.symlinkSync(f.runtimeRoot, link, process.platform === "win32" ? "junction" : "dir"); f.options.runtimeRoot = link;
    } else {
      if (fault === "wrong-operation") f.preparation.operationIdentity = "different-identity";
      if (fault === "wrong-phase") f.preparation.phase = "rollback";
      if (fault === "wrong-target") f.preparation.targetIdentity.sourceCommit = "f".repeat(40);
      if (fault === "wrong-root") f.preparation.runtimeRoot = f.root;
      if (fault === "state-drift") f.preparation.after.state.tables[0].rows++;
      if (fault === "runtime-drift") f.preparation.checkpointSample.runtime.servicePid++;
      if (fault === "db-drift") f.preparation.after.databaseCheckpointSha256 = "CD".repeat(32);
      if (fault === "algorithm") f.preparation.before.databaseAlgorithm = "canonical-state";
      if (fault === "storage-missing") delete f.preparation.before.storageCheckpointSha256;
      if (fault === "storage-algorithm") f.preparation.before.storageAlgorithm = "unproved";
      if (fault === "storage-drift") f.preparation.after.storageCheckpointSha256 = "EF".repeat(32);
      if (fault === "expired") f.options.now = () => f.nowMs + 31_000;
      if (fault === "forged-expiry") f.preparation.checkpointReceipt.expiresAtMs += 60_000;
      if (fault === "extra-permit") f.preparation.productionPermission = true;
      f.write();
    }
    let constructed = 0;
    await assert.rejects(mainStartFixture(f.argv, { userData: f.root, coreHome: f.root, runtimeRoot: f.options.runtimeRoot,
      realIO: true, loadPreparation: options => loadLauncherCheckpointPreparation({ ...options, now: f.options.now }),
      SupervisorOverride: class { constructor() { constructed++; throw Error("MUST_NOT_CONSTRUCT"); } } }));
    assert.equal(constructed, 0);
  });
}

test("actual main forwards prepared binding and consumes its operation once", async t => {
  const f = fixture(t);
  const run = await mainStartFixture(f.argv, { realIO: true, userData: f.root, coreHome: f.root, runtimeRoot: f.runtimeRoot,
    loadPreparation: loadLauncherCheckpointPreparation });
  assert.equal(run.calls.filter(v => v === "runtime-start").length, 1);
  await assert.rejects(run.context.fixtureStart(), /EEXIST/);
  assert.equal(run.calls.filter(v => v === "runtime-start").length, 1);
  for (const forbidden of ["browser-auth", "upgrade", "catalog-monitor", "FORBIDDEN-RESTORE"]) assert(!run.calls.includes(forbidden));
});

for (const fault of ["expiry-after-main", "preparation-change", "manifest-change", "config-change", "same-bytes-replacement"]) {
  test(`real supervisor rechecks ${fault} at native spawn boundary`, async t => {
    const f = fixture(t); let now = f.nowMs, spawns = 0;
    const binding = loadLauncherCheckpointPreparation({ ...f.options, now: () => now });
    const supervisor = new RuntimeSupervisor({ app: {}, coreHome: f.root, recoveryDependency: true, ...binding,
      logger: { info() {}, warn() {}, error() {} }, systemProxyEnvironment: () => ({}),
      runtimeInvocationFactory: () => {
        if (fault === "expiry-after-main") now += 31_000;
        else if (fault === "same-bytes-replacement") {
          const old = fs.readFileSync(f.filename); fs.renameSync(f.filename, f.filename + ".retained"); fs.writeFileSync(f.filename, old);
        }
        else fs.appendFileSync(fault === "preparation-change" ? f.filename : fault === "manifest-change" ? path.join(f.runtimeRoot, "manifest.json") : f.options.configPath, " ");
        return { executable: "never-run", args: [], cwd: f.root };
      }, spawnProcess() { spawns++; throw Error("MUST_NOT_SPAWN"); } });
    await assert.rejects(supervisor.startDaemon({ mode: "browser-only", releaseVersion: "2.0.3" }));
    assert.equal(spawns, 0);
  });
}
test("caller hash/path flags and normal-mode preparation callbacks cannot create startup authority", () => {
  for (const arg of ["--recovery-database-checkpoint=" + "A".repeat(64), "--recovery-storage-checkpoint=" + "C".repeat(64), "--recovery-preparation=C:\\elsewhere.json"]) {
    assert.throws(() => launcherStartupPolicy(["--hidden", arg], { packaged: true }));
  }
  assert.throws(() => new RuntimeSupervisor({ recoveryDependency: false, verifyRecoveryPreparation() {} }));
});

const { loadLauncherCheckpointAdmission, inspectLauncherCheckpointAdmission, prepareLauncherCheckpointAdmission } = require("../electron/recovery-startup-policy.cjs");
for (const phase of ["candidate", "rollback", "previous-runtime"]) {
  test(`${phase}: pre-stop admission is immutable lineage, never a direct startup permit`, t => {
    const f = fixture(t, phase), admitted = f.filename.replace("-prepared-", "-admitted-");
    fs.renameSync(f.filename, admitted);
    const admission = loadLauncherCheckpointAdmission(f.options);
    assert(Object.isFrozen(admission));
    assert.equal(admission.recoveryDatabaseCheckpoint, "AB".repeat(32));
    assert.equal(inspectLauncherCheckpointAdmission(admission, f.options).phase, phase);
    assert.throws(() => admission.verifyRecoveryPreparation());
    assert.throws(() => loadLauncherCheckpointPreparation(f.options));
    assert.throws(() => inspectLauncherCheckpointAdmission({ ...admission }, f.options));
    assert.throws(() => inspectLauncherCheckpointAdmission(admission, { ...f.options, runtimeRoot: f.root }));
    fs.appendFileSync(admitted, " ");
    assert.throws(() => inspectLauncherCheckpointAdmission(admission, f.options));
  });
}
for (const fault of ["expired-at-admission", "config-change", "manifest-replaced", "admission-replaced", "junction", "hardlink"]) {
  test(`phase-local admission rejects ${fault}`, t => {
    const f = fixture(t), admitted = f.filename.replace("-prepared-", "-admitted-"); fs.renameSync(f.filename, admitted);
    if (fault === "expired-at-admission") {
      assert.throws(() => loadLauncherCheckpointAdmission({ ...f.options, now: () => f.nowMs + 31000 })); return;
    }
    const admission = loadLauncherCheckpointAdmission(f.options);
    if (fault === "config-change") fs.appendFileSync(f.options.configPath, " ");
    if (fault === "hardlink") fs.linkSync(admitted, path.join(f.root, "linked.json"));
    if (fault.endsWith("replaced")) {
      const filename = fault === "admission-replaced" ? admitted : path.join(f.runtimeRoot, "manifest.json");
      const bytes = fs.readFileSync(filename); fs.renameSync(filename, filename + ".retained"); fs.writeFileSync(filename, bytes);
    }
    if (fault === "junction") {
      const link = path.join(f.root, "linked-runtime"); fs.symlinkSync(f.runtimeRoot, link, process.platform === "win32" ? "junction" : "dir");
      f.options.runtimeRoot = link;
    }
    assert.throws(() => inspectLauncherCheckpointAdmission(admission, f.options));
    assert.throws(() => admission.verifyRecoveryPreparation());
  });
}
test("phase refresh rejects forged admission, phase/install substitution and caller clock/runtime overrides before collection", async t => {
  const f = fixture(t); fs.renameSync(f.filename, f.filename.replace("-prepared-", "-admitted-"));
  const admission = loadLauncherCheckpointAdmission(f.options);
  const options = { userData: f.root, runtimeRoot: f.runtimeRoot, configPath: f.options.configPath,
    operationIdentity: f.preparation.operationIdentity, installationOperationIdentity: f.preparation.installationOperationIdentity, phase: "candidate" };
  for (const change of [{ phase: "rollback" }, { installationOperationIdentity: "another-installation" },
    { operationIdentity: "another-operation" }, { now: () => f.nowMs }, { readRuntimeIdentity: () => f.preparation.checkpointSample.runtime }]) {
    await assert.rejects(prepareLauncherCheckpointAdmission(admission, { ...options, ...change }));
  }
  await assert.rejects(prepareLauncherCheckpointAdmission({ ...admission }, options));
  assert.equal(fs.readdirSync(f.root).filter(n => n.includes("-claim")).length, 0);
});
test("old owner absence requires actual queried PID, complete empty result and same boot", () => {
  const { validatePreviousRuntimeExitSample } = require("../electron/windows-recovery-owner-controller.cjs");
  const { validateWindowsBootSample } = require("../electron/windows-recovery-boot-identity.cjs");
  const { bootSample } = require("./helpers/windows-boot-fixture.cjs");
  const boot = bootSample();
  const previous = { servicePid: 1234, bootIdentitySha256: validateWindowsBootSample(boot).bootIdentitySha256 };
  const sample = { complete: true, queriedPid: 1234, boot, processes: [] };
  assert.doesNotThrow(() => validatePreviousRuntimeExitSample(sample, previous));
  for (const change of [{ complete: false }, { queriedPid: 1235 }, { boot: { ...boot, bootRecordId: 2 } }, { processes: [1234] }, { processes: null }])
    assert.throws(() => validatePreviousRuntimeExitSample({ ...sample, ...change }, previous));
});

for (const phase of ["candidate", "rollback", "previous-runtime"]) {
  test(`${phase}: immutable payload admission binds an old shared activation root without authorizing spawn`, t => {
    const f = fixture(t, phase); fs.renameSync(f.filename, f.filename.replace("-prepared-", "-admitted-"));
    const activation = path.join(f.root, "managed"); fs.mkdirSync(activation);
    fs.writeFileSync(path.join(activation, "manifest.json"), JSON.stringify({ oldBuild: true }));
    // Legacy loading at the installed root fails: its manifest is still old.
    assert.throws(() => loadLauncherCheckpointAdmission({ ...f.options, runtimeRoot: activation }));
    const options = { ...f.options, activationRuntimeRoot: activation };
    const admission = loadLauncherCheckpointAdmission(options);
    options.activationRuntimeRoot = f.root; // Mutation cannot redirect the captured target.
    const confirmation = { ...f.options, runtimeRoot: activation };
    assert.equal(inspectLauncherCheckpointAdmission(admission, confirmation).runtimeRoot, f.runtimeRoot);
    assert.throws(() => inspectLauncherCheckpointAdmission(admission, f.options));
    assert.throws(() => admission.verifyRecoveryPreparation());
    // Atomic replacement is expected only at the explicitly bound target.
    fs.renameSync(activation, activation + ".old"); fs.mkdirSync(activation);
    fs.copyFileSync(path.join(f.runtimeRoot, "manifest.json"), path.join(activation, "manifest.json"));
    assert.doesNotThrow(() => inspectLauncherCheckpointAdmission(admission, confirmation));
    assert.throws(() => admission.verifyRecoveryPreparation()); // Still not phase-prepared.
    fs.appendFileSync(path.join(f.runtimeRoot, "manifest.json"), " ");
    assert.throws(() => inspectLauncherCheckpointAdmission(admission, confirmation));
  });
}
for (const fault of ["relative", "missing", "file", "junction", "same", "child", "parent"]) {
  test(`activation root admission rejects ${fault}`, t => {
    const f = fixture(t); fs.renameSync(f.filename, f.filename.replace("-prepared-", "-admitted-"));
    let activation = path.join(f.root, "activation");
    if (fault === "relative") activation = "relative";
    if (fault === "file") fs.writeFileSync(activation, "not a directory");
    if (fault === "junction") fs.symlinkSync(f.runtimeRoot, activation, process.platform === "win32" ? "junction" : "dir");
    if (fault === "same") activation = f.runtimeRoot;
    if (fault === "child") { activation = path.join(f.runtimeRoot, "child"); fs.mkdirSync(activation); }
    if (fault === "parent") activation = f.root;
    assert.throws(() => loadLauncherCheckpointAdmission({ ...f.options, activationRuntimeRoot: activation }));
  });
}
test("unactivated target fails phase preparation before old-owner probe and cannot be replayed", async t => {
  const f = fixture(t); fs.renameSync(f.filename, f.filename.replace("-prepared-", "-admitted-"));
  const activation = path.join(f.root, "managed"); fs.mkdirSync(activation);
  fs.writeFileSync(path.join(activation, "manifest.json"), JSON.stringify({ oldBuild: true }));
  const admission = loadLauncherCheckpointAdmission({ ...f.options, activationRuntimeRoot: activation });
  const options = { userData: f.root, runtimeRoot: activation, configPath: f.options.configPath,
    operationIdentity: f.preparation.operationIdentity, installationOperationIdentity: f.preparation.installationOperationIdentity,
    phase: "candidate", powershellExecutable: "must-not-run", db: new Proxy({}, { get() { throw Error("must-not-read-db"); } }) };
  await assert.rejects(prepareLauncherCheckpointAdmission(admission, options), /preparation is missing/);
  assert.throws(() => admission.verifyRecoveryPreparation());
  await assert.rejects(prepareLauncherCheckpointAdmission(admission, options), /preparation is missing/);
  assert.equal(fs.readdirSync(f.root).filter(n => n.endsWith("-preparation-claim.json")).length, 1);
  assert.equal(fs.readdirSync(f.root).filter(n => n.includes("-prepared-")).length, 0);
});
for (const fault of ["same-identity-different-bytes", "hardlink", "missing"]) {
  test(`activated target refuses ${fault} before OS or database access`, async t => {
    const f = fixture(t); fs.renameSync(f.filename, f.filename.replace("-prepared-", "-admitted-"));
    const activation = path.join(f.root, "managed"); fs.mkdirSync(activation);
    const manifest = path.join(activation, "manifest.json");
    fs.copyFileSync(path.join(f.runtimeRoot, "manifest.json"), manifest);
    const admission = loadLauncherCheckpointAdmission({ ...f.options, activationRuntimeRoot: activation });
    if (fault === "same-identity-different-bytes") fs.appendFileSync(manifest, " ");
    if (fault === "hardlink") fs.linkSync(manifest, path.join(f.root, "linked-manifest"));
    if (fault === "missing") fs.unlinkSync(manifest);
    const options = { userData: f.root, runtimeRoot: activation, configPath: f.options.configPath,
      operationIdentity: f.preparation.operationIdentity, installationOperationIdentity: f.preparation.installationOperationIdentity,
      phase: "candidate", powershellExecutable: "must-not-run", db: new Proxy({}, { get() { throw Error("must-not-read-db"); } }) };
    await assert.rejects(prepareLauncherCheckpointAdmission(admission, options), e =>
      /preparation is missing|ENOENT/.test(e.message));
    assert.throws(() => admission.verifyRecoveryPreparation());
    await assert.rejects(prepareLauncherCheckpointAdmission(admission, options), /preparation is missing/);
    assert.equal(fs.readdirSync(f.root).filter(n => n.includes("-prepared-")).length, 0);
  });
}
