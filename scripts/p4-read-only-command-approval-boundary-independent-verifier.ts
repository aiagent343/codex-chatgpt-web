import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { Database } from "bun:sqlite";

function argument(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
}
function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort()
    .map(key => [key, sortJson((value as Record<string, unknown>)[key])]));
}
function assert(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message); }

const databasePath = argument("--database");
if (!databasePath) throw new Error("--database is required");
const reportPath = argument("--report");
const sqlite = new Database(databasePath, { readonly: true, strict: true });
const operations = sqlite.query("SELECT * FROM mission_operations ORDER BY id").all() as any[];
const approvals = sqlite.query("SELECT * FROM approval_requests ORDER BY id").all() as any[];
const approvalEvents = sqlite.query("SELECT * FROM approval_events ORDER BY id").all() as any[];
assert(operations.length === 2, "expected exactly two read-only operations");
assert(approvals.length === 0 && approvalEvents.length === 0,
  "trusted read-only reverse requests must not create user-visible Approval rows or events");
const completed = operations.find(row => row.status === "COMPLETED");
const failed = operations.find(row => row.status === "FAILED");
assert(completed && failed, "success and terminal-settlement operation states are incomplete");
for (const operation of operations) {
  assert(operation.safety_class === "READ_ONLY" && operation.tool_name === "shell_command",
    "operation escaped the exact read-only shell boundary");
  const input = JSON.parse(operation.input_json);
  const observed = JSON.parse(operation.observed_effect_json);
  assert(input.timeout_ms === 30000 && typeof input.command === "string"
    && input.command.includes("Get-CimInstance -ClassName Win32_OperatingSystem")
    && !/free\s+-h|\/proc\/meminfo|vm_stat/i.test(input.command), "canonical Windows memory input mismatch");
  assert(typeof observed.codexItemId === "string", "operation lost its App Server item binding");
  assert(sha256(JSON.stringify(sortJson(input))) === operation.canonical_input_hash, "operation input hash mismatch");
}
assert(JSON.parse(completed.output_json).exitCode === 0
  && JSON.parse(completed.observed_effect_json).authoritativeToolResult === true,
"completed operation lacks an authoritative successful Tool Result");
const failedOutput = JSON.parse(failed.output_json);
assert(failedOutput.failure === "READ_ONLY_COMMAND_TERMINATED_WITHOUT_TOOL_RESULT"
  && failedOutput.authoritativeToolResult === false, "provider failure was not terminalized fail-closed");
const duplicateOperations = (sqlite.query(`SELECT COUNT(*) AS count FROM (
  SELECT operation_key FROM mission_operations GROUP BY mission_id,operation_key HAVING COUNT(*)>1)`).get() as any).count;
const inFlight = (sqlite.query("SELECT COUNT(*) AS count FROM mission_operations WHERE status IN ('PREPARED','DISPATCHING','DISPATCHED')")
  .get() as any).count;
const integrity = (sqlite.query("PRAGMA integrity_check").get() as any).integrity_check;
assert(duplicateOperations === 0 && inFlight === 0 && integrity === "ok", "durability invariant failed");
const report = { schemaVersion: 1, verdict: "PASS", independentImplementation: true,
  slice: "P4_READ_ONLY_COMMAND_APPROVAL_BOUNDARY_AND_FAILURE_SETTLEMENT",
  checked: { operationCount: operations.length, completedOperationId: completed.id,
    failedOperationId: failed.id, approvalCount: approvals.length, approvalEventCount: approvalEvents.length,
    inFlightOperationCount: inFlight, sqliteIntegrity: integrity },
  invariants: { exactWindowsNativeRead: true, noUserVisibleApproval: true,
    operationCompletedOnlyFromToolResult: true, failureTerminalized: true,
    duplicateOperationCount: duplicateOperations, falseSuccess: 0 } };
const output = `${JSON.stringify(report)}\n`;
if (reportPath) writeFileSync(reportPath, output, { encoding: "utf8", mode: 0o600 });
process.stdout.write(output);
sqlite.close();
