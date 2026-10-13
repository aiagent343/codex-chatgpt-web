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

// Real manager/SQLite/recovery with scripted transport only. No browser, model,
// business operations or candidate database. Reproduces the 2026-10-12 verifier failure.
const auth = "stream disconnected before completion: ChatGPT authentication is required: the Temporary Chat page is signed out";
const cleanup: Array<{ database: WorkbenchDatabase; root: string }> = [];
afterEach(async () => {
  // Let the completed verifier's rejected-promise stack unwind before strict
  // SQLite closure. Do not weaken close(true) or ignore cleanup errors.
  await new Promise<void>(resolveClose => setImmediate(resolveClose));
  for (const { database, root } of cleanup.splice(0)) {
    database.close();
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !root.includes("verifier-auth-handoff-")) throw new Error("Unsafe fixture cleanup");
    rmSync(root, { recursive: true, force: true });
  }
});
const cases = ["flattened", "nested", "unclosed", "without-coordinator"] as const;
for (const pump of [false, true]) for (const scenario of cases) {
  test(`verifier auth handoff ${pump ? "pump" : "ordinary"}: ${scenario}`, () => exercise(scenario, pump));
}
test("transient verifier transport still recovers without asking for login", () => exercise("transport", false));

async function exercise(scenario: typeof cases[number] | "transport", pump: boolean) {
  const root = mkdtempSync(join(tmpdir(), "verifier-auth-handoff-"));
  const database = new WorkbenchDatabase(join(root, "fixture.sqlite"));
  const repository = new MissionRepository(database);
  const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "verifier-auth-handoff" });
  const processRecovery = scenario === "without-coordinator" ? undefined : new MissionRecoveryCoordinator(repository,
    new MissionJournalFlusher(database, join(root, "mission.jsonl")), {
      instanceId: "verifier-auth-handoff", sleep: async () => {},
    });
  const durable = new DurableWorkTurnCoordinator(database.sqlite, repository);
  const autonomous = pump ? new AutonomousModeController(recovery, true) : undefined;
  const threadId = "verifier-auth-handoff-thread";
  let calls = 0, beforeDispatch = "", beforeOperations = "";
  const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
    calls++;
    await emit({ type: "thread.started", thread_id: threadId });
    if (calls === 1) {
      await emit({ type: "item.completed", item: { id: "candidate", type: "agent_message", text: "Fixture candidate." } });
      await emit({ type: "turn.completed" });
      return { threadId, exitCode: 0, stderr: "", cancelled: false, executionClosed: true };
    }
    expect(options.prompt).toContain("independent completion verifier");
    if (calls === 2) {
      const mission = repository.latestMissionForConversation(options.conversationId)!;
      beforeDispatch = JSON.stringify(database.sqlite.query("SELECT * FROM dispatch_attempts").all());
      beforeOperations = JSON.stringify(repository.listOperations(mission.id));
      const message = scenario === "transport" ? "chatgpt_transient_generation_error: temporary verifier failure"
        : `App Server turn did not complete safely (failed): ${JSON.stringify({
          message: auth + "; token=fixture-secret", codexErrorInfo: "other", additionalDetails: null,
        })}`;
      if (scenario === "nested") await emit({ type: "error", message: "stream disconnected before completion",
        error: { message: auth + "; token=fixture-secret", codex_error_info: "other" } });
      return { threadId, exitCode: 1, stderr: message, cancelled: false, executionClosed: scenario !== "unclosed" };
    }
    // An unexpected retry finishes deterministically; assertions still reject it.
    const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)![1];
    await emit({ type: "item.completed", item: { id: "verifier", type: "agent_message",
      text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>fixture</REASON_CODE><GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
    return { threadId, exitCode: 0, stderr: "", cancelled: false, executionClosed: true };
  } };
  const logPath = join(root, "log");
  const manager = new ConversationManager(database, runner, new WorkbenchLogger(logPath),
    undefined, recovery, processRecovery, autonomous, undefined, undefined, durable);
  try {
    const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/high" });
    await manager.submitTurn(conversation.id, "Return a short fixture response. Do not use tools.");
    const deadline = Date.now() + 2500;
    while ((calls < 2 || manager.activeTurnCount() > 0) && Date.now() < deadline) await Bun.sleep(5);
    expect(manager.activeTurnCount()).toBe(0);
    await Bun.sleep(30);
    const mission = repository.latestMissionForConversation(conversation.id)!;
    const messages = database.listMessages(conversation.id);
    expect(calls).toBe(scenario === "transport" ? 3 : 2);
    expect(JSON.stringify(database.sqlite.query("SELECT * FROM dispatch_attempts").all())).toBe(beforeDispatch);
    expect(JSON.stringify(repository.listOperations(mission.id))).toBe(beforeOperations);
    expect(repository.latestCandidateFinal(mission.id)?.text).toBe("Fixture candidate.");
    expect(messages.filter(m => m.eventType === "USER")).toHaveLength(1);
    expect(messages.filter(m => m.eventType === "ASSISTANT")).toHaveLength(scenario === "transport" ? 1 : 0);
    expect(repository.listAttempts(mission.id).filter(a => a.component === "verify-gap-repair")).toHaveLength(0);
    expect(repository.listAttempts(mission.id).filter(a => a.component === "mission-verifier-restart"))
      .toHaveLength(scenario === "transport" ? 1 : 0);
    if (scenario !== "without-coordinator") expect(manager.resumeVerification(mission.id)).toBe(false);
    if (scenario === "unclosed") {
      expect(mission.status).toBe("WAITING_USER");
      expect(messages.some(m => m.metadata.code === "mission_verifier_execution_unconfirmed")).toBe(true);
      expect(messages.some(m => m.content.includes("登录已经完成"))).toBe(false);
    } else if (scenario === "transport") {
      expect(mission.status).toBe("COMPLETED");
      expect(messages.some(m => m.content.includes("登录已经完成"))).toBe(false);
    } else {
      expect(mission.status).not.toBe("COMPLETED");
      if (scenario !== "without-coordinator") expect(mission.status).toBe("WAITING_USER");
      const code = scenario === "without-coordinator" ? "mission_verifier_recovery_deferred" : "mission_verifier_recovery_waiting_user";
      const notices = messages.filter(m => m.metadata.code === code);
      expect(notices).toHaveLength(1);
      expect(notices[0]!.content).toContain("ChatGPT");
      expect(notices[0]!.content).toContain("程序会自动核验登录状态");
      expect(notices[0]!.content).not.toContain("登录已经完成");
      expect(notices[0]!.content).toContain("任务尚未完成");
      expect(notices[0]!.content).toContain("不要重发");
      expect(notices[0]!.metadata).toMatchObject({
        failureDomain: "AUTH_SESSION_INVALID", workTurnReplayAllowed: false, duplicateToolExecutionAllowed: false,
        providerFailure: { code: "chatgpt_authentication_required", errorType: "MODEL_AUTH_ERROR" },
      });
      expect(JSON.stringify(notices)).not.toContain("fixture-secret");
    }
    expect(readFileSync(logPath, "utf8")).not.toContain("fixture-secret");
    if (pump) expect(autonomous!.turnPump.hasUnsettledContinuation(mission.id)).toBe(false);
  } finally {
    // Release assertion/query frames before Bun's strict SQLite close.
    cleanup.push({ database, root });
  }
}
