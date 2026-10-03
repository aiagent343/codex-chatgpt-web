const { createHash } = require("node:crypto");
const { TABLES, ZERO_PREDICATES, META } = require("../../electron/recovery-checkpoint.cjs");
const sha = text => createHash("sha256").update(text).digest("hex");
function checkpointState() {
  const index = name => ({ rootIdentitySha256: sha(name), entries: [
    { pathIdentitySha256: sha(`${name}/file`), size: 456, sha256: sha("synthetic bytes") },
  ] });
  return {
    schemaSha256: sha("synthetic current DDL"),
    tables: TABLES.map(name => ({ name, rows: name === "mission_journal_outbox" ? 1 : 0, sha256: sha(`synthetic ${name}`) })),
    metadata: { versions: { ...META }, cwdIdentitySha256: sha("synthetic cwd") },
    predicates: { ...Object.fromEntries(ZERO_PREDICATES.map(key => [key, 0])), historicalApprovalUnknown: 1 },
    artifacts: { managed: index("managed"), sources: index("source"),
      parserSourcesSha256: sha("exact synthetic parser"), validationBindingsSha256: sha("synthetic parser bindings") },
    attachments: index("attachment"),
    journal: { sha256: sha("synthetic journal\n"), bytes: 18, records: 1, outboxRecords: 1,
      outboxChainSha256: sha("synthetic chain"), journalChainSha256: sha("synthetic chain"), partialTailBytes: 0 },
  };
}
function checkpointSample({ operationIdentity, boundary, expectedIdentity, nowMs = Date.now(), state = checkpointState(), handoff = false }) {
  return { version: 1, operationIdentity, boundary, startedAtMs: nowMs - 1, completedAtMs: nowMs,
    before: structuredClone(state), after: structuredClone(state),
    runtime: { identity: structuredClone(expectedIdentity), servicePid: handoff ? 4242 : 11,
      serviceCreatedAtMs: handoff ? 4000 : 110, bootIdentitySha256: sha("synthetic boot"),
      generationSha256: sha(handoff ? "synthetic restarted generation" : "synthetic initial generation") } };
}
module.exports = { sha, checkpointState, checkpointSample };
