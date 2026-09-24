import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  encodeNativeToolRelayFrame,
  parseNativeToolRelayFrame,
  parseNativeToolRelayFrameTolerant,
} from "../src/adapters/chatgpt-web/native-relay-frame";
import type { CodexParsedRequest } from "../src/types";

const nonce = "0123456789abcdef0123456789abcdef";
const r4Nonce = "10de38cdc607ce5de97ee3461929cb95";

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

function parsedWithApplyPatch(): CodexParsedRequest {
  return {
    context: {
      tools: [{
        type: "custom",
        name: "apply_patch",
        description: "Apply an exact native patch",
        parameters: {},
        freeform: true,
      }],
      messages: [],
    },
    options: { toolChoice: "auto", parallelToolCalls: true },
  } as unknown as CodexParsedRequest;
}

function parsedWithStrictTool(tool: "tool_search" | "mcp" | "request_permissions"): CodexParsedRequest {
  const value = tool === "tool_search"
    ? { name: "tool_search", description: "Search deferred tools", parameters: { type: "object" }, toolSearch: true }
    : tool === "mcp"
      ? { namespace: "mcp__zlp_r3", name: "request_release_note", description: "Request note",
        parameters: { type: "object" } }
      : { name: "request_permissions", description: "Request permission", parameters: { type: "object" } };
  return {
    context: { tools: [value], messages: [] },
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

test("v4 raw string transport preserves Python whitespace and indentation exactly", () => {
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
  const begin = `[[[STRING_RAW_BEGIN:${nonce}]]]`;
  const end = `[[[STRING_RAW_END:${nonce}]]]`;
  const encoded = frame.slice(frame.indexOf(begin) + begin.length, frame.indexOf(end));

  expect(encoded).toBe(command);
  expect(encoded).toContain("    if");
  expect(encoded).toContain("\t# tab-indented fixture");
  expect(commandFromFrame(frame)).toBe(command);
});

test("v4 raw strings preserve multiline patches, quotes, and backslashes without JSON repair", () => {
  const command = [
    "*** Begin Patch",
    "*** Update File: inventory.py",
    "@@",
    '-    return "C:\\\\old"',
    '+    return "C:\\\\new"',
    "*** End Patch",
  ].join("\n");
  const frame = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "shell_command", arguments: { command } }],
  }, nonce);

  const parsed = parseNativeToolRelayFrameTolerant(frame, nonce, parsedWithTools("shell_command"));
  expect(parsed.recovered).toBe(false);
  expect((parsed.decision as Extract<typeof parsed.decision, { type: "tool_calls" }>)
    .requests[0]?.arguments?.command).toBe(command);
});

test("strict framed apply_patch input round-trips byte-for-byte including legal brackets and unicode", () => {
  const patch = [
    "*** Begin Patch",
    "*** Add File: bracket-fixture.txt",
    "+合法内容 [array] [[marker-like]] 中文",
    "*** End Patch",
  ].join("\n");
  const frame = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "apply_patch", arguments: { input: patch } }],
  }, nonce);
  const parsed = parseNativeToolRelayFrameTolerant(frame, nonce, parsedWithApplyPatch());

  expect(parsed.recovered).toBe(false);
  expect(parsed.decision).toMatchObject({
    type: "tool_calls",
    requests: [{ wireName: "apply_patch", freeform: true, input: patch }],
  });
});

test("exact frozen R0C r4 strict apply_patch envelope yields one byte-exact executable request", () => {
  const fixturePath = new URL("./fixtures/native-relay-r4-strict-apply-patch-envelope.txt", import.meta.url);
  const frame = readFileSync(fixturePath, "utf8").replace(/\r?\n$/u, "");
  expect(createHash("sha256").update(frame).digest("hex").toUpperCase())
    .toBe("06D1C349A3B8D0F9EE4C5ED17F9F2232B7556A8D4F44EF7AD4AE02A2381D5262");

  const rawBegin = `[[[STRING_RAW_BEGIN:${r4Nonce}]]]`;
  const rawEnd = `[[[STRING_RAW_END:${r4Nonce}]]]`;
  const expectedInput = frame.slice(frame.indexOf(rawBegin) + rawBegin.length, frame.indexOf(rawEnd));
  const parsed = parseNativeToolRelayFrame(frame, r4Nonce, parsedWithApplyPatch());

  expect(expectedInput.startsWith("\n*** Begin Patch\n")).toBe(true);
  expect(expectedInput.endsWith("*** End Patch\n")).toBe(true);
  expect(parsed).toMatchObject({
    type: "tool_calls",
    requests: [{ wireName: "apply_patch", freeform: true, input: expectedInput }],
  });
  if (parsed.type !== "tool_calls") throw new Error("Expected one tool request");
  expect(parsed.requests).toHaveLength(1);
  expect(parsed.requests[0]?.input).toBe(expectedInput);
});

test("R0C r3 corrupt apply_patch framing fails closed before a tool request is executable", () => {
  const patch = [
    "*** Begin Patch",
    "*** Add File: R0C_USABLE_RELEASE_ACCEPTANCE_4C9BF25_R3.md",
    "+# 智罗盘AI 可用基线验收",
    "*** End Patch",
  ].join("\n");
  const valid = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "apply_patch", arguments: { input: patch } }],
  }, nonce);
  const rawBegin = `[[[STRING_RAW_BEGIN:${nonce}]]]`;
  const rawEnd = `[[[STRING_RAW_END:${nonce}]]]`;
  const corrupt = valid
    .replace(`${rawBegin}${patch}${rawEnd}`, `${rawBegin}[${patch}[[STRING_RAW_END:${nonce}]]]`);

  expect(() => parseNativeToolRelayFrame(corrupt, nonce, parsedWithApplyPatch()))
    .toThrow("missing [[[STRING_RAW_END");
  expect(() => parseNativeToolRelayFrameTolerant(corrupt, nonce, parsedWithApplyPatch()))
    .toThrow("malformed envelope");
});

test("apply_patch rejects strict wrappers, trailing frame bytes, and missing-marker recovery", () => {
  const patch = "*** Begin Patch\n*** Add File: exact.txt\n+exact\n*** End Patch";
  for (const polluted of [
    "",
    "*** Begin Patch\n\n*** End Patch",
    "*** Begin Patch\nexplanatory prose only\n*** End Patch",
    `[${patch}]`,
    `${patch}[[STRING_RAW_END:${nonce}]]]`,
    JSON.stringify({ input: patch }),
    `\n\n${patch}\n`,
    ` ${patch}\n`,
  ]) {
    const frame = encodeNativeToolRelayFrame({
      decision: "tool_call",
      calls: [{ name: "apply_patch", arguments: { input: polluted } }],
    }, nonce);
    expect(() => parseNativeToolRelayFrame(frame, nonce, parsedWithApplyPatch()))
      .toThrow("exact native patch input");
  }

  const missingClose = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "apply_patch", arguments: { input: patch } }],
  }, nonce).replace(`[[[STRING_RAW_END:${nonce}]]]`, "");
  expect(() => parseNativeToolRelayFrameTolerant(missingClose, nonce, parsedWithApplyPatch()))
    .toThrow("cannot be recovered by editing transport framing");
});

test("v4 encoder rejects an exact nonce-delimiter collision instead of truncating a raw string", () => {
  const collision = `before[[[STRING_RAW_END:${nonce}]]]after`;
  expect(() => encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "shell_command", arguments: { command: collision } }],
  }, nonce)).toThrow("content collides with its nonce delimiter");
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

test("v4 arrays are strictly self-delimiting and reject the malformed legacy ITEM marker", () => {
  const frame = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "array_probe", arguments: { items: ["alpha", "beta"] } }],
  }, nonce);

  expect(frame).toContain(`[[[JDCLOUD_NATIVE_RELAY_V4_BEGIN:${nonce}]]]`);
  expect(frame).toContain("[[[ARRAY_BEGIN]]]");
  expect(frame).not.toContain("[[[ITEM]]]");
  expect(parseNativeToolRelayFrame(frame, nonce, parsedWithTools("array_probe"))).toMatchObject({
    type: "tool_calls",
    requests: [{ wireName: "array_probe", arguments: { items: ["alpha", "beta"] } }],
  });

  const firstValue = `[[[STRING_RAW_BEGIN:${nonce}]]]alpha`;
  const malformed = frame.replace(firstValue, `[[ITEM]]${firstValue}`);
  expect(() => parseNativeToolRelayFrame(
    malformed,
    nonce,
    parsedWithTools("array_probe"),
  )).toThrow("expected a framed STRING");
});

test("tool arguments fail closed when an omitted string placeholder reaches the relay", () => {
  const omitted = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "shell_command", arguments: { command: "[string omitted]" } }],
  }, nonce);
  expect(() => parseNativeToolRelayFrame(
    omitted,
    nonce,
    parsedWithTools("shell_command"),
  )).toThrow("omitted-value placeholder");
  expect(() => parseNativeToolRelayFrameTolerant(
    omitted,
    nonce,
    parsedWithTools("shell_command"),
  )).toThrow("omitted-value placeholder");

  const nested = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "shell_command", arguments: { wrapper: { command: " [STRING OMITTED] " } } }],
  }, nonce);
  expect(() => parseNativeToolRelayFrame(
    nested,
    nonce,
    parsedWithTools("shell_command"),
  )).toThrow("omitted-value placeholder");

  const literalMention = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "shell_command", arguments: { command: "Write-Output '[string omitted]'" } }],
  }, nonce);
  expect(parseNativeToolRelayFrame(
    literalMention,
    nonce,
    parsedWithTools("shell_command"),
  )).toMatchObject({ type: "tool_calls" });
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
    `[[[FIELD_BEGIN:${nonce}]]]command[[[FIELD_END:${nonce}]]][[[STRING_RAW_BEGIN:${nonce}]]]Again[[[STRING_RAW_END:${nonce}]]][[[OBJECT_END]]]`,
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

test("R2 malformed tool_search framing is never executable through tolerant recovery", () => {
  const valid = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "tool_search", arguments: { query: "mcp__zlp_r3__request_release_note", limit: 8 } }],
  }, nonce);
  const strict = parseNativeToolRelayFrame(valid, nonce, parsedWithStrictTool("tool_search"));
  expect(strict).toMatchObject({
    type: "tool_calls",
    requests: [{ arguments: { query: "request_release_note", limit: 8 } }],
  });
  const malformed = valid.replace("[[[ARGUMENTS_END]]]", "[[[ARGUMENTS_BEGIN]]]");
  expect(() => parseNativeToolRelayFrameTolerant(
    malformed, nonce, parsedWithStrictTool("tool_search"),
  )).toThrow("cannot be recovered by editing transport framing");
});

test.each([
  ["mcp" as const, "mcp__zlp_r3__request_release_note"],
  ["request_permissions" as const, "request_permissions"],
])("%s calls require strict native framing", (kind, name) => {
  const valid = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name, arguments: {} }],
  }, nonce);
  expect(parseNativeToolRelayFrame(valid, nonce, parsedWithStrictTool(kind))).toMatchObject({
    type: "tool_calls", requests: [{ wireName: name }],
  });
  const malformed = valid.replace("[[[ARGUMENTS_END]]]", "[[[ARGUMENTS_BEGIN]]]");
  expect(() => parseNativeToolRelayFrameTolerant(
    malformed, nonce, parsedWithStrictTool(kind),
  )).toThrow("cannot be recovered by editing transport framing");
});

test("tolerant parser accepts a paired internal nonce without weakening the outer turn nonce", () => {
  const alternate = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const valid = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "shell_command", arguments: { command: String.raw`Get-Item C:\Users\PC\.ssh\key` } }],
  }, nonce);
  const malformed = valid
    .replace(`[[[STRING_RAW_BEGIN:${nonce}]]]`, `[[[STRING_RAW_BEGIN:${alternate}]]]`)
    .replace(`[[[STRING_RAW_END:${nonce}]]]`, `[[[STRING_RAW_END:${alternate}]]]`);

  const recovered = parseNativeToolRelayFrameTolerant(malformed, nonce, parsedWithTools("shell_command"));
  expect(recovered.recovered).toBe(true);
  expect(recovered.repairs.map(value => value.kind)).toEqual(["NORMALIZE_INTERNAL_NONCE"]);
  expect((recovered.decision as Extract<typeof recovered.decision, { type: "tool_calls" }>)
    .requests[0]?.arguments?.command).toBe(String.raw`Get-Item C:\Users\PC\.ssh\key`);

  const wrongOuter = malformed.replace(
    `[[[JDCLOUD_NATIVE_RELAY_V4_BEGIN:${nonce}]]]`,
    `[[[JDCLOUD_NATIVE_RELAY_V4_BEGIN:${alternate}]]]`,
  );
  expect(() => parseNativeToolRelayFrameTolerant(
    wrongOuter, nonce, parsedWithTools("shell_command"),
  )).toThrow();
});

test("tolerant parser restores one uniquely located missing STRING_RAW end marker", () => {
  const command = `Get-Date | ForEach-Object { $_.ToString("yyyy-MM-dd HH:mm:ss") }`;
  const valid = encodeNativeToolRelayFrame({
    decision: "tool_call",
    calls: [{ name: "shell_command", arguments: { command } }],
  }, nonce);
  const malformed = valid.replace(`[[[STRING_RAW_END:${nonce}]]]`, "");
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
    .replace(`[[[STRING_RAW_BEGIN:${nonce}]]]`, `[[STRING_RAW_BEGIN:${nonce}]]`)
    .replace(`[[[STRING_RAW_END:${nonce}]]]`, `[[STRING_RAW_END:${nonce}]]`);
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
  const stringStart = valid.indexOf(`[[[STRING_RAW_BEGIN:${nonce}]]]`);
  const malformed = `${valid.slice(0, stringStart)}[[[STRING_RAW_BEGIN:${nonce}]]]incomplete command`;
  expect(() => parseNativeToolRelayFrameTolerant(
    malformed, nonce, parsedWithTools("shell_command"),
  )).toThrow("malformed envelope");
});
