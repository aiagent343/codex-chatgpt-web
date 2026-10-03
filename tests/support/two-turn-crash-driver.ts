import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  DispatchAttemptStore,
  type DispatchAttemptRecord,
  type DispatchAttemptState,
  type DispatchTransport,
} from "../../src/workbench/runtime/dispatch-attempt";
import { SequencedWorkTurnStore } from "../../src/workbench/runtime/sequenced-work-turns";
import { StableCompletionBarrierStore } from "../../src/workbench/runtime/stable-completion-barrier";

export type TwoTurnCrashPoint =
  | "ROUND_1_PREPARED_BEFORE_SEND"
  | "ROUND_1_SENT_BEFORE_ACK"
  | "ROUND_1_ACK_BEFORE_TERMINAL"
  | "ROUND_1_TERMINAL_BEFORE_SETTLED"
  | "ROUND_1_SETTLED_BEFORE_ROUND_2_READY"
  | "ROUND_2_DISPATCHING_RESTART";

export interface PersistCrashPointInput {
  workflowRunId: string;
  threadId: string;
  acceptanceLineageId: string;
  crashPoint: TwoTurnCrashPoint;
}

export interface RecoverCrashPointInput {
  workflowRunId: string;
  threadId: string;
  acceptanceLineageId: string;
}

export type CrashRecoveryAction =
  | "SEND_ONCE"
  | "RECONCILE_AMBIGUOUS"
  | "RESUME_OBSERVATION"
  | "REBUILD_BARRIER_AND_SETTLE"
  | "CREATE_ROUND_2_READY_ONCE";

export interface CrashRecoveryResult {
  crashPoint: TwoTurnCrashPoint;
  recoveryAction: CrashRecoveryAction;
  sameThread: true;
  sameAcceptanceLineage: true;
  roundOneAttemptState: DispatchAttemptState;
  roundTwoAttemptState: DispatchAttemptState | null;
  roundOneDispatchCount: number;
  roundTwoDispatchCount: number;
  duplicateTurnDispatch: 0;
  duplicateOperation: 0;
  blindReplayOfAmbiguousDispatch: 0;
  unknownUnreconciledSideEffect: 0 | 1;
  waitingForAuthoritativeTransportProof: boolean;
}

interface CrashScenarioRow {
  workflow_run_id: string;
  sequence_id: string;
  thread_id: string;
  acceptance_lineage_id: string;
  crash_point: TwoTurnCrashPoint;
  round_one_attempt_id: string;
  round_two_attempt_id: string | null;
  created_at: string;
}

function required(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`TwoTurnCrashMatrixDriver ${label} is required`);
  return normalized;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function recoveryAction(crashPoint: TwoTurnCrashPoint): CrashRecoveryAction {
  switch (crashPoint) {
    case "ROUND_1_PREPARED_BEFORE_SEND": return "SEND_ONCE";
    case "ROUND_1_SENT_BEFORE_ACK": return "RECONCILE_AMBIGUOUS";
    case "ROUND_1_ACK_BEFORE_TERMINAL": return "RESUME_OBSERVATION";
    case "ROUND_1_TERMINAL_BEFORE_SETTLED": return "REBUILD_BARRIER_AND_SETTLE";
    case "ROUND_1_SETTLED_BEFORE_ROUND_2_READY": return "CREATE_ROUND_2_READY_ONCE";
    case "ROUND_2_DISPATCHING_RESTART": return "RESUME_OBSERVATION";
  }
}

export class TwoTurnCrashMatrixDriver {
  private readonly dispatches: DispatchAttemptStore;
  private readonly turns: SequencedWorkTurnStore;
  private readonly barriers: StableCompletionBarrierStore;

  constructor(private readonly sqlite: Database) {
    this.dispatches = new DispatchAttemptStore(sqlite);
    this.turns = new SequencedWorkTurnStore(sqlite);
    this.barriers = new StableCompletionBarrierStore(sqlite);
    this.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS fake_two_turn_crash_scenarios (
        workflow_run_id TEXT PRIMARY KEY,
        sequence_id TEXT NOT NULL UNIQUE,
        thread_id TEXT NOT NULL,
        acceptance_lineage_id TEXT NOT NULL,
        crash_point TEXT NOT NULL CHECK (crash_point IN (
          'ROUND_1_PREPARED_BEFORE_SEND',
          'ROUND_1_SENT_BEFORE_ACK',
          'ROUND_1_ACK_BEFORE_TERMINAL',
          'ROUND_1_TERMINAL_BEFORE_SETTLED',
          'ROUND_1_SETTLED_BEFORE_ROUND_2_READY',
          'ROUND_2_DISPATCHING_RESTART'
        )),
        round_one_attempt_id TEXT NOT NULL UNIQUE REFERENCES dispatch_attempts(id),
        round_two_attempt_id TEXT UNIQUE REFERENCES dispatch_attempts(id),
        created_at TEXT NOT NULL
      );
    `);
  }

  persistCrashPoint(input: PersistCrashPointInput): void {
    const workflow = {
      workflowRunId: required(input.workflowRunId, "workflowRunId"),
      threadId: required(input.threadId, "threadId"),
      acceptanceLineageId: required(input.acceptanceLineageId, "acceptanceLineageId"),
      crashPoint: input.crashPoint,
    };
    const existing = this.findScenario(workflow.workflowRunId);
    if (existing) {
      this.assertScenarioIdentity(existing, workflow);
      if (existing.crash_point !== workflow.crashPoint) {
        throw new Error("Two-turn crash point conflict for durable workflow");
      }
      return;
    }

    const sequence = this.turns.create(workflow);
    this.turns.recordExternalHumanSubmit(sequence.id, `${workflow.workflowRunId}:human-submit`);
    let roundOne = this.prepareAttempt(sequence.id, workflow, 1, "exec_json");
    let roundTwo: DispatchAttemptRecord | null = null;

    if (workflow.crashPoint !== "ROUND_1_PREPARED_BEFORE_SEND") {
      roundOne = this.beginDispatch(sequence.id, roundOne, 1, "EXTERNAL_HUMAN");
    }
    if (workflow.crashPoint !== "ROUND_1_PREPARED_BEFORE_SEND"
      && workflow.crashPoint !== "ROUND_1_SENT_BEFORE_ACK") {
      roundOne = this.dispatches.transition(roundOne.id, "ACKNOWLEDGED", {
        evidence: { authority: "FakeTransportAck", ordinal: 1 },
      });
    }
    if (workflow.crashPoint === "ROUND_1_TERMINAL_BEFORE_SETTLED"
      || workflow.crashPoint === "ROUND_1_SETTLED_BEFORE_ROUND_2_READY"
      || workflow.crashPoint === "ROUND_2_DISPATCHING_RESTART") {
      roundOne = this.dispatches.transition(roundOne.id, "TERMINAL", {
        evidence: { terminalEvent: "TURN_COMPLETED", ordinal: 1 },
      });
    }
    if (workflow.crashPoint === "ROUND_1_SETTLED_BEFORE_ROUND_2_READY"
      || workflow.crashPoint === "ROUND_2_DISPATCHING_RESTART") {
      roundOne = this.dispatches.transition(roundOne.id, "SETTLED", {
        evidence: { deterministicOracle: "PASS", ordinal: 1 },
      });
      this.ensureRoundOneBarrier(sequence.id, workflow, roundOne.id);
    }
    if (workflow.crashPoint === "ROUND_2_DISPATCHING_RESTART") {
      roundTwo = this.prepareAttempt(sequence.id, workflow, 2, "exec_resume");
      roundTwo = this.beginDispatch(sequence.id, roundTwo, 2, "AUTOMATIC_CONTINUATION");
    }

    this.sqlite.query(`
      INSERT INTO fake_two_turn_crash_scenarios(
        workflow_run_id, sequence_id, thread_id, acceptance_lineage_id, crash_point,
        round_one_attempt_id, round_two_attempt_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(workflow.workflowRunId, sequence.id, workflow.threadId, workflow.acceptanceLineageId,
      workflow.crashPoint, roundOne.id, roundTwo?.id ?? null, new Date().toISOString());
  }

  recover(input: RecoverCrashPointInput): CrashRecoveryResult {
    const workflowRunId = required(input.workflowRunId, "workflowRunId");
    const threadId = required(input.threadId, "threadId");
    const acceptanceLineageId = required(input.acceptanceLineageId, "acceptanceLineageId");
    const scenario = this.findScenario(workflowRunId);
    if (!scenario) throw new Error(`Two-turn crash workflow ${workflowRunId} was not found`);
    this.assertScenarioIdentity(scenario, { workflowRunId, threadId, acceptanceLineageId });
    this.turns.assertIdentity(scenario.sequence_id, { threadId, acceptanceLineageId });

    let roundOne = this.getAttempt(scenario.round_one_attempt_id, 1, scenario);
    let roundTwo = scenario.round_two_attempt_id
      ? this.getAttempt(scenario.round_two_attempt_id, 2, scenario)
      : null;

    switch (scenario.crash_point) {
      case "ROUND_1_PREPARED_BEFORE_SEND":
        this.requireState(roundOne, "PREPARED");
        break;
      case "ROUND_1_SENT_BEFORE_ACK":
        if (roundOne.state === "DISPATCHING") {
          roundOne = this.dispatches.transition(roundOne.id, "AMBIGUOUS", {
            evidence: { cause: "RESTART_BEFORE_ACK", replay: "FORBIDDEN_UNTIL_RECONCILED" },
          });
        }
        this.requireState(roundOne, "AMBIGUOUS");
        break;
      case "ROUND_1_ACK_BEFORE_TERMINAL":
        this.requireState(roundOne, "ACKNOWLEDGED");
        break;
      case "ROUND_1_TERMINAL_BEFORE_SETTLED":
        if (roundOne.state === "TERMINAL") {
          roundOne = this.dispatches.transition(roundOne.id, "SETTLED", {
            evidence: { recoveredFrom: "TERMINAL_BEFORE_SETTLED", deterministicOracle: "PASS" },
          });
        }
        this.requireState(roundOne, "SETTLED");
        this.ensureRoundOneBarrier(scenario.sequence_id, {
          threadId: scenario.thread_id,
          acceptanceLineageId: scenario.acceptance_lineage_id,
        }, roundOne.id);
        break;
      case "ROUND_1_SETTLED_BEFORE_ROUND_2_READY":
        this.requireState(roundOne, "SETTLED");
        this.barriers.assertRoundTwoReady(scenario.sequence_id);
        roundTwo = this.ensureRoundTwoPrepared(scenario);
        break;
      case "ROUND_2_DISPATCHING_RESTART":
        this.requireState(roundOne, "SETTLED");
        this.barriers.assertRoundTwoReady(scenario.sequence_id);
        if (!roundTwo) throw new Error("Round 2 DISPATCHING crash lost its durable attempt");
        this.requireState(roundTwo, "DISPATCHING");
        break;
    }

    const workTurns = this.turns.listWorkTurns(scenario.sequence_id);
    const attempts = this.dispatches.listForThread(threadId);
    const roundOneDispatchCount = workTurns.filter(turn => turn.ordinal === 1).length;
    const roundTwoDispatchCount = workTurns.filter(turn => turn.ordinal === 2).length;
    const duplicateTurnDispatch = workTurns.length
      - new Set(workTurns.map(turn => `${turn.sequenceId}:${turn.ordinal}`)).size;
    if (duplicateTurnDispatch !== 0 || roundOneDispatchCount > 1 || roundTwoDispatchCount > 1) {
      throw new Error("Two-turn crash recovery duplicate dispatch invariant failed");
    }
    if (!attempts.every(attempt => attempt.threadId === threadId
      && attempt.acceptanceLineageId === acceptanceLineageId)) {
      throw new Error("Two-turn crash recovery identity drift");
    }

    const ambiguousIndex = roundOne.transitionHistory.findIndex(transition => transition.to === "AMBIGUOUS");
    const blindReplayOfAmbiguousDispatch = ambiguousIndex < 0 ? 0 : roundOne.transitionHistory
      .slice(ambiguousIndex + 1).filter(transition => transition.to === "DISPATCHING").length;
    if (blindReplayOfAmbiguousDispatch !== 0) {
      throw new Error("Two-turn crash recovery blindly replayed an AMBIGUOUS dispatch");
    }
    const reconciliation = this.sqlite.query(`
      SELECT id FROM dispatch_reconciliation_decisions WHERE dispatch_attempt_id = ?
    `).get(roundOne.id) as { id: string } | null;
    const unknownUnreconciledSideEffect = roundOne.state === "AMBIGUOUS" && !reconciliation ? 1 : 0;
    return {
      crashPoint: scenario.crash_point,
      recoveryAction: recoveryAction(scenario.crash_point),
      sameThread: true,
      sameAcceptanceLineage: true,
      roundOneAttemptState: roundOne.state,
      roundTwoAttemptState: roundTwo?.state ?? null,
      roundOneDispatchCount,
      roundTwoDispatchCount,
      duplicateTurnDispatch: 0,
      duplicateOperation: 0,
      blindReplayOfAmbiguousDispatch: 0,
      unknownUnreconciledSideEffect,
      waitingForAuthoritativeTransportProof: unknownUnreconciledSideEffect === 1,
    };
  }

  private prepareAttempt(
    sequenceId: string,
    workflow: { threadId: string; acceptanceLineageId: string },
    ordinal: 1 | 2,
    transport: DispatchTransport,
  ): DispatchAttemptRecord {
    return this.dispatches.prepare({
      threadId: workflow.threadId,
      acceptanceLineageId: workflow.acceptanceLineageId,
      workTurnOrdinal: ordinal,
      dispatchKey: `${sequenceId}:work-turn:${ordinal}`,
      transport,
      payloadDigest: digest(`${sequenceId}:${ordinal}:${transport}`),
    });
  }

  private beginDispatch(
    sequenceId: string,
    prepared: DispatchAttemptRecord,
    ordinal: 1 | 2,
    origin: "EXTERNAL_HUMAN" | "AUTOMATIC_CONTINUATION",
  ): DispatchAttemptRecord {
    this.requireState(prepared, "PREPARED");
    if (ordinal === 2) this.barriers.assertRoundTwoReady(sequenceId);
    const dispatching = this.dispatches.transition(prepared.id, "DISPATCHING", {
      evidence: { driver: "TwoTurnCrashMatrixDriver", ordinal },
    });
    this.turns.recordWorkTurnDispatch(sequenceId, {
      ordinal,
      origin,
      dispatchAttemptId: dispatching.id,
    });
    return dispatching;
  }

  private ensureRoundOneBarrier(
    sequenceId: string,
    workflow: { threadId: string; acceptanceLineageId: string },
    roundOneAttemptId: string,
  ): void {
    const existing = this.sqlite.query(`
      SELECT id FROM turn_barrier_snapshots WHERE sequence_id = ?
    `).get(sequenceId) as { id: string } | null;
    if (existing) {
      this.barriers.assertRoundTwoReady(sequenceId);
      return;
    }
    let authority = this.sqlite.query(`
      SELECT id FROM round_one_completion_authority WHERE sequence_id = ?
    `).get(sequenceId) as { id: string } | null;
    if (!authority) {
      authority = { id: randomUUID() };
      this.sqlite.query(`
        INSERT INTO round_one_completion_authority(
          id, sequence_id, round_one_dispatch_attempt_id, source, expected_thread_id, observed_thread_id,
          acceptance_lineage_id, harness_terminal, work_turn_terminal, final_agent_message_durable,
          items_terminal, operations_terminal, unknown_operation_count, pending_approval_count,
          pending_user_input_count, stream_drained, provider_in_flight_count, sqlite_committed,
          checkpoint_committed, outbox_committed, deterministic_oracle_status, recorded_at
        ) VALUES (?, ?, ?, 'CANONICAL_RUNTIME_AGGREGATE', ?, ?, ?, 1, 1, 1, 1, 1, 0, 0, 0, 1, 0, 1, 1, 1, 'PASS', ?)
      `).run(authority.id, sequenceId, roundOneAttemptId, workflow.threadId, workflow.threadId,
        workflow.acceptanceLineageId, new Date().toISOString());
    }
    this.barriers.commitRoundOne({
      sequenceId,
      roundOneDispatchAttemptId: roundOneAttemptId,
      authorityEvidenceId: authority.id,
    });
  }

  private ensureRoundTwoPrepared(scenario: CrashScenarioRow): DispatchAttemptRecord {
    const prepared = this.prepareAttempt(scenario.sequence_id, {
      threadId: scenario.thread_id,
      acceptanceLineageId: scenario.acceptance_lineage_id,
    }, 2, "exec_resume");
    if (scenario.round_two_attempt_id && scenario.round_two_attempt_id !== prepared.id) {
      throw new Error("Round 2 READY identity drift");
    }
    if (!scenario.round_two_attempt_id) {
      const updated = this.sqlite.query(`
        UPDATE fake_two_turn_crash_scenarios SET round_two_attempt_id = ?
        WHERE workflow_run_id = ? AND round_two_attempt_id IS NULL
      `).run(prepared.id, scenario.workflow_run_id);
      if (updated.changes !== 1) throw new Error("Round 2 READY durable binding failed");
      scenario.round_two_attempt_id = prepared.id;
    }
    this.requireState(prepared, "PREPARED");
    return prepared;
  }

  private findScenario(workflowRunId: string): CrashScenarioRow | null {
    return this.sqlite.query(`
      SELECT * FROM fake_two_turn_crash_scenarios WHERE workflow_run_id = ?
    `).get(workflowRunId) as CrashScenarioRow | null;
  }

  private assertScenarioIdentity(
    scenario: CrashScenarioRow,
    input: { workflowRunId: string; threadId: string; acceptanceLineageId: string },
  ): void {
    if (scenario.workflow_run_id !== input.workflowRunId
      || scenario.thread_id !== input.threadId
      || scenario.acceptance_lineage_id !== input.acceptanceLineageId) {
      throw new Error("Two-turn crash recovery identity drift");
    }
  }

  private getAttempt(
    id: string,
    ordinal: 1 | 2,
    scenario: CrashScenarioRow,
  ): DispatchAttemptRecord {
    const attempt = this.dispatches.get(id);
    if (!attempt) throw new Error(`Crash recovery lost Round ${ordinal} DispatchAttempt`);
    if (attempt.workTurnOrdinal !== ordinal
      || attempt.threadId !== scenario.thread_id
      || attempt.acceptanceLineageId !== scenario.acceptance_lineage_id) {
      throw new Error("Two-turn crash recovery identity drift");
    }
    return attempt;
  }

  private requireState(attempt: DispatchAttemptRecord, expected: DispatchAttemptState): void {
    if (attempt.state !== expected) {
      throw new Error(`Crash recovery expected ${expected}, received ${attempt.state}`);
    }
  }
}
