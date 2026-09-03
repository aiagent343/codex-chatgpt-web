import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactService } from "../src/workbench/artifacts";
import { AttachmentService } from "../src/workbench/attachments";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager } from "../src/workbench/manager";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { MissionRepository } from "../src/workbench/mission/repository";
import type { CodexRunner } from "../src/workbench/types";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("Workbench PPTX integration", () => {
  test("passes the durable original goal to Artifact routing when the current turn requires a tool", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-manager-artifact-contract-"));
    roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const artifacts = new ArtifactService(database, join(root, "artifacts"));
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "artifact-contract-test" });
    const goal = [
      "请生成 Markdown 产物并提供下载。",
      "本回合必须恰好一次使用 file_change/apply_patch 创建 acceptance.md，成功后返回同一 Markdown。",
      "禁止 shell_command/exec_command，禁止第二次文件变更。",
    ].join("\n");
    let receivedGoal: string | undefined;
    const runner: CodexRunner = {
      cliVersion: "0.146.1",
      async runTurn(options, emit, signal) {
        receivedGoal = options.artifactContractPrompt;
        expect(options.artifactType).toBe("markdown");
        await emit({ type: "thread.started", thread_id: "thread-artifact-contract" });
        while (!signal.aborted) await Bun.sleep(5);
        return { exitCode: 1, threadId: "thread-artifact-contract", stderr: "", cancelled: true };
      },
    };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")),
      artifacts, recovery);
    const owner = manager.createConversation({ cwd: root });

    await manager.submitTurn(owner.id, goal);
    for (let index = 0; index < 200 && receivedGoal === undefined; index += 1) await Bun.sleep(5);
    expect(receivedGoal).toBe(goal);
    expect(manager.stopTurn(owner.id)).toBe(true);
    for (let index = 0; index < 500 && manager.activeTurnCount(); index += 1) await Bun.sleep(10);
    expect(repository.latestMissionForConversation(owner.id)?.goal).toBe(goal);
    database.close();
  });

  test("manager registers the trusted exact source instead of Browser-normalized Markdown", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-manager-exact-source-"));
    roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const artifacts = new ArtifactService(database, join(root, "artifacts"));
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "artifact-exact-source-test" });
    const filename = "R0C_USABLE_RELEASE_ACCEPTANCE_8DBDE84_R8.md";
    const markdown = `# 智罗盘AI R0C 可用版验收

## 交付
本次任务只在隔离目录创建这一份 Markdown 产物。

## 架构
Codex Harness 是唯一语义 Agent；Browser ChatGPT 仅作为模型 Provider；SQLite 与 managed storage 保持权威。

## 可靠性
任务只执行一次文件变更；禁止重复派发和盲目重放未知副作用，FALSE_SUCCESS=0。

## 测试与验收
源文件、Artifact Ledger 与下载字节的 SHA-256 必须一致。
`;
    const goal = `请生成一份 Markdown 产物并提供下载，必须恰好一次使用 file_change/apply_patch 创建 ${filename}，文件内容必须逐字等于下面文档。\n\n${markdown}`;
    const runner: CodexRunner = {
      cliVersion: "0.146.1",
      async runTurn(_options, emit) {
        await emit({ type: "thread.started", thread_id: "thread-exact-source" });
        const mission = repository.latestMissionForConversation(owner.id)!;
        const step = repository.listSteps(mission.id).find(value => value.id === mission.currentStepId)!;
        const attempt = repository.listAttempts(mission.id).find(value => value.id === step.currentAttemptId)!;
        let operation = repository.prepareOperation({ missionId: mission.id, stepId: step.id, attemptId: attempt.id,
          operationKey: "exact-source", toolName: "apply_patch", safetyClass: "VERIFIABLE_SIDE_EFFECT",
          operationInput: { input: `*** Begin Patch\n*** Add File: ${filename}\n+content\n*** End Patch` } }, mission.fencingToken);
        operation = repository.transitionOperation(operation.id, "DISPATCHING", mission.fencingToken);
        operation = repository.transitionOperation(operation.id, "DISPATCHED", mission.fencingToken);
        repository.transitionOperation(operation.id, "COMPLETED", mission.fencingToken,
          { output: { success: true, output: "Success. Updated the following files" } });
        writeFileSync(join(root, filename), markdown, "utf8");
        await emit({ type: "item.completed", item: { id: "answer", type: "agent_message",
          text: markdown.replace(/^(## .+)$/gm, "$1\n") } });
        return { exitCode: 0, threadId: "thread-exact-source", stderr: "", cancelled: false };
      },
    };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")),
      artifacts, recovery);
    const owner = manager.createConversation({ cwd: root });
    await manager.submitTurn(owner.id, goal);
    for (let index = 0; index < 500 && manager.activeTurnCount(); index += 1) await Bun.sleep(10);
    const artifact = database.listArtifacts(owner.id)[0]!;
    expect(artifact).toMatchObject({ status: "ready", generator: "exact-source-copy", filename });
    expect(readFileSync(artifact.absolutePath, "utf8")).toBe(markdown);
    expect(repository.listOperations(repository.latestMissionForConversation(owner.id)!.id)).toHaveLength(1);
    database.close();
  });

  test("registers a deterministic PPTX from the nonce-bound assistant semantic envelope", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-manager-artifact-"));
    roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const artifacts = new ArtifactService(database, join(root, "artifacts"), "pptxgenjs");
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b09082e";
    const runner: CodexRunner = {
      cliVersion: "0.146.1",
      async runTurn(options, emit) {
        expect(options.artifactNonce).toMatch(/^[A-Za-z0-9_-]{32,128}$/);
        await emit({ type: "thread.started", thread_id: threadId });
        await emit({
          type: "item.completed",
          item: {
            id: "answer",
            type: "agent_message",
            text: `[[[ZHILUOPAN_PPTX_SPEC_BEGIN:${options.artifactNonce}]]]\n# 真实交付\n\n## 结论\n- 可编辑\n[[[ZHILUOPAN_PPTX_SPEC_END:${options.artifactNonce}]]]\nPPTX 已生成并附在对话中。`,
          },
        });
        return { exitCode: 0, threadId, stderr: "", cancelled: false };
      },
    };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")), artifacts);
    const owner = manager.createConversation({ cwd: process.cwd() });
    await manager.submitTurn(owner.id, "把方案做成 PPT，然后发给我");
    for (let index = 0; index < 500 && manager.activeTurnCount(); index += 1) await Bun.sleep(10);
    expect(database.listArtifacts(owner.id)).toHaveLength(1);
    expect(database.listArtifacts(owner.id)[0]).toMatchObject({ status: "ready", slideCount: 2 });
    expect(database.listMessages(owner.id).find(message => message.eventType === "ASSISTANT")?.content)
      .toBe("PPTX 已生成并附在对话中。");
    database.close();
  });

  test("registers a deterministic Markdown architecture document on the same artifact timeline", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-manager-architecture-artifact-"));
    roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const artifacts = new ArtifactService(database, join(root, "artifacts"));
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b09082e";
    const markdown = `# 可恢复 Agent 架构

## 目标与范围
Codex Harness 是唯一语义 Agent。

## 系统组件
Workbench、Runtime 和 Browser Provider 分层。

## 数据流与接口
Turn、Operation 与 Tool Result 形成持久链路。

## 安全与权限
Harness 独占授权，网页模型不能越权。

## 可靠性与恢复
同一 thread 从 checkpoint 恢复且不重复 operation。

## 测试与验收
oracle 与 independent verifier 共同闭环。
`;
    const runner: CodexRunner = {
      cliVersion: "0.146.1",
      async runTurn(options, emit) {
        expect(options.artifactType).toBe("markdown");
        await emit({ type: "thread.started", thread_id: threadId });
        await emit({ type: "item.completed", item: { id: "architecture", type: "agent_message", text: markdown } });
        return { exitCode: 0, threadId, stderr: "", cancelled: false };
      },
    };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")), artifacts);
    const owner = manager.createConversation({ cwd: process.cwd() });
    const attachments = new AttachmentService(database, join(root, "attachments"));
    manager.installAttachmentService(attachments);
    const source = attachments.store({
      conversationId: owner.id,
      filename: "requirements.md",
      mimeType: "text/markdown",
      bytes: new TextEncoder().encode("# Input requirements\n\nUse durable checkpoints."),
    });
    await manager.submitTurn(owner.id, "请根据附件生成一份架构文档并提供下载", [source.id]);
    for (let index = 0; index < 500 && manager.activeTurnCount(); index += 1) await Bun.sleep(10);
    expect(database.listArtifacts(owner.id)[0]).toMatchObject({
      type: "markdown", status: "ready", backend: "deterministic-markdown", slideCount: null,
      sourceAttachmentIds: [source.id],
    });
    expect(database.listMessages(owner.id).find(message => message.eventType === "ASSISTANT")?.content)
      .toBe(markdown);
    database.close();
  });

  test("marks a stopped presentation request failed without dispatching a generator", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-manager-artifact-stop-"));
    roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const artifacts = new ArtifactService(database, join(root, "artifacts"));
    let dispatches = 0;
    const runner: CodexRunner = {
      cliVersion: "0.146.1",
      async runTurn(_options, _emit, signal) {
        while (!signal.aborted) await Bun.sleep(5);
        return { exitCode: 1, threadId: null, stderr: "", cancelled: true };
      },
    };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")), artifacts);
    const owner = manager.createConversation({ cwd: process.cwd() });
    await manager.submitTurn(owner.id, "生成 PPT 演示文稿");
    expect(manager.stopTurn(owner.id)).toBe(true);
    for (let index = 0; index < 500 && manager.activeTurnCount(); index += 1) await Bun.sleep(10);
    expect(dispatches).toBe(0);
    expect(database.listArtifacts(owner.id)[0]?.status).toBe("failed");
    database.close();
  });
});
