import { createHash } from "node:crypto";
import { namespacedToolName, type CodexParsedRequest } from "../../types";
import type { BrokerToolRequest } from "./turn-broker";
import { ChatGptWebAdapterError } from "./adapter-error";
import { runCommand } from "../../process";

const POWERSHELL_PARSER_TIMEOUT_MS = 5_000;
const POWERSHELL_PARSER_MAX_OUTPUT_BYTES = 64 * 1024;
const POWERSHELL_PARSER_SCRIPT = [
  "$source=[Console]::In.ReadToEnd()",
  "$tokens=$null",
  "$syntaxErrors=$null",
  "[System.Management.Automation.Language.Parser]::ParseInput($source,[ref]$tokens,[ref]$syntaxErrors) | Out-Null",
  "if($syntaxErrors.Count -gt 0){",
  "  $first=$syntaxErrors[0]",
  "  [Console]::Out.Write((@{count=$syntaxErrors.Count;errorId=$first.ErrorId;offset=$first.Extent.StartOffset} | ConvertTo-Json -Compress))",
  "  exit 2",
  "}",
  "[Console]::Out.Write('{\"count\":0}')",
].join("; ");

interface PowerShellParserResult {
  count: number;
  errorId?: string;
  offset?: number;
}

export class NativeToolRelayPreDispatchError extends Error {
  readonly code = "invalid_powershell_syntax";
  readonly toolName: string;
  readonly errorId: string;
  readonly errorCount: number;
  readonly offset: number;
  readonly commandSha256: string;

  constructor(toolName: string, result: PowerShellParserResult, command: string) {
    super(`ChatGPT native tool relay produced syntactically invalid PowerShell for ${toolName}`);
    this.name = "NativeToolRelayPreDispatchError";
    this.toolName = toolName;
    this.errorId = result.errorId ?? "PowerShellParserError";
    this.errorCount = result.count;
    this.offset = Number.isInteger(result.offset) ? result.offset! : -1;
    this.commandSha256 = createHash("sha256").update(command).digest("hex");
  }
}

function powerShellTools(parsed: CodexParsedRequest): Set<string> {
  return new Set((parsed.context.tools ?? [])
    // On Windows Codex's unnamespaced shell_command is the PowerShell harness tool. A namespaced
    // third-party tool that happens to reuse the name is not assumed to share that contract.
    .filter(tool => tool.name.toLowerCase() === "shell_command" && !tool.namespace)
    .map(tool => namespacedToolName(tool.namespace, tool.name)));
}

function parseResult(stdout: string): PowerShellParserResult | null {
  try {
    const value = JSON.parse(stdout) as Partial<PowerShellParserResult>;
    if (!Number.isInteger(value.count) || value.count! < 0) return null;
    return {
      count: value.count!,
      ...(typeof value.errorId === "string" ? { errorId: value.errorId } : {}),
      ...(Number.isInteger(value.offset) ? { offset: value.offset } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Parse provider-generated Windows PowerShell without executing it. Invalid candidates are rejected
 * before durable operation preparation and physical dispatch; valid command text is never rewritten.
 */
export function validatePowerShellToolSyntax(
  parsed: CodexParsedRequest,
  requests: readonly BrokerToolRequest[],
): void {
  if (process.platform !== "win32") return;
  const eligible = powerShellTools(parsed);
  if (eligible.size === 0) return;

  for (const request of requests) {
    if (!eligible.has(request.wireName)) continue;
    const command = request.arguments?.command;
    if (typeof command !== "string") continue;

    let result;
    try {
      result = runCommand("powershell.exe", [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-Command",
        POWERSHELL_PARSER_SCRIPT,
      ], {
        input: command,
        timeout: POWERSHELL_PARSER_TIMEOUT_MS,
        maxBuffer: POWERSHELL_PARSER_MAX_OUTPUT_BYTES,
      });
    } catch (error) {
      throw new ChatGptWebAdapterError(
        "PowerShell syntax validation was unavailable; no tool was dispatched",
        {
          status: 503,
          errorType: "server_error",
          code: "powershell_syntax_validator_unavailable",
          retryable: false,
          metadata: {
            toolName: request.wireName,
            toolDispatched: false,
            reason: error instanceof Error ? error.name : "unknown_error",
          },
        },
      );
    }

    const parsedResult = parseResult(result.stdout.trim());
    if (result.status === 0 && parsedResult?.count === 0) continue;
    if (result.status === 2 && parsedResult && parsedResult.count > 0) {
      throw new NativeToolRelayPreDispatchError(request.wireName, parsedResult, command);
    }
    throw new ChatGptWebAdapterError(
      "PowerShell syntax validation returned an untrusted result; no tool was dispatched",
      {
        status: 503,
        errorType: "server_error",
        code: "powershell_syntax_validator_unavailable",
        retryable: false,
        metadata: {
          toolName: request.wireName,
          toolDispatched: false,
          parserStatus: result.status,
          parserOutputTrusted: parsedResult !== null,
        },
      },
    );
  }
}
