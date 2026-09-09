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

function pdfPageTexts(extractedText: string): string[] {
  return Array.from(extractedText.matchAll(/\[PDF page (\d+)\]\s*([\s\S]*?)(?=\n\[PDF page \d+\]|$)/gu))
    .sort((left, right) => Number(left[1]) - Number(right[1]))
    .map(match => normalizedEvidence(match[2] ?? ""));
}

function assertPdfExplicitPageBreakPlacement(spec: StructuredDocumentSpec, extractedText: string): void {
  const pages = pdfPageTexts(extractedText);
  const blocks = spec.blocks;
  for (const [index, block] of blocks.entries()) {
    if (block.kind !== "page-break") continue;
    const before = [...blocks.slice(0, index)].reverse().find(value => value.kind !== "page-break");
    const after = blocks.slice(index + 1).find(value => value.kind !== "page-break");
    const beforeText = before?.kind === "table" ? before.rows.at(-1)?.at(-1) : before?.text;
    const afterText = after?.kind === "table" ? after.rows[0]?.[0] : after?.text;
    if (!beforeText || !afterText) throw new Error("PDF explicit page break must separate non-empty semantic content");
    const beforeNeedle = normalizedEvidence(beforeText);
    const afterNeedle = normalizedEvidence(afterText);
    const beforePages = pages.flatMap((page, pageIndex) => page.includes(beforeNeedle) ? [pageIndex] : []);
    const afterPages = pages.flatMap((page, pageIndex) => page.includes(afterNeedle) ? [pageIndex] : []);
    if (beforePages.length !== 1 || afterPages.length !== 1 || afterPages[0]! <= beforePages[0]!) {
      throw new Error("PDF explicit page break placement does not match the semantic document model");
    }
  }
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

function byteDerivedPreview(preview: SafeDocumentPreview): Omit<SafeDocumentPreview,
  "previewMode" | "sourceFormat" | "explicitPageBreaks" | "paragraphCount" | "headingCount" | "tableCount"
  | "tableCellCount" | "outline" | "structureBinding"> {
  const { previewMode: _previewMode, sourceFormat: _sourceFormat,
    explicitPageBreaks: _pageBreaks, paragraphCount: _paragraphs, headingCount: _headings,
    tableCount: _tables, tableCellCount: _tableCells, outline: _outline,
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
    || input.expected.tableCellCount! > (input.parsed.tableCellRectangleCount ?? 0))) {
    throw new Error("Document public semantic preview does not match its structured source binding");
  }
  if (!structuredProjection && (input.expected.previewMode === "structured-document"
    || input.expected.sourceFormat !== undefined || input.expected.tableCellCount !== undefined)) {
    throw new Error("Legacy document generator cannot claim the structured public preview contract");
  }
  const counts = [input.expected.explicitPageBreaks, input.expected.paragraphCount,
    input.expected.headingCount, input.expected.tableCount];
  if (counts.some(value => !Number.isSafeInteger(value) || value < 0)
    || input.expected.pageCount === null
    || input.expected.explicitPageBreaks + 1 > input.expected.pageCount) {
    throw new Error("Document semantic structure counts are invalid");
  }
  const structureForHash = {
    explicitPageBreaks: input.expected.explicitPageBreaks,
    paragraphCount: input.expected.paragraphCount,
    headingCount: input.expected.headingCount,
    tableCount: input.expected.tableCount,
    outline: input.expected.outline,
    ...(structuredProjection ? { tableCellCount: input.expected.tableCellCount } : {}),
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
    const evidence = normalizedEvidence(analysis.extractedText);
    const missing = structuredDocumentPlainTexts(input.expectedSpec)
      .map(normalizedEvidence).filter(Boolean).filter(value => !evidence.includes(value));
    if (missing.length) throw new Error(`Document parser could not recover ${missing.length} semantic block(s)`);
    const headings = input.expectedSpec.blocks.filter(block => block.kind === "heading").length;
    const tables = input.expectedSpec.blocks.filter(block => block.kind === "table").length;
    const pageBreaks = input.expectedSpec.blocks.filter(block => block.kind === "page-break").length;
    const paragraphs = input.expectedSpec.blocks.filter(block => block.kind === "paragraph").length;
    if (input.type === "docx" && (analysis.preview.headingCount !== headings
      || analysis.preview.tableCount !== tables || analysis.preview.explicitPageBreaks !== pageBreaks)) {
      throw new Error("DOCX structural readback does not match the semantic document model");
    }
    if (input.type === "pdf" && (analysis.preview.pageCount === null
      || analysis.preview.pageCount < pageBreaks + 1
      || analysis.preview.pages.length !== analysis.preview.pageCount
      || analysis.preview.pages.some(page => page.textChars === 0))) {
      throw new Error("PDF page-level text projection does not match the semantic document model");
    }
    if (input.type === "pdf" && pageBreaks) {
      assertPdfExplicitPageBreakPlacement(input.expectedSpec, analysis.extractedText);
    }
    if (input.type === "pdf") {
      const semanticSourceSha256 = structuredDocumentSemanticSourceSha256(input.expectedSpec);
      const structuredProjection = input.generatorVersion === "3";
      const structure = {
        explicitPageBreaks: pageBreaks,
        paragraphCount: paragraphs,
        headingCount: headings,
        tableCount: tables,
        outline: input.expectedSpec.blocks.filter(block => block.kind === "heading")
          .map(block => block.kind === "heading" ? block.text.slice(0, 200) : "").filter(Boolean).slice(0, 64),
      };
      const structureForHash = structuredProjection ? { ...structure, tableCellCount: expectedTableCells }
        : structure;
      analysis = { ...analysis, preview: { ...analysis.preview,
        ...(structuredProjection ? {
          sourceFormat: "semantic-document" as const,
          previewMode: "structured-document" as const,
          tableCellCount: expectedTableCells,
        } : {}),
        ...structure,
        ...(input.artifactId && input.generatorVersion ? { structureBinding: {
          schemaVersion: 1 as const,
          source: "structured-document-spec" as const,
          semanticSourceSha256,
          semanticStructureSha256: createHash("sha256").update(stable({
            semanticSourceSha256, structure: structureForHash,
          })).digest("hex"),
          documentSha256,
          filename: input.filename,
          artifactId: input.artifactId,
          generatorVersion: input.generatorVersion,
        } } : {}),
      } };
    }
  } else if (input.expectedPreview?.structureBinding) {
    if (input.type !== "pdf") throw new Error("Semantic PDF preview binding was supplied for a non-PDF document");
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
