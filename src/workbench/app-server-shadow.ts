import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { posix, win32 } from "node:path";
import type { CodexJsonEvent } from "./types";
import { createCanonicalEvent, type CanonicalEvent } from "./runtime/canonical-event";

export const PINNED_APP_SERVER_PROTOCOL = Object.freeze({
  codexVersion: "0.146.1",
  combinedSchemaRawSha256: "076851E5AF9B4A7B1940A73BE3E703BEEBF6D390BB5DC0049C8243B47B3DCDBE",
  combinedSchemaCanonicalSha256: "C0247D23BAF8CF9ABCD7C1150638537C68B7D2C75DDD80158E514D9B4FF26460",
  v2SchemaCanonicalSha256: "0DBB75599E372F1D46ACB5FB31703909ACD5794DE39F6C027A70DEA3DC38D366",
} as const);

export const PINNED_APP_SERVER_SCHEMA_GENERATOR = Object.freeze({
  command: "codex app-server generate-json-schema",
  codexVersion: "0.146.1",
  codexExecutableSha256: "AE9D865F3D346A1A2A60C4E84775622D74E3E7EF53E0DEDE9C68B81EAB306CCA",
} as const);

export const PINNED_APP_SERVER_SCHEMA_BYTES = Object.freeze({
  combined: 590_478,
  v2: 498_606,
} as const);

export type AppServerProtocolIdentity = {
  [Key in keyof typeof PINNED_APP_SERVER_PROTOCOL]: string;
};

export type AppServerSchemaGeneratorIdentity = {
  [Key in keyof typeof PINNED_APP_SERVER_SCHEMA_GENERATOR]: string;
};

export type AppServerShadowHandshakeState =
  | "READY_TO_INITIALIZE"
  | "AWAITING_INITIALIZE_RESPONSE"
  | "INITIALIZED_READ_ONLY"
  | "FAILED_CLOSED";

type RequestId = string | number;

export const APP_SERVER_SHADOW_READ_ONLY_METHODS = Object.freeze([
  "thread/list",
  "thread/loaded/list",
  "thread/read",
  "model/list",
  "fs/readFile",
  "fs/getMetadata",
  "fs/readDirectory",
  "fs/watch",
  "fs/unwatch",
] as const);

export const APP_SERVER_SHADOW_NOTIFICATION_METHODS = Object.freeze([
  "error",
  "warning",
  "thread/started",
  "thread/status/changed",
  "thread/closed",
  "thread/tokenUsage/updated",
  "turn/started",
  "turn/completed",
  "turn/diff/updated",
  "turn/plan/updated",
  "turn/moderationMetadata",
  "item/started",
  "item/completed",
  "item/agentMessage/delta",
  "item/plan/delta",
  "item/commandExecution/outputDelta",
  "item/fileChange/outputDelta",
  "item/fileChange/patchUpdated",
  "item/mcpToolCall/progress",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/summaryPartAdded",
  "item/reasoning/textDelta",
  "fs/changed",
  "model/rerouted",
  "model/verification",
  "remoteControl/status/changed",
] as const);

export const APP_SERVER_SHADOW_REJECTED_NOTIFICATION_METHODS = Object.freeze([
  "account/login/completed",
  "account/rateLimits/updated",
  "account/updated",
  "app/list/updated",
  "command/exec/outputDelta",
  "configWarning",
  "deprecationNotice",
  "externalAgentConfig/import/completed",
  "externalAgentConfig/import/progress",
  "fuzzyFileSearch/sessionCompleted",
  "fuzzyFileSearch/sessionUpdated",
  "guardianWarning",
  "hook/completed",
  "hook/started",
  "item/autoApprovalReview/completed",
  "item/autoApprovalReview/started",
  "item/commandExecution/terminalInteraction",
  "mcpServer/oauthLogin/completed",
  "mcpServer/startupStatus/updated",
  "model/safetyBuffering/updated",
  "process/exited",
  "process/outputDelta",
  "serverRequest/resolved",
  "skills/changed",
  "thread/archived",
  "thread/compacted",
  "thread/deleted",
  "thread/environment/connected",
  "thread/environment/disconnected",
  "thread/goal/cleared",
  "thread/goal/updated",
  "thread/name/updated",
  "thread/realtime/closed",
  "thread/realtime/error",
  "thread/realtime/itemAdded",
  "thread/realtime/outputAudio/delta",
  "thread/realtime/sdp",
  "thread/realtime/started",
  "thread/realtime/transcript/delta",
  "thread/realtime/transcript/done",
  "thread/settings/updated",
  "thread/unarchived",
  "windows/worldWritableWarning",
  "windowsSandbox/setupCompleted",
] as const);

type ReadOnlyShadowMethod = typeof APP_SERVER_SHADOW_READ_ONLY_METHODS[number];
type ShadowNotificationMethod = typeof APP_SERVER_SHADOW_NOTIFICATION_METHODS[number];
type PendingWatchTransition = Readonly<
  | { kind: "watch"; watchId: string; requestedPath: string }
  | { kind: "unwatch"; watchId: string }
>;

export const APP_SERVER_SHADOW_COVERAGE_DIMENSIONS = Object.freeze([
  "thread", "turn", "item", "tool", "diff", "plan",
] as const);

export type AppServerShadowCoverageDimension = typeof APP_SERVER_SHADOW_COVERAGE_DIMENSIONS[number];
export type AppServerShadowCoverageCounts = Record<AppServerShadowCoverageDimension, number>;

export interface AppServerShadowCoverage {
  exec: AppServerShadowCoverageCounts;
  shadow: AppServerShadowCoverageCounts;
  missing: AppServerShadowCoverageDimension[];
  unexpected: AppServerShadowCoverageDimension[];
  complete: boolean;
}

export interface AppServerShadowNotificationDispositionAudit {
  readonly schemaMethodCount: number;
  readonly supportedCount: number;
  readonly rejectedCount: number;
  readonly missing: readonly string[];
  readonly unexpected: readonly string[];
  readonly overlap: readonly string[];
  readonly complete: boolean;
}

export interface AppServerSchemaFileGateInput {
  observedCodexVersion: string;
  observedCodexExecutableSha256: string;
  combinedSchemaPath: string;
  v2SchemaPath: string;
}

export interface VerifiedAppServerSchemaFiles {
  identity: AppServerProtocolIdentity;
  generator: AppServerSchemaGeneratorIdentity;
  combinedSchemaBytes: number;
  v2SchemaBytes: number;
  v2SchemaObservedRawSha256: string;
}

export interface AppServerThreadProjection {
  readonly id: string;
  readonly sessionId: string;
  readonly cwd: string;
  readonly cliVersion: string;
  readonly modelProvider: string;
  readonly preview: string;
  readonly source: string;
  readonly status: "notLoaded" | "idle" | "systemError" | "active";
  readonly ephemeral: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly turnCount: number;
  readonly turns: readonly AppServerTurnProjection[];
}

export type AppServerThreadItemType =
  | "userMessage" | "hookPrompt" | "agentMessage" | "plan" | "reasoning"
  | "commandExecution" | "fileChange" | "mcpToolCall" | "dynamicToolCall"
  | "collabAgentToolCall" | "subAgentActivity" | "webSearch" | "imageView"
  | "sleep" | "imageGeneration" | "enteredReviewMode" | "exitedReviewMode"
  | "contextCompaction";

export interface AppServerThreadItemProjection {
  readonly id: string;
  readonly type: AppServerThreadItemType;
  readonly text: string | null;
}

export interface AppServerTurnProjection {
  readonly id: string;
  readonly status: "completed" | "interrupted" | "failed" | "inProgress";
  readonly itemCount: number;
  readonly items: readonly AppServerThreadItemProjection[];
  readonly toolItems: number;
  readonly diffItems: number;
  readonly planItems: number;
}

export interface AppServerModelProjection {
  readonly id: string;
  readonly model: string;
  readonly displayName: string;
  readonly description: string;
  readonly hidden: boolean;
  readonly isDefault: boolean;
  readonly defaultReasoningEffort: string;
  readonly supportedReasoningEfforts: readonly string[];
}

export interface AppServerFsDirectoryEntryProjection {
  readonly fileName: string;
  readonly isDirectory: boolean;
  readonly isFile: boolean;
}

export interface AppServerShadowInternalEvent {
  readonly canonicalEvent: Readonly<CanonicalEvent>;
  readonly shadowOnly: true;
  readonly mayDriveSideEffects: false;
  readonly mayCompleteMission: false;
}

export interface AppServerTokenUsageBreakdownProjection {
  readonly cacheWriteInputTokens: number;
  readonly cachedInputTokens: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningOutputTokens: number;
  readonly totalTokens: number;
}

export type AppServerShadowInternalSnapshot =
  | Readonly<{
    kind: "THREAD_CLOSED_SNAPSHOT";
    threadId: string;
    shadowOnly: true;
    mayDriveSideEffects: false;
    mayCompleteMission: false;
  }>
  | Readonly<{
    kind: "TURN_MODERATION_METADATA_SNAPSHOT";
    threadId: string;
    turnId: string;
    metadataCanonicalJson: string;
    sha256: string;
    shadowOnly: true;
    mayDriveSideEffects: false;
    mayCompleteMission: false;
  }>
  | Readonly<{
    kind: "REMOTE_CONTROL_STATUS_SNAPSHOT";
    environmentId: string | null;
    installationId: string;
    serverName: string;
    status: "disabled" | "connecting" | "connected" | "errored";
    shadowOnly: true;
    mayDriveSideEffects: false;
    mayCompleteMission: false;
  }>
  | Readonly<{
    kind: "THREAD_TOKEN_USAGE_SNAPSHOT";
    threadId: string;
    turnId: string;
    last: AppServerTokenUsageBreakdownProjection;
    total: AppServerTokenUsageBreakdownProjection;
    modelContextWindow: number | null;
    shadowOnly: true;
    mayDriveSideEffects: false;
    mayCompleteMission: false;
  }>
  | Readonly<{
    kind: "WARNING_SNAPSHOT";
    message: string;
    threadId: string | null;
    shadowOnly: true;
    mayDriveSideEffects: false;
    mayCompleteMission: false;
  }>
  | Readonly<{
    kind: "TURN_ERROR_SNAPSHOT";
    threadId: string;
    turnId: string;
    message: string;
    additionalDetails: string | null;
    code: string | null;
    httpStatusCode: number | null;
    turnKind: "review" | "compact" | null;
    willRetry: boolean;
    shadowOnly: true;
    mayDriveSideEffects: false;
    mayCompleteMission: false;
  }>
  | Readonly<{
    kind: "MODEL_REROUTE_SNAPSHOT";
    threadId: string;
    turnId: string;
    fromModel: string;
    toModel: string;
    reason: "highRiskCyberActivity";
    shadowOnly: true;
    mayDriveSideEffects: false;
    mayCompleteMission: false;
  }>
  | Readonly<{
    kind: "MODEL_VERIFICATION_SNAPSHOT";
    threadId: string;
    turnId: string;
    verifications: readonly "trustedAccessForCyber"[];
    shadowOnly: true;
    mayDriveSideEffects: false;
    mayCompleteMission: false;
  }>
  | Readonly<{
    kind: "THREAD_STATUS_SNAPSHOT";
    threadId: string;
    status: "notLoaded" | "idle" | "systemError" | "active";
    activeFlags: readonly ("waitingOnApproval" | "waitingOnUserInput")[];
    shadowOnly: true;
    mayDriveSideEffects: false;
    mayCompleteMission: false;
  }>
  | Readonly<{
    kind: "TURN_DIFF_SNAPSHOT";
    threadId: string;
    turnId: string;
    diff: string;
    sha256: string;
    shadowOnly: true;
    mayDriveSideEffects: false;
    mayCompleteMission: false;
  }>
  | Readonly<{
    kind: "TURN_PLAN_SNAPSHOT";
    threadId: string;
    turnId: string;
    explanation: string | null;
    plan: readonly Readonly<{ step: string; status: "pending" | "inProgress" | "completed" }>[];
    shadowOnly: true;
    mayDriveSideEffects: false;
    mayCompleteMission: false;
  }>
  | Readonly<{
    kind: "ITEM_DELTA_SNAPSHOT";
    channel: "agentMessage" | "plan" | "commandExecutionOutput" | "fileChangeOutput"
      | "reasoningText" | "reasoningSummaryText";
    threadId: string;
    turnId: string;
    itemId: string;
    delta: string;
    contentIndex: number | null;
    summaryIndex: number | null;
    shadowOnly: true;
    mayDriveSideEffects: false;
    mayCompleteMission: false;
  }>
  | Readonly<{
    kind: "ITEM_PATCH_SNAPSHOT";
    threadId: string;
    turnId: string;
    itemId: string;
    changes: readonly Readonly<{
      diff: string;
      kind: "add" | "delete" | "update";
      movePath: string | null;
      path: string;
    }>[];
    shadowOnly: true;
    mayDriveSideEffects: false;
    mayCompleteMission: false;
  }>
  | Readonly<{
    kind: "ITEM_TOOL_PROGRESS_SNAPSHOT";
    threadId: string;
    turnId: string;
    itemId: string;
    message: string;
    shadowOnly: true;
    mayDriveSideEffects: false;
    mayCompleteMission: false;
  }>
  | Readonly<{
    kind: "ITEM_REASONING_SUMMARY_PART_SNAPSHOT";
    threadId: string;
    turnId: string;
    itemId: string;
    summaryIndex: number;
    shadowOnly: true;
    mayDriveSideEffects: false;
    mayCompleteMission: false;
  }>;

export const MAX_APP_SERVER_SHADOW_FILE_BYTES = 8 * 1024 * 1024;

export type AppServerShadowProjectedResult =
  | Readonly<{
    kind: "thread_list";
    threads: readonly AppServerThreadProjection[];
    nextCursor: string | null;
    backwardsCursor: string | null;
  }>
  | Readonly<{
    kind: "thread_loaded_list";
    threadIds: readonly string[];
    nextCursor: string | null;
  }>
  | Readonly<{ kind: "thread_read"; thread: AppServerThreadProjection }>
  | Readonly<{
    kind: "model_list";
    models: readonly AppServerModelProjection[];
    nextCursor: string | null;
  }>
  | Readonly<{
    kind: "fs_read_file";
    dataBase64: string;
    byteLength: number;
    sha256: string;
  }>
  | Readonly<{
    kind: "fs_metadata";
    createdAtMs: number;
    modifiedAtMs: number;
    isDirectory: boolean;
    isFile: boolean;
    isSymlink: boolean;
  }>
  | Readonly<{ kind: "fs_directory"; entries: readonly AppServerFsDirectoryEntryProjection[] }>
  | Readonly<{ kind: "fs_watch"; path: string }>
  | Readonly<{ kind: "fs_unwatch" }>;

const READ_ONLY_METHOD_SET: ReadonlySet<string> = new Set(APP_SERVER_SHADOW_READ_ONLY_METHODS);
const NOTIFICATION_METHOD_SET: ReadonlySet<string> = new Set(APP_SERVER_SHADOW_NOTIFICATION_METHODS);
const THREAD_STATUS_SET: ReadonlySet<string> = new Set(["notLoaded", "idle", "systemError", "active"]);
const TURN_STATUS_SET: ReadonlySet<string> = new Set(["completed", "interrupted", "failed", "inProgress"]);
const SESSION_SOURCE_SET: ReadonlySet<string> = new Set(["cli", "vscode", "exec", "appServer", "unknown"]);
const THREAD_SOURCE_KIND_SET: ReadonlySet<string> = new Set([
  "cli", "vscode", "exec", "appServer", "subAgent", "subAgentReview", "subAgentCompact",
  "subAgentThreadSpawn", "subAgentOther", "unknown",
]);
const THREAD_SORT_KEY_SET: ReadonlySet<string> = new Set(["created_at", "updated_at", "recency_at"]);
const SORT_DIRECTION_SET: ReadonlySet<string> = new Set(["asc", "desc"]);
const UINT32_MAX = 0xffff_ffff;
const CANONICAL_LIFECYCLE_NOTIFICATION_SET: ReadonlySet<ShadowNotificationMethod> = new Set([
  "thread/started", "turn/started", "turn/completed", "item/started", "item/completed",
]);
const APP_SERVER_TOOL_ITEM_TYPE_SET: ReadonlySet<string> = new Set([
  "commandExecution", "mcpToolCall", "dynamicToolCall",
]);
const APP_SERVER_THREAD_ITEM_TYPE_SET: ReadonlySet<string> = new Set([
  "userMessage", "hookPrompt", "agentMessage", "plan", "reasoning", "commandExecution",
  "fileChange", "mcpToolCall", "dynamicToolCall", "collabAgentToolCall", "subAgentActivity",
  "webSearch", "imageView", "sleep", "imageGeneration", "enteredReviewMode",
  "exitedReviewMode", "contextCompaction",
]);
const APP_SERVER_SIDE_EFFECT_ITEM_TYPE_SET: ReadonlySet<string> = new Set([
  "commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "collabAgentToolCall",
  "subAgentActivity", "webSearch", "imageView", "sleep", "imageGeneration",
]);
const COMMAND_EXECUTION_STATUS_SET: ReadonlySet<string> = new Set([
  "inProgress", "completed", "failed", "declined",
]);
const TOOL_CALL_STATUS_SET: ReadonlySet<string> = new Set(["inProgress", "completed", "failed"]);
const TURN_PLAN_STEP_STATUS_SET: ReadonlySet<string> = new Set(["pending", "inProgress", "completed"]);
const PATCH_CHANGE_KIND_SET: ReadonlySet<string> = new Set(["add", "delete", "update"]);
const ITEM_CORRELATED_NOTIFICATION_SET: ReadonlySet<ShadowNotificationMethod> = new Set([
  "item/agentMessage/delta",
  "item/plan/delta",
  "item/commandExecution/outputDelta",
  "item/fileChange/outputDelta",
  "item/fileChange/patchUpdated",
  "item/mcpToolCall/progress",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/summaryPartAdded",
  "item/reasoning/textDelta",
]);
const ITEM_DELTA_CHANNEL_BY_METHOD = Object.freeze({
  "item/agentMessage/delta": "agentMessage",
  "item/plan/delta": "plan",
  "item/commandExecution/outputDelta": "commandExecutionOutput",
  "item/fileChange/outputDelta": "fileChangeOutput",
  "item/reasoning/textDelta": "reasoningText",
  "item/reasoning/summaryTextDelta": "reasoningSummaryText",
} as const);
const TURN_CORRELATED_DIAGNOSTIC_NOTIFICATION_SET: ReadonlySet<ShadowNotificationMethod> = new Set([
  "error", "model/rerouted", "model/verification",
]);
const TURN_CORRELATED_USAGE_NOTIFICATION_SET: ReadonlySet<ShadowNotificationMethod> = new Set([
  "thread/tokenUsage/updated",
]);
const TURN_CORRELATED_MODERATION_NOTIFICATION_SET: ReadonlySet<ShadowNotificationMethod> = new Set([
  "turn/moderationMetadata",
]);
const REMOTE_CONTROL_CONNECTION_STATUS_SET: ReadonlySet<string> = new Set([
  "disabled", "connecting", "connected", "errored",
]);
const CODEX_ERROR_CODE_SET: ReadonlySet<string> = new Set([
  "contextWindowExceeded", "sessionBudgetExceeded", "usageLimitExceeded", "serverOverloaded",
  "cyberPolicy", "internalServerError", "unauthorized", "badRequest", "threadRollbackFailed",
  "sandboxError", "other",
]);
const CODEX_HTTP_ERROR_CODE_SET: ReadonlySet<string> = new Set([
  "httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected",
  "responseTooManyFailedAttempts",
]);
const NON_STEERABLE_TURN_KIND_SET: ReadonlySet<string> = new Set(["review", "compact"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function requiredString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function nestedId(record: Record<string, unknown>, key: string): string | null {
  const nested = record[key];
  return isRecord(nested) ? requiredString(nested, "id") : null;
}

function stringField(record: Record<string, unknown>, key: string, nonEmpty = false): string {
  const value = record[key];
  if (typeof value !== "string" || (nonEmpty && value.length === 0)) {
    throw new Error(`${key} must be ${nonEmpty ? "a non-empty " : "a "}string`);
  }
  return value;
}

function booleanField(record: Record<string, unknown>, key: string): boolean {
  const value = record[key];
  if (typeof value !== "boolean") throw new Error(`${key} must be a boolean`);
  return value;
}

function integerField(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (!Number.isSafeInteger(value)) throw new Error(`${key} must be a safe integer`);
  return value as number;
}

function arrayField(record: Record<string, unknown>, key: string): unknown[] {
  const value = record[key];
  if (!Array.isArray(value)) throw new Error(`${key} must be an array`);
  return value;
}

function recordField(record: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = record[key];
  if (!isRecord(value)) throw new Error(`${key} must be an object`);
  return value;
}

function nullableCursor(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new Error(`${key} must be a string or null`);
  return value;
}

function assertOnlyKeys(record: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  const unexpected = Object.keys(record).filter(key => !allowedSet.has(key));
  if (unexpected.length > 0) throw new Error(`unexpected request param: ${unexpected.sort().join(", ")}`);
}

function copyOptionalNullableString(
  source: Record<string, unknown>, target: Record<string, unknown>, key: string,
): void {
  if (!Object.prototype.hasOwnProperty.call(source, key)) return;
  const value = source[key];
  if (value !== null && typeof value !== "string") throw new Error(`${key} must be a string or null`);
  target[key] = value;
}

function copyOptionalNullableBoolean(
  source: Record<string, unknown>, target: Record<string, unknown>, key: string,
): void {
  if (!Object.prototype.hasOwnProperty.call(source, key)) return;
  const value = source[key];
  if (value !== null && typeof value !== "boolean") throw new Error(`${key} must be a boolean or null`);
  target[key] = value;
}

function copyOptionalUint32(
  source: Record<string, unknown>, target: Record<string, unknown>, key: string,
): void {
  if (!Object.prototype.hasOwnProperty.call(source, key)) return;
  const value = source[key];
  if (value !== null && (!Number.isInteger(value) || (value as number) < 0 || (value as number) > UINT32_MAX)) {
    throw new Error(`${key} must be a uint32 or null`);
  }
  target[key] = value;
}

function copyOptionalStringArray(
  source: Record<string, unknown>, target: Record<string, unknown>, key: string,
  allowedValues?: ReadonlySet<string>,
): void {
  if (!Object.prototype.hasOwnProperty.call(source, key)) return;
  const value = source[key];
  if (value === null) {
    target[key] = null;
    return;
  }
  if (!Array.isArray(value) || !value.every(item => typeof item === "string"
    && (!allowedValues || allowedValues.has(item)))) {
    throw new Error(`${key} must be an array of pinned strings or null`);
  }
  target[key] = Object.freeze([...value]);
}

function absolutePath(value: unknown, key = "path"): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")
    || (!win32.isAbsolute(value) && !posix.isAbsolute(value))) {
    throw new Error(`${key} must be a non-empty absolute path`);
  }
  return value;
}

function nonEmptyIdentifier(value: unknown, key: string): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw new Error(`${key} must be a non-empty string`);
  }
  return value;
}

function decodeReadOnlyRequestParams(
  method: ReadOnlyShadowMethod,
  params: Record<string, unknown>,
): Readonly<Record<string, unknown>> {
  const normalized: Record<string, unknown> = {};
  if (method === "thread/list") {
    const keys = ["useStateDbOnly", "archived", "cursor", "cwd", "isPinned", "limit", "modelProviders",
      "sourceKinds", "searchTerm", "sortDirection", "sortKey"] as const;
    assertOnlyKeys(params, keys);
    if (Object.prototype.hasOwnProperty.call(params, "useStateDbOnly")) {
      if (typeof params.useStateDbOnly !== "boolean") throw new Error("useStateDbOnly must be a boolean");
      normalized.useStateDbOnly = params.useStateDbOnly;
    }
    copyOptionalNullableBoolean(params, normalized, "archived");
    copyOptionalNullableString(params, normalized, "cursor");
    if (Object.prototype.hasOwnProperty.call(params, "cwd")) {
      const cwd = params.cwd;
      if (cwd === null || typeof cwd === "string") normalized.cwd = cwd;
      else if (Array.isArray(cwd) && cwd.every(item => typeof item === "string")) {
        normalized.cwd = Object.freeze([...cwd]);
      } else throw new Error("cwd must be a string, string array, or null");
    }
    copyOptionalNullableBoolean(params, normalized, "isPinned");
    copyOptionalUint32(params, normalized, "limit");
    copyOptionalStringArray(params, normalized, "modelProviders");
    copyOptionalStringArray(params, normalized, "sourceKinds", THREAD_SOURCE_KIND_SET);
    copyOptionalNullableString(params, normalized, "searchTerm");
    for (const [key, allowed] of [["sortDirection", SORT_DIRECTION_SET], ["sortKey", THREAD_SORT_KEY_SET]] as const) {
      if (!Object.prototype.hasOwnProperty.call(params, key)) continue;
      const value = params[key];
      if (value !== null && (typeof value !== "string" || !allowed.has(value))) {
        throw new Error(`${key} does not match the pinned enum`);
      }
      normalized[key] = value;
    }
    return Object.freeze(normalized);
  }
  if (method === "thread/loaded/list") {
    assertOnlyKeys(params, ["cursor", "limit"]);
    copyOptionalNullableString(params, normalized, "cursor");
    copyOptionalUint32(params, normalized, "limit");
    return Object.freeze(normalized);
  }
  if (method === "thread/read") {
    assertOnlyKeys(params, ["includeTurns", "threadId"]);
    normalized.threadId = nonEmptyIdentifier(params.threadId, "threadId");
    if (Object.prototype.hasOwnProperty.call(params, "includeTurns")) {
      if (typeof params.includeTurns !== "boolean") throw new Error("includeTurns must be a boolean");
      normalized.includeTurns = params.includeTurns;
    }
    return Object.freeze(normalized);
  }
  if (method === "model/list") {
    assertOnlyKeys(params, ["cursor", "includeHidden", "limit"]);
    copyOptionalNullableString(params, normalized, "cursor");
    copyOptionalNullableBoolean(params, normalized, "includeHidden");
    copyOptionalUint32(params, normalized, "limit");
    return Object.freeze(normalized);
  }
  if (method === "fs/readFile" || method === "fs/getMetadata" || method === "fs/readDirectory") {
    assertOnlyKeys(params, ["path"]);
    normalized.path = absolutePath(params.path);
    return Object.freeze(normalized);
  }
  if (method === "fs/watch") {
    assertOnlyKeys(params, ["path", "watchId"]);
    normalized.path = absolutePath(params.path);
    normalized.watchId = nonEmptyIdentifier(params.watchId, "watchId");
    return Object.freeze(normalized);
  }
  if (method === "fs/unwatch") {
    assertOnlyKeys(params, ["watchId"]);
    normalized.watchId = nonEmptyIdentifier(params.watchId, "watchId");
    return Object.freeze(normalized);
  }
  throw new Error(`fixed request decoder is not installed for ${method}`);
}

function projectSessionSource(value: unknown): string {
  if (typeof value === "string" && SESSION_SOURCE_SET.has(value)) return value;
  if (!isRecord(value)) throw new Error("source must match SessionSource");
  if (typeof value.custom === "string") return `custom:${value.custom}`;
  if (Object.prototype.hasOwnProperty.call(value, "subAgent") && value.subAgent !== null) return "subAgent";
  throw new Error("source must match SessionSource");
}

function projectPinnedThreadStatus(value: unknown): Readonly<{
  status: AppServerThreadProjection["status"];
  activeFlags: readonly ("waitingOnApproval" | "waitingOnUserInput")[];
}> {
  if (!isRecord(value)) throw new Error("thread status must be an object");
  const statusType = stringField(value, "type", true);
  if (!THREAD_STATUS_SET.has(statusType)) throw new Error("thread status is not supported by the pinned schema");
  if (statusType !== "active") {
    return Object.freeze({
      status: statusType as Exclude<AppServerThreadProjection["status"], "active">,
      activeFlags: Object.freeze([]),
    });
  }
  const activeFlags = arrayField(value, "activeFlags");
  if (!activeFlags.every(flag => flag === "waitingOnApproval" || flag === "waitingOnUserInput")) {
    throw new Error("activeFlags do not match the pinned schema");
  }
  return Object.freeze({
    status: "active" as const,
    activeFlags: Object.freeze([...activeFlags] as ("waitingOnApproval" | "waitingOnUserInput")[]),
  });
}

function projectCodexErrorInfo(value: unknown): Readonly<{
  code: string | null;
  httpStatusCode: number | null;
  turnKind: "review" | "compact" | null;
}> {
  if (value === undefined || value === null) {
    return Object.freeze({ code: null, httpStatusCode: null, turnKind: null });
  }
  if (typeof value === "string") {
    if (!CODEX_ERROR_CODE_SET.has(value)) throw new Error("codexErrorInfo string is not pinned");
    return Object.freeze({ code: value, httpStatusCode: null, turnKind: null });
  }
  if (!isRecord(value)) throw new Error("codexErrorInfo must match the pinned schema");
  const keys = Object.keys(value);
  if (keys.length !== 1) throw new Error("codexErrorInfo object must have exactly one pinned variant");
  const code = keys[0]!;
  const detail = recordField(value, code);
  if (CODEX_HTTP_ERROR_CODE_SET.has(code)) {
    const statusValue = detail.httpStatusCode;
    if (statusValue !== undefined && statusValue !== null
      && (!Number.isInteger(statusValue) || (statusValue as number) < 0 || (statusValue as number) > 65_535)) {
      throw new Error("codexErrorInfo httpStatusCode must be a uint16 or null");
    }
    return Object.freeze({
      code,
      httpStatusCode: statusValue === undefined ? null : statusValue as number | null,
      turnKind: null,
    });
  }
  if (code === "activeTurnNotSteerable") {
    const turnKind = stringField(detail, "turnKind", true);
    if (!NON_STEERABLE_TURN_KIND_SET.has(turnKind)) {
      throw new Error("activeTurnNotSteerable turnKind is not pinned");
    }
    return Object.freeze({
      code,
      httpStatusCode: null,
      turnKind: turnKind as "review" | "compact",
    });
  }
  throw new Error("codexErrorInfo object variant is not pinned");
}

function projectTokenUsageBreakdown(
  value: unknown,
  key: string,
): AppServerTokenUsageBreakdownProjection {
  if (!isRecord(value)) throw new Error(`${key} token usage must be an object`);
  const cacheWriteInputTokens = value.cacheWriteInputTokens === undefined
    ? 0
    : integerField(value, "cacheWriteInputTokens");
  return Object.freeze({
    cacheWriteInputTokens,
    cachedInputTokens: integerField(value, "cachedInputTokens"),
    inputTokens: integerField(value, "inputTokens"),
    outputTokens: integerField(value, "outputTokens"),
    reasoningOutputTokens: integerField(value, "reasoningOutputTokens"),
    totalTokens: integerField(value, "totalTokens"),
  });
}

function projectThread(value: unknown): AppServerThreadProjection {
  if (!isRecord(value)) throw new Error("thread must be an object");
  const status = projectPinnedThreadStatus(value.status);
  const turns = arrayField(value, "turns").map(turn => {
    if (!isRecord(turn)) throw new Error("turn must be an object");
    const id = stringField(turn, "id", true);
    const items = arrayField(turn, "items").map(item => {
      if (!isRecord(item)) throw new Error("thread item must be an object");
      const itemId = stringField(item, "id", true);
      const itemType = stringField(item, "type", true);
      if (!APP_SERVER_THREAD_ITEM_TYPE_SET.has(itemType)) {
        throw new Error("thread item type is not supported by the pinned schema");
      }
      const text = itemType === "agentMessage" ? stringField(item, "text") : null;
      return Object.freeze({
        id: itemId,
        type: itemType as AppServerThreadItemType,
        text,
      });
    });
    const turnStatus = stringField(turn, "status", true);
    if (!TURN_STATUS_SET.has(turnStatus)) throw new Error("turn status is not supported by the pinned schema");
    return Object.freeze({
      id,
      status: turnStatus as AppServerTurnProjection["status"],
      itemCount: items.length,
      items: Object.freeze(items),
      toolItems: items.filter(item => APP_SERVER_SIDE_EFFECT_ITEM_TYPE_SET.has(item.type)).length,
      diffItems: items.filter(item => item.type === "fileChange").length,
      planItems: items.filter(item => item.type === "plan").length,
    });
  });
  return Object.freeze({
    id: stringField(value, "id", true),
    sessionId: stringField(value, "sessionId", true),
    cwd: stringField(value, "cwd", true),
    cliVersion: stringField(value, "cliVersion", true),
    modelProvider: stringField(value, "modelProvider", true),
    preview: stringField(value, "preview"),
    source: projectSessionSource(value.source),
    status: status.status,
    ephemeral: booleanField(value, "ephemeral"),
    createdAt: integerField(value, "createdAt"),
    updatedAt: integerField(value, "updatedAt"),
    turnCount: turns.length,
    turns: Object.freeze(turns),
  });
}

function projectModel(value: unknown): AppServerModelProjection {
  if (!isRecord(value)) throw new Error("model must be an object");
  const efforts = arrayField(value, "supportedReasoningEfforts").map(option => {
    if (!isRecord(option)) throw new Error("supportedReasoningEfforts item must be an object");
    stringField(option, "description");
    return stringField(option, "reasoningEffort", true);
  });
  return Object.freeze({
    id: stringField(value, "id", true),
    model: stringField(value, "model", true),
    displayName: stringField(value, "displayName"),
    description: stringField(value, "description"),
    hidden: booleanField(value, "hidden"),
    isDefault: booleanField(value, "isDefault"),
    defaultReasoningEffort: stringField(value, "defaultReasoningEffort", true),
    supportedReasoningEfforts: Object.freeze(efforts),
  });
}

function projectReadFile(value: Record<string, unknown>): Extract<AppServerShadowProjectedResult, { kind: "fs_read_file" }> {
  const dataBase64 = stringField(value, "dataBase64");
  const maxEncodedLength = Math.ceil(MAX_APP_SERVER_SHADOW_FILE_BYTES / 3) * 4;
  if (dataBase64.length > maxEncodedLength) throw new Error("dataBase64 exceeds the bounded shadow file limit");
  const bytes = Buffer.from(dataBase64, "base64");
  if (bytes.toString("base64") !== dataBase64) throw new Error("dataBase64 must be canonical base64");
  if (bytes.byteLength > MAX_APP_SERVER_SHADOW_FILE_BYTES) throw new Error("decoded file exceeds the bounded shadow file limit");
  return Object.freeze({
    kind: "fs_read_file",
    dataBase64,
    byteLength: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
}

function projectDirectoryEntry(value: unknown): AppServerFsDirectoryEntryProjection {
  if (!isRecord(value)) throw new Error("directory entry must be an object");
  const fileName = stringField(value, "fileName", true);
  if (fileName === "." || fileName === ".." || fileName.includes("/") || fileName.includes("\\")
    || fileName.includes("\0")) {
    throw new Error("fileName must be a direct child name");
  }
  return Object.freeze({
    fileName,
    isDirectory: booleanField(value, "isDirectory"),
    isFile: booleanField(value, "isFile"),
  });
}

function decodeReadOnlyResult(method: ReadOnlyShadowMethod, value: unknown): AppServerShadowProjectedResult {
  if (!isRecord(value)) throw new Error("result must be an object");
  if (method === "thread/list") {
    return Object.freeze({
      kind: "thread_list",
      threads: Object.freeze(arrayField(value, "data").map(projectThread)),
      nextCursor: nullableCursor(value, "nextCursor"),
      backwardsCursor: nullableCursor(value, "backwardsCursor"),
    });
  }
  if (method === "thread/loaded/list") {
    const threadIds = arrayField(value, "data").map((threadId, index) =>
      nonEmptyIdentifier(threadId, `data[${index}]`));
    if (new Set(threadIds).size !== threadIds.length) {
      throw new Error("data must not contain duplicate loaded thread ids");
    }
    return Object.freeze({
      kind: "thread_loaded_list",
      threadIds: Object.freeze(threadIds),
      nextCursor: nullableCursor(value, "nextCursor"),
    });
  }
  if (method === "thread/read") {
    return Object.freeze({ kind: "thread_read", thread: projectThread(value.thread) });
  }
  if (method === "model/list") {
    return Object.freeze({
      kind: "model_list",
      models: Object.freeze(arrayField(value, "data").map(projectModel)),
      nextCursor: nullableCursor(value, "nextCursor"),
    });
  }
  if (method === "fs/readFile") return projectReadFile(value);
  if (method === "fs/getMetadata") {
    return Object.freeze({
      kind: "fs_metadata",
      createdAtMs: integerField(value, "createdAtMs"),
      modifiedAtMs: integerField(value, "modifiedAtMs"),
      isDirectory: booleanField(value, "isDirectory"),
      isFile: booleanField(value, "isFile"),
      isSymlink: booleanField(value, "isSymlink"),
    });
  }
  if (method === "fs/readDirectory") {
    return Object.freeze({
      kind: "fs_directory",
      entries: Object.freeze(arrayField(value, "entries").map(projectDirectoryEntry)),
    });
  }
  if (method === "fs/watch") {
    return Object.freeze({ kind: "fs_watch", path: absolutePath(value.path) });
  }
  if (method === "fs/unwatch") return Object.freeze({ kind: "fs_unwatch" });
  throw new Error(`fixed response decoder is not installed for ${method}`);
}

function projectCanonicalLifecycle(
  method: ShadowNotificationMethod,
  params: Readonly<Record<string, unknown>>,
  observedAt: string,
): AppServerShadowInternalEvent | null {
  if (!CANONICAL_LIFECYCLE_NOTIFICATION_SET.has(method)) return null;
  const threadId = method === "thread/started"
    ? nestedId(params, "thread") ?? undefined
    : requiredString(params, "threadId") ?? undefined;
  const turnId = method === "turn/started" || method === "turn/completed"
    ? nestedId(params, "turn") ?? undefined
    : method === "item/started" || method === "item/completed"
      ? requiredString(params, "turnId") ?? undefined
      : undefined;
  const itemId = method === "item/started" || method === "item/completed"
    ? nestedId(params, "item") ?? undefined
    : undefined;
  const item = method === "item/started" || method === "item/completed"
    ? recordField(params, "item")
    : undefined;
  const itemType = item ? requiredString(item, "type") : null;
  const isToolItem = itemType ? APP_SERVER_TOOL_ITEM_TYPE_SET.has(itemType) : false;
  if (isToolItem) validatePinnedToolItem(item!);
  const kind: CanonicalEvent["kind"] = method === "thread/started" ? "THREAD_STARTED"
    : method === "turn/started" ? "TURN_STARTED"
      : method === "turn/completed" ? "TURN_COMPLETED"
        : method === "item/started" ? (isToolItem ? "TOOL_CALL_STARTED" : "ITEM_STARTED")
          : isToolItem ? "TOOL_RESULT_COMPLETED" : "ITEM_COMPLETED";
  const canonicalEvent = createCanonicalEvent({
    kind,
    authority: "source_lifecycle",
    source: "app_server",
    sourceEventType: method,
    threadId,
    turnId,
    itemId,
    ...(isToolItem ? { toolCallId: itemId } : {}),
    observedAt,
    payload: params,
  });
  return Object.freeze({
    canonicalEvent,
    shadowOnly: true,
    mayDriveSideEffects: false,
    mayCompleteMission: false,
  });
}

function validatePinnedToolItem(item: Record<string, unknown>): void {
  const type = stringField(item, "type", true);
  const status = stringField(item, "status", true);
  if (type === "commandExecution") {
    stringField(item, "command");
    arrayField(item, "commandActions");
    stringField(item, "cwd");
    if (!COMMAND_EXECUTION_STATUS_SET.has(status)) throw new Error("commandExecution status is not pinned");
    return;
  }
  if (type === "mcpToolCall") {
    if (!Object.prototype.hasOwnProperty.call(item, "arguments")) throw new Error("mcpToolCall arguments are required");
    stringField(item, "server");
    stringField(item, "tool");
    if (!TOOL_CALL_STATUS_SET.has(status)) throw new Error("mcpToolCall status is not pinned");
    return;
  }
  if (type === "dynamicToolCall") {
    if (!Object.prototype.hasOwnProperty.call(item, "arguments")) throw new Error("dynamicToolCall arguments are required");
    stringField(item, "tool");
    if (!TOOL_CALL_STATUS_SET.has(status)) throw new Error("dynamicToolCall status is not pinned");
    return;
  }
  throw new Error(`unsupported pinned tool item type: ${type}`);
}

function projectShadowSnapshot(
  method: ShadowNotificationMethod,
  params: Readonly<Record<string, unknown>>,
): AppServerShadowInternalSnapshot | null {
  if (method === "thread/closed") {
    return Object.freeze({
      kind: "THREAD_CLOSED_SNAPSHOT" as const,
      threadId: stringField(params, "threadId", true),
      shadowOnly: true as const,
      mayDriveSideEffects: false as const,
      mayCompleteMission: false as const,
    });
  }
  if (method === "remoteControl/status/changed") {
    const environmentIdValue = params.environmentId;
    if (environmentIdValue !== undefined && environmentIdValue !== null
      && (typeof environmentIdValue !== "string" || environmentIdValue.length === 0)) {
      throw new Error("remote-control environmentId must be a non-empty string or null");
    }
    const status = stringField(params, "status", true);
    if (!REMOTE_CONTROL_CONNECTION_STATUS_SET.has(status)) {
      throw new Error("remote-control status is not pinned");
    }
    return Object.freeze({
      kind: "REMOTE_CONTROL_STATUS_SNAPSHOT" as const,
      environmentId: environmentIdValue ?? null,
      installationId: stringField(params, "installationId", true),
      serverName: stringField(params, "serverName", true),
      status: status as "disabled" | "connecting" | "connected" | "errored",
      shadowOnly: true as const,
      mayDriveSideEffects: false as const,
      mayCompleteMission: false as const,
    });
  }
  if (method === "warning") {
    const threadIdValue = params.threadId;
    if (threadIdValue !== undefined && threadIdValue !== null
      && (typeof threadIdValue !== "string" || threadIdValue.length === 0)) {
      throw new Error("warning threadId must be a non-empty string or null");
    }
    return Object.freeze({
      kind: "WARNING_SNAPSHOT" as const,
      message: stringField(params, "message"),
      threadId: threadIdValue ?? null,
      shadowOnly: true as const,
      mayDriveSideEffects: false as const,
      mayCompleteMission: false as const,
    });
  }
  if (method === "thread/status/changed") {
    const status = projectPinnedThreadStatus(params.status);
    return Object.freeze({
      kind: "THREAD_STATUS_SNAPSHOT" as const,
      threadId: stringField(params, "threadId", true),
      status: status.status,
      activeFlags: status.activeFlags,
      shadowOnly: true as const,
      mayDriveSideEffects: false as const,
      mayCompleteMission: false as const,
    });
  }
  if (method !== "turn/diff/updated" && method !== "turn/plan/updated"
    && !ITEM_CORRELATED_NOTIFICATION_SET.has(method)
    && !TURN_CORRELATED_DIAGNOSTIC_NOTIFICATION_SET.has(method)
    && !TURN_CORRELATED_USAGE_NOTIFICATION_SET.has(method)
    && !TURN_CORRELATED_MODERATION_NOTIFICATION_SET.has(method)) return null;
  const threadId = stringField(params, "threadId", true);
  const turnId = stringField(params, "turnId", true);
  const common = {
    threadId,
    turnId,
    shadowOnly: true as const,
    mayDriveSideEffects: false as const,
    mayCompleteMission: false as const,
  };
  if (method === "turn/moderationMetadata") {
    if (!Object.prototype.hasOwnProperty.call(params, "metadata")) {
      throw new Error("moderation metadata is required");
    }
    const metadataCanonicalJson = canonicalJson(params.metadata);
    return Object.freeze({
      kind: "TURN_MODERATION_METADATA_SNAPSHOT" as const,
      ...common,
      metadataCanonicalJson,
      sha256: sha256(metadataCanonicalJson),
    });
  }
  if (method === "thread/tokenUsage/updated") {
    const tokenUsage = recordField(params, "tokenUsage");
    const contextWindowValue = tokenUsage.modelContextWindow;
    if (contextWindowValue !== undefined && contextWindowValue !== null
      && !Number.isSafeInteger(contextWindowValue)) {
      throw new Error("modelContextWindow must be a safe integer or null");
    }
    return Object.freeze({
      kind: "THREAD_TOKEN_USAGE_SNAPSHOT" as const,
      ...common,
      last: projectTokenUsageBreakdown(tokenUsage.last, "last"),
      total: projectTokenUsageBreakdown(tokenUsage.total, "total"),
      modelContextWindow: contextWindowValue === undefined ? null : contextWindowValue as number | null,
    });
  }
  if (method === "error") {
    const error = recordField(params, "error");
    const additionalDetailsValue = error.additionalDetails;
    if (additionalDetailsValue !== undefined && additionalDetailsValue !== null
      && typeof additionalDetailsValue !== "string") {
      throw new Error("additionalDetails must be a string or null");
    }
    const code = projectCodexErrorInfo(error.codexErrorInfo);
    return Object.freeze({
      kind: "TURN_ERROR_SNAPSHOT" as const,
      ...common,
      message: stringField(error, "message"),
      additionalDetails: additionalDetailsValue ?? null,
      code: code.code,
      httpStatusCode: code.httpStatusCode,
      turnKind: code.turnKind,
      willRetry: booleanField(params, "willRetry"),
    });
  }
  if (method === "model/rerouted") {
    const reason = stringField(params, "reason", true);
    if (reason !== "highRiskCyberActivity") throw new Error("model reroute reason is not pinned");
    return Object.freeze({
      kind: "MODEL_REROUTE_SNAPSHOT" as const,
      ...common,
      fromModel: stringField(params, "fromModel"),
      toModel: stringField(params, "toModel"),
      reason: "highRiskCyberActivity" as const,
    });
  }
  if (method === "model/verification") {
    const verifications = arrayField(params, "verifications");
    if (!verifications.every(value => value === "trustedAccessForCyber")) {
      throw new Error("model verification is not pinned");
    }
    return Object.freeze({
      kind: "MODEL_VERIFICATION_SNAPSHOT" as const,
      ...common,
      verifications: Object.freeze([...verifications] as "trustedAccessForCyber"[]),
    });
  }
  if (method === "turn/diff/updated") {
    const diff = stringField(params, "diff");
    return Object.freeze({
      kind: "TURN_DIFF_SNAPSHOT" as const,
      ...common,
      diff,
      sha256: sha256(diff),
    });
  }
  if (method === "turn/plan/updated") {
    const explanationValue = params.explanation;
    if (explanationValue !== undefined && explanationValue !== null && typeof explanationValue !== "string") {
      throw new Error("explanation must be a string or null");
    }
    const plan = Object.freeze(arrayField(params, "plan").map((value, index) => {
      if (!isRecord(value)) throw new Error(`plan[${index}] must be an object`);
      const step = stringField(value, "step");
      const status = stringField(value, "status");
      if (!TURN_PLAN_STEP_STATUS_SET.has(status)) throw new Error(`plan[${index}] status is not pinned`);
      return Object.freeze({ step, status: status as "pending" | "inProgress" | "completed" });
    }));
    return Object.freeze({
      kind: "TURN_PLAN_SNAPSHOT" as const,
      ...common,
      explanation: explanationValue ?? null,
      plan,
    });
  }

  const itemId = stringField(params, "itemId", true);
  const itemCommon = { ...common, itemId };
  if (Object.prototype.hasOwnProperty.call(ITEM_DELTA_CHANNEL_BY_METHOD, method)) {
    const channel = ITEM_DELTA_CHANNEL_BY_METHOD[method as keyof typeof ITEM_DELTA_CHANNEL_BY_METHOD];
    const contentIndex = method === "item/reasoning/textDelta" ? integerField(params, "contentIndex") : null;
    const summaryIndex = method === "item/reasoning/summaryTextDelta" ? integerField(params, "summaryIndex") : null;
    return Object.freeze({
      kind: "ITEM_DELTA_SNAPSHOT" as const,
      channel,
      ...itemCommon,
      delta: stringField(params, "delta"),
      contentIndex,
      summaryIndex,
    });
  }
  if (method === "item/reasoning/summaryPartAdded") {
    return Object.freeze({
      kind: "ITEM_REASONING_SUMMARY_PART_SNAPSHOT" as const,
      ...itemCommon,
      summaryIndex: integerField(params, "summaryIndex"),
    });
  }
  if (method === "item/mcpToolCall/progress") {
    return Object.freeze({
      kind: "ITEM_TOOL_PROGRESS_SNAPSHOT" as const,
      ...itemCommon,
      message: stringField(params, "message"),
    });
  }
  if (method === "item/fileChange/patchUpdated") {
    const changes = Object.freeze(arrayField(params, "changes").map((value, index) => {
      if (!isRecord(value)) throw new Error(`changes[${index}] must be an object`);
      const kindValue = recordField(value, "kind");
      const kind = stringField(kindValue, "type", true);
      if (!PATCH_CHANGE_KIND_SET.has(kind)) throw new Error(`changes[${index}] kind is not pinned`);
      const movePathValue = kindValue.move_path;
      if (movePathValue !== undefined && movePathValue !== null && typeof movePathValue !== "string") {
        throw new Error(`changes[${index}] move_path must be a string or null`);
      }
      return Object.freeze({
        diff: stringField(value, "diff"),
        kind: kind as "add" | "delete" | "update",
        movePath: kind === "update" ? movePathValue ?? null : null,
        path: stringField(value, "path"),
      });
    }));
    return Object.freeze({
      kind: "ITEM_PATCH_SNAPSHOT" as const,
      ...itemCommon,
      changes,
    });
  }
  return null;
}

function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex").toUpperCase();
}

function emptyCoverageCounts(): AppServerShadowCoverageCounts {
  return { thread: 0, turn: 0, item: 0, tool: 0, diff: 0, plan: 0 };
}

function observeExecCoverage(counts: AppServerShadowCoverageCounts, event: CodexJsonEvent): void {
  if (event.type.startsWith("thread.")) counts.thread += 1;
  if (event.type === "turn.started" || event.type === "turn.completed") counts.turn += 1;
  if (event.type.startsWith("item.")) counts.item += 1;
  const itemType = event.item?.type ?? "";
  if (/command_execution|file_change|mcp_tool_call|tool_call|web_search/i.test(itemType)
    || /tool/i.test(event.type)) counts.tool += 1;
  if (/file_change|diff/i.test(itemType) || /diff/i.test(event.type)) counts.diff += 1;
  if (/todo_list|plan/i.test(itemType) || /plan/i.test(event.type)) counts.plan += 1;
}

function observeShadowCoverage(counts: AppServerShadowCoverageCounts, method: string): void {
  if (/^thread\/(?:started|status\/changed|closed)$/.test(method)) counts.thread += 1;
  if (method === "turn/started" || method === "turn/completed") counts.turn += 1;
  if (method.startsWith("item/")) counts.item += 1;
  if (/commandExecution|fileChange|mcpToolCall|\/tool\//i.test(method)) counts.tool += 1;
  if (/diff|fileChange/i.test(method)) counts.diff += 1;
  if (/plan/i.test(method)) counts.plan += 1;
}

export function auditAppServerShadowNotificationDispositions(
  schemaMethods: readonly string[],
): AppServerShadowNotificationDispositionAudit {
  const schema = new Set(schemaMethods);
  const supported = new Set<string>(APP_SERVER_SHADOW_NOTIFICATION_METHODS);
  const rejected = new Set<string>(APP_SERVER_SHADOW_REJECTED_NOTIFICATION_METHODS);
  const dispositions = new Set([...supported, ...rejected]);
  const missing = Object.freeze([...schema].filter(method => !dispositions.has(method)).sort());
  const unexpected = Object.freeze([...dispositions].filter(method => !schema.has(method)).sort());
  const overlap = Object.freeze([...supported].filter(method => rejected.has(method)).sort());
  return Object.freeze({
    schemaMethodCount: schema.size,
    supportedCount: supported.size,
    rejectedCount: rejected.size,
    missing,
    unexpected,
    overlap,
    complete: missing.length === 0 && unexpected.length === 0 && overlap.length === 0,
  });
}

export function assertCompleteAppServerShadowNotificationDispositions(
  audit: AppServerShadowNotificationDispositionAudit,
): AppServerShadowNotificationDispositionAudit {
  if (!audit.complete) {
    throw new Error(`App Server notification disposition incomplete: missing=${audit.missing.join(",") || "none"}; `
      + `unexpected=${audit.unexpected.join(",") || "none"}; overlap=${audit.overlap.join(",") || "none"}`);
  }
  return audit;
}

export function compareAppServerShadowCoverage(
  execEvents: readonly CodexJsonEvent[],
  shadowEvents: readonly { method: string }[],
): AppServerShadowCoverage {
  const exec = emptyCoverageCounts();
  const shadow = emptyCoverageCounts();
  for (const event of execEvents) observeExecCoverage(exec, event);
  for (const event of shadowEvents) observeShadowCoverage(shadow, event.method);
  const missing = APP_SERVER_SHADOW_COVERAGE_DIMENSIONS
    .filter(dimension => exec[dimension] > 0 && shadow[dimension] === 0);
  const unexpected = APP_SERVER_SHADOW_COVERAGE_DIMENSIONS
    .filter(dimension => exec[dimension] === 0 && shadow[dimension] > 0);
  return Object.freeze({ exec, shadow, missing: [...missing], unexpected: [...unexpected], complete: missing.length === 0 });
}

export function assertCompleteAppServerShadowCoverage(
  coverage: AppServerShadowCoverage,
): AppServerShadowCoverage {
  if (!coverage.complete || coverage.missing.length > 0) {
    throw new Error(`App Server shadow coverage incomplete: ${coverage.missing.join(", ")}`);
  }
  return coverage;
}

export function assertPinnedAppServerProtocol(
  observed: AppServerProtocolIdentity,
): AppServerProtocolIdentity {
  for (const key of Object.keys(PINNED_APP_SERVER_PROTOCOL) as Array<keyof AppServerProtocolIdentity>) {
    if (observed[key] !== PINNED_APP_SERVER_PROTOCOL[key]) {
      throw new Error(`App Server protocol fingerprint mismatch: ${key}`);
    }
  }
  return observed;
}

export function assertPinnedAppServerSchemaGenerator(
  observed: AppServerSchemaGeneratorIdentity,
): AppServerSchemaGeneratorIdentity {
  for (const key of Object.keys(PINNED_APP_SERVER_SCHEMA_GENERATOR) as Array<keyof AppServerSchemaGeneratorIdentity>) {
    if (observed[key] !== PINNED_APP_SERVER_SCHEMA_GENERATOR[key]) {
      throw new Error(`App Server schema generator identity mismatch: ${key}`);
    }
  }
  return observed;
}

export async function verifyPinnedAppServerSchemaFiles(
  input: AppServerSchemaFileGateInput,
): Promise<VerifiedAppServerSchemaFiles> {
  const [combinedBytes, v2Bytes] = await Promise.all([
    readFile(input.combinedSchemaPath),
    readFile(input.v2SchemaPath),
  ]);
  let combinedSchema: unknown;
  let v2Schema: unknown;
  try {
    combinedSchema = JSON.parse(combinedBytes.toString("utf8"));
    v2Schema = JSON.parse(v2Bytes.toString("utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`App Server pinned schema JSON decode failed: ${message}`);
  }
  if (combinedBytes.byteLength !== PINNED_APP_SERVER_SCHEMA_BYTES.combined) {
    throw new Error("App Server protocol schema byte count mismatch: combined");
  }
  if (v2Bytes.byteLength !== PINNED_APP_SERVER_SCHEMA_BYTES.v2) {
    throw new Error("App Server protocol schema byte count mismatch: v2");
  }
  assertPinnedV2ProtocolSurface(v2Schema);
  const identity: AppServerProtocolIdentity = {
    codexVersion: input.observedCodexVersion,
    combinedSchemaRawSha256: sha256(combinedBytes),
    combinedSchemaCanonicalSha256: sha256(canonicalJson(combinedSchema)),
    v2SchemaCanonicalSha256: sha256(canonicalJson(v2Schema)),
  };
  const generator: AppServerSchemaGeneratorIdentity = {
    command: PINNED_APP_SERVER_SCHEMA_GENERATOR.command,
    codexVersion: input.observedCodexVersion,
    codexExecutableSha256: input.observedCodexExecutableSha256.toUpperCase(),
  };
  assertPinnedAppServerProtocol(identity);
  assertPinnedAppServerSchemaGenerator(generator);
  return Object.freeze({
    identity: Object.freeze(identity),
    generator: Object.freeze(generator),
    combinedSchemaBytes: combinedBytes.byteLength,
    v2SchemaBytes: v2Bytes.byteLength,
    v2SchemaObservedRawSha256: sha256(v2Bytes),
  });
}

function assertPinnedV2ProtocolSurface(value: unknown): void {
  if (!isRecord(value)) throw new Error("App Server v2 schema surface is not an object");
  const definitions = value.definitions;
  if (!isRecord(definitions)) throw new Error("App Server v2 schema definitions are missing");
  const requiredDefinitions = [
    "ClientRequest", "ServerNotification", "ThreadListParams", "ThreadListResponse",
    "ThreadReadParams", "ThreadReadResponse", "ModelListParams", "ModelListResponse",
    "FsWatchParams", "FsWatchResponse", "ItemStartedNotification", "ItemCompletedNotification",
    "CommandExecutionOutputDeltaNotification", "FileChangePatchUpdatedNotification",
    "TurnDiffUpdatedNotification", "TurnPlanUpdatedNotification",
  ] as const;
  for (const name of requiredDefinitions) {
    if (!Object.prototype.hasOwnProperty.call(definitions, name)) {
      throw new Error(`App Server v2 schema protocol surface is missing: ${name}`);
    }
  }
  const requestMethods = extractSchemaMethods(definitions.ClientRequest, "ClientRequest");
  for (const method of APP_SERVER_SHADOW_READ_ONLY_METHODS) {
    if (!requestMethods.has(method)) {
      throw new Error(`App Server v2 schema read-only method surface is missing: ${method}`);
    }
  }
  const notificationMethods = extractSchemaMethods(definitions.ServerNotification, "ServerNotification");
  for (const method of APP_SERVER_SHADOW_NOTIFICATION_METHODS) {
    if (!notificationMethods.has(method)) {
      throw new Error(`App Server v2 schema notification surface is missing: ${method}`);
    }
  }
}

function extractSchemaMethods(value: unknown, label: string): Set<string> {
  if (!isRecord(value) || !Array.isArray(value.oneOf)) {
    throw new Error(`App Server v2 schema ${label} union is missing`);
  }
  const methods = new Set<string>();
  for (const variant of value.oneOf) {
    if (!isRecord(variant) || !isRecord(variant.properties) || !isRecord(variant.properties.method)
      || !Array.isArray(variant.properties.method.enum) || variant.properties.method.enum.length !== 1
      || typeof variant.properties.method.enum[0] !== "string") {
      throw new Error(`App Server v2 schema ${label} method variant is invalid`);
    }
    methods.add(variant.properties.method.enum[0]);
  }
  return methods;
}

export class AppServerShadowHandshake {
  readonly shadowOnly = true;
  readonly sideEffectsAllowed = false;
  private handshakeState: AppServerShadowHandshakeState = "READY_TO_INITIALIZE";
  private initializeRequestId: RequestId | null = null;
  private observationOrdinal = 0;
  private readonly pendingReadRequests = new Map<RequestId, ReadOnlyShadowMethod>();
  private readonly pendingWatchTransitions = new Map<RequestId, PendingWatchTransition>();
  private readonly settledReadRequests = new Set<RequestId>();
  private readonly activeWatches = new Map<string, string>();
  private readonly seenNotificationKeys = new Set<string>();
  private readonly activeTurnKeys = new Set<string>();
  private readonly activeItemKeys = new Set<string>();
  private duplicateCount = 0;
  private reorderedCount = 0;

  constructor(protocol: AppServerProtocolIdentity) {
    assertPinnedAppServerProtocol(protocol);
  }

  static async fromPinnedSchemaFiles(input: AppServerSchemaFileGateInput): Promise<AppServerShadowHandshake> {
    const verified = await verifyPinnedAppServerSchemaFiles(input);
    return new AppServerShadowHandshake(verified.identity);
  }

  get state(): AppServerShadowHandshakeState {
    return this.handshakeState;
  }

  get integrity() {
    return Object.freeze({
      pendingResponses: this.pendingReadRequests.size,
      settledResponses: this.settledReadRequests.size,
      duplicates: this.duplicateCount,
      reordered: this.reorderedCount,
      activeTurns: this.activeTurnKeys.size,
      activeItems: this.activeItemKeys.size,
      activeWatches: this.activeWatches.size,
      pendingWatchTransitions: this.pendingWatchTransitions.size,
    });
  }

  initialize(id: RequestId) {
    if (this.handshakeState !== "READY_TO_INITIALIZE") {
      throw new Error("App Server initialize already sent");
    }
    if ((typeof id !== "string" && typeof id !== "number") || id === "") {
      throw new Error("App Server initialize requires a valid request id");
    }
    this.initializeRequestId = id;
    this.handshakeState = "AWAITING_INITIALIZE_RESPONSE";
    return {
      id,
      method: "initialize" as const,
      params: {
        clientInfo: {
          name: "zhiluopan-read-only-shadow",
          title: "智罗盘AI Read-only Shadow",
          version: "0.1.0",
        },
        capabilities: { experimentalApi: false },
      },
    };
  }

  acceptInitializeResponse(message: unknown) {
    if (this.handshakeState !== "AWAITING_INITIALIZE_RESPONSE") {
      return this.fail("App Server initialize response arrived out of order");
    }
    if (!isRecord(message) || message.id !== this.initializeRequestId) {
      return this.fail("App Server initialize response id mismatch");
    }
    const result = message.result;
    if (!isRecord(result)
      || typeof result.codexHome !== "string" || result.codexHome.length === 0
      || typeof result.platformFamily !== "string" || result.platformFamily.length === 0
      || typeof result.platformOs !== "string" || result.platformOs.length === 0
      || typeof result.userAgent !== "string" || result.userAgent.length === 0) {
      return this.fail("App Server initialize response does not match the pinned schema");
    }
    const escapedVersion = PINNED_APP_SERVER_PROTOCOL.codexVersion.replaceAll(".", "\\.");
    if (!new RegExp(`(?:^|[^0-9.])${escapedVersion}(?:$|[^0-9.])`).test(result.userAgent)) {
      return this.fail("App Server version mismatch");
    }
    this.handshakeState = "INITIALIZED_READ_ONLY";
    return { method: "initialized" as const };
  }

  readOnlyRequest(id: RequestId, method: string, params: Record<string, unknown>) {
    if (this.handshakeState !== "INITIALIZED_READ_ONLY") {
      return this.fail("App Server read-only request arrived before initialization");
    }
    if ((typeof id !== "string" && typeof id !== "number") || id === "") {
      return this.fail("App Server read-only request requires a valid request id");
    }
    if (!READ_ONLY_METHOD_SET.has(method)) {
      return this.fail(`App Server method is not allowed in read-only shadow: ${method}`);
    }
    if (!isRecord(params)) {
      return this.fail("App Server read-only request params must be an object");
    }
    if (this.pendingReadRequests.has(id) || this.settledReadRequests.has(id)) {
      this.duplicateCount += 1;
      return this.fail(`App Server duplicate read-only request id: ${String(id)}`);
    }
    const readOnlyMethod = method as ReadOnlyShadowMethod;
    let normalizedParams: Readonly<Record<string, unknown>>;
    try {
      normalizedParams = decodeReadOnlyRequestParams(readOnlyMethod, params);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return this.fail(`App Server ${readOnlyMethod} request params decode failed: ${detail}`);
    }
    let watchTransition: PendingWatchTransition | undefined;
    if (readOnlyMethod === "fs/watch") {
      const watchId = normalizedParams.watchId as string;
      if (this.activeWatches.has(watchId)
        || [...this.pendingWatchTransitions.values()].some(transition => transition.watchId === watchId)) {
        return this.fail(`App Server fs/watch watchId is already active or pending: ${watchId}`);
      }
      watchTransition = Object.freeze({
        kind: "watch" as const,
        watchId,
        requestedPath: normalizedParams.path as string,
      });
    } else if (readOnlyMethod === "fs/unwatch") {
      const watchId = normalizedParams.watchId as string;
      if (!this.activeWatches.has(watchId)) {
        return this.fail(`App Server fs/unwatch watchId is not active: ${watchId}`);
      }
      if ([...this.pendingWatchTransitions.values()].some(transition => transition.watchId === watchId)) {
        return this.fail(`App Server fs/unwatch watchId transition is already pending: ${watchId}`);
      }
      watchTransition = Object.freeze({ kind: "unwatch" as const, watchId });
    }
    this.pendingReadRequests.set(id, readOnlyMethod);
    if (watchTransition) this.pendingWatchTransitions.set(id, watchTransition);
    return { id, method: readOnlyMethod, params: normalizedParams };
  }

  acceptReadOnlyResponse(message: unknown) {
    if (this.handshakeState !== "INITIALIZED_READ_ONLY") {
      return this.fail("App Server read-only response arrived before initialization");
    }
    if (!isRecord(message) || (typeof message.id !== "string" && typeof message.id !== "number")) {
      return this.fail("App Server read-only response does not match the pinned schema");
    }
    const id = message.id;
    if (this.settledReadRequests.has(id)) {
      this.duplicateCount += 1;
      return this.fail(`App Server duplicate read-only response: ${String(id)}`);
    }
    const method = this.pendingReadRequests.get(id);
    if (!method) {
      this.reorderedCount += 1;
      return this.fail(`App Server unmatched read-only response: ${String(id)}`);
    }
    const hasResult = Object.prototype.hasOwnProperty.call(message, "result");
    const hasError = Object.prototype.hasOwnProperty.call(message, "error");
    if (hasResult === hasError || (hasError && !isRecord(message.error))) {
      return this.fail("App Server read-only response has an invalid result/error shape");
    }
    let projectedResult: AppServerShadowProjectedResult | undefined;
    if (hasResult) {
      try {
        projectedResult = decodeReadOnlyResult(method, message.result);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return this.fail(`App Server ${method} response decode failed: ${detail}`);
      }
    }
    const watchTransition = this.pendingWatchTransitions.get(id);
    if (hasResult && watchTransition?.kind === "watch") {
      if (projectedResult?.kind !== "fs_watch") {
        return this.fail("App Server fs/watch response did not produce a watch projection");
      }
      this.activeWatches.set(watchTransition.watchId, projectedResult.path);
    } else if (hasResult && watchTransition?.kind === "unwatch") {
      if (projectedResult?.kind !== "fs_unwatch") {
        return this.fail("App Server fs/unwatch response did not produce an unwatch projection");
      }
      this.activeWatches.delete(watchTransition.watchId);
    }
    this.pendingReadRequests.delete(id);
    this.pendingWatchTransitions.delete(id);
    this.settledReadRequests.add(id);
    const common = {
      source: "codex_app_server_shadow" as const,
      requestId: id,
      method,
      shadowOnly: true as const,
      mayDriveSideEffects: false as const,
    };
    return hasResult
      ? Object.freeze({ ...common, ok: true as const, result: projectedResult! })
      : Object.freeze({ ...common, ok: false as const, error: message.error });
  }

  observeServerMessage(message: unknown, observedAt = new Date().toISOString()) {
    if (this.handshakeState !== "INITIALIZED_READ_ONLY") {
      return this.fail("App Server notification arrived before initialization");
    }
    if (!isRecord(message) || typeof message.method !== "string" || !isRecord(message.params)) {
      return this.fail("App Server notification does not match the pinned schema");
    }
    if (Object.prototype.hasOwnProperty.call(message, "id")) {
      return this.fail(`App Server server request is forbidden in read-only shadow: ${message.method}`);
    }
    if (!NOTIFICATION_METHOD_SET.has(message.method)) {
      return this.fail(`App Server notification is not supported by the pinned shadow: ${message.method}`);
    }
    let normalizedParams: Readonly<Record<string, unknown>> = message.params;
    if (message.method === "fs/changed") {
      const watchId = requiredString(message.params, "watchId");
      if (!watchId) return this.fail("App Server fs/changed watchId must be a non-empty string");
      if (!this.activeWatches.has(watchId)) {
        return this.reordered(`App Server out-of-order fs/changed for inactive watch: ${watchId}`);
      }
      let changedPaths: readonly string[];
      try {
        assertOnlyKeys(message.params, ["changedPaths", "watchId"]);
        changedPaths = Object.freeze(arrayField(message.params, "changedPaths")
          .map(path => absolutePath(path, "changedPaths item")));
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return this.fail(`App Server fs/changed params decode failed: ${detail}`);
      }
      normalizedParams = Object.freeze({ watchId, changedPaths });
    }
    const normalizedMessage = { method: message.method, params: normalizedParams };
    const notificationKey = canonicalJson(normalizedMessage);
    if (this.seenNotificationKeys.has(notificationKey)) {
      this.duplicateCount += 1;
      return this.fail(`App Server duplicate App Server notification: ${message.method}`);
    }
    let internalEvent: AppServerShadowInternalEvent | null;
    let internalSnapshot: AppServerShadowInternalSnapshot | null;
    try {
      internalEvent = projectCanonicalLifecycle(
        message.method as ShadowNotificationMethod,
        normalizedParams,
        observedAt,
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return this.fail(`App Server canonical lifecycle projection failed: ${detail}`);
    }
    try {
      internalSnapshot = projectShadowSnapshot(message.method as ShadowNotificationMethod, normalizedParams);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return this.fail(`App Server snapshot projection failed: ${detail}`);
    }
    this.seenNotificationKeys.add(notificationKey);
    this.trackLifecycle(message.method as ShadowNotificationMethod, normalizedParams);
    this.observationOrdinal += 1;
    return Object.freeze({
      source: "codex_app_server_shadow" as const,
      ordinal: this.observationOrdinal,
      method: message.method as ShadowNotificationMethod,
      params: normalizedParams,
      shadowOnly: true as const,
      mayDriveSideEffects: false as const,
      ...(internalEvent ? { internalEvent } : {}),
      ...(internalSnapshot ? { internalSnapshot } : {}),
    });
  }

  private trackLifecycle(method: ShadowNotificationMethod, params: Record<string, unknown>): void {
    if (method === "thread/closed") {
      const threadId = requiredString(params, "threadId");
      if (!threadId) return this.reordered("App Server out-of-order thread/closed: missing identity");
      const activeTurnPrefix = `${threadId}\u0000`;
      if ([...this.activeTurnKeys].some(key => key.startsWith(activeTurnPrefix))) {
        return this.reordered(`App Server out-of-order thread/closed with active turn: ${threadId}`);
      }
      return;
    }
    if (method === "turn/started" || method === "turn/completed") {
      const threadId = requiredString(params, "threadId");
      const turnId = nestedId(params, "turn");
      if (!threadId || !turnId) return this.reordered(`App Server out-of-order ${method}: missing identity`);
      const turnKey = `${threadId}\u0000${turnId}`;
      if (method === "turn/started") {
        if (this.activeTurnKeys.has(turnKey)) return this.reordered(`App Server out-of-order turn/started: ${turnId}`);
        this.activeTurnKeys.add(turnKey);
        return;
      }
      if (!this.activeTurnKeys.has(turnKey)) return this.reordered(`App Server out-of-order turn/completed: ${turnId}`);
      const activeItemPrefix = `${turnKey}\u0000`;
      if ([...this.activeItemKeys].some(key => key.startsWith(activeItemPrefix))) {
        return this.reordered(`App Server out-of-order turn/completed with active items: ${turnId}`);
      }
      this.activeTurnKeys.delete(turnKey);
      return;
    }
    if (method === "item/started" || method === "item/completed") {
      const threadId = requiredString(params, "threadId");
      const turnId = requiredString(params, "turnId");
      const itemId = nestedId(params, "item");
      if (!threadId || !turnId || !itemId) return this.reordered(`App Server out-of-order ${method}: missing identity`);
      const turnKey = `${threadId}\u0000${turnId}`;
      const itemKey = `${turnKey}\u0000${itemId}`;
      if (!this.activeTurnKeys.has(turnKey)) return this.reordered(`App Server out-of-order ${method}: inactive turn ${turnId}`);
      if (method === "item/started") {
        if (this.activeItemKeys.has(itemKey)) return this.reordered(`App Server out-of-order item/started: ${itemId}`);
        this.activeItemKeys.add(itemKey);
        return;
      }
      if (!this.activeItemKeys.has(itemKey)) return this.reordered(`App Server out-of-order item/completed: ${itemId}`);
      this.activeItemKeys.delete(itemKey);
      return;
    }
    if (method === "turn/diff/updated" || method === "turn/plan/updated") {
      const threadId = requiredString(params, "threadId");
      const turnId = requiredString(params, "turnId");
      if (!threadId || !turnId) return this.reordered(`App Server out-of-order ${method}: missing identity`);
      const turnKey = `${threadId}\u0000${turnId}`;
      if (!this.activeTurnKeys.has(turnKey)) {
        return this.reordered(`App Server out-of-order ${method}: inactive turn ${turnId}`);
      }
      return;
    }
    if (TURN_CORRELATED_USAGE_NOTIFICATION_SET.has(method)
      || TURN_CORRELATED_MODERATION_NOTIFICATION_SET.has(method)) {
      const threadId = requiredString(params, "threadId");
      const turnId = requiredString(params, "turnId");
      if (!threadId || !turnId) return this.reordered(`App Server out-of-order ${method}: missing identity`);
      const turnKey = `${threadId}\u0000${turnId}`;
      if (!this.activeTurnKeys.has(turnKey)) {
        return this.reordered(`App Server out-of-order ${method}: inactive turn ${turnId}`);
      }
      return;
    }
    if (TURN_CORRELATED_DIAGNOSTIC_NOTIFICATION_SET.has(method)) {
      const threadId = requiredString(params, "threadId");
      const turnId = requiredString(params, "turnId");
      if (!threadId || !turnId) return this.reordered(`App Server out-of-order ${method}: missing identity`);
      const turnKey = `${threadId}\u0000${turnId}`;
      if (!this.activeTurnKeys.has(turnKey)) {
        return this.reordered(`App Server out-of-order ${method}: inactive turn ${turnId}`);
      }
      return;
    }
    if (ITEM_CORRELATED_NOTIFICATION_SET.has(method)) {
      const threadId = requiredString(params, "threadId");
      const turnId = requiredString(params, "turnId");
      const itemId = requiredString(params, "itemId");
      if (!threadId || !turnId || !itemId) {
        return this.reordered(`App Server out-of-order ${method}: missing identity`);
      }
      const turnKey = `${threadId}\u0000${turnId}`;
      if (!this.activeTurnKeys.has(turnKey)) {
        return this.reordered(`App Server out-of-order ${method}: inactive turn ${turnId}`);
      }
      const itemKey = `${turnKey}\u0000${itemId}`;
      if (!this.activeItemKeys.has(itemKey)) {
        return this.reordered(`App Server out-of-order ${method}: inactive item ${itemId}`);
      }
    }
  }

  private reordered(message: string): never {
    this.reorderedCount += 1;
    return this.fail(message);
  }

  private fail(message: string): never {
    this.handshakeState = "FAILED_CLOSED";
    throw new Error(message);
  }
}
