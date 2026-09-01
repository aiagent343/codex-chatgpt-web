import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { CodexJsonEvent } from "./types";

export const PINNED_APP_SERVER_PROTOCOL = Object.freeze({
  codexVersion: "0.146.1",
  combinedSchemaRawSha256: "076851E5AF9B4A7B1940A73BE3E703BEEBF6D390BB5DC0049C8243B47B3DCDBE",
  combinedSchemaCanonicalSha256: "C0247D23BAF8CF9ABCD7C1150638537C68B7D2C75DDD80158E514D9B4FF26460",
  v2SchemaRawSha256: "1087B32757030C1B117BAF179EB9E01AB6335A110EBF80248DD02FE170F6DEB1",
  v2SchemaCanonicalSha256: "0DBB75599E372F1D46ACB5FB31703909ACD5794DE39F6C027A70DEA3DC38D366",
} as const);

export type AppServerProtocolIdentity = {
  [Key in keyof typeof PINNED_APP_SERVER_PROTOCOL]: string;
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

type ReadOnlyShadowMethod = typeof APP_SERVER_SHADOW_READ_ONLY_METHODS[number];
type ShadowNotificationMethod = typeof APP_SERVER_SHADOW_NOTIFICATION_METHODS[number];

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

export interface AppServerSchemaFileGateInput {
  observedCodexVersion: string;
  combinedSchemaPath: string;
  v2SchemaPath: string;
}

export interface VerifiedAppServerSchemaFiles {
  identity: AppServerProtocolIdentity;
  combinedSchemaBytes: number;
  v2SchemaBytes: number;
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

export const MAX_APP_SERVER_SHADOW_FILE_BYTES = 8 * 1024 * 1024;

export type AppServerShadowProjectedResult =
  | Readonly<{
    kind: "thread_list";
    threads: readonly AppServerThreadProjection[];
    nextCursor: string | null;
    backwardsCursor: string | null;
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

function projectSessionSource(value: unknown): string {
  if (typeof value === "string" && SESSION_SOURCE_SET.has(value)) return value;
  if (!isRecord(value)) throw new Error("source must match SessionSource");
  if (typeof value.custom === "string") return `custom:${value.custom}`;
  if (Object.prototype.hasOwnProperty.call(value, "subAgent") && value.subAgent !== null) return "subAgent";
  throw new Error("source must match SessionSource");
}

function projectThread(value: unknown): AppServerThreadProjection {
  if (!isRecord(value)) throw new Error("thread must be an object");
  const status = recordField(value, "status");
  const statusType = stringField(status, "type", true);
  if (!THREAD_STATUS_SET.has(statusType)) throw new Error("thread status is not supported by the pinned schema");
  if (statusType === "active") {
    const activeFlags = arrayField(status, "activeFlags");
    if (!activeFlags.every(flag => flag === "waitingOnApproval" || flag === "waitingOnUserInput")) {
      throw new Error("activeFlags do not match the pinned schema");
    }
  }
  const turns = arrayField(value, "turns");
  for (const turn of turns) {
    if (!isRecord(turn)) throw new Error("turn must be an object");
    stringField(turn, "id", true);
    arrayField(turn, "items");
    const turnStatus = stringField(turn, "status", true);
    if (!TURN_STATUS_SET.has(turnStatus)) throw new Error("turn status is not supported by the pinned schema");
  }
  return Object.freeze({
    id: stringField(value, "id", true),
    sessionId: stringField(value, "sessionId", true),
    cwd: stringField(value, "cwd", true),
    cliVersion: stringField(value, "cliVersion", true),
    modelProvider: stringField(value, "modelProvider", true),
    preview: stringField(value, "preview"),
    source: projectSessionSource(value.source),
    status: statusType as AppServerThreadProjection["status"],
    ephemeral: booleanField(value, "ephemeral"),
    createdAt: integerField(value, "createdAt"),
    updatedAt: integerField(value, "updatedAt"),
    turnCount: turns.length,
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
    return Object.freeze({ kind: "fs_watch", path: stringField(value, "path", true) });
  }
  if (method === "fs/unwatch") return Object.freeze({ kind: "fs_unwatch" });
  throw new Error(`fixed response decoder is not installed for ${method}`);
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
  if (/command_execution|mcp_tool_call|tool_call|web_search/i.test(itemType) || /tool/i.test(event.type)) counts.tool += 1;
  if (/file_change|diff/i.test(itemType) || /diff/i.test(event.type)) counts.diff += 1;
  if (/todo_list|plan/i.test(itemType) || /plan/i.test(event.type)) counts.plan += 1;
}

function observeShadowCoverage(counts: AppServerShadowCoverageCounts, method: string): void {
  if (/^thread\/(?:started|status\/changed|closed)$/.test(method)) counts.thread += 1;
  if (method === "turn/started" || method === "turn/completed") counts.turn += 1;
  if (method.startsWith("item/")) counts.item += 1;
  if (/commandExecution|mcpToolCall|\/tool\//i.test(method)) counts.tool += 1;
  if (/diff|fileChange/i.test(method)) counts.diff += 1;
  if (/plan/i.test(method)) counts.plan += 1;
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
  const identity: AppServerProtocolIdentity = {
    codexVersion: input.observedCodexVersion,
    combinedSchemaRawSha256: sha256(combinedBytes),
    combinedSchemaCanonicalSha256: sha256(canonicalJson(combinedSchema)),
    v2SchemaRawSha256: sha256(v2Bytes),
    v2SchemaCanonicalSha256: sha256(canonicalJson(v2Schema)),
  };
  assertPinnedAppServerProtocol(identity);
  return Object.freeze({
    identity: Object.freeze(identity),
    combinedSchemaBytes: combinedBytes.byteLength,
    v2SchemaBytes: v2Bytes.byteLength,
  });
}

export class AppServerShadowHandshake {
  readonly shadowOnly = true;
  readonly sideEffectsAllowed = false;
  private handshakeState: AppServerShadowHandshakeState = "READY_TO_INITIALIZE";
  private initializeRequestId: RequestId | null = null;
  private observationOrdinal = 0;
  private readonly pendingReadRequests = new Map<RequestId, ReadOnlyShadowMethod>();
  private readonly settledReadRequests = new Set<RequestId>();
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
    this.pendingReadRequests.set(id, readOnlyMethod);
    return { id, method: readOnlyMethod, params };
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
    this.pendingReadRequests.delete(id);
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

  observeServerMessage(message: unknown) {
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
    const notificationKey = canonicalJson(message);
    if (this.seenNotificationKeys.has(notificationKey)) {
      this.duplicateCount += 1;
      return this.fail(`App Server duplicate App Server notification: ${message.method}`);
    }
    this.seenNotificationKeys.add(notificationKey);
    this.trackLifecycle(message.method as ShadowNotificationMethod, message.params);
    this.observationOrdinal += 1;
    return Object.freeze({
      source: "codex_app_server_shadow" as const,
      ordinal: this.observationOrdinal,
      method: message.method as ShadowNotificationMethod,
      params: message.params,
      shadowOnly: true as const,
      mayDriveSideEffects: false as const,
    });
  }

  private trackLifecycle(method: ShadowNotificationMethod, params: Record<string, unknown>): void {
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
