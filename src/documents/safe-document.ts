import { unzlibSync, unzipSync } from "fflate";
import { extname } from "node:path";

export type SafeDocumentKind = "docx" | "pdf";

export const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const PDF_MIME = "application/pdf";
export const SAFE_DOCUMENT_PARSER_VERSION = "1";

const MAX_DOCX_ENTRIES = 512;
const MAX_DOCX_EXPANDED_BYTES = 16 * 1024 * 1024;
const MAX_DOCX_ENTRY_BYTES = 4 * 1024 * 1024;
const MAX_PDF_STREAM_BYTES = 8 * 1024 * 1024;
const MAX_EXTRACTED_TEXT_BYTES = 512 * 1024;
const MAX_COMPRESSION_RATIO = 200;
const MAX_PREVIEW_OUTLINE_ITEMS = 64;

export interface DocumentPreviewPage {
  page: number;
  textChars: number;
}

export interface SafeDocumentPreview {
  schemaVersion: 1;
  kind: SafeDocumentKind;
  previewMode: "structured-text" | "page-text" | "structured-document";
  /** Present only when the public preview is bound to the semantic document source. */
  sourceFormat?: "semantic-document";
  pageCount: number | null;
  explicitPageBreaks: number;
  paragraphCount: number;
  headingCount: number;
  tableCount: number;
  /** Present when native OOXML numbering/list semantics are available. */
  listCount?: number;
  listItemCount?: number;
  orderedListCount?: number;
  unorderedListCount?: number;
  /** Present when real WordprocessingML header/footer parts are referenced by the document section. */
  headerCount?: number;
  footerCount?: number;
  headerTexts?: string[];
  footerTexts?: string[];
  sourceLocatorCount: number;
  extractedTextChars: number;
  outline: string[];
  pages: DocumentPreviewPage[];
  externalRelationshipsIgnored: number;
  fontResourceCount?: number;
  embeddedFontCount?: number;
  toUnicodeFontCount?: number;
  /** Semantic table cell count from the bound structured document source. */
  tableCellCount?: number;
  tableCellRectangleCount?: number;
  /** Semantic structure that a byte parser cannot recover losslessly (notably PDF headings/tables). */
  structureBinding?: {
    schemaVersion: 1;
    source: "structured-document-spec";
    semanticSourceSha256: string;
    semanticStructureSha256: string;
    documentSha256: string;
    filename: string;
    artifactId: string;
    generatorVersion: string;
  };
}

export interface SafeDocumentAnalysis {
  kind: SafeDocumentKind;
  mimeType: typeof DOCX_MIME | typeof PDF_MIME;
  parser: "safe-docx-ooxml" | "safe-pdf-structural-text";
  parserVersion: typeof SAFE_DOCUMENT_PARSER_VERSION;
  extractedText: string;
  preview: SafeDocumentPreview;
}

export class SafeDocumentError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
  }
}

export function documentKindForFilename(filename: string): SafeDocumentKind | null {
  const extension = extname(filename).toLowerCase();
  return extension === ".docx" ? "docx" : extension === ".pdf" ? "pdf" : null;
}

function fail(message: string, code: string): never {
  throw new SafeDocumentError(message, code);
}

function canonicalDocumentMime(kind: SafeDocumentKind): typeof DOCX_MIME | typeof PDF_MIME {
  return kind === "docx" ? DOCX_MIME : PDF_MIME;
}

function assertExtractedTextSize(value: string): string {
  if (Buffer.byteLength(value, "utf8") > MAX_EXTRACTED_TEXT_BYTES) {
    fail("Document text exceeds the bounded model context.", "document_text_too_large");
  }
  return value;
}

function decodeUtf8Xml(bytes: Uint8Array, label: string): string {
  try {
    const value = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/, "");
    if (/<!DOCTYPE|<!ENTITY/iu.test(value)) {
      fail(`${label} contains a forbidden XML declaration.`, "document_active_content");
    }
    return value;
  } catch (error) {
    if (error instanceof SafeDocumentError) throw error;
    return fail(`${label} is not valid UTF-8 XML.`, "document_invalid_xml");
  }
}

function decodeXmlText(value: string): string {
  const decoded = value.replace(/&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos);/giu, (_match, entity: string) => {
    if (entity === "amp") return "&";
    if (entity === "lt") return "<";
    if (entity === "gt") return ">";
    if (entity === "quot") return '"';
    if (entity === "apos") return "'";
    const codePoint = entity.toLowerCase().startsWith("#x")
      ? Number.parseInt(entity.slice(2), 16)
      : Number.parseInt(entity.slice(1), 10);
    if (!Number.isFinite(codePoint) || codePoint < 0 || codePoint > 0x10ffff
      || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
      fail("Document XML contains an invalid character reference.", "document_invalid_xml");
    }
    return String.fromCodePoint(codePoint);
  });
  if (/&[A-Za-z#][A-Za-z0-9#]*;/u.test(decoded)) {
    fail("Document XML contains an unsupported entity reference.", "document_invalid_xml");
  }
  return decoded;
}

function wordText(fragment: string): string {
  const parts: string[] = [];
  const token = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:(tab|br)\b[^>]*\/?>/giu;
  for (const match of fragment.matchAll(token)) {
    if (match[1] !== undefined) parts.push(decodeXmlText(match[1]));
    else if (match[2]?.toLowerCase() === "tab") parts.push("\t");
    else parts.push("\n");
  }
  return parts.join("").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

function xmlAttribute(fragment: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b${escaped}=["']([^"']*)["']`, "iu").exec(fragment)?.[1] ?? null;
}

function wordNumberingFormats(numbering: string | null): Map<string, "ordered" | "unordered"> {
  const abstractFormats = new Map<string, "ordered" | "unordered">();
  if (!numbering) return abstractFormats;
  for (const match of numbering.matchAll(/<w:abstractNum\b[^>]*w:abstractNumId=["']([^"']+)["'][^>]*>([\s\S]*?)<\/w:abstractNum>/giu)) {
    const format = /<w:numFmt\b[^>]*w:val=["']([^"']+)["']/iu.exec(match[2]!)?.[1]?.toLowerCase();
    if (format) abstractFormats.set(match[1]!, format === "bullet" ? "unordered" : "ordered");
  }
  const result = new Map<string, "ordered" | "unordered">();
  for (const match of numbering.matchAll(/<w:num\b[^>]*w:numId=["']([^"']+)["'][^>]*>([\s\S]*?)<\/w:num>/giu)) {
    const abstractId = /<w:abstractNumId\b[^>]*w:val=["']([^"']+)["']/iu.exec(match[2]!)?.[1];
    const format = abstractId ? abstractFormats.get(abstractId) : undefined;
    if (format) result.set(match[1]!, format);
  }
  return result;
}

function safeZipName(name: string): string {
  const normalized = name.normalize("NFC");
  const segments = normalized.split("/");
  if (!normalized || normalized.includes("\\") || normalized.startsWith("/") || normalized.includes("\0")
    || normalized.includes(":") || segments.some(segment => segment === "." || segment === "..")) {
    fail("DOCX contains an unsafe ZIP entry path.", "document_archive_path_invalid");
  }
  return normalized;
}

function analyzeDocx(bytes: Uint8Array): SafeDocumentAnalysis {
  if (bytes.byteLength < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) {
    fail("DOCX does not have an OOXML ZIP signature.", "document_signature_mismatch");
  }
  let entryCount = 0;
  let expandedBytes = 0;
  const names = new Set<string>();
  const relationshipNames = new Set<string>();
  let archive: Record<string, Uint8Array>;
  try {
    archive = unzipSync(bytes, {
      filter(info) {
        entryCount += 1;
        if (entryCount > MAX_DOCX_ENTRIES) fail("DOCX contains too many ZIP entries.", "document_archive_limit");
        const name = safeZipName(info.name);
        const identity = name.toLowerCase();
        if (names.has(identity)) fail("DOCX contains duplicate ZIP entry identities.", "document_archive_ambiguous");
        names.add(identity);
        if (!Number.isSafeInteger(info.originalSize) || info.originalSize < 0 || info.originalSize > MAX_DOCX_ENTRY_BYTES) {
          fail("DOCX contains an oversized ZIP entry.", "document_archive_limit");
        }
        expandedBytes += info.originalSize;
        if (expandedBytes > MAX_DOCX_EXPANDED_BYTES) fail("DOCX expanded size exceeds the safety limit.", "document_archive_limit");
        const ratio = info.originalSize / Math.max(1, info.size);
        if (ratio > MAX_COMPRESSION_RATIO) fail("DOCX compression ratio exceeds the safety limit.", "document_archive_limit");
        if (info.compression !== 0 && info.compression !== 8) {
          fail("DOCX uses an unsupported ZIP compression method.", "document_archive_unsupported");
        }
        if (/^(?:word\/vbaProject\.bin|word\/activeX\/|word\/embeddings\/)|\.(?:exe|dll|com|scr|vbs|js|ps1)$/iu.test(name)) {
          fail("DOCX contains executable, macro, ActiveX, or embedded content.", "document_active_content");
        }
        if (identity.endsWith(".rels")) relationshipNames.add(name);
        return name === "[Content_Types].xml" || name === "_rels/.rels" || name === "word/document.xml"
          || name === "word/styles.xml" || name === "word/numbering.xml"
          || /^word\/(?:header|footer)[1-9][0-9]*\.xml$/iu.test(name) || identity.endsWith(".rels");
      },
    }) as Record<string, Uint8Array>;
  } catch (error) {
    if (error instanceof SafeDocumentError) throw error;
    return fail("DOCX ZIP structure could not be parsed safely.", "document_archive_invalid");
  }
  const contentTypesBytes = archive["[Content_Types].xml"];
  const relationshipsBytes = archive["_rels/.rels"];
  const documentBytes = archive["word/document.xml"];
  if (!contentTypesBytes || !relationshipsBytes || !documentBytes) {
    fail("DOCX is missing required OOXML package parts.", "document_archive_invalid");
  }
  const contentTypes = decodeUtf8Xml(contentTypesBytes, "DOCX content types");
  if (!/application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document\.main\+xml/iu.test(contentTypes)) {
    fail("DOCX main document content type is missing or mismatched.", "document_mime_mismatch");
  }
  if (/macroEnabled|vbaProject|activeX|oleObject/iu.test(contentTypes)) {
    fail("DOCX declares macro or active content.", "document_active_content");
  }
  const packageRelationships = decodeUtf8Xml(relationshipsBytes, "DOCX package relationships");
  if (!/officeDocument/iu.test(packageRelationships) || !/Target=["']word\/document\.xml["']/iu.test(packageRelationships)) {
    fail("DOCX package relationship does not bind the Word document.", "document_archive_invalid");
  }
  let externalRelationshipsIgnored = 0;
  for (const name of relationshipNames) {
    const relationship = archive[name];
    if (!relationship) continue;
    const xml = decodeUtf8Xml(relationship, `DOCX relationship ${name}`);
    externalRelationshipsIgnored += xml.match(/TargetMode=["']External["']/giu)?.length ?? 0;
  }

  const documentRelationshipsBytes = archive["word/_rels/document.xml.rels"];
  const documentRelationships = documentRelationshipsBytes
    ? decodeUtf8Xml(documentRelationshipsBytes, "DOCX document relationships") : "";
  const referencedParts = { header: [] as Array<{ id: string; part: string }>,
    footer: [] as Array<{ id: string; part: string }> };
  const relationshipIds = new Set<string>();
  let numberingRelationshipValid = false;
  for (const relationship of documentRelationships.matchAll(/<Relationship\b[^>]*\/?\s*>/giu)) {
    const id = xmlAttribute(relationship[0], "Id") ?? "";
    const type = xmlAttribute(relationship[0], "Type") ?? "";
    const target = xmlAttribute(relationship[0], "Target") ?? "";
    const targetMode = xmlAttribute(relationship[0], "TargetMode") ?? "";
    if (!id || relationshipIds.has(id)) fail("DOCX document relationship identity is missing or duplicated.",
      "document_archive_ambiguous");
    relationshipIds.add(id);
    if (/\/numbering$/iu.test(type)) {
      if (targetMode.toLowerCase() === "external" || target !== "numbering.xml" || !archive["word/numbering.xml"]
        || numberingRelationshipValid) {
        fail("DOCX numbering relationship is unsafe or ambiguous.", "document_archive_invalid");
      }
      numberingRelationshipValid = true;
    }
    const kind = /\/header$/iu.test(type) ? "header" : /\/footer$/iu.test(type) ? "footer" : null;
    if (!kind) continue;
    if (targetMode.toLowerCase() === "external" || !/^(?:header|footer)[1-9][0-9]*\.xml$/iu.test(target)
      || !target.toLowerCase().startsWith(kind)) {
      fail("DOCX header/footer relationship is unsafe or malformed.", "document_archive_invalid");
    }
    const part = `word/${target}`;
    if (!archive[part]) fail("DOCX referenced header/footer part is missing.", "document_archive_invalid");
    referencedParts[kind].push({ id, part });
  }

  const headerTexts: string[] = [];
  const footerTexts: string[] = [];
  for (const [kind, parts] of Object.entries(referencedParts) as Array<
    ["header" | "footer", Array<{ id: string; part: string }>]
  >) {
    const seen = new Set<string>();
    for (const entry of parts) {
      const part = entry.part;
      if (seen.has(part.toLowerCase())) fail("DOCX references a duplicate header/footer identity.", "document_archive_ambiguous");
      seen.add(part.toLowerCase());
      const xml = decodeUtf8Xml(archive[part]!, `DOCX ${kind} ${part}`);
      if (!new RegExp(`<w:${kind === "header" ? "hdr" : "ftr"}\\b`, "iu").test(xml)
        || /<w:(?:altChunk|object|control)\b/iu.test(xml)) {
        fail("DOCX header/footer part is invalid or active.", "document_active_content");
      }
      const text = wordText(xml);
      if (!text) fail("DOCX header/footer part contains no text.", "document_no_extractable_text");
      (kind === "header" ? headerTexts : footerTexts).push(text);
    }
  }

  const document = decodeUtf8Xml(documentBytes, "DOCX main document");
  if (!/<w:document\b/iu.test(document) || !/<w:body\b/iu.test(document)) {
    fail("DOCX main part is not a WordprocessingML document.", "document_invalid_xml");
  }
  if (/<w:(?:altChunk|object|control)\b/iu.test(document)) {
    fail("DOCX contains an alternate, embedded, or active document part.", "document_active_content");
  }
  for (const kind of ["header", "footer"] as const) {
    const referenceIds = Array.from(document.matchAll(
      new RegExp(`<w:${kind}Reference\\b[^>]*r:id=["']([^"']+)["'][^>]*/?>`, "giu")), match => match[1]!);
    const relationshipReferenceIds = referencedParts[kind].map(value => value.id);
    if (referenceIds.length !== relationshipReferenceIds.length
      || referenceIds.some(id => !relationshipReferenceIds.includes(id))
      || relationshipReferenceIds.some(id => !referenceIds.includes(id))) {
      fail("DOCX section header/footer references do not match package relationships.", "document_archive_invalid");
    }
  }

  const tableRanges: Array<[number, number]> = [];
  const tables: Array<{ index: number; fragment: string }> = [];
  const tablePattern = /<w:tbl\b[\s\S]*?<\/w:tbl>/giu;
  for (const [index, match] of Array.from(document.matchAll(tablePattern)).entries()) {
    tableRanges.push([match.index ?? 0, (match.index ?? 0) + match[0].length]);
    tables.push({ index: index + 1, fragment: match[0] });
  }
  const located: string[] = [];
  const outline: string[] = [];
  let paragraphCount = 0;
  let headingCount = 0;
  let explicitPageBreaks = 0;
  let listCount = 0;
  let listItemCount = 0;
  let orderedListCount = 0;
  let unorderedListCount = 0;
  let previousListIdentity: string | null = null;
  const numberingBytes = archive["word/numbering.xml"];
  const numbering = numberingBytes ? decodeUtf8Xml(numberingBytes, "DOCX numbering") : null;
  const numberingFormats = wordNumberingFormats(numbering);
  const paragraphPattern = /<w:p\b[\s\S]*?<\/w:p>/giu;
  for (const match of document.matchAll(paragraphPattern)) {
    const offset = match.index ?? 0;
    if (tableRanges.some(([start, end]) => offset >= start && offset < end)) {
      previousListIdentity = null;
      continue;
    }
    const text = wordText(match[0]);
    explicitPageBreaks += match[0].match(/<w:(?:lastRenderedPageBreak\b|br\b[^>]*w:type=["']page["'])/giu)?.length ?? 0;
    if (!text) continue;
    paragraphCount += 1;
    const style = /<w:pStyle\b[^>]*w:val=["']([^"']+)["']/iu.exec(match[0])?.[1] ?? "";
    const heading = /(?:heading|标题|title)/iu.test(style);
    const numId = /<w:numId\b[^>]*w:val=["']([^"']+)["']/iu.exec(match[0])?.[1] ?? null;
    const level = /<w:ilvl\b[^>]*w:val=["']([^"']+)["']/iu.exec(match[0])?.[1] ?? "0";
    const listFormat = numId ? numberingFormats.get(numId) : undefined;
    if (numId && (!numberingRelationshipValid || !listFormat)) {
      fail("DOCX list paragraph has no bounded numbering relationship and definition.", "document_archive_invalid");
    }
    if (numId && listFormat) {
      const identity = `${numId}:${level}:${listFormat}`;
      if (identity !== previousListIdentity) {
        listCount += 1;
        if (listFormat === "ordered") orderedListCount += 1;
        else unorderedListCount += 1;
      }
      previousListIdentity = identity;
      listItemCount += 1;
    } else previousListIdentity = null;
    if (heading) {
      headingCount += 1;
      if (outline.length < MAX_PREVIEW_OUTLINE_ITEMS) outline.push(text.slice(0, 200));
    }
    located.push(`[DOCX ${heading ? "heading" : listFormat ? `${listFormat} list item` : "paragraph"} ${paragraphCount}] ${text}`);
  }
  for (const [index, text] of headerTexts.entries()) located.push(`[DOCX header ${index + 1}] ${text}`);
  for (const [index, text] of footerTexts.entries()) located.push(`[DOCX footer ${index + 1}] ${text}`);
  let tableCellCount = 0;
  for (const table of tables) {
    let rowIndex = 0;
    for (const row of table.fragment.matchAll(/<w:tr\b[\s\S]*?<\/w:tr>/giu)) {
      rowIndex += 1;
      let cellIndex = 0;
      for (const cell of row[0].matchAll(/<w:tc\b[\s\S]*?<\/w:tc>/giu)) {
        cellIndex += 1;
        const text = wordText(cell[0]);
        if (!text) continue;
        tableCellCount += 1;
        located.push(`[DOCX table ${table.index} row ${rowIndex} cell ${cellIndex}] ${text}`);
      }
    }
  }
  if (located.length === 0) fail("DOCX contains no safely extractable text.", "document_no_extractable_text");
  const extractedText = assertExtractedTextSize(located.join("\n"));
  return {
    kind: "docx",
    mimeType: DOCX_MIME,
    parser: "safe-docx-ooxml",
    parserVersion: SAFE_DOCUMENT_PARSER_VERSION,
    extractedText,
    preview: {
      schemaVersion: 1,
      kind: "docx",
      previewMode: "structured-text",
      pageCount: null,
      explicitPageBreaks,
      paragraphCount,
      headingCount,
      tableCount: tables.length,
      sourceLocatorCount: paragraphCount + tableCellCount + headerTexts.length + footerTexts.length,
      extractedTextChars: extractedText.length,
      outline,
      pages: [],
      externalRelationshipsIgnored,
      ...(listCount ? { listCount, listItemCount, orderedListCount, unorderedListCount } : {}),
      ...(headerTexts.length || footerTexts.length ? {
        headerCount: headerTexts.length,
        footerCount: footerTexts.length,
        headerTexts,
        footerTexts,
      } : {}),
    },
  };
}

function decodePdfLiteral(value: string): string {
  const bytes: number[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index) & 0xff;
    if (code !== 0x5c) {
      bytes.push(code);
      continue;
    }
    const next = value[index + 1];
    if (next === undefined) break;
    if (next === "\r" || next === "\n") {
      index += next === "\r" && value[index + 2] === "\n" ? 2 : 1;
      continue;
    }
    const escape: Record<string, number> = { n: 10, r: 13, t: 9, b: 8, f: 12, "(": 40, ")": 41, "\\": 92 };
    if (escape[next] !== undefined) {
      bytes.push(escape[next]);
      index += 1;
      continue;
    }
    if (/[0-7]/.test(next)) {
      const octal = value.slice(index + 1, index + 4).match(/^[0-7]{1,3}/)?.[0] ?? next;
      bytes.push(Number.parseInt(octal, 8) & 0xff);
      index += octal.length;
      continue;
    }
    bytes.push(next.charCodeAt(0) & 0xff);
    index += 1;
  }
  return decodePdfTextBytes(Uint8Array.from(bytes));
}

function decodePdfTextBytes(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let value = "";
    for (let index = 2; index + 1 < bytes.length; index += 2) {
      value += String.fromCharCode((bytes[index]! << 8) | bytes[index + 1]!);
    }
    return value;
  }
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return Buffer.from(bytes).toString("latin1"); }
}

function decodePdfHex(value: string): string {
  const cleaned = value.replace(/\s+/g, "");
  if (!/^[0-9a-f]*$/iu.test(cleaned)) return "";
  const even = cleaned.length % 2 === 0 ? cleaned : `${cleaned}0`;
  return decodePdfTextBytes(Uint8Array.from(even.match(/../g)?.map(pair => Number.parseInt(pair, 16)) ?? []));
}

function decodePdfUtf16BeHex(value: string): string {
  const cleaned = value.replace(/[\x00\t\n\f\r ]+/g, "");
  if (!/^(?:[0-9a-f]{4})+$/iu.test(cleaned)) return "";
  let output = "";
  for (let index = 0; index < cleaned.length; index += 4) {
    output += String.fromCharCode(Number.parseInt(cleaned.slice(index, index + 4), 16));
  }
  return output;
}

function pdfToUnicodeMap(bytes: Uint8Array): Map<string, string> {
  const content = Buffer.from(bytes).toString("latin1");
  const map = new Map<string, string>();
  for (const section of content.matchAll(/beginbfchar([\s\S]*?)endbfchar/giu)) {
    for (const pair of section[1]!.matchAll(/<([0-9a-f]+)>\s*<([0-9a-f\x00\t\n\f\r ]+)>/giu)) {
      const decoded = decodePdfUtf16BeHex(pair[2]!);
      if (decoded) map.set(pair[1]!.toUpperCase(), decoded);
    }
  }
  for (const section of content.matchAll(/beginbfrange([\s\S]*?)endbfrange/giu)) {
    for (const range of section[1]!.matchAll(/<([0-9a-f]+)>\s*<([0-9a-f]+)>\s*(\[[^\]]*\]|<[0-9a-f\x00\t\n\f\r ]+>)/giu)) {
      const startHex = range[1]!.toUpperCase();
      const endHex = range[2]!.toUpperCase();
      const start = Number.parseInt(startHex, 16);
      const end = Number.parseInt(endHex, 16);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start || end - start > 65_535) {
        fail("PDF ToUnicode CMap contains an invalid range.", "document_pdf_invalid");
      }
      const destination = range[3]!;
      if (destination.startsWith("[")) {
        // PDF hex strings allow internal whitespace (ISO 32000-1, 7.3.4.3).
        // PDFKit emits spaced UTF-16 units for ligatures and surrogate pairs.
        // Count whole destinations, never silently drop one and shift later CIDs.
        const hexString = /<([0-9a-f\x00\t\n\f\r ]+)>/giu;
        const arrayBody = destination.slice(1, -1);
        const values = Array.from(arrayBody.matchAll(hexString), item => item[1]!);
        if (arrayBody.replace(hexString, "").replace(/[\x00\t\n\f\r ]+/g, "")) {
          fail("PDF ToUnicode CMap contains an invalid destination.", "document_pdf_invalid");
        }
        if (values.length !== end - start + 1) {
          fail("PDF ToUnicode CMap range length is inconsistent.", "document_pdf_invalid");
        }
        for (let offset = 0; offset < values.length; offset += 1) {
          const decoded = decodePdfUtf16BeHex(values[offset]!);
          if (!decoded) fail("PDF ToUnicode CMap contains an invalid destination.", "document_pdf_invalid");
          map.set((start + offset).toString(16).toUpperCase().padStart(startHex.length, "0"), decoded);
        }
      } else {
        const baseHex = /<([0-9a-f\x00\t\n\f\r ]+)>/iu.exec(destination)?.[1]
          ?.replace(/[\x00\t\n\f\r ]+/g, "");
        if (!baseHex || baseHex.length !== 4) continue;
        const base = Number.parseInt(baseHex, 16);
        for (let offset = 0; offset <= end - start; offset += 1) {
          map.set((start + offset).toString(16).toUpperCase().padStart(startHex.length, "0"),
            String.fromCharCode(base + offset));
        }
      }
    }
  }
  return map;
}

function decodePdfHexWithMap(value: string, map: Map<string, string> | undefined): string {
  const cleaned = value.replace(/\s+/g, "").toUpperCase();
  if (!map || map.size === 0) return decodePdfHex(cleaned);
  const codeWidth = [...map.keys()].reduce((width, key) => Math.max(width, key.length), 0);
  if (!codeWidth || cleaned.length % codeWidth !== 0) return "";
  let output = "";
  for (let index = 0; index < cleaned.length; index += codeWidth) {
    const decoded = map.get(cleaned.slice(index, index + codeWidth));
    if (decoded === undefined) return "";
    output += decoded;
  }
  return output;
}

function pdfTextFromStream(bytes: Uint8Array, fontMaps: Map<string, Map<string, string>>): string {
  const content = Buffer.from(bytes).toString("latin1");
  const values: string[] = [];
  let activeFont: string | null = null;
  const operator = /\/([A-Za-z0-9]+)\s+(?:-?\d+(?:\.\d+)?)\s+Tf\b|(\((?:\\[\s\S]|[^\\()])*\)|<[0-9a-f\s]+>)\s*Tj\b|\[([\s\S]*?)\]\s*TJ\b/giu;
  for (const match of content.matchAll(operator)) {
    if (match[1]) {
      activeFont = match[1];
      continue;
    }
    const tokens = match[3] !== undefined
      ? Array.from(match[3].matchAll(/\((?:\\[\s\S]|[^\\()])*\)|<[0-9a-f\s]+>/giu), token => token[0])
      : [match[2]!];
    const text = tokens.map(token => token.startsWith("(")
      ? decodePdfLiteral(token.slice(1, -1))
      : decodePdfHexWithMap(token.slice(1, -1), activeFont ? fontMaps.get(activeFont) : undefined)).join("");
    const normalized = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
      .replace(/[ \t]+/g, " ");
    if (normalized) values.push(normalized);
  }
  return values.join("").trim();
}

function pdfStreamFromObject(body: string): Uint8Array | null {
  const marker = /stream(?:\r\n|\n|\r)/u.exec(body);
  if (!marker || marker.index === undefined) return null;
  const start = marker.index + marker[0].length;
  const end = body.indexOf("endstream", start);
  if (end < start) fail("PDF stream is not terminated.", "document_pdf_invalid");
  const encoded = Buffer.from(body.slice(start, end).replace(/\r?\n$/, ""), "latin1");
  const dictionary = body.slice(0, marker.index);
  const filters = Array.from(dictionary.matchAll(/\/(?:Filter\s*)?\/([A-Za-z0-9]+)/gu), match => match[1]);
  const declaresFilter = /\/Filter\b/u.test(dictionary);
  if (declaresFilter && (filters.length !== 1 || filters[0] !== "FlateDecode")) {
    fail("PDF uses an unsupported content stream filter.", "document_pdf_unsupported_filter");
  }
  if (!declaresFilter) return encoded;
  try {
    const decoded = unzlibSync(encoded);
    if (decoded.byteLength > MAX_PDF_STREAM_BYTES
      || decoded.byteLength / Math.max(1, encoded.byteLength) > MAX_COMPRESSION_RATIO) {
      fail("PDF content stream exceeds the safety limit.", "document_archive_limit");
    }
    return decoded;
  } catch (error) {
    if (error instanceof SafeDocumentError) throw error;
    return fail("PDF Flate stream could not be decoded safely.", "document_pdf_invalid");
  }
}

function analyzePdf(bytes: Uint8Array): SafeDocumentAnalysis {
  const document = Buffer.from(bytes).toString("latin1");
  if (!/^%PDF-(?:1\.[0-7]|2\.0)/u.test(document)) {
    fail("PDF signature or version is invalid.", "document_signature_mismatch");
  }
  const eof = document.lastIndexOf("%%EOF");
  if (eof < 0 || document.slice(eof + 5).trim() !== "") {
    fail("PDF is incomplete or has bytes after its final EOF marker.", "document_pdf_invalid");
  }
  if (/\/(?:Encrypt|JavaScript|JS|Launch|EmbeddedFile|OpenAction|AA|RichMedia|XFA|AcroForm)\b/u.test(document)) {
    fail("PDF contains encrypted, embedded, scripted, or active content.", "document_active_content");
  }
  const objects = new Map<string, { body: string; offset: number }>();
  const objectPattern = /(?:^|[\r\n])(\d+)\s+(\d+)\s+obj\b([\s\S]*?)\bendobj\b/gu;
  for (const match of document.matchAll(objectPattern)) {
    const key = `${match[1]}:${match[2]}`;
    if (objects.has(key)) fail("PDF contains duplicate object identities.", "document_pdf_ambiguous");
    objects.set(key, { body: match[3]!, offset: match.index ?? 0 });
  }
  const pages = Array.from(objects.entries())
    .filter(([, value]) => /\/Type\s*\/Page(?!s)\b/u.test(value.body))
    .sort((left, right) => left[1].offset - right[1].offset);
  if (pages.length === 0) fail("PDF contains no page objects.", "document_pdf_invalid");
  const located: string[] = [];
  const pagePreview: DocumentPreviewPage[] = [];
  const fontObjectKeys = new Set<string>();
  const toUnicodeObjectKeys = new Set<string>();
  const embeddedFontObjectKeys = new Set<string>();
  let tableCellRectangleCount = 0;
  for (const [pageIndex, [, pageObject]] of pages.entries()) {
    const pageFontMaps = new Map<string, Map<string, string>>();
    const resourcesRef = /\/Resources\s+(\d+)\s+(\d+)\s+R/u.exec(pageObject.body);
    const resourcesBody = resourcesRef ? objects.get(`${resourcesRef[1]}:${resourcesRef[2]}`)?.body : pageObject.body;
    const fontDictionary = resourcesBody ? /\/Font\s*<<([\s\S]*?)>>/u.exec(resourcesBody)?.[1] : undefined;
    if (fontDictionary) {
      for (const fontRef of fontDictionary.matchAll(/\/([A-Za-z0-9]+)\s+(\d+)\s+(\d+)\s+R/gu)) {
        const resourceName = fontRef[1]!;
        const fontKey = `${fontRef[2]}:${fontRef[3]}`;
        const fontObject = objects.get(fontKey);
        if (!fontObject) fail("PDF page references a missing font object.", "document_pdf_invalid");
        fontObjectKeys.add(fontKey);
        const toUnicodeRef = /\/ToUnicode\s+(\d+)\s+(\d+)\s+R/u.exec(fontObject.body);
        if (toUnicodeRef) {
          const toUnicodeKey = `${toUnicodeRef[1]}:${toUnicodeRef[2]}`;
          const toUnicodeObject = objects.get(toUnicodeKey);
          if (!toUnicodeObject) fail("PDF font references a missing ToUnicode CMap.", "document_pdf_invalid");
          const cmapStream = pdfStreamFromObject(toUnicodeObject.body);
          if (!cmapStream) fail("PDF ToUnicode CMap has no stream.", "document_pdf_invalid");
          const cmap = pdfToUnicodeMap(cmapStream);
          if (!cmap.size) fail("PDF ToUnicode CMap has no usable mappings.", "document_pdf_invalid");
          toUnicodeObjectKeys.add(fontKey);
          pageFontMaps.set(resourceName, cmap);
        }
        const descendantRef = /\/DescendantFonts\s*\[\s*(\d+)\s+(\d+)\s+R/u.exec(fontObject.body);
        const descendant = descendantRef ? objects.get(`${descendantRef[1]}:${descendantRef[2]}`) : undefined;
        const descriptorRef = descendant ? /\/FontDescriptor\s+(\d+)\s+(\d+)\s+R/u.exec(descendant.body) : undefined;
        const descriptor = descriptorRef ? objects.get(`${descriptorRef[1]}:${descriptorRef[2]}`) : undefined;
        if (descriptor && /\/FontFile(?:2|3)?\s+\d+\s+\d+\s+R/u.test(descriptor.body)) embeddedFontObjectKeys.add(fontKey);
      }
    }
    const contentBodies: string[] = [];
    const contents = /\/Contents\s*(\[[^\]]+\]|\d+\s+\d+\s+R)/u.exec(pageObject.body)?.[1];
    if (contents) {
      for (const ref of contents.matchAll(/(\d+)\s+(\d+)\s+R/gu)) {
        const object = objects.get(`${ref[1]}:${ref[2]}`);
        if (!object) fail("PDF page references a missing content object.", "document_pdf_invalid");
        contentBodies.push(object.body);
      }
    } else if (/\bstream(?:\r\n|\n|\r)/u.test(pageObject.body)) {
      contentBodies.push(pageObject.body);
    }
    const text = contentBodies.map(body => {
      const stream = pdfStreamFromObject(body);
      if (stream) tableCellRectangleCount += Buffer.from(stream).toString("latin1")
        .match(/(?:-?\d+(?:\.\d+)?\s+){4}re\b/gu)?.length ?? 0;
      return stream ? pdfTextFromStream(stream, pageFontMaps) : "";
    }).filter(Boolean).join("").trim();
    pagePreview.push({ page: pageIndex + 1, textChars: text.length });
    if (text) located.push(`[PDF page ${pageIndex + 1}] ${text}`);
  }
  if (located.length === 0) fail("PDF contains no safely extractable text.", "document_no_extractable_text");
  const extractedText = assertExtractedTextSize(located.join("\n"));
  return {
    kind: "pdf",
    mimeType: PDF_MIME,
    parser: "safe-pdf-structural-text",
    parserVersion: SAFE_DOCUMENT_PARSER_VERSION,
    extractedText,
    preview: {
      schemaVersion: 1,
      kind: "pdf",
      previewMode: "page-text",
      pageCount: pages.length,
      explicitPageBreaks: 0,
      paragraphCount: 0,
      headingCount: 0,
      tableCount: 0,
      sourceLocatorCount: located.length,
      extractedTextChars: extractedText.length,
      outline: [],
      pages: pagePreview,
      externalRelationshipsIgnored: 0,
      fontResourceCount: fontObjectKeys.size,
      embeddedFontCount: embeddedFontObjectKeys.size,
      toUnicodeFontCount: toUnicodeObjectKeys.size,
      tableCellRectangleCount,
    },
  };
}

export function analyzeSafeDocument(input: {
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
}): SafeDocumentAnalysis {
  const kind = documentKindForFilename(input.filename);
  if (!kind) fail("Document extension is not supported.", "unsupported_attachment_type");
  const canonicalMime = canonicalDocumentMime(kind);
  if (input.mimeType.trim().toLowerCase() !== canonicalMime) {
    fail("Document MIME type does not match its filename.", "document_mime_mismatch");
  }
  return kind === "docx" ? analyzeDocx(input.bytes) : analyzePdf(input.bytes);
}
