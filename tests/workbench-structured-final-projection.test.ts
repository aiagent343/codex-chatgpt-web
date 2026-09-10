import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ArtifactService } from "../src/workbench/artifacts";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager } from "../src/workbench/manager";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { MissionRepository } from "../src/workbench/mission/repository";
import { MissionVerifier } from "../src/workbench/mission/verifier";
import { projectStructuredFinalExactSerialization } from "../src/workbench/mission/structured-final-projection";
import type { CodexJsonEvent, CodexRunner, RunTurnOptions } from "../src/workbench/types";
import type { CodexParsedRequest } from "../src/types";

const roots: string[] = [];
const databases: WorkbenchDatabase[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) try { database.close(); } catch {}
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const EXPECTED = [
  "# 智罗盘 PDF R5 真实用户旅程",
  "Browser ChatGPT 作为模型 Provider，Codex Harness 作为唯一语义 Agent。",
  "## 输入理解",
  "- 项目：Compass Delta",
  "- 模块数量：3",
  "- 稳定目标：72 hours",
  "## 验证表",
  "| 项目 | 状态 | 证据 |",
  "| --- | --- | --- |",
  "| PDF 输入 | 通过 | P5_PDF_R5_INPUT_MARKER_24E4712_7C91F0E8A4B2 |",
  "| 工具结果 | 通过 | PDF_TOOL_RESULT_24E4712_R5_7C91F0E8A4B2 |",
  "| 重复操作 | 通过 | 0 |",
  "## 持续能力",
  "- 状态恢复",
  "- 单一权威产物",
  "- 下载哈希校验",
  "稳定运行 ✓ / 中文 / Ω",
  "<!-- PAGE_BREAK -->",
  "## 第二页复核",
  "PDF_PAGE_TWO_24E4712_R5_7C91F0E8A4B2",
].join("\n");

const BROWSER_SERIALIZED = [
  "# 智罗盘 PDF R5 真实用户旅程  ",
  "Browser ChatGPT 作为模型 Provider，Codex Harness 作为唯一语义 Agent。",
  "",
  "## 输入理解",
  "",
  "- 项目：Compass Delta",
  "- 模块数量：3",
  "- 稳定目标：72 hours",
  "",
  "## 验证表",
  "",
  "| 项目 | 状态 | 证据 |",
  "| --- | --- | --- |",
  "| PDF 输入 | 通过 | P5_PDF_R5_INPUT_MARKER_24E4712_7C91F0E8A4B2 |",
  "| 工具结果 | 通过 | PDF_TOOL_RESULT_24E4712_R5_7C91F0E8A4B2 |",
  "| 重复操作 | 通过 | 0 |",
  "",
  "## 持续能力",
  "",
  "- 状态恢复",
  "- 单一权威产物",
  "- 下载哈希校验  ",
  "  稳定运行 ✓ / 中文 / Ω",
  "",
  "<!-- PAGE_BREAK -->",
  "",
  "## 第二页复核",
  "",
  "PDF_PAGE_TWO_24E4712_R5_7C91F0E8A4B2",
].join("\n");

const DOCX_EXPECTED = [
  "# 智罗盘 DOCX 真实用户旅程",
  "Browser ChatGPT 作为模型 Provider，Codex Harness 作为唯一语义 Agent。",
  "## 执行摘要",
  "这是一个隔离且无业务副作用的 DOCX 真实用户验收。",
  "## 验证表",
  "| 项目 | 状态 | 证据 |",
  "| --- | --- | --- |",
  "| Provider | 通过 | 浏览器 ChatGPT 只提供模型内容 |",
  "| 工具结果 | 通过 | DOCX_TOOL_RESULT_EE1C8EF_EF547E0A2175 |",
  "| 重复操作 | 通过 | 0 |",
  "## 持续能力",
  "- 持续执行",
  "- 状态恢复",
  "- 下载校验",
  "稳定运行 ✓ / 中文 / Ω",
  "<!-- PAGE_BREAK -->",
  "## 第二页复核",
  "DOCX_PAGE_TWO_EE1C8EF_EF547E0A2175",
].join("\n");

const DOCX_BROWSER_SERIALIZED = [
  "# 智罗盘 DOCX 真实用户旅程  ",
  "Browser ChatGPT 作为模型 Provider，Codex Harness 作为唯一语义 Agent。",
  "", "## 执行摘要", "", "这是一个隔离且无业务副作用的 DOCX 真实用户验收。",
  "", "## 验证表", "", "| 项目 | 状态 | 证据 |", "| --- | --- | --- |",
  "| Provider | 通过 | 浏览器 ChatGPT 只提供模型内容 |",
  "| 工具结果 | 通过 | DOCX_TOOL_RESULT_EE1C8EF_EF547E0A2175 |",
  "| 重复操作 | 通过 | 0 |", "", "## 持续能力", "", "- 持续执行", "- 状态恢复",
  "- 下载校验  ", "  稳定运行 ✓ / 中文 / Ω", "", "<!-- PAGE_BREAK -->", "",
  "## 第二页复核", "", "DOCX_PAGE_TWO_EE1C8EF_EF547E0A2175",
].join("\n");

function docxGoal(): string {
  return [
    "当前任务必须恰好一次调用 shell_command 运行验证命令。",
    "生成且只生成一份 DOCX 文档，文件名必须恰好为“智罗盘_DOCX_真实用户旅程.docx”。",
    "DOCX 页眉必须包含 DOCX_HEADER_EE1C8EF_EF547E0A2175，页脚必须包含 DOCX_FOOTER_EE1C8EF_EF547E0A2175。",
    "最终回答必须逐字等于下面 FINAL_EXACT 的完整 Markdown：",
    "FINAL_EXACT_BEGIN", DOCX_EXPECTED, "FINAL_EXACT_END",
  ].join("\n");
}

function goal(): string {
  return [
    "当前任务必须恰好一次调用 shell_command 运行验证命令。",
    "然后生成且只生成一份 PDF 文档，文件名为“智罗盘_PDF_R5_真实用户旅程.pdf”。PDF 必须由以下完整 Markdown 语义文档生成；最终助手回复也必须返回同一份完整 Markdown 语义内容，不得添加或省略任何字符：",
    EXPECTED,
    "不得修改其他文件；最终 PDF 必须遵循 Workbench 的结构化 PDF 语义文档协议。",
  ].join("\n");
}

function delimitedGoal(): string {
  return [
    "当前任务必须恰好一次调用 shell_command 运行验证命令。",
    "然后生成且只生成一份 PDF 文档，文件名为“智罗盘_PDF_R5_真实用户旅程.pdf”。",
    "最终回答必须逐字等于下面 FINAL_EXACT 的完整 Markdown，不得添加或省略任何字符：",
    "FINAL_EXACT_BEGIN",
    EXPECTED,
    "FINAL_EXACT_END",
    "不得修改其他文件；最终 PDF 必须遵循 Workbench 的结构化 PDF 语义文档协议。",
  ].join("\n");
}

function base(customGoal = goal()) {
  const root = mkdtempSync(join(tmpdir(), "zlp-structured-final-projection-"));
  roots.push(root);
  const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
  databases.push(database);
  const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
  const repository = new MissionRepository(database);
  const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "structured-final-projection", leaseMs: 60_000 });
  const context = recovery.createTurnMission({ conversationId: conversation.id, title: "projection", goal: customGoal,
    cwd: root, threadId: "thread-projection" });
  const artifacts = new ArtifactService(database, join(root, "artifacts"));
  return { root, database, conversation, repository, recovery, context, artifacts };
}

function completeTrustedOperation(item: ReturnType<typeof base>) {
  const mission = item.repository.getMission(item.context.mission.id)!;
  const step = item.repository.listSteps(mission.id).find(value => value.id === mission.currentStepId)!;
  const attempt = item.repository.listAttempts(mission.id).find(value => value.id === step.currentAttemptId)!;
  let operation = item.repository.prepareOperation({ missionId: mission.id, stepId: step.id, attemptId: attempt.id,
    operationKey: `verification-${mission.id}`, toolName: "shell_command", safetyClass: "READ_ONLY",
    operationInput: { command: "bun test .\\journey-verification.test.ts" } }, mission.fencingToken);
  operation = item.repository.transitionOperation(operation.id, "DISPATCHING", mission.fencingToken);
  operation = item.repository.transitionOperation(operation.id, "DISPATCHED", mission.fencingToken);
  return item.repository.transitionOperation(operation.id, "COMPLETED", mission.fencingToken, {
    output: { exitCode: 0, status: "completed", output: "1 pass\n0 fail" },
  });
}

describe("structured FINAL_EXACT serialization projection", () => {
  test("projects frozen DOCX whitespace drift only when native header, footer, and list semantics are bound", async () => {
    const currentGoal = docxGoal();
    const item = base(currentGoal);
    const prepared = item.artifacts.prepare(item.conversation.id, "turn-docx-r7", "docx");
    item.artifacts.bindMission(prepared, item.context.mission.id);
    const completed = await item.artifacts.finishFromAssistant(prepared, DOCX_BROWSER_SERIALIZED, null, currentGoal);
    const contract = item.repository.getAcceptanceContract(item.context.mission.id)!;
    completeTrustedOperation(item);
    const operations = item.repository.listOperations(item.context.mission.id);
    const projection = projectStructuredFinalExactSerialization({ contract,
      candidateFinal: DOCX_BROWSER_SERIALIZED, artifact: completed.record, operations });
    expect(Buffer.byteLength(DOCX_EXPECTED)).toBe(591);
    expect(projection).toMatchObject({ text: DOCX_EXPECTED, artifactId: completed.record.id });
    expect(completed.record.preview).toMatchObject({ headerTexts: ["DOCX_HEADER_EE1C8EF_EF547E0A2175"],
      footerTexts: ["DOCX_FOOTER_EE1C8EF_EF547E0A2175"], listCount: 1, listItemCount: 3,
      structureBinding: { semanticSourceSha256: projection!.semanticSourceSha256 } });
    expect(projectStructuredFinalExactSerialization({ contract, candidateFinal: DOCX_BROWSER_SERIALIZED,
      artifact: { ...completed.record, preview: { ...completed.record.preview!, headerTexts: ["wrong"] } },
      operations })).toBeNull();
    const deterministic = new MissionVerifier(item.repository)
      .verifyDeterministic(item.context.mission.id, item.root, DOCX_EXPECTED);
    expect(deterministic.structuredArtifactSemanticAuthority).toMatchObject({ artifactId: completed.record.id });
  }, 120_000);

  test("projects the frozen R5 Browser whitespace drift only through a verified structured Artifact binding", async () => {
    const item = base();
    const prepared = item.artifacts.prepare(item.conversation.id, "turn-r5", "pdf");
    item.artifacts.bindMission(prepared, item.context.mission.id);
    const completed = await item.artifacts.finishFromAssistant(prepared, BROWSER_SERIALIZED);
    const contract = item.repository.getAcceptanceContract(item.context.mission.id)!;
    completeTrustedOperation(item);
    const projection = projectStructuredFinalExactSerialization({
      contract,
      candidateFinal: BROWSER_SERIALIZED,
      artifact: completed.record,
      operations: item.repository.listOperations(item.context.mission.id),
    });

    expect(projection).toMatchObject({ text: EXPECTED, artifactId: completed.record.id });
    expect(projection?.rawCandidateSha256).not.toBe(projection?.expectedSha256);
    expect(Buffer.from(projection!.text, "utf8")).toEqual(Buffer.from(EXPECTED, "utf8"));
    expect(projectStructuredFinalExactSerialization({
      contract,
      candidateFinal: BROWSER_SERIALIZED.replaceAll("\n", "\r\n"),
      artifact: completed.record,
      operations: item.repository.listOperations(item.context.mission.id),
    })?.text).toBe(EXPECTED);
  }, 120_000);

  test("never projects semantic, order, table, marker, Unicode, type, or binding changes", async () => {
    const item = base();
    const prepared = item.artifacts.prepare(item.conversation.id, "turn-negative", "pdf");
    item.artifacts.bindMission(prepared, item.context.mission.id);
    const completed = await item.artifacts.finishFromAssistant(prepared, EXPECTED);
    const contract = item.repository.getAcceptanceContract(item.context.mission.id)!;
    completeTrustedOperation(item);
    const operations = item.repository.listOperations(item.context.mission.id);
    const mutations = [
      EXPECTED.replace("Compass Delta", "Compass Gamma"),
      EXPECTED.replace("- 状态恢复\n- 单一权威产物", "- 单一权威产物\n- 状态恢复"),
      EXPECTED.replace("| 重复操作 | 通过 | 0 |", "| 重复操作 | 通过 | 1 |"),
      EXPECTED.replace("<!-- PAGE_BREAK -->", "<!-- PAGE BREAK REMOVED -->"),
      EXPECTED.replace("Ω", "Ω"),
      "not a structured document",
    ];
    for (const candidateFinal of mutations) {
      expect(projectStructuredFinalExactSerialization({ contract, candidateFinal, artifact: completed.record,
        operations })).toBeNull();
    }
    expect(projectStructuredFinalExactSerialization({ contract, candidateFinal: BROWSER_SERIALIZED,
      artifact: { ...completed.record, lineage: { ...completed.record.lineage, artifactMissionId: "other-mission" } },
      operations }))
      .toBeNull();
    expect(projectStructuredFinalExactSerialization({ contract, candidateFinal: BROWSER_SERIALIZED,
      artifact: { ...completed.record, verificationStatus: "failed" }, operations })).toBeNull();
    expect(projectStructuredFinalExactSerialization({ contract, candidateFinal: BROWSER_SERIALIZED,
      artifact: completed.record, operations: [] })).toBeNull();
    expect(projectStructuredFinalExactSerialization({ contract, candidateFinal: BROWSER_SERIALIZED,
      artifact: completed.record,
      operations: [{ ...operations[0]!, missionId: "other-mission" }] })).toBeNull();
    expect(projectStructuredFinalExactSerialization({
      contract: { ...contract, requirements: contract.requirements.filter(value => value.type !== "FINAL_EXACT") },
      candidateFinal: BROWSER_SERIALIZED,
      artifact: completed.record,
      operations,
    })).toBeNull();
  }, 120_000);

  test("manager publishes the user-authoritative bytes and records one auditable projection", async () => {
    const root = mkdtempSync(join(tmpdir(), "zlp-structured-final-manager-"));
    roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    databases.push(database);
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "structured-final-manager", leaseMs: 60_000 });
    let calls = 0;
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options: RunTurnOptions,
      emit: (event: CodexJsonEvent) => void | Promise<void>) {
      calls += 1;
      await emit({ type: "thread.started", thread_id: "thread-structured-final-manager" });
      if (calls === 1) {
        const parsed = { modelId: "gpt-5.6-sol", stream: true, options: { reasoning: "high" },
          context: { messages: [], tools: [{ type: "function", name: "shell_command", description: "shell",
            parameters: { type: "object" } }] },
          _rawBody: { model: "gpt-5.6-sol", client_metadata: { "x-codex-turn-metadata": JSON.stringify({
            thread_id: "thread-structured-final-manager", turn_id: "turn-structured-final-manager",
          }) }, input: [] } } as unknown as CodexParsedRequest;
        recovery.prepareToolBatch(parsed, [{ callId: "verify-r5", wireName: "shell_command", freeform: false,
          arguments: { command: "bun test .\\journey-verification.test.ts" } }], "trace-structured-final-manager");
        await emit({ type: "item.started", item: { id: "verify-r5", type: "command_execution",
          command: "bun test .\\journey-verification.test.ts" } });
        await emit({ type: "item.completed", item: { id: "verify-r5", type: "command_execution",
          command: "bun test .\\journey-verification.test.ts", aggregated_output: "1 pass\n0 fail",
          status: "completed", exit_code: 0 } });
      }
      if (options.prompt.includes("independent completion verifier")) {
        const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
        if (!nonce) throw new Error("verifier nonce missing");
        await emit({ type: "item.completed", item: { id: "verifier-r5", type: "agent_message",
          text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>verified</REASON_CODE>`
            + `<GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
      } else {
        await emit({ type: "item.completed", item: { id: `browser-r5-${calls}`, type: "agent_message",
          text: BROWSER_SERIALIZED } });
      }
      await emit({ type: "turn.completed" });
      return { exitCode: 0, threadId: "thread-structured-final-manager", stderr: "", cancelled: false };
    } };
    const artifacts = new ArtifactService(database, join(root, "artifacts"));
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")),
      artifacts, recovery);
    const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/high" });

    await manager.submitTurn(conversation.id, delimitedGoal());
    const started = Date.now();
    while (manager.activeTurnCount() > 0) {
      if (Date.now() - started > 5_000) throw new Error("structured final manager timed out");
      await Bun.sleep(10);
    }

    expect(calls).toBeGreaterThanOrEqual(1);
    expect(calls).toBeLessThanOrEqual(2);
    const mission = repository.latestMissionForConversation(conversation.id)!;
    expect(mission.status).toBe("COMPLETED");
    expect(repository.listOperations(mission.id)).toHaveLength(1);
    expect(database.listArtifacts(conversation.id).filter(record => record.status === "ready")).toHaveLength(1);
    expect(database.listMessages(conversation.id).filter(message => message.eventType === "ASSISTANT")
      .map(message => message.content)).toEqual([EXPECTED]);
    const projections = repository.listCheckpoints(mission.id).filter(checkpoint =>
      (checkpoint.state as { missionEvent?: string }).missionEvent
        === "MISSION_STRUCTURED_FINAL_EXACT_SERIALIZATION_PROJECTED");
    expect(projections).toHaveLength(1);
    expect(projections[0]!.state).toMatchObject({ artifactId: database.listArtifacts(conversation.id)
      .find(record => record.status === "ready")!.id });
    expect(readFileSync(join(root, "workbench.log"), "utf8"))
      .toContain("artifact.structured_final_exact_projected");
  }, 120_000);
});
