import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactService, resolveArtifactRequestType } from "../src/workbench/artifacts";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager } from "../src/workbench/manager";
import { createAcceptanceContract } from "../src/workbench/mission/acceptance";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import type { CodexRunner, RunTurnOptions } from "../src/workbench/types";

const followup = "继续，你把有用的策略写在pdf文档上，然后把文档发给我";

test("Chinese write-into-document request selects the managed serializer and its acceptance gate", () => {
  for (const prompt of [followup, "把分析结果写入 PDF 文档", "把结论写成 PDF 发给我", "请将报告写在 Word 文档中"]) {
    expect(resolveArtifactRequestType(prompt)).toBe(prompt.includes("Word") ? "docx" : "pdf");
    const contract = createAcceptanceContract({ missionId: randomUUID(), cwd: process.cwd(), originalUserRequest: prompt });
    expect(contract.requirements.some(r => r.type === "ARTIFACT_READY")).toBe(true);
  }
  for (const prompt of ["不要把结论写在 PDF 文档上", "旧日志写着把结论写成 PDF", "阅读 report.pdf 并总结", "把结论写入 report.pdf"]) {
    expect(resolveArtifactRequestType(prompt)).toBeNull();
  }
});

test("non-document conversation can request a managed PDF without replaying its prior goal", async () => {
  const root = mkdtempSync(join(tmpdir(), "pdf-write-followup-"));
  const db = new WorkbenchDatabase(join(root, "workbench.sqlite"));
  const repo = new MissionRepository(db);
  const artifacts = new ArtifactService(db, join(root, "artifacts"));
  const calls: RunTurnOptions[] = [];
  const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
    await emit({ type: "thread.started", thread_id: "write-followup-thread" });
    if (options.prompt.includes("You are the independent completion verifier")) {
      const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)![1];
      await emit({ type: "item.completed", item: { type: "agent_message", id: "verify",
        text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>fixture</REASON_CODE><GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
    } else {
      calls.push(options);
      await emit({ type: "item.completed", item: { type: "agent_message", id: "answer",
        text: calls.length === 1 ? "只读分析示例已返回。" : "# 示例分析报告\n\n## 结论\n\n这是测试夹具正文，不含真实业务答案。" } });
    }
    await emit({ type: "turn.completed" });
    return { exitCode: 0, threadId: "write-followup-thread", stderr: "", cancelled: false, executionClosed: true };
  }};
  const manager = new ConversationManager(db, runner, new WorkbenchLogger(join(root, "log")), artifacts,
    new PostToolRecoveryCoordinator(repo, { instanceId: "write-followup-test" }));
  const wait = async () => {
    const deadline = Date.now() + 15000;
    while (manager.activeTurnCount() && Date.now() < deadline) await Bun.sleep(10);
    expect(manager.activeTurnCount()).toBe(0);
  };
  try {
    const c = manager.createConversation({ cwd: root });
    await manager.submitTurn(c.id, "分析这段示例文字，返回结论。"); await wait();
    await manager.submitTurn(c.id, followup); await wait();
    const mission = repo.latestMissionForConversation(c.id)!;
    expect(mission.goal).toBe(followup);
    expect(mission.status).toBe("COMPLETED");
    expect(calls).toHaveLength(2);
    expect(calls[1]!.threadId).toBe("write-followup-thread");
    expect(calls[1]!.artifactType).toBe("pdf");
    expect(calls[1]!.artifactContractPrompt).toBe(followup);
    const records = db.listArtifacts(c.id);
    expect(records).toHaveLength(1);
    expect(records[0]!.lineage.artifactMissionId).toBe(mission.id);
    expect(records[0]!.status).toBe("ready");
    expect(readFileSync(records[0]!.absolutePath).subarray(0, 5).toString()).toBe("%PDF-");
    expect(Buffer.from(artifacts.fileBytes(records[0]!))).toEqual(readFileSync(records[0]!.absolutePath));
    expect(repo.listOperations(mission.id)).toHaveLength(0);
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
}, 30000);
