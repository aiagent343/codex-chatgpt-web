import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager } from "../src/workbench/manager";
import { MissionRepository } from "../src/workbench/mission/repository";
import { MissionJournalFlusher } from "../src/workbench/mission/journal";
import { MissionRecoveryCoordinator } from "../src/workbench/mission/recovery";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { DurableWorkTurnCoordinator } from "../src/workbench/runtime/durable-work-turn";
import { AutonomousModeController } from "../src/workbench/autonomous/controller";
import type { CodexRunner } from "../src/workbench/types";

// Real coordinator and throwaway SQLite, scripted native transport only. Never
// connects to a browser or opens the user's candidate database.
const roots: Array<{ root: string; database: WorkbenchDatabase }> = [];
afterEach(async () => {
  await new Promise<void>(done => setImmediate(done));
  for (const { root, database } of roots.splice(0)) {
    database.close();
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !root.includes("auth-verifier-readmission-")) throw Error("Unsafe cleanup");
    rmSync(root, { recursive: true, force: true });
  }
});
async function fixture(pump: boolean, closed = true, failAgain = false) {
  const root = mkdtempSync(join(tmpdir(), "auth-verifier-readmission-"));
  const database = new WorkbenchDatabase(join(root, "fixture.sqlite")); roots.push({ root, database });
  const repository = new MissionRepository(database);
  const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "auth-resume-fixture" });
  const processRecovery = new MissionRecoveryCoordinator(repository,
    new MissionJournalFlusher(database, join(root, "journal")), { instanceId: recovery.instanceId, sleep: async () => {} });
  const durable = new DurableWorkTurnCoordinator(database.sqlite, repository);
  const calls: string[] = [];
  const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
    calls.push(options.prompt);
    await emit({ type: "thread.started", thread_id: "auth-resume-fixture-thread" });
    if (calls.length === 1) {
      await emit({ type: "item.completed", item: { id: "candidate", type: "agent_message", text: "Fixture candidate." } });
      await emit({ type: "turn.completed" });
      return { threadId: "auth-resume-fixture-thread", exitCode: 0, stderr: "", cancelled: false, executionClosed: true };
    }
    expect(options.prompt).toContain("independent completion verifier");
    if (calls.length === 2 || failAgain) return { threadId: "auth-resume-fixture-thread", exitCode: 1,
      stderr: "stream disconnected before completion: ChatGPT authentication is required: the Temporary Chat page is signed out",
      cancelled: false, executionClosed: closed };
    const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)![1];
    await emit({ type: "item.completed", item: { id: "verified", type: "agent_message",
      text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>fixture</REASON_CODE><GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
    return { threadId: "auth-resume-fixture-thread", exitCode: 0, stderr: "", cancelled: false, executionClosed: true };
  } };
  const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "log")), undefined,
    recovery, processRecovery, pump ? new AutonomousModeController(recovery, true) : undefined,
    undefined, undefined, durable);
  const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/high" });
  await manager.submitTurn(conversation.id, "Return a short fixture response. Do not use tools.");
  const idle = async () => {
    const deadline = Date.now() + 2500;
    while (manager.activeTurnCount() && Date.now() < deadline) await Bun.sleep(5);
    await Bun.sleep(10); expect(manager.activeTurnCount()).toBe(0);
  };
  await idle();
  const mission = repository.latestMissionForConversation(conversation.id)!;
  expect(mission.status).toBe("WAITING_USER"); expect(calls).toHaveLength(2);
  const confirmedAt = new Date().toISOString();
  const ledger = () => JSON.stringify({
    dispatch: database.sqlite.query("SELECT * FROM dispatch_attempts").all(),
    operations: repository.listOperations(mission.id), users: database.listMessages(conversation.id).filter(m => m.eventType === "USER"),
  });
  return { root, database, repository, recovery, processRecovery, manager, conversation, mission, confirmedAt, ledger, calls, idle };
}

for (const pump of [false, true]) test(`fresh authentication resumes only verifier once (${pump})`, async () => {
  const f = await fixture(pump); const before = f.ledger();
  expect(f.manager.resumeAuthenticationBlockedVerification(f.confirmedAt)).toBe(true);
  expect(f.manager.resumeAuthenticationBlockedVerification(f.confirmedAt)).toBe(false);
  await f.idle();
  expect(f.calls).toHaveLength(3); expect(f.ledger()).toBe(before);
  expect(f.repository.getMission(f.mission.id)?.status).toBe("COMPLETED");
  expect(f.repository.listAttempts(f.mission.id).filter(a => a.component === "mission-verifier-restart")).toHaveLength(1);
  expect(f.manager.resumeAuthenticationBlockedVerification(new Date().toISOString())).toBe(false);
});

for (const scenario of ["not-ready", "stale", "future", "unclosed", "cancelled", "paused", "newer-mission",
  "unknown-operation", "unsettled-dispatch", "missing-dispatch", "active-attempt", "foreign-lease", "foreign-thread-lease",
  "archived", "busy", "pending-approval"] as const) {
  test(`authentication readmission rejects ${scenario} without mutation`, async () => {
    const f = await fixture(false, scenario !== "unclosed"); let confirmedAt: string | null = f.confirmedAt;
    if (scenario === "not-ready") confirmedAt = null;
    if (scenario === "stale") confirmedAt = "2000-01-01T00:00:00.000Z";
    if (scenario === "future") confirmedAt = "2999-01-01T00:00:00.000Z";
    if (scenario === "cancelled") f.repository.transitionMission(f.mission.id, "CANCELLED", f.mission.fencingToken);
    if (scenario === "paused") f.database.sqlite.query(`INSERT INTO mission_controls
      (mission_id,pause_requested,paused,resume_phase,updated_at) VALUES(?,1,0,'VERIFYING',?)`).run(f.mission.id,f.confirmedAt);
    if (scenario === "newer-mission") {
      const c = f.manager.createConversation({ cwd: f.root, model: "chatgpt-web/high" });
      f.recovery.createTurnMission({ conversationId: c.id, title: "newer", goal: "newer", cwd: f.root });
    }
    if (scenario === "unknown-operation" || scenario === "pending-approval") f.database.sqlite.query(`INSERT INTO mission_operations
      (id,mission_id,step_id,attempt_id,operation_key,tool_name,input_json,canonical_input_hash,safety_class,status,created_at,updated_at)
      VALUES('unsafe',?,?,?,?,?,'{}','fixture','NON_IDEMPOTENT_SIDE_EFFECT',?,?,?)`).run(f.mission.id,
      f.mission.currentStepId, f.repository.listAttempts(f.mission.id)[0]!.id, 'unsafe', 'fixture',
      scenario === "pending-approval" ? "COMPLETED" : "UNKNOWN", f.confirmedAt, f.confirmedAt);
    if (scenario === "unsettled-dispatch") f.database.sqlite.query("UPDATE dispatch_attempts SET state='AMBIGUOUS'").run();
    if (scenario === "missing-dispatch") f.database.sqlite.query("DELETE FROM sequenced_work_turns").run();
    if (scenario === "active-attempt") f.database.sqlite.query("UPDATE mission_attempts SET status='ACTIVE',ended_at=NULL WHERE id=?")
      .run(f.repository.listAttempts(f.mission.id).at(-1)!.id);
    if (scenario === "foreign-lease") f.database.sqlite.query("UPDATE missions SET owner_instance_id='other',lease_expires_at=? WHERE id=?")
      .run(new Date(Date.now()+60000).toISOString(), f.mission.id);
    if (scenario === "foreign-thread-lease") f.database.sqlite.query("UPDATE mission_thread_leases SET owner_instance_id='other',lease_expires_at=?")
      .run(new Date(Date.now()+60000).toISOString());
    if (scenario === "archived") f.database.updateConversation(f.conversation.id, { archived: true });
    if (scenario === "busy") (f.manager as any).pendingSubmissionConversationId = "other";
    if (scenario === "pending-approval") f.database.sqlite.query(`INSERT INTO approval_requests
      (id,conversation_id,mission_id,step_id,attempt_id,operation_id,operation_sequence,request_identity_key,
       server_request_id_json,method,kind,phase,status,decision,response_state,app_server_thread_id,app_server_turn_id,
       app_server_item_id,request_json,request_hash,operation_input_hash,scope_json,policy_json,requested_at,expires_at,updated_at)
      VALUES('approval',?,?,?,?,'unsafe',1,'approval','1','item/commandExecution/requestApproval','COMMAND','TOOL_EXECUTION',
       'REQUESTED','PENDING','NONE','thread','turn','item','{}','fixture','fixture','{}','{}',?,?,?)`).run(
      f.conversation.id,f.mission.id,f.mission.currentStepId,f.repository.listAttempts(f.mission.id)[0]!.id,
      f.confirmedAt,new Date(Date.now()+60000).toISOString(),f.confirmedAt);
    const before = JSON.stringify(f.database.sqlite.query("SELECT * FROM missions").all());
    const beforeLedger = f.ledger(), beforeAttempts = JSON.stringify(f.repository.listAttempts(f.mission.id));
    expect(f.manager.resumeAuthenticationBlockedVerification(confirmedAt)).toBe(false);
    if (scenario === "busy") (f.manager as any).pendingSubmissionConversationId = null;
    await f.idle();
    expect(f.calls).toHaveLength(2); expect(f.ledger()).toBe(beforeLedger);
    expect(JSON.stringify(f.database.sqlite.query("SELECT * FROM missions").all())).toBe(before);
    expect(JSON.stringify(f.repository.listAttempts(f.mission.id))).toBe(beforeAttempts);
  });
}

test("a second auth failure does not replenish verifier restart budget", async () => {
  const f = await fixture(true, true, true); const before=f.ledger();
  expect(f.manager.resumeAuthenticationBlockedVerification(f.confirmedAt)).toBe(true); await f.idle();
  expect(f.calls).toHaveLength(3); expect(f.repository.getMission(f.mission.id)?.status).toBe("WAITING_USER");
  expect(f.manager.resumeAuthenticationBlockedVerification(new Date().toISOString())).toBe(false);
  expect(f.ledger()).toBe(before);
});

for (const scenario of ["settled-paused", "expired-paused", "running", "pause-requested", "active-attempt", "live-lease",
  "live-thread-lease", "unknown-operation", "unsettled-dispatch", "unsettled-recovery", "unsettled-continuation"] as const) {
  test(`older mission ${scenario} has correct authentication readmission boundary`, async () => {
    const f = await fixture(true);
    const c = f.manager.createConversation({ cwd: f.root, model: "chatgpt-web/high" });
    const old = f.recovery.createTurnMission({ conversationId: c.id, title: "older paused fixture",
      goal: "Keep this older fixture paused", cwd: f.root, threadId: "older-fixture-thread" });
    f.repository.transitionMission(old.mission.id, "VERIFYING", old.mission.fencingToken);
    f.repository.requestPause(old.mission.id, old.mission.fencingToken, "VERIFYING");
    if (scenario === "unsettled-recovery") f.repository.checkpoint({missionId:old.mission.id,eventType:"MISSION_STATE_CHANGE",
      state:{missionEvent:"COMPONENT_RESTART_STARTED",component:"browser-process"}},old.mission.fencingToken);
    if (scenario === "unsettled-continuation") f.repository.checkpoint({missionId:old.mission.id,eventType:"MODEL_CONTINUATION",
      state:{missionEvent:"AUTONOMOUS_TURN_QUEUED",actionId:"unsettled-old",continuationKind:"RECOVERY"}},old.mission.fencingToken);
    f.repository.commitPause(old.mission.id, old.mission.fencingToken);
    // Backdate the throwaway fixture only. Never writes candidate business SQLite.
    f.database.sqlite.query("UPDATE missions SET created_at='2000-01-01T00:00:00.000Z' WHERE id=?").run(old.mission.id);
    const admitted = scenario === "settled-paused" || scenario === "expired-paused";
    if (scenario === "expired-paused") {
      f.database.sqlite.query("UPDATE missions SET owner_instance_id='previous',lease_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?").run(old.mission.id);
      f.database.sqlite.query("UPDATE mission_thread_leases SET mission_id=?,owner_instance_id='previous',lease_expires_at='2000-01-01T00:00:00.000Z' WHERE thread_id='older-fixture-thread'").run(old.mission.id);
    }
    if (scenario === "running") f.database.sqlite.query("UPDATE mission_controls SET paused=0 WHERE mission_id=?").run(old.mission.id);
    if (scenario === "pause-requested") f.database.sqlite.query("UPDATE mission_controls SET paused=0,pause_requested=1 WHERE mission_id=?").run(old.mission.id);
    if (scenario === "active-attempt") f.database.sqlite.query("UPDATE mission_attempts SET status='ACTIVE',ended_at=NULL WHERE mission_id=?").run(old.mission.id);
    if (scenario === "live-lease") f.database.sqlite.query("UPDATE missions SET owner_instance_id='other',lease_expires_at=? WHERE id=?")
      .run(new Date(Date.now()+60000).toISOString(),old.mission.id);
    if (scenario === "live-thread-lease") f.database.sqlite.query("UPDATE mission_thread_leases SET mission_id=?,owner_instance_id='other',lease_expires_at=? WHERE thread_id='older-fixture-thread'")
      .run(old.mission.id,new Date(Date.now()+60000).toISOString());
    if (scenario === "unknown-operation") f.database.sqlite.query(`INSERT INTO mission_operations
      (id,mission_id,step_id,attempt_id,operation_key,tool_name,input_json,canonical_input_hash,safety_class,status,created_at,updated_at)
      VALUES('old-unsafe',?,?,?,'old-unsafe','fixture','{}','fixture','NON_IDEMPOTENT_SIDE_EFFECT','UNKNOWN',?,?)`)
      .run(old.mission.id,old.step.id,old.attempt.id,f.confirmedAt,f.confirmedAt);
    if (scenario === "unsettled-dispatch") {
      f.database.sqlite.query(`INSERT INTO work_turn_sequences(id,workflow_run_id,thread_id,acceptance_lineage_id,created_at,updated_at)
        VALUES('old-sequence',?,'older-fixture-thread','old-lineage',?,?)`).run(old.mission.id,f.confirmedAt,f.confirmedAt);
      f.database.sqlite.query(`INSERT INTO dispatch_attempts(id,thread_id,acceptance_lineage_id,work_turn_ordinal,dispatch_key,transport,payload_digest,state,transition_history_json,created_at,updated_at)
        VALUES('old-dispatch','older-fixture-thread','old-lineage',1,'old-dispatch','exec_json','fixture','AMBIGUOUS','[]',?,?)`).run(f.confirmedAt,f.confirmedAt);
    }
    const snapshot = () => JSON.stringify({ mission:f.repository.getMission(old.mission.id), control:f.repository.getMissionControl(old.mission.id),
      attempts:f.repository.listAttempts(old.mission.id), checkpoints:f.repository.listCheckpoints(old.mission.id) });
    const before=snapshot(), ledger=f.ledger();
    expect(f.manager.resumeAuthenticationBlockedVerification(f.confirmedAt)).toBe(admitted);
    await f.idle();
    expect(f.calls).toHaveLength(admitted ? 3 : 2);
    expect(f.ledger()).toBe(ledger); expect(snapshot()).toBe(before);
    expect(f.repository.getMissionControl(old.mission.id)?.paused).toBe(!["running","pause-requested"].includes(scenario));
  });
}

test("claim write failure rolls back lease and phase without dispatch", async () => {
  const f = await fixture(true), before = JSON.stringify(f.database.sqlite.query("SELECT * FROM missions").all());
  const original = f.repository.checkpoint.bind(f.repository);
  f.repository.checkpoint = (input, fence) => {
    if ((input.state as any).missionEvent === "AUTH_VERIFIER_READMISSION_CLAIMED") throw Error("fixture claim write failure");
    return original(input, fence);
  };
  expect(() => f.manager.resumeAuthenticationBlockedVerification(f.confirmedAt)).toThrow("fixture claim write failure");
  expect(JSON.stringify(f.database.sqlite.query("SELECT * FROM missions").all())).toBe(before);
  expect(f.calls).toHaveLength(2);
});

for (const mode of ["reject", "throw"] as const) test(`queue ${mode} retains one-shot claim and holds`, async () => {
  const f = await fixture(true), before = f.ledger();
  f.manager.resumeVerification = () => { if (mode === "throw") throw Error("fixture queue failure"); return false; };
  if (mode === "throw") expect(() => f.manager.resumeAuthenticationBlockedVerification(f.confirmedAt)).toThrow("fixture queue failure");
  else expect(f.manager.resumeAuthenticationBlockedVerification(f.confirmedAt)).toBe(false);
  expect(f.repository.getMission(f.mission.id)?.status).toBe("WAITING_USER");
  expect(f.manager.resumeAuthenticationBlockedVerification(new Date().toISOString())).toBe(false);
  expect(f.ledger()).toBe(before); expect(f.calls).toHaveLength(2);
});
