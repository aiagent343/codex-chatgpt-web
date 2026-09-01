import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { parseArtifactResult } from "../artifacts/cli";
import { assertArtifactPath, generatePptx, PPTX_MIME, validatePptx } from "../artifacts/pptx";
import { parsePresentationMarkdown, presentationFilename } from "../artifacts/semantic-presentation";
import { architectureDocumentFilename, MARKDOWN_MIME, validateArchitectureMarkdown } from "../artifacts/semantic-document";
import type { ArtifactGenerationRequest, ArtifactGenerationResult, ArtifactType } from "../artifacts/types";
import type { ArtifactRecord, PublicArtifactRecord } from "./types";
import { WorkbenchDatabase } from "./database";

const ARTIFACT_ACTION = /(?:生成|创建|编写|撰写|制作|输出|交付|做成|导出(?:为|成)?|转换为|需要|想要|请(?:帮我)?|write|create|generate|produce|deliver|make|build|export|convert|need|want|please|require(?:s|d)?|must)/giu;
const PRESENTATION_TARGET = /(?:\bpptx?\b|power\s*point|幻灯片|演示文稿)/giu;
const ARCHITECTURE_DOCUMENT_TARGET = /(?:(?:markdown\s*)?(?:架构文档|架构设计文档|技术架构文档)|(?:markdown\s+)?(?:architecture|system\s+design)\s+(?:document|doc)|\bmarkdown\b)/giu;
const NEGATED_OUTPUT_CONTEXT = /(?:不要|不需要|无需|无须|禁止|别|并非|不是|\bnot\b|\bdo\s+not\b|\bdon['’]t\b|\bwithout\b|\binstead\s+of\b|\bforbid(?:s|den|ding)?\b|\bprohibit(?:s|ed|ing)?\b|\bexclude(?:s|d|ing)?\b)/iu;
const NON_CURRENT_CONTEXT = /(?:历史(?:失败)?示例|失败示例|反例|旧证据|旧日志|提到|写着|previous\s+evidence|prior\s+evidence|old\s+log|historical(?:\s+failure)?\s+evidence|failure\s+evidence|counterexample|example|history|historical|mentioned|quoted)/iu;
const CURRENT_SCOPE_CONTEXT = /(?:本次|现在|当前|这次|\bthis\s+time\b|\bright\s+now\b|\bnow\b|\bcurrent\s+request\b|\bcurrent\s+output\b)/iu;

function artifactIntentClauses(prompt: string): string[] {
  return prompt
    .split(/[.\r\n。！？!?；;,，]+|(?:\bbut\b|\bhowever\b|但(?:是)?|而是|并(?:且)?)/iu)
    .map(clause => clause.trim())
    .filter(Boolean);
}

function hasExplicitArtifactIntent(prompt: string, target: RegExp): boolean {
  return artifactIntentClauses(prompt).some(clause => {
    if (NON_CURRENT_CONTEXT.test(clause) && !CURRENT_SCOPE_CONTEXT.test(clause)) return false;
    return [...clause.matchAll(target)].some(match => {
      const targetIndex = match.index ?? 0;
      const prefix = clause.slice(Math.max(0, targetIndex - 64), targetIndex);
      const actions = [...prefix.matchAll(ARTIFACT_ACTION)];
      const action = actions.at(-1);
      if (!action || action.index === undefined) return false;
      const actionContext = prefix.slice(Math.max(0, action.index - 16));
      return !NEGATED_OUTPUT_CONTEXT.test(actionContext);
    });
  });
}

export function resolveArtifactRequestType(prompt: string): ArtifactType | null {
  const presentation = hasExplicitArtifactIntent(prompt, PRESENTATION_TARGET);
  const architectureDocument = hasExplicitArtifactIntent(prompt, ARCHITECTURE_DOCUMENT_TARGET);
  if (presentation === architectureDocument) return null;
  return presentation ? "pptx" : "markdown";
}

export interface PreparedArtifact {
  artifactId: string;
  type: ArtifactType;
  requestPath: string;
  specPath: string;
  request: ArtifactGenerationRequest;
}

export interface ExtractedPresentationEnvelope {
  markdown: string;
  displayText: string;
}

export interface ArtifactStorageReconciliation {
  removedFiles: number;
  invalidReadyArtifacts: number;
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
    mkdirSync(this.requestRoot, { recursive: true });
    this.startupReconciliation = this.reconcileStorage();
  }

  reconcileStorage(): ArtifactStorageReconciliation {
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
    return type ? this.prepare(conversationId, turnId, type, sourceAttachmentIds) : null;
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
    if (previous?.status === "ready") {
      const failed = this.database.updateArtifact(previous.id, {
        status: "failed",
        verificationStatus: "failed",
        error: "Artifact candidate was rejected by Mission verification and superseded by a repair turn.",
      }, ["ready"]);
      if (!failed) throw new Error("Artifact candidate changed while preparing its repair successor");
      this.publish(failed);
    }
    return this.prepare(conversationId, turnId, type, sourceAttachmentIds);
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
    const specPath = join(this.requestRoot, `${turnId}.${type === "pptx" ? "presentation" : "architecture"}.md`);
    writeFileSync(requestPath, `${JSON.stringify(request)}\n`, { encoding: "utf8", mode: 0o600 });
    const plannedFilename = type === "pptx" ? "presentation.pptx" : "architecture-document.md";
    const planned = assertArtifactPath(this.root, join(this.root, conversationId, artifactId, plannedFilename));
    const record = this.database.createArtifact({
      id: artifactId,
      conversationId,
      turnId,
      type,
      filename: plannedFilename,
      absolutePath: planned,
      mimeType: type === "pptx" ? PPTX_MIME : MARKDOWN_MIME,
      sourceAttachmentIds: authoritativeSourceIds,
    });
    this.publish(record);
    return { artifactId, type, requestPath, specPath, request };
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
  ): Promise<{ record: ArtifactRecord; displayText: string }> {
    let generatedPath: string | null = null;
    let verificationOwned = false;
    try {
      this.beginVerification(prepared);
      verificationOwned = true;
      if (prepared.type === "markdown") return this.finishMarkdownFromAssistant(prepared, assistantText);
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

  private finishMarkdownFromAssistant(
    prepared: PreparedArtifact,
    assistantText: string,
  ): { record: ArtifactRecord; displayText: string } {
    const parsed = validateArchitectureMarkdown(assistantText);
    const filename = architectureDocumentFilename(parsed.title);
    const directory = assertArtifactPath(this.root, join(this.root, prepared.request.conversationId, prepared.artifactId));
    mkdirSync(directory, { recursive: true });
    const absolutePath = assertArtifactPath(this.root, resolve(directory, filename));
    const temporaryPath = assertArtifactPath(this.root, resolve(directory, `.${filename}.${prepared.request.nonce}.tmp`));
    try {
      writeFileSync(temporaryPath, parsed.markdown, { encoding: "utf8", mode: 0o600, flag: "wx" });
      renameSync(temporaryPath, absolutePath);
      const readback = validateArchitectureMarkdown(readFileSync(absolutePath, "utf8"));
      if (readback.validation.sha256 !== parsed.validation.sha256
        || readback.validation.sizeBytes !== parsed.validation.sizeBytes) {
        throw new Error("Architecture document failed deterministic UTF-8 readback validation");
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
      return { record, displayText: `Markdown 架构文档已生成：${filename}` };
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
    const { absolutePath: _path, ...publicRecord } = record;
    return { ...publicRecord, exists: available };
  }

  fileBytes(record: ArtifactRecord): Uint8Array {
    this.assertRegisteredPath(record);
    if (record.status !== "ready" || !existsSync(record.absolutePath)) throw new Error("Artifact file is unavailable");
    const bytes = readFileSync(record.absolutePath);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (record.sizeBytes === null || record.sha256 === null
      || bytes.byteLength !== record.sizeBytes || sha256 !== record.sha256) {
      try { unlinkSync(record.absolutePath); } catch {}
      const failed = this.database.updateArtifact(record.id, {
        status: "failed",
        verificationStatus: "failed",
        error: "Artifact download revalidation did not match the registered bytes.",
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
    const validExtension = record.type === "pptx" ? actual.toLowerCase().endsWith(".pptx")
      : record.type === "markdown" && actual.toLowerCase().endsWith(".md");
    if (dirname(actual) !== owner || !validExtension) throw new Error("Artifact registry path is invalid");
  }
}
