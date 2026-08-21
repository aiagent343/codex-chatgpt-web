import { expect, test } from "bun:test";
import {
  buildCompactV1Output,
  decodeCompactionEnvelope,
  encodeCompactionSummary,
  extractTrailingCompletedToolLedger,
  extractCompactUserMessages,
  isReadableCompactionSummaryText,
  SUMMARY_PREFIX,
} from "../src/responses/compaction";
import { parseRequest } from "../src/responses/parser";

test("recognizes both Codex v1 and transparent v2 readable compaction summaries", () => {
  expect(isReadableCompactionSummaryText(`${SUMMARY_PREFIX}\nv1 summary`)).toBe(true);
  expect(isReadableCompactionSummaryText(`${SUMMARY_PREFIX}\n\nv2 summary`)).toBe(true);
  expect(isReadableCompactionSummaryText(`${SUMMARY_PREFIX}not a summary boundary`)).toBe(false);
});

test("v1 compaction keeps only the newest ten structured images without copying them into text", () => {
  const input = Array.from({ length: 12 }, (_, index) => ({
    type: "message",
    role: "user",
    id: `user-${index}`,
    metadata: { source: `turn-${index}` },
    content: [
      { type: "input_text", text: `request-${index}` },
      {
        type: "input_image",
        image_url: `data:image/png;base64,image-${index}`,
        detail: "high",
      },
    ],
  }));

  const output = buildCompactV1Output(extractCompactUserMessages(input), "checkpoint");
  const retained = output.slice(0, -1) as Array<{
    id?: string;
    metadata?: { source?: string };
    content: Array<{ type: string; text?: string; image_url?: string; detail?: string }>;
  }>;
  expect(retained).toHaveLength(12);
  expect(retained.map(item => item.id)).toEqual(input.map(item => item.id));
  expect(retained.map(item => item.metadata?.source)).toEqual(input.map(item => item.metadata.source));
  const imageUrls = retained.flatMap(item => item.content
    .filter(block => block.type === "input_image")
    .map(block => block.image_url));
  expect(imageUrls).toEqual(input.slice(2).map(item => item.content[1]!.image_url));
  expect(retained.flatMap(item => item.content)
    .filter(block => block.type === "input_text")
    .every(block => !block.text?.includes("data:image"))).toBe(true);
  expect(retained.at(-1)?.content.at(-1)).toMatchObject({ detail: "high" });
});

test("v1 compaction drops persisted one-pixel image sentinels", () => {
  const placeholder = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const output = buildCompactV1Output(extractCompactUserMessages([{
    type: "message",
    role: "user",
    content: [
      { type: "input_text", text: "keep the request" },
      { type: "input_image", image_url: placeholder },
      { type: "input_image", image_url: "data:image/png;base64,real-image" },
    ],
  }]), "checkpoint");

  expect(JSON.stringify(output)).not.toContain(placeholder);
  expect(JSON.stringify(output)).toContain("data:image/png;base64,real-image");
});

test("transparent v2 compaction replays the terminal completed tool batch without semantic inference", () => {
  const raw = {
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "Inspect safely" }] },
      {
        type: "function_call", call_id: "call_tail", name: "shell_command",
        arguments: '{"command":"Get-ChildItem C:\\\\A\\\\.hidden"}',
      },
      { type: "function_call_output", call_id: "call_tail", output: "read-only output" },
      { type: "compaction_trigger" },
    ],
  };
  const ledger = extractTrailingCompletedToolLedger(raw);
  expect(ledger).toEqual([{
    kind: "function", callId: "call_tail", name: "shell_command",
    arguments: '{"command":"Get-ChildItem C:\\\\A\\\\.hidden"}', output: "read-only output",
  }]);

  const encrypted = encodeCompactionSummary("The inspection completed.", ledger);
  expect(decodeCompactionEnvelope(encrypted)).toEqual({
    summary: "The inspection completed.", completedToolLedger: ledger,
  });
  const parsed = parseRequest({
    model: "chatgpt-web/medium",
    input: [{ type: "compaction", encrypted_content: encrypted }],
  });
  expect(parsed.context.messages).toMatchObject([
    { role: "user", content: `${SUMMARY_PREFIX}\n\nThe inspection completed.` },
    { role: "assistant", content: [{ type: "toolCall", id: "call_tail", name: "shell_command", arguments: { command: "Get-ChildItem C:\\A\\.hidden" } }] },
    { role: "toolResult", toolCallId: "call_tail", toolName: "shell_command", content: "read-only output" },
  ]);
});
