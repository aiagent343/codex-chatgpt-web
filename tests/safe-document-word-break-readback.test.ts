import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { strToU8, zipSync, type Zippable, type ZipOptions } from "fflate";
import { validateDocumentArtifactBytes } from "../src/artifacts/document-verifier";
import {
  generateStructuredDocumentBytes,
  parseStructuredDocument,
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
  test("recovers every line after repeated serializer w:br tokens", async () => {
    const spec = parseStructuredDocument("# T\n\n- A\n- B\n- C");
    const bytes = await generateStructuredDocumentBytes(spec, "docx");
    const validation = validateDocumentArtifactBytes({ bytes, filename: "minimal.docx", type: "docx", expectedSpec: spec });
    expect(validation.analysis.extractedText).toContain("- A\n- B\n- C");
  });

  test("recovers all 18 semantic blocks from the frozen R2 Browser final", async () => {
    expect(createHash("sha256").update(frozenR2BrowserFinal).digest("hex").toUpperCase())
      .toBe("7B78CD57F9299E925B6AA9DA164C201F5D1032158DC47CE28A660FA2957F5023");
    const spec = parseStructuredDocument(frozenR2BrowserFinal);
    expect(structuredDocumentPlainTexts(spec)).toHaveLength(18);
    const bytes = await generateStructuredDocumentBytes(spec, "docx");
    const validation = validateDocumentArtifactBytes({ bytes, filename: "r2.docx", type: "docx", expectedSpec: spec });
    expect(validation.analysis.extractedText).toContain("- 持续执行\n- 状态恢复\n- 下载校验");
    expect(validation.analysis.extractedText).toContain("稳定运行 ✓ / 中文 / Ω");
    expect(validation.analysis.extractedText).toContain("DOCX_PAGE_TWO_D4058E9_1F7829CB");
    expect(validation.analysis.preview).toMatchObject({ headingCount: 4, tableCount: 1, explicitPageBreaks: 1 });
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
