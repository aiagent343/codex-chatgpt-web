import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Database } from "bun:sqlite";

function argument(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
}
function required(name: string): string {
  const value = argument(name);
  if (!value) throw new Error(`${name} is required`);
  return resolve(value);
}
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function readJson(path: string): any { return JSON.parse(readFileSync(path, "utf8")); }
function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex").toUpperCase();
}
function scalar(database: Database, sql: string): number {
  return Number((database.query(sql).get() as { count: number }).count);
}

const oracle = readJson(required("--oracle"));
const databasePath = required("--database");
const upgradedPath = required("--upgraded-database");
const reportPath = argument("--report") ? resolve(argument("--report")!) : null;
const protocolReports = (["--accept", "--decline", "--cancel"] as const).map(flag => readJson(required(flag)));
assert(oracle.verdict === "PASS" && oracle.slice === "P4_MCP_ELICITATION_PERSISTENCE_AND_BRIDGE",
  "deterministic oracle did not pass");
assert(oracle.fixedCodex?.digest === "AE9D865F3D346A1A2A60C4E84775622D74E3E7EF53E0DEDE9C68B81EAB306CCA",
  "oracle pinned Codex digest mismatch");
assert(JSON.stringify(protocolReports.map(value => value.action)) === JSON.stringify(["accept", "decline", "cancel"]),
  "independent protocol decision coverage is incomplete");
for (const report of protocolReports) {
  assert(report.elicitation?.method === "mcpServer/elicitation/request" && report.elicitation?.id === 0,
    "protocol reverse request method/id drifted");
  assert(report.elicitation.params?.turnId === null && report.elicitation.params?.mode === "form",
    "protocol nullable turn/form semantics drifted");
  assert(report.resolved?.params?.requestId === 0
    && report.resolved?.params?.threadId === report.elicitation.params.threadId,
  "protocol resolution did not bind the same request/thread");
  assert(report.result?.result?.structuredContent?.action === report.action,
    "protocol response was not consumed by the same live MCP call");
}

const database = new Database(databasePath, { readonly: true, strict: true });
const integrity = String((database.query("PRAGMA integrity_check").get() as Record<string, unknown>).integrity_check);
const approval = database.query(`SELECT method,kind,status,decision,response_state,response_json,scope_json,policy_json,
  app_server_thread_id,app_server_turn_id,app_server_item_id
  FROM approval_requests`).get() as Record<string, unknown>;
const policy = JSON.parse(String(approval.policy_json)) as Record<string, unknown>;
const eventRows: Array<{ event_type: string }> = database
  .query("SELECT event_type FROM approval_events ORDER BY sequence").all() as Array<{ event_type: string }>;
const eventTypes = eventRows.map(value => value.event_type);
const counts = {
  approvals: scalar(database, "SELECT COUNT(*) AS count FROM approval_requests"),
  approvalEvents: scalar(database, "SELECT COUNT(*) AS count FROM approval_events"),
  operations: scalar(database, "SELECT COUNT(*) AS count FROM mission_operations"),
  duplicateOperations: scalar(database, `SELECT COUNT(*) AS count FROM (
    SELECT mission_id,operation_key FROM mission_operations GROUP BY mission_id,operation_key HAVING COUNT(*)>1)`),
  unknownResponses: scalar(database, "SELECT COUNT(*) AS count FROM approval_requests WHERE response_state='UNKNOWN'"),
};
const operation: Record<string, unknown> = database
  .query("SELECT status,tool_name,observed_effect_json FROM mission_operations").get() as Record<string, unknown>;
database.close();
assert(integrity === "ok" && counts.approvals === 1 && counts.approvalEvents === 4 && counts.operations === 1,
  "isolated MCP persistence cardinality/integrity mismatch");
assert(approval.method === "mcpServer/elicitation/request" && approval.kind === "MCP_ELICITATION"
  && approval.status === "RESOLVED" && approval.decision === "APPROVED" && approval.response_state === "SENT",
"MCP approval row is not authoritatively resolved");
assert(policy.sessionCaching === false && policy.sandboxExpansion === false,
  "MCP elicitation widened session or sandbox scope");
assert(JSON.stringify(eventTypes) === JSON.stringify(["REQUESTED", "DECISION_RECORDED", "RESPONSE_SENT", "RESOLVED"]),
  "immutable approval event chain mismatch");
assert(operation.status === "COMPLETED" && operation.tool_name === "mcp__zhiluopan_elicitation_probe__request_release_note",
  "MCP Operation was not settled exactly once");
assert(counts.duplicateOperations === 0 && counts.unknownResponses === 0,
  "duplicate Operation or UNKNOWN response remained");

const upgraded = new Database(upgradedPath, { readonly: true, strict: true });
const upgradedIntegrity = String((upgraded.query("PRAGMA integrity_check").get() as Record<string, unknown>).integrity_check);
const meta = String((upgraded.query("SELECT value FROM workbench_meta WHERE key='approval_schema_version'")
  .get() as { value: string }).value);
const tableSql = String((upgraded.query("SELECT sql FROM sqlite_master WHERE type='table' AND name='approval_requests'")
  .get() as { sql: string }).sql);
const formalCounts = {
  missions: scalar(upgraded, "SELECT COUNT(*) AS count FROM missions"),
  dispatches: scalar(upgraded, "SELECT COUNT(*) AS count FROM dispatch_attempts"),
  operations: scalar(upgraded, "SELECT COUNT(*) AS count FROM mission_operations"),
  artifacts: scalar(upgraded, "SELECT COUNT(*) AS count FROM artifacts"),
  approvals: scalar(upgraded, "SELECT COUNT(*) AS count FROM approval_requests"),
  approvalEvents: scalar(upgraded, "SELECT COUNT(*) AS count FROM approval_events"),
};
upgraded.close();
assert(upgradedIntegrity === "ok" && meta === "3" && tableSql.includes("mcpServer/elicitation/request")
  && tableSql.includes("MCP_ELICITATION"), "isolated old-database upgrade is incomplete");
assert(JSON.stringify(formalCounts) === JSON.stringify(oracle.persistence?.formalBefore),
  "independent upgraded ledger differs from the oracle's formal snapshot");

const report = {
  schemaVersion: 1,
  verdict: "PASS",
  independentImplementation: true,
  slice: "P4_MCP_ELICITATION_PERSISTENCE_AND_BRIDGE",
  checked: {
    codexDigest: oracle.fixedCodex.digest,
    protocolActions: protocolReports.map(value => value.action),
    nullableTurnId: true,
    persistedMethod: approval.method,
    persistedKind: approval.kind,
    eventTypes,
    operationStatus: operation.status,
    sqliteIntegrity: integrity,
    upgradedIntegrity,
    approvalSchemaVersion: meta,
    formalCounts,
  },
  invariants: {
    exactRequestOnly: true,
    sameLiveResponse: true,
    sessionCache: policy.sessionCaching === false ? 0 : 1,
    sandboxExpansion: policy.sandboxExpansion === false ? 0 : 1,
    duplicateOperationCount: counts.duplicateOperations,
    unknownResponseCount: counts.unknownResponses,
    formalLedgerDelta: 0,
    falseSuccess: 0,
  },
};
const output = `${JSON.stringify(report)}\n`;
if (reportPath) writeFileSync(reportPath, output, { encoding: "utf8", mode: 0o600 });
process.stdout.write(output);
process.stderr.write(`verifier_sha256=${sha256(output)}\n`);
