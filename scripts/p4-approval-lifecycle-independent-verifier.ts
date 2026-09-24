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
const events = sqlite.query("SELECT * FROM approval_events ORDER BY approval_id,sequence").all() as any[];
assert(approvals.length === 1, "expected exactly one Approval");
assert(operations.length === 1, "expected exactly one Operation");
const approval = approvals[0]!;
const operation = operations[0]!;
assert(approval.method === "item/commandExecution/requestApproval", "unexpected method");
assert(approval.kind === "COMMAND" && approval.status === "RESOLVED", "Approval did not resolve");
assert(approval.decision === "APPROVED" && approval.response_state === "SENT", "Approval was not authoritatively approved");
assert(approval.operation_id === operation.id && operation.status === "COMPLETED", "Operation lineage/status mismatch");
assert(approval.operation_input_hash === operation.canonical_input_hash, "Operation input binding mismatch");
const request = JSON.parse(approval.request_json);
const response = JSON.parse(approval.response_json);
const scope = JSON.parse(approval.scope_json);
const policy = JSON.parse(approval.policy_json);
assert(sha256(approval.request_json) === approval.request_hash, "request hash mismatch");
assert(sha256(approval.response_json) === approval.response_hash, "response hash mismatch");
assert(request.id === 401 && request.params.threadId === approval.app_server_thread_id
  && request.params.turnId === approval.app_server_turn_id && request.params.itemId === approval.app_server_item_id,
"App Server request lineage mismatch");
assert(response.decision === "accept", "response expanded beyond exact accept");
assert(scope.type === "EXACT_REQUEST", "scope is not exact request");
assert(policy.sessionCaching === false && policy.sandboxExpansion === false && policy.amendmentsApplied === false,
  "Approval expanded session or sandbox scope");
assert(events.length === 4, "expected four immutable lifecycle events");
assert(events.map(row => row.sequence).join(",") === "1,2,3,4", "event sequence is not contiguous");
assert(events.map(row => row.event_type).join(",") === "REQUESTED,DECISION_RECORDED,RESPONSE_SENT,RESOLVED",
  "event lifecycle is incomplete");
for (const event of events) assert(sha256(event.snapshot_json) === event.snapshot_hash, "event snapshot hash mismatch");
const unknown = (sqlite.query("SELECT COUNT(*) AS count FROM approval_requests WHERE response_state='UNKNOWN'").get() as any).count;
assert(unknown === 0, "unknown Approval delivery remains");
const integrity = (sqlite.query("PRAGMA integrity_check").get() as any).integrity_check;
assert(integrity === "ok", "SQLite integrity failed");
const report = { schemaVersion: 1, verdict: "PASS", independentImplementation: true,
  checked: { approvalCount: approvals.length, operationCount: operations.length, eventCount: events.length,
    requestHash: approval.request_hash, responseHash: approval.response_hash, sqliteIntegrity: integrity },
  invariants: { exactRequestOnly: true, noSessionCaching: true, noSandboxExpansion: true,
    responseSentExactlyOnce: true, operationCompletedExactlyOnce: true, unknownDeliveryCount: unknown,
    falseSuccess: 0 } };
const output = `${JSON.stringify(report)}\n`;
if (reportPath) writeFileSync(reportPath, output, { encoding: "utf8", mode: 0o600 });
process.stdout.write(output);
sqlite.close();
