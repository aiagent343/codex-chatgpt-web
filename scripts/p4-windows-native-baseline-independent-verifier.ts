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
function scalar(database: Database, sql: string): number {
  return Number((database.query(sql).get() as { count: number }).count);
}
function exactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(record).sort().join("\0") === [...keys].sort().join("\0");
}
function independentlyValidate(kind: string, output: string): boolean {
  let value: unknown;
  try { value = JSON.parse(output.trim()); } catch { return false; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  if (row.kind !== kind) return false;
  if (kind === "memory") {
    if (!exactKeys(row, ["kind", "totalBytes", "usedBytes", "availableBytes", "usagePercent"])) return false;
    const total = Number(row.totalBytes); const used = Number(row.usedBytes); const available = Number(row.availableBytes);
    const percent = Number(row.usagePercent);
    return Number.isSafeInteger(total) && total > 0 && Number.isSafeInteger(used) && used >= 0
      && Number.isSafeInteger(available) && available >= 0 && total === used + available
      && Number.isFinite(percent) && percent >= 0 && percent <= 100
      && Math.abs(percent - used * 100 / total) <= 0.02;
  }
  if (kind === "disk") return exactKeys(row, ["kind", "volumes"])
    && Array.isArray(row.volumes) && row.volumes.length > 0;
  if (kind === "process") return exactKeys(row, ["kind", "processes"])
    && Array.isArray(row.processes) && row.processes.length > 0 && row.processes.length <= 20;
  return kind === "network" && exactKeys(row, ["kind", "connections"])
    && Array.isArray(row.connections) && row.connections.length <= 50;
}

const probe = JSON.parse(readFileSync(required("--probe"), "utf8"));
const oracle = JSON.parse(readFileSync(required("--oracle"), "utf8"));
const database = new Database(required("--formal-database"), { readonly: true, strict: true });
const outputPath = required("--output");
assert(oracle.verdict === "PASS" && oracle.invariants?.falseSuccess === 0, "deterministic oracle did not pass");
assert(probe.shells.length === 2 && probe.shells.every((shell: any) => shell.queries.length === 4), "probe shell matrix mismatch");
for (const shell of probe.shells) for (const query of shell.queries) {
  assert(query.exitCode === 0 && query.timedOut === false && independentlyValidate(query.kind, query.output),
    `independent output validation failed for ${shell.id}/${query.kind}`);
}
for (const entry of probe.adaptations) {
  const serialized = JSON.stringify(entry.request.arguments);
  assert(!serialized.includes("free -h") && !serialized.includes("Remove-Item")
    && !serialized.includes("require_escalated") && !serialized.includes("999999"),
  "untrusted command or control survived adapter replacement");
}
const integrity = String((database.query("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check);
const ledger = {
  missions: scalar(database, "SELECT COUNT(*) AS count FROM missions"),
  dispatches: scalar(database, "SELECT COUNT(*) AS count FROM dispatch_attempts"),
  operations: scalar(database, "SELECT COUNT(*) AS count FROM mission_operations"),
  artifacts: scalar(database, "SELECT COUNT(*) AS count FROM artifacts"),
};
const duplicateOperations = scalar(database, `SELECT COUNT(*) AS count FROM (
  SELECT mission_id,operation_key FROM mission_operations GROUP BY mission_id,operation_key HAVING COUNT(*)>1)`);
const live = {
  activeAttempts: scalar(database, "SELECT COUNT(*) AS count FROM mission_attempts WHERE status IN ('CREATED','STARTED','ACTIVE')"),
  validMissionLeases: scalar(database, `SELECT COUNT(*) AS count FROM missions WHERE owner_instance_id IS NOT NULL
    AND lease_expires_at IS NOT NULL AND datetime(lease_expires_at)>datetime('now')`),
  validThreadLeases: scalar(database, `SELECT COUNT(*) AS count FROM mission_thread_leases WHERE owner_instance_id IS NOT NULL
    AND lease_expires_at IS NOT NULL AND datetime(lease_expires_at)>datetime('now')`),
  pendingOutbox: scalar(database, "SELECT COUNT(*) AS count FROM mission_journal_outbox WHERE flushed_at IS NULL"),
  currentUnknownOperations: scalar(database, `SELECT COUNT(*) AS count FROM mission_operations operation
    JOIN mission_attempts attempt ON attempt.id=operation.attempt_id
    WHERE operation.status='UNKNOWN' AND attempt.status IN ('CREATED','STARTED','ACTIVE')`),
  currentAmbiguousDispatches: scalar(database, "SELECT COUNT(*) AS count FROM dispatch_attempts WHERE state='AMBIGUOUS'"),
};
const success = database.query(`SELECT mission.status AS mission_status,operation.status AS operation_status,
  operation.tool_name,operation.safety_class,operation.input_json,operation.output_json
  FROM missions mission JOIN mission_operations operation ON operation.mission_id=mission.id
  WHERE mission.id='448fd51e-8e62-48a6-8f30-7c7e8e063e9b'`).all() as any[];
database.close();
assert(integrity === "ok" && JSON.stringify(ledger) === JSON.stringify(oracle.authority.formalLedger),
  "formal ledger/integrity disagrees with oracle");
assert(Object.values(live).every(value => value === 0), "current authority state is not quiescent");
assert(duplicateOperations === 0, "duplicate durable operation keys exist");
assert(success.length === 1 && success[0].mission_status === "COMPLETED" && success[0].operation_status === "COMPLETED"
  && success[0].tool_name === "shell_command" && success[0].safety_class === "READ_ONLY",
"formal memory journey is not one completed read-only operation");
const successfulOutput = JSON.parse(success[0].output_json);
assert(independentlyValidate("memory", String(successfulOutput.output)), "formal memory output failed independent validation");

const report = {
  schemaVersion: 1,
  verdict: "PASS",
  independentImplementation: true,
  packet: probe.packet,
  checked: {
    shellVersions: probe.shells.map((shell: any) => shell.version),
    queryKinds: ["memory", "disk", "process", "network"],
    adapterContracts: ["shell_command", "exec_command"],
    boundedWaitMs: 30_000,
    formalLedger: ledger,
    sqliteIntegrity: integrity,
    formalMemoryMission: "448fd51e-8e62-48a6-8f30-7c7e8e063e9b",
  },
  invariants: {
    untrustedInputRemoved: true,
    formalLedgerDelta: 0,
    duplicateOperationCount: duplicateOperations,
    currentAuthorityCounts: live,
    falseSuccess: 0,
  },
};
const output = `${JSON.stringify(report)}\n`;
writeFileSync(outputPath, output, { encoding: "utf8", mode: 0o600 });
process.stdout.write(output);
process.stderr.write(`verifier_sha256=${sha256(output)}\n`);
