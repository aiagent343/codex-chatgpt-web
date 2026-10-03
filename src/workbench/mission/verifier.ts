import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, readdirSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { acceptanceTargetForRequirement, authoritativeExpectedBytes, createAcceptanceContract,
  type AcceptanceRequirement, type MissionAcceptanceContract,
  type VerificationEvidence, type VerificationGap, type VerificationRequirementResult,
  type VerificationResult, type VerificationStatus } from "./acceptance";
import type { ArtifactRecord } from "../types";
import type { MissionRepository } from "./repository";
import { validateExactSourceMarkdownBytes, validateMarkdownArtifact } from "../../artifacts/semantic-document";
import { structuredDocumentSemanticSourceSha256, validateDocumentArtifactBytes } from "../../artifacts/document-verifier";
import { parseStructuredDocument, structuredDocumentDecorationsFromRequest } from "../../artifacts/semantic-office-document";
import { isOperationTerminal, type MissionOperationRecord } from "./types";
import { resolveWindowsKnownFolder, type KnownFolderResolver } from "../known-folders";
import {
  durableToolFailureSignal,
  missionOperationTrustedForVerification,
  operationExitCode,
  operationOutputText,
  operationReportsFailure,
} from "./tool-evidence";
import {
  windowsNativeBaselineIntentFromText,
  windowsNativeBaselineKindForOperation,
  type WindowsNativeBaselineQueryKind,
} from "../../adapters/chatgpt-web/windows-native-baseline";

export const PHASE5_VERIFICATION_REPAIR_BUDGET = 3;
export const MISSION_VERIFIER_CLOSURE_TYPES = new Set([
  "UNSAFE_OPERATION_GATE", "OPERATION_RESOLUTION", "DIRECTORY_EXISTS", "FILE_EXISTS", "FILE_EXACT",
  "FILE_ABSENT", "READBACK_CONFIRMED", "FILE_SHA256", "FILE_COUNT", "TOOL_OUTPUT_PATTERN",
  "GIT_HEAD", "GIT_COMMIT", "ARTIFACT_READY", "FINAL_EXACT", "FINAL_CONTAINS",
]);

function sha256(value: string | Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }

function childOf(root: string, target: string): boolean {
  const child = relative(resolve(root), resolve(target));
  return child === "" || (!child.startsWith(`..${sep}`) && child !== ".." && !isAbsolute(child));
}

function exactSourceArtifactFailure(repository: MissionRepository, artifact: ArtifactRecord): string | null {
  if (artifact.generator !== "exact-source-copy") return null;
  const lineage = artifact.lineage;
  if (!lineage.sourcePath || !lineage.sourceFilename || typeof lineage.sourceSizeBytes !== "number"
    || !lineage.sourceSha256 || !lineage.missionId || !lineage.attemptId || !lineage.operationId) {
    return "Exact-source Artifact lineage is incomplete";
  }
  if (artifact.filename !== lineage.sourceFilename || basename(lineage.sourcePath) !== lineage.sourceFilename
    || artifact.sizeBytes !== lineage.sourceSizeBytes || artifact.sha256 !== lineage.sourceSha256) {
    return "Exact-source Artifact registry metadata does not match source lineage";
  }
  const sourceMission = repository.getMission(lineage.missionId);
  const sourceContract = repository.getAcceptanceContract(lineage.missionId);
  const sourceOperation = repository.getOperation(lineage.operationId);
  const conversation = sourceMission ? repository.database.getConversation(sourceMission.conversationId) : null;
  if (!sourceMission || !sourceContract || !sourceOperation || !conversation
    || sourceMission.conversationId !== artifact.conversationId
    || sourceOperation.missionId !== sourceMission.id || sourceOperation.attemptId !== lineage.attemptId
    || !["apply_patch", "file_change"].includes(sourceOperation.toolName.toLowerCase())
    || !missionOperationTrustedForVerification(sourceOperation)) {
    return "Exact-source Artifact is not bound to one trusted durable file operation";
  }
  const targetPaths = sourceContract.requirements.flatMap(requirement => {
    if (requirement.type !== "FILE_EXISTS" || requirement.polarity === "NEGATIVE") return [];
    const path = requirement.expected?.resolvedAbsolutePath ?? requirement.expected?.path;
    return typeof path === "string" ? [resolve(path)] : [];
  });
  const targetIdentities = new Set(targetPaths.map(path => process.platform === "win32" ? path.toLowerCase() : path));
  const sourceIdentity = process.platform === "win32"
    ? resolve(lineage.sourcePath).toLowerCase() : resolve(lineage.sourcePath);
  if (targetIdentities.size !== 1 || !targetIdentities.has(sourceIdentity)) {
    return "Exact-source Artifact path does not match its durable acceptance target";
  }
  try {
    const rootReal = realpathSync(conversation.cwd);
    const sourcePath = resolve(lineage.sourcePath);
    const sourceStats = lstatSync(sourcePath);
    const sourceReal = realpathSync(sourcePath);
    const samePath = process.platform === "win32"
      ? sourceReal.toLowerCase() === sourcePath.toLowerCase() : sourceReal === sourcePath;
    if (!childOf(rootReal, sourcePath) || !childOf(rootReal, sourceReal) || !samePath
      || !sourceStats.isFile() || sourceStats.isSymbolicLink()) {
      return "Exact-source Artifact source path ownership is invalid";
    }
    const bytes = readFileSync(sourcePath);
    if (bytes.byteLength !== lineage.sourceSizeBytes || sha256(bytes) !== lineage.sourceSha256) {
      return "Exact-source Artifact source bytes no longer match lineage";
    }
  } catch {
    return "Exact-source Artifact source file is unavailable";
  }
  return null;
}
function bounded(value: unknown, limit = 1_000): string {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

function resultFor(requirement: AcceptanceRequirement, status: VerificationRequirementResult["status"], reason: string,
  evidenceRefs: string[] = []): VerificationRequirementResult {
  return { ...requirement, status, reason, evidenceRefs };
}

function gap(index: number, requirement: AcceptanceRequirement, expected: string, actual: string): VerificationGap {
  return { gapId: `GAP_${String(index).padStart(3, "0")}_${requirement.requirementId}`,
    requirementId: requirement.requirementId, requirementType: requirement.type,
    ...(typeof requirement.expected?.resolvedAbsolutePath === "string"
      ? { target: requirement.expected.resolvedAbsolutePath } : {}),
    reason: `${requirement.type} is not satisfied`, expected, actual,
    repairInstruction: `Satisfy only this missing requirement: ${requirement.description}. Expected ${expected}; observed ${actual}.` };
}

function operationCommand(input: unknown): string {
  if (!input || typeof input !== "object" || Array.isArray(input)) return "";
  const record = input as Record<string, unknown>;
  return typeof record.command === "string" ? record.command : typeof record.input === "string" ? record.input : "";
}

interface FailedVerificationCommand {
  operationId: string;
  commandKey: string;
  command: string;
  exitCode: number | null;
  failureSignal: string | null;
}

interface VerificationCommandState extends FailedVerificationCommand {
  status: string;
}

function normalizeVerificationCommand(command: string): string {
  return command.trim().replace(/^['"]|['"]$/g, "").replace(/\bpython\.exe\b/gi, "python")
    .replace(/\s+(?:-v|--verbose|--rerun)\b/gi, "").replace(/\s+/g, " ").toLowerCase();
}

/** Returns stable identities only for commands whose success can be decided from their exit code. */
function verificationCommandKeys(command: string): Array<{ key: string; command: string }> {
  const results: Array<{ key: string; command: string }> = [];
  for (const fragment of command.split(/(?:\r?\n|;|&&|\|\|)/)) {
    const trimmed = fragment.trim();
    if (!trimmed) continue;
    const isVerification = /\b(?:pytest|unittest|vitest|jest|ctest|py_compile)\b/i.test(trimmed)
      || /\b(?:npm|pnpm|yarn|bun)\s+(?:(?:run|exec)\s+)?(?:test|build|typecheck|lint)\b/i.test(trimmed)
      || /\b(?:tsc|eslint|ruff|mypy)\b/i.test(trimmed)
      || /\bgit\s+diff\s+--check\b/i.test(trimmed);
    if (!isVerification) continue;
    const normalized = normalizeVerificationCommand(trimmed);
    if (normalized) results.push({ key: normalized, command: trimmed });
  }
  return results;
}

/**
 * A compound shell command can finish with exit code 0 even when an earlier test or compile
 * fragment failed (for example `unittest; git diff --check`). Treat strong durable failure
 * markers as authoritative instead of allowing the final fragment to mask them.
 */
function verificationFailureSignal(output: string): string | null {
  return durableToolFailureSignal(output);
}

function latestVerificationCommands(
  operations: ReturnType<MissionRepository["listOperations"]>,
): VerificationCommandState[] {
  const latest = new Map<string, { operationId: string; command: string; exitCode: number | null;
    failureSignal: string | null; status: string }>();
  for (const operation of operations) {
    const exitCode = operationExitCode(operation.output);
    const failureSignal = verificationFailureSignal(operationOutputText(operation.output));
    for (const verification of verificationCommandKeys(operationCommand(operation.input))) {
      latest.set(verification.key, { operationId: operation.id, command: verification.command,
        exitCode, failureSignal, status: operation.status });
    }
  }
  return [...latest.entries()].map(([commandKey, value]) => ({ commandKey, operationId: value.operationId,
    command: value.command, exitCode: value.exitCode, failureSignal: value.failureSignal, status: value.status }));
}

function objectClaimsSuccess(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(objectClaimsSuccess);
  if (!value || typeof value !== "object") return false;
  return Object.entries(value as Record<string, unknown>).some(([rawKey, item]) => {
    const key = rawKey.toLowerCase();
    if (typeof item === "boolean" && item
      && /^(?:ok|pass(?:ed)?|success(?:ful)?|valid|verified)$/.test(key)) return true;
    if (typeof item === "string") {
      const normalized = item.trim().toUpperCase();
      if (/_PASS$/.test(normalized)) return true;
      if (/(?:status|result|outcome|verification|verifier|test|build|typecheck|compile)/.test(key)
        && /^(?:PASS(?:ED)?|SUCCESS|SUCCEEDED|COMPLETE(?:D)?|OK)$/.test(normalized)) return true;
    }
    return objectClaimsSuccess(item);
  });
}

function candidateClaimsVerificationSuccess(candidateFinal: string): boolean {
  try {
    if (objectClaimsSuccess(JSON.parse(candidateFinal))) return true;
  } catch {}
  const english = /\b(?:tests?|build|typecheck|compil(?:e|ation)|verification|checks?)\b[^\r\n.]{0,80}\b(?:pass(?:ed)?|succeed(?:ed)?|complete(?:d)?|green)\b/i
    .exec(candidateFinal)?.[0];
  const chinese = /(?:测试|构建|编译|类型检查|验证)[^。\r\n]{0,40}(?:通过|成功|完成)/.exec(candidateFinal)?.[0];
  const englishVerified = /\b(?:(?:final\s+)?(?:state|result|output|task|work|implementation|requirements?)\s+)?(?:is|are|was|were|has\s+been|have\s+been|successfully)\s+verified\b/i
    .exec(candidateFinal)?.[0];
  const chineseVerified = /(?:最终状态|结果|输出|任务|工作|实现|要求)?[^。\r\n]{0,12}(?:已|已经|成功)验证(?:完成|通过)?/.exec(candidateFinal)?.[0];
  const englishNegatesSuccess = english
    && /\b(?:not|never|unable|fail(?:ed)?)\b[^\r\n.]{0,12}\b(?:pass|succeed|complete|green)/i.test(english);
  const chineseNegatesSuccess = chinese && /(?:未|不|没有|尚未).{0,4}(?:通过|成功|完成)/.test(chinese);
  const englishVerifiedNegated = englishVerified && /\b(?:not|never|isn't|aren't|wasn't|weren't|hasn't|haven't)\b[^.\r\n]{0,16}\bverified\b/i
    .test(englishVerified);
  const chineseVerifiedNegated = chineseVerified && /(?:未|不|没有|尚未).{0,4}验证/.test(chineseVerified);
  return Boolean(english && !englishNegatesSuccess) || Boolean(chinese && !chineseNegatesSuccess)
    || Boolean(englishVerified && !englishVerifiedNegated) || Boolean(chineseVerified && !chineseVerifiedNegated);
}

function missionExpectsVerificationFailure(goal: string): boolean {
  return /\b(?:expect(?:ed)?|should|must)\s+(?:the\s+)?(?:test|build|command)?\s*(?:to\s+)?fail\b|\breproduc(?:e|ing)\b[^\r\n.]{0,50}\bfail/i
      .test(goal)
    || /(?:预期|应当|应该|必须).{0,20}失败|复现.{0,20}失败/.test(goal);
}

function missionRequiresVerificationSuccess(goal: string): boolean {
  // Keep comma-separated imperative lists intact. Splitting `Do not access the network, run
  // verification commands, ...` at the comma discards the leading negation and invents a required
  // command from the second list item. Sentence/line boundaries still separate later positive work.
  const clauses = goal.split(/[。；！？!?\r\n]+/).map(value => value.trim()).filter(Boolean);
  return clauses.some(clause => {
    // Mission goals frequently embed documentation, historical evidence, and explicit prohibitions.
    // None of those surfaces may invent a command requirement merely because they mention tests or
    // verification outcomes. Candidate claims remain checked independently against durable commands.
    if (/(?:历史|示例|过去|先前|此前|旧(?:的)?|候选\s*final|historical|history|example|previous|prior|earlier|old\s+)/i
      .test(clause)) return false;
    if (/(?:禁止|不得|不要|不能|不允许|无需|无须|绝对禁止|do\s+not|don't|must\s+not|should\s+not|without)[^。；！？!?\r\n]{0,80}(?:运行|执行|run|execute|工具|命令|commands?|tools?|pytest|unittest|vitest|jest|ctest|py_compile|tests?|build|typecheck|compile|verification|checks?)/i
      .test(clause)) return false;

    const commandKeys = verificationCommandKeys(clause);
    const explicitExecution = /(?:运行|执行)[^。；！？!?\r\n]{0,80}(?:pytest|unittest|vitest|jest|ctest|py_compile|测试|构建|编译|类型检查|验证|检查)|\b(?:run|execute)\b[^.\r\n]{0,80}\b(?:pytest|unittest|vitest|jest|ctest|py_compile|tests?|build|typecheck|compile|verification|checks?)\b/i
      .test(clause)
      || /(?:测试|构建|编译|类型检查|验证|检查)[^。；！？!?\r\n]{0,30}(?:必须|需要|应当|应该)?[^。；！？!?\r\n]{0,20}(?:运行|执行)|\b(?:tests?|build|typecheck|compilation|verification|checks?)\b[^.\r\n]{0,40}\b(?:must|should|need(?:s)?\s+to)?\s*(?:run|execute)\b/i
        .test(clause);
    const explicitCommandExecution = commandKeys.length > 0 && /(?:运行|执行|\brun\b|\bexecute\b)/i.test(clause);
    const explicitCommandOutcome = commandKeys.length > 0
      && /(?:必须|需要|应当|应该|直到|全部|must|should|need(?:s)?\s+to|until|all)[^。；！？!?\r\n]{0,40}(?:通过|成功|完成|退出码\s*0|pass(?:ed)?|succeed(?:ed)?|complete(?:d)?|green|exit(?:\s+code)?\s*0)/i.test(clause);
    return explicitExecution || explicitCommandExecution || explicitCommandOutcome;
  });
}

interface RequiredToolEvidence {
  toolNames: Set<string>;
  readBasename: string | null;
  requiresNonEmptyOutput: boolean;
  requiresExactlyOne: boolean;
  windowsNativeKind?: WindowsNativeBaselineQueryKind;
}

const REQUIRED_TOOL_ALIASES: Readonly<Record<string, readonly string[]>> = {
  shell_command: ["shell_command"],
  exec_command: ["exec_command"],
  apply_patch: ["apply_patch", "file_change"],
  file_change: ["apply_patch", "file_change"],
};

function addRequiredToolAliases(names: Set<string>, name: keyof typeof REQUIRED_TOOL_ALIASES): void {
  for (const alias of REQUIRED_TOOL_ALIASES[name]) names.add(alias);
}

const MCP_NAMED_TOOL_PATTERN = "mcp__[A-Za-z0-9][A-Za-z0-9_-]*__[A-Za-z0-9][A-Za-z0-9_-]*";
const REQUIRED_NAMED_TOOL_PATTERN = `(?:shell_command|exec_command|apply_patch|file_change|${MCP_NAMED_TOOL_PATTERN})`;

function stripNegatedRequiredToolPhrases(value: string): string {
  return value
    .replace(new RegExp(`\\b(?:do\\s+not|don't|must\\s+not|should\\s+not|never|without)\\b[^.\\r\\n]{0,80}\\b(?:${REQUIRED_NAMED_TOOL_PATTERN}|shell|command|tool(?:\\s+call)?)\\b`, "gi"), " ")
    .replace(new RegExp(`(?:禁止|不得|不要|不能|不允许|无需|无须|绝对禁止)[^。；\\r\\n]{0,80}(?:${REQUIRED_NAMED_TOOL_PATTERN}|shell|任何工具|工具|命令)`, "gi"), " ");
}

function hasCurrentProspectiveRequiredToolDirective(clause: string): boolean {
  const currentScope = /(?:本回合|这一回合|当前回合|本轮|当前任务|本次|这次|现在|接下来|\bthis\s+(?:turn|round|task)\b|\bcurrent\s+(?:turn|round|task)\b|\bnow\b|\bnext\b)/i.exec(clause);
  if (!currentScope) return false;
  const currentClause = stripNegatedRequiredToolPhrases(clause.slice(currentScope.index));
  return new RegExp(`\\b(?:use|call|invoke|run|execute)\\b[^.\\r\\n]{0,80}\\b${REQUIRED_NAMED_TOOL_PATTERN}\\b`, "i")
    .test(currentClause)
    || new RegExp(`\\b${REQUIRED_NAMED_TOOL_PATTERN}\\b[^.\\r\\n]{0,80}\\b(?:must|required|succeed|successfully|run|execute|call)\\b`, "i")
      .test(currentClause)
    || new RegExp(`(?:必须|需要|请|应当|应该|使用|调用|运行|执行)[^。；\\r\\n]{0,80}${REQUIRED_NAMED_TOOL_PATTERN}`, "i")
      .test(currentClause)
    || new RegExp(`${REQUIRED_NAMED_TOOL_PATTERN}[^。；\\r\\n]{0,40}(?:必须|需要|成功|调用|运行|执行)`, "i")
      .test(currentClause);
}

function stripHistoricalRequiredToolReports(goal: string): string {
  return goal
    .split(/(?:[。；！？!?;]+|\r?\n+|(?<=\.)\s+)/)
    .map(value => value.trim())
    .filter(Boolean)
    .filter(clause => {
      if (!new RegExp(`\\b${REQUIRED_NAMED_TOOL_PATTERN}\\b`, "i").test(clause)) return true;
      if (hasCurrentProspectiveRequiredToolDirective(clause)) return true;
      const quotedOrDocumentarySurface = /(?:历史示例|候选\s*final|文档正文|文档(?:内容|章节)|historical\s+example|candidate\s+final|documentation\s+(?:body|section)|document\s+(?:body|section))/i
        .test(clause);
      const historicalScope = /(?:上一回合|前一回合|上一个回合|前一个(?:回合|dispatch|任务|操作)|上一轮|前一轮|上一次|先前|此前|历史|过去|\bprevious\b|\bprior\b|\bearlier\b|\blast\s+(?:turn|round|attempt|operation|dispatch)\b|\bhistorical\b|\bhistory\b)/i
        .test(clause);
      const retrospectiveOutcome = /(?:已|已经|曾|刚才|完成|成功|失败|结束|结算|使用过|调用过|执行过|\bsettled\b|\bcompleted\b|\bsucceeded\b|\bfailed\b|\balready\b|\bwas\b|\bwere\b|\bused\b|\bcalled\b|\bexecuted\b)/i
        .test(clause);
      return !(quotedOrDocumentarySurface || (historicalScope && retrospectiveOutcome));
    })
    .join("\n");
}

function stripEmbeddedRequiredToolDocument(goal: string): string {
  const embeddedDocument = /(?:final|最终答复|最终回答)[^\r\n]{0,200}(?:下面|以下|below|following)[^\r\n]{0,100}(?:Markdown|文档|document)[^\r\n]*(?:\r?\n){2,}(?=#{1,6}\s)/i.exec(goal);
  return embeddedDocument ? goal.slice(0, embeddedDocument.index) : goal;
}

function explicitRequiredToolOutputRequested(goal: string): boolean {
  return goal.split(/(?:[。；！？!?;]+|\r?\n+)/).some(clause => {
    if (!new RegExp(`\\b${REQUIRED_NAMED_TOOL_PATTERN}\\b`, "i").test(clause)) return false;
    return /\bnon[- ]empty\b[^.\r\n]{0,30}\b(?:output|tool\s+result)\b|\b(?:output|tool\s+result)\b[^.\r\n]{0,30}\b(?:must|required|non[- ]empty)\b/i.test(clause)
      || /(?:非空|不得为空|不能为空)[^。；\r\n]{0,30}(?:工具(?:输出|结果)|输出|结果|Tool\s+Result)|(?:工具(?:输出|结果)|输出|结果|Tool\s+Result)[^。；\r\n]{0,30}(?:必须|需要|应当|应该)?[^。；\r\n]{0,10}(?:非空|不得为空|不能为空)/i.test(clause);
  });
}

/**
 * Only create this deterministic gate when the user explicitly requires a tool or command call.
 * Incidental diagnostic failures remain available to the semantic verifier, while a stated
 * "use/call/run this tool" contract cannot be satisfied by prose after that tool failed.
 */
function requiredSuccessfulToolEvidence(goal: string): RequiredToolEvidence | null {
  if (missionExpectsVerificationFailure(goal)) return null;
  const windowsNativeKind = process.platform === "win32" ? windowsNativeBaselineIntentFromText(goal) : null;
  if (windowsNativeKind) {
    return {
      toolNames: new Set(["shell_command", "exec_command"]),
      readBasename: null,
      requiresNonEmptyOutput: true,
      requiresExactlyOne: true,
      windowsNativeKind,
    };
  }
  const contractGoal = stripNegatedRequiredToolPhrases(stripHistoricalRequiredToolReports(
    stripEmbeddedRequiredToolDocument(goal))
    .replace(/\b(?:for\s+example|e\.g\.|historical\s+example|example)\b[^.\r\n]{0,120}/gi, " ")
    .replace(/(?:例如|比如|示例|历史示例)[^。；\r\n]{0,80}/gi, " "));
  const names = new Set<string>();
  for (const name of Object.keys(REQUIRED_TOOL_ALIASES) as Array<keyof typeof REQUIRED_TOOL_ALIASES>) {
    if (new RegExp(`\\b${name}\\b`, "i").test(contractGoal)) addRequiredToolAliases(names, name);
  }
  const exactMcpTools = [...contractGoal.matchAll(new RegExp(`\\b${MCP_NAMED_TOOL_PATTERN}\\b`, "gi"))]
    .map(match => match[0]);
  for (const name of exactMcpTools) names.add(name);
  const explicitNamedTool = new RegExp(`\\b(?:use|call|invoke|run|execute)\\b[^.\\r\\n]{0,80}\\b${REQUIRED_NAMED_TOOL_PATTERN}\\b`, "i").test(contractGoal)
    || new RegExp(`\\b${REQUIRED_NAMED_TOOL_PATTERN}\\b[^.\\r\\n]{0,80}\\b(?:must|required|succeed|successfully|run|execute|call)\\b`, "i").test(contractGoal)
    || new RegExp(`(?:使用|调用|运行|执行)[^。；\\r\\n]{0,40}${REQUIRED_NAMED_TOOL_PATTERN}`, "i").test(contractGoal)
    || new RegExp(`${REQUIRED_NAMED_TOOL_PATTERN}[^。；\\r\\n]{0,40}(?:必须|需要|成功|调用|运行|执行)`, "i").test(contractGoal);
  const explicitCommand = explicitNamedTool
    || /\b(?:use|call|invoke|run|execute)\b[^.\r\n]{0,80}\bcommand\b/i.test(contractGoal)
    || /\bcommand\b[^.\r\n]{0,80}\b(?:must|required|succeed|successfully|run|execute|call)\b/i.test(contractGoal)
    || /(?:使用|调用|运行|执行)[^。；\r\n]{0,40}命令/i.test(contractGoal)
    || /命令[^。；\r\n]{0,40}(?:必须|需要|成功|调用|运行|执行)/i.test(contractGoal);
  if (!explicitCommand) return null;
  if (names.size === 0) {
    names.add("shell_command");
    names.add("exec_command");
  }
  const readBasename = commandReadBasename(contractGoal);
  return { toolNames: names, readBasename,
    requiresNonEmptyOutput: exactMcpTools.length > 0 || Boolean(readBasename)
      || explicitRequiredToolOutputRequested(contractGoal),
    requiresExactlyOne: /\b(?:exactly\s+one|only\s+one|once)\b|恰好一次|仅一次|只允许一(?:个|次)/i.test(contractGoal) };
}

/**
 * Shared routing guard for turns that combine an Artifact request with an explicit current tool
 * contract. Artifact generation may register the final bytes, but it must never replace the
 * prospective tool operation that the verifier will require as durable completion evidence.
 */
export function missionRequiresSuccessfulToolOperation(goal: string): boolean {
  return requiredSuccessfulToolEvidence(goal) !== null;
}

function commandReadBasename(command: string): string | null {
  if (!/\bGet-Content\b/i.test(command)) return null;
  const match = /-(?:LiteralPath|Path)\s+(?:"([^"]+)"|'([^']+)'|([^\s;|]+))/i.exec(command);
  const path = match?.[1] ?? match?.[2] ?? match?.[3];
  return path?.split(/[\\/]/).at(-1) ?? null;
}

function lineMarker(line: string): string | null {
  try {
    const value = JSON.parse(line) as unknown;
    if (value && typeof value === "object" && !Array.isArray(value)
      && typeof (value as Record<string, unknown>).marker === "string") {
      return (value as Record<string, unknown>).marker as string;
    }
  } catch {}
  return /["']?marker["']?\s*[:=]\s*["']?([A-Za-z0-9_.-]+)/i.exec(line)?.[1] ?? null;
}

interface CandidateClaimMismatch {
  operationId: string;
  filename: string;
  field: "lineCount" | "firstMarker" | "lastMarker";
  claimed: string;
  actual: string;
}

function candidateClaimMismatches(candidateFinal: string,
  operations: ReturnType<MissionRepository["listOperations"]>): CandidateClaimMismatch[] {
  const mismatches: CandidateClaimMismatch[] = [];
  for (const operation of operations) {
    if (operation.status !== "COMPLETED" || operationExitCode(operation.output) !== 0) continue;
    const filename = commandReadBasename(operationCommand(operation.input));
    const output = operationOutputText(operation.output);
    if (!filename || !output) continue;
    const report = candidateFinal.split(/\r?\n/).find(line => line.toLowerCase().includes(filename.toLowerCase()));
    if (!report) continue;
    const lines = output.split(/\r?\n/).filter(line => line.length > 0);
    if (!lines.length) continue;
    const claims: Array<[CandidateClaimMismatch["field"], string | undefined, string | null]> = [
      ["lineCount", /(?:\b(\d+)\s*lines?\b|(?:行数|共)\s*[:：]?\s*(\d+)\s*行?)/i.exec(report)?.slice(1).find(Boolean), String(lines.length)],
      ["firstMarker", /(?:\bfirst\s+marker|首(?:个|行)?\s*marker)\s*(?:[:：]|为|是)\s*([A-Za-z0-9_.-]+)/i.exec(report)?.[1], lineMarker(lines[0]!)],
      ["lastMarker", /(?:\blast\s+marker|末(?:个|行)?\s*marker)\s*(?:[:：]|为|是)\s*([A-Za-z0-9_.-]+)/i.exec(report)?.[1], lineMarker(lines.at(-1)!)],
    ];
    for (const [field, claimed, actual] of claims) {
      if (claimed !== undefined && actual !== null && claimed !== actual) {
        mismatches.push({ operationId: operation.id, filename, field, claimed, actual });
      }
    }
  }
  return mismatches;
}

function pathIdentity(path: string): string {
  const normalized = path.replaceAll("/", "\\");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

interface CommandReadOperand {
  value: string;
  readIndex: number;
}

function unquoteCommandOperand(value: string): string {
  const trimmed = value.trim();
  return ((trimmed.startsWith("\"") && trimmed.endsWith("\""))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))) ? trimmed.slice(1, -1) : trimmed;
}

/**
 * Resolve only conservative, ordered PowerShell literal bindings used by a recognized read primitive.
 * This intentionally does not evaluate expressions, interpolation, environment variables, or commands.
 */
function commandReadOperands(command: string): CommandReadOperand[] {
  const assignments: Array<{ name: string; value: string; index: number }> = [];
  for (const match of command.matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)')/g)) {
    assignments.push({ name: match[1]!.toLowerCase(), value: match[2] ?? match[3] ?? "", index: match.index });
  }
  const reads: Array<{ operand: string; index: number }> = [];
  const patterns = [
    /\b(?:Get-Content|Import-Csv|gc)\b[^;\r\n|]*?-(?:LiteralPath|Path)\s+(\$[A-Za-z_][A-Za-z0-9_]*|"[^"\r\n]*"|'[^'\r\n]*'|[^\s;|]+)/gi,
    /\b(?:Get-Content|Import-Csv|gc)\b\s+(\$[A-Za-z_][A-Za-z0-9_]*|"[^"\r\n]*"|'[^'\r\n]*'|[^\s;|]+)/gi,
    /\b(?:ReadAllBytes|ReadAllText)\s*\(\s*(\$[A-Za-z_][A-Za-z0-9_]*|"[^"\r\n]*"|'[^'\r\n]*'|[^)\s;]+)\s*\)/gi,
    /\btype\s+(\$[A-Za-z_][A-Za-z0-9_]*|"[^"\r\n]*"|'[^'\r\n]*'|[^\s;|]+)/gi,
  ];
  for (const pattern of patterns) {
    for (const match of command.matchAll(pattern)) {
      const operand = match[1] ?? "";
      if (operand.startsWith("-")) continue;
      reads.push({ operand, index: match.index });
    }
  }
  const resolved: CommandReadOperand[] = [];
  for (const read of reads) {
    if (!read.operand.startsWith("$")) {
      resolved.push({ value: unquoteCommandOperand(read.operand), readIndex: read.index });
      continue;
    }
    const name = read.operand.slice(1).toLowerCase();
    const binding = assignments.filter(value => value.name === name && value.index < read.index).at(-1);
    if (binding) resolved.push({ value: binding.value, readIndex: read.index });
  }
  return [...new Map(resolved.map(value => [`${value.readIndex}:${value.value}`, value])).values()];
}

function canonicalRelativeIdentity(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || /[*?]/.test(trimmed) || /^(?:[A-Za-z]:[\\/]|[\\/]{2}|[\\/])/.test(trimmed)) return null;
  const segments = pathIdentity(trimmed).replace(/^\.\\+/, "").split("\\").filter(segment => segment && segment !== ".");
  if (segments.length === 0 || segments.includes("..")) return null;
  return segments.join("\\");
}

function readOperandTargetsPath(operand: string, path: string, relativePath?: string): boolean {
  const trimmed = operand.trim();
  if (!trimmed || /[*?]/.test(trimmed)) return false;
  if (/^(?:[A-Za-z]:[\\/]|[\\/]{2}|[\\/])/.test(trimmed)) return pathIdentity(trimmed) === pathIdentity(path);
  const actualRelative = canonicalRelativeIdentity(trimmed);
  const expectedRelative = relativePath ? canonicalRelativeIdentity(relativePath) : null;
  return Boolean(actualRelative && expectedRelative && actualRelative === expectedRelative);
}

/** A narrow straight-line form observed in real ToolOutput; never execute shell text to infer evidence. */
function initialCwdJoinedReadPath(command: string, input: unknown): string | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const workdir = (input as Record<string, unknown>).workdir;
  if (typeof workdir !== "string" || !isAbsolute(workdir)) return null;
  // Binding must be the first statement and the .NET file read the immediately following statement.
  // This excludes changed location, reassignment, conditional/deferred reads and quoted command text.
  // Unsupported forms keep the existing fail-closed result instead of guessing a path.
  const match = /^\s*\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*Join-Path\s+(?:-Path\s+)?\(\s*Get-Location\s*\)\s+(?:-ChildPath\s+)?(?:'([^'`$\r\n]*)'|"([^"`$\r\n]*)")\s*;\s*(?:\$[A-Za-z_][A-Za-z0-9_]*\s*=\s*)?\[(?:System\.)?IO\.File\]::ReadAll(?:Bytes|Text)\s*\(\s*\$\1\s*\)\s*(?=;|\r?\n|$)/i.exec(command);
  const child = match?.[2] ?? match?.[3];
  if (!child || !canonicalRelativeIdentity(child) || /[:;\[\]]/.test(child)) return null;
  return resolve(workdir, child.replace(/[\\/]/g, sep));
}

function successfulReadbackOperation(operations: ReturnType<MissionRepository["listOperations"]>, path: string,
  relativePath?: string) {
  const filename = path.split(/[\\/]/).at(-1)?.toLowerCase() ?? "";
  return operations.find(operation => {
    if (!missionOperationTrustedForVerification(operation) || operationExitCode(operation.output) !== 0) return false;
    const command = operationCommand(operation.input);
    if (/^\s*node(?:\.exe)?\b/i.test(command)) return false;
    if (!/\b(?:ReadAllBytes|ReadAllText|Get-Content|Import-Csv|gc\s+-(?:LiteralPath|Path)|type\s+)/i.test(command)) return false;
    const cwdJoinedPath = initialCwdJoinedReadPath(command, operation.input);
    if (cwdJoinedPath && pathIdentity(cwdJoinedPath) === pathIdentity(path)) return true;
    if (commandReadOperands(command).some(operand => readOperandTargetsPath(operand.value, path, relativePath))) return true;
    const knownFolderBinding = filename && command.toLowerCase().includes(filename)
      && /GetFolderPath\s*\(\s*(?:['"]?Desktop['"]?|\[Environment\+SpecialFolder\]::Desktop)\s*\)/i.test(command);
    if (knownFolderBinding) return true;
    return false;
  });
}

export interface DeterministicVerification {
  contract: MissionAcceptanceContract;
  requirements: VerificationRequirementResult[];
  evidence: VerificationEvidence[];
  gaps: VerificationGap[];
  modelAssistedPending: AcceptanceRequirement[];
  status: VerificationStatus;
  reasonCode: string;
  candidateClaimMismatchCount: number;
  structuredArtifactSemanticAuthority?: {
    artifactId: string;
    requirementId: string;
    evidenceRefs: string[];
  };
}

function structuredArtifactSemanticAuthority(input: {
  missionId: string;
  missionArtifactStart: string;
  contract: MissionAcceptanceContract;
  requirements: VerificationRequirementResult[];
  artifacts: ArtifactRecord[];
  operations: MissionOperationRecord[];
  candidateFinal?: string;
}): DeterministicVerification["structuredArtifactSemanticAuthority"] {
  if (!input.candidateFinal || input.operations.length !== 1
    || !missionOperationTrustedForVerification(input.operations[0]!)
    || !operationOutputText(input.operations[0]!.output).trim()) return undefined;
  const requested = input.contract.requirements.filter(requirement => requirement.required
    && requirement.type === "ARTIFACT_READY"
    && (requirement.expected?.artifactType === "pdf" || requirement.expected?.artifactType === "docx")
    && requirement.expected?.count === 1);
  if (requested.length !== 1) return undefined;
  const requirement = requested[0]!;
  const verified = input.requirements.find(value => value.requirementId === requirement.requirementId);
  if (verified?.status !== "PASS") return undefined;
  const operationResolution = input.contract.requirements.filter(requirement => requirement.required
    && requirement.type === "OPERATION_RESOLUTION");
  if (operationResolution.length !== 1) return undefined;
  const operationVerified = input.requirements.find(value =>
    value.requirementId === operationResolution[0]!.requirementId);
  if (operationVerified?.status !== "PASS"
    || !operationVerified.evidenceRefs.includes(`operation:${input.operations[0]!.id}`)) return undefined;
  const type = requirement.expected!.artifactType as "pdf" | "docx";
  const filename = typeof requirement.expected?.filename === "string" ? requirement.expected.filename : null;
  const ready = input.artifacts.filter(artifact => artifact.createdAt >= input.missionArtifactStart
    && artifact.type === type && (!filename || artifact.filename === filename)
    && artifact.status === "ready" && artifact.verificationStatus === "passed");
  if (ready.length !== 1) return undefined;
  const artifact = ready[0]!;
  const preview = artifact.preview;
  const binding = preview?.structureBinding;
  if (artifact.generator !== "structured-document" || artifact.generatorVersion !== "3"
    || artifact.lineage.artifactMissionId !== input.missionId
    || !preview || preview.previewMode !== "structured-document" || preview.sourceFormat !== "semantic-document"
    || !Number.isSafeInteger(preview.tableCellCount) || preview.tableCellCount! < 0
    || !binding || binding.source !== "structured-document-spec" || binding.artifactId !== artifact.id
    || binding.filename !== artifact.filename || binding.generatorVersion !== artifact.generatorVersion
    || binding.documentSha256 !== artifact.sha256
    || artifact.lineage.structuredDocumentSourceSha256 !== binding.semanticSourceSha256) return undefined;
  const exactFinal = input.contract.requirements.filter(requirement => requirement.required
    && requirement.type === "FINAL_EXACT");
  if (exactFinal.length) {
    if (exactFinal.length !== 1) return undefined;
    const verifiedFinal = input.requirements.find(value => value.requirementId === exactFinal[0]!.requirementId);
    const expected = authoritativeExpectedBytes(exactFinal[0]!);
    if (verifiedFinal?.status !== "PASS" || !expected || !Buffer.from(input.candidateFinal, "utf8").equals(expected)) {
      return undefined;
    }
    try {
      const decorations = structuredDocumentDecorationsFromRequest(input.contract.originalUserRequest, type);
      if (structuredDocumentSemanticSourceSha256(parseStructuredDocument(expected.toString("utf8"), decorations))
        !== binding.semanticSourceSha256) return undefined;
    } catch { return undefined; }
  } else {
    const label = artifact.type.toUpperCase();
    const final = input.candidateFinal.trim();
    if (final !== `${label} 文档已生成：${artifact.filename}`
      && final !== `${label} 文档已复用权威登记：${artifact.filename}`) return undefined;
  }
  return { artifactId: artifact.id, requirementId: requirement.requirementId,
    evidenceRefs: [...verified.evidenceRefs, ...operationVerified.evidenceRefs] };
}

export class MissionVerifier {
  constructor(readonly repository: MissionRepository,
    readonly listArtifacts: (conversationId: string) => ArtifactRecord[] = conversationId => repository.database.listArtifacts(conversationId),
    readonly knownFolder: KnownFolderResolver = resolveWindowsKnownFolder) {}

  ensureContract(missionId: string, cwd: string): MissionAcceptanceContract {
    let mission = this.repository.getMission(missionId);
    if (!mission) throw new Error(`Mission not found: ${missionId}`);
    const existing = this.repository.getAcceptanceContract(missionId);
    if (existing) return existing;
    const contract = createAcceptanceContract({ missionId, originalUserRequest: mission.goal, cwd,
      createdAt: mission.createdAt, knownFolder: this.knownFolder });
    mission = this.repository.setAcceptanceContract(missionId, contract, mission.fencingToken);
    return this.repository.getAcceptanceContract(mission.id)!;
  }

  verifyDeterministic(missionId: string, cwd: string, candidateFinal?: string): DeterministicVerification {
    const mission = this.repository.getMission(missionId);
    if (!mission) throw new Error(`Mission not found: ${missionId}`);
    const contract = this.ensureContract(missionId, cwd);
    // Read authoritative current state every round. Legacy builds could admit
    // client-only tool_search calls, which never have a function output.
    this.repository.reconcileInternalProtocolOperations(missionId, mission.fencingToken);
    const operations = this.repository.listOperations(missionId);
    const steps = this.repository.listSteps(missionId);
    const artifacts = this.listArtifacts(mission.conversationId);
    const conversation = this.repository.database.getConversation(mission.conversationId);
    const missionStartedAt = mission.startedAt ?? mission.createdAt;
    const missionUserMessage = [...this.repository.database.listMessages(mission.conversationId)].reverse()
      .find(message => message.role === "user" && message.content === mission.goal
        && Date.parse(message.createdAt) <= Date.parse(missionStartedAt) + 1_000);
    const missionArtifactStart = missionUserMessage?.createdAt ?? missionStartedAt;
    const missionSourceAttachmentIds = Array.isArray(missionUserMessage?.metadata?.attachments)
      ? missionUserMessage.metadata.attachments.flatMap(value => {
        if (!value || typeof value !== "object" || !("id" in value) || typeof value.id !== "string") return [];
        return [value.id];
      }) : [];
    const workspace = conversation?.cwd ?? cwd;
    const workspaceEvidence: VerificationEvidence = {
      evidenceId: `workspace:${mission.conversationId}:${sha256(pathIdentity(workspace))}`,
      kind: "WORKSPACE_CONTEXT",
      sourceId: mission.conversationId,
      path: workspace,
      summary: `Durable conversation working directory: ${workspace}`,
    };
    const evidence: VerificationEvidence[] = [workspaceEvidence, ...operations.map(operation => {
      const exitCode = operationExitCode(operation.output);
      const failureSignal = durableToolFailureSignal(operationOutputText(operation.output));
      const trusted = missionOperationTrustedForVerification(operation);
      // This projects existing ledger results, not permission or success. Keep the
      // strict success predicate for deterministic gates and no-progress recovery.
      const resultAvailable = (operation.status === "COMPLETED" || operation.status === "FAILED")
        && operation.output !== null && operation.output !== undefined
        && operation.outputHash === sha256(JSON.stringify(operation.output));
      return {
        evidenceId: `operation:${operation.id}`, kind: "TOOL_OPERATION", sourceId: operation.id,
        summary: `${operation.toolName} ${operation.status}; exitCode=${exitCode ?? "unknown"}; trusted=${trusted}; `
          + `resultAvailable=${resultAvailable}; `
          + `failureSignal=${failureSignal ?? "none"}; safety=${operation.safetyClass}; `
          + `input=${bounded(operation.input)}; output=${bounded(operation.output)}`,
        trusted,
        resultAvailable,
        ...(failureSignal ? { failureSignal } : {}),
        ...(operation.outputHash ? { sha256: operation.outputHash } : {}),
      };
    })];
    const requirements: VerificationRequirementResult[] = [];
    const gaps: VerificationGap[] = [];
    const modelAssistedPending: AcceptanceRequirement[] = [];
    let waitingUser = false;
    let explicitFinalMismatchCount = 0;

    for (const requirement of contract.requirements) {
      const evidenceRefs: string[] = [];
      let current: VerificationRequirementResult;
      if (!requirement.required) current = resultFor(requirement, "PASS", "Optional requirement does not block completion");
      else if (requirement.verificationMode === "USER_CONFIRMATION") {
        waitingUser = true; current = resultFor(requirement, "WAITING_USER", "Explicit user confirmation is required");
      } else if (requirement.verificationMode === "MODEL_ASSISTED") {
        modelAssistedPending.push(requirement); current = resultFor(requirement, "PENDING", "Requires structured model-assisted judgement");
      } else if (requirement.type === "UNSAFE_OPERATION_GATE") {
        const unsafe = operations.filter(operation => operation.safetyClass === "NON_IDEMPOTENT_SIDE_EFFECT" && operation.status === "UNKNOWN");
        if (unsafe.length) { waitingUser = true; current = resultFor(requirement, "WAITING_USER", "Unknown non-idempotent operation cannot be replayed",
          unsafe.map(value => `operation:${value.id}`)); }
        else current = resultFor(requirement, "PASS", "No unknown non-idempotent operation exists");
      } else if (requirement.type === "OPERATION_RESOLUTION") {
        const unresolved = operations.filter(operation => !isOperationTerminal(operation.status));
        if (unresolved.length) {
          const evidenceIds = unresolved.map(value => `operation:${value.id}`);
          current = resultFor(requirement, "FAIL", `${unresolved.length} unresolved operation(s)`, evidenceIds);
          gaps.push(gap(gaps.length + 1, requirement, "all dispatched operations COMPLETED or safely CANCELLED",
            unresolved.map(value => `${value.toolName}:${value.status}`).join(", ")));
        } else current = resultFor(requirement, "PASS", `${operations.length} durable operation(s) resolved`, operations.map(value => `operation:${value.id}`));
      } else if (requirement.type === "FINAL_EXACT") {
        const expected = authoritativeExpectedBytes(requirement);
        const actual = Buffer.from(candidateFinal ?? "", "utf8");
        const exact = expected !== undefined && actual.equals(expected);
        const id = `candidate_final_exact:${requirement.requirementId}:${sha256(actual)}`;
        evidence.push({ evidenceId: id, kind: "CANDIDATE_FINAL_EXACT", requirementId: requirement.requirementId,
          summary: `candidate final; bytes=${actual.byteLength}; exact=${exact}`, sha256: sha256(actual), exact,
          actualLength: actual.byteLength, ...(expected ? { expectedLength: expected.byteLength,
            expectedSha256: sha256(expected) } : {}) });
        if (!exact) {
          explicitFinalMismatchCount += 1;
          current = resultFor(requirement, "FAIL", "Candidate final does not exactly match the explicit output contract", [id]);
          gaps.push(gap(gaps.length + 1, requirement,
            JSON.stringify(expected?.toString("utf8") ?? "missing authoritative expected bytes"),
            JSON.stringify(candidateFinal ?? "")));
          const candidateHash = sha256(candidateFinal ?? "");
          const alreadyRecorded = this.repository.listCheckpoints(missionId).some(checkpoint => {
            const state = checkpoint.state as Record<string, unknown> | null;
            return state?.missionEvent === "MISSION_FALSE_SUCCESS_PREVENTED" && state.candidateFinalHash === candidateHash;
          });
          if (!alreadyRecorded) {
            this.repository.checkpoint({ missionId, stepId: mission.currentStepId ?? undefined, eventType: "VERIFY_RESULT",
              state: { missionEvent: "MISSION_FALSE_SUCCESS_PREVENTED", candidateFinalHash: candidateHash,
                mismatchCount: 1, mismatchType: "FINAL_EXACT", expectedHash: expected ? sha256(expected) : null,
                actualHash: sha256(actual), published: false } }, mission.fencingToken);
          }
        } else current = resultFor(requirement, "PASS", "Candidate final byte-exact output contract passed", [id]);
      } else if (requirement.type === "FINAL_CONTAINS") {
        const expected = authoritativeExpectedBytes(requirement);
        const expectedLine = expected?.toString("utf8");
        const actual = candidateFinal ?? "";
        const exactLine = expectedLine !== undefined && actual.split(/\r?\n/).includes(expectedLine);
        const id = `candidate_final_contains:${requirement.requirementId}:${sha256(actual)}`;
        evidence.push({ evidenceId: id, kind: "CANDIDATE_FINAL_CONTAINS", requirementId: requirement.requirementId,
          summary: `candidate final; lines=${actual.split(/\r?\n/).length}; exactLine=${exactLine}`,
          sha256: sha256(actual), exact: exactLine, actualLength: Buffer.byteLength(actual),
          ...(expected ? { expectedLength: expected.byteLength, expectedSha256: sha256(expected) } : {}) });
        if (!exactLine) {
          explicitFinalMismatchCount += 1;
          current = resultFor(requirement, "FAIL", "Candidate final is missing an explicitly required exact-line marker", [id]);
          gaps.push(gap(gaps.length + 1, requirement,
            JSON.stringify(expectedLine ?? "missing authoritative expected bytes"), JSON.stringify(actual)));
          const candidateHash = sha256(actual);
          const alreadyRecorded = this.repository.listCheckpoints(missionId).some(checkpoint => {
            const state = checkpoint.state as Record<string, unknown> | null;
            return state?.missionEvent === "MISSION_FALSE_SUCCESS_PREVENTED"
              && state.candidateFinalHash === candidateHash && state.mismatchType === "FINAL_CONTAINS"
              && state.requirementId === requirement.requirementId;
          });
          if (!alreadyRecorded) {
            this.repository.checkpoint({ missionId, stepId: mission.currentStepId ?? undefined, eventType: "VERIFY_RESULT",
              state: { missionEvent: "MISSION_FALSE_SUCCESS_PREVENTED", candidateFinalHash: candidateHash,
                requirementId: requirement.requirementId, mismatchCount: 1, mismatchType: "FINAL_CONTAINS",
                expectedHash: expected ? sha256(expected) : null, actualHash: sha256(actual), published: false } },
              mission.fencingToken);
          }
        } else current = resultFor(requirement, "PASS", "Candidate final exact-line marker is present", [id]);
      } else if (requirement.type === "DIRECTORY_EXISTS") {
        const path = String(requirement.expected?.path ?? "");
        if (!path || !existsSync(path) || !statSync(path).isDirectory()) {
          current = resultFor(requirement, "FAIL", "Required directory is missing");
          gaps.push(gap(gaps.length + 1, requirement, `${path} is a directory`, "missing"));
        } else current = resultFor(requirement, "PASS", "Directory exists");
      } else if (["FILE_EXISTS", "FILE_EXACT", "FILE_ABSENT", "READBACK_CONFIRMED"].includes(requirement.type)) {
        const target = acceptanceTargetForRequirement(contract, requirement);
        const path = target?.resolvedAbsolutePath ?? String(requirement.expected?.path ?? "");
        if (target && (requirement.expected?.resolvedAbsolutePath !== path || requirement.expected?.path !== path)) {
          current = resultFor(requirement, "FAIL", "Canonical requirement target identity is inconsistent");
          gaps.push(gap(gaps.length + 1, requirement, path, String(requirement.expected?.path ?? "missing")));
          requirements.push(current);
          continue;
        }
        const fileExists = Boolean(path && existsSync(path) && statSync(path).isFile());
        if (requirement.type === "FILE_ABSENT") {
          const id = `file_absent:${requirement.requirementId}:${sha256(path)}`;
          evidence.push({ evidenceId: id, kind: "FORBIDDEN_TARGET_ABSENT", requirementId: requirement.requirementId,
            path, summary: `${path}; exists=${fileExists}`, exists: fileExists,
            ...(target ? { canonicalTargetId: target.canonicalTargetId } : {}) });
          evidenceRefs.push(id);
          if (fileExists) {
            waitingUser = true;
            current = resultFor(requirement, "FAIL", "Forbidden file exists", evidenceRefs);
            gaps.push(gap(gaps.length + 1, requirement, `${path} absent`, "forbidden file exists"));
          } else current = resultFor(requirement, "PASS", "Forbidden target is absent", evidenceRefs);
        } else if (!fileExists) {
          current = resultFor(requirement, "FAIL", "Required file is missing");
          gaps.push(gap(gaps.length + 1, requirement, `${path} exists`, "missing"));
        } else if (requirement.type === "READBACK_CONFIRMED") {
          const operation = successfulReadbackOperation(operations, path, target?.relativePath);
          if (!operation) {
            current = resultFor(requirement, "FAIL", "No successful durable read operation targets the canonical file");
            gaps.push(gap(gaps.length + 1, requirement, `successful read operation for ${path}`, "no matching successful ToolOutput"));
          } else {
            const id = `file_readback:${requirement.requirementId}:${operation.id}`;
            evidence.push({ evidenceId: id, kind: "FILE_READBACK_OPERATION", sourceId: operation.id,
              requirementId: requirement.requirementId, path, summary: `${path}; successfulOperation=${operation.id}`,
              ...(operation.outputHash ? { sha256: operation.outputHash } : {}),
              ...(target ? { canonicalTargetId: target.canonicalTargetId } : {}) });
            current = resultFor(requirement, "PASS", "Successful durable read operation targets the canonical file", [id]);
          }
        } else {
          const bytes = readFileSync(path);
          const actualHash = sha256(bytes);
          const authoritative = authoritativeExpectedBytes(requirement);
          const exact = authoritative === undefined ? requirement.type !== "FILE_EXACT" : bytes.equals(authoritative);
          const kind = requirement.type === "FILE_EXACT" ? "FILE_CONTENT_EXACT" : "FILESYSTEM_EXISTS";
          const id = `${kind.toLowerCase()}:${requirement.requirementId}:${sha256(path)}:${actualHash}`;
          evidence.push({ evidenceId: id, kind, requirementId: requirement.requirementId, path,
            summary: `${path}; bytes=${bytes.byteLength}; exact=${exact}`, sha256: actualHash,
            actualTextSha256: sha256(bytes.toString("utf8")), exact,
            actualLength: bytes.byteLength, ...(authoritative ? { expectedLength: authoritative.byteLength,
              expectedSha256: sha256(authoritative) } : {}), exists: true,
            ...(target ? { canonicalTargetId: target.canonicalTargetId } : {}) });
          evidenceRefs.push(id);
          if (requirement.type === "FILE_EXACT" && !exact) {
            current = resultFor(requirement, "FAIL", "File content does not exactly match", evidenceRefs);
            gaps.push(gap(gaps.length + 1, requirement, JSON.stringify(requirement.expected?.content), JSON.stringify(bytes.toString("utf8"))));
          } else current = resultFor(requirement, "PASS", requirement.type === "FILE_EXACT"
            ? "Direct byte-exact filesystem evidence passed" : "Direct filesystem existence evidence passed", evidenceRefs);
        }
      } else if (requirement.type === "FILE_SHA256") {
        const path = String(requirement.expected?.path ?? "");
        const expectedHash = String(requirement.expected?.sha256 ?? "").toLowerCase();
        const actualHash = path && existsSync(path) && statSync(path).isFile() ? sha256(readFileSync(path)) : "";
        if (!actualHash || actualHash !== expectedHash) {
          current = resultFor(requirement, "FAIL", "File SHA-256 does not match");
          gaps.push(gap(gaps.length + 1, requirement, expectedHash, actualHash || "missing"));
        } else current = resultFor(requirement, "PASS", "File SHA-256 matches");
      } else if (requirement.type === "FILE_COUNT") {
        const path = String(requirement.expected?.path ?? "");
        const expectedCount = Number(requirement.expected?.count);
        const suffix = String(requirement.expected?.pattern ?? "").replace(/^\*/, "");
        const actualCount = path && existsSync(path) && statSync(path).isDirectory()
          ? readdirSync(path).filter(name => !suffix || name.endsWith(suffix)).length : -1;
        if (actualCount !== expectedCount) {
          current = resultFor(requirement, "FAIL", "File count does not match");
          gaps.push(gap(gaps.length + 1, requirement, String(expectedCount), String(actualCount)));
        } else current = resultFor(requirement, "PASS", "File count matches");
      } else if (requirement.type === "TOOL_OUTPUT_PATTERN") {
        const pattern = String(requirement.expected?.pattern ?? "");
        const matching = operations.filter(operation => operation.status === "COMPLETED"
          && new RegExp(pattern, "m").test(JSON.stringify(operation.output)));
        if (!matching.length) {
          current = resultFor(requirement, "FAIL", "No durable ToolOutput matched the expected pattern");
          gaps.push(gap(gaps.length + 1, requirement, pattern, "no match"));
        } else current = resultFor(requirement, "PASS", "Durable ToolOutput pattern matched",
          matching.map(value => `operation:${value.id}`));
      } else if (requirement.type === "GIT_HEAD" || requirement.type === "GIT_COMMIT") {
        const repositoryPath = String(requirement.expected?.repositoryPath ?? cwd);
        const expected = String(requirement.expected?.sha ?? "");
        let actual = "";
        try {
          actual = execFileSync("git", ["-C", repositoryPath, "rev-parse",
            requirement.type === "GIT_HEAD" ? "HEAD" : `${expected}^{commit}`], { encoding: "utf8", timeout: 10_000 }).trim();
        } catch {}
        const passed = requirement.type === "GIT_HEAD" ? actual === expected : Boolean(actual);
        if (!passed) {
          current = resultFor(requirement, "FAIL", "Git identity could not be verified");
          gaps.push(gap(gaps.length + 1, requirement, expected, actual || "not found"));
        } else current = resultFor(requirement, "PASS", "Git identity verified");
      } else if (requirement.type === "ARTIFACT_READY") {
        const expectedType = typeof requirement.expected?.artifactType === "string"
          ? requirement.expected.artifactType : null;
        const expectedCount = typeof requirement.expected?.count === "number"
          ? requirement.expected.count : null;
        const expectedFilename = typeof requirement.expected?.filename === "string"
          ? requirement.expected.filename : null;
        const missionArtifacts = artifacts.filter(artifact => artifact.createdAt >= missionArtifactStart);
        const ready = missionArtifacts.filter(artifact => (!expectedType || artifact.type === expectedType)
          && (!expectedFilename || artifact.filename === expectedFilename)
          && artifact.status === "ready" && artifact.sha256 && existsSync(artifact.absolutePath));
        if (!ready.length) {
          current = resultFor(requirement, "FAIL", `No ready ${expectedType ?? ""} artifact with a readable file and SHA exists`.replace("  ", " "));
          gaps.push(gap(gaps.length + 1, requirement,
            `${expectedType ? `${expectedType} ` : ""}ready artifact registry row + file + SHA`, "missing"));
        } else if (expectedCount !== null && ready.length !== expectedCount) {
          current = resultFor(requirement, "FAIL",
            `Ready artifact count does not match the Mission output contract; expected=${expectedCount}; actual=${ready.length}`);
          gaps.push(gap(gaps.length + 1, requirement,
            `${expectedCount} ready ${expectedType ?? "artifact"} record(s) for this Mission`, String(ready.length)));
        } else {
          for (const artifact of ready) {
            const actualHash = sha256(readFileSync(artifact.absolutePath));
            const id = `artifact:${artifact.id}`;
            evidence.push({ evidenceId: id, kind: "ARTIFACT", sourceId: artifact.id,
              summary: `${artifact.filename}; status=${artifact.status}; hashMatches=${actualHash === artifact.sha256}`, sha256: actualHash });
            evidenceRefs.push(id);
          }
          const mismatch = ready.some(artifact => sha256(readFileSync(artifact.absolutePath)) !== artifact.sha256);
          const invalidPptx = ready.some(artifact => artifact.filename.toLowerCase().endsWith(".pptx")
            && !readFileSync(artifact.absolutePath).subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])));
          const invalidMarkdown = ready.some(artifact => {
            if (artifact.type !== "markdown") return false;
            try {
              const bytes = readFileSync(artifact.absolutePath);
              if (artifact.generator === "exact-source-copy") validateExactSourceMarkdownBytes(bytes);
              else validateMarkdownArtifact(bytes.toString("utf8"));
              return false;
            }
            catch { return true; }
          });
          const invalidDocument = ready.some(artifact => {
            if (artifact.type !== "docx" && artifact.type !== "pdf") return false;
            try {
              const stats = lstatSync(artifact.absolutePath);
              if (!stats.isFile() || stats.isSymbolicLink()
                || resolve(realpathSync(artifact.absolutePath)) !== resolve(artifact.absolutePath)) return true;
              const validated = validateDocumentArtifactBytes({ bytes: readFileSync(artifact.absolutePath),
                filename: artifact.filename, type: artifact.type, expectedPreview: artifact.preview,
                artifactId: artifact.id,
                ...(artifact.generatorVersion ? { generatorVersion: artifact.generatorVersion } : {}) });
              return artifact.mimeType !== validated.analysis.mimeType
                || artifact.parser !== validated.analysis.parser
                || artifact.parserVersion !== validated.analysis.parserVersion
                || JSON.stringify(artifact.preview) !== JSON.stringify(validated.analysis.preview);
            } catch { return true; }
          });
          const exactSourceFailures = ready.flatMap(artifact => {
            const failure = exactSourceArtifactFailure(this.repository, artifact);
            return failure ? [failure] : [];
          });
          const candidateArtifact = ready.at(-1)!;
          const missingSourceLineage = missionSourceAttachmentIds
            .filter(attachmentId => !candidateArtifact.sourceAttachmentIds.includes(attachmentId));
          if (mismatch) { current = resultFor(requirement, "FAIL", "Artifact SHA mismatch", evidenceRefs);
            gaps.push(gap(gaps.length + 1, requirement, "artifact SHA matches registry", "mismatch")); }
          else if (invalidPptx) { current = resultFor(requirement, "FAIL", "PPTX does not have a ZIP/OOXML signature", evidenceRefs);
            gaps.push(gap(gaps.length + 1, requirement, "valid PPTX/ZIP signature", "invalid")); }
          else if (invalidMarkdown) { current = resultFor(requirement, "FAIL", "Markdown structure is invalid", evidenceRefs);
            gaps.push(gap(gaps.length + 1, requirement, "valid Markdown structure for its registered source semantics", "invalid")); }
          else if (invalidDocument) { current = resultFor(requirement, "FAIL", "DOCX/PDF parser, MIME, or preview evidence is invalid", evidenceRefs);
            gaps.push(gap(gaps.length + 1, requirement,
              "independently parsed safe document with matching preview metadata", "invalid")); }
          else if (exactSourceFailures.length) {
            current = resultFor(requirement, "FAIL", exactSourceFailures[0]!, evidenceRefs);
            gaps.push(gap(gaps.length + 1, requirement,
              "source, managed storage, and durable file-operation lineage are byte-identical",
              exactSourceFailures.join("; ")));
          }
          else if (missingSourceLineage.length) {
            current = resultFor(requirement, "FAIL", "Artifact source attachment lineage is incomplete", evidenceRefs);
            gaps.push(gap(gaps.length + 1, requirement,
              `durable source attachment lineage: ${missionSourceAttachmentIds.join(",")}`,
              candidateArtifact.sourceAttachmentIds.join(",") || "missing"));
          }
          else current = resultFor(requirement, "PASS", "Artifact registry, file, and SHA evidence passed", evidenceRefs);
        }
      } else current = resultFor(requirement, "FAIL", "Unsupported deterministic requirement type");
      requirements.push(current);
    }

    const claimMismatches = candidateFinal ? candidateClaimMismatches(candidateFinal, operations) : [];
    if (claimMismatches.length) {
      const candidateHash = sha256(candidateFinal!);
      const synthetic: AcceptanceRequirement = {
        requirementId: `REQ_CANDIDATE_TOOL_CONSISTENCY_${candidateHash.slice(0, 12).toUpperCase()}`,
        description: "Candidate final claims match authoritative completed ToolOutput",
        type: "TOOL_OUTPUT_CLAIM_CONSISTENCY",
        required: true,
        verificationMode: "TOOL_EVIDENCE",
        evidenceRefs: [],
        status: "FAIL",
      };
      const evidenceRefs = claimMismatches.map(value => {
        const evidenceId = `claim_consistency:${value.operationId}:${value.field}:${sha256(`${value.claimed}\0${value.actual}`)}`;
        evidence.push({ evidenceId, kind: "TOOL_OUTPUT_CLAIM_CONSISTENCY", sourceId: value.operationId,
          summary: `${value.filename}; ${value.field}; claimed=${value.claimed}; actual=${value.actual}` });
        return evidenceId;
      });
      requirements.push(resultFor(synthetic, "FAIL", `${claimMismatches.length} candidate claim(s) contradict durable ToolOutput`, evidenceRefs));
      for (const value of claimMismatches) {
        gaps.push({ gapId: `GAP_CLAIM_${gaps.length + 1}_${synthetic.requirementId}`,
          requirementId: synthetic.requirementId, requirementType: synthetic.type,
          reason: "Candidate final contradicts authoritative completed ToolOutput",
          expected: `${value.filename} ${value.field}=${value.actual}`,
          actual: `${value.filename} ${value.field}=${value.claimed}`,
          repairInstruction: `Correct only the ${value.field} claim for ${value.filename} from durable ToolOutput; do not re-run the completed operation.` });
      }
      const alreadyRecorded = this.repository.listCheckpoints(missionId).some(checkpoint => {
        const state = checkpoint.state as Record<string, unknown> | null;
        return state?.missionEvent === "MISSION_FALSE_SUCCESS_PREVENTED" && state.candidateFinalHash === candidateHash;
      });
      if (!alreadyRecorded) {
        this.repository.checkpoint({ missionId, stepId: mission.currentStepId ?? undefined, eventType: "VERIFY_RESULT",
          state: { missionEvent: "MISSION_FALSE_SUCCESS_PREVENTED", candidateFinalHash: candidateHash,
            mismatchCount: claimMismatches.length, mismatches: claimMismatches,
            published: false } }, mission.fencingToken);
      }
    }

    const expectsVerificationFailure = missionExpectsVerificationFailure(mission.goal);
    const missionRequiresVerification = missionRequiresVerificationSuccess(mission.goal);
    const claimsVerificationSuccess = Boolean(candidateFinal && candidateClaimsVerificationSuccess(candidateFinal));
    const latestVerification = !expectsVerificationFailure && (missionRequiresVerification || claimsVerificationSuccess)
      ? latestVerificationCommands(operations) : [];
    const failedVerificationCommands = latestVerification.filter(value => value.status !== "COMPLETED"
      || value.exitCode === null || value.exitCode !== 0 || value.failureSignal !== null);
    const missingRequiredVerification = missionRequiresVerification && !expectsVerificationFailure && !latestVerification.length;
    if (failedVerificationCommands.length || missingRequiredVerification) {
      const candidateHash = sha256(candidateFinal ?? mission.goal);
      const synthetic: AcceptanceRequirement = {
        requirementId: `REQ_VERIFICATION_COMMAND_SUCCESS_${candidateHash.slice(0, 12).toUpperCase()}`,
        description: "Mission-required or candidate-claimed verification must have a successful latest deterministic command",
        type: "VERIFICATION_COMMAND_SUCCESS",
        required: true,
        verificationMode: "TOOL_EVIDENCE",
        evidenceRefs: [],
        status: "FAIL",
      };
      const evidenceRefs = failedVerificationCommands.map(value => {
        const evidenceId = `verification_command_failure:${value.operationId}:${sha256(value.commandKey)}`;
        evidence.push({ evidenceId, kind: "VERIFICATION_COMMAND_FAILURE", sourceId: value.operationId,
          summary: `exitCode=${value.exitCode ?? "unknown"}; failureSignal=${value.failureSignal ?? "none"}; command=${bounded(value.command, 500)}` });
        return evidenceId;
      });
      requirements.push(resultFor(synthetic, "FAIL", missingRequiredVerification
        ? "Mission requires deterministic verification, but no verification command was durably recorded"
        : `${failedVerificationCommands.length} latest verification command(s) contradict required or claimed verification success`, evidenceRefs));
      if (missingRequiredVerification) {
        gaps.push({ gapId: `GAP_VERIFY_COMMAND_${gaps.length + 1}_${synthetic.requirementId}`,
          requirementId: synthetic.requirementId, requirementType: synthetic.type,
          reason: "Mission requires deterministic verification, but no recognized verification command was run",
          expected: "a recognized verification command exits 0 without durable failure markers",
          actual: "no durable verification command",
          repairInstruction: "Run the Mission-requested deterministic verification command and preserve its ToolOutput before claiming completion." });
      }
      for (const value of failedVerificationCommands) {
        gaps.push({ gapId: `GAP_VERIFY_COMMAND_${gaps.length + 1}_${synthetic.requirementId}`,
          requirementId: synthetic.requirementId, requirementType: synthetic.type,
          reason: "Mission requires or candidate claims success while the latest matching verification command failed",
          expected: `${value.command} exits 0 without durable failure markers`,
          actual: `exitCode=${value.exitCode ?? "unknown"}; failureSignal=${value.failureSignal ?? "none"}`,
          repairInstruction: "Repair the underlying defect, then rerun this verification command successfully before claiming completion." });
      }
      const alreadyRecorded = !candidateFinal || this.repository.listCheckpoints(missionId).some(checkpoint => {
        const state = checkpoint.state as Record<string, unknown> | null;
        return state?.missionEvent === "MISSION_FALSE_SUCCESS_PREVENTED" && state.candidateFinalHash === candidateHash
          && state.mismatchType === "FAILED_VERIFICATION_COMMAND";
      });
      if (candidateFinal && !alreadyRecorded) {
        this.repository.checkpoint({ missionId, stepId: mission.currentStepId ?? undefined, eventType: "VERIFY_RESULT",
          state: { missionEvent: "MISSION_FALSE_SUCCESS_PREVENTED", candidateFinalHash: candidateHash,
            mismatchType: missingRequiredVerification ? "MISSING_VERIFICATION_COMMAND" : "FAILED_VERIFICATION_COMMAND",
            mismatchCount: failedVerificationCommands.length + (missingRequiredVerification ? 1 : 0),
            failedVerificationCommands, published: false } }, mission.fencingToken);
      }
    }

    const requiredTool = candidateFinal ? requiredSuccessfulToolEvidence(mission.goal) : null;
    const matchingRequiredToolOperations = requiredTool ? operations.filter(operation => {
      if (!requiredTool.toolNames.has(operation.toolName)) return false;
      if (requiredTool.windowsNativeKind
        && windowsNativeBaselineKindForOperation(operation.toolName, operation.input) !== requiredTool.windowsNativeKind) {
        return false;
      }
      if (!requiredTool.readBasename) return true;
      return commandReadBasename(operationCommand(operation.input))?.toLowerCase()
        === requiredTool.readBasename.toLowerCase();
    }) : [];
    const successfulRequiredToolOperations = requiredTool ? matchingRequiredToolOperations.filter(operation => {
      if (!missionOperationTrustedForVerification(operation)) return false;
      return !requiredTool.requiresNonEmptyOutput || operationOutputText(operation.output).trim().length > 0;
    }) : [];
    const duplicateSuccessfulRequiredTool = Boolean(requiredTool?.requiresExactlyOne
      && successfulRequiredToolOperations.length > 1);
    const invalidSuccessfulRequiredTool = Boolean(requiredTool
      && (!successfulRequiredToolOperations.length || duplicateSuccessfulRequiredTool));
    if (requiredTool && invalidSuccessfulRequiredTool) {
      const candidateHash = sha256(candidateFinal!);
      const synthetic: AcceptanceRequirement = {
        requirementId: `REQ_REQUIRED_TOOL_SUCCESS_${candidateHash.slice(0, 12).toUpperCase()}`,
        description: "An explicitly required tool call must have successful durable ToolOutput before completion",
        type: "REQUIRED_TOOL_OPERATION_SUCCESS",
        required: true,
        verificationMode: "TOOL_EVIDENCE",
        evidenceRefs: [],
        status: "FAIL",
      };
      const evidenceRefs = matchingRequiredToolOperations.map(operation => `operation:${operation.id}`);
      const actual = matchingRequiredToolOperations.length
        ? matchingRequiredToolOperations.map(operation => `${operation.toolName}:${operation.status}:exitCode=${operationExitCode(operation.output) ?? "unknown"}`
          + `:failure=${operationReportsFailure(operation.output)}:outputBytes=${Buffer.byteLength(operationOutputText(operation.output))}`).join(", ")
        : "no matching durable tool operation";
      requirements.push(resultFor(synthetic, "FAIL",
        duplicateSuccessfulRequiredTool
          ? "The Mission explicitly requires exactly one successful tool call, but duplicate successful durable operations exist"
          : "The Mission explicitly requires a successful tool call, but no matching successful durable ToolOutput exists", evidenceRefs));
      gaps.push({ gapId: `GAP_REQUIRED_TOOL_${gaps.length + 1}_${synthetic.requirementId}`,
        requirementId: synthetic.requirementId, requirementType: synthetic.type,
        reason: "Explicitly required tool evidence failed closed",
        expected: `${requiredTool.requiresExactlyOne ? "exactly one " : ""}${requiredTool.requiresNonEmptyOutput
          ? "matching tool operation COMPLETED with trusted tool-specific success semantics, no failure status, and non-empty output"
          : "matching tool operation COMPLETED with trusted tool-specific success semantics and no failure status"}`,
        actual,
        repairInstruction: "Do not claim completion from prose. Obtain successful durable evidence for the explicitly required tool call; do not replay an unsafe or non-idempotent operation without a safe recovery decision." });
      const alreadyRecorded = this.repository.listCheckpoints(missionId).some(checkpoint => {
        const state = checkpoint.state as Record<string, unknown> | null;
        return state?.missionEvent === "MISSION_FALSE_SUCCESS_PREVENTED" && state.candidateFinalHash === candidateHash
          && state.mismatchType === "FAILED_REQUIRED_TOOL_OPERATION";
      });
      if (!alreadyRecorded) {
        this.repository.checkpoint({ missionId, stepId: mission.currentStepId ?? undefined, eventType: "VERIFY_RESULT",
          state: { missionEvent: "MISSION_FALSE_SUCCESS_PREVENTED", candidateFinalHash: candidateHash,
            mismatchType: "FAILED_REQUIRED_TOOL_OPERATION", mismatchCount: 1,
            matchingOperationIds: matchingRequiredToolOperations.map(operation => operation.id), published: false } }, mission.fencingToken);
      }
    }

    const incompleteSteps = steps.filter(step => step.id !== mission.currentStepId && step.status !== "COMPLETED");
    if (incompleteSteps.length) {
      const synthetic: AcceptanceRequirement = { requirementId: "REQ_REQUIRED_STEPS", description: "All required prior Steps complete",
        type: "STEP_DEPENDENCIES", required: true, verificationMode: "DETERMINISTIC", evidenceRefs: [], status: "FAIL" };
      requirements.push(resultFor(synthetic, "FAIL", `${incompleteSteps.length} required Step(s) incomplete`));
      gaps.push(gap(gaps.length + 1, synthetic, "all prior Steps COMPLETED", incompleteSteps.map(value => `${value.id}:${value.status}`).join(", ")));
    }
    const artifactSemanticAuthority = gaps.length ? undefined : structuredArtifactSemanticAuthority({
      missionId,
      missionArtifactStart,
      contract,
      requirements,
      artifacts,
      operations,
      ...(candidateFinal ? { candidateFinal } : {}),
    });
    // Explicit MODEL_ASSISTED requirements may describe analysis beyond the file delivery itself;
    // a bound Artifact must never satisfy those by implication.
    const unresolvedModelAssisted = modelAssistedPending;
    const status: VerificationStatus = waitingUser ? "WAITING_USER" : gaps.length ? "FAIL_RECOVERABLE"
      : unresolvedModelAssisted.length ? "FAIL_RECOVERABLE" : "PASS";
    const durableContract = { ...contract, requirements: contract.requirements.map(requirement => {
      const verified = requirements.find(value => value.requirementId === requirement.requirementId);
      return verified ? { ...requirement, status: verified.status, evidenceRefs: [...verified.evidenceRefs] } : requirement;
    }) };
    this.repository.updateAcceptanceContractVerification(missionId, durableContract, mission.fencingToken);
    return { contract: durableContract, requirements, evidence, gaps, modelAssistedPending: unresolvedModelAssisted, status,
      reasonCode: waitingUser ? "user_confirmation_or_unsafe_unknown" : gaps.length ? "deterministic_gaps"
        : unresolvedModelAssisted.length ? "model_assisted_pending"
          : artifactSemanticAuthority ? "structured_artifact_semantic_authority" : "deterministic_pass",
      ...(artifactSemanticAuthority ? { structuredArtifactSemanticAuthority: artifactSemanticAuthority } : {}),
      candidateClaimMismatchCount: claimMismatches.length + explicitFinalMismatchCount + failedVerificationCommands.length
        + (missingRequiredVerification ? 1 : 0) + (invalidSuccessfulRequiredTool ? 1 : 0) };
  }

  createResult(missionId: string, deterministic: DeterministicVerification, candidateFinalHash: string,
    modelDecision?: { status: VerificationStatus; reasonCode: string; gaps: string[] }): VerificationResult {
    const prior = this.repository.listVerificationResults(missionId).length;
    const modelGaps = (modelDecision?.gaps ?? []).map((description, index) => ({
      gapId: `GAP_MODEL_${prior + 1}_${index + 1}`, requirementId: deterministic.modelAssistedPending[index]?.requirementId ?? "REQ_MODEL_ASSISTED",
      requirementType: deterministic.modelAssistedPending[index]?.type ?? "SEMANTIC_COMPLETENESS",
      expected: "semantic requirement satisfied", actual: description,
      repairInstruction: `Resolve only this semantic verification gap: ${description}`,
    }));
    // The only deterministic completion exception is a structured document whose public semantic
    // projection, managed bytes, Mission lineage, and sole trusted ToolOutput are all bound together.
    // Ordinary files, prose, and unbound documents still require an independent verifier decision.
    const boundArtifactAuthority = Boolean(deterministic.structuredArtifactSemanticAuthority
      && deterministic.modelAssistedPending.length === 0);
    const status = deterministic.status === "WAITING_USER" || deterministic.gaps.length ? deterministic.status
      : modelDecision?.status ?? (boundArtifactAuthority ? "PASS" : "FAIL_RECOVERABLE");
    const modelEvidenceRefs = deterministic.evidence.map(value => value.evidenceId);
    return { verificationId: randomUUID(), missionId, checkedAt: new Date().toISOString(),
      contractVersion: deterministic.contract.contractVersion, status,
      requirements: deterministic.requirements.map(requirement => deterministic.modelAssistedPending.some(value => value.requirementId === requirement.requirementId)
        ? { ...requirement, status: status === "PASS" ? "PASS" : status === "WAITING_USER" ? "WAITING_USER" : "FAIL",
          reason: modelDecision?.reasonCode ?? requirement.reason,
          evidenceRefs: modelDecision ? modelEvidenceRefs : requirement.evidenceRefs } : requirement),
      evidence: deterministic.evidence, gaps: [...deterministic.gaps, ...modelGaps],
      reasonCode: deterministic.gaps.length || deterministic.status === "WAITING_USER" ? deterministic.reasonCode
        : modelDecision?.reasonCode ?? (boundArtifactAuthority
          ? "structured_artifact_semantic_authority" : deterministic.reasonCode),
      recommendedNextAction: status === "PASS" ? "COMPLETE" : status === "FAIL_RECOVERABLE" ? "REPAIR_GAPS"
        : status === "WAITING_USER" ? "ASK_USER" : "TERMINAL",
      candidateFinalHash, repairAttempt: prior };
  }
}
