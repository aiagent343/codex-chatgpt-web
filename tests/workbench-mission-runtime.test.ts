import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionJournalFlusher } from "../src/workbench/mission/journal";
import { MissionRecoveryCoordinator } from "../src/workbench/mission/recovery";
import { MissionRepository } from "../src/workbench/mission/repository";

const roots: string[] = [];
function root(): string { const value = mkdtempSync(join(tmpdir(), "cww-mission-")); roots.push(value); return value; }
afterEach(() => { for (const value of roots.splice(0)) rmSync(value, { recursive: true, force: true }); });

function fixture(path = join(root(), "workbench.sqlite")) {
  const database = new WorkbenchDatabase(path);
  const conversation = database.createConversation({ cwd: process.cwd(), model: "chatgpt-web/medium", effort: "high" });
  const repository = new MissionRepository(database);
  const mission = repository.createMission({ conversationId: conversation.id, title: "Long mission", goal: "finish safely" });
  const owned = repository.acquireMissionLease(mission.id, "owner-a", 60_000, new Date("2026-08-12T00:00:00.000Z"));
  return { path, database, conversation, repository, mission: owned };
}

describe("Mission Runtime Phase 1", () => {
  test("upgrades an old Workbench database without changing legacy data", () => {
    const path = join(root(), "upgrade.sqlite");
    let database = new WorkbenchDatabase(path);
    const conversation = database.createConversation({ cwd: process.cwd(), model: "chatgpt-web/medium", effort: "high" });
    database.appendMessage(conversation.id, "USER", "legacy");
    const artifactId = randomUUID();
    database.createArtifact({ id: artifactId, conversationId: conversation.id, turnId: "legacy-turn", type: "pptx",
      filename: "legacy.pptx", absolutePath: join(root(), conversation.id, artifactId, "legacy.pptx"),
      mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation" });
    database.sqlite.query("UPDATE workbench_meta SET value='2' WHERE key='schema_version'").run();
    database.close();
    database = new WorkbenchDatabase(path);
    expect(database.sqlite.query("SELECT value FROM workbench_meta WHERE key='schema_version'").get()).toEqual({ value: "10" });
    expect(database.getConversation(conversation.id)?.id).toBe(conversation.id);
    expect(database.listMessages(conversation.id)[0]?.content).toBe("legacy");
    expect(database.getArtifact(artifactId)?.filename).toBe("legacy.pptx");
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM missions").get()).toEqual({ count: 0 });
    expect(database.sqlite.query("PRAGMA synchronous").get()).toEqual({ synchronous: 2 });
    database.close();
  });

  test("creates missions, ordered dependent steps, incrementing attempts, and unique operations", () => {
    const { database, repository, mission } = fixture();
    const step1 = repository.addStep({ missionId: mission.id, ordinal: 1, kind: "PLAN", title: "one", objective: "one" }, mission.fencingToken);
    const step2 = repository.addStep({ missionId: mission.id, ordinal: 2, kind: "EXECUTE", title: "two", objective: "two", dependencies: [step1.id] }, mission.fencingToken);
    expect(() => repository.addStep({ missionId: mission.id, ordinal: 3, kind: "BAD", title: "bad", objective: "bad", dependencies: ["missing"] }, mission.fencingToken)).toThrow("earlier step");
    const first = repository.createAttempt({ missionId: mission.id, stepId: step2.id, component: "codex" }, mission.fencingToken);
    const second = repository.createAttempt({ missionId: mission.id, stepId: step2.id, component: "codex", recoveryFromAttemptId: first.id }, mission.fencingToken);
    expect([first.attemptNo, second.attemptNo]).toEqual([1, 2]);
    const input = { command: "Get-Date" };
    const op1 = repository.prepareOperation({ missionId: mission.id, stepId: step2.id, attemptId: second.id,
      operationKey: "stable-op", toolName: "shell_command", safetyClass: "READ_ONLY", operationInput: input }, mission.fencingToken);
    const op2 = repository.prepareOperation({ missionId: mission.id, stepId: step2.id, attemptId: second.id,
      operationKey: "stable-op", toolName: "shell_command", safetyClass: "READ_ONLY", operationInput: input }, mission.fencingToken);
    expect(op2.id).toBe(op1.id);
    expect(() => repository.prepareOperation({ missionId: mission.id, stepId: step2.id, attemptId: second.id,
      operationKey: "stable-op", toolName: "shell_command", safetyClass: "READ_ONLY", operationInput: { command: "Get-Process" } }, mission.fencingToken))
      .toThrow("different semantics");
    expect(repository.listSteps(mission.id).map(step => step.id)).toEqual([step1.id, step2.id]);
    expect(() => repository.transitionStep(step2.id, "READY", mission.fencingToken)).toThrow("dependencies must be completed");
    database.close();
  });

  test("validates state transitions and writes checkpoint plus outbox atomically", () => {
    const { database, repository, mission } = fixture();
    expect(() => repository.transitionMission(mission.id, "COMPLETED", mission.fencingToken)).toThrow("Invalid mission transition");
    repository.transitionMission(mission.id, "PLANNING", mission.fencingToken);
    const checkpoint = repository.checkpoint({ missionId: mission.id, eventType: "PLAN_CREATED", state: { steps: 1 } }, mission.fencingToken);
    expect(checkpoint.sequence).toBeGreaterThan(0);
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM mission_journal_outbox").get()).toEqual({ count: 2 });
    database.close();
  });

  test("rejects stale owner writes after an expired lease takeover increments fencing", () => {
    const { database, repository, mission } = fixture();
    const takeover = repository.takeoverExpiredMission(mission.id, "owner-b", 60_000, new Date("2026-08-12T00:02:00.000Z"));
    expect(takeover.fencingToken).toBe(mission.fencingToken + 1);
    try {
      repository.transitionMission(mission.id, "PLANNING", mission.fencingToken);
      throw new Error("stale fencing token was accepted");
    } catch (error) {
      expect(error).toMatchObject({ code: "fencing_conflict" });
    }
    repository.transitionMission(mission.id, "PLANNING", takeover.fencingToken);
    database.close();
  });

  test("renews and releases only the current live fenced lease", () => {
    const { database, repository, mission } = fixture();
    const renewed = repository.renewMissionLease(mission.id, "owner-a", mission.fencingToken, 60_000,
      new Date("2026-08-12T00:00:30.000Z"));
    expect(renewed.fencingToken).toBe(mission.fencingToken);
    try {
      repository.releaseMissionLease(mission.id, "owner-b", mission.fencingToken);
      throw new Error("wrong owner released the lease");
    } catch (error) {
      expect(error).toMatchObject({ code: "fencing_conflict" });
    }
    expect(repository.releaseMissionLease(mission.id, "owner-a", mission.fencingToken).ownerInstanceId).toBeNull();
    database.close();
  });

  test("recovers committed outbox after restart and repairs a partial JSONL tail", () => {
    const path = join(root(), "outbox.sqlite"); const journalPath = join(root(), "mission.jsonl");
    let { database, repository, mission } = fixture(path);
    repository.checkpoint({ missionId: mission.id, eventType: "PLAN_CREATED", state: { durable: true } }, mission.fencingToken);
    expect(existsSync(journalPath)).toBe(false);
    database.close();
    database = new WorkbenchDatabase(path);
    let flusher = new MissionJournalFlusher(database, journalPath);
    expect(flusher.flush()).toMatchObject({ appendedRecords: 1, pendingRecords: 0 });
    appendFileSync(journalPath, "{partial");
    database.sqlite.query("UPDATE mission_journal_outbox SET flushed_at=NULL").run();
    flusher = new MissionJournalFlusher(database, journalPath);
    const repaired = flusher.flush();
    expect(repaired.truncatedBytes).toBe(8);
    expect(readFileSync(journalPath, "utf8").trim().split("\n")).toHaveLength(1);
    database.close();
  });

  test("fails closed when a complete JSONL record disagrees with the SQLite outbox", () => {
    const data = root(); const path = join(data, "outbox.sqlite"); const journalPath = join(data, "mission.jsonl");
    const { database, repository, mission } = fixture(path);
    repository.checkpoint({ missionId: mission.id, eventType: "PLAN_CREATED", state: { durable: true } }, mission.fencingToken);
    appendFileSync(journalPath, "{\"schemaVersion\":1,\"sequence\":1}\n");
    try {
      new MissionJournalFlusher(database, journalPath).flush();
      throw new Error("divergent complete journal record was accepted");
    } catch (error) {
      expect(error).toMatchObject({ code: "journal_hash_mismatch" });
    }
    database.close();
  });

  test("never reuses journal sequence after a Mission is deleted through its conversation", () => {
    const data = root(); const path = join(data, "sequence.sqlite"); const journalPath = join(data, "mission.jsonl");
    const { database, repository, mission, conversation } = fixture(path);
    const first = repository.checkpoint({ missionId: mission.id, eventType: "PLAN_CREATED", state: {} }, mission.fencingToken);
    new MissionJournalFlusher(database, journalPath).flush();
    expect(database.deleteConversation(conversation.id)).toBe(true);
    const replacementConversation = database.createConversation({ cwd: process.cwd(), model: "chatgpt-web/medium", effort: "high" });
    let replacement = repository.createMission({ conversationId: replacementConversation.id, title: "replacement", goal: "continue sequence" });
    replacement = repository.acquireMissionLease(replacement.id, "owner-next", 60_000);
    const second = repository.checkpoint({ missionId: replacement.id, eventType: "PLAN_CREATED", state: {} }, replacement.fencingToken);
    expect(second.sequence).toBe(first.sequence + 1);
    expect(new MissionJournalFlusher(database, journalPath).flush().pendingRecords).toBe(0);
    database.close();
  });

  test("restart scan interrupts attempts and classifies read-only, completed, verifiable, and non-idempotent operations", () => {
    const path = join(root(), "restart.sqlite"); const journalPath = join(root(), "mission.jsonl");
    let { database, repository, mission } = fixture(path);
    repository.transitionMission(mission.id, "PLANNING", mission.fencingToken);
    repository.transitionMission(mission.id, "RUNNING", mission.fencingToken);
    const step1 = repository.addStep({ missionId: mission.id, ordinal: 1, kind: "DONE", title: "done", objective: "done" }, mission.fencingToken);
    repository.transitionStep(step1.id, "READY", mission.fencingToken);
    repository.transitionStep(step1.id, "RUNNING", mission.fencingToken);
    repository.transitionStep(step1.id, "COMPLETED", mission.fencingToken);
    const step2 = repository.addStep({ missionId: mission.id, ordinal: 2, kind: "RUN", title: "run", objective: "run", dependencies: [step1.id] }, mission.fencingToken);
    repository.transitionStep(step2.id, "READY", mission.fencingToken);
    repository.transitionStep(step2.id, "RUNNING", mission.fencingToken);
    repository.setCurrentStep(mission.id, step2.id, mission.fencingToken);
    let attempt = repository.createAttempt({ missionId: mission.id, stepId: step2.id, component: "codex" }, mission.fencingToken);
    attempt = repository.transitionAttempt(attempt.id, "STARTED", mission.fencingToken);
    repository.transitionAttempt(attempt.id, "ACTIVE", mission.fencingToken);
    const completed = repository.prepareOperation({ missionId: mission.id, stepId: step2.id, attemptId: attempt.id,
      operationKey: "completed", toolName: "read", safetyClass: "READ_ONLY", operationInput: {} }, mission.fencingToken);
    repository.transitionOperation(completed.id, "DISPATCHING", mission.fencingToken);
    repository.transitionOperation(completed.id, "COMPLETED", mission.fencingToken, { output: { ok: true } });
    const prepared = repository.prepareOperation({ missionId: mission.id, stepId: step2.id, attemptId: attempt.id,
      operationKey: "prepared", toolName: "read", safetyClass: "READ_ONLY", operationInput: {} }, mission.fencingToken);
    const retryDispatched = repository.prepareOperation({ missionId: mission.id, stepId: step2.id, attemptId: attempt.id,
      operationKey: "retry-dispatched", toolName: "read", safetyClass: "READ_ONLY", operationInput: { dispatched: true } }, mission.fencingToken);
    repository.transitionOperation(retryDispatched.id, "DISPATCHING", mission.fencingToken);
    repository.transitionOperation(retryDispatched.id, "DISPATCHED", mission.fencingToken);
    const verify = repository.prepareOperation({ missionId: mission.id, stepId: step2.id, attemptId: attempt.id,
      operationKey: "verify", toolName: "write", safetyClass: "VERIFIABLE_SIDE_EFFECT", operationInput: {} }, mission.fencingToken);
    repository.transitionOperation(verify.id, "DISPATCHING", mission.fencingToken);
    repository.transitionOperation(verify.id, "DISPATCHED", mission.fencingToken);
    const unsafe = repository.prepareOperation({ missionId: mission.id, stepId: step2.id, attemptId: attempt.id,
      operationKey: "unsafe", toolName: "send", safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT", operationInput: {} }, mission.fencingToken);
    repository.transitionOperation(unsafe.id, "DISPATCHING", mission.fencingToken);
    repository.transitionOperation(unsafe.id, "DISPATCHED", mission.fencingToken);
    database.close();

    database = new WorkbenchDatabase(path); repository = new MissionRepository(database);
    const coordinator = new MissionRecoveryCoordinator(repository, new MissionJournalFlusher(database, journalPath), { instanceId: "owner-restart", leaseMs: 60_000 });
    const result = coordinator.scan(new Date("2026-08-12T00:03:00.000Z"));
    expect(result.plans).toHaveLength(1);
    expect(result.plans[0]).toMatchObject({ recommendedAction: "WAITING_USER", completedOperations: [completed.id],
      retryableOperations: [prepared.id, retryDispatched.id], verifyRequiredOperations: [verify.id], unknownOperations: [unsafe.id] });
    expect(repository.getMission(mission.id)?.status).toBe("WAITING_USER");
    expect(repository.listAttempts(mission.id).at(-1)?.status).toBe("INTERRUPTED");
    expect(repository.getOperationByKey(mission.id, "completed")?.status).toBe("COMPLETED");
    expect(repository.getOperationByKey(mission.id, "unsafe")?.status).toBe("UNKNOWN");
    expect(repository.latestRecoveryPlan(mission.id)).toEqual(result.plans[0]);
    expect(database.integrityCheck()).toBe("ok");
    database.close();
  });
});
