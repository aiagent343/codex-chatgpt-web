import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";

const roots: string[] = [];
const databases: WorkbenchDatabase[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("TP-02 thread-scoped lease fencing", () => {
  test("one durable Codex thread permits only one live Mission writer", () => {
    const root = mkdtempSync(join(tmpdir(), "zlp-thread-lease-")); roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite")); databases.push(database);
    const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/medium", effort: "high" });
    database.upsertSessionLink({ conversationId: conversation.id, codexThreadId: "thread-shared",
      resumable: true, imported: false });
    const repository = new MissionRepository(database);
    const first = repository.createMission({ conversationId: conversation.id, title: "first", goal: "first" });
    const second = repository.createMission({ conversationId: conversation.id, title: "second", goal: "second" });
    const at = new Date("2026-08-31T10:45:00.000Z");

    repository.acquireMissionLease(first.id, "owner-a", 60_000, at);
    try {
      repository.acquireMissionLease(second.id, "owner-b", 60_000, at);
      throw new Error("a second live writer acquired the same Codex thread");
    } catch (error) {
      expect(error).toMatchObject({ code: "thread_lease_conflict" });
    }
    expect(repository.getMission(second.id)).toMatchObject({ ownerInstanceId: null, fencingToken: 0 });
  });

  test("expired thread takeover advances the durable epoch and rejects the stale Mission fence", () => {
    const root = mkdtempSync(join(tmpdir(), "zlp-thread-fence-")); roots.push(root);
    const path = join(root, "workbench.sqlite");
    let database = new WorkbenchDatabase(path); databases.push(database);
    const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/medium", effort: "high" });
    database.upsertSessionLink({ conversationId: conversation.id, codexThreadId: "thread-takeover",
      resumable: true, imported: false });
    let repository = new MissionRepository(database);
    const first = repository.createMission({ conversationId: conversation.id, title: "first", goal: "first" });
    const second = repository.createMission({ conversationId: conversation.id, title: "second", goal: "second" });
    const owned = repository.acquireMissionLease(first.id, "owner-a", 60_000,
      new Date("2026-08-31T10:45:00.000Z"));
    const takeover = repository.acquireMissionLease(second.id, "owner-b", 60_000,
      new Date("2026-08-31T10:47:00.000Z"));

    expect(takeover.fencingToken).toBeGreaterThan(owned.fencingToken);
    expect(repository.getThreadLease("thread-takeover")).toMatchObject({
      threadId: "thread-takeover", missionId: second.id, ownerInstanceId: "owner-b",
      leaseEpoch: 2, fenceToken: takeover.fencingToken,
    });
    expect(() => repository.transitionMission(first.id, "PLANNING", owned.fencingToken))
      .toThrow("Stale Mission owner fencing token");

    database.close(); databases.splice(databases.indexOf(database), 1);
    database = new WorkbenchDatabase(path); databases.push(database); repository = new MissionRepository(database);
    expect(repository.getThreadLease("thread-takeover")).toMatchObject({
      missionId: second.id, leaseEpoch: 2, fenceToken: takeover.fencingToken,
    });
  });

  test("release preserves monotonic thread fencing before another Mission acquires", () => {
    const root = mkdtempSync(join(tmpdir(), "zlp-thread-release-")); roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite")); databases.push(database);
    const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/medium", effort: "high" });
    database.upsertSessionLink({ conversationId: conversation.id, codexThreadId: "thread-release",
      resumable: true, imported: false });
    const repository = new MissionRepository(database);
    const first = repository.createMission({ conversationId: conversation.id, title: "first", goal: "first" });
    const second = repository.createMission({ conversationId: conversation.id, title: "second", goal: "second" });
    const owned = repository.acquireMissionLease(first.id, "owner-a", 60_000,
      new Date("2026-08-31T10:45:00.000Z"));
    repository.releaseMissionLease(first.id, "owner-a", owned.fencingToken);
    const next = repository.acquireMissionLease(second.id, "owner-b", 60_000,
      new Date("2026-08-31T10:45:30.000Z"));

    expect(next.fencingToken).toBeGreaterThan(owned.fencingToken);
    expect(repository.getThreadLease("thread-release")).toMatchObject({
      missionId: second.id, ownerInstanceId: "owner-b", leaseEpoch: 2, fenceToken: next.fencingToken,
    });
  });

  test("binding the first runtime thread attaches the already-owned Mission lease before session-link persistence", () => {
    const root = mkdtempSync(join(tmpdir(), "zlp-thread-bind-")); roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite")); databases.push(database);
    const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/medium", effort: "high" });
    const repository = new MissionRepository(database);
    const mission = repository.createMission({ conversationId: conversation.id, title: "first", goal: "first" });
    const owned = repository.acquireMissionLease(mission.id, "owner-a", 60_000);
    const step = repository.addStep({ missionId: mission.id, ordinal: 1, kind: "EXECUTE",
      title: "work", objective: "work" }, owned.fencingToken);
    const attempt = repository.createAttempt({ missionId: mission.id, stepId: step.id, component: "codex" },
      owned.fencingToken);

    repository.bindAttemptRuntime(attempt.id, owned.fencingToken, { codexThreadId: "thread-first-bind" });

    expect(repository.getThreadLease("thread-first-bind")).toMatchObject({
      missionId: mission.id, ownerInstanceId: "owner-a", leaseEpoch: 1, fenceToken: owned.fencingToken,
    });
  });

  test("committing a safe pause releases the thread writer without resetting its epoch or fence", () => {
    const root = mkdtempSync(join(tmpdir(), "zlp-thread-pause-")); roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite")); databases.push(database);
    const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/medium", effort: "high" });
    database.upsertSessionLink({ conversationId: conversation.id, codexThreadId: "thread-pause",
      resumable: true, imported: false });
    const repository = new MissionRepository(database);
    let mission = repository.createMission({ conversationId: conversation.id, title: "pause", goal: "pause" });
    mission = repository.acquireMissionLease(mission.id, "owner-a", 60_000);
    repository.transitionMission(mission.id, "PLANNING", mission.fencingToken);
    repository.transitionMission(mission.id, "RUNNING", mission.fencingToken);
    repository.requestPause(mission.id, mission.fencingToken, "RUNNING");

    repository.commitPause(mission.id, mission.fencingToken);

    expect(repository.getThreadLease("thread-pause")).toMatchObject({
      missionId: null, ownerInstanceId: null, leaseEpoch: 1, fenceToken: mission.fencingToken,
      leaseExpiresAt: null,
    });
    expect(() => repository.transitionMission(mission.id, "RECOVERING", mission.fencingToken))
      .toThrow("Stale Mission owner fencing token");
  });

  test("a terminal Mission keeps its fence until the next writer atomically advances it", () => {
    const root = mkdtempSync(join(tmpdir(), "zlp-thread-terminal-")); roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite")); databases.push(database);
    const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/medium", effort: "high" });
    database.upsertSessionLink({ conversationId: conversation.id, codexThreadId: "thread-terminal",
      resumable: true, imported: false });
    const repository = new MissionRepository(database);
    let mission = repository.createMission({ conversationId: conversation.id, title: "stop", goal: "stop" });
    mission = repository.acquireMissionLease(mission.id, "owner-a", 60_000);

    const cancelled = repository.transitionMission(mission.id, "CANCELLED", mission.fencingToken);
    const second = repository.createMission({ conversationId: conversation.id, title: "next", goal: "next" });
    const next = repository.acquireMissionLease(second.id, "owner-b", 60_000);

    expect(cancelled).toMatchObject({ status: "CANCELLED", ownerInstanceId: "owner-a" });
    expect(repository.getThreadLease("thread-terminal")).toMatchObject({
      missionId: second.id, ownerInstanceId: "owner-b",
      leaseEpoch: 2, fenceToken: next.fencingToken,
    });
    expect(next.fencingToken).toBeGreaterThan(mission.fencingToken);
    expect(() => repository.checkpoint({ missionId: mission.id, eventType: "MODEL_CONTINUATION",
      state: { stale: true } }, mission.fencingToken)).toThrow("Stale Mission owner fencing token");
  });
});
