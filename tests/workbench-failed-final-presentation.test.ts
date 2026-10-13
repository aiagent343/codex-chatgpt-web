import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager } from "../src/workbench/manager";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { MissionCompletionCoordinator, type CompletionGateOutcome } from "../src/workbench/mission/completion";
import type { CodexRunner, ConversationRecord } from "../src/workbench/types";

// Offline, in-memory fixtures only: no real command, Provider, browser or live database.
const firstText = "早先候选：版本信息未取得。";
const lastText = "退出码：1。查询失败，版本信息未取得。副作用尚未核实；不重试。";
function fixture() {
  const db = new WorkbenchDatabase(":memory:");
  const repository = new MissionRepository(db);
  const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "failure-final-fixture" });
  const conversation = db.createConversation({ cwd: process.cwd(), model: "chatgpt-web/high", effort: "high" });
  const context = recovery.createTurnMission({ conversationId: conversation.id, cwd: conversation.cwd,
    title: "failure final", goal: "Report the recorded failure without retrying or claiming success.",
    threadId: "fixture-thread" });
  const operation = repository.prepareOperation({ missionId: context.mission.id, stepId: context.step.id,
    attemptId: context.attempt.id, operationKey: "one-failed-operation", toolName: "shell_command",
    safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT", operationInput: { command: "fixture-only-never-executed" } },
    context.mission.fencingToken);
  repository.transitionOperation(operation.id, "DISPATCHING", context.mission.fencingToken);
  repository.transitionOperation(operation.id, "DISPATCHED", context.mission.fencingToken);
  repository.transitionOperation(operation.id, "FAILED", context.mission.fencingToken,
    { output: { status: "failed", exitCode: 1, output: "fixture error" } });
  const completion = new MissionCompletionCoordinator(recovery);
  expect(completion.begin(context.mission.id, firstText, conversation.cwd).action).toBe("REPAIR");
  const terminal = completion.begin(context.mission.id, lastText, conversation.cwd);
  if (terminal.action !== "TERMINAL") throw Error("Expected real completion coordinator terminal");
  let runs = 0;
  const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn() {
    runs++; throw Error("Presentation must not dispatch any model or tool");
  } };
  const manager = new ConversationManager(db, runner,
    { write() {} } as unknown as WorkbenchLogger, undefined, recovery);
  const deliver = (outcome: CompletionGateOutcome = terminal, target: ConversationRecord = conversation) =>
    (manager as unknown as { handleCompletionOutcome(c: ConversationRecord, r: string,
      a: AbortController, o: CompletionGateOutcome): Promise<boolean> })
      .handleCompletionOutcome(target, "fixture-run", new AbortController(), outcome);
  return { db, repository, context, conversation, terminal, operation, manager, deliver, runs: () => runs };
}
test("terminal failure exposes only the bound latest candidate as explicitly unverified status, never success", async () => {
  const f = fixture();
  try {
    const operations = f.repository.listOperations(f.context.mission.id);
    const checkpoints = f.repository.listCheckpoints(f.context.mission.id);
    const verification = f.repository.latestVerificationResult(f.context.mission.id);
    expect(await f.deliver()).toBe(false);
    const messages = f.db.listMessages(f.conversation.id);
    const report = messages.find(m => m.metadata.code === "mission_verification_terminal")!;
    expect(report.content).toContain(lastText);
    expect(report.content).not.toContain(firstText);
    expect(report.content).toContain("模型最后说明（未通过验收，不是成功交付）");
    expect(report.content).toContain("任务仍为失败");
    expect(report.metadata).toMatchObject({ missionId: f.context.mission.id,
      candidateFinalIncluded: true, candidateFinalVerified: false, missionCompleted: false,
      candidateFinalHash: createHash("sha256").update(lastText).digest("hex") });
    expect(report.eventType).toBe("SYSTEM_STATUS");
    expect(messages.filter(m => m.eventType === "ASSISTANT")).toHaveLength(0);
    expect(f.db.getConversation(f.conversation.id)).toMatchObject({ status: "error", lastResponse: null });
    expect(f.repository.getMission(f.context.mission.id)?.status).toBe("FAILED_TERMINAL");
    expect(f.repository.listOperations(f.context.mission.id)).toEqual(operations);
    expect(f.repository.listCheckpoints(f.context.mission.id)).toEqual(checkpoints);
    expect(f.repository.latestVerificationResult(f.context.mission.id)).toEqual(verification);
    expect(f.runs()).toBe(0);
  } finally { f.db.close(); }
});
test("redelivery of the same terminal receipt cannot append a duplicate failure report", async () => {
  const f = fixture();
  try {
    await f.deliver(); await f.deliver();
    expect(f.db.listMessages(f.conversation.id).filter(m => m.metadata.code === "mission_verification_terminal"))
      .toHaveLength(1);
    expect(f.runs()).toBe(0);
  } finally { f.db.close(); }
});
for (const defect of ["candidate_hash", "candidate_bytes", "verification_hash", "verification_id",
  "missing_candidate", "wrong_conversation", "nonterminal_mission", "passed_verification"] as const) {
  test("does not present a candidate with invalid durable binding: " + defect, async () => {
    const f = fixture();
    try {
      const candidateCheckpoint = f.repository.listCheckpoints(f.context.mission.id)
        .filter(c => (c.state as Record<string, unknown>)?.missionEvent === "MODEL_FINAL_CANDIDATE").at(-1)!;
      // Corrupt only an isolated in-memory fixture to exercise fail-closed projection.
      if (defect === "candidate_hash" || defect === "candidate_bytes" || defect === "missing_candidate") {
        for (const c of f.repository.listCheckpoints(f.context.mission.id)
          .filter(c => (c.state as Record<string, unknown>)?.missionEvent === "MODEL_FINAL_CANDIDATE")) {
          const state = { ...(c.state as Record<string, unknown>) };
          if (defect === "missing_candidate") state.missionEvent = "FIXTURE_REMOVED";
          else if (c.id === candidateCheckpoint.id) state[defect === "candidate_hash" ? "hash" : "text"] = "tampered";
          f.db.sqlite.query("UPDATE mission_checkpoints SET state_json=? WHERE id=?").run(JSON.stringify(state), c.id);
        }
      }
      const outcome = { ...f.terminal, result: { ...f.terminal.result } };
      if (defect === "verification_hash") outcome.result.candidateFinalHash = "wrong-hash";
      if (defect === "verification_id") outcome.result.verificationId = "wrong-id";
      if (defect === "nonterminal_mission") f.db.sqlite.query("UPDATE missions SET status='VERIFYING' WHERE id=?").run(f.context.mission.id);
      if (defect === "passed_verification") outcome.result.status = "PASS";
      const target = defect === "wrong_conversation" ? f.db.createConversation({
        cwd: process.cwd(), model: "chatgpt-web/high", effort: "high" }) : f.conversation;
      await f.deliver(outcome, target);
      const report = f.db.listMessages(target.id).find(m => m.metadata.code === "mission_verification_terminal")!;
      expect(report.content).not.toContain(lastText);
      expect(report.metadata.candidateFinalIncluded).toBe(false);
      expect(f.db.listMessages(target.id).filter(m => m.eventType === "ASSISTANT")).toHaveLength(0);
      expect(f.runs()).toBe(0);
    } finally { f.db.close(); }
  });
}
test("an unverified success claim remains labelled rejected, not an assistant success", async () => {
  const f = fixture();
  try {
    const text = "所有任务已完成，工具成功。<script>alert('fixture')</script>";
    const hash = createHash("sha256").update(text).digest("hex");
    const cp = f.repository.listCheckpoints(f.context.mission.id)
      .filter(c => (c.state as Record<string, unknown>)?.missionEvent === "MODEL_FINAL_CANDIDATE").at(-1)!;
    f.db.sqlite.query("UPDATE mission_checkpoints SET state_json=? WHERE id=?")
      .run(JSON.stringify({ ...(cp.state as object), text, hash }), cp.id);
    const result = { ...f.terminal.result, candidateFinalHash: hash };
    f.db.sqlite.query("UPDATE mission_verification_results SET criteria_json=? WHERE id=?")
      .run(JSON.stringify(result), result.verificationId);
    await f.deliver({ action: "TERMINAL", result });
    const report = f.db.listMessages(f.conversation.id)[0]!;
    expect(report.content).toContain("未通过验收，不是成功交付");
    expect(report.content).toContain(text);
    expect(report.content).toContain("内容可能包含未证实的结论");
    expect(report.metadata.missionCompleted).toBe(false);
    expect(f.db.getConversation(f.conversation.id)?.lastResponse).toBeNull();
    expect(f.repository.getMission(f.context.mission.id)?.status).toBe("FAILED_TERMINAL");
  } finally { f.db.close(); }
});

test("ordinary manager submission reaches failure presentation after one bounded repair, with no replay", async () => {
  const db = new WorkbenchDatabase(":memory:");
  const repository = new MissionRepository(db);
  const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "failed-final-public-route" });
  const prompts: string[] = [];
  const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
    prompts.push(options.prompt);
    if (prompts.length > 2) throw Error("Unexpected further model dispatch");
    await emit({ type: "thread.started", thread_id: "failure-final-thread" });
    if (prompts.length === 1) {
      const mission = repository.latestMissionForConversation(options.conversationId)!;
      const attempt = repository.listAttempts(mission.id).at(-1)!;
      const op = repository.prepareOperation({ missionId: mission.id, stepId: mission.currentStepId!,
        attemptId: attempt.id, operationKey: "fixture-only-command", toolName: "shell_command",
        safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT", operationInput: { command: "fixture-only-never-executed" } },
        mission.fencingToken);
      repository.transitionOperation(op.id, "DISPATCHING", mission.fencingToken);
      repository.transitionOperation(op.id, "DISPATCHED", mission.fencingToken);
      repository.transitionOperation(op.id, "FAILED", mission.fencingToken,
        { output: { status: "failed", exitCode: 1, output: "fixture error" } });
    } else {
      expect(options.threadId).toBe("failure-final-thread");
      expect(options.prompt).toContain("failedEvidence");
    }
    await emit({ type: "item.completed", item: { id: "candidate-" + prompts.length,
      type: "agent_message", text: prompts.length === 1 ? firstText : lastText } });
    await emit({ type: "turn.completed" });
    return { exitCode: 0, threadId: "failure-final-thread", stderr: "", cancelled: false };
  } };
  const manager = new ConversationManager(db, runner, { write() {} } as unknown as WorkbenchLogger,
    undefined, recovery);
  try {
    const conversation = manager.createConversation({ cwd: process.cwd(), model: "chatgpt-web/high", effort: "high" });
    await manager.submitTurn(conversation.id, "Report the recorded failure without retrying or claiming success.");
    const deadline = Date.now() + 5_000;
    while (manager.activeTurnCount() !== 0 || repository.latestMissionForConversation(conversation.id)?.status !== "FAILED_TERMINAL") {
      if (Date.now() > deadline) throw Error("Public failure route did not settle");
      await Bun.sleep(10);
    }
    const mission = repository.latestMissionForConversation(conversation.id)!;
    expect(prompts).toHaveLength(2);
    expect(repository.listOperations(mission.id)).toEqual([expect.objectContaining({ status: "FAILED" })]);
    expect(repository.listAttempts(mission.id)).toHaveLength(2);
    const messages = db.listMessages(conversation.id);
    expect(messages.filter(m => m.eventType === "USER")).toHaveLength(1);
    expect(messages.filter(m => m.eventType === "ASSISTANT")).toHaveLength(0);
    const reports = messages.filter(m => m.metadata.code === "mission_verification_terminal");
    expect(reports).toHaveLength(1);
    expect(reports[0]!.content).toContain(lastText);
    expect(reports[0]!.metadata).toMatchObject({ candidateFinalIncluded: true, missionCompleted: false });
    expect(repository.latestVerificationResult(mission.id)?.status).toBe("FAIL_TERMINAL");
    expect(db.getConversation(conversation.id)).toMatchObject({ status: "error", lastResponse: null });
  } finally { db.close(); }
});
