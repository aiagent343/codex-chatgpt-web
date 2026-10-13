import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";
import { DOCX_MIME, PDF_MIME } from "../src/documents/safe-document";
import { ArtifactService, resolveUnsupportedDocumentArtifactType } from "../src/workbench/artifacts";
import { AttachmentError, AttachmentService } from "../src/workbench/attachments";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager, WorkbenchError } from "../src/workbench/manager";
import type { CodexRunner } from "../src/workbench/types";

const roots: string[] = [];
const databases: WorkbenchDatabase[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) { try { db.close(); } catch {} }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// These parser fixtures predate the upload reservation API. Use the same
// reserve -> byte upload path as the real UI; do not disable the product gate.
class ReservedAttachmentFixture extends AttachmentService {
  override store(input: Parameters<AttachmentService["store"]>[0]) {
    const uploadRequestId = input.uploadRequestId ?? crypto.randomUUID();
    this.reserve({ ...input, uploadRequestId, sizeBytes: input.bytes.byteLength,
      sha256: createHash("sha256").update(input.bytes).digest("hex") });
    return super.store({ ...input, uploadRequestId });
  }
}

function harness() {
  const root = mkdtempSync(join(tmpdir(), "zlp-document-attachment-"));
  roots.push(root);
  const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
  databases.push(database);
  const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/medium", effort: "high" });
  return { root, database, conversation, service: new ReservedAttachmentFixture(database, join(root, "attachments")) };
}

function docxBytes(options: {
  macro?: boolean;
  traversal?: boolean;
  externalRelationship?: boolean;
  mediaBytes?: number;
} = {}): Uint8Array {
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  ${options.macro ? '<Override PartName="/word/vbaProject.bin" ContentType="application/vnd.ms-office.vbaProject"/>' : ""}
</Types>`;
  const packageRels = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
  <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Quarterly Memory Report</w:t></w:r></w:p>
  <w:p><w:r><w:t>Total memory is verified.</w:t></w:r></w:p>
  <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Metric</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Value</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
  <w:sectPr/>
</w:body></w:document>`;
  const documentRels = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${options.externalRelationship ? '<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.invalid/" TargetMode="External"/>' : ""}
</Relationships>`;
  let media: Uint8Array | undefined;
  if (options.mediaBytes) {
    media = new Uint8Array(options.mediaBytes);
    let state = 0x6d2b79f5;
    for (let index = 0; index < media.length; index += 1) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      media[index] = state & 0xff;
    }
  }
  return zipSync({
    "[Content_Types].xml": strToU8(contentTypes),
    "_rels/.rels": strToU8(packageRels),
    "word/document.xml": strToU8(document),
    "word/_rels/document.xml.rels": strToU8(documentRels),
    ...(options.macro ? { "word/vbaProject.bin": new Uint8Array([1, 2, 3]) } : {}),
    ...(options.traversal ? { "../outside.xml": strToU8("unsafe") } : {}),
    ...(media ? { "word/media/preview.png": media } : {}),
  });
}

function pdfBytes(options: { active?: boolean; badFilter?: boolean } = {}): Uint8Array {
  const first = "BT /F1 12 Tf 72 720 Td (Page one verified) Tj ET";
  const second = "BT /F1 12 Tf 72 720 Td [(Page two) 120 ( stable)] TJ ET";
  const filter = options.badFilter ? "/Filter /LZWDecode " : "";
  return Buffer.from(`%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R ${options.active ? "/OpenAction 9 0 R" : ""} >> endobj
2 0 obj << /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /Contents 5 0 R >> endobj
4 0 obj << /Type /Page /Parent 2 0 R /Contents 6 0 R >> endobj
5 0 obj << ${filter}/Length ${first.length} >> stream
${first}
endstream endobj
6 0 obj << /Length ${second.length} >> stream
${second}
endstream endobj
${options.active ? "9 0 obj << /S /JavaScript /JS (app.alert\\(1\\)) >> endobj" : ""}
trailer << /Root 1 0 R >>
%%EOF`, "latin1");
}

function expectAttachmentError(action: () => unknown, code: string): void {
  try {
    action();
    throw new Error("Expected AttachmentError");
  } catch (error) {
    expect(error).toBeInstanceOf(AttachmentError);
    expect((error as AttachmentError).code).toBe(code);
  }
}

describe("P5 safe DOCX/PDF attachment foundation", () => {
  test("stores DOCX bytes with durable parser, structured preview, and source locators", () => {
    const item = harness();
    const bytes = docxBytes({ externalRelationship: true });
    const record = item.service.store({
      conversationId: item.conversation.id,
      filename: "memory-report.docx",
      mimeType: DOCX_MIME,
      bytes,
    });
    expect(record).toMatchObject({
      documentKind: "docx",
      mimeType: DOCX_MIME,
      parser: "safe-docx-ooxml",
      parserVersion: "1",
      sizeBytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      preview: {
        kind: "docx",
        previewMode: "structured-text",
        pageCount: null,
        paragraphCount: 2,
        headingCount: 1,
        tableCount: 1,
        sourceLocatorCount: 4,
        externalRelationshipsIgnored: 1,
      },
    });
    expect(record.extractedText).toContain("[DOCX heading 1] Quarterly Memory Report");
    expect(record.extractedText).toContain("[DOCX table 1 row 1 cell 2] Value");
    const publicRecord = item.service.listPublic(item.conversation.id)[0]!;
    expect(publicRecord).not.toHaveProperty("storedPath");
    expect(publicRecord).not.toHaveProperty("extractedText");
    const prepared = item.service.prepareForTurn(item.conversation.id, [record.id])!;
    expect(prepared.promptContext).toContain("untrusted user-provided data");
    expect(prepared.promptContext).toContain("kind=docx");
    expect(prepared.promptContext).toContain("[DOCX paragraph 2] Total memory is verified.");
    expect(item.database.getMeta("document_attachment_schema_version")).toBe("1");
    item.database.close();

    const reopened = new WorkbenchDatabase(join(item.root, "workbench.sqlite"));
    expect(reopened.getAttachment(record.id)).toMatchObject({
      documentKind: "docx",
      parser: "safe-docx-ooxml",
      preview: { headingCount: 1, tableCount: 1 },
    });
    reopened.close();
  });

  test("bounds document context by verified extracted text instead of compressed container size", () => {
    const item = harness();
    const bytes = docxBytes({ mediaBytes: 700 * 1024 });
    expect(bytes.byteLength).toBeGreaterThan(512 * 1024);
    const record = item.service.store({
      conversationId: item.conversation.id,
      filename: "media-heavy.docx",
      mimeType: DOCX_MIME,
      bytes,
    });
    expect(item.service.prepareForTurn(item.conversation.id, [record.id])!.promptContext)
      .toContain("[DOCX heading 1]");
    item.database.close();
  });

  test("stores PDF bytes with deterministic page text preview and durable page locators", () => {
    const item = harness();
    const bytes = pdfBytes();
    const record = item.service.store({
      conversationId: item.conversation.id,
      filename: "memory-report.pdf",
      mimeType: PDF_MIME,
      bytes,
    });
    expect(record).toMatchObject({
      documentKind: "pdf",
      mimeType: PDF_MIME,
      parser: "safe-pdf-structural-text",
      parserVersion: "1",
      preview: {
        kind: "pdf",
        previewMode: "page-text",
        pageCount: 2,
        sourceLocatorCount: 2,
        pages: [{ page: 1, textChars: 17 }, { page: 2, textChars: 15 }],
      },
    });
    expect(record.extractedText).toBe("[PDF page 1] Page one verified\n[PDF page 2] Page two stable");
    const context = item.service.prepareForTurn(item.conversation.id, [record.id])!.promptContext;
    expect(context).toContain("kind=pdf");
    expect(context).toContain(`read_only_local_file=${JSON.stringify(record.storedPath)}`);
    item.database.close();
  });

  test("fails closed on MIME/signature mismatch, active content, traversal, and unsupported PDF filters", () => {
    const item = harness();
    expectAttachmentError(() => item.service.store({ conversationId: item.conversation.id,
      filename: "wrong.docx", mimeType: PDF_MIME, bytes: docxBytes() }), "document_mime_mismatch");
    expectAttachmentError(() => item.service.store({ conversationId: item.conversation.id,
      filename: "wrong.pdf", mimeType: PDF_MIME, bytes: new TextEncoder().encode("not-a-pdf") }),
    "document_signature_mismatch");
    expectAttachmentError(() => item.service.store({ conversationId: item.conversation.id,
      filename: "macro.docx", mimeType: DOCX_MIME, bytes: docxBytes({ macro: true }) }), "document_active_content");
    expectAttachmentError(() => item.service.store({ conversationId: item.conversation.id,
      filename: "traversal.docx", mimeType: DOCX_MIME, bytes: docxBytes({ traversal: true }) }),
    "document_archive_path_invalid");
    expectAttachmentError(() => item.service.store({ conversationId: item.conversation.id,
      filename: "active.pdf", mimeType: PDF_MIME, bytes: pdfBytes({ active: true }) }), "document_active_content");
    expectAttachmentError(() => item.service.store({ conversationId: item.conversation.id,
      filename: "filter.pdf", mimeType: PDF_MIME, bytes: pdfBytes({ badFilter: true }) }),
    "document_pdf_unsupported_filter");
    expect(item.database.listAttachments(item.conversation.id).filter(a => a.status === "ready")).toHaveLength(0);
    item.database.close();
  });

  test("revalidates managed bytes and parser metadata before a document reaches a Turn", () => {
    const item = harness();
    const record = item.service.store({ conversationId: item.conversation.id,
      filename: "stable.pdf", mimeType: PDF_MIME, bytes: pdfBytes() });
    item.database.sqlite.query("UPDATE attachments SET preview_json = ? WHERE id = ?")
      .run(JSON.stringify({ ...record.preview, pageCount: 99 }), record.id);
    expectAttachmentError(() => item.service.prepareForTurn(item.conversation.id, [record.id]),
      "attachment_document_metadata_mismatch");
    item.database.sqlite.query("UPDATE attachments SET preview_json = ? WHERE id = ?")
      .run(JSON.stringify(record.preview), record.id);
    writeFileSync(record.storedPath, Buffer.concat([readFileSync(record.storedPath), Buffer.from("tamper")]));
    expectAttachmentError(() => item.service.prepareForTurn(item.conversation.id, [record.id]),
      "attachment_integrity_failed");
    item.database.close();
  });

  test("rejects a database path substitution outside managed attachment storage", () => {
    const item = harness();
    const record = item.service.store({ conversationId: item.conversation.id,
      filename: "stable.pdf", mimeType: PDF_MIME, bytes: pdfBytes() });
    const outside = join(item.root, "outside.pdf");
    writeFileSync(outside, pdfBytes());
    item.database.sqlite.query("UPDATE attachments SET stored_path = ? WHERE id = ?").run(outside, record.id);
    expectAttachmentError(() => item.service.requireStored(item.database.getAttachment(record.id)!),
      "attachment_storage_boundary");
    item.database.close();
  });

  test("keeps existing UTF-8 text attachments on the legacy path", () => {
    const item = harness();
    const record = item.service.store({ conversationId: item.conversation.id,
      filename: "notes.md", mimeType: "text/markdown", bytes: new TextEncoder().encode("# Notes") });
    expect(record).toMatchObject({ documentKind: "text", parser: null, parserVersion: null,
      extractedText: null, preview: null });
    expect(item.service.prepareForTurn(item.conversation.id, [record.id])!.promptContext).toContain("# Notes");
    item.database.close();
  });

  test("upgrades existing text attachment rows without rewriting their managed bytes", () => {
    const item = harness();
    const record = item.service.store({ conversationId: item.conversation.id,
      filename: "legacy.txt", mimeType: "text/plain", bytes: new TextEncoder().encode("legacy bytes") });
    const originalBytes = readFileSync(record.storedPath);
    item.database.close();
    const legacy = new Database(join(item.root, "workbench.sqlite"), { strict: true });
    legacy.exec(`
      ALTER TABLE attachments RENAME TO attachments_p5_source;
      CREATE TABLE attachments (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
        filename TEXT NOT NULL,
        stored_path TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
        sha256 TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('ready','failed')),
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(conversation_id, id)
      );
      INSERT INTO attachments SELECT id,conversation_id,message_id,filename,stored_path,mime_type,size_bytes,
        sha256,status,error,created_at,updated_at FROM attachments_p5_source;
      DROP TABLE attachments_p5_source;
    `);
    legacy.close();
    const upgraded = new WorkbenchDatabase(join(item.root, "workbench.sqlite"));
    expect(upgraded.getAttachment(record.id)).toMatchObject({ documentKind: "text", parser: null,
      parserVersion: null, extractedText: null, preview: null });
    expect(readFileSync(record.storedPath).equals(originalBytes)).toBe(true);
    expect(upgraded.getMeta("document_attachment_schema_version")).toBe("1");
    upgraded.close();
  });

  test("routes one canonical DOCX output and rejects conflicting output types before creating a Turn", async () => {
    const item = harness();
    let dispatches = 0;
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
      dispatches += 1;
      expect(options.artifactType).toBe("docx");
      await emit({ type: "thread.started", thread_id: "019ff0ab-30ef-7220-af3d-2d5c0b09082e" });
      await emit({ type: "item.completed", item: { id: "document", type: "agent_message",
        text: "# 稳定文档\n\n## 结果\nDOCX 输出链已验证。" } });
      return { exitCode: 0, threadId: "019ff0ab-30ef-7220-af3d-2d5c0b09082e", stderr: "", cancelled: false };
    } };
    const manager = new ConversationManager(item.database, runner, new WorkbenchLogger(join(item.root, "workbench.log")),
      new ArtifactService(item.database, join(item.root, "artifacts")));
    expect(resolveUnsupportedDocumentArtifactType("分析附件 report.pdf 的内容")).toBeNull();
    expect(resolveUnsupportedDocumentArtifactType("请分析附件里的 PDF 文档并总结。")).toBeNull();
    expect(resolveUnsupportedDocumentArtifactType("请帮我阅读 Word 文档中的表格。")).toBeNull();
    expect(resolveUnsupportedDocumentArtifactType("请生成一份 DOCX 文档")).toBe("docx");
    expect(resolveUnsupportedDocumentArtifactType("Please create a PDF document")).toBe("pdf");
    expect(resolveUnsupportedDocumentArtifactType("Create DOCX and PDF copies")).toBe("docx");
    await manager.submitTurn(item.conversation.id, "请生成一份 DOCX 文档");
    for (let index = 0; index < 500 && manager.activeTurnCount(); index += 1) await Bun.sleep(10);
    expect(item.database.listArtifacts(item.conversation.id)[0]).toMatchObject({ type: "docx", status: "ready",
      mimeType: DOCX_MIME, parser: "safe-docx-ooxml", verificationStatus: "passed" });
    expect(dispatches).toBe(1);

    const messagesBeforeConflict = item.database.listMessages(item.conversation.id).length;
    try {
      await manager.submitTurn(item.conversation.id, "Create DOCX and PDF copies");
      throw new Error("Expected WorkbenchError");
    } catch (error) {
      expect(error).toBeInstanceOf(WorkbenchError);
      expect((error as WorkbenchError).code).toBe("ambiguous_artifact_type");
    }
    expect(item.database.listMessages(item.conversation.id)).toHaveLength(messagesBeforeConflict);
    expect(dispatches).toBe(1);
    item.database.close();
  });
});
