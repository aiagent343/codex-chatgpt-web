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
] as const);

type ReadOnlyShadowMethod = typeof APP_SERVER_SHADOW_READ_ONLY_METHODS[number];
type ShadowNotificationMethod = typeof APP_SERVER_SHADOW_NOTIFICATION_METHODS[number];

const READ_ONLY_METHOD_SET: ReadonlySet<string> = new Set(APP_SERVER_SHADOW_READ_ONLY_METHODS);
const NOTIFICATION_METHOD_SET: ReadonlySet<string> = new Set(APP_SERVER_SHADOW_NOTIFICATION_METHODS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

export class AppServerShadowHandshake {
  readonly shadowOnly = true;
  readonly sideEffectsAllowed = false;
  private handshakeState: AppServerShadowHandshakeState = "READY_TO_INITIALIZE";
  private initializeRequestId: RequestId | null = null;
  private observationOrdinal = 0;

  constructor(protocol: AppServerProtocolIdentity) {
    assertPinnedAppServerProtocol(protocol);
  }

  get state(): AppServerShadowHandshakeState {
    return this.handshakeState;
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
    return { id, method: method as ReadOnlyShadowMethod, params };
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

  private fail(message: string): never {
    this.handshakeState = "FAILED_CLOSED";
    throw new Error(message);
  }
}
