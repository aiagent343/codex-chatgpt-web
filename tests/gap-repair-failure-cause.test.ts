import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager } from "../src/workbench/manager";
import { MissionRepository } from "../src/workbench/mission/repository";
import { MissionJournalFlusher } from "../src/workbench/mission/journal";
import { MissionRecoveryCoordinator } from "../src/workbench/mission/recovery";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { DurableWorkTurnCoordinator } from "../src/workbench/runtime/durable-work-turn";
import { AutonomousModeController } from "../src/workbench/autonomous/controller";
import type { CodexRunner } from "../src/workbench/types";

// Reproduce the 2026-10-12 ordinary task failure AFTER a semantic verifier gap.
// All runner replies are scripted; the DB/workspace are isolated disposable fixtures.
const auth = "stream disconnected before completion: ChatGPT authentication is required: the Temporary Chat page is signed out";
const cleanup: Array<{ database: WorkbenchDatabase; root: string }> = [];
afterEach(async () => {
  await new Promise<void>(done => setImmediate(done));
  for (const { database, root } of cleanup.splice(0)) {
    database.close();
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !root.includes("gap-failure-cause-")) throw Error("Unsafe fixture cleanup");
    rmSync(root, { recursive: true, force: true });
  }
});

for (const pump of [false, true]) for (const scenario of ["auth", "network", "unclosed"] as const) {
  test(`gap repair retains failure cause without replay: ${pump ? "pump" : "ordinary"}/${scenario}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "gap-failure-cause-"));
    const database = new WorkbenchDatabase(join(root, "fixture.sqlite"));
    cleanup.push({ database, root });
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "gap-failure-cause" });
    const processRecovery = new MissionRecoveryCoordinator(repository,
      new MissionJournalFlusher(database, join(root, "mission.jsonl")), { instanceId: "gap-failure-cause", sleep: async () => {} });
    const durable = new DurableWorkTurnCoordinator(database.sqlite, repository);
    const autonomous = pump ? new AutonomousModeController(recovery, true) : undefined;
    const threadId = "gap-failure-cause-thread";
    let calls = 0, beforeDispatch = "", beforeOperations = "";
    const errorText = scenario === "network" ? "stream disconnected: ERR_CONNECTION_RESET" : auth;
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
      calls++;
      await emit({ type: "thread.started", thread_id: threadId });
      if (calls === 1) {
        await emit({ type: "item.completed", item: { id: "candidate", type: "agent_message", text: "Fixture candidate; implementation absent." } });
      } else if (calls === 2) {
        expect(options.prompt).toContain("independent completion verifier");
        const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)![1];
        await emit({ type: "item.completed", item: { id: "verifier", type: "agent_message",
          text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>FAIL_RECOVERABLE</RESULT><REASON_CODE>implementation_missing</REASON_CODE><GAPS>No implementation exists.</GAPS></ZLP_VERIFY>` } });
      } else {
        const mission = repository.latestMissionForConversation(options.conversationId)!;
        expect(repository.listAttempts(mission.id).at(-1)?.component).toBe("verify-gap-repair");
        beforeDispatch = JSON.stringify(database.sqlite.query("SELECT * FROM dispatch_attempts").all());
        beforeOperations = JSON.stringify(repository.listOperations(mission.id));
        return { threadId, exitCode: 1, stderr: `App Server turn did not complete safely (failed): ${JSON.stringify({
          message: errorText + "; token=fixture-secret", codexErrorInfo: "other", additionalDetails: null,
        })}`, cancelled: false, executionClosed: scenario !== "unclosed" };
      }
      await emit({ type: "turn.completed" });
      return { threadId, exitCode: 0, stderr: "", cancelled: false, executionClosed: true };
    } };
    const logPath = join(root, "log");
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(logPath), undefined,
      recovery, processRecovery, autonomous, undefined, undefined, durable);
    const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/high" });
    await manager.submitTurn(conversation.id, "Implement a fixture application. No actual tools are attached.");
    const deadline = Date.now() + 3000;
    while ((calls < 3 || manager.activeTurnCount() > 0) && Date.now() < deadline) await Bun.sleep(5);
    await Bun.sleep(30);
    expect(calls).toBe(3);
    expect(manager.activeTurnCount()).toBe(0);
    const mission = repository.latestMissionForConversation(conversation.id)!;
    expect(mission.status).toBe("WAITING_USER");
    expect(JSON.stringify(database.sqlite.query("SELECT * FROM dispatch_attempts").all())).toBe(beforeDispatch);
    expect(JSON.stringify(repository.listOperations(mission.id))).toBe(beforeOperations);
    expect(durable.assessAutomaticMissionRecovery(mission.id).allowed).toBe(false);
    expect(repository.listAttempts(mission.id)).toHaveLength(3);
    expect(repository.latestCandidateFinal(mission.id)?.text).toBe("Fixture candidate; implementation absent.");
    expect(repository.latestVerificationResult(mission.id)?.status).toBe("FAIL_RECOVERABLE");
    expect(repository.listRecoveryEvents(mission.id).some(e => e.eventType === "RECOVERY_PLAN_CREATED")).toBe(false);
    const messages = database.listMessages(conversation.id);
    expect(messages.filter(m => m.eventType === "USER")).toHaveLength(1);
    expect(messages.filter(m => m.eventType === "ASSISTANT")).toHaveLength(0);
    const notices = messages.filter(m => m.metadata.code === "durable_work_turn_recovery_blocked");
    expect(notices).toHaveLength(1);
    expect(notices[0]!.metadata.blindReplayAllowed).toBe(false);
    expect(notices[0]!.content).toContain("本次任务未完成");
    expect(notices[0]!.content).toContain("核对原任务状态和未结算副作用");
    expect(notices[0]!.content).toContain(errorText);
    expect(notices[0]!.metadata.providerFailure).toMatchObject({
      errorType: scenario === "network" ? "NETWORK_ERROR" : "MODEL_AUTH_ERROR",
    });
    if (scenario === "network") expect(notices[0]!.content).not.toContain("手动完成登录");
    else expect(notices[0]!.content).toContain("手动完成登录");
    expect(JSON.stringify(notices)).not.toContain("fixture-secret");
    expect(readFileSync(logPath, "utf8")).not.toContain("fixture-secret");
    if (pump) expect(autonomous!.turnPump.hasUnsettledContinuation(mission.id)).toBe(false);
  });
}
