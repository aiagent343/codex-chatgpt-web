import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ArtifactService, resolveArtifactRequestType } from "../src/workbench/artifacts";
import { parseStructuredDocument } from "../src/artifacts/semantic-office-document";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager } from "../src/workbench/manager";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import type { CodexRunner, RunTurnOptions } from "../src/workbench/types";

const body = "# 策略说明\n\n原始内容需要保留。\n\n# 第一章\n\n第一章正文。\n\n# 第二章\n\n第二章正文。";
const frame = '<ZLP_VERIFY nonce="' + "a".repeat(32) + '"><RESULT>PASS</RESULT><REASON_CODE>old</REASON_CODE><GAPS>NONE</GAPS></ZLP_VERIFY nonce="' + "a".repeat(32) + '">';

test("recognizes document delivery language without treating quotations or negation as creation", () => {
  for (const prompt of ["发给我pdf文件", "把 PDF 发给我", "提供 PDF 下载", "给我一份 PDF 文档"]) {
    expect(resolveArtifactRequestType(prompt)).toBe("pdf");
  }
  for (const prompt of ["不要发给我pdf文件", "旧日志写着发给我pdf文件", "查看 report.pdf", "解释为什么不能发给我pdf文件"]) {
    expect(resolveArtifactRequestType(prompt)).toBeNull();
  }
});

test("a document can have chapter-level H1 headings without losing text", () => {
  const spec = parseStructuredDocument(body);
  expect(spec.title).toBe("策略说明");
  expect(spec.blocks.filter(block => block.kind === "heading")).toHaveLength(3);
  expect(() => parseStructuredDocument(frame)).toThrow();
});

async function idle(manager: ConversationManager) {
  const until = Date.now() + 12000;
  while (manager.activeTurnCount() && Date.now() < until) await Bun.sleep(10);
  expect(manager.activeTurnCount()).toBe(0);
}

for (const [followup, invalidDocument] of [["继续", false], ["发给我pdf文件", false], ["继续", true]] as const)
test(`real manager preserves PDF contract and repairs invalid final: ${followup}, semantic=${invalidDocument}`, async () => {
  const root = mkdtempSync(join(tmpdir(), "pdf-followup-"));
  const db = new WorkbenchDatabase(join(root, "workbench.sqlite"));
  const repo = new MissionRepository(db);
  const recovery = new PostToolRecoveryCoordinator(repo, { instanceId: "pdf-followup-test" });
  const artifacts = new ArtifactService(db, join(root, "artifacts"));
  const calls: RunTurnOptions[] = [];
  const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
    await emit({ type: "thread.started", thread_id: "pdf-followup-thread" });
    if (options.prompt.includes("You are the independent completion verifier")) {
      const mission = repo.latestMissionForConversation(options.conversationId)!;
      expect(repo.latestCandidateFinal(mission.id)?.text).not.toContain("ZLP_VERIFY");
      const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)![1];
      await emit({ type: "item.completed", item: { id: "verified", type: "agent_message",
        text: frame.replaceAll("a".repeat(32), nonce) } });
      return { exitCode: 0, threadId: "pdf-followup-thread", stderr: "", cancelled: false, executionClosed: true };
    }
    calls.push(options);
    const text = calls.length === 1 ? "# 原始文档\n\n完整原始内容。" : calls.length === 2
      ? invalidDocument ? "尚未生成文件。" : `[[[STRING_RAW_BEGIN:${"b".repeat(32)}]]]${frame}[[[STRING_RAW_END:${"b".repeat(32)}]]]` : body;
    await emit({ type: "item.completed", item: { id: "answer-" + calls.length, type: "agent_message", text } });
    await emit({ type: "turn.completed" });
    return { exitCode: 0, threadId: "pdf-followup-thread", stderr: "", cancelled: false, executionClosed: true };
  }};
  const manager = new ConversationManager(db, runner, new WorkbenchLogger(join(root, "log")), artifacts, recovery);
  try {
    const c = manager.createConversation({ cwd: root });
    const original = "把上面的策略制作成非常详细的 PDF 文档，包含全部规则与风险。";
    await manager.submitTurn(c.id, original);
    await idle(manager);
    expect(repo.latestMissionForConversation(c.id)?.status).toBe("COMPLETED");
    await manager.submitTurn(c.id, followup);
    await idle(manager);
    const mission = repo.latestMissionForConversation(c.id)!;
    expect(mission.goal).toContain(original);
    expect(repo.getAcceptanceContract(mission.id)?.requirements.some(r => r.type === "ARTIFACT_READY")).toBe(true);
    expect(mission.status).toBe("COMPLETED");
    expect(calls).toHaveLength(3);
    expect(calls[1]!.artifactType).toBe("pdf");
    expect(calls[2]!.artifactContractPrompt).toContain(original);
    if (invalidDocument) expect(calls[2]!.prompt).toContain("level-1 title");
    expect(db.listMessages(c.id).filter(m => m.eventType === "USER").map(m => m.content)).toEqual([original, followup]);
    expect(db.listMessages(c.id).filter(m => m.eventType === "ASSISTANT").some(m => m.content.includes("ZLP_VERIFY"))).toBe(false);
    const record = db.listArtifacts(c.id).filter(a => a.lineage.artifactMissionId === mission.id && a.status === "ready")[0]!;
    expect(record).toBeDefined();
    expect(record.verificationStatus).toBe("passed");
    expect(readFileSync(record.absolutePath).subarray(0, 5).toString()).toBe("%PDF-");
    expect(Buffer.from(artifacts.fileBytes(record)).equals(readFileSync(record.absolutePath))).toBe(true);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
