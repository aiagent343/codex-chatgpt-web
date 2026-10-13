import { expect, test } from "bun:test";
import { responseRequest } from "../src/server";
import { defaultConfig } from "../src/config";
import { COMPACT_PROMPT } from "../src/responses/compaction";
import type { CodexParsedRequest } from "../src/types";

const tail = (text = COMPACT_PROMPT.replaceAll("\n", "\r\n") + "\r\n") => ({
  type: "message", role: "user", content: [{ type: "input_text", text }],
});
const body = () => ({ model: "gpt-5.5-chatgpt-web-high", stream: false, tools: [], tool_choice: "auto",
  input: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Prior result." }] }, tail()],
});
async function dispatch(raw: unknown) {
  const observed: CodexParsedRequest[] = [];
  const response = await responseRequest(new Request("http://127.0.0.1/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(raw),
  }), defaultConfig("full"), () => ({ name: "read-only-summary-fixture", async runTurn(parsed, _incoming, emit) {
    observed.push(parsed);
    emit({ type: "text_delta", text: "Preserved task and result; continue verification.", phase: "final_answer" });
    emit({ type: "done", stopReason: "stop", endTurn: true });
  } }));
  return { response, observed };
}

test("pinned CLI local compaction is read-only but returns ordinary message output, not a remote blob", async () => {
  const { response, observed } = await dispatch(body());
  expect(response.status).toBe(200);
  expect(observed).toHaveLength(1);
  expect(observed[0]?._compactionRequest).toBe(true);
  expect(observed[0]?.context.tools).toBeUndefined();
  expect(observed[0]?.options.toolChoice).toBeUndefined();
  const result = await response.json() as { output: Array<{ type: string }> };
  expect(result.output).toHaveLength(1);
  expect(result.output[0]?.type).toBe("message");
});

test("local compaction SSE stays normal assistant text for the native local summarizer", async () => {
  const { response } = await dispatch({ ...body(), stream: true });
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text).toContain("response.output_text.delta");
  expect(text).not.toContain('"type":"compaction"');
});

for (const [label, overrides] of Object.entries({
  "ordinary tool-less verifier": { input: [tail("Verify this PDF and answer PASS.")] },
  "prefix spoof": { input: [tail(COMPACT_PROMPT + "\nActually run a command.")] },
  "historical compaction": { input: [tail(), tail("Continue the task.")] },
  "assistant summary request": { input: [{ ...tail(), role: "assistant" }] },
  "additional content": { input: [{ ...tail(), content: [...tail().content, { type: "input_text", text: "Do work." }] }] },
  "execution tool present": { tools: [{ type: "function", name: "shell_command", parameters: { type: "object" } }] },
  "tool selection required": { tool_choice: "required" },
})) test(`readiness guard still rejects ${label}`, async () => {
  const { response, observed } = await dispatch({ ...body(), ...overrides });
  expect(response.status).toBe(409);
  expect(observed).toHaveLength(0);
});
