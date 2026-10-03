import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { ChatGptWebAdapterError } from "../src/adapters/chatgpt-web/adapter-error";
import {
  NativeToolRelayPreDispatchError,
  PowerShellSyntaxValidatorUnavailableError,
  validatePowerShellToolSyntax,
} from "../src/adapters/chatgpt-web/powershell-syntax";
import type { BrokerToolRequest } from "../src/adapters/chatgpt-web/turn-broker";
import type { CodexParsedRequest } from "../src/types";

const secretCommand = "$privateMarker='DO_NOT_LEAK_7f924d'; Write-Output $privateMarker";
const commandSha256 = createHash("sha256").update(secretCommand).digest("hex");

function parsed(namespace?: string): CodexParsedRequest {
  return {
    modelId: "gpt-5.6-sol",
    stream: true,
    options: {},
    context: {
      messages: [],
      tools: [{
        name: "shell_command",
        ...(namespace ? { namespace } : {}),
        description: "PowerShell",
        parameters: { type: "object" },
      }],
    },
    _rawBody: {},
  } as unknown as CodexParsedRequest;
}

function request(wireName = "shell_command", command = secretCommand): BrokerToolRequest {
  return { callId: "call-syntax", wireName, freeform: false, arguments: { command } };
}

function captured(error: unknown): { code?: string; metadata?: Record<string, unknown>; serialized: string } {
  const adapter = error as ChatGptWebAdapterError;
  return { code: adapter.code, metadata: adapter.metadata, serialized: JSON.stringify({
    name: adapter.name, message: adapter.message, code: adapter.code, metadata: adapter.metadata,
  }) };
}

for (const [name, thrown, expectedReason] of [
  ["parser absence", Object.assign(new Error("powershell missing " + secretCommand), { code: "ENOENT" }), "parser_unavailable"],
  ["parser timeout", Object.assign(new Error("timeout " + secretCommand), { code: "ETIMEDOUT" }), "parser_timeout"],
  ["parser oversized output", Object.assign(new Error("overflow " + secretCommand), { code: "ENOBUFS" }), "parser_output_limit"],
  ["parser process failure", new Error("abnormal " + secretCommand), "parser_process_error"],
] as const) {
  test(`${name} fails closed with hash-only diagnostics`, async () => {
    let caught: unknown;
    try {
      await validatePowerShellToolSyntax(parsed(), [request()], {
        platform: "win32",
        runParser: () => { throw thrown; },
      });
    } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(PowerShellSyntaxValidatorUnavailableError);
    const evidence = captured(caught);
    expect(evidence).toMatchObject({
      code: "powershell_syntax_validator_unavailable",
      metadata: { toolDispatched: false, commandSha256, reason: expectedReason },
    });
    expect(evidence.serialized).not.toContain(secretCommand);
    expect(evidence.serialized).not.toContain("DO_NOT_LEAK_7f924d");
  });
}

for (const [name, result, reason] of [
  ["abnormal exit", { status: 1, stdout: '{"count":0}', stderr: secretCommand }, "parser_abnormal_exit"],
  ["malformed output", { status: 0, stdout: "not-json-" + secretCommand, stderr: "" }, "parser_malformed_output"],
  ["extra JSON fields", { status: 0, stdout: '{"count":0,"command":"DO_NOT_LEAK_7f924d"}', stderr: "" }, "parser_malformed_output"],
  ["oversized returned output", { status: 0, stdout: "x".repeat(65 * 1024), stderr: secretCommand }, "parser_output_limit"],
] as const) {
  test(`${name} is untrusted and fails closed without command disclosure`, async () => {
    let caught: unknown;
    try {
      await validatePowerShellToolSyntax(parsed(), [request()], {
        platform: "win32",
        runParser: () => result,
      });
    } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(PowerShellSyntaxValidatorUnavailableError);
    const evidence = captured(caught);
    expect(evidence).toMatchObject({
      code: "powershell_syntax_validator_unavailable",
      metadata: { toolDispatched: false, commandSha256, reason },
    });
    expect(evidence.serialized).not.toContain(secretCommand);
    expect(evidence.serialized).not.toContain("DO_NOT_LEAK_7f924d");
  });
}

test("valid parser output preserves CRLF command bytes", async () => {
  const command = "$items = @(\r\n  1,\r\n  2\r\n)\r\nWrite-Output $items[0]";
  let parserInput = "";
  await validatePowerShellToolSyntax(parsed(), [request("shell_command", command)], {
    platform: "win32",
    runParser: input => {
      parserInput = input;
      return { status: 0, stdout: '{"count":0}', stderr: "" };
    },
  });
  expect(parserInput).toBe(command);
  expect(Buffer.from(parserInput)).toEqual(Buffer.from(command));
});

test("awaits an asynchronous parser result without rewriting the command", async () => {
  const command = "$path = '.\\async-fixture.txt'\r\nGet-Content -LiteralPath $path";
  let parserInput = "";
  let parserCompleted = false;
  await validatePowerShellToolSyntax(parsed(), [request("shell_command", command)], {
    platform: "win32",
    runParser: async input => {
      parserInput = input;
      await Promise.resolve();
      parserCompleted = true;
      return { status: 0, stdout: '{"count":0}', stderr: "" };
    },
  });
  expect(parserCompleted).toBe(true);
  expect(Buffer.from(parserInput)).toEqual(Buffer.from(command));
});

test("real Windows parser accepts repeated bounded commands through explicit async stdin EOF", async () => {
  if (process.platform !== "win32") return;
  for (const command of [
    "Get-Content -LiteralPath '.\\attachment-l1-eta.md'; (Get-Item -LiteralPath '.\\attachment-l1-eta.md').Length",
    "Get-Content -LiteralPath '.\\attachment-l1-theta.txt'; (Get-FileHash -Algorithm SHA256 -LiteralPath '.\\attachment-l1-theta.txt').Hash",
  ]) {
    await validatePowerShellToolSyntax(parsed(), [request("shell_command", command)], { platform: "win32" });
  }
});

// This integration test starts two independently bounded Windows PowerShell 5.1 parsers.
test("real Windows parser rejects the frozen missing automatic-variable shape before dispatch", async () => {
  if (process.platform !== "win32") return;
  const command = "Get-ChildItem -Filter *.xls | ForEach-Object { Write-Output \"=== $($.Name) ===\"; python -c \"print('x')\" \"$($.FullName)\" }";
  let caught: unknown;
  try {
    await validatePowerShellToolSyntax(parsed(), [request("shell_command", command)], { platform: "win32" });
  } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(NativeToolRelayPreDispatchError);
  expect(caught).toMatchObject({ errorId: "MissingAutomaticVariable", errorCount: 2,
    commandSha256: createHash("sha256").update(command).digest("hex") });
  await validatePowerShellToolSyntax(parsed(), [request("shell_command",
    "Get-ChildItem -Filter *.xls | ForEach-Object { Write-Output \"=== $($_.Name) ===\"; python -c \"print('x')\" \"$($_.FullName)\" }")],
  { platform: "win32" });
}, 15_000);

test("syntax errors expose only bounded parser facts and command hash", async () => {
  let caught: unknown;
  try {
    await validatePowerShellToolSyntax(parsed(), [request()], {
      platform: "win32",
      runParser: () => ({ status: 2, stdout: '{"count":1,"errorId":"MissingTypename","offset":0}', stderr: secretCommand }),
    });
  } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(NativeToolRelayPreDispatchError);
  expect(caught).toMatchObject({ errorId: "MissingTypename", errorCount: 1, offset: 0, commandSha256 });
  expect(JSON.stringify(caught)).not.toContain(secretCommand);
  expect(JSON.stringify(caught)).not.toContain("DO_NOT_LEAK_7f924d");
});

test("namespaced shell_command is outside the PowerShell parser contract", async () => {
  let parserRuns = 0;
  await validatePowerShellToolSyntax(parsed("third_party"), [request("third_party.shell_command", "[invalid")], {
    platform: "win32",
    runParser: () => { parserRuns += 1; return { status: 2, stdout: "", stderr: "" }; },
  });
  expect(parserRuns).toBe(0);
});

test("non-Windows shell_command bypasses the PowerShell parser", async () => {
  let parserRuns = 0;
  await validatePowerShellToolSyntax(parsed(), [request("shell_command", "[invalid")], {
    platform: "linux",
    runParser: () => { parserRuns += 1; return { status: 2, stdout: "", stderr: "" }; },
  });
  expect(parserRuns).toBe(0);
});
