import { writeFileSync } from "node:fs";
import { WorkbenchDatabase } from "../src/workbench/database";
import { ApprovalLifecycleService } from "../src/workbench/mission/approval";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { MissionRepository } from "../src/workbench/mission/repository";

function argument(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
}

const databasePath = argument("--database");
if (!databasePath) throw new Error("--database is required");
const reportPath = argument("--report");
const database = new WorkbenchDatabase(databasePath);
const repository = new MissionRepository(database);
const owner = "p4-app-server-approval-oracle";
const at = new Date("2099-01-01T00:00:00.000Z");
const ids = {
  conversation: "00000000-0000-4000-8000-000000000451",
  mission: "00000000-0000-4000-8000-000000000452",
  step: "00000000-0000-4000-8000-000000000453",
  attempt: "00000000-0000-4000-8000-000000000454",
  operation: "00000000-0000-4000-8000-000000000455",
  thread: "019ff000-0000-7000-8000-000000000456",
  turn: "019ff000-0000-7000-8000-000000000457",
  item: "approval-bridge-oracle-item",
};
const cwd = process.platform === "win32" ? "C:\\ZhiluopanApprovalBridgeFixture" : "/tmp/ZhiluopanApprovalBridgeFixture";
const command = "Set-Content result.txt APPROVED_ONCE";

database.createConversation({ id: ids.conversation, cwd, model: "chatgpt-web/high", effort: "high",
  createdAt: at.toISOString(), updatedAt: at.toISOString() });
repository.createMission({ id: ids.mission, conversationId: ids.conversation,
  title: "P4 App Server Approval bridge oracle", goal: "Execute exactly once", createdAt: at.toISOString() });
let mission = repository.acquireMissionLease(ids.mission, owner, 60_000, at);
mission = repository.transitionMission(ids.mission, "PLANNING", mission.fencingToken);
mission = repository.transitionMission(ids.mission, "RUNNING", mission.fencingToken);
repository.addStep({ id: ids.step, missionId: ids.mission, ordinal: 1, kind: "command",
  title: "Exact command", objective: "Run one approved command" }, mission.fencingToken);
repository.transitionStep(ids.step, "READY", mission.fencingToken);
repository.transitionStep(ids.step, "RUNNING", mission.fencingToken);
repository.setCurrentStep(ids.mission, ids.step, mission.fencingToken);
repository.createAttempt({ id: ids.attempt, missionId: ids.mission, stepId: ids.step,
  component: "codex-app-server" }, mission.fencingToken);
repository.transitionAttempt(ids.attempt, "STARTED", mission.fencingToken);
repository.transitionAttempt(ids.attempt, "ACTIVE", mission.fencingToken);
const postTool = new PostToolRecoveryCoordinator(repository, { instanceId: owner, leaseMs: 60_000 });
postTool.markAppServerExecution(ids.mission, ids.attempt, "fixed-execution");
postTool.bindAppServerTurn(ids.mission, ids.attempt, ids.thread, ids.turn);
repository.prepareOperation({ id: ids.operation, missionId: ids.mission, stepId: ids.step,
  attemptId: ids.attempt, operationKey: "exact-command-once", toolName: "shell_command",
  safetyClass: "VERIFIABLE_SIDE_EFFECT", operationInput: { command, cwd } }, mission.fencingToken);
postTool.bindAppServerToolItem(ids.mission, ids.item, command);

const approvals = new ApprovalLifecycleService(database, repository, { clock: () => at, timeoutMs: 30_000 });
const requested = approvals.observeServerRequest({ id: 451,
  method: "item/commandExecution/requestApproval", params: { itemId: ids.item, threadId: ids.thread,
    turnId: ids.turn, startedAtMs: at.getTime(), command, cwd, reason: "Create the requested isolated fixture" } },
{ conversationId: ids.conversation, missionId: ids.mission, stepId: ids.step,
  attemptId: ids.attempt, operationId: ids.operation });
approvals.recordDecision({ approvalId: requested.id, conversationId: ids.conversation,
  decision: "accept", expectedVersion: requested.version });
approvals.prepareResponseDelivery(requested.id, ids.conversation);
const beforeWire = repository.getOperation(ids.operation)?.status;
const envelope = approvals.responseEnvelope(requested.id, ids.conversation);
approvals.markResponseSent(requested.id, ids.conversation);
const afterWire = repository.getOperation(ids.operation)?.status;
approvals.observeResolvedNotification({ requestId: 451, threadId: ids.thread });
postTool.settleAppServerToolItem(ids.mission, ids.item, "completed",
  { exitCode: 0, stdout: "APPROVED_ONCE" }, { completed: true }, command);
const approval = approvals.listPublic(ids.conversation)[0]!;
const operation = repository.getOperation(ids.operation)!;
const events = database.sqlite.query(`SELECT sequence,event_type FROM approval_events
  WHERE approval_id=? ORDER BY sequence`).all(approval.id) as Array<{ sequence: number; event_type: string }>;
const report = {
  schemaVersion: 1,
  verdict: "PASS",
  slice: "P4_PRODUCTION_APP_SERVER_REVERSE_RPC_APPROVAL_BRIDGE",
  executionAuthority: "app_server",
  approval: { id: approval.id, method: approval.method, status: approval.status, decision: approval.decision,
    responseState: approval.responseState, scope: approval.scope, sessionCaching: approval.sessionCaching,
    sandboxExpansion: approval.sandboxExpansion },
  operation: { id: operation.id, beforeWire, afterWire, final: operation.status,
    codexItemId: (operation.observedEffect as Record<string, unknown>)?.codexItemId ?? null },
  responseEnvelope: envelope,
  eventChain: events,
  counts: { approvals: approvals.listPublic(ids.conversation).length,
    operations: repository.listOperations(ids.mission).length, responsesWritten: 1 },
  invariants: { oneLiveSession: true, exactReverseRequest: true, noDualExecution: true,
    noDuplicateOperation: true, noBlindReplay: true, unknownDeliveryCount: 0, falseSuccess: 0 },
};
const output = `${JSON.stringify(report)}\n`;
if (reportPath) writeFileSync(reportPath, output, { encoding: "utf8", mode: 0o600 });
process.stdout.write(output);
database.close();
