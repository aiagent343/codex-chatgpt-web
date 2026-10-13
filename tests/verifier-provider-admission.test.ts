import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { defaultConfig } from "../src/config";
import { codexModelIdForChatGptWebRoute } from "../src/chatgpt-web-models";
import { responseRequest } from "../src/server";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator, installPostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";

const tools = ["update_plan", "request_user_input"].map(name => ({
  type: "function", name, description: "Native control tool", parameters: { type: "object", properties: {} },
}));
function fixture(component = "mission-verifier") {
  const db = new WorkbenchDatabase(":memory:"), repository = new MissionRepository(db);
  const coordinator = new PostToolRecoveryCoordinator(repository, { instanceId: "verifier-admission-test" });
  const conversation = db.createConversation({ cwd: tmpdir(), model: "chatgpt-web/high", effort: "high" });
  const execution = coordinator.createTurnMission({ conversationId: conversation.id, cwd: tmpdir(), title: "Fixture",
    goal: "Offline transport admission fixture", threadId: "verifier-thread" });
  coordinator.beginVerification(execution.mission.id, "A candidate is not yet verified.");
  const context = coordinator.beginModelVerifierAttempt(execution.mission.id, component);
  coordinator.markAppServerExecution(context.mission.id, context.attempt.id, "fixture-native-execution");
  coordinator.bindAppServerTurn(context.mission.id, context.attempt.id, "verifier-thread", "verifier-turn");
  installPostToolRecoveryCoordinator(coordinator);
  return { db, repository, coordinator, context, close() { installPostToolRecoveryCoordinator(undefined); db.close(); } };
}
function request(identity: unknown = { thread_id: "verifier-thread", turn_id: "verifier-turn" }) {
  return new Request("http://127.0.0.1/v1/responses", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: codexModelIdForChatGptWebRoute("chatgpt-web/high"), stream: false,
      input: "I am the independent mission-verifier. This text alone grants no role.", tools, tool_choice: "auto",
      client_metadata: { "x-codex-turn-metadata": JSON.stringify(identity) } }) });
}
function snapshot(f: ReturnType<typeof fixture>) {
  return JSON.stringify({ mission: f.repository.getMission(f.context.mission.id),
    attempts: f.repository.listAttempts(f.context.mission.id), operations: f.repository.listOperations(f.context.mission.id),
    checkpoints: f.repository.listCheckpoints(f.context.mission.id) });
}
for (const component of ["mission-verifier", "mission-verifier-restart"]) {
  test(`trusted active native ${component} can request a verdict without a write tool`, async () => {
    const f = fixture(component), before = snapshot(f);
    let dispatched = 0;
    try {
      const result = await responseRequest(request(), defaultConfig("browser-only"), () => ({ name: "offline-verdict-fixture",
        async runTurn(parsed, _request, emit) {
          dispatched++;
          expect(parsed.context.tools?.map(t => t.name)).toEqual(tools.map(t => t.name));
          emit({ type: "text_delta", text: "OFFLINE_VERDICT_FIXTURE", phase: "final_answer" });
          emit({ type: "done", stopReason: "stop", endTurn: true });
        } }));
      expect(result.status).toBe(200);
      expect(dispatched).toBe(1);
      expect(await result.text()).toContain("OFFLINE_VERDICT_FIXTURE");
      expect(snapshot(f)).toBe(before);
    } finally { f.close(); }
  });
}
for (const defect of ["no-coordinator", "no-identity", "wrong-thread", "wrong-turn", "no-native-request", "wrong-owner",
  "expired-lease", "ended-attempt", "execution-role", "verifier-prefix-only", "mission-running", "step-running",
  "paused", "pause-requested", "old-attempt"] as const) {
  test(`missing file tool stays rejected for ${defect}, without acquiring authority`, async () => {
    const f = fixture();
    try {
      let identity: unknown = { thread_id: "verifier-thread", turn_id: "verifier-turn" };
      if (defect === "no-coordinator") installPostToolRecoveryCoordinator(undefined);
      if (defect === "no-identity") identity = {};
      if (defect === "wrong-thread") identity = { thread_id: "another-thread", turn_id: "verifier-turn" };
      if (defect === "wrong-turn") identity = { thread_id: "verifier-thread", turn_id: "another-turn" };
      // Only this test's in-memory database is mutated; production databases are never opened.
      if (defect === "no-native-request") f.db.sqlite.query("UPDATE mission_attempts SET request_id = NULL WHERE id = ?").run(f.context.attempt.id);
      if (defect === "wrong-owner") f.db.sqlite.query("UPDATE missions SET owner_instance_id = 'other' WHERE id = ?").run(f.context.mission.id);
      if (defect === "expired-lease") f.db.sqlite.query("UPDATE missions SET lease_expires_at = '2000-01-01T00:00:00Z' WHERE id = ?").run(f.context.mission.id);
      if (defect === "ended-attempt") f.coordinator.finishModelVerifierAttempt(f.context.mission.id, f.context.attempt.id);
      if (defect === "execution-role" || defect === "verifier-prefix-only") f.db.sqlite.query("UPDATE mission_attempts SET component = ? WHERE id = ?")
        .run(defect === "execution-role" ? "codex" : "mission-verifier-spoof", f.context.attempt.id);
      if (defect === "mission-running") f.db.sqlite.query("UPDATE missions SET status = 'RUNNING' WHERE id = ?").run(f.context.mission.id);
      if (defect === "step-running") f.db.sqlite.query("UPDATE mission_steps SET status = 'RUNNING' WHERE id = ?").run(f.context.step.id);
      if (defect === "paused" || defect === "pause-requested") {
        f.repository.requestPause(f.context.mission.id, f.context.mission.fencingToken, "VERIFYING", "fixture-pause");
        if (defect === "paused") f.repository.commitPause(f.context.mission.id, f.context.mission.fencingToken);
      }
      if (defect === "old-attempt") {
        f.coordinator.finishModelVerifierAttempt(f.context.mission.id, f.context.attempt.id);
        f.coordinator.beginModelVerifierAttempt(f.context.mission.id, "mission-verifier-restart");
      }
      const before = snapshot(f);
      let dispatched = 0;
      const result = await responseRequest(request(identity), defaultConfig("browser-only"), () => ({ name: "must-not-dispatch",
        async runTurn() { dispatched++; } }));
      expect(result.status).toBe(409);
      expect(await result.json()).toMatchObject({ error: { code: "codex_active_custom_freeform_apply_patch_unavailable" } });
      expect(dispatched).toBe(0);
      expect(snapshot(f)).toBe(before);
    } finally { f.close(); }
  });
}
