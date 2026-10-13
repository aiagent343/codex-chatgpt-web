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
function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex").toUpperCase();
}
function readJson(path: string): any { return JSON.parse(readFileSync(path, "utf8")); }
function scalar(database: Database, sql: string): number {
  return Number((database.query(sql).get() as { count: number }).count);
}

const accept = readJson(required("--accept"));
const decline = readJson(required("--decline"));
const oracle = readJson(required("--oracle"));
const upgradedPath = required("--upgraded-database");
const reportPath = argument("--report") ? resolve(argument("--report")!) : null;

const verifyProbe = (probe: any, expectedDecision: string, expectedOperation: string): void => {
  assert(probe.pass === true && probe.codexVersion === "0.146.1", "fixed Codex probe failed or version drifted");
  assert(probe.permissionsTool?.schemaSha256 === "D5EDF2853DAC8B80A85033B481AE4829B3F5DEFFB736E1920D5950F54968C6E2",
    "request_permissions schema hash mismatch");
  assert(probe.approvals?.length === 1 && probe.operations?.length === 1 && probe.counts?.approvalEvents === 4,
    "permission request lineage is not one-to-one");
  const approval = probe.approvals[0];
  const operation = probe.operations[0];
  assert(approval.method === "item/permissions/requestApproval" && approval.kind === "PERMISSIONS",
    "wrong reverse RPC method or kind");
  assert(approval.status === "RESOLVED" && approval.responseState === "SENT" && approval.decision === expectedDecision,
    "approval is not durably resolved");
  assert(operation.status === expectedOperation && operation.toolName === "request_permissions",
    "Operation is not settled exactly once");
  assert(approval.sessionCaching === false && approval.sandboxExpansion === false,
    "permission response widened beyond the requested turn");
  assert(probe.formalLedgerTouched === false && probe.falseSuccess === 0, "probe violated authority boundaries");
};
verifyProbe(accept, "APPROVED", "COMPLETED");
verifyProbe(decline, "DECLINED", "CANCELLED");
assert(oracle.verdict === "PASS" && oracle.invariants?.formalLedgerDelta === 0 && oracle.invariants?.falseSuccess === 0,
  "deterministic oracle did not pass");

const copy = new Database(upgradedPath, { readonly: true, strict: true });
const counts = {
  missions: scalar(copy, "SELECT COUNT(*) AS count FROM missions"),
  dispatches: scalar(copy, "SELECT COUNT(*) AS count FROM dispatch_attempts"),
  operations: scalar(copy, "SELECT COUNT(*) AS count FROM mission_operations"),
  artifacts: scalar(copy, "SELECT COUNT(*) AS count FROM artifacts"),
  approvals: scalar(copy, "SELECT COUNT(*) AS count FROM approval_requests"),
  approvalEvents: scalar(copy, "SELECT COUNT(*) AS count FROM approval_events"),
};
const integrity = String((copy.query("PRAGMA integrity_check").get() as Record<string, unknown>).integrity_check);
const approvalTableSql = String((copy.query("SELECT sql FROM sqlite_master WHERE type='table' AND name='approval_requests'").get() as { sql: string }).sql);
const meta = String((copy.query("SELECT value FROM workbench_meta WHERE key='approval_schema_version'").get() as { value: string }).value);
const duplicateOperations = scalar(copy, `SELECT COUNT(*) AS count FROM (
  SELECT mission_id,operation_key FROM mission_operations GROUP BY mission_id,operation_key HAVING COUNT(*)>1)`);
const unknownApprovals = scalar(copy, "SELECT COUNT(*) AS count FROM approval_requests WHERE response_state='UNKNOWN'");
copy.close();
assert(integrity === "ok" && meta === "2", "upgraded snapshot failed integrity/schema checks");
assert(approvalTableSql.includes("item/permissions/requestApproval") && approvalTableSql.includes("'PERMISSIONS'"),
  "permission persistence constraints are absent");
assert(JSON.stringify(counts) === JSON.stringify(oracle.persistence?.upgradedCopy), "independent ledger counts disagree with oracle");
assert(duplicateOperations === 0 && unknownApprovals === 0, "upgraded snapshot contains duplicate or UNKNOWN authority state");

const report = {
  schemaVersion: 1,
  verdict: "PASS",
  independentImplementation: true,
  slice: "P4_PERMISSIONS_APPROVAL_PERSISTENCE_FIRST_SLICE",
  checked: {
    codexVersion: "0.146.1",
    method: "item/permissions/requestApproval",
    toolSchemaSha256: accept.permissionsTool.schemaSha256,
    decisions: ["APPROVED", "DECLINED"],
    operationStates: ["COMPLETED", "CANCELLED"],
    upgradedLedger: counts,
    sqliteIntegrity: integrity,
    approvalSchemaVersion: meta,
  },
  invariants: {
    exactTurnOnlyGrant: true,
    responseSentExactlyOnce: true,
    immutableEventCountPerRequest: 4,
    duplicateOperationCount: duplicateOperations,
    unknownDeliveryCount: unknownApprovals,
    formalLedgerDelta: 0,
    falseSuccess: 0,
  },
};
const output = `${JSON.stringify(report)}\n`;
if (reportPath) writeFileSync(reportPath, output, { encoding: "utf8", mode: 0o600 });
process.stdout.write(output);
process.stderr.write(`verifier_sha256=${sha256(output)}\n`);
