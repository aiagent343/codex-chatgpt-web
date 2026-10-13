import { expect, test } from "bun:test";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { missionPublicState } from "../src/workbench/mission/control";
import { MISSION_UI_STATUSES } from "../src/workbench/mission/types";

// Actual in-memory SQLite projection/cancellation, no Browser, model or physical tool.
function fixture() {
  const database = new WorkbenchDatabase(":memory:");
  const conversation = database.createConversation({ cwd: process.cwd(), model: "chatgpt-web/high", effort: "high" });
  const repository = new MissionRepository(database);
  const runtime = new PostToolRecoveryCoordinator(repository, { instanceId: "cancelled-display" });
  const context = runtime.createTurnMission({ conversationId: conversation.id, title: "Display fixture",
    goal: "Display fixture", cwd: process.cwd(), threadId: "display-thread" });
  return { database, conversation, repository, runtime, context };
}

for (const verifying of [false, true]) test(`cancelled ${verifying ? "verifier" : "work"} projects a stable non-failure without mutating evidence`, () => {
  const f = fixture();
  try {
    if (verifying) f.runtime.beginVerification(f.context.mission.id, "fixture candidate");
    f.runtime.cancelConversationMissions(f.conversation.id);
    const mission = f.repository.getMission(f.context.mission.id)!;
    const before = JSON.stringify({ mission, attempts: f.repository.listAttempts(mission.id),
      operations: f.repository.listOperations(mission.id), checkpoints: f.repository.listCheckpoints(mission.id) });
    const state = missionPublicState(f.repository, mission);
    expect(MISSION_UI_STATUSES as readonly string[]).toContain("CANCELLED");
    expect(state).toMatchObject({ status: "CANCELLED", durableStatus: "CANCELLED", activity: "STABLE",
      currentAction: "任务已取消", failureReasonCode: null, failureSummary: null, waitingReason: null });
    expect(state.timeline.at(-1)?.status).toBe("CANCELLED");
    expect(state.timeline.some(item => item.status === "FAILED")).toBe(false);
    expect(JSON.stringify({ mission: f.repository.getMission(mission.id), attempts: f.repository.listAttempts(mission.id),
      operations: f.repository.listOperations(mission.id), checkpoints: f.repository.listCheckpoints(mission.id) })).toBe(before);
  } finally { f.database.close(); }
});

test("a stop with UNKNOWN effects still projects WAITING_USER and preserves the operation", () => {
  const f = fixture();
  try {
    const c = f.context;
    const op = f.repository.prepareOperation({ missionId: c.mission.id, stepId: c.step.id, attemptId: c.attempt.id,
      operationKey: "uncertain-display", toolName: "fixture", safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT",
      operationInput: { synthetic: true } }, c.mission.fencingToken);
    f.repository.transitionOperation(op.id, "DISPATCHING", c.mission.fencingToken);
    f.repository.transitionOperation(op.id, "UNKNOWN", c.mission.fencingToken);
    const before = f.repository.getOperation(op.id);
    f.runtime.cancelConversationMissions(f.conversation.id);
    const state = missionPublicState(f.repository, f.repository.getMission(c.mission.id)!);
    expect(state.status).toBe("WAITING_USER");
    expect(state.waitingReason).toBeTruthy();
    expect(state.latestOperation?.status).toBe("UNKNOWN");
    expect(f.repository.getOperation(op.id)).toEqual(before);
  } finally { f.database.close(); }
});

test("real terminal failure still projects FAILED with its reason", () => {
  const f = fixture();
  try {
    f.repository.transitionMission(f.context.mission.id, "FAILED_TERMINAL", f.context.mission.fencingToken);
    const state = missionPublicState(f.repository, f.repository.getMission(f.context.mission.id)!);
    expect(state.status).toBe("FAILED");
    expect(state.failureReasonCode).toBe("mission_failed");
  } finally { f.database.close(); }
});
