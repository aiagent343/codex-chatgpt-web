import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import type { WorkbenchDatabase } from "../database";
import { MissionRepository } from "./repository";
import { redactWorkbenchText } from "../logging";
import { DESKTOP_APPLICATION_TOOL, desktopApplicationArgument } from "../desktop-application";

export const APPROVAL_REQUEST_METHODS = [
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "mcpServer/elicitation/request",
  "item/tool/call",
] as const;
export type ApprovalRequestMethod = typeof APPROVAL_REQUEST_METHODS[number];
export type ApprovalDecision = "APPROVED" | "DECLINED" | "CANCELLED" | "TIMED_OUT";
export type ApprovalWireDecision = "accept" | "decline" | "cancel";
export type ApprovalStatus = "REQUESTED" | "DECIDED" | "RESOLVED";
export type ApprovalResponseState = "NONE" | "PENDING" | "SENT" | "UNKNOWN" | "ABANDONED";
export type ApprovalKind = "COMMAND" | "FILE_CHANGE" | "PERMISSIONS" | "MCP_TOOL_CALL" | "MCP_ELICITATION" | "APPLICATION_LAUNCH";
export type ApprovalPhase = "TOOL_EXECUTION" | "MCP_TOOL_PERMISSION" | "MCP_SERVER_FORM";

export interface AppServerApprovalRequest {
  id: string | number;
  method: ApprovalRequestMethod;
  params: Record<string, unknown>;
}

export interface ApprovalLineage {
  conversationId: string;
  missionId: string;
  stepId: string;
  attemptId: string;
  operationId: string;
}

export interface ApprovalPermissionProfile {
  network?: { enabled?: boolean | null } | null;
  fileSystem?: {
    read?: string[] | null;
    write?: string[] | null;
    globScanMaxDepth?: number | null;
    entries?: Array<{ access: "read" | "write" | "deny"; path: { type: "path"; path: string } }> | null;
  } | null;
}

export type ApprovalResponseResult = { decision: ApprovalWireDecision } | {
  permissions: ApprovalPermissionProfile;
  scope: "turn";
} | { action: ApprovalWireDecision; content?: Record<string, unknown> };

export interface ApprovalResponseEnvelope {
  id: string | number;
  result: ApprovalResponseResult;
}

export interface ApprovalResponseTransport {
  send(message: ApprovalResponseEnvelope): void | Promise<void>;
}

export interface TrustedReadOnlyCommandApproval {
  lineage: ApprovalLineage;
  threadId: string;
  turnId: string;
  itemId: string;
  command: string;
  requestHash: string;
  envelope: ApprovalResponseEnvelope;
}

export interface ApprovalPublicRecord {
  id: string;
  toolCallMessageId: string | null;
  conversationId: string;
  missionId: string;
  stepId: string;
  attemptId: string;
  operationId: string;
  operationSequence: number;
  predecessorApprovalId: string | null;
  kind: ApprovalKind;
  phase: ApprovalPhase;
  method: ApprovalRequestMethod;
  status: ApprovalStatus;
  decision: "PENDING" | ApprovalDecision;
  responseState: ApprovalResponseState;
  command: string | null;
  cwd: string | null;
  reason: string | null;
  grantRoot: string | null;
  requestedPermissions: ApprovalPermissionProfile | null;
  permissionSummary: string | null;
  serverName: string | null;
  elicitationMode: "form" | "openai/form" | "url" | null;
  elicitationMessage: string | null;
  requestedSchema: Record<string, unknown> | null;
  elicitationUrl: string | null;
  scope: "EXACT_REQUEST";
  risk: "COMMAND_SIDE_EFFECT" | "FILE_CHANGE" | "PERMISSION_GRANT" | "MCP_TOOL_EXECUTION" | "MCP_ELICITATION" | "APPLICATION_LAUNCH";
  sessionCaching: false;
  sandboxExpansion: false;
  requestedAt: string;
  expiresAt: string;
  decidedAt: string | null;
  responseSentAt: string | null;
  resolvedAt: string | null;
  version: number;
}

interface ApprovalRow {
  id: string;
  conversation_id: string;
  mission_id: string;
  step_id: string;
  attempt_id: string;
  operation_id: string;
  operation_sequence: number;
  predecessor_approval_id: string | null;
  request_identity_key: string;
  server_request_id_json: string;
  method: ApprovalRequestMethod;
  kind: ApprovalKind;
  phase: ApprovalPhase;
  status: ApprovalStatus;
  decision: "PENDING" | ApprovalDecision;
  response_state: ApprovalResponseState;
  app_server_thread_id: string;
  app_server_turn_id: string;
  app_server_item_id: string;
  request_json: string;
  request_hash: string;
  operation_input_hash: string;
  scope_json: string;
  policy_json: string;
  response_json: string | null;
  response_hash: string | null;
  decision_reason: string | null;
  requested_at: string;
  expires_at: string;
  decided_at: string | null;
  response_sent_at: string | null;
  resolved_at: string | null;
  updated_at: string;
  version: number;
}

export class ApprovalLifecycleError extends Error {
  constructor(message: string, readonly code: string, readonly status = 409) {
    super(message);
    this.name = "ApprovalLifecycleError";
  }
}

function parseJson<T>(value: string): T {
  try { return JSON.parse(value) as T; }
  catch { throw new ApprovalLifecycleError("Approval persistence is corrupt", "approval_persistence_corrupt", 500); }
}
function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort()
    .map(key => [key, sortJson((value as Record<string, unknown>)[key])]));
}
function canonicalJson(value: unknown): string { return JSON.stringify(sortJson(value)); }
function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function boundedString(value: unknown, label: string, maximum = 4_096): string {
  if (typeof value !== "string" || !value || value.length > maximum || value.includes("\0")) {
    throw new ApprovalLifecycleError(`${label} is invalid`, "approval_request_invalid", 400);
  }
  return value;
}
function pathKey(path: string): string {
  const normalized = resolve(path);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}
function pathIsWithin(root: string, candidate: string): boolean {
  const rel = relative(pathKey(root), pathKey(candidate));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}
function requestIdJson(id: string | number): string {
  if ((typeof id !== "string" && typeof id !== "number") || (typeof id === "string" && (!id || id.length > 256))
    || (typeof id === "number" && !Number.isSafeInteger(id))) {
    throw new ApprovalLifecycleError("Server request id is invalid", "approval_request_invalid", 400);
  }
  return JSON.stringify(id);
}
function responseDecision(decision: ApprovalDecision): ApprovalWireDecision {
  if (decision === "APPROVED") return "accept";
  if (decision === "DECLINED") return "decline";
  return "cancel";
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function rejectUnknownKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) {
    throw new ApprovalLifecycleError(`${label} contains unsupported fields`, "approval_request_invalid", 400);
  }
}

function permissionPath(value: unknown, conversationRoot: string, label: string): string {
  const path = boundedString(value, label, 32_768);
  if (!isAbsolute(path) || !pathIsWithin(conversationRoot, path)) {
    throw new ApprovalLifecycleError(`${label} escapes the conversation workspace`, "approval_scope_escape");
  }
  return path;
}

/** Validate the pinned 0.146.1 RequestPermissionProfile without widening it. */
function requestedPermissionProfile(value: unknown, conversationRoot: string): ApprovalPermissionProfile {
  const profile = record(value);
  if (!profile) throw new ApprovalLifecycleError("Permission profile is invalid", "approval_request_invalid", 400);
  rejectUnknownKeys(profile, ["network", "fileSystem"], "Permission profile");
  const normalized: ApprovalPermissionProfile = {};
  let requested = false;
  if (Object.prototype.hasOwnProperty.call(profile, "network")) {
    if (profile.network === null) normalized.network = null;
    else {
      const network = record(profile.network);
      if (!network) throw new ApprovalLifecycleError("Network permission is invalid", "approval_request_invalid", 400);
      rejectUnknownKeys(network, ["enabled"], "Network permission");
      if (network.enabled !== undefined && network.enabled !== null && typeof network.enabled !== "boolean") {
        throw new ApprovalLifecycleError("Network permission enabled is invalid", "approval_request_invalid", 400);
      }
      normalized.network = { ...(Object.prototype.hasOwnProperty.call(network, "enabled")
        ? { enabled: network.enabled as boolean | null } : {}) };
      requested ||= network.enabled === true;
    }
  }
  if (Object.prototype.hasOwnProperty.call(profile, "fileSystem")) {
    if (profile.fileSystem === null) normalized.fileSystem = null;
    else {
      const fileSystem = record(profile.fileSystem);
      if (!fileSystem) throw new ApprovalLifecycleError("File-system permission is invalid", "approval_request_invalid", 400);
      rejectUnknownKeys(fileSystem, ["read", "write", "globScanMaxDepth", "entries"], "File-system permission");
      const normalizedFileSystem: NonNullable<ApprovalPermissionProfile["fileSystem"]> = {};
      for (const key of ["read", "write"] as const) {
        const paths = fileSystem[key];
        if (paths === undefined) continue;
        if (paths === null) { normalizedFileSystem[key] = null; continue; }
        if (!Array.isArray(paths) || paths.length > 128) {
          throw new ApprovalLifecycleError(`File-system ${key} permission is invalid`, "approval_request_invalid", 400);
        }
        normalizedFileSystem[key] = paths.map((path, index) =>
          permissionPath(path, conversationRoot, `File-system ${key}[${index}]`));
        requested ||= paths.length > 0;
      }
      if (fileSystem.globScanMaxDepth !== undefined && fileSystem.globScanMaxDepth !== null) {
        if (!Number.isSafeInteger(fileSystem.globScanMaxDepth) || Number(fileSystem.globScanMaxDepth) < 1) {
          throw new ApprovalLifecycleError("globScanMaxDepth is invalid", "approval_request_invalid", 400);
        }
        normalizedFileSystem.globScanMaxDepth = Number(fileSystem.globScanMaxDepth);
      } else if (fileSystem.globScanMaxDepth === null) normalizedFileSystem.globScanMaxDepth = null;
      if (fileSystem.entries !== undefined) {
        if (fileSystem.entries === null) normalizedFileSystem.entries = null;
        else {
          if (!Array.isArray(fileSystem.entries) || fileSystem.entries.length > 128) {
            throw new ApprovalLifecycleError("File-system entries permission is invalid", "approval_request_invalid", 400);
          }
          normalizedFileSystem.entries = fileSystem.entries.map((entry, index) => {
            const entryRecord = record(entry);
            if (!entryRecord) throw new ApprovalLifecycleError("File-system entry is invalid", "approval_request_invalid", 400);
            rejectUnknownKeys(entryRecord, ["access", "path"], "File-system entry");
            if (!(["read", "write", "deny"] as const).includes(entryRecord.access as "read" | "write" | "deny")) {
              throw new ApprovalLifecycleError("File-system entry access is invalid", "approval_request_invalid", 400);
            }
            const pathRecord = record(entryRecord.path);
            if (!pathRecord || pathRecord.type !== "path") {
              throw new ApprovalLifecycleError("Only exact workspace paths are supported in this permission slice",
                "approval_scope_unsupported");
            }
            rejectUnknownKeys(pathRecord, ["type", "path"], "File-system entry path");
            requested ||= entryRecord.access !== "deny";
            return { access: entryRecord.access as "read" | "write" | "deny",
              path: { type: "path" as const,
                path: permissionPath(pathRecord.path, conversationRoot, `File-system entry[${index}]`) } };
          });
        }
      }
      normalized.fileSystem = normalizedFileSystem;
    }
  }
  if (!requested) {
    throw new ApprovalLifecycleError("Permission request does not contain a grantable permission",
      "approval_request_invalid", 400);
  }
  return sortJson(normalized) as ApprovalPermissionProfile;
}

function permissionSummary(profile: ApprovalPermissionProfile): string {
  const fileSystem = profile.fileSystem;
  const read = fileSystem && Array.isArray(fileSystem.read) ? fileSystem.read.length : 0;
  const write = fileSystem && Array.isArray(fileSystem.write) ? fileSystem.write.length : 0;
  const entries = fileSystem && Array.isArray(fileSystem.entries) ? fileSystem.entries.length : 0;
  const network = profile.network?.enabled === true ? "network:on" : "network:unchanged";
  return `${network}; read:${read}; write:${write}; entries:${entries}; scope:turn`;
}

type McpElicitationMode = "form" | "openai/form" | "url";
interface McpElicitationDetails {
  approvalKind: "MCP_TOOL_CALL" | "MCP_ELICITATION";
  phase: "MCP_TOOL_PERMISSION" | "MCP_SERVER_FORM";
  serverName: string;
  threadId: string;
  turnId: string | null;
  mode: McpElicitationMode;
  message: string;
  requestedSchema: Record<string, unknown> | null;
  url: string | null;
  elicitationId: string | null;
  toolDescription: string | null;
}

function boundedCanonicalJson(value: unknown, label: string, maximum = 65_536): string {
  let encoded: string;
  try { encoded = canonicalJson(value); }
  catch { throw new ApprovalLifecycleError(`${label} is not serializable`, "approval_request_invalid", 400); }
  if (encoded.length > maximum) {
    throw new ApprovalLifecycleError(`${label} is too large`, "approval_request_invalid", 400);
  }
  return encoded;
}

function mcpElicitationDetails(params: Record<string, unknown>): McpElicitationDetails {
  const serverName = boundedString(params.serverName, "MCP serverName", 256);
  const threadId = boundedString(params.threadId, "threadId", 256);
  const turnId = params.turnId === null || params.turnId === undefined
    ? null : boundedString(params.turnId, "turnId", 256);
  const message = boundedString(params.message, "MCP elicitation message", 8_192);
  if (!(["form", "openai/form", "url"] as const).includes(params.mode as McpElicitationMode)) {
    throw new ApprovalLifecycleError("MCP elicitation mode is invalid", "approval_request_invalid", 400);
  }
  const mode = params.mode as McpElicitationMode;
  if (mode === "url") {
    boundedString(params.url, "MCP elicitation URL", 8_192);
    boundedString(params.elicitationId, "MCP elicitationId", 256);
    throw new ApprovalLifecycleError("MCP URL elicitation is outside the implemented form slice",
      "approval_scope_unsupported");
  }
  const requestedSchema = record(params.requestedSchema);
  if (!requestedSchema) {
    throw new ApprovalLifecycleError("MCP elicitation requestedSchema is invalid", "approval_request_invalid", 400);
  }
  boundedCanonicalJson(requestedSchema, "MCP elicitation requestedSchema");
  if (requestedSchema.type !== "object" || !record(requestedSchema.properties)) {
    throw new ApprovalLifecycleError("MCP elicitation schema must describe one object form",
      "approval_scope_unsupported");
  }
  // Fixed Codex 0.146.1 emits `_meta: null` for a protocol-native MCP
  // server form, while its preceding tool-permission request uses an object
  // carrying `codex_approval_kind=mcp_tool_call`. Treat only absent/null as
  // the server-form shape; every other non-object value remains invalid.
  const meta = params._meta === undefined || params._meta === null ? null : record(params._meta);
  if (params._meta !== undefined && params._meta !== null && !meta) {
    throw new ApprovalLifecycleError("MCP elicitation metadata is invalid", "approval_request_invalid", 400);
  }
  boundedCanonicalJson(meta, "MCP elicitation metadata", 32_768);
  const discriminator = meta?.codex_approval_kind;
  if (discriminator !== undefined && discriminator !== "mcp_tool_call") {
    throw new ApprovalLifecycleError("MCP approval discriminator is unsupported", "approval_scope_unsupported");
  }
  const nativeToolPermission = discriminator === "mcp_tool_call";
  const properties = record(requestedSchema.properties)!;
  if (nativeToolPermission && (Object.keys(properties).length !== 0
    || Array.isArray(requestedSchema.required) && requestedSchema.required.length !== 0)) {
    throw new ApprovalLifecycleError("Native MCP tool permission must use the fixed empty form schema",
      "approval_scope_unsupported");
  }
  const toolDescription = meta?.tool_description === undefined ? null
    : boundedString(meta.tool_description, "MCP tool description", 8_192);
  if (nativeToolPermission) {
    if (meta?.tool_params !== undefined && !record(meta.tool_params)) {
      throw new ApprovalLifecycleError("MCP tool parameters are invalid", "approval_request_invalid", 400);
    }
    if (meta?.tool_params_display !== undefined && !Array.isArray(meta.tool_params_display)) {
      throw new ApprovalLifecycleError("MCP tool parameter display is invalid", "approval_request_invalid", 400);
    }
  }
  return { approvalKind: nativeToolPermission ? "MCP_TOOL_CALL" : "MCP_ELICITATION",
    phase: nativeToolPermission ? "MCP_TOOL_PERMISSION" : "MCP_SERVER_FORM",
    serverName, threadId, turnId, mode, message,
    requestedSchema: sortJson(requestedSchema) as Record<string, unknown>, url: null, elicitationId: null,
    toolDescription };
}

function enumValues(schema: Record<string, unknown>): string[] | null {
  if (Array.isArray(schema.enum) && schema.enum.every(value => typeof value === "string")) return schema.enum;
  if (Array.isArray(schema.oneOf) && schema.oneOf.every(value => record(value)
    && typeof record(value)!.const === "string")) {
    return schema.oneOf.map(value => String(record(value)!.const));
  }
  return null;
}

function validateMcpPrimitive(schema: Record<string, unknown>, value: unknown, label: string): unknown {
  const allowed = enumValues(schema);
  if (allowed) {
    if (typeof value !== "string" || !allowed.includes(value)) {
      throw new ApprovalLifecycleError(`${label} is not an allowed choice`, "approval_decision_invalid", 400);
    }
    return value;
  }
  if (schema.type === "string") {
    if (typeof value !== "string") throw new ApprovalLifecycleError(`${label} must be a string`, "approval_decision_invalid", 400);
    const minimum = typeof schema.minLength === "number" ? schema.minLength : 0;
    const maximum = typeof schema.maxLength === "number" ? schema.maxLength : 8_192;
    if (value.length < minimum || value.length > Math.min(maximum, 8_192) || value.includes("\0")) {
      throw new ApprovalLifecycleError(`${label} length is invalid`, "approval_decision_invalid", 400);
    }
    if (schema.format === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      throw new ApprovalLifecycleError(`${label} is not a valid email`, "approval_decision_invalid", 400);
    }
    if (schema.format === "uri") { try { new URL(value); } catch {
      throw new ApprovalLifecycleError(`${label} is not a valid URI`, "approval_decision_invalid", 400);
    } }
    if (schema.format === "date" && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      throw new ApprovalLifecycleError(`${label} is not a valid date`, "approval_decision_invalid", 400);
    }
    if (schema.format === "date-time" && Number.isNaN(Date.parse(value))) {
      throw new ApprovalLifecycleError(`${label} is not a valid date-time`, "approval_decision_invalid", 400);
    }
    return value;
  }
  if (schema.type === "number" || schema.type === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value)
      || (schema.type === "integer" && !Number.isSafeInteger(value))) {
      throw new ApprovalLifecycleError(`${label} must be a finite ${schema.type}`, "approval_decision_invalid", 400);
    }
    if (typeof schema.minimum === "number" && value < schema.minimum
      || typeof schema.maximum === "number" && value > schema.maximum) {
      throw new ApprovalLifecycleError(`${label} is outside the requested range`, "approval_decision_invalid", 400);
    }
    return value;
  }
  if (schema.type === "boolean") {
    if (typeof value !== "boolean") throw new ApprovalLifecycleError(`${label} must be boolean`, "approval_decision_invalid", 400);
    return value;
  }
  if (schema.type === "array") {
    if (!Array.isArray(value) || !value.every(item => typeof item === "string")) {
      throw new ApprovalLifecycleError(`${label} must be a string array`, "approval_decision_invalid", 400);
    }
    const itemSchema = record(schema.items);
    const choices = itemSchema ? enumValues(itemSchema) : null;
    if (!choices || value.some(item => !choices.includes(item as string))
      || typeof schema.minItems === "number" && value.length < schema.minItems
      || typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      throw new ApprovalLifecycleError(`${label} choices are invalid`, "approval_decision_invalid", 400);
    }
    return [...value];
  }
  throw new ApprovalLifecycleError(`${label} uses an unsupported schema`, "approval_scope_unsupported");
}

function validateMcpElicitationContent(schema: Record<string, unknown>, value: unknown): Record<string, unknown> {
  const input = record(value);
  const properties = record(schema.properties);
  if (!input || !properties) {
    throw new ApprovalLifecycleError("Accepted MCP elicitation content must be an object", "approval_decision_invalid", 400);
  }
  if (Object.keys(input).some(key => !Object.prototype.hasOwnProperty.call(properties, key))) {
    throw new ApprovalLifecycleError("MCP elicitation content contains an unrequested field", "approval_decision_invalid", 400);
  }
  const required = Array.isArray(schema.required) && schema.required.every(key => typeof key === "string")
    ? schema.required as string[] : [];
  if (required.some(key => !Object.prototype.hasOwnProperty.call(input, key))) {
    throw new ApprovalLifecycleError("MCP elicitation content omits a required field", "approval_decision_invalid", 400);
  }
  const normalized: Record<string, unknown> = {};
  for (const key of Object.keys(input).sort()) {
    const property = record(properties[key]);
    if (!property) throw new ApprovalLifecycleError("MCP elicitation property schema is invalid", "approval_scope_unsupported");
    normalized[key] = validateMcpPrimitive(property, input[key], `MCP elicitation field ${key}`);
  }
  boundedCanonicalJson(normalized, "MCP elicitation content", 65_536);
  return normalized;
}

export class ApprovalLifecycleService {
  private readonly listeners = new Map<string, Set<(record: ApprovalPublicRecord) => void>>();
  private readonly clock: () => Date;
  readonly timeoutMs: number;

  constructor(readonly database: WorkbenchDatabase, readonly repository = new MissionRepository(database),
    options: { clock?: () => Date; timeoutMs?: number } = {}) {
    this.clock = options.clock ?? (() => new Date());
    this.timeoutMs = options.timeoutMs ?? 15 * 60_000;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1_000 || this.timeoutMs > 24 * 60 * 60_000) {
      throw new Error("Approval timeout must be between one second and one day");
    }
    if (!database.recoveryDependency) this.recoverInterruptedDeliveries();
  }

  private now(): string { return this.clock().toISOString(); }
  private getRow(id: string): ApprovalRow | null {
    return this.database.sqlite.query("SELECT * FROM approval_requests WHERE id=?").get(id) as ApprovalRow | null;
  }
  private requireRow(id: string, conversationId?: string): ApprovalRow {
    const row = this.getRow(id);
    if (!row || (conversationId && row.conversation_id !== conversationId)) {
      throw new ApprovalLifecycleError("Approval request not found", "approval_not_found", 404);
    }
    return row;
  }
  private publicRecord(row: ApprovalRow): ApprovalPublicRecord {
    const request = parseJson<AppServerApprovalRequest>(row.request_json);
    const params = request.params;
    const command = row.kind === "APPLICATION_LAUNCH"
      ? `打开桌面应用（无参数）：${desktopApplicationArgument(params.arguments)}`
      : typeof params.command === "string" ? params.command : null;
    const permissions = row.kind === "PERMISSIONS"
      ? sortJson(params.permissions) as ApprovalPermissionProfile : null;
    const elicitation = row.kind === "MCP_ELICITATION" || row.kind === "MCP_TOOL_CALL"
      ? mcpElicitationDetails(params) : null;
    return {
      id: row.id, toolCallMessageId: this.toolCallMessageId(row),
      conversationId: row.conversation_id, missionId: row.mission_id,
      stepId: row.step_id, attemptId: row.attempt_id, operationId: row.operation_id,
      operationSequence: row.operation_sequence, predecessorApprovalId: row.predecessor_approval_id,
      kind: row.kind, phase: row.phase, method: row.method, status: row.status, decision: row.decision,
      responseState: row.response_state, command: command ? redactWorkbenchText(command, 4_096) : null,
      cwd: typeof params.cwd === "string" ? params.cwd : null,
      reason: row.kind === "APPLICATION_LAUNCH" ? "仅启动已核准的程序到可见桌面，不执行命令、修改沙箱或操作账户；窗口核验通过后才能完成。"
        : typeof params.reason === "string" ? redactWorkbenchText(params.reason, 2_000)
        : row.decision_reason ? redactWorkbenchText(row.decision_reason, 2_000) : null,
      grantRoot: typeof params.grantRoot === "string" ? params.grantRoot : null,
      requestedPermissions: permissions,
      permissionSummary: permissions ? permissionSummary(permissions) : null,
      serverName: elicitation?.serverName ?? null,
      elicitationMode: elicitation?.mode ?? null,
      elicitationMessage: elicitation ? redactWorkbenchText(elicitation.message, 8_192) : null,
      requestedSchema: elicitation?.requestedSchema ?? null,
      elicitationUrl: null,
      scope: "EXACT_REQUEST", risk: row.kind === "APPLICATION_LAUNCH" ? "APPLICATION_LAUNCH" : row.kind === "COMMAND" ? "COMMAND_SIDE_EFFECT"
        : row.kind === "FILE_CHANGE" ? "FILE_CHANGE"
          : row.kind === "PERMISSIONS" ? "PERMISSION_GRANT"
            : row.kind === "MCP_TOOL_CALL" ? "MCP_TOOL_EXECUTION" : "MCP_ELICITATION",
      sessionCaching: false, sandboxExpansion: false,
      requestedAt: row.requested_at, expiresAt: row.expires_at, decidedAt: row.decided_at,
      responseSentAt: row.response_sent_at, resolvedAt: row.resolved_at, version: row.version,
    };
  }
  private toolCallMessageId(row: ApprovalRow): string | null {
    if (!["COMMAND", "APPLICATION_LAUNCH"].includes(row.kind) || row.phase !== "TOOL_EXECUTION") return null;
    // Read-only projection for legacy transcripts, whose item IDs have a local run
    // namespace. Never correlate by command text or guess between reused item IDs.
    const calls = this.database.sqlite.query(`SELECT message_id,started_at FROM tool_calls
      WHERE conversation_id=? AND substr(codex_item_id,instr(codex_item_id,':')+1)=?`)
      .all(row.conversation_id, row.app_server_item_id) as Array<{ message_id: string; started_at: string }>;
    if (calls.length !== 1) return null;
    const attempt = this.repository.listAttempts(row.mission_id).find(value => value.id === row.attempt_id);
    const started = Date.parse(calls[0]!.started_at);
    if (!attempt?.startedAt || attempt.codexThreadId !== row.app_server_thread_id
      || attempt.codexTurnId !== row.app_server_turn_id || !Number.isFinite(started)
      || !(started >= Date.parse(attempt.startedAt) && started <= Date.parse(row.requested_at))) return null;
    return calls[0]!.message_id;
  }
  private notify(row: ApprovalRow): void {
    const record = this.publicRecord(row);
    for (const listener of this.listeners.get(row.conversation_id) ?? []) listener(record);
  }
  private insertEvent(row: ApprovalRow, eventType: string, timestamp: string): void {
    const sequence = (this.database.sqlite.query(`SELECT COALESCE(MAX(sequence),0)+1 AS next
      FROM approval_events WHERE approval_id=?`).get(row.id) as { next: number }).next;
    const snapshot = canonicalJson({ approvalId: row.id, conversationId: row.conversation_id,
      missionId: row.mission_id, stepId: row.step_id, attemptId: row.attempt_id,
      operationId: row.operation_id, requestIdentityKey: row.request_identity_key,
      operationSequence: row.operation_sequence, predecessorApprovalId: row.predecessor_approval_id,
      kind: row.kind, phase: row.phase, method: row.method, requestHash: row.request_hash, responseHash: row.response_hash,
      status: row.status, decision: row.decision, responseState: row.response_state, version: row.version });
    this.database.sqlite.query(`INSERT INTO approval_events(
      id,approval_id,conversation_id,sequence,event_type,snapshot_json,snapshot_hash,created_at
    ) VALUES(?,?,?,?,?,?,?,?)`).run(`${row.id}:${sequence}`, row.id, row.conversation_id, sequence,
      eventType, snapshot, sha256(snapshot), timestamp);
  }
  private assertLiveLineage(lineage: ApprovalLineage, params: Record<string, unknown>, method?: ApprovalRequestMethod): {
    threadId: string; turnId: string; itemId: string; operationInputHash: string;
  } {
    const conversation = this.database.getConversation(lineage.conversationId);
    const mission = this.repository.getMission(lineage.missionId);
    const step = this.repository.listSteps(lineage.missionId).find(value => value.id === lineage.stepId);
    const attempt = this.repository.listAttempts(lineage.missionId).find(value => value.id === lineage.attemptId);
    const operation = this.repository.getOperation(lineage.operationId);
    if (!conversation || !mission || !step || !attempt || !operation
      || mission.conversationId !== lineage.conversationId || step.missionId !== mission.id
      || attempt.missionId !== mission.id || attempt.stepId !== step.id
      || operation.missionId !== mission.id || operation.stepId !== step.id || operation.attemptId !== attempt.id) {
      throw new ApprovalLifecycleError("Approval lineage does not belong to one durable Mission", "approval_lineage_mismatch");
    }
    const isMcpElicitation = method === "mcpServer/elicitation/request";
    const details = isMcpElicitation ? mcpElicitationDetails(params) : null;
    const operationAtExpectedBoundary = details?.phase === "MCP_SERVER_FORM"
      ? operation.status === "DISPATCHED" : operation.status === "PREPARED";
    if (!mission.currentStepId || mission.currentStepId !== step.id || step.currentAttemptId !== attempt.id
      || !["RUNNING", "RECOVERING", "VERIFYING"].includes(mission.status)
      || !["STARTED", "ACTIVE"].includes(attempt.status) || !operationAtExpectedBoundary) {
      throw new ApprovalLifecycleError("Approval lineage is not at a safe active boundary", "approval_lineage_inactive");
    }
    const lease = this.repository.missionLeaseVisibility(mission.id, this.clock());
    if (!lease.leaseActive || lease.threadLeaseActive !== true) {
      throw new ApprovalLifecycleError("Approval Mission lease is not active", "approval_lease_inactive");
    }
    const threadId = details?.threadId ?? boundedString(params.threadId, "threadId", 256);
    const requestedTurnId = details?.turnId ?? (isMcpElicitation ? null : boundedString(params.turnId, "turnId", 256));
    const turnId = attempt.codexTurnId;
    if (!turnId || attempt.codexThreadId !== threadId || requestedTurnId !== null && requestedTurnId !== turnId) {
      throw new ApprovalLifecycleError("Approval request disagrees with the durable App Server turn", "approval_turn_mismatch");
    }
    const observed = operation.observedEffect && typeof operation.observedEffect === "object"
      && !Array.isArray(operation.observedEffect) ? operation.observedEffect as Record<string, unknown> : {};
    const itemId = isMcpElicitation
      ? typeof observed.codexItemId === "string" ? observed.codexItemId : null
      : boundedString(method === "item/tool/call" ? params.callId : params.itemId, "itemId", 256);
    if (!itemId || observed.codexItemId !== itemId) {
      throw new ApprovalLifecycleError("Approval request is not bound to the prepared operation item", "approval_item_mismatch");
    }
    const operationInput = operation.input && typeof operation.input === "object" && !Array.isArray(operation.input)
      ? operation.input as Record<string, unknown> : {};
    if (method === "item/tool/call" && (params.tool !== DESKTOP_APPLICATION_TOOL || params.namespace != null
      || operation.toolName !== DESKTOP_APPLICATION_TOOL
      || canonicalJson(params.arguments) !== canonicalJson(operationInput))) {
      throw new ApprovalLifecycleError("Desktop application request disagrees with the prepared operation", "approval_operation_mismatch");
    }
    if (details && observed.mcpServerName !== details.serverName
      && operationInput.server !== details.serverName && operationInput.serverName !== details.serverName) {
      throw new ApprovalLifecycleError("MCP elicitation server disagrees with the prepared operation",
        "approval_operation_mismatch");
    }
    if (params.command !== undefined && params.command !== null
      && observed.codexExecutionCommand !== params.command
      && (typeof operationInput.command !== "string" || operationInput.command !== params.command)
      && (typeof operationInput.cmd !== "string" || operationInput.cmd !== params.command)) {
      throw new ApprovalLifecycleError("Approval command disagrees with the prepared operation", "approval_operation_mismatch");
    }
    const operationCwd = operationInput.cwd ?? operationInput.workdir;
    if (params.cwd !== undefined && params.cwd !== null && operationCwd !== undefined
      && pathKey(boundedString(operationCwd, "operation cwd")) !== pathKey(boundedString(params.cwd, "cwd"))) {
      throw new ApprovalLifecycleError("Approval cwd disagrees with the prepared operation", "approval_operation_mismatch");
    }
    if (params.cwd !== undefined && params.cwd !== null) {
      const cwd = boundedString(params.cwd, "cwd");
      if (!pathIsWithin(conversation.cwd, cwd)) {
        throw new ApprovalLifecycleError("Approval cwd escapes the conversation workspace", "approval_scope_escape");
      }
    }
    if (params.grantRoot !== undefined && params.grantRoot !== null) {
      const grantRoot = boundedString(params.grantRoot, "grantRoot");
      if (!pathIsWithin(conversation.cwd, grantRoot)) {
        throw new ApprovalLifecycleError("Approval grant root escapes the conversation workspace", "approval_scope_escape");
      }
    }
    return { threadId, turnId, itemId, operationInputHash: operation.canonicalInputHash };
  }

  trustedReadOnlyCommandApproval(request: AppServerApprovalRequest,
    lineage: ApprovalLineage): TrustedReadOnlyCommandApproval | null {
    if (request.method !== "item/commandExecution/requestApproval") return null;
    if (!request.params || typeof request.params !== "object" || Array.isArray(request.params)) {
      throw new ApprovalLifecycleError("Approval request params are invalid", "approval_request_invalid", 400);
    }
    const operation = this.repository.getOperation(lineage.operationId);
    if (operation?.safetyClass !== "READ_ONLY") return null;
    const params = request.params;
    requestIdJson(request.id);
    if (!Number.isSafeInteger(params.startedAtMs) || Number(params.startedAtMs) < 0
      || typeof params.command !== "string" || !params.command || params.command.length > 32_768) {
      throw new ApprovalLifecycleError("Read-only command Approval request is invalid", "approval_request_invalid", 400);
    }
    const prior = this.database.sqlite.query("SELECT COUNT(*) AS count FROM approval_requests WHERE operation_id=?")
      .get(lineage.operationId) as { count: number };
    if (prior.count !== 0) {
      throw new ApprovalLifecycleError("Read-only operation is already bound to a persisted Approval",
        "approval_operation_conflict");
    }
    const binding = this.assertLiveLineage(lineage, params, request.method);
    const command = boundedString(params.command, "command", 32_768);
    const requestHash = sha256(canonicalJson({ id: request.id, method: request.method, params }));
    return {
      lineage,
      threadId: binding.threadId,
      turnId: binding.turnId,
      itemId: binding.itemId,
      command,
      requestHash,
      envelope: { id: request.id, result: { decision: "accept" } },
    };
  }

  observeServerRequest(request: AppServerApprovalRequest, lineage: ApprovalLineage): ApprovalPublicRecord {
    if (!APPROVAL_REQUEST_METHODS.includes(request.method)) {
      throw new ApprovalLifecycleError("Unsupported Approval request method", "approval_method_unsupported", 400);
    }
    if (!request.params || typeof request.params !== "object" || Array.isArray(request.params)) {
      throw new ApprovalLifecycleError("Approval request params are invalid", "approval_request_invalid", 400);
    }
    const params = request.params;
    const isMcpElicitation = request.method === "mcpServer/elicitation/request";
    if (!isMcpElicitation && request.method !== "item/tool/call"
      && (!Number.isSafeInteger(params.startedAtMs) || Number(params.startedAtMs) < 0)) {
      throw new ApprovalLifecycleError("Approval request startedAtMs is invalid", "approval_request_invalid", 400);
    }
    if (request.method === "item/tool/call") {
      if (params.tool !== DESKTOP_APPLICATION_TOOL || params.namespace != null) {
        throw new ApprovalLifecycleError("Unsupported desktop application tool", "approval_method_unsupported");
      }
      desktopApplicationArgument(params.arguments);
    }
    if (request.method === "item/commandExecution/requestApproval") {
      if (typeof params.command !== "string" || !params.command || params.command.length > 32_768) {
        throw new ApprovalLifecycleError("Approval command is invalid", "approval_request_invalid", 400);
      }
    }
    const permissionProfile = request.method === "item/permissions/requestApproval"
      ? requestedPermissionProfile(params.permissions, this.database.getConversation(lineage.conversationId)?.cwd ?? "")
      : null;
    const elicitation = isMcpElicitation ? mcpElicitationDetails(params) : null;
    const kind: ApprovalKind = request.method === "item/tool/call" ? "APPLICATION_LAUNCH"
      : request.method === "item/commandExecution/requestApproval" ? "COMMAND"
      : request.method === "item/fileChange/requestApproval" ? "FILE_CHANGE"
        : request.method === "item/permissions/requestApproval" ? "PERMISSIONS" : elicitation!.approvalKind;
    const phase: ApprovalPhase = elicitation?.phase ?? "TOOL_EXECUTION";
    const idJson = requestIdJson(request.id);
    const requestJson = canonicalJson({ id: request.id, method: request.method, params });
    const requestHash = sha256(requestJson);
    const requestThreadId = boundedString(params.threadId, "threadId", 256);
    const identity = sha256(canonicalJson({ id: parseJson(idJson), method: request.method, threadId: requestThreadId,
      attemptId: lineage.attemptId, operationId: lineage.operationId,
      serverName: elicitation?.serverName ?? null, phase }));
    const id = `approval-${identity.slice(0, 32)}`;
    const prior = this.database.sqlite.query("SELECT * FROM approval_requests WHERE request_identity_key=?")
      .get(identity) as ApprovalRow | null;
    if (prior) {
      if (prior.request_hash !== requestHash || prior.conversation_id !== lineage.conversationId
        || prior.mission_id !== lineage.missionId || prior.step_id !== lineage.stepId
        || prior.attempt_id !== lineage.attemptId || prior.operation_id !== lineage.operationId) {
        throw new ApprovalLifecycleError("Approval request identity was reused with different semantics",
          "approval_identity_conflict");
      }
      return this.publicRecord(prior);
    }
    const operationApprovals = this.database.sqlite.query(`SELECT * FROM approval_requests
      WHERE operation_id=? ORDER BY operation_sequence,id`).all(lineage.operationId) as ApprovalRow[];
    let operationSequence = 1;
    let predecessorApprovalId: string | null = null;
    if (phase === "MCP_SERVER_FORM") {
      if (operationApprovals.length !== 1) {
        throw new ApprovalLifecycleError("MCP server form requires one exact preceding native tool permission",
          "approval_predecessor_missing");
      }
      const predecessor = operationApprovals[0]!;
      if (predecessor.kind !== "MCP_TOOL_CALL" || predecessor.phase !== "MCP_TOOL_PERMISSION"
        || predecessor.operation_sequence !== 1 || predecessor.decision !== "APPROVED"
        || predecessor.response_state !== "SENT") {
        throw new ApprovalLifecycleError("MCP server form predecessor is not authoritatively approved",
          "approval_predecessor_unsettled");
      }
      operationSequence = 2;
      predecessorApprovalId = predecessor.id;
    } else if (operationApprovals.length !== 0) {
      throw new ApprovalLifecycleError("Operation is already bound to another Approval phase",
        "approval_operation_conflict");
    }
    const binding = this.assertLiveLineage(lineage, params, request.method);
    const timestamp = this.now();
    const expiresAt = new Date(this.clock().getTime() + this.timeoutMs).toISOString();
    let row!: ApprovalRow;
    let created = false;
    this.database.sqlite.transaction(() => {
      const live = this.assertLiveLineage(lineage, params, request.method);
      if (live.threadId !== binding.threadId || live.turnId !== binding.turnId
        || live.itemId !== binding.itemId || live.operationInputHash !== binding.operationInputHash) {
        throw new ApprovalLifecycleError("Approval lineage changed while the request was recorded", "approval_lineage_changed");
      }
      const existing = this.database.sqlite.query("SELECT * FROM approval_requests WHERE request_identity_key=?")
        .get(identity) as ApprovalRow | null;
      if (existing) {
        if (existing.request_hash !== requestHash || existing.operation_id !== lineage.operationId
          || existing.attempt_id !== lineage.attemptId) {
          throw new ApprovalLifecycleError("Approval request identity was reused with different semantics", "approval_identity_conflict");
        }
        row = existing;
        return;
      }
      const currentOperationApprovals = this.database.sqlite.query(`SELECT * FROM approval_requests
        WHERE operation_id=? ORDER BY operation_sequence,id`).all(lineage.operationId) as ApprovalRow[];
      if (currentOperationApprovals.length !== operationApprovals.length
        || currentOperationApprovals.some((approval, index) => approval.id !== operationApprovals[index]?.id
          || approval.version !== operationApprovals[index]?.version)) {
        throw new ApprovalLifecycleError("Approval lineage changed while its ordered phase was recorded",
          "approval_lineage_changed");
      }
      const scope = canonicalJson({ type: "EXACT_REQUEST", command: params.command ?? null,
        ...(kind === "APPLICATION_LAUNCH" ? { desktopApplication: params.arguments, argumentCount: 0 } : {}),
        cwd: params.cwd ?? null, grantRoot: params.grantRoot ?? null, permissions: permissionProfile,
        approvalPhase: phase, mcpServerName: elicitation?.serverName ?? null,
        mcpToolDescription: elicitation?.toolDescription ?? null, elicitationMode: elicitation?.mode ?? null,
        elicitationId: elicitation?.elicitationId ?? null,
        requestedSchemaHash: elicitation?.requestedSchema ? sha256(canonicalJson(elicitation.requestedSchema)) : null });
      const policy = canonicalJson({ sessionCaching: false, sandboxExpansion: false, amendmentsApplied: false });
      this.database.sqlite.query(`INSERT INTO approval_requests(
        id,conversation_id,mission_id,step_id,attempt_id,operation_id,operation_sequence,predecessor_approval_id,
        request_identity_key,server_request_id_json,method,kind,phase,status,decision,response_state,
        app_server_thread_id,app_server_turn_id,app_server_item_id,
        request_json,request_hash,operation_input_hash,scope_json,policy_json,requested_at,expires_at,updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'REQUESTED','PENDING','NONE',?,?,?,?,?,?,?,?,?,?,?)`).run(
        id, lineage.conversationId, lineage.missionId, lineage.stepId, lineage.attemptId, lineage.operationId,
        operationSequence, predecessorApprovalId, identity, idJson, request.method, kind, phase,
        binding.threadId, binding.turnId, binding.itemId,
        requestJson, requestHash, binding.operationInputHash, scope, policy, timestamp, expiresAt, timestamp);
      row = this.requireRow(id);
      this.insertEvent(row, "REQUESTED", timestamp);
      created = true;
    })();
    if (created) this.notify(row);
    return this.publicRecord(row);
  }

  listPublic(conversationId: string): ApprovalPublicRecord[] {
    return (this.database.sqlite.query(`SELECT * FROM approval_requests WHERE conversation_id=?
      ORDER BY requested_at,operation_id,operation_sequence,id`).all(conversationId) as ApprovalRow[])
      .map(row => this.publicRecord(row));
  }

  health(at = this.clock()): { pendingApprovals: number; unresolvedApprovals: number;
    unknownApprovalResponses: number } {
    const row = this.database.sqlite.query(`SELECT
      SUM(CASE WHEN status='REQUESTED' AND datetime(expires_at)>datetime(?) THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN status<>'RESOLVED' THEN 1 ELSE 0 END) AS unresolved,
      SUM(CASE WHEN response_state='UNKNOWN' THEN 1 ELSE 0 END) AS unknown_responses
      FROM approval_requests`).get(at.toISOString()) as { pending: number | null; unresolved: number | null;
        unknown_responses: number | null };
    return { pendingApprovals: row.pending ?? 0, unresolvedApprovals: row.unresolved ?? 0,
      unknownApprovalResponses: row.unknown_responses ?? 0 };
  }

  subscribe(conversationId: string, listener: (record: ApprovalPublicRecord) => void): () => void {
    const listeners = this.listeners.get(conversationId) ?? new Set();
    listeners.add(listener);
    this.listeners.set(conversationId, listeners);
    return () => { listeners.delete(listener); if (listeners.size === 0) this.listeners.delete(conversationId); };
  }

  recordDecision(input: { approvalId: string; conversationId: string; decision: ApprovalWireDecision;
    expectedVersion: number; reason?: string; content?: unknown }): ApprovalPublicRecord {
    if (!["accept", "decline", "cancel"].includes(input.decision)) {
      throw new ApprovalLifecycleError("Approval decision must apply to this request only", "approval_decision_invalid", 400);
    }
    const timestamp = this.now();
    let row!: ApprovalRow;
    this.database.sqlite.transaction(() => {
      const current = this.requireRow(input.approvalId, input.conversationId);
      if (current.version !== input.expectedVersion) {
        throw new ApprovalLifecycleError("Approval decision is stale", "approval_version_conflict");
      }
      if (current.status !== "REQUESTED" || current.decision !== "PENDING") {
        throw new ApprovalLifecycleError("Approval request was already decided", "approval_already_decided");
      }
      if (new Date(current.expires_at).getTime() <= this.clock().getTime()) {
        throw new ApprovalLifecycleError("Approval request has expired", "approval_expired");
      }
      const request = parseJson<AppServerApprovalRequest>(current.request_json);
      if (current.phase === "MCP_SERVER_FORM") {
        const predecessor = current.predecessor_approval_id ? this.getRow(current.predecessor_approval_id) : null;
        if (!predecessor || predecessor.operation_id !== current.operation_id
          || predecessor.operation_sequence + 1 !== current.operation_sequence
          || predecessor.kind !== "MCP_TOOL_CALL" || predecessor.phase !== "MCP_TOOL_PERMISSION"
          || predecessor.decision !== "APPROVED" || predecessor.response_state !== "SENT") {
          throw new ApprovalLifecycleError("MCP server form predecessor changed before decision",
            "approval_predecessor_unsettled");
        }
      }
      const live = this.assertLiveLineage({ conversationId: current.conversation_id, missionId: current.mission_id,
        stepId: current.step_id, attemptId: current.attempt_id, operationId: current.operation_id }, request.params,
      request.method);
      if (live.operationInputHash !== current.operation_input_hash || sha256(current.request_json) !== current.request_hash) {
        throw new ApprovalLifecycleError("Approval request binding changed before decision", "approval_binding_changed");
      }
      const decision: ApprovalDecision = input.decision === "accept" ? "APPROVED"
        : input.decision === "decline" ? "DECLINED" : "CANCELLED";
      const response = current.kind === "PERMISSIONS"
        ? { permissions: input.decision === "accept"
          ? requestedPermissionProfile(request.params.permissions,
            this.database.getConversation(current.conversation_id)?.cwd ?? "")
          : {}, scope: "turn" as const }
        : current.kind === "MCP_TOOL_CALL"
          ? input.decision === "accept" ? { action: "accept" as const, content: {} } : { action: input.decision }
          : current.kind === "MCP_ELICITATION"
            ? input.decision === "accept"
            ? (() => {
              const details = mcpElicitationDetails(request.params);
              return details.mode === "url" ? { action: "accept" as const }
                : { action: "accept" as const,
                  content: validateMcpElicitationContent(details.requestedSchema!, input.content) };
            })()
            : { action: input.decision }
            : { decision: input.decision };
      const responseJson = canonicalJson(response);
      this.database.sqlite.query(`UPDATE approval_requests SET status='DECIDED',decision=?,response_state='PENDING',
        response_json=?,response_hash=?,decision_reason=?,decided_at=?,updated_at=?,version=version+1 WHERE id=?`)
        .run(decision, responseJson, sha256(responseJson), input.reason?.slice(0, 2_000) ?? null,
          timestamp, timestamp, current.id);
      row = this.requireRow(current.id);
      this.insertEvent(row, "DECISION_RECORDED", timestamp);
    })();
    this.notify(row);
    return this.publicRecord(row);
  }

  responseEnvelope(approvalId: string, conversationId?: string): ApprovalResponseEnvelope {
    const row = this.requireRow(approvalId, conversationId);
    if (row.status !== "DECIDED" || row.decision === "PENDING" || row.response_state !== "PENDING") {
      throw new ApprovalLifecycleError("Approval response is not pending delivery", "approval_response_not_pending");
    }
    const result = row.kind === "PERMISSIONS"
      ? parseJson<Extract<ApprovalResponseResult, { permissions: ApprovalPermissionProfile }>>(row.response_json!)
      : row.kind === "MCP_ELICITATION" || row.kind === "MCP_TOOL_CALL"
        ? parseJson<Extract<ApprovalResponseResult, { action: ApprovalWireDecision }>>(row.response_json!)
        : { decision: responseDecision(row.decision) };
    return { id: parseJson<string | number>(row.server_request_id_json), result };
  }

  /** Cross the possible-side-effect boundary before writing an approved response. */
  prepareResponseDelivery(approvalId: string, conversationId?: string): ApprovalPublicRecord {
    const row = this.requireRow(approvalId, conversationId);
    if (row.status !== "DECIDED" || row.response_state !== "PENDING") {
      throw new ApprovalLifecycleError("Approval response is not pending delivery", "approval_response_not_pending");
    }
    const attempt = this.repository.listAttempts(row.mission_id).find(candidate => candidate.id === row.attempt_id);
    const appServerExecution = attempt?.requestId?.startsWith("app-server-approval:") === true;
    if (!appServerExecution || row.decision !== "APPROVED" || row.phase === "MCP_SERVER_FORM") {
      return this.publicRecord(row);
    }
    const operation = this.repository.getOperation(row.operation_id);
    const mission = this.repository.getMission(row.mission_id);
    if (!operation || !mission || operation.missionId !== mission.id) {
      throw new ApprovalLifecycleError("Approval operation lineage is unavailable", "approval_lineage_mismatch");
    }
    if (operation.status === "PREPARED") {
      this.repository.transitionOperation(operation.id, "DISPATCHING", mission.fencingToken);
    } else if (operation.status !== "DISPATCHING") {
      throw new ApprovalLifecycleError("Approval operation crossed an unexpected dispatch boundary",
        "approval_operation_state_conflict");
    }
    return this.publicRecord(this.requireRow(row.id, conversationId));
  }

  markResponseSent(approvalId: string, conversationId?: string): ApprovalPublicRecord {
    const timestamp = this.now();
    let row = this.requireRow(approvalId, conversationId);
    if (row.response_state === "SENT") return this.publicRecord(row);
    if (row.response_state !== "PENDING") {
      throw new ApprovalLifecycleError("Approval response delivery is not pending", "approval_response_not_pending");
    }
    const attempt = this.repository.listAttempts(row.mission_id).find(candidate => candidate.id === row.attempt_id);
    if (attempt?.requestId?.startsWith("app-server-approval:")) {
      const operation = this.repository.getOperation(row.operation_id);
      const mission = this.repository.getMission(row.mission_id);
      if (!operation || !mission) {
        throw new ApprovalLifecycleError("Approval operation lineage is unavailable", "approval_lineage_mismatch");
      }
      if (row.phase === "MCP_SERVER_FORM") {
        if (row.decision === "APPROVED") {
          if (operation.status !== "DISPATCHED" && operation.status !== "COMPLETED") {
            throw new ApprovalLifecycleError("MCP server form response crossed an invalid operation boundary",
              "approval_operation_state_conflict");
          }
        } else if (["DECLINED", "CANCELLED", "TIMED_OUT"].includes(row.decision)
          && operation.status === "DISPATCHED") {
          this.repository.transitionOperation(operation.id, "CANCELLED", mission.fencingToken, {
            output: { approvalDecision: row.decision, approvalPhase: row.phase, executed: false },
          });
        }
      } else if (row.decision === "APPROVED") {
        if (operation.status === "DISPATCHING") {
          this.repository.transitionOperation(operation.id, "DISPATCHED", mission.fencingToken);
        } else if (operation.status !== "DISPATCHED" && operation.status !== "COMPLETED"
          && !(row.kind === "APPLICATION_LAUNCH" && operation.status === "FAILED")) {
          throw new ApprovalLifecycleError("Approved operation was not prepared before response delivery",
            "approval_operation_state_conflict");
        }
      } else if (["DECLINED", "CANCELLED", "TIMED_OUT"].includes(row.decision)
        && operation.status === "PREPARED") {
        this.repository.transitionOperation(operation.id, "CANCELLED", mission.fencingToken, {
          output: { approvalDecision: row.decision, approvalPhase: row.phase, executed: false },
        });
      }
    }
    this.database.sqlite.transaction(() => {
      const current = this.requireRow(approvalId, conversationId);
      if (current.response_state === "SENT") { row = current; return; }
      if (current.response_state !== "PENDING") {
        throw new ApprovalLifecycleError("Approval response delivery is not pending", "approval_response_not_pending");
      }
      this.database.sqlite.query(`UPDATE approval_requests SET response_state='SENT',response_sent_at=?,updated_at=?,
        version=version+1 WHERE id=?`).run(timestamp, timestamp, current.id);
      row = this.requireRow(current.id);
      this.insertEvent(row, "RESPONSE_SENT", timestamp);
    })();
    this.notify(row);
    return this.publicRecord(row);
  }

  markResponseUnknown(approvalId: string, conversationId?: string): ApprovalPublicRecord {
    const timestamp = this.now();
    let row!: ApprovalRow;
    this.database.sqlite.transaction(() => {
      const current = this.requireRow(approvalId, conversationId);
      if (current.response_state === "UNKNOWN") { row = current; return; }
      if (current.status === "RESOLVED" && current.response_state === "ABANDONED") { row = current; return; }
      if (current.response_state !== "PENDING") {
        throw new ApprovalLifecycleError("Approval response cannot become unknown", "approval_response_not_pending");
      }
      this.database.sqlite.query(`UPDATE approval_requests SET response_state='UNKNOWN',updated_at=?,version=version+1
        WHERE id=?`).run(timestamp, current.id);
      row = this.requireRow(current.id);
      this.insertEvent(row, "RESPONSE_UNKNOWN", timestamp);
    })();
    this.notify(row);
    return this.publicRecord(row);
  }

  /** Prepare one automatic cancel while the exact reverse-RPC session is still writable. */
  prepareSessionTerminationCancellation(input: { requestId: string | number; threadId: string;
    conversationId: string; attemptId: string; reason: string }): ApprovalPublicRecord {
    const idJson = requestIdJson(input.requestId);
    const existing = this.database.sqlite.query(`SELECT * FROM approval_requests
      WHERE server_request_id_json=? AND app_server_thread_id=? AND conversation_id=? AND attempt_id=?
      ORDER BY operation_sequence DESC,requested_at DESC LIMIT 1`).get(
      idJson, input.threadId, input.conversationId, input.attemptId) as ApprovalRow | null;
    if (!existing) {
      throw new ApprovalLifecycleError("Terminating App Server request has no exact durable Approval",
        "approval_termination_mismatch");
    }
    if (existing.status !== "REQUESTED") return this.publicRecord(existing);
    const timestamp = this.now();
    let row!: ApprovalRow;
    this.database.sqlite.transaction(() => {
      const current = this.requireRow(existing.id, input.conversationId);
      if (current.attempt_id !== input.attemptId || current.app_server_thread_id !== input.threadId
        || current.server_request_id_json !== idJson) {
        throw new ApprovalLifecycleError("Approval termination lineage changed", "approval_termination_mismatch");
      }
      if (current.status !== "REQUESTED") { row = current; return; }
      const responseJson = current.kind === "PERMISSIONS" ? canonicalJson({ permissions: {}, scope: "turn" })
        : current.kind === "MCP_ELICITATION" || current.kind === "MCP_TOOL_CALL"
          ? canonicalJson({ action: "cancel" }) : canonicalJson({ decision: "cancel" });
      this.database.sqlite.query(`UPDATE approval_requests SET status='DECIDED',decision='CANCELLED',
        response_state='PENDING',response_json=?,response_hash=?,decision_reason=?,decided_at=?,updated_at=?,
        version=version+1 WHERE id=?`).run(responseJson, sha256(responseJson),
        `app_server_session_terminating:${redactWorkbenchText(input.reason, 512)}`,
        timestamp, timestamp, current.id);
      row = this.requireRow(current.id, input.conversationId);
      this.insertEvent(row, "DECISION_RECORDED", timestamp);
    })();
    this.notify(row);
    return this.publicRecord(row);
  }

  /**
   * Close one reverse request when its exact App Server turn/session has ended.
   * ABANDONED is deliberately not SENT: it records that the response channel is
   * terminal and must never be replayed without claiming delivery occurred.
   */
  settleSessionTerminated(input: { requestId: string | number; threadId: string; conversationId: string;
    attemptId: string; deliveryStarted: boolean; reason: string }): ApprovalPublicRecord {
    const idJson = requestIdJson(input.requestId);
    const existing = this.database.sqlite.query(`SELECT * FROM approval_requests
      WHERE server_request_id_json=? AND app_server_thread_id=? AND conversation_id=? AND attempt_id=?
      ORDER BY operation_sequence DESC,requested_at DESC LIMIT 1`).get(
      idJson, input.threadId, input.conversationId, input.attemptId) as ApprovalRow | null;
    if (!existing) {
      throw new ApprovalLifecycleError("Terminated App Server request has no exact durable Approval",
        "approval_termination_mismatch");
    }
    if (existing.status === "RESOLVED") return this.publicRecord(existing);
    const timestamp = this.now();
    let row!: ApprovalRow;
    this.database.sqlite.transaction(() => {
      const current = this.requireRow(existing.id, input.conversationId);
      if (current.attempt_id !== input.attemptId || current.app_server_thread_id !== input.threadId
        || current.server_request_id_json !== idJson) {
        throw new ApprovalLifecycleError("Approval termination lineage changed", "approval_termination_mismatch");
      }
      if (current.status === "RESOLVED") { row = current; return; }
      const wasUndecided = current.status === "REQUESTED" && current.decision === "PENDING"
        && current.response_state === "NONE";
      if (current.response_state === "SENT") {
        this.database.sqlite.query(`UPDATE approval_requests SET status='RESOLVED',resolved_at=?,updated_at=?,
          version=version+1 WHERE id=?`).run(timestamp, timestamp, current.id);
      } else {
        const responseJson = wasUndecided
          ? current.kind === "PERMISSIONS" ? canonicalJson({ permissions: {}, scope: "turn" })
            : current.kind === "MCP_ELICITATION" || current.kind === "MCP_TOOL_CALL"
              ? canonicalJson({ action: "cancel" }) : canonicalJson({ decision: "cancel" })
          : current.response_json;
        if (!responseJson) {
          throw new ApprovalLifecycleError("Approval termination lost its response intent",
            "approval_persistence_corrupt", 500);
        }
        const terminalReason = redactWorkbenchText(input.reason, 512);
        this.database.sqlite.query(`UPDATE approval_requests SET status='RESOLVED',
          decision=CASE WHEN decision='PENDING' THEN 'CANCELLED' ELSE decision END,
          response_state='ABANDONED',response_json=?,response_hash=?,
          decision_reason=COALESCE(decision_reason,?),decided_at=COALESCE(decided_at,?),
          response_sent_at=NULL,resolved_at=?,updated_at=?,version=version+1 WHERE id=?`).run(
          responseJson, sha256(responseJson),
          `app_server_session_terminated:${terminalReason}:delivery_started=${input.deliveryStarted}`,
          timestamp, timestamp, timestamp, current.id);
      }
      row = this.requireRow(current.id, input.conversationId);
      if (wasUndecided) this.insertEvent(row, "DECISION_RECORDED", timestamp);
      if (row.response_state === "ABANDONED") this.insertEvent(row, "RESPONSE_ABANDONED", timestamp);
      this.insertEvent(row, "RESOLVED", timestamp);
    })();
    this.notify(row);
    return this.publicRecord(row);
  }

  /** Dynamic tools acknowledge the delivered result through item/completed,
   * not necessarily serverRequest/resolved. This closes only the exact durable
   * desktop request after its matching authoritative Tool Result is persisted.
   * It never grants approval, changes the decision, or fabricates delivery.
   */
  observeDesktopToolCompleted(input: { requestId: string | number; threadId: string; turnId: string;
    itemId: string; conversationId: string; missionId: string; attemptId: string }): ApprovalPublicRecord {
    const rows = this.database.sqlite.query(`SELECT * FROM approval_requests
      WHERE server_request_id_json=? AND app_server_thread_id=? AND app_server_turn_id=?
        AND app_server_item_id=? AND conversation_id=? AND mission_id=? AND attempt_id=?`)
      .all(requestIdJson(input.requestId), input.threadId, input.turnId, input.itemId,
        input.conversationId, input.missionId, input.attemptId) as ApprovalRow[];
    const row = rows[0];
    if (rows.length !== 1 || !row || row.kind !== "APPLICATION_LAUNCH" || row.method !== "item/tool/call") {
      throw new ApprovalLifecycleError("Dynamic tool completion has no exact desktop Approval", "approval_resolution_mismatch");
    }
    if (row.response_state !== "SENT" || !["DECIDED", "RESOLVED"].includes(row.status)) {
      throw new ApprovalLifecycleError("Dynamic tool completion cannot replace confirmed result delivery", "approval_resolution_early");
    }
    const operation = this.repository.getOperation(row.operation_id);
    if (!operation || operation.missionId !== input.missionId || operation.attemptId !== input.attemptId
      || operation.toolName !== DESKTOP_APPLICATION_TOOL
      || !["COMPLETED", "FAILED", "CANCELLED"].includes(operation.status)) {
      throw new ApprovalLifecycleError("Dynamic tool completion has no durable terminal result", "approval_operation_state_conflict");
    }
    if (row.status === "RESOLVED") return this.publicRecord(row);
    const timestamp = this.now();
    let updated!: ApprovalRow;
    this.database.sqlite.transaction(() => {
      const current = this.requireRow(row.id, input.conversationId);
      if (current.version !== row.version || current.status !== "DECIDED" || current.response_state !== "SENT") {
        throw new ApprovalLifecycleError("Dynamic tool Approval changed during resolution", "approval_resolution_mismatch");
      }
      this.database.sqlite.query(`UPDATE approval_requests SET status='RESOLVED',resolved_at=?,updated_at=?,
        version=version+1 WHERE id=?`).run(timestamp, timestamp, row.id);
      updated = this.requireRow(row.id);
      this.insertEvent(updated, "RESOLVED", timestamp);
    })();
    this.notify(updated);
    return this.publicRecord(updated);
  }

  observeResolvedNotification(input: { requestId: string | number; threadId: string }): ApprovalPublicRecord {
    const identityPrefix = requestIdJson(input.requestId);
    const row = this.database.sqlite.query(`SELECT * FROM approval_requests
      WHERE server_request_id_json=? AND app_server_thread_id=?
      ORDER BY CASE WHEN status='RESOLVED' THEN 1 ELSE 0 END,requested_at DESC,operation_sequence DESC LIMIT 1`)
      .get(identityPrefix, input.threadId) as ApprovalRow | null;
    if (!row) throw new ApprovalLifecycleError("Resolved notification has no matching Approval", "approval_resolution_mismatch");
    if (row.status === "RESOLVED") return this.publicRecord(row);
    if (row.response_state !== "SENT" || row.status !== "DECIDED") {
      throw new ApprovalLifecycleError("Approval cannot resolve before its exact response is sent", "approval_resolution_early");
    }
    const timestamp = this.now();
    let updated!: ApprovalRow;
    this.database.sqlite.transaction(() => {
      if (row.kind === "PERMISSIONS" && row.decision === "APPROVED") {
        const mission = this.repository.getMission(row.mission_id);
        const operation = this.repository.getOperation(row.operation_id);
        if (!mission || !operation || operation.missionId !== mission.id) {
          throw new ApprovalLifecycleError("Resolved permissions Approval lost its operation lineage",
            "approval_lineage_mismatch");
        }
        if (operation.status === "DISPATCHED") {
          const previous = operation.observedEffect && typeof operation.observedEffect === "object"
            && !Array.isArray(operation.observedEffect) ? operation.observedEffect as Record<string, unknown> : {};
          this.repository.transitionOperation(operation.id, "COMPLETED", mission.fencingToken, {
            output: { approvalDecision: "APPROVED", scope: "turn", executed: true },
            observedEffect: { ...previous, permissionsGrantedForTurn: true, permissionScope: "turn" },
          });
        } else if (operation.status !== "COMPLETED") {
          throw new ApprovalLifecycleError("Resolved permissions Approval crossed an invalid operation state",
            "approval_operation_state_conflict");
        }
      }
      this.database.sqlite.query(`UPDATE approval_requests SET status='RESOLVED',resolved_at=?,updated_at=?,
        version=version+1 WHERE id=?`).run(timestamp, timestamp, row.id);
      updated = this.requireRow(row.id);
      this.insertEvent(updated, "RESOLVED", timestamp);
    })();
    this.notify(updated);
    return this.publicRecord(updated);
  }

  expireDue(at = this.clock()): ApprovalPublicRecord[] {
    const rows = this.database.sqlite.query(`SELECT * FROM approval_requests WHERE status='REQUESTED'
      AND datetime(expires_at)<=datetime(?) ORDER BY expires_at,id`).all(at.toISOString()) as ApprovalRow[];
    const expired: ApprovalPublicRecord[] = [];
    for (const current of rows) {
      // SQLite datetime() normalizes ISO offsets but drops milliseconds. Keep
      // that coarse shortlist, then apply the same exact deadline as decisions.
      // An invalid timestamp must not manufacture a timeout decision either.
      if (!(Date.parse(current.expires_at) <= at.getTime())) continue;
      const timestamp = at.toISOString();
      let row!: ApprovalRow;
      this.database.sqlite.transaction(() => {
        const latest = this.requireRow(current.id);
        if (latest.status !== "REQUESTED") { row = latest; return; }
        const responseJson = current.kind === "PERMISSIONS"
          ? canonicalJson({ permissions: {}, scope: "turn" })
          : current.kind === "MCP_ELICITATION" || current.kind === "MCP_TOOL_CALL"
            ? canonicalJson({ action: "cancel" }) : canonicalJson({ decision: "cancel" });
        this.database.sqlite.query(`UPDATE approval_requests SET status='DECIDED',decision='TIMED_OUT',
          response_state='PENDING',response_json=?,response_hash=?,decided_at=?,updated_at=?,version=version+1
          WHERE id=?`).run(responseJson, sha256(responseJson), timestamp, timestamp, latest.id);
        row = this.requireRow(latest.id);
        this.insertEvent(row, "TIMED_OUT", timestamp);
      })();
      this.notify(row);
      expired.push(this.publicRecord(row));
    }
    return expired;
  }

  private recoverInterruptedDeliveries(): void {
    const rows = this.database.sqlite.query(`SELECT * FROM approval_requests
      WHERE status='DECIDED' AND response_state='PENDING'`).all() as ApprovalRow[];
    for (const current of rows) {
      const timestamp = this.now();
      this.database.sqlite.transaction(() => {
        this.database.sqlite.query(`UPDATE approval_requests SET response_state='UNKNOWN',updated_at=?,version=version+1
          WHERE id=? AND response_state='PENDING'`).run(timestamp, current.id);
        const row = this.requireRow(current.id);
        if (row.response_state === "UNKNOWN") this.insertEvent(row, "RESPONSE_UNKNOWN", timestamp);
      })();
    }
  }
}

/**
 * Narrow reverse-RPC adapter for the first App Server Approval slice. It does
 * not execute a tool; it only binds a pinned server request to durable Mission
 * lineage and sends the user's exact one-request decision back once.
 */
export class AppServerApprovalBridge {
  constructor(readonly approvals: ApprovalLifecycleService, readonly transport: ApprovalResponseTransport,
    readonly resolveLineage: (request: AppServerApprovalRequest) => ApprovalLineage | null) {}

  observeDesktopToolCompleted(input: Parameters<ApprovalLifecycleService["observeDesktopToolCompleted"]>[0]): ApprovalPublicRecord {
    return this.approvals.observeDesktopToolCompleted(input);
  }

  observe(message: unknown): ApprovalPublicRecord | null {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      throw new ApprovalLifecycleError("App Server Approval message is invalid", "approval_message_invalid", 400);
    }
    const value = message as Record<string, unknown>;
    if (value.method === "serverRequest/resolved") {
      if (Object.prototype.hasOwnProperty.call(value, "id") || !value.params || typeof value.params !== "object"
        || Array.isArray(value.params)) {
        throw new ApprovalLifecycleError("Resolved Approval notification is invalid", "approval_message_invalid", 400);
      }
      const params = value.params as Record<string, unknown>;
      return this.approvals.observeResolvedNotification({ requestId: parseJson(requestIdJson(params.requestId as string | number)),
        threadId: boundedString(params.threadId, "threadId", 256) });
    }
    if (typeof value.method !== "string" || !Object.prototype.hasOwnProperty.call(value, "id")) return null;
    if (!APPROVAL_REQUEST_METHODS.includes(value.method as ApprovalRequestMethod)) {
      throw new ApprovalLifecycleError("App Server server request is outside the implemented Approval slice",
        "approval_method_unsupported", 409);
    }
    if (!value.params || typeof value.params !== "object" || Array.isArray(value.params)) {
      throw new ApprovalLifecycleError("App Server Approval params are invalid", "approval_message_invalid", 400);
    }
    const request: AppServerApprovalRequest = { id: parseJson(requestIdJson(value.id as string | number)),
      method: value.method as ApprovalRequestMethod, params: value.params as Record<string, unknown> };
    const lineage = this.resolveLineage(request);
    if (!lineage) {
      throw new ApprovalLifecycleError("App Server Approval request has no unique active Mission lineage",
        "approval_lineage_unresolved");
    }
    return this.approvals.observeServerRequest(request, lineage);
  }

  trustedReadOnlyCommand(message: unknown): TrustedReadOnlyCommandApproval | null {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      throw new ApprovalLifecycleError("App Server Approval message is invalid", "approval_message_invalid", 400);
    }
    const value = message as Record<string, unknown>;
    if (value.method !== "item/commandExecution/requestApproval") return null;
    if (!Object.prototype.hasOwnProperty.call(value, "id") || !value.params
      || typeof value.params !== "object" || Array.isArray(value.params)) {
      throw new ApprovalLifecycleError("App Server Approval params are invalid", "approval_message_invalid", 400);
    }
    const request: AppServerApprovalRequest = {
      id: parseJson(requestIdJson(value.id as string | number)),
      method: "item/commandExecution/requestApproval",
      params: value.params as Record<string, unknown>,
    };
    const lineage = this.resolveLineage(request);
    if (!lineage) {
      throw new ApprovalLifecycleError("App Server Approval request has no unique active Mission lineage",
        "approval_lineage_unresolved");
    }
    return this.approvals.trustedReadOnlyCommandApproval(request, lineage);
  }

  async sendPending(approvalId: string, conversationId?: string): Promise<ApprovalPublicRecord> {
    const envelope = this.approvals.responseEnvelope(approvalId, conversationId);
    try {
      this.approvals.prepareResponseDelivery(approvalId, conversationId);
      await this.transport.send(envelope);
      return this.approvals.markResponseSent(approvalId, conversationId);
    } catch (error) {
      try { this.approvals.markResponseUnknown(approvalId, conversationId); } catch {}
      throw new ApprovalLifecycleError(
        `Approval response delivery is unknown: ${redactWorkbenchText(error instanceof Error ? error.message : String(error))}`,
        "approval_delivery_unknown", 503);
    }
  }

  settleSessionTerminated(input: { requestId: string | number; threadId: string; conversationId: string;
    attemptId: string; deliveryStarted: boolean; reason: string }): ApprovalPublicRecord {
    return this.approvals.settleSessionTerminated(input);
  }

  prepareSessionTerminationCancellation(input: { requestId: string | number; threadId: string;
    conversationId: string; attemptId: string; reason: string }): ApprovalPublicRecord {
    return this.approvals.prepareSessionTerminationCancellation(input);
  }
}
