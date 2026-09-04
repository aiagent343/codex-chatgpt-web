import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { WorkbenchDatabase } from "../src/workbench/database";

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

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function readJson(path: string): any {
  return JSON.parse(readFileSync(path, "utf8"));
}

function scalar(database: Database, sql: string): number {
  return Number((database.query(sql).get() as { count: number }).count);
}

function ledger(database: Database) {
  return {
    missions: scalar(database, "SELECT COUNT(*) AS count FROM missions"),
    dispatches: scalar(database, "SELECT COUNT(*) AS count FROM dispatch_attempts"),
    operations: scalar(database, "SELECT COUNT(*) AS count FROM mission_operations"),
    artifacts: scalar(database, "SELECT COUNT(*) AS count FROM artifacts"),
    approvals: scalar(database, "SELECT COUNT(*) AS count FROM approval_requests"),
    approvalEvents: scalar(database, "SELECT COUNT(*) AS count FROM approval_events"),
  };
}

function integrity(database: Database): string {
  return String((database.query("PRAGMA integrity_check").get() as Record<string, unknown>).integrity_check);
}

const acceptPath = required("--accept");
const declinePath = required("--decline");
const formalPath = required("--formal-database");
const fixture = required("--fixture");
const reportPath = argument("--report") ? resolve(argument("--report")!) : resolve(fixture, "oracle.json");
assert(!existsSync(fixture), "fixture identity already exists");
mkdirSync(fixture, { recursive: true });

const accept = readJson(acceptPath);
const decline = readJson(declinePath);
assert(accept.pass === true && decline.pass === true, "fixed Codex permission probes must pass");
assert(accept.codexVersion === "0.146.1" && decline.codexVersion === "0.146.1", "Codex version mismatch");
assert(accept.permissionsTool?.name === "request_permissions" && accept.permissionsTool?.freeform === false,
  "request_permissions schema is missing");
assert(accept.permissionsTool.schemaSha256 === "D5EDF2853DAC8B80A85033B481AE4829B3F5DEFFB736E1920D5950F54968C6E2",
  "request_permissions schema fingerprint drifted");
for (const [probe, decision, operationStatus] of [[accept, "APPROVED", "COMPLETED"], [decline, "DECLINED", "CANCELLED"]] as const) {
  assert(probe.responseRequests === 2, "fixed Codex probe response count mismatch");
  assert(probe.counts?.operations === 1 && probe.counts?.approvals === 1 && probe.counts?.approvalEvents === 4,
    "permission lineage cardinality mismatch");
  assert(probe.approvals?.[0]?.method === "item/permissions/requestApproval"
    && probe.approvals[0].kind === "PERMISSIONS" && probe.approvals[0].decision === decision
    && probe.approvals[0].status === "RESOLVED" && probe.approvals[0].responseState === "SENT",
  "permission approval lifecycle mismatch");
  assert(probe.approvals[0].sessionCaching === false && probe.approvals[0].sandboxExpansion === false,
    "permission grant widened beyond one turn");
  assert(probe.operations?.[0]?.status === operationStatus && probe.operations[0].toolName === "request_permissions",
    "permission Operation settlement mismatch");
  assert(probe.formalLedgerTouched === false && probe.falseSuccess === 0, "probe touched formal authority or reported false success");
}

const snapshotPath = resolve(fixture, "formal-workbench-upgrade-copy.sqlite");
const formal = new Database(formalPath, { readonly: true, strict: true });
const formalBefore = ledger(formal);
const formalIntegrityBefore = integrity(formal);
formal.exec(`VACUUM INTO ${sqlString(snapshotPath)}`);
const formalAfter = ledger(formal);
const formalIntegrityAfter = integrity(formal);
formal.close();
assert(JSON.stringify(formalBefore) === JSON.stringify(formalAfter), "formal ledger changed while taking the read-only snapshot");
assert(formalIntegrityBefore === "ok" && formalIntegrityAfter === "ok", "formal SQLite integrity failed");

const upgraded = new WorkbenchDatabase(snapshotPath);
upgraded.close();
const copy = new Database(snapshotPath, { readonly: true, strict: true });
const copyLedger = ledger(copy);
const copyIntegrity = integrity(copy);
const approvalTableSql = String((copy.query("SELECT sql FROM sqlite_master WHERE type='table' AND name='approval_requests'").get() as { sql: string }).sql);
const schemaVersion = String((copy.query("SELECT value FROM workbench_meta WHERE key='approval_schema_version'").get() as { value: string }).value);
copy.close();
assert(JSON.stringify(formalBefore) === JSON.stringify(copyLedger), "isolated schema upgrade changed ledger cardinality");
assert(copyIntegrity === "ok" && schemaVersion === "2", "isolated approval schema upgrade did not finish cleanly");
assert(approvalTableSql.includes("item/permissions/requestApproval") && approvalTableSql.includes("'PERMISSIONS'"),
  "isolated approval schema is missing the permissions method/kind contract");

const normalized = {
  schemaVersion: 1,
  verdict: "PASS",
  slice: "P4_PERMISSIONS_APPROVAL_PERSISTENCE_FIRST_SLICE",
  fixedCodex: {
    version: "0.146.1",
    requestMethod: "item/permissions/requestApproval",
    responseScope: "turn",
    toolSchemaSha256: accept.permissionsTool.schemaSha256,
    accept: { operation: "COMPLETED", approval: "APPROVED", responsesWritten: 1 },
    decline: { operation: "CANCELLED", approval: "DECLINED", responsesWritten: 1 },
  },
  persistence: {
    formalBefore,
    formalAfter,
    upgradedCopy: copyLedger,
    formalIntegrityBefore,
    formalIntegrityAfter,
    upgradedCopyIntegrity: copyIntegrity,
    approvalSchemaVersion: schemaVersion,
    permissionsMethodConstraintPresent: true,
  },
  invariants: {
    turnOnlyExactSubset: true,
    noSessionCache: true,
    noSandboxExpansion: true,
    noDuplicateOperation: true,
    noUnknownDelivery: true,
    formalLedgerDelta: 0,
    falseSuccess: 0,
  },
};
const output = `${JSON.stringify(normalized)}\n`;
mkdirSync(dirname(reportPath), { recursive: true });
writeFileSync(reportPath, output, { encoding: "utf8", mode: 0o600 });
process.stdout.write(output);
process.stderr.write(`oracle_sha256=${sha256(output)}\n`);
