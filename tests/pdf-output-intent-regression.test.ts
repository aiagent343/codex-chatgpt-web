import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { ArtifactService, resolveArtifactRequestType, resolveArtifactRequestConflict } from "../src/workbench/artifacts";
import { artifactAwarePrompt } from "../src/workbench/codex-runner";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager } from "../src/workbench/manager";
import { createAcceptanceContract } from "../src/workbench/mission/acceptance";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import type { CodexRunner, RunTurnOptions } from "../src/workbench/types";

const desktopRequest = "分析桌面的文件，然后进行归类，写到pdf文档中。";
const positive = [desktopRequest, "把结论写进 PDF 文档里", "将结果存为 PDF", "把分析整理成 PDF 文档",
  "请把统计汇总为 PDF 文档", "将结论保存成 PDF 文件", "把分析写到 Word 文档中"];
test("document destination verbs bind generation and acceptance to the same output type", () => {
  for (const prompt of positive) {
    const type = prompt.includes("Word") ? "docx" : "pdf";
    expect(resolveArtifactRequestType(prompt)).toBe(type);
    const contract = createAcceptanceContract({ missionId: randomUUID(), cwd: process.cwd(), originalUserRequest: prompt });
    expect(contract.requirements.some(r => r.type === "ARTIFACT_READY")).toBe(true);
  }
  expect(resolveArtifactRequestConflict("把分析写到 PDF 文档中，同时整理成 Word 文档")).toEqual(["docx", "pdf"]);
});
test("destination verbs do not reinterpret negative, historical, input-file or ordinary writing references", () => {
  for (const prompt of ["不要把结论写到 PDF 文档中", "无需整理成 PDF", "不需要保存成 Word 文档",
    "旧日志写着把结论写进 PDF 文档", "历史失败示例：将结果存为 PDF",
    "阅读 report.pdf 并总结", "把结论写到 report.pdf", "读取 PDF 文档里的数据",
    "分析 PDF 文件然后写到聊天中", "将 PDF 里的内容整理成文字", "把结果存为 JSON，输入参考 PDF 文档"]) {
    expect(resolveArtifactRequestType(prompt)).toBeNull();
  }
});
test("managed document instructions preserve necessary input reads and avoid a second PDF generator", () => {
  for (const artifactType of ["pdf", "docx"] as const) {
    const original = artifactType === "pdf" ? desktopRequest : "读取示例数据，写到 Word 文档中。";
    const options = { prompt: original, artifactContractPrompt: original, artifactType,
      artifactNonce: "a".repeat(43), cwd: process.cwd(), conversationId: "fixture", model: "chatgpt-web/high", effort: "high" } as RunTurnOptions;
    const prompt = artifactAwarePrompt(options);
    expect(prompt).toContain(original);
    expect(prompt).toContain("必要的获准工具读取");
    expect(prompt).toContain("不要为生成文档而运行 Python");
    expect(prompt).toContain("不得编造未读取的数据");
    expect(prompt).toContain("不替代用户显式要求的其他操作");
  }
});
test("first-turn exact desktop phrasing produces a mission-bound downloadable PDF through the normal manager", async () => {
  // Synthetic semantic answer only: tests product plumbing, not live task success.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pdf-output-intent-")));
  const db = new WorkbenchDatabase(join(root, "workbench.sqlite"));
  const repo = new MissionRepository(db);
  const artifacts = new ArtifactService(db, join(root, "artifacts"));
  const calls: RunTurnOptions[] = [];
  const published: string[] = [];
  const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
    await emit({ type: "thread.started", thread_id: "document-intent-thread" });
    if (options.prompt.includes("You are the independent completion verifier")) {
      const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)![1];
      await emit({ type: "item.completed", item: { type: "agent_message", id: "verify",
        text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>fixture</REASON_CODE><GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
    } else {
      calls.push(options);
      await emit({ type: "item.completed", item: { type: "agent_message", id: "answer",
        text: "# 示例分类报告\n\n## 范围\n\n此文档为测试夹具，不代表用户桌面。\n\n## 分类\n\n| 类型 | 数量 |\n| --- | --- |\n| 示例文本 | 2 |" } });
    }
    await emit({ type: "turn.completed" });
    return { exitCode: 0, threadId: "document-intent-thread", stderr: "", cancelled: false, executionClosed: true };
  }};
  const manager = new ConversationManager(db, runner, new WorkbenchLogger(join(root, "log")), artifacts,
    new PostToolRecoveryCoordinator(repo, { instanceId: "document-intent-fixture" }));
  try {
    const c = manager.createConversation({ cwd: root });
    artifacts.subscribe(c.id, record => { published.push(record.status); });
    await manager.submitTurn(c.id, desktopRequest);
    const deadline = Date.now() + 20000;
    while (manager.activeTurnCount() && Date.now() < deadline) await Bun.sleep(10);
    expect(manager.activeTurnCount()).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.artifactType).toBe("pdf");
    expect(calls[0]!.artifactContractPrompt).toBe(desktopRequest);
    const mission = repo.latestMissionForConversation(c.id)!;
    expect(mission.status).toBe("COMPLETED");
    expect(repo.getAcceptanceContract(mission.id)!.requirements.some(r => r.type === "ARTIFACT_READY" && r.status === "PASS")).toBe(true);
    const records = db.listArtifacts(c.id);
    expect(records).toHaveLength(1);
    expect(records[0]!.lineage.artifactMissionId).toBe(mission.id);
    expect(records[0]!.status).toBe("ready");
    expect(published).toContain("ready");
    const bytes = readFileSync(records[0]!.absolutePath);
    expect(bytes.subarray(0, 5).toString()).toBe("%PDF-");
    expect(Buffer.from(artifacts.fileBytes(records[0]!))).toEqual(bytes);
  } finally {
    db.close();
    if (!root.startsWith(realpathSync(tmpdir()) + sep) || !root.includes("pdf-output-intent-")) throw Error("Unsafe cleanup");
    rmSync(root, { recursive: true });
  }
}, 30000);
