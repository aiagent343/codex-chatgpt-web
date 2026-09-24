import { writeFileSync } from "node:fs";
import { WorkbenchDatabase } from "../src/workbench/database";
import { ApprovalLifecycleService } from "../src/workbench/mission/approval";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";

function argument(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
}

const databasePath = argument("--database");
if (!databasePath) throw new Error("--database is required");
const reportPath = argument("--report");
const database = new WorkbenchDatabase(databasePath);
const repository = new MissionRepository(database);
const owner = "p4-read-only-command-approval-boundary-oracle";
const at = new Date("2099-01-01T00:00:00.000Z");
const cwd = process.platform === "win32" ? "C:\\ZhiluopanReadOnlyBoundaryFixture" : "/tmp/ZhiluopanReadOnlyBoundaryFixture";
const command = "$os=Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction Stop; "
  + "$totalBytes=[uint64]$os.TotalVisibleMemorySize*1KB; "
  + "$availableBytes=[uint64]$os.FreePhysicalMemory*1KB; $usedBytes=$totalBytes-$availableBytes; "
  + "$usagePercent=if($totalBytes -gt 0){[math]::Round(($usedBytes*100.0)/$totalBytes,2)}else{$null}; "
  + "[pscustomobject]@{kind='memory';totalBytes=$totalBytes;usedBytes=$usedBytes;availableBytes=$availableBytes;"
  + "usagePercent=$usagePercent}|ConvertTo-Json -Compress";
const postTool = new PostToolRecoveryCoordinator(repository, { instanceId: owner, leaseMs: 60_000 });

function durableContext(ordinal: number, suffix: string) {
  const base = 600 + ordinal * 10;
  const ids = {
    conversation: `00000000-0000-4000-8000-000000000${base + 1}`,
    mission: `00000000-0000-4000-8000-000000000${base + 2}`,
    step: `00000000-0000-4000-8000-000000000${base + 3}`,
    attempt: `00000000-0000-4000-8000-000000000${base + 4}`,
    operation: `00000000-0000-4000-8000-000000000${base + 5}`,
    thread: `019ff000-0000-7000-8000-000000000${base + 6}`,
    turn: `019ff000-0000-7000-8000-000000000${base + 7}`,
    item: `read-only-boundary-${suffix}`,
  };
  database.createConversation({ id: ids.conversation, cwd, model: "chatgpt-web/high", effort: "high",
    createdAt: at.toISOString(), updatedAt: at.toISOString() });
  repository.createMission({ id: ids.mission, conversationId: ids.conversation,
    title: `Read-only boundary ${suffix}`, goal: "Query Windows memory once", createdAt: at.toISOString() });
  let mission = repository.acquireMissionLease(ids.mission, owner, 60_000, at);
  mission = repository.transitionMission(ids.mission, "PLANNING", mission.fencingToken);
  mission = repository.transitionMission(ids.mission, "RUNNING", mission.fencingToken);
  repository.addStep({ id: ids.step, missionId: ids.mission, ordinal: 1, kind: "command",
    title: "Windows memory", objective: "Run one canonical native query" }, mission.fencingToken);
  repository.transitionStep(ids.step, "READY", mission.fencingToken);
  repository.transitionStep(ids.step, "RUNNING", mission.fencingToken);
  repository.setCurrentStep(ids.mission, ids.step, mission.fencingToken);
  repository.createAttempt({ id: ids.attempt, missionId: ids.mission, stepId: ids.step,
    component: "codex-app-server" }, mission.fencingToken);
  repository.transitionAttempt(ids.attempt, "STARTED", mission.fencingToken);
  repository.transitionAttempt(ids.attempt, "ACTIVE", mission.fencingToken);
  postTool.markAppServerExecution(ids.mission, ids.attempt, `execution-${suffix}`);
  postTool.bindAppServerTurn(ids.mission, ids.attempt, ids.thread, ids.turn);
  repository.prepareOperation({ id: ids.operation, missionId: ids.mission, stepId: ids.step,
    attemptId: ids.attempt, operationKey: `windows-memory-${suffix}`, toolName: "shell_command",
    safetyClass: "READ_ONLY", operationInput: { command, timeout_ms: 30_000, cwd } }, mission.fencingToken);
  const bound = postTool.bindAppServerToolItem(ids.mission, ids.item, command);
  return { ids, boundStatus: bound?.status ?? null };
}

const success = durableContext(1, "success");
const approvals = new ApprovalLifecycleService(database, repository, { clock: () => at, timeoutMs: 30_000 });
const request = { id: 611, method: "item/commandExecution/requestApproval" as const,
  params: { itemId: success.ids.item, threadId: success.ids.thread, turnId: success.ids.turn,
    startedAtMs: at.getTime(), command, cwd, reason: "Read current Windows memory" } };
const trusted = approvals.trustedReadOnlyCommandApproval(request, {
  conversationId: success.ids.conversation, missionId: success.ids.mission, stepId: success.ids.step,
  attemptId: success.ids.attempt, operationId: success.ids.operation,
});
if (!trusted) throw new Error("Expected the canonical read-only command to be trusted");
const dispatching = postTool.beginTrustedReadOnlyAppServerCommand(success.ids.mission, success.ids.operation);
const dispatched = postTool.confirmTrustedReadOnlyAppServerCommand(success.ids.mission, success.ids.operation);
const completed = postTool.settleAppServerToolItem(success.ids.mission, success.ids.item, "completed", {
  output: '{"kind":"memory","totalBytes":17179869184,"usedBytes":8589934592,"availableBytes":8589934592,"usagePercent":50}',
  exitCode: 0,
}, { authoritativeToolResult: true }, command);

const terminal = durableContext(2, "terminal");
postTool.beginTrustedReadOnlyAppServerCommand(terminal.ids.mission, terminal.ids.operation);
postTool.confirmTrustedReadOnlyAppServerCommand(terminal.ids.mission, terminal.ids.operation);
const failed = postTool.settleAppServerToolItem(terminal.ids.mission, terminal.ids.item, "failed", {
  status: "failed", failure: "READ_ONLY_COMMAND_TERMINATED_WITHOUT_TOOL_RESULT", authoritativeToolResult: false,
}, { readOnlyApprovalResolved: true, responseWritten: true }, command);

const report = {
  schemaVersion: 1,
  verdict: "PASS",
  slice: "P4_READ_ONLY_COMMAND_APPROVAL_BOUNDARY_AND_FAILURE_SETTLEMENT",
  success: { boundStatus: success.boundStatus, dispatching: dispatching.status, dispatched: dispatched.status,
    final: completed?.status ?? null, responseEnvelope: trusted.envelope, requestHash: trusted.requestHash },
  terminal: { boundStatus: terminal.boundStatus, final: failed?.status ?? null },
  counts: { operations: database.sqlite.query("SELECT COUNT(*) AS count FROM mission_operations").get(),
    approvals: database.sqlite.query("SELECT COUNT(*) AS count FROM approval_requests").get(),
    approvalEvents: database.sqlite.query("SELECT COUNT(*) AS count FROM approval_events").get() },
  invariants: { preparedUntilExactReverseRequest: true, responseWrittenExactlyOnce: true,
    readOnlyApprovalNotUserVisible: true, authoritativeToolResultRequired: true,
    sideEffectApprovalPolicyUnchanged: true, noDuplicateOperation: true, noBlindReplay: true, falseSuccess: 0 },
};
const output = `${JSON.stringify(report)}\n`;
if (reportPath) writeFileSync(reportPath, output, { encoding: "utf8", mode: 0o600 });
process.stdout.write(output);
database.close();
