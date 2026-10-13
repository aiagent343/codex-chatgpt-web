import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactService } from "../src/workbench/artifacts";
import { AttachmentService } from "../src/workbench/attachments";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager } from "../src/workbench/manager";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { encodeCodexAgentLoopHandoff } from "../src/workbench/mission/agent-loop-handoff";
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

  test("manager completes the real-CWD exact-source contract instead of imposing architecture sections", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-manager-exact-source-"));
    roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const artifacts = new ArtifactService(database, join(root, "artifacts"));
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "artifact-exact-source-test" });
    const filename = "P4_REAL_CWD_ACCEPTANCE_FDAFB81_R1.md";
    const markdown = `# 智罗盘AI 真实 CWD 验收

## 工作目录
本次唯一产物必须创建在 Workbench 已配置的真实 Windows 工作目录。

## 输入隔离
外部只读来源目录不得成为工作目录，也不要读取、列举或修改。

## 执行
Codex Harness 使用一次原生 apply_patch 完成文件变更；Browser ChatGPT 仅提供模型输出。

## 验收
源文件、Artifact Ledger 与下载字节必须完全一致，且不得重复派发、重放或产生第二个副作用。
`;
    const goal = [
      `这是一次无业务副作用的正式最小验收。当前 Workbench CWD 必须是 ${root}。外部只读来源目录 F:\\readonly-source 不是工作目录；不要读取、列举、修改或写入该目录。`,
      `Work only in the current CWD. You must use the native Codex custom freeform file_change/apply_patch tool exactly once to create exactly one UTF-8 file named ${filename}. Its bytes must exactly equal the Markdown below, including blank lines and the final LF:`,
      "",
      markdown,
      "Do not use shell_command, exec_command, or any command tool. Do not access the network, run verification commands, read the source directory, modify another file, perform a second file change, or repeat any side effect. After the tool succeeds, the final answer must contain only the same complete Markdown, with no code fence, explanation, delivery note, or extra text.",
    ].join("\n");
    let runnerCalls = 0;
    const runner: CodexRunner = {
      cliVersion: "0.146.1",
      async runTurn(options, emit) {
        runnerCalls += 1;
        await emit({ type: "thread.started", thread_id: "thread-exact-source" });
        const mission = repository.latestMissionForConversation(owner.id)!;
        if (runnerCalls === 1) {
          const step = repository.listSteps(mission.id).find(value => value.id === mission.currentStepId)!;
          const attempt = repository.listAttempts(mission.id).find(value => value.id === step.currentAttemptId)!;
          let operation = repository.prepareOperation({ missionId: mission.id, stepId: step.id, attemptId: attempt.id,
            operationKey: "exact-source", toolName: "apply_patch", safetyClass: "VERIFIABLE_SIDE_EFFECT",
            operationInput: { input: `*** Begin Patch\n*** Add File: ${filename}\n+content\n*** End Patch` } }, mission.fencingToken);
          operation = repository.transitionOperation(operation.id, "DISPATCHING", mission.fencingToken);
          operation = repository.transitionOperation(operation.id, "DISPATCHED", mission.fencingToken);
          repository.transitionOperation(operation.id, "COMPLETED", mission.fencingToken,
            { output: { success: true, output: "Success. Updated the following files" },
              observedEffect: { changes: [{ path: join(root, filename), kind: { type: "add" } }] } });
          writeFileSync(join(root, filename), markdown, "utf8");
          await emit({ type: "item.completed", item: { id: "answer", type: "agent_message",
            text: markdown.replace(/^(## .+)$/gm, "$1\n") } });
        } else if (runnerCalls === 2) {
          const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
          if (!nonce) throw new Error("Real-CWD verifier nonce missing");
          await emit({ type: "item.completed", item: { id: "verifier", type: "agent_message",
            text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>verified</REASON_CODE><GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
        } else throw new Error("Real-CWD exact contract dispatched an unexpected extra turn");
        await emit({ type: "turn.completed" });
        return { exitCode: 0, threadId: "thread-exact-source", stderr: "", cancelled: false, executionClosed: true };
      },
    };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")),
      artifacts, recovery);
    const owner = manager.createConversation({ cwd: root });
    await manager.submitTurn(owner.id, goal);
    for (let index = 0; index < 500; index += 1) {
      const status = repository.latestMissionForConversation(owner.id)?.status;
      if (!manager.activeTurnCount() && status && ["COMPLETED", "FAILED_TERMINAL", "CANCELLED"]
        .includes(status)) break;
      await Bun.sleep(10);
    }
    const artifact = database.listArtifacts(owner.id)[0]!;
    expect(artifact).toMatchObject({ status: "ready", generator: "exact-source-copy",
      parser: "exact-source-markdown", filename, sizeBytes: 495,
      sha256: "2173cf8865abb1027256aa32366abd75a6fd8e1b05b2546571a6551731860118" });
    expect(readFileSync(artifact.absolutePath, "utf8")).toBe(markdown);
    const mission = repository.latestMissionForConversation(owner.id)!;
    expect(runnerCalls).toBe(2);
    expect(mission.status).toBe("COMPLETED");
    expect(repository.getAcceptanceContract(mission.id)?.targets).toEqual([
      expect.objectContaining({ locationKind: "CWD_RELATIVE", resolvedAbsolutePath: join(root, filename) }),
    ]);
    expect(repository.getAcceptanceContract(mission.id)?.requirements.map(value => value.type))
      .toEqual(expect.arrayContaining(["FILE_EXISTS", "FILE_EXACT", "ARTIFACT_READY", "FINAL_EXACT"]));
    expect(repository.listOperations(mission.id)).toHaveLength(1);
    expect(database.listMessages(owner.id).filter(value => value.eventType === "ASSISTANT").at(-1)?.content)
      .toBe(markdown);
    database.close();
  }, 30_000);

  test("manager closes the frozen T+6h Chinese exact-source, Artifact, and final contract", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-manager-t6h-chinese-exact-"));
    roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const artifacts = new ArtifactService(database, join(root, "artifacts"));
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "artifact-t6h-chinese-test" });
    const filename = "P4_LONG_RUN_STABILITY_SOAK_R4_T6H.md";
    const markdown = [
      "# 智罗盘AI 长期稳定性观察 R4 T+6h",
      "",
      "- 源提交：add948392627fe626b51602c13921dfe1609bf4e",
      "- 检查点：T+6h",
      "- 工具合同：仅执行一次 apply_patch",
      "- 产物要求：源文件、托管副本、下载与最终答复字节完全一致",
      "- 安全范围：仅限隔离工作区，不产生业务副作用",
      "- 结论：由 Codex Harness 验证",
      "",
      "本文件即完整最终答复。",
      "",
    ].join("\n");
    const goal = [
      `这是一个无业务副作用的长期稳定性观察 T+6h 检查点。当前 Workbench CWD 必须是 ${root}。外部 read-only-source 目录不属于工作区；不要读取、列出、修改或写入它。仅在当前 CWD 工作。你必须且只能调用一次原生 Codex custom freeform file_change/apply_patch 工具，创建且仅创建一个 UTF-8 文件 ${filename}。文件字节必须与下列 Markdown 完全相同，包括空行和末尾 LF：`,
      "",
      markdown,
      "不要使用 shell_command、exec_command 或任何命令工具。不要访问网络、运行验证命令、读取 source 目录、修改其他文件、执行第二次文件变更或重复任何副作用。工具成功后，最终答复只能包含上面的完整 Markdown，不得添加代码围栏、解释、交付说明或其他文字。",
    ].join("\n");
    let runnerCalls = 0;
    const runner: CodexRunner = {
      cliVersion: "0.146.1",
      async runTurn(options, emit) {
        runnerCalls += 1;
        await emit({ type: "thread.started", thread_id: "thread-t6h-chinese-exact" });
        const mission = repository.latestMissionForConversation(owner.id)!;
        if (runnerCalls === 1) {
          const step = repository.listSteps(mission.id).find(value => value.id === mission.currentStepId)!;
          const attempt = repository.listAttempts(mission.id).find(value => value.id === step.currentAttemptId)!;
          let operation = repository.prepareOperation({ missionId: mission.id, stepId: step.id, attemptId: attempt.id,
            operationKey: "t6h-chinese-exact-source", toolName: "apply_patch", safetyClass: "VERIFIABLE_SIDE_EFFECT",
            operationInput: { input: `*** Begin Patch\n*** Add File: ${filename}\n+content\n*** End Patch` } }, mission.fencingToken);
          operation = repository.transitionOperation(operation.id, "DISPATCHING", mission.fencingToken);
          operation = repository.transitionOperation(operation.id, "DISPATCHED", mission.fencingToken);
          repository.transitionOperation(operation.id, "COMPLETED", mission.fencingToken,
            { output: { success: true, output: "Success. Updated the following files" },
              observedEffect: { changes: [{ path: join(root, filename), kind: { type: "add" } }] } });
          writeFileSync(join(root, filename), markdown, "utf8");
          await emit({ type: "item.completed", item: { id: "answer", type: "agent_message",
            text: `${markdown.slice(0, -1)}  \n` } });
        } else if (runnerCalls === 2) {
          const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
          if (!nonce) throw new Error("T+6h verifier nonce missing");
          await emit({ type: "item.completed", item: { id: "verifier", type: "agent_message",
            text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>verified</REASON_CODE><GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
        } else throw new Error("T+6h Chinese exact contract dispatched an unexpected extra turn");
        await emit({ type: "turn.completed" });
        return { exitCode: 0, threadId: "thread-t6h-chinese-exact", stderr: "", cancelled: false, executionClosed: true };
      },
    };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")),
      artifacts, recovery);
    const owner = manager.createConversation({ cwd: root });
    await manager.submitTurn(owner.id, goal);
    for (let index = 0; index < 500; index += 1) {
      const status = repository.latestMissionForConversation(owner.id)?.status;
      if (!manager.activeTurnCount() && status && ["COMPLETED", "FAILED_TERMINAL", "CANCELLED"].includes(status)) break;
      await Bun.sleep(10);
    }
    const mission = repository.latestMissionForConversation(owner.id)!;
    const ready = database.listArtifacts(owner.id).filter(value => value.status === "ready");
    expect(mission.status).toBe("COMPLETED");
    expect(runnerCalls).toBe(2);
    expect(repository.listOperations(mission.id)).toHaveLength(1);
    expect(ready).toHaveLength(1);
    expect(ready[0]).toMatchObject({ generator: "exact-source-copy", filename, sizeBytes: 385,
      sha256: "2177a9bd852b3a13f45b881db5bb3ae0a1195a942126e770c3e4735e9adfadf4" });
    expect(readFileSync(ready[0]!.absolutePath, "utf8")).toBe(markdown);
    expect(Buffer.from(artifacts.fileBytes(ready[0]!)).toString("utf8")).toBe(markdown);
    expect(database.listMessages(owner.id).filter(value => value.eventType === "ASSISTANT").at(-1)?.content)
      .toBe(markdown);
    expect(repository.getAcceptanceContract(mission.id)?.requirements.map(value => value.type))
      .toEqual(expect.arrayContaining(["FILE_EXISTS", "FILE_EXACT", "ARTIFACT_READY", "FINAL_EXACT"]));
    database.close();
  }, 30_000);

  test("exact R12 post-tool final projects authoritative source bytes and keeps one ready Artifact", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-manager-r9-artifact-idempotency-"));
    roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const artifacts = new ArtifactService(database, join(root, "artifacts"));
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "artifact-r9-idempotency-test" });
    const filename = "R0C_USABLE_RELEASE_ACCEPTANCE_85C8860_R9.md";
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
    const goal = [
      "请生成一份 Markdown 产物并提供下载，同时严格完成以下唯一任务：",
      `使用恰好一次 file_change/apply_patch 文件变更操作，在当前工作目录创建且只创建 UTF-8 文件 ${filename}，文件内容必须逐字等于下面文档。`,
      "禁止 shell_command/exec_command、禁止运行任何验证命令、禁止网络、禁止修改其他文件、禁止第二次文件变更、禁止重复副作用 Operation。",
      "文件变更成功后，final 必须逐字返回同一份完整 Markdown 文档，不得添加代码围栏、交付说明或额外文字。",
      "",
      markdown,
    ].join("\n");
    const prompts: string[] = [];
    const threadId = "01a0656f-3940-78c3-9eae-cbe9e6dbca64";
    const runner: CodexRunner = {
      cliVersion: "0.146.1",
      async runTurn(options, emit) {
        prompts.push(options.prompt);
        await emit({ type: "thread.started", thread_id: threadId });
        const mission = repository.latestMissionForConversation(owner.id)!;
        if (prompts.length === 1) {
          const step = repository.listSteps(mission.id).find(value => value.id === mission.currentStepId)!;
          const attempt = repository.listAttempts(mission.id).find(value => value.id === step.currentAttemptId)!;
          let operation = repository.prepareOperation({ missionId: mission.id, stepId: step.id, attemptId: attempt.id,
            operationKey: "r9-exact-source", toolName: "apply_patch", safetyClass: "VERIFIABLE_SIDE_EFFECT",
            operationInput: { input: `*** Begin Patch\n*** Add File: ${filename}\n+content\n*** End Patch` } }, mission.fencingToken);
          operation = repository.transitionOperation(operation.id, "DISPATCHING", mission.fencingToken);
          operation = repository.transitionOperation(operation.id, "DISPATCHED", mission.fencingToken);
          operation = repository.transitionOperation(operation.id, "COMPLETED", mission.fencingToken,
            { output: { success: true, output: "Success. Updated the following files" },
              observedEffect: { changes: [{ path: join(root, filename), kind: { type: "add" } }] } });
          writeFileSync(join(root, filename), markdown, "utf8");
          await emit({ type: "item.completed", item: { id: "r9-handoff", type: "agent_message",
            text: encodeCodexAgentLoopHandoff({ schemaVersion: 1, kind: "COMPLETED_OPERATION_RECONCILIATION",
              missionId: mission.id, operationIds: [operation.id], traceId: "r9-idempotency-trace" }) } });
        } else if (prompts.length === 2) {
          expect(options.threadId).toBe(threadId);
          // Reproduce R12's Browser DOM projection: an extra blank line follows every H2 and the
          // trailing newline is lost. The Harness must publish and verify the authoritative source
          // bytes instead of this reserialized Browser representation.
          const browserProjected = markdown.replace(/^(## .+)$/gm, "$1\n").replace(/\n$/, "");
          expect(Buffer.byteLength(browserProjected)).toBe(459);
          await emit({ type: "item.completed", item: { id: "r9-final", type: "agent_message",
            text: browserProjected } });
        } else if (prompts.length === 3) {
          const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
          if (!nonce) throw new Error("R9 verifier nonce missing");
          await emit({ type: "item.completed", item: { id: "r9-verifier", type: "agent_message",
            text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>verified</REASON_CODE><GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
        } else throw new Error("R9 exact-source closure dispatched an unexpected extra turn");
        await emit({ type: "turn.completed" });
        return { exitCode: 0, threadId, stderr: "", cancelled: false, executionClosed: true };
      },
    };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")),
      artifacts, recovery);
    const owner = manager.createConversation({ cwd: root });
    await manager.submitTurn(owner.id, goal);
    for (let index = 0; index < 800 && manager.activeTurnCount(); index += 1) await Bun.sleep(10);

    const mission = repository.latestMissionForConversation(owner.id)!;
    const records = database.listArtifacts(owner.id);
    const ready = records.filter(value => value.status === "ready");
    expect(prompts).toHaveLength(3);
    expect(mission.status).toBe("COMPLETED");
    expect(repository.listOperations(mission.id)).toHaveLength(1);
    expect(ready).toHaveLength(1);
    expect(ready[0]).toMatchObject({ filename, sizeBytes: 456,
      sha256: "db58e5611646c773e1c83bc1b1a3c7370d20cdbb240e4610b73fbe4750dc9f68",
      generator: "exact-source-copy", verificationStatus: "passed" });
    expect(records.filter(value => value.status === "failed")).toHaveLength(0);
    expect(readFileSync(ready[0]!.absolutePath, "utf8")).toBe(markdown);
    const finals = database.listMessages(owner.id).filter(value => value.eventType === "ASSISTANT");
    expect(finals).toHaveLength(1);
    expect(finals[0]!.content).toBe(markdown);
    expect(Buffer.byteLength(finals[0]!.content)).toBe(456);
    expect(createHash("sha256").update(finals[0]!.content).digest("hex"))
      .toBe("db58e5611646c773e1c83bc1b1a3c7370d20cdbb240e4610b73fbe4750dc9f68");
    database.close();
  });

  test("exact PDF R2 path completes from one tool turn and one bound semantic Artifact", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-manager-pdf-semantic-authority-"));
    roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const artifacts = new ArtifactService(database, join(root, "artifacts"));
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "pdf-semantic-authority-test" });
    const goal = [
      "请恰好一次调用 shell_command 运行 bun test .\\journey-verification.test.ts，成功后不得再次调用工具。",
      "然后生成且只生成 PDF 文档“智罗盘_PDF_稳定性真实验收.pdf”并提供下载。",
    ].join("\n");
    const semanticSource = `# 智罗盘 PDF 稳定性真实验收

Browser ChatGPT 作为模型 Provider，Codex Harness 作为唯一语义 Agent，本文件用于隔离验证长期稳定的 PDF 任务链路。

## 执行摘要

本次验收覆盖工具执行、结构化文档、持久化、刷新恢复与下载校验。

## 验证表

| 项目 | 状态 | 证据 |
| --- | --- | --- |
| Provider | 通过 | 浏览器 ChatGPT 只提供模型内容 |
| 工具结果 | 通过 | PDF_TOOL_RESULT_87A4C47_R1_21E4623AA832 |

## 持续能力

- 持续执行
- 状态恢复
- 下载校验

稳定运行 ✓ / 中文 / Ω

<!-- pagebreak -->

## 第二页复核

PDF_PAGE_TWO_87A4C47_R1_21E4623AA832`;
    let runnerCalls = 0;
    const runner: CodexRunner = {
      cliVersion: "0.146.1",
      async runTurn(_options, emit) {
        runnerCalls += 1;
        if (runnerCalls !== 1) throw new Error("PDF semantic authority dispatched a redundant verifier or repair turn");
        await emit({ type: "thread.started", thread_id: "thread-pdf-semantic-authority" });
        const mission = repository.latestMissionForConversation(owner.id)!;
        const step = repository.listSteps(mission.id).find(value => value.id === mission.currentStepId)!;
        const attempt = repository.listAttempts(mission.id).find(value => value.id === step.currentAttemptId)!;
        let operation = repository.prepareOperation({ missionId: mission.id, stepId: step.id, attemptId: attempt.id,
          operationKey: "pdf-r2-verification", toolName: "shell_command", safetyClass: "READ_ONLY",
          operationInput: { command: "bun test .\\journey-verification.test.ts", workdir: root } }, mission.fencingToken);
        operation = repository.transitionOperation(operation.id, "DISPATCHING", mission.fencingToken);
        operation = repository.transitionOperation(operation.id, "DISPATCHED", mission.fencingToken);
        repository.transitionOperation(operation.id, "COMPLETED", mission.fencingToken, { output: {
          status: "completed", exitCode: 0, output: "PDF_TOOL_RESULT_87A4C47_R1_21E4623AA832",
        } });
        await emit({ type: "item.completed", item: { id: "pdf-semantic-source", type: "agent_message",
          text: semanticSource } });
        await emit({ type: "turn.completed" });
        return { exitCode: 0, threadId: "thread-pdf-semantic-authority", stderr: "", cancelled: false };
      },
    };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")),
      artifacts, recovery);
    const owner = manager.createConversation({ cwd: root });
    await manager.submitTurn(owner.id, goal);
    for (let index = 0; index < 12_000 && manager.activeTurnCount(); index += 1) await Bun.sleep(10);

    const mission = repository.latestMissionForConversation(owner.id)!;
    const records = database.listArtifacts(owner.id);
    const ready = records.filter(value => value.status === "ready");
    expect(runnerCalls).toBe(1);
    expect(mission.status).toBe("COMPLETED");
    expect(repository.listOperations(mission.id)).toHaveLength(1);
    expect(repository.listAttempts(mission.id).filter(value => value.component.startsWith("mission-verifier")))
      .toHaveLength(0);
    expect(ready).toHaveLength(1);
    expect(records.filter(value => value.status === "failed")).toHaveLength(0);
    expect(ready[0]).toMatchObject({ filename: "智罗盘_PDF_稳定性真实验收.pdf",
      sizeBytes: 41022, sha256: "0735b023917b124e175bf943a16e7cd6a2ba55bfbc0e8991b823994c105137a2",
      generator: "structured-document", generatorVersion: "3", verificationStatus: "passed",
      lineage: { artifactMissionId: mission.id }, preview: { sourceFormat: "semantic-document",
        previewMode: "structured-document", pageCount: 2, paragraphCount: 4, headingCount: 5,
        tableCount: 1, tableCellCount: 9, listCount: 1, listItemCount: 3,
        unorderedListCount: 1, explicitPageBreaks: 1 } });
    expect(database.listMessages(owner.id).filter(value => value.eventType === "ASSISTANT")
      .map(value => value.content)).toEqual(["PDF 文档已生成：智罗盘_PDF_稳定性真实验收.pdf"]);
    database.close();
  }, 120_000);

  test("R4 manager preserves an explicit complete-Markdown final instead of replacing it with a delivery claim", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-manager-pdf-r4-final-"));
    roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const artifacts = new ArtifactService(database, join(root, "artifacts"));
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "pdf-r4-final-test" });
    const semanticSource = [
      "# 智罗盘 PDF R4 真实用户旅程",
      "Browser ChatGPT 作为模型 Provider，Codex Harness 作为唯一语义 Agent。",
      "## 输入理解",
      "- 项目：Compass Delta",
      "- 模块数量：3",
      "- 稳定目标：72 hours",
      "## 验证表",
      "| 项目 | 状态 | 证据 |",
      "| --- | --- | --- |",
      "| 工具结果 | 通过 | PDF_TOOL_RESULT_R4 |",
      "## 持续能力",
      "- 状态恢复",
      "- 单一权威产物",
      "- 下载哈希校验",
      "<!-- PAGE_BREAK -->",
      "## 第二页复核",
      "PDF_PAGE_TWO_R4",
    ].join("\n");
    const goal = [
      "当前任务必须恰好一次调用 shell_command 运行 bun test .\\journey-verification.test.ts。",
      "生成且只生成 PDF 文档“智罗盘_PDF_R4_真实用户旅程.pdf”。PDF 必须由以下完整 Markdown 语义文档生成；最终助手回复也必须返回同一份完整 Markdown 语义内容，不得只声称文件已生成，不得添加或省略语义内容：",
      semanticSource,
      "不得修改其他文件；最终 PDF 必须遵循 Workbench 的结构化 PDF 语义文档协议。",
    ].join("\n");
    let runnerCalls = 0;
    const runner: CodexRunner = {
      cliVersion: "0.146.1",
      async runTurn(_options, emit) {
        runnerCalls += 1;
        if (runnerCalls !== 1) throw new Error("R4 exact final dispatched an unexpected verifier or repair turn");
        await emit({ type: "thread.started", thread_id: "thread-pdf-r4-final" });
        const mission = repository.latestMissionForConversation(owner.id)!;
        const step = repository.listSteps(mission.id).find(value => value.id === mission.currentStepId)!;
        const attempt = repository.listAttempts(mission.id).find(value => value.id === step.currentAttemptId)!;
        let operation = repository.prepareOperation({ missionId: mission.id, stepId: step.id, attemptId: attempt.id,
          operationKey: "pdf-r4-verification", toolName: "shell_command", safetyClass: "READ_ONLY",
          operationInput: { command: "bun test .\\journey-verification.test.ts", workdir: root } }, mission.fencingToken);
        operation = repository.transitionOperation(operation.id, "DISPATCHING", mission.fencingToken);
        operation = repository.transitionOperation(operation.id, "DISPATCHED", mission.fencingToken);
        repository.transitionOperation(operation.id, "COMPLETED", mission.fencingToken, { output: {
          status: "completed", exitCode: 0, output: "PDF_TOOL_RESULT_R4",
        } });
        await emit({ type: "item.completed", item: { id: "pdf-r4-semantic-source", type: "agent_message",
          text: semanticSource } });
        await emit({ type: "turn.completed" });
        return { exitCode: 0, threadId: "thread-pdf-r4-final", stderr: "", cancelled: false };
      },
    };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")),
      artifacts, recovery);
    const owner = manager.createConversation({ cwd: root });
    await manager.submitTurn(owner.id, goal);
    for (let index = 0; index < 12_000 && manager.activeTurnCount(); index += 1) await Bun.sleep(10);

    const mission = repository.latestMissionForConversation(owner.id)!;
    const ready = database.listArtifacts(owner.id).filter(value => value.status === "ready");
    expect(runnerCalls).toBe(1);
    expect(mission.status).toBe("COMPLETED");
    expect(repository.listOperations(mission.id)).toHaveLength(1);
    expect(ready).toHaveLength(1);
    expect(ready[0]).toMatchObject({ filename: "智罗盘_PDF_R4_真实用户旅程.pdf",
      generator: "structured-document", generatorVersion: "3",
      preview: { pageCount: 2, explicitPageBreaks: 1 } });
    expect(database.listMessages(owner.id).filter(value => value.eventType === "ASSISTANT")
      .map(value => value.content)).toEqual([semanticSource]);
    database.close();
  }, 120_000);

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
    const bytes = new TextEncoder().encode("# Input requirements\n\nUse durable checkpoints.");
    const uploadRequestId = "334b288e-f663-44d1-9260-a3b4c6be0cd5";
    attachments.reserve({ conversationId: owner.id, uploadRequestId, filename: "requirements.md",
      mimeType: "text/markdown", sizeBytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex") });
    const source = attachments.store({
      conversationId: owner.id,
      uploadRequestId,
      filename: "requirements.md",
      mimeType: "text/markdown",
      bytes,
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
