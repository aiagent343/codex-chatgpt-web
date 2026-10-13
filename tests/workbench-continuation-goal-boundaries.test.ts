import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager } from "../src/workbench/manager";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { DispatchAttemptStore } from "../src/workbench/runtime/dispatch-attempt";
import type { AttachmentService } from "../src/workbench/attachments";
import type { CodexRunner, CodexRunResult, RunTurnOptions } from "../src/workbench/types";

const goal = "分析本地样本中的文件类型，列出真实统计结果，不删除或移动文件。";
async function fixture(thread: string | null = null) {
  const output = process.env.ZLP_CONTINUATION_TEST_OUTPUT
    ? resolve(process.env.ZLP_CONTINUATION_TEST_OUTPUT) : tmpdir();
  mkdirSync(output, { recursive: true });
  const root = mkdtempSync(join(output, "continuation-boundary-"));
  const db = new WorkbenchDatabase(join(root, "workbench.sqlite"));
  const repo = new MissionRepository(db);
  const recovery = new PostToolRecoveryCoordinator(repo, { instanceId: "offline-boundary" });
  const calls: RunTurnOptions[] = [];
  let release!: (result: CodexRunResult) => void;
  const held = new Promise<CodexRunResult>(resolveResult => { release = resolveResult; });
  const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options) {
    if (calls.length) throw new Error("No second runner or verifier in this offline fixture");
    calls.push(options); return held;
  } };
  const manager = new ConversationManager(db, runner, new WorkbenchLogger(join(root, "log")), undefined, recovery);
  const conversation = manager.createConversation({ cwd: root });
  function link(value: string) {
    db.upsertSessionLink({ conversationId: conversation.id, codexThreadId: value,
      resumable: true, imported: false, cliVersion: runner.cliVersion });
  }
  if (thread) link(thread);
  async function seed(request = goal) {
    db.appendMessage(conversation.id, "USER", request, { role: "user" });
    const prior = recovery.createTurnMission({ conversationId: conversation.id, title: request,
      goal: request, cwd: root, ...(thread ? { threadId: thread } : {}) });
    if (thread) {
      const op = repo.prepareOperation({ missionId: prior.mission.id, stepId: prior.step.id,
        attemptId: prior.attempt.id, operationKey: "fixture-read", toolName: "fixture_reader",
        safetyClass: "READ_ONLY", operationInput: { fixture: true } }, prior.mission.fencingToken);
      repo.transitionOperation(op.id, "CANCELLED", prior.mission.fencingToken);
    }
    recovery.completeMission(prior.mission.id, false);
    repo.transitionStep(prior.step.id, "WAITING_USER", prior.mission.fencingToken);
    repo.transitionMission(prior.mission.id, "WAITING_USER", prior.mission.fencingToken);
    repo.releaseMissionLease(prior.mission.id, recovery.instanceId, prior.mission.fencingToken);
    await Bun.sleep(5);
    return prior;
  }
  const prior = await seed();
  // These injected rows describe edge states in a newly created isolated test DB.
  // They are NOT production receipts or evidence that any real tool executed.
  function operation(status: string, safety = "READ_ONLY") {
    const op = repo.listOperations(prior.mission.id)[0]!;
    if (!op) throw new Error("The fixture operation must be prepared before the writer is released");
    db.sqlite.query("UPDATE mission_operations SET status=?, safety_class=? WHERE id=?").run(status, safety, op.id);
  }
  function snapshot() {
    return JSON.stringify({ missions: repo.listMissionsForConversation(conversation.id),
      attempts: repo.listAttempts(prior.mission.id), operations: repo.listOperations(prior.mission.id),
      messages: db.listMessages(conversation.id), dispatches: db.sqlite.query("SELECT * FROM dispatch_attempts").all() });
  }
  async function blocked() {
    const before = snapshot();
    await expect(manager.submitTurn(conversation.id, "继续")).rejects.toMatchObject({ code: "continuation_target_unsettled" });
    expect(calls).toHaveLength(0);
    expect(snapshot()).toBe(before);
  }
  async function accepted(prompt = "继续", expected = goal, attachmentIds: string[] = []) {
    const old = repo.getMission(prior.mission.id);
    await manager.submitTurn(conversation.id, prompt, attachmentIds);
    const next = repo.latestMissionForConversation(conversation.id)!;
    expect(calls).toHaveLength(1);
    expect(next.goal).toBe(expected);
    expect(repo.getAcceptanceContract(next.id)!.originalUserRequest).toBe(expected);
    expect(calls[0]!.prompt).toContain(expected);
    expect(calls[0]!.threadId ?? null).toBe(thread);
    expect(repo.getMission(prior.mission.id)).toEqual(old);
    expect(db.listMessages(conversation.id).filter(message => message.eventType === "USER").at(-1)!.content).toBe(prompt);
  }
  async function close() {
    release({ exitCode: 0, executionClosed: true, threadId: thread, stderr: "", cancelled: true });
    const deadline = Date.now() + 3000;
    while (manager.activeTurnCount() && Date.now() < deadline) await Bun.sleep(5);
    expect(manager.activeTurnCount()).toBe(0);
    db.close();
  }
  return { db, repo, manager, conversation, prior, calls, link, seed, operation, blocked, accepted, close };
}

for (const status of ["COMPLETED", "CANCELLED", "RUNNING", "RECOVERING", "VERIFYING"])
  test(`bare continuation cannot revive ${status} mission`, async () => {
    const f = await fixture(); try {
      f.db.sqlite.query("UPDATE missions SET status=? WHERE id=?").run(status, f.prior.mission.id);
      await f.blocked();
    } finally { await f.close(); }
  });

for (const status of ["CREATED", "STARTED", "ACTIVE", "INTERRUPTED", "ABANDONED"])
  test(`bare continuation cannot bypass ${status} attempt`, async () => {
    const f = await fixture(); try {
      f.db.sqlite.query("UPDATE mission_attempts SET status=? WHERE id=?").run(status, f.prior.attempt.id);
      await f.blocked();
    } finally { await f.close(); }
  });

test("bare continuation cannot bypass a retained writer", async () => {
  const f = await fixture(); try {
    f.db.sqlite.query("UPDATE missions SET owner_instance_id='retained-owner' WHERE id=?").run(f.prior.mission.id);
    await f.blocked();
  } finally { await f.close(); }
});

test("bare continuation cannot bypass a pause request", async () => {
  const f = await fixture(); try {
    f.db.sqlite.query("UPDATE missions SET status='RUNNING' WHERE id=?").run(f.prior.mission.id);
    f.repo.requestPause(f.prior.mission.id, f.prior.mission.fencingToken, "RUNNING");
    f.db.sqlite.query("UPDATE missions SET status='WAITING_USER' WHERE id=?").run(f.prior.mission.id);
    await f.blocked();
  } finally { await f.close(); }
});

for (const status of ["PREPARED", "DISPATCHING", "DISPATCHED", "UNKNOWN"])
  test(`bare continuation cannot bypass ${status} operation`, async () => {
    const f = await fixture("same-thread"); try { f.operation(status); await f.blocked(); }
    finally { await f.close(); }
  });

for (const safety of ["IDEMPOTENT", "VERIFIABLE_SIDE_EFFECT", "NON_IDEMPOTENT_SIDE_EFFECT"])
  test(`bare continuation does not replay ${safety} history`, async () => {
    const f = await fixture("same-thread"); try { f.operation("FAILED", safety); await f.blocked(); }
    finally { await f.close(); }
  });

for (const status of ["COMPLETED", "FAILED", "CANCELLED"])
  test(`settled read-only ${status} history keeps the same thread and goal`, async () => {
    const f = await fixture("same-thread"); try { f.operation(status); await f.accepted(); }
    finally { await f.close(); }
  });

test("a different current thread cannot inherit the old execution", async () => {
  const f = await fixture("original-thread"); try { f.link("different-thread"); await f.blocked(); }
  finally { await f.close(); }
});

for (const state of ["PREPARED", "DISPATCHING", "ACKNOWLEDGED", "AMBIGUOUS", "TERMINAL", "SETTLED"] as const)
  test(`durable ${state} dispatch is checked by acceptance lineage even without a linked thread`, async () => {
    const f = await fixture(); try {
      const store = new DispatchAttemptStore(f.db.sqlite);
      const dispatch = store.prepare({ threadId: "pending:fixture", acceptanceLineageId:
        f.repo.getAcceptanceContract(f.prior.mission.id)!.contractId!, workTurnOrdinal: 1,
        dispatchKey: "fixture-key", transport: "exec_json",
        payloadDigest: createHash("sha256").update("fixture-not-sent").digest("hex") });
      f.db.sqlite.query("UPDATE dispatch_attempts SET state=? WHERE id=?").run(state, dispatch.id);
      if (state === "SETTLED") await f.accepted(); else await f.blocked();
      expect(store.get(dispatch.id)!.state).toBe(state);
    } finally { await f.close(); }
  });

test("only the adjacent concrete goal is inherited across old bare continuation failures", async () => {
  const f = await fixture(); try {
    const changed = "分析本地另一个样本的列名，不修改文件。";
    await f.seed(changed); await f.seed("继续");
    await f.accepted("请继续处理！", changed);
    expect(f.calls[0]!.prompt).not.toContain(goal);
  } finally { await f.close(); }
});

for (const prompt of ["不要继续", "继续交易", "继续，但是改为检查另一个目录"])
  test(`explicit new request is not rewritten: ${prompt}`, async () => {
    const f = await fixture(); try { await f.accepted(prompt, prompt); }
    finally { await f.close(); }
  });

test("new attachments are not implicitly bound to an earlier goal", async () => {
  const f = await fixture(); try {
    f.manager.installAttachmentService({ database: f.db,
      prepareForTurn: () => ({ records: [], promptContext: "isolated fixture reference" }),
    } as unknown as AttachmentService);
    await f.accepted("继续", "继续", ["fixture-reference"]);
  } finally { await f.close(); }
});

test("another conversation's goal cannot supply continuation context", async () => {
  const f = await fixture(); try {
    const other = f.manager.createConversation({ cwd: f.conversation.cwd });
    await f.manager.submitTurn(other.id, "继续");
    expect(f.calls[0]!.prompt).toBe("继续");
    expect(f.repo.latestMissionForConversation(other.id)!.goal).toBe("继续");
  } finally { await f.close(); }
});

test("a newer saved request without a mission prevents inheritance of an older target", async () => {
  const f = await fixture(); try {
    f.db.appendMessage(f.conversation.id, "USER", "改为分析另一个目录，这个请求尚未建立任务。", { role: "user" });
    await f.blocked();
  } finally { await f.close(); }
});

test("pending original approval cannot be replaced by a bare continuation", async () => {
  const f = await fixture("same-thread"); try {
    const op = f.repo.listOperations(f.prior.mission.id)[0]!;
    const at = new Date().toISOString();
    f.db.sqlite.query(`INSERT INTO approval_requests(id,conversation_id,mission_id,step_id,attempt_id,
      operation_id,operation_sequence,request_identity_key,server_request_id_json,method,kind,phase,status,
      decision,response_state,app_server_thread_id,app_server_turn_id,app_server_item_id,request_json,
      request_hash,operation_input_hash,scope_json,policy_json,requested_at,expires_at,updated_at)
      VALUES('fixture-approval',?,?,?,?,?,1,'fixture-key','1','item/commandExecution/requestApproval',
      'COMMAND','TOOL_EXECUTION','REQUESTED','PENDING','NONE','same-thread','fixture-turn','fixture-item',
      '{}',?,?,'{}','{}',?,?,?)`).run(f.conversation.id,f.prior.mission.id,f.prior.step.id,
      f.prior.attempt.id,op.id,"a".repeat(64),op.canonicalInputHash,at,at,at);
    await f.blocked();
    expect(f.db.sqlite.query("SELECT decision FROM approval_requests").get()).toEqual({ decision: "PENDING" });
  } finally { await f.close(); }
});

test("unsettled dispatch on the same thread cannot hide behind a different acceptance lineage", async () => {
  const f = await fixture("same-thread"); try {
    new DispatchAttemptStore(f.db.sqlite).prepare({ threadId: "same-thread", acceptanceLineageId: "other-lineage",
      workTurnOrdinal: 1, dispatchKey: "other-dispatch", transport: "exec_resume", payloadDigest: "a".repeat(64) });
    await f.blocked();
  } finally { await f.close(); }
});
