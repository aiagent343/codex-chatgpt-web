import { strToU8, zipSync, type Zippable, type ZipOptions } from "fflate";
import type { ArtifactType, DocumentBlock, StructuredDocumentSpec } from "./types";

export const MAX_STRUCTURED_DOCUMENT_BYTES = 512 * 1024;
const ZIP_EPOCH = new Date("1980-01-01T00:00:00.000Z");
const MAX_PDF_LINES_PER_PAGE = 42;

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

export function parseStructuredDocument(markdown: string): StructuredDocumentSpec {
  const normalized = normalizedInput(markdown);
  const lines = normalized.split("\n");
  const h1 = lines.filter(line => /^#\s+\S/u.test(line));
  if (h1.length !== 1) throw new Error("Document semantic source must contain exactly one level-1 title");
  const title = h1[0]!.replace(/^#\s+/u, "").trim();
  const blocks: DocumentBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!.trimEnd();
    if (!line.trim()) { index += 1; continue; }
    if (/^(?:<!--\s*pagebreak\s*-->|\f)$/iu.test(line.trim())) {
      blocks.push({ kind: "page-break" });
      index += 1;
      continue;
    }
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
        || /^(?:<!--\s*pagebreak\s*-->|\f)$/iu.test(next.trim())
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

function wrappedLines(value: string, width = 72): string[] {
  const output: string[] = [];
  for (const sourceLine of value.split("\n")) {
    const chars = Array.from(sourceLine);
    if (chars.length === 0) { output.push(""); continue; }
    for (let offset = 0; offset < chars.length; offset += width) output.push(chars.slice(offset, offset + width).join(""));
  }
  return output;
}

interface PdfSemanticLine { text: string; kind: "heading" | "paragraph" | "table" | "spacing"; level?: number }

function pdfSemanticLines(spec: StructuredDocumentSpec): PdfSemanticLine[][] {
  const pages: PdfSemanticLine[][] = [[]];
  const push = (line: PdfSemanticLine): void => {
    if (pages.at(-1)!.length >= MAX_PDF_LINES_PER_PAGE) pages.push([]);
    pages.at(-1)!.push(line);
  };
  for (const block of spec.blocks) {
    if (block.kind === "page-break") {
      if (pages.at(-1)!.length > 0) pages.push([]);
      continue;
    }
    const lines = block.kind === "table" ? block.rows.map(row => row.join("  |  ")) : wrappedLines(block.text);
    for (const line of lines) push({ text: line, kind: block.kind === "heading" ? "heading" : block.kind,
      ...(block.kind === "heading" ? { level: block.level } : {}) });
    push({ text: "", kind: "spacing" });
  }
  while (pages.length > 1 && pages.at(-1)!.length === 0) pages.pop();
  return pages.map(page => page.length ? page : [{ text: spec.title, kind: "heading", level: 1 }]);
}

function utf16BeHex(value: string): string {
  const bytes: number[] = [0xfe, 0xff];
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    bytes.push((code >>> 8) & 0xff, code & 0xff);
  }
  return Buffer.from(bytes).toString("hex").toUpperCase();
}

function pdfCharacterSpacing(value: string): number {
  const characters = Array.from(value);
  if (!characters.length) return 0;
  const narrow = characters.filter(character => character.codePointAt(0)! <= 0x024f).length / characters.length;
  return narrow >= 0.8 ? -4.5 : narrow >= 0.45 ? -2 : 0;
}

function pdfLineCommands(line: PdfSemanticLine, index: number): string[] {
  const size = line.kind === "heading" ? line.level === 1 ? 20 : line.level === 2 ? 16 : 13 : 11;
  const y = 790 - index * 20;
  if (!line.text) return [];
  return [`/F1 ${size} Tf`, `${pdfCharacterSpacing(line.text)} Tc`, `1 0 0 1 54 ${y} Tm`,
    `<${utf16BeHex(line.text)}> Tj`];
}

function pdfBytes(spec: StructuredDocumentSpec): Uint8Array {
  const pages = pdfSemanticLines(spec);
  const firstPageObject = 5;
  const objects: string[] = [];
  const pageRefs = pages.map((_, index) => `${firstPageObject + index * 2} 0 R`).join(" ");
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = `<< /Type /Pages /Count ${pages.length} /Kids [${pageRefs}] >>`;
  objects[3] = "<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [4 0 R] >>";
  objects[4] = "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /DW 1000 >>";
  for (const [index, lines] of pages.entries()) {
    const pageObject = firstPageObject + index * 2;
    const contentObject = pageObject + 1;
    const commands = ["BT", ...lines.flatMap(pdfLineCommands), "ET"].join("\n");
    objects[pageObject] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObject} 0 R >>`;
    objects[contentObject] = `<< /Length ${Buffer.byteLength(commands, "latin1")} >>\nstream\n${commands}\nendstream`;
  }
  let body = "%PDF-1.4\n%\xE2\xE3\xCF\xD3\n";
  const offsets: number[] = [0];
  for (let id = 1; id < objects.length; id += 1) {
    offsets[id] = Buffer.byteLength(body, "latin1");
    body += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(body, "latin1");
  body += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id += 1) body += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(body, "latin1");
}

export function generateStructuredDocumentBytes(spec: StructuredDocumentSpec, type: "docx" | "pdf"): Uint8Array {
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
