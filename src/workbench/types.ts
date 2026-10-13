import type { SafeDocumentKind, SafeDocumentPreview } from "../documents/safe-document";

export const WORKBENCH_EVENT_TYPES = [
  "USER",
  "ASSISTANT",
  "TOOL_CALL",
  "TOOL_OUTPUT",
  "ERROR",
  "SYSTEM_STATUS",
  "ARTIFACT",
] as const;

export type WorkbenchEventType = typeof WORKBENCH_EVENT_TYPES[number];
export type ConversationStatus = "idle" | "running" | "stopping" | "error" | "read_only";

export const MAINTENANCE_RUN_STATUSES = [
  "RUNNING",
  "VERIFYING",
  "BLOCKED",
  "WAITING_USER",
  "COMPLETED",
  "FAILED",
] as const;

export type MaintenanceRunStatus = typeof MAINTENANCE_RUN_STATUSES[number];

export interface MaintenanceEventRecord {
  id: string;
  runId: string;
  eventKey: string;
  sequence: number;
  status: MaintenanceRunStatus;
  phase: string;
  summary: string;
  evidence: string[];
  createdAt: string;
}

export interface MaintenanceProgressRecord {
  runId: string;
  title: string;
  status: MaintenanceRunStatus;
  phase: string;
  summary: string;
  currentAction: string | null;
  blocker: string | null;
  sourceCommit: string | null;
  buildId: string | null;
  startedAt: string;
  updatedAt: string;
  completedAt: string | null;
  events: MaintenanceEventRecord[];
}

export interface MaintenanceProgressInput {
  runId: string;
  eventKey: string;
  title: string;
  status: MaintenanceRunStatus;
  phase: string;
  summary: string;
  currentAction?: string | null;
  blocker?: string | null;
  sourceCommit?: string | null;
  buildId?: string | null;
  evidence?: string[];
}

export interface ConversationRecord {
  id: string;
  title: string;
  cwd: string;
  model: string;
  effort: string;
  status: ConversationStatus;
  createdAt: string;
  updatedAt: string;
  lastTurnAt: string | null;
  lastResponse: string | null;
  archived: boolean;
  imported: boolean;
  resumable: boolean;
  codexThreadId: string | null;
}

export interface MessageRecord {
  id: string;
  conversationId: string;
  seq: number;
  eventType: WorkbenchEventType;
  role: string | null;
  content: string;
  itemId: string | null;
  createdAt: string;
  metadata: Record<string, unknown>;
}

export interface SessionLinkRecord {
  conversationId: string;
  codexThreadId: string;
  rolloutPath: string | null;
  resumable: boolean;
  imported: boolean;
  cliVersion: string | null;
  source: string | null;
  verifiedAt: string | null;
}

export interface ToolCallRecord {
  id: string;
  conversationId: string;
  messageId: string;
  codexItemId: string;
  name: string;
  command: string;
  status: string;
  exitCode: number | null;
  startedAt: string;
  completedAt: string | null;
}

export type ArtifactStatus = "generating" | "verifying" | "ready" | "failed" | "removed";
export type ArtifactVerificationStatus = "pending" | "passed" | "failed";
export type ArtifactDownloadDisposition = "attachment" | "inline";

export interface ArtifactLineage {
  conversationId: string;
  turnId: string;
  /** Mission whose current output contract caused this Artifact materialization. */
  artifactMissionId?: string | null;
  threadId?: string | null;
  missionId?: string | null;
  attemptId?: string | null;
  operationId?: string | null;
  verificationId?: string | null;
  sourcePath?: string | null;
  sourceFilename?: string | null;
  sourceSizeBytes?: number | null;
  sourceSha256?: string | null;
  structuredDocumentSourceSha256?: string | null;
  revisionOfArtifactId?: string | null;
  documentRevisionSourceArtifactId?: string | null;
  documentRevisionSourceSha256?: string | null;
  lineageRootArtifactId?: string | null;
  revisionNumber?: number | null;
}

export interface ArtifactRecord {
  id: string;
  conversationId: string;
  turnId: string;
  type: "pptx" | "markdown" | "docx" | "pdf";
  filename: string;
  absolutePath: string;
  mimeType: string;
  sizeBytes: number | null;
  sha256: string | null;
  status: ArtifactStatus;
  backend: string | null;
  slideCount: number | null;
  managedStorageId: string;
  generator: string | null;
  generatorVersion: string | null;
  parser: string | null;
  parserVersion: string | null;
  preview: SafeDocumentPreview | null;
  sourceAttachmentIds: string[];
  verificationStatus: ArtifactVerificationStatus;
  downloadDisposition: ArtifactDownloadDisposition;
  lineage: ArtifactLineage;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PublicArtifactRecord extends Omit<ArtifactRecord, "absolutePath" | "lineage"> {
  lineage: Omit<ArtifactLineage, "sourcePath">;
  exists: boolean;
}

export interface AttachmentRecord {
  id: string;
  conversationId: string;
  messageId: string | null;
  filename: string;
  storedPath: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  documentKind: "text" | SafeDocumentKind;
  parser: string | null;
  parserVersion: string | null;
  extractedText: string | null;
  preview: SafeDocumentPreview | null;
  status: "ready" | "failed";
  // status is byte usability; uploadState, not "failed", owns request settlement.
  uploadRequestId?: string | null;
  uploadFingerprint?: string | null;
  uploadState?: "reserved" | "writing" | "stored" | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export type PublicAttachmentRecord = Omit<AttachmentRecord, "storedPath" | "extractedText" | "uploadFingerprint">;

export interface WorkbenchHealth {
  startupMode?: "normal" | "recovery-dependency";
  acceptingTurns?: boolean;
  status: "ok" | "degraded";
  service: "codex-web-workbench";
  version: string;
  pid: number;
  port: number;
  uptime: number;
  activeTurns: number;
  conversations: number;
  messages: number;
  databasePath: string;
  codexCliVersion: string | null;
  codexCliExecutablePath: string | null;
  codexCliExecutableSha256: string | null;
  executionAuthority: "exec_json" | "app_server";
  appServerMode: "disabled" | "read_only_shadow" | "execution_authority";
  activeMissions: number;
  staleLeases: number;
  orphanAttempts: number;
  activeRecoveries: number;
  pendingApprovals: number;
  unresolvedApprovals: number;
  unknownApprovalResponses: number;
}

export interface CodexJsonEvent {
  type: string;
  thread_id?: string;
  turn_id?: string;
  /** Present only when the event came from the live App Server execution authority. */
  transport?: "app_server";
  item?: {
    id?: string;
    type?: string;
    text?: string;
    command?: string;
    aggregated_output?: string;
    exit_code?: number | null;
    status?: string;
    [key: string]: unknown;
  };
  error?: {
    message?: string;
    code?: string;
    type?: string;
    codex_error_info?: string;
    provider?: string;
    [key: string]: unknown;
  } | string;
  message?: string;
  [key: string]: unknown;
}

export interface DocumentRevisionSource {
  artifactId: string;
  filename: string;
  sha256: string;
  extractedText: string;
  absolutePath?: string;
}

export interface RunTurnOptions {
  conversationId: string;
  prompt: string;
  cwd: string;
  model: string;
  effort: string;
  threadId?: string;
  artifactNonce?: string;
  artifactType?: "pptx" | "markdown" | "docx" | "pdf";
  /** Authoritative original Mission goal used when Artifact routing wraps a repair prompt. */
  artifactContractPrompt?: string;
  /** Byte-verified source from this conversation, supplied as untrusted reference content. */
  documentRevisionSource?: DocumentRevisionSource;
  /** Native tools write this run-owned workspace PDF; prose is never a file. */
  nativePdf?: { outputPath: string; runtime: string; pdfkit: string; fonts: string[]; renderer?: string };
  /** Per-run native Codex compaction threshold for bounded same-thread continuity turns. */
  modelAutoCompactTokenLimit?: number;
  /** Trusted per-turn native environment boundary; omission preserves normal execution access.
   * This removes environment tools, not every native planning/control tool. */
  localEnvironmentAccess?: "disabled";
  /** Actual hash-bound page images for the existing completion verifier, never image descriptions. */
  verifierImages?: Array<{ url: string; sha256: string }>;
  /** Durable lineage required by the App Server reverse-RPC approval bridge. */
  missionId?: string;
  stepId?: string;
  attemptId?: string;
}

export interface CodexRunResult {
  exitCode: number;
  /** Actual runner shutdown completed; absent/false must not authorize writer release. */
  executionClosed?: boolean;
  threadId: string | null;
  stderr: string;
  cancelled: boolean;
}

export interface CodexRunner {
  readonly cliVersion: string | null;
  readonly executable?: string;
  readonly cliExecutableSha256?: string | null;
  runTurn(
    options: RunTurnOptions,
    onEvent: (event: CodexJsonEvent) => void | Promise<void>,
    signal: AbortSignal,
  ): Promise<CodexRunResult>;
}
