const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { TABLES, META, digest } = require("./recovery-checkpoint.cjs");

// A data collector for the existing release adapter. It never constructs Workbench,
// runs recovery, changes SQL, repairs a journal, unlinks an Artifact, or starts a process.
const QUERIES = Object.freeze({
  conversationRecovery: "SELECT count(*) n FROM conversations WHERE status IN ('running','stopping')",
  artifactRecovery: "SELECT count(*) n FROM artifacts WHERE status IN ('generating','verifying')",
  approvalDeliveryRecovery: "SELECT count(*) n FROM approval_requests WHERE status='DECIDED' AND response_state='PENDING'",
  approvalExpiry: "SELECT count(*) n FROM approval_requests WHERE status='REQUESTED'",
  historicalApprovalUnknown: "SELECT count(*) n FROM approval_requests WHERE response_state='UNKNOWN'",
  dispatchUnsettled: "SELECT count(*) n FROM dispatch_attempts WHERE state!='SETTLED'",
  missingBarrier: "SELECT count(DISTINCT a.sequence_id) n FROM round_one_completion_authority a LEFT JOIN turn_barrier_snapshots b ON b.sequence_id=a.sequence_id WHERE b.id IS NULL",
  recoverableMissions: "SELECT count(*) n FROM missions m LEFT JOIN mission_controls c ON c.mission_id=m.id WHERE m.status IN ('RUNNING','RECOVERING','VERIFYING') AND COALESCE(c.paused,0)=0",
  eligiblePendingPause: "SELECT count(*) n FROM missions m JOIN mission_controls mc ON mc.mission_id=m.id WHERE m.status IN ('RUNNING','RECOVERING','VERIFYING') AND mc.pause_requested=1 AND mc.paused=0 AND EXISTS(SELECT 1 FROM mission_attempts a WHERE a.mission_id=m.id AND a.codex_thread_id IS NOT NULL) AND NOT EXISTS(SELECT 1 FROM mission_operations o WHERE o.mission_id=m.id AND o.status IN ('DISPATCHING','DISPATCHED'))",
  activeAttempts: "SELECT count(*) n FROM mission_attempts WHERE status IN ('CREATED','STARTED','ACTIVE')",
  outboxPending: "SELECT count(*) n FROM mission_journal_outbox WHERE flushed_at IS NULL",
  missionLeases: "SELECT count(*) n FROM missions WHERE datetime(lease_expires_at)>datetime('now')",
  threadLeases: "SELECT count(*) n FROM mission_thread_leases WHERE datetime(lease_expires_at)>datetime('now')",
  currentUnknown: "SELECT count(*) n FROM mission_operations o JOIN mission_attempts a ON a.id=o.attempt_id WHERE o.status='UNKNOWN' AND a.status IN ('CREATED','STARTED','ACTIVE')",
  currentAmbiguous: "SELECT count(*) n FROM dispatch_attempts d JOIN mission_attempts a ON a.codex_thread_id=d.thread_id WHERE d.state='AMBIGUOUS' AND a.status IN ('CREATED','STARTED','ACTIVE')",
});
function need(value) {
  if (!value) { const e = new Error("Read-only checkpoint collection failed closed"); e.code = "recovery_checkpoint_collection_failed"; throw e; }
}
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const byPath = (a, b) => a.pathIdentitySha256 < b.pathIdentitySha256 ? -1 : a.pathIdentitySha256 > b.pathIdentitySha256 ? 1 : 0;
const pathKey = p => process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p);
function ordinary(p, directory = false) {
  const s = fs.lstatSync(p, { bigint: true });
  need(!s.isSymbolicLink() && (directory ? s.isDirectory() : s.isFile())
    && pathKey(fs.realpathSync(p)) === pathKey(p) && (directory || s.nlink === 1n));
  return s;
}
function stableFile(p) {
  const a = ordinary(p), bytes = fs.readFileSync(p), b = ordinary(p);
  need(["ino", "dev", "size", "mtimeNs", "ctimeNs"].every(k => a[k] === b[k]) && BigInt(bytes.length) === a.size);
  return { bytes, entry: { pathIdentitySha256: sha(pathKey(p)), size: bytes.length, sha256: sha(bytes) } };
}
function index(root) {
  ordinary(root, true); const found = [], directories = [];
  const walk = dir => {
    const before = ordinary(dir, true);
    directories.push(sha(pathKey(dir)));
    for (const name of fs.readdirSync(dir).sort()) {
      const p = path.join(dir, name), s = fs.lstatSync(p);
      need(!s.isSymbolicLink());
      if (s.isDirectory()) walk(p);
      else found.push({ path: p, ...stableFile(p).entry });
    }
    const after = ordinary(dir, true);
    need(["ino", "dev", "mtimeNs", "ctimeNs"].every(k => before[k] === after[k]));
  };
  walk(root);
  return { found, directories: directories.sort(), value: { rootIdentitySha256: sha(pathKey(root)),
    entries: found.map(({ path: ignored, ...entry }) => entry).sort(byPath) } };
}
function child(root, p) {
  const rel = path.relative(path.resolve(root), path.resolve(p));
  return !!rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}
function pinFiles(pins) {
  need(Array.isArray(pins) && pins.length > 0);
  const entries = pins.map(pin => {
    need(pin && typeof pin.path === "string" && path.isAbsolute(pin.path) && /^[a-f0-9]{64}$/.test(pin.sha256));
    const f = stableFile(pin.path); need(f.entry.sha256 === pin.sha256); return f.entry;
  }).sort(byPath);
  need(entries.every((entry, i) => i === 0 || entry.pathIdentitySha256 !== entries[i - 1].pathIdentitySha256));
  return entries;
}
function readRecoveryCheckpointState({ db, workbenchRoot, parserCapsule }) {
  need(db && typeof db.prepare === "function");
  // Do not leave evicted cached statements alive until GC; the caller must be able
  // to strictly close the read-only handle before entering a lifecycle boundary.
  const query = sql => {
    const run = (method, args) => {
      const statement = db.prepare(sql);
      try { return statement[method](...args); } finally { statement.finalize(); }
    };
    return { get: (...args) => run("get", args), all: (...args) => run("all", args) };
  };
  need(db && query("PRAGMA query_only").get()?.query_only === 1);
  need(typeof workbenchRoot === "string" && path.isAbsolute(workbenchRoot)); ordinary(workbenchRoot, true);
  return db.transaction(() => {
    need(query("PRAGMA integrity_check").get()?.integrity_check === "ok" && query("PRAGMA foreign_key_check").all().length === 0);
    const schema = query("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all();
    need(schema.filter(r => r.type === "table").map(r => r.name).sort().join() === [...TABLES].sort().join());
    const tables = TABLES.map(name => { const rows = query(`SELECT * FROM ${name} ORDER BY rowid`).all();
      return { name, rows: rows.length, sha256: digest(rows) }; });
    const metadata = Object.fromEntries(query("SELECT key,value FROM workbench_meta").all().map(r => [r.key, r.value]));
    need(Object.keys(metadata).sort().join() === [...Object.keys(META), "new_conversation_cwd"].sort().join());
    const predicates = Object.fromEntries(Object.entries(QUERIES).map(([name, sql]) => [name, query(sql).get().n]));
    const ar = path.join(workbenchRoot, "artifacts"), managed = index(ar), attachments = index(path.join(workbenchRoot, "attachments"));
    const ready = query("SELECT * FROM artifacts WHERE status='ready' ORDER BY id").all();
    need(parserCapsule?.artifactRegistrySha256 === digest(ready));
    // The independently verified parser capsule is tied to exact registry rows, parser
    // sources and evidence bytes. A caller cannot replace it with a PASS boolean.
    const parserSources = pinFiles(parserCapsule.parserSources), parserEvidence = pinFiles(parserCapsule.evidence);
    const managedPaths = new Set(); const sources = new Map();
    for (const r of ready) {
      need(path.isAbsolute(r.absolute_path));
      const p = path.resolve(r.absolute_path), owner = path.resolve(ar, r.conversation_id, r.id);
      need(child(ar, owner) && pathKey(path.dirname(p)) === pathKey(owner)); ordinary(owner, true);
      const expectedExtension = r.type === "markdown" ? ".md" : `.${r.type}`;
      need(path.extname(p).toLowerCase() === expectedExtension);
      const file = stableFile(p); need(file.entry.size === r.size_bytes && file.entry.sha256 === r.sha256);
      need(!managedPaths.has(pathKey(p))); managedPaths.add(pathKey(p));
      if (r.generator === "exact-source-copy") {
        const l = JSON.parse(r.lineage_json), cwd = query("SELECT cwd FROM conversations WHERE id=?").get(r.conversation_id)?.cwd;
        need(typeof cwd === "string" && typeof l.sourcePath === "string" && child(cwd, l.sourcePath)); ordinary(cwd, true);
        need(path.basename(l.sourcePath) === l.sourceFilename && path.basename(p) === l.sourceFilename);
        const source = stableFile(l.sourcePath); need(source.bytes.equals(file.bytes)
          && source.entry.size === l.sourceSizeBytes && source.entry.sha256 === l.sourceSha256);
        sources.set(source.entry.pathIdentitySha256, source.entry);
      }
    }
    need(managed.found.length === managedPaths.size && managed.found.every(f => managedPaths.has(pathKey(f.path))));
    const journal = stableFile(path.join(workbenchRoot, "mission-recovery.jsonl"));
    const outbox = query("SELECT sequence,payload,payload_hash,previous_record_hash,flushed_at FROM mission_journal_outbox ORDER BY sequence").all();
    const text = journal.bytes.toString("utf8");
    need(Buffer.from(text, "utf8").equals(journal.bytes));
    const lines = journal.bytes.length === 0 ? [] : text.split("\n");
    if (lines.length) need(lines.pop() === "");
    need(lines.length === outbox.length);
    let previous = null; const chain = [];
    for (const [i, line] of lines.entries()) {
      const raw = line.replace(/\r$/, ""), row = outbox[i], record = JSON.parse(raw), hash = sha(raw);
      need(row.sequence === i + 1 && row.payload === raw && row.payload_hash === hash && row.flushed_at !== null
        && row.previous_record_hash === previous && record.schemaVersion === 1 && record.sequence === i + 1
        && record.previousRecordHash === previous);
      chain.push(hash); previous = hash;
    }
    return { schemaSha256: digest(schema), tables, metadata: { versions: Object.fromEntries(Object.keys(META).map(k => [k, metadata[k]])),
      cwdIdentitySha256: sha(metadata.new_conversation_cwd) }, predicates,
      artifacts: { managed: managed.value, sources: { rootIdentitySha256: sha("registry-owned-source-workspaces"), entries: [...sources.values()].sort(byPath) },
        parserSourcesSha256: digest(parserSources), validationBindingsSha256: digest({ artifactRegistrySha256: parserCapsule.artifactRegistrySha256, parserEvidence }) },
      attachments: attachments.value, journal: { sha256: journal.entry.sha256, bytes: journal.entry.size,
        records: lines.length, outboxRecords: outbox.length, outboxChainSha256: digest(outbox.map(r => r.payload_hash)),
        journalChainSha256: digest(chain), partialTailBytes: 0 } };
  })();
}

function createRecoveryCheckpointReader({ db, workbenchRoot, parserCapsule, readRuntimeIdentity, now = Date.now }) {
  need(typeof readRuntimeIdentity === "function" && typeof now === "function");
  return async request => {
    need(request?.readOnly === true && typeof request.operationIdentity === "string" && request.operationIdentity.length > 0
      && typeof request.boundary === "string" && request.boundary.length > 0);
    const startedAtMs = now();
    const runtime = structuredClone(await readRuntimeIdentity(request));
    const before = readRecoveryCheckpointState({ db, workbenchRoot, parserCapsule });
    const after = readRecoveryCheckpointState({ db, workbenchRoot, parserCapsule });
    need(digest(runtime) === digest(await readRuntimeIdentity(request)));
    return { version: 1, operationIdentity: request.operationIdentity, boundary: request.boundary,
      startedAtMs, completedAtMs: now(), before, after, runtime };
  };
}

// The startup owner uses JSON row/column order, unlike the canonical logical
// checkpoint above. Collect both inside ONE SQLite snapshot; never rename the
// full files/journal/runtime receipt hash into a database-only argument.
const STARTUP_DATABASE_ALGORITHM = "workbench-startup-database-json-v1";
const STARTUP_STORAGE_ALGORITHM = "workbench-startup-storage-scope-v1";

// A point-in-time file-scope check, NOT a continuous filesystem fence. The native
// owner must still retain its lifecycle guards. SQLite sidecar bytes are not part
// of this digest: its legitimate owner can create/update WAL/SHM during startup.
function readRecoveryStorageCheckpoint({ db, workbenchRoot }) {
  need(db && typeof db.prepare === "function" && typeof workbenchRoot === "string" && path.isAbsolute(workbenchRoot));
  const all = sql => { const statement = db.prepare(sql); try { return statement.all(); } finally { statement.finalize(); } };
  need(all("PRAGMA query_only")[0]?.query_only === 1 && db.inTransaction);
  ordinary(workbenchRoot, true);
  const managed = index(path.join(workbenchRoot, "artifacts")), attachments = index(path.join(workbenchRoot, "attachments"));
  const sourcePaths = new Map();
  for (const row of all("SELECT lineage_json FROM artifacts WHERE status='ready' AND generator='exact-source-copy' ORDER BY id")) {
    const lineage = JSON.parse(row.lineage_json);
    need(typeof lineage.sourcePath === "string" && path.isAbsolute(lineage.sourcePath));
    const file = stableFile(lineage.sourcePath);
    need(file.entry.size === lineage.sourceSizeBytes && file.entry.sha256 === lineage.sourceSha256);
    sourcePaths.set(file.entry.pathIdentitySha256, file.entry);
  }
  return { storageAlgorithm: STARTUP_STORAGE_ALGORITHM, storageCheckpointSha256: digest({
    rootIdentitySha256: sha(pathKey(workbenchRoot)), managed: managed.value, managedDirectories: managed.directories,
    attachments: attachments.value, attachmentDirectories: attachments.directories,
    sources: [...sourcePaths.values()].sort(byPath), journal: stableFile(path.join(workbenchRoot, "mission-recovery.jsonl")).entry,
  }).toUpperCase() };
}
function readRecoveryStartupCheckpoint(options) {
  const { db } = options;
  need(db && typeof db.transaction === "function");
  return db.transaction(() => {
    const state = readRecoveryCheckpointState(options);
    const all = sql => {
      const statement = db.prepare(sql);
      try { return statement.all(); } finally { statement.finalize(); }
    };
    const schema = all("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name");
    const tables = schema.filter(row => row.type === "table").map(row => {
      need(/^[a-z_]+$/.test(row.name));
      const values = all("SELECT * FROM " + row.name + " ORDER BY rowid");
      return { table: row.name, count: values.length, sha256: sha(JSON.stringify(values)).toUpperCase() };
    });
    return { state, ...readRecoveryStorageCheckpoint(options), databaseAlgorithm: STARTUP_DATABASE_ALGORITHM,
      databaseCheckpointSha256: sha(JSON.stringify({ schema, tables })).toUpperCase() };
  })();
}

// A data-binding result ONLY. It grants no file, process, stop, install or active
// task authority. The existing controller's other gates remain mandatory.
function bindStartupDatabaseCheckpoint(before, after, receipt, { operationIdentity, nowMs }) {
  need(receipt?.version === 1 && receipt.operationIdentity === operationIdentity
    && /^[a-f0-9]{64}$/.test(receipt.stateSha256) && /^[a-f0-9]{64}$/.test(receipt.runtimeSha256)
    && Number.isSafeInteger(receipt.preparedAtMs) && Number.isSafeInteger(receipt.expiresAtMs)
    && Number.isSafeInteger(nowMs) && nowMs >= receipt.preparedAtMs && nowMs <= receipt.expiresAtMs);
  for (const value of [before, after]) {
    need(value?.databaseAlgorithm === STARTUP_DATABASE_ALGORITHM
      && /^[A-F0-9]{64}$/.test(value.databaseCheckpointSha256)
      && value.storageAlgorithm === STARTUP_STORAGE_ALGORITHM && /^[A-F0-9]{64}$/.test(value.storageCheckpointSha256)
      && digest(value.state) === receipt.stateSha256);
  }
  need(before.databaseCheckpointSha256 === after.databaseCheckpointSha256);
  need(before.storageCheckpointSha256 === after.storageCheckpointSha256);
  return Object.freeze({ databaseAlgorithm: STARTUP_DATABASE_ALGORITHM,
    databaseCheckpointSha256: before.databaseCheckpointSha256,
    storageAlgorithm: STARTUP_STORAGE_ALGORITHM, storageCheckpointSha256: before.storageCheckpointSha256,
    checkpointStateSha256: receipt.stateSha256, checkpointRuntimeSha256: receipt.runtimeSha256,
    operationIdentity, expiresAtMs: receipt.expiresAtMs });
}

// Collect preparation data from the actual read-only storage and pinned target files.
// The caller must keep its existing OS guards held across this call, publication,
// Launcher load and handoff. This collector does NOT acquire guards or grant a
// production permit; neither a JSON record nor this result is such a permit.
async function collectLauncherCheckpointPreparation(options) {
  const { db, workbenchRoot, parserCapsule, readRuntimeIdentity, now = Date.now } = options;
  need(typeof readRuntimeIdentity === "function" && typeof now === "function");
  const plan = structuredClone({
    installationOperationIdentity: options.installationOperationIdentity,
    phase: options.phase, targetIdentity: options.targetIdentity,
    expectedRuntimeIdentity: options.expectedRuntimeIdentity,
    runtimeRoot: options.runtimeRoot, configPath: options.configPath,
  });
  need(typeof plan.runtimeRoot === "string" && path.isAbsolute(plan.runtimeRoot)
    && typeof plan.configPath === "string" && path.isAbsolute(plan.configPath));
  const request = Object.freeze({ readOnly: true, operationIdentity: plan.installationOperationIdentity,
    boundary: "prepare", expectedIdentity: Object.freeze({ ...plan.expectedRuntimeIdentity }) });
  const startedAtMs = now();
  const manifestPath = path.join(plan.runtimeRoot, "manifest.json");
  const manifest = stableFile(manifestPath), config = stableFile(plan.configPath);
  const manifestIdentity = JSON.parse(manifest.bytes.toString("utf8"));
  need(["sourceCommit", "buildId", "bundleId"].every(k => manifestIdentity[k] === plan.targetIdentity?.[k]));
  const runtime = structuredClone(await readRuntimeIdentity(request));
  const storage = { db, workbenchRoot, parserCapsule };
  const before = readRecoveryStartupCheckpoint(storage);
  need(digest(runtime) === digest(await readRuntimeIdentity(request)));
  const after = readRecoveryStartupCheckpoint(storage);
  need(stableFile(manifestPath).bytes.equals(manifest.bytes) && stableFile(plan.configPath).bytes.equals(config.bytes));
  const checkpointSample = { version: 1, operationIdentity: request.operationIdentity, boundary: request.boundary,
    startedAtMs, completedAtMs: now(), before: before.state, after: after.state, runtime };
  const { prepareRecoveryCheckpoint } = require("./recovery-checkpoint.cjs");
  const checkpointReceipt = prepareRecoveryCheckpoint(checkpointSample, {
    operationIdentity: request.operationIdentity, boundary: request.boundary,
    expectedIdentity: plan.expectedRuntimeIdentity, nowMs: now(),
  });
  // Lazy import avoids the policy/reader data-validator import cycle.
  const { createLauncherCheckpointPreparation } = require("./recovery-startup-policy.cjs");
  return createLauncherCheckpointPreparation({
    installationOperationIdentity: plan.installationOperationIdentity, phase: plan.phase,
    targetIdentity: plan.targetIdentity, runtimeRoot: plan.runtimeRoot,
    manifestSha256: sha(manifest.bytes), configSha256: sha(config.bytes),
    checkpointSample, checkpointReceipt, before, after,
  }, now());
}

module.exports = { readRecoveryCheckpointState, createRecoveryCheckpointReader, QUERIES,
  readRecoveryStartupCheckpoint, bindStartupDatabaseCheckpoint, STARTUP_DATABASE_ALGORITHM,
  readRecoveryStorageCheckpoint, STARTUP_STORAGE_ALGORITHM,
  collectLauncherCheckpointPreparation };
