import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { validateDocumentArtifactBytes } from "../src/artifacts/document-verifier";
import { generateStructuredDocumentBytes, parseStructuredDocument } from "../src/artifacts/semantic-office-document";
import { DOCX_MIME, PDF_MIME } from "../src/documents/safe-document";
import { ArtifactService, resolveArtifactRequestConflict, resolveArtifactRequestType } from "../src/workbench/artifacts";
import { WorkbenchDatabase } from "../src/workbench/database";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function root(): string {
  const value = mkdtempSync(join(tmpdir(), "zlp-document-artifact-"));
  roots.push(value);
  return value;
}

function semanticDocument(newline = "\n"): string {
  return [
    "# 智罗盘AI 稳定性报告",
    "",
    "## 摘要",
    "Unicode 内容：中文、English、✓、Ω 与路径 C:\\Tools\\repos。",
    "",
    "| 指标 | 结论 |",
    "|---|---|",
    "| Mission | 持久化 |",
    "| Artifact | 字节校验 |",
    "",
    "<!-- pagebreak -->",
    "",
    "## 验收",
    "源文件、受管存储和下载哈希必须一致。",
  ].join(newline);
}

function legacyUnembeddedPdf(): Uint8Array {
  const stream = "BT /F1 12 Tf 72 720 Td (Legacy title) Tj 0 -20 Td (Legacy body) Tj ET";
  return Buffer.from(`%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Count 1 /Kids [3 0 R] >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj
4 0 obj << /Length ${stream.length} >> stream
${stream}
endstream endobj
trailer << /Root 1 0 R >>
%%EOF`, "latin1");
}

function harness() {
  const data = root();
  const database = new WorkbenchDatabase(join(data, "workbench.sqlite"));
  const conversation = database.createConversation({ cwd: data, model: "chatgpt-web/high", effort: "high" });
  const service = new ArtifactService(database, join(data, "artifacts"));
  return { data, database, conversation, service };
}

describe("P5 DOCX/PDF output and preview", () => {
  test("selects exactly one current output type across negation and historical noise", () => {
    expect(resolveArtifactRequestType("请生成 DOCX 文档，本次不要 PDF；旧日志曾要求 PPTX")).toBe("docx");
    expect(resolveArtifactRequestType("Historical example: create DOCX. This time export a PDF document, not DOCX."))
      .toBe("pdf");
    expect(resolveArtifactRequestType("分析附件 report.pdf 并总结，不要生成 PDF")).toBeNull();
    expect(resolveArtifactRequestType("在当前工作目录创建 report.pdf，然后读回该文件")).toBeNull();
    expect(resolveArtifactRequestType("Create both DOCX and PDF documents")).toBeNull();
    expect(resolveArtifactRequestConflict("Create both DOCX and PDF documents")).toEqual(["docx", "pdf"]);
    expect(resolveArtifactRequestType([
      "创建且仅创建 exact.md，文件内容必须逐字节等于下面的 Markdown：",
      "# exact",
      "源文件、Artifact Ledger 与下载字节必须完全一致。",
    ].join("\n"))).toBe("markdown");
    expect(resolveArtifactRequestType("请查看 README.md，其中提到 Artifact Ledger 与下载字节一致。")).toBeNull();
    expect(resolveArtifactRequestType([
      "创建 exact.md，内容必须逐字节等于下面的 Markdown：",
      "# exact",
      "不要注册 Artifact Ledger，也不要提供下载字节。",
    ].join("\n"))).toBeNull();
  });

  test("uses one semantic model for deterministic DOCX and PDF with independent structural readback", async () => {
    const spec = parseStructuredDocument(semanticDocument("\r\n"));
    for (const type of ["docx", "pdf"] as const) {
      const first = Buffer.from(await generateStructuredDocumentBytes(spec, type));
      const second = Buffer.from(await generateStructuredDocumentBytes(spec, type));
      expect(first.equals(second)).toBe(true);
      const validation = validateDocumentArtifactBytes({ bytes: first, filename: `report.${type}`, type,
        expectedSpec: spec });
      expect(validation.sha256).toBe(createHash("sha256").update(first).digest("hex"));
      expect(validation.analysis.extractedText).toContain("智罗盘AI 稳定性报告");
      expect(validation.analysis.extractedText).toContain("Unicode 内容：中文、English、✓、Ω 与路径 C:\\Tools\\repos。");
      expect(validation.analysis.extractedText).toContain("字节校验");
      if (type === "docx") {
        expect(validation.analysis.preview).toMatchObject({ headingCount: 3, tableCount: 1,
          explicitPageBreaks: 1, externalRelationshipsIgnored: 0 });
      } else {
        expect(validation.analysis.preview).toMatchObject({ pageCount: 2,
          previewMode: "page-text",
          headingCount: 3, tableCount: 1, explicitPageBreaks: 1,
          pages: [{ page: 1 }, { page: 2 }], externalRelationshipsIgnored: 0,
          fontResourceCount: 3, embeddedFontCount: 3, toUnicodeFontCount: 3,
          tableCellRectangleCount: 6 });
        const withoutToUnicode = Buffer.from(first.toString("latin1").replaceAll("/ToUnicode", "/NoUnicode"), "latin1");
        expect(() => validateDocumentArtifactBytes({ bytes: withoutToUnicode, filename: "no-cmap.pdf", type: "pdf",
          expectedSpec: spec })).toThrow("ToUnicode");
        const withoutEmbeddedFont = Buffer.from(first.toString("latin1").replaceAll("/FontFile2", "/NoFontFil"), "latin1");
        expect(() => validateDocumentArtifactBytes({ bytes: withoutEmbeddedFont, filename: "no-font.pdf", type: "pdf",
          expectedSpec: spec })).toThrow("fonts must be embedded");
        const withoutTableGeometry = Buffer.from(first.toString("latin1").replaceAll(" re\n", " zz\n"), "latin1");
        expect(() => validateDocumentArtifactBytes({ bytes: withoutTableGeometry, filename: "no-grid.pdf", type: "pdf",
          expectedSpec: spec })).toThrow("table geometry");
      }
    }
  }, 120_000);

  test("treats only standalone unfenced page-break protocol markers as structure", async () => {
    const source = [
      "# 分页协议",
      "",
      "第一页",
      "",
      "<!-- PAGE_BREAK -->",
      "",
      "## 第二页",
      "第二页正文",
      "",
      "<!-- page-break -->",
      "",
      "## 第三页",
      "第三页正文",
    ].join("\n");
    const spec = parseStructuredDocument(source);
    expect(spec.blocks.filter(block => block.kind === "page-break")).toHaveLength(2);
    const bytes = await generateStructuredDocumentBytes(spec, "pdf");
    const validation = validateDocumentArtifactBytes({ bytes, filename: "page-breaks.pdf", type: "pdf",
      expectedSpec: spec });
    expect(validation.analysis.preview).toMatchObject({ pageCount: 3, explicitPageBreaks: 2 });
    expect(validation.analysis.extractedText).not.toContain("PAGE_BREAK");

    const examples = parseStructuredDocument([
      "# 非结构示例",
      "",
      "内联示例 <!-- PAGE_BREAK --> 不是分页。",
      "\\<!-- PAGE_BREAK -->",
      "```text",
      "<!-- PAGE_BREAK -->",
      "```",
    ].join("\n"));
    expect(examples.blocks.filter(block => block.kind === "page-break")).toHaveLength(0);
    expect(examples.blocks.filter(block => block.kind === "paragraph")
      .map(block => block.kind === "paragraph" ? block.text : "").join("\n")).toContain("<!-- PAGE_BREAK -->");
  }, 120_000);

  test("keeps long mixed-script text and narrow tables inside deterministic multi-page PDF geometry", async () => {
    const longToken = `LONG_UNBROKEN_${"A".repeat(180)}`;
    const rows = Array.from({ length: 44 }, (_, index) =>
      `| Row ${String(index + 1).padStart(2, "0")} | 通过 | ${index === 0 ? longToken
        : `第 ${index + 1} 行中文与 Latin evidence ${longToken}`} |`);
    const source = [
      "# PDF 布局边界验收",
      "",
      "这是一段需要按真实字宽换行的中文与 Latin mixed paragraph。".repeat(14),
      "",
      "## 窄三列表格",
      "| 项目 | 状态 | 证据 |",
      "| --- | --- | --- |",
      ...rows,
      "",
      "<!-- pagebreak -->",
      "",
      "## 显式分页后的表头表",
      "| Header A | Header B |",
      "| --- | --- |",
      "",
      "稳定运行 ✓ / 中文 / Ω",
    ].join("\n");
    const spec = parseStructuredDocument(source);
    const first = Buffer.from(await generateStructuredDocumentBytes(spec, "pdf"));
    const second = Buffer.from(await generateStructuredDocumentBytes(spec, "pdf"));
    expect(first.equals(second)).toBe(true);
    const validation = validateDocumentArtifactBytes({ bytes: first, filename: "bounded.pdf", type: "pdf",
      expectedSpec: spec });
    expect(validation.analysis.preview.pageCount).toBeGreaterThan(3);
    expect(validation.analysis.preview.fontResourceCount).toBe(3);
    expect(validation.analysis.preview.embeddedFontCount).toBe(3);
    expect(validation.analysis.preview.toUnicodeFontCount).toBe(3);
    expect(validation.analysis.preview.tableCellRectangleCount).toBeGreaterThanOrEqual(137);
    expect(validation.analysis.extractedText).toContain(longToken);
    expect(validation.analysis.extractedText).toContain("稳定运行 ✓ / 中文 / Ω");
  }, 120_000);

  test("fails closed on empty table cells and unsupported PDF glyphs", async () => {
    expect(() => parseStructuredDocument("# 表格\n\n| A | |\n| --- | --- |")).toThrow("non-empty cell");
    const unsupported = parseStructuredDocument(`# 字体\n\n无法嵌入的码点：${String.fromCodePoint(0x10ffff)}`);
    await expect(generateStructuredDocumentBytes(unsupported, "pdf")).rejects.toThrow("font coverage");
  });

  test("rejects a readable legacy PDF that lacks embedded fonts and ToUnicode", () => {
    const spec = parseStructuredDocument("# Legacy title\n\nLegacy body");
    expect(() => validateDocumentArtifactBytes({ bytes: legacyUnembeddedPdf(), filename: "legacy.pdf", type: "pdf",
      expectedSpec: spec })).toThrow("fonts must be embedded");
  });

  test("registers, reopens, previews, and downloads both document formats from verified managed bytes", async () => {
    const item = harness();
    const records = [];
    for (const type of ["docx", "pdf"] as const) {
      const prepared = item.service.prepare(item.conversation.id, crypto.randomUUID(), type);
      const completed = await item.service.finishFromAssistant(prepared, semanticDocument());
      const bytes = Buffer.from(item.service.fileBytes(completed.record));
      expect(completed.record).toMatchObject({ type, status: "ready", generator: "structured-document",
        generatorVersion: "3", verificationStatus: "passed", slideCount: null,
        mimeType: type === "docx" ? DOCX_MIME : PDF_MIME,
        preview: { kind: type, externalRelationshipsIgnored: 0 } });
      expect(completed.record.preview).toMatchObject({ sourceFormat: "semantic-document",
        previewMode: "structured-document", headingCount: 3, tableCount: 1, tableCellCount: 6,
        listCount: 0, listItemCount: 0, headerCount: 0, footerCount: 0,
        explicitPageBreaks: 1, structureBinding: {
          schemaVersion: 1, source: "structured-document-spec", artifactId: completed.record.id,
          generatorVersion: "3", documentSha256: completed.record.sha256,
        } });
      expect(completed.record.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
      expect(item.service.toPublic(completed.record)).not.toHaveProperty("absolutePath");
      records.push(completed.record);
    }
    item.database.close();

    const reopened = new WorkbenchDatabase(join(item.data, "workbench.sqlite"));
    const service = new ArtifactService(reopened, join(item.data, "artifacts"));
    for (const record of records) {
      const persisted = reopened.getArtifact(record.id)!;
      expect(persisted.preview).toEqual(record.preview);
      expect(Buffer.from(service.fileBytes(persisted)).equals(readFileSync(record.absolutePath))).toBe(true);
    }
    expect(reopened.getMeta("artifact_schema_version")).toBe("3");
    reopened.close();
  }, 120_000);

  test("fails closed on invalid semantic source, MIME metadata tampering, missing bytes, and duplicate finalization", async () => {
    const item = harness();
    const invalid = item.service.prepare(item.conversation.id, crypto.randomUUID(), "docx");
    await expect(item.service.finishFromAssistant(invalid, "# Title only")).rejects.toThrow("body content");
    expect(item.database.getArtifact(invalid.artifactId)).toMatchObject({ status: "failed", verificationStatus: "failed" });

    const prepared = item.service.prepare(item.conversation.id, crypto.randomUUID(), "pdf");
    const completed = await item.service.finishFromAssistant(prepared, semanticDocument());
    await expect(item.service.finishFromAssistant(prepared, semanticDocument())).rejects.toThrow("no longer active");
    expect(item.database.listArtifacts(item.conversation.id).filter(record => record.status === "ready")).toHaveLength(1);
    item.database.sqlite.query("UPDATE artifacts SET mime_type = ? WHERE id = ?").run(DOCX_MIME, completed.record.id);
    expect(() => item.service.fileBytes(item.database.getArtifact(completed.record.id)!)).toThrow("revalidation");
    expect(item.database.getArtifact(completed.record.id)).toMatchObject({ status: "failed", verificationStatus: "failed" });
    expect(existsSync(completed.record.absolutePath)).toBe(false);
    item.database.close();
  }, 120_000);

  test("rejects a managed-directory junction even when substituted bytes match the registry hash", async () => {
    const item = harness();
    const prepared = item.service.prepare(item.conversation.id, crypto.randomUUID(), "pdf");
    const completed = await item.service.finishFromAssistant(prepared, semanticDocument());
    const ownerDirectory = dirname(completed.record.absolutePath);
    const outside = join(item.data, "outside-managed");
    mkdirSync(outside);
    writeFileSync(join(outside, completed.record.filename), readFileSync(completed.record.absolutePath));
    rmSync(ownerDirectory, { recursive: true, force: true });
    try {
      symlinkSync(outside, ownerDirectory, process.platform === "win32" ? "junction" : "dir");
    } catch {
      item.database.close();
      return;
    }
    expect(() => item.service.fileBytes(completed.record)).toThrow("path validation");
    expect(item.database.getArtifact(completed.record.id)?.status).toBe("failed");
    item.database.close();
  }, 120_000);

  test("preserves source attachment lineage and revision identity without duplicating ready artifacts", async () => {
    const item = harness();
    const attachmentId = crypto.randomUUID();
    const message = item.database.appendMessage(item.conversation.id, "USER", "source", { role: "user" });
    item.database.createAttachment({ id: attachmentId, conversationId: item.conversation.id, messageId: message.id,
      filename: "source.txt", storedPath: join(item.data, "source.txt"), mimeType: "text/plain", sizeBytes: 1,
      sha256: "a".repeat(64), status: "ready" });
    const original = item.service.prepare(item.conversation.id, crypto.randomUUID(), "docx", [attachmentId]);
    const ready = await item.service.finishFromAssistant(original, semanticDocument());
    const repair = item.service.prepareRepairForPrompt(item.conversation.id, crypto.randomUUID(),
      "请生成 DOCX 文档", ready.record.id)!;
    expect(item.database.getArtifact(ready.record.id)?.status).toBe("ready");
    expect(item.database.getArtifact(repair.artifactId)).toMatchObject({ sourceAttachmentIds: [attachmentId],
      lineage: { revisionOfArtifactId: ready.record.id, lineageRootArtifactId: ready.record.id, revisionNumber: 2 } });
    const reused = await item.service.finishFromAssistant(repair, semanticDocument());
    expect(reused.record.id).toBe(ready.record.id);
    expect(item.database.getArtifact(repair.artifactId)).toMatchObject({ status: "failed",
      error: `Reused authoritative structured-document Artifact ${ready.record.id}.` });
    expect(item.database.listArtifacts(item.conversation.id).filter(record => record.status === "ready")).toHaveLength(1);
    item.database.close();
  });

  test("binds PDF semantic structure to source, Artifact identity, filename, generator, and final bytes", async () => {
    const item = harness();
    const prepared = item.service.prepare(item.conversation.id, crypto.randomUUID(), "pdf");
    const completed = await item.service.finishFromAssistant(prepared, semanticDocument());
    const binding = completed.record.preview?.structureBinding;
    expect(binding).toMatchObject({ schemaVersion: 1, source: "structured-document-spec",
      artifactId: completed.record.id, filename: completed.record.filename,
      generatorVersion: completed.record.generatorVersion, documentSha256: completed.record.sha256 });
    expect(binding?.semanticSourceSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(binding?.semanticStructureSha256).toMatch(/^[a-f0-9]{64}$/);

    const withoutSourceFormat = structuredClone(completed.record.preview!);
    delete withoutSourceFormat.sourceFormat;
    expect(() => validateDocumentArtifactBytes({ bytes: readFileSync(completed.record.absolutePath),
      filename: completed.record.filename, type: "pdf", expectedPreview: withoutSourceFormat,
      artifactId: completed.record.id, generatorVersion: completed.record.generatorVersion! }))
      .toThrow("public semantic preview");
    const withoutTableCells = structuredClone(completed.record.preview!);
    delete withoutTableCells.tableCellCount;
    expect(() => validateDocumentArtifactBytes({ bytes: readFileSync(completed.record.absolutePath),
      filename: completed.record.filename, type: "pdf", expectedPreview: withoutTableCells,
      artifactId: completed.record.id, generatorVersion: completed.record.generatorVersion! }))
      .toThrow("public semantic preview");
    expect(() => validateDocumentArtifactBytes({ bytes: readFileSync(completed.record.absolutePath),
      filename: completed.record.filename, type: "pdf",
      expectedPreview: { ...completed.record.preview!, tableCellCount: 0 },
      artifactId: completed.record.id, generatorVersion: completed.record.generatorVersion! }))
      .toThrow("bound source projection");
    expect(() => validateDocumentArtifactBytes({ bytes: readFileSync(completed.record.absolutePath),
      filename: completed.record.filename, type: "pdf",
      expectedPreview: { ...completed.record.preview!, previewMode: "page-text" },
      artifactId: completed.record.id, generatorVersion: completed.record.generatorVersion! }))
      .toThrow("public semantic preview");

    const sourceHashTamper = { ...completed.record.preview!, structureBinding: {
      ...binding!, semanticSourceSha256: "0".repeat(64),
    } };
    expect(() => validateDocumentArtifactBytes({ bytes: readFileSync(completed.record.absolutePath),
      filename: completed.record.filename, type: "pdf", expectedPreview: sourceHashTamper,
      artifactId: completed.record.id, generatorVersion: completed.record.generatorVersion! }))
      .toThrow("bound source projection");

    const tamperedPreview = { ...completed.record.preview!, headingCount: completed.record.preview!.headingCount + 1 };
    item.database.sqlite.query("UPDATE artifacts SET preview_json = ? WHERE id = ?")
      .run(JSON.stringify(tamperedPreview), completed.record.id);
    expect(() => item.service.fileBytes(item.database.getArtifact(completed.record.id)!))
      .toThrow("revalidation");
    expect(item.database.getArtifact(completed.record.id)).toMatchObject({ status: "failed",
      verificationStatus: "failed" });
    item.database.close();
  }, 120_000);

  test("reopens historical generator v2 PDFs without rewriting them into the new semantic preview contract", async () => {
    const item = harness();
    const prepared = item.service.prepare(item.conversation.id, crypto.randomUUID(), "pdf");
    const completed = await item.service.finishFromAssistant(prepared, semanticDocument());
    const legacyPreview = validateDocumentArtifactBytes({ bytes: readFileSync(completed.record.absolutePath),
      filename: completed.record.filename, type: "pdf", expectedSpec: parseStructuredDocument(semanticDocument()),
      artifactId: completed.record.id, generatorVersion: "2" }).analysis.preview;
    item.database.sqlite.query("UPDATE artifacts SET generator_version = ?, preview_json = ? WHERE id = ?")
      .run("2", JSON.stringify(legacyPreview), completed.record.id);

    const legacy = item.database.getArtifact(completed.record.id)!;
    expect(legacy).toMatchObject({ status: "ready", generatorVersion: "2",
      preview: { previewMode: "page-text" } });
    expect(Buffer.from(item.service.fileBytes(legacy)).equals(readFileSync(legacy.absolutePath))).toBe(true);
    expect(item.database.getArtifact(legacy.id)).toMatchObject({ status: "ready", generatorVersion: "2",
      preview: { previewMode: "page-text" } });
    item.database.close();
  }, 120_000);

  test("serializes active structured-document identity claims before managed bytes are visible", () => {
    const item = harness();
    const original = item.service.prepare(item.conversation.id, crypto.randomUUID(), "pdf");
    const repair = item.service.prepareRepairForPrompt(item.conversation.id, crypto.randomUUID(),
      "请生成 PDF 文档", original.artifactId)!;
    const originalRecord = item.database.updateArtifact(original.artifactId, { status: "verifying" }, ["generating"])!;
    const lineageRootArtifactId = originalRecord.lineage.lineageRootArtifactId!;
    expect(item.database.claimStructuredDocumentArtifact({ artifactId: originalRecord.id,
      identityKey: "a".repeat(64), lineageRootArtifactId, lineage: originalRecord.lineage }).disposition)
      .toBe("CLAIMED");
    const repairRecord = item.database.updateArtifact(repair.artifactId, { status: "verifying" }, ["generating"])!;
    expect(item.database.claimStructuredDocumentArtifact({ artifactId: repairRecord.id,
      identityKey: "a".repeat(64), lineageRootArtifactId, lineage: repairRecord.lineage }).disposition)
      .toBe("CONFLICT_ACTIVE");
    expect(item.database.claimStructuredDocumentArtifact({ artifactId: repairRecord.id,
      identityKey: "b".repeat(64), lineageRootArtifactId, lineage: repairRecord.lineage }).disposition)
      .toBe("CONFLICT_ACTIVE");
    expect(item.database.updateArtifact(originalRecord.id, { status: "failed",
      verificationStatus: "failed", error: "simulated crash settlement" }, ["verifying"]))
      .not.toBeNull();
    expect(item.database.claimStructuredDocumentArtifact({ artifactId: repairRecord.id,
      identityKey: "b".repeat(64), lineageRootArtifactId, lineage: repairRecord.lineage }).disposition)
      .toBe("CLAIMED");
    item.database.close();
  });

  test("atomically converges same-lineage structured repairs and preserves distinct requests", async () => {
    const item = harness();
    const original = item.service.prepare(item.conversation.id, crypto.randomUUID(), "docx");
    const first = await item.service.finishFromAssistant(original, semanticDocument());
    const repairA = item.service.prepareRepairForPrompt(item.conversation.id, crypto.randomUUID(),
      "请生成 DOCX 文档", first.record.id)!;
    const repairB = item.service.prepareRepairForPrompt(item.conversation.id, crypto.randomUUID(),
      "请生成 DOCX 文档", first.record.id)!;
    const [sameA, sameB] = await Promise.all([
      item.service.finishFromAssistant(repairA, semanticDocument()),
      item.service.finishFromAssistant(repairB, semanticDocument()),
    ]);
    expect(sameA.record.id).toBe(first.record.id);
    expect(sameB.record.id).toBe(first.record.id);
    expect(item.database.listArtifacts(item.conversation.id).filter(record => record.status === "ready"))
      .toHaveLength(1);

    const changedRepair = item.service.prepareRepairForPrompt(item.conversation.id, crypto.randomUUID(),
      "请生成 DOCX 文档", first.record.id)!;
    const changed = await item.service.finishFromAssistant(changedRepair,
      semanticDocument().replace("本文件", "该文件").replace("源文件、受管存储", "权威源、受管存储"));
    expect(changed.record.id).toBe(changedRepair.artifactId);
    expect(item.database.getArtifact(first.record.id)?.status).toBe("failed");
    expect(item.database.listArtifacts(item.conversation.id).filter(record => record.status === "ready"))
      .toHaveLength(1);

    const separate = item.service.prepare(item.conversation.id, crypto.randomUUID(), "docx");
    await item.service.finishFromAssistant(separate, semanticDocument());
    expect(item.database.listArtifacts(item.conversation.id).filter(record => record.status === "ready"))
      .toHaveLength(2);
    item.database.close();
  }, 120_000);
});
