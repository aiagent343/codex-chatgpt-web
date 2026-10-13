// A deployment handoff, not a second agent or a claim of Browser readiness.
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { prepareRecoveryCheckpoint, digest } = require("./recovery-checkpoint.cjs");
const { bindStartupDatabaseCheckpoint } = require("./recovery-checkpoint-reader.cjs");
const RECOVERY_DEPENDENCY = "BROWSER_RECOVERY_DEPENDENCY";
const DEFERRED_STARTUP = "DEFER_BROWSER_RECOVERY";

function launcherStartupPolicy(argv, { packaged }) {
  if (argv.some(arg => arg.startsWith("--recovery-database-checkpoint") || arg.startsWith("--recovery-storage-checkpoint") || arg.startsWith("--recovery-preparation"))) {
    throw new Error("Launcher checkpoint data must come from the owned preparation, not command-line hashes or paths");
  }
  const recovery = argv.filter(arg => arg === "--recovery-dependency" || arg.startsWith("--recovery-dependency="));
  const smoke = argv.includes("--launcher-smoke-test");
  if (!recovery.length) return Object.freeze({ deferred: false, smoke, operationIdentity: null });
  const operationIdentity = recovery[0].slice("--recovery-dependency=".length);
  if (recovery.length !== 1 || !recovery[0].startsWith("--recovery-dependency=")
    || !/^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/.test(operationIdentity)
    || !packaged || smoke || !argv.includes("--hidden")) {
    throw new Error("Recovery dependency startup requires one identity, packaged --hidden and no smoke mode");
  }
  return Object.freeze({ deferred: true, smoke: false, operationIdentity });
}

const need = value => { if (!value) throw new Error("Launcher recovery preparation is missing, stale or mismatched"); };
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const pathKey = value => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
function exactKeys(value, keys) {
  need(value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join() === [...keys].sort().join());
}
function startupIdentity(installationOperationIdentity, phase) {
  need(typeof installationOperationIdentity === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/.test(installationOperationIdentity)
    && ["candidate", "rollback", "previous-runtime"].includes(phase));
  return `recovery-${hash(`${installationOperationIdentity}:${phase}`)}`;
}
function validatePreparation(preparation, nowMs) {
  exactKeys(preparation, ["version", "startupMode", "operationIdentity", "installationOperationIdentity", "phase",
    "targetIdentity", "runtimeRoot", "manifestSha256", "configSha256", "checkpointSample", "checkpointReceipt", "before", "after"]);
  need(preparation.version === 1 && preparation.startupMode === DEFERRED_STARTUP
    && preparation.operationIdentity === startupIdentity(preparation.installationOperationIdentity, preparation.phase)
    && typeof preparation.runtimeRoot === "string" && path.isAbsolute(preparation.runtimeRoot));
  exactKeys(preparation.targetIdentity, ["sourceCommit", "buildId", "bundleId"]);
  need(/^[a-f0-9]{40}$/.test(preparation.targetIdentity.sourceCommit));
  for (const value of [preparation.targetIdentity.buildId, preparation.targetIdentity.bundleId,
    preparation.manifestSha256, preparation.configSha256]) need(typeof value === "string" && /^[a-f0-9]{64}$/.test(value));
  const sample = preparation.checkpointSample;
  const receipt = prepareRecoveryCheckpoint(sample, { operationIdentity: preparation.installationOperationIdentity,
    boundary: sample?.boundary, expectedIdentity: sample?.runtime?.identity, nowMs });
  need(digest(receipt) === digest(preparation.checkpointReceipt));
  return bindStartupDatabaseCheckpoint(preparation.before, preparation.after, receipt,
    { operationIdentity: preparation.installationOperationIdentity, nowMs });
}

// The existing release adapter supplies collector data, not a production permit.
// No active-task, stop/install, file-fence or recovery authorization is created here.
function createLauncherCheckpointPreparation(input, nowMs = Date.now()) {
  const preparation = structuredClone({ ...input, version: 1, startupMode: DEFERRED_STARTUP,
    operationIdentity: startupIdentity(input.installationOperationIdentity, input.phase) });
  validatePreparation(preparation, nowMs);
  return preparation;
}

function ordinaryFile(filename) {
  need(typeof filename === "string" && path.isAbsolute(filename));
  // realpath also rejects a junction/symlink in an ancestor, not just the leaf.
  const first = fs.lstatSync(filename, { bigint: true });
  need(first.isFile() && !first.isSymbolicLink() && first.nlink === 1n && first.size <= 2_000_000n
    && pathKey(fs.realpathSync(filename)) === pathKey(filename));
  const bytes = fs.readFileSync(filename), last = fs.lstatSync(filename, { bigint: true });
  need(["dev", "ino", "size", "mtimeNs", "ctimeNs"].every(key => first[key] === last[key])
    && BigInt(bytes.length) === last.size);
  return { bytes, stamp: ["dev", "ino", "size", "mtimeNs", "ctimeNs"].map(key => String(last[key])).join(":") };
}

function readPinnedPreparation({ policy, userData, runtimeRoot, configPath, now = Date.now }, kind = "prepared") {
  need(policy?.deferred === true && typeof userData === "string" && path.isAbsolute(userData)
    && typeof runtimeRoot === "string" && path.isAbsolute(runtimeRoot));
  need(/^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/.test(policy.operationIdentity));
  const filename = path.join(userData, `recovery-dependency-${kind}-${policy.operationIdentity}.json`);
  const preparedFile = ordinaryFile(filename), manifestFile = ordinaryFile(path.join(runtimeRoot, "manifest.json")), configFile = ordinaryFile(configPath);
  const bytes = preparedFile.bytes, manifestBytes = manifestFile.bytes, configBytes = configFile.bytes;
  const preparation = JSON.parse(bytes.toString("utf8")), manifest = JSON.parse(manifestBytes.toString("utf8"));
  const binding = validatePreparation(preparation, now());
  need(preparation.operationIdentity === policy.operationIdentity && pathKey(preparation.runtimeRoot) === pathKey(runtimeRoot)
    && hash(manifestBytes) === preparation.manifestSha256 && hash(configBytes) === preparation.configSha256
    && ["sourceCommit", "buildId", "bundleId"].every(key => manifest[key] === preparation.targetIdentity[key]));
  // A late check is required after asynchronous Launcher/renderer setup and immediately
  // before spawn. This is bounded data revalidation, NOT continuous filesystem protection.
  const verifyPins = () => {
    for (const [filePath, expected] of [[filename, preparedFile], [path.join(runtimeRoot, "manifest.json"), manifestFile], [configPath, configFile]]) {
      const current = ordinaryFile(filePath);
      need(current.stamp === expected.stamp && current.bytes.equals(expected.bytes));
    }
  };
  return { preparation, binding, filename, verifyPins, now };
}

function loadLauncherCheckpointPreparation(options) {
  const { preparation, binding, verifyPins, now } = readPinnedPreparation(options);
  const verifyRecoveryPreparation = () => { validatePreparation(preparation, now()); verifyPins(); };
  return Object.freeze({ recoveryDatabaseCheckpoint: binding.databaseCheckpointSha256,
    recoveryStorageCheckpoint: binding.storageCheckpointSha256, verifyRecoveryPreparation,
    recoveryOwnerOperationIdentity: options.policy.operationIdentity, recoveryOwnerDirectory: options.userData });
}

const admissions = new WeakMap();
// An immutable, initially fresh pre-stop admission is NOT a spawn permit. The
// Supervisor receives one fixed verifier; its closure becomes usable only after
// a new phase-local preparation is collected and exclusively published.
function loadLauncherCheckpointAdmission(options) {
  const pinned = readPinnedPreparation(options, "admitted");
  // Pre-stop lineage may refer to an immutable package while the shared managed
  // root still holds the old build. Bind the eventual root now, but never treat
  // this admission as proof that activation has already happened.
  const runtimeRoot = options.activationRuntimeRoot ?? options.runtimeRoot;
  const verifyActivationRoot = () => {
    need(typeof runtimeRoot === "string" && path.isAbsolute(runtimeRoot));
    const stat = fs.lstatSync(runtimeRoot);
    need(stat.isDirectory() && !stat.isSymbolicLink()
      && pathKey(fs.realpathSync(runtimeRoot)) === pathKey(runtimeRoot));
  };
  if (options.activationRuntimeRoot !== undefined) {
    const source = pathKey(options.runtimeRoot), target = pathKey(runtimeRoot);
    need(source !== target && !source.startsWith(target + path.sep) && !target.startsWith(source + path.sep));
    verifyActivationRoot();
  }
  const state = { ...pinned, options: { policy: { ...options.policy }, userData: options.userData,
    runtimeRoot, configPath: options.configPath }, verifyActivationRoot, consumed: false, prepared: null };
  const verifyRecoveryPreparation = () => {
    need(state.prepared); state.verifyPins(); state.prepared.verifyRecoveryPreparation();
  };
  const admission = Object.freeze({ recoveryDatabaseCheckpoint: pinned.binding.databaseCheckpointSha256,
    recoveryStorageCheckpoint: pinned.binding.storageCheckpointSha256, verifyRecoveryPreparation,
    recoveryOwnerOperationIdentity: options.policy.operationIdentity, recoveryOwnerDirectory: options.userData });
  admissions.set(admission, state);
  return admission;
}

function inspectLauncherCheckpointAdmission(admission, options) {
  const state = admissions.get(admission); need(state);
  need(["userData", "runtimeRoot", "configPath"].every(k => pathKey(options[k]) === pathKey(state.options[k])));
  state.verifyPins(); state.verifyActivationRoot();
  return structuredClone(state.preparation);
}

async function prepareLauncherCheckpointAdmission(admission, options) {
  const state = admissions.get(admission); need(state && !state.consumed);
  const original = inspectLauncherCheckpointAdmission(admission, options);
  need(process.platform === "win32" && options.readRuntimeIdentity === undefined && options.now === undefined
    && options.installationOperationIdentity === original.installationOperationIdentity
    && options.phase === original.phase && options.operationIdentity === original.operationIdentity);
  state.consumed = true; // Includes collection failure: never replay an unknown preparation.
  const prefix = path.join(state.options.userData, `recovery-dependency-owner-${original.operationIdentity}`);
  const filename = path.join(state.options.userData, `recovery-dependency-prepared-${original.operationIdentity}.json`);
  for (const file of [filename, ...["-adapter-claim.json", "-controller-claim.json", "-request.json", "-rejected.json"]
    .map(s => prefix + s)]) need(!fs.existsSync(file));
  fs.writeFileSync(prefix + "-preparation-claim.json", JSON.stringify({ operationIdentity: original.operationIdentity,
    installationOperationIdentity: original.installationOperationIdentity, phase: original.phase, replayAllowed: false }) + "\n", { flag: "wx" });
  need(hash(ordinaryFile(path.join(state.options.runtimeRoot, "manifest.json")).bytes) === original.manifestSha256);
  // The old runtime below is lineage, not a claim that a stopped process is live.
  // Actual OS absence and boot identity are audited around both storage reads.
  const { confirmWindowsPreviousRuntimeExited } = require("./windows-recovery-owner-controller.cjs");
  const { collectLauncherCheckpointPreparation } = require("./recovery-checkpoint-reader.cjs");
  const fresh = await collectLauncherCheckpointPreparation({ db: options.db, workbenchRoot: options.workbenchRoot,
    parserCapsule: options.parserCapsule, ...state.options,
    installationOperationIdentity: original.installationOperationIdentity, phase: original.phase,
    targetIdentity: original.targetIdentity, expectedRuntimeIdentity: original.checkpointSample.runtime.identity,
    readRuntimeIdentity: async () => {
      state.verifyPins();
      await confirmWindowsPreviousRuntimeExited(original.checkpointSample.runtime, options.powershellExecutable);
      state.verifyPins();
      return structuredClone(original.checkpointSample.runtime);
    } });
  state.verifyPins();
  // The installed manifest must equal the admitted payload byte-for-byte, not
  // merely claim the same source/build/bundle. Fresh preparation then pins its
  // post-activation file identity through spawn and handoff.
  need(fresh.manifestSha256 === original.manifestSha256 && fresh.configSha256 === original.configSha256
    && fresh.checkpointReceipt.stateSha256 === original.checkpointReceipt.stateSha256
    && fresh.checkpointReceipt.runtimeSha256 === original.checkpointReceipt.runtimeSha256
    && fresh.before.databaseCheckpointSha256 === admission.recoveryDatabaseCheckpoint
    && fresh.before.storageCheckpointSha256 === admission.recoveryStorageCheckpoint);
  // Never overwrite the admission, a previous preparation, or an owner claim.
  fs.writeFileSync(filename, JSON.stringify(fresh) + "\n", { flag: "wx" });
  state.prepared = loadLauncherCheckpointPreparation(state.options);
  admission.verifyRecoveryPreparation();
  return admission;
}

async function runRecoveryDependencyStartup({ policy, runtimeSupervisor }) {
  if (!policy.deferred) throw new Error("Deferred recovery startup policy is required");
  // Supervisor performs its existing config, executable, process and health checks. In this
  // mode it cannot stop a stale owner or retry a child. No setup/route/Browser adapter is used.
  const runtime = await runtimeSupervisor.startIfConfigured();
  if (runtime.status !== "ready" || !Number.isInteger(runtime.daemonPid) || runtime.daemonPid < 1) {
    throw new Error("Prepared recovery dependency runtime did not start");
  }
  return Object.freeze({
    status: "DEPENDENCY_RUNTIME_STARTED_PENDING_LIVE_BROWSER_RECOVERY",
    startupMode: DEFERRED_STARTUP,
    operationIdentity: policy.operationIdentity,
    launcherPid: process.pid,
    runtimePid: runtime.daemonPid,
    browserStartupActions: 0,
    automaticSetupActions: 0,
    modelWarmupRequests: 0,
    // This receipt is not a window, generation or live-auth probe. The install adapter
    // must independently prove those gates before it may settle the dependency install.
    liveBrowserVerified: false,
  });
}

module.exports = { RECOVERY_DEPENDENCY, DEFERRED_STARTUP, launcherStartupPolicy, runRecoveryDependencyStartup,
  createLauncherCheckpointPreparation, loadLauncherCheckpointPreparation, loadLauncherCheckpointAdmission,
  inspectLauncherCheckpointAdmission, prepareLauncherCheckpointAdmission };
