import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager, modelVerifierAutoCompactTokenLimit } from "../src/workbench/manager";
import { encodeCodexAgentLoopHandoff } from "../src/workbench/mission/agent-loop-handoff";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { MissionRepository } from "../src/workbench/mission/repository";
import { MissionJournalFlusher } from "../src/workbench/mission/journal";
import { MissionRecoveryCoordinator } from "../src/workbench/mission/recovery";
import { AutonomousModeController } from "../src/workbench/autonomous/controller";
import type { CodexJsonEvent, CodexRunResult, CodexRunner, RunTurnOptions } from "../src/workbench/types";
import { DurableWorkTurnCoordinator } from "../src/workbench/runtime/durable-work-turn";
import { ArtifactService } from "../src/workbench/artifacts";

type Script = (options: RunTurnOptions, emit: (event: CodexJsonEvent) => Promise<void>, signal: AbortSignal) => Promise<CodexRunResult>;

class ScriptedRunner implements CodexRunner {
  cliVersion = "0.146.1";
  calls: RunTurnOptions[] = [];
  constructor(private readonly scripts: Script[]) {}
  async runTurn(options: RunTurnOptions, onEvent: (event: CodexJsonEvent) => void | Promise<void>, signal: AbortSignal) {
    this.calls.push(options);
    const script = this.scripts.shift();
    if (!script) throw new Error("No scripted turn remains");
    return script(options, async event => { await onEvent(event); }, signal);
  }
}

const temporaryDirectories: string[] = [];
afterEach(() => {
  for (const path of temporaryDirectories.splice(0)) {
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function harness(runner: CodexRunner) {
  const path = mkdtempSync(join(tmpdir(), "cww-manager-"));
  temporaryDirectories.push(path);
  const database = new WorkbenchDatabase(join(path, "workbench.sqlite"));
  const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(path, "workbench.log")));
  return { database, manager };
}

async function waitFor(predicate: () => boolean, timeout = 2_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error("Timed out waiting for Workbench state");
    await Bun.sleep(10);
  }
}

function completed(threadId: string, answer: string): Script {
  return async (_options, emit) => {
    await emit({ type: "thread.started", thread_id: threadId });
    await emit({ type: "turn.started" });
    await emit({ type: "item.completed", item: { id: "answer", type: "agent_message", text: answer } });
    await emit({ type: "turn.completed" });
    return { exitCode: 0, threadId, stderr: "", cancelled: false };
  };
}

describe("ConversationManager", () => {
  test("model route is authoritative for Workbench effort and normalizes legacy mismatches", async () => {
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b09082e";
    const runner = new ScriptedRunner([completed(threadId, "normalized")]);
    const { database, manager } = harness(runner);
    expect(() => manager.createConversation({
      cwd: process.cwd(), model: "chatgpt-web/medium", effort: "high",
    })).toThrow("expected medium");
    const legacy = database.createConversation({
      cwd: process.cwd(), model: "chatgpt-web/high", effort: "medium",
    });
    await manager.submitTurn(legacy.id, "normalize then run");
    await waitFor(() => manager.activeTurnCount() === 0);
    expect(runner.calls[0]).toMatchObject({ model: "chatgpt-web/high", effort: "high" });
    expect(database.getConversation(legacy.id)?.effort).toBe("high");
    database.close();
  });

  test("first user goal with one explicit existing workspace overrides a stale conversation CWD", async () => {
    const stale = mkdtempSync(join(tmpdir(), "cww-stale-selected-"));
    const target = mkdtempSync(join(tmpdir(), "cww-explicit-target-"));
    temporaryDirectories.push(stale, target);
    const runner = new ScriptedRunner([async (options, emit) => {
      expect(options.cwd).toBe(target);
      await emit({ type: "thread.started", thread_id: "thread-explicit-cwd" });
      await emit({ type: "item.completed", item: { id: "answer", type: "agent_message", text: "done" } });
      await emit({ type: "turn.completed" });
      return { exitCode: 0, threadId: "thread-explicit-cwd", stderr: "", cancelled: false };
    }]);
    const { database, manager } = harness(runner);
    const conversation = manager.createConversation({ cwd: stale });
    await manager.submitTurn(conversation.id, `工作目录为 ${target}，请只读检查。`);
    await waitFor(() => manager.activeTurnCount() === 0);
    expect(database.getConversation(conversation.id)?.cwd).toBe(target);
    database.close();
  });

  test("first read-only goal with an unlabelled path preserves the configured conversation CWD", async () => {
    const configured = mkdtempSync(join(tmpdir(), "cww-configured-cwd-"));
    const target = mkdtempSync(join(tmpdir(), "cww-unlabelled-target-"));
    temporaryDirectories.push(configured, target);
    const runner = new ScriptedRunner([async (options, emit) => {
      expect(options.cwd).toBe(configured);
      await emit({ type: "thread.started", thread_id: "thread-unlabelled-read-only-cwd" });
      await emit({ type: "item.completed", item: { id: "answer", type: "agent_message", text: "done" } });
      await emit({ type: "turn.completed" });
      return { exitCode: 0, threadId: "thread-unlabelled-read-only-cwd", stderr: "", cancelled: false };
    }]);
    const { database, manager } = harness(runner);
    const conversation = manager.createConversation({ cwd: configured });
    await manager.submitTurn(conversation.id, `检查 ${target}，只读完成。`);
    await waitFor(() => manager.activeTurnCount() === 0);
    expect(database.getConversation(conversation.id)?.cwd).toBe(configured);
    database.close();
  });

  test("resumes the true Codex thread and preserves a continuity marker", async () => {
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b09082e";
    const marker = "JDCLOUD_CONTINUITY_82731";
    const runner = new ScriptedRunner([
      completed(threadId, `I will remember ${marker}.`),
      async (options, emit) => {
        expect(options.threadId).toBe(threadId);
        await emit({ type: "thread.started", thread_id: threadId });
        await emit({ type: "item.completed", item: { id: "answer-2", type: "agent_message", text: marker } });
        await emit({ type: "turn.completed" });
        return { exitCode: 0, threadId, stderr: "", cancelled: false };
      },
    ]);
    const { database, manager } = harness(runner);
    const conversation = manager.createConversation({ cwd: process.cwd() });
    await manager.submitTurn(conversation.id, `Remember ${marker}`);
    await waitFor(() => manager.activeTurnCount() === 0);
    await manager.submitTurn(conversation.id, "What marker did I give you?");
    await waitFor(() => manager.activeTurnCount() === 0);
    expect(runner.calls[1]?.threadId).toBe(threadId);
    expect(database.listMessages(conversation.id).filter(message => message.eventType === "ASSISTANT").at(-1)?.content).toBe(marker);
    database.close();
  });

  test("keeps two conversations isolated by distinct thread ids", async () => {
    const firstId = "019ff0ab-30ef-7220-af3d-2d5c0b09082e";
    const secondId = "019ff0ab-30ef-7220-af3d-2d5c0b09082f";
    const runner = new ScriptedRunner([completed(firstId, "AAA111"), completed(secondId, "BBB222")]);
    const { database, manager } = harness(runner);
    const a = manager.createConversation({ cwd: process.cwd() });
    const b = manager.createConversation({ cwd: process.cwd() });
    await manager.submitTurn(a.id, "AAA111");
    await waitFor(() => manager.activeTurnCount() === 0);
    await manager.submitTurn(b.id, "BBB222");
    await waitFor(() => manager.activeTurnCount() === 0);
    expect(database.getConversation(a.id)?.codexThreadId).toBe(firstId);
    expect(database.getConversation(b.id)?.codexThreadId).toBe(secondId);
    expect(database.listMessages(a.id).map(message => message.content).join(" ")).not.toContain("BBB222");
    database.close();
  });

  test("records failed tool output, corrected call, success, and final in order", async () => {
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b09082e";
    const runner = new ScriptedRunner([async (_options, emit) => {
      await emit({ type: "thread.started", thread_id: threadId });
      await emit({ type: "item.started", item: { id: "tool-1", type: "command_execution", command: "Get-Dat", status: "in_progress" } });
      await emit({ type: "item.completed", item: { id: "tool-1", type: "command_execution", command: "Get-Dat", aggregated_output: "CategoryInfo : ObjectNotFound\r\nFullyQualifiedErrorId : CommandNotFoundException", exit_code: 0, status: "completed" } });
      await emit({ type: "item.started", item: { id: "tool-2", type: "command_execution", command: "Get-Date", status: "in_progress" } });
      await emit({ type: "item.completed", item: { id: "tool-2", type: "command_execution", command: "Get-Date", aggregated_output: "Tuesday", exit_code: 0, status: "completed" } });
      await emit({ type: "item.completed", item: { id: "answer", type: "agent_message", text: "Corrected successfully." } });
      await emit({ type: "turn.completed" });
      return { exitCode: 0, threadId, stderr: "", cancelled: false };
    }]);
    const { database, manager } = harness(runner);
    const conversation = manager.createConversation({ cwd: process.cwd() });
    await manager.submitTurn(conversation.id, "Fail safely then correct it");
    await waitFor(() => manager.activeTurnCount() === 0);
    const events = database.listMessages(conversation.id);
    expect(events.map(event => event.eventType)).toEqual([
      "USER", "TOOL_CALL", "TOOL_OUTPUT", "TOOL_CALL", "TOOL_OUTPUT", "ASSISTANT", "SYSTEM_STATUS",
    ]);
    expect(events[2]?.metadata).toMatchObject({ exitCode: 0, status: "failed" });
    expect(events[4]?.metadata.exitCode).toBe(0);
    database.close();
  });

  test("binds and settles one App Server MCP tool item through the durable Operation ledger", async () => {
    const path = mkdtempSync(join(tmpdir(), "cww-manager-mcp-elicitation-"));
    temporaryDirectories.push(path);
    const database = new WorkbenchDatabase(join(path, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "manager-mcp-elicitation" });
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b0908cc";
    const runner = new ScriptedRunner([async (_options, emit) => {
      await emit({ type: "thread.started", thread_id: threadId });
      await emit({ type: "turn.started", thread_id: threadId, turn_id: "mcp-turn-1" });
      const mission = repository.latestMissionForConversation(_options.conversationId)!;
      const attempt = repository.listAttempts(mission.id).at(-1)!;
      repository.prepareOperation({ missionId: mission.id, stepId: mission.currentStepId!, attemptId: attempt.id,
        operationKey: "manager-mcp-once", toolName: "mcp__fixture_server__collect",
        safetyClass: "VERIFIABLE_SIDE_EFFECT", operationInput: { server: "fixture_server", tool: "collect" } },
      mission.fencingToken);
      await emit({ type: "item.started", transport: "app_server", item: { id: "mcp-item-manager",
        type: "mcp_tool_call", server: "fixture_server", name: "collect", arguments: {}, status: "inProgress" } });
      await emit({ type: "item.completed", transport: "app_server", item: { id: "mcp-item-manager",
        type: "mcp_tool_call", server: "fixture_server", name: "collect", arguments: {}, status: "completed",
        result: { content: [{ type: "text", text: "accepted" }] }, error: null } });
      await emit({ type: "item.completed", item: { id: "mcp-final", type: "agent_message", text: "MCP complete." } });
      await emit({ type: "turn.completed", thread_id: threadId, turn_id: "mcp-turn-1" });
      return { exitCode: 0, threadId, stderr: "", cancelled: false };
    }]);
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(path, "workbench.log")),
      undefined, recovery);
    const conversation = manager.createConversation({ cwd: path, model: "chatgpt-web/high", effort: "high" });
    await manager.submitTurn(conversation.id, "Complete one bounded MCP elicitation.");
    await waitFor(() => manager.activeTurnCount() === 0);
    const mission = repository.latestMissionForConversation(conversation.id)!;
    expect(repository.listOperations(mission.id)).toEqual([expect.objectContaining({ status: "COMPLETED",
      toolName: "mcp__fixture_server__collect", observedEffect: expect.objectContaining({
        codexItemId: "mcp-item-manager", mcpServerName: "fixture_server", mcpToolName: "collect",
      }) })]);
    expect(database.listMessages(conversation.id).filter(message => message.eventType === "TOOL_CALL"))
      .toEqual([expect.objectContaining({ content: "MCP fixture_server/collect" })]);
    expect(database.listMessages(conversation.id).filter(message => message.eventType === "TOOL_OUTPUT"))
      .toEqual([expect.objectContaining({ metadata: expect.objectContaining({ exitCode: 0 }) })]);
    database.close();
  });

  test("one Mission automatically continues a failed Tool Item in a new Turn on the same Codex thread", async () => {
    const path = mkdtempSync(join(tmpdir(), "cww-manager-agent-loop-"));
    temporaryDirectories.push(path);
    const database = new WorkbenchDatabase(join(path, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "manager-agent-loop" });
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b0908aa";
    const prompts: string[] = [];
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options: RunTurnOptions,
      emit: (event: CodexJsonEvent) => void | Promise<void>) {
      prompts.push(options.prompt);
      const call = prompts.length;
      await emit({ type: "thread.started", thread_id: threadId });
      if (call === 1) {
        const command = "Get-Content C:\\definitely-missing\\config.json";
        const mission = repository.database.sqlite.query("SELECT id FROM missions").get() as { id: string };
        const missionRecord = repository.getMission(mission.id)!;
        const attempt = repository.listAttempts(mission.id).at(-1)!;
        repository.prepareOperation({ missionId: mission.id, stepId: missionRecord.currentStepId!,
          attemptId: attempt.id, operationKey: "manager-failed-path", toolName: "shell_command",
          safetyClass: "READ_ONLY", operationInput: { command } }, missionRecord.fencingToken);
        await emit({ type: "item.started", item: { id: "failed-path", type: "command_execution",
          command, status: "in_progress" } });
        await emit({ type: "item.completed", item: { id: "failed-path", type: "command_execution",
          command, aggregated_output: "Get-Content : Cannot find path C:\\definitely-missing\\config.json\r\nFullyQualifiedErrorId : PathNotFound",
          exit_code: 0, status: "completed" } });
        const operation = repository.listOperations(mission.id).at(-1)!;
        await emit({ type: "item.completed", item: { id: "handoff", type: "agent_message",
          text: encodeCodexAgentLoopHandoff({ schemaVersion: 1, kind: "COMPLETED_OPERATION_RECONCILIATION",
            missionId: mission.id, operationIds: [operation.id], traceId: "manager-test-trace" }) } });
      } else if (call === 2) {
        expect(options.threadId).toBe(threadId);
        expect(options.prompt).not.toContain("PathNotFound");
        expect(options.prompt).toContain("native Codex thread history");
        expect(options.prompt).toContain("Runtime has not interpreted the results");
        const corrected = "Get-Date";
        const mission = repository.database.sqlite.query("SELECT id FROM missions").get() as { id: string };
        const missionRecord = repository.getMission(mission.id)!;
        const attempt = repository.listAttempts(mission.id).at(-1)!;
        repository.prepareOperation({ missionId: mission.id, stepId: missionRecord.currentStepId!,
          attemptId: attempt.id, operationKey: "manager-corrected", toolName: "shell_command",
          safetyClass: "READ_ONLY", operationInput: { command: corrected } }, missionRecord.fencingToken);
        await emit({ type: "item.started", item: { id: "corrected", type: "command_execution",
          command: corrected, status: "in_progress" } });
        await emit({ type: "item.completed", item: { id: "corrected", type: "command_execution",
          command: corrected, aggregated_output: "2026-08-15", exit_code: 0, status: "completed" } });
        await emit({ type: "item.completed", item: { id: "final", type: "agent_message",
          text: "The failed path was ordinary tool input; I switched to Get-Date and completed the task." } });
      } else {
        expect(options.threadId).toBe(threadId);
        const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
        if (!nonce) throw new Error("verifier nonce missing");
        await emit({ type: "item.completed", item: { id: "verified", type: "agent_message",
          text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>verified</REASON_CODE><GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
      }
      await emit({ type: "turn.completed" });
      return { exitCode: 0, threadId, stderr: "", cancelled: false };
    } };
    const durableWorkTurns = new DurableWorkTurnCoordinator(database.sqlite, repository);
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(path, "workbench.log")),
      undefined, recovery, undefined, undefined, undefined, undefined, durableWorkTurns);
    const conversation = manager.createConversation({ cwd: path, model: "chatgpt-web/high" });
    await manager.submitTurn(conversation.id, "Read a missing config, recover autonomously, then report the current date.");
    await waitFor(() => manager.activeTurnCount() === 0, 4_000);

    expect(prompts.length).toBe(3);
    const mission = repository.latestMissionForConversation(conversation.id)!;
    expect(mission.status).toBe("COMPLETED");
    expect(repository.listAttempts(mission.id).filter(attempt => attempt.component === "codex-agent-loop-handoff"))
      .toHaveLength(1);
    expect(repository.listOperations(mission.id).map(operation => operation.status)).toEqual(["COMPLETED", "COMPLETED"]);
    expect(database.listMessages(conversation.id).filter(message => message.eventType === "ASSISTANT"))
      .toHaveLength(1);
    expect(database.listMessages(conversation.id).some(message => message.metadata.code === "mission_waiting_user"))
      .toBe(false);
    const sequence = database.sqlite.query("SELECT * FROM work_turn_sequences WHERE workflow_run_id = ?")
      .get(mission.id) as { id: string; thread_id: string; external_human_submit_id: string };
    expect(sequence.thread_id).toBe(threadId);
    expect(sequence.external_human_submit_id).toBeTruthy();
    expect(database.sqlite.query("SELECT ordinal,origin FROM sequenced_work_turns WHERE sequence_id=? ORDER BY ordinal")
      .all(sequence.id)).toEqual([
        { ordinal: 1, origin: "EXTERNAL_HUMAN" },
        { ordinal: 2, origin: "AUTOMATIC_CONTINUATION" },
      ]);
    expect(database.sqlite.query("SELECT transport,state FROM dispatch_attempts ORDER BY work_turn_ordinal")
      .all()).toEqual([
        { transport: "exec_json", state: "SETTLED" },
        { transport: "exec_resume", state: "SETTLED" },
      ]);
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM round_one_completion_authority")
      .get()).toEqual({ count: 1 });
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM turn_barrier_snapshots")
      .get()).toEqual({ count: 1 });
    database.close();
  });

  test("durable WORK Turn failure after the send boundary never enters legacy automatic recovery", async () => {
    const path = mkdtempSync(join(tmpdir(), "cww-manager-durable-failure-gate-"));
    temporaryDirectories.push(path);
    const database = new WorkbenchDatabase(join(path, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "manager-durable-failure-gate" });
    let runnerCalls = 0;
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(_options, emit) {
      runnerCalls += 1;
      await emit({ type: "thread.started", thread_id: "thread-durable-failure-gate" });
      await emit({ type: "error", message: "provider disconnected after authoritative thread acknowledgement" });
      return { exitCode: 1, threadId: "thread-durable-failure-gate", stderr: "disconnected", cancelled: false,
        executionClosed: true };
    } };
    const durableWorkTurns = new DurableWorkTurnCoordinator(database.sqlite, repository);
    const artifacts = new ArtifactService(database, join(path, "artifacts"));
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(path, "workbench.log")),
      artifacts, recovery, undefined, undefined, undefined, undefined, durableWorkTurns);
    const conversation = manager.createConversation({ cwd: path, model: "chatgpt-web/high" });

    await manager.submitTurn(conversation.id,
      "Generate a Markdown architecture document, but do not replay this turn after an uncertain provider failure.");
    await waitFor(() => manager.activeTurnCount() === 0, 4_000);

    expect(runnerCalls).toBe(1);
    const mission = repository.latestMissionForConversation(conversation.id)!;
    expect(mission.status).toBe("WAITING_USER");
    expect(database.sqlite.query("SELECT state FROM dispatch_attempts").all()).toEqual([{ state: "SETTLED" }]);
    expect(database.listMessages(conversation.id)
      .some(message => message.metadata.code === "durable_work_turn_recovery_blocked")).toBe(true);
    expect(database.listArtifacts(conversation.id)).toHaveLength(1);
    expect(database.listArtifacts(conversation.id)[0]).toMatchObject({
      status: "failed",
      verificationStatus: "failed",
    });
    expect(repository.getThreadLease("thread-durable-failure-gate")?.ownerInstanceId).toBeNull();
    await manager.submitTurn(conversation.id, "Explain the earlier failure without replaying the old request.");
    await waitFor(() => manager.activeTurnCount() === 0, 4_000);
    expect(runnerCalls).toBe(2); // only the explicitly submitted second request
    expect(repository.getMission(mission.id)?.status).toBe("WAITING_USER");
    database.close();
  });

  test("a runner throw without a returned terminal result does not release the failed writer", async () => {
    const path = mkdtempSync(join(tmpdir(), "cww-manager-unknown-writer-"));
    temporaryDirectories.push(path);
    const database = new WorkbenchDatabase(join(path, "workbench.sqlite"));
    try {
      const repository = new MissionRepository(database);
      const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "unknown-writer" });
      const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(_options, emit) {
        await emit({ type: "thread.started", thread_id: "thread-unknown-writer" });
        throw new Error("Transport failed; execution terminal is not observed");
      } };
      const durable = new DurableWorkTurnCoordinator(database.sqlite, repository);
      const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(path, "workbench.log")),
        undefined, recovery, undefined, undefined, undefined, undefined, durable);
      const conversation = manager.createConversation({ cwd: path, model: "chatgpt-web/high" });
      await manager.submitTurn(conversation.id, "Read fixture only");
      await waitFor(() => manager.activeTurnCount() === 0);
      expect(repository.getThreadLease("thread-unknown-writer")?.ownerInstanceId).toBe("unknown-writer");
      expect(repository.latestMissionForConversation(conversation.id)?.status).toBe("WAITING_USER");
    } finally { database.close(); }
  });

  test("a provider failure in the post-MCP verifier resumes only the saved candidate and never replays WORK", async () => {
    const path = mkdtempSync(join(tmpdir(), "cww-manager-post-mcp-verifier-recovery-"));
    temporaryDirectories.push(path);
    const database = new WorkbenchDatabase(join(path, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "manager-post-mcp-verifier-recovery" });
    const processRecovery = new MissionRecoveryCoordinator(repository,
      new MissionJournalFlusher(database, join(path, "mission.jsonl")), {
        instanceId: "manager-post-mcp-verifier-recovery", sleep: async () => {},
      });
    const durableWorkTurns = new DurableWorkTurnCoordinator(database.sqlite, repository);
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b0908e1";
    const toolName = "mcp__fixture_server__request_release_note";
    const candidateFinal = "The returned action was `accept`.";
    const prompts: string[] = [];
    let physicalMcpExecutions = 0;
    let workAttemptId: string | null = null;
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
      prompts.push(options.prompt);
      await emit({ type: "thread.started", thread_id: threadId });
      if (prompts.length === 1) {
        physicalMcpExecutions += 1;
        const mission = repository.latestMissionForConversation(options.conversationId)!;
        const attempt = repository.listAttempts(mission.id).at(-1)!;
        workAttemptId = attempt.id;
        repository.prepareOperation({ missionId: mission.id, stepId: mission.currentStepId!, attemptId: attempt.id,
          operationKey: "manager-post-mcp-verifier-once", toolName,
          safetyClass: "VERIFIABLE_SIDE_EFFECT",
          operationInput: { server: "fixture_server", tool: "request_release_note" } }, mission.fencingToken);
        await emit({ type: "item.started", transport: "app_server", item: { id: "mcp-r7-item",
          type: "mcp_tool_call", server: "fixture_server", name: "request_release_note",
          arguments: { confirmed: true }, status: "inProgress" } });
        await emit({ type: "item.completed", transport: "app_server", item: { id: "mcp-r7-item",
          type: "mcp_tool_call", server: "fixture_server", name: "request_release_note",
          arguments: { confirmed: true }, status: "completed", result: {
            content: [{ type: "text", text: "{\"action\":\"accept\"}" }],
            structuredContent: { action: "accept" },
          }, error: null } });
        await emit({ type: "item.completed", item: { id: "mcp-r7-final", type: "agent_message",
          text: candidateFinal } });
        await emit({ type: "turn.completed" });
        return { exitCode: 0, threadId, stderr: "", cancelled: false };
      }
      expect(options.threadId).toBe(threadId);
      expect(options.prompt).toContain("You are the independent completion verifier");
      const mission = repository.latestMissionForConversation(options.conversationId)!;
      const verifierAttempt = repository.listAttempts(mission.id).at(-1)!;
      expect(options).toMatchObject({
        missionId: mission.id,
        stepId: mission.currentStepId,
        attemptId: verifierAttempt.id,
      });
      expect(verifierAttempt.component).toMatch(/^mission-verifier(?:-restart)?$/);
      expect(options.attemptId).not.toBe(workAttemptId);
      if (prompts.length === 2) {
        await emit({ type: "error", message: "chatgpt_transient_generation_error: temporary verifier Browser provider failure after MCP final candidate" });
        await emit({ type: "turn.completed" });
        return { exitCode: 1, threadId, stderr: "temporary verifier provider failure", cancelled: false };
      }
      const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
      if (!nonce) throw new Error("verifier recovery nonce missing");
      await emit({ type: "item.completed", item: { id: "mcp-r7-verified", type: "agent_message",
        text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>verified</REASON_CODE>`
          + `<GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
      await emit({ type: "turn.completed" });
      return { exitCode: 0, threadId, stderr: "", cancelled: false };
    } };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(path, "workbench.log")),
      undefined, recovery, processRecovery, undefined, undefined, undefined, durableWorkTurns);
    const conversation = manager.createConversation({ cwd: path, model: "chatgpt-web/high", effort: "high" });

    await manager.submitTurn(conversation.id,
      `In this current task, call ${toolName} exactly once and return its non-empty action.`);
    await waitFor(() => prompts.length === 3
      || ["WAITING_USER", "FAILED_TERMINAL"].includes(
        repository.latestMissionForConversation(conversation.id)?.status ?? ""), 5_000);
    await waitFor(() => manager.activeTurnCount() === 0, 5_000);

    const mission = repository.latestMissionForConversation(conversation.id)!;
    const attempts = repository.listAttempts(mission.id);
    const candidateCheckpoints = repository.listCheckpoints(mission.id).filter(checkpoint =>
      (checkpoint.state as Record<string, unknown>)?.missionEvent === "MODEL_FINAL_CANDIDATE");
    expect(prompts).toHaveLength(3);
    expect(physicalMcpExecutions).toBe(1);
    expect(mission.status).toBe("COMPLETED");
    expect(repository.listOperations(mission.id)).toEqual([expect.objectContaining({
      toolName, status: "COMPLETED",
    })]);
    expect(attempts.filter(attempt => attempt.component === "mission-verifier")).toEqual([
      expect.objectContaining({ status: "FAILED_RECOVERABLE", failureClass: "GENERATION_TRANSIENT" }),
    ]);
    expect(attempts.filter(attempt => attempt.component === "mission-verifier-restart")).toEqual([
      expect.objectContaining({ status: "SUCCEEDED" }),
    ]);
    expect(candidateCheckpoints).toHaveLength(1);
    expect((candidateCheckpoints[0]?.state as Record<string, unknown>).text).toBe(candidateFinal);
    expect(database.sqlite.query("SELECT transport,state FROM dispatch_attempts").all()).toEqual([
      { transport: "exec_json", state: "SETTLED" },
    ]);
    expect(database.listMessages(conversation.id).filter(message => message.eventType === "USER")).toHaveLength(1);
    expect(database.listMessages(conversation.id).filter(message => message.eventType === "ASSISTANT"))
      .toEqual([expect.objectContaining({ content: candidateFinal })]);
    expect(database.listMessages(conversation.id)
      .some(message => message.metadata.code === "durable_work_turn_recovery_blocked")).toBe(false);
    expect(repository.listRecoveryEvents(mission.id)
      .some(event => event.eventType === "COMPONENT_RESTART_SUCCEEDED")).toBe(true);
    expect(repository.listRecoveryEvents(mission.id)
      .some(event => event.eventType === "MISSION_RECOVERY_EXHAUSTED")).toBe(false);
    expect(attempts.some(attempt => ["CREATED", "STARTED", "ACTIVE"].includes(attempt.status))).toBe(false);
    database.close();
  });

  test("a deterministic verifier App Server lineage guard fails closed without a restart loop", async () => {
    const path = mkdtempSync(join(tmpdir(), "cww-manager-verifier-lineage-guard-"));
    temporaryDirectories.push(path);
    const database = new WorkbenchDatabase(join(path, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "manager-verifier-lineage-guard" });
    const processRecovery = new MissionRecoveryCoordinator(repository,
      new MissionJournalFlusher(database, join(path, "mission.jsonl")), {
        instanceId: "manager-verifier-lineage-guard", sleep: async () => {},
      });
    const durableWorkTurns = new DurableWorkTurnCoordinator(database.sqlite, repository);
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b0908e3";
    let runnerCalls = 0;
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(_options, emit) {
      runnerCalls += 1;
      await emit({ type: "thread.started", thread_id: threadId });
      if (runnerCalls === 1) {
        await emit({ type: "item.completed", item: { id: "lineage-candidate", type: "agent_message",
          text: "TASK_DONE" } });
        await emit({ type: "turn.completed" });
        return { exitCode: 0, threadId, stderr: "", cancelled: false };
      }
      throw new Error("App Server execution requires durable Mission, Step, and Attempt lineage");
    } };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(path, "workbench.log")),
      undefined, recovery, processRecovery, undefined, undefined, undefined, durableWorkTurns);
    const conversation = manager.createConversation({ cwd: path, model: "chatgpt-web/high", effort: "high" });

    await manager.submitTurn(conversation.id, "Reply exactly TASK_DONE.");
    await waitFor(() => repository.latestMissionForConversation(conversation.id)?.status === "WAITING_USER", 5_000);
    await waitFor(() => manager.activeTurnCount() === 0, 5_000);

    const mission = repository.latestMissionForConversation(conversation.id)!;
    const attempts = repository.listAttempts(mission.id);
    expect(runnerCalls).toBe(2);
    expect(attempts.filter(attempt => attempt.component === "mission-verifier-restart")).toHaveLength(0);
    expect(attempts.filter(attempt => attempt.component === "mission-verifier")).toEqual([
      expect.objectContaining({ status: "FAILED_RECOVERABLE", failureClass: "NATIVE_TOOL_PREFLIGHT_FAILURE" }),
    ]);
    expect(repository.listRecoveryEvents(mission.id)
      .filter(event => event.eventType === "COMPONENT_RESTART_STARTED")).toHaveLength(0);
    expect(database.listMessages(conversation.id).filter(message => message.eventType === "ASSISTANT")).toHaveLength(0);
    database.close();
  });

  test("a verifier context-window boundary terminates without replaying the saved WORK turn", async () => {
    const path = mkdtempSync(join(tmpdir(), "cww-manager-verifier-context-boundary-"));
    temporaryDirectories.push(path);
    const database = new WorkbenchDatabase(join(path, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "manager-verifier-context-boundary" });
    const processRecovery = new MissionRecoveryCoordinator(repository,
      new MissionJournalFlusher(database, join(path, "mission.jsonl")), {
        instanceId: "manager-verifier-context-boundary", sleep: async () => {},
      });
    const durableWorkTurns = new DurableWorkTurnCoordinator(database.sqlite, repository);
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b0908e2";
    const candidateFinal = "TASK_DONE";
    let runnerCalls = 0;
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
      runnerCalls += 1;
      await emit({ type: "thread.started", thread_id: threadId });
      if (runnerCalls === 1) {
        await emit({ type: "item.completed", item: { id: "context-candidate", type: "agent_message",
          text: candidateFinal } });
        await emit({ type: "turn.completed" });
        return { exitCode: 0, threadId, stderr: "", cancelled: false };
      }
      expect(options.threadId).toBe(threadId);
      expect(options.prompt).toContain("You are the independent completion verifier");
      await emit({ type: "error", message: "ran out of room in the model's context window" });
      await emit({ type: "turn.completed" });
      return { exitCode: 1, threadId, stderr: "context window exhausted", cancelled: false };
    } };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(path, "workbench.log")),
      undefined, recovery, processRecovery, undefined, undefined, undefined, durableWorkTurns);
    const conversation = manager.createConversation({ cwd: path, model: "chatgpt-web/high", effort: "high" });

    await manager.submitTurn(conversation.id, "Reply exactly TASK_DONE.");
    await waitFor(() => repository.latestMissionForConversation(conversation.id)?.status === "FAILED_TERMINAL", 5_000);
    await waitFor(() => manager.activeTurnCount() === 0, 5_000);

    const mission = repository.latestMissionForConversation(conversation.id)!;
    const attempts = repository.listAttempts(mission.id);
    expect(runnerCalls).toBe(2);
    expect(mission.status).toBe("FAILED_TERMINAL");
    expect(repository.listOperations(mission.id)).toHaveLength(0);
    expect(database.sqlite.query("SELECT transport,state FROM dispatch_attempts").all()).toEqual([
      { transport: "exec_json", state: "SETTLED" },
    ]);
    expect(attempts.filter(attempt => attempt.component.startsWith("mission-verifier"))).toEqual([
      expect.objectContaining({ status: "FAILED_RECOVERABLE", failureClass: "CONTEXT_WINDOW_EXHAUSTED" }),
    ]);
    expect(repository.listCheckpoints(mission.id).filter(checkpoint =>
      (checkpoint.state as Record<string, unknown>)?.missionEvent === "MODEL_FINAL_CANDIDATE")).toHaveLength(1);
    expect(database.listMessages(conversation.id).filter(message => message.eventType === "ASSISTANT")).toHaveLength(0);
    expect(database.listMessages(conversation.id)
      .some(message => message.metadata.code === "durable_work_turn_recovery_blocked")).toBe(false);
    expect(repository.listRecoveryEvents(mission.id)
      .filter(event => event.eventType === "MISSION_RECOVERY_EXHAUSTED")).toHaveLength(1);
    expect(attempts.some(attempt => ["CREATED", "STARTED", "ACTIVE"].includes(attempt.status))).toBe(false);
    database.close();
  });

  test("default mode applies bounded repair escalation before a same-thread handoff", async () => {
    const path = mkdtempSync(join(tmpdir(), "cww-manager-default-repair-escalation-"));
    temporaryDirectories.push(path);
    const database = new WorkbenchDatabase(join(path, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "manager-default-repair-escalation" });
    const autonomousMode = new AutonomousModeController(recovery, false);
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b0908ae";
    const prompts: string[] = [];
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
      prompts.push(options.prompt);
      await emit({ type: "thread.started", thread_id: threadId });
      if (prompts.length === 1) {
        const mission = repository.database.sqlite.query("SELECT id FROM missions").get() as { id: string };
        const missionRecord = repository.getMission(mission.id)!;
        const attempt = repository.listAttempts(mission.id).at(-1)!;
        const operationIds: string[] = [];
        for (const ordinal of [1, 2]) {
          let operation = repository.prepareOperation({ missionId: mission.id,
            stepId: missionRecord.currentStepId!, attemptId: attempt.id,
            operationKey: `default-malformed-patch-${ordinal}`, toolName: "apply_patch",
            safetyClass: "VERIFIABLE_SIDE_EFFECT",
            operationInput: { input: `*** Begin Patch\n*** Update File: calculator.py\n@@ malformed-${ordinal}` } },
          missionRecord.fencingToken);
          operation = repository.transitionOperation(operation.id, "DISPATCHING", missionRecord.fencingToken);
          operation = repository.transitionOperation(operation.id, "DISPATCHED", missionRecord.fencingToken);
          operation = repository.transitionOperation(operation.id, "COMPLETED", missionRecord.fencingToken, {
            output: { type: "custom_tool_call_output",
              output: "apply_patch verification failed: invalid hunk; not a valid hunk header" },
          });
          operationIds.push(operation.id);
        }
        await emit({ type: "item.completed", item: { id: "handoff", type: "agent_message",
          text: encodeCodexAgentLoopHandoff({ schemaVersion: 1, kind: "COMPLETED_OPERATION_RECONCILIATION",
            missionId: mission.id, operationIds, traceId: "default-repair-escalation" }) } });
      } else if (prompts.length === 2) {
        expect(options.threadId).toBe(threadId);
        expect(options.prompt).toContain("apply_patch is prohibited");
        expect(options.prompt).toContain("use Get-Content");
        expect(options.prompt).toContain("whole-file rewrite or a Python file-editing script");
        await emit({ type: "item.completed", item: { id: "final", type: "agent_message",
          text: "The repair converged using a different structural strategy." } });
      } else {
        expect(options.threadId).toBe(threadId);
        const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
        if (!nonce) throw new Error("verifier nonce missing");
        await emit({ type: "item.completed", item: { id: "verified", type: "agent_message",
          text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>verified</REASON_CODE>`
            + `<GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
      }
      await emit({ type: "turn.completed" });
      return { exitCode: 0, threadId, stderr: "", cancelled: false };
    } };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(path, "workbench.log")),
      undefined, recovery, undefined, autonomousMode);
    expect(manager.autonomousEngineerModeEnabled()).toBe(false);
    const conversation = manager.createConversation({ cwd: path, model: "chatgpt-web/medium" });

    await manager.submitTurn(conversation.id, "Repair a file and verify the result.");
    await waitFor(() => manager.activeTurnCount() === 0, 4_000);

    expect(prompts).toHaveLength(3);
    const mission = repository.latestMissionForConversation(conversation.id)!;
    expect(mission.status).toBe("COMPLETED");
    expect(repository.listCheckpoints(mission.id).some(checkpoint => {
      const state = checkpoint.state as Record<string, unknown>;
      return state.missionEvent === "AUTONOMOUS_REPAIR_ESCALATED"
        && state.repairLevel === 2
        && Array.isArray(state.prohibitedToolNames)
        && state.prohibitedToolNames.includes("apply_patch");
    })).toBe(true);
    expect(repository.listOperations(mission.id)).toHaveLength(2);
    expect(repository.listOperations(mission.id).every(operation => operation.status === "COMPLETED")).toBe(true);
    expect(new Set(repository.listOperations(mission.id).map(operation => operation.operationKey)).size).toBe(2);
    database.close();
  });

  test("default mode persists native Mission checkpoints before completion verification", async () => {
    const path = mkdtempSync(join(tmpdir(), "cww-manager-default-checkpoint-"));
    temporaryDirectories.push(path);
    const database = new WorkbenchDatabase(join(path, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "manager-default-checkpoint" });
    const autonomousMode = new AutonomousModeController(recovery, false);
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b0908af";
    let calls = 0;
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
      calls += 1;
      await emit({ type: "thread.started", thread_id: threadId });
      if (calls === 1) {
        const missionRow = repository.database.sqlite.query("SELECT id FROM missions").get() as { id: string };
        const mission = repository.getMission(missionRow.id)!;
        const attempt = repository.listAttempts(mission.id).at(-1)!;
        let operation = repository.prepareOperation({ missionId: mission.id, stepId: mission.currentStepId!,
          attemptId: attempt.id, operationKey: "default-native-checkpoint", toolName: "update_plan",
          safetyClass: "READ_ONLY", operationInput: {
            explanation: 'ZLP_MISSION_CHECKPOINT_V1 {"phase":"PROJECT_SCAN_COMPLETE",'
              + '"completed_actions":["Confirmed workspace"],"next_action":"Return final",'
              + '"important_files":["README.txt"]}',
            plan: [{ step: "scan", status: "completed" }],
          } }, mission.fencingToken);
        operation = repository.transitionOperation(operation.id, "DISPATCHING", mission.fencingToken);
        operation = repository.transitionOperation(operation.id, "DISPATCHED", mission.fencingToken);
        repository.transitionOperation(operation.id, "COMPLETED", mission.fencingToken, { output: "Plan updated" });
        await emit({ type: "item.completed", item: { id: "final", type: "agent_message",
          text: "The durable workspace scan is complete." } });
      } else {
        expect(options.threadId).toBe(threadId);
        expect(options.prompt).toContain("ZLP_MISSION_CHECKPOINT_V1");
        const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
        if (!nonce) throw new Error("verifier nonce missing");
        await emit({ type: "item.completed", item: { id: "verified", type: "agent_message",
          text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>verified</REASON_CODE>`
            + `<GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
      }
      await emit({ type: "turn.completed" });
      return { exitCode: 0, threadId, stderr: "", cancelled: false };
    } };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(path, "workbench.log")),
      undefined, recovery, undefined, autonomousMode);
    expect(manager.autonomousEngineerModeEnabled()).toBe(false);
    const conversation = manager.createConversation({ cwd: path, model: "chatgpt-web/medium" });

    await manager.submitTurn(conversation.id, "Scan the workspace using a native checkpoint and finish.");
    await waitFor(() => manager.activeTurnCount() === 0, 4_000);

    const mission = repository.latestMissionForConversation(conversation.id)!;
    expect(mission.status).toBe("COMPLETED");
    expect(calls).toBe(2);
    expect(repository.listCheckpoints(mission.id).flatMap(checkpoint => {
      const state = checkpoint.state as Record<string, unknown>;
      return state.missionEvent === "MISSION_STAGE_CHECKPOINT_RECORDED" ? [state.currentPhase] : [];
    })).toEqual(["PROJECT_SCAN_COMPLETE", "VERIFICATION_COMPLETE"]);
    database.close();
  });

  for (const [rounds, transport] of [[1, "app_server"], [3, "app_server"], [1, undefined]] as const) {
    test(`model verifier persists observed turn lineage: ${rounds} rounds ${transport ?? "legacy"}`, async () => {
      const path = mkdtempSync(join(tmpdir(), "cww-verifier-turn-lineage-"));
      temporaryDirectories.push(path);
      const database = new WorkbenchDatabase(join(path, "workbench.sqlite"));
      try {
        const repository = new MissionRepository(database);
        const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "verifier-turn-lineage" });
        const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b0908ac";
        const observed: Array<string | null> = [];
        let calls = 0;
        const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
          const round = calls++;
          await emit({ type: "thread.started", thread_id: threadId });
          await emit({ type: "turn.started", thread_id: threadId, turn_id: `lineage-turn-${round}`,
            ...(transport ? { transport } : {}) });
          if (round) observed.push(repository.listAttempts(options.missionId!)
            .find(attempt => attempt.id === options.attemptId)!.codexTurnId);
          const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
          const text = round === rounds
            ? `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>verified</REASON_CODE>`
              + `<GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">`
            : "TASK_DONE";
          await emit({ type: "item.completed", item: { id: `lineage-answer-${round}`, type: "agent_message", text } });
          await emit({ type: "turn.completed" });
          return { exitCode: 0, threadId, stderr: "", cancelled: false };
        } };
        const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(path, "workbench.log")),
          undefined, recovery);
        const conversation = manager.createConversation({ cwd: path, model: "chatgpt-web/medium" });
        await manager.submitTurn(conversation.id, "Reply exactly TASK_DONE without tools.");
        await waitFor(() => manager.activeTurnCount() === 0, 4_000);
        const mission = repository.latestMissionForConversation(conversation.id)!;
        expect(mission.status).toBe("COMPLETED");
        expect(calls).toBe(rounds + 1);
        expect(observed).toEqual(Array.from({ length: rounds }, (_, i) => transport ? `lineage-turn-${i + 1}` : null));
        const bindings = repository.listCheckpoints(mission.id).filter(checkpoint =>
          (checkpoint.state as any).missionEvent === "MISSION_MODEL_VERIFIER_TURN_STARTED");
        expect(bindings.map(checkpoint => checkpoint.state)).toEqual(transport
          ? Array.from({ length: rounds }, (_, i) => expect.objectContaining({
            protocolAttempt: i + 1, codexThreadId: threadId, codexTurnId: `lineage-turn-${i + 1}` })) : []);
        const attempts = repository.listAttempts(mission.id);
        expect(attempts.find(attempt => attempt.component === "codex")?.codexTurnId)
          .toBe(transport ? "lineage-turn-0" : null);
        expect(bindings.every(checkpoint => checkpoint.attemptId === attempts.find(attempt => attempt.component === "mission-verifier")?.id)).toBe(true);
        expect(repository.listOperations(mission.id)).toHaveLength(0);
      } finally { database.close(); }
    });
  }

  test("model verifier protocol retries are bounded, strict, and do not enter component recovery", async () => {
    const path = mkdtempSync(join(tmpdir(), "cww-manager-verifier-protocol-"));
    temporaryDirectories.push(path);
    const database = new WorkbenchDatabase(join(path, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "manager-verifier-protocol" });
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b0908ab";
    const prompts: string[] = [];
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
      prompts.push(options.prompt);
      await emit({ type: "thread.started", thread_id: threadId });
      if (prompts.length === 1) {
        await emit({ type: "item.completed", item: { id: "candidate", type: "agent_message", text: "TASK_DONE" } });
      } else if (prompts.length === 2) {
        await emit({ type: "item.completed", item: { id: "bare-candidate", type: "agent_message", text: "TASK_DONE" } });
      } else if (prompts.length === 3) {
        await emit({ type: "item.completed", item: { id: "stale-frame", type: "agent_message",
          text: `<ZLP_VERIFY nonce="00000000000000000000000000000000"><RESULT>PASS</RESULT>`
            + "<REASON_CODE>stale</REASON_CODE><GAPS>NONE</GAPS>"
            + `</ZLP_VERIFY nonce="00000000000000000000000000000000">` } });
      } else {
        const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
        if (!nonce) throw new Error("verifier retry nonce missing");
        await emit({ type: "item.completed", item: { id: "valid-frame", type: "agent_message",
          text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>verified</REASON_CODE>`
            + `<GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
      }
      await emit({ type: "turn.completed" });
      return { exitCode: 0, threadId, stderr: "", cancelled: false };
    } };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(path, "workbench.log")),
      undefined, recovery);
    const conversation = manager.createConversation({ cwd: path, model: "chatgpt-web/medium" });

    await manager.submitTurn(conversation.id, "Reply exactly TASK_DONE without tools.");
    await waitFor(() => manager.activeTurnCount() === 0, 4_000);

    const mission = repository.latestMissionForConversation(conversation.id)!;
    expect(prompts).toHaveLength(4);
    expect(prompts[1]).toContain("outer native relay as a DECISION_FINAL response");
    expect(prompts[1]).toContain("inside that outer relay's FINAL body");
    expect(prompts[2]).toContain("bounded protocol retry 2 of 3");
    expect(prompts[2]).toContain("outer native relay as a DECISION_FINAL response");
    expect(prompts[3]).toContain("bounded protocol retry 3 of 3");
    expect(mission.status).toBe("COMPLETED");
    expect(mission.recoveryCount).toBe(0);
    expect(repository.listRecoveryEvents(mission.id)).toHaveLength(0);
    expect(repository.listOperations(mission.id)).toHaveLength(0);
    expect(repository.listAttempts(mission.id).every(attempt => !attempt.codexThreadId || attempt.codexThreadId === threadId))
      .toBe(true);
    database.close();
  });

  test("model verifier tool attempts are bounded protocol failures and never poison Mission operations", async () => {
    const path = mkdtempSync(join(tmpdir(), "cww-manager-verifier-tool-"));
    temporaryDirectories.push(path);
    const database = new WorkbenchDatabase(join(path, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "manager-verifier-tool" });
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b0908ae";
    const prompts: string[] = [];
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
      prompts.push(options.prompt);
      await emit({ type: "thread.started", thread_id: threadId });
      if (prompts.length === 1) {
        await emit({ type: "item.completed", item: { id: "candidate", type: "agent_message", text: "TASK_DONE" } });
        await emit({ type: "turn.completed" });
        return { exitCode: 0, threadId, stderr: "", cancelled: false };
      }
      if (prompts.length === 2) {
        try {
          await emit({ type: "item.started", item: { id: "verifier-tool", type: "command_execution",
            command: "Get-ChildItem", status: "in_progress" } });
        } catch (error) {
          return { exitCode: 1, threadId, stderr: (error as Error).message, cancelled: false, executionClosed: true };
        }
        throw new Error("unreachable after rejected verifier tool");
      }
      const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
      if (!nonce) throw new Error("verifier retry nonce missing");
      await emit({ type: "item.completed", item: { id: "valid-frame", type: "agent_message",
        text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>verified</REASON_CODE>`
          + `<GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
      await emit({ type: "turn.completed" });
      return { exitCode: 0, threadId, stderr: "", cancelled: false, executionClosed: true };
    } };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(path, "workbench.log")),
      undefined, recovery);
    const conversation = manager.createConversation({ cwd: path, model: "chatgpt-web/medium" });

    await manager.submitTurn(conversation.id, "Reply exactly TASK_DONE without tools.");
    await waitFor(() => manager.activeTurnCount() === 0, 4_000);

    const mission = repository.latestMissionForConversation(conversation.id)!;
    expect(prompts).toHaveLength(3);
    expect(prompts[2]).toContain("bounded protocol retry 2 of 3");
    expect(mission.status).toBe("COMPLETED");
    expect(mission.recoveryCount).toBe(0);
    expect(repository.listRecoveryEvents(mission.id)).toHaveLength(0);
    expect(repository.listOperations(mission.id)).toHaveLength(0);
    database.close();
  });

  test("reserves native compaction headroom before verifying a near-limit same-thread Mission", async () => {
    const path = mkdtempSync(join(tmpdir(), "cww-manager-verifier-compaction-"));
    temporaryDirectories.push(path);
    const database = new WorkbenchDatabase(join(path, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "manager-verifier-compaction" });
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b0908ad";
    const longGoal = `Analyze this inert payload and report the tail marker without tools.\n${"x".repeat(54_000)}\nTAIL_OK`;
    const runner = new ScriptedRunner([
      completed(threadId, "TAIL_OK"),
      async (options, emit) => {
        expect(options.threadId).toBe(threadId);
        expect(options.prompt).toContain("You are the independent completion verifier");
        expect(Buffer.byteLength(options.prompt, "utf8")).toBeGreaterThan(100_000);
        expect(options.modelAutoCompactTokenLimit)
          .toBe(modelVerifierAutoCompactTokenLimit("chatgpt-web/high", options.prompt));
        expect(options.modelAutoCompactTokenLimit).toBeGreaterThanOrEqual(32_000);
        expect(options.modelAutoCompactTokenLimit).toBeLessThan(100_000);
        const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
        if (!nonce) throw new Error("verifier nonce missing");
        await emit({ type: "thread.started", thread_id: threadId });
        await emit({ type: "item.completed", item: { id: "verified", type: "agent_message",
          text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>verified</REASON_CODE>`
            + `<GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
        await emit({ type: "turn.completed" });
        return { exitCode: 0, threadId, stderr: "", cancelled: false };
      },
    ]);
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(path, "workbench.log")),
      undefined, recovery);
    const conversation = manager.createConversation({ cwd: path, model: "chatgpt-web/high" });

    await manager.submitTurn(conversation.id, longGoal);
    await waitFor(() => manager.activeTurnCount() === 0, 4_000);

    expect(runner.calls[0]?.modelAutoCompactTokenLimit).toBeUndefined();
    expect(repository.latestMissionForConversation(conversation.id)?.status).toBe("COMPLETED");
    database.close();
  });

  test("model verifier protocol exhaustion pauses safely without publishing or recovering", async () => {
    const path = mkdtempSync(join(tmpdir(), "cww-manager-verifier-exhausted-"));
    temporaryDirectories.push(path);
    const database = new WorkbenchDatabase(join(path, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "manager-verifier-exhausted" });
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b0908ac";
    let turns = 0;
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(_options, emit) {
      turns += 1;
      await emit({ type: "thread.started", thread_id: threadId });
      await emit({ type: "item.completed", item: { id: `answer-${turns}`, type: "agent_message", text: "TASK_DONE" } });
      await emit({ type: "turn.completed" });
      return { exitCode: 0, threadId, stderr: "", cancelled: false };
    } };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(path, "workbench.log")),
      undefined, recovery);
    const conversation = manager.createConversation({ cwd: path, model: "chatgpt-web/medium" });

    await manager.submitTurn(conversation.id, "Reply exactly TASK_DONE without tools.");
    await waitFor(() => manager.activeTurnCount() === 0, 4_000);

    const mission = repository.latestMissionForConversation(conversation.id)!;
    const result = repository.latestVerificationResult(mission.id)!;
    expect(turns).toBe(4);
    expect(mission.status).toBe("WAITING_USER");
    expect(mission.recoveryCount).toBe(0);
    expect(repository.listRecoveryEvents(mission.id)).toHaveLength(0);
    expect(result.reasonCode).toBe("verifier_protocol_invalid");
    expect(database.listMessages(conversation.id).filter(message => message.eventType === "ASSISTANT")).toHaveLength(0);
    expect(database.listMessages(conversation.id).some(message => message.metadata.code === "mission_waiting_user")).toBe(true);
    database.close();
  });

  test("new operations do not reset milestone liveness and the Mission can still complete without user follow-up", async () => {
    const path = mkdtempSync(join(tmpdir(), "cww-manager-progress-aware-"));
    temporaryDirectories.push(path);
    const database = new WorkbenchDatabase(join(path, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "manager-progress-aware" });
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b0908bb";
    const prompts: string[] = [];
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options: RunTurnOptions,
      emit: (event: CodexJsonEvent) => void | Promise<void>) {
      prompts.push(options.prompt);
      const call = prompts.length;
      await emit({ type: "thread.started", thread_id: threadId });
      const mission = repository.database.sqlite.query("SELECT id FROM missions").get() as { id: string };
      const emitOperation = async (ordinal: number, exitCode: number) => {
        const command = exitCode === 0 ? `Get-ChildItem C:\\safe\\progress-${ordinal}`
          : `Get-Content C:\\missing\\progress-${ordinal}.json`;
        const missionRecord = repository.getMission(mission.id)!;
        const attempt = repository.listAttempts(mission.id).at(-1)!;
        repository.prepareOperation({ missionId: mission.id, stepId: missionRecord.currentStepId!,
          attemptId: attempt.id, operationKey: `manager-progress-${ordinal}`, toolName: "shell_command",
          safetyClass: "READ_ONLY", operationInput: { command } }, missionRecord.fencingToken);
        await emit({ type: "item.started", item: { id: `progress-${ordinal}`, type: "command_execution",
          command, status: "in_progress" } });
        await emit({ type: "item.completed", item: { id: `progress-${ordinal}`, type: "command_execution",
          command, aggregated_output: exitCode === 0 ? `evidence-${ordinal}` : `PathNotFound progress-${ordinal}`,
          exit_code: exitCode, status: exitCode === 0 ? "completed" : "failed" } });
        return repository.listOperations(mission.id).at(-1)!;
      };
      if (call <= 10) {
        let operation = repository.listOperations(mission.id).at(-1);
        if (call === 1) operation = await emitOperation(0, 1);
        if (call === 8) operation = await emitOperation(1, 0);
        if (call === 9) operation = await emitOperation(2, 0);
        if (call === 10) operation = await emitOperation(3, 1);
        if (!operation) throw new Error("progress operation missing");
        await emit({ type: "item.completed", item: { id: `handoff-${call}`, type: "agent_message",
          text: encodeCodexAgentLoopHandoff({ schemaVersion: 1, kind: "COMPLETED_OPERATION_RECONCILIATION",
            missionId: mission.id, operationIds: [operation.id], traceId: `progress-trace-${call}` }) } });
      } else if (call === 11) {
        await emit({ type: "item.completed", item: { id: "final", type: "agent_message",
          text: "The long task continued after new evidence and is now complete." } });
      } else if (call === 12) {
        const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
        if (!nonce) throw new Error("verifier nonce missing");
        await emit({ type: "item.completed", item: { id: "verification-failed", type: "agent_message",
          text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>FAIL_RECOVERABLE</RESULT><REASON_CODE>last_tool_failed</REASON_CODE><GAPS>The final read-only command failed and the claimed result is incomplete.</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
      } else if (call === 13) {
        await emitOperation(4, 0);
        await emit({ type: "item.completed", item: { id: "repaired-final", type: "agent_message",
          text: "The verifier gap was repaired in the same thread and all operations are resolved." } });
      } else {
        const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
        if (!nonce) throw new Error("verifier nonce missing");
        await emit({ type: "item.completed", item: { id: "verified", type: "agent_message",
          text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>verified</REASON_CODE><GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
      }
      await emit({ type: "turn.completed" });
      return { exitCode: 0, threadId, stderr: "", cancelled: false };
    } };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(path, "workbench.log")),
      undefined, recovery);
    const conversation = manager.createConversation({ cwd: path, model: "chatgpt-web/high" });
    await manager.submitTurn(conversation.id, "Complete this long task without asking me to continue.");
    await waitFor(() => manager.activeTurnCount() === 0, 8_000);

    const mission = repository.latestMissionForConversation(conversation.id)!;
    const messages = database.listMessages(conversation.id);
    expect(prompts).toHaveLength(14);
    expect(mission.status).toBe("COMPLETED");
    expect(repository.listAttempts(mission.id).filter(attempt => attempt.component === "codex-agent-loop-handoff"))
      .toHaveLength(10);
    expect(repository.listOperations(mission.id)).toHaveLength(5);
    expect(repository.listAttempts(mission.id).filter(attempt => attempt.component === "verify-gap-repair"))
      .toHaveLength(1);
    const handoffs = messages.filter(message => message.metadata.code === "mission_agent_loop_handoff");
    expect(handoffs).toHaveLength(10);
    expect(handoffs.filter(message => message.metadata.progressReset === true)).toHaveLength(1);
    expect(messages.some(message => message.metadata.code === "mission_agent_loop_terminal")).toBe(false);
    expect(messages.filter(message => message.eventType === "USER")).toHaveLength(1);
    expect(messages.filter(message => message.eventType === "ASSISTANT")).toHaveLength(1);
    expect(repository.listAttempts(mission.id).every(attempt => !attempt.codexThreadId || attempt.codexThreadId === threadId))
      .toBe(true);
    database.close();
  });

  test("a committed Tool Result survives temporary-generation exhaustion and resumes on the same thread", async () => {
    const path = mkdtempSync(join(tmpdir(), "cww-manager-transport-recovery-"));
    temporaryDirectories.push(path);
    const database = new WorkbenchDatabase(join(path, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const postTool = new PostToolRecoveryCoordinator(repository, { instanceId: "manager-transport" });
    const processRecovery = new MissionRecoveryCoordinator(repository,
      new MissionJournalFlusher(database, join(path, "mission.jsonl")), {
        instanceId: "manager-transport", sleep: async () => {},
      });
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b0908cc";
    let firstPhysicalExecutions = 0;
    let secondPhysicalExecutions = 0;
    const prompts: string[] = [];
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options: RunTurnOptions,
      emit: (event: CodexJsonEvent) => void | Promise<void>) {
      prompts.push(options.prompt);
      await emit({ type: "thread.started", thread_id: threadId });
      if (prompts.length === 1) {
        firstPhysicalExecutions += 1;
        const command = "Get-Date";
        const initialMission = repository.latestMissionForConversation(
          (repository.database.sqlite.query("SELECT id FROM conversations").get() as { id: string }).id)!;
        repository.prepareOperation({ missionId: initialMission.id, stepId: initialMission.currentStepId!,
          attemptId: repository.listAttempts(initialMission.id).at(-1)!.id, operationKey: "transport-tool-1",
          toolName: "shell_command", safetyClass: "READ_ONLY", operationInput: { command } }, initialMission.fencingToken);
        await emit({ type: "item.started", item: { id: "tool-1", type: "command_execution", command, status: "in_progress" } });
        await emit({ type: "item.completed", item: { id: "tool-1", type: "command_execution", command,
          aggregated_output: "2026-08-15", exit_code: 0, status: "completed" } });
        const mission = repository.latestMissionForConversation(
          (repository.database.sqlite.query("SELECT id FROM conversations").get() as { id: string }).id)!;
        const context = { mission, step: repository.listSteps(mission.id)[0]!, attempt: repository.listAttempts(mission.id).at(-1)! };
        const first = postTool.startRecovery(context, { errorClass: "temporary_generation",
          previousBrowserTurnId: "browser-original", newBrowserTurnId: "browser-r1",
          modelRoute: "gpt-5.6-sol", effort: "high", originalDecisionContextHash: "decision" });
        postTool.finishRecovery(first, false);
        const second = postTool.startRecovery(context, { errorClass: "temporary_generation",
          previousBrowserTurnId: "browser-r1", newBrowserTurnId: "browser-r2",
          modelRoute: "gpt-5.6-sol", effort: "high", originalDecisionContextHash: "decision" });
        postTool.finishRecovery(second, false);
        postTool.markRecoveryExhausted(context, "temporary_generation");
        await emit({ type: "error", message: "stream disconnected before completion: ChatGPT post-tool continuation could not be recovered safely" });
        return { exitCode: 1, threadId, stderr: "transport lost", cancelled: false };
      }
      if (prompts.length === 2) {
        expect(options.threadId).toBe(threadId);
        expect(options.prompt).toContain("Native Codex thread history remains the task context");
        expect(options.prompt).not.toContain("2026-08-15");
        expect(options.prompt).toContain('"terminalOperations":1');
        secondPhysicalExecutions += 1;
        const command = "Get-Location";
        const recoveredMission = repository.latestMissionForConversation(
          (repository.database.sqlite.query("SELECT id FROM conversations").get() as { id: string }).id)!;
        repository.prepareOperation({ missionId: recoveredMission.id, stepId: recoveredMission.currentStepId!,
          attemptId: repository.listAttempts(recoveredMission.id).at(-1)!.id, operationKey: "transport-tool-2",
          toolName: "shell_command", safetyClass: "READ_ONLY", operationInput: { command } }, recoveredMission.fencingToken);
        await emit({ type: "item.started", item: { id: "tool-2", type: "command_execution", command, status: "in_progress" } });
        await emit({ type: "item.completed", item: { id: "tool-2", type: "command_execution", command,
          aggregated_output: path, exit_code: 0, status: "completed" } });
        await emit({ type: "item.completed", item: { id: "final", type: "agent_message",
          text: "The committed result was preserved and the recovered continuation completed." } });
      } else {
        const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
        if (!nonce) throw new Error("verifier nonce missing");
        await emit({ type: "item.completed", item: { id: "verified", type: "agent_message",
          text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>verified</REASON_CODE><GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
      }
      await emit({ type: "turn.completed" });
      return { exitCode: 0, threadId, stderr: "", cancelled: false };
    } };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(path, "workbench.log")),
      undefined, postTool, processRecovery);
    const conversation = manager.createConversation({ cwd: path, model: "chatgpt-web/high" });
    await manager.submitTurn(conversation.id, "Use two read-only tools and recover transport without asking me to continue.");
    await waitFor(() => manager.activeTurnCount() === 0, 5_000);

    const mission = repository.latestMissionForConversation(conversation.id)!;
    const operations = repository.listOperations(mission.id);
    expect(mission.status).toBe("COMPLETED");
    expect(prompts).toHaveLength(3);
    expect(firstPhysicalExecutions).toBe(1);
    expect(secondPhysicalExecutions).toBe(1);
    expect(operations).toHaveLength(2);
    expect(new Set(operations.map(operation => operation.canonicalInputHash)).size).toBe(2);
    expect(repository.listAttempts(mission.id).every(attempt => !attempt.codexThreadId || attempt.codexThreadId === threadId)).toBe(true);
    const events = repository.listRecoveryEvents(mission.id);
    expect(events.some(event => event.eventType === "COMPONENT_RESTART_SUCCEEDED")).toBe(true);
    expect(events.some(event => event.eventType === "MISSION_RECOVERY_EXHAUSTED")).toBe(false);
    expect(database.listMessages(conversation.id).filter(message => message.eventType === "USER")).toHaveLength(1);
    expect(database.listMessages(conversation.id).filter(message => message.eventType === "ASSISTANT")).toHaveLength(1);
    database.close();
  });

  test("an ambiguous native relay envelope waits for user without tool dispatch or component recovery", async () => {
    const path = mkdtempSync(join(tmpdir(), "cww-manager-native-envelope-"));
    temporaryDirectories.push(path);
    const database = new WorkbenchDatabase(join(path, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const postTool = new PostToolRecoveryCoordinator(repository, { instanceId: "manager-native-envelope" });
    const processRecovery = new MissionRecoveryCoordinator(repository,
      new MissionJournalFlusher(database, join(path, "mission.jsonl")), {
        instanceId: "manager-native-envelope",
        sleep: async () => {},
      });
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b0908dd";
    let physicalTurns = 0;
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(_options, emit) {
      physicalTurns += 1;
      await emit({ type: "thread.started", thread_id: threadId });
      await emit({ type: "error", message: "[native_tool_relay_invalid_envelope] ChatGPT native tool relay remained malformed after 3 completed attempts" });
      return { exitCode: 1, threadId, stderr: "native relay rejected", cancelled: false };
    } };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(path, "workbench.log")),
      undefined, postTool, processRecovery);
    const conversation = manager.createConversation({ cwd: path, model: "chatgpt-web/high" });

    await manager.submitTurn(conversation.id, "Produce one strict native relay decision.");
    await waitFor(() => manager.activeTurnCount() === 0, 5_000);

    const mission = repository.latestMissionForConversation(conversation.id)!;
    expect(physicalTurns).toBe(1);
    expect(mission.status).toBe("WAITING_USER");
    expect(mission.recoveryCount).toBe(0);
    expect(repository.listOperations(mission.id)).toHaveLength(0);
    expect(repository.listAttempts(mission.id).at(-1)).toMatchObject({
      status: "FAILED_RECOVERABLE",
      failureCode: "native_tool_relay_unsafe_to_execute",
    });
    expect(repository.listRecoveryEvents(mission.id)
      .filter(event => event.eventType.startsWith("COMPONENT_RESTART"))).toHaveLength(0);
    expect(database.listMessages(conversation.id).at(-1)).toMatchObject({
      eventType: "SYSTEM_STATUS",
      metadata: { code: "native_relay_waiting_user", duplicateExecutionAllowed: false },
    });
    database.close();
  });

  test("a wrapped native preflight failure waits safely without Provider component recovery", async () => {
    const path = mkdtempSync(join(tmpdir(), "cww-manager-native-preflight-"));
    temporaryDirectories.push(path);
    const database = new WorkbenchDatabase(join(path, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const postTool = new PostToolRecoveryCoordinator(repository, { instanceId: "manager-native-preflight" });
    const processRecovery = new MissionRecoveryCoordinator(repository,
      new MissionJournalFlusher(database, join(path, "mission.jsonl")), {
        instanceId: "manager-native-preflight", sleep: async () => {},
      });
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b0908de";
    let physicalTurns = 0;
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(_options, emit) {
      physicalTurns += 1;
      await emit({ type: "thread.started", thread_id: threadId });
      await emit({ type: "error", message: "stream disconnected before completion: [native_tool_relay_pre_dispatch_validator_rejected] PowerShell pre-dispatch validation timed out repeatedly after 3 completed candidate attempts; no tool was dispatched" });
      return { exitCode: 1, threadId, stderr: "preflight rejected", cancelled: false };
    } };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(path, "workbench.log")),
      undefined, postTool, processRecovery);
    const conversation = manager.createConversation({ cwd: path, model: "chatgpt-web/high" });

    await manager.submitTurn(conversation.id, "Read one isolated fixture.");
    await waitFor(() => manager.activeTurnCount() === 0, 5_000);

    const mission = repository.latestMissionForConversation(conversation.id)!;
    expect(physicalTurns).toBe(1);
    expect(mission.status).toBe("WAITING_USER");
    expect(mission.recoveryCount).toBe(0);
    expect(repository.listOperations(mission.id)).toHaveLength(0);
    expect(repository.listAttempts(mission.id).at(-1)).toMatchObject({
      status: "FAILED_RECOVERABLE",
      failureClass: "NATIVE_TOOL_PREFLIGHT_FAILURE",
      failureCode: "native_tool_relay_pre_dispatch_validator_rejected",
    });
    expect(repository.listRecoveryEvents(mission.id)
      .filter(event => event.eventType.startsWith("COMPONENT_RESTART"))).toHaveLength(0);
    const preflightCheckpoint = repository.listCheckpoints(mission.id).find(checkpoint => {
      const state = checkpoint.state as Record<string, unknown>;
      return state.missionEvent === "NATIVE_TOOL_RELAY_WAITING_USER";
    });
    expect(preflightCheckpoint?.state).toMatchObject({
      reasonCode: "NATIVE_TOOL_PREFLIGHT_REJECTED",
      toolDispatched: false,
      componentRecoveryScheduled: false,
    });
    database.close();
  });

  test("namespaces reset CLI item ids across multiple resumed turns", async () => {
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b09082e";
    const toolTurn = (output: string): Script => async (_options, emit) => {
      await emit({ type: "thread.started", thread_id: threadId });
      await emit({ type: "item.started", item: { id: "item_0", type: "command_execution", command: "Get-Date", status: "in_progress" } });
      await emit({ type: "item.completed", item: { id: "item_0", type: "command_execution", command: "Get-Date", aggregated_output: output, exit_code: 0, status: "completed" } });
      await emit({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: output } });
      await emit({ type: "turn.completed" });
      return { exitCode: 0, threadId, stderr: "", cancelled: false };
    };
    const runner = new ScriptedRunner([toolTurn("first"), toolTurn("second")]);
    const { database, manager } = harness(runner);
    const conversation = manager.createConversation({ cwd: process.cwd() });
    await manager.submitTurn(conversation.id, "first turn");
    await waitFor(() => manager.activeTurnCount() === 0);
    await manager.submitTurn(conversation.id, "second turn");
    await waitFor(() => manager.activeTurnCount() === 0);
    const calls = database.listMessages(conversation.id).filter(message => message.eventType === "TOOL_CALL");
    const outputs = database.listMessages(conversation.id).filter(message => message.eventType === "TOOL_OUTPUT");
    expect(calls).toHaveLength(2);
    expect(outputs.map(message => message.content)).toEqual(["first", "second"]);
    expect(calls[0]?.itemId).not.toBe(calls[1]?.itemId);
    database.close();
  });

  test("stopping after a write-like tool does not dispatch that tool twice", async () => {
    let writes = 0;
    const threadId = "019ff0ab-30ef-7220-af3d-2d5c0b09082e";
    const runner = new ScriptedRunner([
      async (_options, emit, signal) => {
        await emit({ type: "thread.started", thread_id: threadId });
        writes += 1;
        await emit({ type: "item.started", item: { id: "write-1", type: "command_execution", command: "mock-write", status: "in_progress" } });
        await emit({ type: "item.completed", item: { id: "write-1", type: "command_execution", command: "mock-write", aggregated_output: "written", exit_code: 0, status: "completed" } });
        while (!signal.aborted) await Bun.sleep(5);
        return { exitCode: 1, threadId, stderr: "", cancelled: true };
      },
      completed(threadId, "continued without repeating write"),
    ]);
    const { database, manager } = harness(runner);
    const conversation = manager.createConversation({ cwd: process.cwd() });
    await manager.submitTurn(conversation.id, "write once");
    await waitFor(() => database.listMessages(conversation.id).some(message => message.eventType === "TOOL_OUTPUT"));
    expect(manager.stopTurn(conversation.id)).toBe(true);
    await waitFor(() => manager.activeTurnCount() === 0);
    await manager.submitTurn(conversation.id, "continue");
    await waitFor(() => manager.activeTurnCount() === 0);
    expect(writes).toBe(1);
    expect(runner.calls[1]?.threadId).toBe(threadId);
    database.close();
  });

  test("stop converges the thread-fenced Mission and rejects a second live writer", async () => {
    const path = mkdtempSync(join(tmpdir(), "cww-manager-stop-mission-"));
    temporaryDirectories.push(path);
    const database = new WorkbenchDatabase(join(path, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const missionRecovery = new PostToolRecoveryCoordinator(repository, { instanceId: "manager-stop" });
    const runner = new ScriptedRunner([async (_options, emit, signal) => {
      await emit({ type: "thread.started", thread_id: "019ff0ab-30ef-7220-af3d-2d5c0b0908bb" });
      while (!signal.aborted) await Bun.sleep(5);
      return { exitCode: 1, threadId: "019ff0ab-30ef-7220-af3d-2d5c0b0908bb", stderr: "", cancelled: true };
    }]);
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(path, "workbench.log")),
      undefined, missionRecovery);
    const conversation = manager.createConversation({ cwd: path });
    await manager.submitTurn(conversation.id, "hold until stopped");
    await waitFor(() => Boolean(database.getSessionLink(conversation.id)?.codexThreadId));
    const second = repository.createMission({ conversationId: conversation.id, title: "orphan",
      goal: "second live writer" });
    expect(() => repository.acquireMissionLease(second.id, "manager-stop", 60_000))
      .toThrow("Codex thread lease is held by another live Mission writer");
    expect(manager.stopTurn(conversation.id)).toBe(true);
    await waitFor(() => manager.activeTurnCount() === 0);
    expect(repository.listMissionsForConversation(conversation.id).map(value => value.status)).toEqual(["CANCELLED", "QUEUED"]);
    expect(repository.getMission(second.id)).toMatchObject({ ownerInstanceId: null, fencingToken: 0 });
    expect(repository.recoveryHealth().activeMissions).toBe(0);
    database.close();
  });

  test("stop settles a durable Mission even after its in-memory Turn is gone", () => {
    const path = mkdtempSync(join(tmpdir(), "cww-manager-stop-orphan-"));
    temporaryDirectories.push(path);
    const database = new WorkbenchDatabase(join(path, "workbench.sqlite"));
    const repository = new MissionRepository(database);
    const missionRecovery = new PostToolRecoveryCoordinator(repository, { instanceId: "manager-stop-orphan" });
    const runner = new ScriptedRunner([]);
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(path, "workbench.log")),
      undefined, missionRecovery);
    const conversation = manager.createConversation({ cwd: path });
    const mission = missionRecovery.createTurnMission({ conversationId: conversation.id, title: "orphan", goal: "stale" });
    expect(manager.activeTurnCount()).toBe(0);
    expect(manager.stopTurn(conversation.id)).toBe(true);
    expect(repository.getMission(mission.mission.id)?.status).toBe("CANCELLED");
    expect(repository.recoveryHealth().activeMissions).toBe(0);
    expect(database.getConversation(conversation.id)?.status).toBe("idle");
    database.close();
  });

  test("rejects parallel turns and transcript-only continuation", async () => {
    const runner = new ScriptedRunner([async (_options, _emit, signal) => {
      while (!signal.aborted) await Bun.sleep(5);
      return { exitCode: 1, threadId: null, stderr: "", cancelled: true };
    }]);
    const { database, manager } = harness(runner);
    const first = manager.createConversation({ cwd: process.cwd() });
    const second = manager.createConversation({ cwd: process.cwd() });
    await manager.submitTurn(first.id, "hold");
    expect(manager.submitTurn(second.id, "parallel")).rejects.toMatchObject({ code: "another_turn_active" });
    manager.stopTurn(first.id);
    await waitFor(() => manager.activeTurnCount() === 0);
    const transcript = database.createConversation({ cwd: process.cwd(), model: "chatgpt-web/medium", effort: "high", status: "read_only", imported: true });
    expect(manager.submitTurn(transcript.id, "continue")).rejects.toMatchObject({ code: "transcript_read_only" });
    database.close();
  });
});
