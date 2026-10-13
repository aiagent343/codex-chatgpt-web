import { createHash } from "node:crypto";
import { open } from "node:fs/promises";

const DEFAULT_MAX_TAIL_BYTES = 16 * 1024 * 1024;
const MAX_ROLLOUT_EVENTS = 20_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CodexDesktopRolloutRecord {
  readonly raw: string;
  readonly value: unknown;
}

export interface CodexDesktopRolloutTail {
  readonly records: readonly CodexDesktopRolloutRecord[];
  readonly fileSize: number;
  readonly tailStart: number;
  readonly truncatedPrefix: boolean;
}

export interface Tp14CodexDesktopNativeAuditOptions {
  readonly threadId: string;
  readonly sourceCommit: string;
  readonly turnId?: string;
  readonly notBefore?: string;
}

export interface Tp14CodexDesktopNativeAuditReport {
  readonly fixture: "TP14_CODEX_DESKTOP_NATIVE_PARITY";
  readonly status: "PASS";
  readonly executionSurface: "codex_desktop_native";
  readonly threadId: string;
  readonly turnId: string;
  readonly sourceCommit: string;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly selectedEventCount: number;
  readonly selectedEventSha256: string;
  readonly toolCalls: number;
  readonly toolOutputs: number;
  readonly planUpdates: number;
  readonly diffApplications: number;
  readonly coverage: Readonly<{
    thread: true;
    turn: true;
    item: true;
    tool: true;
    diff: true;
    plan: true;
  }>;
  readonly auditorLaunchesExternalCodex: false;
  readonly auditorRequiresSandboxSetup: false;
  readonly auditorRequiresUac: false;
  readonly shadowOnly: true;
  readonly mayDriveSideEffects: false;
  readonly mayCompleteMission: false;
}

export async function readCodexDesktopRolloutTail(
  pathname: string,
  maximumBytes = DEFAULT_MAX_TAIL_BYTES,
): Promise<CodexDesktopRolloutTail> {
  if (!pathname.trim()) throw new Error("Codex Desktop rollout path is required");
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1 || maximumBytes > DEFAULT_MAX_TAIL_BYTES) {
    throw new Error(`Codex Desktop rollout tail limit must be between 1 and ${DEFAULT_MAX_TAIL_BYTES} bytes`);
  }
  const handle = await open(pathname, "r");
  try {
    const stat = await handle.stat();
    const tailStart = Math.max(0, stat.size - maximumBytes);
    const buffer = Buffer.alloc(stat.size - tailStart);
    const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, tailStart);
    let text = buffer.subarray(0, bytesRead).toString("utf8");
    if (tailStart > 0) {
      const newline = text.indexOf("\n");
      if (newline < 0) throw new Error("Codex Desktop rollout tail contains no complete event");
      text = text.slice(newline + 1);
    }
    const lines = text.split(/\r?\n/).filter(line => line.trim());
    if (lines.length === 0) throw new Error("Codex Desktop rollout tail contains no events");
    if (lines.length > MAX_ROLLOUT_EVENTS) {
      throw new Error(`Codex Desktop rollout tail exceeds ${MAX_ROLLOUT_EVENTS} events`);
    }
    const records = lines.map((raw, index) => {
      try {
        return Object.freeze({ raw, value: JSON.parse(raw) as unknown });
      } catch {
        throw new Error(`Codex Desktop rollout event ${index + 1} is not valid JSON`);
      }
    });
    return Object.freeze({
      records: Object.freeze(records),
      fileSize: stat.size,
      tailStart,
      truncatedPrefix: tailStart > 0,
    });
  } finally {
    await handle.close();
  }
}

export function auditTp14CodexDesktopNativeTurn(
  records: readonly CodexDesktopRolloutRecord[],
  options: Tp14CodexDesktopNativeAuditOptions,
): Tp14CodexDesktopNativeAuditReport {
  if (!UUID_PATTERN.test(options.threadId)) throw new Error("TP-14 Desktop thread id is invalid");
  if (!/^[0-9a-f]{7,64}$/i.test(options.sourceCommit)) throw new Error("TP-14 Desktop source commit is invalid");
  const notBefore = options.notBefore === undefined ? null : Date.parse(options.notBefore);
  if (options.notBefore !== undefined && !Number.isFinite(notBefore)) {
    throw new Error("TP-14 Desktop notBefore timestamp is invalid");
  }

  const candidates = desktopTurnCandidates(records)
    .filter(candidate => options.turnId === undefined || candidate.turnId === options.turnId)
    .filter(candidate => notBefore === null || Date.parse(candidate.startedAt) >= notBefore)
    .reverse();
  const failures: string[] = [];
  for (const candidate of candidates) {
    try {
      return auditCandidate(candidate, options);
    } catch (error) {
      failures.push(`${candidate.turnId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (options.turnId && candidates.length === 0) {
    throw new Error(`TP-14 Desktop turn is not settled in the bounded rollout tail: ${options.turnId}`);
  }
  throw new Error(`TP-14 Desktop bounded tail contains no complete parity turn${failures.length ? `; ${failures.join("; ")}` : ""}`);
}

interface DesktopTurnCandidate {
  readonly turnId: string;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly records: readonly CodexDesktopRolloutRecord[];
}

function desktopTurnCandidates(records: readonly CodexDesktopRolloutRecord[]): DesktopTurnCandidate[] {
  const candidates: DesktopTurnCandidate[] = [];
  let active: { turnId: string; startedAt: string; records: CodexDesktopRolloutRecord[] } | null = null;
  for (const record of records) {
    const event = asRecord(record.value);
    const payload = asRecord(event?.payload);
    const type = typeof payload?.type === "string" ? payload.type : null;
    if (event?.type === "event_msg" && type === "task_started") {
      const turnId = typeof payload?.turn_id === "string" ? payload.turn_id : "";
      const startedAt = typeof event.timestamp === "string" ? event.timestamp : "";
      if (!UUID_PATTERN.test(turnId) || !validTimestamp(startedAt)) {
        throw new Error("TP-14 Desktop task_started identity is invalid");
      }
      active = { turnId, startedAt, records: [record] };
      continue;
    }
    if (!active) continue;
    active.records.push(record);
    if (event?.type === "event_msg" && type === "task_complete" && payload?.turn_id === active.turnId) {
      const completedAt = typeof event.timestamp === "string" ? event.timestamp : "";
      if (!validTimestamp(completedAt) || Date.parse(completedAt) < Date.parse(active.startedAt)) {
        throw new Error("TP-14 Desktop task_complete timestamp is invalid");
      }
      candidates.push(Object.freeze({
        turnId: active.turnId,
        startedAt: active.startedAt,
        completedAt,
        records: Object.freeze(active.records),
      }));
      active = null;
    }
  }
  return candidates;
}

function auditCandidate(
  candidate: DesktopTurnCandidate,
  options: Tp14CodexDesktopNativeAuditOptions,
): Tp14CodexDesktopNativeAuditReport {
  const calls = new Map<string, { plan: boolean }>();
  const outputs = new Set<string>();
  let directPlanUpdates = 0;
  let completedPatchEvents = 0;
  for (const record of candidate.records) {
    const event = asRecord(record.value);
    const payload = asRecord(event?.payload);
    if (event?.type === "response_item" && payload?.type === "custom_tool_call") {
      const callId = typeof payload.call_id === "string" ? payload.call_id : "";
      if (!callId || calls.has(callId)) throw new Error("duplicate or missing Desktop custom tool call id");
      if (payload.status !== "completed") throw new Error(`Desktop custom tool call is not completed: ${callId}`);
      const input = typeof payload.input === "string" ? payload.input : "";
      calls.set(callId, {
        plan: /\btools\.update_plan\s*\(/.test(input),
      });
    }
    if (event?.type === "response_item" && payload?.type === "custom_tool_call_output") {
      const callId = typeof payload.call_id === "string" ? payload.call_id : "";
      if (!callId || outputs.has(callId)) throw new Error("duplicate or missing Desktop custom tool output id");
      outputs.add(callId);
    }
    if (event?.type === "response_item" && payload?.type === "function_call" && payload.name === "update_plan") {
      directPlanUpdates += 1;
    }
    if (event?.type === "event_msg" && payload?.type === "patch_apply_end" && payload.status === "completed") {
      completedPatchEvents += 1;
    }
  }
  for (const callId of calls.keys()) {
    if (!outputs.has(callId)) throw new Error(`Desktop custom tool call has no settled output: ${callId}`);
  }
  const planUpdates = directPlanUpdates + [...calls.values()].filter(call => call.plan).length;
  const diffApplications = completedPatchEvents;
  if (calls.size === 0) throw new Error("Desktop turn contains no completed tool call");
  if (planUpdates === 0) throw new Error("Desktop turn contains no plan evidence");
  if (diffApplications === 0) throw new Error("Desktop turn contains no patch/diff evidence");
  const selectedEventSha256 = createHash("sha256")
    .update(candidate.records.map(record => record.raw).join("\n"))
    .update("\n")
    .digest("hex");
  return Object.freeze({
    fixture: "TP14_CODEX_DESKTOP_NATIVE_PARITY" as const,
    status: "PASS" as const,
    executionSurface: "codex_desktop_native" as const,
    threadId: options.threadId,
    turnId: candidate.turnId,
    sourceCommit: options.sourceCommit,
    startedAt: candidate.startedAt,
    completedAt: candidate.completedAt,
    selectedEventCount: candidate.records.length,
    selectedEventSha256,
    toolCalls: calls.size,
    toolOutputs: outputs.size,
    planUpdates,
    diffApplications,
    coverage: Object.freeze({ thread: true, turn: true, item: true, tool: true, diff: true, plan: true }),
    auditorLaunchesExternalCodex: false as const,
    auditorRequiresSandboxSetup: false as const,
    auditorRequiresUac: false as const,
    shadowOnly: true as const,
    mayDriveSideEffects: false as const,
    mayCompleteMission: false as const,
  });
}

function validTimestamp(value: string): boolean {
  return value.length > 0 && Number.isFinite(Date.parse(value));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}
