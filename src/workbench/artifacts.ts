import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, readdirSync, renameSync, statSync, unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createRequire } from "node:module";
import { parseArtifactResult } from "../artifacts/cli";
import { structuredDocumentSemanticSourceSha256, validateDocumentArtifactBytes } from "../artifacts/document-verifier";
import { assertArtifactPath, generatePptx, PPTX_MIME, validatePptx } from "../artifacts/pptx";
import {
  generateStructuredDocumentBytes,
  isStructuredDocumentArtifactType,
  parseStructuredDocument,
  structuredDocumentDecorationsFromRequest,
  structuredDocumentFilename,
  resolvedPdfFontAsset,
} from "../artifacts/semantic-office-document";
import { parsePresentationMarkdown, presentationFilename } from "../artifacts/semantic-presentation";
import {
  architectureDocumentFilename,
  MARKDOWN_MIME,
  validateExactSourceMarkdownBytes,
  validateMarkdownArtifact,
} from "../artifacts/semantic-document";
import type { ArtifactGenerationRequest, ArtifactGenerationResult, ArtifactType } from "../artifacts/types";
import { DOCX_MIME, PDF_MIME, SAFE_DOCUMENT_PARSER_VERSION } from "../documents/safe-document";
import type { ArtifactRecord, PublicArtifactRecord } from "./types";
import { WorkbenchDatabase } from "./database";
import type { MissionAcceptanceContract } from "./mission/acceptance";
import type { MissionOperationRecord, MissionRecord } from "./mission/types";
import { missionOperationTrustedForVerification } from "./mission/tool-evidence";

const ARTIFACT_ACTION = /(?:生成|创建|编写|撰写|制作|输出|交付|做成|导出(?:为|成)?|转换为|需要|想要|请(?:帮我)?|write|create|generate|produce|deliver|make|build|export|convert|need|want|please|require(?:s|d)?|must)/giu;
// Destination/result verbs share one classifier for dispatch AND acceptance.
// A spelling variant must not silently drop the managed-file delivery contract.
const DOCUMENT_OUTPUT_ACTION = /(?:生成|创建|编写|撰写|写(?:在|入|成|到|进)|(?:整理|汇总|保存|存)(?:为|成)|制作|输出|交付|做成|导出(?:为|成)?|转换为|write|create|generate|produce|deliver|make|build|export|convert|save\s+as|require(?:s|d)?|must)/giu;
const PRESENTATION_TARGET = /(?:(?<!\.)\bpptx?\b|power\s*point|幻灯片|演示文稿)/giu;
const ARCHITECTURE_DOCUMENT_TARGET = /(?:(?:markdown\s*)?(?:架构文档|架构设计文档|技术架构文档)|(?:markdown\s+)?(?:architecture|system\s+design)\s+(?:document|doc)|\bmarkdown\b)/giu;
const DOCX_TARGET = /(?:(?<!\.)\bdocx\b|\bword\s+(?:document|file)\b|word\s*文档)/giu;
const PDF_TARGET = /(?:(?<!\.)\bpdf\b|pdf\s*文档)/giu;
const NEGATED_OUTPUT_CONTEXT = /(?:不要|不需要|无需|无须|禁止|别|并非|不是|\bnot\b|\bdo\s+not\b|\bdon['’]t\b|\bwithout\b|\binstead\s+of\b|\bforbid(?:s|den|ding)?\b|\bprohibit(?:s|ed|ing)?\b|\bexclude(?:s|d|ing)?\b)/iu;
const NON_CURRENT_CONTEXT = /(?:历史(?:失败)?示例|失败示例|反例|旧证据|旧日志|提到|写着|previous\s+evidence|prior\s+evidence|old\s+log|historical(?:\s+failure)?\s+evidence|failure\s+evidence|counterexample|example|history|historical|mentioned|quoted)/iu;
const CURRENT_SCOPE_CONTEXT = /(?:本次|现在|当前|这次|\bthis\s+time\b|\bright\s+now\b|\bnow\b|\bcurrent\s+request\b|\bcurrent\s+output\b)/iu;
const EXACT_MARKDOWN_DIRECTIVE = /(?:逐字节(?:等于|一致)|逐字(?:等于|返回)|字节(?:完全|精确)?一致|(?:文件)?字节(?:必须)?(?:与|和)\s*(?:下列|下面|以下|上述|上面的)?\s*(?:完整\s*)?markdown(?:\s*内容)?\s*(?:完全|精确)?(?:相同|一致|等于)|byte[- ]?for[- ]?byte|byte[- ]?exact|exact(?:ly)?\s+(?:equal|match|return))/iu;
const CURRENT_FILE_TOOL_CONTRACT = /(?:恰好|只能|仅能|必须|务必|exactly|must|shall)[^。；\r\n]{0,100}(?:file_change|apply_patch)/iu;
const CURRENT_TOOL_PROHIBITION = /(?:禁止|不得|不要|无需|无须|without|do\s+not|must\s+not)[^。；\r\n]{0,80}(?:调用|使用|call|use)?[^。；\r\n]{0,30}(?:任何)?(?:工具|tool)/iu;

// A revision is an output request too. Unlike creation, its verb may follow
// the format ("把这份 PDF 修改..."). Questions and source descriptions are not edits.
function hasDocumentRevisionIntent(prompt: string, target: RegExp): boolean {
  if (/(?:只(?:需|要)?[^。\n]{0,18}(?:文字|建议|方案)|(?:不(?:要|需要)?|无需)生成(?:文件|文档)|仅(?:返回|提供)(?:文字|建议)|text\s+only)/iu.test(prompt)) return false;
  if (/[?？]|(?:吗|么)[。！!\s]*$/u.test(prompt)) return false;
  return artifactIntentClauses(prompt).some(clause => {
    if (NEGATED_OUTPUT_CONTEXT.test(clause) || (NON_CURRENT_CONTEXT.test(clause) && !CURRENT_SCOPE_CONTEXT.test(clause))
      || /(?:如何|怎么|为什么|解释|总结|修改后的|修订后的|how\s+to|why\b|summari[sz]e)/iu.test(clause)) return false;
    return [...clause.matchAll(target)].some(match => {
      const before = clause.slice(0, match.index), after = clause.slice((match.index ?? 0) + match[0].length);
      const action = /(?:修改|修订|改写|重写|润色|重新排版|美化|优化|调整|重新设计|\bedit\b|\brevise\b|\brestyle\b|\breformat\b|\bredesign\b)/iu;
      // Desired visual changes may use a result predicate rather than "修改".
      // Require an action/comparative and exclude praise of an already finished file.
      const visual = !/(?:已经|已(?:经)?完成|原来|之前已经)/u.test(clause)
        && /(?:精美|漂亮|专业|商务|商业|版式|排版|风格|professional|business|polished)/iu.test(clause)
        && (/(?:做[得的]?|设计[得的]?|排版|换(?:个|一种)?)[^。]{0,32}(?:更|一点|一些|精美|漂亮|专业|商务|版式|风格)/u.test(after)
          || (/(?:把|将|让|给|请|\bmake\b)/iu.test(before)
            && /(?:更|一点|一些|换|设计|排版|\bmore\b|\blook\b)/iu.test(after)));
      return action.test(before) || action.test(after) || visual;
    });
  });
}

export function documentRevisionType(prompt: string): "pdf" | "docx" | null {
  const pdf = hasDocumentRevisionIntent(prompt, PDF_TARGET), docx = hasDocumentRevisionIntent(prompt, DOCX_TARGET);
  return pdf === docx ? null : pdf ? "pdf" : "docx";
}

// Follow-up delivery requests are not new filesystem searches. Keep this narrow:
// questions, quoted examples, named existing files and negative requests do not qualify.
export function documentDeliveryType(prompt: string): "pdf" | "docx" | null {
  const text = prompt.trim().replace(/[。！!]+$/u, "");
  const match = /^(?:请\s*)?(?:(?:发给我|给我|提供|交付)\s*(?:一份|这个|这份|该)?\s*(pdf|docx|word)\s*(?:文件|文档)?\s*(?:下载|下载链接)?|把\s*(?:这个|这份|该)?\s*(pdf|docx|word)\s*(?:文件|文档)?\s*(?:发给我|给我|提供下载))$/iu.exec(text);
  if (!match) return null;
  return (match[1] ?? match[2])!.toLowerCase() === "pdf" ? "pdf" : "docx";
}

export function resolveDocumentFollowupGoal(prompt: string,
  history: Array<{ goal: string; documentOnly: boolean }>): string {
  const delivery = documentDeliveryType(prompt);
  const continuation = /^(?:请\s*)?继续(?:完成|处理|生成)?[。！!\s]*$/u.test(prompt.trim());
  if (!delivery && !continuation) return prompt;
  for (const previous of history) {
    if (/^(?:请\s*)?继续(?:完成|处理|生成)?[。！!\s]*$/u.test(previous.goal.trim())
      || documentDeliveryType(previous.goal)) continue;
    const type = resolveArtifactRequestType(previous.goal);
    // Never look past an unrelated goal or inherit commands/side effects from it.
    if (!previous.documentOnly || (type !== "pdf" && type !== "docx") || (delivery && delivery !== type)) return prompt;
    return `${previous.goal}\n\n用户本次文档续接请求：${prompt}`;
  }
  return prompt;
}

function artifactIntentClauses(prompt: string): string[] {
  return prompt
    .split(/[.\r\n。！？!?；;,，]+|(?:\bbut\b|\bhowever\b|但(?:是)?|而是|并(?:且)?)/iu)
    .map(clause => clause.trim())
    .filter(Boolean);
}

function hasExplicitArtifactIntent(prompt: string, target: RegExp, actionPattern = ARTIFACT_ACTION): boolean {
  return artifactIntentClauses(prompt).some(clause => {
    if (NON_CURRENT_CONTEXT.test(clause) && !CURRENT_SCOPE_CONTEXT.test(clause)) return false;
    return [...clause.matchAll(target)].some(match => {
      const targetIndex = match.index ?? 0;
      const prefix = clause.slice(Math.max(0, targetIndex - 64), targetIndex);
      const actions = [...prefix.matchAll(actionPattern)];
      const action = actions.at(-1);
      if (!action || action.index === undefined) return false;
      const actionContext = prefix.slice(Math.max(0, action.index - 16));
      return !NEGATED_OUTPUT_CONTEXT.test(actionContext);
    });
  });
}

/**
 * An exact source-file delivery can request a managed Markdown Artifact without using a leading
 * "generate a Markdown artifact" phrase. Keep this grammar deliberately narrow: one Markdown
 * output file must be created with an explicit byte-exact payload, and the request must separately
 * bind that source to both Artifact Ledger and downloaded bytes. Merely mentioning a Markdown file,
 * an old Artifact, or a download is not delivery intent.
 */
function hasExactSourceMarkdownArtifactIntent(prompt: string): boolean {
  const markdownFilenames = new Set([...prompt.matchAll(/(?:^|[\s“”"'`：:、])([\w\-.一-鿿]+\.(?:md|markdown))(?=[\s“”"'`，。,;；、]|$)/giu)]
    .map(match => match[1]!.toLowerCase()));
  if (markdownFilenames.size !== 1) return false;
  const sourceCreation = prompt.split(/[\r\n。！？!?；;]+/u).some(clause =>
    /(?:创建|写入|生成|保存|create|write|generate|save)/iu.test(clause)
    && /[\w\-.一-鿿]+\.(?:md|markdown)\b/iu.test(clause)
    && !NEGATED_OUTPUT_CONTEXT.test(clause)
    && !(NON_CURRENT_CONTEXT.test(clause) && !CURRENT_SCOPE_CONTEXT.test(clause)));
  const legacyExactSource = prompt.split(/[\r\n。！？!?；;]+/u).some(clause =>
    /(?:创建|写入|生成|保存|create|write|generate|save)/iu.test(clause)
    && /[\w\-.一-鿿]+\.(?:md|markdown)\b/iu.test(clause)
    && /(?:逐字节(?:等于|一致)|逐字(?:等于|一致)|byte[- ]?(?:for[- ]?byte|exact))/iu.test(clause)
    && /markdown/iu.test(clause)
    && !NEGATED_OUTPUT_CONTEXT.test(clause)
    && !(NON_CURRENT_CONTEXT.test(clause) && !CURRENT_SCOPE_CONTEXT.test(clause)));
  const exactSource = legacyExactSource || (sourceCreation && CURRENT_FILE_TOOL_CONTRACT.test(prompt)
    && exactByteMarkdownPayload(prompt) !== null);
  const ledgerDownloadParity = prompt.split(/[\r\n。！？!?；;]+/u).some(clause =>
    /(?:源文件|source\s+file)/iu.test(clause)
    && /(?:artifact\s+ledger|托管(?:副本|拷贝|文件|存储)|受管(?:副本|拷贝|文件|存储)|managed\s+(?:copy|file|storage))/iu.test(clause)
    && /(?:下载|download)/iu.test(clause)
    && /(?:字节|bytes?)/iu.test(clause)
    && /(?:完全一致|一致|相同|等于|match|equal|identical)/iu.test(clause)
    && !NEGATED_OUTPUT_CONTEXT.test(clause)
    && !(NON_CURRENT_CONTEXT.test(clause) && !CURRENT_SCOPE_CONTEXT.test(clause)));
  return exactSource && ledgerDownloadParity;
}

export function resolveArtifactRequestType(prompt: string): ArtifactType | null {
  const presentation = hasExplicitArtifactIntent(prompt, PRESENTATION_TARGET);
  const architectureDocument = hasExplicitArtifactIntent(prompt, ARCHITECTURE_DOCUMENT_TARGET)
    || hasExactSourceMarkdownArtifactIntent(prompt);
  const docx = hasExplicitArtifactIntent(prompt, DOCX_TARGET, DOCUMENT_OUTPUT_ACTION) || documentDeliveryType(prompt) === "docx" || hasDocumentRevisionIntent(prompt, DOCX_TARGET);
  const pdf = hasExplicitArtifactIntent(prompt, PDF_TARGET, DOCUMENT_OUTPUT_ACTION) || documentDeliveryType(prompt) === "pdf" || hasDocumentRevisionIntent(prompt, PDF_TARGET);
  const requested = [presentation ? "pptx" : null, architectureDocument ? "markdown" : null,
    docx ? "docx" : null, pdf ? "pdf" : null].filter((value): value is ArtifactType => value !== null);
  return requested.length === 1 ? requested[0]! : null;
}

export function resolveArtifactRequestConflict(prompt: string): ArtifactType[] {
  const requested = [
    hasExplicitArtifactIntent(prompt, PRESENTATION_TARGET) ? "pptx" : null,
    hasExplicitArtifactIntent(prompt, ARCHITECTURE_DOCUMENT_TARGET)
      || hasExactSourceMarkdownArtifactIntent(prompt) ? "markdown" : null,
    hasExplicitArtifactIntent(prompt, DOCX_TARGET, DOCUMENT_OUTPUT_ACTION) || hasDocumentRevisionIntent(prompt, DOCX_TARGET) ? "docx" : null,
    hasExplicitArtifactIntent(prompt, PDF_TARGET, DOCUMENT_OUTPUT_ACTION) || hasDocumentRevisionIntent(prompt, PDF_TARGET) ? "pdf" : null,
  ].filter((value): value is ArtifactType => value !== null);
  return requested.length > 1 ? requested : [];
}

export function resolveUnsupportedDocumentArtifactType(prompt: string): "docx" | "pdf" | null {
  const docx = hasExplicitArtifactIntent(prompt, DOCX_TARGET, DOCUMENT_OUTPUT_ACTION);
  const pdf = hasExplicitArtifactIntent(prompt, PDF_TARGET, DOCUMENT_OUTPUT_ACTION);
  if (docx) return "docx";
  return pdf ? "pdf" : null;
}

export interface PreparedArtifact {
  artifactId: string;
  type: ArtifactType;
  requestPath: string;
  specPath: string;
  request: ArtifactGenerationRequest;
  nativePdfOutputPath?: string;
}

export interface ExtractedPresentationEnvelope {
  markdown: string;
  displayText: string;
}

export interface ArtifactStorageReconciliation {
  deferred?: true;
  removedFiles: number;
  invalidReadyArtifacts: number;
}

export interface ExactMarkdownSourceBinding {
  sourcePath: string;
  workspaceRoot: string;
  expectedFilename: string;
  expectedSizeBytes: number;
  expectedSha256: string;
  artifactMissionId?: string;
  sourceMissionId: string;
  sourceAttemptId: string;
  operationId: string;
}

export interface ExactMarkdownSourceCandidate {
  mission: MissionRecord;
  contract: MissionAcceptanceContract;
  operations: MissionOperationRecord[];
}

export function exactMarkdownPayload(goal: string): string | null {
  const directive = EXACT_MARKDOWN_DIRECTIVE.exec(goal);
  if (!directive || directive.index === undefined) return null;
  const after = goal.slice(directive.index + directive[0].length);
  const separator = /\r?\n\r?\n/.exec(after);
  if (!separator || separator.index === undefined) return null;
  const raw = after.slice(separator.index + separator[0].length);
  const payloadStart = raw.search(/^#\s+\S/mu);
  if (payloadStart < 0 || raw.slice(0, payloadStart).trim()) return null;
  const candidate = raw.slice(payloadStart);
  const lines: Array<{ start: number; contentEnd: number; lineEnd: number; text: string }> = [];
  let offset = 0;
  while (offset <= candidate.length) {
    let contentEnd = offset;
    while (contentEnd < candidate.length && candidate[contentEnd] !== "\r" && candidate[contentEnd] !== "\n") {
      contentEnd += 1;
    }
    let lineEnd = contentEnd;
    if (candidate[lineEnd] === "\r") lineEnd += 1;
    if (candidate[lineEnd] === "\n") lineEnd += 1;
    lines.push({ start: offset, contentEnd, lineEnd, text: candidate.slice(offset, contentEnd) });
    if (lineEnd >= candidate.length) break;
    offset = lineEnd;
  }
  const trailingControl = /^(?:禁止|不得|不要|不能|不允许|do\s+not|must\s+not)(?=[^\r\n]{0,500}(?:shell_command|exec_command|命令工具|网络访问|验证命令|修改其他文件|第二次文件变更))(?=[^\r\n]{0,800}(?:最终(?:回答|回复|答复)|final\s+(?:answer|response)))[^\r\n]{1,1000}$/iu;
  const controlIndex = lines.findIndex((line, index) => index > 0 && trailingControl.test(line.text.trim()));
  if (controlIndex < 0) return candidate;
  let lastContentIndex = controlIndex - 1;
  while (lastContentIndex >= 0 && !lines[lastContentIndex]!.text.trim()) lastContentIndex -= 1;
  if (lastContentIndex < 0 || lines[lastContentIndex]!.lineEnd === lines[lastContentIndex]!.contentEnd) return null;
  return candidate.slice(0, lines[lastContentIndex]!.lineEnd);
}

/** Exact bytes are acceptance-authoritative only when the user explicitly includes the terminal LF. */
export function exactByteMarkdownPayload(goal: string): string | null {
  if (!EXACT_MARKDOWN_DIRECTIVE.test(goal)
    || !/(?:包括|包含|保留|including|include).{0,40}(?:最后一个|末尾|final|terminal).{0,20}\bLF\b/iu.test(goal)) {
    return null;
  }
  return exactMarkdownPayload(goal);
}

function operationInputText(input: unknown): string {
  if (typeof input === "string") return input;
  if (!input || typeof input !== "object" || Array.isArray(input)) return "";
  const record = input as Record<string, unknown>;
  return typeof record.input === "string" ? record.input
    : typeof record.patch === "string" ? record.patch : JSON.stringify(input);
}

function lexicalChild(root: string, target: string): boolean {
  const child = relative(resolve(root), resolve(target));
  return child === "" || (!child.startsWith(`..${sep}`) && child !== ".." && !isAbsolute(child));
}

function pathIdentity(path: string): string {
  const value = resolve(path);
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function statIdentity(path: string): string {
  const value = statSync(path);
  return `${value.dev}:${value.ino}:${value.size}:${value.mtimeMs}:${value.ctimeMs}`;
}

function readExactMarkdownSource(binding: ExactMarkdownSourceBinding): { bytes: Buffer; statIdentity: string } {
  if (basename(binding.expectedFilename) !== binding.expectedFilename
    || !binding.expectedFilename.toLowerCase().endsWith(".md")
    || !/^[a-f0-9]{64}$/.test(binding.expectedSha256)) {
    throw new Error("Exact Markdown source binding metadata is invalid");
  }
  const workspaceRoot = realpathSync(resolve(binding.workspaceRoot));
  const sourcePath = resolve(binding.sourcePath);
  if (!lexicalChild(workspaceRoot, sourcePath) || basename(sourcePath) !== binding.expectedFilename) {
    throw new Error("Exact Markdown source is outside its workspace owner");
  }
  const sourceStats = lstatSync(sourcePath);
  if (!sourceStats.isFile() || sourceStats.isSymbolicLink()) {
    throw new Error("Exact Markdown source must be a regular non-symlink file");
  }
  const realSource = realpathSync(sourcePath);
  if (!lexicalChild(workspaceRoot, realSource) || pathIdentity(realSource) !== pathIdentity(sourcePath)) {
    throw new Error("Exact Markdown source resolved through an unsafe path");
  }
  const bytes = readFileSync(sourcePath);
  const hash = createHash("sha256").update(bytes).digest("hex");
  if (bytes.byteLength !== binding.expectedSizeBytes || hash !== binding.expectedSha256) {
    throw new Error("Exact Markdown source bytes changed before registration");
  }
  validateExactSourceMarkdownBytes(bytes);
  return { bytes, statIdentity: statIdentity(sourcePath) };
}

function sourceRequirementPath(contract: MissionAcceptanceContract): string | null {
  const paths = contract.requirements.flatMap(requirement => {
    if (requirement.type !== "FILE_EXISTS" || requirement.polarity === "NEGATIVE") return [];
    const path = requirement.expected?.resolvedAbsolutePath ?? requirement.expected?.path;
    return typeof path === "string" && path.toLowerCase().endsWith(".md") ? [resolve(path)] : [];
  });
  return new Set(paths.map(path => process.platform === "win32" ? path.toLowerCase() : path)).size === 1
    ? paths[0]! : null;
}

function observedFileChangePaths(operation: MissionOperationRecord): string[] {
  if (!operation.observedEffect || typeof operation.observedEffect !== "object"
    || Array.isArray(operation.observedEffect)) return [];
  const changes = (operation.observedEffect as Record<string, unknown>).changes;
  if (!Array.isArray(changes)) return [];
  return [...new Set(changes.flatMap(change => {
    if (!change || typeof change !== "object" || Array.isArray(change)) return [];
    const path = (change as Record<string, unknown>).path;
    return typeof path === "string" && isAbsolute(path) ? [pathIdentity(path)] : [];
  }))];
}

/** Selects a unique, already-executed exact source contract; it never guesses or dispatches a tool. */
export function resolveExactMarkdownSourceBinding(input: {
  currentMissionId: string;
  currentGoal: string;
  workspaceRoot: string;
  candidates: ExactMarkdownSourceCandidate[];
}): ExactMarkdownSourceBinding | null {
  const currentPayload = exactMarkdownPayload(input.currentGoal);
  if (!currentPayload) return null;
  const current = input.candidates.find(candidate => candidate.mission.id === input.currentMissionId);
  const currentFileOperations = current?.operations.filter(operation =>
    ["apply_patch", "file_change"].includes(operation.toolName.toLowerCase())) ?? [];
  const prospectiveCurrent = CURRENT_FILE_TOOL_CONTRACT.test(input.currentGoal);
  const historicalFinalOnly = !prospectiveCurrent && CURRENT_TOOL_PROHIBITION.test(input.currentGoal)
    && currentFileOperations.length === 0;
  if (!prospectiveCurrent && !historicalFinalOnly) return null;

  const matches: ExactMarkdownSourceBinding[] = [];
  for (const candidate of input.candidates) {
    if (candidate.mission.id !== input.currentMissionId && !historicalFinalOnly) continue;
    if (candidate.mission.id !== input.currentMissionId
      && Date.parse(candidate.mission.createdAt) > Date.parse(current?.mission.createdAt ?? "")) continue;
    if (!CURRENT_FILE_TOOL_CONTRACT.test(candidate.mission.goal)) continue;
    const candidatePayload = exactMarkdownPayload(candidate.mission.goal);
    if (candidatePayload !== currentPayload) continue;
    const sourcePath = sourceRequirementPath(candidate.contract);
    if (!sourcePath || !lexicalChild(input.workspaceRoot, sourcePath)) continue;
    const fileOperations = candidate.operations.filter(operation =>
      ["apply_patch", "file_change"].includes(operation.toolName.toLowerCase()));
    if (fileOperations.length !== 1) continue;
    const operation = fileOperations[0]!;
    const observedPaths = observedFileChangePaths(operation);
    if (!missionOperationTrustedForVerification(operation)
      || !operationInputText(operation.input).includes(basename(sourcePath))
      || observedPaths.length !== 1 || observedPaths[0] !== pathIdentity(sourcePath)) continue;
    let bytes: Buffer;
    try { bytes = readFileSync(sourcePath); } catch { continue; }
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { continue; }
    // apply_patch represents text files as complete lines and therefore materializes one terminal
    // line ending even when the prompt's enclosing transport trimmed it. No other normalization is accepted.
    if (text !== candidatePayload && text !== `${candidatePayload}\n` && text !== `${candidatePayload}\r\n`) continue;
    matches.push({
      sourcePath,
      workspaceRoot: input.workspaceRoot,
      expectedFilename: basename(sourcePath),
      expectedSizeBytes: bytes.byteLength,
      expectedSha256: createHash("sha256").update(bytes).digest("hex"),
      artifactMissionId: input.currentMissionId,
      sourceMissionId: candidate.mission.id,
      sourceAttemptId: operation.attemptId,
      operationId: operation.id,
    });
  }
  return matches.length === 1 ? matches[0]! : null;
}

export function exactMarkdownSourceBindingRequired(input: {
  currentMissionId: string;
  currentGoal: string;
  candidates: ExactMarkdownSourceCandidate[];
}): boolean {
  const currentPayload = exactMarkdownPayload(input.currentGoal);
  if (!currentPayload) return false;
  if (CURRENT_FILE_TOOL_CONTRACT.test(input.currentGoal)) return true;
  if (!CURRENT_TOOL_PROHIBITION.test(input.currentGoal)) return false;
  return input.candidates.some(candidate => candidate.mission.id !== input.currentMissionId
    && CURRENT_FILE_TOOL_CONTRACT.test(candidate.mission.goal)
    && exactMarkdownPayload(candidate.mission.goal) === currentPayload
    && sourceRequirementPath(candidate.contract) !== null);
}

type ArtifactSubscriber = (artifact: PublicArtifactRecord) => void;

export function extractPresentationEnvelope(text: string, nonce: string): ExtractedPresentationEnvelope {
  const begin = `[[[ZHILUOPAN_PPTX_SPEC_BEGIN:${nonce}]]]`;
  const end = `[[[ZHILUOPAN_PPTX_SPEC_END:${nonce}]]]`;
  const protocolMarkers = text.match(/\[\[\[ZHILUOPAN_PPTX_SPEC_(?:BEGIN|END):/g) ?? [];
  if (protocolMarkers.length === 0) {
    const markdown = text.trim();
    if (!markdown) throw new Error("Assistant returned an empty PPTX semantic response");
    return { markdown, displayText: "" };
  }
  const beginIndex = text.indexOf(begin);
  const endIndex = text.indexOf(end);
  if (protocolMarkers.length !== 2 || beginIndex < 0 || endIndex < 0
    || text.indexOf(begin, beginIndex + begin.length) >= 0
    || text.indexOf(end, endIndex + end.length) >= 0
    || endIndex <= beginIndex + begin.length) {
    throw new Error("Assistant returned an invalid PPTX semantic envelope");
  }
  const markdown = text.slice(beginIndex + begin.length, endIndex).trim();
  if (!markdown) throw new Error("Assistant returned an empty PPTX semantic envelope");
  const displayText = `${text.slice(0, beginIndex)}${text.slice(endIndex + end.length)}`.trim();
  return { markdown, displayText };
}

export class ArtifactService {
  readonly root: string;
  readonly requestRoot: string;
  readonly startupReconciliation: ArtifactStorageReconciliation;
  private readonly subscribers = new Map<string, Set<ArtifactSubscriber>>();

  constructor(
    readonly database: WorkbenchDatabase,
    root: string,
    readonly backend: "auto" | "powerpoint-com" | "pptxgenjs" = "auto",
  ) {
    this.root = resolve(root);
    this.requestRoot = join(this.root, ".requests");
    if (database.recoveryDependency) {
      this.startupReconciliation = { deferred: true, removedFiles: 0, invalidReadyArtifacts: 0 };
      return;
    }
    mkdirSync(this.requestRoot, { recursive: true });
    this.startupReconciliation = this.reconcileStorage();
  }

  reconcileStorage(): ArtifactStorageReconciliation {
    if (this.database.recoveryDependency) throw new Error("Artifact reconciliation is deferred during recovery dependency startup");
    const records = this.database.listAllArtifacts();
    const readyPaths = new Set<string>();
    const activeTurnIds = new Set(records
      .filter(record => record.status === "generating" || record.status === "verifying")
      .map(record => record.turnId));
    let removedFiles = 0;
    let invalidReadyArtifacts = 0;

    for (const record of records) {
      let absolutePath: string;
      try {
        this.assertRegisteredPath(record);
        absolutePath = resolve(record.absolutePath);
      } catch {
        if (record.status === "ready") {
          invalidReadyArtifacts += 1;
          this.database.updateArtifact(record.id, {
            status: "failed",
            verificationStatus: "failed",
            error: "Artifact registry path is invalid after restart.",
          }, ["ready"]);
        }
        continue;
      }
      if (record.status !== "ready") continue;
      try {
        const stats = lstatSync(absolutePath);
        if (!stats.isSymbolicLink() && stats.isFile()) {
          if (record.generator === "exact-source-copy" || isStructuredDocumentArtifactType(record.type)) {
            try { this.fileBytes(record); }
            catch { invalidReadyArtifacts += 1; continue; }
          }
          readyPaths.add(absolutePath);
          continue;
        }
      } catch {}
      invalidReadyArtifacts += 1;
      this.database.updateArtifact(record.id, {
        status: "failed",
        verificationStatus: "failed",
        error: "Artifact bytes are missing or unsafe after restart.",
      }, ["ready"]);
    }

    const removeUnexpected = (directory: string, requests = false): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = resolve(directory, entry.name);
        if (entry.isDirectory() && !entry.isSymbolicLink()) {
          removeUnexpected(path, requests);
          continue;
        }
        const keepRequest = requests && [...activeTurnIds].some(turnId =>
          entry.name === `${turnId}.json` || entry.name.startsWith(`${turnId}.`));
        if ((!requests && readyPaths.has(path)) || keepRequest) continue;
        try {
          unlinkSync(path);
          removedFiles += 1;
        } catch {}
      }
    };

    removeUnexpected(this.requestRoot, true);
    for (const entry of readdirSync(this.root, { withFileTypes: true })) {
      if (entry.name === ".requests") continue;
      const path = resolve(this.root, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) removeUnexpected(path);
      else if (!readyPaths.has(path)) {
        try {
          unlinkSync(path);
          removedFiles += 1;
        } catch {}
      }
    }
    return { removedFiles, invalidReadyArtifacts };
  }

  isPresentationRequest(prompt: string): boolean {
    return resolveArtifactRequestType(prompt) === "pptx";
  }

  requestType(prompt: string): ArtifactType | null {
    return resolveArtifactRequestType(prompt);
  }

  unsupportedDocumentRequestType(prompt: string): "docx" | "pdf" | null {
    return resolveArtifactRequestType(prompt) ? null : resolveUnsupportedDocumentArtifactType(prompt);
  }

  requestConflict(prompt: string): ArtifactType[] {
    return resolveArtifactRequestConflict(prompt);
  }

  subscribe(conversationId: string, subscriber: ArtifactSubscriber): () => void {
    const subscribers = this.subscribers.get(conversationId) ?? new Set<ArtifactSubscriber>();
    subscribers.add(subscriber);
    this.subscribers.set(conversationId, subscribers);
    return () => {
      subscribers.delete(subscriber);
      if (subscribers.size === 0) this.subscribers.delete(conversationId);
    };
  }

  prepareForPrompt(
    conversationId: string,
    turnId: string,
    prompt: string,
    sourceAttachmentIds: string[] = [],
  ): PreparedArtifact | null {
    const type = this.requestType(prompt);
    if (!type) return null;
    if (documentRevisionType(prompt) !== type || sourceAttachmentIds.length) {
      return this.prepare(conversationId, turnId, type, sourceAttachmentIds);
    }
    // "This document" is scoped to the latest verified document in this conversation,
    // never an arbitrary desktop search or a document from another conversation.
    if (/(?:第[一二三四五六七八九十\d]+|另[一个份]|其他|所有|全部|两份)/u.test(prompt)) {
      throw new Error("无法唯一确定要修改的原文档，请明确文件或上传原文档。");
    }
    const previous = [...this.database.listArtifacts(conversationId)].reverse()
      .find(record => record.type === type && record.status === "ready" && record.verificationStatus === "passed");
    if (!previous) throw new Error("当前会话没有可验证的原文档，请先生成或上传要修改的文档。");
    this.fileBytes(previous);
    const prepared = this.prepare(conversationId, turnId, type, previous.sourceAttachmentIds);
    const current = this.database.getArtifact(prepared.artifactId)!;
    const updated = this.database.updateArtifact(prepared.artifactId, { lineage: {
      ...current.lineage,
      // A user-requested revision is a new deliverable root. Automatic repair
      // may supersede this root, but must not invalidate the user's original.
      revisionOfArtifactId: previous.id,
      revisionNumber: (previous.lineage.revisionNumber ?? 1) + 1,
      documentRevisionSourceArtifactId: previous.id,
      documentRevisionSourceSha256: previous.sha256,
    } }, ["generating"]);
    if (!updated) throw new Error("Document revision source binding changed during preparation");
    return prepared;
  }

  documentRevisionSource(prepared: PreparedArtifact): import("./types").DocumentRevisionSource | undefined {
    const current = this.requireOwned(prepared.request.conversationId, prepared.artifactId);
    const sourceId = current.lineage.documentRevisionSourceArtifactId;
    if (!sourceId) return undefined;
    const source = this.requireOwned(current.conversationId, sourceId);
    if (!isStructuredDocumentArtifactType(source.type) || source.type !== current.type
      || source.sha256 !== current.lineage.documentRevisionSourceSha256) {
      throw new Error("原文档与修改请求绑定不一致，未派发修改任务。");
    }
    const bytes = this.fileBytes(source);
    const validated = validateDocumentArtifactBytes({ bytes, filename: source.filename, type: source.type,
      expectedPreview: source.preview, artifactId: source.id,
      ...(source.generatorVersion ? { generatorVersion: source.generatorVersion } : {}) });
    return { artifactId: source.id, filename: source.filename, sha256: validated.sha256, absolutePath: source.absolutePath,
      extractedText: validated.analysis.extractedText };
  }

  /** Use the existing Codex workspace/tool sandbox, not managed-storage write access. */
  prepareNativePdf(prepared: PreparedArtifact, cwd: string, requestedFilename?: string): NonNullable<import("./types").RunTurnOptions["nativePdf"]> {
    if (prepared.type !== "pdf") throw new Error("Native PDF preparation requires a PDF request");
    const record = this.requireOwned(prepared.request.conversationId, prepared.artifactId);
    if (record.status !== "generating" || record.turnId !== prepared.request.turnId) {
      throw new Error("Native PDF preparation requires the original pending artifact");
    }
    const sourceName = record.lineage.documentRevisionSourceArtifactId
      ? this.database.getArtifact(record.lineage.documentRevisionSourceArtifactId)?.filename
      : record.sourceAttachmentIds.length === 1 ? this.database.getAttachment(record.sourceAttachmentIds[0]!)?.filename : undefined;
    const filename = requestedFilename ?? (sourceName?.toLowerCase().endsWith(".pdf") ? sourceName : "document.pdf");
    if (basename(filename) !== filename || /[\\/:\x00-\x1f]/u.test(filename) || !filename.toLowerCase().endsWith(".pdf")) {
      throw new Error("Native PDF filename must be one safe PDF basename");
    }
    const workspace = realpathSync(cwd);
    const parent = join(workspace, ".zlp-pdf");
    const directory = join(parent, prepared.artifactId);
    const outputPath = join(directory, filename);
    if (prepared.nativePdfOutputPath && pathIdentity(prepared.nativePdfOutputPath) !== pathIdentity(outputPath)) {
      throw new Error("Native PDF continuation workspace or filename changed");
    }
    mkdirSync(parent, { recursive: true });
    if (pathIdentity(realpathSync(parent)) !== pathIdentity(parent) || lstatSync(parent).isSymbolicLink()) {
      throw new Error("Native PDF workspace directory must not be a link");
    }
    if (prepared.nativePdfOutputPath) {
      // Only an in-memory, still-pending request can continue its known directory.
      // A fresh/restarted request must not adopt unknown files by directory existence.
      if (pathIdentity(realpathSync(directory)) !== pathIdentity(directory) || lstatSync(directory).isSymbolicLink()) {
        throw new Error("Native PDF continuation directory must not be a link");
      }
    } else mkdirSync(directory);
    prepared.nativePdfOutputPath = outputPath;
    return { outputPath: prepared.nativePdfOutputPath, runtime: process.execPath,
      pdfkit: createRequire(import.meta.url).resolve("pdfkit"),
      fonts: [resolvedPdfFontAsset("@fontsource/noto-sans-sc", "noto-sans-sc-chinese-simplified-400-normal.woff"),
        resolvedPdfFontAsset(null, "DejaVuSans.ttf")],
      ...(process.env.CODEX_WEB_GPT_PDF_RENDERER_PATH ? { renderer: process.env.CODEX_WEB_GPT_PDF_RENDERER_PATH } : {}) };
  }

  prepareRepairForPrompt(
    conversationId: string,
    turnId: string,
    prompt: string,
    previousArtifactId?: string,
  ): PreparedArtifact | null {
    const type = this.requestType(prompt);
    if (!type) return null;
    const artifacts = this.database.listArtifacts(conversationId);
    const previous = previousArtifactId
      ? artifacts.find(record => record.id === previousArtifactId && record.type === type)
      : [...artifacts].reverse().find(record => record.type === type && record.status !== "removed");
    const sourceAttachmentIds = previous?.sourceAttachmentIds ?? [];
    if (previous?.status === "ready" && previous.generator !== "exact-source-copy"
      && !isStructuredDocumentArtifactType(previous.type)) {
      const failed = this.database.updateArtifact(previous.id, {
        status: "failed",
        verificationStatus: "failed",
        error: "Artifact candidate was rejected by Mission verification and superseded by a repair turn.",
      }, ["ready"]);
      if (!failed) throw new Error("Artifact candidate changed while preparing its repair successor");
      this.publish(failed);
    }
    const prepared = this.prepare(conversationId, turnId, type, sourceAttachmentIds);
    if (previous) {
      const lineage = {
        ...this.database.getArtifact(prepared.artifactId)!.lineage,
        revisionOfArtifactId: previous.id,
        lineageRootArtifactId: previous.lineage.lineageRootArtifactId ?? previous.id,
        revisionNumber: (previous.lineage.revisionNumber ?? 1) + 1,
        documentRevisionSourceArtifactId: previous.lineage.documentRevisionSourceArtifactId,
        documentRevisionSourceSha256: previous.lineage.documentRevisionSourceSha256,
      };
      const updated = this.database.updateArtifact(prepared.artifactId, { lineage }, ["generating"]);
      if (!updated) throw new Error("Artifact repair lineage changed while it was prepared");
    }
    return prepared;
  }

  prepare(
    conversationId: string,
    turnId: string,
    type: ArtifactType = "pptx",
    sourceAttachmentIds: string[] = [],
  ): PreparedArtifact {
    const authoritativeSourceIds = this.requireSourceAttachments(conversationId, sourceAttachmentIds);
    const artifactId = randomUUID();
    const nonce = randomBytes(32).toString("base64url");
    const request: ArtifactGenerationRequest = {
      schemaVersion: 1,
      type,
      artifactId,
      conversationId,
      turnId,
      nonce,
      outputRoot: this.root,
    };
    const requestPath = join(this.requestRoot, `${turnId}.json`);
    const specKind = type === "pptx" ? "presentation" : type === "markdown" ? "architecture" : "document";
    const specPath = join(this.requestRoot, `${turnId}.${specKind}.md`);
    writeFileSync(requestPath, `${JSON.stringify(request)}\n`, { encoding: "utf8", mode: 0o600 });
    const plannedFilename = type === "pptx" ? "presentation.pptx"
      : type === "markdown" ? "architecture-document.md" : `document.${type}`;
    const planned = assertArtifactPath(this.root, join(this.root, conversationId, artifactId, plannedFilename));
    const record = this.database.createArtifact({
      id: artifactId,
      conversationId,
      turnId,
      type,
      filename: plannedFilename,
      absolutePath: planned,
      mimeType: type === "pptx" ? PPTX_MIME : type === "markdown" ? MARKDOWN_MIME
        : type === "docx" ? DOCX_MIME : PDF_MIME,
      sourceAttachmentIds: authoritativeSourceIds,
      lineage: { conversationId, turnId, lineageRootArtifactId: artifactId, revisionNumber: 1 },
    });
    this.publish(record);
    return { artifactId, type, requestPath, specPath, request };
  }

  bindMission(prepared: PreparedArtifact, missionId: string): ArtifactRecord {
    const current = this.database.getArtifact(prepared.artifactId);
    if (!current) throw new Error("Artifact registry row disappeared before Mission binding");
    if (current.lineage.artifactMissionId && current.lineage.artifactMissionId !== missionId) {
      throw new Error("Artifact is already bound to a different Mission");
    }
    const updated = this.database.updateArtifact(prepared.artifactId, {
      lineage: { ...current.lineage, artifactMissionId: missionId },
    }, ["generating"]);
    if (!updated) throw new Error("Artifact changed before Mission binding");
    return updated;
  }

  finishFromToolOutput(prepared: PreparedArtifact, output: string): ArtifactRecord | null {
    if (prepared.type !== "pptx") return null;
    const result = parseArtifactResult(output);
    if (!result) return null;
    this.assertResult(prepared, result);
    if (result.status === "failed") {
      const failed = this.database.updateArtifact(prepared.artifactId, {
        filename: basename(result.filename),
        absolutePath: assertArtifactPath(this.root, result.absolutePath),
        status: "failed",
        backend: result.backend,
        generator: result.backend,
        generatorVersion: "1",
        verificationStatus: "failed",
        error: result.error?.slice(0, 2_000) || "Artifact generation failed",
      }, ["generating"]);
      if (!failed) throw new Error("Artifact finalization is no longer active");
      this.publish(failed);
      return failed;
    }
    const absolutePath = assertArtifactPath(this.root, result.absolutePath);
    const expectedDirectory = resolve(this.root, prepared.request.conversationId, prepared.artifactId);
    if (dirname(absolutePath) !== expectedDirectory) throw new Error("Artifact result path does not match its registry owner");
    this.beginVerification(prepared);
    try {
      const validation = validatePptx(absolutePath);
      if (result.validation && (result.validation.sha256 !== validation.sha256 || result.validation.slideCount !== validation.slideCount)) {
        throw new Error("Artifact result validation did not match the registered file");
      }
      const ready = this.database.updateArtifact(prepared.artifactId, {
        filename: basename(result.filename),
        absolutePath,
        sizeBytes: validation.sizeBytes,
        sha256: validation.sha256,
        status: "ready",
        backend: result.backend,
        generator: result.backend,
        generatorVersion: "1",
        verificationStatus: "passed",
        slideCount: validation.slideCount,
        error: null,
      }, ["verifying"]);
      if (!ready) throw new Error("Artifact verification lost its active registry state");
      this.publish(ready);
      return ready;
    } catch (error) {
      try { unlinkSync(absolutePath); } catch {}
      this.failActiveArtifact(prepared.artifactId, error);
      throw error;
    }
  }

  async finishFromAssistant(
    prepared: PreparedArtifact,
    assistantText: string,
    exactSourceBinding?: ExactMarkdownSourceBinding | null,
    structuredDocumentRequest?: string | null,
  ): Promise<{ record: ArtifactRecord; displayText: string }> {
    let generatedPath: string | null = null;
    let verificationOwned = false;
    try {
      this.beginVerification(prepared);
      verificationOwned = true;
      if (prepared.type === "pdf" && prepared.nativePdfOutputPath) {
        return this.finishNativePdf(prepared, assistantText);
      }
      if (prepared.type === "markdown") {
        return this.finishMarkdownFromAssistant(prepared, assistantText, exactSourceBinding ?? null);
      }
      if (isStructuredDocumentArtifactType(prepared.type)) {
        return await this.finishStructuredDocumentFromAssistant(prepared, assistantText,
          structuredDocumentRequest ?? null);
      }
      const extracted = extractPresentationEnvelope(assistantText, prepared.request.nonce);
      writeFileSync(prepared.specPath, `${extracted.markdown}\n`, { encoding: "utf8", mode: 0o600 });
      const spec = parsePresentationMarkdown(extracted.markdown);
      const filename = presentationFilename(spec.title);
      const directory = assertArtifactPath(
        this.root,
        join(this.root, prepared.request.conversationId, prepared.artifactId),
      );
      const absolutePath = assertArtifactPath(this.root, resolve(directory, filename));
      generatedPath = absolutePath;
      const generated = await generatePptx(spec, absolutePath, { backend: this.backend });
      const record = this.database.updateArtifact(prepared.artifactId, {
        filename,
        absolutePath,
        sizeBytes: generated.validation.sizeBytes,
        sha256: generated.validation.sha256,
        status: "ready",
        backend: generated.backend,
        generator: generated.backend,
        generatorVersion: "1",
        verificationStatus: "passed",
        slideCount: generated.validation.slideCount,
        error: null,
      }, ["verifying"]);
      if (!record) throw new Error("Artifact verification lost its active registry state");
      this.publish(record);
      return { record, displayText: extracted.displayText };
    } catch (error) {
      if (verificationOwned && generatedPath) {
        try { unlinkSync(generatedPath); } catch {}
      }
      if (verificationOwned) this.failActiveArtifact(prepared.artifactId, error);
      throw error;
    }
  }

  private finishNativePdf(prepared: PreparedArtifact, assistantText: string): { record: ArtifactRecord; displayText: string } {
    const sourcePath = prepared.nativePdfOutputPath!;
    const stats = lstatSync(sourcePath);
    if (!stats.isFile() || stats.isSymbolicLink() || stats.size <= 0 || stats.size > 24 * 1024 * 1024
      || pathIdentity(realpathSync(sourcePath)) !== pathIdentity(sourcePath)) {
      throw new Error("Native PDF output must be a bounded regular file in this run's workspace");
    }
    const bytes = readFileSync(sourcePath);
    const filename = basename(sourcePath);
    const checked = validateDocumentArtifactBytes({ bytes, filename, type: "pdf" });
    if (!checked.analysis.preview.pageCount || !checked.analysis.extractedText.trim()) {
      throw new Error("Native PDF output has no independently readable document content");
    }
    const current = this.requireOwned(prepared.request.conversationId, prepared.artifactId);
    if (current.lineage.documentRevisionSourceSha256 === checked.sha256
      || current.sourceAttachmentIds.some(id => this.database.getAttachment(id)?.sha256 === checked.sha256)) {
      throw new Error("Native PDF revision is byte-identical to the preserved original");
    }
    const lineageRootArtifactId = current.lineage.lineageRootArtifactId ?? current.id;
    // Reuse the existing document transaction, with native provenance rather than
    // fabricated semantic-spec metadata. Quality still requires actual page review.
    const identityKey = createHash("sha256").update(JSON.stringify({ mode: "native-pdf-v1",
      conversation: current.conversationId, mission: current.lineage.artifactMissionId,
      root: lineageRootArtifactId, sha256: checked.sha256 })).digest("hex");
    const claim = this.database.claimStructuredDocumentArtifact({ artifactId: current.id, identityKey,
      lineageRootArtifactId, lineage: current.lineage });
    if (claim.disposition === "CONFLICT_ACTIVE") throw new Error("Native PDF registration already active");
    if (claim.disposition === "REUSED_READY") {
      this.fileBytes(claim.record);
      this.failActiveArtifact(current.id, new Error(`Reused byte-identical native PDF ${claim.record.id}`));
      return { record: claim.record, displayText: assistantText };
    }
    const directory = assertArtifactPath(this.root, join(this.root, current.conversationId, current.id));
    mkdirSync(directory, { recursive: true });
    if (pathIdentity(realpathSync(directory)) !== pathIdentity(directory)) throw new Error("Unsafe managed PDF directory");
    const absolutePath = join(directory, filename), temporaryPath = `${absolutePath}.pending`;
    try {
      writeFileSync(temporaryPath, bytes, { flag: "wx", mode: 0o600 });
      if (!readFileSync(sourcePath).equals(bytes) || !readFileSync(temporaryPath).equals(bytes)) {
        throw new Error("Native PDF changed during registration");
      }
      renameSync(temporaryPath, absolutePath);
      const readback = validateDocumentArtifactBytes({ bytes: readFileSync(absolutePath), filename, type: "pdf" });
      if (readback.sha256 !== checked.sha256) throw new Error("Native PDF managed readback mismatch");
      const committed = this.database.commitStructuredDocumentArtifact({ artifactId: current.id,
        lineageRootArtifactId, filename, absolutePath, sizeBytes: readback.sizeBytes, sha256: readback.sha256,
        backend: "codex-native-tools", generator: "native-pdf", generatorVersion: "1",
        parser: readback.analysis.parser, parserVersion: readback.analysis.parserVersion, preview: readback.analysis.preview });
      for (const superseded of committed.superseded) this.publish(superseded);
      this.publish(committed.record);
      return { record: committed.record, displayText: assistantText };
    } catch (error) {
      try { unlinkSync(temporaryPath); } catch {}
      // Preserve the model's workspace output on registration failure for diagnosis.
      throw error;
    }
  }

  private async finishStructuredDocumentFromAssistant(
    prepared: PreparedArtifact,
    assistantText: string,
    structuredDocumentRequest: string | null,
  ): Promise<{ record: ArtifactRecord; displayText: string }> {
    if (!isStructuredDocumentArtifactType(prepared.type)) throw new Error("Structured document type is invalid");
    const decorations = structuredDocumentRequest
      ? structuredDocumentDecorationsFromRequest(structuredDocumentRequest, prepared.type) : {};
    const spec = parseStructuredDocument(assistantText, decorations);
    const filename = structuredDocumentFilename(spec.title, prepared.type);
    const generatorVersion = "3";
    const directory = assertArtifactPath(this.root, join(this.root, prepared.request.conversationId, prepared.artifactId));
    const absolutePath = assertArtifactPath(this.root, resolve(directory, filename));
    const temporaryPath = assertArtifactPath(this.root, resolve(directory, `.${filename}.${prepared.request.nonce}.tmp`));
    try {
      const generatedBytes = Buffer.from(await generateStructuredDocumentBytes(spec, prepared.type));
      const generated = validateDocumentArtifactBytes({ bytes: generatedBytes, filename, type: prepared.type,
        expectedSpec: spec, artifactId: prepared.artifactId, generatorVersion });
      const current = this.database.getArtifact(prepared.artifactId);
      if (!current) throw new Error("Document registry row disappeared during identity binding");
      if (current.lineage.documentRevisionSourceSha256 === generated.sha256) {
        throw new Error("修改后的文档与原文档字节完全相同，未生成可验证的新版本。");
      }
      const lineageRootArtifactId = current.lineage.lineageRootArtifactId ?? current.id;
      const semanticSourceSha256 = structuredDocumentSemanticSourceSha256(spec);
      const lineage = { ...current.lineage, structuredDocumentSourceSha256: semanticSourceSha256 };
      const identityKey = createHash("sha256").update(JSON.stringify({
        schemaVersion: 1,
        conversationId: prepared.request.conversationId,
        lineageRootArtifactId,
        type: prepared.type,
        filename,
        semanticSourceSha256,
        documentSha256: generated.sha256,
      })).digest("hex");
      const claim = this.database.claimStructuredDocumentArtifact({ artifactId: prepared.artifactId,
        identityKey, lineageRootArtifactId, lineage });
      if (claim.disposition === "CONFLICT_ACTIVE") {
        throw new Error("Structured-document Artifact finalization is already active for this durable lineage");
      }
      if (claim.disposition === "REUSED_READY") {
        const authoritative = Buffer.from(this.fileBytes(claim.record));
        if (claim.record.filename !== filename || claim.record.sha256 !== generated.sha256
          || claim.record.sizeBytes !== generated.sizeBytes || !authoritative.equals(generatedBytes)) {
          throw new Error("Structured-document Artifact identity resolved to mismatched authoritative bytes");
        }
        const failed = this.database.updateArtifact(prepared.artifactId, {
          status: "failed", verificationStatus: "failed",
          error: `Reused authoritative structured-document Artifact ${claim.record.id}.`,
        }, ["verifying"]);
        if (!failed) throw new Error("Duplicate structured-document Artifact candidate changed before reuse");
        this.publish(failed);
        return { record: claim.record,
          displayText: `${prepared.type.toUpperCase()} 文档已复用权威登记：${claim.record.filename}` };
      }
      mkdirSync(directory, { recursive: true });
      const rootReal = realpathSync(this.root);
      const directoryReal = realpathSync(directory);
      if (!lexicalChild(rootReal, directoryReal) || pathIdentity(directoryReal) !== pathIdentity(directory)) {
        throw new Error("Document managed directory resolved through an unsafe path");
      }
      writeFileSync(prepared.specPath, `${assistantText.replace(/\r\n?/g, "\n").trim()}\n`,
        { encoding: "utf8", mode: 0o600 });
      writeFileSync(temporaryPath, generatedBytes, { mode: 0o600, flag: "wx" });
      const staged = readFileSync(temporaryPath);
      if (!staged.equals(generatedBytes)) throw new Error("Document staged bytes do not match generator output");
      renameSync(temporaryPath, absolutePath);
      const stats = lstatSync(absolutePath);
      if (!stats.isFile() || stats.isSymbolicLink() || pathIdentity(realpathSync(absolutePath)) !== pathIdentity(absolutePath)) {
        throw new Error("Document managed output is not a regular owned file");
      }
      const managedBytes = readFileSync(absolutePath);
      const readback = validateDocumentArtifactBytes({ bytes: managedBytes, filename, type: prepared.type,
        expectedSpec: spec, artifactId: prepared.artifactId, generatorVersion });
      if (!managedBytes.equals(generatedBytes) || readback.sizeBytes !== generated.sizeBytes
        || readback.sha256 !== generated.sha256
        || JSON.stringify(readback.analysis.preview) !== JSON.stringify(generated.analysis.preview)) {
        throw new Error("Document managed bytes or parser preview changed during registration");
      }
      const committed = this.database.commitStructuredDocumentArtifact({
        artifactId: prepared.artifactId,
        lineageRootArtifactId,
        filename,
        absolutePath,
        sizeBytes: readback.sizeBytes,
        sha256: readback.sha256,
        backend: `deterministic-${prepared.type}`,
        generator: "structured-document",
        generatorVersion,
        parser: readback.analysis.parser,
        parserVersion: readback.analysis.parserVersion,
        preview: readback.analysis.preview,
      });
      for (const superseded of committed.superseded) this.publish(superseded);
      this.publish(committed.record);
      return { record: committed.record, displayText: `${prepared.type.toUpperCase()} 文档已生成：${filename}` };
    } catch (error) {
      try { unlinkSync(temporaryPath); } catch {}
      try { unlinkSync(absolutePath); } catch {}
      throw error;
    }
  }

  private finishMarkdownFromAssistant(
    prepared: PreparedArtifact,
    assistantText: string,
    exactSourceBinding: ExactMarkdownSourceBinding | null,
  ): { record: ArtifactRecord; displayText: string } {
    if (exactSourceBinding) return this.finishMarkdownFromExactSource(prepared, exactSourceBinding);
    const parsed = validateMarkdownArtifact(assistantText);
    const filename = architectureDocumentFilename(parsed.title);
    const directory = assertArtifactPath(this.root, join(this.root, prepared.request.conversationId, prepared.artifactId));
    mkdirSync(directory, { recursive: true });
    const absolutePath = assertArtifactPath(this.root, resolve(directory, filename));
    const temporaryPath = assertArtifactPath(this.root, resolve(directory, `.${filename}.${prepared.request.nonce}.tmp`));
    try {
      writeFileSync(temporaryPath, parsed.markdown, { encoding: "utf8", mode: 0o600, flag: "wx" });
      renameSync(temporaryPath, absolutePath);
      const readback = validateMarkdownArtifact(readFileSync(absolutePath, "utf8"));
      if (readback.validation.sha256 !== parsed.validation.sha256
        || readback.validation.sizeBytes !== parsed.validation.sizeBytes) {
        throw new Error("Markdown document failed deterministic UTF-8 readback validation");
      }
      const record = this.database.updateArtifact(prepared.artifactId, {
        filename,
        absolutePath,
        sizeBytes: parsed.validation.sizeBytes,
        sha256: parsed.validation.sha256,
        status: "ready",
        backend: "deterministic-markdown",
        generator: "deterministic-markdown",
        generatorVersion: "1",
        verificationStatus: "passed",
        slideCount: null,
        error: null,
      }, ["verifying"]);
      if (!record) throw new Error("Artifact verification lost its active registry state");
      this.publish(record);
      return { record, displayText: `Markdown 文档已生成：${filename}` };
    } catch (error) {
      try { unlinkSync(temporaryPath); } catch {}
      try { unlinkSync(absolutePath); } catch {}
      throw error;
    }
  }

  private finishMarkdownFromExactSource(
    prepared: PreparedArtifact,
    binding: ExactMarkdownSourceBinding,
  ): { record: ArtifactRecord; displayText: string } {
    const filename = binding.expectedFilename;
    const artifactMissionId = binding.artifactMissionId ?? binding.sourceMissionId;
    if (!artifactMissionId) throw new Error("Exact Markdown Artifact mission binding is missing");
    const current = this.database.getArtifact(prepared.artifactId);
    if (!current) throw new Error("Artifact registry row disappeared during exact-source registration");
    const lineage = {
      ...current.lineage,
      artifactMissionId,
      missionId: binding.sourceMissionId,
      attemptId: binding.sourceAttemptId,
      operationId: binding.operationId,
      sourcePath: binding.sourcePath,
      sourceFilename: filename,
      sourceSizeBytes: binding.expectedSizeBytes,
      sourceSha256: binding.expectedSha256,
    };
    const exactSourceKey = createHash("sha256").update(JSON.stringify({
      schemaVersion: 1,
      conversationId: prepared.request.conversationId,
      artifactMissionId,
      operationId: binding.operationId,
      sourcePath: pathIdentity(binding.sourcePath),
      filename,
      sizeBytes: binding.expectedSizeBytes,
      sha256: binding.expectedSha256,
    })).digest("hex");
    let claim = this.database.claimExactSourceArtifact({
      artifactId: prepared.artifactId,
      exactSourceKey,
      lineage,
    });
    if (claim.disposition === "REUSED_READY") {
      try {
        this.fileBytes(claim.record);
      } catch {
        claim = this.database.claimExactSourceArtifact({ artifactId: prepared.artifactId, exactSourceKey, lineage });
      }
    }
    if (claim.disposition === "CONFLICT_ACTIVE") {
      throw new Error("Exact-source Artifact finalization is already active for this durable lineage");
    }
    if (claim.disposition === "REUSED_READY") {
      const failed = this.database.updateArtifact(prepared.artifactId, {
        status: "failed",
        verificationStatus: "failed",
        error: `Reused authoritative exact-source Artifact ${claim.record.id}.`,
      }, ["verifying"]);
      if (!failed) throw new Error("Duplicate exact-source Artifact candidate changed before reuse");
      this.publish(failed);
      return { record: claim.record,
        displayText: `Markdown 文档已复用权威源文件登记：${claim.record.filename}` };
    }
    const directory = assertArtifactPath(this.root, join(this.root, prepared.request.conversationId, prepared.artifactId));
    mkdirSync(directory, { recursive: true });
    const rootReal = realpathSync(this.root);
    const directoryReal = realpathSync(directory);
    if (!lexicalChild(rootReal, directoryReal) || pathIdentity(directoryReal) !== pathIdentity(directory)) {
      throw new Error("Exact Markdown managed directory resolved through an unsafe path");
    }
    const absolutePath = assertArtifactPath(this.root, resolve(directory, filename));
    const temporaryPath = assertArtifactPath(this.root, resolve(directory, `.${filename}.${prepared.request.nonce}.tmp`));
    try {
      const sourceBefore = readExactMarkdownSource(binding);
      writeFileSync(temporaryPath, sourceBefore.bytes, { mode: 0o600, flag: "wx" });
      const staged = readFileSync(temporaryPath);
      const stagedHash = createHash("sha256").update(staged).digest("hex");
      if (staged.byteLength !== binding.expectedSizeBytes || stagedHash !== binding.expectedSha256
        || !staged.equals(sourceBefore.bytes)) {
        throw new Error("Exact Markdown staged copy did not match source bytes");
      }
      const sourceAfterStage = readExactMarkdownSource(binding);
      if (sourceAfterStage.statIdentity !== sourceBefore.statIdentity || !sourceAfterStage.bytes.equals(sourceBefore.bytes)) {
        throw new Error("Exact Markdown source changed while it was copied");
      }
      renameSync(temporaryPath, absolutePath);
      const managedStats = lstatSync(absolutePath);
      if (!managedStats.isFile() || managedStats.isSymbolicLink()) {
        throw new Error("Exact Markdown managed copy is not a regular file");
      }
      const managed = readFileSync(absolutePath);
      const managedHash = createHash("sha256").update(managed).digest("hex");
      const sourceAfterCommit = readExactMarkdownSource(binding);
      if (sourceAfterCommit.statIdentity !== sourceBefore.statIdentity || !sourceAfterCommit.bytes.equals(sourceBefore.bytes)
        || managed.byteLength !== binding.expectedSizeBytes || managedHash !== binding.expectedSha256
        || !managed.equals(sourceBefore.bytes)) {
        throw new Error("Exact Markdown source and managed bytes diverged during registration");
      }
      const record = this.database.updateArtifact(prepared.artifactId, {
        filename,
        absolutePath,
        sizeBytes: binding.expectedSizeBytes,
        sha256: binding.expectedSha256,
        status: "ready",
        backend: "exact-source-copy",
        generator: "exact-source-copy",
        generatorVersion: "1",
        parser: "exact-source-markdown",
        parserVersion: "1",
        verificationStatus: "passed",
        lineage,
        slideCount: null,
        error: null,
      }, ["verifying"]);
      if (!record) throw new Error("Artifact verification lost its active registry state");
      this.publish(record);
      return { record, displayText: `Markdown 文档已从权威源文件注册：${filename}` };
    } catch (error) {
      try { unlinkSync(temporaryPath); } catch {}
      try { unlinkSync(absolutePath); } catch {}
      throw error;
    }
  }

  failIfPending(prepared: PreparedArtifact, reason: string): ArtifactRecord | null {
    const failed = this.database.updateArtifact(prepared.artifactId, {
      status: "failed", verificationStatus: "failed", error: reason.slice(0, 2_000),
    }, ["generating", "verifying"]);
    if (failed) this.publish(failed);
    return failed ?? this.database.getArtifact(prepared.artifactId);
  }

  cleanup(prepared: PreparedArtifact): void {
    try { unlinkSync(prepared.requestPath); } catch {}
    try { unlinkSync(prepared.specPath); } catch {}
  }

  listPublic(conversationId: string): PublicArtifactRecord[] {
    return this.database.listArtifacts(conversationId).map(record => this.toPublic(record));
  }

  requireOwned(conversationId: string, artifactId: string): ArtifactRecord {
    const record = this.database.getConversationArtifact(conversationId, artifactId);
    if (!record) throw new Error("Artifact not found for this conversation");
    this.assertRegisteredPath(record);
    return record;
  }

  remove(conversationId: string, artifactId: string): ArtifactRecord {
    const record = this.requireOwned(conversationId, artifactId);
    if (record.status === "removed") return record;
    if (record.status === "generating" || record.status === "verifying") {
      throw new Error("Active artifact generation cannot be removed");
    }
    try { unlinkSync(record.absolutePath); }
    catch (error) {
      if (existsSync(record.absolutePath)) throw error;
    }
    const removed = this.database.updateArtifact(record.id, { status: "removed", error: null }, [record.status]);
    if (removed) {
      this.publish(removed);
      return removed;
    }
    const current = this.database.getArtifact(record.id);
    if (current?.status === "removed") return current;
    throw new Error("Artifact registry changed during removal");
  }

  requireById(artifactId: string): ArtifactRecord {
    const record = this.database.getArtifact(artifactId);
    if (!record) throw new Error("Artifact not found");
    this.assertRegisteredPath(record);
    return record;
  }

  toPublic(record: ArtifactRecord): PublicArtifactRecord {
    let available = false;
    try {
      this.assertRegisteredPath(record);
      available = record.status === "ready" && existsSync(record.absolutePath);
    } catch {}
    const { absolutePath: _path, lineage, ...publicRecord } = record;
    const { sourcePath: _sourcePath, ...publicLineage } = lineage;
    return { ...publicRecord, lineage: publicLineage, exists: available };
  }

  fileBytes(record: ArtifactRecord): Uint8Array {
    try { this.assertRegisteredPath(record); }
    catch {
      const failed = this.database.updateArtifact(record.id, { status: "failed", verificationStatus: "failed",
        error: "Artifact managed path escaped its registered owner." }, ["ready"]);
      if (failed) this.publish(failed);
      throw new Error("Artifact bytes failed registry path validation");
    }
    if (record.status !== "ready" || !existsSync(record.absolutePath)) throw new Error("Artifact file is unavailable");
    let unsafeManagedPath = false;
    try {
      const owner = dirname(record.absolutePath);
      const stats = lstatSync(record.absolutePath);
      unsafeManagedPath = !stats.isFile() || stats.isSymbolicLink()
        || pathIdentity(realpathSync(record.absolutePath)) !== pathIdentity(record.absolutePath)
        || pathIdentity(realpathSync(owner)) !== pathIdentity(owner)
        || !lexicalChild(realpathSync(this.root), realpathSync(owner));
    } catch { unsafeManagedPath = true; }
    if (unsafeManagedPath) {
      const failed = this.database.updateArtifact(record.id, { status: "failed", verificationStatus: "failed",
        error: "Artifact managed path is missing or unsafe." }, ["ready"]);
      if (failed) this.publish(failed);
      throw new Error("Artifact bytes failed registry path validation");
    }
    const bytes = readFileSync(record.absolutePath);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    let sourceMismatch = false;
    let documentMismatch = false;
    if (record.generator === "exact-source-copy") {
      const conversation = this.database.getConversation(record.conversationId);
      const sourcePath = record.lineage.sourcePath;
      const sourceFilename = record.lineage.sourceFilename;
      const sourceSizeBytes = record.lineage.sourceSizeBytes;
      const sourceSha256 = record.lineage.sourceSha256;
      if (!conversation || !sourcePath || !sourceFilename || typeof sourceSizeBytes !== "number" || !sourceSha256) {
        sourceMismatch = true;
      } else {
        try {
          const source = readExactMarkdownSource({
            sourcePath,
            workspaceRoot: conversation.cwd,
            expectedFilename: sourceFilename,
            expectedSizeBytes: sourceSizeBytes,
            expectedSha256: sourceSha256,
            sourceMissionId: record.lineage.missionId ?? "",
            sourceAttemptId: record.lineage.attemptId ?? "",
            operationId: record.lineage.operationId ?? "",
          });
          sourceMismatch = source.bytes.byteLength !== bytes.byteLength || !source.bytes.equals(bytes)
            || sourceSha256 !== record.sha256 || sourceSizeBytes !== record.sizeBytes;
        } catch { sourceMismatch = true; }
      }
    }
    if (isStructuredDocumentArtifactType(record.type)) {
      try {
        const validated = validateDocumentArtifactBytes({ bytes, filename: record.filename, type: record.type,
          expectedPreview: record.preview, artifactId: record.id,
          ...(record.generatorVersion ? { generatorVersion: record.generatorVersion } : {}) });
        documentMismatch = record.mimeType !== validated.analysis.mimeType
          || record.parser !== validated.analysis.parser
          || record.parserVersion !== SAFE_DOCUMENT_PARSER_VERSION
          || JSON.stringify(record.preview) !== JSON.stringify(validated.analysis.preview);
      } catch { documentMismatch = true; }
    }
    if (record.sizeBytes === null || record.sha256 === null || sourceMismatch || documentMismatch
      || bytes.byteLength !== record.sizeBytes || sha256 !== record.sha256) {
      try { unlinkSync(record.absolutePath); } catch {}
      const failed = this.database.updateArtifact(record.id, {
        status: "failed",
        verificationStatus: "failed",
        error: sourceMismatch
          ? "Artifact source, managed storage, and download binding no longer match."
          : documentMismatch ? "Document parser, MIME, preview, and managed bytes no longer match."
            : "Artifact download revalidation did not match the registered bytes.",
      }, ["ready"]);
      if (failed) this.publish(failed);
      throw new Error("Artifact bytes failed registry revalidation");
    }
    return bytes;
  }

  open(record: ArtifactRecord, reveal = false): void {
    this.assertRegisteredPath(record);
    if (record.status !== "ready" || !existsSync(record.absolutePath)) throw new Error("Artifact file is unavailable");
    if (process.platform === "win32") {
      const executable = reveal ? "explorer.exe" : join(process.env.SystemRoot || "C:\\Windows", "explorer.exe");
      const args = reveal ? [`/select,${record.absolutePath}`] : [record.absolutePath];
      Bun.spawn([executable, ...args], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
    } else if (process.platform === "darwin") {
      Bun.spawn(["open", ...(reveal ? ["-R"] : []), record.absolutePath], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
    } else {
      Bun.spawn(["xdg-open", reveal ? dirname(record.absolutePath) : record.absolutePath], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
    }
  }

  private assertResult(prepared: PreparedArtifact, result: ArtifactGenerationResult): void {
    if (result.schemaVersion !== 1
      || result.artifactId !== prepared.artifactId
      || result.conversationId !== prepared.request.conversationId
      || result.turnId !== prepared.request.turnId
      || result.nonce !== prepared.request.nonce
      || prepared.type !== "pptx"
      || result.type !== "pptx"
      || result.mimeType !== PPTX_MIME) {
      throw new Error("Artifact result did not match its one-time registry request");
    }
  }

  private beginVerification(prepared: PreparedArtifact): void {
    const verifying = this.database.updateArtifact(prepared.artifactId, {
      status: "verifying",
      verificationStatus: "pending",
      error: null,
    }, ["generating"]);
    if (!verifying) throw new Error("Artifact finalization is no longer active");
    this.publish(verifying);
  }

  private failActiveArtifact(artifactId: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    const failed = this.database.updateArtifact(artifactId, {
      status: "failed",
      verificationStatus: "failed",
      error: message.slice(0, 2_000),
    }, ["generating", "verifying"]);
    if (failed) this.publish(failed);
  }

  private requireSourceAttachments(conversationId: string, attachmentIds: string[]): string[] {
    if (new Set(attachmentIds).size !== attachmentIds.length) {
      throw new Error("Artifact source attachment lineage contains duplicates");
    }
    for (const attachmentId of attachmentIds) {
      const attachment = this.database.getAttachment(attachmentId);
      if (!attachment || attachment.conversationId !== conversationId || !attachment.messageId
        || attachment.status !== "ready") {
        throw new Error("Artifact source attachment lineage is not durably bound to this conversation");
      }
    }
    return [...attachmentIds];
  }

  private publish(record: ArtifactRecord): void {
    const artifact = this.toPublic(record);
    for (const subscriber of this.subscribers.get(record.conversationId) ?? []) {
      try { subscriber(artifact); } catch {}
    }
  }

  private assertRegisteredPath(record: ArtifactRecord): void {
    const actual = assertArtifactPath(this.root, record.absolutePath);
    const owner = resolve(this.root, record.conversationId, record.id);
    const extension = record.type === "pptx" ? ".pptx" : record.type === "markdown" ? ".md" : `.${record.type}`;
    const validExtension = actual.toLowerCase().endsWith(extension);
    if (dirname(actual) !== owner || !validExtension) throw new Error("Artifact registry path is invalid");
  }
}
