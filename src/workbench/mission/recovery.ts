import { randomUUID } from "node:crypto";
import type { MissionRepository } from "./repository";
import type { MissionJournalFlusher, JournalFlushResult } from "./journal";
import {
  PHASE4_COMPONENT_BUDGET, PHASE4_OVERALL_RECOVERY_BUDGET,
  componentRecoveryBackoffMs, recoveryStrategyLadder,
} from "./phase4-recovery";
import {
  isOperationTerminal,
  type MissionFailureDomain, type MissionRecord, type RecoveryPlan, type RecoveryComponent,
} from "./types";

export interface StartupRecoveryResult {
  instanceId: string;
  plans: RecoveryPlan[];
  skippedLiveLeases: string[];
  skippedUnsettledRecoveries: string[];
  journal: JournalFlushResult;
}

export interface ComponentRecoveryHooks {
  recreateBrowserPage?: (plan: RecoveryPlan) => boolean | void | Promise<boolean | void>;
  recreateBrowserWorker?: (plan: RecoveryPlan) => boolean | void | Promise<boolean | void>;
  restartBrowserProcess?: (plan: RecoveryPlan) => boolean | void | Promise<boolean | void>;
  resumeCodex?: (plan: RecoveryPlan) => boolean | void | Promise<boolean | void>;
  restartProvider?: (plan: RecoveryPlan) => boolean | void | Promise<boolean | void>;
  resumeWorkbench?: (plan: RecoveryPlan) => boolean | void | Promise<boolean | void>;
}

export interface RecoveryExecutionResult {
  missionId: string;
  status: "RECOVERED" | "WAITING_USER" | "TERMINAL" | "SKIPPED";
  plan: RecoveryPlan;
}

export class MissionRecoveryCoordinator {
  readonly instanceId: string;
  readonly leaseMs: number;
  readonly heartbeatMs: number;
  readonly componentBudget: number;
  readonly overallBudget: number;
  private readonly recoveryInFlight = new Set<string>();
  private readonly recoverySettlements = new Map<string, Promise<boolean>>();

  activeRecoveryCount(): number { return this.recoveryInFlight.size; }

  async waitForRecoverySettlement(missionId: string): Promise<number> {
    // This joins the original in-process execution; SQLite remains the admission authority.
    const settlement = this.recoverySettlements.get(missionId);
    const before = this.repository.getMission(missionId);
    const committed = settlement ? await settlement : true;
    return this.assertRecoveryContinuationReady(missionId, committed ? before?.fencingToken : undefined);
  }

  assertRecoveryContinuationReady(missionId: string, expectedFencingToken: number | undefined): number {
    // Recheck after the caller's await; a resolved promise does not retain ownership.
    try {
      const current = this.requireOwnedMission(missionId);
      if (expectedFencingToken === undefined || current.fencingToken !== expectedFencingToken
        || !["RUNNING", "RECOVERING", "VERIFYING"].includes(current.status)
        || this.hasUnsettledComponentRecovery(missionId)) {
        throw new Error("Original recovery did not settle safely for continuation");
      }
      return current.fencingToken;
    } catch (admissionError) {
      throw Object.assign(new Error("Recovery handoff UNKNOWN: queued continuation not executed; inspect the original recovery"), {
        code: "mission_recovery_handoff_unsettled", cause: { admissionError },
      });
    }
  }

  constructor(
    readonly repository: MissionRepository,
    readonly journal: MissionJournalFlusher,
    options: {
      instanceId?: string; leaseMs?: number; heartbeatMs?: number;
      componentBudget?: number; overallBudget?: number;
      sleep?: (milliseconds: number) => Promise<void>;
    } = {},
  ) {
    this.instanceId = options.instanceId ?? randomUUID();
    this.leaseMs = options.leaseMs ?? 60_000;
    this.heartbeatMs = options.heartbeatMs ?? Math.max(1_000, Math.floor(this.leaseMs / 3));
    this.componentBudget = options.componentBudget ?? PHASE4_COMPONENT_BUDGET;
    this.overallBudget = options.overallBudget ?? PHASE4_OVERALL_RECOVERY_BUDGET;
    this.sleep = options.sleep ?? Bun.sleep;
  }

  private readonly sleep: (milliseconds: number) => Promise<void>;

  scan(at = new Date()): StartupRecoveryResult {
    if (this.repository.database.integrityCheck() !== "ok") {
      throw new Error("Workbench SQLite integrity check failed before Mission recovery scan");
    }
    const initialJournal = this.journal.flush();
    // A durable pause request wins the restart race once all dispatched work is terminal.
    // Commit it before lease takeover or component recovery can schedule continuation.
    this.repository.commitPendingSafePauses(missionId => !this.hasUnsettledComponentRecovery(missionId));
    const plans: RecoveryPlan[] = [];
    const skippedLiveLeases: string[] = [];
    const skippedUnsettledRecoveries: string[] = [];
    for (const mission of this.repository.listRecoverableMissions()) {
      // A scan must not publish or take over a Mission while this coordinator is still recovering it.
      if (this.recoveryInFlight.has(mission.id)) continue;
      if (this.hasUnsettledComponentRecovery(mission.id)) {
        skippedUnsettledRecoveries.push(mission.id);
        continue;
      }
      const liveOtherOwner = mission.ownerInstanceId !== null
        && mission.ownerInstanceId !== this.instanceId
        && mission.leaseExpiresAt !== null
        && mission.leaseExpiresAt > at.toISOString();
      if (liveOtherOwner) {
        skippedLiveLeases.push(mission.id);
        continue;
      }
      const liveCurrentOwner = mission.ownerInstanceId === this.instanceId
        && mission.leaseExpiresAt !== null
        && mission.leaseExpiresAt > at.toISOString();
      if (liveCurrentOwner && mission.status === "RECOVERING") {
        const plan = this.repository.latestRecoveryPlan(mission.id);
        // Older runtimes could have persisted RESUME_SAFE for an operation
        // that was prepared but not durably dispatched. Reconcile that state
        // before a periodic scan can resume the Codex loop.
        const hasPreparedNonIdempotent = this.repository.listOperations(mission.id).some(operation =>
          operation.status === "PREPARED" && operation.safetyClass === "NON_IDEMPOTENT_SIDE_EFFECT");
        if (hasPreparedNonIdempotent) {
          plans.push(this.planComponentFailure(mission.id, plan?.failureDomain ?? "LEASE_EXPIRED",
            "Prepared non-idempotent operation has no durable dispatch confirmation"));
          continue;
        }
        if (plan?.recommendedAction === "RESUME_SAFE") plans.push(plan);
        continue;
      }
      const failureDomain: MissionFailureDomain = mission.ownerInstanceId && mission.ownerInstanceId !== this.instanceId
        ? "WORKBENCH_PROCESS_LOST" : "LEASE_EXPIRED";
      const beforeFence = mission.fencingToken;
      const plan = this.repository.recoverExpiredMission(mission.id, this.instanceId, this.leaseMs, at, failureDomain);
      if (plan) {
        this.repository.recordRecoveryEvent(mission.id, plan.fencingToken!, "LEASE_TAKEOVER_COMPLETED", {
          previousOwnerId: mission.ownerInstanceId, ownerId: this.instanceId,
          previousFencingToken: beforeFence, fencingToken: plan.fencingToken,
          leaseExpiresAt: this.repository.getMission(mission.id)?.leaseExpiresAt,
        });
        plans.push(plan);
      }
    }
    const finalJournal = this.journal.flush();
    return {
      instanceId: this.instanceId, plans, skippedLiveLeases, skippedUnsettledRecoveries,
      journal: {
        validRecords: finalJournal.validRecords,
        truncatedBytes: initialJournal.truncatedBytes + finalJournal.truncatedBytes,
        appendedRecords: initialJournal.appendedRecords + finalJournal.appendedRecords,
        pendingRecords: finalJournal.pendingRecords,
      },
    };
  }

  renewHeartbeat(at = new Date()): number {
    let renewed = 0;
    for (const mission of this.repository.listRecoverableMissions()) {
      if (mission.ownerInstanceId !== this.instanceId) continue;
      try {
        this.repository.renewMissionLease(mission.id, this.instanceId, mission.fencingToken, this.leaseMs, at);
        renewed += 1;
      } catch {}
    }
    return renewed;
  }

  planComponentFailure(missionId: string, failureDomain: MissionFailureDomain, summary: string): RecoveryPlan {
    const mission = this.requireOwnedMission(missionId);
    const strategyLadder = recoveryStrategyLadder(failureDomain, this.componentBudget);
    const operations = this.repository.listOperations(missionId);
    const completedOperations = operations.filter(value => isOperationTerminal(value.status)).map(value => value.id);
    const retryableOperations = operations.filter(value => (value.status === "PREPARED"
        && value.safetyClass !== "NON_IDEMPOTENT_SIDE_EFFECT")
      || (value.status === "FAILED" && (value.safetyClass === "READ_ONLY" || value.safetyClass === "IDEMPOTENT"))
      || ((value.status === "DISPATCHING" || value.status === "DISPATCHED")
        && (value.safetyClass === "READ_ONLY" || value.safetyClass === "IDEMPOTENT"))).map(value => value.id);
    const verifyRequiredOperations = operations.filter(value => (value.status === "DISPATCHING" || value.status === "DISPATCHED")
      && value.safetyClass === "VERIFIABLE_SIDE_EFFECT").map(value => value.id);
    const unknownOperations = operations.filter(value => (value.status === "PREPARED" || value.status === "DISPATCHING" || value.status === "DISPATCHED")
      && value.safetyClass === "NON_IDEMPOTENT_SIDE_EFFECT").map(value => value.id);
    const started = this.repository.listRecoveryEvents(missionId)
      .filter(event => event.eventType === "COMPONENT_RESTART_STARTED"
        && (event.plan as any)?.failureDomain === failureDomain);
    const ladder = strategyLadder.find(candidate => started.filter(event => {
      const row = event.plan as any;
      return row?.recoveryStrategy
        ? row.recoveryStrategy === candidate.strategy
        : row?.component === candidate.component;
    }).length < (candidate.maxAttempts ?? this.componentBudget));
    const overall = this.repository.countRecoveryEvents(missionId, "RECOVERY_PLAN_CREATED") + 1;
    const exhausted = !ladder || overall > this.overallBudget;
    const action = unknownOperations.length ? "WAITING_USER"
      : exhausted ? "TERMINAL"
        : verifyRequiredOperations.length ? "RECONCILE_OPERATION" : ladder!.action;
    const recommendedAction = action === "WAITING_USER" ? "WAITING_USER"
      : action === "TERMINAL" ? "TERMINAL"
        : action === "RECONCILE_OPERATION" && verifyRequiredOperations.length ? "VERIFY_BEFORE_RESUME" : "RESUME_SAFE";
    const activeAttempt = this.repository.listAttempts(missionId).at(-1);
    const plan: RecoveryPlan = {
      missionId, fromCheckpointSeq: mission.lastCheckpointSeq, currentStepId: mission.currentStepId,
      interruptedAttemptId: activeAttempt?.id ?? null, completedOperations, retryableOperations,
      verifyRequiredOperations, unknownOperations, recommendedAction,
      failureDomain, recoveryAction: action, recoveryLevel: ladder?.level,
      recoveryStrategy: ladder?.strategy, component: ladder?.component,
      recoveryAttempt: ladder ? started.filter(event => {
        const row = event.plan as any;
        return row?.recoveryStrategy
          ? row.recoveryStrategy === ladder.strategy
          : row?.component === ladder.component;
      }).length + 1 : undefined,
      overallRecoveryAttempt: overall, fencingToken: mission.fencingToken,
    };
    if (activeAttempt && ["STARTED", "ACTIVE"].includes(activeAttempt.status)) {
      this.repository.markAttemptFailure(activeAttempt.id, "FAILED_RECOVERABLE", mission.fencingToken, {
        failureClass: failureDomain, failureCode: failureDomain.toLowerCase(), failureSummary: summary,
      });
    }
    this.repository.recordRecoveryEvent(missionId, mission.fencingToken, "COMPONENT_FAILURE_DETECTED", {
      failureDomain, component: plan.component, recoveryStrategy: plan.recoveryStrategy, summary,
    }, { stepId: mission.currentStepId ?? undefined, attemptId: activeAttempt?.id });
    this.repository.recordRecoveryEvent(missionId, mission.fencingToken, "RECOVERY_PLAN_CREATED", { ...plan, summary },
      { stepId: mission.currentStepId ?? undefined, attemptId: activeAttempt?.id });
    if (unknownOperations.length || action === "WAITING_USER") this.escalateWaitingUser(
      missionId,
      mission.fencingToken,
      plan,
      unknownOperations.length ? "NON_IDEMPOTENT_OPERATION_REQUIRES_USER_DECISION" : "MISSION_RECOVERY_WAITING_USER",
    );
    else if (exhausted) this.escalateTerminal(missionId, mission.fencingToken, plan,
      "MISSION_RECOVERY_EXHAUSTED");
    else {
      const step = mission.currentStepId ? this.repository.listSteps(missionId).find(value => value.id === mission.currentStepId) : undefined;
      if (step?.status === "RUNNING") this.repository.transitionStep(step.id, "RECOVERING", mission.fencingToken);
      const current = this.repository.getMission(missionId)!;
      if (current.status === "RUNNING") this.repository.transitionMission(missionId, "RECOVERING", current.fencingToken);
    }
    return plan;
  }

  async execute(plan: RecoveryPlan, hooks: ComponentRecoveryHooks): Promise<RecoveryExecutionResult> {
    if (this.recoveryInFlight.has(plan.missionId)) return { missionId: plan.missionId, status: "SKIPPED", plan };
    this.recoveryInFlight.add(plan.missionId);
    let committed = false;
    let finishSettlement!: (committed: boolean) => void;
    const settlement = new Promise<boolean>(resolve => { finishSettlement = resolve; });
    this.recoverySettlements.set(plan.missionId, settlement);
    try {
      let mission = this.requireOwnedMission(plan.missionId);
      if (this.hasUnsettledComponentRecovery(plan.missionId)) {
        return { missionId: plan.missionId, status: "WAITING_USER", plan };
      }
      if (plan.recoveryAction === "WAITING_USER" || plan.unknownOperations.length > 0) {
        return { missionId: plan.missionId, status: "WAITING_USER", plan };
      }
      if (plan.recoveryAction === "TERMINAL" || plan.recommendedAction === "TERMINAL") {
        return { missionId: plan.missionId, status: "TERMINAL", plan };
      }
      if (plan.recoveryAction === "RECONCILE_OPERATION") {
        this.escalateWaitingUser(plan.missionId, mission.fencingToken, plan, "OPERATION_RECONCILIATION_REQUIRED");
        return { missionId: plan.missionId, status: "WAITING_USER", plan };
      }
      const handler = this.handlerFor(plan.component, hooks);
      if (!handler) {
        this.escalateTerminal(plan.missionId, mission.fencingToken, plan, "COMPONENT_HANDLER_UNAVAILABLE");
        return { missionId: plan.missionId, status: "TERMINAL", plan };
      }
      const started = this.repository.recordRecoveryEvent(plan.missionId, mission.fencingToken, "COMPONENT_RESTART_STARTED", {
        component: plan.component, failureDomain: plan.failureDomain, recoveryStrategy: plan.recoveryStrategy,
        recoveryAttempt: plan.recoveryAttempt,
      });
      const recoveryStart = { checkpointId: started.id, sequence: started.sequence };
      await this.sleep(componentRecoveryBackoffMs(plan.failureDomain!, plan.recoveryAttempt ?? 1, plan.missionId));
      // Backoff is not authority to invoke a hook after the Mission or its lease changed.
      const current = this.requireOwnedMission(plan.missionId);
      if (current.fencingToken !== mission.fencingToken
        || !["RUNNING", "RECOVERING", "VERIFYING"].includes(current.status)) {
        return { missionId: plan.missionId, status: "SKIPPED", plan };
      }
      const admittedFence = current.fencingToken;
      const control = this.repository.getMissionControl(plan.missionId);
      if (control?.pauseRequested || control?.paused) {
        // Backoff admitted no hook yet. Settle that uninvoked attempt before the
        // pending pause can release ownership; never route it through WORK recovery.
        try {
          this.repository.recordRecoveryEvent(plan.missionId, admittedFence, "COMPONENT_RESTART_FAILED", {
            recoveryStart,
            component: plan.component, failureDomain: plan.failureDomain,
            recoveryStrategy: plan.recoveryStrategy, recoveryAttempt: plan.recoveryAttempt,
            message: "Pause requested before recovery hook invocation", hookInvoked: false,
          });
        } catch (settlementError) {
          throw Object.assign(new Error("Recovery handoff UNKNOWN: hook not invoked; pause cancellation checkpoint failed"), {
            code: "mission_recovery_handoff_unsettled",
            cause: { outcome: { kind: "not_invoked", reason: "pause_requested" }, settlementError, recoveryStart },
          });
        }
        committed = true;
        return { missionId: plan.missionId, status: "SKIPPED", plan };
      }
      let outcome: { kind: "returned"; value: boolean | void } | { kind: "threw"; error: unknown };
      try {
        outcome = { kind: "returned", value: await handler(plan) };
      } catch (error) {
        outcome = { kind: "threw", error };
      }
      // Capture the original hook outcome before readmission can throw or observe a new owner.
      try {
        mission = this.requireOwnedMission(plan.missionId);
        if (mission.fencingToken !== admittedFence
          || !["RUNNING", "RECOVERING", "VERIFYING"].includes(mission.status)) {
          throw new Error("Mission recovery ownership or state changed after the hook was invoked");
        }
      } catch (admissionError) {
        const original = outcome.kind === "returned" ? `returned ${String(outcome.value)}`
          : `threw ${outcome.error instanceof Error ? outcome.error.message : String(outcome.error)}`;
        const reason = admissionError instanceof Error ? admissionError.message : String(admissionError);
        throw Object.assign(new Error(`Recovery handoff UNKNOWN: hook ${original}; ${reason}; no automatic retry in this execution`), {
          code: "mission_recovery_handoff_unsettled", cause: { outcome, admissionError },
        });
      }
      const hookFailed = outcome.kind === "threw" || outcome.value === false;
      const failureMessage = outcome.kind === "threw"
        ? (outcome.error instanceof Error ? outcome.error.message : String(outcome.error))
        : "Recovery handler declined the plan";
      try {
        // A component success must not release STARTED if the Mission settlement fails.
        // Only synchronous durable writes belong here; the hook already ran outside it.
        this.repository.database.sqlite.transaction(() => {
          this.repository.recordRecoveryEvent(plan.missionId, mission.fencingToken,
            hookFailed ? "COMPONENT_RESTART_FAILED" : "COMPONENT_RESTART_SUCCEEDED", {
            recoveryStart,
            component: plan.component, failureDomain: plan.failureDomain,
            recoveryStrategy: plan.recoveryStrategy, recoveryAttempt: plan.recoveryAttempt,
            ...(hookFailed ? { message: failureMessage } : {}),
          });
          if (!hookFailed) {
            this.repository.recordRecoveryEvent(plan.missionId, mission.fencingToken, "MISSION_RECOVERY_SUCCEEDED", {
              component: plan.component, failureDomain: plan.failureDomain, recoveryStrategy: plan.recoveryStrategy,
              recoveryAttempt: plan.recoveryAttempt,
            });
          }
        })();
      } catch (settlementError) {
        // The hook already ran. A failed terminal write must not replace its original outcome.
        const original = outcome.kind === "returned" ? `returned ${String(outcome.value)}`
          : `threw ${failureMessage}`;
        const reason = settlementError instanceof Error ? settlementError.message : String(settlementError);
        throw Object.assign(new Error(`Recovery handoff UNKNOWN: hook ${original}; terminal checkpoint write failed: ${reason}; no automatic retry in this execution`), {
          code: "mission_recovery_handoff_unsettled", cause: { outcome, settlementError, recoveryStart },
        });
      }
      if (hookFailed) {
        const retryPlan = this.planComponentFailure(plan.missionId, plan.failureDomain!,
          failureMessage);
        if (retryPlan.recoveryAction === "WAITING_USER") {
          return { missionId: plan.missionId, status: "WAITING_USER", plan: retryPlan };
        }
        if (retryPlan.recoveryAction === "TERMINAL") {
          return { missionId: plan.missionId, status: "TERMINAL", plan: retryPlan };
        }
        return this.executeWithoutLock(retryPlan, hooks);
      }
      committed = true;
      return { missionId: plan.missionId, status: "RECOVERED", plan };
    } finally {
      // Do not remove a different recursive execution's settlement identity.
      if (this.recoverySettlements.get(plan.missionId) === settlement) {
        this.recoverySettlements.delete(plan.missionId);
      }
      finishSettlement(committed);
      this.recoveryInFlight.delete(plan.missionId);
      try { this.journal.flush(); } catch {}
    }
  }

  private async executeWithoutLock(plan: RecoveryPlan, hooks: ComponentRecoveryHooks): Promise<RecoveryExecutionResult> {
    this.recoveryInFlight.delete(plan.missionId);
    return this.execute(plan, hooks);
  }

  hasUnsettledComponentRecovery(missionId: string): boolean {
    // Checkpoints share the recovery-event transaction. Never infer settlement from
    // component/attempt counts, a newer owner/fence, or unlinked legacy terminals.
    const records = this.repository.listCheckpoints(missionId)
      .filter(checkpoint => checkpoint.eventType === "MISSION_STATE_CHANGE"
        && checkpoint.state && typeof checkpoint.state === "object" && !Array.isArray(checkpoint.state))
      .map(checkpoint => ({ checkpoint, state: checkpoint.state as {
        missionEvent?: unknown; recoveryStart?: { checkpointId?: unknown; sequence?: unknown };
        [key: string]: unknown;
      } }));
    return records.filter(record => record.state.missionEvent === "COMPONENT_RESTART_STARTED").some(start => {
      const terminals = records.filter(record =>
        (record.state.missionEvent === "COMPONENT_RESTART_FAILED" || record.state.missionEvent === "COMPONENT_RESTART_SUCCEEDED")
        && record.state.recoveryStart?.checkpointId === start.checkpoint.id);
      if (terminals.length !== 1) return true;
      const terminal = terminals[0]!;
      return terminal.state.recoveryStart?.sequence !== start.checkpoint.sequence
        || terminal.checkpoint.sequence <= start.checkpoint.sequence
        || terminal.checkpoint.fencingToken !== start.checkpoint.fencingToken
        || ["component", "failureDomain", "recoveryStrategy", "recoveryAttempt"]
          .some(key => terminal.state[key] !== start.state[key]);
    });
  }

  private handlerFor(component: RecoveryComponent | undefined, hooks: ComponentRecoveryHooks) {
    if (component === "browser-page") return hooks.recreateBrowserPage;
    if (component === "browser-worker") return hooks.recreateBrowserWorker;
    if (component === "browser-process") return hooks.restartBrowserProcess;
    if (component === "codex-child") return hooks.resumeCodex;
    if (component === "provider") return hooks.restartProvider;
    if (component === "workbench" || component === "mission-owner") return hooks.resumeWorkbench;
    return undefined;
  }

  private escalateWaitingUser(missionId: string, fencingToken: number, plan: RecoveryPlan, eventType: string): void {
    const mission = this.repository.getMission(missionId);
    if (!mission) return;
    const step = mission.currentStepId ? this.repository.listSteps(missionId).find(value => value.id === mission.currentStepId) : undefined;
    if (step && ["RUNNING", "RECOVERING", "VERIFYING"].includes(step.status)) {
      this.repository.transitionStep(step.id, "WAITING_USER", fencingToken);
    }
    let current = this.repository.getMission(missionId)!;
    if (current.status === "RUNNING") current = this.repository.transitionMission(missionId, "RECOVERING", fencingToken);
    if (current.status === "RECOVERING" || current.status === "VERIFYING") {
      current = this.repository.transitionMission(missionId, "WAITING_USER", fencingToken);
    }
    this.repository.recordRecoveryEvent(missionId, current.fencingToken, eventType, plan,
      { stepId: current.currentStepId ?? undefined });
  }

  private escalateTerminal(missionId: string, fencingToken: number, plan: RecoveryPlan, eventType: string): void {
    const mission = this.repository.getMission(missionId);
    if (!mission) return;
    const step = mission.currentStepId
      ? this.repository.listSteps(missionId).find(value => value.id === mission.currentStepId) : undefined;
    if (step && ["RUNNING", "RECOVERING", "VERIFYING"].includes(step.status)) {
      this.repository.transitionStep(step.id, "FAILED", fencingToken);
    }
    const current = this.repository.getMission(missionId)!;
    this.repository.recordRecoveryEvent(missionId, current.fencingToken, eventType, plan,
      { stepId: current.currentStepId ?? undefined });
    if (["RUNNING", "RECOVERING", "VERIFYING"].includes(current.status)) {
      this.repository.transitionMission(missionId, "FAILED_TERMINAL", fencingToken);
    }
  }

  private requireOwnedMission(missionId: string): MissionRecord {
    const mission = this.repository.getMission(missionId);
    if (!mission) throw new Error(`Mission not found: ${missionId}`);
    const now = new Date().toISOString();
    if (mission.ownerInstanceId !== this.instanceId || !mission.leaseExpiresAt || mission.leaseExpiresAt <= now) {
      throw new Error(`Mission owner is stale or lease expired: ${missionId}`);
    }
    return mission;
  }
}
