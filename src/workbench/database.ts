import { Database as BunDatabase } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type {
  ConversationRecord,
  ConversationStatus,
  AttachmentRecord,
  ArtifactRecord,
  MessageRecord,
  MaintenanceEventRecord,
  MaintenanceProgressInput,
  MaintenanceProgressRecord,
  MaintenanceRunStatus,
  SessionLinkRecord,
  ToolCallRecord,
  WorkbenchEventType,
} from "./types";
import { ensureParentDirectory } from "./paths";
import { MISSION_SCHEMA, MISSION_SCHEMA_VERSION } from "./mission/schema";
import type { RuntimeStartupMode } from "../runtime-startup";
import { openCheckpointInitialization, type CheckpointInitialization } from "./checkpoint-initialization";

import { closeSqliteWithBusyRetry } from "./sqlite-close";
export { closeSqliteWithBusyRetry, DATABASE_CLOSE_BUSY_RETRY_LIMIT } from "./sqlite-close";

export class MaintenanceProgressTransitionError extends Error {
  readonly runId: string;
  readonly currentStatus: MaintenanceRunStatus;

  constructor(runId: string, currentStatus: MaintenanceRunStatus) {
    super(`Maintenance run ${runId} is already terminal (${currentStatus})`);
    this.name = "MaintenanceProgressTransitionError";
    this.runId = runId;
    this.currentStatus = currentStatus;
  }
}

interface ConversationRow {
  id: string;
  title: string;
  cwd: string;
  model: string;
  effort: string;
  status: ConversationStatus;
  created_at: string;
  updated_at: string;
  last_turn_at: string | null;
  last_response: string | null;
  archived: number;
  imported: number;
  resumable: number | null;
  codex_thread_id: string | null;
}

interface MessageRow {
  id: string;
  conversation_id: string;
  seq: number;
  event_type: WorkbenchEventType;
  role: string | null;
  content: string;
  item_id: string | null;
  created_at: string;
  metadata_json: string;
}

interface SessionLinkRow {
  conversation_id: string;
  codex_thread_id: string;
  rollout_path: string | null;
  resumable: number;
  imported: number;
  cli_version: string | null;
  source: string | null;
  verified_at: string | null;
}

interface ArtifactRow {
  id: string;
  conversation_id: string;
  turn_id: string;
  type: "pptx" | "markdown" | "docx" | "pdf";
  filename: string;
  absolute_path: string;
  mime_type: string;
  size_bytes: number | null;
  sha256: string | null;
  status: ArtifactRecord["status"];
  backend: string | null;
  slide_count: number | null;
  managed_storage_id: string;
  generator: string | null;
  generator_version: string | null;
  parser: string | null;
  parser_version: string | null;
  preview_json: string;
  source_attachment_ids_json: string;
  verification_status: ArtifactRecord["verificationStatus"];
  download_disposition: ArtifactRecord["downloadDisposition"];
  lineage_json: string;
  exact_source_key: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

interface AttachmentRow {
  id: string;
  conversation_id: string;
  message_id: string | null;
  filename: string;
  stored_path: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  document_kind: AttachmentRecord["documentKind"];
  parser: string | null;
  parser_version: string | null;
  extracted_text: string | null;
  preview_json: string;
  status: "ready" | "failed";
  upload_request_id: string | null;
  upload_fingerprint: string | null;
  upload_state: AttachmentRecord["uploadState"];
  error: string | null;
  created_at: string;
  updated_at: string;
}

interface MaintenanceRunRow {
  id: string;
  title: string;
  status: MaintenanceRunStatus;
  phase: string;
  summary: string;
  current_action: string | null;
  blocker: string | null;
  source_commit: string | null;
  build_id: string | null;
  started_at: string;
  updated_at: string;
  completed_at: string | null;
}

interface MaintenanceEventRow {
  id: string;
  run_id: string;
  event_key: string;
  sequence: number;
  status: MaintenanceRunStatus;
  phase: string;
  summary: string;
  evidence_json: string;
  created_at: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS workbench_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  cwd TEXT NOT NULL,
  model TEXT NOT NULL,
  effort TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('idle','running','stopping','error','read_only')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_turn_at TEXT,
  last_response TEXT,
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0,1)),
  imported INTEGER NOT NULL DEFAULT 0 CHECK (imported IN (0,1))
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('USER','ASSISTANT','TOOL_CALL','TOOL_OUTPUT','ERROR','SYSTEM_STATUS','ARTIFACT')),
  role TEXT,
  content TEXT NOT NULL,
  item_id TEXT,
  created_at TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  UNIQUE(conversation_id, seq)
);
CREATE TABLE IF NOT EXISTS tool_calls (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  codex_item_id TEXT NOT NULL,
  name TEXT NOT NULL,
  command TEXT NOT NULL,
  status TEXT NOT NULL,
  exit_code INTEGER,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE(conversation_id, codex_item_id)
);
CREATE TABLE IF NOT EXISTS tool_outputs (
  id TEXT PRIMARY KEY,
  tool_call_id TEXT NOT NULL REFERENCES tool_calls(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  exit_code INTEGER,
  created_at TEXT NOT NULL,
  UNIQUE(tool_call_id)
);
CREATE TABLE IF NOT EXISTS session_links (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  codex_thread_id TEXT NOT NULL UNIQUE,
  rollout_path TEXT,
  resumable INTEGER NOT NULL CHECK (resumable IN (0,1)),
  imported INTEGER NOT NULL CHECK (imported IN (0,1)),
  cli_version TEXT,
  source TEXT,
  verified_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  turn_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('pptx','markdown','docx','pdf')),
  filename TEXT NOT NULL,
  absolute_path TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER,
  sha256 TEXT,
  status TEXT NOT NULL CHECK (status IN ('generating','verifying','ready','failed','removed')),
  backend TEXT,
  slide_count INTEGER,
  managed_storage_id TEXT NOT NULL,
  generator TEXT,
  generator_version TEXT,
  parser TEXT,
  parser_version TEXT,
  preview_json TEXT NOT NULL DEFAULT 'null',
  source_attachment_ids_json TEXT NOT NULL DEFAULT '[]',
  verification_status TEXT NOT NULL DEFAULT 'pending' CHECK (verification_status IN ('pending','passed','failed')),
  download_disposition TEXT NOT NULL DEFAULT 'attachment' CHECK (download_disposition IN ('attachment','inline')),
  lineage_json TEXT NOT NULL DEFAULT '{}',
  exact_source_key TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(conversation_id, turn_id, id)
);
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
  filename TEXT NOT NULL,
  stored_path TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  sha256 TEXT NOT NULL,
  document_kind TEXT NOT NULL DEFAULT 'text' CHECK (document_kind IN ('text','docx','pdf')),
  parser TEXT,
  parser_version TEXT,
  extracted_text TEXT,
  preview_json TEXT NOT NULL DEFAULT 'null',
  status TEXT NOT NULL CHECK (status IN ('ready','failed')),
  upload_request_id TEXT,
  upload_fingerprint TEXT,
  upload_state TEXT CHECK (upload_state IN ('reserved','writing','stored')),
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(conversation_id, id)
);
CREATE TABLE IF NOT EXISTS maintenance_runs (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('RUNNING','VERIFYING','BLOCKED','WAITING_USER','COMPLETED','FAILED')),
  phase TEXT NOT NULL,
  summary TEXT NOT NULL,
  current_action TEXT,
  blocker TEXT,
  source_commit TEXT,
  build_id TEXT,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE TABLE IF NOT EXISTS maintenance_events (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES maintenance_runs(id) ON DELETE CASCADE,
  event_key TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('RUNNING','VERIFYING','BLOCKED','WAITING_USER','COMPLETED','FAILED')),
  phase TEXT NOT NULL,
  summary TEXT NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  UNIQUE(run_id, event_key),
  UNIQUE(run_id, sequence)
);
CREATE INDEX IF NOT EXISTS idx_conversations_updated ON conversations(archived, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_conversations_status ON conversations(status);
CREATE INDEX IF NOT EXISTS idx_messages_conversation_seq ON messages(conversation_id, seq);
CREATE INDEX IF NOT EXISTS idx_tool_calls_conversation ON tool_calls(conversation_id, started_at);
CREATE INDEX IF NOT EXISTS idx_session_links_thread ON session_links(codex_thread_id);
CREATE INDEX IF NOT EXISTS idx_artifacts_conversation ON artifacts(conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_attachments_conversation ON attachments(conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_maintenance_runs_updated ON maintenance_runs(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_maintenance_events_run_sequence ON maintenance_events(run_id, sequence DESC);
`;

function now(): string {
  return new Date().toISOString();
}

function conversationFromRow(row: ConversationRow): ConversationRecord {
  return {
    id: row.id,
    title: row.title,
    cwd: row.cwd,
    model: row.model,
    effort: row.effort,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastTurnAt: row.last_turn_at,
    lastResponse: row.last_response,
    archived: row.archived === 1,
    imported: row.imported === 1,
    resumable: row.resumable === 1,
    codexThreadId: row.codex_thread_id,
  };
}

function messageFromRow(row: MessageRow): MessageRecord {
  let metadata: Record<string, unknown> = {};
  try { metadata = JSON.parse(row.metadata_json) as Record<string, unknown>; } catch {}
  return {
    id: row.id,
    conversationId: row.conversation_id,
    seq: row.seq,
    eventType: row.event_type,
    role: row.role,
    content: row.content,
    itemId: row.item_id,
    createdAt: row.created_at,
    metadata,
  };
}

function artifactFromRow(row: ArtifactRow): ArtifactRecord {
  const sourceAttachmentIds = JSON.parse(row.source_attachment_ids_json) as unknown;
  if (!Array.isArray(sourceAttachmentIds) || !sourceAttachmentIds.every(value => typeof value === "string")) {
    throw new Error(`Artifact ${row.id} has invalid source attachment lineage`);
  }
  const lineage = JSON.parse(row.lineage_json) as unknown;
  if (!lineage || typeof lineage !== "object" || Array.isArray(lineage)) {
    throw new Error(`Artifact ${row.id} has invalid lineage`);
  }
  let preview: ArtifactRecord["preview"] = null;
  try {
    const parsed = JSON.parse(row.preview_json) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) preview = parsed as ArtifactRecord["preview"];
  } catch {}
  return {
    id: row.id,
    conversationId: row.conversation_id,
    turnId: row.turn_id,
    type: row.type,
    filename: row.filename,
    absolutePath: row.absolute_path,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    status: row.status,
    backend: row.backend,
    slideCount: row.slide_count,
    managedStorageId: row.managed_storage_id,
    generator: row.generator,
    generatorVersion: row.generator_version,
    parser: row.parser,
    parserVersion: row.parser_version,
    preview,
    sourceAttachmentIds,
    verificationStatus: row.verification_status,
    downloadDisposition: row.download_disposition,
    lineage: lineage as ArtifactRecord["lineage"],
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function attachmentFromRow(row: AttachmentRow): AttachmentRecord {
  let preview: AttachmentRecord["preview"] = null;
  try {
    const parsed = JSON.parse(row.preview_json) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      preview = parsed as AttachmentRecord["preview"];
    }
  } catch {}
  return {
    id: row.id,
    conversationId: row.conversation_id,
    messageId: row.message_id,
    filename: row.filename,
    storedPath: row.stored_path,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    documentKind: row.document_kind,
    uploadRequestId: row.upload_request_id ?? null,
    uploadFingerprint: row.upload_fingerprint ?? null,
    uploadState: row.upload_state ?? null,
    parser: row.parser,
    parserVersion: row.parser_version,
    extractedText: row.extracted_text,
    preview,
    status: row.status,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function maintenanceEventFromRow(row: MaintenanceEventRow): MaintenanceEventRecord {
  let evidence: string[] = [];
  try {
    const parsed = JSON.parse(row.evidence_json) as unknown;
    if (Array.isArray(parsed) && parsed.every(item => typeof item === "string")) evidence = parsed;
  } catch {}
  return {
    id: row.id,
    runId: row.run_id,
    eventKey: row.event_key,
    sequence: row.sequence,
    status: row.status,
    phase: row.phase,
    summary: row.summary,
    evidence,
    createdAt: row.created_at,
  };
}

export function deterministicTitle(prompt: string, maxLength = 72): string {
  const compact = prompt.replace(/\s+/g, " ").trim();
  if (!compact) return "New conversation";
  return compact.length <= maxLength ? compact : `${compact.slice(0, maxLength - 1).trimEnd()}…`;
}

const INTERRUPTED_ARTIFACT_RECOVERY_SQL = `
      UPDATE artifacts SET status = 'failed', verification_status = 'failed',
        error = 'Artifact generation was interrupted.', updated_at = ?
      WHERE status IN ('generating','verifying')
    `;

const ATTACHMENT_UPLOAD_REQUEST_INDEX = `CREATE UNIQUE INDEX IF NOT EXISTS idx_attachments_upload_request
  ON attachments(upload_request_id) WHERE upload_request_id IS NOT NULL`;

type RecoveryDatabaseOptions = { startupMode?: RuntimeStartupMode; recoveryDatabaseCheckpoint?: string; recoveryStorageCheckpoint?: string };
const preparedInitialization = Symbol("same-runtime-prepared-initialization");
const pendingInitializations = new WeakMap<object, { path: string; options: RecoveryDatabaseOptions; guard: CheckpointInitialization }>();

function openPreparedDatabase(path: string, options: RecoveryDatabaseOptions, deferred = false) {
  return openCheckpointInitialization(path, options.recoveryDatabaseCheckpoint!, {
    ddl: [SCHEMA, MISSION_SCHEMA, ATTACHMENT_UPLOAD_REQUEST_INDEX,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_artifacts_exact_source_active
        ON artifacts(exact_source_key)
        WHERE exact_source_key IS NOT NULL AND status IN ('verifying','ready')`,
      `CREATE INDEX IF NOT EXISTS idx_approval_requests_operation_sequence
        ON approval_requests(operation_id, operation_sequence)`],
    writes: [
      ...[["artifact_schema_version", "3"], ["artifact_idempotency_schema_version", "1"],
        ["document_attachment_schema_version", "1"], ["attachment_upload_schema_version", "1"], ["approval_schema_version", "4"],
        ["approval_schema_version", "6"]].map(([key, value]) => ({
          sql: `INSERT OR REPLACE INTO workbench_meta(key, value) VALUES ('${key}', '${value}')`, bindings: [],
        })),
      { sql: "INSERT OR REPLACE INTO workbench_meta(key, value) VALUES ('schema_version', ?)",
        bindings: [String(MISSION_SCHEMA_VERSION)] },
    ],
    zeroRowWrites: [INTERRUPTED_ARTIFACT_RECOVERY_SQL],
  }, options.recoveryStorageCheckpoint, deferred);
}

export class WorkbenchDatabase {
  readonly sqlite: BunDatabase;
  readonly recoveryDependency: boolean;
  #checkpointInitialization?: CheckpointInitialization;

  /** The callback collects/verifies evidence, not SQL. The private owner is never handed out. */
  static async prepareRecovery(path: string, options: RecoveryDatabaseOptions,
    confirmUnderOwner: (signal: AbortSignal) => Promise<void>, timeoutMs = 30_000): Promise<WorkbenchDatabase> {
    if (options.startupMode !== "recovery-dependency" || !options.recoveryDatabaseCheckpoint
      || !options.recoveryStorageCheckpoint || typeof confirmUnderOwner !== "function"
      || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
      throw new Error("Two-phase recovery requires bounded preparation and paired independent checkpoints");
    }
    const frozen = Object.freeze({ ...options }), guard = openPreparedDatabase(path, frozen, true);
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const token = Object.freeze({});
    try {
      await Promise.race([Promise.resolve().then(() => confirmUnderOwner(abort.signal)),
        new Promise<never>((_, reject) => { timer = setTimeout(() => {
          abort.abort(); reject(new Error("Recovery owner confirmation timed out"));
        }, timeoutMs); })]);
      if (abort.signal.aborted) throw new Error("Recovery preparation expired");
      guard.beginInitialization();
      pendingInitializations.set(token, { path, options: frozen, guard });
      // Synchronous consumption has no close/reopen/await window between phases.
      return new WorkbenchDatabase(path, { ...frozen, [preparedInitialization]: token });
    } catch (error) {
      guard.close();
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      abort.abort(); pendingInitializations.delete(token);
    }
  }

  constructor(readonly path: string, options: RecoveryDatabaseOptions & { [preparedInitialization]?: object } = {}) {
    if (options.startupMode !== undefined && options.startupMode !== "normal"
      && options.startupMode !== "recovery-dependency") throw new Error("Unsupported Workbench startup mode");
    this.recoveryDependency = options.startupMode === "recovery-dependency";
    if (options.recoveryStorageCheckpoint !== undefined && (!this.recoveryDependency || options.recoveryDatabaseCheckpoint === undefined)) {
      throw new Error("Storage checkpoint requires checkpoint-bound passive initialization");
    }
    if (options.recoveryDatabaseCheckpoint !== undefined && !this.recoveryDependency) {
      throw new Error("Database checkpoint initialization requires passive recovery mode");
    }
    if (this.recoveryDependency) {
      if (path === ":memory:" || !existsSync(path)) {
        throw new Error("Recovery dependency requires an existing prepared Workbench database");
      }
      if (options.recoveryDatabaseCheckpoint !== undefined) {
        const token = options[preparedInitialization], prepared = token ? pendingInitializations.get(token) : undefined;
        if (token && (!prepared || prepared.path !== path
          || prepared.options.recoveryDatabaseCheckpoint !== options.recoveryDatabaseCheckpoint
          || prepared.options.recoveryStorageCheckpoint !== options.recoveryStorageCheckpoint)) {
          throw new Error("Prepared initializer identity mismatch or already consumed");
        }
        if (token) pendingInitializations.delete(token);
        const initialization = prepared?.guard ?? openPreparedDatabase(path, options);
        try {
          this.sqlite = initialization.connection;
          this.initializePreparedSchema();
          this.sqlite = initialization.finish();
          this.#checkpointInitialization = initialization;
        } catch (error) {
          initialization.close();
          throw error;
        }
      } else this.sqlite = new BunDatabase(path, { readonly: true, strict: true });
      try {
        // Hold one SQLite read transaction for the whole passive lifetime. No schema,
        // metadata, journal mode, recovery or optimize writes are performed here.
        if (!this.#checkpointInitialization) this.sqlite.exec("PRAGMA query_only = ON; BEGIN");
        const versions = {
          schema_version: String(MISSION_SCHEMA_VERSION), artifact_schema_version: "3",
          artifact_idempotency_schema_version: "1", document_attachment_schema_version: "1", attachment_upload_schema_version: "1",
          approval_schema_version: "6",
        };
        for (const [key, value] of Object.entries(versions)) {
          if (this.getMeta(key) !== value) throw new Error(`Recovery dependency requires prepared ${key}`);
        }
        if (this.integrityCheck() !== "ok") throw new Error("Recovery dependency database integrity failed");
      } catch (error) {
        if (this.#checkpointInitialization) this.#checkpointInitialization.close();
        else this.sqlite.close();
        throw error;
      }
      return;
    }
    if (path !== ":memory:") ensureParentDirectory(path);
    this.sqlite = new BunDatabase(path, { create: true, strict: true });
    this.sqlite.exec("PRAGMA foreign_keys = ON");
    this.sqlite.exec("PRAGMA busy_timeout = 5000");
    if (path !== ":memory:") {
      this.sqlite.exec("PRAGMA journal_mode = WAL");
      // Mission dispatch checkpoints are safety boundaries. FULL preserves committed intent across
      // process crashes and gives SQLite its strongest documented fsync behavior for OS/power loss.
      this.sqlite.exec("PRAGMA synchronous = FULL");
    }
    this.initializePreparedSchema();
    this.sqlite.exec("PRAGMA optimize");
  }

  // Normal startup and explicitly checkpoint-bound initialization use the same
  // implementation. The latter receives only the private owner's SQL facade.
  private initializePreparedSchema(): void {
    this.sqlite.exec(SCHEMA);
    this.upgradeArtifactLedger();
    this.upgradeExactSourceArtifactIdempotency();
    this.upgradeDocumentAttachments();
    this.upgradeAttachmentUploads();
    this.sqlite.transaction(() => {
      this.sqlite.exec(MISSION_SCHEMA);
      this.upgradeApprovalPersistence();
      this.upgradeApprovalTerminalSettlement();
      this.sqlite.query("INSERT OR REPLACE INTO workbench_meta(key, value) VALUES ('schema_version', ?)")
        .run(String(MISSION_SCHEMA_VERSION));
    })();
    this.recoverInterruptedConversations();
    this.recoverInterruptedArtifacts();
  }

  close(): void {
    if (this.#checkpointInitialization) {
      this.#checkpointInitialization.close();
      return;
    }
    if (this.recoveryDependency && this.sqlite.inTransaction) this.sqlite.exec("ROLLBACK");
    closeSqliteWithBusyRetry(this.sqlite);
  }

  private upgradeArtifactLedger(): void {
    const row = this.sqlite.query("SELECT sql FROM sqlite_master WHERE type='table' AND name='artifacts'")
      .get() as { sql: string } | null;
    if (!row) return;
    const columns = new Set((this.sqlite.query("PRAGMA table_info(artifacts)").all() as Array<{ name: string }>)
      .map(column => column.name));
    const requiredColumns = ["managed_storage_id", "generator", "generator_version", "parser", "parser_version",
      "preview_json", "source_attachment_ids_json", "verification_status", "download_disposition", "lineage_json"];
    if (row.sql.includes("'docx'") && row.sql.includes("'pdf'") && row.sql.includes("'verifying'") && row.sql.includes("'removed'")
      && requiredColumns.every(column => columns.has(column))) {
      this.sqlite.query("INSERT OR REPLACE INTO workbench_meta(key, value) VALUES ('artifact_schema_version', '3')").run();
      return;
    }
    const value = (column: string, fallback: string): string => columns.has(column) ? column : fallback;
    this.sqlite.transaction(() => {
      this.sqlite.exec(`
        CREATE TABLE artifacts_ledger_upgrade (
          id TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
          turn_id TEXT NOT NULL,
          type TEXT NOT NULL CHECK (type IN ('pptx','markdown','docx','pdf')),
          filename TEXT NOT NULL,
          absolute_path TEXT NOT NULL,
          mime_type TEXT NOT NULL,
          size_bytes INTEGER,
          sha256 TEXT,
          status TEXT NOT NULL CHECK (status IN ('generating','verifying','ready','failed','removed')),
          backend TEXT,
          slide_count INTEGER,
          managed_storage_id TEXT NOT NULL,
          generator TEXT,
          generator_version TEXT,
          parser TEXT,
          parser_version TEXT,
          preview_json TEXT NOT NULL DEFAULT 'null',
          source_attachment_ids_json TEXT NOT NULL DEFAULT '[]',
          verification_status TEXT NOT NULL DEFAULT 'pending' CHECK (verification_status IN ('pending','passed','failed')),
          download_disposition TEXT NOT NULL DEFAULT 'attachment' CHECK (download_disposition IN ('attachment','inline')),
          lineage_json TEXT NOT NULL DEFAULT '{}',
          exact_source_key TEXT,
          error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(conversation_id, turn_id, id)
        );
        INSERT INTO artifacts_ledger_upgrade(
          id, conversation_id, turn_id, type, filename, absolute_path, mime_type, size_bytes, sha256, status,
          backend, slide_count, managed_storage_id, generator, generator_version, parser, parser_version,
          preview_json, source_attachment_ids_json, verification_status, download_disposition, lineage_json,
          exact_source_key, error, created_at, updated_at
        ) SELECT
          id, conversation_id, turn_id, type, filename, absolute_path, mime_type, size_bytes, sha256, status,
          backend, slide_count,
          ${value("managed_storage_id", "'artifact/' || conversation_id || '/' || id")},
          ${value("generator", "backend")},
          ${value("generator_version", "NULL")},
          ${value("parser", "CASE type WHEN 'markdown' THEN 'architecture-markdown' ELSE 'presentation-markdown' END")},
          ${value("parser_version", "'1'")},
          ${value("preview_json", "'null'")},
          ${value("source_attachment_ids_json", "'[]'")},
          ${value("verification_status", "CASE status WHEN 'ready' THEN 'passed' WHEN 'failed' THEN 'failed' ELSE 'pending' END")},
          ${value("download_disposition", "'attachment'")},
          ${value("lineage_json", "json_object('conversationId', conversation_id, 'turnId', turn_id)")},
          ${value("exact_source_key", "NULL")}, error, created_at, updated_at
        FROM artifacts;
        DROP TABLE artifacts;
        ALTER TABLE artifacts_ledger_upgrade RENAME TO artifacts;
        CREATE INDEX idx_artifacts_conversation ON artifacts(conversation_id, created_at);
      `);
      this.sqlite.query("INSERT OR REPLACE INTO workbench_meta(key, value) VALUES ('artifact_schema_version', '3')").run();
    })();
  }

  private upgradeExactSourceArtifactIdempotency(): void {
    const columns = new Set((this.sqlite.query("PRAGMA table_info(artifacts)").all() as Array<{ name: string }>)
      .map(column => column.name));
    this.sqlite.transaction(() => {
      if (!columns.has("exact_source_key")) {
        // Historical rows intentionally remain NULL. Their evidence is immutable, while every new
        // exact-source finalization must claim a key before it can become visible as ready.
        this.sqlite.exec("ALTER TABLE artifacts ADD COLUMN exact_source_key TEXT");
      }
      this.sqlite.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_artifacts_exact_source_active
        ON artifacts(exact_source_key)
        WHERE exact_source_key IS NOT NULL AND status IN ('verifying','ready')`);
      this.sqlite.query("INSERT OR REPLACE INTO workbench_meta(key, value) VALUES ('artifact_idempotency_schema_version', '1')").run();
    })();
  }

  private upgradeDocumentAttachments(): void {
    const columns = new Set((this.sqlite.query("PRAGMA table_info(attachments)").all() as Array<{ name: string }>)
      .map(column => column.name));
    this.sqlite.transaction(() => {
      if (!columns.has("document_kind")) {
        this.sqlite.exec("ALTER TABLE attachments ADD COLUMN document_kind TEXT NOT NULL DEFAULT 'text' CHECK (document_kind IN ('text','docx','pdf'))");
      }
      if (!columns.has("parser")) this.sqlite.exec("ALTER TABLE attachments ADD COLUMN parser TEXT");
      if (!columns.has("parser_version")) this.sqlite.exec("ALTER TABLE attachments ADD COLUMN parser_version TEXT");
      if (!columns.has("extracted_text")) this.sqlite.exec("ALTER TABLE attachments ADD COLUMN extracted_text TEXT");
      if (!columns.has("preview_json")) {
        this.sqlite.exec("ALTER TABLE attachments ADD COLUMN preview_json TEXT NOT NULL DEFAULT 'null'");
      }
      this.sqlite.query("INSERT OR REPLACE INTO workbench_meta(key, value) VALUES ('document_attachment_schema_version', '1')").run();
    })();
  }

  private upgradeAttachmentUploads(): void {
    const columns = new Set((this.sqlite.query("PRAGMA table_info(attachments)").all() as Array<{ name: string }>)
      .map(column => column.name));
    // Passive checkpoint initialization must never migrate historical rows.
    if (this.recoveryDependency && ["upload_request_id", "upload_fingerprint", "upload_state"].some(key => !columns.has(key))) {
      throw new Error("Recovery dependency requires prepared attachment upload schema");
    }
    this.sqlite.transaction(() => {
      if (!columns.has("upload_request_id")) this.sqlite.exec("ALTER TABLE attachments ADD COLUMN upload_request_id TEXT");
      if (!columns.has("upload_fingerprint")) this.sqlite.exec("ALTER TABLE attachments ADD COLUMN upload_fingerprint TEXT");
      if (!columns.has("upload_state")) this.sqlite.exec("ALTER TABLE attachments ADD COLUMN upload_state TEXT CHECK (upload_state IN ('reserved','writing','stored'))");
      this.sqlite.exec(ATTACHMENT_UPLOAD_REQUEST_INDEX);
      this.sqlite.query("INSERT OR REPLACE INTO workbench_meta(key, value) VALUES ('attachment_upload_schema_version', '1')").run();
    })();
  }

  private upgradeApprovalPersistence(): void {
    const row = this.sqlite.query("SELECT sql FROM sqlite_master WHERE type='table' AND name='approval_requests'")
      .get() as { sql: string } | null;
    if (!row) return;
    const columns = new Set((this.sqlite.query("PRAGMA table_info(approval_requests)").all() as Array<{ name: string }>)
      .map(column => column.name));
    if (columns.has("operation_sequence") && columns.has("predecessor_approval_id") && columns.has("phase")) {
      this.sqlite.exec(`CREATE INDEX IF NOT EXISTS idx_approval_requests_operation_sequence
        ON approval_requests(operation_id, operation_sequence)`);
      this.sqlite.query("INSERT OR REPLACE INTO workbench_meta(key, value) VALUES ('approval_schema_version', '4')").run();
      return;
    }
    this.sqlite.exec(`
      DROP TRIGGER IF EXISTS trg_approval_events_immutable_update;
      DROP INDEX IF EXISTS idx_approval_requests_conversation;
      DROP INDEX IF EXISTS idx_approval_requests_mission_status;
      DROP INDEX IF EXISTS idx_approval_requests_operation_sequence;
      DROP INDEX IF EXISTS idx_approval_events_conversation;
      ALTER TABLE approval_events RENAME TO approval_events_permissions_upgrade;
      ALTER TABLE approval_requests RENAME TO approval_requests_permissions_upgrade;
      CREATE TABLE approval_requests (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
        step_id TEXT NOT NULL REFERENCES mission_steps(id) ON DELETE CASCADE,
        attempt_id TEXT NOT NULL REFERENCES mission_attempts(id) ON DELETE CASCADE,
        operation_id TEXT NOT NULL REFERENCES mission_operations(id) ON DELETE CASCADE,
        operation_sequence INTEGER NOT NULL CHECK (operation_sequence > 0),
        predecessor_approval_id TEXT REFERENCES approval_requests(id) ON DELETE CASCADE,
        request_identity_key TEXT NOT NULL UNIQUE,
        server_request_id_json TEXT NOT NULL,
        method TEXT NOT NULL CHECK (method IN ('item/commandExecution/requestApproval','item/fileChange/requestApproval','item/permissions/requestApproval','mcpServer/elicitation/request')),
        kind TEXT NOT NULL CHECK (kind IN ('COMMAND','FILE_CHANGE','PERMISSIONS','MCP_TOOL_CALL','MCP_ELICITATION')),
        phase TEXT NOT NULL CHECK (phase IN ('TOOL_EXECUTION','MCP_TOOL_PERMISSION','MCP_SERVER_FORM')),
        status TEXT NOT NULL CHECK (status IN ('REQUESTED','DECIDED','RESOLVED')),
        decision TEXT NOT NULL CHECK (decision IN ('PENDING','APPROVED','DECLINED','CANCELLED','TIMED_OUT')),
        response_state TEXT NOT NULL CHECK (response_state IN ('NONE','PENDING','SENT','UNKNOWN','ABANDONED')),
        app_server_thread_id TEXT NOT NULL,
        app_server_turn_id TEXT NOT NULL,
        app_server_item_id TEXT NOT NULL,
        request_json TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        operation_input_hash TEXT NOT NULL,
        scope_json TEXT NOT NULL,
        policy_json TEXT NOT NULL,
        response_json TEXT,
        response_hash TEXT,
        decision_reason TEXT,
        requested_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        decided_at TEXT,
        response_sent_at TEXT,
        resolved_at TEXT,
        updated_at TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        CHECK ((decision = 'PENDING' AND decided_at IS NULL AND response_json IS NULL AND response_hash IS NULL
          AND response_state = 'NONE') OR (decision <> 'PENDING' AND decided_at IS NOT NULL
          AND response_json IS NOT NULL AND response_hash IS NOT NULL AND response_state <> 'NONE')),
        CHECK ((status = 'REQUESTED' AND decision = 'PENDING') OR status IN ('DECIDED','RESOLVED')),
        CHECK ((response_state = 'SENT' AND response_sent_at IS NOT NULL)
          OR (response_state <> 'SENT' AND response_sent_at IS NULL)),
        CHECK ((status = 'RESOLVED' AND resolved_at IS NOT NULL)
          OR (status <> 'RESOLVED' AND resolved_at IS NULL)),
        CHECK ((operation_sequence = 1 AND predecessor_approval_id IS NULL
            AND phase IN ('TOOL_EXECUTION','MCP_TOOL_PERMISSION'))
          OR (operation_sequence = 2 AND predecessor_approval_id IS NOT NULL AND phase = 'MCP_SERVER_FORM')),
        CHECK ((kind IN ('COMMAND','FILE_CHANGE','PERMISSIONS') AND phase = 'TOOL_EXECUTION')
          OR (kind = 'MCP_TOOL_CALL' AND phase = 'MCP_TOOL_PERMISSION')
          OR (kind = 'MCP_ELICITATION' AND phase IN ('TOOL_EXECUTION','MCP_SERVER_FORM'))),
        UNIQUE(operation_id, operation_sequence),
        UNIQUE(operation_id, phase)
      );
      INSERT INTO approval_requests(
        id,conversation_id,mission_id,step_id,attempt_id,operation_id,operation_sequence,predecessor_approval_id,
        request_identity_key,server_request_id_json,method,kind,phase,status,decision,response_state,
        app_server_thread_id,app_server_turn_id,app_server_item_id,request_json,request_hash,operation_input_hash,
        scope_json,policy_json,response_json,response_hash,decision_reason,requested_at,expires_at,decided_at,
        response_sent_at,resolved_at,updated_at,version
      ) SELECT id,conversation_id,mission_id,step_id,attempt_id,operation_id,1,NULL,
        request_identity_key,server_request_id_json,method,kind,'TOOL_EXECUTION',status,decision,response_state,
        app_server_thread_id,app_server_turn_id,app_server_item_id,request_json,request_hash,operation_input_hash,
        scope_json,policy_json,response_json,response_hash,decision_reason,requested_at,expires_at,decided_at,
        response_sent_at,resolved_at,updated_at,version
      FROM approval_requests_permissions_upgrade;
      CREATE TABLE approval_events (
        id TEXT PRIMARY KEY,
        approval_id TEXT NOT NULL REFERENCES approval_requests(id) ON DELETE CASCADE,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        sequence INTEGER NOT NULL CHECK (sequence > 0),
        event_type TEXT NOT NULL CHECK (event_type IN (
          'REQUESTED','DECISION_RECORDED','RESPONSE_SENT','RESPONSE_UNKNOWN','RESPONSE_ABANDONED','RESOLVED','TIMED_OUT')),
        snapshot_json TEXT NOT NULL,
        snapshot_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(approval_id, sequence)
      );
      INSERT INTO approval_events SELECT * FROM approval_events_permissions_upgrade;
      DROP TABLE approval_events_permissions_upgrade;
      DROP TABLE approval_requests_permissions_upgrade;
      CREATE TRIGGER trg_approval_events_immutable_update BEFORE UPDATE ON approval_events
      BEGIN SELECT RAISE(ABORT, 'approval event is immutable'); END;
      CREATE INDEX idx_approval_requests_conversation ON approval_requests(conversation_id, requested_at);
      CREATE INDEX idx_approval_requests_mission_status ON approval_requests(mission_id, status, requested_at);
      CREATE INDEX idx_approval_requests_operation_sequence ON approval_requests(operation_id, operation_sequence);
      CREATE INDEX idx_approval_events_conversation ON approval_events(conversation_id, created_at);
    `);
    this.sqlite.query("INSERT OR REPLACE INTO workbench_meta(key, value) VALUES ('approval_schema_version', '4')").run();
  }

  private upgradeApprovalTerminalSettlement(): void {
    const requestTable = this.sqlite.query("SELECT sql FROM sqlite_master WHERE type='table' AND name='approval_requests'")
      .get() as { sql: string } | null;
    const eventTable = this.sqlite.query("SELECT sql FROM sqlite_master WHERE type='table' AND name='approval_events'")
      .get() as { sql: string } | null;
    if (!requestTable || !eventTable) return;
    if (requestTable.sql.includes("'ABANDONED'") && requestTable.sql.includes("'APPLICATION_LAUNCH'")
      && requestTable.sql.includes("'item/tool/call'") && eventTable.sql.includes("'RESPONSE_ABANDONED'")) {
      this.sqlite.query("INSERT OR REPLACE INTO workbench_meta(key, value) VALUES ('approval_schema_version', '6')").run();
      return;
    }
    this.sqlite.exec(`
      DROP TRIGGER IF EXISTS trg_approval_events_immutable_update;
      DROP INDEX IF EXISTS idx_approval_requests_conversation;
      DROP INDEX IF EXISTS idx_approval_requests_mission_status;
      DROP INDEX IF EXISTS idx_approval_requests_operation_sequence;
      DROP INDEX IF EXISTS idx_approval_events_conversation;
      ALTER TABLE approval_events RENAME TO approval_events_terminal_upgrade;
      ALTER TABLE approval_requests RENAME TO approval_requests_terminal_upgrade;
      CREATE TABLE approval_requests (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
        step_id TEXT NOT NULL REFERENCES mission_steps(id) ON DELETE CASCADE,
        attempt_id TEXT NOT NULL REFERENCES mission_attempts(id) ON DELETE CASCADE,
        operation_id TEXT NOT NULL REFERENCES mission_operations(id) ON DELETE CASCADE,
        operation_sequence INTEGER NOT NULL CHECK (operation_sequence > 0),
        predecessor_approval_id TEXT REFERENCES approval_requests(id) ON DELETE CASCADE,
        request_identity_key TEXT NOT NULL UNIQUE,
        server_request_id_json TEXT NOT NULL,
        method TEXT NOT NULL CHECK (method IN ('item/commandExecution/requestApproval','item/fileChange/requestApproval','item/permissions/requestApproval','mcpServer/elicitation/request','item/tool/call')),
        kind TEXT NOT NULL CHECK (kind IN ('COMMAND','FILE_CHANGE','PERMISSIONS','MCP_TOOL_CALL','MCP_ELICITATION','APPLICATION_LAUNCH')),
        phase TEXT NOT NULL CHECK (phase IN ('TOOL_EXECUTION','MCP_TOOL_PERMISSION','MCP_SERVER_FORM')),
        status TEXT NOT NULL CHECK (status IN ('REQUESTED','DECIDED','RESOLVED')),
        decision TEXT NOT NULL CHECK (decision IN ('PENDING','APPROVED','DECLINED','CANCELLED','TIMED_OUT')),
        response_state TEXT NOT NULL CHECK (response_state IN ('NONE','PENDING','SENT','UNKNOWN','ABANDONED')),
        app_server_thread_id TEXT NOT NULL,
        app_server_turn_id TEXT NOT NULL,
        app_server_item_id TEXT NOT NULL,
        request_json TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        operation_input_hash TEXT NOT NULL,
        scope_json TEXT NOT NULL,
        policy_json TEXT NOT NULL,
        response_json TEXT,
        response_hash TEXT,
        decision_reason TEXT,
        requested_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        decided_at TEXT,
        response_sent_at TEXT,
        resolved_at TEXT,
        updated_at TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        CHECK ((decision = 'PENDING' AND decided_at IS NULL AND response_json IS NULL AND response_hash IS NULL
          AND response_state = 'NONE') OR (decision <> 'PENDING' AND decided_at IS NOT NULL
          AND response_json IS NOT NULL AND response_hash IS NOT NULL AND response_state <> 'NONE')),
        CHECK ((status = 'REQUESTED' AND decision = 'PENDING') OR status IN ('DECIDED','RESOLVED')),
        CHECK ((response_state = 'SENT' AND response_sent_at IS NOT NULL)
          OR (response_state <> 'SENT' AND response_sent_at IS NULL)),
        CHECK ((status = 'RESOLVED' AND resolved_at IS NOT NULL)
          OR (status <> 'RESOLVED' AND resolved_at IS NULL)),
        CHECK ((operation_sequence = 1 AND predecessor_approval_id IS NULL
            AND phase IN ('TOOL_EXECUTION','MCP_TOOL_PERMISSION'))
          OR (operation_sequence = 2 AND predecessor_approval_id IS NOT NULL AND phase = 'MCP_SERVER_FORM')),
        CHECK ((kind IN ('COMMAND','FILE_CHANGE','PERMISSIONS','APPLICATION_LAUNCH') AND phase = 'TOOL_EXECUTION')
          OR (kind = 'MCP_TOOL_CALL' AND phase = 'MCP_TOOL_PERMISSION')
          OR (kind = 'MCP_ELICITATION' AND phase IN ('TOOL_EXECUTION','MCP_SERVER_FORM'))),
        UNIQUE(operation_id, operation_sequence),
        UNIQUE(operation_id, phase)
      );
      INSERT INTO approval_requests SELECT * FROM approval_requests_terminal_upgrade;
      CREATE TABLE approval_events (
        id TEXT PRIMARY KEY,
        approval_id TEXT NOT NULL REFERENCES approval_requests(id) ON DELETE CASCADE,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        sequence INTEGER NOT NULL CHECK (sequence > 0),
        event_type TEXT NOT NULL CHECK (event_type IN (
          'REQUESTED','DECISION_RECORDED','RESPONSE_SENT','RESPONSE_UNKNOWN','RESPONSE_ABANDONED','RESOLVED','TIMED_OUT')),
        snapshot_json TEXT NOT NULL,
        snapshot_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(approval_id, sequence)
      );
      INSERT INTO approval_events SELECT * FROM approval_events_terminal_upgrade;
      DROP TABLE approval_events_terminal_upgrade;
      DROP TABLE approval_requests_terminal_upgrade;
      CREATE TRIGGER trg_approval_events_immutable_update BEFORE UPDATE ON approval_events
      BEGIN SELECT RAISE(ABORT, 'approval event is immutable'); END;
      CREATE INDEX idx_approval_requests_conversation ON approval_requests(conversation_id, requested_at);
      CREATE INDEX idx_approval_requests_mission_status ON approval_requests(mission_id, status, requested_at);
      CREATE INDEX idx_approval_requests_operation_sequence ON approval_requests(operation_id, operation_sequence);
      CREATE INDEX idx_approval_events_conversation ON approval_events(conversation_id, created_at);
    `);
    this.sqlite.query("INSERT OR REPLACE INTO workbench_meta(key, value) VALUES ('approval_schema_version', '6')").run();
  }

  getMeta(key: string): string | null {
    const row = this.sqlite.query("SELECT value FROM workbench_meta WHERE key = ?").get(key) as { value: string } | null;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.sqlite.query("INSERT INTO workbench_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(key, value);
  }

  recoverInterruptedConversations(): number {
    const interrupted = this.sqlite.query(
      "SELECT id FROM conversations WHERE status IN ('running','stopping')",
    ).all() as Array<{ id: string }>;
    const timestamp = now();
    const transaction = this.sqlite.transaction(() => {
      for (const row of interrupted) {
        this.sqlite.query("UPDATE conversations SET status = 'error', updated_at = ? WHERE id = ?")
          .run(timestamp, row.id);
        this.appendMessage(row.id, "ERROR", "A previous Workbench process ended before this turn completed.", {
          role: "system",
          metadata: { code: "workbench_interrupted" },
          createdAt: timestamp,
        });
      }
    });
    transaction();
    return interrupted.length;
  }

  recoverInterruptedArtifacts(): number {
    const statement = this.sqlite.query(INTERRUPTED_ARTIFACT_RECOVERY_SQL);
    try {
      return statement.run(now()).changes;
    } finally {
      statement.finalize();
    }
  }

  createConversation(input: {
    id?: string;
    title?: string;
    cwd: string;
    model: string;
    effort: string;
    status?: ConversationStatus;
    imported?: boolean;
    createdAt?: string;
    updatedAt?: string;
  }): ConversationRecord {
    const id = input.id ?? randomUUID();
    const createdAt = input.createdAt ?? now();
    const updatedAt = input.updatedAt ?? createdAt;
    this.sqlite.query(`
      INSERT INTO conversations(id, title, cwd, model, effort, status, created_at, updated_at, archived, imported)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    `).run(
      id,
      input.title?.trim() || "New conversation",
      input.cwd,
      input.model,
      input.effort,
      input.status ?? "idle",
      createdAt,
      updatedAt,
      input.imported ? 1 : 0,
    );
    return this.getConversation(id)!;
  }

  getConversation(id: string): ConversationRecord | null {
    const row = this.sqlite.query(`
      SELECT c.*, sl.resumable, sl.codex_thread_id
      FROM conversations c LEFT JOIN session_links sl ON sl.conversation_id = c.id
      WHERE c.id = ?
    `).get(id) as ConversationRow | null;
    return row ? conversationFromRow(row) : null;
  }

  listConversations(options: { search?: string; archived?: boolean; limit?: number } = {}): ConversationRecord[] {
    const archived = options.archived ? 1 : 0;
    const limit = Math.max(1, Math.min(options.limit ?? 200, 500));
    const search = options.search?.trim();
    const rows = search
      ? this.sqlite.query(`
          SELECT c.*, sl.resumable, sl.codex_thread_id
          FROM conversations c LEFT JOIN session_links sl ON sl.conversation_id = c.id
          WHERE c.archived = ? AND (c.title LIKE ? ESCAPE '\\' OR COALESCE(c.last_response, '') LIKE ? ESCAPE '\\')
          ORDER BY c.updated_at DESC LIMIT ?
        `).all(archived, `%${search.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`, `%${search.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`, limit)
      : this.sqlite.query(`
          SELECT c.*, sl.resumable, sl.codex_thread_id
          FROM conversations c LEFT JOIN session_links sl ON sl.conversation_id = c.id
          WHERE c.archived = ? ORDER BY c.updated_at DESC LIMIT ?
        `).all(archived, limit);
    return (rows as ConversationRow[]).map(conversationFromRow);
  }

  updateConversation(id: string, fields: {
    title?: string;
    cwd?: string;
    model?: string;
    effort?: string;
    status?: ConversationStatus;
    archived?: boolean;
    lastTurnAt?: string | null;
    lastResponse?: string | null;
  }): ConversationRecord | null {
    const entries: Array<[string, string | number | null]> = [];
    if (fields.title !== undefined) entries.push(["title", fields.title]);
    if (fields.cwd !== undefined) entries.push(["cwd", fields.cwd]);
    if (fields.model !== undefined) entries.push(["model", fields.model]);
    if (fields.effort !== undefined) entries.push(["effort", fields.effort]);
    if (fields.status !== undefined) entries.push(["status", fields.status]);
    if (fields.archived !== undefined) entries.push(["archived", fields.archived ? 1 : 0]);
    if (fields.lastTurnAt !== undefined) entries.push(["last_turn_at", fields.lastTurnAt]);
    if (fields.lastResponse !== undefined) entries.push(["last_response", fields.lastResponse]);
    if (entries.length === 0) return this.getConversation(id);
    entries.push(["updated_at", now()]);
    this.sqlite.query(`UPDATE conversations SET ${entries.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ?`)
      .run(...entries.map(([, value]) => value), id);
    return this.getConversation(id);
  }

  deleteConversation(id: string): boolean {
    return this.sqlite.query("DELETE FROM conversations WHERE id = ?").run(id).changes > 0;
  }

  appendMessage(
    conversationId: string,
    eventType: WorkbenchEventType,
    content: string,
    options: {
      role?: string | null;
      itemId?: string | null;
      metadata?: Record<string, unknown>;
      createdAt?: string;
      id?: string;
    } = {},
  ): MessageRecord {
    const id = options.id ?? randomUUID();
    const createdAt = options.createdAt ?? now();
    const row = this.sqlite.query("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM messages WHERE conversation_id = ?")
      .get(conversationId) as { seq: number };
    this.sqlite.query(`
      INSERT INTO messages(id, conversation_id, seq, event_type, role, content, item_id, created_at, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      conversationId,
      row.seq,
      eventType,
      options.role ?? null,
      content,
      options.itemId ?? null,
      createdAt,
      JSON.stringify(options.metadata ?? {}),
    );
    if (eventType === "ASSISTANT") {
      this.sqlite.query("UPDATE conversations SET last_response = ?, updated_at = ? WHERE id = ?")
        .run(content, createdAt, conversationId);
    } else {
      this.sqlite.query("UPDATE conversations SET updated_at = ? WHERE id = ?").run(createdAt, conversationId);
    }
    return this.getMessage(id)!;
  }

  appendMessageWithAttachments(
    conversationId: string,
    content: string,
    attachmentIds: string[],
    metadata: Record<string, unknown>,
  ): MessageRecord {
    const append = this.sqlite.transaction(() => {
      const message = this.appendMessage(conversationId, "USER", content, { role: "user", metadata });
      const updatedAt = now();
      for (const attachmentId of attachmentIds) {
        const changed = this.sqlite.query(`UPDATE attachments SET message_id=?,updated_at=?
          WHERE id=? AND conversation_id=? AND message_id IS NULL AND status='ready'`)
          .run(message.id, updatedAt, attachmentId, conversationId).changes;
        if (changed !== 1) throw new Error("Attachment binding was rejected by durable state");
      }
      return message;
    });
    return append();
  }

  getMessage(id: string): MessageRecord | null {
    const row = this.sqlite.query("SELECT * FROM messages WHERE id = ?").get(id) as MessageRow | null;
    return row ? messageFromRow(row) : null;
  }

  listMessages(conversationId: string, afterSeq = 0, limit = 2_000): MessageRecord[] {
    const rows = this.sqlite.query(`
      SELECT * FROM messages WHERE conversation_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?
    `).all(conversationId, Math.max(0, afterSeq), Math.max(1, Math.min(limit, 10_000))) as MessageRow[];
    return rows.map(messageFromRow);
  }

  upsertSessionLink(input: {
    conversationId: string;
    codexThreadId: string;
    rolloutPath?: string | null;
    resumable: boolean;
    imported: boolean;
    cliVersion?: string | null;
    source?: string | null;
    verifiedAt?: string | null;
  }): SessionLinkRecord {
    const timestamp = now();
    this.sqlite.query(`
      INSERT INTO session_links(
        conversation_id, codex_thread_id, rollout_path, resumable, imported, cli_version, source,
        verified_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET
        codex_thread_id = excluded.codex_thread_id,
        rollout_path = COALESCE(excluded.rollout_path, session_links.rollout_path),
        resumable = excluded.resumable,
        imported = excluded.imported,
        cli_version = COALESCE(excluded.cli_version, session_links.cli_version),
        source = COALESCE(excluded.source, session_links.source),
        verified_at = COALESCE(excluded.verified_at, session_links.verified_at),
        updated_at = excluded.updated_at
    `).run(
      input.conversationId,
      input.codexThreadId,
      input.rolloutPath ?? null,
      input.resumable ? 1 : 0,
      input.imported ? 1 : 0,
      input.cliVersion ?? null,
      input.source ?? null,
      input.verifiedAt ?? null,
      timestamp,
      timestamp,
    );
    return this.getSessionLink(input.conversationId)!;
  }

  getSessionLink(conversationId: string): SessionLinkRecord | null {
    const row = this.sqlite.query("SELECT * FROM session_links WHERE conversation_id = ?")
      .get(conversationId) as SessionLinkRow | null;
    return row ? {
      conversationId: row.conversation_id,
      codexThreadId: row.codex_thread_id,
      rolloutPath: row.rollout_path,
      resumable: row.resumable === 1,
      imported: row.imported === 1,
      cliVersion: row.cli_version,
      source: row.source,
      verifiedAt: row.verified_at,
    } : null;
  }

  getConversationIdForThread(threadId: string): string | null {
    const row = this.sqlite.query("SELECT conversation_id FROM session_links WHERE codex_thread_id = ?")
      .get(threadId) as { conversation_id: string } | null;
    return row?.conversation_id ?? null;
  }

  createArtifact(input: {
    id: string;
    conversationId: string;
    turnId: string;
    type: "pptx" | "markdown" | "docx" | "pdf";
    filename: string;
    absolutePath: string;
    mimeType: string;
    managedStorageId?: string;
    generator?: string | null;
    generatorVersion?: string | null;
    parser?: string | null;
    parserVersion?: string | null;
    sourceAttachmentIds?: string[];
    verificationStatus?: ArtifactRecord["verificationStatus"];
    downloadDisposition?: ArtifactRecord["downloadDisposition"];
    lineage?: ArtifactRecord["lineage"];
    createdAt?: string;
  }): ArtifactRecord {
    const createdAt = input.createdAt ?? now();
    const managedStorageId = input.managedStorageId ?? `artifact/${input.conversationId}/${input.id}`;
    const parser = input.parser ?? (input.type === "markdown" ? "architecture-markdown"
      : input.type === "pptx" ? "presentation-markdown" : "structured-document-markdown");
    const parserVersion = input.parserVersion ?? "1";
    const lineage = input.lineage ?? { conversationId: input.conversationId, turnId: input.turnId };
    this.sqlite.query(`
      INSERT INTO artifacts(
        id, conversation_id, turn_id, type, filename, absolute_path, mime_type,
        status, managed_storage_id, generator, generator_version, parser, parser_version, preview_json,
        source_attachment_ids_json, verification_status, download_disposition, lineage_json,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'generating', ?, ?, ?, ?, ?, 'null', ?, ?, ?, ?, ?, ?)
    `).run(input.id, input.conversationId, input.turnId, input.type, input.filename,
      input.absolutePath, input.mimeType, managedStorageId, input.generator ?? null, input.generatorVersion ?? null,
      parser, parserVersion, JSON.stringify(input.sourceAttachmentIds ?? []), input.verificationStatus ?? "pending",
      input.downloadDisposition ?? "attachment", JSON.stringify(lineage), createdAt, createdAt);
    return this.getArtifact(input.id)!;
  }

  updateArtifact(id: string, fields: {
    filename?: string;
    absolutePath?: string;
    sizeBytes?: number | null;
    sha256?: string | null;
    status?: ArtifactRecord["status"];
    backend?: string | null;
    slideCount?: number | null;
    managedStorageId?: string;
    generator?: string | null;
    generatorVersion?: string | null;
    parser?: string | null;
    parserVersion?: string | null;
    preview?: ArtifactRecord["preview"];
    sourceAttachmentIds?: string[];
    verificationStatus?: ArtifactRecord["verificationStatus"];
    downloadDisposition?: ArtifactRecord["downloadDisposition"];
    lineage?: ArtifactRecord["lineage"];
    error?: string | null;
  }, expectedStatuses?: readonly ArtifactRecord["status"][]): ArtifactRecord | null {
    const entries: Array<[string, string | number | null]> = [];
    if (fields.filename !== undefined) entries.push(["filename", fields.filename]);
    if (fields.absolutePath !== undefined) entries.push(["absolute_path", fields.absolutePath]);
    if (fields.sizeBytes !== undefined) entries.push(["size_bytes", fields.sizeBytes]);
    if (fields.sha256 !== undefined) entries.push(["sha256", fields.sha256]);
    if (fields.status !== undefined) entries.push(["status", fields.status]);
    if (fields.backend !== undefined) entries.push(["backend", fields.backend]);
    if (fields.slideCount !== undefined) entries.push(["slide_count", fields.slideCount]);
    if (fields.managedStorageId !== undefined) entries.push(["managed_storage_id", fields.managedStorageId]);
    if (fields.generator !== undefined) entries.push(["generator", fields.generator]);
    if (fields.generatorVersion !== undefined) entries.push(["generator_version", fields.generatorVersion]);
    if (fields.parser !== undefined) entries.push(["parser", fields.parser]);
    if (fields.parserVersion !== undefined) entries.push(["parser_version", fields.parserVersion]);
    if (fields.preview !== undefined) entries.push(["preview_json", JSON.stringify(fields.preview)]);
    if (fields.sourceAttachmentIds !== undefined) entries.push(["source_attachment_ids_json", JSON.stringify(fields.sourceAttachmentIds)]);
    if (fields.verificationStatus !== undefined) entries.push(["verification_status", fields.verificationStatus]);
    if (fields.downloadDisposition !== undefined) entries.push(["download_disposition", fields.downloadDisposition]);
    if (fields.lineage !== undefined) entries.push(["lineage_json", JSON.stringify(fields.lineage)]);
    if (fields.error !== undefined) entries.push(["error", fields.error]);
    if (!entries.length) return this.getArtifact(id);
    entries.push(["updated_at", now()]);
    const statusGuard = expectedStatuses?.length
      ? ` AND status IN (${expectedStatuses.map(() => "?").join(",")})`
      : "";
    const result = this.sqlite.query(
      `UPDATE artifacts SET ${entries.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ?${statusGuard}`,
    ).run(...entries.map(([, value]) => value), id, ...(expectedStatuses ?? []));
    if (expectedStatuses?.length && result.changes === 0) return null;
    return this.getArtifact(id);
  }

  claimExactSourceArtifact(input: {
    artifactId: string;
    exactSourceKey: string;
    lineage: ArtifactRecord["lineage"];
  }): { disposition: "CLAIMED" | "REUSED_READY" | "CONFLICT_ACTIVE"; record: ArtifactRecord } {
    if (!/^[a-f0-9]{64}$/.test(input.exactSourceKey)) {
      throw new Error("Exact-source Artifact idempotency key is invalid");
    }
    const claim = this.sqlite.transaction(() => {
      const current = this.getArtifact(input.artifactId);
      if (!current || current.status !== "verifying") {
        throw new Error("Exact-source Artifact claim lost its verifying registry owner");
      }
      const existingRow = this.sqlite.query(`SELECT * FROM artifacts
        WHERE exact_source_key = ? AND id <> ? AND status IN ('verifying','ready')
        ORDER BY CASE status WHEN 'ready' THEN 0 ELSE 1 END, created_at ASC LIMIT 1`)
        .get(input.exactSourceKey, input.artifactId) as ArtifactRow | null;
      if (existingRow) {
        return { disposition: existingRow.status === "ready" ? "REUSED_READY" as const : "CONFLICT_ACTIVE" as const,
          record: artifactFromRow(existingRow) };
      }
      const result = this.sqlite.query(`UPDATE artifacts
        SET exact_source_key = ?, lineage_json = ?, updated_at = ?
        WHERE id = ? AND status = 'verifying' AND (exact_source_key IS NULL OR exact_source_key = ?)`)
        .run(input.exactSourceKey, JSON.stringify(input.lineage), now(), input.artifactId, input.exactSourceKey);
      if (result.changes !== 1) throw new Error("Exact-source Artifact claim changed concurrently");
      return { disposition: "CLAIMED" as const, record: this.getArtifact(input.artifactId)! };
    });
    try {
      return claim();
    } catch (error) {
      if (!(error instanceof Error) || !/UNIQUE constraint failed: artifacts\.exact_source_key/i.test(error.message)) {
        throw error;
      }
      const existingRow = this.sqlite.query(`SELECT * FROM artifacts
        WHERE exact_source_key = ? AND id <> ? AND status IN ('verifying','ready')
        ORDER BY CASE status WHEN 'ready' THEN 0 ELSE 1 END, created_at ASC LIMIT 1`)
        .get(input.exactSourceKey, input.artifactId) as ArtifactRow | null;
      if (!existingRow) throw error;
      return { disposition: existingRow.status === "ready" ? "REUSED_READY" : "CONFLICT_ACTIVE",
        record: artifactFromRow(existingRow) };
    }
  }

  claimStructuredDocumentArtifact(input: {
    artifactId: string;
    identityKey: string;
    lineageRootArtifactId: string;
    lineage: ArtifactRecord["lineage"];
  }): { disposition: "CLAIMED" | "REUSED_READY" | "CONFLICT_ACTIVE"; record: ArtifactRecord } {
    if (!/^[a-f0-9]{64}$/.test(input.identityKey) || !input.lineageRootArtifactId) {
      throw new Error("Structured-document Artifact identity is invalid");
    }
    return this.sqlite.transaction(() => {
      const current = this.getArtifact(input.artifactId);
      if (!current || current.status !== "verifying" || (current.type !== "docx" && current.type !== "pdf")) {
        throw new Error("Structured-document Artifact claim lost its verifying registry owner");
      }
      const sameIdentity = this.sqlite.query(`SELECT * FROM artifacts
        WHERE exact_source_key = ? AND id <> ? AND status IN ('verifying','ready')
        ORDER BY CASE status WHEN 'ready' THEN 0 ELSE 1 END, created_at ASC LIMIT 1`)
        .get(input.identityKey, input.artifactId) as ArtifactRow | null;
      if (sameIdentity) {
        return { disposition: sameIdentity.status === "ready" ? "REUSED_READY" as const : "CONFLICT_ACTIVE" as const,
          record: artifactFromRow(sameIdentity) };
      }
      const activeLineage = this.sqlite.query(`SELECT * FROM artifacts
        WHERE id <> ? AND conversation_id = ? AND type = ? AND status = 'verifying'
          AND json_extract(lineage_json, '$.lineageRootArtifactId') = ?
        ORDER BY created_at ASC LIMIT 1`)
        .get(input.artifactId, current.conversationId, current.type, input.lineageRootArtifactId) as ArtifactRow | null;
      if (activeLineage) return { disposition: "CONFLICT_ACTIVE" as const, record: artifactFromRow(activeLineage) };
      try {
        const result = this.sqlite.query(`UPDATE artifacts
          SET exact_source_key = ?, lineage_json = ?, updated_at = ?
          WHERE id = ? AND status = 'verifying' AND exact_source_key IS NULL`)
          .run(input.identityKey, JSON.stringify(input.lineage), now(), input.artifactId);
        if (result.changes !== 1) throw new Error("Structured-document Artifact claim changed concurrently");
      } catch (error) {
        if (!(error instanceof Error) || !/UNIQUE constraint failed: artifacts\.exact_source_key/i.test(error.message)) {
          throw error;
        }
        const winner = this.sqlite.query(`SELECT * FROM artifacts
          WHERE exact_source_key = ? AND id <> ? AND status IN ('verifying','ready')
          ORDER BY CASE status WHEN 'ready' THEN 0 ELSE 1 END, created_at ASC LIMIT 1`)
          .get(input.identityKey, input.artifactId) as ArtifactRow | null;
        if (!winner) throw error;
        return { disposition: winner.status === "ready" ? "REUSED_READY" as const : "CONFLICT_ACTIVE" as const,
          record: artifactFromRow(winner) };
      }
      return { disposition: "CLAIMED" as const, record: this.getArtifact(input.artifactId)! };
    })();
  }

  commitStructuredDocumentArtifact(input: {
    artifactId: string;
    lineageRootArtifactId: string;
    filename: string;
    absolutePath: string;
    sizeBytes: number;
    sha256: string;
    backend: string;
    generator: string;
    generatorVersion: string;
    parser: string;
    parserVersion: string;
    preview: NonNullable<ArtifactRecord["preview"]>;
  }): { record: ArtifactRecord; superseded: ArtifactRecord[] } {
    return this.sqlite.transaction(() => {
      const current = this.getArtifact(input.artifactId);
      if (!current || current.status !== "verifying" || (current.type !== "docx" && current.type !== "pdf")) {
        throw new Error("Structured-document Artifact commit lost its verifying registry owner");
      }
      const supersededRows = this.sqlite.query(`SELECT * FROM artifacts
        WHERE id <> ? AND conversation_id = ? AND type = ? AND status = 'ready'
          AND json_extract(lineage_json, '$.lineageRootArtifactId') = ?
        ORDER BY created_at ASC`)
        .all(current.id, current.conversationId, current.type, input.lineageRootArtifactId) as ArtifactRow[];
      const superseded = supersededRows.map(row => {
        const failed = this.updateArtifact(row.id, { status: "failed", verificationStatus: "failed",
          error: `Artifact ${row.id} was atomically superseded by structured-document revision ${current.id}.` }, ["ready"]);
        if (!failed) throw new Error("Structured-document prior authority changed during atomic commit");
        return failed;
      });
      const record = this.updateArtifact(current.id, {
        filename: input.filename,
        absolutePath: input.absolutePath,
        sizeBytes: input.sizeBytes,
        sha256: input.sha256,
        status: "ready",
        backend: input.backend,
        generator: input.generator,
        generatorVersion: input.generatorVersion,
        parser: input.parser,
        parserVersion: input.parserVersion,
        preview: input.preview,
        verificationStatus: "passed",
        slideCount: null,
        error: null,
      }, ["verifying"]);
      if (!record) throw new Error("Structured-document Artifact changed during atomic commit");
      return { record, superseded };
    })();
  }

  getArtifact(id: string): ArtifactRecord | null {
    const row = this.sqlite.query("SELECT * FROM artifacts WHERE id = ?").get(id) as ArtifactRow | null;
    return row ? artifactFromRow(row) : null;
  }

  getConversationArtifact(conversationId: string, id: string): ArtifactRecord | null {
    const row = this.sqlite.query("SELECT * FROM artifacts WHERE id = ? AND conversation_id = ?")
      .get(id, conversationId) as ArtifactRow | null;
    return row ? artifactFromRow(row) : null;
  }

  listArtifacts(conversationId: string): ArtifactRecord[] {
    const rows = this.sqlite.query("SELECT * FROM artifacts WHERE conversation_id = ? ORDER BY created_at ASC")
      .all(conversationId) as ArtifactRow[];
    return rows.map(artifactFromRow);
  }

  listAllArtifacts(): ArtifactRecord[] {
    const rows = this.sqlite.query("SELECT * FROM artifacts ORDER BY created_at ASC")
      .all() as ArtifactRow[];
    return rows.map(artifactFromRow);
  }

  createAttachment(input: {
    id: string;
    conversationId: string;
    messageId?: string | null;
    filename: string;
    storedPath: string;
    mimeType: string;
    sizeBytes: number;
    sha256: string;
    documentKind?: AttachmentRecord["documentKind"];
    parser?: string | null;
    parserVersion?: string | null;
    extractedText?: string | null;
    preview?: AttachmentRecord["preview"];
    status?: "ready" | "failed";
    uploadRequestId?: string | null;
    uploadFingerprint?: string | null;
    uploadState?: AttachmentRecord["uploadState"];
    error?: string | null;
    createdAt?: string;
  }): AttachmentRecord {
    const createdAt = input.createdAt ?? now();
    this.sqlite.query(`
      INSERT INTO attachments(
        id, conversation_id, message_id, filename, stored_path, mime_type, size_bytes,
        sha256, document_kind, parser, parser_version, extracted_text, preview_json,
        status, error, created_at, updated_at, upload_request_id, upload_fingerprint, upload_state
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(input.id, input.conversationId, input.messageId ?? null, input.filename, input.storedPath,
      input.mimeType, input.sizeBytes, input.sha256, input.documentKind ?? "text", input.parser ?? null,
      input.parserVersion ?? null, input.extractedText ?? null, JSON.stringify(input.preview ?? null),
      input.status ?? "ready", input.error ?? null,
      createdAt, createdAt, input.uploadRequestId ?? null, input.uploadFingerprint ?? null, input.uploadState ?? null);
    return this.getAttachment(input.id)!;
  }

  reserveAttachmentUpload(input: {
    id: string; conversationId: string; filename: string; storedPath: string;
    mimeType: string; sizeBytes: number; sha256: string; uploadRequestId: string; uploadFingerprint: string;
  }): AttachmentRecord {
    return this.sqlite.transaction(() => {
      const existing = this.getAttachmentByUploadRequest(input.uploadRequestId);
      if (existing) return existing;
      const record = this.createAttachment({ ...input, status: "failed", uploadState: "reserved",
        error: "Upload reserved; bytes are not available." });
      if (!record) throw new Error("Attachment reservation receipt missing");
      return record;
    })();
  }

  getAttachmentByUploadRequest(requestId: string): AttachmentRecord | null {
    const row = this.sqlite.query("SELECT * FROM attachments WHERE upload_request_id = ?").get(requestId) as AttachmentRow | null;
    return row ? attachmentFromRow(row) : null;
  }

  getUnsettledAttachmentUploadCount(): number {
    const row = this.sqlite.query(`SELECT COUNT(*) AS count FROM attachments
      WHERE upload_request_id IS NOT NULL
        AND (upload_state IS NULL OR upload_state <> 'stored' OR status <> 'ready')`)
      .get() as { count: number };
    return row.count;
  }

  hasAttachmentUploadRecords(conversationId: string): boolean {
    return !!this.sqlite.query(`SELECT 1 FROM attachments
      WHERE conversation_id = ? AND upload_request_id IS NOT NULL LIMIT 1`).get(conversationId);
  }

  claimAttachmentUpload(id: string, conversationId: string, requestId: string, fingerprint: string): boolean {
    return this.sqlite.transaction(() => this.sqlite.query(`UPDATE attachments
      SET upload_state='writing',error='Upload outcome is unresolved.',updated_at=?
      WHERE id=? AND conversation_id=? AND upload_request_id=? AND upload_fingerprint=?
        AND upload_state='reserved' AND status='failed' AND message_id IS NULL`)
      .run(now(), id, conversationId, requestId, fingerprint).changes === 1)();
  }

  completeAttachmentUpload(id: string, conversationId: string, requestId: string, document: {
    documentKind: AttachmentRecord["documentKind"]; mimeType: string; parser: string | null;
    parserVersion: string | null; extractedText: string | null; preview: AttachmentRecord["preview"];
  }): AttachmentRecord {
    return this.sqlite.transaction(() => {
      const changed = this.sqlite.query(`UPDATE attachments SET status='ready',upload_state='stored',error=NULL,
        mime_type=?,document_kind=?,parser=?,parser_version=?,extracted_text=?,preview_json=?,updated_at=?
        WHERE id=? AND conversation_id=? AND upload_request_id=? AND upload_state='writing' AND message_id IS NULL`)
        .run(document.mimeType, document.documentKind, document.parser, document.parserVersion,
          document.extractedText, JSON.stringify(document.preview), now(), id, conversationId, requestId).changes;
      if (changed !== 1) throw new Error("Attachment upload settlement refused");
      const record = this.getAttachment(id);
      if (!record) throw new Error("Attachment upload receipt missing");
      return record;
    })();
  }

  getAttachment(id: string): AttachmentRecord | null {
    const row = this.sqlite.query("SELECT * FROM attachments WHERE id = ?").get(id) as AttachmentRow | null;
    return row ? attachmentFromRow(row) : null;
  }

  listAttachments(conversationId: string): AttachmentRecord[] {
    const rows = this.sqlite.query("SELECT * FROM attachments WHERE conversation_id = ? ORDER BY created_at ASC")
      .all(conversationId) as AttachmentRow[];
    return rows.map(attachmentFromRow);
  }

  deleteUnsubmittedAttachment(id: string, conversationId: string): boolean {
    return this.sqlite.query(`DELETE FROM attachments
      WHERE id = ? AND conversation_id = ? AND message_id IS NULL AND upload_request_id IS NULL`).run(id, conversationId).changes === 1;
  }

  startToolCall(input: {
    conversationId: string;
    codexItemId: string;
    name: string;
    command: string;
    createdAt?: string;
  }): ToolCallRecord {
    const existing = this.getToolCall(input.conversationId, input.codexItemId);
    if (existing) return existing;
    const startedAt = input.createdAt ?? now();
    const message = this.appendMessage(input.conversationId, "TOOL_CALL", input.command, {
      role: "tool",
      itemId: input.codexItemId,
      metadata: { name: input.name, status: "in_progress" },
      createdAt: startedAt,
    });
    const id = randomUUID();
    this.sqlite.query(`
      INSERT INTO tool_calls(id, conversation_id, message_id, codex_item_id, name, command, status, started_at)
      VALUES (?, ?, ?, ?, ?, ?, 'in_progress', ?)
    `).run(id, input.conversationId, message.id, input.codexItemId, input.name, input.command, startedAt);
    return this.getToolCall(input.conversationId, input.codexItemId)!;
  }

  completeToolCall(input: {
    conversationId: string;
    codexItemId: string;
    name?: string;
    command: string;
    output: string;
    status: string;
    exitCode: number | null;
    completedAt?: string;
  }): ToolCallRecord {
    const call = this.getToolCall(input.conversationId, input.codexItemId)
      ?? this.startToolCall({
        conversationId: input.conversationId,
        codexItemId: input.codexItemId,
        name: input.name ?? "shell_command",
        command: input.command,
      });
    const completedAt = input.completedAt ?? now();
    this.sqlite.query(`
      UPDATE tool_calls SET status = ?, exit_code = ?, completed_at = ? WHERE id = ?
    `).run(input.status, input.exitCode, completedAt, call.id);
    this.sqlite.query(`
      INSERT INTO tool_outputs(id, tool_call_id, conversation_id, content, exit_code, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(tool_call_id) DO UPDATE SET
        content = excluded.content, exit_code = excluded.exit_code, created_at = excluded.created_at
    `).run(randomUUID(), call.id, input.conversationId, input.output, input.exitCode, completedAt);
    const existingOutput = this.sqlite.query(`
      SELECT id FROM messages WHERE conversation_id = ? AND event_type = 'TOOL_OUTPUT' AND item_id = ?
    `).get(input.conversationId, input.codexItemId) as { id: string } | null;
    if (!existingOutput) {
      this.appendMessage(input.conversationId, "TOOL_OUTPUT", input.output, {
        role: "tool",
        itemId: input.codexItemId,
        metadata: { status: input.status, exitCode: input.exitCode },
        createdAt: completedAt,
      });
    }
    return this.getToolCall(input.conversationId, input.codexItemId)!;
  }

  getToolCall(conversationId: string, codexItemId: string): ToolCallRecord | null {
    const row = this.sqlite.query(`
      SELECT id, conversation_id, message_id, codex_item_id, name, command, status, exit_code, started_at, completed_at
      FROM tool_calls WHERE conversation_id = ? AND codex_item_id = ?
    `).get(conversationId, codexItemId) as {
      id: string; conversation_id: string; message_id: string; codex_item_id: string; name: string;
      command: string; status: string; exit_code: number | null; started_at: string; completed_at: string | null;
    } | null;
    return row ? {
      id: row.id,
      conversationId: row.conversation_id,
      messageId: row.message_id,
      codexItemId: row.codex_item_id,
      name: row.name,
      command: row.command,
      status: row.status,
      exitCode: row.exit_code,
      startedAt: row.started_at,
      completedAt: row.completed_at,
    } : null;
  }

  upsertMaintenanceProgress(input: MaintenanceProgressInput): { created: boolean; progress: MaintenanceProgressRecord } {
    const timestamp = now();
    const terminal = input.status === "COMPLETED" || input.status === "FAILED";
    const write = this.sqlite.transaction(() => {
      const duplicate = this.sqlite.query(
        "SELECT id FROM maintenance_events WHERE run_id=? AND event_key=?",
      ).get(input.runId, input.eventKey) as { id: string } | null;
      if (duplicate) return false;
      const existing = this.sqlite.query(
        "SELECT status FROM maintenance_runs WHERE id=?",
      ).get(input.runId) as { status: MaintenanceRunStatus } | null;
      if (existing && (existing.status === "COMPLETED" || existing.status === "FAILED")) {
        throw new MaintenanceProgressTransitionError(input.runId, existing.status);
      }
      this.sqlite.query(`
        INSERT INTO maintenance_runs(
          id,title,status,phase,summary,current_action,blocker,source_commit,build_id,started_at,updated_at,completed_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET
          title=excluded.title,status=excluded.status,phase=excluded.phase,summary=excluded.summary,
          current_action=excluded.current_action,blocker=excluded.blocker,source_commit=excluded.source_commit,
          build_id=excluded.build_id,updated_at=excluded.updated_at,completed_at=excluded.completed_at
      `).run(
        input.runId,
        input.title,
        input.status,
        input.phase,
        input.summary,
        input.currentAction ?? null,
        input.blocker ?? null,
        input.sourceCommit ?? null,
        input.buildId ?? null,
        timestamp,
        timestamp,
        terminal ? timestamp : null,
      );
      const next = this.sqlite.query(
        "SELECT COALESCE(MAX(sequence),0)+1 AS sequence FROM maintenance_events WHERE run_id=?",
      ).get(input.runId) as { sequence: number };
      this.sqlite.query(`
        INSERT INTO maintenance_events(
          id,run_id,event_key,sequence,status,phase,summary,evidence_json,created_at
        ) VALUES (?,?,?,?,?,?,?,?,?)
      `).run(
        randomUUID(),
        input.runId,
        input.eventKey,
        next.sequence,
        input.status,
        input.phase,
        input.summary,
        JSON.stringify(input.evidence ?? []),
        timestamp,
      );
      return true;
    });
    const created = write();
    const progress = this.maintenanceProgress(input.runId);
    if (!progress) throw new Error(`Maintenance progress write was not durable: ${input.runId}`);
    return { created, progress };
  }

  maintenanceProgress(runId: string, eventLimit = 50): MaintenanceProgressRecord | null {
    const row = this.sqlite.query("SELECT * FROM maintenance_runs WHERE id=?").get(runId) as MaintenanceRunRow | null;
    if (!row) return null;
    const boundedLimit = Math.max(1, Math.min(200, Math.floor(eventLimit)));
    const events = this.sqlite.query(`
      SELECT * FROM (
        SELECT * FROM maintenance_events WHERE run_id=? ORDER BY sequence DESC LIMIT ?
      ) ORDER BY sequence ASC
    `).all(runId, boundedLimit) as MaintenanceEventRow[];
    return {
      runId: row.id,
      title: row.title,
      status: row.status,
      phase: row.phase,
      summary: row.summary,
      currentAction: row.current_action,
      blocker: row.blocker,
      sourceCommit: row.source_commit,
      buildId: row.build_id,
      startedAt: row.started_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at,
      events: events.map(maintenanceEventFromRow),
    };
  }

  latestMaintenanceProgress(eventLimit = 50): MaintenanceProgressRecord | null {
    const latest = this.sqlite.query(
      "SELECT id FROM maintenance_runs ORDER BY updated_at DESC, started_at DESC LIMIT 1",
    ).get() as { id: string } | null;
    return latest ? this.maintenanceProgress(latest.id, eventLimit) : null;
  }

  counts(): { conversations: number; messages: number } {
    const conversations = this.sqlite.query("SELECT COUNT(*) AS count FROM conversations").get() as { count: number };
    const messages = this.sqlite.query("SELECT COUNT(*) AS count FROM messages").get() as { count: number };
    return { conversations: conversations.count, messages: messages.count };
  }

  integrityCheck(): string {
    return (this.sqlite.query("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check;
  }

  databaseExists(): boolean {
    return this.path === ":memory:" || existsSync(this.path);
  }
}
