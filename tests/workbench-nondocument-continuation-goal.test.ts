import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager } from "../src/workbench/manager";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import type { CodexRunner, CodexRunResult, RunTurnOptions } from "../src/workbench/types";

// Isolated contract-construction regression only. No browser, model, shell or
// business service is used. Keep the failed fixture database for diagnostics.
test("ordinary non-document continuation retains its concrete goal in runner and acceptance", async () => {
  const outputRoot = process.env.ZLP_CONTINUATION_TEST_OUTPUT
    ? resolve(process.env.ZLP_CONTINUATION_TEST_OUTPUT) : tmpdir();
  mkdirSync(outputRoot, { recursive: true });
  const root = mkdtempSync(join(outputRoot, "continuation-goal-"));
  const db = new WorkbenchDatabase(join(root, "workbench.sqlite"));
  const repo = new MissionRepository(db);
  const recovery = new PostToolRecoveryCoordinator(repo, { instanceId: "offline-continuation-goal" });
  const calls: RunTurnOptions[] = [];
  let release!: (result: CodexRunResult) => void;
  const held = new Promise<CodexRunResult>(resolveResult => { release = resolveResult; });
  const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options) {
    if (calls.length) throw new Error("Offline fixture must not dispatch a second turn or verifier");
    calls.push(options);
    return held;
  } };
  const manager = new ConversationManager(db, runner, new WorkbenchLogger(join(root, "log")), undefined, recovery);
  try {
    const conversation = manager.createConversation({ cwd: root });
    const original = "制作一个中文本地网页，按输入代码查询真实数据，显示字段、时间和无数据情况。不要联网或交易。";
    db.appendMessage(conversation.id, "USER", original, { role: "user" });
    const prior = recovery.createTurnMission({ conversationId: conversation.id, title: original,
      goal: original, cwd: root });
    recovery.completeMission(prior.mission.id, false);
    repo.transitionStep(prior.step.id, "WAITING_USER", prior.mission.fencingToken);
    repo.transitionMission(prior.mission.id, "WAITING_USER", prior.mission.fencingToken);
    repo.releaseMissionLease(prior.mission.id, recovery.instanceId, prior.mission.fencingToken);
    const priorBefore = repo.getMission(prior.mission.id);
    await Bun.sleep(5); // Make fixture ordering explicit; no process or provider wait.
    await manager.submitTurn(conversation.id, "继续");
    const mission = repo.latestMissionForConversation(conversation.id)!;
    const contract = repo.getAcceptanceContract(mission.id)!;
    console.log(JSON.stringify({ fixture: root, original, observedGoal: mission.goal,
      observedContractGoal: contract.originalUserRequest, observedRunnerPrompt: calls[0]?.prompt,
      runnerCalls: calls.length, businessToolCalls: 0, productionDatabaseWrites: 0 }));
    expect(calls).toHaveLength(1);
    expect(repo.listOperations(mission.id)).toHaveLength(0);
    expect(repo.getMission(prior.mission.id)).toEqual(priorBefore);
    expect(db.listMessages(conversation.id).filter(m => m.eventType === "USER").map(m => m.content))
      .toEqual([original, "继续"]);
    expect(mission.goal).toContain(original);
    expect(contract.originalUserRequest).toContain(original);
    expect(calls[0]!.prompt).toContain(original);
  } finally {
    // Close only the held, synthetic runner; no real cancellation or process API.
    release({ exitCode: 0, executionClosed: true, threadId: null, stderr: "", cancelled: true });
    const deadline = Date.now() + 3000;
    while (manager.activeTurnCount() && Date.now() < deadline) await Bun.sleep(5);
    expect(manager.activeTurnCount()).toBe(0);
    db.close();
  }
});
