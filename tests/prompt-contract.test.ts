import { expect, test } from "bun:test";
import { compileChatGptWebPrompt } from "../src/adapters/chatgpt-web/prompt";
import { CHATGPT_WEB_MODEL_ID } from "../src/adapters/chatgpt-web/model";
import { parseRequest } from "../src/responses/parser";
import type { CodexParsedRequest } from "../src/types";

function request(reasoning: "low" | "high" | "max"): CodexParsedRequest {
  return {
    modelId: CHATGPT_WEB_MODEL_ID,
    context: {
      systemPrompt: ["preserve-system"],
      messages: [
        { role: "developer", content: "preserve-developer", timestamp: 1 },
        { role: "user", content: "perform the task", timestamp: 2 },
      ],
    },
    stream: true,
    options: { reasoning },
  };
}

test("tool-capable prompts resume the mandatory bind contract after the complete context envelope", () => {
  const token = "turn_12345678901234567890123456789012";
  const compiled = compileChatGptWebPrompt(
    request("high"),
    { localToolsEnabled: true, proAvailable: true },
    token,
  );
  const envelopeEnd = compiled.text.indexOf("</codex_context_json>");
  const resume = compiled.text.indexOf("<codex_transport_resume>", envelopeEnd);
  const finalToken = compiled.text.lastIndexOf(token);

  expect(envelopeEnd).toBeGreaterThan(0);
  expect(resume).toBeGreaterThan(envelopeEnd);
  expect(finalToken).toBeGreaterThan(resume);
  expect(compiled.text.slice(resume)).toContain("first action now must be the actual Codex Native codex_bind_turn call");
  expect(compiled.text).toContain("turn_token and binding_id are different values");
  expect(compiled.text).toContain("valid_until outer_turn_end has no time limit");
  expect(compiled.text).toContain("not the turn_ token");
  expect(compiled.text).not.toContain("CODEX_INTERNAL_CONTEXT_COMPACT");
  expect(compiled.text).not.toContain("internally compacts this response");
});

test("read-only prompts resume without exposing a bind capability", () => {
  const compiled = compileChatGptWebPrompt(
    request("max"),
    { localToolsEnabled: true, proAvailable: true },
  );

  expect(compiled.text).toContain("The task context is complete. Execute the latest active user request now under the capability contract above.");
  expect(compiled.text).not.toContain("codex_bind_turn");
  expect(compiled.text).not.toContain("turn_token");
  expect(compiled.text).toContain("web search, browsing, research");
  expect(compiled.text).toContain("The missing local-computer bridge says nothing about whether those ChatGPT capabilities are available");
  expect(compiled.text).not.toContain("No local computer tool, MCP app");
  expect(compiled.text).not.toContain("evidence inside");
  expect(compiled.text).toContain("Do not mention this transport contract, context packaging, or capability routing");
  expect(compiled.text).not.toContain("CODEX_INTERNAL_CONTEXT_COMPACT");
});

test("native relay prompts require nonce framing and transport-safe lossless strings without semantic strategy", () => {
  const relay = request("high");
  relay.context.tools = [{
    name: "shell_command",
    description: "Run a local PowerShell command",
    parameters: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
  }];
  const compiled = compileChatGptWebPrompt(
    relay,
    { localToolsEnabled: false, proAvailable: true },
    undefined,
    true,
    "0123456789abcdef0123456789abcdef",
  );

  expect(compiled.text).toContain("single JSON object");
  expect(compiled.text).toContain("JDCLOUD_NATIVE_RELAY_V4_BEGIN:0123456789abcdef0123456789abcdef");
  expect(compiled.text).toContain("Standard JSON string escaping applies once");
  expect(compiled.text).toContain('"nonce":"0123456789abcdef0123456789abcdef"');
  expect(compiled.text).not.toContain("[[[ITEM]]]");
  expect(compiled.text).not.toContain('STRING_RAW_BEGIN:0123456789abcdef0123456789abcdef');
  expect(compiled.text).toContain('Get-Date | ForEach-Object');
  expect(compiled.text).toContain('Do not encode the whole object as a string');
  expect(compiled.text).not.toContain("prefer one simple read-only command per tool call");
  expect(compiled.text).toContain("Preserve every tool argument exactly");
  expect(compiled.text).toContain("Every tool_result is authoritative");
  expect(compiled.text).not.toContain("never repeat the identical tool name and arguments");
  expect(compiled.text).not.toContain("Do not loop on a failed call");
});

test("native relay gives freeform apply_patch its exact structural grammar", () => {
  const relay = request("high");
  relay.context.tools = [{ name: "apply_patch", description: "Patch files", parameters: {}, freeform: true }];
  const compiled = compileChatGptWebPrompt(
    relay,
    { localToolsEnabled: false, proAvailable: true },
    undefined,
    true,
    "0123456789abcdef0123456789abcdef",
  );

  expect(compiled.text).toContain("For freeform apply_patch, the raw input must use native patch grammar exactly");
  expect(compiled.text).toContain("the first line is *** Begin Patch");
  expect(compiled.text).toContain("the final line is *** End Patch");
  expect(compiled.text).toContain("Never send an empty patch or a prose-only hunk");

  const manifestText = compiled.text.match(
    /<codex_native_tool_availability_json>\n([^\n]+)\n<\/codex_native_tool_availability_json>/,
  )?.[1];
  expect(manifestText).toBeDefined();
  const manifest = JSON.parse(manifestText!) as Record<string, any>;
  expect(manifest).toMatchObject({
    version: 1,
    frameVersion: 4,
    relayNonce: "0123456789abcdef0123456789abcdef",
    toolCount: 1,
    activeToolCount: 1,
    detailedSchemaLocation: "codex_context_json.tools",
    activeTools: [{
      name: "apply_patch",
      kind: "custom_freeform",
      description: "Patch files",
      parameters: {},
      inputContract: "arguments.input=string",
      grammar: { begin: "*** Begin Patch", end: "*** End Patch" },
    }],
  });
  expect(manifest.fullToolSchemaSha256).toMatch(/^[a-f0-9]{64}$/);
  expect(compiled.text.indexOf("<codex_native_tool_availability_json>"))
    .toBeLessThan(compiled.text.indexOf("<codex_context_json>"));
});

test("native relay availability manifest respects tool_choice none without hiding the detailed schema", () => {
  const relay = request("high");
  relay.context.tools = [{ name: "apply_patch", description: "Patch files", parameters: {}, freeform: true }];
  relay.options.toolChoice = "none";
  const compiled = compileChatGptWebPrompt(
    relay,
    { localToolsEnabled: false, proAvailable: true },
    undefined,
    true,
    "fedcba9876543210fedcba9876543210",
  );
  const manifestText = compiled.text.match(
    /<codex_native_tool_availability_json>\n([^\n]+)\n<\/codex_native_tool_availability_json>/,
  )?.[1];
  const manifest = JSON.parse(manifestText!) as Record<string, any>;
  expect(manifest).toMatchObject({ toolCount: 1, activeToolCount: 0, activeTools: [] });
  expect(compiled.text).toContain('"tools":[{"name":"apply_patch"');
  expect(compiled.text).toContain('"tool_choice":"none"');
});

test("App Server custom tool projects byte-exact freeform availability into the Browser prompt", () => {
  const parsed = parseRequest({
    model: CHATGPT_WEB_MODEL_ID,
    stream: true,
    input: "Create the requested file with apply_patch.",
    tools: [{
      type: "custom",
      name: "apply_patch",
      description: "Apply an exact native patch",
      format: { type: "grammar", syntax: "lark", definition: "start: /[\\s\\S]+/" },
    }],
    tool_choice: { type: "custom", name: "apply_patch" },
  });
  expect(parsed.context.tools).toEqual([{
    name: "apply_patch",
    description: "Apply an exact native patch",
    parameters: {
      type: "object",
      properties: { input: { type: "string", description: expect.any(String) } },
      required: ["input"],
    },
    freeform: true,
  }]);

  const compiled = compileChatGptWebPrompt(
    parsed,
    { localToolsEnabled: false, proAvailable: true },
    undefined,
    true,
    "00112233445566778899aabbccddeeff",
  );
  const manifestText = compiled.text.match(
    /<codex_native_tool_availability_json>\n([^\n]+)\n<\/codex_native_tool_availability_json>/,
  )?.[1];
  const manifest = JSON.parse(manifestText!) as Record<string, any>;
  expect(manifest).toMatchObject({
    toolCount: 1,
    activeToolCount: 1,
    activeTools: [{
      name: "apply_patch",
      kind: "custom_freeform",
      description: "Apply an exact native patch",
      inputContract: "arguments.input=string",
      grammar: { begin: "*** Begin Patch", end: "*** End Patch" },
    }],
  });
  expect(compiled.text).toContain('"tool_choice":{"name":"apply_patch"}');
});

test("compaction prompts are isolated summarization turns without local or native tool instructions", () => {
  const compact = request("high");
  compact._compactionRequest = true;
  const compiled = compileChatGptWebPrompt(
    compact,
    { localToolsEnabled: false, proAvailable: true },
  );

  expect(compiled.text).toContain("This is a Codex history-compaction checkpoint, not a normal task turn.");
  expect(compiled.text).toContain("Produce the requested checkpoint summary now without calling tools.");
  expect(compiled.text).not.toContain("codex_bind_turn");
  expect(compiled.text).not.toContain("web search, browsing, research");
  expect(compiled.text).not.toContain("missing local-computer bridge");
});

test("assigns prior assistant output to the model and never attributes Codex context to the human", () => {
  const attributed = request("max");
  attributed.context.messages = [
    { role: "user", content: "hi", timestamp: 1 },
    {
      role: "assistant",
      content: [{ type: "text", text: "Hi! How can I help?" }],
      timestamp: 2,
    },
    {
      role: "user",
      content: "what did I write before?\n<environment_context><cwd>/private/project</cwd></environment_context>",
      timestamp: 3,
    },
  ];
  const compiled = compileChatGptWebPrompt(
    attributed,
    { localToolsEnabled: true, proAvailable: true },
  );
  const encoded = compiled.text.match(/<codex_context_json>\n(.+)\n<\/codex_context_json>/s)?.[1];
  const envelope = JSON.parse(encoded!) as { messages: Array<Record<string, unknown>> };

  expect(envelope.messages[1]).toEqual({
    role: "assistant",
    content: [{ type: "text", text: "Hi! How can I help?" }],
  });
  expect(compiled.text).toContain("assistant messages are your own earlier replies");
  expect(compiled.text).toContain("environment_context, are operational context rather than human-authored text");
  expect(compiled.text).toContain("answer only from the human-authored text in user messages");
  expect(compiled.text).toContain("do not attribute, quote, summarize, or otherwise mention them");
});

test("a long task keeps the newest images and drops the overflow instead of failing", () => {
  const image = (marker: string) => ({
    type: "image" as const,
    imageUrl: `data:image/png;base64,${marker}`,
  });
  const markers = Array.from({ length: 13 }, (_unused, index) => `IMG${index + 1}`);
  const replayed: CodexParsedRequest = {
    modelId: CHATGPT_WEB_MODEL_ID,
    context: {
      systemPrompt: ["preserve-system"],
      messages: markers.map((marker, index) => ({
        role: "user" as const,
        content: [{ type: "text" as const, text: `step ${index + 1}` }, image(marker)],
        timestamp: index + 1,
      })),
    },
    stream: true,
    options: { reasoning: "high" },
  };

  const compiled = compileChatGptWebPrompt(
    replayed,
    { localToolsEnabled: true, proAvailable: true },
    "turn_12345678901234567890123456789012",
  );

  expect(compiled.images.map(entry => entry.imageUrl)).toEqual(
    markers.slice(-9).map(marker => `data:image/png;base64,${marker}`),
  );
  expect(compiled.text).toContain("older image not attached");
  expect(compiled.text).toContain("step 1");
  expect(compiled.text).toContain("step 13");
});

test("Web compaction reserves a context-file slot, attaches the newest nine images and never embeds base64 in text", () => {
  const imagePayloads = Array.from({ length: 13 }, (_unused, index) =>
    Buffer.from(`compaction-image-${index + 1}`).toString("base64"));
  const parsed: CodexParsedRequest = {
    modelId: CHATGPT_WEB_MODEL_ID,
    context: {
      systemPrompt: ["preserve-system"],
      messages: imagePayloads.map((payload, index) => ({
        role: "user" as const,
        content: [
          { type: "text" as const, text: `checkpoint ${index + 1}` },
          { type: "image" as const, imageUrl: `data:image/png;base64,${payload}` },
        ],
        timestamp: index + 1,
      })),
    },
    stream: true,
    options: { reasoning: "high" },
    _compactionRequest: true,
  };

  const compiled = compileChatGptWebPrompt(
    parsed,
    { localToolsEnabled: false, proAvailable: true },
  );

  expect(compiled.images.map(image => image.imageUrl)).toEqual(
    imagePayloads.slice(-9).map(payload => `data:image/png;base64,${payload}`),
  );
  expect(compiled.text).not.toContain("data:image");
  for (const payload of imagePayloads) expect(compiled.text).not.toContain(payload);
  expect(compiled.text.match(/"type":"image_attachment"/g)).toHaveLength(9);
  expect(compiled.text.match(/older image not attached/g)).toHaveLength(4);
});

test("persisted one-pixel image sentinels are not attached to ChatGPT", () => {
  const placeholder = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const parsed: CodexParsedRequest = {
    modelId: CHATGPT_WEB_MODEL_ID,
    context: {
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "inspect the real image" },
          ...Array.from({ length: 30 }, () => ({ type: "image" as const, imageUrl: placeholder })),
          { type: "image", imageUrl: "data:image/png;base64,real-image" },
        ],
        timestamp: 1,
      }],
    },
    stream: true,
    options: { reasoning: "high" },
  };

  const compiled = compileChatGptWebPrompt(parsed, { localToolsEnabled: false, proAvailable: true });

  expect(compiled.images.map(image => image.imageUrl)).toEqual(["data:image/png;base64,real-image"]);
  expect(compiled.text.match(/"type":"image_attachment"/g)).toHaveLength(1);
  expect(compiled.text).not.toContain("older image not attached");
});

test("the replayed context never carries a finished turn's broker handles", () => {
  const staleToken = "turn_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const staleBinding = "binding_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
  const token = "turn_12345678901234567890123456789012";
  const replayed: CodexParsedRequest = {
    modelId: CHATGPT_WEB_MODEL_ID,
    context: {
      systemPrompt: ["preserve-system"],
      messages: [
        { role: "user", content: "keep working", timestamp: 1 },
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "call_1", name: "codex_bind_turn", arguments: { turn_token: staleToken } }],
          timestamp: 2,
        },
        {
          role: "toolResult",
          toolCallId: "call_1",
          toolName: "codex_bind_turn",
          isError: false,
          content: `{"binding_id":"${staleBinding}"}`,
          timestamp: 3,
        },
      ],
    },
    stream: true,
    options: { reasoning: "high" },
  };

  const compiled = compileChatGptWebPrompt(replayed, { localToolsEnabled: true, proAvailable: true }, token);

  expect(compiled.text).not.toContain(staleToken);
  expect(compiled.text).not.toContain(staleBinding);
  expect(compiled.text).toContain("[retired turn handle]");
  expect(compiled.text).toContain("[retired binding handle]");
  expect(compiled.text).toContain(token);
  expect(compiled.text).toContain("keep working");
  const envelope = compiled.text.split("<codex_context_json>")[1]!.split("</codex_context_json>")[0]!.trim();
  expect(() => JSON.parse(envelope) as unknown).not.toThrow();
});

test("requires ChatGPT-native rich results to include a safe Markdown answer for Codex", () => {
  const compiled = compileChatGptWebPrompt(
    request("max"),
    { localToolsEnabled: true, proAvailable: true },
  );

  expect(compiled.text).toContain("also provide the relevant result as ordinary Markdown in the final answer");
  expect(compiled.text).toContain("A private ChatGPT UI widget never replaces the Markdown answer returned to Codex");
  expect(compiled.text).toContain("Never copy a ChatGPT widget's HTML, CSS, class names, or DOM markup");
});

test("uses the public Instant name without leaking the browser menu alias into the prompt", () => {
  const compiled = compileChatGptWebPrompt(
    request("low"),
    { localToolsEnabled: false, proAvailable: true },
  );

  expect(compiled.text).toContain("This is ChatGPT Web Instant with no Codex Native bridge to the user's local computer");
  expect(compiled.text).not.toContain("Instant 5.5");
});

test("native tool prompt preserves arguments without prescribing a technical strategy", () => {
  const native = request("high");
  native.context.tools = [{ name: "shell_command", description: "shell",
    parameters: { type: "object", properties: { command: { type: "string" } } } }];
  const compiled = compileChatGptWebPrompt(
    native,
    { localToolsEnabled: false, proAvailable: true },
    undefined,
    true,
    "0123456789abcdef0123456789abcdef",
  );

  expect(compiled.text).toContain("Preserve every tool argument exactly");
  expect(compiled.text).toContain("those tools ARE available in this exact response through the outer relay");
  expect(compiled.text).toContain("Never claim that the current environment lacks local shell");
  expect(compiled.text).not.toContain("Windows PowerShell 5.1");
  expect(compiled.text).not.toContain("Convert.ToHexString");
  expect(compiled.text).not.toContain("BitConverter");
});

test("preserves oversized Tool Results losslessly and leaves compaction to Codex", () => {
  const token = "turn_12345678901234567890123456789012";
  const largeContent = "x".repeat(600_000);
  const large = request("high");
  large.context.messages.push({
    role: "toolResult",
    toolCallId: "call_large",
    toolName: "exec_command",
    content: largeContent,
    isError: false,
    timestamp: 3,
  });
  const compiled = compileChatGptWebPrompt(
    large,
    { localToolsEnabled: true, proAvailable: true },
    token,
  );

  expect(compiled.text.length).toBeGreaterThan(600_000);
  expect(compiled.text).toContain(largeContent);
  expect(compiled.text).not.toContain("codex_tool_result_transport_excerpt");
  expect(compiled.text).toContain(token);
  expect(compiled.text).toContain(`<codex_context_json>`);
  expect(compiled.contextTransport?.mode).toBe("inline");
  expect(typeof compiled.contextTransport?.originalContextChars).toBe("number");
  expect(typeof compiled.contextTransport?.finalContextChars).toBe("number");
  expect(compiled.contextTransport?.compactedToolResults).toBe(0);
  const originalChars = compiled.contextTransport?.originalContextChars;
  const finalChars = compiled.contextTransport?.finalContextChars;
  expect(originalChars).toBe(finalChars);
});

test("preserves successful and failed Tool Results byte-for-byte", () => {
  const token = "turn_12345678901234567890123456789012";
  const failed = "Get-Content : Cannot find path 'C:\\missing.txt' because it does not exist.\r\nPathNotFound";
  const large = request("high");
  large.context.messages.push(
    { role: "toolResult", toolCallId: "call_large", toolName: "exec_command",
      content: "source-line\n".repeat(80_000), isError: false, timestamp: 3 },
    { role: "toolResult", toolCallId: "call_failed", toolName: "exec_command",
      content: failed, isError: true, timestamp: 4 },
  );
  const first = compileChatGptWebPrompt(large,
    { localToolsEnabled: true, proAvailable: true }, token);
  const second = compileChatGptWebPrompt(large,
    { localToolsEnabled: true, proAvailable: true }, token);

  expect(first.text).toBe(second.text);
  expect(first.text).toContain(JSON.stringify(failed).slice(1, -1));
  expect(first.text).toContain('"tool_call_id":"call_failed"');
  expect(first.text).toContain('"is_error":true');
  expect(first.text).toContain("source-line\\n".repeat(80_000));
  expect(first.contextTransport?.mode).toBe("inline");
  expect(first.contextTransport?.compactedToolResults).toBe(0);
});
