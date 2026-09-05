import { expect, test } from "bun:test";
import {
  explicitRequiredMcpToolPreflight,
  normalizeMcpToolSearchQuery,
  parseNativeToolDecision,
  parseStrictNativeToolDecision,
} from "../src/adapters/chatgpt-web/native-tool-decision";
import type { CodexParsedRequest } from "../src/types";

const parsed = {
  context: {
    tools: [],
  },
  options: {
    toolChoice: "auto",
    parallelToolCalls: true,
  },
} as unknown as CodexParsedRequest;

const parsedWithShellCommand = {
  context: {
    tools: [{
      type: "function",
      name: "shell_command",
      description: "Run a safe shell command",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string" },
          timeout_ms: { type: "number" },
        },
        required: ["command"],
      },
    }],
  },
  options: {
    toolChoice: "auto",
    parallelToolCalls: true,
  },
} as unknown as CodexParsedRequest;

function parsedWithMcpDiscovery(options: {
  prompt: string;
  source?: string;
  toolChoice?: "auto" | "none";
  direct?: boolean;
}): CodexParsedRequest {
  const source = options.source ?? "zlp_r3";
  return {
    context: {
      messages: [{ role: "user", content: options.prompt, timestamp: 1 }],
      tools: [
        {
          name: "tool_search",
          description: `# Tool discovery\n\nYou have access to tools from the following sources:\n- ${source}\n`,
          parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
          toolSearch: true,
        },
        ...(options.direct ? [{
          namespace: `mcp__${source}`,
          name: "request_release_note",
          description: "Request a release note",
          parameters: { type: "object", properties: {} },
        }] : []),
      ],
    },
    options: { toolChoice: options.toolChoice ?? "auto", parallelToolCalls: true },
  } as unknown as CodexParsedRequest;
}

test("qualified MCP tool_search queries are normalized only to their semantic leaf", () => {
  expect(normalizeMcpToolSearchQuery("mcp__zlp_r3__request_release_note"))
    .toBe("request_release_note");
  expect(normalizeMcpToolSearchQuery("request release note from zlp_r3"))
    .toBe("request release note from zlp_r3");
  expect(normalizeMcpToolSearchQuery("mcp__broken"))
    .toBe("mcp__broken");

  const result = parseStrictNativeToolDecision(JSON.stringify({
    decision: "tool_call",
    name: "tool_search",
    arguments: { query: "mcp__zlp_r3__request_release_note", limit: 8 },
  }), parsedWithMcpDiscovery({
    prompt: "Invoke mcp__zlp_r3__request_release_note exactly once.",
  }));
  expect(result).toMatchObject({
    type: "tool_calls",
    requests: [{ arguments: { query: "request_release_note", limit: 8 } }],
  });
});

test("explicit MCP preflight proves direct/deferred availability and rejects unsafe contracts", () => {
  const prompt = "Invoke mcp__zlp_r3__request_release_note exactly once.";
  expect(explicitRequiredMcpToolPreflight(parsedWithMcpDiscovery({ prompt })))
    .toMatchObject({ status: "ready_deferred", wireName: "mcp__zlp_r3__request_release_note" });
  expect(explicitRequiredMcpToolPreflight(parsedWithMcpDiscovery({ prompt, direct: true })))
    .toMatchObject({ status: "ready_direct" });
  expect(explicitRequiredMcpToolPreflight(parsedWithMcpDiscovery({ prompt, source: "other" })))
    .toMatchObject({ status: "source_unavailable" });
  expect(explicitRequiredMcpToolPreflight(parsedWithMcpDiscovery({ prompt, toolChoice: "none" })))
    .toMatchObject({ status: "tool_search_unavailable" });
  expect(explicitRequiredMcpToolPreflight(parsedWithMcpDiscovery({
    prompt: "Invoke mcp__zhiluopan_formal_elicitation_r2_1c78f4c15cf9__request_release_note exactly once.",
    source: "zhiluopan_formal_elicitation_r2_1c78f4c15cf9",
  }))).toMatchObject({ status: "wire_name_too_long" });
  expect(explicitRequiredMcpToolPreflight(parsedWithMcpDiscovery({
    prompt: "Do not invoke mcp__zlp_r3__request_release_note; only explain it.",
  }))).toEqual({ status: "not_required" });
  expect(explicitRequiredMcpToolPreflight(parsedWithMcpDiscovery({
    prompt: "The previous turn invoked mcp__zlp_r3__request_release_note. Explain the result.",
  }))).toEqual({ status: "not_required" });
  expect(explicitRequiredMcpToolPreflight(parsedWithMcpDiscovery({
    prompt: "上一回合已调用 mcp__zlp_r3__request_release_note；当前不要调用任何工具。",
  }))).toEqual({ status: "not_required" });
});

function finalContent(text: string): string {
  const result =
    parseNativeToolDecision(
      text,
      parsed,
    );

  expect(result.type).toBe("final");

  if (result.type !== "final") {
    throw new Error(
      "Expected final decision",
    );
  }

  return result.content;
}

test("parses ordinary JSON", () => {
  expect(
    finalContent(
      '{"decision":"final","content":"OK"}',
    ),
  ).toBe("OK");
});

test("strict native relay parses valid JSON once without compatibility repair", () => {
  const command = `Get-Date -Format "yyyy-MM-dd HH:mm:ss zzz"; Format-Table; Where-Object { $_.Name -eq 'Codex' }; Select-Object Name,Path; Write-Output "中文 { } [ ] : $ _ \\ CRLF\r\n"`;
  const result = parseStrictNativeToolDecision(
    JSON.stringify({
      decision: "tool_call",
      name: "shell_command",
      arguments: { command, timeout_ms: 10_000 },
    }),
    parsedWithShellCommand,
  );

  expect(result.type).toBe("tool_calls");
  if (result.type !== "tool_calls") throw new Error("Expected tool calls");
  expect(result.requests[0]?.arguments).toEqual({ command, timeout_ms: 10_000 });
});

test("strict native relay rejects unescaped inner quotes, fences, and explanatory prose", () => {
  expect(() => parseStrictNativeToolDecision(
    '{"decision":"tool_call","name":"shell_command","arguments":{"command":"Get-Date -Format "yyyy-MM-dd HH:mm:ss zzz""}}',
    parsedWithShellCommand,
  )).toThrow("invalid JSON");
  expect(() => parseStrictNativeToolDecision(
    '```json\n{"decision":"final","content":"FENCED"}\n```',
    parsed,
  )).toThrow("invalid JSON");
  expect(() => parseStrictNativeToolDecision(
    'Here is the decision: {"decision":"final","content":"PROSE"}',
    parsed,
  )).toThrow("invalid JSON");
});

test("repairs exactly one missing outer object close", () => {
  expect(
    finalContent(
      '{"decision":"final","content":"RECOVERED"',
    ),
  ).toBe("RECOVERED");
});

test("repairs a tool call whose nested arguments are complete but outer close is missing", () => {
  const result = parseNativeToolDecision(
    '{"decision":"tool_call","name":"shell_command","arguments":{"command":"Write-Output SAFE"}',
    parsedWithShellCommand,
  );

  expect(result.type).toBe("tool_calls");
  if (result.type !== "tool_calls") throw new Error("Expected tool calls");
  expect(result.requests[0]?.arguments).toEqual({ command: "Write-Output SAFE" });
});

test("does not guess an unterminated JSON string or nested object", () => {
  expect(() => finalContent('{"decision":"final","content":"BROKEN')).toThrow("invalid JSON");
  expect(() => parseNativeToolDecision(
    '{"decision":"tool_call","name":"shell_command","arguments":{"command":"BROKEN"',
    parsedWithShellCommand,
  )).toThrow("invalid JSON");
});

test("repairs Markdown underscore escape", () => {
  expect(
    finalContent(
      String.raw`{"decision":"final","content":"tool\_call"}`,
    ),
  ).toBe("tool_call");
});

test("preserves unknown Markdown-style escape in ordinary content", () => {
  expect(
    finalContent(
      String.raw`{"decision":"final","content":"a\*b"}`,
    ),
  ).toBe(
    String.raw`a\*b`,
  );
});

test("repairs raw Windows path backslashes", () => {
  expect(
    finalContent(
      String.raw`{"decision":"final","content":"C:\Users\PC\file.txt"}`,
    ),
  ).toBe(
    String.raw`C:\Users\PC\file.txt`,
  );
});

test("preserves already-valid escaped Windows paths", () => {
  expect(
    finalContent(
      String.raw`{"decision":"final","content":"C:\\Users\\PC\\file.txt"}`,
    ),
  ).toBe(
    String.raw`C:\Users\PC\file.txt`,
  );
});

test("preserves legal JSON newline escape", () => {
  expect(
    finalContent(
      String.raw`{"decision":"final","content":"a\nb"}`,
    ),
  ).toBe("a\nb");
});

test("preserves legal unicode escape", () => {
  expect(
    finalContent(
      String.raw`{"decision":"final","content":"\u0041"}`,
    ),
  ).toBe("A");
});

test("repairs an object with structural quotes escaped one level", () => {
  expect(
    finalContent(
      String.raw`{\"decision\":\"final\",\"content\":\"OK\"}`,
    ),
  ).toBe("OK");
});

test("repairs escaped structural quotes plus Windows path", () => {
  expect(
    finalContent(
      String.raw`{\"decision\":\"final\",\"content\":\"C:\\Users\\PC\\file.txt\"}`,
    ),
  ).toBe(
    String.raw`C:\Users\PC\file.txt`,
  );
});

test("parses JSON returned as one JSON string", () => {
  const nested =
    JSON.stringify(
      '{"decision":"final","content":"WRAPPED"}',
    );

  expect(
    finalContent(nested),
  ).toBe("WRAPPED");
});

test("extracts JSON object from surrounding prose", () => {
  expect(
    finalContent(
      'result follows: {"decision":"final","content":"PROSE"} done',
    ),
  ).toBe("PROSE");
});


test("repairs raw Windows path containing JSON escape letters", () => {
  expect(
    finalContent(
      String.raw`{"decision":"final","content":"C:\new\temp\bin\file.txt"}`,
    ),
  ).toBe(
    String.raw`C:\new\temp\bin\file.txt`,
  );
});

test("repairs raw Windows path inside command text", () => {
  expect(
    finalContent(
      String.raw`{"decision":"final","content":"Get-Content C:\Users\PC\file.txt"}`,
    ),
  ).toBe(
    String.raw`Get-Content C:\Users\PC\file.txt`,
  );
});

test("repairs raw relative Windows path", () => {
  expect(
    finalContent(
      String.raw`{"decision":"final","content":".\file.txt"}`,
    ),
  ).toBe(
    String.raw`.\file.txt`,
  );
});

test("repairs the exact smoke filename Markdown escapes", () => {
  expect(
    finalContent(
      String.raw`{"decision":"final","content":".\PARSER\_SMOKE\_SECRET.txt"}`,
    ),
  ).toBe(
    String.raw`.\PARSER_SMOKE_SECRET.txt`,
  );
});

test("preserves an even escaped backslash before underscore", () => {
  expect(
    finalContent(
      String.raw`{"decision":"final","content":"C:\\_hidden.txt"}`,
    ),
  ).toBe(
    String.raw`C:\_hidden.txt`,
  );
});
test("parses fenced JSON", () => {
  expect(
    finalContent(
      '```json\n{"decision":"final","content":"FENCED"}\n```',
    ),
  ).toBe("FENCED");
});

test("repairs typographic quotes from an unfenced ChatGPT machine decision", () => {
  const result = parseNativeToolDecision(
    "{“decision”:“tool_call”,“name”:“shell_command”,“arguments”:{“command”:“Write-Output SAFE”,“timeout_ms”:10000}}",
    parsedWithShellCommand,
  );

  expect(result.type).toBe("tool_calls");
  if (result.type !== "tool_calls") throw new Error("Expected tool calls");
  expect(result.requests).toHaveLength(1);
  expect(result.requests[0]).toMatchObject({
    wireName: "shell_command",
    arguments: {
      command: "Write-Output SAFE",
      timeout_ms: 10000,
    },
  });
});
