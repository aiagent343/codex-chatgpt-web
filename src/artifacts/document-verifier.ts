import { createHash } from "node:crypto";
import { analyzeSafeDocument, DOCX_MIME, PDF_MIME, type SafeDocumentAnalysis,
  type SafeDocumentPreview } from "../documents/safe-document";
import { structuredDocumentPlainTexts } from "./semantic-office-document";
import type { StructuredDocumentSpec } from "./types";

export interface DocumentArtifactValidation {
  sizeBytes: number;
  sha256: string;
  analysis: SafeDocumentAnalysis;
}

function normalizedEvidence(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function pdfBodyPages(analysis: SafeDocumentAnalysis): string[] | null {
  const pages = Array.from(analysis.extractedText.matchAll(/(?:^|\n)\[PDF page (\d+)\] ([\s\S]*?)(?=\n\[PDF page \d+\]|$)/gu));
  // Our generator appends exactly one numeric footer to each page. Remove only
  // that verified suffix and parser locator, never arbitrary numbers in prose.
  // Preserve body whitespace: a word or CJK sentence may continue on the next page.
  if (pages.length !== analysis.preview.pageCount) return null;
  const bodies: string[] = [];
  for (const [index, page] of pages.entries()) {
    const footer = `${index + 1} / ${pages.length}`;
    const text = page[2]!.replace(/\s+$/u, '');
    if (Number(page[1]) !== index + 1 || !text.endsWith(footer)) return null;
    bodies.push(text.slice(0, -footer.length));
  }
  return bodies;
}

function assertPdfExplicitPageBreakPlacement(spec: StructuredDocumentSpec, analysis: SafeDocumentAnalysis): void {
  const pages = pdfBodyPages(analysis);
  if (!pages) throw new Error("PDF explicit page break evidence has invalid page furniture");
  let text = "";
  const pageAtOffset: number[] = [];
  for (const [page, body] of pages.entries()) {
    for (const character of body) {
      const value = /\s/u.test(character) ? " " : character;
      if (value === " " && text.endsWith(" ")) continue;
      text += value;
      for (let unit = 0; unit < value.length; unit += 1) pageAtOffset.push(page);
    }
  }
  let cursor = 0, priorEndPage: number | null = null, breakAfterPage: number | null = null;
  for (const block of spec.blocks) {
    if (block.kind === "page-break") {
      if (priorEndPage === null) throw new Error("PDF explicit page break must separate non-empty semantic content");
      breakAfterPage = priorEndPage;
      continue;
    }
    const values = block.kind === "table" ? block.rows.flat() : block.kind === "list" ? block.items : [block.text];
    for (const value of values) {
      const needle = normalizedEvidence(value);
      const start = text.indexOf(needle, cursor);
      if (!needle || start < 0 || (breakAfterPage !== null && pageAtOffset[start]! <= breakAfterPage)) {
        throw new Error("PDF explicit page break placement does not match the semantic document model");
      }
      cursor = start + needle.length;
      priorEndPage = pageAtOffset[cursor - 1]!;
      breakAfterPage = null;
    }
  }
  if (breakAfterPage !== null) throw new Error("PDF explicit page break must separate non-empty semantic content");
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${stable(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function structuredDocumentSemanticSourceSha256(spec: StructuredDocumentSpec): string {
  return createHash("sha256").update(stable(spec)).digest("hex");
}

export function structuredDocumentSemanticStructure(spec: StructuredDocumentSpec) {
  const lists = spec.blocks.filter(block => block.kind === "list");
  return {
    explicitPageBreaks: spec.blocks.filter(block => block.kind === "page-break").length,
    paragraphCount: spec.blocks.filter(block => block.kind === "paragraph").length,
    headingCount: spec.blocks.filter(block => block.kind === "heading").length,
    tableCount: spec.blocks.filter(block => block.kind === "table").length,
    outline: spec.blocks.filter(block => block.kind === "heading")
      .map(block => block.kind === "heading" ? block.text.slice(0, 200) : "").filter(Boolean).slice(0, 64),
    tableCellCount: spec.blocks.reduce((count, block) => count + (block.kind === "table"
      ? block.rows.reduce((cells, row) => cells + row.length, 0) : 0), 0),
    listCount: lists.length,
    listItemCount: lists.reduce((count, block) => count + (block.kind === "list" ? block.items.length : 0), 0),
    orderedListCount: lists.filter(block => block.kind === "list" && block.ordered).length,
    unorderedListCount: lists.filter(block => block.kind === "list" && !block.ordered).length,
    headerCount: spec.header ? 1 : 0,
    footerCount: spec.footer ? 1 : 0,
    headerTexts: spec.header ? [spec.header] : [],
    footerTexts: spec.footer ? [spec.footer] : [],
  };
}

export function structuredDocumentSemanticStructureSha256(spec: StructuredDocumentSpec): string {
  const semanticSourceSha256 = structuredDocumentSemanticSourceSha256(spec);
  return createHash("sha256").update(stable({ semanticSourceSha256,
    structure: structuredDocumentSemanticStructure(spec) })).digest("hex");
}

function byteDerivedPreview(preview: SafeDocumentPreview): Omit<SafeDocumentPreview,
  "previewMode" | "sourceFormat" | "explicitPageBreaks" | "paragraphCount" | "headingCount" | "tableCount"
  | "tableCellCount" | "listCount" | "listItemCount" | "orderedListCount" | "unorderedListCount"
  | "headerCount" | "footerCount" | "headerTexts" | "footerTexts" | "outline" | "structureBinding"> {
  const { previewMode: _previewMode, sourceFormat: _sourceFormat,
    explicitPageBreaks: _pageBreaks, paragraphCount: _paragraphs, headingCount: _headings,
    tableCount: _tables, tableCellCount: _tableCells, listCount: _lists, listItemCount: _listItems,
    orderedListCount: _orderedLists, unorderedListCount: _unorderedLists,
    headerCount: _headers, footerCount: _footers, headerTexts: _headerTexts, footerTexts: _footerTexts,
    outline: _outline,
    structureBinding: _binding, ...result } = preview;
  return result;
}

function validatedBoundPreview(input: {
  parsed: SafeDocumentPreview;
  expected: SafeDocumentPreview;
  sha256: string;
  filename: string;
  artifactId?: string;
  generatorVersion?: string;
}): SafeDocumentPreview {
  const binding = input.expected.structureBinding;
  if (!binding || binding.schemaVersion !== 1 || binding.source !== "structured-document-spec"
    || !/^[a-f0-9]{64}$/.test(binding.semanticSourceSha256)
    || !/^[a-f0-9]{64}$/.test(binding.semanticStructureSha256)
    || binding.documentSha256 !== input.sha256
    || binding.filename !== input.filename
    || (input.artifactId !== undefined && binding.artifactId !== input.artifactId)
    || (input.generatorVersion !== undefined && binding.generatorVersion !== input.generatorVersion)) {
    throw new Error("Document semantic structure binding does not match the registered Artifact");
  }
  if (stable(byteDerivedPreview(input.parsed)) !== stable(byteDerivedPreview(input.expected))) {
    throw new Error("Document byte-derived preview changed after semantic structure binding");
  }
  const structuredProjection = input.generatorVersion === "3";
  if (structuredProjection && (input.expected.previewMode !== "structured-document"
    || input.expected.sourceFormat !== "semantic-document"
    || !Number.isSafeInteger(input.expected.tableCellCount)
    || input.expected.tableCellCount! < 0
    || (input.parsed.kind === "pdf"
      && input.expected.tableCellCount! > (input.parsed.tableCellRectangleCount ?? 0)))) {
    throw new Error("Document public semantic preview does not match its structured source binding");
  }
  if (structuredProjection && input.parsed.kind === "docx"
    && (input.parsed.explicitPageBreaks !== input.expected.explicitPageBreaks
      || input.parsed.headingCount !== input.expected.headingCount
      || input.parsed.tableCount !== input.expected.tableCount
      || (input.parsed.listCount ?? 0) !== (input.expected.listCount ?? 0)
      || (input.parsed.listItemCount ?? 0) !== (input.expected.listItemCount ?? 0)
      || (input.parsed.orderedListCount ?? 0) !== (input.expected.orderedListCount ?? 0)
      || (input.parsed.unorderedListCount ?? 0) !== (input.expected.unorderedListCount ?? 0)
      || (input.parsed.headerCount ?? 0) !== (input.expected.headerCount ?? 0)
      || (input.parsed.footerCount ?? 0) !== (input.expected.footerCount ?? 0)
      || stable(input.parsed.headerTexts ?? []) !== stable(input.expected.headerTexts ?? [])
      || stable(input.parsed.footerTexts ?? []) !== stable(input.expected.footerTexts ?? []))) {
    throw new Error("DOCX byte-derived semantics do not match their bound source projection");
  }
  if (!structuredProjection && (input.expected.previewMode === "structured-document"
    || input.expected.sourceFormat !== undefined || input.expected.tableCellCount !== undefined)) {
    throw new Error("Legacy document generator cannot claim the structured public preview contract");
  }
  const counts = [input.expected.explicitPageBreaks, input.expected.paragraphCount,
    input.expected.headingCount, input.expected.tableCount,
    ...(structuredProjection ? [input.expected.listCount ?? 0, input.expected.listItemCount ?? 0,
      input.expected.orderedListCount ?? 0, input.expected.unorderedListCount ?? 0,
      input.expected.headerCount ?? 0, input.expected.footerCount ?? 0] : [])];
  if (counts.some(value => !Number.isSafeInteger(value) || value < 0)
    || (input.parsed.kind === "pdf" && (input.expected.pageCount === null
      || input.expected.explicitPageBreaks + 1 > input.expected.pageCount))) {
    throw new Error("Document semantic structure counts are invalid");
  }
  const structureForHash = {
    explicitPageBreaks: input.expected.explicitPageBreaks,
    paragraphCount: input.expected.paragraphCount,
    headingCount: input.expected.headingCount,
    tableCount: input.expected.tableCount,
    outline: input.expected.outline,
    ...(structuredProjection ? {
      tableCellCount: input.expected.tableCellCount,
      listCount: input.expected.listCount ?? 0,
      listItemCount: input.expected.listItemCount ?? 0,
      orderedListCount: input.expected.orderedListCount ?? 0,
      unorderedListCount: input.expected.unorderedListCount ?? 0,
      headerCount: input.expected.headerCount ?? 0,
      footerCount: input.expected.footerCount ?? 0,
      headerTexts: input.expected.headerTexts ?? [],
      footerTexts: input.expected.footerTexts ?? [],
    } : {}),
  };
  const structureSha256 = createHash("sha256").update(stable({
    semanticSourceSha256: binding.semanticSourceSha256,
    structure: structureForHash,
  })).digest("hex");
  if (binding.semanticStructureSha256 !== structureSha256) {
    throw new Error("Document semantic structure counts do not match their bound source projection");
  }
  return input.expected;
}

/** Independent managed-byte parser gate; it does not share the DOCX/PDF serializer. */
export function validateDocumentArtifactBytes(input: {
  bytes: Uint8Array;
  filename: string;
  type: "docx" | "pdf";
  expectedSpec?: StructuredDocumentSpec;
  expectedPreview?: SafeDocumentPreview | null;
  artifactId?: string;
  generatorVersion?: string;
}): DocumentArtifactValidation {
  const mimeType = input.type === "docx" ? DOCX_MIME : PDF_MIME;
  let analysis = analyzeSafeDocument({ filename: input.filename, mimeType, bytes: input.bytes });
  if (analysis.kind !== input.type || analysis.mimeType !== mimeType) {
    throw new Error("Document parser identity does not match the requested Artifact type");
  }
  if (analysis.preview.externalRelationshipsIgnored !== 0) {
    throw new Error("Generated document must not contain external relationships");
  }
  const documentSha256 = createHash("sha256").update(input.bytes).digest("hex");
  if (input.expectedSpec) {
    const expectedTableCells = input.expectedSpec.blocks.filter(block => block.kind === "table")
      .reduce((count, block) => count + (block.kind === "table"
        ? block.rows.reduce((cells, row) => cells + row.length, 0) : 0), 0);
    if (input.type === "pdf") {
      const fontCount = analysis.preview.fontResourceCount ?? 0;
      if (fontCount < 1 || analysis.preview.embeddedFontCount !== fontCount
        || analysis.preview.toUnicodeFontCount !== fontCount) {
        throw new Error("PDF fonts must be embedded and carry complete ToUnicode mappings");
      }
      if ((analysis.preview.tableCellRectangleCount ?? 0) < expectedTableCells) {
        throw new Error("PDF table geometry does not match the semantic document model");
      }
    }
    const evidence = normalizedEvidence(input.type === "pdf" ? pdfBodyPages(analysis)?.join('') ?? analysis.extractedText : analysis.extractedText);
    const missing = structuredDocumentPlainTexts(input.expectedSpec)
      .map(normalizedEvidence).filter(Boolean).filter(value => !evidence.includes(value));
    if (missing.length) throw new Error(`Document parser could not recover ${missing.length} semantic block(s)`);
    const headings = input.expectedSpec.blocks.filter(block => block.kind === "heading").length;
    const tables = input.expectedSpec.blocks.filter(block => block.kind === "table").length;
    const pageBreaks = input.expectedSpec.blocks.filter(block => block.kind === "page-break").length;
    const paragraphs = input.expectedSpec.blocks.filter(block => block.kind === "paragraph").length;
    const lists = input.expectedSpec.blocks.filter(block => block.kind === "list");
    const listItems = lists.reduce((count, block) => count + (block.kind === "list" ? block.items.length : 0), 0);
    const orderedLists = lists.filter(block => block.kind === "list" && block.ordered).length;
    const unorderedLists = lists.length - orderedLists;
    if (input.type === "docx" && (analysis.preview.headingCount !== headings
      || analysis.preview.tableCount !== tables || analysis.preview.explicitPageBreaks !== pageBreaks
      || (analysis.preview.listCount ?? 0) !== lists.length
      || (analysis.preview.listItemCount ?? 0) !== listItems
      || (analysis.preview.orderedListCount ?? 0) !== orderedLists
      || (analysis.preview.unorderedListCount ?? 0) !== unorderedLists
      || (analysis.preview.headerCount ?? 0) !== (input.expectedSpec.header ? 1 : 0)
      || (analysis.preview.footerCount ?? 0) !== (input.expectedSpec.footer ? 1 : 0)
      || (input.expectedSpec.header && analysis.preview.headerTexts?.[0] !== input.expectedSpec.header)
      || (input.expectedSpec.footer && analysis.preview.footerTexts?.[0] !== input.expectedSpec.footer))) {
      throw new Error("DOCX structural readback does not match the semantic document model");
    }
    if (input.type === "pdf" && (analysis.preview.pageCount === null
      || analysis.preview.pageCount < pageBreaks + 1
      || analysis.preview.pages.length !== analysis.preview.pageCount
      || analysis.preview.pages.some(page => page.textChars === 0))) {
      throw new Error("PDF page-level text projection does not match the semantic document model");
    }
    if (input.type === "pdf" && pageBreaks) {
      assertPdfExplicitPageBreakPlacement(input.expectedSpec, analysis);
    }
    if (input.type === "pdf" || input.generatorVersion === "3") {
      const semanticSourceSha256 = structuredDocumentSemanticSourceSha256(input.expectedSpec);
      const baseStructure = {
        explicitPageBreaks: pageBreaks,
        paragraphCount: paragraphs,
        headingCount: headings,
        tableCount: tables,
        outline: input.expectedSpec.blocks.filter(block => block.kind === "heading")
          .map(block => block.kind === "heading" ? block.text.slice(0, 200) : "").filter(Boolean).slice(0, 64),
      };
      const structuredProjection = input.generatorVersion === "3";
      const structuredStructure = structuredDocumentSemanticStructure(input.expectedSpec);
      const structureForHash = structuredProjection ? { ...baseStructure, ...structuredStructure } : baseStructure;
      analysis = { ...analysis, preview: { ...analysis.preview,
        ...(structuredProjection ? {
          sourceFormat: "semantic-document" as const,
          previewMode: "structured-document" as const,
          ...structuredStructure,
        } : {}),
        ...baseStructure,
        ...(input.artifactId && input.generatorVersion ? { structureBinding: {
          schemaVersion: 1 as const,
          source: "structured-document-spec" as const,
          semanticSourceSha256,
          semanticStructureSha256: structuredProjection
            ? structuredDocumentSemanticStructureSha256(input.expectedSpec)
            : createHash("sha256").update(stable({ semanticSourceSha256,
              structure: structureForHash })).digest("hex"),
          documentSha256,
          filename: input.filename,
          artifactId: input.artifactId,
          generatorVersion: input.generatorVersion,
        } } : {}),
      } };
    }
  } else if (input.expectedPreview?.structureBinding) {
    analysis = { ...analysis, preview: validatedBoundPreview({ parsed: analysis.preview,
      expected: input.expectedPreview, sha256: documentSha256, filename: input.filename,
      ...(input.artifactId ? { artifactId: input.artifactId } : {}),
      ...(input.generatorVersion ? { generatorVersion: input.generatorVersion } : {}) }) };
  }
  return {
    sizeBytes: input.bytes.byteLength,
    sha256: documentSha256,
    analysis,
  };
}
