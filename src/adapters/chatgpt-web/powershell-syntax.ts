import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { namespacedToolName, type CodexParsedRequest } from "../../types";
import type { BrokerToolRequest } from "./turn-broker";
import { ChatGptWebAdapterError } from "./adapter-error";
import type { CommandResult } from "../../process";

const POWERSHELL_PARSER_TIMEOUT_MS = 5_000;
const POWERSHELL_PARSER_MAX_OUTPUT_BYTES = 64 * 1024;
const POWERSHELL_PARSER_SCRIPT = [
  "$source=[Console]::In.ReadToEnd()",
  "$tokens=$null",
  "$syntaxErrors=$null",
  "$ast=[System.Management.Automation.Language.Parser]::ParseInput($source,[ref]$tokens,[ref]$syntaxErrors)",
  "if($syntaxErrors.Count -gt 0){",
  "  $first=$syntaxErrors[0]",
  "  [Console]::Out.Write((@{count=$syntaxErrors.Count;errorId=$first.ErrorId;offset=$first.Extent.StartOffset} | ConvertTo-Json -Compress))",
  "  exit 2",
  "}",
  // PowerShell parses $.Name as a command token rather than the pipeline automatic variable $_.Name.
  // Treat that AST shape as a bounded pre-dispatch structural error; do not rewrite or execute it.
  "$missingAutomaticVariable=@($ast.FindAll({param($node) $node -is [System.Management.Automation.Language.StringConstantExpressionAst] -and $node.Parent -is [System.Management.Automation.Language.CommandAst] -and $node.Extent.Text -match '^\\$\\.[A-Za-z_][A-Za-z0-9_]*'},$true))",
  "if($missingAutomaticVariable.Count -gt 0){",
  "  $first=$missingAutomaticVariable[0]",
  "  [Console]::Out.Write((@{count=$missingAutomaticVariable.Count;errorId='MissingAutomaticVariable';offset=$first.Extent.StartOffset} | ConvertTo-Json -Compress))",
  "  exit 2",
  "}",
  "[Console]::Out.Write('{\"count\":0}')",
].join("; ");

interface PowerShellParserResult {
  count: number;
  errorId?: string;
  offset?: number;
}

export type PowerShellSyntaxValidatorFailureReason =
  | "parser_timeout"
  | "parser_output_limit"
  | "parser_unavailable"
  | "parser_process_error"
  | "parser_abnormal_exit"
  | "parser_malformed_output";

export interface PowerShellSyntaxValidationOptions {
  platform?: NodeJS.Platform;
  runParser?: (command: string) => CommandResult | Promise<CommandResult>;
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

/** A fail-closed parser failure with command-free, stable diagnostics. */
export class PowerShellSyntaxValidatorUnavailableError extends ChatGptWebAdapterError {
  readonly reason: PowerShellSyntaxValidatorFailureReason;
  readonly toolName: string;
  readonly commandSha256: string;

  constructor(input: {
    reason: PowerShellSyntaxValidatorFailureReason;
    toolName: string;
    commandSha256: string;
    parserStatus?: number;
    parserOutputWithinLimit?: boolean;
    parserOutputTrusted?: boolean;
  }) {
    super(
      input.reason === "parser_timeout"
        ? "PowerShell syntax validation timed out before dispatch; no tool was dispatched"
        : "PowerShell syntax validation was unavailable; no tool was dispatched",
      {
        status: input.reason === "parser_timeout" ? 504 : 503,
        errorType: "server_error",
        code: "powershell_syntax_validator_unavailable",
        retryable: false,
        metadata: {
          toolName: input.toolName,
          toolDispatched: false,
          commandSha256: input.commandSha256,
          reason: input.reason,
          parserStatus: input.parserStatus,
          parserOutputWithinLimit: input.parserOutputWithinLimit,
          parserOutputTrusted: input.parserOutputTrusted,
        },
      },
    );
    this.name = "PowerShellSyntaxValidatorUnavailableError";
    this.reason = input.reason;
    this.toolName = input.toolName;
    this.commandSha256 = input.commandSha256;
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
    const value = JSON.parse(stdout) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (!Object.keys(record).every(key => key === "count" || key === "errorId" || key === "offset")) return null;
    if (!Number.isInteger(record.count) || (record.count as number) < 0) return null;
    if (record.count === 0) return Object.keys(record).length === 1 ? { count: 0 } : null;
    if (typeof record.errorId !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(record.errorId)) return null;
    if (!Number.isInteger(record.offset) || (record.offset as number) < 0) return null;
    return { count: record.count as number, errorId: record.errorId, offset: record.offset as number };
  } catch {
    return null;
  }
}

function parserProcessError(code: string, message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

function runPowerShellParser(command: string): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("powershell.exe", [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-WindowStyle",
      "Hidden",
      "-Command",
      POWERSHELL_PARSER_SCRIPT,
    ], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let settled = false;
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (result: CommandResult | NodeJS.ErrnoException, failed: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (failed) {
        try { child.kill(); } catch {}
        reject(result);
      } else {
        resolve(result as CommandResult);
      }
    };
    const append = (stream: "stdout" | "stderr", chunk: Buffer): void => {
      const bytes = chunk.byteLength;
      if (stream === "stdout") {
        stdoutBytes += bytes;
        if (stdoutBytes <= POWERSHELL_PARSER_MAX_OUTPUT_BYTES) stdout += chunk.toString("utf8");
      } else {
        stderrBytes += bytes;
        if (stderrBytes <= POWERSHELL_PARSER_MAX_OUTPUT_BYTES) stderr += chunk.toString("utf8");
      }
      if (stdoutBytes > POWERSHELL_PARSER_MAX_OUTPUT_BYTES
        || stderrBytes > POWERSHELL_PARSER_MAX_OUTPUT_BYTES) {
        finish(parserProcessError("ENOBUFS", "PowerShell parser output exceeded the bounded limit"), true);
      }
    };

    child.on("error", error => finish(error, true));
    child.stdout.on("data", (chunk: Buffer) => append("stdout", chunk));
    child.stderr.on("data", (chunk: Buffer) => append("stderr", chunk));
    child.stdin.on("error", error => finish(error, true));
    child.on("close", status => finish({ status: status ?? 1, stdout, stderr }, false));
    timer = setTimeout(() => finish(
      parserProcessError("ETIMEDOUT", "PowerShell parser exceeded the bounded deadline"), true,
    ), POWERSHELL_PARSER_TIMEOUT_MS);
    child.stdin.end(command, "utf8");
  });
}

function parserFailureReason(error: unknown): PowerShellSyntaxValidatorFailureReason {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ETIMEDOUT") return "parser_timeout";
  if (code === "ENOBUFS" || code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return "parser_output_limit";
  if (code === "ENOENT") return "parser_unavailable";
  return "parser_process_error";
}

/**
 * Parse provider-generated Windows PowerShell without executing it. Invalid candidates are rejected
 * before durable operation preparation and physical dispatch; valid command text is never rewritten.
 */
export async function validatePowerShellToolSyntax(
  parsed: CodexParsedRequest,
  requests: readonly BrokerToolRequest[],
  options: PowerShellSyntaxValidationOptions = {},
): Promise<void> {
  if ((options.platform ?? process.platform) !== "win32") return;
  const eligible = powerShellTools(parsed);
  if (eligible.size === 0) return;
  const parser = options.runParser ?? runPowerShellParser;

  for (const request of requests) {
    if (!eligible.has(request.wireName)) continue;
    const command = request.arguments?.command;
    if (typeof command !== "string") continue;
    const commandSha256 = createHash("sha256").update(command).digest("hex");

    let result;
    try {
      result = await parser(command);
    } catch (error) {
      throw new PowerShellSyntaxValidatorUnavailableError({
        reason: parserFailureReason(error),
        toolName: request.wireName,
        commandSha256,
      });
    }

    const outputWithinLimit = Buffer.byteLength(result.stdout, "utf8") <= POWERSHELL_PARSER_MAX_OUTPUT_BYTES;
    const parsedResult = outputWithinLimit ? parseResult(result.stdout.trim()) : null;
    if (result.status === 0 && parsedResult?.count === 0) continue;
    if (result.status === 2 && parsedResult && parsedResult.count > 0) {
      throw new NativeToolRelayPreDispatchError(request.wireName, parsedResult, command);
    }
    throw new PowerShellSyntaxValidatorUnavailableError({
      reason: !outputWithinLimit ? "parser_output_limit"
        : result.status !== 0 && result.status !== 2 ? "parser_abnormal_exit"
          : "parser_malformed_output",
      toolName: request.wireName,
      commandSha256,
      parserStatus: result.status,
      parserOutputWithinLimit: outputWithinLimit,
      parserOutputTrusted: parsedResult !== null,
    });
  }
}
