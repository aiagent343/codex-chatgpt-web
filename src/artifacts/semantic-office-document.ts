import { strToU8, zipSync, type Zippable, type ZipOptions } from "fflate";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ArtifactType, DocumentBlock, DocumentListBlock, StructuredDocumentDecorations, StructuredDocumentSpec,
} from "./types";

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
  { name: "DejaVuSans", packageName: null, filename: "DejaVuSans.ttf" },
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
interface PdfLayoutState { doc: PdfDocument; y: number; pageHasContent: boolean; business: boolean; tableRow: number }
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

// Consume prose markup before creating the shared semantic model, so serializer
// and independent readback compare the same visible text. Escapes/code remain literal.
function proseText(value: string): string {
  const literals: string[] = [];
  const protectedText = value.replace(/(`+)([\s\S]*?)\1(?!`)|\\([\\`*_[\]{}()#+.!>\-])/gu,
    (_match, ticks: string | undefined, code: string | undefined, escaped: string | undefined) => {
      literals.push(ticks ? code!.replace(/\n/g, " ") : escaped!);
      return `\u0000${literals.length - 1}\u0000`;
    });
  let text = protectedText.replace(/\*\*(?=\S)([^*\n]*?\S)\*\*/gu, "$1")
    .replace(/(?<![\p{L}\p{N}_])__(?=\S)([^_\n]*?\S)__(?![\p{L}\p{N}_])/gu, "$1")
    .replace(/(?<!\*)\*(?=\S)([^*\n]*?\S)\*(?!\*)/gu, "$1")
    .replace(/(?<![\p{L}\p{N}_])_(?=\S)([^_\n]*?\S)_(?![\p{L}\p{N}_])/gu, "$1");
  return text.replace(/\u0000(\d+)\u0000/gu, (_match, index: string) => literals[Number(index)]!);
}

const DOCUMENT_RULE = /^\s{0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/u;

function tableSeparator(line: string): boolean {
  const cells = tableCells(line);
  // GFM delimiter cells accept one or more hyphens; --: is not prose.
  return cells.length > 0 && cells.every(cell => /^:?-+:?$/.test(cell));
}

function semanticListItem(line: string): { ordered: boolean; start: number; text: string } | null {
  const match = /^\s{0,3}([-+*]|(\d+)[.)])\s+(.+?)\s*$/u.exec(line);
  if (!match) return null;
  const ordered = match[2] !== undefined;
  const start = ordered ? Number(match[2]) : 1;
  if (!Number.isSafeInteger(start) || start < 1 || start > 1_000_000 || !match[3]!.trim()) {
    throw new Error("Document list item is invalid or outside the bounded numbering range");
  }
  return { ordered, start, text: match[3]!.trim() };
}

function boundedDecoration(value: string, label: string): string {
  const result = value.normalize("NFC");
  if (!result || result.length > 256 || /[\u0000-\u001f\u007f]/u.test(result)) {
    throw new Error(`DOCX ${label} directive is empty, too long, or contains control characters`);
  }
  return result;
}

function explicitDocxDecoration(request: string, kind: "header" | "footer"): string | undefined {
  const chinese = kind === "header" ? "页眉" : "页脚";
  const english = kind;
  const requirementMention = new RegExp(`(?:DOCX\\s*)?${chinese}(?:必须|须|应当|需要)\\s*(?:包含|为|等于)|\\bDOCX\\s+${english}\\s+must\\s+(?:contain|equal|be)`, "iu");
  const patterns = [
    new RegExp(`(?:DOCX\\s*)?${chinese}(?:必须|须|应当|需要)\\s*(?:包含|为|等于)\\s*(?:“([^”\\r\\n]{1,256})”|"([^"\\r\\n]{1,256})"|([A-Za-z0-9][A-Za-z0-9_.:-]{0,255}))`, "giu"),
    new RegExp(`\\bDOCX\\s+${english}\\s+must\\s+(?:contain|equal|be)\\s*(?:"([^"\\r\\n]{1,256})"|([A-Za-z0-9][A-Za-z0-9_.:-]{0,255}))`, "giu"),
  ];
  const values = patterns.flatMap(pattern => Array.from(request.matchAll(pattern), match =>
    boundedDecoration(match.slice(1).find(value => value !== undefined)!, kind)));
  const unique = [...new Set(values)];
  if (unique.length > 1) throw new Error(`DOCX ${kind} directive is ambiguous`);
  if (requirementMention.test(request) && unique.length !== 1) {
    throw new Error(`DOCX ${kind} requirement is not expressed as one bounded literal`);
  }
  return unique[0];
}

/**
 * Recover only explicit bounded DOCX header/footer literals from the durable user request.
 * The Browser final remains the body semantic source and cannot invent these package parts.
 */
export function structuredDocumentDecorationsFromRequest(request: string,
  type: "docx" | "pdf"): StructuredDocumentDecorations {
  if (type === "pdf") {
    const business = request.split(/[，,。；;\r\n]+/u).some(clause =>
      !/(?:不要|别|不用|无需|不需要|禁止|历史|旧日志|如何|怎么|为什么|总结|text\s+only|\bnot\b|\bwithout\b)|[?？]/iu.test(clause)
      && /(?:商务(?:风格|版式|排版)|商业(?:化|风格|版式)|精美|漂亮|更专业|professional|business\s+(?:style|layout))/iu.test(clause));
    return business
      ? { pdfStyle: "business" } : {};
  }
  const header = explicitDocxDecoration(request, "header");
  const footer = explicitDocxDecoration(request, "footer");
  return { ...(header ? { header } : {}), ...(footer ? { footer } : {}) };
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

export function parseStructuredDocument(markdown: string,
  decorations: StructuredDocumentDecorations = {}): StructuredDocumentSpec {
  const normalized = normalizedInput(markdown);
  const lines = normalized.split("\n");
  const pageBreakLines = semanticPageBreakLines(lines);
  const h1 = lines.filter(line => /^#\s+\S/u.test(line));
  // The first H1 is the document title. Further H1s are valid chapter headings,
  // not a reason to discard an otherwise complete document returned by the model.
  if (h1.length === 0) throw new Error("Document semantic source must contain a level-1 title");
  const title = proseText(h1[0]!.replace(/^#\s+/u, "").trim());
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
    if (DOCUMENT_RULE.test(line)) { index += 1; continue; }
    const fence = /^\s{0,3}(`{3,}|~{3,})[^\n]*$/u.exec(line);
    if (fence) {
      const marker = fence[1]!;
      const content: string[] = [];
      index += 1;
      while (index < lines.length && !(lines[index]!.trim().startsWith(marker)
        && new RegExp(`^${marker[0]}{${marker.length},}$`).test(lines[index]!.trim()))) {
        content.push(lines[index++]!);
      }
      if (index < lines.length) index += 1;
      if (content.length) blocks.push({ kind: "paragraph", text: content.join("\n") });
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/u.exec(line);
    if (heading) {
      blocks.push({ kind: "heading", level: heading[1]!.length as 1 | 2 | 3 | 4 | 5 | 6,
        text: proseText(heading[2]!.trim()) });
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
      blocks.push({ kind: "table", rows: rows.map(row => row.map(proseText)) });
      continue;
    }
    const firstListItem = semanticListItem(line);
    if (firstListItem) {
      const list: DocumentListBlock = {
        kind: "list",
        ordered: firstListItem.ordered,
        start: firstListItem.start,
        items: [proseText(firstListItem.text)],
      };
      index += 1;
      while (index < lines.length) {
        const next = semanticListItem(lines[index]!);
        if (!next || next.ordered !== list.ordered) break;
        list.items.push(proseText(next.text));
        index += 1;
      }
      blocks.push(list);
      continue;
    }
    const paragraph = [line.trim()];
    index += 1;
    while (index < lines.length) {
      const next = lines[index]!;
      if (!next.trim() || /^(?:#{1,6})\s+\S/u.test(next)
        || pageBreakLines.has(index)
        || DOCUMENT_RULE.test(next) || /^\s{0,3}(?:`{3,}|~{3,})/u.test(next)
        || semanticListItem(next)
        || (next.trim().startsWith("|") && index + 1 < lines.length && tableSeparator(lines[index + 1]!))) break;
      paragraph.push(next.trim());
      index += 1;
    }
    blocks.push({ kind: "paragraph", text: proseText(paragraph.map(value => value.replace(/^>\s?/u, "")).join("\n")) });
  }
  if (blocks.length < 2 || blocks[0]?.kind !== "heading" || blocks[0].level !== 1) {
    throw new Error("Document semantic source must start with its level-1 title and contain body content");
  }
  const header = decorations.header ? boundedDecoration(decorations.header, "header") : undefined;
  const footer = decorations.footer ? boundedDecoration(decorations.footer, "footer") : undefined;
  if (decorations.pdfStyle !== undefined && decorations.pdfStyle !== "business") throw new Error("Unsupported PDF visual style");
  return { title, blocks, ...(header ? { header } : {}), ...(footer ? { footer } : {}),
    ...(decorations.pdfStyle ? { pdfStyle: decorations.pdfStyle } : {}) };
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

function wordParagraph(text: string, style?: string, numbering?: { id: number }): string {
  const properties = `${style ? `<w:pStyle w:val="${style}"/>` : ""}`
    + `${numbering ? `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${numbering.id}"/></w:numPr>` : ""}`;
  return `<w:p>${properties ? `<w:pPr>${properties}</w:pPr>` : ""}<w:r>${wordRunText(text)}</w:r></w:p>`;
}

function wordBlock(block: DocumentBlock, listNumberingId?: number): string {
  if (block.kind === "heading") return wordParagraph(block.text, block.level === 1 ? "Title" : `Heading${block.level}`);
  if (block.kind === "paragraph") return wordParagraph(block.text);
  if (block.kind === "page-break") return "<w:p><w:r><w:br w:type=\"page\"/></w:r></w:p>";
  if (block.kind === "list") {
    if (!listNumberingId) throw new Error("DOCX list block has no numbering identity");
    return block.items.map(item => wordParagraph(item, undefined, { id: listNumberingId })).join("");
  }
  const columnWidth = Math.floor(9000 / block.rows[0]!.length);
  return `<w:tbl><w:tblPr><w:tblW w:w="9000" w:type="dxa"/><w:tblLayout w:type="fixed"/><w:tblBorders><w:top w:val="single" w:sz="4"/><w:left w:val="single" w:sz="4"/><w:bottom w:val="single" w:sz="4"/><w:right w:val="single" w:sz="4"/><w:insideH w:val="single" w:sz="4"/><w:insideV w:val="single" w:sz="4"/></w:tblBorders></w:tblPr><w:tblGrid>${block.rows[0]!.map(() => `<w:gridCol w:w="${columnWidth}"/>`).join("")}</w:tblGrid>${block.rows.map(row => `<w:tr>${row.map(cell => `<w:tc><w:tcPr><w:tcW w:w="${columnWidth}" w:type="dxa"/></w:tcPr><w:p><w:r>${wordRunText(cell)}</w:r></w:p></w:tc>`).join("")}</w:tr>`).join("")}</w:tbl>`;
}

function deterministicZipEntry(value: string): [Uint8Array, ZipOptions] {
  return [strToU8(value), { mtime: ZIP_EPOCH, level: 6 }];
}

function docxBytes(spec: StructuredDocumentSpec): Uint8Array {
  const listBlocks = spec.blocks.filter((block): block is DocumentListBlock => block.kind === "list");
  const numberingIds = new Map<DocumentListBlock, number>();
  listBlocks.forEach((block, index) => numberingIds.set(block, index + 1));
  const hasNumbering = listBlocks.length > 0;
  const hasHeader = Boolean(spec.header);
  const hasFooter = Boolean(spec.footer);
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>${hasNumbering ? '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>' : ""}${hasHeader ? '<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>' : ""}${hasFooter ? '<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>' : ""}</Types>`;
  const packageRelationships = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;
  const documentRelationships = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>${hasNumbering ? '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>' : ""}${hasHeader ? '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>' : ""}${hasFooter ? '<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>' : ""}</Relationships>`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style><w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:qFormat/><w:rPr><w:b/><w:sz w:val="36"/></w:rPr></w:style>${Array.from({ length: 5 }, (_, index) => { const level = index + 2; return `<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/><w:basedOn w:val="Normal"/><w:qFormat/><w:rPr><w:b/><w:sz w:val="${32 - index * 2}"/></w:rPr></w:style>`; }).join("")}</w:styles>`;
  const numbering = hasNumbering ? `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${listBlocks.map((block, index) => { const id = index + 1; return `<w:abstractNum w:abstractNumId="${id}"><w:lvl w:ilvl="0"><w:start w:val="${block.start}"/><w:numFmt w:val="${block.ordered ? "decimal" : "bullet"}"/><w:lvlText w:val="${block.ordered ? "%1." : "•"}"/><w:lvlJc w:val="left"/><w:pPr><w:tabs><w:tab w:val="num" w:pos="720"/></w:tabs><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum><w:num w:numId="${id}"><w:abstractNumId w:val="${id}"/></w:num>`; }).join("")}</w:numbering>` : null;
  const header = hasHeader ? `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${wordParagraph(spec.header!)}</w:hdr>` : null;
  const footer = hasFooter ? `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${wordParagraph(spec.footer!)}</w:ftr>` : null;
  const body = spec.blocks.map(block => wordBlock(block, block.kind === "list" ? numberingIds.get(block) : undefined)).join("");
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${body}<w:sectPr>${hasHeader ? '<w:headerReference w:type="default" r:id="rId3"/>' : ""}${hasFooter ? '<w:footerReference w:type="default" r:id="rId4"/>' : ""}<w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`;
  const entries: Zippable = {
    "[Content_Types].xml": deterministicZipEntry(contentTypes),
    "_rels/.rels": deterministicZipEntry(packageRelationships),
    "word/document.xml": deterministicZipEntry(document),
    "word/_rels/document.xml.rels": deterministicZipEntry(documentRelationships),
    "word/styles.xml": deterministicZipEntry(styles),
    ...(numbering ? { "word/numbering.xml": deterministicZipEntry(numbering) } : {}),
    ...(header ? { "word/header1.xml": deterministicZipEntry(header) } : {}),
    ...(footer ? { "word/footer1.xml": deterministicZipEntry(footer) } : {}),
  };
  return zipSync(entries, { level: 6, mtime: ZIP_EPOCH });
}

export function resolvedPdfFontAsset(packageName: string | null, filename: string): string {
  if (packageName) {
    try { return nodeRequire.resolve(`${packageName}/files/${filename}`); }
    catch { /* Directory bundles also carry immutable font assets. */ }
  }
  const moduleDirectory = dirname(fileURLToPath(import.meta.url));
  const bundled = join(moduleDirectory, "artifacts", "fonts", filename);
  if (existsSync(bundled)) return bundled;
  const sourceAsset = join(moduleDirectory, "fonts", filename);
  if (!packageName && existsSync(sourceAsset)) return sourceAsset;
  throw new Error(`Bundled PDF font asset is unavailable: ${filename}`);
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
  if (state.business) state.doc.save().rect(0, 0, PDF_PAGE.width, 5).fill("#102E4A").restore();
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
      .fillAndStroke(state.business ? (header ? "#102E4A" : state.tableRow % 2 ? "#F0F5F9" : "#FFFFFF")
        : header ? "#E8EEF5" : "#FFFFFF", state.business ? "#B9C7D4" : "#64748B").restore();
    for (const [lineIndex, line] of lines.entries()) {
      if (line) drawPdfLine(state.doc, line, x + 6, state.y + 5 + lineIndex * lineHeight,
        9.5, columnWidth - 12, state.business && header ? "#FFFFFF" : header ? "#0F172A" : "#17212B");
    }
  }
  state.y += rowHeight;
  state.pageHasContent = true;
}

function drawPdfTable(state: PdfLayoutState, rows: string[][]): void {
  state.tableRow = 0;
  const columnWidth = PDF_BODY_WIDTH / rows[0]!.length;
  const headerLines = rows[0]!.map(value => tableCellLines(state.doc, value, columnWidth));
  const headerHeight = Math.max(...headerLines.map(lines => Math.max(1, lines.length))) * 14 + 10;
  const firstRowLines = rows[1]?.map(value => tableCellLines(state.doc, value, columnWidth));
  const firstRowHeight = firstRowLines ? Math.max(...firstRowLines.map(lines => Math.max(1, lines.length))) * 14 + 10 : 0;
  ensurePdfSpace(state, Math.min(PDF_CONTENT_BOTTOM - PDF_PAGE.margin, headerHeight + firstRowHeight));
  drawPdfTableRowChunk(state, headerLines, columnWidth, true);
  for (const row of rows.slice(1)) {
    state.tableRow += 1;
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

function pdfHeadingGroupHeight(doc: PdfDocument, spec: StructuredDocumentSpec, start: number): number {
  let height = 0;
  for (const block of spec.blocks.slice(start)) {
    if (block.kind === "page-break") break;
    if (block.kind === "heading") {
      const size = block.level === 1 ? 20 : block.level === 2 ? 15 : block.level === 3 ? 13 : 11.5;
      height += pdfWrappedLines(doc, block.text, size, PDF_BODY_WIDTH).length * size * 1.45
        + (block.level === 1 ? 13 : 12);
      continue;
    }
    if (block.kind === "table") {
      const width = PDF_BODY_WIDTH / block.rows[0]!.length;
      height += block.rows.slice(0, 2).reduce((sum, row) => sum
        + Math.max(...row.map(value => tableCellLines(doc, value, width).length)) * 14 + 10, 0);
    } else {
      const text = block.kind === "paragraph" ? block.text : block.items.map((item, index) =>
        `${block.ordered ? `${block.start + index}.` : "-"} ${item}`).join("\n");
      height += Math.min(2, pdfWrappedLines(doc, text, 11, PDF_BODY_WIDTH).length) * 17;
    }
    break;
  }
  return Math.min(PDF_CONTENT_BOTTOM - PDF_PAGE.margin, height);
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
  const state: PdfLayoutState = { doc, y: PDF_PAGE.margin, pageHasContent: false,
    business: spec.pdfStyle === "business", tableRow: 0 };
  addPdfPage(state);
  for (const [blockIndex, block] of spec.blocks.entries()) {
    if (block.kind === "page-break") {
      if (state.pageHasContent) addPdfPage(state);
      continue;
    }
    if (block.kind === "heading") {
      if (state.business && block.level === 1) {
        const titleLines = pdfWrappedLines(doc, block.text, 22, PDF_BODY_WIDTH - 32);
        const height = titleLines.length * 32 + 30;
        // Oversized titles retain the existing paginated path instead of overflowing.
        if (height + 34 <= PDF_CONTENT_BOTTOM - PDF_PAGE.margin) {
          ensurePdfSpace(state, height + 34);
          doc.save().rect(PDF_PAGE.margin, state.y, PDF_BODY_WIDTH, height).fill("#102E4A")
            .rect(PDF_PAGE.margin, state.y + height - 4, PDF_BODY_WIDTH, 4).fill("#248C85").restore();
          for (const [line, value] of titleLines.entries()) drawPdfLine(doc, value,
            PDF_PAGE.margin + 16, state.y + 13 + line * 32, 22, PDF_BODY_WIDTH - 32, "#FFFFFF");
          state.y += height + 18;
          state.pageHasContent = true;
          continue;
        }
      }
      const size = block.level === 1 ? 20 : block.level === 2 ? 15 : block.level === 3 ? 13 : 11.5;
      const lineHeight = size * 1.45;
      const next = spec.blocks[blockIndex + 1];
      if (next && next.kind !== "page-break") {
        ensurePdfSpace(state, pdfHeadingGroupHeight(doc, spec, blockIndex));
      }
      if (state.business && block.level === 2) {
        doc.save().rect(PDF_PAGE.margin - 9, state.y + 6, 3, 17).fill("#248C85").restore();
      }
      drawPdfTextBlock(state, block.text, size, lineHeight, block.level === 1 ? 0 : 5,
        block.level === 1 ? 13 : 7, state.business ? "#102E4A" : "#0F172A");
      continue;
    }
    if (block.kind === "paragraph") {
      drawPdfTextBlock(state, block.text, 11, 17, 0, 9);
      continue;
    }
    if (block.kind === "list") {
      // Preserve the established PDF rendering while exposing list semantics to DOCX.
      drawPdfTextBlock(state, block.items.map((item, index) =>
        `${block.ordered ? `${block.start + index}.` : "-"} ${item}`).join("\n"), 11, 17, 0, 9);
      continue;
    }
    ensurePdfSpace(state, 24);
    drawPdfTable(state, block.rows);
  }
  const range = doc.bufferedPageRange();
  for (let page = range.start; page < range.start + range.count; page += 1) {
    doc.switchToPage(page);
    const label = `${page - range.start + 1} / ${range.count}`;
    if (state.business) doc.save().lineWidth(0.6).moveTo(PDF_PAGE.margin, PDF_PAGE.footerY - 9)
      .lineTo(PDF_PAGE.width - PDF_PAGE.margin, PDF_PAGE.footerY - 9).stroke("#B9C7D4").restore();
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
  if (type === "pdf" && (spec.header || spec.footer)) {
    throw new Error("Structured PDF generation does not accept DOCX header/footer decorations");
  }
  if (type === "docx" && spec.pdfStyle) throw new Error("PDF visual style is not a DOCX rendering option");
  return type === "docx" ? docxBytes(spec) : pdfBytes(spec);
}

export function structuredDocumentPlainTexts(spec: StructuredDocumentSpec): string[] {
  return [spec.header, ...spec.blocks.flatMap(block => block.kind === "page-break" ? []
    : block.kind === "table" ? block.rows.flat()
      : block.kind === "list" ? block.items
        : [block.text]), spec.footer].filter((value): value is string => Boolean(value));
}

export function isStructuredDocumentArtifactType(type: ArtifactType): type is "docx" | "pdf" {
  return type === "docx" || type === "pdf";
}
