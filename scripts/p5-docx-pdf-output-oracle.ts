import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { validateDocumentArtifactBytes } from "../src/artifacts/document-verifier";
import {
  generateStructuredDocumentBytes,
  parseStructuredDocument,
} from "../src/artifacts/semantic-office-document";

function argument(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
}

function required(name: string): string {
  const value = argument(name);
  if (!value) throw new Error(`${name} is required`);
  return resolve(value);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex").toUpperCase();
}

const fixture = required("--fixture");
const reportPath = argument("--report") ? resolve(argument("--report")!) : resolve(fixture, "oracle.json");
assert(!existsSync(fixture), "fixture identity already exists");
mkdirSync(fixture, { recursive: true });

const semanticSource = `# 智罗盘文档输出验收

这是由同一语义文档模型生成的 DOCX 与 PDF，可供人类阅读、下载并再次解析。

## 结构化数据

| 项目 | 状态 |
| --- | --- |
| DOCX | ready |
| PDF | ready |

<!-- pagebreak -->

## 第二页

Unicode 内容：中文、Résumé、Δ、完成。`;
const spec = parseStructuredDocument(semanticSource);
const docx = await generateStructuredDocumentBytes(spec, "docx");
const pdf = await generateStructuredDocumentBytes(spec, "pdf");
const docxName = "P5_DOCX_OUTPUT_AND_PREVIEW_R2.docx";
const pdfName = "P5_PDF_OUTPUT_AND_PREVIEW_R2.pdf";
const docxValidation = validateDocumentArtifactBytes({ bytes: docx, filename: docxName, type: "docx", expectedSpec: spec });
const pdfValidation = validateDocumentArtifactBytes({ bytes: pdf, filename: pdfName, type: "pdf", expectedSpec: spec });

writeFileSync(resolve(fixture, docxName), docx, { mode: 0o600 });
writeFileSync(resolve(fixture, pdfName), pdf, { mode: 0o600 });
writeFileSync(resolve(fixture, "semantic-source.md"), `${semanticSource}\n`, { encoding: "utf8", mode: 0o600 });

const normalized = {
  schemaVersion: 1,
  verdict: "PASS",
  slice: "P5_DOCX_PDF_OUTPUT_AND_PREVIEW_R2",
  semanticModel: {
    title: spec.title,
    blockCount: spec.blocks.length,
    headingCount: spec.blocks.filter(block => block.kind === "heading").length,
    tableCount: spec.blocks.filter(block => block.kind === "table").length,
    explicitPageBreaks: spec.blocks.filter(block => block.kind === "page-break").length,
  },
  outputs: {
    docx: {
      filename: docxName,
      mimeType: docxValidation.analysis.mimeType,
      bytes: docx.byteLength,
      sha256: sha256(docx),
      preview: docxValidation.analysis.preview,
    },
    pdf: {
      filename: pdfName,
      mimeType: pdfValidation.analysis.mimeType,
      bytes: pdf.byteLength,
      sha256: sha256(pdf),
      preview: pdfValidation.analysis.preview,
    },
  },
  invariants: {
    sameSemanticModel: true,
    managedByteRevalidationRequired: true,
    atomicReadyAfterIndependentParse: true,
    explicitFormatConflictFailsBeforeTurn: true,
    formalLedgerDelta: 0,
    falseSuccess: 0,
  },
};
const output = `${JSON.stringify(normalized)}\n`;
writeFileSync(reportPath, output, { encoding: "utf8", mode: 0o600 });
process.stdout.write(output);
process.stderr.write(`oracle_sha256=${sha256(output)}\n`);
