import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { strToU8, unzipSync, zipSync, type Zippable, type ZipOptions } from "fflate";
import { validateDocumentArtifactBytes } from "../src/artifacts/document-verifier";
import {
  generateStructuredDocumentBytes,
  parseStructuredDocument,
  structuredDocumentDecorationsFromRequest,
  structuredDocumentPlainTexts,
} from "../src/artifacts/semantic-office-document";
import { analyzeSafeDocument, DOCX_MIME } from "../src/documents/safe-document";

const ZIP_EPOCH = new Date("1980-01-01T00:00:00.000Z");

function deterministicEntry(value: string): [Uint8Array, ZipOptions] {
  return [strToU8(value), { mtime: ZIP_EPOCH, level: 6 }];
}

function docxWithBody(body: string): Uint8Array {
  const entries: Zippable = {
    "[Content_Types].xml": deterministicEntry(`<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`),
    "_rels/.rels": deterministicEntry(`<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`),
    "word/document.xml": deterministicEntry(`<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}<w:sectPr/></w:body></w:document>`),
  };
  return zipSync(entries, { level: 6, mtime: ZIP_EPOCH });
}

const frozenR2BrowserFinal = `# 智罗盘 DOCX 稳定性真实验收

这是一次隔离、无业务副作用的真实 DOCX 输出验收，由 Browser ChatGPT 作为模型 Provider 提供文档语义内容，由 Codex Harness 作为唯一语义 Agent 负责权限、工具调用与任务状态。

## 执行摘要

验证命令已成功完成，退出码为 0，并返回非空工具结果。该隔离验收用于确认 DOCX 语义内容、工具验证结果、分页结构与关键标记能够稳定传递。

## 验证表

| 项目 | 状态 | 证据 |
| --- | --- | --- |
| Provider | 通过 | 浏览器 ChatGPT 只提供模型内容 |
| 工具结果 | 通过 | DOCX_TOOL_RESULT_D4058E9_1F7829CB |

- 持续执行
- 状态恢复
- 下载校验

稳定运行 ✓ / 中文 / Ω

<!-- pagebreak -->

## 第二页复核

DOCX_PAGE_TWO_D4058E9_1F7829CB`;

describe("DOCX WordprocessingML line-break readback", () => {
  test("recovers every item from native WordprocessingML numbering", async () => {
    const spec = parseStructuredDocument("# T\n\n- A\n- B\n- C");
    const bytes = await generateStructuredDocumentBytes(spec, "docx");
    const validation = validateDocumentArtifactBytes({ bytes, filename: "minimal.docx", type: "docx", expectedSpec: spec });
    expect(validation.analysis.extractedText).toContain("[DOCX unordered list item 2] A");
    expect(validation.analysis.extractedText).toContain("[DOCX unordered list item 4] C");
    expect(validation.analysis.preview).toMatchObject({ listCount: 1, listItemCount: 3,
      orderedListCount: 0, unorderedListCount: 1 });
  });

  test("recovers all semantic blocks from the frozen R2 Browser final", async () => {
    expect(createHash("sha256").update(frozenR2BrowserFinal).digest("hex").toUpperCase())
      .toBe("7B78CD57F9299E925B6AA9DA164C201F5D1032158DC47CE28A660FA2957F5023");
    const spec = parseStructuredDocument(frozenR2BrowserFinal);
    expect(structuredDocumentPlainTexts(spec)).toHaveLength(20);
    const bytes = await generateStructuredDocumentBytes(spec, "docx");
    const validation = validateDocumentArtifactBytes({ bytes, filename: "r2.docx", type: "docx", expectedSpec: spec });
    expect(validation.analysis.extractedText).toContain("[DOCX unordered list item 6] 持续执行");
    expect(validation.analysis.extractedText).toContain("[DOCX unordered list item 8] 下载校验");
    expect(validation.analysis.extractedText).toContain("稳定运行 ✓ / 中文 / Ω");
    expect(validation.analysis.extractedText).toContain("DOCX_PAGE_TWO_D4058E9_1F7829CB");
    expect(validation.analysis.preview).toMatchObject({ headingCount: 4, tableCount: 1, explicitPageBreaks: 1,
      listCount: 1, listItemCount: 3, unorderedListCount: 1 });
  });

  test("binds explicit header, footer, and list semantics to native OOXML parts", async () => {
    const request = "生成 DOCX。DOCX 页眉必须包含 DOCX_HEADER_TEST，页脚必须包含 DOCX_FOOTER_TEST。";
    const decorations = structuredDocumentDecorationsFromRequest(request, "docx");
    const spec = parseStructuredDocument("# 标题\n\n正文\n\n- 项目一\n- 项目二", decorations);
    const bytes = await generateStructuredDocumentBytes(spec, "docx");
    const archive = unzipSync(bytes);
    const xml = (name: string) => new TextDecoder().decode(archive[name]);
    expect(xml("word/document.xml")).toContain('<w:headerReference w:type="default" r:id="rId3"/>');
    expect(xml("word/document.xml")).toContain('<w:footerReference w:type="default" r:id="rId4"/>');
    expect(xml("word/header1.xml")).toContain("DOCX_HEADER_TEST");
    expect(xml("word/footer1.xml")).toContain("DOCX_FOOTER_TEST");
    expect(xml("word/numbering.xml")).toContain('<w:numFmt w:val="bullet"/>');
    expect(xml("word/document.xml")).toContain("<w:numPr>");
    const validation = validateDocumentArtifactBytes({ bytes, filename: "semantic.docx", type: "docx",
      expectedSpec: spec, artifactId: "artifact-docx-native-semantics", generatorVersion: "3" });
    expect(validation.analysis.preview).toMatchObject({ previewMode: "structured-document",
      headerCount: 1, footerCount: 1, headerTexts: ["DOCX_HEADER_TEST"], footerTexts: ["DOCX_FOOTER_TEST"],
      listCount: 1, listItemCount: 2, unorderedListCount: 1 });

    const missingHeaderReference = zipSync({ ...archive,
      "word/document.xml": deterministicEntry(xml("word/document.xml").replace(/<w:headerReference[^>]+\/>/u, "")),
    }, { level: 6, mtime: ZIP_EPOCH });
    expect(() => analyzeSafeDocument({ filename: "missing-reference.docx", mimeType: DOCX_MIME,
      bytes: missingHeaderReference })).toThrow("header/footer references");
    const missingNumberingRelationship = zipSync({ ...archive,
      "word/_rels/document.xml.rels": deterministicEntry(xml("word/_rels/document.xml.rels")
        .replace(/<Relationship[^>]+\/numbering"[^>]+\/>/u, "")),
    }, { level: 6, mtime: ZIP_EPOCH });
    expect(() => analyzeSafeDocument({ filename: "missing-numbering.docx", mimeType: DOCX_MIME,
      bytes: missingNumberingRelationship })).toThrow("numbering relationship");
    const changedHeader = zipSync({ ...archive,
      "word/header1.xml": deterministicEntry(xml("word/header1.xml").replace("DOCX_HEADER_TEST", "WRONG_HEADER")),
    }, { level: 6, mtime: ZIP_EPOCH });
    expect(() => validateDocumentArtifactBytes({ bytes: changedHeader, filename: "changed-header.docx", type: "docx",
      expectedSpec: spec, artifactId: "artifact-docx-native-semantics", generatorVersion: "3" }))
      .toThrow(/semantic block|structural readback/);
  });

  test("keeps adjacent text, breaks, tabs, paired breaks, Unicode, and XML entities in order", () => {
    const bytes = docxWithBody(`<w:p><w:r><w:t>Alpha &amp; 中文</w:t><w:br/><w:t>Beta &#x2713;</w:t><w:tab/><w:t>Gamma</w:t><w:br></w:br><w:t>&#937;</w:t></w:r></w:p>`);
    const analysis = analyzeSafeDocument({ filename: "mixed.docx", mimeType: DOCX_MIME, bytes });
    expect(analysis.extractedText).toBe("[DOCX paragraph 1] Alpha & 中文\nBeta ✓\tGamma\nΩ");
    expect(analysis.preview).toMatchObject({ paragraphCount: 1, headingCount: 0, tableCount: 0, explicitPageBreaks: 0 });
  });

  test("still fails closed on an unsupported entity after a line break", () => {
    const bytes = docxWithBody("<w:p><w:r><w:t>safe</w:t><w:br/><w:t>&unknown;</w:t></w:r></w:p>");
    expect(() => analyzeSafeDocument({ filename: "entity.docx", mimeType: DOCX_MIME, bytes }))
      .toThrow("unsupported entity reference");
  });
});
