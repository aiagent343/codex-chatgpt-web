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
    "Unicode 内容：中文、English、✓ 与路径 C:\\Tools\\repos。",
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
    expect(resolveArtifactRequestType("Create both DOCX and PDF documents")).toBeNull();
    expect(resolveArtifactRequestConflict("Create both DOCX and PDF documents")).toEqual(["docx", "pdf"]);
  });

  test("uses one semantic model for deterministic DOCX and PDF with independent structural readback", () => {
    const spec = parseStructuredDocument(semanticDocument("\r\n"));
    for (const type of ["docx", "pdf"] as const) {
      const first = Buffer.from(generateStructuredDocumentBytes(spec, type));
      const second = Buffer.from(generateStructuredDocumentBytes(spec, type));
      expect(first.equals(second)).toBe(true);
      const validation = validateDocumentArtifactBytes({ bytes: first, filename: `report.${type}`, type,
        expectedSpec: spec });
      expect(validation.sha256).toBe(createHash("sha256").update(first).digest("hex"));
      expect(validation.analysis.extractedText).toContain("智罗盘AI 稳定性报告");
      expect(validation.analysis.extractedText).toContain("Unicode 内容：中文、English、✓ 与路径 C:\\Tools\\repos。");
      expect(validation.analysis.extractedText).toContain("字节校验");
      if (type === "docx") {
        expect(validation.analysis.preview).toMatchObject({ headingCount: 3, tableCount: 1,
          explicitPageBreaks: 1, externalRelationshipsIgnored: 0 });
      } else {
        expect(validation.analysis.preview).toMatchObject({ pageCount: 2,
          pages: [{ page: 1 }, { page: 2 }], externalRelationshipsIgnored: 0 });
      }
    }
  });

  test("registers, reopens, previews, and downloads both document formats from verified managed bytes", async () => {
    const item = harness();
    const records = [];
    for (const type of ["docx", "pdf"] as const) {
      const prepared = item.service.prepare(item.conversation.id, crypto.randomUUID(), type);
      const completed = await item.service.finishFromAssistant(prepared, semanticDocument());
      const bytes = Buffer.from(item.service.fileBytes(completed.record));
      expect(completed.record).toMatchObject({ type, status: "ready", generator: "structured-document",
        generatorVersion: "1", verificationStatus: "passed", slideCount: null,
        mimeType: type === "docx" ? DOCX_MIME : PDF_MIME,
        preview: { kind: type, externalRelationshipsIgnored: 0 } });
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
  });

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
  });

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
  });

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
    expect(item.database.getArtifact(ready.record.id)?.status).toBe("failed");
    expect(item.database.getArtifact(repair.artifactId)).toMatchObject({ sourceAttachmentIds: [attachmentId],
      lineage: { revisionOfArtifactId: ready.record.id, lineageRootArtifactId: ready.record.id, revisionNumber: 2 } });
    await item.service.finishFromAssistant(repair, semanticDocument());
    expect(item.database.listArtifacts(item.conversation.id).filter(record => record.status === "ready")).toHaveLength(1);
    item.database.close();
  });
});
