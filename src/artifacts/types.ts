export type ArtifactStatus = "generating" | "ready" | "failed";
export type ArtifactType = "pptx" | "markdown" | "docx" | "pdf";

export interface DocumentHeadingBlock {
  kind: "heading";
  level: 1 | 2 | 3 | 4 | 5 | 6;
  text: string;
}

export interface DocumentParagraphBlock {
  kind: "paragraph";
  text: string;
}

export interface DocumentTableBlock {
  kind: "table";
  rows: string[][];
}

export interface DocumentPageBreakBlock {
  kind: "page-break";
}

export interface DocumentListBlock {
  kind: "list";
  ordered: boolean;
  start: number;
  items: string[];
}

export type DocumentBlock = DocumentHeadingBlock | DocumentParagraphBlock | DocumentTableBlock
  | DocumentPageBreakBlock | DocumentListBlock;

export interface StructuredDocumentDecorations {
  header?: string;
  footer?: string;
  /** A bounded local renderer theme, never arbitrary CSS or executable content. */
  pdfStyle?: "business";
}

/** One bounded semantic document model is the source for both DOCX and PDF materialization. */
export interface StructuredDocumentSpec {
  title: string;
  blocks: DocumentBlock[];
  /** DOCX-only, explicitly requested WordprocessingML header/footer content. */
  header?: string;
  footer?: string;
  pdfStyle?: "business";
}

export interface PresentationSlideSpec {
  title: string;
  bullets: string[];
  note?: string;
}
export interface PresentationSpec {
  title: string;
  subtitle?: string;
  slides: PresentationSlideSpec[];
}

export interface PptxValidation {
  sizeBytes: number;
  sha256: string;
  slideCount: number;
  zipValid: boolean;
  comReopenValid: boolean | null;
}

export interface ArtifactGenerationRequest {
  schemaVersion: 1;
  type: ArtifactType;
  artifactId: string;
  conversationId: string;
  turnId: string;
  nonce: string;
  outputRoot: string;
}

export interface ArtifactGenerationResult {
  schemaVersion: 1;
  artifactId: string;
  conversationId: string;
  turnId: string;
  nonce: string;
  status: "ready" | "failed";
  type: "pptx";
  filename: string;
  absolutePath: string;
  mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  backend: "powerpoint-com" | "pptxgenjs";
  validation?: PptxValidation;
  error?: string;
}
