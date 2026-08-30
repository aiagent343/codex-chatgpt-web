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

export interface ArtifactRecord {
  id: string;
  conversationId: string;
  turnId: string;
  type: "pptx";
  filename: string;
  absolutePath: string;
  mimeType: string;
  sizeBytes: number | null;
  sha256: string | null;
  status: "generating" | "ready" | "failed";
  backend: string | null;
  slideCount: number | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PublicArtifactRecord extends Omit<ArtifactRecord, "absolutePath"> {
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
  status: "ready" | "failed";
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export type PublicAttachmentRecord = Omit<AttachmentRecord, "storedPath">;

export interface WorkbenchHealth {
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
  activeMissions: number;
  staleLeases: number;
  orphanAttempts: number;
  activeRecoveries: number;
}

export interface CodexJsonEvent {
  type: string;
  thread_id?: string;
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

export interface RunTurnOptions {
  conversationId: string;
  prompt: string;
  cwd: string;
  model: string;
  effort: string;
  threadId?: string;
  artifactNonce?: string;
  /** Per-run native Codex compaction threshold for bounded same-thread continuity turns. */
  modelAutoCompactTokenLimit?: number;
}

export interface CodexRunResult {
  exitCode: number;
  threadId: string | null;
  stderr: string;
  cancelled: boolean;
}

export interface CodexRunner {
  readonly cliVersion: string | null;
  runTurn(
    options: RunTurnOptions,
    onEvent: (event: CodexJsonEvent) => void | Promise<void>,
    signal: AbortSignal,
  ): Promise<CodexRunResult>;
}
