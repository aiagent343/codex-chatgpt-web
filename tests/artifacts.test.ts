import { afterEach, describe, expect, test } from "bun:test";
import { Database as BunDatabase } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ARTIFACT_RESULT_PREFIX, parseArtifactResult } from "../src/artifacts/cli";
import { generatePptx, powerPointComAvailable, PPTX_MIME, validatePptx } from "../src/artifacts/pptx";
import { parsePresentationMarkdown, presentationFilename } from "../src/artifacts/semantic-presentation";
import { architectureDocumentFilename, MARKDOWN_MIME, validateArchitectureMarkdown,
  validateExactSourceMarkdownBytes, validateMarkdownArtifact } from "../src/artifacts/semantic-document";
import type { ArtifactGenerationResult } from "../src/artifacts/types";
import {
  ArtifactService,
  exactMarkdownSourceBindingRequired,
  extractPresentationEnvelope,
  resolveExactMarkdownSourceBinding,
  type ExactMarkdownSourceBinding,
  type ExactMarkdownSourceCandidate,
} from "../src/workbench/artifacts";
import { AttachmentService } from "../src/workbench/attachments";
import { WorkbenchDatabase } from "../src/workbench/database";
import type { MissionAcceptanceContract } from "../src/workbench/mission/acceptance";
import type { MissionOperationRecord, MissionRecord } from "../src/workbench/mission/types";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function root(): string {
  const path = mkdtempSync(join(tmpdir(), "zhiluopan-artifact-test-"));
  roots.push(path);
  return path;
}

function markdown(slides = 10): string {
  return [
    "# 智罗盘AI：PowerShell 助手升级方案",
    "Subtitle: 可编辑、可验证、可持续交付",
    ...Array.from({ length: slides }, (_, index) => [
      `## 第 ${index + 1} 页：结论 ${index + 1}`,
      "- 中文、English 与 PowerShell $_ 保持完整",
      "- 路径 C:\\Tools\\repos 与引号 \"text\" 不需要代码转义",
      "- 每页只表达一个核心判断",
    ].join("\n")),
  ].join("\n\n");
}

function architectureMarkdown(): string {
  return `# 智罗盘AI 架构设计

## 目标与范围
Codex Harness 是唯一语义 Agent。

## 系统组件
Workbench、Runtime 与 Browser Provider 分层运行。

## 数据流与接口
Turn 进入 Harness，工具结果持久化后再交给模型继续推理。

## 安全与权限
Browser ChatGPT 只提供模型能力，不能决定工具授权。

## 可靠性与恢复
Mission 从 checkpoint 在同一 thread 恢复，不重复不可重放 operation。

## 测试与验收
确定性 oracle 与独立 verifier 必须同时通过。
`;
}

function r0cMarkdown(newline = "\n", bom = ""): string {
  return bom + [
    "# 智罗盘AI R0C 可用版验收",
    "",
    "## 交付",
    "本次任务只在隔离目录创建这一份 Markdown 产物。",
    "",
    "## 架构",
    "Codex Harness 是唯一语义 Agent；Browser ChatGPT 仅作为模型 Provider；SQLite 与 managed storage 保持权威。",
    "",
    "## 可靠性",
    "任务只执行一次文件变更；禁止重复派发和盲目重放未知副作用，FALSE_SUCCESS=0。",
    "",
    "## 测试与验收",
    "源文件、Artifact Ledger 与下载字节的 SHA-256 必须一致。",
    "",
  ].join(newline);
}

function realCwdAcceptanceMarkdown(): string {
  return `# 智罗盘AI 真实 CWD 验收

## 工作目录
本次唯一产物必须创建在 Workbench 已配置的真实 Windows 工作目录。

## 输入隔离
桌面 Known Folder 中的只读来源目录不得成为工作目录，也不得被读取或修改。

## 执行
Codex Harness 使用一次原生 apply_patch 完成文件变更；Browser ChatGPT 仅提供模型输出。

## 验收
源文件、Artifact Ledger 与下载字节必须完全一致，且不得重复派发、重放或产生第二个副作用。
`;
}

function exactBinding(sourcePath: string, workspaceRoot: string, bytes = readFileSync(sourcePath)): ExactMarkdownSourceBinding {
  return {
    sourcePath,
    workspaceRoot,
    expectedFilename: sourcePath.split(/[\\/]/).at(-1)!,
    expectedSizeBytes: bytes.byteLength,
    expectedSha256: createHash("sha256").update(bytes).digest("hex"),
    artifactMissionId: "artifact-mission",
    sourceMissionId: "source-mission",
    sourceAttemptId: "source-attempt",
    operationId: "source-operation",
  };
}

function conversation(database: WorkbenchDatabase, id?: string) {
  return database.createConversation({ id, cwd: process.cwd(), model: "chatgpt-web/medium", effort: "high" });
}

function marker(result: ArtifactGenerationResult): string {
  return `${ARTIFACT_RESULT_PREFIX}${Buffer.from(JSON.stringify(result)).toString("base64url")}`;
}

describe("PPTX artifact generation", () => {
  test("extracts exactly one nonce-bound semantic envelope without altering its Markdown", () => {
    const nonce = "artifactNonce_1234567890_artifactNonce";
    const markdown = "# 标题\r\n\r\n## 页面\r\n- 引号 \\\"、反斜杠 \\\\ 与中文";
    const extracted = extractPresentationEnvelope(
      `交付说明\n[[[ZHILUOPAN_PPTX_SPEC_BEGIN:${nonce}]]]\n${markdown}\n[[[ZHILUOPAN_PPTX_SPEC_END:${nonce}]]]\n请下载文件。`,
      nonce,
    );
    expect(extracted.markdown).toBe(markdown);
    expect(extracted.displayText).toBe("交付说明\n\n请下载文件。");
    expect(extractPresentationEnvelope(extracted.markdown, nonce)).toEqual({ markdown, displayText: "" });
    expect(() => extractPresentationEnvelope(
      `[[[ZHILUOPAN_PPTX_SPEC_BEGIN:${nonce}]]]\n${markdown}`, nonce,
    )).toThrow("invalid PPTX semantic envelope");
    expect(() => extractPresentationEnvelope(
      `[[[ZHILUOPAN_PPTX_SPEC_BEGIN:wrong]]]\nx\n[[[ZHILUOPAN_PPTX_SPEC_END:wrong]]]`, nonce,
    )).toThrow("invalid PPTX semantic envelope");
  });

  test("parses Unicode semantic Markdown without source-code indentation", () => {
    const spec = parsePresentationMarkdown(markdown());
    expect(spec.title).toContain("智罗盘AI");
    expect(spec.slides).toHaveLength(10);
    expect(spec.slides[0]!.bullets[0]).toContain("PowerShell $_");
    expect(presentationFilename(spec.title)).toEndWith(".pptx");
  });

  test("deterministically parses strict unmarked three-paragraph slide blocks", () => {
    const spec = parsePresentationMarkdown([
      "智罗盘AI 产品方案", "", "Subtitle: 稳定交付", "",
      "故障根因", "", "模型生成的代码缺少缩进", "", "传输链路逐字符保持", "",
      "产品边界", "", "模型负责语义", "", "程序负责序列化",
      "交付验证", "", "生成结果必须可重新打开", "", "文件哈希必须可审计",
    ].join("\n"));
    expect(spec).toEqual({
      title: "智罗盘AI 产品方案",
      subtitle: "稳定交付",
      slides: [
        { title: "故障根因", bullets: ["模型生成的代码缺少缩进", "传输链路逐字符保持"] },
        { title: "产品边界", bullets: ["模型负责语义", "程序负责序列化"] },
        { title: "交付验证", bullets: ["生成结果必须可重新打开", "文件哈希必须可审计"] },
      ],
    });
    expect(parsePresentationMarkdown("标题\n\n页面一\n\n一个要点\n\n页面二\n\n另一个要点").slides).toEqual([
      { title: "页面一", bullets: ["一个要点"] },
      { title: "页面二", bullets: ["另一个要点"] },
    ]);
    expect(() => parsePresentationMarkdown([
      "标题", "", "页面一", "", "要点一", "", "要点二", "", "页面二", "", "要点三", "", "要点四",
    ].join("\n"))).toThrow("unambiguous");
  });

  test("parses the DOM-stable eleven-page title-plus-point format without ambiguity", () => {
    const raw = [
      "智罗盘AI Artifact 方案",
      "Subtitle: 确定性交付",
      ...Array.from({ length: 11 }, (_, index) => [
        `第 ${index + 1} 页标题`,
        `第 ${index + 1} 页的完整关键观点`,
      ]).flat(),
    ].join("\n\n");
    const spec = parsePresentationMarkdown(raw);
    expect(spec.slides).toHaveLength(11);
    expect(spec.slides[10]).toEqual({ title: "第 11 页标题", bullets: ["第 11 页的完整关键观点"] });
  });

  test("generates an editable 11-slide PPTX with the isolated fallback", async () => {
    const output = join(root(), "中文演示文稿.pptx");
    const outcome = await generatePptx(parsePresentationMarkdown(markdown()), output, {
      backend: "pptxgenjs",
      validateWithCom: false,
    });
    expect(outcome.backend).toBe("pptxgenjs");
    expect(outcome.validation.slideCount).toBe(11);
    expect(outcome.validation.zipValid).toBe(true);
    expect(outcome.validation.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(validatePptx(output).slideCount).toBe(11);
  });

  test("auto backend falls back when the COM helper is unavailable", async () => {
    const output = join(root(), "fallback.pptx");
    const outcome = await generatePptx(parsePresentationMarkdown(markdown(2)), output, {
      backend: "auto",
      helperPath: join(root(), "missing-helper.ps1"),
      validateWithCom: false,
    });
    expect(outcome.backend).toBe("pptxgenjs");
    expect(outcome.validation.slideCount).toBe(3);
  });

  test("uses the fixed PowerPoint COM helper and reopens the result when available", async () => {
    if (!powerPointComAvailable()) return;
    const output = join(root(), "powerpoint-com.pptx");
    const outcome = await generatePptx(parsePresentationMarkdown(markdown(2)), output, {
      backend: "powerpoint-com",
      validateWithCom: true,
    });
    expect(outcome.backend).toBe("powerpoint-com");
    expect(outcome.validation).toMatchObject({ slideCount: 3, zipValid: true, comReopenValid: true });
  }, 60_000);

  test("rejects malformed or empty semantic specs", () => {
    expect(() => parsePresentationMarkdown("no headings")).toThrow("needs Markdown headings");
    expect(() => parsePresentationMarkdown("# Deck only")).toThrow("content slides");
    expect(parseArtifactResult("not a marker")).toBeNull();
  });
});

describe("Markdown architecture artifact generation", () => {
  test("publishes committed artifact lifecycle transitions with source attachment lineage", async () => {
    const data = root();
    const database = new WorkbenchDatabase(join(data, "workbench.sqlite"));
    const owner = conversation(database);
    const service = new ArtifactService(database, join(data, "artifacts"));
    const attachments = new AttachmentService(database, join(data, "attachments"));
    const source = attachments.store({
      conversationId: owner.id,
      filename: "source.md",
      bytes: new TextEncoder().encode("# Source\n\nDurable input."),
    });
    database.appendMessageWithAttachments(owner.id, "Use the source", [source.id], { attachments: [] });
    const observed: Array<{ status: string; sourceAttachmentIds: string[] }> = [];
    const unsubscribe = service.subscribe(owner.id, artifact => {
      observed.push({ status: artifact.status, sourceAttachmentIds: artifact.sourceAttachmentIds });
    });

    const prepared = service.prepare(owner.id, crypto.randomUUID(), "markdown", [source.id]);
    const completed = await service.finishFromAssistant(prepared, architectureMarkdown());
    service.remove(owner.id, completed.record.id);
    unsubscribe();

    expect(observed.map(event => event.status)).toEqual(["generating", "verifying", "ready", "removed"]);
    expect(observed.every(event => event.sourceAttachmentIds[0] === source.id)).toBe(true);
    database.close();
  });

  test("repair supersedes the rejected ready artifact and preserves source attachment lineage", async () => {
    const data = root();
    const database = new WorkbenchDatabase(join(data, "workbench.sqlite"));
    const owner = conversation(database);
    const service = new ArtifactService(database, join(data, "artifacts"));
    const attachments = new AttachmentService(database, join(data, "attachments"));
    const source = attachments.store({ conversationId: owner.id, filename: "source.txt",
      bytes: new TextEncoder().encode("authoritative source") });
    database.appendMessageWithAttachments(owner.id, "Create a Markdown architecture document", [source.id],
      { attachments: [] });
    const original = service.prepare(owner.id, crypto.randomUUID(), "markdown", [source.id]);
    await service.finishFromAssistant(original, architectureMarkdown());

    const repair = service.prepareRepairForPrompt(owner.id, crypto.randomUUID(),
      "Create a Markdown architecture document", original.artifactId)!;

    expect(database.getArtifact(original.artifactId)).toMatchObject({
      status: "failed", verificationStatus: "failed",
    });
    expect(database.getArtifact(repair.artifactId)).toMatchObject({
      status: "generating", sourceAttachmentIds: [source.id],
    });
    database.close();
  });

  test("resolves one explicit output contract instead of treating PPTX mentions as intent", () => {
    const data = root();
    const database = new WorkbenchDatabase(join(data, "workbench.sqlite"));
    const service = new ArtifactService(database, join(data, "artifacts"));
    expect(service.requestType(
      "历史失败示例：生成 PPTX。现在请生成一份 Markdown 架构文档并给我下载，本次不要 PPTX。",
    )).toBe("markdown");
    expect(service.requestType(
      "请创建系统架构文档。PPTX 只是反例和旧证据，不是本次交付格式。",
    )).toBe("markdown");
    expect(service.requestType(
      "Previous evidence mentioned: create a PPTX. This time, create an architecture document for download.",
    )).toBe("markdown");
    expect(service.requestType(
      "Unknown history mentioned create a PPTX. Create an architecture document for download.",
    )).toBe("markdown");
    expect(service.requestType([
      "Historical failure evidence once said ‘create a PPTX presentation’; that is only a historical counterexample.",
      "The current request explicitly requires Markdown and explicitly forbids PPTX, slides, and presentations.",
      "Your assistant final itself must be the complete Markdown architecture document.",
    ].join("\n\n"))).toBe("markdown");
    expect(service.requestType("请生成一份 PPTX 演示文稿并给我下载")).toBe("pptx");
    expect(service.requestType("Please create a notable PPTX presentation")).toBe("pptx");
    expect(service.requestType("不要生成 PPTX，只检查现有架构文档是否完整")).toBeNull();
    expect(service.requestType("请同时生成 PPTX 和一份架构文档")).toBeNull();
    database.close();
  });

  test("validates required architecture sections and derives a safe filename", () => {
    const parsed = validateArchitectureMarkdown(architectureMarkdown());
    expect(parsed.validation.architectureSections).toEqual([
      "scope", "components", "data-flow", "security", "reliability", "verification",
    ]);
    expect(parsed.validation.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(architectureDocumentFilename(parsed.title)).toBe("智罗盘AI_架构设计.md");
    expect(() => validateArchitectureMarkdown("# 标题\n\n## 只有一节\n内容")).toThrow("six level-2 sections");
  });

  test("accepts the byte-exact R0C release record without weakening architecture validation", () => {
    const r0c = [
      "# 智罗盘AI R0C 可用版验收",
      "",
      "## 交付",
      "本次任务只在隔离目录创建这一份 Markdown 产物。",
      "",
      "## 架构",
      "Codex Harness 是唯一语义 Agent；Browser ChatGPT 仅作为模型 Provider；SQLite 与 managed storage 保持权威。",
      "",
      "## 可靠性",
      "任务只执行一次文件变更；禁止重复派发和盲目重放未知副作用，FALSE_SUCCESS=0。",
      "",
      "## 测试与验收",
      "源文件、Artifact Ledger 与下载字节的 SHA-256 必须一致。",
      "",
    ].join("\n");
    const parsed = validateMarkdownArtifact(r0c);
    expect(parsed.validation).toMatchObject({ documentKind: "release-acceptance",
      architectureSections: ["delivery", "architecture", "reliability", "verification"] });
    expect(() => validateArchitectureMarkdown(r0c)).toThrow("six level-2 sections");
    expect(() => validateMarkdownArtifact("# 普通文档\n\n## 交付\n内容\n\n## 架构\n内容\n\n## 可靠性\n内容\n\n## 测试与验收\n内容"))
      .toThrow("six level-2 sections");
  });

  test("validates ordinary exact-source Markdown bytes without applying architecture taxonomy", () => {
    const source = Buffer.from(realCwdAcceptanceMarkdown(), "utf8");
    const validation = validateExactSourceMarkdownBytes(source);
    expect(source.byteLength).toBe(509);
    expect(validation).toMatchObject({
      sizeBytes: 509,
      sha256: "d3be08516dd57863892bac2bac70d7c842cc27a83e3a548ee7c3b0aa18aadb47",
      headingCount: 5,
      architectureSections: [],
      documentKind: "exact-source",
      utf8ReadbackValid: true,
    });
    expect(() => validateMarkdownArtifact(source.toString("utf8")))
      .toThrow("missing required section groups: delivery, architecture, reliability");

    const crlfBom = Buffer.from(`\uFEFF${realCwdAcceptanceMarkdown().replace(/\n/g, "\r\n")}`, "utf8");
    expect(validateExactSourceMarkdownBytes(crlfBom)).toMatchObject({
      sizeBytes: crlfBom.byteLength,
      documentKind: "exact-source",
      utf8ReadbackValid: true,
    });
    expect(() => validateExactSourceMarkdownBytes(Buffer.alloc(0))).toThrow("1 to");
    expect(() => validateExactSourceMarkdownBytes(Buffer.from(" \r\n\t"))).toThrow("must not be empty");
    expect(() => validateExactSourceMarkdownBytes(Buffer.from("# title\0body"))).toThrow("NUL");
    expect(() => validateExactSourceMarkdownBytes(Buffer.from([0xc3, 0x28]))).toThrow("valid UTF-8");
    expect(() => validateExactSourceMarkdownBytes(Buffer.alloc(512 * 1024 + 1, 0x61))).toThrow("1 to");
  });

  test("registers the R0C real-CWD exact source verbatim while generated Markdown remains strict", async () => {
    const data = root();
    const workspace = join(data, "fixture");
    mkdirSync(workspace);
    const filename = "P4_REAL_CWD_ACCEPTANCE_7044887_R1.md";
    const sourcePath = join(workspace, filename);
    const source = realCwdAcceptanceMarkdown();
    writeFileSync(sourcePath, source, "utf8");
    const database = new WorkbenchDatabase(join(data, "workbench.sqlite"));
    const owner = database.createConversation({ cwd: workspace, model: "chatgpt-web/high", effort: "high" });
    const service = new ArtifactService(database, join(data, "artifacts"));
    const prepared = service.prepare(owner.id, crypto.randomUUID(), "markdown");
    const browserFinal = source.replace(/^(## .+)$/gm, "$1\n").replace(/\n$/, "");
    const completed = await service.finishFromAssistant(prepared, browserFinal, exactBinding(sourcePath, workspace));
    const managed = Buffer.from(service.fileBytes(completed.record));

    expect(completed.record).toMatchObject({
      filename,
      status: "ready",
      backend: "exact-source-copy",
      generator: "exact-source-copy",
      parser: "exact-source-markdown",
      parserVersion: "1",
      sizeBytes: 509,
      sha256: "d3be08516dd57863892bac2bac70d7c842cc27a83e3a548ee7c3b0aa18aadb47",
    });
    expect(managed.equals(Buffer.from(source))).toBe(true);

    const generated = service.prepare(owner.id, crypto.randomUUID(), "markdown");
    await expect(service.finishFromAssistant(generated, source)).rejects
      .toThrow("missing required section groups: delivery, architecture, reliability");
    expect(database.getArtifact(generated.artifactId)).toMatchObject({ status: "failed" });
    database.close();
  });

  test("registers and reads back the byte-exact R0C release record through the Artifact service", async () => {
    const data = root();
    const database = new WorkbenchDatabase(join(data, "workbench.sqlite"));
    const owner = conversation(database);
    const service = new ArtifactService(database, join(data, "artifacts"));
    const r0c = [
      "# 智罗盘AI R0C 可用版验收",
      "",
      "## 交付",
      "本次任务只在隔离目录创建这一份 Markdown 产物。",
      "",
      "## 架构",
      "Codex Harness 是唯一语义 Agent；Browser ChatGPT 仅作为模型 Provider；SQLite 与 managed storage 保持权威。",
      "",
      "## 可靠性",
      "任务只执行一次文件变更；禁止重复派发和盲目重放未知副作用，FALSE_SUCCESS=0。",
      "",
      "## 测试与验收",
      "源文件、Artifact Ledger 与下载字节的 SHA-256 必须一致。",
      "",
    ].join("\n");
    const prepared = service.prepare(owner.id, crypto.randomUUID(), "markdown");
    const completed = await service.finishFromAssistant(prepared, r0c);
    const bytes = service.fileBytes(completed.record);

    expect(completed.record).toMatchObject({ type: "markdown", status: "ready",
      backend: "deterministic-markdown", verificationStatus: "passed" });
    expect(Buffer.from(bytes).toString("utf8")).toBe(r0c);
    expect(completed.record.sha256).not.toBeNull();
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(completed.record.sha256!);
    expect(database.listArtifacts(owner.id).filter(value => value.status === "ready")).toHaveLength(1);
    database.close();
  });

  test("binds R0C final-only Artifact bytes to the one trusted exact source operation", async () => {
    const data = root();
    const workspace = join(data, "fixture");
    mkdirSync(workspace);
    const filename = "R0C_USABLE_RELEASE_ACCEPTANCE_8DBDE84_R8.md";
    const sourcePath = join(workspace, filename);
    const source = r0cMarkdown();
    writeFileSync(sourcePath, source, "utf8");
    const database = new WorkbenchDatabase(join(data, "workbench.sqlite"));
    const owner = database.createConversation({ cwd: workspace, model: "chatgpt-web/medium", effort: "high" });
    const service = new ArtifactService(database, join(data, "artifacts"));
    const prepared = service.prepare(owner.id, crypto.randomUUID(), "markdown");
    const browserFinal = source.replace(/^(## .+)$/gm, "$1\n");
    const completed = await service.finishFromAssistant(prepared, browserFinal, exactBinding(sourcePath, workspace));
    const managed = readFileSync(completed.record.absolutePath);

    expect(Buffer.byteLength(source)).toBe(456);
    expect(completed.record).toMatchObject({
      filename,
      status: "ready",
      backend: "exact-source-copy",
      generator: "exact-source-copy",
      sizeBytes: 456,
      sha256: "db58e5611646c773e1c83bc1b1a3c7370d20cdbb240e4610b73fbe4750dc9f68",
      lineage: {
        missionId: "source-mission",
        attemptId: "source-attempt",
        operationId: "source-operation",
        sourcePath,
        sourceFilename: filename,
      },
    });
    expect(managed.equals(Buffer.from(source))).toBe(true);
    expect(Buffer.from(service.fileBytes(completed.record)).equals(Buffer.from(source))).toBe(true);
    expect(service.toPublic(completed.record).lineage).not.toHaveProperty("sourcePath");
    expect(readFileSync(completed.record.absolutePath, "utf8")).not.toContain("## 交付\n\n");
    database.close();
  });

  test("idempotently reuses one R9 exact-source Artifact across final continuation and repair", async () => {
    const data = root();
    const workspace = join(data, "fixture");
    mkdirSync(workspace);
    const filename = "R0C_USABLE_RELEASE_ACCEPTANCE_85C8860_R9.md";
    const sourcePath = join(workspace, filename);
    const source = r0cMarkdown();
    writeFileSync(sourcePath, source, "utf8");
    const database = new WorkbenchDatabase(join(data, "workbench.sqlite"));
    const owner = database.createConversation({ cwd: workspace, model: "chatgpt-web/medium", effort: "high" });
    const service = new ArtifactService(database, join(data, "artifacts"));
    const binding = { ...exactBinding(sourcePath, workspace), artifactMissionId: "r9-mission",
      sourceMissionId: "r9-mission", sourceAttemptId: "r9-attempt", operationId: "r9-operation" };

    const primary = service.prepare(owner.id, "r9-primary", "markdown");
    const authoritative = await service.finishFromAssistant(primary, source, binding);
    const continuation = service.prepare(owner.id, "r9-final-continuation", "markdown");
    const continued = await service.finishFromAssistant(continuation, source, binding);
    const repair = service.prepareRepairForPrompt(owner.id, "r9-repair",
      "请生成 Markdown 架构文档", authoritative.record.id)!;
    const repaired = await service.finishFromAssistant(repair, source, binding);

    expect(continued.record.id).toBe(authoritative.record.id);
    expect(repaired.record.id).toBe(authoritative.record.id);
    expect(database.getArtifact(authoritative.record.id)).toMatchObject({ status: "ready",
      verificationStatus: "passed", generator: "exact-source-copy" });
    expect(database.getArtifact(continuation.artifactId)).toMatchObject({ status: "failed",
      error: expect.stringContaining(`Reused authoritative exact-source Artifact ${authoritative.record.id}`) });
    expect(database.getArtifact(repair.artifactId)).toMatchObject({ status: "failed",
      error: expect.stringContaining(`Reused authoritative exact-source Artifact ${authoritative.record.id}`) });
    expect(database.listArtifacts(owner.id).filter(value => value.status === "ready")).toHaveLength(1);
    expect(Buffer.from(service.fileBytes(authoritative.record)).equals(Buffer.from(source))).toBe(true);
    expect(database.getMeta("artifact_idempotency_schema_version")).toBe("1");
    database.close();
  });

  test("fails closed on an active exact-source race and permits distinct Mission lineages", async () => {
    const data = root();
    const workspace = join(data, "fixture");
    mkdirSync(workspace);
    const sourcePath = join(workspace, "race.md");
    writeFileSync(sourcePath, r0cMarkdown(), "utf8");
    const database = new WorkbenchDatabase(join(data, "workbench.sqlite"));
    const owner = database.createConversation({ cwd: workspace, model: "chatgpt-web/medium", effort: "high" });
    const service = new ArtifactService(database, join(data, "artifacts"));
    const first = service.prepare(owner.id, "race-first", "markdown");
    const second = service.prepare(owner.id, "race-second", "markdown");
    database.updateArtifact(first.artifactId, { status: "verifying" }, ["generating"]);
    database.updateArtifact(second.artifactId, { status: "verifying" }, ["generating"]);
    const key = "a".repeat(64);
    const lineage = { conversationId: owner.id, turnId: first.request.turnId,
      artifactMissionId: "mission-a", missionId: "mission-a", attemptId: "attempt-a",
      operationId: "operation-a", sourcePath, sourceFilename: "race.md",
      sourceSizeBytes: readFileSync(sourcePath).byteLength,
      sourceSha256: createHash("sha256").update(readFileSync(sourcePath)).digest("hex") };
    expect(database.claimExactSourceArtifact({ artifactId: first.artifactId, exactSourceKey: key, lineage }))
      .toMatchObject({ disposition: "CLAIMED", record: { id: first.artifactId } });
    expect(database.claimExactSourceArtifact({ artifactId: second.artifactId, exactSourceKey: key,
      lineage: { ...lineage, turnId: second.request.turnId } }))
      .toMatchObject({ disposition: "CONFLICT_ACTIVE", record: { id: first.artifactId } });
    database.updateArtifact(first.artifactId, { status: "failed", verificationStatus: "failed" }, ["verifying"]);
    expect(database.claimExactSourceArtifact({ artifactId: second.artifactId, exactSourceKey: key,
      lineage: { ...lineage, turnId: second.request.turnId } }))
      .toMatchObject({ disposition: "CLAIMED", record: { id: second.artifactId } });

    const missionA = service.prepare(owner.id, "mission-a-final", "markdown");
    const readyA = await service.finishFromAssistant(missionA, r0cMarkdown(), {
      ...exactBinding(sourcePath, workspace), artifactMissionId: "mission-a", operationId: "operation-a-ready",
    });
    const missionB = service.prepare(owner.id, "mission-b-final", "markdown");
    const readyB = await service.finishFromAssistant(missionB, r0cMarkdown(), {
      ...exactBinding(sourcePath, workspace), artifactMissionId: "mission-b", operationId: "operation-a-ready",
    });
    expect(readyB.record.id).not.toBe(readyA.record.id);
    expect(database.listArtifacts(owner.id).filter(value => value.status === "ready")).toHaveLength(2);
    database.close();
  });

  test("releases an interrupted exact-source claim only after restart reconciliation", () => {
    const data = root();
    const databasePath = join(data, "workbench.sqlite");
    let database = new WorkbenchDatabase(databasePath);
    const owner = conversation(database);
    const firstId = crypto.randomUUID();
    database.createArtifact({ id: firstId, conversationId: owner.id, turnId: "crash-first", type: "markdown",
      filename: "crash.md", absolutePath: join(data, "artifacts", owner.id, firstId, "crash.md"),
      mimeType: MARKDOWN_MIME });
    database.updateArtifact(firstId, { status: "verifying" }, ["generating"]);
    const key = "b".repeat(64);
    const lineage = { conversationId: owner.id, turnId: "crash-first", artifactMissionId: "crash-mission",
      missionId: "crash-mission", attemptId: "crash-attempt", operationId: "crash-operation" };
    expect(database.claimExactSourceArtifact({ artifactId: firstId, exactSourceKey: key, lineage }))
      .toMatchObject({ disposition: "CLAIMED" });
    database.close();

    database = new WorkbenchDatabase(databasePath);
    expect(database.getArtifact(firstId)).toMatchObject({ status: "failed", verificationStatus: "failed" });
    const retryId = crypto.randomUUID();
    database.createArtifact({ id: retryId, conversationId: owner.id, turnId: "crash-retry", type: "markdown",
      filename: "crash.md", absolutePath: join(data, "artifacts", owner.id, retryId, "crash.md"),
      mimeType: MARKDOWN_MIME });
    database.updateArtifact(retryId, { status: "verifying" }, ["generating"]);
    expect(database.claimExactSourceArtifact({ artifactId: retryId, exactSourceKey: key,
      lineage: { ...lineage, turnId: "crash-retry" } }))
      .toMatchObject({ disposition: "CLAIMED", record: { id: retryId } });
    database.close();
  });

  test("preserves exact UTF-8 Markdown variants and fails closed if source binding changes", async () => {
    const data = root();
    const workspace = join(data, "fixture");
    mkdirSync(workspace);
    const database = new WorkbenchDatabase(join(data, "workbench.sqlite"));
    const owner = database.createConversation({ cwd: workspace, model: "chatgpt-web/medium", effort: "high" });
    const service = new ArtifactService(database, join(data, "artifacts"));
    const variants = [
      r0cMarkdown("\n"),
      `${r0cMarkdown("\n")}\n`,
      r0cMarkdown("\r\n"),
      r0cMarkdown("\n", "\uFEFF"),
      r0cMarkdown("\n").replace("本次任务", "本次任务（Unicode：罗盘🧭）").replace("\n## 架构", "\n\n## 架构"),
    ];
    for (const [index, source] of variants.entries()) {
      const sourcePath = join(workspace, `exact-${index}.md`);
      writeFileSync(sourcePath, Buffer.from(source, "utf8"));
      const prepared = service.prepare(owner.id, crypto.randomUUID(), "markdown");
      const completed = await service.finishFromAssistant(prepared, architectureMarkdown(), exactBinding(sourcePath, workspace));
      expect(readFileSync(completed.record.absolutePath).equals(readFileSync(sourcePath))).toBe(true);
      expect(completed.record.filename).toBe(`exact-${index}.md`);
    }

    const changingPath = join(workspace, "changed.md");
    writeFileSync(changingPath, r0cMarkdown(), "utf8");
    const changingBinding = exactBinding(changingPath, workspace);
    writeFileSync(changingPath, `${r0cMarkdown()}\n`, "utf8");
    const changed = service.prepare(owner.id, crypto.randomUUID(), "markdown");
    await expect(service.finishFromAssistant(changed, architectureMarkdown(), changingBinding))
      .rejects.toThrow("source bytes changed");
    expect(database.getArtifact(changed.artifactId)).toMatchObject({ status: "failed", verificationStatus: "failed" });

    const outside = join(data, "outside.md");
    writeFileSync(outside, r0cMarkdown(), "utf8");
    const escaped = service.prepare(owner.id, crypto.randomUUID(), "markdown");
    await expect(service.finishFromAssistant(escaped, architectureMarkdown(), exactBinding(outside, workspace)))
      .rejects.toThrow("outside its workspace owner");

    const actualDirectory = join(workspace, "actual");
    const linkedDirectory = join(workspace, "linked");
    mkdirSync(actualDirectory);
    symlinkSync(actualDirectory, linkedDirectory, "junction");
    const linkedPath = join(linkedDirectory, "linked.md");
    writeFileSync(join(actualDirectory, "linked.md"), r0cMarkdown(), "utf8");
    const linked = service.prepare(owner.id, crypto.randomUUID(), "markdown");
    await expect(service.finishFromAssistant(linked, architectureMarkdown(), exactBinding(linkedPath, workspace)))
      .rejects.toThrow("unsafe path");

    const tamperPath = join(workspace, "tamper.md");
    writeFileSync(tamperPath, r0cMarkdown(), "utf8");
    const tamperPrepared = service.prepare(owner.id, crypto.randomUUID(), "markdown");
    const ready = await service.finishFromAssistant(tamperPrepared, architectureMarkdown(), exactBinding(tamperPath, workspace));
    writeFileSync(tamperPath, `${r0cMarkdown()}\n`, "utf8");
    expect(() => service.fileBytes(ready.record)).toThrow("registry revalidation");
    expect(database.getArtifact(ready.record.id)).toMatchObject({ status: "failed", verificationStatus: "failed" });
    expect(existsSync(ready.record.absolutePath)).toBe(false);
    database.close();
  });

  test("revalidates exact source binding across restart before exposing managed bytes", async () => {
    const data = root();
    const workspace = join(data, "fixture");
    const databasePath = join(data, "workbench.sqlite");
    const artifactRoot = join(data, "artifacts");
    mkdirSync(workspace);
    const sourcePath = join(workspace, "restart-exact.md");
    writeFileSync(sourcePath, r0cMarkdown(), "utf8");
    let database = new WorkbenchDatabase(databasePath);
    const owner = database.createConversation({ cwd: workspace, model: "chatgpt-web/medium", effort: "high" });
    let service = new ArtifactService(database, artifactRoot);
    const prepared = service.prepare(owner.id, crypto.randomUUID(), "markdown");
    const ready = await service.finishFromAssistant(prepared, architectureMarkdown(), exactBinding(sourcePath, workspace));
    database.close();

    database = new WorkbenchDatabase(databasePath);
    service = new ArtifactService(database, artifactRoot);
    expect(service.startupReconciliation.invalidReadyArtifacts).toBe(0);
    expect(database.getArtifact(ready.record.id)).toMatchObject({ status: "ready", generator: "exact-source-copy" });
    database.close();

    writeFileSync(sourcePath, `${r0cMarkdown()}\n`, "utf8");
    database = new WorkbenchDatabase(databasePath);
    service = new ArtifactService(database, artifactRoot);
    expect(service.startupReconciliation.invalidReadyArtifacts).toBe(1);
    expect(database.getArtifact(ready.record.id)).toMatchObject({ status: "failed", verificationStatus: "failed" });
    expect(existsSync(ready.record.absolutePath)).toBe(false);
    database.close();
  });

  test("selects exact R0C source only for a unique trusted current or final-only historical contract", () => {
    const data = root();
    const filename = "R0C_USABLE_RELEASE_ACCEPTANCE_8DBDE84_R8.md";
    const sourcePath = join(data, filename);
    const payload = r0cMarkdown();
    writeFileSync(sourcePath, payload, "utf8");
    const primaryGoal = `请使用恰好一次 file_change/apply_patch 创建 ${filename}，文件内容必须逐字等于下面文档。\n\n${payload}`;
    const gapGoal = `上一回合唯一 apply_patch 已成功。禁止调用任何工具。请只在 final 中逐字返回下面完整 Markdown。\n\n${payload}`;
    const mission = (id: string, goal: string, createdAt: string): MissionRecord => ({
      id, conversationId: "conversation", title: id, goal, acceptanceCriteria: null, status: "WAITING_USER",
      currentStepId: null, ownerInstanceId: null, leaseExpiresAt: null, fencingToken: 1, recoveryCount: 0,
      lastCheckpointSeq: 0, createdAt, startedAt: createdAt, updatedAt: createdAt, completedAt: null, version: 1,
    });
    const primary = mission("primary", primaryGoal, "2026-09-03T00:00:00.000Z");
    const gap = mission("gap", gapGoal, "2026-09-03T00:01:00.000Z");
    const contract: MissionAcceptanceContract = {
      schemaVersion: 1, contractVersion: 1, missionId: primary.id, originalUserRequest: primaryGoal,
      normalizedGoal: primaryGoal, createdAt: primary.createdAt,
      requirements: [{ requirementId: "file", description: "file", type: "FILE_EXISTS", required: true,
        verificationMode: "DETERMINISTIC", polarity: "POSITIVE", evidenceRefs: [], status: "PASS",
        expected: { path: sourcePath, resolvedAbsolutePath: sourcePath } }],
    };
    const operation: MissionOperationRecord = {
      id: "operation", missionId: primary.id, stepId: "step", attemptId: "attempt", operationKey: "key",
      toolName: "apply_patch", canonicalInputHash: "hash", safetyClass: "VERIFIABLE_SIDE_EFFECT", status: "COMPLETED",
      input: `*** Begin Patch\n*** Add File: ${filename}\n+${payload}\n*** End Patch`,
      output: "Success. Updated the following files", outputHash: null, expectedEffect: null,
      observedEffect: { changes: [{ path: sourcePath, kind: { type: "add" } }] },
      dispatchStartedAt: primary.createdAt, completedAt: primary.createdAt, createdAt: primary.createdAt,
      updatedAt: primary.createdAt, version: 1,
    };
    const candidates: ExactMarkdownSourceCandidate[] = [
      { mission: primary, contract, operations: [operation] },
      { mission: gap, contract: { ...contract, missionId: gap.id, requirements: [] }, operations: [] },
    ];
    expect(exactMarkdownSourceBindingRequired({ currentMissionId: gap.id, currentGoal: gap.goal, candidates })).toBe(true);
    expect(resolveExactMarkdownSourceBinding({ currentMissionId: gap.id, currentGoal: gap.goal,
      workspaceRoot: data, candidates })).toMatchObject({ sourcePath, sourceMissionId: primary.id, operationId: operation.id });
    expect(resolveExactMarkdownSourceBinding({ currentMissionId: gap.id, currentGoal: gap.goal,
      workspaceRoot: data, candidates: [{ mission: primary, contract,
        operations: [{ ...operation, observedEffect: { changes: [{ path: join(data, "other", filename) }] } }] }, candidates[1]!] }))
      .toBeNull();
    expect(resolveExactMarkdownSourceBinding({ currentMissionId: gap.id, currentGoal: gap.goal,
      workspaceRoot: data, candidates: [{ mission: primary, contract,
        operations: [{ ...operation, observedEffect: { changes: [
          { path: sourcePath }, { path: join(data, "unexpected.md") },
        ] } }] }, candidates[1]!] }))
      .toBeNull();
    const failed = [{ ...operation, output: "patch verification failed" }];
    expect(resolveExactMarkdownSourceBinding({ currentMissionId: gap.id, currentGoal: gap.goal,
      workspaceRoot: data, candidates: [{ mission: primary, contract, operations: failed }, candidates[1]!] })).toBeNull();
    expect(exactMarkdownSourceBindingRequired({ currentMissionId: gap.id,
      currentGoal: `请生成 Markdown 文档。\n\n${payload}`, candidates })).toBe(false);
  });

  test("atomically persists, hashes, reloads, and owns a Markdown artifact", async () => {
    const data = root();
    const databasePath = join(data, "workbench.sqlite");
    let database = new WorkbenchDatabase(databasePath);
    const owner = conversation(database);
    let service = new ArtifactService(database, join(data, "artifacts"));
    expect(service.requestType("检查现有架构文档是否完整")).toBeNull();
    expect(service.requestType("review the current architecture document")).toBeNull();
    expect(service.requestType("请生成一份架构文档并给我下载")).toBe("markdown");
    expect(service.requestType("create an architecture document for download")).toBe("markdown");
    const prepared = service.prepare(owner.id, crypto.randomUUID(), "markdown");
    const completed = await service.finishFromAssistant(prepared, architectureMarkdown());
    expect(completed.record).toMatchObject({ type: "markdown", status: "ready", mimeType: MARKDOWN_MIME,
      backend: "deterministic-markdown" });
    expect(readFileSync(completed.record.absolutePath, "utf8")).toBe(validateArchitectureMarkdown(architectureMarkdown()).markdown);
    expect(completed.record.sizeBytes).not.toBeNull();
    expect(service.fileBytes(completed.record).byteLength).toBe(completed.record.sizeBytes!);
    database.close();

    database = new WorkbenchDatabase(databasePath);
    service = new ArtifactService(database, join(data, "artifacts"));
    expect(service.listPublic(owner.id)[0]).toMatchObject({ type: "markdown", exists: true, status: "ready" });
    database.close();
  });

  test("rejects a concurrent second finalizer without overwriting the committed artifact", async () => {
    const data = root();
    const database = new WorkbenchDatabase(join(data, "workbench.sqlite"));
    const owner = conversation(database);
    const service = new ArtifactService(database, join(data, "artifacts"));
    const prepared = service.prepare(owner.id, crypto.randomUUID(), "markdown");
    const competingMarkdown = architectureMarkdown().replace("智罗盘AI 架构设计", "智罗盘AI 并发覆盖设计");

    const results = await Promise.allSettled([
      service.finishFromAssistant(prepared, architectureMarkdown()),
      service.finishFromAssistant(prepared, competingMarkdown),
    ]);

    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
    const committed = database.getArtifact(prepared.artifactId)!;
    expect(committed).toMatchObject({ status: "ready", verificationStatus: "passed" });
    const bytes = readFileSync(committed.absolutePath, "utf8");
    expect(committed.sha256).not.toBeNull();
    expect(validateArchitectureMarkdown(bytes).validation.sha256).toBe(committed.sha256!);
    database.close();
  });

  test("fails closed and removes bytes left by an interrupted verification", () => {
    const data = root();
    const databasePath = join(data, "workbench.sqlite");
    const artifactRoot = join(data, "artifacts");
    let database = new WorkbenchDatabase(databasePath);
    const owner = conversation(database);
    let service = new ArtifactService(database, artifactRoot);
    const prepared = service.prepare(owner.id, crypto.randomUUID(), "markdown");
    const partial = database.updateArtifact(prepared.artifactId, { status: "verifying" })!;
    mkdirSync(dirname(partial.absolutePath), { recursive: true });
    writeFileSync(partial.absolutePath, "partial uncommitted bytes");
    database.close();

    database = new WorkbenchDatabase(databasePath);
    service = new ArtifactService(database, artifactRoot);
    expect(database.getArtifact(prepared.artifactId)).toMatchObject({
      status: "failed",
      verificationStatus: "failed",
      error: "Artifact generation was interrupted.",
    });
    expect(existsSync(partial.absolutePath)).toBe(false);
    expect(service.startupReconciliation.removedFiles).toBeGreaterThanOrEqual(1);
    database.close();
  });

  test("persists generic Artifact Ledger metadata across restart", async () => {
    const data = root();
    const databasePath = join(data, "workbench.sqlite");
    let database = new WorkbenchDatabase(databasePath);
    const owner = conversation(database);
    const turnId = crypto.randomUUID();
    let service = new ArtifactService(database, join(data, "artifacts"));
    const prepared = service.prepare(owner.id, turnId, "markdown");
    expect(database.getArtifact(prepared.artifactId)).toMatchObject({
      managedStorageId: `artifact/${owner.id}/${prepared.artifactId}`,
      generator: null,
      generatorVersion: null,
      parser: "architecture-markdown",
      parserVersion: "1",
      sourceAttachmentIds: [],
      verificationStatus: "pending",
      downloadDisposition: "attachment",
      lineage: { conversationId: owner.id, turnId },
    });
    const completed = await service.finishFromAssistant(prepared, architectureMarkdown());
    expect(completed.record).toMatchObject({
      generator: "deterministic-markdown",
      generatorVersion: "1",
      parser: "architecture-markdown",
      parserVersion: "1",
      verificationStatus: "passed",
    });
    database.close();

    database = new WorkbenchDatabase(databasePath);
    expect(database.getArtifact(prepared.artifactId)).toMatchObject({
      managedStorageId: `artifact/${owner.id}/${prepared.artifactId}`,
      sourceAttachmentIds: [],
      downloadDisposition: "attachment",
      lineage: { conversationId: owner.id, turnId },
      verificationStatus: "passed",
    });
    database.close();
  });

  test("fails closed and removes unregistered files for an invalid architecture document", async () => {
    const data = root();
    const database = new WorkbenchDatabase(join(data, "workbench.sqlite"));
    const owner = conversation(database);
    const service = new ArtifactService(database, join(data, "artifacts"));
    const prepared = service.prepare(owner.id, crypto.randomUUID(), "markdown");
    await expect(service.finishFromAssistant(prepared, "# 伪架构\n\n## 目标\n不足")).rejects.toThrow();
    const failed = database.getArtifact(prepared.artifactId)!;
    expect(failed.status).toBe("failed");
    expect(existsSync(failed.absolutePath)).toBe(false);
    database.close();
  });

  test("upgrades the installed PPTX-only artifact table before registering Markdown", () => {
    const data = root();
    const databasePath = join(data, "workbench.sqlite");
    const legacy = new BunDatabase(databasePath, { create: true });
    legacy.exec(`CREATE TABLE artifacts (
      id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, turn_id TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('pptx')), filename TEXT NOT NULL, absolute_path TEXT NOT NULL,
      mime_type TEXT NOT NULL, size_bytes INTEGER, sha256 TEXT,
      status TEXT NOT NULL CHECK (status IN ('generating','ready','failed')), backend TEXT, slide_count INTEGER,
      error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(conversation_id, turn_id, id));`);
    legacy.close();
    const database = new WorkbenchDatabase(databasePath);
    const owner = conversation(database);
    expect(() => database.createArtifact({ id: crypto.randomUUID(), conversationId: owner.id,
      turnId: crypto.randomUUID(), type: "markdown", filename: "architecture.md",
      absolutePath: join(data, "architecture.md"), mimeType: MARKDOWN_MIME })).not.toThrow();
    const schema = database.sqlite.query("SELECT sql FROM sqlite_master WHERE type='table' AND name='artifacts'")
      .get() as { sql: string };
    expect(schema.sql).toContain("'markdown'");
    database.close();
  });

  test("upgrades P1 artifact rows into the generic ledger without losing authority", () => {
    const data = root();
    const databasePath = join(data, "workbench.sqlite");
    const conversationId = crypto.randomUUID();
    const artifactId = crypto.randomUUID();
    const turnId = crypto.randomUUID();
    const legacy = new BunDatabase(databasePath, { create: true });
    legacy.exec(`CREATE TABLE conversations (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, cwd TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL,
      status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_turn_at TEXT,
      last_response TEXT, archived INTEGER NOT NULL DEFAULT 0, imported INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE artifacts (
        id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL, type TEXT NOT NULL CHECK (type IN ('pptx','markdown')), filename TEXT NOT NULL,
        absolute_path TEXT NOT NULL, mime_type TEXT NOT NULL, size_bytes INTEGER, sha256 TEXT,
        status TEXT NOT NULL CHECK (status IN ('generating','ready','failed')), backend TEXT, slide_count INTEGER,
        error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(conversation_id, turn_id, id));`);
    const timestamp = "2026-09-01T00:00:00.000Z";
    legacy.query(`INSERT INTO conversations(
      id,title,cwd,model,effort,status,created_at,updated_at,archived,imported
    ) VALUES (?,?,?,?,?,'idle',?,?,0,0)`).run(
      conversationId, "legacy", data, "chatgpt-web/medium", "high", timestamp, timestamp,
    );
    legacy.query(`INSERT INTO artifacts(
      id,conversation_id,turn_id,type,filename,absolute_path,mime_type,size_bytes,sha256,status,
      backend,slide_count,error,created_at,updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,'ready',?,NULL,NULL,?,?)`).run(
      artifactId, conversationId, turnId, "markdown", "architecture.md", join(data, "architecture.md"),
      MARKDOWN_MIME, 17, "a".repeat(64), "deterministic-markdown", timestamp, timestamp,
    );
    legacy.close();

    const database = new WorkbenchDatabase(databasePath);
    expect(database.getArtifact(artifactId)).toMatchObject({
      id: artifactId,
      conversationId,
      turnId,
      type: "markdown",
      status: "ready",
      sha256: "a".repeat(64),
      managedStorageId: `artifact/${conversationId}/${artifactId}`,
      generator: "deterministic-markdown",
      parser: "architecture-markdown",
      parserVersion: "1",
      sourceAttachmentIds: [],
      verificationStatus: "passed",
      downloadDisposition: "attachment",
      lineage: { conversationId, turnId },
    });
    expect(database.getMeta("artifact_schema_version")).toBe("3");
    expect(database.integrityCheck()).toBe("ok");
    database.close();
  });
});

describe("Artifact registry", () => {
  test("the bundled CLI consumes semantic Markdown and emits one framed result", async () => {
    const data = root();
    const database = new WorkbenchDatabase(join(data, "workbench.sqlite"));
    const owner = conversation(database);
    const service = new ArtifactService(database, join(data, "artifacts"));
    const prepared = service.prepare(owner.id, crypto.randomUUID());
    writeFileSync(prepared.specPath, markdown(2), "utf8");
    const child = Bun.spawn([
      process.execPath, join(import.meta.dir, "..", "src", "cli.ts"), "artifact", "pptx",
      "--request", prepared.requestPath, "--spec", prepared.specPath, "--backend", "pptxgenjs",
    ], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    expect(stdout.trim().split(/\r?\n/)).toHaveLength(1);
    const result = parseArtifactResult(stdout);
    expect(result).toMatchObject({ status: "ready", artifactId: prepared.artifactId, backend: "pptxgenjs" });
    expect(service.finishFromToolOutput(prepared, stdout)?.status).toBe("ready");
    database.close();
  });

  test("the bundled CLI reports malformed semantic content as a framed failure", async () => {
    const data = root();
    const database = new WorkbenchDatabase(join(data, "workbench.sqlite"));
    const owner = conversation(database);
    const service = new ArtifactService(database, join(data, "artifacts"));
    const prepared = service.prepare(owner.id, crypto.randomUUID());
    writeFileSync(prepared.specPath, "not a presentation", "utf8");
    const child = Bun.spawn([
      process.execPath, join(import.meta.dir, "..", "src", "cli.ts"), "artifact", "pptx",
      "--request", prepared.requestPath, "--spec", prepared.specPath, "--backend", "pptxgenjs",
    ], { stdout: "pipe", stderr: "pipe" });
    const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    expect(exitCode).toBe(1);
    expect(parseArtifactResult(stdout)).toMatchObject({ status: "failed", artifactId: prepared.artifactId });
    expect(service.finishFromToolOutput(prepared, stdout)?.status).toBe("failed");
    database.close();
  });

  test("persists a ready artifact across restart and detects a deleted file", async () => {
    const data = root();
    const databasePath = join(data, "workbench.sqlite");
    let database = new WorkbenchDatabase(databasePath);
    const owner = conversation(database);
    let service = new ArtifactService(database, join(data, "artifacts"));
    const turnId = crypto.randomUUID();
    const prepared = service.prepare(owner.id, turnId);
    const spec = parsePresentationMarkdown(markdown(2));
    const filename = presentationFilename(spec.title);
    const output = join(service.root, owner.id, prepared.artifactId, filename);
    const generated = await generatePptx(spec, output, { backend: "pptxgenjs", validateWithCom: false });
    const result: ArtifactGenerationResult = {
      schemaVersion: 1,
      artifactId: prepared.artifactId,
      conversationId: owner.id,
      turnId,
      nonce: prepared.request.nonce,
      status: "ready",
      type: "pptx",
      filename,
      absolutePath: output,
      mimeType: PPTX_MIME,
      backend: generated.backend,
      validation: generated.validation,
    };
    const ready = service.finishFromToolOutput(prepared, marker(result));
    expect(ready?.status).toBe("ready");
    expect(service.listPublic(owner.id)[0]?.exists).toBe(true);
    service.cleanup(prepared);
    database.close();

    database = new WorkbenchDatabase(databasePath);
    service = new ArtifactService(database, join(data, "artifacts"));
    expect(service.listPublic(owner.id)[0]?.slideCount).toBe(3);
    unlinkSync(output);
    expect(service.listPublic(owner.id)[0]?.exists).toBe(false);
    database.close();
  });

  test("marks interrupted generation failed after database restart", () => {
    const data = root();
    const databasePath = join(data, "workbench.sqlite");
    let database = new WorkbenchDatabase(databasePath);
    const owner = conversation(database);
    const service = new ArtifactService(database, join(data, "artifacts"));
    const prepared = service.prepare(owner.id, crypto.randomUUID());
    expect(database.getArtifact(prepared.artifactId)?.status).toBe("generating");
    database.close();
    database = new WorkbenchDatabase(databasePath);
    expect(database.getArtifact(prepared.artifactId)?.status).toBe("failed");
    database.close();
  });

  test("removes interrupted and orphan artifact bytes without touching ready files", async () => {
    const data = root();
    const databasePath = join(data, "workbench.sqlite");
    const artifactRoot = join(data, "artifacts");
    let database = new WorkbenchDatabase(databasePath);
    const owner = conversation(database);
    let service = new ArtifactService(database, artifactRoot);

    const ready = service.prepare(owner.id, crypto.randomUUID(), "markdown");
    const completed = await service.finishFromAssistant(ready, architectureMarkdown());
    const readyBytes = readFileSync(completed.record.absolutePath);

    const interrupted = service.prepare(owner.id, crypto.randomUUID(), "markdown");
    mkdirSync(join(artifactRoot, owner.id, interrupted.artifactId), { recursive: true });
    const staleRequestPath = interrupted.requestPath.replace(/\.json$/, ".partial.tmp");
    writeFileSync(staleRequestPath, "stale request bytes");
    writeFileSync(database.getArtifact(interrupted.artifactId)!.absolutePath, "uncommitted artifact bytes");

    const orphanDirectory = join(artifactRoot, owner.id, crypto.randomUUID());
    const orphanPath = join(orphanDirectory, "orphan.md");
    mkdirSync(orphanDirectory, { recursive: true });
    writeFileSync(orphanPath, "unregistered artifact bytes");
    database.close();

    database = new WorkbenchDatabase(databasePath);
    service = new ArtifactService(database, artifactRoot);
    const interruptedAfterRestart = database.getArtifact(interrupted.artifactId)!;
    const interruptedBytesExist = existsSync(interruptedAfterRestart.absolutePath);
    const orphanBytesExist = existsSync(orphanPath);
    const staleRequestBytesExist = existsSync(staleRequestPath);
    const readyBytesAfterRestart = readFileSync(service.requireById(ready.artifactId).absolutePath);
    database.close();
    expect(interruptedAfterRestart).toMatchObject({
      status: "failed",
      verificationStatus: "failed",
    });
    expect(interruptedBytesExist).toBe(false);
    expect(orphanBytesExist).toBe(false);
    expect(staleRequestBytesExist).toBe(false);
    expect(readyBytesAfterRestart).toEqual(readyBytes);
  });

  test("enforces canonical paths and conversation ownership", () => {
    const data = root();
    const database = new WorkbenchDatabase(join(data, "workbench.sqlite"));
    const first = conversation(database);
    const second = conversation(database);
    const service = new ArtifactService(database, join(data, "artifacts"));
    const prepared = service.prepare(first.id, crypto.randomUUID());
    expect(() => service.requireOwned(second.id, prepared.artifactId)).toThrow("not found");
    database.updateArtifact(prepared.artifactId, { absolutePath: join(data, "outside.pptx") });
    expect(() => service.requireOwned(first.id, prepared.artifactId)).toThrow("escaped");
    database.close();
  });

  test("rejects forged result ownership and nonce", () => {
    const data = root();
    const database = new WorkbenchDatabase(join(data, "workbench.sqlite"));
    const owner = conversation(database);
    const service = new ArtifactService(database, join(data, "artifacts"));
    const prepared = service.prepare(owner.id, crypto.randomUUID());
    const forged: ArtifactGenerationResult = {
      schemaVersion: 1,
      artifactId: prepared.artifactId,
      conversationId: owner.id,
      turnId: prepared.request.turnId,
      nonce: "A".repeat(43),
      status: "failed",
      type: "pptx",
      filename: "forged.pptx",
      absolutePath: join(service.root, owner.id, prepared.artifactId, "forged.pptx"),
      mimeType: PPTX_MIME,
      backend: "pptxgenjs",
      error: "forged",
    };
    expect(() => service.finishFromToolOutput(prepared, marker(forged))).toThrow("one-time");
    database.close();
  });
});
