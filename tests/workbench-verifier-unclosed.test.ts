import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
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

const cleanup: Array<{ database: WorkbenchDatabase; root: string }> = [];
afterEach(() => {
  for (const { database, root } of cleanup.splice(0)) {
    database.close();
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !root.includes("verifier-unclosed-")) throw new Error("Unsafe fixture cleanup");
    rmSync(root, { recursive: true, force: true });
  }
});

// Real manager/recovery/SQLite with a scripted transport; no model or business request.
// Reproduces the observed exit=0 + pending stdout/stderr closure failure without
// creating a leaked process, and checks closure before PASS/protocol/provider handling.
const cases = ["close-error", "late-pass", "bad-protocol", "provider-error", "missing-proof", "closed-pass", "closed-transient"] as const;
for (const pump of [false, true]) for (const scenario of cases) {
  // The pre-existing pump's thrown-provider path has separate unsettled handoff
  // semantics. Do not mistake it for the ordinary recovery positive control.
  if (pump && scenario === "closed-transient") continue;
  test(`verifier closure ${pump ? "pump" : "ordinary"}: ${scenario}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "verifier-unclosed-"));
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "verifier-unclosed" });
    const processRecovery = new MissionRecoveryCoordinator(repository,
      new MissionJournalFlusher(database, join(root, "mission.jsonl")), {
        instanceId: "verifier-unclosed", sleep: async () => {},
      });
    const durable = new DurableWorkTurnCoordinator(database.sqlite, repository);
    const autonomous = pump ? new AutonomousModeController(recovery, true) : undefined;
    let calls = 0;
    let beforeDispatch = "";
    let beforeOperations = "";
    const threadId = "verifier-unclosed-thread";
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
      calls += 1;
      await emit({ type: "thread.started", thread_id: threadId });
      if (calls === 1) {
        await emit({ type: "item.completed", item: { id: "candidate", type: "agent_message", text: "Fixture candidate." } });
        await emit({ type: "turn.completed" });
        return { threadId, exitCode: 0, stderr: "", cancelled: false, executionClosed: true };
      }
      expect(options.prompt).toContain(calls === 2 || scenario !== "bad-protocol"
        ? "independent completion verifier" : "ZLP_VERIFY");
      const mission = repository.latestMissionForConversation(options.conversationId)!;
      if (calls === 2) {
        beforeDispatch = JSON.stringify(database.sqlite.query("SELECT * FROM dispatch_attempts").all());
        beforeOperations = JSON.stringify(repository.listOperations(mission.id));
        if (scenario === "close-error" || scenario === "closed-transient") return { threadId, exitCode: 1,
          stderr: scenario === "close-error"
            ? "App Server shutdown unconfirmed: stdinEnd=settled exit=0 stdoutRead=pending stderrRead=pending terminalError=false"
            : "chatgpt_transient_generation_error: temporary verifier failure",
          cancelled: false, executionClosed: scenario === "closed-transient" };
        if (scenario === "provider-error") await emit({ type: "error",
          message: "chatgpt_transient_generation_error: temporary verifier failure" });
      }
      const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)![1];
      await emit({ type: "item.completed", item: { id: "verifier", type: "agent_message",
        text: calls === 2 && scenario === "bad-protocol" ? "not a verifier decision"
          : `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>fixture</REASON_CODE><GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
      // Any unexpected restart can finish, so failure is observable rather than hanging.
      return { threadId, exitCode: 0, stderr: "", cancelled: false,
        executionClosed: calls > 2 || scenario === "closed-pass" ? true : scenario === "missing-proof" ? undefined : false };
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
      await Bun.sleep(40);
      const mission = repository.latestMissionForConversation(conversation.id)!;
      const messages = database.listMessages(conversation.id);
      const closed = scenario === "closed-transient" || scenario === "closed-pass";
      expect(calls).toBe(scenario === "closed-transient" ? 3 : 2);
      expect(mission.status).toBe(closed ? "COMPLETED" : "WAITING_USER");
      expect(manager.resumeVerification(mission.id)).toBe(false);
      expect(JSON.stringify(database.sqlite.query("SELECT * FROM dispatch_attempts").all())).toBe(beforeDispatch);
      expect(JSON.stringify(repository.listOperations(mission.id))).toBe(beforeOperations);
      expect(repository.latestCandidateFinal(mission.id)?.text).toBe("Fixture candidate.");
      expect(messages.filter(message => message.eventType === "USER")).toHaveLength(1);
      expect(messages.filter(message => message.eventType === "ASSISTANT")).toHaveLength(closed ? 1 : 0);
      expect(repository.listAttempts(mission.id).filter(attempt => attempt.component === "verify-gap-repair")).toHaveLength(0);
      expect(repository.listAttempts(mission.id).filter(attempt => attempt.component === "mission-verifier-restart"))
        .toHaveLength(scenario === "closed-transient" ? 1 : 0);
      if (!closed) {
        const status = messages.find(message => message.metadata.code === "mission_verifier_execution_unconfirmed");
        expect(status?.content).not.toContain("已收到停止请求");
        expect(status?.metadata).toMatchObject({ blindReplayAllowed: false });
        const checkpoints = repository.listCheckpoints(mission.id);
        expect(checkpoints.some(checkpoint => {
          const state = checkpoint.state as Record<string, unknown>;
          return state.missionEvent === "MISSION_MODEL_VERIFIER_ATTEMPT_COMPLETED"
            && state.executionClosed === (scenario === "missing-proof" ? null : false);
        })).toBe(true);
        const log = readFileSync(logPath, "utf8");
        expect(log).not.toContain("mission.verifier_component_recovery_started");
        expect(log).not.toContain("mission.model_verifier_protocol_retry");
        expect(log).not.toContain('"recoveryStatus":"RECOVERED"');
      }
      if (pump) expect(autonomous!.turnPump.hasUnsettledContinuation(mission.id)).toBe(false);
    } finally {
      // Strict close runs after the async assertion frame has unwound.
      cleanup.push({ database, root });
    }
  });
}
