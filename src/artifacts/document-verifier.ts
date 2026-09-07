import { createHash } from "node:crypto";
import { analyzeSafeDocument, DOCX_MIME, PDF_MIME, type SafeDocumentAnalysis } from "../documents/safe-document";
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

/** Independent managed-byte parser gate; it does not share the DOCX/PDF serializer. */
export function validateDocumentArtifactBytes(input: {
  bytes: Uint8Array;
  filename: string;
  type: "docx" | "pdf";
  expectedSpec?: StructuredDocumentSpec;
}): DocumentArtifactValidation {
  const mimeType = input.type === "docx" ? DOCX_MIME : PDF_MIME;
  const analysis = analyzeSafeDocument({ filename: input.filename, mimeType, bytes: input.bytes });
  if (analysis.kind !== input.type || analysis.mimeType !== mimeType) {
    throw new Error("Document parser identity does not match the requested Artifact type");
  }
  if (analysis.preview.externalRelationshipsIgnored !== 0) {
    throw new Error("Generated document must not contain external relationships");
  }
  if (input.expectedSpec) {
    if (input.type === "pdf") {
      const fontCount = analysis.preview.fontResourceCount ?? 0;
      if (fontCount < 1 || analysis.preview.embeddedFontCount !== fontCount
        || analysis.preview.toUnicodeFontCount !== fontCount) {
        throw new Error("PDF fonts must be embedded and carry complete ToUnicode mappings");
      }
      const expectedTableCells = input.expectedSpec.blocks.filter(block => block.kind === "table")
        .reduce((count, block) => count + (block.kind === "table"
          ? block.rows.reduce((cells, row) => cells + row.length, 0) : 0), 0);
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
  }
  return {
    sizeBytes: input.bytes.byteLength,
    sha256: createHash("sha256").update(input.bytes).digest("hex"),
    analysis,
  };
}
