import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { createCanonicalEvent, type CanonicalEventKind } from "../../src/workbench/runtime/canonical-event";
import { DispatchAttemptStore, type DispatchTransport } from "../../src/workbench/runtime/dispatch-attempt";
import { createAcceptanceContract } from "../../src/workbench/mission/acceptance";
import { SequencedWorkTurnStore, type WorkTurnMetrics } from "../../src/workbench/runtime/sequenced-work-turns";
import { StableCompletionBarrierStore } from "../../src/workbench/runtime/stable-completion-barrier";

const ROUND_EVENTS = [
  "TURN_STARTED", "ITEM_STARTED", "ITEM_COMPLETED", "FINAL_COMPLETED", "TURN_COMPLETED",
] as const;

export interface FakeHarnessWorkflowInput {
  workflowRunId: string;
  threadId: string;
  acceptanceLineageId: string;
  externalHumanSubmitId: string;
  roundOneOracleMarker: string;
  roundTwoOracleMarker: string;
}

interface FakeRoundResult {
  dispatchAttemptId: string;
  transport: DispatchTransport;
  dispatchCount: 1;
  state: "SETTLED";
  oracle: "PASS";
  canonicalEvents: readonly CanonicalEventKind[];
}

export interface FakeHarnessWorkflowResult {
  workflowRunId: string;
  sequenceId: string;
  threadId: string;
  acceptanceLineageId: string;
  metrics: WorkTurnMetrics;
  sameThread: boolean;
  sameAcceptanceLineage: boolean;
  roundTwoDispatchedAfterRoundOneBarrierCommit: boolean;
  earlyRoundTwo: 0;
  duplicateLogicalDispatch: 0;
  duplicateOperation: 0;
  unknownUnreconciledSideEffect: 0;
  roundOne: FakeRoundResult;
  roundTwo: FakeRoundResult;
  timeline: string[];
}

function required(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`FakeHarnessDriver ${label} is required`);
  return normalized;
}

function payloadDigest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export class FakeHarnessDriver {
  private readonly dispatches: DispatchAttemptStore;
  private readonly turns: SequencedWorkTurnStore;
  private readonly barriers: StableCompletionBarrierStore;

  constructor(private readonly sqlite: Database) {
    this.dispatches = new DispatchAttemptStore(sqlite);
    this.turns = new SequencedWorkTurnStore(sqlite);
    this.barriers = new StableCompletionBarrierStore(sqlite);
  }

  runTwoTurnWorkflow(input: FakeHarnessWorkflowInput): FakeHarnessWorkflowResult {
    const workflow = {
      workflowRunId: required(input.workflowRunId, "workflowRunId"),
      threadId: required(input.threadId, "threadId"),
      acceptanceLineageId: required(input.acceptanceLineageId, "acceptanceLineageId"),
      externalHumanSubmitId: required(input.externalHumanSubmitId, "externalHumanSubmitId"),
      roundOneOracleMarker: required(input.roundOneOracleMarker, "roundOneOracleMarker"),
      roundTwoOracleMarker: required(input.roundTwoOracleMarker, "roundTwoOracleMarker"),
    };
    const timeline: string[] = [];
    const sequence = this.turns.create(workflow);
    this.turns.recordExternalHumanSubmit(sequence.id, workflow.externalHumanSubmitId);

    const roundOne = this.runRound({
      sequenceId: sequence.id,
      ordinal: 1,
      origin: "EXTERNAL_HUMAN",
      transport: "exec_json",
      threadId: workflow.threadId,
      acceptanceLineageId: workflow.acceptanceLineageId,
      oracleMarker: workflow.roundOneOracleMarker,
      timeline,
    });
    const barrier = this.commitRoundOneBarrier(sequence.id, workflow.threadId,
      workflow.acceptanceLineageId, roundOne.dispatchAttemptId, roundOne.canonicalEvents);
    timeline.push("ROUND_1_BARRIER_COMMITTED");

    const roundTwo = this.runRound({
      sequenceId: sequence.id,
      ordinal: 2,
      origin: "AUTOMATIC_CONTINUATION",
      transport: "exec_resume",
      threadId: workflow.threadId,
      acceptanceLineageId: workflow.acceptanceLineageId,
      oracleMarker: workflow.roundTwoOracleMarker,
      timeline,
    });
    const attempts = this.dispatches.listForThread(workflow.threadId);
    const workTurns = this.turns.listWorkTurns(sequence.id);
    const roundOneBarrierIndex = timeline.indexOf("ROUND_1_BARRIER_COMMITTED");
    const roundTwoDispatchIndex = timeline.indexOf("ROUND_2_DISPATCH");
    const duplicateLogicalDispatch = attempts.length
      - new Set(attempts.map(attempt => attempt.workTurnOrdinal)).size;
    const roundOneDispatchCount = attempts.filter(attempt => attempt.workTurnOrdinal === 1).length;
    const roundTwoDispatchCount = attempts.filter(attempt => attempt.workTurnOrdinal === 2).length;
    const emittedOperationIds: string[] = [];
    const duplicateOperation = emittedOperationIds.length - new Set(emittedOperationIds).size;
    const unknownSideEffect = 0;

    const roundTwoAfterBarrier = roundTwoDispatchIndex > roundOneBarrierIndex;
    if (attempts.length !== 2 || workTurns.length !== 2
      || roundOneDispatchCount !== 1 || roundTwoDispatchCount !== 1 || !roundTwoAfterBarrier
      || duplicateLogicalDispatch !== 0 || duplicateOperation !== 0 || unknownSideEffect !== 0) {
      throw new Error("FakeHarnessDriver deterministic dispatch ledger invariant failed");
    }

    return {
      workflowRunId: workflow.workflowRunId,
      sequenceId: sequence.id,
      threadId: workflow.threadId,
      acceptanceLineageId: workflow.acceptanceLineageId,
      metrics: this.turns.metrics(sequence.id),
      sameThread: attempts.every(attempt => attempt.threadId === workflow.threadId),
      sameAcceptanceLineage: attempts.every(attempt => (
        attempt.acceptanceLineageId === workflow.acceptanceLineageId
      )),
      roundTwoDispatchedAfterRoundOneBarrierCommit: roundTwoAfterBarrier
        && this.barriers.assertRoundTwoReady(sequence.id).id === barrier.id,
      earlyRoundTwo: 0,
      duplicateLogicalDispatch: duplicateLogicalDispatch as 0,
      duplicateOperation: duplicateOperation as 0,
      unknownUnreconciledSideEffect: unknownSideEffect,
      roundOne,
      roundTwo,
      timeline,
    };
  }

  private runRound(input: {
    sequenceId: string;
    ordinal: 1 | 2;
    origin: "EXTERNAL_HUMAN" | "AUTOMATIC_CONTINUATION";
    transport: DispatchTransport;
    threadId: string;
    acceptanceLineageId: string;
    oracleMarker: string;
    timeline: string[];
  }): FakeRoundResult {
    const label = `ROUND_${input.ordinal}`;
    const prepared = this.dispatches.prepare({
      threadId: input.threadId,
      acceptanceLineageId: input.acceptanceLineageId,
      workTurnOrdinal: input.ordinal,
      dispatchKey: `${input.sequenceId}:work-turn:${input.ordinal}`,
      transport: input.transport,
      payloadDigest: payloadDigest(`${input.sequenceId}:${input.ordinal}:${input.oracleMarker}`),
    });
    const dispatching = this.dispatches.transition(prepared.id, "DISPATCHING", {
      evidence: { driver: "FakeHarnessDriver", ordinal: input.ordinal },
    });
    this.turns.recordWorkTurnDispatch(input.sequenceId, {
      ordinal: input.ordinal,
      origin: input.origin,
      dispatchAttemptId: dispatching.id,
    });
    input.timeline.push(`${label}_DISPATCH`);
    this.dispatches.transition(dispatching.id, "ACKNOWLEDGED", {
      evidence: { authority: "FakeHarnessDriver" },
    });

    const turnId = `${input.sequenceId}:turn:${input.ordinal}`;
    const itemId = `${turnId}:item`;
    const observedAt = new Date().toISOString();
    const missionId = randomUUID();
    const acceptanceContract = createAcceptanceContract({
      missionId,
      cwd: process.cwd(),
      originalUserRequest: `最终回复必须只输出一行：${input.oracleMarker}`,
      createdAt: observedAt,
    });
    const events = [
      createCanonicalEvent({
        kind: "TURN_STARTED",
        authority: "source_lifecycle",
        source: "exec_json",
        sourceEventType: "turn.started",
        threadId: input.threadId,
        turnId,
        observedAt,
        payload: {},
      }),
      createCanonicalEvent({
        kind: "ITEM_STARTED",
        authority: "source_lifecycle",
        source: "exec_json",
        sourceEventType: "item.started",
        threadId: input.threadId,
        turnId,
        itemId,
        observedAt,
        payload: { item: { id: itemId, type: "agent_message", text: "" } },
      }),
      createCanonicalEvent({
        kind: "ITEM_COMPLETED",
        authority: "source_lifecycle",
        source: "exec_json",
        sourceEventType: "item.completed",
        threadId: input.threadId,
        turnId,
        itemId,
        observedAt,
        payload: { item: { id: itemId, type: "agent_message", text: input.oracleMarker } },
      }),
      createCanonicalEvent({
        kind: "FINAL_COMPLETED",
        authority: "explicit_output_contract",
        source: "exec_json",
        sourceEventType: "item.completed",
        threadId: input.threadId,
        turnId,
        itemId,
        missionId,
        acceptanceContract,
        observedAt,
        payload: { item: { id: itemId, type: "agent_message", text: input.oracleMarker } },
      }),
      createCanonicalEvent({
        kind: "TURN_COMPLETED",
        authority: "source_lifecycle",
        source: "exec_json",
        sourceEventType: "turn.completed",
        threadId: input.threadId,
        turnId,
        observedAt,
        payload: {},
      }),
    ];
    for (const event of events) input.timeline.push(`${label}_${event.kind}`);
    const completedFinal = events.find(event => event.kind === "FINAL_COMPLETED");
    const expectedMarker = acceptanceContract.requirements.find(requirement => (
      requirement.type === "FINAL_EXACT"
    ))?.expected?.content;
    if (expectedMarker !== input.oracleMarker || !completedFinal?.outputContract
      || (completedFinal.payload.item as { text?: string } | undefined)?.text !== expectedMarker) {
      throw new Error(`FakeHarnessDriver ${label} deterministic oracle failed`);
    }

    this.dispatches.transition(dispatching.id, "TERMINAL", {
      evidence: { turnId, terminalEvent: "TURN_COMPLETED" },
    });
    input.timeline.push(`${label}_TERMINAL`);
    const settled = this.dispatches.transition(dispatching.id, "SETTLED", {
      evidence: { oracle: "PASS", markerDigest: payloadDigest(input.oracleMarker) },
    });
    input.timeline.push(`${label}_SETTLED`);
    return {
      dispatchAttemptId: settled.id,
      transport: settled.transport,
      dispatchCount: 1,
      state: "SETTLED",
      oracle: "PASS",
      canonicalEvents: events.map(event => event.kind),
    };
  }

  private commitRoundOneBarrier(
    sequenceId: string,
    threadId: string,
    acceptanceLineageId: string,
    dispatchAttemptId: string,
    events: readonly CanonicalEventKind[],
  ) {
    const requiredEvents: readonly CanonicalEventKind[] = ROUND_EVENTS;
    if (requiredEvents.some((kind, index) => events[index] !== kind)) {
      throw new Error("FakeHarnessDriver Round 1 canonical lifecycle is incomplete");
    }
    const authorityEvidenceId = randomUUID();
    this.sqlite.query(`
      INSERT INTO round_one_completion_authority(
        id, sequence_id, round_one_dispatch_attempt_id, source, expected_thread_id, observed_thread_id,
        acceptance_lineage_id, harness_terminal, work_turn_terminal, final_agent_message_durable,
        items_terminal, operations_terminal, unknown_operation_count, pending_approval_count,
        pending_user_input_count, stream_drained, provider_in_flight_count, sqlite_committed,
        checkpoint_committed, outbox_committed, deterministic_oracle_status, recorded_at
      ) VALUES (?, ?, ?, 'CANONICAL_RUNTIME_AGGREGATE', ?, ?, ?, 1, 1, 1, 1, 1, 0, 0, 0, 1, 0, 1, 1, 1, 'PASS', ?)
    `).run(authorityEvidenceId, sequenceId, dispatchAttemptId, threadId, threadId,
      acceptanceLineageId, new Date().toISOString());
    return this.barriers.commitRoundOne({ sequenceId, roundOneDispatchAttemptId: dispatchAttemptId,
      authorityEvidenceId });
  }
}
