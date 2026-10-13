import { expect, test } from "bun:test";
import { parseStructuredDocument, generateStructuredDocumentBytes } from "../src/artifacts/semantic-office-document";
import { validateDocumentArtifactBytes } from "../src/artifacts/document-verifier";

test("structured prose consumes emphasis and separators while preserving code and escaped literals", () => {
  const spec = parseStructuredDocument('# **标题**\n\n**本金** 与 *风险*，`a ** b`，\\*字面\\*\n\n* * *\n\n> 不保证收益。');
  expect(spec.title).toBe('标题');
  expect(spec.blocks).toEqual([
    {kind:'heading',level:1,text:'标题'},
    {kind:'paragraph',text:'本金 与 风险，a ** b，*字面*'},
    {kind:'paragraph',text:'不保证收益。'},
  ]);
  const fence = parseStructuredDocument('# 代码\n\n```text\n**literal**\n* * *\n```');
  expect(fence.blocks[1]).toEqual({kind:'paragraph',text:'**literal**\n* * *'});
  const math = parseStructuredDocument('# 运算\n\na * b * c; x_y_z; 2 ** 3; **unclosed');
  expect(math.blocks[1]).toEqual({kind:'paragraph',text:'a * b * c; x_y_z; 2 ** 3; **unclosed'});
});

test("a PDF table header is not left alone at the bottom of a page", async () => {
  const body = '# Table\n\n' + 'line\n'.repeat(38) + '\n|HEADER_UNIQUE|B|\n|-|-|\n|ROW_UNIQUE|C|';
  const spec = parseStructuredDocument(body);
  const bytes = await generateStructuredDocumentBytes(spec,'pdf');
  const result = validateDocumentArtifactBytes({bytes,filename:'table.pdf',type:'pdf',expectedSpec:spec});
  const pages = result.analysis.extractedText.split(/\[PDF page \d+\]/).slice(1);
  expect(pages.length).toBeGreaterThan(1);
  expect(pages.filter(p=>p.includes('HEADER_UNIQUE'))).toHaveLength(1);
  expect(pages.find(p=>p.includes('HEADER_UNIQUE'))).toContain('ROW_UNIQUE');
},120000);

test("a paragraph spanning PDF pages is read back without generated page furniture", async () => {
  const paragraph = '这是连续正文用于验证自然分页不会丢失任何字符。'.repeat(120);
  const spec = parseStructuredDocument('# Cross page\n\n' + paragraph);
  const bytes = await generateStructuredDocumentBytes(spec, 'pdf');
  const validated = validateDocumentArtifactBytes({bytes,filename:'cross-page.pdf',type:'pdf',expectedSpec:spec});
  expect(validated.analysis.preview.pageCount).toBeGreaterThan(1);
  const changed = parseStructuredDocument('# Cross page\n\n' + paragraph.replace('自然分页', '确实缺失'));
  expect(() => validateDocumentArtifactBytes({bytes,filename:'cross-page.pdf',type:'pdf',expectedSpec:changed}))
    .toThrow('semantic block');
}, 120000);

test("adjacent PDF headings stay with the following body instead of stranding a parent heading", async () => {
  const spec = parseStructuredDocument('# Heading chain\n\n' + 'line\n'.repeat(35)
    + '\n## PARENT_UNIQUE\n\n### CHILD_UNIQUE\n\nBODY_UNIQUE');
  const bytes = await generateStructuredDocumentBytes(spec, 'pdf');
  const result = validateDocumentArtifactBytes({bytes,filename:'headings.pdf',type:'pdf',expectedSpec:spec});
  const pages = result.analysis.extractedText.split(/\[PDF page \d+\]/).slice(1);
  expect(pages.length).toBeGreaterThan(0);
  const parentPage = pages.find(page=>page.includes('PARENT_UNIQUE'));
  expect(parentPage).toContain('CHILD_UNIQUE');
  expect(parentPage).toContain('BODY_UNIQUE');
},120000);
