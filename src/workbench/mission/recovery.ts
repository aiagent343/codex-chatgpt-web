import { randomUUID } from "node:crypto";
import type { MissionRepository } from "./repository";
import type { MissionJournalFlusher, JournalFlushResult } from "./journal";
import type { RecoveryPlan } from "./types";

export interface StartupRecoveryResult {
  instanceId: string;
  plans: RecoveryPlan[];
  skippedLiveLeases: string[];
  journal: JournalFlushResult;
}

export class MissionRecoveryCoordinator {
  readonly instanceId: string;

  constructor(
    readonly repository: MissionRepository,
    readonly journal: MissionJournalFlusher,
    options: { instanceId?: string; leaseMs?: number } = {},
  ) {
    this.instanceId = options.instanceId ?? randomUUID();
    this.leaseMs = options.leaseMs ?? 60_000;
  }

  readonly leaseMs: number;

  scan(at = new Date()): StartupRecoveryResult {
    if (this.repository.database.integrityCheck() !== "ok") {
      throw new Error("Workbench SQLite integrity check failed before Mission recovery scan");
    }
    const initialJournal = this.journal.flush();
    const plans: RecoveryPlan[] = [];
    const skippedLiveLeases: string[] = [];
    for (const mission of this.repository.listRecoverableMissions()) {
      const liveOtherOwner = mission.ownerInstanceId !== null
        && mission.ownerInstanceId !== this.instanceId
        && mission.leaseExpiresAt !== null
        && mission.leaseExpiresAt > at.toISOString();
      if (liveOtherOwner) {
        skippedLiveLeases.push(mission.id);
        continue;
      }
      const plan = this.repository.recoverExpiredMission(mission.id, this.instanceId, this.leaseMs, at);
      if (plan) plans.push(plan);
    }
    const finalJournal = this.journal.flush();
    return {
      instanceId: this.instanceId,
      plans,
      skippedLiveLeases,
      journal: {
        validRecords: finalJournal.validRecords,
        truncatedBytes: initialJournal.truncatedBytes + finalJournal.truncatedBytes,
        appendedRecords: initialJournal.appendedRecords + finalJournal.appendedRecords,
        pendingRecords: finalJournal.pendingRecords,
      },
    };
  }
}
