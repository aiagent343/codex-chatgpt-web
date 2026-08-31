import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { FakeHarnessDriver } from "./support/fake-harness-driver";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("TP-09 deterministic FakeHarnessDriver two-turn workflow", () => {
  test("settles 1000/1000 workflows without early Round 2 or duplicate dispatch", () => {
    const root = mkdtempSync(join(tmpdir(), "fake-harness-two-turn-"));
    roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
    const driver = new FakeHarnessDriver(database.sqlite);

    try {
      for (let index = 0; index < 1_000; index += 1) {
        const result = driver.runTwoTurnWorkflow({
          workflowRunId: `fake-workflow-${index}`,
          threadId: `fake-thread-${index}`,
          acceptanceLineageId: `fake-acceptance-${index}`,
          externalHumanSubmitId: `fake-human-submit-${index}`,
          roundOneOracleMarker: "ROUND_ONE_DONE",
          roundTwoOracleMarker: "ROUND_TWO_DONE",
        });

        expect(result.metrics).toEqual({
          EXTERNAL_HUMAN_SUBMIT_COUNT: 1,
          SEQUENCED_CODEX_WORK_TURN_COUNT: 2,
          AUTOMATIC_WORK_TURN_DISPATCH_COUNT: 1,
        });
        expect(result).toMatchObject({
          sameThread: true,
          sameAcceptanceLineage: true,
          roundTwoDispatchedAfterRoundOneBarrierCommit: true,
          earlyRoundTwo: 0,
          duplicateLogicalDispatch: 0,
          duplicateOperation: 0,
          unknownUnreconciledSideEffect: 0,
          roundOne: {
            transport: "exec_json",
            dispatchCount: 1,
            state: "SETTLED",
            oracle: "PASS",
            canonicalEvents: [
              "TURN_STARTED", "ITEM_STARTED", "ITEM_COMPLETED", "FINAL_COMPLETED", "TURN_COMPLETED",
            ],
          },
          roundTwo: {
            transport: "exec_resume",
            dispatchCount: 1,
            state: "SETTLED",
            oracle: "PASS",
            canonicalEvents: [
              "TURN_STARTED", "ITEM_STARTED", "ITEM_COMPLETED", "FINAL_COMPLETED", "TURN_COMPLETED",
            ],
          },
        });
        expect(result.timeline).toEqual([
          "ROUND_1_DISPATCH",
          "ROUND_1_TURN_STARTED",
          "ROUND_1_ITEM_STARTED",
          "ROUND_1_ITEM_COMPLETED",
          "ROUND_1_FINAL_COMPLETED",
          "ROUND_1_TURN_COMPLETED",
          "ROUND_1_TERMINAL",
          "ROUND_1_SETTLED",
          "ROUND_1_BARRIER_COMMITTED",
          "ROUND_2_DISPATCH",
          "ROUND_2_TURN_STARTED",
          "ROUND_2_ITEM_STARTED",
          "ROUND_2_ITEM_COMPLETED",
          "ROUND_2_FINAL_COMPLETED",
          "ROUND_2_TURN_COMPLETED",
          "ROUND_2_TERMINAL",
          "ROUND_2_SETTLED",
        ]);
      }
    } finally {
      database.close();
    }
  }, 30_000);
});
