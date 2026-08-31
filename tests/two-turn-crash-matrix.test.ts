import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import {
  TwoTurnCrashMatrixDriver,
  type PersistCrashPointInput,
} from "./support/two-turn-crash-driver";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function persistCrashPointInCrashedProcess(databasePath: string, input: PersistCrashPointInput): void {
  const workerPath = join(import.meta.dir, "support", "two-turn-crash-worker.ts");
  const child = Bun.spawnSync([
    process.execPath,
    "run",
    workerPath,
    databasePath,
    JSON.stringify(input),
  ], {
    cwd: join(import.meta.dir, ".."),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (child.exitCode !== 0) {
    const stderr = new TextDecoder().decode(child.stderr).trim();
    throw new Error(`Crash fixture process failed before durable verification: ${stderr}`);
  }
}

describe("TP-10 durable two-turn crash-point matrix", () => {
  test("recovers every persisted crash point without a duplicate or blind replay", () => {
    const scenarios = [
      { crashPoint: "ROUND_1_PREPARED_BEFORE_SEND", recoveryAction: "SEND_ONCE" },
      { crashPoint: "ROUND_1_SENT_BEFORE_ACK", recoveryAction: "RECONCILE_AMBIGUOUS" },
      { crashPoint: "ROUND_1_ACK_BEFORE_TERMINAL", recoveryAction: "RESUME_OBSERVATION" },
      { crashPoint: "ROUND_1_TERMINAL_BEFORE_SETTLED", recoveryAction: "REBUILD_BARRIER_AND_SETTLE" },
      { crashPoint: "ROUND_1_SETTLED_BEFORE_ROUND_2_READY", recoveryAction: "CREATE_ROUND_2_READY_ONCE" },
      { crashPoint: "ROUND_2_DISPATCHING_RESTART", recoveryAction: "RESUME_OBSERVATION" },
    ] as const;

    for (const [index, scenario] of scenarios.entries()) {
      const root = mkdtempSync(join(tmpdir(), `two-turn-crash-${index}-`));
      roots.push(root);
      const databasePath = join(root, "workbench.sqlite");
      persistCrashPointInCrashedProcess(databasePath, {
        workflowRunId: `crash-workflow-${index}`,
        threadId: `crash-thread-${index}`,
        acceptanceLineageId: `crash-acceptance-${index}`,
        crashPoint: scenario.crashPoint,
      });

      const reopenedDatabase = new WorkbenchDatabase(databasePath);
      try {
        const result = new TwoTurnCrashMatrixDriver(reopenedDatabase.sqlite).recover({
          workflowRunId: `crash-workflow-${index}`,
          threadId: `crash-thread-${index}`,
          acceptanceLineageId: `crash-acceptance-${index}`,
        });
        const repeated = new TwoTurnCrashMatrixDriver(reopenedDatabase.sqlite).recover({
          workflowRunId: `crash-workflow-${index}`,
          threadId: `crash-thread-${index}`,
          acceptanceLineageId: `crash-acceptance-${index}`,
        });

        expect(result).toMatchObject({
          crashPoint: scenario.crashPoint,
          recoveryAction: scenario.recoveryAction,
          sameThread: true,
          sameAcceptanceLineage: true,
          duplicateTurnDispatch: 0,
          duplicateOperation: 0,
          blindReplayOfAmbiguousDispatch: 0,
        });
        expect(result.roundOneDispatchCount).toBeLessThanOrEqual(1);
        expect(result.roundTwoDispatchCount).toBeLessThanOrEqual(1);
        expect(repeated).toEqual(result);

        if (scenario.crashPoint === "ROUND_1_SENT_BEFORE_ACK") {
          expect(result.roundOneAttemptState).toBe("AMBIGUOUS");
          expect(result.roundOneDispatchCount).toBe(1);
          expect(result.waitingForAuthoritativeTransportProof).toBe(true);
          expect(result.unknownUnreconciledSideEffect).toBe(1);
        } else {
          expect(result.unknownUnreconciledSideEffect).toBe(0);
        }
        if (scenario.crashPoint === "ROUND_1_PREPARED_BEFORE_SEND") {
          expect(result.roundOneAttemptState).toBe("PREPARED");
          expect(result.roundOneDispatchCount).toBe(0);
        }
        if (scenario.crashPoint === "ROUND_1_ACK_BEFORE_TERMINAL") {
          expect(result.roundOneAttemptState).toBe("ACKNOWLEDGED");
          expect(result.roundOneDispatchCount).toBe(1);
        }
        if (scenario.crashPoint === "ROUND_1_TERMINAL_BEFORE_SETTLED") {
          expect(result.roundOneAttemptState).toBe("SETTLED");
          expect(result.roundOneDispatchCount).toBe(1);
        }
        if (scenario.crashPoint === "ROUND_1_SETTLED_BEFORE_ROUND_2_READY") {
          expect(result.roundOneAttemptState).toBe("SETTLED");
          expect(result.roundTwoAttemptState).toBe("PREPARED");
          expect(result.roundTwoDispatchCount).toBe(0);
        }
        if (scenario.crashPoint === "ROUND_2_DISPATCHING_RESTART") {
          expect(result.roundTwoAttemptState).toBe("DISPATCHING");
          expect(result.roundTwoDispatchCount).toBe(1);
        }
      } finally {
        reopenedDatabase.close();
      }
    }
  });

  test("fails closed when restart identity drifts from the durable workflow", () => {
    const root = mkdtempSync(join(tmpdir(), "two-turn-crash-identity-"));
    roots.push(root);
    const databasePath = join(root, "workbench.sqlite");
    persistCrashPointInCrashedProcess(databasePath, {
      workflowRunId: "identity-workflow",
      threadId: "identity-thread",
      acceptanceLineageId: "identity-acceptance",
      crashPoint: "ROUND_1_PREPARED_BEFORE_SEND",
    });

    const reopenedDatabase = new WorkbenchDatabase(databasePath);
    try {
      const driver = new TwoTurnCrashMatrixDriver(reopenedDatabase.sqlite);
      expect(() => driver.recover({
        workflowRunId: "identity-workflow",
        threadId: "other-thread",
        acceptanceLineageId: "identity-acceptance",
      })).toThrow("crash recovery identity drift");
      expect(() => driver.recover({
        workflowRunId: "identity-workflow",
        threadId: "identity-thread",
        acceptanceLineageId: "other-acceptance",
      })).toThrow("crash recovery identity drift");
    } finally {
      reopenedDatabase.close();
    }
  });
});
