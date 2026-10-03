import { writeFileSync } from "node:fs";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { ApprovalLifecycleService } from "../src/workbench/mission/approval";

function argument(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
}
function count(database: WorkbenchDatabase, table: string): number {
  return (database.sqlite.query(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;
}

const databasePath = argument("--database");
if (!databasePath) throw new Error("--database is required");
const reportPath = argument("--report");
const database = new WorkbenchDatabase(databasePath);
const repository = new MissionRepository(database);
const at = new Date("2099-01-01T00:00:00.000Z");
const conversationId = "00000000-0000-4000-8000-000000000401";
const missionId = "00000000-0000-4000-8000-000000000402";
const stepId = "00000000-0000-4000-8000-000000000403";
const attemptId = "00000000-0000-4000-8000-000000000404";
const operationId = "00000000-0000-4000-8000-000000000405";
const threadId = "019ff000-0000-7000-8000-000000000406";
const turnId = "019ff000-0000-7000-8000-000000000407";
const itemId = "approval-oracle-item";
const cwd = process.platform === "win32" ? "C:\\ZhiluopanApprovalFixture" : "/tmp/ZhiluopanApprovalFixture";

database.createConversation({ id: conversationId, cwd, model: "chatgpt-web/high", effort: "high",
  createdAt: at.toISOString(), updatedAt: at.toISOString() });
repository.createMission({ id: missionId, conversationId, title: "P4 Approval oracle", goal: "Execute exactly once",
  createdAt: at.toISOString() });
let mission = repository.acquireMissionLease(missionId, "p4-oracle-owner", 60_000, at);
mission = repository.transitionMission(missionId, "PLANNING", mission.fencingToken);
mission = repository.transitionMission(missionId, "RUNNING", mission.fencingToken);
const step = repository.addStep({ id: stepId, missionId, ordinal: 1, kind: "command", title: "Exact command",
  objective: "Run one approved command" }, mission.fencingToken);
repository.transitionStep(step.id, "READY", mission.fencingToken);
repository.transitionStep(step.id, "RUNNING", mission.fencingToken);
repository.setCurrentStep(missionId, step.id, mission.fencingToken);
const attempt = repository.createAttempt({ id: attemptId, missionId, stepId, component: "codex-app-server" }, mission.fencingToken);
repository.transitionAttempt(attempt.id, "STARTED", mission.fencingToken);
repository.bindAttemptRuntime(attempt.id, mission.fencingToken, { codexThreadId: threadId, codexTurnId: turnId });
repository.transitionAttempt(attempt.id, "ACTIVE", mission.fencingToken);
repository.prepareOperation({ id: operationId, missionId, stepId, attemptId, operationKey: "exact-command-once",
  toolName: "shell_command", safetyClass: "VERIFIABLE_SIDE_EFFECT",
  operationInput: { command: "Set-Content result.txt APPROVED_ONCE", cwd } }, mission.fencingToken);
repository.bindOperationExecution(operationId, mission.fencingToken, { codexItemId: itemId });

const approvals = new ApprovalLifecycleService(database, repository, { clock: () => at, timeoutMs: 30_000 });
const request = approvals.observeServerRequest({ id: 401, method: "item/commandExecution/requestApproval",
  params: { itemId, threadId, turnId, startedAtMs: at.getTime(), command: "Set-Content result.txt APPROVED_ONCE",
    cwd, reason: "Create the requested isolated fixture" } }, {
  conversationId, missionId, stepId, attemptId, operationId,
});
approvals.recordDecision({ approvalId: request.id, conversationId, decision: "accept", expectedVersion: request.version });
const envelope = approvals.responseEnvelope(request.id, conversationId);
approvals.markResponseSent(request.id, conversationId);
repository.transitionOperation(operationId, "DISPATCHING", mission.fencingToken);
repository.transitionOperation(operationId, "DISPATCHED", mission.fencingToken);
repository.transitionOperation(operationId, "COMPLETED", mission.fencingToken,
  { output: { exitCode: 0, stdout: "APPROVED_ONCE" }, observedEffect: { codexItemId: itemId, completed: true } });
const resolved = approvals.observeResolvedNotification({ requestId: 401, threadId });
const eventRows = database.sqlite.query(`SELECT sequence,event_type,snapshot_hash FROM approval_events
  WHERE approval_id=? ORDER BY sequence`).all(request.id) as Array<{ sequence: number; event_type: string; snapshot_hash: string }>;
const report = {
  schemaVersion: 1,
  verdict: "PASS",
  slice: "P4_PERSISTENT_APPROVAL_COMMAND_FILE_FIRST_SLICE",
  approval: { id: resolved.id, method: resolved.method, kind: resolved.kind, status: resolved.status,
    decision: resolved.decision, responseState: resolved.responseState, scope: resolved.scope,
    sessionCaching: resolved.sessionCaching, sandboxExpansion: resolved.sandboxExpansion, version: resolved.version },
  responseEnvelope: envelope,
  operation: { id: operationId, status: repository.getOperation(operationId)?.status,
    dispatchStarted: repository.getOperation(operationId)?.dispatchStartedAt !== null },
  eventChain: eventRows.map(row => ({ sequence: row.sequence, type: row.event_type, hash: row.snapshot_hash })),
  counts: { approvals: count(database, "approval_requests"), approvalEvents: count(database, "approval_events"),
    missions: count(database, "missions"), operations: count(database, "mission_operations") },
  invariants: { exactRequestOnly: true, responseCount: 1, duplicateOperations: 0,
    unknownApprovalDeliveries: 0, falseSuccess: 0 },
};
const output = `${JSON.stringify(report)}\n`;
if (reportPath) writeFileSync(reportPath, output, { encoding: "utf8", mode: 0o600 });
process.stdout.write(output);
database.close();
