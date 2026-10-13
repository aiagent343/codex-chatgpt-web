import { expect, test } from "bun:test";
import { parseRequest } from "../src/responses/parser";
import { compileChatGptWebPrompt, compileNativeRelayRegenerationPrompt } from "../src/adapters/chatgpt-web/prompt";
import { CHATGPT_WEB_MODEL_ID } from "../src/adapters/chatgpt-web/model";

const nonce = "0123456789abcdef0123456789abcdef";
const capabilities = { localToolsEnabled: false, proAvailable: true };
function request(toolChoice: "auto" | "none" | "required" = "auto") {
  return parseRequest({ model: CHATGPT_WEB_MODEL_ID, stream: true, tool_choice: toolChoice,
    tools: [{ type: "function", name: "shell_command", description: "Run a local command",
      parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } }],
    input: [
      { role: "user", content: "Implement the requested application in the workspace." },
      { role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "I will inspect the workspace." }] },
      { role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Earlier candidate lacked the implementation." }] },
      { role: "assistant", content: [{ type: "output_text", text: "Legacy unphased text." }] },
      { role: "user", content: "Finish the implementation, preserving earlier evidence." },
    ],
  });
}

test("Responses assistant phases survive compilation into the complete browser context", () => {
  const parsed = request();
  const source = parsed.context.messages.filter(message => message.role === "assistant");
  expect(source.map(message => message.phase)).toEqual(["commentary", "final_answer", undefined]);
  const compiled = compileChatGptWebPrompt(parsed, capabilities, undefined, true, nonce);
  const envelope = JSON.parse(compiled.text.match(/<codex_context_json>\n([\s\S]*?)\n<\/codex_context_json>/)![1]!);
  const replay = envelope.messages.filter((message: { role: string }) => message.role === "assistant");
  expect(replay.map((message: { phase?: string }) => message.phase)).toEqual(["commentary", "final_answer", undefined]);
  expect(replay[2]).not.toHaveProperty("phase");
  expect(replay.map((message: { content: unknown }) => message.content)).toEqual(source.map(message => message.content));
});

for (const choice of ["auto", "none", "required"] as const) {
  test(`native relay completion guidance preserves task authority and tool_choice ${choice}`, () => {
    const parsed = request(choice);
    for (const compiled of [compileChatGptWebPrompt(parsed, capabilities, undefined, true, nonce),
      compileNativeRelayRegenerationPrompt(parsed, capabilities, nonce, 1)]) {
      expect(compiled.text).toContain("DECISION_FINAL ends the outer Codex turn");
      expect(compiled.text).toContain("A plan, promise, or progress report is not a completed execution result");
      expect(compiled.text).toContain("Do not perform implementation work inside a verification-only or otherwise tool-prohibited request");
      expect(compiled.text).toContain("honest partial result with the specific blocker");
      expect(compiled.text).toContain(`"tool_choice":"${choice}"`);
      const resume = compiled.text.slice(compiled.text.indexOf("<codex_transport_resume>"));
      expect(resume).toContain("Do not end the turn with a progress-only FINAL");
      expect(compiled.text).not.toContain("Get-ChildItem");
      expect(compiled.text).not.toContain("通达信");
    }
  });
}

test("compaction retains phase metadata without native execution/FINAL guidance", () => {
  const parsed = { ...request(), _compactionRequest: true as const };
  const compiled = compileChatGptWebPrompt(parsed, capabilities, undefined, true, nonce);
  expect(compiled.text).toContain('"phase":"commentary"');
  expect(compiled.text).toContain('"phase":"final_answer"');
  expect(compiled.text).toContain("This is a Codex history-compaction checkpoint");
  expect(compiled.text).not.toContain("DECISION_FINAL ends the outer Codex turn");
  expect(compiled.text).not.toContain("Do not end the turn with a progress-only FINAL");
});
