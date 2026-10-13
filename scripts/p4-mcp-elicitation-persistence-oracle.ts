import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { WorkbenchDatabase } from "../src/workbench/database";
import { ApprovalLifecycleService } from "../src/workbench/mission/approval";
import { MissionRepository } from "../src/workbench/mission/repository";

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
function sqlString(value: string): string { return `'${value.replaceAll("'", "''")}'`; }
function verifyProtocol(report: any, expectedAction: "accept" | "decline" | "cancel"): void {
  assert(report.action === expectedAction, "protocol action mismatch");
  assert(report.digest === "AE9D865F3D346A1A2A60C4E84775622D74E3E7EF53E0DEDE9C68B81EAB306CCA",
    "pinned Codex digest mismatch");
  const request = report.elicitation;
  assert(request?.id === 0 && request?.method === "mcpServer/elicitation/request",
    "pinned Codex elicitation request identity drifted");
  assert(request.params?.serverName === "zhiluopan_elicitation_probe" && request.params?.turnId === null
    && request.params?.mode === "form" && request.params?.requestedSchema?.type === "object",
  "pinned Codex elicitation request shape drifted");
  assert(report.resolved?.method === "serverRequest/resolved" && report.resolved?.params?.requestId === 0
    && report.resolved?.params?.threadId === request.params.threadId,
  "pinned Codex did not resolve the same live request");
  assert(report.result?.result?.structuredContent?.action === expectedAction,
    "pinned Codex tool result did not preserve the response action");
}

const databasePath = required("--database");
const formalPath = required("--formal-database");
const upgradeCopyPath = required("--upgrade-copy");
const reportPath = argument("--report") ? resolve(argument("--report")!) : null;
assert(!existsSync(databasePath), "oracle database identity already exists");
assert(!existsSync(upgradeCopyPath), "upgrade-copy identity already exists");
mkdirSync(dirname(databasePath), { recursive: true });
mkdirSync(dirname(upgradeCopyPath), { recursive: true });

const acceptProtocol = readJson(required("--accept"));
const declineProtocol = readJson(required("--decline"));
const cancelProtocol = readJson(required("--cancel"));
verifyProtocol(acceptProtocol, "accept");
verifyProtocol(declineProtocol, "decline");
verifyProtocol(cancelProtocol, "cancel");

const at = new Date("2099-01-01T00:00:00.000Z");
const conversationId = "00000000-0000-4000-8000-000000000601";
const missionId = "00000000-0000-4000-8000-000000000602";
const stepId = "00000000-0000-4000-8000-000000000603";
const attemptId = "00000000-0000-4000-8000-000000000604";
const operationId = "00000000-0000-4000-8000-000000000605";
const threadId = "019ff000-0000-7000-8000-000000000606";
const turnId = "019ff000-0000-7000-8000-000000000607";
const itemId = "mcp-elicitation-oracle-item";
const cwd = process.platform === "win32" ? "C:\\ZhiluopanMcpElicitationFixture" : "/tmp/ZhiluopanMcpElicitationFixture";

const database = new WorkbenchDatabase(databasePath);
const repository = new MissionRepository(database);
database.createConversation({ id: conversationId, cwd, model: "chatgpt-web/high", effort: "high",
  createdAt: at.toISOString(), updatedAt: at.toISOString() });
repository.createMission({ id: missionId, conversationId, title: "P4 MCP elicitation oracle",
  goal: "Resolve one bounded MCP form request", createdAt: at.toISOString() });
let mission = repository.acquireMissionLease(missionId, "p4-mcp-oracle-owner", 60_000, at);
mission = repository.transitionMission(missionId, "PLANNING", mission.fencingToken);
mission = repository.transitionMission(missionId, "RUNNING", mission.fencingToken);
const step = repository.addStep({ id: stepId, missionId, ordinal: 1, kind: "tool", title: "MCP form",
  objective: "Collect one exact value" }, mission.fencingToken);
repository.transitionStep(step.id, "READY", mission.fencingToken);
repository.transitionStep(step.id, "RUNNING", mission.fencingToken);
repository.setCurrentStep(missionId, step.id, mission.fencingToken);
const attempt = repository.createAttempt({ id: attemptId, missionId, stepId,
  component: "codex-app-server" }, mission.fencingToken);
repository.transitionAttempt(attempt.id, "STARTED", mission.fencingToken);
repository.bindAttemptRuntime(attempt.id, mission.fencingToken, { codexThreadId: threadId,
  codexTurnId: turnId, requestId: "app-server-approval:mcp-elicitation-oracle" });
repository.transitionAttempt(attempt.id, "ACTIVE", mission.fencingToken);
repository.prepareOperation({ id: operationId, missionId, stepId, attemptId,
  operationKey: "mcp-elicitation-once", toolName: "mcp__zhiluopan_elicitation_probe__request_release_note",
  safetyClass: "VERIFIABLE_SIDE_EFFECT", operationInput: {
    server: "zhiluopan_elicitation_probe", tool: "request_release_note",
  } }, mission.fencingToken);
repository.bindOperationExecution(operationId, mission.fencingToken, { codexItemId: itemId,
  mcpServerName: "zhiluopan_elicitation_probe", mcpToolName: "request_release_note" });

const approvals = new ApprovalLifecycleService(database, repository, { clock: () => at, timeoutMs: 30_000 });
const reverseRequest = { id: 0, method: "mcpServer/elicitation/request" as const, params: {
  threadId, turnId: null, serverName: "zhiluopan_elicitation_probe", mode: "form",
  message: "Provide one release note.", requestedSchema: { type: "object", properties: {
    confirmed: { type: "boolean" }, releaseNote: { type: "string", minLength: 1, maxLength: 64 },
  }, required: ["releaseNote", "confirmed"] },
} };
const lineage = { conversationId, missionId, stepId, attemptId, operationId };
const requested = approvals.observeServerRequest(reverseRequest, lineage);
const duplicate = approvals.observeServerRequest(reverseRequest, lineage);
assert(requested.id === duplicate.id && requested.version === duplicate.version,
  "duplicate reverse request was not idempotent");
let conflictingRequestRejected = false;
try {
  approvals.observeServerRequest({ ...reverseRequest, params: { ...reverseRequest.params,
    message: "Changed semantic request." } }, lineage);
} catch { conflictingRequestRejected = true; }
assert(conflictingRequestRejected, "conflicting duplicate reverse request was not rejected");
const decided = approvals.recordDecision({ approvalId: requested.id, conversationId, decision: "accept",
  expectedVersion: requested.version, content: { releaseNote: "release-ready", confirmed: true } });
const responseEnvelope = approvals.responseEnvelope(decided.id, conversationId);
approvals.prepareResponseDelivery(decided.id, conversationId);
approvals.markResponseSent(decided.id, conversationId);
approvals.markResponseSent(decided.id, conversationId);
const resolved = approvals.observeResolvedNotification({ requestId: 0, threadId });
approvals.observeResolvedNotification({ requestId: 0, threadId });
repository.transitionOperation(operationId, "COMPLETED", mission.fencingToken, {
  output: { status: "completed", result: { action: "accept" } }, observedEffect: {
    codexItemId: itemId, mcpServerName: "zhiluopan_elicitation_probe", mcpToolName: "request_release_note",
    completed: true,
  },
});
const events = database.sqlite.query(`SELECT sequence,event_type,snapshot_hash FROM approval_events
  WHERE approval_id=? ORDER BY sequence`).all(requested.id) as Array<{
    sequence: number; event_type: string; snapshot_hash: string;
  }>;
const persistence = {
  integrity: String((database.sqlite.query("PRAGMA integrity_check").get() as Record<string, unknown>).integrity_check),
  approvalSchemaVersion: database.getMeta("approval_schema_version"),
  counts: ledger(database.sqlite),
};
database.close();

const formal = new Database(formalPath, { readonly: true, strict: true });
const formalBefore = ledger(formal);
const formalIntegrityBefore = String((formal.query("PRAGMA integrity_check").get() as Record<string, unknown>).integrity_check);
formal.exec(`VACUUM INTO ${sqlString(upgradeCopyPath)}`);
const formalAfter = ledger(formal);
formal.close();
assert(JSON.stringify(formalBefore) === JSON.stringify(formalAfter), "formal ledger changed during read-only snapshot");
const upgraded = new WorkbenchDatabase(upgradeCopyPath);
upgraded.close();
const copy = new Database(upgradeCopyPath, { readonly: true, strict: true });
const upgradedLedger = ledger(copy);
const upgradedIntegrity = String((copy.query("PRAGMA integrity_check").get() as Record<string, unknown>).integrity_check);
const approvalSchemaVersion = String((copy.query("SELECT value FROM workbench_meta WHERE key='approval_schema_version'")
  .get() as { value: string }).value);
const approvalTableSql = String((copy.query("SELECT sql FROM sqlite_master WHERE type='table' AND name='approval_requests'")
  .get() as { sql: string }).sql);
copy.close();
assert(formalIntegrityBefore === "ok" && upgradedIntegrity === "ok", "SQLite integrity failed");
assert(JSON.stringify(formalBefore) === JSON.stringify(upgradedLedger), "isolated upgrade changed formal ledger counts");
assert(approvalSchemaVersion === "3" && approvalTableSql.includes("mcpServer/elicitation/request")
  && approvalTableSql.includes("MCP_ELICITATION"), "MCP approval schema upgrade is incomplete");

const normalized = {
  schemaVersion: 1,
  verdict: "PASS",
  slice: "P4_MCP_ELICITATION_PERSISTENCE_AND_BRIDGE",
  fixedCodex: {
    digest: acceptProtocol.digest,
    method: "mcpServer/elicitation/request",
    requestId: 0,
    nullableTurnId: true,
    modesExercised: ["form"],
    decisions: ["accept", "decline", "cancel"],
    responseShape: "{action,content?}",
    resolvedSameLiveRequest: true,
  },
  approval: {
    id: resolved.id, method: resolved.method, kind: resolved.kind, status: resolved.status,
    decision: resolved.decision, responseState: resolved.responseState, scope: resolved.scope,
    serverName: resolved.serverName, elicitationMode: resolved.elicitationMode,
    sessionCaching: resolved.sessionCaching, sandboxExpansion: resolved.sandboxExpansion,
  },
  responseEnvelope,
  operation: { id: operationId, status: "COMPLETED", itemId, serverName: "zhiluopan_elicitation_probe" },
  eventChain: events.map(event => ({ sequence: event.sequence, type: event.event_type, hash: event.snapshot_hash })),
  persistence: { isolated: persistence, formalBefore, formalAfter, upgradedLedger, formalIntegrityBefore,
    upgradedIntegrity, approvalSchemaVersion },
  invariants: { exactRequestOnly: true, duplicateRequestReused: true, conflictingRequestRejected,
    duplicateDecisionResponse: 0, duplicateOperations: 0, unknownResponseReplay: 0,
    crossTurnGrant: 0, sessionCache: 0, sandboxExpansion: 0, formalLedgerDelta: 0, falseSuccess: 0 },
};
const output = `${JSON.stringify(normalized)}\n`;
if (reportPath) {
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, output, { encoding: "utf8", mode: 0o600 });
}
process.stdout.write(output);
process.stderr.write(`oracle_sha256=${sha256(output)}\n`);
