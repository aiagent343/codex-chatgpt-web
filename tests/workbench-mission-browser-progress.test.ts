import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { BrowserProgressSnapshot } from "../src/adapters/chatgpt-web/stall-supervisor";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionBrowserProgressRecorder } from "../src/workbench/mission/browser-progress";
import { MissionRepository } from "../src/workbench/mission/repository";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function snapshot(elapsedMs: number, progressSequence: number): BrowserProgressSnapshot {
  return {
    submittedAt: "2026-08-12T00:00:00.000Z", elapsedMs, idleMs: 0,
    lastMeaningfulProgressAt: "2026-08-12T00:00:00.000Z",
    lastVisibleTextHash: "v", lastVisibleTextLength: progressSequence,
    lastReasoningHash: "r", lastReasoningLength: progressSequence,
    lastRelayHash: "n", lastRelayLength: progressSequence,
    lastGenerationSemanticState: "GENERATING", lastCompletionEvidence: "",
    lastNetworkSemanticProgressAt: null, lastProgressKind: "assistant_text_growth",
    progressSequence, state: "ACTIVE",
  };
}

test("Mission browser progress coalesces DOM-rate sampling into bounded durable checkpoints", () => {
  const root = mkdtempSync(join(tmpdir(), "cww-mission-progress-")); roots.push(root);
  const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
  const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/medium", effort: "high" });
  const repository = new MissionRepository(database);
  let mission = repository.createMission({ conversationId: conversation.id, title: "mission", goal: "wait safely" });
  mission = repository.acquireMissionLease(mission.id, "owner", 60_000);
  const step = repository.addStep({ missionId: mission.id, ordinal: 1, kind: "MODEL", title: "model", objective: "infer" }, mission.fencingToken);
  const attempt = repository.createAttempt({ missionId: mission.id, stepId: step.id, component: "browser" }, mission.fencingToken);
  const recorder = new MissionBrowserProgressRecorder(repository, {
    missionId: mission.id, stepId: step.id, attemptId: attempt.id,
    browserTurnId: "browser-1", traceId: "trace-1", fencingToken: mission.fencingToken,
  }, 30_000);

  recorder.submitted(snapshot(0, 1));
  let writes = 0;
  for (let elapsed = 100; elapsed <= 120_000; elapsed += 100) {
    if (recorder.progress(snapshot(elapsed, elapsed / 100 + 1))) writes += 1;
  }
  expect(writes).toBeLessThanOrEqual(12);
  const rows = database.sqlite.query("SELECT state_json FROM mission_checkpoints WHERE mission_id=? ORDER BY sequence")
    .all(mission.id) as Array<{ state_json: string }>;
  expect(rows.filter(row => JSON.parse(row.state_json).browserEvent === "BROWSER_PROGRESS_SNAPSHOT").length).toBe(writes);
  expect(writes / 120).toBeLessThanOrEqual(0.1);
  expect(database.integrityCheck()).toBe("ok");
  database.close();
});

test("Mission browser stall transitions are durable while post-tool operations remain untouched", () => {
  const root = mkdtempSync(join(tmpdir(), "cww-mission-stall-")); roots.push(root);
  const database = new WorkbenchDatabase(join(root, "workbench.sqlite"));
  const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/medium", effort: "high" });
  const repository = new MissionRepository(database);
  let mission = repository.createMission({ conversationId: conversation.id, title: "mission", goal: "safe continuation" });
  mission = repository.acquireMissionLease(mission.id, "owner", 60_000);
  const step = repository.addStep({ missionId: mission.id, ordinal: 1, kind: "MODEL", title: "model", objective: "infer" }, mission.fencingToken);
  const attempt = repository.createAttempt({ missionId: mission.id, stepId: step.id, component: "browser" }, mission.fencingToken);
  const operation = repository.prepareOperation({ missionId: mission.id, stepId: step.id, attemptId: attempt.id,
    operationKey: "write-once", toolName: "mock_write", safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT", operationInput: { value: 1 } }, mission.fencingToken);
  repository.transitionOperation(operation.id, "DISPATCHING", mission.fencingToken);
  repository.transitionOperation(operation.id, "COMPLETED", mission.fencingToken, { output: { ok: true } });
  const recorder = new MissionBrowserProgressRecorder(repository, {
    missionId: mission.id, stepId: step.id, attemptId: attempt.id,
    browserTurnId: "browser-post-tool", traceId: "trace-post-tool", fencingToken: mission.fencingToken,
  });
  recorder.transition({ state: "SUSPECTED_STALL", previousState: "ACTIVE", timestamp: "2026-08-12T00:01:00.000Z", reason: "idle", snapshot: snapshot(60_000, 2) });
  recorder.transition({ state: "CONFIRMED_STALL", previousState: "SUSPECTED_STALL", timestamp: "2026-08-12T00:01:15.000Z", reason: "confirmed", snapshot: snapshot(75_000, 2) });
  expect(repository.getOperationByKey(mission.id, "write-once")?.status).toBe("COMPLETED");
  expect((database.sqlite.query("SELECT state_json FROM mission_checkpoints WHERE mission_id=? ORDER BY sequence DESC LIMIT 2")
    .all(mission.id) as Array<{ state_json: string }>).map(row => JSON.parse(row.state_json).browserEvent))
    .toEqual(["BROWSER_STALL_CONFIRMED", "BROWSER_STALL_SUSPECTED"]);
  database.close();
});
