import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { Database } from "bun:sqlite";

function argument(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
}
function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function assert(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message); }

const databasePath = argument("--database");
if (!databasePath) throw new Error("--database is required");
const reportPath = argument("--report");
const sqlite = new Database(databasePath, { readonly: true, strict: true });
const approvals = sqlite.query("SELECT * FROM approval_requests ORDER BY id").all() as any[];
const operations = sqlite.query("SELECT * FROM mission_operations ORDER BY id").all() as any[];
const attempts = sqlite.query("SELECT * FROM mission_attempts ORDER BY id").all() as any[];
const events = sqlite.query("SELECT * FROM approval_events ORDER BY approval_id,sequence").all() as any[];
assert(approvals.length === 1 && operations.length === 1 && attempts.length === 1,
  "expected one Approval, Operation, and Attempt");
const approval = approvals[0]!;
const operation = operations[0]!;
const attempt = attempts[0]!;
assert(String(attempt.request_id).startsWith("app-server-approval:"), "Attempt is not App Server execution authority");
assert(approval.method === "item/commandExecution/requestApproval" && approval.kind === "COMMAND",
  "Approval method/kind mismatch");
assert(approval.status === "RESOLVED" && approval.decision === "APPROVED" && approval.response_state === "SENT",
  "Approval did not resolve authoritatively");
assert(approval.operation_id === operation.id && operation.status === "COMPLETED",
  "Operation lineage/status mismatch");
assert(approval.operation_input_hash === operation.canonical_input_hash, "Operation input binding mismatch");
const observed = JSON.parse(operation.observed_effect_json);
assert(observed.codexItemId === approval.app_server_item_id && observed.completed === true,
  "Operation lost App Server item binding across dispatch transitions");
const request = JSON.parse(approval.request_json);
const response = JSON.parse(approval.response_json);
assert(request.id === 451 && request.params.threadId === approval.app_server_thread_id
  && request.params.turnId === approval.app_server_turn_id && request.params.itemId === approval.app_server_item_id,
"Reverse request lineage mismatch");
assert(response.decision === "accept", "Response expanded beyond one exact accept");
assert(sha256(approval.request_json) === approval.request_hash
  && sha256(approval.response_json) === approval.response_hash, "Approval hash mismatch");
assert(events.length === 4 && events.map(row => row.sequence).join(",") === "1,2,3,4",
  "Approval event sequence is incomplete");
assert(events.map(row => row.event_type).join(",") === "REQUESTED,DECISION_RECORDED,RESPONSE_SENT,RESOLVED",
  "Approval lifecycle event order mismatch");
for (const event of events) assert(sha256(event.snapshot_json) === event.snapshot_hash,
  "Approval event snapshot hash mismatch");
const unknown = (sqlite.query("SELECT COUNT(*) AS count FROM approval_requests WHERE response_state='UNKNOWN'")
  .get() as any).count;
const duplicateOperations = (sqlite.query(`SELECT COUNT(*) AS count FROM (
  SELECT operation_key FROM mission_operations GROUP BY mission_id,operation_key HAVING COUNT(*)>1)`).get() as any).count;
const integrity = (sqlite.query("PRAGMA integrity_check").get() as any).integrity_check;
assert(unknown === 0 && duplicateOperations === 0 && integrity === "ok", "durability invariant failed");
const report = { schemaVersion: 1, verdict: "PASS", independentImplementation: true,
  slice: "P4_PRODUCTION_APP_SERVER_REVERSE_RPC_APPROVAL_BRIDGE",
  checked: { approvalCount: approvals.length, operationCount: operations.length, eventCount: events.length,
    requestHash: approval.request_hash, responseHash: approval.response_hash, sqliteIntegrity: integrity },
  invariants: { appServerExecutionAuthority: true, exactRequestOnly: true, responseSentExactlyOnce: true,
    operationCompletedExactlyOnce: true, itemBindingPreserved: true, duplicateOperationCount: duplicateOperations,
    unknownDeliveryCount: unknown, falseSuccess: 0 } };
const output = `${JSON.stringify(report)}\n`;
if (reportPath) writeFileSync(reportPath, output, { encoding: "utf8", mode: 0o600 });
process.stdout.write(output);
sqlite.close();
