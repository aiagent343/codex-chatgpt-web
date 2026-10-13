import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { WorkbenchDatabase } from "../src/workbench/database";
import { MissionRepository } from "../src/workbench/mission/repository";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import { ProcessAppServerCodexRunner } from "../src/workbench/app-server-execution";
import { ConversationManager } from "../src/workbench/manager";
import { WorkbenchLogger } from "../src/workbench/logging";
import { MissionVerifier } from "../src/workbench/mission/verifier";
import { missionOperationTrustedForVerification } from "../src/workbench/mission/tool-evidence";
import type { CodexJsonEvent, CodexRunner } from "../src/workbench/types";

// Commands and input shape from the consumed 2026-10-03T14:44 ordinary UI sample.
// Crucially, neither model tool input contains workdir. No shell/model is executed.
const failedInput = { command: "Set-Content -LiteralPath 'partial.txt' -Value 'PARTIAL_COMMIT_OK' -NoNewline; Write-Output 'EXPECTED_FAILURE_AFTER_WRITE'; exit 7" };
const readInput = { command: "Get-Content -LiteralPath 'partial.txt' -Raw" };

for (const defect of ["none", "missing-cwd", "relative-cwd", "wrong-cwd", "read-wrong-cwd", "conflicting-input",
  "input-cwd-spoof", "read-missing-cwd", "missing-native-proof", "wrong-native-item", "missing-native-turn",
  "wrong-native-status"] as const) {
  test(`native cwd travels decoder/manager/durable result/verifier without inventing tool workdir: ${defect}`, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "native-cwd-evidence-")));
    const db = new WorkbenchDatabase(":memory:");
    const repository = new MissionRepository(db);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "cwd-evidence-fixture" });
    const decoder = new ProcessAppServerCodexRunner({ codexHome: root, repository, postToolRecovery: recovery });
    const decode = (decoder as unknown as { processMessage: (active: unknown, message: unknown,
      emit: (event: CodexJsonEvent) => void | Promise<void>) => Promise<unknown> }).processMessage.bind(decoder);
    let missionId = "", calls = 0;
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options, emit) {
      if (++calls !== 1) throw Error("No additional fixture turn allowed");
      const threadId = "cwd-thread", turnId = "cwd-turn";
      await emit({ type: "thread.started", transport: "app_server", thread_id: threadId });
      await emit({ type: "turn.started", transport: "app_server", thread_id: threadId, turn_id: turnId });
      missionId = options.missionId!;
      const mission = repository.getMission(missionId)!;
      recovery.markAppServerExecution(missionId, options.attemptId!, "cwd-fixture");
      const active = { threadId, turnId, readOnlyCommandRequests: new Map() };
      for (const [index, input] of [failedInput, readInput].entries()) {
        const id = `cwd-item-${index}`, failed = index === 0;
        repository.prepareOperation({ missionId, stepId: options.stepId!, attemptId: options.attemptId!,
          operationKey: id, toolName: "shell_command", safetyClass: failed ? "VERIFIABLE_SIDE_EFFECT" : "READ_ONLY",
          operationInput: defect === "conflicting-input" && failed ? { ...input, workdir: join(root, "other") }
            : defect === "input-cwd-spoof" ? { ...input, codexExecutionCwd: root } : input,
          expectedEffect: { relayCallId: id } }, mission.fencingToken);
        const cwd = defect === "missing-cwd" || defect === "input-cwd-spoof"
          || (defect === "read-missing-cwd" && !failed) ? undefined : defect === "relative-cwd" ? "."
          : defect === "wrong-cwd" || (defect === "read-wrong-cwd" && !failed) ? join(root, "other") : root;
        const item = { id, type: "commandExecution", command: input.command, ...(cwd === undefined ? {} : { cwd }) };
        await decode(active, { method: "item/started", params: { threadId, turnId,
          item: { ...item, status: "inProgress", aggregatedOutput: "", exitCode: null } } }, emit);
        const ended = { ...item, status: failed ? "failed" : "completed", exitCode: failed ? 7 : 0,
          aggregatedOutput: failed ? "EXPECTED_FAILURE_AFTER_WRITE\r\n" : "PARTIAL_COMMIT_OK\r\n" };
        await decode(active, { method: "item/completed", params: { threadId, turnId, item: ended } }, emit);
        const settled = repository.listOperations(missionId);
        await decode(active, { method: "item/completed", params: { threadId, turnId, item: ended } }, emit);
        expect(repository.listOperations(missionId)).toEqual(settled);
        await Bun.sleep(5);
      }
      await decode(active, { method: "turn/completed", params: { threadId,
        turn: { id: turnId, status: "completed", items: [], error: null } } }, emit);
      return { exitCode: 0, threadId, stderr: "", cancelled: false };
    } };
    const manager = new ConversationManager(db, runner, new WorkbenchLogger(join(root, "fixture.log")), undefined, recovery);
    try {
      writeFileSync(join(root, "partial.txt"), "PARTIAL_COMMIT_OK");
      const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
      await manager.submitTurn(conversation.id, "Report the controlled failure and separately verified retained local file truthfully.");
      const deadline = Date.now() + 3000;
      while (manager.activeTurnCount() && Date.now() < deadline) await Bun.sleep(10);
      expect(manager.activeTurnCount()).toBe(0);
      const initial = repository.listOperations(missionId);
      const tampering: Record<string, Record<string, unknown>> = {
        "missing-native-proof": { nativeCommandResultObserved: false },
        "wrong-native-item": { codexItemId: "unrelated-item" },
        "missing-native-turn": { codexTurnId: null },
        "wrong-native-status": { appServerStatus: "failed" },
      };
      const tamper = tampering[defect];
      if (tamper) db.sqlite.query("UPDATE mission_operations SET observed_effect_json=? WHERE id=?")
        .run(JSON.stringify({ ...(initial[1]!.observedEffect as object), ...tamper }), initial[1]!.id);
      const operations = repository.listOperations(missionId);
      expect(operations).toHaveLength(2);
      expect(operations[0]!.status).toBe("FAILED");
      expect(operations[0]!.dispatchStartedAt).toBeNull();
      expect(missionOperationTrustedForVerification(operations[0]!)).toBe(false);
      if (defect !== "conflicting-input" && defect !== "input-cwd-spoof") expect(operations[0]!.input).toEqual(failedInput);
      if (defect !== "input-cwd-spoof") expect(operations[1]!.input).toEqual(readInput);
      const checked = new MissionVerifier(repository).verifyDeterministic(missionId, root);
      expect(checked.requirements.find(r => r.type === "OPERATION_RESOLUTION")?.status).toBe(defect === "none" ? "PASS" : "FAIL");
      if (defect === "none") {
        expect(operations[0]!.observedEffect).toMatchObject({ codexExecutionCwd: root,
          nativeCommandResultObserved: true, codexItemId: "cwd-item-0", codexThreadId: "cwd-thread", codexTurnId: "cwd-turn" });
        expect(checked.evidence.find(e => e.kind === "FAILED_WRITE_EFFECT_VERIFIED")?.trusted).toBe(false);
      }
      expect(repository.listOperations(missionId)).toEqual(operations);
      expect(db.sqlite.query("SELECT COUNT(*) AS count FROM approval_requests").get()).toEqual({ count: 0 });
      expect(calls).toBe(1);
    } finally {
      db.close();
      const target = realpathSync(root);
      if (!target.startsWith(realpathSync(tmpdir()) + sep) || !target.includes("native-cwd-evidence-")) throw Error("Unsafe fixture cleanup");
      rmSync(target, { recursive: true });
    }
  });
}
