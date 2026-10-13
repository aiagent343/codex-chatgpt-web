import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { resolveArtifactRequestType, documentRevisionType } from "../src/workbench/artifacts";
import { generateStructuredDocumentBytes, parseStructuredDocument, structuredDocumentDecorationsFromRequest } from "../src/artifacts/semantic-office-document";
import { validateDocumentArtifactBytes } from "../src/artifacts/document-verifier";
import { createAcceptanceContract } from "../src/workbench/mission/acceptance";

const requests = ["我的意思是这份pdf做的精美一点，商务风格。", "把这个PDF做得更专业一些", "这份 PDF 排版漂亮一点", "请让这份PDF更有商务风格", "给这份 PDF 换个商务版式", "将这份PDF设计得更精美", "Make this PDF look more professional"];
test("colloquial visual revisions still require a newly delivered PDF", () => {
  for (const prompt of requests) {
    expect(documentRevisionType(prompt)).toBe("pdf");
    expect(resolveArtifactRequestType(prompt)).toBe("pdf");
    expect(createAcceptanceContract({missionId:"style-fixture",cwd:".",originalUserRequest:prompt}).requirements.some(r=>r.type==="ARTIFACT_READY")).toBe(true);
  }
});
test("visual revision wording does not turn comments or questions into output", () => {
  for (const prompt of ["这份PDF已经做得很精美了", "这份PDF是商务风格", "如何让PDF更精美？", "这个PDF做得精美吗？", "不要把PDF做得更精美", "旧日志写着把PDF做得精美一点", "只给我PDF排版建议", "PDF更有商务风格的建议，只返回文字，不生成文件"]) {
    expect(resolveArtifactRequestType(prompt)).toBeNull();
  }
});
test("business appearance is a bounded rendering option, not prose", () => {
  for (const prompt of [requests[0]!, "把这份PDF修改得更有商务风格", "生成一份精美商务风格的PDF", "商务风格PDF，不要增加未核实内容", "Restyle this PDF with a professional business layout"]) {
    expect(structuredDocumentDecorationsFromRequest(prompt,"pdf")).toEqual({pdfStyle:"business"});
  }
  for (const prompt of ["生成普通PDF", "不要商务风格，生成普通PDF", "总结旧日志：PDF做得精美一点", "如何给PDF设置商务风格？"]) expect(structuredDocumentDecorationsFromRequest(prompt,"pdf")).toEqual({});
  expect(structuredDocumentDecorationsFromRequest(requests[0]!,"docx")).toEqual({});
});
test("business PDF changes actual rendered bytes while retaining all verified content", async () => {
  const body="# 季度运营管理报告\n\n内部演示样本，不代表真实业务数据。\n\n## 一、执行摘要\n\n本页用于验证商务排版、中文字体及文件交付。数据完整性比视觉修饰优先。\n\n## 二、关键指标\n\n| 指标 | 本期 | 说明 |\n| --- | --- | --- |\n| 样本数 | 17 | 固定测试数据 |\n| 待办项 | 3 | 演示字段 |\n| 已复核 | 14 | 演示字段 |\n\n## 三、行动安排\n\n1. 确认资料来源。\n2. 区分事实、建议与未验证事项。\n3. 保留原文档与新版本。\n\n<!-- pagebreak -->\n\n## 四、范围与限制\n\n本文档仅用于程序排版验证，不涉及文件移动、交易或外部业务操作。\n\n| 阶段 | 验证目标 |\n| --- | --- |\n| 生成 | 真实 PDF 字节 |\n| 交付 | 普通网页下载 |\n| 复核 | 中文、表格、页码 |";
  const plain=parseStructuredDocument(body), styled=parseStructuredDocument(body,structuredDocumentDecorationsFromRequest(requests[0]!,"pdf"));
  const [a,b]=await Promise.all([generateStructuredDocumentBytes(plain,"pdf"),generateStructuredDocumentBytes(styled,"pdf")]);
  expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false);
  const result=validateDocumentArtifactBytes({bytes:b,filename:"business-layout-fixture.pdf",type:"pdf",expectedSpec:styled});
  expect(result.analysis.preview.pageCount).toBe(2);
  expect(result.analysis.extractedText).toContain("17");
  expect(result.analysis.extractedText).toContain("范围与限制");
  if(process.env.Q14_PDF_STYLE_OUTPUT) writeFileSync(process.env.Q14_PDF_STYLE_OUTPUT,b,{flag:"wx"});
},60000);
