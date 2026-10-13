import type { MissionOperationRecord } from "../mission/types";
import { operationReportsFailure } from "../mission/tool-evidence";

export type RepairDiagnosticClass =
  | "PATCH_FORMAT_ERROR"
  | "INDENTATION_ERROR"
  | "SYNTAX_ERROR"
  | "TYPE_ERROR"
  | "TEST_ASSERTION_FAILURE"
  | "TEST_IMPORT_ERROR"
  | "TOOL_EXECUTION_ERROR";

export type RepairStrategy =
  | "PATCH"
  | "WHOLE_FUNCTION_REWRITE"
  | "WHOLE_FILE_REWRITE"
  | "TEST_EXECUTION"
  | "READ_ONLY_INSPECTION"
  | "OTHER_MUTATION";

export interface RepairFailureEvidence {
  operation: MissionOperationRecord;
  errorClass: "PATCH_FORMAT_REJECTED" | "TOOL_NONZERO_EXIT" | "TOOL_REPORTED_FAILURE";
  diagnosticClass: RepairDiagnosticClass;
  diagnosticFingerprint: string;
  strategy: RepairStrategy;
  targetKeys: string[];
  signature: string;
}

export interface RepairEvidenceAnalysis {
  current: RepairFailureEvidence;
  sameFailureCount: number;
  sameDiagnosticCount: number;
  fileStateReadAfterPriorFailure: boolean;
  verificationRerunAfterPriorFailure: boolean;
}

function collectStrings(value: unknown, output: string[] = []): string[] {
  if (typeof value === "string") output.push(value);
  else if (Array.isArray(value)) value.forEach(item => collectStrings(item, output));
  else if (value && typeof value === "object") Object.values(value).forEach(item => collectStrings(item, output));
  return output;
}

export function repairOperationText(operation: MissionOperationRecord): string {
  return collectStrings(operation.output).join("\n") || (() => {
    try { return JSON.stringify(operation.output); } catch { return String(operation.output); }
  })();
}

function operationInputText(operation: MissionOperationRecord): string {
  return collectStrings(operation.input).join("\n");
}

function normalizeTarget(value: string): string | null {
  const cleaned = value.trim().replace(/^['"]|['"]$/g, "").replace(/\\/g, "/").replace(/^\.\//, "");
  if (!cleaned || cleaned.length > 500 || /[\r\n]/.test(cleaned)) return null;
  const basename = cleaned.split("/").filter(Boolean).at(-1)?.toLowerCase();
  return basename && /\.[a-z0-9_-]{1,16}$/i.test(basename) ? basename : null;
}

/** Extracts only file identities already present in durable tool evidence. */
export function repairOperationTargetKeys(operation: MissionOperationRecord): string[] {
  const input = operationInputText(operation);
  const output = repairOperationText(operation);
  const targets = new Set<string>();
  const capture = (value: string | undefined) => {
    if (!value) return;
    const normalized = normalizeTarget(value);
    if (normalized) targets.add(normalized);
  };
  for (const match of input.matchAll(/^\*\*\* (?:Add|Update|Delete) File:\s*(.+)$/gmi)) capture(match[1]);
  for (const text of [input, output]) {
    for (const match of text.matchAll(/["']([^"'\r\n]*?\.[a-z0-9_-]{1,16})["']/gi)) capture(match[1]);
    for (const match of text.matchAll(/(?:^|[\s:(])([a-z]:[\\/][^\r\n:"']*?\.[a-z0-9_-]{1,16})(?=$|[\s):,"'])/gmi)) capture(match[1]);
    for (const match of text.matchAll(/(?:^|[\s(;,])((?:\.?[a-z0-9_.-]+[\\/])*[a-z0-9_.-]+\.[a-z0-9_-]{1,16})(?=$|[\s);,:])/gmi)) {
      capture(match[1]);
    }
  }
  return [...targets].sort();
}

function commandFor(operation: MissionOperationRecord): string {
  if (!operation.input || typeof operation.input !== "object") return operationInputText(operation);
  const input = operation.input as Record<string, unknown>;
  return typeof input.command === "string" ? input.command
    : typeof input.input === "string" ? input.input : operationInputText(operation);
}

export function repairOperationStrategy(operation: MissionOperationRecord): RepairStrategy {
  const tool = operation.toolName.toLowerCase();
  const command = commandFor(operation);
  if (tool === "apply_patch") return "PATCH";
  // A mixed command is not evidence-only just because it also reads a file.
  // Preserve the existing conservative mutation patterns before read/test
  // heuristics. This labels intent; it does not prove execution, settle partial
  // effects, rewrite safetyClass, or authorize a retry of the command.
  if (/(writealltext|write_text\s*\(|set-content|out-file|new-item\s+.*-itemtype\s+file|@['"]|<<)/i.test(command)) {
    return "WHOLE_FILE_REWRITE";
  }
  if (/(replace\s*\(|-replace\b|function\b.*(?:replace|rewrite)|method\b.*(?:replace|rewrite))/i.test(command)) {
    return "WHOLE_FUNCTION_REWRITE";
  }
  if (/\b(pytest|unittest|test|tests|vitest|jest|ctest)\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b/i.test(command)) {
    if (!/(writealltext|write_text\s*\(|set-content|out-file|>\s*[^\s]|tee\s+)/i.test(command)) return "TEST_EXECUTION";
  }
  if (operation.safetyClass === "READ_ONLY"
    || /\b(get-content|readalltext|read_text\s*\(|type\s+|cat\s+|sed\s+-n|head\s+|tail\s+)\b/i.test(command)) {
    return "READ_ONLY_INSPECTION";
  }
  return "OTHER_MUTATION";
}

function numericExitCode(operation: MissionOperationRecord): number | null {
  const output = operation.output;
  if (output && typeof output === "object") {
    const value = output as Record<string, unknown>;
    for (const key of ["exitCode", "exit_code", "code"]) {
      if (typeof value[key] === "number") return value[key] as number;
    }
  }
  const match = /\b(?:exit code|exit_code)\D*(-?\d+)\b/i.exec(repairOperationText(operation));
  return match ? Number(match[1]) : null;
}

export function classifyRepairDiagnostic(text: string): RepairDiagnosticClass {
  if (/(apply_patch verification failed|invalid hunk|invalid patch|patch failed|must be \*\*\* end patch)/i.test(text)) {
    return "PATCH_FORMAT_ERROR";
  }
  if (/(indentationerror|taberror|expected an indented block|unexpected indent|unindent does not match)/i.test(text)) {
    return "INDENTATION_ERROR";
  }
  if (/(syntaxerror|parsererror|parse error|unexpected token|missing .*? at end)/i.test(text)) return "SYNTAX_ERROR";
  if (/\btypeerror\b|type mismatch|not assignable to type|cannot convert/i.test(text)) return "TYPE_ERROR";
  if (/(assertionerror|failed \(failures=|\d+ failed(?:,|\s)|expected .* (?:to be|but got)|assert.*failed)/i.test(text)) {
    return "TEST_ASSERTION_FAILURE";
  }
  if (/(failed to import test module|importerror|modulenotfounderror|error collecting)/i.test(text)) return "TEST_IMPORT_ERROR";
  return "TOOL_EXECUTION_ERROR";
}

/**
 * Identifies a narrow structural failure mechanism from authoritative tool
 * output. This is deliberately not a repair suggestion: Codex still decides
 * the command, path, and technical solution. The fingerprint only prevents
 * incidental file-like tokens in an error transcript from splitting one
 * repeated failure into unrelated repair sequences.
 */
export function repairDiagnosticFingerprint(text: string,
  diagnosticClass = classifyRepairDiagnostic(text)): string {
  const powershellParserEvidence = /(parsererror|fullyqualifiederrorid|positionmessage|at line:\d+|unexpected token|value expression)/i
    .test(text);
  if (powershellParserEvidence && /\$\.[a-z_][a-z0-9_]*/i.test(text)) {
    return "POWERSHELL_MEMBER_ACCESS_WITHOUT_AUTOMATIC_VARIABLE";
  }
  return diagnosticClass;
}

export function classifyRepairFailure(operation: MissionOperationRecord): RepairFailureEvidence | null {
  const text = repairOperationText(operation);
  let errorClass: RepairFailureEvidence["errorClass"] | null = null;
  if (operation.toolName.toLowerCase() === "apply_patch"
    && /(apply_patch verification failed|invalid hunk|invalid patch|patch failed|must be \*\*\* end patch)/i.test(text)) {
    errorClass = "PATCH_FORMAT_REJECTED";
  } else if ((numericExitCode(operation) ?? 0) !== 0) {
    errorClass = "TOOL_NONZERO_EXIT";
  } else if (operation.status === "FAILED" || operationReportsFailure(operation.output)
    || /\b(status|result)\W*(failed|error)\b/i.test(text)) {
    errorClass = "TOOL_REPORTED_FAILURE";
  }
  if (!errorClass) return null;
  const diagnosticClass = classifyRepairDiagnostic(text);
  const diagnosticFingerprint = repairDiagnosticFingerprint(text, diagnosticClass);
  const strategy = repairOperationStrategy(operation);
  const targetKeys = repairOperationTargetKeys(operation);
  const targetSignature = diagnosticFingerprint === "POWERSHELL_MEMBER_ACCESS_WITHOUT_AUTOMATIC_VARIABLE"
    ? `<structural:${diagnosticFingerprint.toLowerCase()}>`
    : targetKeys.join(",") || "<unresolved-target>";
  return { operation, errorClass, diagnosticClass, diagnosticFingerprint, strategy, targetKeys,
    signature: `${targetSignature}:${diagnosticClass}:${strategy}` };
}

function sharesTarget(left: RepairFailureEvidence, right: RepairFailureEvidence): boolean {
  if (!left.targetKeys.length || !right.targetKeys.length) return true;
  const rightTargets = new Set(right.targetKeys);
  return left.targetKeys.some(target => rightTargets.has(target));
}

export function sameRepairDiagnostic(left: RepairFailureEvidence, right: RepairFailureEvidence): boolean {
  if (left.diagnosticClass !== right.diagnosticClass
    || left.diagnosticFingerprint !== right.diagnosticFingerprint) return false;
  if (left.diagnosticFingerprint === "POWERSHELL_MEMBER_ACCESS_WITHOUT_AUTOMATIC_VARIABLE") return true;
  return sharesTarget(left, right);
}

function isReadEvidence(operation: MissionOperationRecord, targetKeys: readonly string[]): boolean {
  const strategy = repairOperationStrategy(operation);
  // A read token inside a mutating command does not establish which branch
  // ran or whether the final file state was read back, especially after error.
  if (strategy === "PATCH" || strategy === "WHOLE_FILE_REWRITE" || strategy === "WHOLE_FUNCTION_REWRITE") return false;
  const explicitRead = /\b(get-content|readalltext|read_text\s*\(|type\s+|cat\s+|sed\s+-n|head\s+|tail\s+)\b/i
    .test(commandFor(operation));
  if (strategy !== "READ_ONLY_INSPECTION" && !explicitRead) return false;
  if (!targetKeys.length) return true;
  const observed = new Set(repairOperationTargetKeys(operation));
  return targetKeys.some(target => observed.has(target)) || operation.safetyClass === "READ_ONLY";
}

export function isVerificationOperation(operation: MissionOperationRecord): boolean {
  const command = commandFor(operation);
  return command.split(/[;&|]+/).some(segment => /^(?:&\s*)?(?:(?:python|py)(?:\.exe)?\s+-m\s+(?:pytest|unittest)\b|(?:pytest|vitest|jest|ctest)(?:\.cmd|\.exe)?\b|(?:npx|bunx)(?:\.cmd|\.exe)?\s+(?:vitest|jest)\b|node(?:\.exe)?\s+--test\b|(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?\s+(?:run\s+)?test\b)/i
    .test(segment.trim()));
}

export function isSuccessfulRepairVerification(operation: MissionOperationRecord): boolean {
  const output = repairOperationText(operation);
  // Exit code zero is not a test oracle: several runners deliberately return
  // success when no tests are found. Require bounded, framework-neutral
  // positive evidence that at least one test actually executed. Explicit zero
  // evidence vetoes stale or concatenated positive output from an earlier run.
  const explicitZeroTestEvidence = /\bran\s+0\s+tests?\b|\bno\s+tests?\s+(?:ran|found|were found|collected)\b|\bno\s+test\s+files?\s+found\b|\b0\s+(?:tests?\s+)?pass(?:ed)?\b|\btests?:\s*0\s+passed\b|\bout of\s+0\b/i
    .test(output);
  const positiveTestCount = /\bran\s+[1-9]\d*\s+tests?\b|\b[1-9]\d*\s+(?:tests?\s+)?passed\b|\b[1-9]\d*\s+pass\b|\bout of\s+[1-9]\d*\b/i
    .test(output);
  return operation.status === "COMPLETED" && isVerificationOperation(operation)
    && !classifyRepairFailure(operation) && (numericExitCode(operation) ?? 0) === 0
    && positiveTestCount && !explicitZeroTestEvidence;
}

/**
 * Correlates durable, transport-neutral evidence only. It does not inspect code,
 * infer a correct implementation, or generate a repair.
 */
export class RepairEvidenceAnalyzer {
  analyze(operations: readonly MissionOperationRecord[], current: RepairFailureEvidence,
    priorSourceOperationId?: string): RepairEvidenceAnalysis {
    const failures = operations.map(classifyRepairFailure)
      .filter((value): value is RepairFailureEvidence => Boolean(value));
    let sameFailureCount = 0;
    let sameDiagnosticCount = 0;
    for (let index = failures.length - 1; index >= 0; index -= 1) {
      const candidate = failures[index]!;
      if (!sameRepairDiagnostic(candidate, current)) break;
      sameDiagnosticCount += 1;
      if (candidate.strategy === current.strategy) sameFailureCount += 1;
    }
    const priorIndex = priorSourceOperationId
      ? operations.findIndex(operation => operation.id === priorSourceOperationId) : Math.max(0, operations.length - 2);
    // A read/test operation can itself be the latest failed evidence supplied
    // at a completed-turn boundary. Count that current operation as evidence;
    // it must not be mistaken for another failed mutation or consume a repair
    // strategy level before Codex gets to act on the diagnostic.
    const sincePrior = operations.slice(Math.max(0, priorIndex + 1));
    return {
      current,
      sameFailureCount,
      sameDiagnosticCount,
      fileStateReadAfterPriorFailure: sincePrior.some(operation => isReadEvidence(operation, current.targetKeys)),
      verificationRerunAfterPriorFailure: sincePrior.some(isVerificationOperation),
    };
  }
}
