import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { ConversationManager } from "../src/workbench/manager";
import { ProcessAppServerCodexRunner } from "../src/workbench/app-server-execution";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { ApprovalLifecycleService } from "../src/workbench/mission/approval";
import type { CodexJsonEvent, CodexRunner, RunTurnOptions } from "../src/workbench/types";

// Deterministic notification replay, not a live Codex/model qualification.
// Exercise the existing v2 notification decoder, manager and durable completion gate
// without starting a provider, child process or a second execution authority.
for (const approvalMode of ["requested", "not-requested"] as const) {
for (const wireStatus of ["failed", "unknown", undefined, "completed"] as const) {
for (const verifierClosure of wireStatus === "completed" ? [true, false, undefined] : [true]) {
  test(`fileChange ${wireStatus ?? "missing status"} (${approvalMode}, verifier closure=${verifierClosure ?? "missing"}) preserves partial effects and cannot invent success`, async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-file-change-settlement-"));
    const database = new WorkbenchDatabase(":memory:");
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "file-change-settlement" });
    const decoder = new ProcessAppServerCodexRunner({ codexHome: root, repository, postToolRecovery: recovery });
    const decode = (decoder as unknown as {
      processMessage: (active: unknown, message: unknown,
        emit: (event: CodexJsonEvent) => void | Promise<void>) => Promise<unknown>;
    }).processMessage.bind(decoder);
    const threadId = "thread-file-change-settlement";
    const calls: RunTurnOptions[] = [];
    let operationId = "";
    let operationBeforeVerification = "";
    const changes = [{ path: join(root, "destination.txt"), kind: { type: "add" }, diff: "+partial\n" }];
    const claim = "All file changes completed successfully.";
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
      calls.push(options);
      if (calls.length > 3) throw new Error("Fixture forbids unbounded continuation");
      await emit({ type: "thread.started", transport: "app_server", thread_id: threadId });
      const active = { threadId, turnId: `turn-${calls.length}`, readOnlyCommandRequests: new Map() };
      await emit({ type: "turn.started", transport: "app_server", thread_id: threadId, turn_id: active.turnId });
      const notify = (method: string, item: unknown) => decode(active, {
        method, params: { threadId, turnId: active.turnId, item },
      }, emit);
      if (calls.length === 1) {
        const mission = repository.getMission(options.missionId!)!;
        recovery.markAppServerExecution(mission.id, options.attemptId!, "fixture-execution");
        const operation = repository.prepareOperation({ missionId: mission.id, stepId: options.stepId!,
          attemptId: options.attemptId!, operationKey: "partial-file-change", toolName: "apply_patch",
          safetyClass: "VERIFIABLE_SIDE_EFFECT", operationInput: { input: "bounded patch fixture" },
          expectedEffect: { relayCallId: "patch-item" } }, mission.fencingToken);
        operationId = operation.id;
        await notify("item/started", { id: "patch-item", type: "fileChange", status: "inProgress", changes });
        // Native on-request/workspace-write may emit fileChange without a reverse request.
        // The no-request case reproduces the 2026-10-02 ordinary-UI receipt, not an approval.
        if (approvalMode === "requested") {
        // Simulated approval uses the real lifecycle, in this memory database only.
        const approvals = new ApprovalLifecycleService(database, repository);
        const request = { id: "fixture-approval", method: "item/fileChange/requestApproval" as const,
          params: { threadId, turnId: active.turnId, itemId: "patch-item", startedAtMs: Date.now(),
            grantRoot: root, reason: "Isolated regression fixture" } };
        const approval = approvals.observeServerRequest(request, { conversationId: options.conversationId,
          missionId: mission.id, stepId: options.stepId!, attemptId: options.attemptId!, operationId });
        approvals.recordDecision({ approvalId: approval.id, conversationId: options.conversationId,
          decision: "accept", expectedVersion: approval.version });
        approvals.prepareResponseDelivery(approval.id, options.conversationId);
        approvals.markResponseSent(approval.id, options.conversationId);
        approvals.observeResolvedNotification({ requestId: request.id, threadId });
        }
        writeFileSync(join(root, "source.txt"), "original", "utf8");
        writeFileSync(join(root, "destination.txt"), "partial", "utf8");
        const terminal = { id: "patch-item", type: "fileChange", changes,
          ...(wireStatus === undefined ? {} : { status: wireStatus }) };
        await notify("item/completed", terminal);
        await notify("item/completed", terminal); // Duplicate notification is not new work.
      }
      const nonce = /<ZLP_VERIFY nonce="([^"]+)"/.exec(options.prompt)?.[1];
      if (nonce) {
        operationBeforeVerification = JSON.stringify(repository.getOperation(operationId));
        await notify("item/completed", { id: "verify", type: "agentMessage",
          text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>fixture_only</REASON_CODE><GAPS></GAPS></ZLP_VERIFY nonce="${nonce}">` });
      } else {
        await notify("item/completed", { id: "final", type: "agentMessage", text: claim });
      }
      await decode(active, { method: "turn/completed", params: { threadId,
        turn: { id: active.turnId, status: "completed", items: [], error: null } } }, emit);
      // This decoder replay has no spawned execution/readers. Model the real runner's
      // close receipt explicitly; exitCode alone must not release a verifier result.
      return { exitCode: 0, threadId, stderr: "", cancelled: false,
        executionClosed: nonce ? verifierClosure : true };
    } };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "fixture.log")),
      undefined, recovery);
    try {
      const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
      await manager.submitTurn(conversation.id, "Apply the bounded file edits and report the result.");
      const deadline = Date.now() + 2_000;
      while (manager.activeTurnCount() !== 0 && Date.now() < deadline) await Bun.sleep(10);
      expect(manager.activeTurnCount()).toBe(0);
      const mission = repository.latestMissionForConversation(conversation.id)!;
      const operation = repository.getOperation(operationId)!;
      const expectedStatus = wireStatus === "completed" ? "COMPLETED" : wireStatus === "failed" ? "FAILED" : "UNKNOWN";
      expect(operation.status).toBe(expectedStatus);
      expect(operation.output).toEqual({ status: wireStatus ?? "unknown", changes });
      expect(operation.observedEffect).toMatchObject({ codexItemId: "patch-item", changes });
      expect(repository.listOperations(mission.id)).toHaveLength(1);
      if (approvalMode === "not-requested") {
        expect(database.sqlite.query("SELECT COUNT(*) AS count FROM approval_requests").get()).toEqual({ count: 0 });
        expect(operation.dispatchStartedAt).toBeNull();
        expect(operation.observedEffect).toMatchObject({ nativeFileResultObserved: true,
          approvalRequestObserved: false, codexThreadId: threadId, codexTurnId: "turn-1" });
        expect(repository.listCheckpoints(mission.id).filter(c =>
          (c.state as { missionEvent?: string }).missionEvent === "TOOL_DISPATCH_STARTED")).toHaveLength(0);
      }
      expect(repository.listCheckpoints(mission.id).filter(c => c.eventType === "TOOL_DISPATCHED")).toHaveLength(1);
      expect(repository.listCheckpoints(mission.id).filter(c => c.eventType === "TOOL_COMPLETED"))
        .toHaveLength(wireStatus === "completed" ? 1 : 0);
      expect(readFileSync(join(root, "source.txt"), "utf8")).toBe("original");
      expect(readFileSync(join(root, "destination.txt"), "utf8")).toBe("partial");
      const messages = database.listMessages(conversation.id);
      const outputs = messages.filter(m => m.eventType === "TOOL_OUTPUT");
      console.log(JSON.stringify({ fixture: wireStatus ?? "missing", approvalMode, verifierClosure: verifierClosure ?? null,
        operationStatus: operation.status,
        missionStatus: mission.status, runnerCalls: calls.length, toolOutputs: outputs.map(m => m.metadata),
        verification: repository.latestVerificationResult(mission.id)?.status,
        statusCodes: messages.flatMap(m => typeof m.metadata.code === "string" ? [m.metadata.code] : []),
        verifierReturns: repository.listCheckpoints(mission.id).map(c => c.state as Record<string, unknown>)
          .filter(state => state.missionEvent === "MISSION_MODEL_VERIFIER_ATTEMPT_COMPLETED")
          .map(state => ({ exitCode: state.exitCode, executionClosed: state.executionClosed })),
        publishedAssistant: messages.filter(m => m.role === "assistant").map(m => m.eventType) }));
      expect(outputs).toHaveLength(1);
      expect(JSON.parse(outputs[0]!.content)).toEqual({ status: wireStatus ?? "unknown", changes });
      if (wireStatus !== "completed") {
        expect(mission.status).not.toBe("COMPLETED");
        expect(messages.filter(m => m.role === "assistant")).toHaveLength(0);
        expect(repository.latestVerificationResult(mission.id)?.status).not.toBe("PASS");
        expect(() => repository.reopenSafeOperation(operationId, mission.fencingToken)).toThrow();
        expect(calls.every(call => !/<ZLP_VERIFY nonce="/.test(call.prompt))).toBe(true);
      } else if (verifierClosure === true) {
        expect(mission.status).toBe("COMPLETED");
        expect(repository.latestVerificationResult(mission.id)?.status).toBe("PASS");
        expect(messages.filter(m => m.role === "assistant").map(m => m.content)).toEqual([claim]);
      } else {
        // Keep the old missing-close input as a negative control, not as evidence
        // that a completed fileChange may promote an unclosed verifier to success.
        expect(mission.status).toBe("WAITING_USER");
        expect(repository.latestVerificationResult(mission.id)).toBeNull();
        expect(repository.latestCandidateFinal(mission.id)?.text).toBe(claim);
        expect(messages.filter(m => m.role === "assistant")).toHaveLength(0);
        expect(messages.find(m => m.metadata.code === "mission_verifier_execution_unconfirmed")?.metadata)
          .toMatchObject({ blindReplayAllowed: false });
        expect(manager.resumeVerification(mission.id)).toBe(false);
        expect(repository.listAttempts(mission.id).filter(a => a.component === "mission-verifier-restart"))
          .toHaveLength(0);
      }
      if (wireStatus === "completed") {
        expect(calls).toHaveLength(2);
        expect(JSON.stringify(repository.getOperation(operationId))).toBe(operationBeforeVerification);
        expect(repository.listCheckpoints(mission.id).map(c => c.state as Record<string, unknown>)
          .filter(state => state.missionEvent === "MISSION_MODEL_VERIFIER_ATTEMPT_COMPLETED"))
          .toEqual([expect.objectContaining({ exitCode: 0, executionClosed: verifierClosure ?? null })]);
      }
      const expectedExit = wireStatus === "completed" ? 0 : wireStatus === "failed" ? 1 : null;
      expect(outputs[0]!.metadata).toMatchObject({ status: wireStatus ?? "unknown", exitCode: expectedExit });
      expect(database.sqlite.query("SELECT status, exit_code FROM tool_calls").get())
        .toEqual({ status: wireStatus ?? "unknown", exit_code: expectedExit });
      expect(calls.length).toBeLessThanOrEqual(2);
    } finally {
      database.close();
      const resolved = realpathSync(root);
      if (!resolved.startsWith(realpathSync(tmpdir()) + sep) || !resolved.includes("cww-file-change-settlement-")) {
        throw new Error("Unsafe fixture cleanup");
      }
      rmSync(resolved, { recursive: true });
    }
  });
}
}
}
