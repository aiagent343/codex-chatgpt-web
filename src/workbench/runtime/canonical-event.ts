import { acceptanceContractFromJson, type MissionAcceptanceContract } from "../mission/acceptance";
import { canonicalJsonSha256 } from "../../provenance/source-baseline";

export const CANONICAL_EVENT_KINDS = [
  "THREAD_STARTED",
  "TURN_STARTED",
  "ITEM_STARTED",
  "ITEM_COMPLETED",
  "TOOL_CALL_STARTED",
  "TOOL_RESULT_COMPLETED",
  "FINAL_COMPLETED",
  "TURN_COMPLETED",
] as const;

export type CanonicalEventKind = typeof CANONICAL_EVENT_KINDS[number];
export type CanonicalEventAuthority = "source_lifecycle" | "explicit_output_contract";
export type CanonicalEventSource = "exec_json" | "app_server";

export interface CanonicalEventInput {
  kind: CanonicalEventKind;
  authority: CanonicalEventAuthority;
  source: CanonicalEventSource;
  sourceEventType: string;
  threadId?: string;
  turnId?: string;
  itemId?: string;
  toolCallId?: string;
  missionId?: string;
  acceptanceContract?: MissionAcceptanceContract;
  observedAt: string;
  payload: Readonly<Record<string, unknown>>;
}

export interface ExplicitOutputContractBinding {
  contractId: string;
  contractVersion: number;
  missionId: string;
  canonicalSha256: string;
}

export interface CanonicalEvent extends Omit<CanonicalEventInput, "acceptanceContract"> {
  threadId: string;
  outputContract?: Readonly<ExplicitOutputContractBinding>;
}

const CANONICAL_EVENT_KIND_SET = new Set<string>(CANONICAL_EVENT_KINDS);
const SOURCE_EVENT_TYPES: Record<CanonicalEventSource, Record<CanonicalEventKind, string>> = {
  exec_json: {
    THREAD_STARTED: "thread.started",
    TURN_STARTED: "turn.started",
    ITEM_STARTED: "item.started",
    ITEM_COMPLETED: "item.completed",
    TOOL_CALL_STARTED: "item.started",
    TOOL_RESULT_COMPLETED: "item.completed",
    FINAL_COMPLETED: "item.completed",
    TURN_COMPLETED: "turn.completed",
  },
  app_server: {
    THREAD_STARTED: "thread/started",
    TURN_STARTED: "turn/started",
    ITEM_STARTED: "item/started",
    ITEM_COMPLETED: "item/completed",
    TOOL_CALL_STARTED: "item/started",
    TOOL_RESULT_COMPLETED: "item/completed",
    FINAL_COMPLETED: "item/completed",
    TURN_COMPLETED: "turn/completed",
  },
};
const AGENT_MESSAGE_ITEM_TYPES: Record<CanonicalEventSource, string> = {
  exec_json: "agent_message",
  app_server: "agentMessage",
};
const TOOL_ITEM_TYPES: Record<CanonicalEventSource, ReadonlySet<string>> = {
  exec_json: new Set(["command_execution", "mcp_tool_call", "dynamic_tool_call", "function_call"]),
  app_server: new Set(["commandExecution", "mcpToolCall", "dynamicToolCall"]),
};

function requireIdentity(value: string | undefined, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`CanonicalEvent ${name} is required`);
  }
  return value;
}

function requireLifecycleTimestamp(value: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || Number.isNaN(Date.parse(value))) {
    throw new Error("CanonicalEvent observedAt must be a valid timestamp");
  }
  return value;
}

function sourceItem(input: CanonicalEventInput, itemId: string): Readonly<Record<string, unknown>> {
  const item = input.payload.item;
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw new Error(`CanonicalEvent ${input.kind} requires an authoritative source item`);
  }
  const record = item as Record<string, unknown>;
  if (record.id !== itemId) {
    throw new Error(`CanonicalEvent ${input.kind} itemId does not match the authoritative source item`);
  }
  requireIdentity(typeof record.type === "string" ? record.type : undefined, "source item type");
  return record;
}

function explicitOutputContract(input: CanonicalEventInput, missionId: string): Readonly<ExplicitOutputContractBinding> {
  if (!input.acceptanceContract) {
    throw new Error("CanonicalEvent FINAL_COMPLETED requires explicit output contract identity");
  }
  const contract = acceptanceContractFromJson(JSON.stringify(input.acceptanceContract));
  const contractId = requireIdentity(contract.contractId, "output contractId");
  if (contract.missionId !== missionId) {
    throw new Error("CanonicalEvent output contract identity does not match missionId");
  }
  return Object.freeze({
    contractId,
    contractVersion: contract.contractVersion,
    missionId: contract.missionId,
    canonicalSha256: canonicalJsonSha256(JSON.stringify(contract)),
  });
}

export function createCanonicalEvent(input: CanonicalEventInput): Readonly<CanonicalEvent> {
  if (!CANONICAL_EVENT_KIND_SET.has(input.kind)) {
    throw new Error(`Unsupported canonical event kind: ${String(input.kind)}`);
  }
  if (input.source !== "exec_json" && input.source !== "app_server") {
    throw new Error(`Unsupported CanonicalEvent source: ${String(input.source)}`);
  }
  const sourceEventType = requireIdentity(input.sourceEventType, "sourceEventType");
  if (sourceEventType !== SOURCE_EVENT_TYPES[input.source][input.kind]) {
    throw new Error(`CanonicalEvent ${input.kind} rejects non-authoritative source event type ${sourceEventType}`);
  }
  const threadId = requireIdentity(input.threadId, "threadId");
  const observedAt = requireLifecycleTimestamp(input.observedAt);
  if (!input.payload || typeof input.payload !== "object" || Array.isArray(input.payload)) {
    throw new Error("CanonicalEvent payload must be an object");
  }

  const needsTurn = input.kind !== "THREAD_STARTED";
  const needsItem = input.kind === "ITEM_STARTED" || input.kind === "ITEM_COMPLETED"
    || input.kind === "TOOL_CALL_STARTED" || input.kind === "TOOL_RESULT_COMPLETED"
    || input.kind === "FINAL_COMPLETED";
  const needsToolCall = input.kind === "TOOL_CALL_STARTED" || input.kind === "TOOL_RESULT_COMPLETED";

  const turnId = needsTurn ? requireIdentity(input.turnId, "turnId") : input.turnId;
  const itemId = needsItem ? requireIdentity(input.itemId, "itemId") : input.itemId;
  const toolCallId = needsToolCall ? requireIdentity(input.toolCallId, "toolCallId") : input.toolCallId;

  if (input.kind === "FINAL_COMPLETED" && input.authority !== "explicit_output_contract") {
    throw new Error("CanonicalEvent FINAL_COMPLETED requires an explicit output contract");
  }
  if (input.kind !== "FINAL_COMPLETED" && input.authority !== "source_lifecycle") {
    throw new Error(`${input.kind} requires source lifecycle authority`);
  }

  const item = itemId ? sourceItem(input, itemId) : undefined;
  if (needsToolCall && item && !TOOL_ITEM_TYPES[input.source].has(String(item.type))) {
    throw new Error(`CanonicalEvent ${input.kind} requires an authoritative tool item`);
  }
  if (input.kind === "FINAL_COMPLETED" && item
    && item.type !== AGENT_MESSAGE_ITEM_TYPES[input.source]) {
    throw new Error("CanonicalEvent FINAL_COMPLETED requires an authoritative agent message item");
  }
  if (input.kind === "FINAL_COMPLETED" && typeof item?.text !== "string") {
    throw new Error("CanonicalEvent FINAL_COMPLETED requires authoritative agent message text");
  }

  const missionId = input.kind === "FINAL_COMPLETED"
    ? requireIdentity(input.missionId, "explicit output contract identity missionId")
    : input.missionId;
  const outputContract = input.kind === "FINAL_COMPLETED"
    ? explicitOutputContract(input, missionId!)
    : undefined;
  const { acceptanceContract: _acceptanceContract, ...persistedInput } = input;

  return Object.freeze({
    ...persistedInput,
    sourceEventType,
    threadId,
    ...(turnId ? { turnId } : {}),
    ...(itemId ? { itemId } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    ...(missionId ? { missionId } : {}),
    ...(outputContract ? { outputContract } : {}),
    observedAt,
    payload: Object.freeze({ ...input.payload }),
  });
}
