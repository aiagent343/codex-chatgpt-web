const assert = require("node:assert/strict");
const test = require("node:test");
const { prepareRecoveryCheckpoint, verifyRecoveryCheckpoint, verifyCheckpointPlan, ZERO_PREDICATES, digest } = require("../electron/recovery-checkpoint.cjs");
const { checkpointSample, sha } = require("./helpers/recovery-checkpoint-fixture.cjs");
const IDENTITY = { sourceCommit: "a".repeat(40), buildId: "b".repeat(64), bundleId: "c".repeat(64) };
const NOW = 1_800_000_000_000;
const options = (boundary = "prepare") => ({ operationIdentity: "synthetic-checkpoint-one", boundary, nowMs: NOW, expectedIdentity: IDENTITY });
const sample = (boundary = "prepare") => checkpointSample(options(boundary));

test("checkpoint binds all logical state and leaves UNKNOWN approval historical; no SQL byte-identity claim", () => {
  const s = sample(); const binding = prepareRecoveryCheckpoint(s, options());
  assert.equal(s.before.predicates.historicalApprovalUnknown, 1);
  assert.equal(binding.stateSha256, digest(s.before));
  assert.ok(Object.isFrozen(binding));
  s.before.tables[0].sha256 = sha("mutated after adapter returned");
  assert.equal(binding.stateSha256, digest(s.after));
  assert.ok(!("sqliteBytesSha256" in binding));
});

test("prepared/historyUnchanged booleans alone are never checkpoint authorization", () => {
  assert.throws(() => prepareRecoveryCheckpoint({ prepared: true, historyUnchanged: true }, options()));
});

for (const key of ZERO_PREDICATES) test(`reject nonzero startup predicate ${key}`, () => {
  const s = sample(); s.before.predicates[key] = s.after.predicates[key] = 1;
  assert.throws(() => prepareRecoveryCheckpoint(s, options()), { code: "recovery_checkpoint_not_idle" });
});

for (const [name, mutate] of [
  ["table missing", s => s.before.tables.pop()],
  ["unknown table", s => s.before.tables.push({ name: "future_table", rows: 0, sha256: sha("future") })],
  ["duplicate table", s => s.before.tables[1] = s.before.tables[0]],
  ["metadata transient 4 is not final 5", s => s.before.metadata.versions.approval_schema_version = "4"],
  ["schema drift during read", s => s.after.schemaSha256 = sha("new schema")],
  ["maintenance history drift during read", s => s.after.tables.find(t => t.name === "maintenance_events").rows++],
  ["journal partial tail", s => s.before.journal.partialTailBytes = 1],
  ["journal missing record", s => s.before.journal.records = 0],
  ["journal chain disagreement", s => s.before.journal.journalChainSha256 = sha("other chain")],
  ["path binding absent", s => delete s.before.artifacts.managed.entries[0].pathIdentitySha256],
  ["parser binding absent", s => delete s.before.artifacts.validationBindingsSha256],
  ["duplicate file identity", s => s.before.artifacts.managed.entries.push(s.before.artifacts.managed.entries[0])],
  ["NaN size", s => s.before.attachments.entries[0].size = NaN],
  ["stale read", s => s.startedAtMs = NOW - 30_001],
  ["future timestamp", s => s.completedAtMs = NOW + 1],
  ["reversed timestamps", s => s.startedAtMs = NOW + 1],
  ["operation mismatch", s => s.operationIdentity = "another-operation"],
  ["boundary mismatch", s => s.boundary = "before-stop"],
  ["runtime source mismatch", s => s.runtime.identity.sourceCommit = "d".repeat(40)],
  ["missing boot identity", s => delete s.runtime.bootIdentitySha256],
]) test(`reject ${name}`, () => { const s = sample(); mutate(s); assert.throws(() => prepareRecoveryCheckpoint(s, options())); });

for (const [name, mutate] of [
  ["message hash", s => s.tables.find(t => t.name === "messages").sha256 = sha("message changed")],
  ["maintenance append", s => s.tables.find(t => t.name === "maintenance_events").rows++],
  ["metadata cwd", s => s.metadata.cwdIdentitySha256 = sha("new cwd")],
  ["schema", s => s.schemaSha256 = sha("changed schema")],
  ["managed bytes", s => s.artifacts.managed.entries[0].sha256 = sha("changed managed")],
  ["source path", s => s.artifacts.sources.entries[0].pathIdentitySha256 = sha("changed source path")],
  ["parser source", s => s.artifacts.parserSourcesSha256 = sha("different parser")],
  ["attachment bytes", s => s.attachments.entries[0].sha256 = sha("changed attachment")],
  ["historical UNKNOWN", s => s.predicates.historicalApprovalUnknown++],
  ["journal bytes", s => s.journal.sha256 = sha("changed journal")],
]) test(`stable later sample still rejects ${name} drift from prepared checkpoint`, () => {
  const binding = prepareRecoveryCheckpoint(sample(), options());
  const current = sample("before-stop"); mutate(current.before); current.after = structuredClone(current.before);
  assert.throws(() => verifyRecoveryCheckpoint(current, binding, { ...options("before-stop"), beforeStop: true }),
    { code: "recovery_checkpoint_state_drift" });
});

for (const key of ["servicePid", "serviceCreatedAtMs", "bootIdentitySha256", "generationSha256"]) test(`reject ${key} reuse/drift before stop`, () => {
  const binding = prepareRecoveryCheckpoint(sample(), options()); const current = sample("before-stop");
  current.runtime[key] = typeof current.runtime[key] === "number" ? current.runtime[key] + 1 : sha("changed generation");
  assert.throws(() => verifyRecoveryCheckpoint(current, binding, { ...options("before-stop"), beforeStop: true }),
    { code: "recovery_checkpoint_runtime_drift" });
});

test("fresh sample cannot extend expired preparation lease", () => {
  const binding = prepareRecoveryCheckpoint(sample(), options());
  const opts = { ...options("before-stop"), nowMs: NOW + 31_000, beforeStop: true };
  assert.throws(() => verifyRecoveryCheckpoint(checkpointSample(opts), binding, opts), { code: "recovery_checkpoint_stale" });
});

test("candidate/rollback new generation must bind exact handoff PID/creation and expected build", () => {
  const binding = prepareRecoveryCheckpoint(sample(), options()); const opts = options("candidate-handoff");
  const s = checkpointSample({ ...opts, handoff: true });
  assert.doesNotThrow(() => verifyRecoveryCheckpoint(s, binding, { ...opts, handoff: { servicePid: 4242, serviceCreatedAtMs: 4000 } }));
  assert.throws(() => verifyRecoveryCheckpoint(s, binding, { ...opts, handoff: { servicePid: 4242, serviceCreatedAtMs: 4001 } }),
    { code: "recovery_checkpoint_handoff_mismatch" });
});

test("three startup plans must each bind data and initial runtime checkpoint", () => {
  const binding = prepareRecoveryCheckpoint(sample(), options());
  assert.doesNotThrow(() => verifyCheckpointPlan({ checkpointStateSha256: binding.stateSha256, checkpointRuntimeSha256: binding.runtimeSha256 }, binding));
  for (const proof of [{}, { checkpointStateSha256: binding.stateSha256 },
    { checkpointStateSha256: sha("other history"), checkpointRuntimeSha256: binding.runtimeSha256 }]) {
    assert.throws(() => verifyCheckpointPlan(proof, binding), { code: "recovery_checkpoint_plan_mismatch" });
  }
});
