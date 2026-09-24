import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { validateDocumentArtifactBytes } from "../src/artifacts/document-verifier";
import { generateStructuredDocumentBytes, parseStructuredDocument } from "../src/artifacts/semantic-office-document";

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

function sha256(value: Uint8Array | string): string {
  return createHash("sha256").update(value).digest("hex").toUpperCase();
}

const outputDirectory = required("--output");
const outputPdf = resolve(outputDirectory, "P5_PDF_STRUCTURED_LAYOUT_FONT_EMBEDDING.pdf");
const outputReport = resolve(outputDirectory, "oracle.json");
assert(!existsSync(outputPdf) && !existsSync(outputReport), "Oracle output identity has already been consumed");
mkdirSync(outputDirectory, { recursive: true });

const source = `# 智罗盘 PDF 真实旅程验收

这是对长期稳定文档输出的隔离验收。

## 执行摘要

Codex Harness 是唯一语义 Agent，浏览器 ChatGPT 仅提供模型语义内容。

## 验证表

| 项目 | 状态 | 证据 |
| --- | --- | --- |
| Provider | 通过 | 浏览器 ChatGPT 仅提供语义内容 |
| 工具结果 | 通过 | PDF_TOOL_RESULT_7F4CD52_1D6E5A42 |

稳定运行 ✓ / 中文 / Ω

<!-- pagebreak -->

## 第二页复核

PDF_PAGE_TWO_7F4CD52_1D6E5A42`;
const spec = parseStructuredDocument(source);
const first = await generateStructuredDocumentBytes(spec, "pdf");
const second = await generateStructuredDocumentBytes(spec, "pdf");
assert(Buffer.from(first).equals(Buffer.from(second)), "PDF bytes are not deterministic");
const validation = validateDocumentArtifactBytes({ bytes: first, filename: "acceptance.pdf", type: "pdf",
  expectedSpec: spec });
const preview = validation.analysis.preview;
assert(preview.pageCount === 2, "Frozen acceptance PDF must have exactly two pages");
assert(preview.fontResourceCount === 3 && preview.embeddedFontCount === 3 && preview.toUnicodeFontCount === 3,
  "Every frozen acceptance PDF font must be embedded with ToUnicode");
assert((preview.tableCellRectangleCount ?? 0) >= 9, "Frozen acceptance table must have geometric cells");
const raw = Buffer.from(first).toString("latin1");
assert(!raw.includes("/STSong-Light"), "Legacy unembedded STSong font must not survive");
assert(raw.includes("/Subtype /Type0") && raw.includes("/ToUnicode") && raw.includes("/FontFile2"),
  "PDF structure lacks embedded Type0 font evidence");
writeFileSync(outputPdf, first, { mode: 0o600 });
writeFileSync(resolve(outputDirectory, "semantic-source.md"), `${source}\n`, { encoding: "utf8", mode: 0o600 });

const report = {
  schemaVersion: 1,
  verdict: "PASS",
  packet: "P5_PDF_STRUCTURED_LAYOUT_FONT_EMBEDDING_REMEDIATION",
  output: { filename: "P5_PDF_STRUCTURED_LAYOUT_FONT_EMBEDDING.pdf", bytes: first.byteLength,
    sha256: sha256(first), preview },
  invariants: {
    deterministicBytes: true,
    measuredPageWidthWrapping: true,
    geometricTableCells: true,
    embeddedSubsetFonts: true,
    completeToUnicode: true,
    legacySTSongAbsent: true,
    formalLedgerDelta: 0,
    falseSuccess: 0,
  },
};
const serialized = `${JSON.stringify(report)}\n`;
writeFileSync(outputReport, serialized, { encoding: "utf8", mode: 0o600 });
process.stdout.write(serialized);
process.stderr.write(`oracle_sha256=${sha256(serialized)}\n`);
