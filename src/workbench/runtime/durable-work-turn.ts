import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import type { CodexJsonEvent, CodexRunResult } from "../types";
import type { MissionRepository } from "../mission/repository";
import { parseCodexAgentLoopHandoff } from "../mission/agent-loop-handoff";
import { DispatchAttemptStore, type DispatchAttemptRecord } from "./dispatch-attempt";
import { SequencedWorkTurnStore } from "./sequenced-work-turns";
import { StableCompletionBarrierStore } from "./stable-completion-barrier";

export interface DurableWorkTurnContext {
  readonly sequenceId: string;
  readonly workflowRunId: string;
  readonly acceptanceLineageId: string;
  readonly ordinal: 1 | 2;
  readonly dispatchAttemptId: string;
  threadId: string;
  readonly itemStartedIds: Set<string>;
  readonly itemCompletedIds: Set<string>;
  pendingApprovalCount: number;
  pendingUserInputCount: number;
}

export interface DurableWorkTurnStartupRecoveryReport {
  readonly preparedSafeToSend: readonly string[];
  readonly ambiguousAwaitingProof: readonly string[];
  readonly interruptedAfterAcknowledgement: readonly string[];
  readonly settledFromTerminal: readonly string[];
  readonly rebuiltBarrierSequenceIds: readonly string[];
  readonly validatedBarrierSequenceIds: readonly string[];
  readonly preservedInactiveMissionIdentities: readonly {
    readonly identity: string; readonly missionId: string; readonly reason: string;
  }[];
  readonly hardBlocked: readonly { readonly identity: string; readonly reason: string }[];
}

export type DurableMissionRecoveryAssessment =
  | { readonly allowed: true; readonly sequenceId: string; readonly roundOneDispatchAttemptId: string }
  | { readonly allowed: false; readonly reason: string };

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function required(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`Durable WORK Turn ${label} is required`);
  return normalized;
}

function provisionalThreadId(workflowRunId: string): string {
  return `pending:${required(workflowRunId, "workflowRunId")}`;
}

function terminalOperationStatus(status: string): boolean {
  return ["COMPLETED", "FAILED", "UNKNOWN", "CANCELLED"].includes(status);
}

export class DurableWorkTurnCoordinator {
  private readonly dispatches: DispatchAttemptStore;
  private readonly sequences: SequencedWorkTurnStore;
  private readonly barriers: StableCompletionBarrierStore;

  constructor(private readonly sqlite: Database, private readonly repository: MissionRepository) {
    this.dispatches = new DispatchAttemptStore(sqlite);
    this.sequences = new SequencedWorkTurnStore(sqlite);
    this.barriers = new StableCompletionBarrierStore(sqlite);
  }

  beginExternal(input: { workflowRunId: string; knownThreadId?: string; acceptanceLineageId: string;
    externalHumanSubmitId: string; dispatchKey: string; payload: string }): DurableWorkTurnContext {
    const transaction = this.sqlite.transaction(() => {
      const threadId = input.knownThreadId
        ? required(input.knownThreadId, "knownThreadId")
        : provisionalThreadId(input.workflowRunId);
      const sequence = this.sequences.create({
        workflowRunId: input.workflowRunId,
        threadId,
        acceptanceLineageId: input.acceptanceLineageId,
      });
      this.sequences.recordExternalHumanSubmit(sequence.id, input.externalHumanSubmitId);
      const transport = input.knownThreadId ? "exec_resume" : "exec_json";
      const dispatch = this.dispatches.prepare({
        threadId,
        acceptanceLineageId: sequence.acceptanceLineageId,
        workTurnOrdinal: 1,
        dispatchKey: input.dispatchKey,
        transport,
        payloadDigest: sha256(input.payload),
      });
      if (dispatch.state !== "PREPARED") {
        throw new Error(`Round 1 dispatch was already in unexpected state ${dispatch.state}`);
      }
      return this.context(sequence.id, sequence.workflowRunId, sequence.acceptanceLineageId, 1,
        dispatch.id, sequence.threadId);
    });
    return transaction();
  }

  beginAutomaticContinuation(previous: DurableWorkTurnContext, input: {
    threadId: string; dispatchKey: string; payload: string;
  }): DurableWorkTurnContext {
    const transaction = this.sqlite.transaction(() => {
      if (previous.ordinal !== 1) throw new Error("Only Round 1 may create the Round 2 automatic continuation");
      const inactive = this.inactiveMissionReason(previous.workflowRunId);
      if (inactive) throw new Error(`Automatic WORK Turn continuation blocked: ${inactive}`);
      const threadId = required(input.threadId, "Round 2 threadId");
      this.bindAndAcknowledge(previous, threadId);
      this.barriers.assertRoundTwoReady(previous.sequenceId);
      const prepared = this.dispatches.prepare({
        threadId,
        acceptanceLineageId: previous.acceptanceLineageId,
        workTurnOrdinal: 2,
        dispatchKey: input.dispatchKey,
        transport: "exec_resume",
        payloadDigest: sha256(input.payload),
      });
      if (prepared.state !== "PREPARED") {
        throw new Error(`Round 2 dispatch was already in unexpected state ${prepared.state}`);
      }
      return this.context(previous.sequenceId, previous.workflowRunId, previous.acceptanceLineageId, 2,
        prepared.id, threadId);
    });
    return transaction();
  }

  markDispatching(context: DurableWorkTurnContext): void {
    const transaction = this.sqlite.transaction(() => {
      const prepared = this.requiredDispatch(context.dispatchAttemptId);
      if (prepared.state !== "PREPARED") {
        throw new Error(`Physical WORK Turn send requires PREPARED, received ${prepared.state}`);
      }
      const dispatching = this.dispatches.transition(prepared.id, "DISPATCHING", {
        evidence: {
          sendAuthorized: true,
          transport: prepared.transport,
          workflowRunId: context.workflowRunId,
          physicalSendBoundary: true,
        },
      });
      this.sequences.recordWorkTurnDispatch(context.sequenceId, {
        ordinal: context.ordinal,
        origin: context.ordinal === 1 ? "EXTERNAL_HUMAN" : "AUTOMATIC_CONTINUATION",
        dispatchAttemptId: dispatching.id,
      });
    });
    transaction();
  }

  assessAutomaticMissionRecovery(workflowRunId: string): DurableMissionRecoveryAssessment {
    const sequence = this.sqlite.query(`
      SELECT id, external_human_submit_id FROM work_turn_sequences WHERE workflow_run_id = ?
    `).get(required(workflowRunId, "workflowRunId")) as {
      id: string; external_human_submit_id: string | null;
    } | null;
    if (!sequence) return { allowed: false, reason: "DURABLE_WORK_TURN_SEQUENCE_MISSING" };
    if (!sequence.external_human_submit_id) {
      return { allowed: false, reason: "EXTERNAL_HUMAN_SUBMIT_IDENTITY_MISSING" };
    }
    try {
      const inactive = this.inactiveMissionReason(workflowRunId);
      if (inactive) return { allowed: false, reason: inactive };
    } catch (error) {
      return { allowed: false, reason: error instanceof Error ? error.message : String(error) };
    }
    const roundOne = this.sqlite.query(`
      SELECT d.id, d.state FROM sequenced_work_turns w
      JOIN dispatch_attempts d ON d.id = w.dispatch_attempt_id
      WHERE w.sequence_id = ? AND w.ordinal = 1
    `).get(sequence.id) as { id: string; state: DispatchAttemptRecord["state"] } | null;
    if (!roundOne) return { allowed: false, reason: "ROUND_ONE_DISPATCH_EVIDENCE_MISSING" };
    if (roundOne.state !== "SETTLED") {
      return { allowed: false, reason: `ROUND_ONE_DISPATCH_NOT_SETTLED:${roundOne.state}` };
    }
    try {
      this.barriers.assertRoundTwoReady(sequence.id);
    } catch (error) {
      return { allowed: false,
        reason: `ROUND_ONE_STABLE_BARRIER_UNAVAILABLE:${error instanceof Error ? error.message : String(error)}` };
    }
    const roundTwo = this.sqlite.query(`
      SELECT d.state FROM dispatch_attempts d
      WHERE d.acceptance_lineage_id = (
        SELECT acceptance_lineage_id FROM work_turn_sequences WHERE id = ?
      ) AND d.work_turn_ordinal = 2 AND d.dispatch_key = ?
    `).get(sequence.id, `${workflowRunId}:work-turn:2`) as { state: DispatchAttemptRecord["state"] } | null;
    if (roundTwo && roundTwo.state !== "PREPARED") {
      return { allowed: false, reason: `ROUND_TWO_REPLAY_FORBIDDEN:${roundTwo.state}` };
    }
    return { allowed: true, sequenceId: sequence.id, roundOneDispatchAttemptId: roundOne.id };
  }

  beginRecoveryContinuation(workflowRunId: string, input: {
    threadId: string; dispatchKey: string; payload: string;
  }): DurableWorkTurnContext {
    const assessment = this.assessAutomaticMissionRecovery(workflowRunId);
    if (!assessment.allowed) throw new Error(`Durable Mission recovery blocked: ${assessment.reason}`);
    const sequence = this.sqlite.query(`
      SELECT thread_id, acceptance_lineage_id FROM work_turn_sequences WHERE id = ?
    `).get(assessment.sequenceId) as { thread_id: string; acceptance_lineage_id: string } | null;
    if (!sequence) throw new Error("Durable Mission recovery sequence disappeared");
    const previous = this.context(assessment.sequenceId, workflowRunId, sequence.acceptance_lineage_id, 1,
      assessment.roundOneDispatchAttemptId, sequence.thread_id);
    return this.beginAutomaticContinuation(previous, input);
  }

  observe(context: DurableWorkTurnContext, event: CodexJsonEvent): void {
    if (event.type === "thread.started" && typeof event.thread_id === "string") {
      this.bindAndAcknowledge(context, event.thread_id);
    }
    if (event.type === "item.started" && typeof event.item?.id === "string") {
      context.itemStartedIds.add(event.item.id);
    }
    if (event.type === "item.completed" && typeof event.item?.id === "string") {
      context.itemCompletedIds.add(event.item.id);
    }
    if (/approval/i.test(event.type)) context.pendingApprovalCount += 1;
    if (/user[_./-]?input/i.test(event.type)) context.pendingUserInputCount += 1;
  }

  settleSuccessful(context: DurableWorkTurnContext, result: CodexRunResult, finalMessage: string): void {
    if (result.cancelled || result.exitCode !== 0) throw new Error("Successful WORK Turn settlement requires a successful Codex result");
    if (!result.threadId) throw new Error("Successful WORK Turn settlement requires the observed Codex thread");
    this.bindAndAcknowledge(context, result.threadId);
    const current = this.requiredDispatch(context.dispatchAttemptId);
    const terminal = current.state === "ACKNOWLEDGED"
      ? this.dispatches.transition(current.id, "TERMINAL", {
        evidence: { exitCode: result.exitCode, streamDrained: true, finalMessageSha256: sha256(finalMessage) },
      })
      : current;
    const settled = terminal.state === "TERMINAL"
      ? this.dispatches.transition(terminal.id, "SETTLED", {
        evidence: { sqliteCommitted: true, streamDrained: true },
      })
      : terminal;
    if (settled.state !== "SETTLED") throw new Error(`WORK Turn could not settle from state ${settled.state}`);
  }

  /** Adapted from f897aec6b037185fc5ecbe4983faa27528a83a0d (MIT).
   * A closed cancelled runner ends transport, not work, effects or a continuation barrier.
   * Called only with the current live run's result; startup history is never rewritten here.
   */
  settleCancelled(context: DurableWorkTurnContext, result: CodexRunResult): void {
    if (!result.cancelled) throw new Error("Cancelled WORK Turn settlement requires a cancelled Codex result");
    // Unlike the older CLI path, cancellation alone does not prove App Server has closed.
    if (result.executionClosed !== true) return;
    this.sqlite.transaction(() => {
      const current = this.requiredDispatch(context.dispatchAttemptId);
      if (current.threadId !== context.threadId
        || (result.threadId && result.threadId !== current.threadId)
        || (current.state === "ACKNOWLEDGED" && !result.threadId)) {
        throw new Error("Cancelled WORK Turn thread identity mismatch");
      }
      if (current.state === "SETTLED" || current.state === "AMBIGUOUS") return;
      if (current.state === "DISPATCHING") {
        this.dispatches.transition(current.id, "AMBIGUOUS", {
          evidence: { cancelled: true, reason: "CANCELLED_BEFORE_AUTHORITATIVE_ACK", blindReplayAllowed: false },
        });
        return;
      }
      if (current.state !== "ACKNOWLEDGED"
        && !(current.state === "TERMINAL" && current.evidence?.cancelled === true)) {
        throw new Error(`Cancelled WORK Turn cannot settle from ${current.state}`);
      }
      const evidence = { cancelled: true, successful: false, executionClosed: true,
        exitCode: result.exitCode, observedThreadId: result.threadId, blindReplayAllowed: false };
      const terminal = current.state === "ACKNOWLEDGED"
        ? this.dispatches.transition(current.id, "TERMINAL", { evidence }) : current;
      this.dispatches.transition(terminal.id, "SETTLED", { evidence });
    })();
  }

  settleRoundOneAndCommitBarrier(context: DurableWorkTurnContext, result: CodexRunResult, input: {
    missionId: string; threadId: string; finalMessage: string;
  }): void {
    if (context.ordinal !== 1) throw new Error("Atomic Round 1 settlement requires ordinal 1");
    const transaction = this.sqlite.transaction(() => {
      this.settleSuccessful(context, result, input.finalMessage);
      this.commitRoundOneBarrier(context, input);
    });
    transaction();
  }

  commitRoundOneBarrier(context: DurableWorkTurnContext, input: {
    missionId: string; threadId: string; finalMessage: string;
  }): void {
    if (context.ordinal !== 1) throw new Error("Stable completion barrier is only committed for Round 1");
    const handoff = parseCodexAgentLoopHandoff(input.finalMessage);
    if (!handoff || handoff.missionId !== input.missionId) {
      throw new Error("Round 1 deterministic oracle requires an authoritative Codex agent-loop handoff");
    }
    if ([...context.itemStartedIds].some(id => !context.itemCompletedIds.has(id))) {
      throw new Error("Round 1 has non-terminal Codex items");
    }
    if (context.pendingApprovalCount !== 0 || context.pendingUserInputCount !== 0) {
      throw new Error("Round 1 cannot cross the stable barrier with pending human interaction");
    }
    const operations = this.repository.listOperations(input.missionId);
    const unknownOperationCount = operations.filter(operation => operation.status === "UNKNOWN").length;
    if (unknownOperationCount !== 0 || operations.some(operation => !terminalOperationStatus(operation.status))) {
      throw new Error("Round 1 cannot cross the stable barrier with non-terminal or unknown Operations");
    }
    const operationIds = new Set(operations.map(operation => operation.id));
    if (handoff.operationIds.some(operationId => !operationIds.has(operationId))) {
      throw new Error("Round 1 authoritative handoff references a non-durable Operation");
    }
    const mission = this.repository.getMission(input.missionId);
    if (!mission) throw new Error("Round 1 Mission was not found");
    const checkpoint = this.repository.checkpoint({
      missionId: mission.id,
      stepId: mission.currentStepId ?? undefined,
      eventType: "MODEL_CONTINUATION",
      state: {
        schemaVersion: 1,
        missionEvent: "WORK_TURN_FINAL_DURABLE",
        sequenceId: context.sequenceId,
        dispatchAttemptId: context.dispatchAttemptId,
        ordinal: 1,
        finalMessageSha256: sha256(input.finalMessage),
        operationIds: handoff.operationIds,
      },
    }, mission.fencingToken);
    const authorityEvidenceId = randomUUID();
    const recordedAt = new Date().toISOString();
    this.sqlite.query(`
      INSERT INTO round_one_completion_authority(
        id, sequence_id, round_one_dispatch_attempt_id, source, expected_thread_id, observed_thread_id,
        acceptance_lineage_id, harness_terminal, work_turn_terminal, final_agent_message_durable,
        items_terminal, operations_terminal, unknown_operation_count, pending_approval_count,
        pending_user_input_count, stream_drained, provider_in_flight_count, sqlite_committed,
        checkpoint_committed, outbox_committed, deterministic_oracle_status, recorded_at
      ) VALUES (?, ?, ?, 'CANONICAL_RUNTIME_AGGREGATE', ?, ?, ?, 1, 1, 1, 1, 1, 0, 0, 0, 1, 0, 1, 1, 1, 'PASS', ?)
    `).run(authorityEvidenceId, context.sequenceId, context.dispatchAttemptId, input.threadId,
      input.threadId, context.acceptanceLineageId, recordedAt);
    const outbox = this.sqlite.query(`
      SELECT checkpoint_id FROM mission_journal_outbox WHERE checkpoint_id = ?
    `).get(checkpoint.id) as { checkpoint_id: string } | null;
    if (!outbox) throw new Error("Round 1 completion checkpoint was not committed to the outbox");
    this.barriers.commitRoundOne({ sequenceId: context.sequenceId,
      roundOneDispatchAttemptId: context.dispatchAttemptId, authorityEvidenceId });
  }

  fail(context: DurableWorkTurnContext, error: unknown): void {
    const current = this.requiredDispatch(context.dispatchAttemptId);
    const message = error instanceof Error ? error.message : String(error);
    if (current.state === "DISPATCHING") {
      this.dispatches.transition(current.id, "AMBIGUOUS", {
        evidence: { reason: message, blindReplayAllowed: false },
      });
      return;
    }
    if (current.state === "ACKNOWLEDGED") {
      const terminal = this.dispatches.transition(current.id, "TERMINAL", {
        evidence: { reason: message, failed: true },
      });
      this.dispatches.transition(terminal.id, "SETTLED", {
        evidence: { failed: true, blindReplayAllowed: false },
      });
    }
  }

  /** Release an ended writer, not the failed turn's replay or completion barriers. */
  releaseSettledFailureLease(context: DurableWorkTurnContext, result: CodexRunResult, instanceId: string): boolean {
    return this.sqlite.transaction(() => {
      if (result.executionClosed !== true || result.cancelled
        || !result.threadId || result.threadId !== context.threadId) return false;
      if (context.pendingApprovalCount !== 0 || context.pendingUserInputCount !== 0
        || [...context.itemStartedIds].some(id => !context.itemCompletedIds.has(id))) return false;
      const dispatch = this.requiredDispatch(context.dispatchAttemptId);
      if (dispatch.state !== "SETTLED" || dispatch.evidence?.failed !== true) return false;
      const mission = this.repository.getMission(context.workflowRunId);
      if (!mission || mission.status !== "WAITING_USER" || mission.ownerInstanceId !== instanceId) return false;
      if (this.repository.listAttempts(mission.id).some(attempt =>
        ["CREATED", "STARTED", "ACTIVE"].includes(attempt.status))) return false;
      if (this.repository.listOperations(mission.id).some(operation =>
        !["COMPLETED", "FAILED", "CANCELLED"].includes(operation.status))) return false;
      const unsettled = this.sqlite.query(`SELECT id FROM dispatch_attempts
        WHERE thread_id=? AND state!='SETTLED' LIMIT 1`).get(context.threadId);
      if (unsettled) return false;
      this.repository.releaseMissionLease(mission.id, instanceId, mission.fencingToken);
      return true;
    })();
  }

  recoverOnStartup(): DurableWorkTurnStartupRecoveryReport {
    const report: {
      preparedSafeToSend: string[];
      ambiguousAwaitingProof: string[];
      interruptedAfterAcknowledgement: string[];
      settledFromTerminal: string[];
      rebuiltBarrierSequenceIds: string[];
      validatedBarrierSequenceIds: string[];
      preservedInactiveMissionIdentities: Array<{ identity: string; missionId: string; reason: string }>;
      hardBlocked: Array<{ identity: string; reason: string }>;
    } = {
      preparedSafeToSend: [], ambiguousAwaitingProof: [], interruptedAfterAcknowledgement: [],
      settledFromTerminal: [], rebuiltBarrierSequenceIds: [], validatedBarrierSequenceIds: [], hardBlocked: [],
      preservedInactiveMissionIdentities: [],
    };
    const attempts = this.sqlite.query(`
      SELECT id, state FROM dispatch_attempts WHERE state != 'SETTLED' ORDER BY created_at, id
    `).all() as Array<{ id: string; state: DispatchAttemptRecord["state"] }>;
    for (const row of attempts) {
      try {
        this.sqlite.transaction(() => {
          const current = this.requiredDispatch(row.id);
          const owners = this.sqlite.query(`
            SELECT workflow_run_id FROM work_turn_sequences
            WHERE thread_id = ? AND acceptance_lineage_id = ?
          `).all(current.threadId, current.acceptanceLineageId) as Array<{ workflow_run_id: string }>;
          if (owners.length !== 1) throw new Error("STARTUP_DISPATCH_MISSION_IDENTITY_UNPROVEN");
          const missionId = owners[0]!.workflow_run_id;
          const inactive = this.inactiveMissionReason(missionId);
          if (inactive) {
            report.preservedInactiveMissionIdentities.push({ identity: row.id, missionId, reason: inactive });
            return;
          }
          // Read the state in the same transaction as eligibility and terminal settlement.
          if (current.state === "PREPARED") {
            report.preparedSafeToSend.push(row.id);
          } else if (current.state === "DISPATCHING") {
            this.dispatches.transition(row.id, "AMBIGUOUS", {
              evidence: { reason: "RUNTIME_RESTART_BEFORE_AUTHORITATIVE_ACK", blindReplayAllowed: false },
            });
            report.ambiguousAwaitingProof.push(row.id);
          } else if (current.state === "ACKNOWLEDGED") {
            const terminal = this.dispatches.transition(row.id, "TERMINAL", {
              evidence: { reason: "RUNTIME_RESTART_AFTER_ACK_BEFORE_TERMINAL", successful: false,
                blindReplayAllowed: false },
            });
            this.dispatches.transition(terminal.id, "SETTLED", {
              evidence: { interrupted: true, successful: false, blindReplayAllowed: false },
            });
            report.interruptedAfterAcknowledgement.push(row.id);
          } else if (current.state === "AMBIGUOUS") {
            report.ambiguousAwaitingProof.push(row.id);
          } else if (current.state === "TERMINAL") {
            this.dispatches.transition(row.id, "SETTLED", {
              evidence: { recoveredFrom: "TERMINAL_BEFORE_SETTLED", blindReplayAllowed: false },
            });
            report.settledFromTerminal.push(row.id);
          }
        }).immediate();
      } catch (error) {
        report.hardBlocked.push({ identity: row.id,
          reason: error instanceof Error ? error.message : String(error) });
      }
    }

    const sequences = this.sqlite.query(`
      SELECT DISTINCT sequence_id FROM round_one_completion_authority ORDER BY sequence_id
    `).all() as Array<{ sequence_id: string }>;
    for (const row of sequences) {
      try {
        this.sqlite.transaction(() => {
          const owner = this.sqlite.query("SELECT workflow_run_id FROM work_turn_sequences WHERE id = ?")
            .get(row.sequence_id) as { workflow_run_id: string } | null;
          if (!owner) throw new Error("STARTUP_BARRIER_MISSION_IDENTITY_UNPROVEN");
          const inactive = this.inactiveMissionReason(owner.workflow_run_id);
          if (inactive) {
            report.preservedInactiveMissionIdentities.push({ identity: row.sequence_id,
              missionId: owner.workflow_run_id, reason: inactive });
            return;
          }
          const authorities = this.sqlite.query(`
            SELECT id, round_one_dispatch_attempt_id FROM round_one_completion_authority
            WHERE sequence_id = ? ORDER BY recorded_at, id
          `).all(row.sequence_id) as Array<{ id: string; round_one_dispatch_attempt_id: string }>;
          const existing = this.sqlite.query(`
            SELECT id FROM turn_barrier_snapshots WHERE sequence_id = ?
          `).get(row.sequence_id) as { id: string } | null;
          if (existing) {
            this.barriers.assertRoundTwoReady(row.sequence_id);
            report.validatedBarrierSequenceIds.push(row.sequence_id);
            return;
          }
          if (authorities.length !== 1) {
            throw new Error(`Expected exactly one unbound Round 1 authority row, received ${authorities.length}`);
          }
          const authority = authorities[0]!;
          const attempt = this.requiredDispatch(authority.round_one_dispatch_attempt_id);
          if (attempt.state !== "SETTLED") {
            throw new Error(`Unbound Round 1 authority requires SETTLED dispatch, received ${attempt.state}`);
          }
          this.barriers.commitRoundOne({ sequenceId: row.sequence_id,
            roundOneDispatchAttemptId: authority.round_one_dispatch_attempt_id,
            authorityEvidenceId: authority.id });
          report.rebuiltBarrierSequenceIds.push(row.sequence_id);
        }).immediate();
      } catch (error) {
        report.hardBlocked.push({ identity: row.sequence_id,
          reason: error instanceof Error ? error.message : String(error) });
      }
    }
    return report;
  }

  /** Startup reconciliation is not permission to rewrite or resume an inactive Mission. */
  private inactiveMissionReason(missionId: string): string | null {
    const mission = this.repository.getMission(missionId);
    if (!mission) throw new Error("DURABLE_WORK_TURN_MISSION_MISSING");
    if (!["RUNNING", "RECOVERING", "VERIFYING"].includes(mission.status)) {
      return `MISSION_NOT_AUTOMATICALLY_RECOVERABLE:${mission.status}`;
    }
    const control = this.repository.getMissionControl(missionId);
    if (control?.paused || control?.pauseRequested) return "MISSION_PAUSE_REQUIRES_EXPLICIT_RESUME";
    return null;
  }

  private context(sequenceId: string, workflowRunId: string, acceptanceLineageId: string,
    ordinal: 1 | 2, dispatchAttemptId: string, threadId: string): DurableWorkTurnContext {
    return { sequenceId, workflowRunId, acceptanceLineageId, ordinal, dispatchAttemptId, threadId,
      itemStartedIds: new Set(), itemCompletedIds: new Set(), pendingApprovalCount: 0, pendingUserInputCount: 0 };
  }

  private bindAndAcknowledge(context: DurableWorkTurnContext, observedThreadId: string): void {
    const observed = required(observedThreadId, "observedThreadId");
    if (context.threadId !== observed) {
      this.sequences.bindObservedThread(context.sequenceId, context.dispatchAttemptId, context.threadId, observed);
      context.threadId = observed;
    }
    const dispatch = this.requiredDispatch(context.dispatchAttemptId);
    if (dispatch.threadId !== observed) throw new Error("DispatchAttempt observed thread identity drift");
    if (dispatch.state === "DISPATCHING") {
      this.dispatches.transition(dispatch.id, "ACKNOWLEDGED", {
        evidence: { threadStarted: true, observedThreadId: observed },
      });
    } else if (dispatch.state !== "ACKNOWLEDGED" && dispatch.state !== "TERMINAL" && dispatch.state !== "SETTLED") {
      throw new Error(`DispatchAttempt could not acknowledge from state ${dispatch.state}`);
    }
  }

  private requiredDispatch(id: string): DispatchAttemptRecord {
    const record = this.dispatches.get(id);
    if (!record) throw new Error(`DispatchAttempt ${id} was not found`);
    return record;
  }
}
