export type ArtifactStatus = "generating" | "ready" | "failed";
export type ArtifactType = "pptx" | "markdown";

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
