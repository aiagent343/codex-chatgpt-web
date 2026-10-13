import { expect, test } from "bun:test";
import { strFromU8, unzipSync } from "fflate";
import {
  compileChatGptWebPrompt, compileNativeRelayRegenerationPrompt,
  compileNativeRelayFreeformInputCorrectionPrompt, compileNativeRelayPowerShellSyntaxCorrectionPrompt,
  compileNativeRelayCapabilityCorrectionPrompt, compileNativeRelayPatchStrategyCorrectionPrompt,
  compilePostToolContinuationRecoveryPrompt,
} from "../src/adapters/chatgpt-web/prompt";
import { createLosslessTransportPlan } from "../src/adapters/chatgpt-web/lossless-transport";
import { CHATGPT_WEB_MODEL_ID } from "../src/adapters/chatgpt-web/model";
import type { CodexParsedRequest } from "../src/types";

const nonce = "0123456789abcdef0123456789abcdef";
const capabilities = { localToolsEnabled: false, proAvailable: true };
const output = "unabridged fixture \\n \\t \\中文\r\n".repeat(7000);
const request: CodexParsedRequest = {
  modelId: CHATGPT_WEB_MODEL_ID,
  stream: true,
  context: {
    messages: [
      { role: "user", content: "Fixture task; choose the next action from the actual tool result.", timestamp: 1 },
      { role: "assistant", content: [{ type: "toolCall", id: "call_exact", name: "shell_command", arguments: { command: "fixture" } }], timestamp: 2 },
      { role: "toolResult", toolCallId: "call_exact", toolName: "shell_command", content: output, isError: false, timestamp: 3 },
    ],
    tools: [{ name: "shell_command", description: "Offline schema fixture", parameters: { type: "object", properties: { command: { type: "string" } } } }],
  },
  options: { reasoning: "high", toolChoice: "auto", parallelToolCalls: false },
};

// Regression of prompt composition, not a claim that an LLM follows the prompt.
const compilers = [
  ["ordinary", () => compileChatGptWebPrompt(request, capabilities, undefined, true, nonce)],
  ["framing retry", () => compileNativeRelayRegenerationPrompt(request, capabilities, nonce, 1, "unprotected_tool_presentation")],
  ["JSON retry", () => compileNativeRelayRegenerationPrompt(request, capabilities, nonce, 1, "invalid_json_presentation")],
  ["freeform correction", () => compileNativeRelayFreeformInputCorrectionPrompt(request, capabilities, nonce, 1)],
  ["PowerShell correction", () => compileNativeRelayPowerShellSyntaxCorrectionPrompt(request, capabilities, nonce, 1)],
  ["capability correction", () => compileNativeRelayCapabilityCorrectionPrompt(request, capabilities, nonce, 1)],
  ["patch correction", () => compileNativeRelayPatchStrategyCorrectionPrompt(request, capabilities, nonce, 1)],
  ["post-tool recovery", () => compilePostToolContinuationRecoveryPrompt(request, capabilities, nonce, { version: 1 })],
] as const;

for (const [name, compile] of compilers) {
  test(`${name}: large-context footer retains TOOL presentation and raw FINAL distinction`, () => {
    const compiled = compile();
    const closing = compiled.text.indexOf("</codex_context_json>");
    const footer = compiled.text.slice(closing);
    expect(compiled.text.length).toBeGreaterThan(100_000);
    expect(footer).toContain("For tool_call or tool_calls: emit one json code block fenced with eight tildes");
    expect(footer).toContain("containing a single JSON object with nonce, decision and the native tool name/arguments");
    expect(footer).toContain("Do not encode that object as a string");
    expect(footer).toContain("For DECISION_FINAL: leave the envelope raw and unfenced");
    expect(footer).toContain(nonce);
    const encoded = compiled.text.split("<codex_context_json>\n")[1]!.split("\n</codex_context_json>")[0]!;
    const context = JSON.parse(encoded);
    expect(context.messages[2]).toEqual({ role: "tool_result", tool_call_id: "call_exact", tool_name: "shell_command", content: output, is_error: false });
    expect(context.parallel_tool_calls).toBe(false);
    expect(context.tool_choice).toBe("auto");
    expect(compiled.contextTransport?.compactedToolResults).toBe(0);
  });
}

for (const tier of ["attachment", "zip"] as const) {
  test(`${tier}: visible wrapper preserves the attached decision-specific presentation without altering source`, () => {
    const compiled = compilers[0][1]();
    const plan = createLosslessTransportPlan(compiled.text, "framing-fixture", { forceTier: tier });
    expect(plan.composerText).toContain("Follow the attached request's exact decision format and presentation rules");
    expect(plan.composerText).toContain("Do not add another encoding layer");
    expect(plan.composerText).toContain("A progress report is not a final execution result");
    expect(plan.composerText).toContain("including tool_choice and any prohibition on tool use");
    expect(plan.composerText).not.toContain("JSON-stringify the whole envelope");
    expect(plan.composerText).not.toContain("nonce-framed tool decision");
    expect(plan.composerText.length).toBeLessThan(2000);
    const source = tier === "zip"
      ? strFromU8(unzipSync(plan.files[0]!.buffer)[plan.manifest.request_filename]!)
      : plan.files.find(file => file.kind === "context-request")!.buffer.toString("utf8");
    expect(source).toBe(compiled.text);
    expect(plan.composerText).not.toContain("call_exact");
    expect(plan.composerText).not.toContain("Fixture task");
  });
}

test("non-relay compaction, read-only and MCP paths do not acquire a native TOOL presentation footer", () => {
  for (const compiled of [
    compileChatGptWebPrompt({ ...request, _compactionRequest: true }, capabilities),
    compileChatGptWebPrompt({ ...request, options: { reasoning: "max" } }, capabilities),
    compileChatGptWebPrompt(request, { localToolsEnabled: true, proAvailable: true }, "turn_" + "a".repeat(32)),
  ]) {
    const footer = compiled.text.slice(compiled.text.indexOf("</codex_context_json>"));
    expect(footer).not.toContain("DECISION_TOOL_CALL");
    expect(footer).not.toContain("eight tildes");
  }
});

for (const tier of ["attachment", "zip"] as const) {
  test(`${tier}: generic wrapper does not override a tool-prohibited or non-relay request`, () => {
    for (const compiled of [
      compileChatGptWebPrompt({ ...request, options: { ...request.options, toolChoice: "none" } }, capabilities, undefined, true, nonce),
      compileChatGptWebPrompt({ ...request, _compactionRequest: true }, capabilities),
      compileChatGptWebPrompt({ ...request, options: { reasoning: "max" } }, capabilities),
    ]) {
      const plan = createLosslessTransportPlan(compiled.text, "authority-fixture", { forceTier: tier });
      expect(plan.composerText).toContain("including tool_choice and any prohibition on tool use");
      expect(plan.composerText).not.toContain("those local tools are available");
      expect(plan.composerText).not.toContain("JSON-stringify");
      expect(plan.composerText).not.toContain("DECISION_TOOL_CALL");
      const source = tier === "zip"
        ? strFromU8(unzipSync(plan.files[0]!.buffer)[plan.manifest.request_filename]!)
        : plan.files.find(file => file.kind === "context-request")!.buffer.toString("utf8");
      expect(source).toBe(compiled.text);
    }
  });
}

test("direct lossless transport remains an exact pass-through", () => {
  const text = "Exact non-relay input \"text\" \\path\r\n";
  const plan = createLosslessTransportPlan(text, "direct");
  expect(plan.composerText).toBe(text);
  expect(plan.files).toEqual([]);
});
