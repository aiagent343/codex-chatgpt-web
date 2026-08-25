import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { strFromU8, unzipSync } from "fflate";
import { encodeCodexAgentLoopHandoff, parseCodexAgentLoopHandoff }
  from "../src/workbench/mission/agent-loop-handoff";
import { compileChatGptWebPrompt } from "../src/adapters/chatgpt-web/prompt";
import { CHATGPT_WEB_MODEL_ID } from "../src/adapters/chatgpt-web/model";
import { createLosslessTransportPlan } from "../src/adapters/chatgpt-web/lossless-transport";
import type { CodexParsedRequest } from "../src/types";

function source(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

describe("Codex harness parity contracts", () => {
  test("runtime handoff is strict, whole-message framed, and nonce-trace bound", () => {
    const value = { schemaVersion: 1 as const, kind: "COMPLETED_OPERATION_RECONCILIATION" as const,
      missionId: "mission-a", operationIds: ["operation-a", "operation-a", "operation-b"], traceId: "trace-a" };
    const encoded = encodeCodexAgentLoopHandoff(value);
    expect(parseCodexAgentLoopHandoff(encoded)).toEqual({ ...value, operationIds: ["operation-a", "operation-b"] });
    expect(parseCodexAgentLoopHandoff(`prefix${encoded}`)).toBeNull();
    expect(parseCodexAgentLoopHandoff(`${encoded}suffix`)).toBeNull();
    expect(parseCodexAgentLoopHandoff("<zhiluopan_codex_agent_loop_handoff>{bad}</zhiluopan_codex_agent_loop_handoff>"))
      .toBeNull();
  });

  test("handoff rejects empty or unbounded operation identity sets", () => {
    expect(() => encodeCodexAgentLoopHandoff({ schemaVersion: 1, kind: "COMPLETED_OPERATION_RECONCILIATION",
      missionId: "mission", operationIds: [], traceId: "trace" })).toThrow("Invalid Codex agent-loop handoff");
    expect(() => encodeCodexAgentLoopHandoff({ schemaVersion: 1, kind: "COMPLETED_OPERATION_RECONCILIATION",
      missionId: "mission", operationIds: Array.from({ length: 65 }, (_, index) => `operation-${index}`), traceId: "trace" }))
      .toThrow("Invalid Codex agent-loop handoff");
  });

  test("Runtime liveness never interprets technical Tool Result semantics", () => {
    const progress = source("src/workbench/mission/agent-loop-progress.ts");
    const recovery = source("src/workbench/mission/post-tool-recovery.ts");
    expect(progress).not.toContain("PathNotFound");
    expect(progress).not.toContain("rejectedHypothesis");
    expect(progress).not.toContain("exitCode");
    expect(progress).not.toContain("operationInput");
    expect(recovery).not.toContain("semanticGuard");
    expect(recovery).not.toContain("AUTONOMOUS_CONTINUATION_TURN");
    expect(recovery).not.toContain("FORCE_REPLAN_TURN");
    expect(recovery).not.toContain("classifyTerminalOperationOutcome");
  });

  test("Browser Provider transports complete Tool Results without strategy or custom compaction", () => {
    const output = `Exit code: 1\r\nUNIQUE_TOOL_RESULT_${"x".repeat(150_000)}`;
    const parsed = { modelId: CHATGPT_WEB_MODEL_ID, stream: true, options: { reasoning: "high" },
      context: { messages: [{ role: "user", content: "inspect", timestamp: 1 },
        { role: "toolResult", toolCallId: "call-a", toolName: "shell_command", isError: true,
          content: output, timestamp: 2 }], tools: [{ name: "shell_command", description: "shell",
          parameters: { type: "object", properties: { command: { type: "string" } } } }] } } as CodexParsedRequest;
    const compiled = compileChatGptWebPrompt(parsed, { localToolsEnabled: false, proAvailable: true },
      undefined, true, "0123456789abcdef0123456789abcdef");
    expect(compiled.text).toContain(output.replaceAll("\r", "\\r").replaceAll("\n", "\\n"));
    expect(compiled.contextTransport).toMatchObject({ mode: "inline", compactedToolResults: 0 });
    expect(compiled.text).not.toContain("materially different");
    expect(compiled.text).not.toContain("Do not loop on a failed call");
    expect(compiled.text).not.toContain("Convert.ToHexString");
  });

  test("BROWSER_CHATGPT_IS_MODEL_ONLY and CODEX_IS_ONLY_SEMANTIC_AGENT across large transport", () => {
    const completeCodexRequest = `CODEX_REQUEST_HEAD\n${"任务上下文\\\"\r\n".repeat(30_000)}CODEX_REQUEST_TAIL`;
    const plan = createLosslessTransportPlan(completeCodexRequest, "parity-large-request");
    expect(plan.tier).toBe("zip");
    const archive = unzipSync(new Uint8Array(plan.files[0]!.buffer));
    expect(strFromU8(archive[plan.manifest.request_filename]!)).toBe(completeCodexRequest);
    expect(plan.composerText).toContain("complete Codex model request");
    expect(plan.composerText).not.toMatch(/choose|strategy|command|path|PowerShell|stderr/i);

    const runtimeProgress = source("src/workbench/mission/agent-loop-progress.ts");
    const providerTransport = source("src/adapters/chatgpt-web/lossless-transport.ts");
    expect(runtimeProgress).not.toContain("rejectedHypothesis");
    expect(providerTransport).not.toMatch(/PathNotFound|remote_config|\.ssh|runtime_data/);
  });

  test("Codex native context lifecycle stays in Codex, not Runtime semantic summary", () => {
    const integration = source("src/codex-integration.ts");
    const server = source("src/server.ts");
    const bridge = source("src/bridge.ts");
    const runtimeProgress = source("src/workbench/mission/agent-loop-progress.ts");
    const runtimeRecovery = source("src/workbench/mission/recovery.ts");

    expect(integration).toContain("remote_compaction_v2 = true # Managed by codex-chatgpt-web: enables native Codex context lifecycle.");
    expect(server).toContain("parsed._compactionRequest === true");
    expect(server).toContain("bridgeToResponsesSSE");
    expect(bridge).toContain('type: "compaction"');
    expect(runtimeProgress).not.toMatch(/compact|summary|summar/i);
    expect(runtimeRecovery).not.toMatch(/COMPACT_PROMPT|compaction_trigger|encodeCompactionSummary|compileChatGptWebPrompt/i);
  });

  test("Workbench resumes the native Codex thread instead of rebuilding transcript history", () => {
    const runner = source("src/workbench/codex-runner.ts");
    const manager = source("src/workbench/manager.ts");
    expect(runner).toContain('...(options.threadId ? ["resume"] : [])');
    expect(runner).toContain('...(options.threadId ? [options.threadId] : [])');
    expect(manager).toContain("codexThreadId: threadId");
    expect(manager).not.toContain("rejectedHypothesis");
  });
});
