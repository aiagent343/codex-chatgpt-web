export type NativeRelayState =
  | "CREATED"
  | "SUBMITTED"
  | "GENERATING"
  | "TOOL_DECISION"
  | "TOOL_DISPATCHED"
  | "TOOL_COMPLETED"
  | "CONTINUING"
  | "FINAL"
  | "TRANSIENT_ERROR"
  | "SUSPECTED_STALL"
  | "CONFIRMED_STALL"
  | "RECOVERING"
  | "ABANDONED"
  | "FATAL_ERROR";

export interface NativeRelayStateEvent {
  traceId: string;
  browserTurnId?: string;
  requestId?: string;
  responseId?: string;
  threadId?: string;
  turnId?: string;
  state: NativeRelayState;
  previousState?: NativeRelayState;
  continuation: boolean;
  completedToolOutputs: number;
  frameAttempt?: number;
  transientAttempt?: number;
  reason?: string;
}

/** One logical relay round. Transport reconnects reuse it; transient retries cycle only the BrowserTurn. */
export class NativeRelayStateMachine {
  private state?: NativeRelayState;
  private browserTurnId?: string;
  private frameAttempt?: number;
  private transientAttempt?: number;

  constructor(
    private readonly context: Omit<NativeRelayStateEvent, "state" | "previousState" | "browserTurnId" | "frameAttempt" | "transientAttempt" | "reason">,
    private readonly record: (event: NativeRelayStateEvent) => void,
  ) {
    if (context.continuation) {
      this.transition("TOOL_COMPLETED");
      this.transition("CONTINUING");
    }
  }

  begin(browserTurnId: string, frameAttempt: number, transientAttempt: number): void {
    this.browserTurnId = browserTurnId;
    this.frameAttempt = frameAttempt;
    this.transientAttempt = transientAttempt;
    this.transition("CREATED");
  }

  browser(next: "SUBMITTED" | "GENERATING"): void {
    if (next === "GENERATING" && this.state === "CREATED") this.transition("SUBMITTED");
    if (this.state !== next) this.transition(next);
  }

  transient(reason: string): void { this.transition("TRANSIENT_ERROR", reason); }
  stall(reason: string): void { this.transition("CONFIRMED_STALL", reason); }
  recovering(reason: string): void { this.transition("RECOVERING", reason); }
  abandoned(reason: string): void { this.transition("ABANDONED", reason); }
  fatal(reason: string): void { this.transition("FATAL_ERROR", reason); }

  decision(type: "tool_calls" | "final"): void {
    if (type === "final") {
      this.transition("FINAL");
      return;
    }
    this.transition("TOOL_DECISION");
  }

  dispatched(): void {
    if (this.state === "TOOL_DISPATCHED") return;
    this.transition("TOOL_DISPATCHED");
  }

  current(): NativeRelayState | undefined { return this.state; }

  private transition(next: NativeRelayState, reason?: string): void {
    const previousState = this.state;
    this.state = next;
    this.record({
      ...this.context,
      state: next,
      ...(previousState ? { previousState } : {}),
      ...(this.browserTurnId ? { browserTurnId: this.browserTurnId } : {}),
      ...(this.frameAttempt !== undefined ? { frameAttempt: this.frameAttempt } : {}),
      ...(this.transientAttempt !== undefined ? { transientAttempt: this.transientAttempt } : {}),
      ...(reason ? { reason } : {}),
    });
  }
}

export function countNativeToolOutputs(body: unknown, currentTurnId?: string): number {
  let count = 0;
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    if (record.type === "function_call_output" || record.type === "custom_tool_call_output") count += 1;
    for (const child of Object.values(record)) visit(child);
  };
  const root = body && typeof body === "object" && !Array.isArray(body)
    ? body as Record<string, unknown>
    : undefined;
  const input = Array.isArray(root?.input) ? root.input : undefined;
  if (!input) {
    visit(body);
    return count;
  }
  let currentUserIndex = -1;
  let latestUserIndex = -1;
  for (let index = 0; index < input.length; index += 1) {
    const item = input[index];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (record.type !== "message" || record.role !== "user") continue;
    latestUserIndex = index;
    const passthrough = record.internal_chat_message_metadata_passthrough;
    const turnId = passthrough && typeof passthrough === "object" && !Array.isArray(passthrough)
      ? (passthrough as Record<string, unknown>).turn_id
      : undefined;
    if (currentTurnId ? turnId === currentTurnId : true) currentUserIndex = index;
  }
  if (currentUserIndex < 0) currentUserIndex = latestUserIndex;
  for (const item of input.slice(currentUserIndex + 1)) visit(item);
  return count;
}

function currentTurnInputItems(body: unknown, currentTurnId?: string): unknown[] {
  const root = body && typeof body === "object" && !Array.isArray(body)
    ? body as Record<string, unknown>
    : undefined;
  const input = Array.isArray(root?.input) ? root.input : [];
  let currentUserIndex = -1;
  let latestUserIndex = -1;
  for (let index = 0; index < input.length; index += 1) {
    const item = input[index];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (record.type !== "message" || record.role !== "user") continue;
    latestUserIndex = index;
    const passthrough = record.internal_chat_message_metadata_passthrough;
    const turnId = passthrough && typeof passthrough === "object" && !Array.isArray(passthrough)
      ? (passthrough as Record<string, unknown>).turn_id
      : undefined;
    if (currentTurnId ? turnId === currentTurnId : true) currentUserIndex = index;
  }
  if (currentUserIndex < 0) currentUserIndex = latestUserIndex;
  return input.slice(currentUserIndex + 1);
}

/**
 * Returns authoritative apply_patch outputs rejected by the patch grammar in the current native
 * Codex turn. This is structural protocol evidence only; it does not inspect source code or choose
 * a repair. The call ids let Mission Runtime yield at a safe completed-operation boundary before a
 * third physical patch attempt can be dispatched.
 */
export function nativePatchFormatFailureCallIds(body: unknown, currentTurnId?: string): string[] {
  const toolNames = new Map<string, string>();
  const failures: string[] = [];
  for (const item of currentTurnInputItems(body, currentTurnId)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const callId = typeof record.call_id === "string" ? record.call_id : "";
    if (!callId) continue;
    if (record.type === "function_call" || record.type === "custom_tool_call") {
      if (typeof record.name === "string") toolNames.set(callId, record.name);
      continue;
    }
    if (record.type !== "function_call_output" && record.type !== "custom_tool_call_output") continue;
    if (toolNames.get(callId)?.toLowerCase() !== "apply_patch") continue;
    const output = typeof record.output === "string" ? record.output : JSON.stringify(record.output ?? null);
    if (/(apply_patch verification failed|invalid hunk|invalid patch|patch failed|must be \*\*\* end patch)/i.test(output)) {
      failures.push(callId);
    }
  }
  return [...new Set(failures)];
}
