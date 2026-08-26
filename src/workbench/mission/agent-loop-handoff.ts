const OPEN = "<zhiluopan_codex_agent_loop_handoff>";
const CLOSE = "</zhiluopan_codex_agent_loop_handoff>";
const MAX_OPERATION_IDS = 64;

export interface CodexAgentLoopHandoff {
  schemaVersion: 1;
  kind: "COMPLETED_OPERATION_RECONCILIATION" | "STRUCTURAL_LIVENESS_YIELD";
  missionId: string;
  operationIds: string[];
  traceId: string;
}
function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function encodeCodexAgentLoopHandoff(value: CodexAgentLoopHandoff): string {
  if (!isNonEmptyString(value.missionId) || !isNonEmptyString(value.traceId)
    || !value.operationIds.length || value.operationIds.length > MAX_OPERATION_IDS
    || value.operationIds.some(operationId => !isNonEmptyString(operationId))) {
    throw new Error("Invalid Codex agent-loop handoff");
  }
  return `${OPEN}${JSON.stringify(value)}${CLOSE}`;
}

export function parseCodexAgentLoopHandoff(text: string): CodexAgentLoopHandoff | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith(OPEN) || !trimmed.endsWith(CLOSE)) return null;
  const body = trimmed.slice(OPEN.length, -CLOSE.length);
  let value: unknown;
  try { value = JSON.parse(body); } catch { return null; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== 1
    || (record.kind !== "COMPLETED_OPERATION_RECONCILIATION" && record.kind !== "STRUCTURAL_LIVENESS_YIELD")
    || !isNonEmptyString(record.missionId) || !isNonEmptyString(record.traceId)
    || !Array.isArray(record.operationIds) || !record.operationIds.length
    || record.operationIds.length > MAX_OPERATION_IDS
    || record.operationIds.some(operationId => !isNonEmptyString(operationId))) return null;
  return {
    schemaVersion: 1,
    kind: record.kind,
    missionId: record.missionId,
    operationIds: [...new Set(record.operationIds as string[])],
    traceId: record.traceId,
  };
}
