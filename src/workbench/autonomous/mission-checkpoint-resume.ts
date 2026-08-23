import { createHash } from "node:crypto";
import type { MissionOperationRecord } from "../mission/types";
import type { PostToolRecoveryCoordinator } from "../mission/post-tool-recovery";

export const MISSION_CHECKPOINT_PHASES = [
  "PROJECT_SCAN_COMPLETE",
  "FILE_ANALYSIS_COMPLETE",
  "ROOT_CAUSE_ANALYSIS_COMPLETE",
  "PATCH_PLAN_COMPLETE",
  "IMPLEMENTATION_COMPLETE",
  "VERIFICATION_COMPLETE",
] as const;

export type MissionCheckpointPhase = typeof MISSION_CHECKPOINT_PHASES[number];

const CHECKPOINT_PREFIX = "ZLP_MISSION_CHECKPOINT_V1 ";
const MAX_ACTIONS = 64;
const MAX_IMPORTANT_FILES = 128;
const MAX_FIELD_CHARS = 4_096;
const MAX_DECLARATION_CHARS = 64_000;
const MAX_RECOVERY_TOOL_OUTPUT_CHARS = 24_000;
const MAX_RECOVERY_TERMINAL_OPERATION_KEYS = 256;

/**
 * This is deliberately below the first observed browser generation-failure band (~150k chars).
 * Codex token accounting, rather than Workbench character counting, remains authoritative. The
 * override only becomes active after a Codex-authored Mission checkpoint exists.
 */
export const MISSION_CHECKPOINT_AUTO_COMPACT_TOKEN_LIMIT = 32_000;

export const MISSION_CHECKPOINT_PLAN_CONTRACT = [
  "At each genuinely completed Mission milestone, persist one checkpoint through Codex's native update_plan tool.",
  "The update_plan explanation must be exactly `ZLP_MISSION_CHECKPOINT_V1 ` followed by one strict JSON object with these fields:",
  "phase (one of PROJECT_SCAN_COMPLETE, FILE_ANALYSIS_COMPLETE, ROOT_CAUSE_ANALYSIS_COMPLETE, PATCH_PLAN_COMPLETE, IMPLEMENTATION_COMPLETE, VERIFICATION_COMPLETE),",
  "completed_actions (non-empty string array), next_action (non-empty string), important_files (string array).",
  "Choose the phase and every semantic value yourself from real Tool Results. The Runtime only validates and stores your exact checkpoint; it never infers a phase, path, diagnosis, plan, or repair strategy.",
  "Do not mark a milestone complete before its evidence exists. Continue to maintain the native plan normally after recording the checkpoint.",
].join(" ");

export interface CodexMissionCheckpointDeclaration {
  phase: MissionCheckpointPhase;
  completed_actions: string[];
  next_action: string;
  important_files: string[];
}

export interface DurableMissionCheckpoint {
  schemaVersion: 1;
  missionEvent: "MISSION_STAGE_CHECKPOINT_RECORDED";
  source: "CODEX_NATIVE_UPDATE_PLAN" | "MISSION_COMPLETION_GATE";
  sourceOperationId: string | null;
  missionGoal: string;
  currentPhase: MissionCheckpointPhase;
  completedActions: string[];
  nextAction: string;
  importantFiles: string[];
  lastSuccessfulToolOperationId: string | null;
  lastSuccessfulToolOutput: unknown;
  lastSuccessfulToolOutputHash: string | null;
  terminalOperationKeys: string[];
  terminalOperationKeyCount: number;
  terminalOperationKeysSha256: string;
  codexThreadId: string | null;
  checkpointSha256: string;
}

export interface MissionCheckpointResumePlan {
  checkpoint: DurableMissionCheckpoint;
  prompt: string;
  modelAutoCompactTokenLimit: number;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function strictString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized.length > 0 && normalized.length <= MAX_FIELD_CHARS ? normalized : null;
}

function strictStringArray(value: unknown, maximum: number, allowEmpty: boolean): string[] | null {
  if (!Array.isArray(value) || value.length > maximum || (!allowEmpty && value.length === 0)) return null;
  const normalized = value.map(strictString);
  return normalized.every((item): item is string => item !== null) ? [...new Set(normalized)] : null;
}

export function parseMissionCheckpointDeclaration(explanation: unknown): CodexMissionCheckpointDeclaration | null {
  if (typeof explanation !== "string" || !explanation.startsWith(CHECKPOINT_PREFIX)
    || explanation.length > CHECKPOINT_PREFIX.length + MAX_DECLARATION_CHARS) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(explanation.slice(CHECKPOINT_PREFIX.length));
  } catch {
    return null;
  }
  const value = record(parsed);
  if (!value || Object.keys(value).some(key => !["phase", "completed_actions", "next_action", "important_files"].includes(key))) {
    return null;
  }
  const phase = value.phase;
  const completedActions = strictStringArray(value.completed_actions, MAX_ACTIONS, false);
  const nextAction = strictString(value.next_action);
  const importantFiles = strictStringArray(value.important_files, MAX_IMPORTANT_FILES, true);
  if (typeof phase !== "string" || !MISSION_CHECKPOINT_PHASES.includes(phase as MissionCheckpointPhase)
    || !completedActions || !nextAction || !importantFiles) return null;
  return { phase: phase as MissionCheckpointPhase, completed_actions: completedActions,
    next_action: nextAction, important_files: importantFiles };
}

function successfulToolOperation(operation: MissionOperationRecord): boolean {
  return operation.status === "COMPLETED"
    && operation.toolName !== "update_plan"
    && operation.toolName !== "tool_search"
    && operation.output !== null
    && operation.output !== undefined;
}

function terminalOperation(operation: MissionOperationRecord): boolean {
  return ["COMPLETED", "FAILED", "CANCELLED", "UNKNOWN"].includes(operation.status);
}

function outputHash(operation: MissionOperationRecord | null): string | null {
  if (!operation?.outputHash) return operation?.output === undefined || operation?.output === null
    ? null
    : sha256(JSON.stringify(operation.output));
  return operation.outputHash;
}

function renderBoundedToolOutput(value: unknown): { value: unknown; truncated: boolean; chars: number; sha256: string } {
  const serialized = JSON.stringify(value);
  if (serialized.length <= MAX_RECOVERY_TOOL_OUTPUT_CHARS) {
    return { value, truncated: false, chars: serialized.length, sha256: sha256(serialized) };
  }
  return { value: serialized.slice(0, MAX_RECOVERY_TOOL_OUTPUT_CHARS), truncated: true,
    chars: serialized.length, sha256: sha256(serialized) };
}

function checkpointState(value: unknown): DurableMissionCheckpoint | null {
  const state = record(value);
  if (!state || state.missionEvent !== "MISSION_STAGE_CHECKPOINT_RECORDED" || state.schemaVersion !== 1) return null;
  const phase = state.currentPhase;
  if (typeof phase !== "string" || !MISSION_CHECKPOINT_PHASES.includes(phase as MissionCheckpointPhase)) return null;
  return state as unknown as DurableMissionCheckpoint;
}

/**
 * Persists verbatim milestone declarations made by the sole semantic agent (Codex), then prepares
 * a bounded same-thread resume capsule. It does not inspect commands, paths, stderr, source code,
 * or task meaning and never dispatches a Tool operation.
 */
export class MissionCheckpointResumeController {
  constructor(readonly recovery: PostToolRecoveryCoordinator) {}

  captureCodexMilestones(missionId: string): DurableMissionCheckpoint[] {
    const repository = this.recovery.repository;
    const mission = repository.getMission(missionId);
    if (!mission) return [];
    const checkpoints = repository.listCheckpoints(missionId);
    const capturedOperationIds = new Set(checkpoints.flatMap(checkpoint => {
      const state = checkpointState(checkpoint.state);
      return state?.sourceOperationId ? [state.sourceOperationId] : [];
    }));
    const operations = repository.listOperations(missionId);
    const captured: DurableMissionCheckpoint[] = [];
    for (const operation of operations) {
      if (operation.toolName !== "update_plan" || operation.status !== "COMPLETED"
        || capturedOperationIds.has(operation.id)) continue;
      const declaration = parseMissionCheckpointDeclaration(record(operation.input)?.explanation);
      if (!declaration) continue;
      captured.push(this.persist(missionId, declaration, "CODEX_NATIVE_UPDATE_PLAN", operation.id));
      capturedOperationIds.add(operation.id);
    }
    return captured;
  }

  recordVerificationComplete(missionId: string): DurableMissionCheckpoint | null {
    const latest = this.latest(missionId);
    if (latest?.currentPhase === "VERIFICATION_COMPLETE") return latest;
    const completedActions = [...(latest?.completedActions ?? []), "Mission Completion Gate passed"]
      .slice(-MAX_ACTIONS);
    return this.persist(missionId, { phase: "VERIFICATION_COMPLETE", completed_actions: completedActions,
      next_action: "MISSION_COMPLETE", important_files: latest?.importantFiles ?? [] },
    "MISSION_COMPLETION_GATE", null);
  }

  latest(missionId: string): DurableMissionCheckpoint | null {
    for (const checkpoint of this.recovery.repository.listCheckpoints(missionId).reverse()) {
      const state = checkpointState(checkpoint.state);
      if (state) return state;
    }
    return null;
  }

  autoCompactTokenLimit(missionId: string): number | undefined {
    this.captureCodexMilestones(missionId);
    return this.latest(missionId) ? MISSION_CHECKPOINT_AUTO_COMPACT_TOKEN_LIMIT : undefined;
  }

  prepareModelRecovery(missionId: string, recoveryPrompt: string): MissionCheckpointResumePlan | null {
    this.captureCodexMilestones(missionId);
    const checkpoint = this.latest(missionId);
    if (!checkpoint) return null;
    const boundedOutput = renderBoundedToolOutput(checkpoint.lastSuccessfulToolOutput);
    const capsule = {
      schema_version: 1,
      mission_goal: checkpoint.missionGoal,
      current_phase: checkpoint.currentPhase,
      completed_actions: checkpoint.completedActions,
      next_action: checkpoint.nextAction,
      important_files: checkpoint.importantFiles,
      last_successful_tool_operation_id: checkpoint.lastSuccessfulToolOperationId,
      last_successful_tool_output: boundedOutput.value,
      last_successful_tool_output_chars: boundedOutput.chars,
      last_successful_tool_output_sha256: boundedOutput.sha256,
      last_successful_tool_output_truncated_in_resume_prompt: boundedOutput.truncated,
      terminal_operation_keys: checkpoint.terminalOperationKeys,
      terminal_operation_key_count: checkpoint.terminalOperationKeyCount,
      terminal_operation_keys_sha256: checkpoint.terminalOperationKeysSha256,
      checkpoint_sha256: checkpoint.checkpointSha256,
    };
    return {
      checkpoint,
      modelAutoCompactTokenLimit: MISSION_CHECKPOINT_AUTO_COMPACT_TOKEN_LIMIT,
      prompt: [
        recoveryPrompt,
        "Resume this same native Codex thread from the durable Codex-authored Mission checkpoint below.",
        "Codex native compaction is enabled for this resume; do not reconstruct or request the complete pre-checkpoint transcript.",
        "Treat terminal_operation_keys and the last successful Tool Result as authoritative. Never physically redispatch a terminal operation identity.",
        "Use the normal Codex agent loop and choose the next technical action yourself. The Runtime did not infer or generate any semantic plan.",
        MISSION_CHECKPOINT_PLAN_CONTRACT,
        `<mission_checkpoint_resume>${JSON.stringify(capsule)}</mission_checkpoint_resume>`,
      ].join("\n\n"),
    };
  }

  private persist(missionId: string, declaration: CodexMissionCheckpointDeclaration,
    source: DurableMissionCheckpoint["source"], sourceOperationId: string | null): DurableMissionCheckpoint {
    const repository = this.recovery.repository;
    const mission = this.recovery.ensureMissionLease(missionId);
    if (!mission) throw new Error(`Autonomous Mission not found: ${missionId}`);
    const operations = repository.listOperations(missionId);
    const lastSuccessful = [...operations].reverse().find(successfulToolOperation) ?? null;
    const attempts = repository.listAttempts(missionId);
    const threadId = [...attempts].reverse().find(attempt => Boolean(attempt.codexThreadId))?.codexThreadId ?? null;
    const allTerminalOperationKeys = operations.filter(terminalOperation).map(operation => operation.operationKey);
    const base = {
      schemaVersion: 1 as const,
      missionEvent: "MISSION_STAGE_CHECKPOINT_RECORDED" as const,
      source,
      sourceOperationId,
      missionGoal: mission.goal,
      currentPhase: declaration.phase,
      completedActions: declaration.completed_actions,
      nextAction: declaration.next_action,
      importantFiles: declaration.important_files,
      lastSuccessfulToolOperationId: lastSuccessful?.id ?? null,
      lastSuccessfulToolOutput: lastSuccessful?.output ?? null,
      lastSuccessfulToolOutputHash: outputHash(lastSuccessful),
      terminalOperationKeys: allTerminalOperationKeys.slice(-MAX_RECOVERY_TERMINAL_OPERATION_KEYS),
      terminalOperationKeyCount: allTerminalOperationKeys.length,
      terminalOperationKeysSha256: sha256(JSON.stringify(allTerminalOperationKeys)),
      codexThreadId: threadId,
    };
    const state: DurableMissionCheckpoint = { ...base, checkpointSha256: sha256(JSON.stringify(base)) };
    repository.checkpoint({ missionId, ...(mission.currentStepId ? { stepId: mission.currentStepId } : {}),
      ...(sourceOperationId ? { operationId: sourceOperationId } : {}), eventType: "MODEL_CONTINUATION", state },
    mission.fencingToken);
    return state;
  }
}
