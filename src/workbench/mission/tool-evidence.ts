import type { MissionOperationRecord } from "./types";
import {
  windowsNativeBaselineKindForOperation,
  windowsNativeBaselineOutputTrusted,
} from "../../adapters/chatgpt-web/windows-native-baseline";

export function operationExitCode(output: unknown): number | null {
  if (typeof output === "string") {
    const parsed = /^Exit code:\s*(-?\d+)/im.exec(output)?.[1];
    return parsed === undefined ? null : Number(parsed);
  }
  if (!output || typeof output !== "object" || Array.isArray(output)) return null;
  const value = (output as Record<string, unknown>).exitCode;
  if (typeof value === "number") return value;
  return operationExitCode((output as Record<string, unknown>).output);
}

const MCP_WRAPPER_ONLY_KEYS = new Set([
  "_meta", "error", "exitCode", "isError", "ok", "status", "success",
]);

function canonicalSemanticValue(value: unknown): unknown | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string") return value.trim().length ? value : undefined;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    const items = value.map(canonicalSemanticValue).filter(item => item !== undefined);
    return items.length ? items : undefined;
  }
  if (typeof value !== "object") return undefined;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([key]) => !MCP_WRAPPER_ONLY_KEYS.has(key))
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, item]) => [key, canonicalSemanticValue(item)] as const)
    .filter(([, item]) => item !== undefined);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function canonicalSemanticJson(value: unknown): string {
  const semantic = canonicalSemanticValue(value);
  return semantic === undefined ? "" : JSON.stringify(semantic);
}

function mcpContentText(content: unknown): string {
  const items = Array.isArray(content) ? content : [content];
  return items.flatMap(item => {
    if (typeof item === "string") return item.trim().length ? [item] : [];
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const record = item as Record<string, unknown>;
    if (typeof record.text === "string" && record.text.trim().length) return [record.text];
    return [];
  }).join("\n");
}

function mcpSemanticOutputText(output: Record<string, unknown>): string {
  const result = output.result && typeof output.result === "object" && !Array.isArray(output.result)
    ? output.result as Record<string, unknown>
    : output;
  const content = mcpContentText(result.content);
  const structured = canonicalSemanticJson(result.structuredContent);
  return [content, structured].filter(value => value.length > 0).join("\n");
}

function nativeFileChangeSemanticOutputText(output: Record<string, unknown>): string {
  if (output.status !== "completed" || !Array.isArray(output.changes) || !output.changes.length) return "";
  // Native apply_patch/file_change Tool Results are structured evidence rather than console text.
  // Project the actual changed entries, while a bare transport status or a failed result stays empty.
  return canonicalSemanticJson({ changes: output.changes });
}

export function operationOutputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (!output || typeof output !== "object" || Array.isArray(output)) return "";
  const record = output as Record<string, unknown>;
  const nested = operationOutputText(record.output);
  if (nested.length) return nested;
  const mcp = mcpSemanticOutputText(record);
  return mcp.length ? mcp : nativeFileChangeSemanticOutputText(record);
}

// Match diagnostic line shapes, not arbitrary words inside inspected source or logs.
// Explicit status/exit/error fields remain authoritative failure checks below.
const TOOL_FAILURE_LINE_PATTERNS = [
  /^[\t ]*Traceback \(most recent call last\):/im,
  /^[\t ]*(?:(?:Indentation|Syntax|Compilation)Error:|(?:ParserError|CommandNotFoundException|ParameterBinding(?:Exception|ValidationException|ArgumentTransformationException)|PropertyNotFoundException|RuntimeException|InvalidOperationException|ItemNotFoundException)\b|(?:InvalidOperation|ObjectNotFound|WriteError|OperationStopped)[\t ]*:)/im,
  /^[\t ]*(?:\+[\t ]*)?(?:(?:CategoryInfo|FullyQualifiedErrorId)[\t ]*:|At line:\d+[\t ]+char:\d+)/im,
  // Source variables such as errors = [] / errors.append(...) are inspected data.
  // Keep ERROR diagnostics, but do not treat assignment/member/index/call syntax as one.
  /^[\t ]*(?:FAILED\b(?:[\t ]*\([^\r\n)]*(?:failures|errors)=\d+[^\r\n)]*\))?|ERRORS?!?\b(?![\t ]*(?:=|\+=|:=|\.|\[|\())|npm ERR!|\bELIFECYCLE\b|(?:invalid patch|invalid hunk|(?:apply_patch |patch )verification failed)\b|tests?[\t ]+failed\b)/im,
  /^[\t =]*[1-9]\d*[\t ]+failed\b|^[\t ]*(?:Tests?|Test Suites):[^\r\n]*\b[1-9]\d*[\t ]+failed\b/im,
  /^[\t ]*(?:(?:[a-z]:)?[^:\r\n]+(?:\(\d+,[\t ]*\d+\):|:\d+:\d+[\t ]+-)[\t ]*)?error TS\d+:/im,
];

/** Text diagnostics supplement, but do not rewrite, the original tool evidence. */
export function durableToolFailureSignal(output: string): string | null {
  for (const pattern of TOOL_FAILURE_LINE_PATTERNS) {
    const match = pattern.exec(output);
    if (match) return match[0].trim();
  }
  return null;
}

export function operationReportsFailure(output: unknown): boolean {
  if (Array.isArray(output)) return output.some(operationReportsFailure);
  if (typeof output === "string") return durableToolFailureSignal(output) !== null;
  if (!output || typeof output !== "object") return false;
  const record = output as Record<string, unknown>;
  if (typeof record.exitCode === "number" && record.exitCode !== 0) return true;
  if (typeof record.success === "boolean" && !record.success) return true;
  if (typeof record.ok === "boolean" && !record.ok) return true;
  if (record.isError === true || record.failed === true || record.cancelled === true || record.timedOut === true) return true;
  if (record.error !== null && record.error !== undefined
    && (typeof record.error !== "string" || record.error.trim().length > 0)) return true;
  if (typeof record.status === "string"
    && /^(?:fail(?:ed|ure)?|error|cancel(?:led|ed)?|timed[_ -]?out|timeout)$/i.test(record.status.trim())) return true;
  if (operationReportsFailure(record.output)) return true;
  if (record.result && typeof record.result === "object" && !Array.isArray(record.result)) {
    const result = record.result as Record<string, unknown>;
    if (result.isError === true || result.failed === true) return true;
    if (result.error !== null && result.error !== undefined
      && (typeof result.error !== "string" || result.error.trim().length > 0)) return true;
    if (typeof result.status === "string"
      && /^(?:fail(?:ed|ure)?|error|cancel(?:led|ed)?|timed[_ -]?out|timeout)$/i.test(result.status.trim())) return true;
  }
  return false;
}

/** Project transport completion into user-visible Tool Result semantics without changing raw evidence. */
export function effectiveToolResultStatus(status: string, output: unknown): string {
  return operationReportsFailure(output) ? "failed" : status;
}

function isMcpToolOperation(operation: MissionOperationRecord): boolean {
  return operation.toolName === "mcp_tool_call" || operation.toolName.startsWith("mcp__");
}

export function missionOperationTrustedForVerification(operation: MissionOperationRecord): boolean {
  if (operation.status !== "COMPLETED" || operationReportsFailure(operation.output)) return false;
  if (operation.toolName === "shell_command" || operation.toolName === "exec_command") {
    if (operationExitCode(operation.output) !== 0) return false;
    const nativeBaselineKind = windowsNativeBaselineKindForOperation(operation.toolName, operation.input);
    return nativeBaselineKind === null
      || windowsNativeBaselineOutputTrusted(nativeBaselineKind, operationOutputText(operation.output));
  }
  if (isMcpToolOperation(operation)) {
    if (!operation.output || typeof operation.output !== "object" || Array.isArray(operation.output)) return false;
    const record = operation.output as Record<string, unknown>;
    if (record.status !== "completed" || record.error !== null) return false;
    if (!record.result || typeof record.result !== "object" || Array.isArray(record.result)) return false;
    const outputText = operationOutputText(operation.output);
    return outputText.trim().length > 0 && durableToolFailureSignal(outputText) === null;
  }
  if (operation.toolName === "apply_patch" || operation.toolName === "file_change") {
    return operationOutputText(operation.output).trim().length > 0;
  }
  return true;
}
