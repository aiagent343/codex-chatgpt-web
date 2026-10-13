import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { WorkbenchDatabase } from "../database";
import {
  ATTEMPT_STATUSES,
  MISSION_CHECKPOINT_EVENTS,
  MISSION_STATUSES,
  isOperationTerminal,
  OPERATION_SAFETY_CLASSES,
  OPERATION_STATUSES,
  STEP_STATUSES,
  MissionRuntimeError,
  type MissionAttemptRecord,
  type MissionAttemptStatus,
  type MissionControlRecord,
  type MissionCheckpointEvent,
  type MissionCheckpointRecord,
  type MissionOperationRecord,
  type MissionOperationStatus,
  type MissionRecord,
  type MissionThreadLeaseRecord,
  type MissionStatus,
  type MissionStepRecord,
  type MissionStepStatus,
  type OperationSafetyClass,
  type MissionFailureDomain,
  type RecoveryPlan,
} from "./types";
import { recoveryLadderStep } from "./phase4-recovery";
import { acceptanceTargetIdentitySnapshot, type MissionAcceptanceContract, type VerificationResult } from "./acceptance";
import type { AdaptiveModelRoutingDecision, AdaptiveRoutingHistory, AdaptiveTaskClass } from "../model-router";
import { assertOperationApprovalReady } from "./approval-gate";

const ACTIVE_MISSION_STATUSES = ["RUNNING", "RECOVERING", "VERIFYING"] as const;
const NON_TERMINAL_ATTEMPTS = ["CREATED", "STARTED", "ACTIVE"] as const;

const MISSION_TRANSITIONS: Record<MissionStatus, readonly MissionStatus[]> = {
  QUEUED: ["PLANNING", "CANCELLED"],
  PLANNING: ["RUNNING", "WAITING_USER", "FAILED_TERMINAL", "CANCELLED"],
  RUNNING: ["RECOVERING", "VERIFYING", "WAITING_USER", "FAILED_TERMINAL", "CANCELLED"],
  RECOVERING: ["RUNNING", "VERIFYING", "WAITING_USER", "FAILED_TERMINAL", "CANCELLED"],
  VERIFYING: ["RUNNING", "RECOVERING", "COMPLETED", "WAITING_USER", "FAILED_TERMINAL", "CANCELLED"],
  WAITING_USER: ["RUNNING", "RECOVERING", "CANCELLED", "FAILED_TERMINAL"],
  COMPLETED: [], FAILED_TERMINAL: [], CANCELLED: [],
};
const STEP_TRANSITIONS: Record<MissionStepStatus, readonly MissionStepStatus[]> = {
  PENDING: ["READY", "CANCELLED"], READY: ["RUNNING", "CANCELLED"],
  RUNNING: ["RECOVERING", "VERIFYING", "COMPLETED", "WAITING_USER", "FAILED", "CANCELLED"],
  RECOVERING: ["RUNNING", "VERIFYING", "WAITING_USER", "FAILED", "CANCELLED"],
  VERIFYING: ["RUNNING", "COMPLETED", "WAITING_USER", "FAILED", "CANCELLED"],
  COMPLETED: [], WAITING_USER: ["READY", "RUNNING", "RECOVERING", "FAILED", "CANCELLED"],
  FAILED: [], CANCELLED: [],
};
const ATTEMPT_TRANSITIONS: Record<MissionAttemptStatus, readonly MissionAttemptStatus[]> = {
  CREATED: ["STARTED", "INTERRUPTED", "ABANDONED"],
  STARTED: ["ACTIVE", "FAILED_RECOVERABLE", "FAILED_TERMINAL", "INTERRUPTED", "ABANDONED"],
  ACTIVE: ["SUCCEEDED", "FAILED_RECOVERABLE", "FAILED_TERMINAL", "INTERRUPTED", "ABANDONED"],
  SUCCEEDED: [], FAILED_RECOVERABLE: [], FAILED_TERMINAL: [], INTERRUPTED: [], ABANDONED: [],
};
const OPERATION_TRANSITIONS: Record<MissionOperationStatus, readonly MissionOperationStatus[]> = {
  PREPARED: ["DISPATCHING", "CANCELLED"],
  DISPATCHING: ["DISPATCHED", "COMPLETED", "FAILED", "UNKNOWN", "CANCELLED"],
  DISPATCHED: ["COMPLETED", "FAILED", "UNKNOWN", "CANCELLED"],
  COMPLETED: [], FAILED: [], UNKNOWN: [], CANCELLED: [],
};

function now(): string { return new Date().toISOString(); }
function json(value: unknown): string { return JSON.stringify(value ?? null); }
function parseJson(value: string): unknown { try { return JSON.parse(value); } catch { return null; } }
function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort()
    .map(key => [key, sortJson((value as Record<string, unknown>)[key])]));
}
export function canonicalMissionInputHash(value: unknown): string {
  return sha256(JSON.stringify(sortJson(JSON.parse(json(value)))));
}
function assertEnum<T extends string>(value: T, values: readonly T[], label: string): void {
  if (!values.includes(value)) throw new MissionRuntimeError(`Invalid ${label}: ${value}`, "invalid_state");
}
function assertTransition<T extends string>(from: T, to: T, transitions: Record<T, readonly T[]>, label: string): void {
  if (from === to || transitions[from]?.includes(to)) return;
  throw new MissionRuntimeError(`Invalid ${label} transition: ${from} -> ${to}`, "invalid_transition");
}
function missionFromRow(row: any): MissionRecord {
  return { id: row.id, conversationId: row.conversation_id, title: row.title, goal: row.goal,
    acceptanceCriteria: parseJson(row.acceptance_criteria_json), status: row.status,
    currentStepId: row.current_step_id, ownerInstanceId: row.owner_instance_id,
    leaseExpiresAt: row.lease_expires_at, fencingToken: row.fencing_token,
    recoveryCount: row.recovery_count, lastCheckpointSeq: row.last_checkpoint_seq,
    createdAt: row.created_at, startedAt: row.started_at, updatedAt: row.updated_at,
    completedAt: row.completed_at, version: row.version };
}
function threadLeaseFromRow(row: any): MissionThreadLeaseRecord {
  return { threadId: row.thread_id, missionId: row.mission_id, ownerInstanceId: row.owner_instance_id,
    leaseEpoch: row.lease_epoch, fenceToken: row.fence_token, leaseExpiresAt: row.lease_expires_at,
    createdAt: row.created_at, updatedAt: row.updated_at, version: row.version };
}
function stepFromRow(row: any): MissionStepRecord {
  return { id: row.id, missionId: row.mission_id, ordinal: row.ordinal, kind: row.kind,
    title: row.title, objective: row.objective, status: row.status,
    dependencies: parseJson(row.dependencies_json) as string[], input: parseJson(row.input_json),
    acceptanceCriteria: parseJson(row.acceptance_criteria_json), retryPolicy: parseJson(row.retry_policy_json),
    currentAttemptId: row.current_attempt_id, createdAt: row.created_at, startedAt: row.started_at,
    completedAt: row.completed_at, version: row.version };
}
function attemptFromRow(row: any): MissionAttemptRecord {
  return { id: row.id, missionId: row.mission_id, stepId: row.step_id, attemptNo: row.attempt_no,
    status: row.status, component: row.component, codexThreadId: row.codex_thread_id,
    codexTurnId: row.codex_turn_id, requestId: row.request_id, responseId: row.response_id,
    traceId: row.trace_id, browserTurnId: row.browser_turn_id, startedAt: row.started_at,
    lastProgressAt: row.last_progress_at, endedAt: row.ended_at, failureClass: row.failure_class,
    failureCode: row.failure_code, failureSummary: row.failure_summary,
    recoveryFromAttemptId: row.recovery_from_attempt_id, version: row.version };
}
function operationFromRow(row: any): MissionOperationRecord {
  return { id: row.id, missionId: row.mission_id, stepId: row.step_id, attemptId: row.attempt_id,
    operationKey: row.operation_key, toolName: row.tool_name, canonicalInputHash: row.canonical_input_hash,
    safetyClass: row.safety_class, status: row.status, input: parseJson(row.input_json),
    output: parseJson(row.output_json), outputHash: row.output_hash,
    expectedEffect: parseJson(row.expected_effect_json), observedEffect: parseJson(row.observed_effect_json),
    dispatchStartedAt: row.dispatch_started_at, completedAt: row.completed_at,
    createdAt: row.created_at, updatedAt: row.updated_at, version: row.version };
}
function checkpointFromRow(row: any): MissionCheckpointRecord {
  return { id: row.id, sequence: row.sequence, missionId: row.mission_id,
    stepId: row.step_id, attemptId: row.attempt_id, operationId: row.operation_id,
    eventType: row.event_type, state: parseJson(row.state_json), stateHash: row.state_hash,
    createdAt: row.created_at, fencingToken: row.fencing_token };
}
function controlFromRow(row: any): MissionControlRecord {
  return { missionId: row.mission_id, pauseRequested: Boolean(row.pause_requested), paused: Boolean(row.paused),
    resumePhase: row.resume_phase, reason: row.reason, requestedAt: row.requested_at,
    pausedAt: row.paused_at, resumedAt: row.resumed_at, updatedAt: row.updated_at, version: row.version };
}

export class MissionRepository {
  constructor(readonly database: WorkbenchDatabase) {}

  getMission(id: string): MissionRecord | null {
    const row = this.database.sqlite.query("SELECT * FROM missions WHERE id = ?").get(id) as any;
    return row ? missionFromRow(row) : null;
  }
  getThreadLease(threadId: string): MissionThreadLeaseRecord | null {
    const row = this.database.sqlite.query("SELECT * FROM mission_thread_leases WHERE thread_id=?").get(threadId) as any;
    return row ? threadLeaseFromRow(row) : null;
  }
  private knownThreadIdForMission(mission: MissionRecord): string | null {
    const linkedThreadId = this.database.getSessionLink(mission.conversationId)?.codexThreadId ?? null;
    const attempt = this.database.sqlite.query(`SELECT codex_thread_id FROM mission_attempts
      WHERE mission_id=? AND codex_thread_id IS NOT NULL ORDER BY attempt_no DESC LIMIT 1`)
      .get(mission.id) as { codex_thread_id: string } | null;
    const attemptedThreadId = attempt?.codex_thread_id ?? null;
    if (linkedThreadId && attemptedThreadId && linkedThreadId !== attemptedThreadId) {
      throw new MissionRuntimeError("Mission has conflicting durable Codex thread identities", "thread_lease_conflict");
    }
    return linkedThreadId ?? attemptedThreadId;
  }
  private findThreadLeaseForMission(mission: MissionRecord): MissionThreadLeaseRecord | null {
    const ownedRow = this.database.sqlite.query("SELECT * FROM mission_thread_leases WHERE mission_id=?")
      .get(mission.id) as any;
    const threadId = this.knownThreadIdForMission(mission);
    if (ownedRow) {
      const owned = threadLeaseFromRow(ownedRow);
      if (threadId && owned.threadId !== threadId) {
        throw new MissionRuntimeError("Mission lease disagrees with its durable Codex thread", "thread_lease_conflict");
      }
      return owned;
    }
    return threadId ? this.getThreadLease(threadId) : null;
  }
  private bindMissionThreadLease(missionId: string, threadId: string, expectedFencingToken: number,
    timestamp: string): void {
    const mission = this.requireMission(missionId);
    if (mission.fencingToken !== expectedFencingToken || mission.ownerInstanceId === null
      || mission.leaseExpiresAt === null) {
      throw new MissionRuntimeError("Mission cannot bind a thread without a live fenced owner", "fencing_conflict");
    }
    const owned = this.database.sqlite.query("SELECT * FROM mission_thread_leases WHERE mission_id=?")
      .get(missionId) as any;
    if (owned && owned.thread_id !== threadId) {
      throw new MissionRuntimeError("Mission is already fenced to another Codex thread", "thread_lease_conflict");
    }
    const existing = this.getThreadLease(threadId);
    if (existing) {
      if (existing.missionId !== missionId || existing.ownerInstanceId !== mission.ownerInstanceId
        || existing.fenceToken !== expectedFencingToken) {
        throw new MissionRuntimeError("Codex thread is fenced to another Mission writer", "thread_lease_conflict");
      }
      this.database.sqlite.query(`UPDATE mission_thread_leases SET lease_expires_at=?,updated_at=?,version=version+1
        WHERE thread_id=? AND mission_id=? AND owner_instance_id=? AND fence_token=?`)
        .run(mission.leaseExpiresAt, timestamp, threadId, missionId, mission.ownerInstanceId, expectedFencingToken);
      return;
    }
    this.database.sqlite.query(`INSERT INTO mission_thread_leases(
      thread_id,mission_id,owner_instance_id,lease_epoch,fence_token,lease_expires_at,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?)`).run(threadId, missionId, mission.ownerInstanceId, 1, expectedFencingToken,
      mission.leaseExpiresAt, timestamp, timestamp);
  }
  listMissionsForConversation(conversationId: string): MissionRecord[] {
    return (this.database.sqlite.query("SELECT * FROM missions WHERE conversation_id=? ORDER BY created_at")
      .all(conversationId) as any[]).map(missionFromRow);
  }
  latestMissionForConversation(conversationId: string): MissionRecord | null {
    return this.listMissionsForConversation(conversationId).at(-1) ?? null;
  }
  missionLeaseVisibility(missionId: string, at = new Date()): {
    leaseActive: boolean;
    threadLeaseActive: boolean | null;
    threadLeaseExpiresAt: string | null;
  } {
    const row = this.database.sqlite.query(`SELECT
      CASE WHEN m.owner_instance_id IS NOT NULL AND m.lease_expires_at IS NOT NULL
        AND datetime(m.lease_expires_at) > datetime(?) THEN 1 ELSE 0 END AS lease_active,
      CASE WHEN tl.thread_id IS NULL THEN NULL
        WHEN tl.mission_id=m.id AND tl.owner_instance_id=m.owner_instance_id
          AND tl.fence_token=m.fencing_token AND tl.lease_expires_at IS NOT NULL
          AND datetime(tl.lease_expires_at) > datetime(?) THEN 1 ELSE 0 END AS thread_lease_active,
      tl.lease_expires_at AS thread_lease_expires_at
      FROM missions m
      LEFT JOIN mission_thread_leases tl ON tl.mission_id=m.id
      WHERE m.id=? LIMIT 1`).get(at.toISOString(), at.toISOString(), missionId) as {
        lease_active: number;
        thread_lease_active: number | null;
        thread_lease_expires_at: string | null;
      } | null;
    if (!row) throw new MissionRuntimeError("Mission not found", "not_found");
    return {
      leaseActive: row.lease_active === 1,
      threadLeaseActive: row.thread_lease_active === null ? null : row.thread_lease_active === 1,
      threadLeaseExpiresAt: row.thread_lease_expires_at,
    };
  }
  getMissionControl(missionId: string): MissionControlRecord | null {
    const row = this.database.sqlite.query("SELECT * FROM mission_controls WHERE mission_id=?").get(missionId) as any;
    return row ? controlFromRow(row) : null;
  }
  isMissionPaused(missionId: string): boolean {
    const row = this.database.sqlite.query("SELECT paused FROM mission_controls WHERE mission_id=?").get(missionId) as { paused: number } | null;
    return row?.paused === 1;
  }
  commitPendingSafePauses(canCommit: (missionId: string) => boolean = () => true): string[] {
    const rows = this.database.sqlite.query(`SELECT m.id,m.fencing_token FROM missions m
      JOIN mission_controls mc ON mc.mission_id=m.id
      WHERE m.status IN ('RUNNING','RECOVERING','VERIFYING')
        AND mc.pause_requested=1 AND mc.paused=0
        AND EXISTS(SELECT 1 FROM mission_attempts a WHERE a.mission_id=m.id AND a.codex_thread_id IS NOT NULL)
        AND NOT EXISTS(SELECT 1 FROM mission_operations o WHERE o.mission_id=m.id AND o.status IN ('DISPATCHING','DISPATCHED'))
      ORDER BY m.updated_at`).all() as Array<{ id: string; fencing_token: number }>;
    const committed: string[] = [];
    for (const row of rows) {
      if (!canCommit(row.id)) continue;
      this.commitPause(row.id, row.fencing_token);
      committed.push(row.id);
    }
    return committed;
  }
  requestPause(missionId: string, expectedFencingToken: number, resumePhase: import("./types").MissionResumePhase,
    reason = "User requested a safe pause"): MissionControlRecord {
    const mission = this.requireMission(missionId);
    if (!["RUNNING", "RECOVERING", "VERIFYING"].includes(mission.status)) {
      throw new MissionRuntimeError(`Mission cannot be paused from ${mission.status}`, "mission_not_pauseable");
    }
    const timestamp = now();
    this.database.sqlite.transaction(() => {
      this.assertFence(missionId, expectedFencingToken);
      this.database.sqlite.query(`INSERT INTO mission_controls(
        mission_id,pause_requested,paused,resume_phase,reason,requested_at,updated_at
      ) VALUES(?,1,0,?,?,?,?) ON CONFLICT(mission_id) DO UPDATE SET
        pause_requested=1,resume_phase=excluded.resume_phase,reason=excluded.reason,
        requested_at=excluded.requested_at,updated_at=excluded.updated_at,version=mission_controls.version+1`)
        .run(missionId, resumePhase, reason, timestamp, timestamp);
      this.insertCheckpoint({ missionId, stepId: mission.currentStepId ?? undefined, eventType: "MODEL_CONTINUATION",
        state: { missionEvent: "MISSION_PAUSE_REQUESTED", resumePhase, reason } }, expectedFencingToken, timestamp);
    })();
    return this.getMissionControl(missionId)!;
  }
  commitPause(missionId: string, expectedFencingToken: number): MissionControlRecord {
    const mission = this.requireMission(missionId);
    const control = this.getMissionControl(missionId);
    if (!control?.pauseRequested) throw new MissionRuntimeError("Mission pause was not requested", "pause_not_requested");
    const unresolved = this.listOperations(missionId).filter(value => value.status === "DISPATCHING" || value.status === "DISPATCHED");
    if (unresolved.length) throw new MissionRuntimeError("Mission has an operation that has not reached a safe checkpoint", "pause_boundary_pending");
    const timestamp = now();
    this.database.sqlite.transaction(() => {
      this.assertFence(missionId, expectedFencingToken);
      const threadLease = this.findThreadLeaseForMission(mission);
      if (threadLease) {
        const threadChanged = this.database.sqlite.query(`UPDATE mission_thread_leases SET mission_id=NULL,
          owner_instance_id=NULL,lease_expires_at=NULL,updated_at=?,version=version+1
          WHERE thread_id=? AND mission_id=? AND owner_instance_id=? AND fence_token=?`)
          .run(timestamp, threadLease.threadId, missionId, mission.ownerInstanceId, expectedFencingToken).changes;
        if (!threadChanged) throw new MissionRuntimeError("Mission thread pause was fenced", "fencing_conflict");
      }
      this.database.sqlite.query(`UPDATE mission_controls SET pause_requested=0,paused=1,paused_at=?,updated_at=?,version=version+1
        WHERE mission_id=? AND pause_requested=1`).run(timestamp, timestamp, missionId);
      this.database.sqlite.query(`UPDATE mission_attempts SET status='INTERRUPTED',ended_at=?,last_progress_at=?,version=version+1
        WHERE mission_id=? AND status IN ('CREATED','STARTED','ACTIVE')`).run(timestamp, timestamp, missionId);
      this.database.sqlite.query("UPDATE missions SET owner_instance_id=NULL,lease_expires_at=NULL,updated_at=?,version=version+1 WHERE id=?")
        .run(timestamp, missionId);
      this.insertCheckpoint({ missionId, stepId: mission.currentStepId ?? undefined, eventType: "MODEL_CONTINUATION",
        state: { missionEvent: "MISSION_PAUSED", resumePhase: control.resumePhase } }, expectedFencingToken, timestamp);
    })();
    return this.getMissionControl(missionId)!;
  }
  resumePausedMission(missionId: string, instanceId: string, leaseMs: number, at = new Date()): {
    mission: MissionRecord; control: MissionControlRecord;
  } {
    const before = this.requireMission(missionId);
    const control = this.getMissionControl(missionId);
    if (!control?.paused || !control.resumePhase) throw new MissionRuntimeError("Mission is not paused", "mission_not_paused");
    const owned = this.acquireMissionLease(missionId, instanceId, leaseMs, at);
    this.reconcileInternalProtocolOperations(missionId, owned.fencingToken);
    const unknown = this.listOperations(missionId).filter(value => value.status === "UNKNOWN"
      && value.safetyClass === "NON_IDEMPOTENT_SIDE_EFFECT");
    const timestamp = at.toISOString();
    if (unknown.length) {
      const step = owned.currentStepId ? this.listSteps(missionId).find(value => value.id === owned.currentStepId) : null;
      if (step && ["RUNNING", "RECOVERING", "VERIFYING"].includes(step.status)) {
        this.transitionStep(step.id, "WAITING_USER", owned.fencingToken);
      }
      let current = this.requireMission(missionId);
      if (current.status === "RUNNING") current = this.transitionMission(missionId, "RECOVERING", current.fencingToken);
      if (current.status === "RECOVERING" || current.status === "VERIFYING") {
        current = this.transitionMission(missionId, "WAITING_USER", current.fencingToken);
      }
      this.database.sqlite.query(`UPDATE mission_controls SET paused=0,pause_requested=0,resumed_at=?,updated_at=?,
        reason='Unknown non-idempotent operation requires user confirmation',version=version+1 WHERE mission_id=?`)
        .run(timestamp, timestamp, missionId);
      return { mission: current, control: this.getMissionControl(missionId)! };
    }
    this.database.sqlite.transaction(() => {
      this.assertFence(missionId, owned.fencingToken);
      this.database.sqlite.query(`UPDATE mission_controls SET paused=0,pause_requested=0,resumed_at=?,updated_at=?,version=version+1
        WHERE mission_id=? AND paused=1`).run(timestamp, timestamp, missionId);
      this.insertCheckpoint({ missionId, stepId: before.currentStepId ?? undefined, eventType: "MODEL_CONTINUATION",
        state: { missionEvent: "MISSION_RESUMED", resumePhase: control.resumePhase } }, owned.fencingToken, timestamp);
    })();
    return { mission: this.requireMission(missionId), control: this.getMissionControl(missionId)! };
  }
  getAcceptanceContract(missionId: string): MissionAcceptanceContract | null {
    const mission = this.getMission(missionId);
    if (!mission || !mission.acceptanceCriteria || Array.isArray(mission.acceptanceCriteria)) return null;
    const value = mission.acceptanceCriteria as Partial<MissionAcceptanceContract>;
    return value.schemaVersion === 1 && value.missionId === missionId ? value as MissionAcceptanceContract : null;
  }
  setAcceptanceContract(missionId: string, contract: MissionAcceptanceContract, expectedFencingToken: number): MissionRecord {
    const timestamp = now();
    this.database.sqlite.transaction(() => {
      this.assertFence(missionId, expectedFencingToken);
      this.database.sqlite.query("UPDATE missions SET acceptance_criteria_json=?,updated_at=?,version=version+1 WHERE id=? AND fencing_token=?")
        .run(json(contract), timestamp, missionId, expectedFencingToken);
      this.insertCheckpoint({ missionId, eventType: "PLAN_CREATED",
        state: { missionEvent: "ACCEPTANCE_CONTRACT_CREATED", contractVersion: contract.contractVersion,
          requirementIds: contract.requirements.map(value => value.requirementId) } }, expectedFencingToken, timestamp);
    })();
    return this.requireMission(missionId);
  }
  updateAcceptanceContractVerification(missionId: string, contract: MissionAcceptanceContract,
    expectedFencingToken: number): MissionRecord {
    const timestamp = now();
    this.database.sqlite.transaction(() => {
      this.assertFence(missionId, expectedFencingToken);
      const existing = this.getAcceptanceContract(missionId);
      if (!existing || acceptanceTargetIdentitySnapshot(existing) !== acceptanceTargetIdentitySnapshot(contract)) {
        throw new Error(`Acceptance Contract target identity changed during verification: ${missionId}`);
      }
      this.database.sqlite.query("UPDATE missions SET acceptance_criteria_json=?,updated_at=?,version=version+1 WHERE id=? AND fencing_token=?")
        .run(json(contract), timestamp, missionId, expectedFencingToken);
    })();
    return this.requireMission(missionId);
  }
  listVerificationResults(missionId: string): VerificationResult[] {
    return (this.database.sqlite.query("SELECT criteria_json FROM mission_verification_results WHERE mission_id=? ORDER BY created_at,rowid")
      .all(missionId) as Array<{ criteria_json: string }>).map(row => parseJson(row.criteria_json) as VerificationResult);
  }
  latestVerificationResult(missionId: string): VerificationResult | null {
    return this.listVerificationResults(missionId).at(-1) ?? null;
  }
  recordVerificationResult(result: VerificationResult, stepId: string | null,
    expectedFencingToken: number): VerificationResult {
    const existing = this.database.sqlite.query("SELECT criteria_json FROM mission_verification_results WHERE id=?")
      .get(result.verificationId) as { criteria_json: string } | null;
    if (existing) return parseJson(existing.criteria_json) as VerificationResult;
    this.database.sqlite.transaction(() => {
      this.assertFence(result.missionId, expectedFencingToken);
      this.database.sqlite.query(`INSERT INTO mission_verification_results(
        id,mission_id,step_id,status,criteria_json,evidence_json,created_at,fencing_token
      ) VALUES(?,?,?,?,?,?,?,?)`).run(result.verificationId, result.missionId, stepId, result.status,
        json(result), json(result.evidence), result.checkedAt, expectedFencingToken);
      this.insertCheckpoint({ missionId: result.missionId, ...(stepId ? { stepId } : {}), eventType: "VERIFY_RESULT",
        state: { missionEvent: "MISSION_VERIFICATION_RESULT", verificationId: result.verificationId,
          status: result.status, reasonCode: result.reasonCode, gapIds: result.gaps.map(value => value.gapId),
          repairAttempt: result.repairAttempt } }, expectedFencingToken, result.checkedAt);
    })();
    return result;
  }
  latestCandidateFinal(missionId: string): { text: string; hash: string } | null {
    for (const checkpoint of this.listCheckpoints(missionId).reverse()) {
      if (checkpoint.eventType !== "MODEL_CONTINUATION" || !checkpoint.state || typeof checkpoint.state !== "object") continue;
      const state = checkpoint.state as Record<string, unknown>;
      if (state.missionEvent === "MODEL_FINAL_CANDIDATE" && typeof state.text === "string" && typeof state.hash === "string") {
        return { text: state.text, hash: state.hash };
      }
    }
    return null;
  }
  recordCandidateFinal(missionId: string, stepId: string, attemptId: string, text: string,
    expectedFencingToken: number): void {
    this.checkpoint({ missionId, stepId, attemptId, eventType: "MODEL_CONTINUATION",
      state: { missionEvent: "MODEL_FINAL_CANDIDATE", text, hash: sha256(text) } }, expectedFencingToken);
  }
  listRecoverableMissions(): MissionRecord[] {
    const placeholders = ACTIVE_MISSION_STATUSES.map(() => "?").join(",");
    return (this.database.sqlite.query(`SELECT m.* FROM missions m LEFT JOIN mission_controls mc ON mc.mission_id=m.id
      WHERE m.status IN (${placeholders}) AND COALESCE(mc.paused,0)=0 ORDER BY m.created_at`)
      .all(...ACTIVE_MISSION_STATUSES) as any[]).map(missionFromRow);
  }
  recoveryHealth(at = new Date()): { activeMissions: number; staleLeases: number; orphanAttempts: number } {
    const timestamp = at.toISOString();
    const activeMissions = (this.database.sqlite.query(`SELECT COUNT(*) AS count FROM missions
      WHERE status IN ('RUNNING','RECOVERING','VERIFYING')
        AND id NOT IN (SELECT mission_id FROM mission_controls WHERE paused=1)`).get() as { count: number }).count;
    const staleLeases = (this.database.sqlite.query(`SELECT COUNT(*) AS count FROM missions
      WHERE status IN ('RUNNING','RECOVERING','VERIFYING') AND (lease_expires_at IS NULL OR lease_expires_at<=?)
        AND id NOT IN (SELECT mission_id FROM mission_controls WHERE paused=1)`).get(timestamp) as { count: number }).count;
    const orphanAttempts = (this.database.sqlite.query(`SELECT COUNT(*) AS count FROM mission_attempts a
      JOIN missions m ON m.id=a.mission_id WHERE a.status IN ('CREATED','STARTED','ACTIVE')
      AND (m.status NOT IN ('RUNNING','RECOVERING','VERIFYING')
        OR m.id IN (SELECT mission_id FROM mission_controls WHERE paused=1))`).get() as { count: number }).count;
    return { activeMissions, staleLeases, orphanAttempts };
  }
  listSteps(missionId: string): MissionStepRecord[] {
    return (this.database.sqlite.query("SELECT * FROM mission_steps WHERE mission_id = ? ORDER BY ordinal")
      .all(missionId) as any[]).map(stepFromRow);
  }
  listAttempts(missionId: string): MissionAttemptRecord[] {
    return (this.database.sqlite.query("SELECT * FROM mission_attempts WHERE mission_id = ? ORDER BY step_id, attempt_no")
      .all(missionId) as any[]).map(attemptFromRow);
  }
  listOperations(missionId: string): MissionOperationRecord[] {
    return (this.database.sqlite.query("SELECT * FROM mission_operations WHERE mission_id = ? ORDER BY rowid")
      .all(missionId) as any[]).map(operationFromRow);
  }
  getOperationByKey(missionId: string, operationKey: string): MissionOperationRecord | null {
    const row = this.database.sqlite.query("SELECT * FROM mission_operations WHERE mission_id = ? AND operation_key = ?")
      .get(missionId, operationKey) as any;
    return row ? operationFromRow(row) : null;
  }
  getOperation(id: string): MissionOperationRecord | null {
    const row = this.database.sqlite.query("SELECT * FROM mission_operations WHERE id = ?").get(id) as any;
    return row ? operationFromRow(row) : null;
  }
  reconcileInternalProtocolOperations(missionId: string, expectedFencingToken: number): MissionOperationRecord[] {
    const stale = this.listOperations(missionId).filter(operation => operation.toolName.toLowerCase() === "tool_search"
      && ["PREPARED", "DISPATCHING", "DISPATCHED"].includes(operation.status));
    return stale.map(operation => this.transitionOperation(operation.id, "CANCELLED", expectedFencingToken, {
      output: { reconciled: true, reason: "internal_protocol_tool_not_business_operation" },
    }));
  }
  listCheckpoints(missionId: string): MissionCheckpointRecord[] {
    return (this.database.sqlite.query("SELECT * FROM mission_checkpoints WHERE mission_id = ? ORDER BY sequence")
      .all(missionId) as any[]).map(checkpointFromRow);
  }
  latestAdaptiveRouting(missionId: string): AdaptiveModelRoutingDecision | null {
    for (const checkpoint of this.listCheckpoints(missionId).reverse()) {
      if (checkpoint.eventType !== "MODEL_REQUEST_CREATED" || !checkpoint.state
        || typeof checkpoint.state !== "object" || Array.isArray(checkpoint.state)) continue;
      const state = checkpoint.state as Record<string, unknown>;
      if ((state.missionEvent !== "MISSION_MODEL_ROUTED" && state.missionEvent !== "MISSION_MODEL_ESCALATED")
        || !state.routing || typeof state.routing !== "object" || Array.isArray(state.routing)) continue;
      const routing = state.routing as Partial<AdaptiveModelRoutingDecision>;
      if (routing.schemaVersion === 1 && typeof routing.requestedModel === "string"
        && typeof routing.selectedModel === "string" && typeof routing.reasoningEffort === "string"
        && typeof routing.routingReason === "string" && routing.taskFeatures) {
        return routing as AdaptiveModelRoutingDecision;
      }
    }
    return null;
  }
  adaptiveRoutingHistory(taskClass: AdaptiveTaskClass, limit = 20): AdaptiveRoutingHistory {
    const rows = this.database.sqlite.query(`SELECT mission_id,state_json FROM mission_checkpoints
      WHERE event_type='VERIFY_RESULT' ORDER BY sequence DESC LIMIT 400`)
      .all() as Array<{ mission_id: string; state_json: string }>;
    const outcomes = new Map<string, { finalCorrect: boolean; falseSuccessCount: number }>();
    for (const row of rows) {
      const state = parseJson(row.state_json);
      if (!state || typeof state !== "object" || Array.isArray(state)) continue;
      const value = state as Record<string, unknown>;
      if (value.missionEvent !== "MISSION_MODEL_ROUTE_OUTCOME" || value.taskClass !== taskClass) continue;
      const existing = outcomes.get(row.mission_id);
      if (existing) {
        existing.falseSuccessCount += typeof value.falseSuccessCount === "number" ? value.falseSuccessCount : 0;
      } else if (outcomes.size < limit) {
        outcomes.set(row.mission_id, { finalCorrect: value.finalCorrect === true,
          falseSuccessCount: typeof value.falseSuccessCount === "number" ? value.falseSuccessCount : 0 });
      }
    }
    const values = [...outcomes.values()];
    return { comparableMissions: values.length,
      comparableFailures: values.filter(value => !value.finalCorrect).length,
      falseSuccesses: values.reduce((sum, value) => sum + value.falseSuccessCount, 0) };
  }
  findActiveMissionContext(input: { threadId?: string; cwd?: string }, options: { includePaused?: boolean } = {}): {
    mission: MissionRecord; step: MissionStepRecord; attempt: MissionAttemptRecord;
  } | null {
    const find = (condition: string, value: string, requireUnique = false) => this.database.sqlite.query(`SELECT m.id AS mission_id,s.id AS step_id,a.id AS attempt_id
      FROM missions m
      JOIN conversations c ON c.id=m.conversation_id
      JOIN mission_steps s ON s.id=m.current_step_id
      JOIN mission_attempts a ON a.id=s.current_attempt_id
      LEFT JOIN mission_controls mc ON mc.mission_id=m.id
      WHERE m.status IN ('RUNNING','RECOVERING','VERIFYING')
        ${options.includePaused ? "" : "AND COALESCE(mc.paused,0)=0"}
        AND s.status IN ('RUNNING','RECOVERING','VERIFYING')
        AND (${condition})
      ORDER BY m.updated_at DESC LIMIT ${requireUnique ? 2 : 1}`).all(value) as Array<{
        mission_id: string; step_id: string; attempt_id: string;
      }>;
    // A bound Codex thread is authoritative. CWD is only a one-time bootstrap while
    // thread.started has not yet supplied a durable thread id, and must be unambiguous.
    let rows = input.threadId ? find("a.codex_thread_id = ?", input.threadId) : [];
    if (rows.length === 0 && input.cwd) rows = find("a.codex_thread_id IS NULL AND LOWER(c.cwd) = LOWER(?)", input.cwd, true);
    if (rows.length !== 1) return null;
    const row = rows[0];
    return {
      mission: this.requireMission(row.mission_id),
      step: stepFromRow(this.database.sqlite.query("SELECT * FROM mission_steps WHERE id=?").get(row.step_id)),
      attempt: attemptFromRow(this.database.sqlite.query("SELECT * FROM mission_attempts WHERE id=?").get(row.attempt_id)),
    };
  }
  latestRecoveryPlan(missionId: string): RecoveryPlan | null {
    const row = this.database.sqlite.query(`SELECT recovery_plan_json FROM mission_recovery_events
      WHERE mission_id=? AND event_type='RECOVERY_PLAN_CREATED' ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(missionId) as { recovery_plan_json: string } | null;
    return row ? parseJson(row.recovery_plan_json) as RecoveryPlan : null;
  }
  countRecoveryEvents(missionId: string, eventType?: string): number {
    const row = eventType
      ? this.database.sqlite.query("SELECT COUNT(*) AS count FROM mission_recovery_events WHERE mission_id=? AND event_type=?").get(missionId, eventType)
      : this.database.sqlite.query("SELECT COUNT(*) AS count FROM mission_recovery_events WHERE mission_id=?").get(missionId);
    return (row as { count: number }).count;
  }
  listRecoveryEvents(missionId: string): Array<{ eventType: string; plan: unknown; createdAt: string; fencingToken: number }> {
    return (this.database.sqlite.query(`SELECT event_type,recovery_plan_json,created_at,fencing_token
      FROM mission_recovery_events WHERE mission_id=? ORDER BY created_at,rowid`).all(missionId) as any[])
      .map(row => ({ eventType: row.event_type, plan: parseJson(row.recovery_plan_json),
        createdAt: row.created_at, fencingToken: row.fencing_token }));
  }

  recordRecoveryEvent(missionId: string, expectedFencingToken: number, eventType: string,
    payload: unknown, refs: { stepId?: string; attemptId?: string; operationId?: string } = {},
  ): MissionCheckpointRecord {
    let checkpoint!: MissionCheckpointRecord;
    const timestamp = now();
    this.database.sqlite.transaction(() => {
      this.assertFence(missionId, expectedFencingToken);
      this.database.sqlite.query(`INSERT INTO mission_recovery_events(
        id,mission_id,event_type,recovery_plan_json,created_at,fencing_token
      ) VALUES(?,?,?,?,?,?)`).run(randomUUID(), missionId, eventType, json(payload), timestamp, expectedFencingToken);
      if (eventType === "RECOVERY_PLAN_CREATED") {
        this.database.sqlite.query(`UPDATE missions SET recovery_count=recovery_count+1,updated_at=?,version=version+1
          WHERE id=? AND fencing_token=?`).run(timestamp, missionId, expectedFencingToken);
      }
      checkpoint = this.insertCheckpoint({ missionId, ...refs, eventType: "MISSION_STATE_CHANGE",
        state: { missionEvent: eventType, ...((payload && typeof payload === "object" && !Array.isArray(payload)) ? payload as object : { payload }) } },
      expectedFencingToken, timestamp);
    })();
    return checkpoint;
  }

  markAttemptFailure(id: string, status: "FAILED_RECOVERABLE" | "FAILED_TERMINAL" | "INTERRUPTED" | "ABANDONED",
    expectedFencingToken: number, input: { failureClass: MissionFailureDomain; failureCode?: string; failureSummary?: string },
  ): MissionAttemptRecord {
    const current = attemptFromRow(this.database.sqlite.query("SELECT * FROM mission_attempts WHERE id=?").get(id));
    assertTransition(current.status, status, ATTEMPT_TRANSITIONS, "attempt");
    const timestamp = now();
    this.database.sqlite.transaction(() => {
      this.assertFence(current.missionId, expectedFencingToken);
      this.database.sqlite.query(`UPDATE mission_attempts SET status=?,failure_class=?,failure_code=?,failure_summary=?,
        last_progress_at=?,ended_at=?,version=version+1 WHERE id=?`).run(status, input.failureClass,
        input.failureCode ?? null, input.failureSummary ?? null, timestamp, timestamp, id);
    })();
    return attemptFromRow(this.database.sqlite.query("SELECT * FROM mission_attempts WHERE id=?").get(id));
  }

  createMission(input: { conversationId: string; title: string; goal: string; acceptanceCriteria?: unknown; id?: string;
    createdAt?: string }): MissionRecord {
    const id = input.id ?? randomUUID(); const timestamp = input.createdAt ?? now();
    this.database.sqlite.transaction(() => {
      this.database.sqlite.query(`INSERT INTO missions(
        id,conversation_id,title,goal,acceptance_criteria_json,status,created_at,updated_at
      ) VALUES(?,?,?,?,?,'QUEUED',?,?)`).run(id, input.conversationId, input.title, input.goal,
        json(input.acceptanceCriteria ?? []), timestamp, timestamp);
    })();
    return this.getMission(id)!;
  }

  addStep(input: { missionId: string; ordinal: number; kind: string; title: string; objective: string;
    dependencies?: string[]; stepInput?: unknown; acceptanceCriteria?: unknown; retryPolicy?: unknown; id?: string },
  expectedFencingToken: number): MissionStepRecord {
    const id = input.id ?? randomUUID(); const timestamp = now();
    this.database.sqlite.transaction(() => {
      this.assertFence(input.missionId, expectedFencingToken);
      for (const dependency of input.dependencies ?? []) {
        const row = this.database.sqlite.query("SELECT ordinal FROM mission_steps WHERE id = ? AND mission_id = ?")
          .get(dependency, input.missionId) as { ordinal: number } | null;
        if (!row || row.ordinal >= input.ordinal) throw new MissionRuntimeError("Step dependency must reference an earlier step", "invalid_dependency");
      }
      this.database.sqlite.query(`INSERT INTO mission_steps(
        id,mission_id,ordinal,kind,title,objective,status,dependencies_json,input_json,acceptance_criteria_json,retry_policy_json,created_at
      ) VALUES(?,?,?,?,?,?,'PENDING',?,?,?,?,?)`).run(id, input.missionId, input.ordinal, input.kind,
        input.title, input.objective, json(input.dependencies ?? []), json(input.stepInput),
        json(input.acceptanceCriteria ?? []), json(input.retryPolicy ?? {}), timestamp);
    })();
    return stepFromRow(this.database.sqlite.query("SELECT * FROM mission_steps WHERE id = ?").get(id));
  }

  createAttempt(input: { missionId: string; stepId: string; component: string; recoveryFromAttemptId?: string; id?: string }, expectedFencingToken: number): MissionAttemptRecord {
    const id = input.id ?? randomUUID();
    this.assertFence(input.missionId, expectedFencingToken);
    const result = this.database.sqlite.transaction(() => {
      this.assertFence(input.missionId, expectedFencingToken);
      const row = this.database.sqlite.query("SELECT COALESCE(MAX(attempt_no),0)+1 AS next FROM mission_attempts WHERE step_id = ?")
        .get(input.stepId) as { next: number };
      this.database.sqlite.query(`INSERT INTO mission_attempts(
        id,mission_id,step_id,attempt_no,status,component,recovery_from_attempt_id
      ) VALUES(?,?,?,?,'CREATED',?,?)`).run(id, input.missionId, input.stepId, row.next, input.component,
        input.recoveryFromAttemptId ?? null);
      this.database.sqlite.query("UPDATE mission_steps SET current_attempt_id=?, version=version+1 WHERE id=? AND mission_id=?")
        .run(id, input.stepId, input.missionId);
      return this.database.sqlite.query("SELECT * FROM mission_attempts WHERE id = ?").get(id);
    })();
    return attemptFromRow(result);
  }

  setCurrentStep(missionId: string, stepId: string, expectedFencingToken: number): MissionRecord {
    this.database.sqlite.transaction(() => {
      this.assertFence(missionId, expectedFencingToken);
      const exists = this.database.sqlite.query("SELECT 1 AS ok FROM mission_steps WHERE id=? AND mission_id=?")
        .get(stepId, missionId);
      if (!exists) throw new MissionRuntimeError("Mission step not found", "not_found");
      this.database.sqlite.query("UPDATE missions SET current_step_id=?,updated_at=?,version=version+1 WHERE id=?")
        .run(stepId, now(), missionId);
    })();
    return this.requireMission(missionId);
  }

  prepareOperation(input: { missionId: string; stepId: string; attemptId: string; operationKey: string;
    toolName: string; canonicalInputHash?: string; safetyClass: OperationSafetyClass; operationInput: unknown;
    expectedEffect?: unknown; id?: string }, expectedFencingToken: number): MissionOperationRecord {
    assertEnum(input.safetyClass, OPERATION_SAFETY_CLASSES, "operation safety class");
    const id = input.id ?? randomUUID(); const timestamp = now();
    const computedInputHash = canonicalMissionInputHash(input.operationInput);
    if (input.canonicalInputHash !== undefined && input.canonicalInputHash !== computedInputHash) {
      throw new MissionRuntimeError("Operation canonical input hash does not match its input", "input_hash_mismatch");
    }
    const existing = this.getOperationByKey(input.missionId, input.operationKey);
    if (existing) {
      if (existing.canonicalInputHash !== computedInputHash || existing.toolName !== input.toolName
        || existing.safetyClass !== input.safetyClass) {
        throw new MissionRuntimeError("Operation key was reused with different semantics", "operation_identity_conflict");
      }
      return existing;
    }
    try {
      this.database.sqlite.transaction(() => {
        this.assertFence(input.missionId, expectedFencingToken);
        this.database.sqlite.query(`INSERT INTO mission_operations(
          id,mission_id,step_id,attempt_id,operation_key,tool_name,canonical_input_hash,safety_class,status,
          input_json,expected_effect_json,created_at,updated_at
        ) VALUES(?,?,?,?,?,?,?,?,'PREPARED',?,?,?,?)`).run(id, input.missionId, input.stepId, input.attemptId,
          input.operationKey, input.toolName, computedInputHash, input.safetyClass,
          json(input.operationInput), json(input.expectedEffect), timestamp, timestamp);
        this.insertCheckpoint({ missionId: input.missionId, stepId: input.stepId, attemptId: input.attemptId,
          operationId: id, eventType: "TOOL_DECISION", state: { operationId: id, operationKey: input.operationKey,
            missionEvent: "TOOL_PREPARED", toolName: input.toolName, safetyClass: input.safetyClass,
            canonicalInputHash: computedInputHash } },
        expectedFencingToken, timestamp);
      })();
    } catch (error) {
      const raced = this.getOperationByKey(input.missionId, input.operationKey);
      if (raced) return raced;
      throw error;
    }
    return this.getOperationByKey(input.missionId, input.operationKey)!;
  }

  transitionMission(id: string, status: MissionStatus, expectedFencingToken: number): MissionRecord {
    assertEnum(status, MISSION_STATUSES, "mission status");
    const current = this.requireMission(id); assertTransition(current.status, status, MISSION_TRANSITIONS, "mission");
    if (status === "COMPLETED") {
      const verification = this.latestVerificationResult(id);
      const candidate = this.latestCandidateFinal(id);
      const contract = this.getAcceptanceContract(id);
      if (!verification || verification.status !== "PASS" || !candidate || !contract
        || verification.contractVersion !== contract.contractVersion
        || verification.candidateFinalHash !== candidate.hash) {
        throw new MissionRuntimeError("Mission completion requires a matching durable verifier PASS", "verification_required");
      }
    }
    const timestamp = now();
    this.mutateWithCheckpoint(id, expectedFencingToken, "MISSION_STATE_CHANGE", { from: current.status, to: status }, () => {
      const completedAt = ["COMPLETED", "FAILED_TERMINAL", "CANCELLED"].includes(status) ? timestamp : null;
      this.database.sqlite.query(`UPDATE missions SET status=?, started_at=COALESCE(started_at,?), completed_at=?,
        updated_at=?, version=version+1 WHERE id=? AND fencing_token=?`)
        .run(status, status === "QUEUED" ? null : timestamp, completedAt, timestamp, id, expectedFencingToken);
    });
    return this.requireMission(id);
  }

  transitionStep(id: string, status: MissionStepStatus, expectedFencingToken: number): MissionStepRecord {
    assertEnum(status, STEP_STATUSES, "step status");
    const current = stepFromRow(this.database.sqlite.query("SELECT * FROM mission_steps WHERE id=?").get(id));
    assertTransition(current.status, status, STEP_TRANSITIONS, "step");
    if (status === "READY") {
      for (const dependencyId of current.dependencies) {
        const dependency = this.database.sqlite.query("SELECT status FROM mission_steps WHERE id=? AND mission_id=?")
          .get(dependencyId, current.missionId) as { status: MissionStepStatus } | null;
        if (!dependency || dependency.status !== "COMPLETED") {
          throw new MissionRuntimeError("Step dependencies must be completed before the step becomes READY", "dependency_incomplete");
        }
      }
    }
    const timestamp = now();
    const mutate = () => this.database.sqlite.query(`UPDATE mission_steps SET status=?, started_at=COALESCE(started_at,?),
      completed_at=?, version=version+1 WHERE id=?`).run(status, status === "PENDING" || status === "READY" ? null : timestamp,
      ["COMPLETED", "FAILED", "CANCELLED"].includes(status) ? timestamp : null, id);
    const event = status === "RUNNING" ? "STEP_STARTED" : status === "COMPLETED" ? "STEP_COMPLETED" : undefined;
    if (event) this.mutateWithCheckpoint(current.missionId, expectedFencingToken, event, { stepId: id, status }, mutate, { stepId: id });
    else this.database.sqlite.transaction(() => { this.assertFence(current.missionId, expectedFencingToken); mutate(); })();
    return stepFromRow(this.database.sqlite.query("SELECT * FROM mission_steps WHERE id=?").get(id));
  }

  transitionAttempt(id: string, status: MissionAttemptStatus, expectedFencingToken: number): MissionAttemptRecord {
    assertEnum(status, ATTEMPT_STATUSES, "attempt status");
    const current = attemptFromRow(this.database.sqlite.query("SELECT * FROM mission_attempts WHERE id=?").get(id));
    assertTransition(current.status, status, ATTEMPT_TRANSITIONS, "attempt");
    const timestamp = now(); const ended = ["SUCCEEDED","FAILED_RECOVERABLE","FAILED_TERMINAL","INTERRUPTED","ABANDONED"].includes(status);
    const mutate = () => this.database.sqlite.query(`UPDATE mission_attempts SET status=?, started_at=COALESCE(started_at,?),
      last_progress_at=?, ended_at=?, version=version+1 WHERE id=?`).run(status,
      status === "CREATED" ? null : timestamp, timestamp, ended ? timestamp : null, id);
    if (status === "STARTED") this.mutateWithCheckpoint(current.missionId, expectedFencingToken,
      "MODEL_REQUEST_CREATED", { attemptId: id }, mutate, { stepId: current.stepId, attemptId: id });
    else this.database.sqlite.transaction(() => { this.assertFence(current.missionId, expectedFencingToken); mutate(); })();
    return attemptFromRow(this.database.sqlite.query("SELECT * FROM mission_attempts WHERE id=?").get(id));
  }

  bindAttemptRuntime(id: string, expectedFencingToken: number, fields: {
    codexThreadId?: string; codexTurnId?: string; requestId?: string; responseId?: string;
    traceId?: string; browserTurnId?: string;
  }): MissionAttemptRecord {
    const current = attemptFromRow(this.database.sqlite.query("SELECT * FROM mission_attempts WHERE id=?").get(id));
    this.database.sqlite.transaction(() => {
      this.assertFence(current.missionId, expectedFencingToken);
      const timestamp = now();
      if (fields.codexThreadId) {
        this.bindMissionThreadLease(current.missionId, fields.codexThreadId, expectedFencingToken, timestamp);
      }
      this.database.sqlite.query(`UPDATE mission_attempts SET
        codex_thread_id=COALESCE(?,codex_thread_id),codex_turn_id=COALESCE(?,codex_turn_id),
        request_id=COALESCE(?,request_id),response_id=COALESCE(?,response_id),
        trace_id=COALESCE(?,trace_id),browser_turn_id=COALESCE(?,browser_turn_id),
        last_progress_at=?,version=version+1 WHERE id=?`).run(
        fields.codexThreadId ?? null, fields.codexTurnId ?? null, fields.requestId ?? null,
        fields.responseId ?? null, fields.traceId ?? null, fields.browserTurnId ?? null, timestamp, id);
    })();
    return attemptFromRow(this.database.sqlite.query("SELECT * FROM mission_attempts WHERE id=?").get(id));
  }

  transitionOperation(id: string, status: MissionOperationStatus, expectedFencingToken: number,
    fields: { output?: unknown; observedEffect?: unknown } = {}): MissionOperationRecord {
    assertEnum(status, OPERATION_STATUSES, "operation status");
    const current = operationFromRow(this.database.sqlite.query("SELECT * FROM mission_operations WHERE id=?").get(id));
    assertTransition(current.status, status, OPERATION_TRANSITIONS, "operation");
    const timestamp = now();
    const outputText = fields.output === undefined ? json(current.output) : json(fields.output);
    const observedEffectText = fields.observedEffect === undefined
      ? json(current.observedEffect) : json(fields.observedEffect);
    const mutate = () => {
      if (status === "DISPATCHING") assertOperationApprovalReady(this.database, id);
      this.database.sqlite.query(`UPDATE mission_operations SET status=?, output_json=?, output_hash=?, observed_effect_json=?,
      dispatch_started_at=CASE WHEN ? IN ('DISPATCHING','DISPATCHED') THEN COALESCE(dispatch_started_at,?) ELSE dispatch_started_at END,
      completed_at=CASE WHEN ?='COMPLETED' THEN ? ELSE completed_at END, updated_at=?, version=version+1 WHERE id=?`)
      .run(status, outputText, fields.output === undefined ? current.outputHash : sha256(outputText), observedEffectText,
        status, timestamp, status, timestamp, timestamp, id);
    };
    const event = status === "DISPATCHING" ? "MODEL_CONTINUATION"
      : status === "DISPATCHED" ? "TOOL_DISPATCHED"
      : status === "COMPLETED" ? "TOOL_COMPLETED" : undefined;
    if (event) this.mutateWithCheckpoint(current.missionId, expectedFencingToken, event,
      { operationId: id, status,
        missionEvent: status === "DISPATCHING" ? "TOOL_DISPATCH_STARTED" : status === "DISPATCHED" ? "TOOL_DISPATCHED" : "TOOL_COMPLETED",
        outputHash: fields.output === undefined ? current.outputHash : sha256(outputText),
        ...(status === "COMPLETED" ? { toolResultCommitted: true, authoritative: true } : {}) },
      mutate, { stepId: current.stepId, attemptId: current.attemptId, operationId: id });
    else this.database.sqlite.transaction(() => { this.assertFence(current.missionId, expectedFencingToken); mutate(); })();
    return operationFromRow(this.database.sqlite.query("SELECT * FROM mission_operations WHERE id=?").get(id));
  }

  /**
   * Record an already-ended native fileChange, not permission to execute one.
   * Codex on-request can finish a sandboxed patch without a reverse approval request.
   * Do not replay DISPATCHING (which grants dispatch authority), invent approval, or
   * relax assertOperationApprovalReady. Requested approvals retain their existing path.
   */
  settleUnpromptedAppServerFileChange(id: string, expectedFencingToken: number, fields: {
    codexItemId: string; threadId: string; turnId: string; status: string; output: unknown;
  }): MissionOperationRecord | null {
    return this.settleUnpromptedAppServerResult(id, expectedFencingToken, fields, "file_change");
  }

  // An ended command with a nonzero exit is evidence of failure, not permission
  // to dispatch, replay, or infer that partial effects were undone. Preserve its
  // safety classification and reuse the same correlation/lease fence as success.
  settleUnpromptedAppServerCommandFailure(id: string, expectedFencingToken: number, fields: {
    codexItemId: string; threadId: string; turnId: string; status: string; output: unknown; command: string; cwd?: string;
  }): MissionOperationRecord | null {
    return this.settleUnpromptedAppServerResult(id, expectedFencingToken, fields, "command_failure");
  }

  // item/completed is retrospective evidence from the leased native executor, not
  // a request to dispatch. A conservative safety classification must not cause a
  // second approval check after the command has already ended. Existing approval
  // rows still exclude this path; dispatch/replay policy and safety stay unchanged.
  settleUnpromptedAppServerCommandCompletion(id: string, expectedFencingToken: number, fields: {
    codexItemId: string; threadId: string; turnId: string; status: string; output: unknown; command: string; cwd?: string;
  }): MissionOperationRecord | null {
    return this.settleUnpromptedAppServerResult(id, expectedFencingToken, fields, "command_completion");
  }

  private settleUnpromptedAppServerResult(id: string, expectedFencingToken: number, fields: {
    codexItemId: string; threadId: string; turnId: string; status: string; output: unknown; command?: string; cwd?: string;
  }, kind: "file_change" | "command_failure" | "command_completion"): MissionOperationRecord | null {
    return this.database.sqlite.transaction(() => {
      const current = this.getOperation(id);
      if (!current) throw new MissionRuntimeError("Mission operation not found", "not_found");
      this.assertFence(current.missionId, expectedFencingToken);
      const approvals = this.database.sqlite.query("SELECT COUNT(*) AS count FROM approval_requests WHERE operation_id=?")
        .get(id) as { count: number };
      if (approvals.count !== 0) return null;
      const expected = current.expectedEffect && typeof current.expectedEffect === "object"
        && !Array.isArray(current.expectedEffect) ? current.expectedEffect as Record<string, unknown> : {};
      const observed = current.observedEffect && typeof current.observedEffect === "object"
        && !Array.isArray(current.observedEffect) ? current.observedEffect as Record<string, unknown> : {};
      const output = fields.output && typeof fields.output === "object" && !Array.isArray(fields.output)
        ? fields.output as Record<string, unknown> : {};
      const commandFailure = kind === "command_failure";
      const commandResult = commandFailure || kind === "command_completion";
      const validResult = commandResult
        ? current.toolName === "shell_command" && typeof output.output === "string"
          && typeof output.exitCode === "number" && Number.isInteger(output.exitCode)
          && (commandFailure ? fields.status === "failed" && output.exitCode !== 0
            : fields.status === "completed" && output.exitCode === 0)
          && !!fields.command && observed.codexExecutionCommand === fields.command
        : current.safetyClass === "VERIFIABLE_SIDE_EFFECT"
          && ["apply_patch", "file_change"].includes(current.toolName) && Array.isArray(output.changes);
      if (current.status !== "PREPARED" || !validResult
        || !fields.codexItemId || expected.relayCallId !== fields.codexItemId
        || observed.codexItemId !== fields.codexItemId
        || output.status !== fields.status) {
        throw new MissionRuntimeError("Unprompted native result lacks exact prepared item correlation",
          "operation_identity_conflict");
      }
      const timestamp = now();
      const boundary = this.database.sqlite.query(`SELECT ma.request_id,ma.codex_thread_id,ma.codex_turn_id,
        ma.status AS attempt_status,m.status AS mission_status,
        CASE WHEN m.owner_instance_id IS NOT NULL AND datetime(m.lease_expires_at)>datetime(?)
          AND tl.thread_id=ma.codex_thread_id AND tl.mission_id=m.id
          AND tl.owner_instance_id=m.owner_instance_id AND tl.fence_token=m.fencing_token
          AND datetime(tl.lease_expires_at)>datetime(?) THEN 1 ELSE 0 END AS lease_active
        FROM mission_attempts ma JOIN missions m ON m.id=ma.mission_id
        JOIN mission_steps ms ON ms.id=ma.step_id AND ms.current_attempt_id=ma.id AND m.current_step_id=ms.id
        LEFT JOIN mission_thread_leases tl ON tl.thread_id=ma.codex_thread_id
        WHERE ma.id=? AND ma.mission_id=?`).get(timestamp, timestamp, current.attemptId, current.missionId) as {
          request_id: string | null; codex_thread_id: string | null; codex_turn_id: string | null;
          attempt_status: string; mission_status: string; lease_active: number;
        } | null;
      if (!boundary?.request_id?.startsWith("app-server-approval:")
        || !fields.threadId || !fields.turnId
        || boundary.codex_thread_id !== fields.threadId || boundary.codex_turn_id !== fields.turnId
        || !["STARTED", "ACTIVE"].includes(boundary.attempt_status)
        || !["RUNNING", "RECOVERING"].includes(boundary.mission_status) || boundary.lease_active !== 1) {
        throw new MissionRuntimeError("Unprompted native result is not from the leased active App Server turn",
          "operation_identity_conflict");
      }
      const status = fields.status === "completed" ? "COMPLETED" : fields.status === "failed" ? "FAILED" : "UNKNOWN";
      const outputText = json(fields.output);
      const outputHash = sha256(outputText);
      const changed = this.database.sqlite.query(`UPDATE mission_operations SET status=?,output_json=?,
        output_hash=?,observed_effect_json=?,completed_at=?,updated_at=?,version=version+1
        WHERE id=? AND status='PREPARED'`).run(status, outputText, outputHash, json({ ...observed,
          // Actual executor cwd, committed only after exact item/command/leased-turn checks.
          // Never synthesize the omitted model workdir or use the mutable conversation cwd.
          ...(commandResult ? { nativeCommandResultObserved: true,
            codexExecutionCwd: typeof fields.cwd === "string" ? fields.cwd : null }
            : { changes: output.changes, nativeFileResultObserved: true }), appServerStatus: fields.status,
          approvalRequestObserved: false, codexThreadId: fields.threadId, codexTurnId: fields.turnId,
        }), status === "COMPLETED" ? timestamp : null, timestamp, id).changes;
      if (changed !== 1) throw new MissionRuntimeError("Native result lost its prepared boundary", "fencing_conflict");
      // This timestamp is observation time only: dispatch_started_at remains unknown.
      const refs = { missionId: current.missionId, stepId: current.stepId,
        attemptId: current.attemptId, operationId: id };
      this.insertCheckpoint({ ...refs, eventType: "TOOL_DISPATCHED", state: {
        missionEvent: commandResult ? "NATIVE_COMMAND_RESULT_OBSERVED" : "NATIVE_FILE_RESULT_OBSERVED",
        operationId: id, codexItemId: fields.codexItemId,
        status, retrospective: true, dispatchAuthorizationGranted: false, approvalRequestObserved: false,
      } }, expectedFencingToken, timestamp);
      this.insertCheckpoint({ ...refs,
        eventType: status === "COMPLETED" ? "TOOL_COMPLETED" : "MISSION_STATE_CHANGE",
        state: { missionEvent: commandResult ? "NATIVE_COMMAND_RESULT_COMMITTED" : "NATIVE_FILE_RESULT_COMMITTED",
          operationId: id, status, outputHash,
          toolResultCommitted: true, authoritative: true },
      }, expectedFencingToken, timestamp);
      return this.getOperation(id)!;
    })();
  }

  /** Retain the observed fixed-Codex shell timeout deserialization rejection.
   * ShellCommandHandler parses arguments before run_exec_like/approval/execution
   * (Codex 0.146.1, 79b4f03d, Apache-2.0). Reuse our existing pre-approval
   * cancellation boundary; do not coerce arguments or manufacture dispatch.
   * Other parse errors remain unsupported until their boundaries are verified. */
  settlePreApprovalShellArgumentFailure(id: string, expectedFencingToken: number, fields: {
    callId: string; attemptId: string; threadId: string | null; turnId: string | null;
    arguments: unknown; output: string; status?: unknown;
  }): MissionOperationRecord | null {
    return this.database.sqlite.transaction(() => {
      const current = this.getOperation(id);
      if (!current) throw new MissionRuntimeError("Mission operation not found", "not_found");
      const input = current.input && typeof current.input === "object" && !Array.isArray(current.input)
        ? current.input as Record<string, unknown> : {};
      const expected = current.expectedEffect && typeof current.expectedEffect === "object"
        ? current.expectedEffect as Record<string, unknown> : {};
      const match = /^failed to parse function arguments: invalid type: string "([0-9]{1,20})", expected u64 at line [1-9][0-9]* column [1-9][0-9]*$/.exec(fields.output);
      if (current.toolName !== "shell_command" || !match || input.timeout_ms !== match[1]
        || typeof input.command !== "string" || !isDeepStrictEqual(fields.arguments, current.input)
        || expected.relayCallId !== fields.callId || current.attemptId !== fields.attemptId
        || fields.status != null) return null;
      this.assertFence(current.missionId, expectedFencingToken);
      const timestamp = now();
      const boundary = this.database.sqlite.query(`SELECT ma.request_id,ma.codex_thread_id,ma.codex_turn_id,
        ma.status AS attempt_status,m.status AS mission_status,
        (SELECT count(*) FROM approval_requests ar WHERE ar.operation_id=mo.id) AS approval_count
        ,CASE WHEN m.owner_instance_id IS NOT NULL AND datetime(m.lease_expires_at)>datetime(?)
          AND tl.thread_id=ma.codex_thread_id AND tl.mission_id=m.id
          AND tl.owner_instance_id=m.owner_instance_id AND tl.fence_token=m.fencing_token
          AND datetime(tl.lease_expires_at)>datetime(?) THEN 1 ELSE 0 END AS lease_active
        FROM mission_operations mo JOIN mission_attempts ma ON ma.id=mo.attempt_id
        JOIN missions m ON m.id=ma.mission_id
        JOIN mission_steps ms ON ms.id=ma.step_id AND ms.current_attempt_id=ma.id AND m.current_step_id=ms.id
        LEFT JOIN mission_thread_leases tl ON tl.thread_id=ma.codex_thread_id WHERE mo.id=?`)
        .get(timestamp, timestamp, id) as { request_id: string | null; approval_count: number;
          codex_thread_id: string | null; codex_turn_id: string | null; attempt_status: string;
          mission_status: string; lease_active: number } | null;
      if (current.status !== "PREPARED" || current.version !== 1 || current.observedEffect !== null
        || current.output !== null || current.outputHash !== null || current.dispatchStartedAt !== null
        || current.completedAt !== null || !boundary?.request_id?.startsWith("app-server-approval:")
        || boundary.approval_count !== 0 || !fields.threadId || !fields.turnId
        || boundary.codex_thread_id !== fields.threadId || boundary.codex_turn_id !== fields.turnId
        || !["STARTED", "ACTIVE"].includes(boundary.attempt_status)
        || !["RUNNING", "RECOVERING"].includes(boundary.mission_status) || boundary.lease_active !== 1) {
        throw new MissionRuntimeError("Shell argument rejection boundary is not proven", "approval_required");
      }
      const output = { callId: fields.callId, type: "function_call_output", output: fields.output, status: null,
        authoritative: true, preApprovalValidationFailure: true, failureKind: "SHELL_ARGUMENT_VALIDATION",
        approvalRequestObserved: false, sideEffectDispatched: false, trustedSuccess: false };
      const settled = this.transitionOperation(id, "CANCELLED", expectedFencingToken, { output });
      this.insertCheckpoint({ missionId: current.missionId, stepId: current.stepId,
        attemptId: current.attemptId, operationId: id, eventType: "MISSION_STATE_CHANGE",
        state: { missionEvent: "TOOL_PRE_APPROVAL_VALIDATION_FAILED", operationId: id,
          callId: fields.callId, failureKind: output.failureKind, outputHash: settled.outputHash,
          authoritative: true, approvalRequestObserved: false, sideEffectDispatched: false, trustedSuccess: false } },
      expectedFencingToken, now());
      return settled;
    })();
  }

  /**
   * Settle the exact Codex apply_patch grammar rejection that occurs before any App Server
   * approval request or physical file-change boundary. The Tool Result is authoritative,
   * but the side effect was never executed and must never be represented as completed.
   */
  settlePreApprovalPatchValidationFailure(id: string, expectedFencingToken: number, fields: {
    callId: string; output: string; outputType: "custom_tool_call_output"; status?: unknown;
  }): MissionOperationRecord {
    const current = this.getOperation(id);
    if (!current) throw new MissionRuntimeError("Mission operation not found", "not_found");
    const expected = current.expectedEffect && typeof current.expectedEffect === "object"
      && !Array.isArray(current.expectedEffect) ? current.expectedEffect as Record<string, unknown> : {};
    const observed = current.observedEffect && typeof current.observedEffect === "object"
      && !Array.isArray(current.observedEffect) ? current.observedEffect as Record<string, unknown> : {};
    const toolName = current.toolName.trim().toLowerCase();
    if ((toolName !== "apply_patch" && toolName !== "file_change")
      || expected.relayCallId !== fields.callId || typeof observed.codexItemId === "string"
      || !/^apply_patch verification failed:\s*(?:invalid hunk|invalid patch|the first line|the last line|patch text)/i
        .test(fields.output.trim())) {
      throw new MissionRuntimeError("Tool output is not an exact pre-approval patch validation failure",
        "operation_identity_conflict");
    }
    if (current.status === "CANCELLED") {
      const prior = current.output && typeof current.output === "object" && !Array.isArray(current.output)
        ? current.output as Record<string, unknown> : {};
      if (prior.callId !== fields.callId || prior.type !== fields.outputType || prior.output !== fields.output
        || prior.preApprovalValidationFailure !== true || prior.approvalRequestObserved !== false
        || prior.sideEffectDispatched !== false || prior.trustedSuccess !== false) {
        throw new MissionRuntimeError("Cancelled pre-approval patch failure does not match the replay",
          "operation_identity_conflict");
      }
      return current;
    }
    if (current.status !== "PREPARED") {
      throw new MissionRuntimeError("Pre-approval patch failure is no longer at the prepared boundary",
        "operation_dispatch_boundary_invalid");
    }
    const timestamp = now();
    const output = {
      callId: fields.callId,
      type: fields.outputType,
      output: fields.output,
      status: fields.status ?? null,
      authoritative: true,
      preApprovalValidationFailure: true,
      failureKind: "APPLY_PATCH_GRAMMAR_VALIDATION",
      approvalRequestObserved: false,
      sideEffectDispatched: false,
      trustedSuccess: false,
    };
    const outputText = json(output);
    this.database.sqlite.transaction(() => {
      this.assertFence(current.missionId, expectedFencingToken);
      const boundary = this.database.sqlite.query(`SELECT mo.status,ma.request_id,
        (SELECT COUNT(*) FROM approval_requests ar WHERE ar.operation_id=mo.id) AS approval_count
        FROM mission_operations mo JOIN mission_attempts ma ON ma.id=mo.attempt_id WHERE mo.id=?`)
        .get(id) as { status: string; request_id: string | null; approval_count: number } | null;
      if (!boundary || boundary.status !== "PREPARED"
        || !boundary.request_id?.startsWith("app-server-approval:") || boundary.approval_count !== 0) {
        throw new MissionRuntimeError("Pre-approval patch failure boundary is not proven", "approval_required");
      }
      const changed = this.database.sqlite.query(`UPDATE mission_operations SET status='CANCELLED',output_json=?,
        output_hash=?,observed_effect_json=?,updated_at=?,version=version+1
        WHERE id=? AND status='PREPARED'`).run(outputText, sha256(outputText), json({ ...observed,
          codexItemId: null, preApprovalValidationFailure: true, sideEffectDispatched: false }), timestamp, id).changes;
      if (changed !== 1) throw new MissionRuntimeError("Pre-approval patch failure settlement lost its boundary",
        "fencing_conflict");
      this.insertCheckpoint({ missionId: current.missionId, stepId: current.stepId,
        attemptId: current.attemptId, operationId: current.id, eventType: "MISSION_STATE_CHANGE",
        state: { missionEvent: "TOOL_PRE_APPROVAL_VALIDATION_FAILED", operationId: current.id,
          callId: fields.callId, failureKind: "APPLY_PATCH_GRAMMAR_VALIDATION", authoritative: true,
          approvalRequestObserved: false, sideEffectDispatched: false, trustedSuccess: false } },
      expectedFencingToken, timestamp);
    })();
    return this.getOperation(id)!;
  }

  bindOperationExecution(id: string, expectedFencingToken: number, fields: {
    codexItemId: string; command?: string; mcpServerName?: string; mcpToolName?: string;
  }): MissionOperationRecord {
    const current = this.getOperation(id);
    if (!current) throw new MissionRuntimeError("Mission operation not found", "not_found");
    if (isOperationTerminal(current.status)) return current;
    const previous = current.observedEffect && typeof current.observedEffect === "object"
      && !Array.isArray(current.observedEffect) ? current.observedEffect as Record<string, unknown> : {};
    const operationInput = current.input && typeof current.input === "object" && !Array.isArray(current.input)
      ? current.input as Record<string, unknown> : {};
    if (typeof previous.codexItemId === "string" && previous.codexItemId !== fields.codexItemId) {
      throw new MissionRuntimeError("Operation is already bound to another Codex execution item", "operation_identity_conflict");
    }
    if (fields.mcpServerName !== undefined && previous.mcpServerName !== undefined
      && previous.mcpServerName !== fields.mcpServerName) {
      throw new MissionRuntimeError("Operation is already bound to another MCP server", "operation_identity_conflict");
    }
    if (fields.mcpToolName !== undefined && previous.mcpToolName !== undefined
      && previous.mcpToolName !== fields.mcpToolName) {
      throw new MissionRuntimeError("Operation is already bound to another MCP tool", "operation_identity_conflict");
    }
    if (fields.mcpServerName !== undefined
      && (typeof operationInput.server === "string" || typeof operationInput.serverName === "string")
      && operationInput.server !== fields.mcpServerName && operationInput.serverName !== fields.mcpServerName) {
      throw new MissionRuntimeError("MCP server disagrees with the prepared Operation", "operation_identity_conflict");
    }
    if (fields.mcpToolName !== undefined && typeof operationInput.tool === "string"
      && operationInput.tool !== fields.mcpToolName && operationInput.name !== fields.mcpToolName) {
      throw new MissionRuntimeError("MCP tool disagrees with the prepared Operation", "operation_identity_conflict");
    }
    const observedEffect = { ...previous, codexItemId: fields.codexItemId,
      ...(fields.command ? { codexExecutionCommand: fields.command } : {}),
      ...(fields.mcpServerName ? { mcpServerName: fields.mcpServerName } : {}),
      ...(fields.mcpToolName ? { mcpToolName: fields.mcpToolName } : {}) };
    if (previous.codexItemId === fields.codexItemId
      && (fields.command === undefined || previous.codexExecutionCommand === fields.command)
      && (fields.mcpServerName === undefined || previous.mcpServerName === fields.mcpServerName)
      && (fields.mcpToolName === undefined || previous.mcpToolName === fields.mcpToolName)) return current;
    const timestamp = now();
    this.database.sqlite.transaction(() => {
      this.assertFence(current.missionId, expectedFencingToken);
      this.database.sqlite.query(`UPDATE mission_operations SET observed_effect_json=?,updated_at=?,version=version+1
        WHERE id=?`).run(json(observedEffect), timestamp, id);
      this.insertCheckpoint({ missionId: current.missionId, stepId: current.stepId, attemptId: current.attemptId,
        operationId: current.id, eventType: "MISSION_STATE_CHANGE",
        state: { missionEvent: "TOOL_EXECUTION_CORRELATED", operationId: current.id,
          codexItemId: fields.codexItemId } }, expectedFencingToken, timestamp);
    })();
    return this.getOperation(id)!;
  }

  reopenSafeOperation(id: string, expectedFencingToken: number): MissionOperationRecord {
    const current = this.getOperation(id);
    if (!current) throw new MissionRuntimeError("Mission operation not found", "not_found");
    if (current.status !== "FAILED" || (current.safetyClass !== "READ_ONLY" && current.safetyClass !== "IDEMPOTENT")) {
      throw new MissionRuntimeError("Only failed safe operations can be reopened", "unsafe_operation_replay");
    }
    const timestamp = now();
    this.database.sqlite.transaction(() => {
      this.assertFence(current.missionId, expectedFencingToken);
      this.database.sqlite.query(`UPDATE mission_operations SET status='PREPARED',dispatch_started_at=NULL,updated_at=?,
        version=version+1 WHERE id=? AND status='FAILED'`).run(timestamp, id);
      this.insertCheckpoint({ missionId: current.missionId, stepId: current.stepId, attemptId: current.attemptId,
        operationId: current.id, eventType: "MODEL_CONTINUATION",
        state: { missionEvent: "SAFE_OPERATION_RETRY_PREPARED", operationId: current.id,
          safetyClass: current.safetyClass } }, expectedFencingToken, timestamp);
    })();
    return this.getOperation(id)!;
  }

  acquireMissionLease(missionId: string, instanceId: string, leaseMs: number, at = new Date()): MissionRecord {
    if (leaseMs <= 0 || !Number.isFinite(leaseMs)) throw new MissionRuntimeError("Lease duration must be positive", "invalid_lease");
    const expires = new Date(at.getTime() + leaseMs).toISOString();
    return this.database.sqlite.transaction(() => {
      const current = this.requireMission(missionId);
      const knownThreadId = this.knownThreadIdForMission(current);
      const knownThreadLease = this.findThreadLeaseForMission(current);
      const threadId = knownThreadLease?.threadId ?? knownThreadId;
      if (threadId) {
        const threadLease = knownThreadLease ?? this.getThreadLease(threadId);
        const leasedMission = threadLease?.missionId ? this.getMission(threadLease.missionId) : null;
        const terminalLease = leasedMission !== null
          && ["COMPLETED", "FAILED_TERMINAL", "CANCELLED"].includes(leasedMission.status);
        const live = threadLease?.leaseExpiresAt !== null && threadLease?.leaseExpiresAt !== undefined
          && threadLease.leaseExpiresAt > at.toISOString() && threadLease.ownerInstanceId !== null && !terminalLease;
        if (live && (threadLease.missionId !== missionId || threadLease.ownerInstanceId !== instanceId)) {
          throw new MissionRuntimeError("Codex thread lease is held by another live Mission writer", "thread_lease_conflict");
        }
        const newGeneration = !threadLease || !live || threadLease.missionId !== missionId
          || threadLease.ownerInstanceId !== instanceId;
        const nextEpoch = threadLease ? threadLease.leaseEpoch + (newGeneration ? 1 : 0) : 1;
        const priorFence = Math.max(threadLease?.fenceToken ?? 0, current.fencingToken);
        const nextFence = newGeneration ? priorFence + 1 : threadLease!.fenceToken;
        if (threadLease?.missionId && threadLease.missionId !== missionId) {
          this.database.sqlite.query(`UPDATE missions SET owner_instance_id=NULL,lease_expires_at=NULL,
            fencing_token=CASE WHEN fencing_token<? THEN ? ELSE fencing_token END,updated_at=?,version=version+1
            WHERE id=?`).run(nextFence, nextFence, at.toISOString(), threadLease.missionId);
        }
        this.database.sqlite.query(`INSERT INTO mission_thread_leases(
          thread_id,mission_id,owner_instance_id,lease_epoch,fence_token,lease_expires_at,created_at,updated_at
        ) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(thread_id) DO UPDATE SET
          mission_id=excluded.mission_id,owner_instance_id=excluded.owner_instance_id,
          lease_epoch=excluded.lease_epoch,fence_token=excluded.fence_token,
          lease_expires_at=excluded.lease_expires_at,updated_at=excluded.updated_at,
          version=mission_thread_leases.version+1`).run(threadId, missionId, instanceId, nextEpoch, nextFence,
          expires, at.toISOString(), at.toISOString());
        const changed = this.database.sqlite.query(`UPDATE missions SET owner_instance_id=?,lease_expires_at=?,
          fencing_token=?,updated_at=?,version=version+1 WHERE id=? AND fencing_token=?`)
          .run(instanceId, expires, nextFence, at.toISOString(), missionId, current.fencingToken).changes;
        if (!changed) throw new MissionRuntimeError("Mission thread lease acquisition was fenced", "fencing_conflict");
        return this.requireMission(missionId);
      }
      const live = current.leaseExpiresAt !== null && current.leaseExpiresAt > at.toISOString();
      if (live && current.ownerInstanceId !== instanceId) {
        throw new MissionRuntimeError("Mission lease is held by another live owner", "lease_conflict");
      }
      const newOwner = current.ownerInstanceId !== instanceId || !live;
      const changed = this.database.sqlite.query(`UPDATE missions SET owner_instance_id=?, lease_expires_at=?,
        fencing_token=fencing_token+?, updated_at=?, version=version+1 WHERE id=? AND fencing_token=?`)
        .run(instanceId, expires, newOwner ? 1 : 0, at.toISOString(), missionId, current.fencingToken).changes;
      if (!changed) throw new MissionRuntimeError("Mission lease acquisition was fenced", "fencing_conflict");
      return this.requireMission(missionId);
    })();
  }

  takeoverExpiredMission(missionId: string, instanceId: string, leaseMs: number, at = new Date()): MissionRecord {
    return this.acquireMissionLease(missionId, instanceId, leaseMs, at);
  }

  renewMissionLease(missionId: string, instanceId: string, expectedFencingToken: number, leaseMs: number, at = new Date()): MissionRecord {
    if (leaseMs <= 0 || !Number.isFinite(leaseMs)) throw new MissionRuntimeError("Lease duration must be positive", "invalid_lease");
    const expires = new Date(at.getTime() + leaseMs).toISOString();
    const mission = this.requireMission(missionId);
    const threadLease = this.findThreadLeaseForMission(mission);
    if (threadLease) {
      return this.database.sqlite.transaction(() => {
        const threadChanged = this.database.sqlite.query(`UPDATE mission_thread_leases SET lease_expires_at=?,updated_at=?,
          version=version+1 WHERE thread_id=? AND mission_id=? AND owner_instance_id=? AND fence_token=?
          AND lease_expires_at>?`).run(expires, at.toISOString(), threadLease.threadId, missionId, instanceId,
          expectedFencingToken, at.toISOString()).changes;
        if (!threadChanged) throw new MissionRuntimeError("Mission thread lease renewal was fenced or expired", "fencing_conflict");
        const missionChanged = this.database.sqlite.query(`UPDATE missions SET lease_expires_at=?,updated_at=?,version=version+1
          WHERE id=? AND owner_instance_id=? AND fencing_token=? AND lease_expires_at>?`)
          .run(expires, at.toISOString(), missionId, instanceId, expectedFencingToken, at.toISOString()).changes;
        if (!missionChanged) throw new MissionRuntimeError("Mission lease renewal was fenced or expired", "fencing_conflict");
        return this.requireMission(missionId);
      })();
    }
    const changed = this.database.sqlite.query(`UPDATE missions SET lease_expires_at=?,updated_at=?,version=version+1
      WHERE id=? AND owner_instance_id=? AND fencing_token=? AND lease_expires_at>?`)
      .run(expires, at.toISOString(), missionId, instanceId, expectedFencingToken, at.toISOString()).changes;
    if (!changed) throw new MissionRuntimeError("Mission lease renewal was fenced or expired", "fencing_conflict");
    return this.requireMission(missionId);
  }

  releaseMissionLease(missionId: string, instanceId: string, expectedFencingToken: number): MissionRecord {
    const mission = this.requireMission(missionId);
    const threadLease = this.findThreadLeaseForMission(mission);
    if (threadLease) {
      return this.database.sqlite.transaction(() => {
        const timestamp = now();
        const threadChanged = this.database.sqlite.query(`UPDATE mission_thread_leases SET mission_id=NULL,
          owner_instance_id=NULL,lease_expires_at=NULL,updated_at=?,version=version+1
          WHERE thread_id=? AND mission_id=? AND owner_instance_id=? AND fence_token=?`)
          .run(timestamp, threadLease.threadId, missionId, instanceId, expectedFencingToken).changes;
        if (!threadChanged) throw new MissionRuntimeError("Mission thread lease release was fenced", "fencing_conflict");
        const missionChanged = this.database.sqlite.query(`UPDATE missions SET owner_instance_id=NULL,lease_expires_at=NULL,
          updated_at=?,version=version+1 WHERE id=? AND owner_instance_id=? AND fencing_token=?`)
          .run(timestamp, missionId, instanceId, expectedFencingToken).changes;
        if (!missionChanged) throw new MissionRuntimeError("Mission lease release was fenced", "fencing_conflict");
        return this.requireMission(missionId);
      })();
    }
    const changed = this.database.sqlite.query(`UPDATE missions SET owner_instance_id=NULL,lease_expires_at=NULL,
      updated_at=?,version=version+1 WHERE id=? AND owner_instance_id=? AND fencing_token=?`)
      .run(now(), missionId, instanceId, expectedFencingToken).changes;
    if (!changed) throw new MissionRuntimeError("Mission lease release was fenced", "fencing_conflict");
    return this.requireMission(missionId);
  }

  checkpoint(input: { missionId: string; stepId?: string; attemptId?: string; operationId?: string;
    eventType: MissionCheckpointEvent; state: unknown }, expectedFencingToken: number): MissionCheckpointRecord {
    let checkpoint!: MissionCheckpointRecord;
    this.mutateWithCheckpoint(input.missionId, expectedFencingToken, input.eventType, input.state, () => {}, input, value => { checkpoint = value; });
    return checkpoint;
  }

  recoverExpiredMission(missionId: string, instanceId: string, leaseMs: number, at = new Date(),
    failureDomain: MissionFailureDomain = "LEASE_EXPIRED"): RecoveryPlan | null {
    const before = this.requireMission(missionId);
    if (!ACTIVE_MISSION_STATUSES.includes(before.status as any)) return null;
    if (before.leaseExpiresAt && before.leaseExpiresAt > at.toISOString()) return null;
    const owned = this.takeoverExpiredMission(missionId, instanceId, leaseMs, at);
    this.reconcileInternalProtocolOperations(missionId, owned.fencingToken);
    const operations = this.listOperations(missionId);
    const completed: string[] = [], retryable: string[] = [], verify: string[] = [], unknown: string[] = [];
    for (const operation of operations) {
      if (isOperationTerminal(operation.status)) completed.push(operation.id);
      else if (operation.status === "PREPARED") {
        // A prepared non-idempotent side effect has no durable dispatch
        // confirmation.  It must never be selected by startup recovery for
        // automatic execution, even though it has not entered DISPATCHING.
        if (operation.safetyClass === "NON_IDEMPOTENT_SIDE_EFFECT") unknown.push(operation.id);
        else retryable.push(operation.id);
      } else if (operation.status === "FAILED" && (operation.safetyClass === "READ_ONLY" || operation.safetyClass === "IDEMPOTENT")) {
        retryable.push(operation.id);
      }
      else if (operation.status === "DISPATCHING" || operation.status === "DISPATCHED") {
        if (operation.safetyClass === "READ_ONLY" || operation.safetyClass === "IDEMPOTENT") retryable.push(operation.id);
        else if (operation.safetyClass === "VERIFIABLE_SIDE_EFFECT") verify.push(operation.id);
        else unknown.push(operation.id);
      }
    }
    const activeAttempts = this.listAttempts(missionId).filter(attempt => NON_TERMINAL_ATTEMPTS.includes(attempt.status as any));
    const activeAttempt = activeAttempts.at(-1);
    const recommendedAction = unknown.length ? "WAITING_USER" : verify.length ? "VERIFY_BEFORE_RESUME" : "RESUME_SAFE";
    const ladder = recoveryLadderStep(failureDomain);
    const reconciliationReason = unknown.length ? "NON_IDEMPOTENT_OPERATION_REQUIRES_USER_DECISION" : undefined;
    const plan: RecoveryPlan = { missionId, reconciliationReason, fromStatus: before.status, fromCheckpointSeq: owned.lastCheckpointSeq,
      currentStepId: owned.currentStepId, interruptedAttemptId: activeAttempt?.id ?? null,
      completedOperations: completed, retryableOperations: retryable,
      verifyRequiredOperations: verify, unknownOperations: unknown, recommendedAction,
      failureDomain, recoveryAction: unknown.length ? "WAITING_USER"
        : verify.length ? "RECONCILE_OPERATION" : ladder.action,
      recoveryLevel: ladder.level, component: ladder.component,
      recoveryAttempt: this.countRecoveryEvents(missionId, "RECOVERY_PLAN_CREATED") + 1,
      overallRecoveryAttempt: before.recoveryCount + 1, fencingToken: owned.fencingToken };
    this.database.sqlite.transaction(() => {
      this.assertFence(missionId, owned.fencingToken);
      for (const attempt of activeAttempts) this.database.sqlite.query(`UPDATE mission_attempts SET status='INTERRUPTED',ended_at=?,
        last_progress_at=?,version=version+1 WHERE id=?`).run(at.toISOString(), at.toISOString(), attempt.id);
      for (const id of retryable) this.database.sqlite.query(`UPDATE mission_operations SET status=CASE
        WHEN status IN ('DISPATCHING','DISPATCHED') THEN 'FAILED' ELSE status END,
        output_json=CASE WHEN status IN ('DISPATCHING','DISPATCHED') THEN ? ELSE output_json END,
        updated_at=?,version=version+1 WHERE id=?`).run(json({ interrupted: true, retryable: true }), at.toISOString(), id);
      // PREPARED operations remain PREPARED: no dispatch was recorded, and
      // preserving that fact lets the user make a safe decision.  Only an
      // operation that crossed a dispatch boundary becomes UNKNOWN.
      for (const id of unknown) this.database.sqlite.query(`UPDATE mission_operations SET status='UNKNOWN',updated_at=?,version=version+1
        WHERE id=? AND status IN ('DISPATCHING','DISPATCHED')`)
        .run(at.toISOString(), id);
      if (owned.currentStepId) this.database.sqlite.query(`UPDATE mission_steps SET status='RECOVERING',version=version+1
        WHERE id=? AND status IN ('RUNNING','VERIFYING','RECOVERING')`).run(owned.currentStepId);
      const nextStatus = unknown.length ? "WAITING_USER" : "RECOVERING";
      this.database.sqlite.query(`UPDATE missions SET status=?,recovery_count=recovery_count+1,updated_at=?,version=version+1
        WHERE id=? AND fencing_token=?`).run(nextStatus, at.toISOString(), missionId, owned.fencingToken);
      this.database.sqlite.query(`INSERT INTO mission_recovery_events(id,mission_id,event_type,recovery_plan_json,created_at,fencing_token)
        VALUES(?,?,'RECOVERY_PLAN_CREATED',?,?,?)`).run(randomUUID(), missionId, json(plan), at.toISOString(), owned.fencingToken);
      this.insertCheckpoint({ missionId, stepId: owned.currentStepId ?? undefined, eventType: "MISSION_STATE_CHANGE",
        state: { missionEvent: "RECOVERY_PLAN_CREATED", recoveryPlan: plan, status: nextStatus } }, owned.fencingToken, at.toISOString());
    })();
    if (reconciliationReason) {
      this.recordRecoveryEvent(missionId, owned.fencingToken, reconciliationReason, {
        missionEvent: reconciliationReason,
        operationIds: unknown,
        recoveryPlan: plan,
      }, { stepId: owned.currentStepId ?? undefined });
    }
    return plan;
  }

  private requireMission(id: string): MissionRecord {
    const mission = this.getMission(id); if (!mission) throw new MissionRuntimeError("Mission not found", "not_found"); return mission;
  }
  private assertFence(missionId: string, expected: number): MissionRecord {
    const mission = this.requireMission(missionId);
    if (mission.fencingToken !== expected) throw new MissionRuntimeError("Stale Mission owner fencing token", "fencing_conflict");
    const threadLease = this.findThreadLeaseForMission(mission);
    if (threadLease && (threadLease.missionId !== missionId || threadLease.fenceToken !== expected
      || threadLease.ownerInstanceId !== mission.ownerInstanceId)) {
      throw new MissionRuntimeError("Stale Mission owner fencing token", "fencing_conflict");
    }
    return mission;
  }
  private mutateWithCheckpoint(missionId: string, expectedFencingToken: number, eventType: MissionCheckpointEvent,
    state: unknown, mutation: () => void, refs: { stepId?: string; attemptId?: string; operationId?: string } = {},
    capture?: (record: MissionCheckpointRecord) => void): void {
    this.database.sqlite.transaction(() => {
      this.assertFence(missionId, expectedFencingToken); mutation();
      const checkpoint = this.insertCheckpoint({ missionId, ...refs, eventType, state }, expectedFencingToken, now());
      capture?.(checkpoint);
    })();
  }
  private insertCheckpoint(input: { missionId: string; stepId?: string; attemptId?: string; operationId?: string;
    eventType: MissionCheckpointEvent; state: unknown }, fencingToken: number, timestamp: string): MissionCheckpointRecord {
    assertEnum(input.eventType, MISSION_CHECKPOINT_EVENTS, "checkpoint event");
    const sequence = (this.database.sqlite.query(`SELECT COALESCE(MAX(sequence),0)+1 AS next FROM (
      SELECT sequence FROM mission_checkpoints UNION ALL SELECT sequence FROM mission_journal_outbox
    )`).get() as { next: number }).next;
    const id = randomUUID(); const stateJson = json(input.state); const stateHash = sha256(stateJson);
    this.database.sqlite.query(`INSERT INTO mission_checkpoints(
      id,sequence,mission_id,step_id,attempt_id,operation_id,event_type,state_json,state_hash,created_at,fencing_token
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(id, sequence, input.missionId, input.stepId ?? null,
      input.attemptId ?? null, input.operationId ?? null, input.eventType, stateJson, stateHash, timestamp, fencingToken);
    const previous = this.database.sqlite.query("SELECT payload_hash FROM mission_journal_outbox ORDER BY sequence DESC LIMIT 1")
      .get() as { payload_hash: string } | null;
    const payload = json({ schemaVersion: 1, sequence, timestamp, missionId: input.missionId,
      stepId: input.stepId ?? null, attemptId: input.attemptId ?? null, operationId: input.operationId ?? null,
      eventType: input.eventType, payloadHash: stateHash, previousRecordHash: previous?.payload_hash ?? null,
      redactedMetadata: { fencingToken } });
    const payloadHash = sha256(payload);
    this.database.sqlite.query(`INSERT INTO mission_journal_outbox(
      sequence,checkpoint_id,payload,payload_hash,previous_record_hash,created_at
    ) VALUES(?,?,?,?,?,?)`).run(sequence, id, payload, payloadHash, previous?.payload_hash ?? null, timestamp);
    this.database.sqlite.query("UPDATE missions SET last_checkpoint_seq=?,updated_at=? WHERE id=? AND fencing_token=?")
      .run(sequence, timestamp, input.missionId, fencingToken);
    return { id, sequence, missionId: input.missionId, stepId: input.stepId ?? null,
      attemptId: input.attemptId ?? null, operationId: input.operationId ?? null,
      eventType: input.eventType, state: input.state, stateHash, createdAt: timestamp, fencingToken };
  }
}
