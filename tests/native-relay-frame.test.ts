import { expect, test } from "bun:test";
import {
  encodeNativeToolRelayFrame,
  parseNativeToolRelayFrame,
  parseNativeToolRelayFrameTolerant,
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

test("v3 string transport contains no literal whitespace and preserves Python indentation exactly", () => {
  const command = [
    "def available_stock(opening, reserved):",
    "    if opening < 0:",
    "        raise ValueError(\"negative opening\")",
    "    return opening - reserved",
    "",
    "\t# tab-indented fixture",
  ].join("\r\n");
  const frame = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "shell_command", arguments: { command } }],
  }, nonce);
  const begin = `[[[STRING_JSON_BEGIN:${nonce}]]]`;
  const end = `[[[STRING_JSON_END:${nonce}]]]`;
  const encoded = frame.slice(frame.indexOf(begin) + begin.length, frame.indexOf(end));

  expect(encoded).not.toMatch(/\s/u);
  expect(encoded).toContain("\\u0020\\u0020\\u0020\\u0020if");
  expect(commandFromFrame(frame)).toBe(command);
});

test("v3 parser accepts literal ordinary spaces without changing the command", () => {
  const valid = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "shell_command", arguments: { command: "Get-Date" } }],
  }, nonce);
  const withLiteralSpaces = valid.replace('"Get-Date"', '"Get   Date"');

  expect(commandFromFrame(withLiteralSpaces)).toBe("Get   Date");
});

test("v3 parser rejects an unescaped line break inside STRING_JSON before tool execution", () => {
  const valid = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "shell_command", arguments: { command: "Get-Date" } }],
  }, nonce);
  const malformed = valid.replace('"Get-Date"', '"Get\nDate"');

  expect(() => parseNativeToolRelayFrame(
    malformed,
    nonce,
    parsedWithTools("shell_command"),
  )).toThrow("not a valid JSON string literal");
});

test("tolerant parser losslessly escapes literal JSON controls in a complete tool string", () => {
  const command = [
    "*** Begin Patch",
    "*** Update File: inventory.py",
    "@@",
    "-    return opening + reserve",
    "+    return opening - reserve",
    "*** End Patch",
  ].join("\n");
  const valid = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "shell_command", arguments: { command } }],
  }, nonce);
  const withLiteralControls = valid.replaceAll("\\n", "\n");

  expect(() => parseNativeToolRelayFrame(
    withLiteralControls,
    nonce,
    parsedWithTools("shell_command"),
  )).toThrow("not a valid JSON string literal");
  const recovered = parseNativeToolRelayFrameTolerant(
    withLiteralControls,
    nonce,
    parsedWithTools("shell_command"),
  );
  expect(recovered.repairs).toEqual([expect.objectContaining({
    kind: "ESCAPE_LITERAL_JSON_CONTROL",
    expected: "JSON_ESCAPED_CONTROL_CHARACTER",
    actual: "U+000A",
  })]);
  expect((recovered.decision as Extract<typeof recovered.decision, { type: "tool_calls" }>)
    .requests[0]?.arguments?.command).toBe(command);
});

test("tolerant literal-control repair refuses invalid quotes and multiple JSON values", () => {
  const valid = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "shell_command", arguments: { command: "Get-Date" } }],
  }, nonce);
  const invalidQuotes = valid.replace('"Get-Date"', '"Write "unsafe"\nGet-Date"');
  const multipleValues = valid.replace('"Get-Date"', '"Get-Date"\n"Get-Location"');

  expect(() => parseNativeToolRelayFrameTolerant(
    invalidQuotes, nonce, parsedWithTools("shell_command"),
  )).toThrow("not a valid JSON string literal");
  expect(() => parseNativeToolRelayFrameTolerant(
    multipleValues, nonce, parsedWithTools("shell_command"),
  )).toThrow("not a valid JSON string literal");
});

test("tolerant parser completes one provably unterminated JSON string", () => {
  const command = String.raw`*** Begin Patch\n*** Update File: shipping.py\n@@\n-old\n+new\n*** End Patch`;
  const valid = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "shell_command", arguments: { command } }],
  }, nonce);
  const close = `[[[STRING_JSON_END:${nonce}]]]`;
  const closeAt = valid.indexOf(close);
  const malformed = `${valid.slice(0, closeAt - 1)}${valid.slice(closeAt)}`;
  const recovered = parseNativeToolRelayFrameTolerant(
    malformed,
    nonce,
    parsedWithTools("shell_command"),
  );

  expect(recovered.repairs).toEqual([expect.objectContaining({
    kind: "APPEND_MISSING_JSON_STRING_QUOTE",
    expected: "JSON_STRING_TERMINAL_QUOTE",
  })]);
  expect((recovered.decision as Extract<typeof recovered.decision, { type: "tool_calls" }>)
    .requests[0]?.arguments?.command).toBe(command);
});

test("tolerant parser jointly restores a missing JSON quote and STRING_JSON end marker", () => {
  const command = String.raw`*** Begin Patch\n*** Update File: report.py\n@@\n-old\n+new\n*** End Patch`;
  const valid = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "shell_command", arguments: { command } }],
  }, nonce);
  const close = `[[[STRING_JSON_END:${nonce}]]]`;
  const closeAt = valid.indexOf(close);
  const malformed = `${valid.slice(0, closeAt - 1)}${valid.slice(closeAt + close.length)}`;
  const recovered = parseNativeToolRelayFrameTolerant(
    malformed,
    nonce,
    parsedWithTools("shell_command"),
  );

  expect(recovered.repairs.map(value => value.kind).sort()).toEqual([
    "APPEND_MISSING_JSON_STRING_QUOTE",
    "INSERT_MISSING_END",
  ]);
  expect((recovered.decision as Extract<typeof recovered.decision, { type: "tool_calls" }>)
    .requests[0]?.arguments?.command).toBe(command);
});

test("missing JSON quote recovery refuses embedded quotes and multiple values", () => {
  const valid = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "shell_command", arguments: { command: "Get-Date" } }],
  }, nonce);
  const embeddedQuote = valid.replace('"Get-Date"', '"Write "unsafe"');
  const multipleValues = valid.replace('"Get-Date"', '"Get-Date" "Get-Location');

  expect(() => parseNativeToolRelayFrameTolerant(
    embeddedQuote, nonce, parsedWithTools("shell_command"),
  )).toThrow("not a valid JSON string literal");
  expect(() => parseNativeToolRelayFrameTolerant(
    multipleValues, nonce, parsedWithTools("shell_command"),
  )).toThrow("not a valid JSON string literal");
});

test("parallel calls forbidden by Codex become a bounded correctable frame error", () => {
  const frame = encodeNativeToolRelayFrame({
    decision: "tool_calls",
    calls: [
      { name: "shell_command", arguments: { command: "Get-Date" } },
      { name: "shell_command", arguments: { command: "Get-Location" } },
    ],
  }, nonce);
  const parsed = parsedWithTools("shell_command");
  parsed.options.parallelToolCalls = false;

  expect(() => parseNativeToolRelayFrame(frame, nonce, parsed))
    .toThrow("parallel_tool_calls is false, so exactly one CALL is allowed");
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

test("v3 arrays are strictly self-delimiting and reject the malformed legacy ITEM marker", () => {
  const frame = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "array_probe", arguments: { items: ["alpha", "beta"] } }],
  }, nonce);

  expect(frame).toContain(`[[[JDCLOUD_NATIVE_RELAY_V3_BEGIN:${nonce}]]]`);
  expect(frame).toContain("[[[ARRAY_BEGIN]]]");
  expect(frame).not.toContain("[[[ITEM]]]");
  expect(parseNativeToolRelayFrame(frame, nonce, parsedWithTools("array_probe"))).toMatchObject({
    type: "tool_calls",
    requests: [{ wireName: "array_probe", arguments: { items: ["alpha", "beta"] } }],
  });

  const firstValue = `[[[STRING_JSON_BEGIN:${nonce}]]]"alpha"`;
  const malformed = frame.replace(firstValue, `[[ITEM]]${firstValue}`);
  expect(() => parseNativeToolRelayFrame(
    malformed,
    nonce,
    parsedWithTools("array_probe"),
  )).toThrow("expected a framed STRING");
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
    `[[[FIELD_BEGIN:${nonce}]]]command[[[FIELD_END:${nonce}]]][[[STRING_JSON_BEGIN:${nonce}]]]"Again"[[[STRING_JSON_END:${nonce}]]][[[OBJECT_END]]]`,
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

test("tolerant parser recovers an unambiguous ARGUMENTS end marker typo", () => {
  const valid = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "shell_command", arguments: { command: "Get-Date" } }],
  }, nonce);
  const malformed = valid.replace("[[[ARGUMENTS_END]]]", "[[[ARGUMENTS_BEGIN]]]");

  expect(() => parseNativeToolRelayFrame(malformed, nonce, parsedWithTools("shell_command"))).toThrow();
  const recovered = parseNativeToolRelayFrameTolerant(malformed, nonce, parsedWithTools("shell_command"));
  expect(recovered).toMatchObject({
    recovered: true,
    decision: { type: "tool_calls", requests: [{ arguments: { command: "Get-Date" } }] },
    repairs: [{ kind: "REPLACE_OPEN_WITH_END", expected: "[[[ARGUMENTS_END]]]", actual: "[[[ARGUMENTS_BEGIN]]]" }],
  });
});

test("tolerant parser accepts a paired internal nonce without weakening the outer turn nonce", () => {
  const alternate = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const valid = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "shell_command", arguments: { command: String.raw`Get-Item C:\Users\PC\.ssh\key` } }],
  }, nonce);
  const malformed = valid
    .replace(`[[[STRING_JSON_BEGIN:${nonce}]]]`, `[[[STRING_JSON_BEGIN:${alternate}]]]`)
    .replace(`[[[STRING_JSON_END:${nonce}]]]`, `[[[STRING_JSON_END:${alternate}]]]`);

  const recovered = parseNativeToolRelayFrameTolerant(malformed, nonce, parsedWithTools("shell_command"));
  expect(recovered.recovered).toBe(true);
  expect(recovered.repairs.map(value => value.kind)).toEqual(["NORMALIZE_INTERNAL_NONCE"]);
  expect((recovered.decision as Extract<typeof recovered.decision, { type: "tool_calls" }>)
    .requests[0]?.arguments?.command).toBe(String.raw`Get-Item C:\Users\PC\.ssh\key`);

  const wrongOuter = malformed.replace(
    `[[[JDCLOUD_NATIVE_RELAY_V3_BEGIN:${nonce}]]]`,
    `[[[JDCLOUD_NATIVE_RELAY_V3_BEGIN:${alternate}]]]`,
  );
  expect(() => parseNativeToolRelayFrameTolerant(
    wrongOuter, nonce, parsedWithTools("shell_command"),
  )).toThrow();
});

test("tolerant parser restores one uniquely located missing STRING_JSON end marker", () => {
  const command = `Get-Date | ForEach-Object { $_.ToString("yyyy-MM-dd HH:mm:ss") }`;
  const valid = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "shell_command", arguments: { command } }],
  }, nonce);
  const malformed = valid.replace(`[[[STRING_JSON_END:${nonce}]]]`, "");
  const recovered = parseNativeToolRelayFrameTolerant(malformed, nonce, parsedWithTools("shell_command"));

  expect(recovered.recovered).toBe(true);
  expect(recovered.repairs.map(value => value.kind)).toEqual(["INSERT_MISSING_END"]);
  expect((recovered.decision as Extract<typeof recovered.decision, { type: "tool_calls" }>)
    .requests[0]?.arguments?.command).toBe(command);
});

test("tolerant parser normalizes consistent double-width transport string framing", () => {
  const valid = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "shell_command", arguments: { command: "Get-Date" } }],
  }, nonce);
  const malformed = valid
    .replace(`[[[STRING_JSON_BEGIN:${nonce}]]]`, `[[STRING_JSON_BEGIN:${nonce}]]`)
    .replace(`[[[STRING_JSON_END:${nonce}]]]`, `[[STRING_JSON_END:${nonce}]]`);
  const recovered = parseNativeToolRelayFrameTolerant(malformed, nonce, parsedWithTools("shell_command"));

  expect(recovered.recovered).toBe(true);
  expect(recovered.repairs.map(value => value.kind)).toEqual(["NORMALIZE_BRACKET_WIDTH"]);
  expect((recovered.decision as Extract<typeof recovered.decision, { type: "tool_calls" }>)
    .requests[0]?.arguments?.command).toBe("Get-Date");
});

test("tolerant parser deterministically frames strict JSON string escapes without loose JSON parsing", () => {
  const valid = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "shell_command", arguments: { command: "placeholder" } }],
  }, nonce);
  const objectStart = valid.indexOf("[[[OBJECT_BEGIN]]]", valid.indexOf("[[[ARGUMENTS_BEGIN]]]"));
  const argumentsEnd = valid.indexOf("[[[ARGUMENTS_END]]]", objectStart);
  const rawJson = JSON.stringify({
    command: "Write-Output \"中文\"\r\nGet-Item C:\\A\\.hidden\\file",
  });
  const malformed = `${valid.slice(0, objectStart)}${rawJson}${valid.slice(argumentsEnd)}`;
  const recovered = parseNativeToolRelayFrameTolerant(malformed, nonce, parsedWithTools("shell_command"));

  expect(recovered.recovered).toBe(true);
  expect(recovered.repairs.map(value => value.kind)).toEqual(["PARSE_STRICT_JSON_VALUE"]);
  expect((recovered.decision as Extract<typeof recovered.decision, { type: "tool_calls" }>)
    .requests[0]?.arguments?.command).toBe("Write-Output \"中文\"\r\nGet-Item C:\\A\\.hidden\\file");
});

test("tolerant parser refuses a truncated string when complete tool arguments cannot be proven", () => {
  const valid = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "shell_command", arguments: { command: "Get-Date" } }],
  }, nonce);
  const stringStart = valid.indexOf(`[[[STRING_JSON_BEGIN:${nonce}]]]`);
  const malformed = `${valid.slice(0, stringStart)}[[[STRING_JSON_BEGIN:${nonce}]]]"incomplete command`;
  expect(() => parseNativeToolRelayFrameTolerant(
    malformed, nonce, parsedWithTools("shell_command"),
  )).toThrow("malformed envelope");
});
