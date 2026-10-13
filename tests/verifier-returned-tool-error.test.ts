import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager } from "../src/workbench/manager";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import type { CodexRunner } from "../src/workbench/types";

for (const mode of ["closed", "repeated", "unclosed", "stopped"] as const)
test(`verifier callback tool rejection returned by App Server runner: ${mode}`, async () => {
  const root = mkdtempSync(join(tmpdir(), "verifier-returned-tool-error-"));
  const db = new WorkbenchDatabase(join(root, "workbench.sqlite"));
  const repo = new MissionRepository(db);
  let calls = 0, verifierCalls = 0;
  const prompts: string[] = [];
  const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
    calls++; prompts.push(options.prompt);
    await emit({ type: "thread.started", thread_id: "verifier-returned-tool-thread" });
    if (!options.prompt.includes("You are the independent completion verifier")) {
      await emit({ type: "item.completed", item: { id: "candidate", type: "agent_message", text: "示例文字描述了测试。" } });
    } else {
      verifierCalls++;
      if (verifierCalls === 1 || mode === "repeated") {
        try {
          await emit({ type: "item.started", item: { id: "forbidden", type: "command_execution", command: "Get-ChildItem" } });
        } catch (error) {
          // Real AppServerExecutionRunner catches callback exceptions, awaits cleanup,
          // then returns the failure as a result, not an instanceof-preserving throw.
          return { exitCode: 1, stderr: (error as Error).message, cancelled: mode === "stopped",
            executionClosed: mode !== "unclosed", threadId: "verifier-returned-tool-thread" };
        }
        throw new Error("Verifier accepted a forbidden tool event");
      }
      const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)![1];
      await emit({ type: "item.completed", item: { id: "verified", type: "agent_message",
        text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>fixture</REASON_CODE><GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
    }
    await emit({ type: "turn.completed" });
    return { exitCode: 0, stderr: "", cancelled: false, executionClosed: true, threadId: "verifier-returned-tool-thread" };
  }};
  const manager = new ConversationManager(db, runner, new WorkbenchLogger(join(root, "log")), undefined,
    new PostToolRecoveryCoordinator(repo, { instanceId: "returned-tool-error" }));
  try {
    const c = manager.createConversation({ cwd: root });
    await manager.submitTurn(c.id, "分析示例文字：这是一条测试。");
    const deadline = Date.now() + 5000;
    while (manager.activeTurnCount() && Date.now() < deadline) await Bun.sleep(10);
    expect(manager.activeTurnCount()).toBe(0);
    const mission = repo.latestMissionForConversation(c.id)!;
    expect(repo.listOperations(mission.id)).toHaveLength(0);
    expect(mission.recoveryCount).toBe(0);
    if (mode === "closed") {
      expect(calls).toBe(3);
      expect(prompts[2]).toContain("bounded protocol retry 2 of 3");
      expect(mission.status).toBe("COMPLETED");
    } else if (mode === "repeated") {
      expect(calls).toBe(4);
      expect(mission.status).not.toBe("COMPLETED");
      expect(repo.latestVerificationResult(mission.id)?.reasonCode).toBe("verifier_protocol_invalid");
    } else {
      expect(calls).toBe(2);
      expect(mission.status).not.toBe("COMPLETED");
    }
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});
