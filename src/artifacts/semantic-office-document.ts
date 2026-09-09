import { strToU8, zipSync, type Zippable, type ZipOptions } from "fflate";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ArtifactType, DocumentBlock, StructuredDocumentSpec } from "./types";

export const MAX_STRUCTURED_DOCUMENT_BYTES = 512 * 1024;
const ZIP_EPOCH = new Date("1980-01-01T00:00:00.000Z");
const PDF_EPOCH = new Date("1980-01-01T00:00:00.000Z");
const PDF_PAGE = { width: 595.28, height: 841.89, margin: 54, footerY: 813 } as const;
const PDF_BODY_WIDTH = PDF_PAGE.width - PDF_PAGE.margin * 2;
const PDF_CONTENT_BOTTOM = PDF_PAGE.height - PDF_PAGE.margin;
const PDF_FONT_FILES = [
  { name: "NotoSansSC", packageName: "@fontsource/noto-sans-sc", filename: "noto-sans-sc-chinese-simplified-400-normal.woff" },
  { name: "NotoSans", packageName: "@fontsource/noto-sans", filename: "noto-sans-greek-400-normal.woff" },
  { name: "NotoSansSymbols2", packageName: "@fontsource/noto-sans-symbols-2", filename: "noto-sans-symbols-2-symbols-400-normal.woff" },
] as const;
type PdfFontName = typeof PDF_FONT_FILES[number]["name"];
type PdfDocument = typeof import("pdfkit");
interface PdfDocumentOptions {
  autoFirstPage?: boolean;
  bufferPages?: boolean;
  compress?: boolean;
  pdfVersion?: "1.7";
  info?: Record<string, string | Date>;
}
type PdfDocumentConstructor = new(options?: PdfDocumentOptions) => PdfDocument;
interface PdfFontCoverage { hasGlyphForCodePoint(codePoint: number): boolean }
interface PdfRun { font: PdfFontName; text: string }
interface PdfLayoutState { doc: PdfDocument; y: number; pageHasContent: boolean }
const nodeRequire = createRequire(import.meta.url);
let pdfDocumentConstructor: PdfDocumentConstructor | null = null;
let pdfFontAssets: Array<typeof PDF_FONT_FILES[number] & { path: string; coverage: PdfFontCoverage }> | null = null;

function normalizedInput(value: string): string {
  if (value.includes("\0")) throw new Error("Document semantic source must not contain NUL bytes");
  const normalized = value.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
  if (!normalized || Buffer.byteLength(normalized, "utf8") > MAX_STRUCTURED_DOCUMENT_BYTES) {
    throw new Error(`Document semantic source must contain 1 to ${MAX_STRUCTURED_DOCUMENT_BYTES} UTF-8 bytes`);
  }
  return normalized;
}

function tableCells(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(value => value.trim());
}

function tableSeparator(line: string): boolean {
  const cells = tableCells(line);
  return cells.length > 0 && cells.every(cell => /^:?-{3,}:?$/.test(cell));
}

const PAGE_BREAK_MARKER = /^<!--\s*page(?:[\s_-]?break)\s*-->$/iu;

function semanticPageBreakLines(lines: string[]): Set<number> {
  const result = new Set<number>();
  let fence: { character: "`" | "~"; length: number } | null = null;
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    const marker = /^(`{3,}|~{3,})/.exec(trimmed)?.[1];
    if (fence) {
      if (marker?.[0] === fence.character && marker.length >= fence.length
        && marker === trimmed) fence = null;
      continue;
    }
    if (marker) {
      fence = { character: marker[0] as "`" | "~", length: marker.length };
      continue;
    }
    // Only a standalone, unescaped protocol marker (or legacy form-feed line) is structural.
    // Inline examples and fenced-code documentation remain ordinary document text.
    if (PAGE_BREAK_MARKER.test(trimmed) || line === "\f") result.add(index);
  }
  return result;
}

export function parseStructuredDocument(markdown: string): StructuredDocumentSpec {
  const normalized = normalizedInput(markdown);
  const lines = normalized.split("\n");
  const pageBreakLines = semanticPageBreakLines(lines);
  const h1 = lines.filter(line => /^#\s+\S/u.test(line));
  if (h1.length !== 1) throw new Error("Document semantic source must contain exactly one level-1 title");
  const title = h1[0]!.replace(/^#\s+/u, "").trim();
  const blocks: DocumentBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!.trimEnd();
    if (pageBreakLines.has(index)) {
      blocks.push({ kind: "page-break" });
      index += 1;
      continue;
    }
    if (!line.trim()) { index += 1; continue; }
    const heading = /^(#{1,6})\s+(.+)$/u.exec(line);
    if (heading) {
      blocks.push({ kind: "heading", level: heading[1]!.length as 1 | 2 | 3 | 4 | 5 | 6,
        text: heading[2]!.trim() });
      index += 1;
      continue;
    }
    if (line.trim().startsWith("|") && index + 1 < lines.length && tableSeparator(lines[index + 1]!)) {
      const rows = [tableCells(line)];
      index += 2;
      while (index < lines.length && lines[index]!.trim().startsWith("|")) {
        rows.push(tableCells(lines[index]!));
        index += 1;
      }
      const width = rows[0]!.length;
      if (width === 0 || rows.some(row => row.length !== width || row.some(cell => !cell))) {
        throw new Error("Document table rows must have the same non-empty cell count");
      }
      blocks.push({ kind: "table", rows });
      continue;
    }
    const paragraph = [line.trim()];
    index += 1;
    while (index < lines.length) {
      const next = lines[index]!;
      if (!next.trim() || /^(?:#{1,6})\s+\S/u.test(next)
        || pageBreakLines.has(index)
        || (next.trim().startsWith("|") && index + 1 < lines.length && tableSeparator(lines[index + 1]!))) break;
      paragraph.push(next.trim());
      index += 1;
    }
    blocks.push({ kind: "paragraph", text: paragraph.join("\n") });
  }
  if (blocks.length < 2 || blocks[0]?.kind !== "heading" || blocks[0].level !== 1) {
    throw new Error("Document semantic source must start with its level-1 title and contain body content");
  }
  return { title, blocks };
}

function safeStem(title: string): string {
  return title.normalize("NFKC")
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, "-")
    .replace(/[. ]+$/g, "")
    .replace(/\s+/g, "_")
    .slice(0, 80) || "document";
}

export function structuredDocumentFilename(title: string, type: "docx" | "pdf"): string {
  return `${safeStem(title)}.${type}`;
}

function xml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function wordRunText(value: string): string {
  return value.split("\n").map((line, index) => `${index ? "<w:br/>" : ""}<w:t xml:space="preserve">${xml(line)}</w:t>`).join("");
}

function wordParagraph(text: string, style?: string): string {
  return `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ""}<w:r>${wordRunText(text)}</w:r></w:p>`;
}

function wordBlock(block: DocumentBlock): string {
  if (block.kind === "heading") return wordParagraph(block.text, block.level === 1 ? "Title" : `Heading${block.level}`);
  if (block.kind === "paragraph") return wordParagraph(block.text);
  if (block.kind === "page-break") return "<w:p><w:r><w:br w:type=\"page\"/></w:r></w:p>";
  const columnWidth = Math.floor(9000 / block.rows[0]!.length);
  return `<w:tbl><w:tblPr><w:tblW w:w="9000" w:type="dxa"/><w:tblLayout w:type="fixed"/><w:tblBorders><w:top w:val="single" w:sz="4"/><w:left w:val="single" w:sz="4"/><w:bottom w:val="single" w:sz="4"/><w:right w:val="single" w:sz="4"/><w:insideH w:val="single" w:sz="4"/><w:insideV w:val="single" w:sz="4"/></w:tblBorders></w:tblPr><w:tblGrid>${block.rows[0]!.map(() => `<w:gridCol w:w="${columnWidth}"/>`).join("")}</w:tblGrid>${block.rows.map(row => `<w:tr>${row.map(cell => `<w:tc><w:tcPr><w:tcW w:w="${columnWidth}" w:type="dxa"/></w:tcPr><w:p><w:r>${wordRunText(cell)}</w:r></w:p></w:tc>`).join("")}</w:tr>`).join("")}</w:tbl>`;
}

function deterministicZipEntry(value: string): [Uint8Array, ZipOptions] {
  return [strToU8(value), { mtime: ZIP_EPOCH, level: 6 }];
}

function docxBytes(spec: StructuredDocumentSpec): Uint8Array {
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`;
  const packageRelationships = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;
  const documentRelationships = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style><w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:qFormat/><w:rPr><w:b/><w:sz w:val="36"/></w:rPr></w:style>${Array.from({ length: 5 }, (_, index) => { const level = index + 2; return `<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/><w:basedOn w:val="Normal"/><w:qFormat/><w:rPr><w:b/><w:sz w:val="${32 - index * 2}"/></w:rPr></w:style>`; }).join("")}</w:styles>`;
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${spec.blocks.map(wordBlock).join("")}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`;
  const entries: Zippable = {
    "[Content_Types].xml": deterministicZipEntry(contentTypes),
    "_rels/.rels": deterministicZipEntry(packageRelationships),
    "word/document.xml": deterministicZipEntry(document),
    "word/_rels/document.xml.rels": deterministicZipEntry(documentRelationships),
    "word/styles.xml": deterministicZipEntry(styles),
  };
  return zipSync(entries, { level: 6, mtime: ZIP_EPOCH });
}

function resolvedPdfFontAsset(packageName: string, filename: string): string {
  try { return nodeRequire.resolve(`${packageName}/files/${filename}`); }
  catch {
    const bundled = join(dirname(fileURLToPath(import.meta.url)), "artifacts", "fonts", filename);
    if (existsSync(bundled)) return bundled;
    throw new Error(`Bundled PDF font asset is unavailable: ${filename}`);
  }
}

function loadedPdfFonts(): NonNullable<typeof pdfFontAssets> {
  if (pdfFontAssets) return pdfFontAssets;
  const fontkit = nodeRequire("fontkit") as { create(bytes: Uint8Array): PdfFontCoverage };
  pdfFontAssets = PDF_FONT_FILES.map(font => {
    const path = resolvedPdfFontAsset(font.packageName, font.filename);
    return { ...font, path, coverage: fontkit.create(readFileSync(path)) };
  });
  return pdfFontAssets;
}

function loadedPdfDocument(): PdfDocumentConstructor {
  return pdfDocumentConstructor ??= nodeRequire("pdfkit") as PdfDocumentConstructor;
}

const graphemeSegmenter = new Intl.Segmenter("und", { granularity: "grapheme" });
const wordSegmenter = new Intl.Segmenter("und", { granularity: "word" });
const graphemes = (value: string): string[] => Array.from(graphemeSegmenter.segment(value), item => item.segment);

function pdfFontForGrapheme(value: string): PdfFontName {
  const codePoints = Array.from(value, character => character.codePointAt(0)!);
  const font = loadedPdfFonts().find(candidate => codePoints.every(codePoint => candidate.coverage.hasGlyphForCodePoint(codePoint)));
  if (!font) {
    const labels = codePoints.map(codePoint => `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`).join(",");
    throw new Error(`PDF font coverage is unavailable for ${labels}`);
  }
  return font.name;
}

function pdfRuns(value: string): PdfRun[] {
  const runs: PdfRun[] = [];
  for (const grapheme of graphemes(value)) {
    const font = pdfFontForGrapheme(grapheme);
    const previous = runs.at(-1);
    if (previous?.font === font) previous.text += grapheme;
    else runs.push({ font, text: grapheme });
  }
  return runs;
}

function pdfTextWidth(doc: PdfDocument, value: string, size: number): number {
  return pdfRuns(value).reduce((width, run) => width + doc.font(run.font).fontSize(size).widthOfString(run.text), 0);
}

function splitPdfToken(doc: PdfDocument, value: string, size: number, maxWidth: number): string[] {
  const parts: string[] = [];
  let current = "";
  for (const grapheme of graphemes(value)) {
    const candidate = current + grapheme;
    if (current && pdfTextWidth(doc, candidate, size) > maxWidth + 0.01) {
      parts.push(current);
      current = grapheme;
    } else current = candidate;
    if (pdfTextWidth(doc, current, size) > maxWidth + 0.01) {
      throw new Error("A PDF grapheme exceeds the available line width");
    }
  }
  if (current) parts.push(current);
  return parts;
}

function pdfWrappedLines(doc: PdfDocument, value: string, size: number, maxWidth: number): string[] {
  const output: string[] = [];
  const sourceLines = value.split("\n");
  for (const [sourceIndex, sourceLine] of sourceLines.entries()) {
    if (!sourceLine) {
      output.push(sourceIndex + 1 < sourceLines.length ? " " : "");
      continue;
    }
    let current = "";
    for (const item of wordSegmenter.segment(sourceLine)) {
      const segment = item.segment;
      const candidate = current + segment;
      if (pdfTextWidth(doc, candidate, size) <= maxWidth + 0.01) {
        current = candidate;
        continue;
      }
      if (current) output.push(current);
      current = "";
      for (const part of splitPdfToken(doc, segment, size, maxWidth)) {
        if (!current) current = part;
        else if (pdfTextWidth(doc, current + part, size) <= maxWidth + 0.01) current += part;
        else { output.push(current); current = part; }
      }
    }
    if (current) output.push(current);
    if (sourceIndex + 1 < sourceLines.length) output[output.length - 1] += " ";
  }
  return output.length ? output : [""];
}

function drawPdfLine(doc: PdfDocument, value: string, x: number, y: number, size: number,
  maxWidth: number, color = "#17212B"): void {
  const width = pdfTextWidth(doc, value, size);
  if (width > maxWidth + 0.05) {
    throw new Error(`PDF line exceeds its bounded width by ${(width - maxWidth).toFixed(2)} points: ${JSON.stringify(value)}`);
  }
  let cursor = x;
  for (const run of pdfRuns(value)) {
    doc.font(run.font).fontSize(size).fillColor(color).text(run.text, cursor, y, { lineBreak: false });
    cursor += doc.font(run.font).fontSize(size).widthOfString(run.text);
  }
}

function addPdfPage(state: PdfLayoutState): void {
  state.doc.addPage({ size: "A4", margins: { top: PDF_PAGE.margin, right: PDF_PAGE.margin,
    bottom: PDF_PAGE.margin, left: PDF_PAGE.margin } });
  state.y = PDF_PAGE.margin;
  state.pageHasContent = false;
}

function ensurePdfSpace(state: PdfLayoutState, height: number): void {
  if (state.y + height <= PDF_CONTENT_BOTTOM + 0.01) return;
  addPdfPage(state);
}

function drawPdfTextBlock(state: PdfLayoutState, value: string, size: number, lineHeight: number,
  before: number, after: number, color?: string): void {
  const lines = pdfWrappedLines(state.doc, value, size, PDF_BODY_WIDTH);
  ensurePdfSpace(state, before + Math.min(lines.length, 2) * lineHeight);
  state.y += before;
  for (const line of lines) {
    ensurePdfSpace(state, lineHeight);
    if (line) drawPdfLine(state.doc, line, PDF_PAGE.margin, state.y, size, PDF_BODY_WIDTH, color);
    state.y += lineHeight;
    state.pageHasContent = true;
  }
  state.y += after;
}

function tableCellLines(doc: PdfDocument, value: string, width: number): string[] {
  return pdfWrappedLines(doc, value, 9.5, width - 12);
}

function drawPdfTableRowChunk(state: PdfLayoutState, chunks: string[][], columnWidth: number,
  header: boolean): void {
  const lineHeight = 14;
  const rowHeight = Math.max(...chunks.map(lines => Math.max(1, lines.length))) * lineHeight + 10;
  ensurePdfSpace(state, rowHeight);
  for (const [column, lines] of chunks.entries()) {
    const x = PDF_PAGE.margin + column * columnWidth;
    state.doc.save().lineWidth(0.65).rect(x, state.y, columnWidth, rowHeight)
      .fillAndStroke(header ? "#E8EEF5" : "#FFFFFF", "#64748B").restore();
    for (const [lineIndex, line] of lines.entries()) {
      if (line) drawPdfLine(state.doc, line, x + 6, state.y + 5 + lineIndex * lineHeight,
        9.5, columnWidth - 12, header ? "#0F172A" : "#17212B");
    }
  }
  state.y += rowHeight;
  state.pageHasContent = true;
}

function drawPdfTable(state: PdfLayoutState, rows: string[][]): void {
  const columnWidth = PDF_BODY_WIDTH / rows[0]!.length;
  const headerLines = rows[0]!.map(value => tableCellLines(state.doc, value, columnWidth));
  const headerHeight = Math.max(...headerLines.map(lines => Math.max(1, lines.length))) * 14 + 10;
  ensurePdfSpace(state, headerHeight);
  drawPdfTableRowChunk(state, headerLines, columnWidth, true);
  for (const row of rows.slice(1)) {
    let remaining = row.map(value => tableCellLines(state.doc, value, columnWidth));
    let continuation = false;
    while (remaining.some(lines => lines.length > 0)) {
      const available = PDF_CONTENT_BOTTOM - state.y;
      const completeHeight = Math.max(...remaining.map(lines => Math.max(1, lines.length))) * 14 + 10;
      if (completeHeight > available + 0.01 && available < PDF_CONTENT_BOTTOM - PDF_PAGE.margin - headerHeight) {
        addPdfPage(state);
        drawPdfTableRowChunk(state, headerLines, columnWidth, true);
      }
      const maximumLines = Math.max(1, Math.floor((PDF_CONTENT_BOTTOM - state.y - 10) / 14));
      const chunk = remaining.map(lines => lines.slice(0, maximumLines));
      drawPdfTableRowChunk(state, chunk, columnWidth, false);
      remaining = remaining.map(lines => lines.slice(maximumLines));
      if (remaining.some(lines => lines.length > 0)) {
        continuation = true;
        addPdfPage(state);
        drawPdfTableRowChunk(state, headerLines, columnWidth, true);
      }
    }
    if (continuation) state.y += 2;
  }
  state.y += 10;
}

async function pdfBytes(spec: StructuredDocumentSpec): Promise<Uint8Array> {
  const PDFDocument = loadedPdfDocument();
  const doc = new PDFDocument({ autoFirstPage: false, bufferPages: true, compress: false, pdfVersion: "1.7",
    info: { Title: spec.title, Author: "智罗盘AI", Subject: "Structured document Artifact",
      Keywords: "zhiluopan structured document", Creator: "ZhiluopanAI",
      Producer: "ZhiluopanAI deterministic PDF generator 2", CreationDate: PDF_EPOCH, ModDate: PDF_EPOCH } });
  const chunks: Buffer[] = [];
  const finished = new Promise<void>((resolve, reject) => { doc.on("end", resolve); doc.on("error", reject); });
  doc.on("data", (chunk: Uint8Array) => chunks.push(Buffer.from(chunk)));
  for (const font of loadedPdfFonts()) doc.registerFont(font.name, font.path);
  const state: PdfLayoutState = { doc, y: PDF_PAGE.margin, pageHasContent: false };
  addPdfPage(state);
  for (const block of spec.blocks) {
    if (block.kind === "page-break") {
      if (state.pageHasContent) addPdfPage(state);
      continue;
    }
    if (block.kind === "heading") {
      const size = block.level === 1 ? 20 : block.level === 2 ? 15 : block.level === 3 ? 13 : 11.5;
      const lineHeight = size * 1.45;
      drawPdfTextBlock(state, block.text, size, lineHeight, block.level === 1 ? 0 : 5,
        block.level === 1 ? 13 : 7, "#0F172A");
      continue;
    }
    if (block.kind === "paragraph") {
      drawPdfTextBlock(state, block.text, 11, 17, 0, 9);
      continue;
    }
    ensurePdfSpace(state, 24);
    drawPdfTable(state, block.rows);
  }
  const range = doc.bufferedPageRange();
  for (let page = range.start; page < range.start + range.count; page += 1) {
    doc.switchToPage(page);
    const label = `${page - range.start + 1} / ${range.count}`;
    const width = pdfTextWidth(doc, label, 8.5);
    drawPdfLine(doc, label, (PDF_PAGE.width - width) / 2, PDF_PAGE.footerY, 8.5, width + 0.01, "#64748B");
  }
  doc.end();
  await finished;
  const bytes = Buffer.concat(chunks);
  if (!bytes.subarray(0, 8).toString("latin1").startsWith("%PDF-1.")) throw new Error("PDFKit did not produce a PDF document");
  return bytes;
}

export async function generateStructuredDocumentBytes(spec: StructuredDocumentSpec,
  type: "docx" | "pdf"): Promise<Uint8Array> {
  return type === "docx" ? docxBytes(spec) : pdfBytes(spec);
}

export function structuredDocumentPlainTexts(spec: StructuredDocumentSpec): string[] {
  return spec.blocks.flatMap(block => block.kind === "page-break" ? []
    : block.kind === "table" ? block.rows.flat()
      : [block.text]);
}

export function isStructuredDocumentArtifactType(type: ArtifactType): type is "docx" | "pdf" {
  return type === "docx" || type === "pdf";
}
