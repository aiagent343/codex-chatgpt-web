const fs = require("node:fs");
const path = require("node:path");
const { randomBytes } = require("node:crypto");
const { digest } = require("./recovery-checkpoint.cjs");
const { createLauncherCheckpointPreparation, loadLauncherCheckpointPreparation } = require("./recovery-startup-policy.cjs");
const { atOwnerStage } = require("./recovery-owner-diagnostics.cjs");
const need = value => { if (!value) throw new Error("Recovery owner confirmation failed closed"); };
const key = value => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
function ordinary(filename) {
  const a = fs.lstatSync(filename, { bigint: true });
  need(a.isFile() && !a.isSymbolicLink() && a.nlink === 1n && a.size <= 2_000_000n
    && key(fs.realpathSync(filename)) === key(filename));
  const bytes = fs.readFileSync(filename), b = fs.lstatSync(filename, { bigint: true });
  need(["dev", "ino", "size", "mtimeNs", "ctimeNs"].every(k => a[k] === b[k]) && BigInt(bytes.length) === b.size);
  return JSON.parse(bytes.toString("utf8"));
}
function validateOwnerConfirmation(request, confirmation, baseline, now = Date.now()) {
  need(request && Object.keys(request).sort().join() === ["version", "operationIdentity", "phase", "servicePid", "nonce",
    "generationSha256", "startedAtMs", "expiresAtMs", "databaseCheckpointSha256", "storageCheckpointSha256"].sort().join()
    && request.version === 1 && request.phase === "OWNER_HELD_AWAITING_CONFIRMATION"
    && request.operationIdentity === baseline.operationIdentity && Number.isSafeInteger(request.servicePid) && request.servicePid > 0
    && /^[a-f0-9]{64}$/.test(request.nonce) && Number.isSafeInteger(request.startedAtMs)
    && request.expiresAtMs === request.startedAtMs + 30_000
    && request.generationSha256 === digest({ operationIdentity: request.operationIdentity, servicePid: request.servicePid, nonce: request.nonce })
    && request.databaseCheckpointSha256 === baseline.before.databaseCheckpointSha256
    && request.storageCheckpointSha256 === baseline.before.storageCheckpointSha256);
  need(confirmation && Object.keys(confirmation).sort().join() === "preparation,requestSha256,version"
    && confirmation.version === 1 && confirmation.requestSha256 === digest(request)
    && now >= request.startedAtMs && now <= request.expiresAtMs);
  const prepared = createLauncherCheckpointPreparation(confirmation.preparation, now);
  // The constructor fills canonical fields for producers; consumers must reject
  // changed/missing fields, never silently repair an untrusted confirmation.
  need(digest(prepared) === digest(confirmation.preparation));
  for (const field of ["operationIdentity", "installationOperationIdentity", "phase", "runtimeRoot", "manifestSha256", "configSha256"])
    need(prepared[field] === baseline[field]);
  need(digest(prepared.targetIdentity) === digest(baseline.targetIdentity)
    && digest(prepared.before.state) === digest(baseline.before.state)
    && prepared.before.databaseCheckpointSha256 === request.databaseCheckpointSha256
    && prepared.before.storageCheckpointSha256 === request.storageCheckpointSha256);
  const runtime = prepared.checkpointSample.runtime;
  need(runtime.servicePid === request.servicePid && runtime.generationSha256 === request.generationSha256
    && runtime.serviceCreatedAtMs <= request.startedAtMs
    && digest(runtime.identity) === digest(prepared.targetIdentity)
    && prepared.checkpointSample.startedAtMs >= request.startedAtMs);
  return prepared;
}

// File rendezvous for the existing release controller, not a new daemon or Agent.
// A missing response expires; it never starts Browser, accepts a Mission or retries.
function runtimeOwnerConfirmation({ operationIdentity, userData, runtimeRoot, configPath,
  databaseCheckpointSha256, storageCheckpointSha256 }) {
  need(/^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/.test(operationIdentity)
    && path.isAbsolute(userData) && key(fs.realpathSync(userData)) === key(userData));
  const policy = { deferred: true, operationIdentity };
  const options = { policy, userData, runtimeRoot, configPath };
  const initial = loadLauncherCheckpointPreparation(options);
  need(initial.recoveryDatabaseCheckpoint === databaseCheckpointSha256
    && initial.recoveryStorageCheckpoint === storageCheckpointSha256);
  const baseline = ordinary(path.join(userData, `recovery-dependency-prepared-${operationIdentity}.json`));
  let claimed = false;
  return async signal => {
    need(!claimed && !signal.aborted); claimed = true;
    initial.verifyRecoveryPreparation();
    const startedAtMs = Date.now(), nonce = randomBytes(32).toString("hex");
    const request = Object.freeze({ version: 1, operationIdentity, phase: "OWNER_HELD_AWAITING_CONFIRMATION",
      servicePid: process.pid, nonce, generationSha256: digest({ operationIdentity, servicePid: process.pid, nonce }),
      startedAtMs, expiresAtMs: startedAtMs + 30_000, databaseCheckpointSha256, storageCheckpointSha256 });
    const prefix = path.join(userData, `recovery-dependency-owner-${operationIdentity}`);
    // The request stays as evidence. Existing identities are never overwritten/resumed.
    fs.writeFileSync(prefix + "-request.json", JSON.stringify(request) + "\n", { flag: "wx", mode: 0o600 });
    try {
      while (!signal.aborted && Date.now() <= request.expiresAtMs) {
        if (fs.existsSync(prefix + "-confirmed-ready.json")) {
          const confirmation = ordinary(prefix + "-confirmed.json");
          need(ordinary(prefix + "-confirmed-ready.json").confirmationSha256 === digest(confirmation));
          validateOwnerConfirmation(request, confirmation, baseline);
          initial.verifyRecoveryPreparation();
          need(!signal.aborted);
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw new Error("Recovery owner confirmation timed out");
    } catch (error) {
      // Diagnostic only: not permission to retry or a claim that cleanup succeeded.
      fs.writeFileSync(prefix + "-rejected.json", JSON.stringify({ operationIdentity,
        requestSha256: digest(request), status: "CONFIRMATION_REJECTED", automaticReplayAllowed: false }) + "\n", { flag: "wx", mode: 0o600 });
      throw error;
    }
  };
}

// The controller calls this AFTER independently sampling exact PID+creation-time,
// generation and storage under the requested owner via the existing collector.
// Passing true/a hash/a previous runtime receipt is deliberately insufficient.
function publishOwnerConfirmation({ userData, request, preparation, baseline }) {
  need(path.isAbsolute(userData) && /^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/.test(request?.operationIdentity));
  const prefix = path.join(userData, `recovery-dependency-owner-${request.operationIdentity}`);
  need(digest(ordinary(prefix + "-request.json")) === digest(request) && !fs.existsSync(prefix + "-rejected.json"));
  const confirmation = { version: 1, requestSha256: digest(request), preparation };
  validateOwnerConfirmation(request, confirmation, baseline);
  fs.writeFileSync(prefix + "-confirmed.json", JSON.stringify(confirmation) + "\n", { flag: "wx", mode: 0o600 });
  // Publish only after the full bounded payload is closed. A crash between files
  // leaves no consumable confirmation and expires; no overwrite or replay.
  fs.writeFileSync(prefix + "-confirmed-ready.json", JSON.stringify({ confirmationSha256: digest(confirmation) }) + "\n", { flag: "wx", mode: 0o600 });
}
async function collectAndPublishOwnerConfirmation(options) {
  need(!options.signal?.aborted);
  const { userData, operationIdentity, readRuntimeIdentity } = options;
  need(path.isAbsolute(userData) && /^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/.test(operationIdentity)
    && typeof readRuntimeIdentity === "function");
  const baseline = atOwnerStage("BASELINE_READ", () => ordinary(path.join(userData, `recovery-dependency-prepared-${operationIdentity}.json`)));
  const loaded = atOwnerStage("PREPARATION_LOAD", () => loadLauncherCheckpointPreparation({ policy: { deferred: true, operationIdentity },
    userData, runtimeRoot: options.runtimeRoot, configPath: options.configPath }));
  const request = atOwnerStage("REQUEST_READ", () => ordinary(path.join(userData, `recovery-dependency-owner-${operationIdentity}-request.json`)));
  const { collectLauncherCheckpointPreparation } = require("./recovery-checkpoint-reader.cjs");
  const preparation = await atOwnerStage("CHECKPOINT_COLLECTION", () => collectLauncherCheckpointPreparation({ ...options,
    installationOperationIdentity: baseline.installationOperationIdentity, phase: baseline.phase,
    targetIdentity: baseline.targetIdentity, expectedRuntimeIdentity: baseline.targetIdentity,
    readRuntimeIdentity: async input => {
      // This is the existing controller's OS-backed reader, not child-declared PID
      // metadata. Both awaited samples must identify this exact prepared process.
      need(!options.signal?.aborted);
      const runtime = await readRuntimeIdentity(input);
      need(!options.signal?.aborted && runtime?.servicePid === request.servicePid && runtime.generationSha256 === request.generationSha256
        && runtime.serviceCreatedAtMs <= request.startedAtMs);
      return runtime;
    },
  }));
  atOwnerStage("PREPARATION_RECHECK", () => loaded.verifyRecoveryPreparation());
  need(!options.signal?.aborted);
  atOwnerStage("CONFIRMATION_PUBLISH", () => publishOwnerConfirmation({ userData, request, preparation, baseline }));
  return Object.freeze({ operationIdentity, servicePid: request.servicePid,
    generationSha256: request.generationSha256, requestSha256: digest(request), initializationConfirmed: true,
    liveBrowserVerified: false, productionPermission: false });
}
module.exports = { runtimeOwnerConfirmation, validateOwnerConfirmation, publishOwnerConfirmation, collectAndPublishOwnerConfirmation };
