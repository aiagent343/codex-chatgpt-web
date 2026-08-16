import { expect, test } from "bun:test";
import {
  encodeNativeToolRelayFrame,
  parseNativeToolRelayFrame,
} from "../src/adapters/chatgpt-web/native-relay-frame";
import type { CodexParsedRequest } from "../src/types";

const nonce = "0123456789abcdef0123456789abcdef";

function parsedWithTools(...names: string[]): CodexParsedRequest {
  return {
    context: {
      tools: names.map(name => ({
        type: "function",
        name,
        description: `Test ${name}`,
        parameters: { type: "object" },
      })),
      messages: [],
    },
    options: { toolChoice: "auto", parallelToolCalls: true },
  } as unknown as CodexParsedRequest;
}

function commandFromFrame(frame: string): string {
  const decision = parseNativeToolRelayFrame(frame, nonce, parsedWithTools("shell_command"));
  expect(decision.type).toBe("tool_calls");
  if (decision.type !== "tool_calls") throw new Error("Expected tool call");
  const argumentsValue = decision.requests[0]?.arguments;
  expect(argumentsValue).toBeDefined();
  const responseWire = JSON.stringify({
    name: decision.requests[0]!.wireName,
    arguments: argumentsValue,
  });
  const reparsed = JSON.parse(responseWire) as { arguments: { command: string } };
  return reparsed.arguments.command;
}

test("nonce-framed shell command round-trips every required PowerShell character exactly", () => {
  const command = [
    `Get-Date | ForEach-Object { $_.ToString("yyyy-MM-dd HH:mm:ss") };`,
    `Where-Object { $_.Name -match 'Codex|PowerShell' } | Format-Table;`,
    `Select-Object Name,@{Name="内存";Expression={$_.WorkingSet64}};`,
    "Write-Output \\ path { } [ ] ( ) $() $_ : -Format `tick`",
    "@'",
    "Here-string 第一行",
    `包含 "double", 'single', \\backslash and CRLF`,
    "'@",
  ].join("\r\n");
  const frame = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "shell_command", arguments: { command, timeout_ms: 10_000 } }],
  }, nonce);

  expect(commandFromFrame(frame)).toBe(command);
});

test("dot-leading Windows path components remain lossless through relay and Responses serialization", () => {
  const paths = [
    String.raw`C:\A\.hidden\file`,
    String.raw`C:\Users\PC\.ssh\key`,
    String.raw`F:\project\.runtime_data\file`,
    String.raw`F:\project\.jdcloud_remote_pro_data\x`,
    String.raw`F:\带 空格\(round)\.隐藏目录\含"引号"和\\双反斜杠`,
  ];

  for (const path of paths) {
    const command = `Get-Item -LiteralPath '${path.replaceAll("'", "''")}'`;
    const frame = encodeNativeToolRelayFrame({
      decision: "tool_call",
      calls: [{ name: "shell_command", arguments: { command } }],
    }, nonce);
    const responseArgument = commandFromFrame(frame);

    expect(responseArgument).toBe(command);
    expect([...responseArgument]).toEqual([...command]);
  }
});

test("property-style framed commands survive extraction and Responses JSON serialization", () => {
  const pieces = [
    '"', "'", "\\", "\r", "\n", "\r\n", "中文", "{", "}", "[", "]", "(", ")",
    "$()", "$_", ":", "-Format", "Format-Table", "Where-Object", "Select-Object",
    "|", ";", "`", "@'\r\nHERE\r\n'@", "alpha", " ", "\t",
  ];
  let state = 0x5eed1234;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };

  for (let sample = 0; sample < 500; sample += 1) {
    let command = "";
    const count = 1 + (next() % 80);
    for (let index = 0; index < count; index += 1) command += pieces[next() % pieces.length];
    const frame = encodeNativeToolRelayFrame({
      decision: "tool_call",
      calls: [{ name: "shell_command", arguments: { command } }],
    }, nonce);
    expect(commandFromFrame(frame)).toBe(command);
  }
});

test("framed values preserve nested arrays, objects, scalars, and parallel calls", () => {
  const argumentsValue = {
    text: "quotes \" ' and \\ paths\r\n中文",
    nested: { enabled: true, disabled: false, missing: null, count: 12.5 },
    list: ["a", "b\r\nc", { value: "{[$()]}" }],
  };
  const decision = parseNativeToolRelayFrame(
    encodeNativeToolRelayFrame({
      decision: "tool_calls",
      calls: [
        { name: "first_tool", arguments: argumentsValue },
        { name: "second_tool", arguments: { input: "raw\r\nbody" } },
      ],
    }, nonce),
    nonce,
    parsedWithTools("first_tool", "second_tool"),
  );

  expect(decision.type).toBe("tool_calls");
  if (decision.type !== "tool_calls") throw new Error("Expected tool calls");
  expect(decision.requests.map(request => ({ name: request.wireName, arguments: request.arguments }))).toEqual([
    { name: "first_tool", arguments: argumentsValue },
    { name: "second_tool", arguments: { input: "raw\r\nbody" } },
  ]);
});

test("final answers use an explicit raw block and preserve content exactly", () => {
  const content = "## Final\r\n\r\nQuotes \" ' \\ and [[[CALL_BEGIN]]] remain ordinary answer text.";
  const decision = parseNativeToolRelayFrame(
    encodeNativeToolRelayFrame({ decision: "final", content }, nonce),
    nonce,
    parsedWithTools("shell_command"),
  );
  expect(decision).toEqual({ type: "final", content });
});

test("nonce framing rejects wrong nonce, truncation, duplicate fields, and trailing envelopes", () => {
  const frame = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "shell_command", arguments: { command: "Get-Date" } }],
  }, nonce);
  expect(() => parseNativeToolRelayFrame(
    frame,
    "fedcba9876543210fedcba9876543210",
    parsedWithTools("shell_command"),
  )).toThrow("malformed envelope");
  expect(() => parseNativeToolRelayFrame(
    frame.slice(0, -20),
    nonce,
    parsedWithTools("shell_command"),
  )).toThrow("malformed envelope");
  expect(() => parseNativeToolRelayFrame(
    `${frame}${frame}`,
    nonce,
    parsedWithTools("shell_command"),
  )).toThrow("content exists outside");

  const duplicate = frame.replace(
    "[[[OBJECT_END]]]",
    `[[[FIELD_BEGIN:${nonce}]]]command[[[FIELD_END:${nonce}]]][[[STRING_BEGIN:${nonce}]]]Again[[[STRING_END:${nonce}]]][[[OBJECT_END]]]`,
  );
  expect(() => parseNativeToolRelayFrame(
    duplicate,
    nonce,
    parsedWithTools("shell_command"),
  )).toThrow("duplicated");
});

test("framed object fields cannot mutate the parser object's prototype", () => {
  const nonce = "55555555555555555555555555555555";
  const command = "Get-Date";
  const argumentsValue = Object.create(null) as Record<string, unknown>;
  argumentsValue["command"] = command;
  argumentsValue["__proto__"] = "literal";
  argumentsValue["constructor"] = "literal";
  const frame = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{
      name: "shell_command",
      arguments: argumentsValue,
    }],
  }, nonce);
  const parsed = parseNativeToolRelayFrame(frame, nonce, parsedWithTools("shell_command"));

  expect(parsed.type).toBe("tool_calls");
  if (parsed.type !== "tool_calls") throw new Error("Expected tool calls");
  expect(Object.getPrototypeOf(parsed.requests[0]!.arguments)).toBeNull();
  expect(parsed.requests[0]!.arguments?.["command"]).toBe(command);
  expect(parsed.requests[0]!.arguments?.["__proto__"]).toBe("literal");
  expect(parsed.requests[0]!.arguments?.["constructor"]).toBe("literal");
});
