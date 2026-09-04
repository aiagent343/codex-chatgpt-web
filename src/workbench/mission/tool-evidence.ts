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

export function operationOutputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (!output || typeof output !== "object" || Array.isArray(output)) return "";
  const value = (output as Record<string, unknown>).output;
  return typeof value === "string" ? value : operationOutputText(value);
}

/** Strong shell/tool failure markers that a nominal transport completion cannot override. */
export function durableToolFailureSignal(output: string): string | null {
  const match = /(?:Traceback \(most recent call last\):|\b(?:invalid patch|invalid hunk|patch verification failed)\b|\b(?:Indentation|Syntax|Compilation)Error:|^FAILED(?:\s*\([^\r\n)]*(?:failures|errors)=\d+[^\r\n)]*\))?|^ERRORS?!?\b|\b[1-9]\d*\s+failed\b|\btests?\s+failed\b|npm ERR!|\bELIFECYCLE\b|\berror TS\d+:|\b(?:ParserError|CommandNotFoundException|ParameterBinding(?:Exception|ValidationException|ArgumentTransformationException)|PropertyNotFoundException|RuntimeException|InvalidOperationException|ItemNotFoundException)\b|(?:^|\r?\n)(?:ParserError|InvalidOperation|ObjectNotFound|WriteError|OperationStopped)\s*:|\b(?:CategoryInfo|FullyQualifiedErrorId)\s*:|\bAt line:\d+\s+char:\d+)/im.exec(output);
  return match?.[0]?.trim() ?? null;
}

export function operationReportsFailure(output: unknown): boolean {
  if (Array.isArray(output)) return output.some(operationReportsFailure);
  if (typeof output === "string") return durableToolFailureSignal(output) !== null;
  if (!output || typeof output !== "object") return false;
  const record = output as Record<string, unknown>;
  if (typeof record.exitCode === "number" && record.exitCode !== 0) return true;
  if (typeof record.success === "boolean" && !record.success) return true;
  if (typeof record.ok === "boolean" && !record.ok) return true;
  if (typeof record.status === "string"
    && /^(?:fail(?:ed|ure)?|error|cancel(?:led|ed)?|timed[_ -]?out|timeout)$/i.test(record.status.trim())) return true;
  return operationReportsFailure(record.output);
}

export function missionOperationTrustedForVerification(operation: MissionOperationRecord): boolean {
  if (operation.status !== "COMPLETED" || operationReportsFailure(operation.output)) return false;
  if (operation.toolName === "shell_command" || operation.toolName === "exec_command") {
    if (operationExitCode(operation.output) !== 0) return false;
    const nativeBaselineKind = windowsNativeBaselineKindForOperation(operation.toolName, operation.input);
    return nativeBaselineKind === null
      || windowsNativeBaselineOutputTrusted(nativeBaselineKind, operationOutputText(operation.output));
  }
  return true;
}
