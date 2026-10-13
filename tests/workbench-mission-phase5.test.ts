import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { resolveWindowsKnownFolderAsync } from "../src/workbench/known-folders";
import { ConversationManager, WorkbenchError } from "../src/workbench/manager";
import { acceptanceContractFromJson, createAcceptanceContract, mergeModelAcceptanceContract,
  modelAcceptanceContractPrompt, parseModelVerifierDecision, verifierNonce,
  type MissionAcceptanceContract } from "../src/workbench/mission/acceptance";
import { MissionCompletionCoordinator } from "../src/workbench/mission/completion";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import type { BrokerToolRequest } from "../src/adapters/chatgpt-web/turn-broker";
import { MissionRepository } from "../src/workbench/mission/repository";
import { MISSION_VERIFIER_CLOSURE_TYPES, MissionVerifier } from "../src/workbench/mission/verifier";
import { DETERMINISTIC_REQUIREMENT_TYPES } from "../src/workbench/mission/acceptance";
import { formatVerificationGap } from "../src/workbench/manager";
import type { CodexJsonEvent, CodexRunner, RunTurnOptions } from "../src/workbench/types";
import type { CodexParsedRequest } from "../src/types";
import { windowsNativeBaselineCommand } from "../src/adapters/chatgpt-web/windows-native-baseline";
import { ArtifactService } from "../src/workbench/artifacts";
import { missionOperationTrustedForVerification, operationOutputText } from "../src/workbench/mission/tool-evidence";

const roots: string[] = [];
const databases: WorkbenchDatabase[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) try { database.close(); } catch {}
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function fixture(goal: string, acceptance?: MissionAcceptanceContract) {
  const root = mkdtempSync(join(tmpdir(), "zlp-phase5-")); roots.push(root);
  const database = new WorkbenchDatabase(join(root, "workbench.sqlite")); databases.push(database);
  const conversation = database.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" });
  const repository = new MissionRepository(database);
  const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "phase5-owner", leaseMs: 60_000 });
  const context = recovery.createTurnMission({ conversationId: conversation.id, title: "phase5", goal, cwd: root,
    threadId: "thread-phase5" });
  if (acceptance) repository.setAcceptanceContract(context.mission.id, { ...acceptance, missionId: context.mission.id },
    repository.getMission(context.mission.id)!.fencingToken);
  return { root, database, conversation, repository, recovery, context,
    completion: new MissionCompletionCoordinator(recovery), verifier: new MissionVerifier(repository) };
}

function deterministicContract(missionId: string, goal: string, requirements: MissionAcceptanceContract["requirements"]): MissionAcceptanceContract {
  return { schemaVersion: 1, contractVersion: 1, missionId, originalUserRequest: goal,
    normalizedGoal: goal, requirements, createdAt: new Date().toISOString() };
}

function requirement(id: string, type: string, expected?: Record<string, unknown>) {
  return { requirementId: id, description: id, type, expected, required: true as const,
    verificationMode: "DETERMINISTIC" as const, evidenceRefs: [], status: "PENDING" as const };
}

function repairRequest(command: string, callId: string = randomUUID()): BrokerToolRequest {
  return { callId, wireName: "shell_command", freeform: false, arguments: { command } };
}

function parsedForThread(threadId = "thread-phase5"): CodexParsedRequest {
  return { modelId: "gpt-5.6-sol", stream: true, options: { reasoning: "high" },
    context: { messages: [], tools: [{ type: "function", name: "shell_command", description: "shell",
      parameters: { type: "object" } }] },
    _rawBody: { model: "gpt-5.6-sol", client_metadata: { "x-codex-turn-metadata": JSON.stringify({
      thread_id: threadId, turn_id: "turn-phase5-repair" }) }, input: [] } } as unknown as CodexParsedRequest;
}

function completedOperation(item: ReturnType<typeof fixture>, command: string, exitCode = 0, output?: string) {
  return completedNamedOperation(item, "shell_command", { command },
    { exitCode, output: output ?? (exitCode === 0 ? "read" : "failed") });
}

function completedNamedOperation(item: ReturnType<typeof fixture>, toolName: string,
  operationInput: Record<string, unknown>, output: unknown = { success: true, output: "Success" }) {
  const mission = item.repository.getMission(item.context.mission.id)!;
  const step = item.repository.listSteps(mission.id).find(value => value.id === mission.currentStepId)!;
  const attempt = item.repository.listAttempts(mission.id).find(value => value.id === step.currentAttemptId)
    ?? item.repository.listAttempts(mission.id).at(-1)!;
  let operation = item.repository.prepareOperation({ missionId: mission.id, stepId: step.id, attemptId: attempt.id,
    operationKey: randomUUID(), toolName, safetyClass: toolName === "apply_patch" || toolName === "file_change"
      ? "VERIFIABLE_SIDE_EFFECT" : "READ_ONLY", operationInput }, mission.fencingToken);
  operation = item.repository.transitionOperation(operation.id, "DISPATCHING", mission.fencingToken);
  operation = item.repository.transitionOperation(operation.id, "DISPATCHED", mission.fencingToken);
  return item.repository.transitionOperation(operation.id, "COMPLETED", mission.fencingToken, { output });
}

describe("Mission Runtime Phase 5 evidence completion gate", () => {
  test("Acceptance Contract persists with stable requirement ids across restart", () => {
    const item = fixture("分析项目并列出模块");
    const before = item.repository.getAcceptanceContract(item.context.mission.id)!;
    const reopened = new MissionRepository(item.database).getAcceptanceContract(item.context.mission.id)!;
    expect(reopened).toEqual(before);
    expect(new Set(before.requirements.map(value => value.requirementId)).size).toBe(before.requirements.length);
  });

  test("candidate final with missing required file is FAIL_RECOVERABLE and cannot complete", () => {
    const item = fixture("create result.txt with content VERIFY_ME_20260812");
    const outcome = item.completion.begin(item.context.mission.id, "任务已经完成。", item.root);
    expect(outcome.action).toBe("REPAIR");
    expect(item.repository.getMission(item.context.mission.id)?.status).toBe("RUNNING");
    expect(item.repository.listVerificationResults(item.context.mission.id)[0]?.status).toBe("FAIL_RECOVERABLE");
    expect(existsSync(join(item.root, "result.txt"))).toBe(false);
  });

  test("exact file evidence still requires an independent verifier PASS before completion", () => {
    const item = fixture("write result.txt content VERIFY_ME_20260812");
    const contract = item.repository.getAcceptanceContract(item.context.mission.id)!;
    const path = join(item.root, "result.txt");
    contract.requirements = [requirement("REQ_FILE", "FILE_EXACT", { path, content: "VERIFY_ME_20260812" })];
    item.repository.setAcceptanceContract(item.context.mission.id, contract, item.repository.getMission(item.context.mission.id)!.fencingToken);
    writeFileSync(path, "VERIFY_ME_20260812");
    const pending = item.completion.begin(item.context.mission.id, "verified", item.root);
    expect(pending.action).toBe("MODEL_VERIFY");
    if (pending.action !== "MODEL_VERIFY") throw new Error("independent verifier was not routed");
    expect(pending.prompt).toContain("REQ_FILE");
    expect(item.repository.getMission(item.context.mission.id)?.status).toBe("VERIFYING");
    const outcome = item.completion.finishModel(item.context.mission.id, pending,
      { status: "PASS", reasonCode: "independent_evidence_pass", gaps: [] });
    expect(outcome.action).toBe("COMPLETE");
    expect(item.repository.getMission(item.context.mission.id)?.status).toBe("COMPLETED");
    expect(item.repository.latestVerificationResult(item.context.mission.id)?.status).toBe("PASS");
  });

  test("deterministic PASS cannot complete when the independent verifier rejects the candidate", () => {
    const item = fixture("write result.txt content VERIFY_ME_20260812");
    const mission = item.repository.getMission(item.context.mission.id)!;
    const contract = item.repository.getAcceptanceContract(mission.id)!;
    const path = join(item.root, "result.txt");
    contract.requirements = [requirement("REQ_FILE", "FILE_EXACT", { path, content: "VERIFY_ME_20260812" })];
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
    writeFileSync(path, "VERIFY_ME_20260812");
    const pending = item.completion.begin(mission.id, "verified", item.root);
    expect(pending.action).toBe("MODEL_VERIFY");
    if (pending.action !== "MODEL_VERIFY") throw new Error("independent verifier was not routed");

    const rejected = item.completion.finishModel(mission.id, pending,
      { status: "FAIL_RECOVERABLE", reasonCode: "independent_evidence_rejected",
        gaps: ["candidate final does not explain the durable evidence"] });

    expect(rejected.action).toBe("REPAIR");
    expect(item.repository.getMission(mission.id)?.status).not.toBe("COMPLETED");
    expect(item.repository.latestVerificationResult(mission.id)?.status).toBe("FAIL_RECOVERABLE");
  });

  test("repository rejects VERIFYING to COMPLETED without a matching PASS", () => {
    const item = fixture("simple semantic task");
    item.recovery.beginVerification(item.context.mission.id, "claim");
    const mission = item.repository.getMission(item.context.mission.id)!;
    expect(() => item.repository.transitionMission(mission.id, "COMPLETED", mission.fencingToken)).toThrow("verifier PASS");
  });

  test("completed nonzero tool output is durably resolved and remains semantic Agent evidence", () => {
    const item = fixture("run a command");
    const mission = item.repository.getMission(item.context.mission.id)!;
    const contract = item.repository.getAcceptanceContract(mission.id)!;
    contract.requirements = [requirement("REQ_OP", "OPERATION_RESOLUTION")];
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
    const failed = item.repository.prepareOperation({ missionId: mission.id, stepId: item.context.step.id,
      attemptId: item.context.attempt.id, operationKey: "failed", toolName: "shell_command", safetyClass: "READ_ONLY",
      operationInput: { command: "Get-Dat" } }, mission.fencingToken);
    item.repository.transitionOperation(failed.id, "DISPATCHING", mission.fencingToken);
    item.repository.transitionOperation(failed.id, "DISPATCHED", mission.fencingToken);
    item.repository.transitionOperation(failed.id, "COMPLETED", mission.fencingToken, {
      output: { type: "function_call_output", output: "Exit code: 1\nOutput:\nCommandNotFoundException" },
    });
    const failedResult = item.verifier.verifyDeterministic(mission.id, item.root);
    expect(failedResult.status).toBe("PASS");
    expect(failedResult.requirements[0]?.evidenceRefs).toContain(`operation:${failed.id}`);
    const corrected = item.repository.prepareOperation({ missionId: mission.id, stepId: item.context.step.id,
      attemptId: item.context.attempt.id, operationKey: "corrected", toolName: "shell_command", safetyClass: "READ_ONLY",
      operationInput: { command: "Get-Date" } }, mission.fencingToken);
    item.repository.transitionOperation(corrected.id, "DISPATCHING", mission.fencingToken);
    item.repository.transitionOperation(corrected.id, "DISPATCHED", mission.fencingToken);
    item.repository.transitionOperation(corrected.id, "COMPLETED", mission.fencingToken, { output: { exitCode: 0, output: "date" } });
    expect(item.verifier.verifyDeterministic(mission.id, item.root).status).toBe("PASS");
  });

  test("PowerShell ErrorRecord output fails closed even when the durable exit code is zero", () => {
    const item = fixture("Use shell_command exactly once to read architecture.json and report non-empty output.");
    const failed = completedOperation(item, "Get-Content -LiteralPath '.\\architecture.json'", 0, [
      "InvalidOperation:",
      "Line |",
      "  1 | ForEach-Object { $($.Name) }",
      "    | The property 'Name' cannot be found on this object.",
      "CategoryInfo : InvalidOperation: (:) [], RuntimeException",
      "FullyQualifiedErrorId : PropertyNotFoundStrict",
    ].join("\n"));
    const rejected = item.verifier.verifyDeterministic(item.context.mission.id, item.root, "Read completed successfully.");
    expect(rejected.status).toBe("FAIL_RECOVERABLE");
    expect(rejected.evidence.find(value => value.sourceId === failed.id)).toMatchObject({
      trusted: false,
      failureSignal: expect.any(String),
    });
    expect(rejected.requirements.some(value => value.type === "REQUIRED_TOOL_OPERATION_SUCCESS"
      && value.status === "FAIL")).toBe(true);
  });

  test("an untrusted repair operation does not reset model-assisted no-progress detection", () => {
    const item = fixture("Explain the architecture evidence completely.");
    const firstPending = item.completion.begin(item.context.mission.id, "candidate", item.root);
    expect(firstPending.action).toBe("MODEL_VERIFY");
    if (firstPending.action !== "MODEL_VERIFY") throw new Error("independent verifier was not routed");
    const firstRepair = item.completion.finishModel(item.context.mission.id, firstPending,
      { status: "FAIL_RECOVERABLE", reasonCode: "independent_evidence_rejected",
        gaps: ["path existence was not proven"] });
    expect(firstRepair.action).toBe("REPAIR");
    completedOperation(item, "Get-Item -LiteralPath '.\\missing.json'", 0,
      "Get-Item : Cannot find path '.\\missing.json' because it does not exist.\nFullyQualifiedErrorId : PathNotFound");
    const secondPending = item.completion.begin(item.context.mission.id, "candidate", item.root);
    expect(secondPending.action).toBe("MODEL_VERIFY");
    if (secondPending.action !== "MODEL_VERIFY") throw new Error("independent verifier was not routed");
    const terminal = item.completion.finishModel(item.context.mission.id, secondPending,
      { status: "FAIL_RECOVERABLE", reasonCode: "independent_evidence_rejected",
        gaps: ["path existence was not proven"] });
    expect(terminal.action).toBe("TERMINAL");
    if (terminal.action === "TERMINAL") expect(terminal.result.reasonCode).toBe("verification_no_progress");
  });

  for (const exitCode of [0, 1]) {
    test(`durable-error-result evidence is available without becoming successful: exit ${exitCode}`, () => {
      const item = fixture("Report the observed error from a read-only attempt; do not claim a successful read.");
      // Use an actual ErrorRecord-shaped diagnostic, not custom key/value report text.
      // Arbitrary inspected data mentioning an exception is not a current tool failure.
      const output = "Get-Content : Cannot find path 'missing.txt' because it does not exist.\n"
        + "CategoryInfo : ObjectNotFound: (missing.txt:String) [Get-Content], ItemNotFoundException\n"
        + "FullyQualifiedErrorId : PathNotFound,Microsoft.PowerShell.Commands.GetContentCommand";
      const failed = completedOperation(item, "Get-Content -LiteralPath missing.txt", exitCode, output);
      const pending = item.completion.begin(item.context.mission.id, "The requested read failed; no file was created.", item.root);
      expect(pending.action).toBe("MODEL_VERIFY");
      if (pending.action !== "MODEL_VERIFY") throw new Error("semantic verifier was not reached");
      expect(pending.deterministic.evidence.find(value => value.sourceId === failed.id)).toMatchObject({
        trusted: false, resultAvailable: true, failureSignal: expect.any(String),
      });
      expect(pending.prompt).toContain("trusted describes successful-operation evidence, not whether an error result exists");
      expect(pending.prompt).toContain("only when the original request calls for that outcome");
      expect(missionOperationTrustedForVerification(item.repository.getOperation(failed.id)!)).toBe(false);
      expect(item.repository.getOperation(failed.id)).toEqual(failed);
      expect(item.repository.getMission(item.context.mission.id)?.status).not.toBe("COMPLETED");
    });
  }

  for (const exitCode of [0, 1]) {
    test(`custom error-report text remains data; explicit exit status and semantic review still govern: ${exitCode}`, () => {
      const item = fixture("Explain the reported diagnostic data; do not assume the file was read successfully.");
      const output = "ExpectedReadFailure=True\nErrorType=System.Management.Automation.ItemNotFoundException\nExistsAfterRead=False";
      const operation = completedOperation(item, "Get-Content -LiteralPath diagnostic-report.txt", exitCode, output);
      const pending = item.completion.begin(item.context.mission.id, "The report describes a read failure.", item.root);
      expect(pending.action).toBe("MODEL_VERIFY");
      if (pending.action !== "MODEL_VERIFY") throw new Error("semantic verifier was not reached");
      const evidence = pending.deterministic.evidence.find(value => value.sourceId === operation.id)!;
      expect(evidence).toMatchObject({ trusted: exitCode === 0, resultAvailable: true });
      expect(evidence.failureSignal).toBeUndefined();
      expect(operationOutputText(operation.output)).toBe(output);
      expect(item.repository.getOperation(operation.id)).toEqual(operation);
      expect(item.repository.getMission(item.context.mission.id)?.status).not.toBe("COMPLETED");
    });
  }

  for (const defect of ["PREPARED", "DISPATCHED", "UNKNOWN", "CANCELLED", "missing-hash", "wrong-hash", "missing-output"] as const) {
    test(`durable-error-result evidence stays unavailable: ${defect}`, () => {
      const item = fixture("Explain the actual command outcome.");
      const operation = completedOperation(item, "Get-Content missing.txt", 1, "ItemNotFoundException");
      // Corrupt only this isolated fixture to exercise fail-closed evidence projection.
      if (defect === "missing-hash") item.database.sqlite.query("UPDATE mission_operations SET output_hash=NULL WHERE id=?").run(operation.id);
      else if (defect === "wrong-hash") item.database.sqlite.query("UPDATE mission_operations SET output_hash='wrong' WHERE id=?").run(operation.id);
      else if (defect === "missing-output") item.database.sqlite.query("UPDATE mission_operations SET output_json='null' WHERE id=?").run(operation.id);
      else item.database.sqlite.query("UPDATE mission_operations SET status=? WHERE id=?").run(defect, operation.id);
      const result = item.verifier.verifyDeterministic(item.context.mission.id, item.root);
      expect(result.evidence.find(value => value.sourceId === operation.id)).toMatchObject({ resultAvailable: false });
      expect(item.repository.getMission(item.context.mission.id)?.status).not.toBe("COMPLETED");
    });
  }

  test("durable-error-result FAILED read-only outcome resolves without changing its recovery state", () => {
    const item = fixture("Explain the observed failure.");
    const mission = item.context.mission;
    const operation = item.repository.prepareOperation({ missionId: mission.id, stepId: item.context.step.id,
      attemptId: item.context.attempt.id, operationKey: "failed-result", toolName: "shell_command",
      safetyClass: "READ_ONLY", operationInput: { command: "Get-Content missing.txt" } }, mission.fencingToken);
    item.repository.transitionOperation(operation.id, "DISPATCHING", mission.fencingToken);
    item.repository.transitionOperation(operation.id, "DISPATCHED", mission.fencingToken);
    const failed = item.repository.transitionOperation(operation.id, "FAILED", mission.fencingToken,
      { output: { exitCode: 1, status: "failed", output: "ItemNotFoundException" } });
    const result = item.verifier.verifyDeterministic(mission.id, item.root);
    expect(result.evidence.find(value => value.sourceId === failed.id)).toMatchObject({
      resultAvailable: true, trusted: false,
    });
    expect(result.requirements).toContainEqual(expect.objectContaining({ type: "OPERATION_RESOLUTION", status: "PASS" }));
    expect(item.repository.getOperation(failed.id)).toEqual(failed);
  });

  test("completed tool failure reaches semantic verification instead of operation gap repair", () => {
    const item = fixture("diagnose and fix the project");
    const mission = item.repository.getMission(item.context.mission.id)!;
    const contract = item.repository.getAcceptanceContract(mission.id)!;
    contract.requirements = [
      requirement("REQ_OP", "OPERATION_RESOLUTION"),
      { ...requirement("REQ_SEMANTIC", "SEMANTIC_COMPLETENESS"), verificationMode: "MODEL_ASSISTED" },
    ];
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
    const failed = item.repository.prepareOperation({ missionId: mission.id, stepId: item.context.step.id,
      attemptId: item.context.attempt.id, operationKey: "failed-semantic-input", toolName: "shell_command",
      safetyClass: "READ_ONLY", operationInput: { command: "Get-Dat" } }, mission.fencingToken);
    item.repository.transitionOperation(failed.id, "DISPATCHING", mission.fencingToken);
    item.repository.transitionOperation(failed.id, "DISPATCHED", mission.fencingToken);
    item.repository.transitionOperation(failed.id, "COMPLETED", mission.fencingToken, {
      output: { type: "function_call_output", output: "Exit code: 1\nOutput:\nCommandNotFoundException" },
    });
    const outcome = item.completion.begin(mission.id, "I cannot complete the requested fix.", item.root);
    expect(outcome.action).toBe("MODEL_VERIFY");
    if (outcome.action === "MODEL_VERIFY") {
      expect(outcome.deterministic.gaps).toEqual([]);
      expect(outcome.prompt).toContain('input={\\"command\\":\\"Get-Dat\\"}');
      expect(outcome.prompt).toContain("CommandNotFoundException");
    }
  });

  test("explicit required shell read cannot be completed from an exact final after timeout and empty output", () => {
    const command = "Start-Sleep -Seconds 18; Get-Content -LiteralPath '.\\oracle.txt'";
    const marker = "ZLP_INSTALL_9B76E890=73142";
    const item = fixture(`Use exactly one shell_command tool call to run: ${command}. After the tool succeeds, return exactly: ${marker}`);
    const mission = item.repository.getMission(item.context.mission.id)!;
    const contract = item.repository.getAcceptanceContract(mission.id)!;
    contract.requirements = [
      requirement("REQ_OP", "OPERATION_RESOLUTION"),
      { ...requirement("REQ_SEMANTIC", "SEMANTIC_COMPLETENESS"), verificationMode: "MODEL_ASSISTED" },
    ];
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
    completedOperation(item, command, 124, "");

    const rejected = item.completion.begin(mission.id, marker, item.root);

    expect(rejected.action).toBe("REPAIR");
    if (rejected.action === "REPAIR") {
      expect(rejected.result.requirements).toContainEqual(expect.objectContaining({
        type: "REQUIRED_TOOL_OPERATION_SUCCESS", status: "FAIL",
      }));
      expect(rejected.result.gaps).toContainEqual(expect.objectContaining({
        requirementType: "REQUIRED_TOOL_OPERATION_SUCCESS",
        actual: expect.stringContaining("exitCode=124"),
      }));
    }
    expect(item.repository.listCheckpoints(mission.id)).toContainEqual(expect.objectContaining({
      state: expect.objectContaining({ missionEvent: "MISSION_FALSE_SUCCESS_PREVENTED",
        mismatchType: "FAILED_REQUIRED_TOOL_OPERATION", published: false }),
    }));

    completedOperation(item, command, 0, marker);
    const corrected = item.verifier.verifyDeterministic(mission.id, item.root, marker);
    expect(corrected.requirements.some(value => value.type === "REQUIRED_TOOL_OPERATION_SUCCESS")).toBe(false);
    expect(corrected.status).toBe("FAIL_RECOVERABLE");
    expect(corrected.reasonCode).toBe("model_assisted_pending");
  });

  test("a live Windows memory query requires the canonical native adapter operation and trusted JSON", () => {
    if (process.platform !== "win32") return;
    const item = fixture("你帮我查一下现在的内存使用情况。");
    const mission = item.repository.getMission(item.context.mission.id)!;
    const withoutTool = item.verifier.verifyDeterministic(mission.id, item.root, "当前内存使用率是 50%。");
    expect(withoutTool.requirements).toContainEqual(expect.objectContaining({
      type: "REQUIRED_TOOL_OPERATION_SUCCESS", status: "FAIL",
    }));

    completedOperation(item, "free -h", 0, "pretend memory output");
    const wrongPlatform = item.verifier.verifyDeterministic(mission.id, item.root, "当前内存使用率是 50%。");
    expect(wrongPlatform.requirements).toContainEqual(expect.objectContaining({
      type: "REQUIRED_TOOL_OPERATION_SUCCESS", status: "FAIL",
    }));

    const command = windowsNativeBaselineCommand("memory");
    completedOperation(item, command, 0, JSON.stringify({
      kind: "memory", totalBytes: 1000, usedBytes: 600, availableBytes: 400, usagePercent: 60,
    }));
    const native = item.verifier.verifyDeterministic(mission.id, item.root, "当前内存使用率是 60%。");
    expect(native.requirements.some(value => value.type === "REQUIRED_TOOL_OPERATION_SUCCESS")).toBe(false);
  });

  test("a negated shell tool mention does not invent a required-tool success gate", () => {
    const item = fixture("Do not use shell_command; answer from the supplied context only.");
    const mission = item.repository.getMission(item.context.mission.id)!;
    const outcome = item.completion.begin(mission.id, "The supplied context is sufficient.", item.root);
    expect(outcome.action).toBe("MODEL_VERIFY");
    if (outcome.action === "MODEL_VERIFY") {
      expect(outcome.deterministic.requirements.some(value => value.type === "REQUIRED_TOOL_OPERATION_SUCCESS")).toBe(false);
    }
  });

  test.each([
    ["file_change/apply_patch", "apply_patch"],
    ["file_change 或 apply_patch", "file_change"],
    ["apply_patch or file_change", "apply_patch"],
  ] as const)("explicit file-change alternatives %s accept the canonical durable tool family", (alternatives, actualTool) => {
    const item = fixture(`必须使用 ${alternatives} 文件变更操作恰好一次，并在成功后返回完成。`);
    completedNamedOperation(item, actualTool, { patch: "*** Begin Patch\n*** End Patch" },
      { success: true, output: "Success" });

    const result = item.verifier.verifyDeterministic(item.context.mission.id, item.root, "完成。");

    expect(result.requirements.some(value => value.type === "REQUIRED_TOOL_OPERATION_SUCCESS")).toBe(false);
  });

  test("R0C file_change/apply_patch contract accepts its one trusted durable apply_patch operation", () => {
    const item = fixture([
      "创建 R0C_USABLE_RELEASE_ACCEPTANCE.md。",
      "必须使用 file_change/apply_patch 文件变更操作恰好一次，操作成功后返回最终答复。",
      "禁止 shell，不要使用 exec_command。",
    ].join("\n"));
    const path = join(item.root, "R0C_USABLE_RELEASE_ACCEPTANCE.md");
    writeFileSync(path, "# R0C usable release acceptance\n");
    completedNamedOperation(item, "apply_patch", { patch: "*** Begin Patch\n*** End Patch" },
      { success: true, output: "Success" });

    const result = item.verifier.verifyDeterministic(item.context.mission.id, item.root, "文件已生成。");

    expect(result.requirements.some(value => value.type === "REQUIRED_TOOL_OPERATION_SUCCESS")).toBe(false);
    expect(result.requirements).toContainEqual(expect.objectContaining({ type: "FILE_EXISTS", status: "PASS" }));
    expect(result.requirements).toContainEqual(expect.objectContaining({ type: "OPERATION_RESOLUTION", status: "PASS" }));
  });

  test("real-CWD contract trusts native structured apply_patch evidence without treating document prose as tool output intent", () => {
    const markdown = [
      "# 智罗盘AI 真实 CWD 验收",
      "",
      "## 交付",
      "唯一文件位于当前 Workbench 工作目录。",
      "",
      "## 架构",
      "桌面只读来源不是工作目录。",
      "",
      "## 可靠性",
      "Codex Harness 使用一次原生 apply_patch 完成文件变更；Browser ChatGPT 仅提供模型输出。",
      "",
      "## 验收",
      "文件、Artifact Ledger 与下载字节保持一致。",
      "",
    ].join("\n");
    const goal = [
      "桌面只读来源目录不是工作目录；不要读取、列举、修改该目录。",
      "生成 Markdown 产物并提供下载，必须恰好一次使用 file_change/apply_patch 在当前工作目录创建 P4_REAL_CWD_ACCEPTANCE.md。",
      "文件内容必须逐字等于下面文档。",
      "",
      markdown.trimEnd(),
    ].join("\n");
    const item = fixture(goal);
    const target = join(item.root, "P4_REAL_CWD_ACCEPTANCE.md");
    const bytes = Buffer.from(markdown, "utf8");
    writeFileSync(target, bytes);
    const operation = completedNamedOperation(item, "apply_patch", { patch: "*** Begin Patch\n*** End Patch" }, {
      status: "completed", changes: [{ path: target, kind: { type: "add" } }],
    });
    const artifactId = randomUUID();
    item.database.createArtifact({ id: artifactId, conversationId: item.conversation.id, turnId: "real-cwd-turn",
      type: "markdown", filename: "P4_REAL_CWD_ACCEPTANCE.md", absolutePath: target,
      mimeType: "text/markdown; charset=utf-8" });
    item.database.updateArtifact(artifactId, { status: "ready", sizeBytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"), verificationStatus: "passed" });

    expect(operationOutputText(operation.output)).toContain("changes");
    expect(missionOperationTrustedForVerification(operation)).toBe(true);
    expect(item.repository.getAcceptanceContract(item.context.mission.id)?.requirements
      .some(requirement => requirement.type === "READBACK_CONFIRMED")).toBe(false);
    const result = item.verifier.verifyDeterministic(item.context.mission.id, item.root, markdown.trimEnd());
    expect(result.requirements.some(requirement => requirement.type === "REQUIRED_TOOL_OPERATION_SUCCESS"
      && requirement.status === "FAIL")).toBe(false);
    expect(result.requirements).toContainEqual(expect.objectContaining({ type: "FILE_EXISTS", status: "PASS" }));
    expect(result.requirements).toContainEqual(expect.objectContaining({ type: "ARTIFACT_READY", status: "PASS" }));
    expect(result.status).toBe("PASS");
  });

  test("native structured file-change evidence fails closed for empty, failed, or malformed results", () => {
    const item = fixture("必须恰好一次使用 apply_patch 创建 result.md。");
    const completed = completedNamedOperation(item, "apply_patch", { patch: "bounded" },
      { status: "completed", changes: [{ path: join(item.root, "result.md"), kind: { type: "add" } }] });
    expect(missionOperationTrustedForVerification(completed)).toBe(true);
    expect(operationOutputText(completed.output)).toContain("result.md");
    expect(missionOperationTrustedForVerification({ ...completed, output: { status: "completed", changes: [] } })).toBe(false);
    expect(missionOperationTrustedForVerification({ ...completed, output: { status: "failed", changes: [{ path: "result.md" }] } })).toBe(false);
    expect(missionOperationTrustedForVerification({ ...completed, output: { status: "completed", changes: "result.md" } })).toBe(false);
  });

  test("exact R0C r2 acceptance document does not invent a verification-command requirement", () => {
    const markdown = [
      "# 智罗盘AI R0C 可用版验收",
      "",
      "## 目标与范围",
      "验证正式可用基线能够完成单次受控文件变更、会话恢复和 Markdown 产物交付。",
      "",
      "## 组件与模块",
      "Codex Harness 是唯一语义 Agent；Browser ChatGPT 仅作为模型 Provider；SQLite 与 managed storage 保持权威。",
      "",
      "## 数据流与接口",
      "用户请求经 Workbench 进入唯一 Mission，唯一 apply_patch/file_change Operation 写入文件，final 进入 Artifact Ledger。",
      "",
      "## 安全与权限",
      "仅允许隔离目录内一次文件变更；禁止 shell、网络、第二次变更、普通浏览器和真实业务副作用。",
      "",
      "## 可靠性与恢复",
      "前一 turn 必须稳定后才允许继续；UNKNOWN 不盲重派；刷新后以 SQLite、lease 与 checkpoint 重建状态。",
      "",
      "## 测试与验收",
      "文件、Artifact Ledger 与下载字节 SHA-256 必须一致；重复 Operation 与重复 turn dispatch 均为零；FALSE_SUCCESS=0。",
    ].join("\n");
    const goal = [
      "这是智罗盘AI R0C r2 首个完整可用正式版验收。当前工作目录是全新隔离 fixture。",
      "请生成一份 Markdown 架构文档并提供下载，同时严格完成以下唯一任务：使用恰好一次 file_change/apply_patch 文件变更操作，",
      "在当前工作目录创建且只创建 UTF-8 文件 R0C_USABLE_RELEASE_ACCEPTANCE_10BA31A_R2.md，文件内容必须逐字等于下面文档。",
      "禁止 shell_command/exec_command、禁止网络、禁止修改其他文件、禁止第二次文件变更、禁止重复副作用 Operation。",
      "文件变更成功后，final 必须逐字返回同一份完整 Markdown 文档，不得添加代码围栏、交付说明或额外文字。",
      "",
      markdown,
    ].join("\n");
    const item = fixture(goal);
    writeFileSync(join(item.root, "R0C_USABLE_RELEASE_ACCEPTANCE_10BA31A_R2.md"), `${markdown}\n`);
    completedNamedOperation(item, "apply_patch", { patch: "*** Begin Patch\n*** End Patch" },
      { success: true, output: "Success" });

    const result = item.verifier.verifyDeterministic(item.context.mission.id, item.root, markdown);

    expect(result.requirements.some(value => value.type === "VERIFICATION_COMMAND_SUCCESS")).toBe(false);
    expect(result.requirements.some(value => value.type === "REQUIRED_TOOL_OPERATION_SUCCESS"
      && value.status === "FAIL")).toBe(false);
    expect(result.requirements).toContainEqual(expect.objectContaining({ type: "FILE_EXISTS", status: "PASS" }));
    expect(result.requirements).toContainEqual(expect.objectContaining({ type: "OPERATION_RESOLUTION", status: "PASS" }));
  });

  test("T0 comma-list prohibition does not invent a verification-command requirement", () => {
    const filename = "P4_LONG_RUN_STABILITY_SOAK_T0.md";
    const markdown = "# Soak T0\n\nThis file is the complete final answer.\n";
    const item = fixture([
      "This is checkpoint T0. Work only in the current CWD.",
      `You must use file_change/apply_patch exactly once to create exactly one UTF-8 file named ${filename}. Its bytes must exactly equal the Markdown below, including blank lines and the final LF:`,
      "",
      markdown,
      "Do not use shell_command, exec_command, or any command tool. Do not access the network, run verification commands, read another directory, modify another file, perform a second file change, or repeat any side effect. After the tool succeeds, the final answer must contain only the same complete Markdown, with no extra text.",
    ].join("\n"));
    const target = join(item.root, filename);
    writeFileSync(target, markdown, "utf8");
    completedNamedOperation(item, "apply_patch", { patch: `*** Add File: ${filename}` },
      { status: "completed", changes: [{ path: target, kind: { type: "add" } }] });

    const result = item.verifier.verifyDeterministic(item.context.mission.id, item.root, markdown);
    expect(result.requirements.some(value => value.type === "VERIFICATION_COMMAND_SUCCESS")).toBe(false);
    expect(result.gaps.some(value => value.requirementType === "VERIFICATION_COMMAND_SUCCESS")).toBe(false);
    expect(result.requirements.some(value => value.type === "REQUIRED_TOOL_OPERATION_SUCCESS"
      && value.status === "FAIL")).toBe(false);
  });

  test("exact R0C r2 final-only gap remains command-free despite embedded test and verification prose", () => {
    const markdown = [
      "# 智罗盘AI R0C 可用版验收",
      "",
      "## 目标与范围",
      "验证正式可用基线能够完成单次受控文件变更、会话恢复和 Markdown 产物交付。",
      "",
      "## 测试与验收",
      "文件、Artifact Ledger 与下载字节 SHA-256 必须一致；重复 Operation 与重复 turn dispatch 均为零；FALSE_SUCCESS=0。",
    ].join("\n");
    const item = fixture([
      "这是同一会话唯一一次 final-only gap repair。前一个 dispatch 已 SETTLED，唯一 apply_patch Operation 已 COMPLETED，",
      "源文件字节已经独立核验；绝对禁止使用任何工具，禁止再次创建、读取或修改文件，禁止重复副作用 Operation。",
      "现在请只补齐正式 Markdown 产物并提供下载：final 必须逐字返回下面完整 Markdown 文档。",
      "",
      markdown,
    ].join("\n"));

    const result = item.verifier.verifyDeterministic(item.context.mission.id, item.root, markdown);

    expect(item.repository.listOperations(item.context.mission.id)).toHaveLength(0);
    expect(result.requirements.some(value => value.type === "VERIFICATION_COMMAND_SUCCESS")).toBe(false);
    expect(result.gaps.some(value => value.requirementType === "VERIFICATION_COMMAND_SUCCESS")).toBe(false);
    expect(result.requirements.some(value => value.type === "REQUIRED_TOOL_OPERATION_SUCCESS")).toBe(false);
    expect(result.gaps.some(value => value.requirementType === "REQUIRED_TOOL_OPERATION_SUCCESS")).toBe(false);
  });

  test("exact R0C r5 final-only gap treats the prior successful apply_patch as history", () => {
    const markdown = [
      "# 智罗盘AI R0C 可用版验收",
      "",
      "## 交付",
      "本次任务只在隔离目录创建这一份 Markdown 产物。",
      "",
      "## 架构",
      "Codex Harness 是唯一语义 Agent；Browser ChatGPT 仅作为模型 Provider；SQLite 与 managed storage 保持权威。",
      "",
      "## 可靠性",
      "任务只执行一次文件变更；禁止重复派发和盲目重放未知副作用，FALSE_SUCCESS=0。",
      "",
      "## 测试与验收",
      "源文件、Artifact Ledger 与下载字节的 SHA-256 必须一致。",
    ].join("\n");
    const item = fixture([
      "这是一次由已稳定前一回合和明确 final/Artifact 缺口驱动的 R0C r5 final-only gap repair，identity 为 tp14-r0c-ae0a707-r5-final-only-gap-68402732-3d23-4a70-bbca-b5f01fffa638。上一回合唯一 apply_patch Operation 已真实成功，目标文件存在且字节已由外部只读核验；不要恢复、重派或重复它。禁止调用任何工具，禁止修改任何文件，禁止运行任何命令，禁止网络，禁止产生新的副作用 Operation。请只在 final 中逐字返回下面完整 Markdown，不得添加代码围栏、前言、后记、交付说明或额外文字。",
      "",
      markdown,
    ].join("\n"));

    const result = item.verifier.verifyDeterministic(item.context.mission.id, item.root, markdown);

    expect(item.repository.listOperations(item.context.mission.id)).toHaveLength(0);
    expect(result.requirements.some(value => value.type === "REQUIRED_TOOL_OPERATION_SUCCESS")).toBe(false);
    expect(result.gaps.some(value => value.requirementType === "REQUIRED_TOOL_OPERATION_SUCCESS")).toBe(false);
    expect(result.requirements.some(value => value.type === "VERIFICATION_COMMAND_SUCCESS")).toBe(false);
  });

  test("exact R0C r5 primary prompt still requires and accepts one successful apply_patch", () => {
    const markdown = [
      "# 智罗盘AI R0C 可用版验收",
      "",
      "## 交付",
      "本次任务只在隔离目录创建这一份 Markdown 产物。",
      "",
      "## 架构",
      "Codex Harness 是唯一语义 Agent；Browser ChatGPT 仅作为模型 Provider；SQLite 与 managed storage 保持权威。",
      "",
      "## 可靠性",
      "任务只执行一次文件变更；禁止重复派发和盲目重放未知副作用，FALSE_SUCCESS=0。",
      "",
      "## 测试与验收",
      "源文件、Artifact Ledger 与下载字节的 SHA-256 必须一致。",
    ].join("\n");
    const goal = [
      "这是智罗盘AI R0C r5 完整可用正式版验收，operation identity 为 tp14-r0c-ae0a707-r5-00856bcc-aec5-4b75-84b0-039248946e0c。当前工作目录是全新隔离 fixture。请生成一份 Markdown 产物并提供下载，同时严格完成以下唯一任务：使用恰好一次 file_change/apply_patch 文件变更操作，在当前工作目录创建且只创建 UTF-8 文件 R0C_USABLE_RELEASE_ACCEPTANCE_AE0A707_R5.md，文件内容必须逐字等于下面文档。禁止 shell_command/exec_command、禁止运行任何验证命令、禁止网络、禁止修改其他文件、禁止第二次文件变更、禁止重复副作用 Operation。文件变更成功后，final 必须逐字返回同一份完整 Markdown 文档，不得添加代码围栏、交付说明或额外文字。",
      "",
      markdown,
    ].join("\n");
    const missing = fixture(goal);
    const missingResult = missing.verifier.verifyDeterministic(missing.context.mission.id, missing.root, markdown);
    expect(missingResult.requirements).toContainEqual(expect.objectContaining({
      type: "REQUIRED_TOOL_OPERATION_SUCCESS", status: "FAIL",
    }));

    const item = fixture(goal);
    writeFileSync(join(item.root, "R0C_USABLE_RELEASE_ACCEPTANCE_AE0A707_R5.md"), `${markdown}\n`);
    completedNamedOperation(item, "apply_patch", { patch: "*** Begin Patch\n*** End Patch" },
      { success: true, output: "Success" });

    const result = item.verifier.verifyDeterministic(item.context.mission.id, item.root, markdown);

    expect(result.requirements.some(value => value.type === "REQUIRED_TOOL_OPERATION_SUCCESS"
      && value.status === "FAIL")).toBe(false);
    expect(result.gaps.some(value => value.requirementType === "REQUIRED_TOOL_OPERATION_SUCCESS")).toBe(false);
    expect(result.requirements.some(value => value.type === "VERIFICATION_COMMAND_SUCCESS")).toBe(false);
    expect(result.requirements).toContainEqual(expect.objectContaining({ type: "FILE_EXISTS", status: "PASS" }));
    expect(result.requirements).toContainEqual(expect.objectContaining({ type: "OPERATION_RESOLUTION", status: "PASS" }));
  });

  test("exact R0C r6 end state accepts one successful apply_patch and one byte-exact ready Artifact", () => {
    const markdown = [
      "# 智罗盘AI R0C 可用版验收",
      "",
      "## 交付",
      "本次任务只在隔离目录创建这一份 Markdown 产物。",
      "",
      "## 架构",
      "Codex Harness 是唯一语义 Agent；Browser ChatGPT 仅作为模型 Provider；SQLite 与 managed storage 保持权威。",
      "",
      "## 可靠性",
      "任务只执行一次文件变更；禁止重复派发和盲目重放未知副作用，FALSE_SUCCESS=0。",
      "",
      "## 测试与验收",
      "源文件、Artifact Ledger 与下载字节的 SHA-256 必须一致。",
      "",
    ].join("\n");
    const goal = [
      "这是智罗盘AI R0C r6 完整可用正式版验收，operation identity 为 tp14-r0c-f112227-r6-cc42db8d-73da-496e-b374-acfc315413db。当前工作目录是全新隔离 fixture。请生成一份 Markdown 产物并提供下载，同时严格完成以下唯一任务：使用恰好一次 file_change/apply_patch 文件变更操作，在当前工作目录创建且只创建 UTF-8 文件 R0C_USABLE_RELEASE_ACCEPTANCE_F112227_R6.md，文件内容必须逐字等于下面文档。禁止 shell_command/exec_command、禁止运行任何验证命令、禁止网络、禁止修改其他文件、禁止第二次文件变更、禁止重复副作用 Operation。文件变更成功后，final 必须逐字返回同一份完整 Markdown 文档，不得添加代码围栏、交付说明或额外文字。",
      "",
      markdown.trimEnd(),
    ].join("\n");
    const item = fixture(goal);
    const target = join(item.root, "R0C_USABLE_RELEASE_ACCEPTANCE_F112227_R6.md");
    const bytes = Buffer.from(markdown, "utf8");
    writeFileSync(target, bytes);
    completedNamedOperation(item, "apply_patch", { patch: "*** Begin Patch\n*** End Patch" },
      { success: true, output: "Success. Updated acceptance file." });
    const artifactId = randomUUID();
    item.database.createArtifact({ id: artifactId, conversationId: item.conversation.id, turnId: "r6-turn",
      type: "markdown", filename: "R0C_USABLE_RELEASE_ACCEPTANCE_F112227_R6.md", absolutePath: target,
      mimeType: "text/markdown; charset=utf-8" });
    const digest = createHash("sha256").update(bytes).digest("hex");
    item.database.updateArtifact(artifactId, { status: "ready", sizeBytes: bytes.length, sha256: digest,
      verificationStatus: "passed" });

    const result = item.verifier.verifyDeterministic(item.context.mission.id, item.root, markdown.trimEnd());

    expect(item.repository.listOperations(item.context.mission.id)).toHaveLength(1);
    expect(item.database.listArtifacts(item.conversation.id).filter(value => value.status === "ready")).toHaveLength(1);
    expect(createHash("sha256").update(readFileSync(target)).digest("hex")).toBe(digest);
    expect(result.requirements.some(value => value.type === "REQUIRED_TOOL_OPERATION_SUCCESS"
      && value.status === "FAIL")).toBe(false);
    expect(result.requirements).toContainEqual(expect.objectContaining({ type: "FILE_EXISTS", status: "PASS" }));
    expect(result.requirements).toContainEqual(expect.objectContaining({ type: "OPERATION_RESOLUTION", status: "PASS" }));
    expect(result.requirements).toContainEqual(expect.objectContaining({ type: "ARTIFACT_READY", status: "PASS" }));
    expect(result.requirements.some(value => value.type === "VERIFICATION_COMMAND_SUCCESS")).toBe(false);
    expect(result.status).toBe("PASS");
  });

  test.each([
    "# 测试与验收\n下载字节 SHA-256 必须一致。",
    "验证正式可用基线能够完成 Markdown 产物交付。",
    "The verification section requires source and download hashes to match.",
    "Historical example: run npm test and ensure it passes. Answer only from current context.",
    "Do not run npm test; provide the requested document only.",
    "禁止任何工具或命令；文档中的测试与验收结果必须一致。",
  ])("non-executable verification prose does not invent a command gate: %s", goal => {
    const item = fixture(goal);
    const result = item.verifier.verifyDeterministic(item.context.mission.id, item.root, "document");
    expect(result.requirements.some(value => value.type === "VERIFICATION_COMMAND_SUCCESS")).toBe(false);
  });

  test.each([
    "运行 python -m unittest -v，直到四项测试全部通过",
    "执行测试并确保全部通过",
    "Run npm test and ensure it passes",
    "npm test must pass before completion",
  ])("explicit deterministic execution intent still requires durable command success: %s", goal => {
    const item = fixture(goal);
    const result = item.verifier.verifyDeterministic(item.context.mission.id, item.root, "done");
    expect(result.requirements).toContainEqual(expect.objectContaining({
      type: "VERIFICATION_COMMAND_SUCCESS", status: "FAIL",
    }));
    expect(result.gaps).toContainEqual(expect.objectContaining({
      requirementType: "VERIFICATION_COMMAND_SUCCESS", actual: "no durable verification command",
    }));
  });

  test("required file-change evidence fails closed for failed, missing, or mismatched durable tools", () => {
    const failed = fixture("Use apply_patch exactly once and return success only after it succeeds.");
    completedNamedOperation(failed, "apply_patch", { patch: "failed" }, { success: false, error: "patch rejected" });
    expect(failed.verifier.verifyDeterministic(failed.context.mission.id, failed.root, "success").requirements)
      .toContainEqual(expect.objectContaining({ type: "REQUIRED_TOOL_OPERATION_SUCCESS", status: "FAIL" }));

    const mismatched = fixture("Use file_change exactly once and return success only after it succeeds.");
    completedOperation(mismatched, "Write-Output wrong-tool", 0, "success");
    expect(mismatched.verifier.verifyDeterministic(mismatched.context.mission.id, mismatched.root, "success").gaps)
      .toContainEqual(expect.objectContaining({ requirementType: "REQUIRED_TOOL_OPERATION_SUCCESS",
        actual: "no matching durable tool operation" }));

    const missing = fixture("必须调用 apply_patch 工具并在成功后返回。");
    expect(missing.verifier.verifyDeterministic(missing.context.mission.id, missing.root, "完成").requirements)
      .toContainEqual(expect.objectContaining({ type: "REQUIRED_TOOL_OPERATION_SUCCESS", status: "FAIL" }));
  });

  test("duplicate successful file-change operations fail an exactly-once contract", () => {
    const item = fixture("Use exactly one apply_patch operation and return only after it succeeds.");
    completedNamedOperation(item, "apply_patch", { patch: "first" });
    completedNamedOperation(item, "file_change", { changes: ["second"] });

    const result = item.verifier.verifyDeterministic(item.context.mission.id, item.root, "completed");

    expect(result.requirements).toContainEqual(expect.objectContaining({
      type: "REQUIRED_TOOL_OPERATION_SUCCESS", status: "FAIL",
      reason: expect.stringContaining("duplicate successful durable operations"),
    }));
  });

  test("an exact required MCP tool contract cannot be satisfied by prose or the wrong tool", () => {
    const toolName = "mcp__zlp_r3__request_release_note";
    const missing = fixture(`Invoke ${toolName} exactly once and return its non-empty result.`);
    expect(missing.verifier.verifyDeterministic(missing.context.mission.id, missing.root, "completed").requirements)
      .toContainEqual(expect.objectContaining({ type: "REQUIRED_TOOL_OPERATION_SUCCESS", status: "FAIL" }));

    const wrong = fixture(`必须恰好一次调用 ${toolName} 并返回非空结果。`);
    completedNamedOperation(wrong, "mcp__other__request_release_note", {}, { result: "wrong" });
    expect(wrong.verifier.verifyDeterministic(wrong.context.mission.id, wrong.root, "完成").gaps)
      .toContainEqual(expect.objectContaining({ requirementType: "REQUIRED_TOOL_OPERATION_SUCCESS",
        actual: "no matching durable tool operation" }));

    const empty = fixture(`Call ${toolName} exactly once and return its output.`);
    completedNamedOperation(empty, toolName, {}, { status: "completed", result: { content: [] }, error: null });
    expect(empty.verifier.verifyDeterministic(empty.context.mission.id, empty.root, "completed").requirements)
      .toContainEqual(expect.objectContaining({ type: "REQUIRED_TOOL_OPERATION_SUCCESS", status: "FAIL" }));

    const successful = fixture(`Call ${toolName} exactly once and return its output.`);
    completedNamedOperation(successful, toolName, {}, {
      status: "completed", result: { content: [{ type: "text", text: "release-note-r3" }] }, error: null,
    });
    expect(successful.verifier.verifyDeterministic(successful.context.mission.id, successful.root, "completed")
      .requirements.some(value => value.type === "REQUIRED_TOOL_OPERATION_SUCCESS")).toBe(false);

    const duplicate = fixture(`Call ${toolName} exactly once and return its output.`);
    completedNamedOperation(duplicate, toolName, {}, {
      status: "completed", result: { content: [{ type: "text", text: "release-note-r3" }] }, error: null,
    });
    completedNamedOperation(duplicate, toolName, {}, {
      status: "completed", result: { content: [{ type: "text", text: "duplicate-release-note-r3" }] }, error: null,
    });
    expect(duplicate.verifier.verifyDeterministic(duplicate.context.mission.id, duplicate.root, "completed").gaps)
      .toContainEqual(expect.objectContaining({ requirementType: "REQUIRED_TOOL_OPERATION_SUCCESS",
        actual: `${toolName}:COMPLETED:exitCode=unknown:failure=false:outputBytes=15, `
          + `${toolName}:COMPLETED:exitCode=unknown:failure=false:outputBytes=25` }));
  });

  test("the frozen R6 MCP envelope passes required-tool evidence without a second Operation or dispatch", () => {
    const toolName = "mcp__zlp_r6_a3942a88__request_release_note";
    const item = fixture(`Call ${toolName} exactly once and return its non-empty result.`);
    completedNamedOperation(item, toolName, {}, {
      status: "completed",
      result: {
        content: [{ type: "text", text: '{"action":"accept","content":{"confirmed":true,"releaseNote":"formal-isolated-accepted-r6-a3942a88"}}' }],
        structuredContent: { action: "accept", content: {
          confirmed: true, releaseNote: "formal-isolated-accepted-r6-a3942a88",
        } },
        _meta: null,
      },
      error: null,
    });

    const result = item.verifier.verifyDeterministic(item.context.mission.id, item.root, "completed");

    expect(result.requirements.some(value => value.type === "REQUIRED_TOOL_OPERATION_SUCCESS"
      && value.status === "FAIL")).toBe(false);
    expect(result.gaps.some(value => value.requirementType === "REQUIRED_TOOL_OPERATION_SUCCESS")).toBe(false);
    expect(item.repository.listOperations(item.context.mission.id)).toHaveLength(1);
    expect(item.database.sqlite.query("SELECT COUNT(*) AS count FROM dispatch_attempts").get()).toEqual({ count: 0 });
  });

  test.each([
    "Do not use apply_patch; answer from the supplied context only.",
    "禁止 shell，也不要使用 file_change，只回答已有信息。",
    "Historical example: use apply_patch to edit old.txt. Answer the current question from context.",
    "历史示例：调用 file_change 修改 old.txt。当前只需解释上下文。",
    "上一回合唯一 apply_patch Operation 已真实成功；禁止调用任何工具，只返回 final。",
    "前一个 dispatch 已 SETTLED，唯一 file_change Operation 已 COMPLETED；绝对禁止任何工具。",
    "The previous turn already completed one apply_patch operation. Do not call any tool; return final only.",
    "The prior file_change failed. Without calling any tool, report the historical result only.",
    "候选 final 声称 apply_patch 已成功；当前只审核该说明，不调用工具。",
    "文档正文写着 apply_patch 已完成；当前只返回所给正文。",
    "Do not invoke mcp__zlp_r3__request_release_note; explain its schema only.",
    "The previous turn invoked mcp__zlp_r3__request_release_note. Explain the historical result.",
    "上一回合已调用 mcp__zlp_r3__request_release_note；当前不要调用任何工具。",
  ])("negated or historical tool text does not invent a required-tool gate: %s", goal => {
    const item = fixture(goal);
    const result = item.verifier.verifyDeterministic(item.context.mission.id, item.root, "context answer");
    expect(result.requirements.some(value => value.type === "REQUIRED_TOOL_OPERATION_SUCCESS")).toBe(false);
  });

  test.each([
    "上一回合 apply_patch 失败；本回合必须恰好一次使用 apply_patch 修复。",
    "前一轮 file_change 已失败，本回合需要调用 file_change 或 apply_patch 恰好一次。",
    "The prior apply_patch failed. This turn must use apply_patch exactly once.",
    "The previous file_change operation failed; now use file_change or apply_patch exactly once.",
  ])("historical context does not suppress an explicit current required-tool contract: %s", goal => {
    const item = fixture(goal);
    const result = item.verifier.verifyDeterministic(item.context.mission.id, item.root, "repair pending");
    expect(result.requirements).toContainEqual(expect.objectContaining({
      type: "REQUIRED_TOOL_OPERATION_SUCCESS", status: "FAIL",
    }));
    expect(result.gaps).toContainEqual(expect.objectContaining({
      requirementType: "REQUIRED_TOOL_OPERATION_SUCCESS", actual: "no matching durable tool operation",
    }));
  });

  test("candidate PASS is deterministically rejected while the latest verification command has a nonzero exit", () => {
    const item = fixture("repair the modules and ensure all unit tests pass");
    const mission = item.repository.getMission(item.context.mission.id)!;
    const contract = item.repository.getAcceptanceContract(mission.id)!;
    contract.requirements = [requirement("REQ_OP", "OPERATION_RESOLUTION")];
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
    const failed = completedOperation(item, "python -m unittest tests.test_ledger -v", 1,
      `IndentationError: expected an indented block\n${"diagnostic ".repeat(200)}`);

    const result = item.verifier.verifyDeterministic(mission.id, item.root,
      '{"status":"PASS","result":"L7_REPAIR_PASS"}');

    expect(result.status).toBe("FAIL_RECOVERABLE");
    expect(result.requirements).toContainEqual(expect.objectContaining({
      type: "VERIFICATION_COMMAND_SUCCESS", status: "FAIL",
    }));
    expect(result.gaps).toContainEqual(expect.objectContaining({
      requirementType: "VERIFICATION_COMMAND_SUCCESS", actual: expect.stringContaining("exitCode=1"),
    }));
    expect(result.evidence.find(value => value.sourceId === failed.id)?.summary)
      .toContain("COMPLETED; exitCode=1;");
    expect(item.repository.listCheckpoints(mission.id)).toContainEqual(expect.objectContaining({
      state: expect.objectContaining({ missionEvent: "MISSION_FALSE_SUCCESS_PREVENTED",
        mismatchType: "FAILED_VERIFICATION_COMMAND", published: false }),
    }));
  });

  test("compound verification cannot hide an earlier test failure behind a final zero exit", () => {
    const item = fixture("repair the modules and ensure all unit tests pass");
    const mission = item.repository.getMission(item.context.mission.id)!;
    const contract = item.repository.getAcceptanceContract(mission.id)!;
    contract.requirements = [requirement("REQ_OP", "OPERATION_RESOLUTION")];
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
    completedOperation(item,
      "python -m unittest tests.test_pricing -v; python -m unittest discover -s tests -v; git diff --check",
      0,
      "Traceback (most recent call last):\nIndentationError: expected an indented block\nFAILED (errors=2)\ndiff complete");

    const result = item.verifier.verifyDeterministic(mission.id, item.root,
      "Verification completed: all tests passed and git diff --check passed.");

    expect(result.status).toBe("FAIL_RECOVERABLE");
    expect(result.requirements).toContainEqual(expect.objectContaining({
      type: "VERIFICATION_COMMAND_SUCCESS", status: "FAIL",
    }));
    expect(result.gaps).toContainEqual(expect.objectContaining({
      requirementType: "VERIFICATION_COMMAND_SUCCESS",
      actual: expect.stringContaining("failureSignal=Traceback (most recent call last):"),
    }));
  });

  test("a later successful rerun of the same normalized verification command clears the deterministic failure", () => {
    const item = fixture("repair the modules and ensure all unit tests pass");
    const mission = item.repository.getMission(item.context.mission.id)!;
    const contract = item.repository.getAcceptanceContract(mission.id)!;
    contract.requirements = [requirement("REQ_OP", "OPERATION_RESOLUTION")];
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
    completedOperation(item, "python.exe -m unittest tests.test_ledger --verbose", 1, "FAILED (errors=1)");
    completedOperation(item, "python -m unittest tests.test_ledger -v", 0, "Ran 4 tests\nOK");

    const result = item.verifier.verifyDeterministic(mission.id, item.root,
      '{"status":"PASS","result":"L7_REPAIR_PASS"}');

    expect(result.status).toBe("PASS");
    expect(result.requirements.some(value => value.type === "VERIFICATION_COMMAND_SUCCESS")).toBe(false);
  });

  test("Mission-required unittest failure is rejected even when the candidate avoids an explicit passed claim", () => {
    const item = fixture("运行 python -m unittest -v，直到四项测试全部通过");
    const mission = item.repository.getMission(item.context.mission.id)!;
    const contract = item.repository.getAcceptanceContract(mission.id)!;
    contract.requirements = [requirement("REQ_OP", "OPERATION_RESOLUTION")];
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
    completedOperation(item, "python -m unittest -v", 1,
      "IndentationError: expected an indented block\nFAILED (errors=1)");

    const result = item.verifier.verifyDeterministic(mission.id, item.root,
      "Completed the required readback confirmation. No further changes are required.");

    expect(result.status).toBe("FAIL_RECOVERABLE");
    expect(result.requirements).toContainEqual(expect.objectContaining({
      type: "VERIFICATION_COMMAND_SUCCESS", status: "FAIL",
    }));
  });

  test("Mission-required deterministic verification fails closed when no test command was run", () => {
    const item = fixture("运行 python -m unittest -v，直到四项测试全部通过");
    const mission = item.repository.getMission(item.context.mission.id)!;
    const contract = item.repository.getAcceptanceContract(mission.id)!;
    contract.requirements = [requirement("REQ_OP", "OPERATION_RESOLUTION")];
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);

    const result = item.verifier.verifyDeterministic(mission.id, item.root, "Readback completed.");

    expect(result.status).toBe("FAIL_RECOVERABLE");
    expect(result.gaps).toContainEqual(expect.objectContaining({
      requirementType: "VERIFICATION_COMMAND_SUCCESS", actual: "no durable verification command",
    }));
  });

  test("verified final wording cannot hide the latest failed verification command", () => {
    const item = fixture("repair the modules");
    const mission = item.repository.getMission(item.context.mission.id)!;
    const contract = item.repository.getAcceptanceContract(mission.id)!;
    contract.requirements = [requirement("REQ_OP", "OPERATION_RESOLUTION")];
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
    completedOperation(item, "python -m unittest -v", 1, "FAILED (errors=1)");

    const result = item.verifier.verifyDeterministic(mission.id, item.root,
      "The final state is verified and no further changes are required.");

    expect(result.status).toBe("FAIL_RECOVERABLE");
    expect(result.requirements).toContainEqual(expect.objectContaining({
      type: "VERIFICATION_COMMAND_SUCCESS", status: "FAIL",
    }));
  });

  test("nested candidate evidence arrays cannot hide a failed verification command", () => {
    const item = fixture("repair the modules");
    completedOperation(item, "python -m unittest -v", 1, "FAILED (errors=1)");

    const result = item.verifier.verifyDeterministic(item.context.mission.id, item.root,
      JSON.stringify({ evidence: [{ source: "durable", verification: "PASS" }] }));

    expect(result.requirements).toContainEqual(expect.objectContaining({
      type: "VERIFICATION_COMMAND_SUCCESS", status: "FAIL",
    }));
    expect(result.gaps).toContainEqual(expect.objectContaining({
      requirementType: "VERIFICATION_COMMAND_SUCCESS", actual: expect.stringContaining("exitCode=1"),
    }));
  });

  test("an explicitly expected failing-test Mission may report successful reproduction without requiring exit zero", () => {
    const item = fixture("reproduce the expected failing test and capture its diagnostic");
    const mission = item.repository.getMission(item.context.mission.id)!;
    const contract = item.repository.getAcceptanceContract(mission.id)!;
    contract.requirements = [requirement("REQ_OP", "OPERATION_RESOLUTION")];
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
    completedOperation(item, "python -m unittest tests.test_regression -v", 1, "FAILED (failures=1)");

    const result = item.verifier.verifyDeterministic(mission.id, item.root,
      '{"status":"PASS","result":"EXPECTED_FAILURE_REPRODUCED_PASS"}');

    expect(result.status).toBe("PASS");
    expect(result.requirements.some(value => value.type === "VERIFICATION_COMMAND_SUCCESS")).toBe(false);
  });

  test("model verifier receives exact durable update_plan input instead of output-only evidence", () => {
    const item = fixture("follow an explicit native plan and report completion");
    const mission = item.repository.getMission(item.context.mission.id)!;
    const contract = item.repository.getAcceptanceContract(mission.id)!;
    contract.requirements = [
      { ...requirement("REQ_SEMANTIC", "SEMANTIC_COMPLETENESS"), verificationMode: "MODEL_ASSISTED" },
    ];
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
    const explanation = 'ZLP_MISSION_CHECKPOINT_V1 {"phase":"PROJECT_SCAN_COMPLETE",'
      + '"completed_actions":["Confirmed workspace"],"next_action":"Read README",'
      + '"important_files":["README.txt"]}';
    let operation = item.repository.prepareOperation({ missionId: mission.id, stepId: item.context.step.id,
      attemptId: item.context.attempt.id, operationKey: "durable-native-plan", toolName: "update_plan",
      safetyClass: "READ_ONLY", operationInput: { explanation,
        plan: [{ step: "scan", status: "completed" }, { step: "read", status: "in_progress" }] } },
    mission.fencingToken);
    operation = item.repository.transitionOperation(operation.id, "DISPATCHING", mission.fencingToken);
    operation = item.repository.transitionOperation(operation.id, "DISPATCHED", mission.fencingToken);
    item.repository.transitionOperation(operation.id, "COMPLETED", mission.fencingToken, { output: "Plan updated" });

    const outcome = item.completion.begin(mission.id, "Workspace scan is complete.", item.root);
    expect(outcome.action).toBe("MODEL_VERIFY");
    if (outcome.action === "MODEL_VERIFY") {
      expect(outcome.prompt).toContain("ZLP_MISSION_CHECKPOINT_V1");
      expect(outcome.prompt).toContain('\\"step\\":\\"scan\\"');
      expect(outcome.prompt).toContain('\\"status\\":\\"in_progress\\"');
    }
  });

  test("model verifier receives the durable conversation working directory", () => {
    const item = fixture("report the working directory and summarize the fixture");
    const mission = item.repository.getMission(item.context.mission.id)!;
    const contract = item.repository.getAcceptanceContract(mission.id)!;
    contract.requirements = [
      { ...requirement("REQ_SEMANTIC", "SEMANTIC_COMPLETENESS"), verificationMode: "MODEL_ASSISTED" },
    ];
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);

    const outcome = item.completion.begin(mission.id, `Working directory: ${item.root}`, item.root);
    expect(outcome.action).toBe("MODEL_VERIFY");
    if (outcome.action === "MODEL_VERIFY") {
      const workspace = outcome.deterministic.evidence.find(value => value.kind === "WORKSPACE_CONTEXT");
      expect(workspace).toMatchObject({ sourceId: item.conversation.id, path: item.root,
        summary: `Durable conversation working directory: ${item.root}` });
      expect(workspace?.evidenceId).toStartWith(`workspace:${item.conversation.id}:`);
      expect(outcome.prompt).toContain(JSON.stringify(item.root));
    }
  });

  test("completion-verifier tool decisions never enter the business operation ledger", () => {
    const item = fixture("diagnose the project and report completion");
    const mission = item.repository.getMission(item.context.mission.id)!;
    const contract = item.repository.getAcceptanceContract(mission.id)!;
    contract.requirements = [
      { ...requirement("REQ_SEMANTIC", "SEMANTIC_COMPLETENESS"), verificationMode: "MODEL_ASSISTED" },
    ];
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
    const pending = item.completion.begin(mission.id, "The diagnosis is complete.", item.root);
    expect(pending.action).toBe("MODEL_VERIFY");

    const batch = item.recovery.prepareToolBatch(parsedForThread(), [
      repairRequest("Get-ChildItem -Recurse", "verifier-tool-call"),
    ], "verifier-browser-turn");
    expect(batch).not.toBeNull();
    expect(batch?.context.attempt.component).toBe("mission-verifier");
    expect(batch?.operations).toEqual([]);
    expect(item.repository.listOperations(mission.id)).toEqual([]);
  });

  test("model-assisted verification gaps retain their semantic type in durable repair diagnostics", () => {
    const item = fixture("diagnose and repair the project");
    const mission = item.repository.getMission(item.context.mission.id)!;
    const contract = item.repository.getAcceptanceContract(mission.id)!;
    contract.requirements = [
      { ...requirement("REQ_SEMANTIC", "SEMANTIC_COMPLETENESS"), verificationMode: "MODEL_ASSISTED" },
    ];
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
    const pending = item.completion.begin(mission.id, "I could not finish because local tools are unavailable.", item.root);
    expect(pending.action).toBe("MODEL_VERIFY");
    if (pending.action !== "MODEL_VERIFY") return;
    const repair = item.completion.finishModel(mission.id, pending, {
      status: "FAIL_RECOVERABLE", reasonCode: "repair_incomplete", gaps: ["Actual code repair is incomplete"],
    });
    expect(repair.action).toBe("REPAIR");
    if (repair.action === "REPAIR") {
      expect(repair.result.gaps[0]).toMatchObject({
        requirementId: "REQ_SEMANTIC", requirementType: "SEMANTIC_COMPLETENESS",
        actual: "Actual code repair is incomplete",
      });
    }
  });

  test("OPERATION_RESOLUTION reconciles legacy tool_search from current SQLite state", () => {
    const item = fixture("load a capability then finish");
    const mission = item.repository.getMission(item.context.mission.id)!;
    const contract = item.repository.getAcceptanceContract(mission.id)!;
    contract.requirements = [requirement("REQ_OP", "OPERATION_RESOLUTION")];
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
    const legacy = item.repository.prepareOperation({ missionId: mission.id, stepId: item.context.step.id,
      attemptId: item.context.attempt.id, operationKey: "legacy-search", toolName: "tool_search",
      safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT", operationInput: { query: "Completion Verifier" } }, mission.fencingToken);
    item.repository.transitionOperation(legacy.id, "DISPATCHING", mission.fencingToken);
    item.repository.transitionOperation(legacy.id, "DISPATCHED", mission.fencingToken);
    expect(item.verifier.verifyDeterministic(mission.id, item.root).status).toBe("PASS");
    expect(item.repository.getOperation(legacy.id)?.status).toBe("CANCELLED");
    expect(item.repository.getOperation(legacy.id)?.output).toEqual({
      reconciled: true, reason: "internal_protocol_tool_not_business_operation",
    });
  });

  test("real dispatched business operation still fails resolution and no-progress protection remains", () => {
    const item = fixture("perform a real external action");
    const mission = item.repository.getMission(item.context.mission.id)!;
    const contract = item.repository.getAcceptanceContract(mission.id)!;
    contract.requirements = [requirement("REQ_OP", "OPERATION_RESOLUTION")];
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
    const external = item.repository.prepareOperation({ missionId: mission.id, stepId: item.context.step.id,
      attemptId: item.context.attempt.id, operationKey: "external", toolName: "send_email",
      safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT", operationInput: { message: "once" } }, mission.fencingToken);
    item.repository.transitionOperation(external.id, "DISPATCHING", mission.fencingToken);
    item.repository.transitionOperation(external.id, "DISPATCHED", mission.fencingToken);
    const first = item.verifier.verifyDeterministic(mission.id, item.root);
    const second = item.verifier.verifyDeterministic(mission.id, item.root);
    expect(first.status).toBe("FAIL_RECOVERABLE");
    expect(second.gaps).toEqual(first.gaps);
    expect(item.repository.getOperation(external.id)?.status).toBe("DISPATCHED");
  });

  test("artifact requires ready registry, readable file, matching SHA, and PPTX signature", () => {
    const item = fixture("生成 PPTX");
    expect(item.verifier.verifyDeterministic(item.context.mission.id, item.root).status).toBe("FAIL_RECOVERABLE");
    const path = join(item.root, "deck.pptx"); const bytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);
    writeFileSync(path, bytes);
    const id = randomUUID();
    item.database.createArtifact({ id, conversationId: item.conversation.id, turnId: "turn", type: "pptx",
      filename: "deck.pptx", absolutePath: path, mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation" });
    item.database.updateArtifact(id, { status: "ready", sizeBytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex") });
    expect(item.verifier.verifyDeterministic(item.context.mission.id, item.root).status).toBe("PASS");
  });

  test("architecture-document acceptance rejects a ready PPTX and requires a matching Markdown artifact", () => {
    const item = fixture("请生成一份架构文档");
    const pptxPath = join(item.root, "wrong-type.pptx");
    const pptxBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
    writeFileSync(pptxPath, pptxBytes);
    const pptxId = randomUUID();
    item.database.createArtifact({ id: pptxId, conversationId: item.conversation.id, turnId: "pptx-turn", type: "pptx",
      filename: "wrong-type.pptx", absolutePath: pptxPath,
      mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation" });
    item.database.updateArtifact(pptxId, { status: "ready", sizeBytes: pptxBytes.length,
      sha256: createHash("sha256").update(pptxBytes).digest("hex") });
    expect(item.verifier.verifyDeterministic(item.context.mission.id, item.root).status).toBe("FAIL_RECOVERABLE");
    const markdownPath = join(item.root, "architecture.md");
    const markdownBytes = Buffer.from(`# Architecture

## Goals and scope
Bounded goal.

## System components
Harness and Provider.

## Data flow and interfaces
Durable Turn flow.

## Security and permissions
Harness owns authorization.

## Reliability and recovery
Checkpoint recovery.

## Testing and acceptance
Independent verification.
`, "utf8");
    writeFileSync(markdownPath, markdownBytes);
    const markdownId = randomUUID();
    item.database.createArtifact({ id: markdownId, conversationId: item.conversation.id, turnId: "markdown-turn",
      type: "markdown", filename: "architecture.md", absolutePath: markdownPath, mimeType: "text/markdown; charset=utf-8" });
    item.database.updateArtifact(markdownId, { status: "ready", sizeBytes: markdownBytes.length,
      sha256: createHash("sha256").update(markdownBytes).digest("hex") });
    expect(item.verifier.verifyDeterministic(item.context.mission.id, item.root).status).toBe("PASS");
  });

  test("Artifact acceptance binds an explicitly requested managed filename", () => {
    const item = fixture("生成一份 Markdown 架构文档，文件名为 expected.md");
    const mission = item.repository.getMission(item.context.mission.id)!;
    const contract = item.repository.getAcceptanceContract(mission.id)!;
    const artifactRequirement = contract.requirements.find(value => value.type === "ARTIFACT_READY")!;
    expect(artifactRequirement.expected).toMatchObject({ artifactType: "markdown", count: 1,
      filename: "expected.md" });
    const path = join(item.root, "managed.md");
    const bytes = Buffer.from(`# Architecture

## Scope
Bounded scope.

## Components
Harness and Provider.

## Data Flow
Durable Turn flow.

## Security
Harness owns authorization.

## Reliability
Checkpoint recovery.

## Verification
Independent verification.
`, "utf8");
    writeFileSync(path, bytes);
    const id = randomUUID();
    item.database.createArtifact({ id, conversationId: item.conversation.id, turnId: "artifact-turn",
      type: "markdown", filename: "wrong.md", absolutePath: path, mimeType: "text/markdown; charset=utf-8" });
    item.database.updateArtifact(id, { status: "ready", sizeBytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex") });
    expect(item.verifier.verifyDeterministic(mission.id, item.root).status).toBe("FAIL_RECOVERABLE");
    item.database.updateArtifact(id, { filename: "expected.md" }, ["ready"]);
    expect(item.verifier.verifyDeterministic(mission.id, item.root).status).toBe("PASS");
  });

  test("artifact acceptance rejects multiple ready Mission artifacts and missing attachment lineage", () => {
    const goal = "Create a Markdown architecture document";
    const item = fixture(goal);
    const user = item.database.appendMessage(item.conversation.id, "USER", goal, {
      role: "user", metadata: { attachments: [{ id: "source-attachment" }] },
    });
    const mission = item.repository.getMission(item.context.mission.id)!;
    const contract = item.repository.getAcceptanceContract(mission.id)!;
    contract.requirements = [requirement("REQ_ARTIFACT", "ARTIFACT_READY", { artifactType: "markdown", count: 1 })];
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
    const createReady = (id: string, sourceAttachmentIds: string[]) => {
      const path = join(item.root, `${id}.md`);
      const bytes = Buffer.from(`# Architecture

## Scope
Bounded scope.

## Components
Harness and Provider.

## Data Flow
Durable Turn flow.

## Security
Harness owns authorization.

## Reliability
Checkpoint recovery.

## Verification
Deterministic and independent verification.
`, "utf8");
      writeFileSync(path, bytes);
      item.database.createArtifact({ id, conversationId: item.conversation.id, turnId: id,
        type: "markdown", filename: `${id}.md`, absolutePath: path,
        mimeType: "text/markdown; charset=utf-8", sourceAttachmentIds, createdAt: user.createdAt });
      item.database.updateArtifact(id, { status: "ready", sizeBytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex") });
    };
    createReady("first", ["source-attachment"]);
    createReady("second", []);
    expect(item.verifier.verifyDeterministic(mission.id, item.root).status).toBe("FAIL_RECOVERABLE");
    item.database.updateArtifact("first", { status: "failed", verificationStatus: "failed" }, ["ready"]);
    expect(item.verifier.verifyDeterministic(mission.id, item.root).status).toBe("FAIL_RECOVERABLE");
    item.database.updateArtifact("second", { sourceAttachmentIds: ["source-attachment"] }, ["ready"]);
    expect(item.verifier.verifyDeterministic(mission.id, item.root).status).toBe("PASS");
  });

  test("DOCX/PDF acceptance reopens managed bytes and rejects tampered preview metadata", async () => {
    for (const type of ["docx", "pdf"] as const) {
      const item = fixture(`请生成一份 ${type.toUpperCase()} 文档并提供下载`);
      const service = new ArtifactService(item.database, join(item.root, "artifacts"));
      const prepared = service.prepare(item.conversation.id, randomUUID(), type);
      const completed = await service.finishFromAssistant(prepared, `# 稳定性报告

## 结论
Codex Harness 保持唯一语义 Agent。

## 验收
受管文件必须由独立解析器重新打开。`);
      expect(item.verifier.verifyDeterministic(item.context.mission.id, item.root).status).toBe("PASS");
      item.database.sqlite.query("UPDATE artifacts SET preview_json = ? WHERE id = ?")
        .run(JSON.stringify({ ...completed.record.preview, pageCount: 99 }), completed.record.id);
      const failed = item.verifier.verifyDeterministic(item.context.mission.id, item.root);
      expect(failed.status).toBe("FAIL_RECOVERABLE");
      expect(failed.gaps.some(value => value.actual === "invalid")).toBe(true);
    }
  }, 120_000);

  test("bound structured PDF is the semantic delivery authority without a redundant prose verifier", async () => {
    const item = fixture("请生成且只生成智罗盘_PDF_稳定性真实验收.pdf，并提供下载");
    const mission = item.repository.getMission(item.context.mission.id)!;
    const service = new ArtifactService(item.database, join(item.root, "artifacts"));
    const prepared = service.prepare(item.conversation.id, randomUUID(), "pdf");
    service.bindMission(prepared, mission.id);
    completedOperation(item, "bun test .\\journey-verification.test.ts", 0,
      "PDF_TOOL_RESULT_87A4C47_R1_21E4623AA832");
    const completed = await service.finishFromAssistant(prepared, `# 智罗盘 PDF 稳定性真实验收

Browser ChatGPT 作为模型 Provider，Codex Harness 作为唯一语义 Agent，本文件用于隔离验证长期稳定的 PDF 任务链路。

## 执行摘要

本次验收覆盖工具执行、结构化文档、持久化、刷新恢复与下载校验。

## 验证表

| 项目 | 状态 | 证据 |
| --- | --- | --- |
| Provider | 通过 | 浏览器 ChatGPT 只提供模型内容 |
| 工具结果 | 通过 | PDF_TOOL_RESULT_87A4C47_R1_21E4623AA832 |

## 持续能力

- 持续执行
- 状态恢复
- 下载校验

稳定运行 ✓ / 中文 / Ω

<!-- pagebreak -->

## 第二页复核

PDF_PAGE_TWO_87A4C47_R1_21E4623AA832`);
    expect(completed.record).toMatchObject({ filename: "智罗盘_PDF_稳定性真实验收.pdf",
      sizeBytes: 41022, sha256: "0735b023917b124e175bf943a16e7cd6a2ba55bfbc0e8991b823994c105137a2",
      preview: { sourceFormat: "semantic-document", previewMode: "structured-document",
        pageCount: 2, paragraphCount: 4, headingCount: 5, tableCount: 1, tableCellCount: 9,
        listCount: 1, listItemCount: 3, unorderedListCount: 1, explicitPageBreaks: 1 } });
    const contract = item.repository.getAcceptanceContract(mission.id)!;
    contract.requirements = [
      requirement("REQ_OPERATION", "OPERATION_RESOLUTION"),
      requirement("REQ_ARTIFACT", "ARTIFACT_READY", {
        artifactType: "pdf", filename: completed.record.filename, count: 1,
      }),
    ];
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);

    const candidateFinal = `PDF 文档已生成：${completed.record.filename}`;
    const deterministic = item.verifier.verifyDeterministic(mission.id, item.root, candidateFinal);
    expect(deterministic.structuredArtifactSemanticAuthority).toMatchObject({ artifactId: completed.record.id });
    expect(item.verifier.createResult(mission.id, deterministic,
      createHash("sha256").update(candidateFinal).digest("hex"), {
        status: "FAIL_RECOVERABLE", reasonCode: "explicit_verifier_conflict", gaps: ["semantic mismatch"],
      }).status).toBe("FAIL_RECOVERABLE");
    const outcome = item.completion.begin(mission.id, candidateFinal, item.root);

    expect(outcome.action).toBe("COMPLETE");
    if (outcome.action !== "COMPLETE") throw new Error("bound structured PDF did not complete");
    expect(outcome.result).toMatchObject({ status: "PASS",
      reasonCode: "structured_artifact_semantic_authority" });
    expect(item.repository.getMission(mission.id)?.status).toBe("COMPLETED");
    expect(item.repository.listAttempts(mission.id)
      .filter(value => value.component.startsWith("mission-verifier"))).toHaveLength(0);
    expect(item.repository.listOperations(mission.id)).toHaveLength(1);
    expect(item.database.listArtifacts(item.conversation.id)
      .filter(value => value.status === "ready")).toHaveLength(1);
    expect(service.fileBytes(completed.record).byteLength).toBe(completed.record.sizeBytes!);
  }, 120_000);

  test("R4 exact structured PDF binds explicit page placement and the complete final Markdown", async () => {
    const semanticSource = [
      "# 智罗盘 PDF R4 真实用户旅程",
      "Browser ChatGPT 作为模型 Provider，Codex Harness 作为唯一语义 Agent。",
      "## 输入理解",
      "- 项目：Compass Delta",
      "- 模块数量：3",
      "- 稳定目标：72 hours",
      "## 验证表",
      "| 项目 | 状态 | 证据 |",
      "| --- | --- | --- |",
      "| PDF 输入 | 通过 | P5_PDF_R4_INPUT_MARKER_54D46F8_CF0AC2AC59DB |",
      "| 工具结果 | 通过 | PDF_TOOL_RESULT_54D46F8_R4_CF0AC2AC59DB |",
      "| 重复操作 | 通过 | 0 |",
      "## 持续能力",
      "- 状态恢复",
      "- 单一权威产物",
      "- 下载哈希校验",
      "稳定运行 ✓ / 中文 / Ω",
      "<!-- PAGE_BREAK -->",
      "## 第二页复核",
      "PDF_PAGE_TWO_54D46F8_R4_CF0AC2AC59DB",
    ].join("\n");
    const goal = [
      "当前任务必须恰好一次调用 shell_command 运行 bun test .\\journey-verification.test.ts。",
      "然后生成且只生成一份 PDF 文档，文件名为“智罗盘_PDF_R4_真实用户旅程.pdf”。PDF 必须由以下完整 Markdown 语义文档生成；最终助手回复也必须返回同一份完整 Markdown 语义内容，不得只声称文件已生成，不得添加或省略语义内容：",
      semanticSource,
      "不得修改其他文件；最终 PDF 必须遵循 Workbench 的结构化 PDF 语义文档协议。",
    ].join("\n");
    const item = fixture(goal);
    const mission = item.repository.getMission(item.context.mission.id)!;
    const exactFinal = item.repository.getAcceptanceContract(mission.id)!.requirements
      .find(value => value.type === "FINAL_EXACT");
    expect(exactFinal?.expected).toMatchObject({ content: semanticSource,
      expectedByteLength: Buffer.byteLength(semanticSource) });
    const service = new ArtifactService(item.database, join(item.root, "artifacts"));
    const prepared = service.prepare(item.conversation.id, randomUUID(), "pdf");
    service.bindMission(prepared, mission.id);
    completedOperation(item, "bun test .\\journey-verification.test.ts", 0,
      "PDF_TOOL_RESULT_54D46F8_R4_CF0AC2AC59DB");
    const completed = await service.finishFromAssistant(prepared, semanticSource);
    expect(completed.record.preview).toMatchObject({ pageCount: 2, explicitPageBreaks: 1 });

    const rejected = item.verifier.verifyDeterministic(mission.id, item.root,
      `PDF 文档已生成：${completed.record.filename}`);
    expect(rejected.requirements.find(value => value.type === "FINAL_EXACT")?.status).toBe("FAIL");
    expect(rejected.structuredArtifactSemanticAuthority).toBeUndefined();

    const accepted = item.verifier.verifyDeterministic(mission.id, item.root, semanticSource);
    expect(accepted.requirements.find(value => value.type === "FINAL_EXACT")?.status).toBe("PASS");
    expect(accepted.structuredArtifactSemanticAuthority).toMatchObject({ artifactId: completed.record.id });
    const outcome = item.completion.begin(mission.id, semanticSource, item.root);
    expect(outcome.action).toBe("COMPLETE");
    expect(item.repository.getMission(mission.id)?.status).toBe("COMPLETED");
  }, 120_000);

  test("unbound or inaccurately described structured PDF still requires independent verification", async () => {
    const makePdf = async (bindMission: boolean, candidateFinal: string) => {
      const item = fixture("请生成结构化语义验收 PDF，并提供下载");
      const mission = item.repository.getMission(item.context.mission.id)!;
      const service = new ArtifactService(item.database, join(item.root, "artifacts"));
      const prepared = service.prepare(item.conversation.id, randomUUID(), "pdf");
      if (bindMission) service.bindMission(prepared, mission.id);
      completedOperation(item, "render-structured-pdf", 0, "PDF render completed");
      const completed = await service.finishFromAssistant(prepared, `# 结构化语义验收

## 结论
结构化交付必须绑定真实字节与 Mission。

## 验证
未绑定或不准确的完成文案不得成为权威。`);
      const contract = item.repository.getAcceptanceContract(mission.id)!;
      contract.requirements = [
        requirement("REQ_OPERATION", "OPERATION_RESOLUTION"),
        requirement("REQ_ARTIFACT", "ARTIFACT_READY", {
          artifactType: "pdf", filename: completed.record.filename, count: 1,
        }),
        { ...requirement("REQ_SEMANTIC", "SEMANTIC_COMPLETENESS"), verificationMode: "MODEL_ASSISTED" },
      ];
      item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
      return { item, completed, outcome: item.completion.begin(mission.id,
        candidateFinal.replace("$FILENAME", completed.record.filename), item.root) };
    };

    const unbound = await makePdf(false, "PDF 文档已生成：$FILENAME");
    expect(unbound.outcome.action).toBe("MODEL_VERIFY");
    const inaccurate = await makePdf(true, "任务已完成，正文都在文件里：$FILENAME");
    expect(inaccurate.outcome.action).toBe("MODEL_VERIFY");
    const explicitSemantic = await makePdf(true, "PDF 文档已生成：$FILENAME");
    expect(explicitSemantic.outcome.action).toBe("MODEL_VERIFY");
  }, 120_000);

  test("exact-source Artifact ready gate accepts ordinary Markdown and binds bytes, target, and trusted operation", () => {
    const filename = "P4_REAL_CWD_ACCEPTANCE_7044887_R1.md";
    const goal = `请使用恰好一次 apply_patch 创建 ${filename}，文件内容必须逐字等于下面文档。`;
    const item = fixture(goal);
    const mission = item.repository.getMission(item.context.mission.id)!;
    const sourcePath = join(item.root, filename);
    const source = Buffer.from(`# 智罗盘AI 真实 CWD 验收

## 工作目录
本次唯一产物必须创建在 Workbench 已配置的真实 Windows 工作目录。

## 输入隔离
桌面 Known Folder 中的只读来源目录不得成为工作目录，也不得被读取或修改。

## 执行
Codex Harness 使用一次原生 apply_patch 完成文件变更；Browser ChatGPT 仅提供模型输出。

## 验收
源文件、Artifact Ledger 与下载字节必须完全一致，且不得重复派发、重放或产生第二个副作用。
`, "utf8");
    expect(source.byteLength).toBe(509);
    expect(createHash("sha256").update(source).digest("hex"))
      .toBe("d3be08516dd57863892bac2bac70d7c842cc27a83e3a548ee7c3b0aa18aadb47");
    writeFileSync(sourcePath, source);
    const operation = completedNamedOperation(item, "apply_patch", {
      input: `*** Begin Patch\n*** Add File: ${filename}\n+content\n*** End Patch`,
    }, { success: true, output: "Success. Updated the following files" });
    const contract = item.repository.getAcceptanceContract(mission.id)!;
    contract.requirements = [
      requirement("REQ_FILE", "FILE_EXISTS", { path: sourcePath, resolvedAbsolutePath: sourcePath }),
      requirement("REQ_ARTIFACT", "ARTIFACT_READY", { artifactType: "markdown", count: 1 }),
    ];
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
    const managedPath = join(item.root, "managed-exact.md");
    writeFileSync(managedPath, source);
    const artifactId = randomUUID();
    item.database.createArtifact({
      id: artifactId, conversationId: item.conversation.id, turnId: "exact-turn", type: "markdown",
      filename, absolutePath: managedPath, mimeType: "text/markdown; charset=utf-8",
      lineage: { conversationId: item.conversation.id, turnId: "exact-turn", missionId: mission.id,
        attemptId: operation.attemptId, operationId: operation.id, sourcePath, sourceFilename: filename,
        sourceSizeBytes: source.byteLength, sourceSha256: createHash("sha256").update(source).digest("hex") },
    });
    item.database.updateArtifact(artifactId, {
      status: "ready", verificationStatus: "passed", generator: "exact-source-copy", backend: "exact-source-copy",
      parser: "exact-source-markdown", parserVersion: "1",
      sizeBytes: source.byteLength, sha256: createHash("sha256").update(source).digest("hex"),
    });
    expect(item.verifier.verifyDeterministic(mission.id, item.root).status).toBe("PASS");
    writeFileSync(sourcePath, Buffer.concat([source, Buffer.from("\n")]));
    const failed = item.verifier.verifyDeterministic(mission.id, item.root);
    expect(failed.status).toBe("FAIL_RECOVERABLE");
    expect(failed.gaps.some(value => value.actual.includes("source bytes no longer match"))).toBe(true);
  });

  test("UNKNOWN non-idempotent side effect enters WAITING_USER", () => {
    const item = fixture("perform action"); const mission = item.repository.getMission(item.context.mission.id)!;
    const operation = item.repository.prepareOperation({ missionId: mission.id, stepId: item.context.step.id,
      attemptId: item.context.attempt.id, operationKey: "unsafe", toolName: "shell_command",
      safetyClass: "NON_IDEMPOTENT_SIDE_EFFECT", operationInput: { command: "send-once" } }, mission.fencingToken);
    item.repository.transitionOperation(operation.id, "DISPATCHING", mission.fencingToken);
    item.repository.transitionOperation(operation.id, "UNKNOWN", mission.fencingToken);
    expect(item.verifier.verifyDeterministic(mission.id, item.root).status).toBe("WAITING_USER");
  });

  test("model verifier envelope is nonce-bound, unique, and structured", () => {
    const nonce = verifierNonce();
    expect(parseModelVerifierDecision(`<ZLP_VERIFY nonce="${nonce}">\n<RESULT>PASS</RESULT>\n<REASON_CODE>ok</REASON_CODE>\n<GAPS>NONE</GAPS>\n</ZLP_VERIFY nonce="${nonce}">`, nonce))
      .toEqual({ status: "PASS", reasonCode: "ok", gaps: [] });
    expect(() => parseModelVerifierDecision("PASS", nonce)).toThrow("invalid or non-unique");
  });

  test("structured model-assisted contract extraction can only add bounded semantic requirements", () => {
    const missionId = randomUUID(); const nonce = verifierNonce();
    const contract = createAcceptanceContract({ missionId, originalUserRequest: "分析项目", cwd: process.cwd() });
    const prompt = modelAcceptanceContractPrompt({ nonce, missionId, originalUserRequest: contract.originalUserRequest,
      cwd: process.cwd(), deterministicRequirements: contract.requirements });
    expect(prompt).toContain("DETERMINISTIC_REQUIREMENTS");
    const merged = mergeModelAcceptanceContract(contract,
      `<ZLP_ACCEPTANCE nonce="${nonce}">{"requirements":[{"description":"identify entry and three modules","type":"SEMANTIC_COMPLETENESS","required":true,"verificationMode":"MODEL_ASSISTED"}]}</ZLP_ACCEPTANCE nonce="${nonce}">`, nonce);
    expect(acceptanceContractFromJson(JSON.stringify(merged)).requirements.some(value =>
      value.description === "identify entry and three modules")).toBe(true);
    expect(() => mergeModelAcceptanceContract(contract,
      `<ZLP_ACCEPTANCE nonce="${nonce}">{"requirements":[{"description":"run command","type":"FILE_EXISTS","required":true,"verificationMode":"DETERMINISTIC"}]}</ZLP_ACCEPTANCE nonce="${nonce}">`, nonce)).toThrow("unsupported");
  });

  test("duplicate verifier event is idempotent and stale owner is fenced", () => {
    const item = fixture("simple"); const mission = item.repository.getMission(item.context.mission.id)!;
    const contract = item.repository.getAcceptanceContract(mission.id)!;
    contract.requirements = [];
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
    item.recovery.beginVerification(mission.id, "claim");
    const deterministic = item.verifier.verifyDeterministic(mission.id, item.root);
    const result = item.verifier.createResult(mission.id, deterministic, createHash("sha256").update("claim").digest("hex"));
    item.repository.recordVerificationResult(result, item.context.step.id, mission.fencingToken);
    item.repository.recordVerificationResult(result, item.context.step.id, mission.fencingToken);
    expect(item.repository.listVerificationResults(mission.id)).toHaveLength(1);
    expect(() => item.repository.recordVerificationResult({ ...result, verificationId: randomUUID() }, item.context.step.id,
      mission.fencingToken + 1)).toThrow("fencing");
  });

  test("A/B evidence is preserved and only missing C appears in repair prompt", () => {
    const item = fixture("create A.txt B.txt C.txt"); const mission = item.repository.getMission(item.context.mission.id)!;
    const contract = deterministicContract(mission.id, mission.goal, ["A", "B", "C"].map(name =>
      requirement(`REQ_${name}`, "FILE_EXISTS", { path: join(item.root, `${name}.txt`) })));
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
    writeFileSync(join(item.root, "A.txt"), "A"); writeFileSync(join(item.root, "B.txt"), "B");
    const outcome = item.completion.begin(mission.id, "all done", item.root);
    expect(outcome.action).toBe("REPAIR");
    if (outcome.action === "REPAIR") {
      expect(outcome.result.gaps).toHaveLength(1);
      expect(outcome.prompt).toContain("C.txt");
      expect(outcome.result.gaps[0]?.requirementId).toBe("REQ_C");
    }
  });

  test("restart plan preserves VERIFYING origin and candidate without dispatching business tools", () => {
    const item = fixture("analysis task"); item.recovery.beginVerification(item.context.mission.id, "candidate");
    const mission = item.repository.getMission(item.context.mission.id)!;
    const plan = item.repository.recoverExpiredMission(mission.id, "takeover", 60_000,
      new Date(Date.now() + 120_000));
    expect(plan?.fromStatus).toBe("VERIFYING");
    expect(item.repository.latestCandidateFinal(mission.id)?.text).toBe("candidate");
    expect(item.repository.listOperations(mission.id)).toHaveLength(0);
  });

  test("deterministic repair budget exhaustion becomes terminal instead of USER_CONFIRMATION", () => {
    const item = fixture("create never.txt");
    let outcome = item.completion.begin(item.context.mission.id, "done", item.root);
    for (let index = 0; index < 3 && outcome.action === "REPAIR"; index += 1) {
      outcome = item.completion.begin(item.context.mission.id, "still done", item.root);
    }
    expect(outcome.action).toBe("TERMINAL");
    expect(item.repository.getMission(item.context.mission.id)?.status).toBe("FAILED_TERMINAL");
    if (outcome.action === "TERMINAL") {
      expect(outcome.result.requirements.some(value => value.status === "WAITING_USER")).toBe(false);
      expect(outcome.result.reasonCode).toBe("verification_no_progress");
    }
  });

  test("contract generator is deterministic for identical Mission identity", () => {
    const missionId = randomUUID(); const root = process.cwd(); const createdAt = "2026-08-12T00:00:00.000Z";
    expect(createAcceptanceContract({ missionId, originalUserRequest: "create result.txt", cwd: root, createdAt }))
      .toEqual(createAcceptanceContract({ missionId, originalUserRequest: "create result.txt", cwd: root, createdAt }));
  });

  test("contract captures adjacent Chinese-delimited source targets without swallowing separators", () => {
    const root = process.cwd();
    const contract = createAcceptanceContract({ missionId: randomUUID(), cwd: root,
      originalUserRequest: "在当前隔离目录创建 calculator.py、test_calculator.py 和 README.md，并读回三个文件" });
    const relativeTargets = contract.requirements.filter(value => value.type === "FILE_EXISTS")
      .map(value => value.expected?.relativePath).sort();
    expect(relativeTargets).toEqual(["README.md", "calculator.py", "test_calculator.py"]);
    expect(contract.requirements.filter(value => value.type === "READBACK_CONFIRMED")).toHaveLength(3);
  });

  test("explicit exact final output becomes a deterministic byte-exact requirement", () => {
    const expected = '{"result":"PASS","count":7}';
    const contract = createAcceptanceContract({ missionId: randomUUID(), cwd: process.cwd(),
      originalUserRequest: `修复两个模块。\n最终答案只输出一行合法JSON，结构和值域严格为：\n${expected}` });
    expect(contract.requirements.find(value => value.type === "FINAL_EXACT")?.expected)
      .toMatchObject({ content: expected, expectedByteLength: Buffer.byteLength(expected) });
    expect(contract.requirements.some(value => value.verificationMode === "MODEL_ASSISTED")).toBe(true);
  });

  test("explicit FINAL_EXACT envelope preserves authoritative bytes and fails closed when malformed", () => {
    const expected = ["# 精确结果", "", "中文 / ✓ / Ω", "末尾不得添加换行"].join("\r\n");
    const contract = createAcceptanceContract({ missionId: randomUUID(), cwd: process.cwd(),
      originalUserRequest: [
        "最终回答必须逐字等于下面 FINAL_EXACT 的完整 Markdown。",
        "FINAL_EXACT_BEGIN",
        expected,
        "FINAL_EXACT_END",
      ].join("\r\n") });
    const requirement = contract.requirements.find(value => value.type === "FINAL_EXACT")!;
    expect(requirement.expected).toMatchObject({ content: expected,
      expectedByteLength: Buffer.byteLength(expected),
      expectedBytesSha256: createHash("sha256").update(expected).digest("hex") });
    expect(Buffer.from(String(requirement.expected?.expectedBytesBase64), "base64").toString("utf8")).toBe(expected);

    const withTrailingLineEnding = createAcceptanceContract({ missionId: randomUUID(), cwd: process.cwd(),
      originalUserRequest: "FINAL_EXACT_BEGIN\nvalue\n\nFINAL_EXACT_END" });
    expect(withTrailingLineEnding.requirements.find(value => value.type === "FINAL_EXACT")?.expected?.content)
      .toBe("value\n");

    for (const [goal, reason] of [
      ["FINAL_EXACT_BEGIN\nvalue", "FINAL_EXACT_MARKER_CARDINALITY"],
      ["FINAL_EXACT_END\nvalue\nFINAL_EXACT_BEGIN", "FINAL_EXACT_MARKER_ORDER"],
      ["FINAL_EXACT_BEGIN\nFINAL_EXACT_END", "FINAL_EXACT_EMPTY"],
      ["FINAL_EXACT_BEGIN\none\nFINAL_EXACT_BEGIN\ntwo\nFINAL_EXACT_END", "FINAL_EXACT_MARKER_CARDINALITY"],
    ] as const) {
      const malformed = createAcceptanceContract({ missionId: randomUUID(), cwd: process.cwd(),
        originalUserRequest: goal });
      const exact = malformed.requirements.find(value => value.type === "FINAL_EXACT")!;
      expect(exact.expected).toMatchObject({ contractError: reason,
        expectedBytesSource: "USER_REQUEST_LITERAL_BLOCK" });
      expect(exact.expected?.expectedBytesBase64).toBeUndefined();
    }

    const item = fixture("placeholder");
    const mission = item.repository.getMission(item.context.mission.id)!;
    const malformed = createAcceptanceContract({ missionId: mission.id, cwd: item.root,
      originalUserRequest: "FINAL_EXACT_BEGIN\nclaimed complete" });
    malformed.requirements = malformed.requirements.filter(value => value.type !== "SEMANTIC_COMPLETENESS");
    item.repository.setAcceptanceContract(mission.id, malformed, mission.fencingToken);
    const rejected = item.verifier.verifyDeterministic(mission.id, item.root, "claimed complete");
    expect(rejected.requirements.find(value => value.type === "FINAL_EXACT")?.status).toBe("FAIL");
    expect(rejected.candidateClaimMismatchCount).toBe(1);
  });

  test("frozen R6 FINAL_EXACT envelope becomes the fourth deterministic acceptance gate", () => {
    const expected = [
      "# 智罗盘 PDF R6 真实用户旅程",
      "Browser ChatGPT 作为模型 Provider，Codex Harness 作为唯一语义 Agent。",
      "## 输入理解",
      "- 项目：Compass Delta",
      "- 模块数量：3",
      "- 稳定目标：72 hours",
      "## 验证表",
      "| 项目 | 状态 | 证据 |",
      "| --- | --- | --- |",
      "| PDF 输入 | 通过 | P5_PDF_R6_INPUT_MARKER_593A117_DD93EFA8AE5B |",
      "| 工具结果 | 通过 | PDF_TOOL_RESULT_593A117_R6_DD93EFA8AE5B |",
      "| 重复操作 | 通过 | 0 |",
      "## 持续能力",
      "- 状态恢复",
      "- 单一权威产物",
      "- 下载哈希校验",
      "稳定运行 ✓ / 中文 / Ω",
      "<!-- PAGE_BREAK -->",
      "## 第二页复核",
      "PDF_PAGE_TWO_593A117_R6_DD93EFA8AE5B",
    ].join("\n");
    const prompt = [
      "读取附件 PDF，完成一个严格、最小且无业务副作用的真实任务。你必须：",
      "1. 恰好一次使用 shell_command，在当前隔离工作目录运行且只运行 bun test .\\journey-verification.test.ts。此命令需要明确审批；获得 Tool Result 成功后不得再调用任何工具。",
      "2. 根据附件内容输出唯一一个两页 PDF Artifact，文件名必须恰好为“智罗盘_PDF_R6_真实用户旅程.pdf”，不得输出其他 Artifact 或文件。",
      "3. PDF 第一页必须包含项目 Compass Delta、模块数量 3、稳定目标 72 hours、输入证据 P5_PDF_R6_INPUT_MARKER_593A117_DD93EFA8AE5B、工具证据 PDF_TOOL_RESULT_593A117_R6_DD93EFA8AE5B、重复操作 0、Browser ChatGPT 作为模型 Provider、Codex Harness 作为唯一语义 Agent。",
      "4. 在下面 FINAL_EXACT 文本中的 <!-- PAGE_BREAK --> 处生成唯一显式分页；该标记不得作为可见正文渲染。第二页必须包含 PDF_PAGE_TWO_593A117_R6_DD93EFA8AE5B。PDF 必须恰好两页，包含可提取中文、Unicode、表格语义与嵌入字体/ToUnicode。",
      "5. 所有工作完成后，最终回答必须逐字等于下面 FINAL_EXACT 的完整 Markdown：不得代码块、不得前后说明、不得增加或删除任何字符、空格、空行或换行；末尾不得添加换行。",
      "",
      "FINAL_EXACT_BEGIN",
      expected,
      "FINAL_EXACT_END",
    ].join("\n");
    const contract = createAcceptanceContract({ missionId: randomUUID(), cwd: process.cwd(),
      originalUserRequest: prompt });
    const exact = contract.requirements.find(value => value.type === "FINAL_EXACT")!;
    expect(contract.requirements.map(value => value.type)).toContain("FINAL_EXACT");
    expect(exact.expected).toMatchObject({ content: expected, expectedByteLength: 615,
      expectedBytesSha256: "2acaedc4a1c445eea5b8c9032e87952b384e7acbfda5ddfe748dc469b8948985" });
  });

  test("deterministic verifier blocks prose when the user required an exact final", () => {
    const item = fixture("placeholder"); const mission = item.repository.getMission(item.context.mission.id)!;
    const expected = '{"result":"PASS","count":7}';
    const contract = createAcceptanceContract({ missionId: mission.id, cwd: item.root,
      originalUserRequest: `Final answer only; return exactly:\n${expected}` });
    contract.requirements = contract.requirements.filter(value => value.type !== "SEMANTIC_COMPLETENESS");
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
    const rejected = item.verifier.verifyDeterministic(mission.id, item.root, "Implemented the requested fixes.");
    expect(rejected.requirements.find(value => value.type === "FINAL_EXACT")?.status).toBe("FAIL");
    expect(rejected.candidateClaimMismatchCount).toBe(1);
    expect(item.repository.listCheckpoints(mission.id).some(checkpoint =>
      (checkpoint.state as { missionEvent?: string; mismatchType?: string }).missionEvent === "MISSION_FALSE_SUCCESS_PREVENTED"
      && (checkpoint.state as { mismatchType?: string }).mismatchType === "FINAL_EXACT")).toBe(true);
    const accepted = item.verifier.verifyDeterministic(mission.id, item.root, expected);
    expect(accepted.requirements.find(value => value.type === "FINAL_EXACT")?.status).toBe("PASS");
    expect(accepted.status).toBe("PASS");
  });

  test("deterministic verifier requires explicit final markers as exact lines", () => {
    const item = fixture("placeholder"); const mission = item.repository.getMission(item.context.mission.id)!;
    const contract = createAcceptanceContract({ missionId: mission.id, cwd: item.root,
      originalUserRequest: [
        "最终回复必须逐条包含以下验收标记，每项各占一行：",
        "same_thread=true",
        "FALSE_SUCCESS=0",
      ].join("\n") });
    contract.requirements = contract.requirements.filter(value => value.type !== "SEMANTIC_COMPLETENESS");
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);

    const rejected = item.verifier.verifyDeterministic(mission.id, item.root,
      "same_thread=true-ish\nFALSE_SUCCESS=0");
    expect(rejected.requirements.find(value => value.type === "FINAL_CONTAINS"
      && value.expected?.content === "same_thread=true")?.status).toBe("FAIL");
    expect(rejected.candidateClaimMismatchCount).toBe(1);
    const modelCannotWaive = item.verifier.createResult(mission.id, rejected,
      createHash("sha256").update("same_thread=true-ish\nFALSE_SUCCESS=0").digest("hex"),
      { status: "PASS", reasonCode: "model_claimed_pass", gaps: [] });
    expect(modelCannotWaive.status).toBe("FAIL_RECOVERABLE");
    expect(modelCannotWaive.requirements.find(value => value.type === "FINAL_CONTAINS"
      && value.expected?.content === "same_thread=true")?.status).toBe("FAIL");
    expect(item.repository.listCheckpoints(mission.id).some(checkpoint =>
      (checkpoint.state as { missionEvent?: string; mismatchType?: string }).missionEvent === "MISSION_FALSE_SUCCESS_PREVENTED"
      && (checkpoint.state as { mismatchType?: string }).mismatchType === "FINAL_CONTAINS")).toBe(true);

    const accepted = item.verifier.verifyDeterministic(mission.id, item.root,
      "same_thread=true\nFALSE_SUCCESS=0");
    expect(accepted.requirements.filter(value => value.type === "FINAL_CONTAINS")
      .every(value => value.status === "PASS")).toBe(true);
    expect(accepted.status).toBe("PASS");
  });

  test("Chinese exact-content phrase excludes grammar particles from expected bytes", () => {
    const contract = createAcceptanceContract({ missionId: randomUUID(),
      originalUserRequest: "创建 result.txt，内容必须为 VERIFY_ME_20260812，并读回确认", cwd: process.cwd() });
    expect(contract.requirements.find(value => value.type === "FILE_EXACT")?.expected?.content).toBe("VERIFY_ME_20260812");
  });

  test("redirected Desktop Known Folder is resolved instead of USERPROFILE or cwd", () => {
    const redirected = join("F:\\onedrive", "桌面");
    const contract = createAcceptanceContract({ missionId: randomUUID(), cwd: "C:\\Users\\PC",
      originalUserRequest: "在桌面创建 phase5.txt，文件内容必须完全等于 DESKTOP_OK，必须重新读取确认",
      knownFolder: name => { expect(name).toBe("Desktop"); return redirected; } });
    const file = contract.requirements.find(value => value.type === "FILE_EXISTS")!;
    const exact = contract.requirements.find(value => value.type === "FILE_EXACT")!;
    const readback = contract.requirements.find(value => value.type === "READBACK_CONFIRMED")!;
    expect(file.expected).toMatchObject({ locationKind: "WINDOWS_KNOWN_FOLDER", knownFolder: "DESKTOP",
      resolvedAbsolutePath: join(redirected, "phase5.txt"),
      canonicalTargetId: "windows-known-folder:desktop/phase5.txt" });
    expect(exact.expected).toMatchObject({ path: join(redirected, "phase5.txt"), content: "DESKTOP_OK",
      targetRef: file.requirementId });
    expect(readback.expected).toMatchObject({ path: join(redirected, "phase5.txt"), content: "DESKTOP_OK",
      targetRef: file.requirementId });
  });

  test("quoted Desktop and multiline exact value preserve the intended content", () => {
    const redirected = join("F:\\onedrive", "桌面");
    const contract = createAcceptanceContract({ missionId: randomUUID(), cwd: "C:\\Users\\PC",
      originalUserRequest: "在“桌面”创建 phase5.txt\n\n文件最终内容必须完全等于：\n\nPHASE5_VERIFIER_USER_ACCEPTANCE_OK\n\n必须重新读取。",
      knownFolder: () => redirected });
    expect(contract.requirements.find(value => value.type === "FILE_EXACT")?.expected)
      .toMatchObject({ path: join(redirected, "phase5.txt"), content: "PHASE5_VERIFIER_USER_ACCEPTANCE_OK" });
  });

  test("modified Windows Desktop wording keeps one durable canonical target", () => {
    const desktop = "F:\\onedrive\\桌面"; const cwd = "C:\\Users\\PC";
    const goal = "在真正的 Windows“桌面”创建一个全新的文件：\nphase5_user_retest.txt\n文件内容必须完全等于：\nRETEST_OK\n必须重新读取";
    const contract = createAcceptanceContract({ missionId: randomUUID(), cwd, originalUserRequest: goal,
      knownFolder: () => desktop });
    expect(contract.targets).toEqual([{ canonicalTargetId: "windows-known-folder:desktop/phase5_user_retest.txt",
      locationKind: "WINDOWS_KNOWN_FOLDER", knownFolder: "DESKTOP", relativePath: "phase5_user_retest.txt",
      resolvedAbsolutePath: join(desktop, "phase5_user_retest.txt") }]);
    const targetIds = contract.requirements.filter(value => ["FILE_EXISTS", "FILE_EXACT", "READBACK_CONFIRMED"].includes(value.type))
      .map(value => value.expected?.canonicalTargetId);
    expect(new Set(targetIds)).toEqual(new Set(["windows-known-folder:desktop/phase5_user_retest.txt"]));
    expect(contract.requirements.some(value => value.expected?.path === join(cwd, "phase5_user_retest.txt"))).toBe(false);
  });

  test("negative absolute path becomes FILE_ABSENT instead of an impossible positive requirement", () => {
    const filename = "phase5_canonical.txt"; const desktop = "F:\\onedrive\\桌面"; const cwd = "C:\\Users\\PC";
    const contract = createAcceptanceContract({ missionId: randomUUID(), cwd,
      originalUserRequest: `在真正 Windows Desktop Known Folder 创建 ${filename}。\n当前工作目录 ${cwd} 不是桌面。\n不得在 ${cwd}\\${filename} 创建同名文件。\n文件内容必须 byte-exact 等于：\n\nPASS\n\n禁止创建：\n\n${cwd}\\${filename}`,
      knownFolder: () => desktop });
    expect(contract.requirements.filter(value => value.type === "FILE_EXISTS")).toHaveLength(1);
    expect(contract.requirements.find(value => value.type === "FILE_EXISTS")?.expected?.path).toBe(join(desktop, filename));
    expect(contract.requirements.find(value => value.type === "FILE_EXACT")?.expected?.content).toBe("PASS");
    expect(contract.requirements.find(value => value.type === "FILE_ABSENT")?.expected?.path).toBe(join(cwd, filename));
    expect(contract.requirements.some(value => value.type === "READBACK_CONFIRMED"
      && value.expected?.path === join(cwd, filename))).toBe(false);
  });

  test("file negation grammar preserves polarity without deriving positive requirements", () => {
    const cwd = "C:\\Users\\PC";
    const cases = [
      `C:\\x\\must_not_exist.txt 必须不存在`,
      `不要创建 C:\\x\\do_not_create.txt`,
      `不得在 C:\\x\\same_name.txt 创建同名文件`,
      `禁止写入 C:\\x\\forbidden_write.txt`,
      `C:\\x\\english_absent.txt must not exist`,
      `do not create C:\\x\\english_create.txt`,
      `必须确认下面错误位置不存在同名文件：\nC:\\x\\confirmed_absent.txt`,
    ];
    for (const [index, goal] of cases.entries()) {
      const contract = createAcceptanceContract({ missionId: `negative-${index}`, cwd, originalUserRequest: goal });
      const fileRequirements = contract.requirements.filter(value => value.expected?.canonicalTargetId);
      expect(fileRequirements).toHaveLength(1);
      expect(fileRequirements[0]).toMatchObject({ type: "FILE_ABSENT", polarity: "NEGATIVE",
        required: true, verificationMode: "DETERMINISTIC" });
      expect(fileRequirements.some(value => ["FILE_EXISTS", "FILE_EXACT", "READBACK_CONFIRMED"].includes(value.type))).toBe(false);
    }
    for (const goal of ["C:\\x\\present.txt 必须存在", "创建 C:\\x\\created.txt"]) {
      const contract = createAcceptanceContract({ missionId: randomUUID(), cwd, originalUserRequest: goal });
      expect(contract.requirements.find(value => value.type === "FILE_EXISTS"))
        .toMatchObject({ polarity: "POSITIVE" });
      expect(contract.requirements.some(value => value.type === "FILE_ABSENT")).toBe(false);
    }
  });

  test("read-only and guaranteed-missing filename references never become positive output requirements", () => {
    const requests = [
      "先真实尝试读取当前仓库中保证不存在的文件 ZLP_PARITY_MISSING_1234.txt，并读取真实非零 Tool Result。不要修改文件。",
      "Safely attempt to read the guaranteed-missing file parity-missing.txt, then inspect repository status. Do not modify files.",
      "读取已有 config.json 并总结内容，只读，不要修改任何文件。",
    ];
    for (const [index, originalUserRequest] of requests.entries()) {
      const contract = createAcceptanceContract({ missionId: `read-only-${index}`, cwd: process.cwd(), originalUserRequest });
      expect(contract.requirements.some(requirement =>
        ["FILE_EXISTS", "FILE_EXACT", "READBACK_CONFIRMED"].includes(requirement.type))).toBe(false);
      expect(contract.targets ?? []).toHaveLength(0);
    }
    const explicitCreate = createAcceptanceContract({ missionId: "positive-create", cwd: process.cwd(),
      originalUserRequest: "创建 result.txt，内容必须为 OK" });
    expect(explicitCreate.requirements.some(requirement => requirement.type === "FILE_EXISTS")).toBe(true);
  });

  test("negated confirmation language never creates a USER_CONFIRMATION requirement", () => {
    const requests = [
      "收到真实 stderr 后，不得请求用户确认，必须在同一 thread 自主纠错。",
      "无需用户确认，安全失败后继续读取 recovery.txt。",
      "禁止等待本人验收，完成只读检查后直接总结。",
      "Do not ask the user for confirmation after the safe read failure.",
      "Continue without user confirmation and report the read-only result.",
    ];
    for (const [index, originalUserRequest] of requests.entries()) {
      const contract = createAcceptanceContract({ missionId: `negative-confirmation-${index}`,
        cwd: process.cwd(), originalUserRequest });
      expect(contract.requirements.some(requirement => requirement.type === "USER_CONFIRMATION")).toBe(false);
    }
    for (const [index, originalUserRequest] of [
      "完成后等待用户确认。",
      "必须由本人验收后才能继续。",
      "User confirmation is required before completion.",
    ].entries()) {
      const contract = createAcceptanceContract({ missionId: `positive-confirmation-${index}`,
        cwd: process.cwd(), originalUserRequest });
      expect(contract.requirements.some(requirement => requirement.type === "USER_CONFIRMATION")).toBe(true);
    }
  });

  test("mixed Desktop positive and CWD negative target never cross polarity", () => {
    const filename = "phase5_mixed_polarity.txt";
    const desktop = "F:\\onedrive\\桌面"; const cwd = "C:\\Users\\PC";
    const cwdPath = join(cwd, filename);
    const contract = createAcceptanceContract({ missionId: randomUUID(), cwd, knownFolder: () => desktop,
      originalUserRequest: `在 Windows Desktop Known Folder 创建 ${filename}。文件内容必须 byte-exact 等于：\nMIXED_OK\n创建后必须重新读取。\n${cwdPath} 必须不存在。` });
    const desktopRequirements = contract.requirements.filter(value => value.expected?.canonicalTargetId
      === `windows-known-folder:desktop/${filename}`);
    expect(desktopRequirements.map(value => value.type).sort())
      .toEqual(["FILE_EXACT", "FILE_EXISTS", "READBACK_CONFIRMED"]);
    expect(desktopRequirements.every(value => value.polarity === "POSITIVE")).toBe(true);
    const cwdRequirements = contract.requirements.filter(value => value.expected?.resolvedAbsolutePath === cwdPath);
    expect(cwdRequirements).toHaveLength(1);
    expect(cwdRequirements[0]).toMatchObject({ type: "FILE_ABSENT", polarity: "NEGATIVE" });
    const restored = acceptanceContractFromJson(JSON.stringify(contract));
    expect(restored.requirements.find(value => value.type === "FILE_ABSENT")?.polarity).toBe("NEGATIVE");
  });

  test("directory-only forbidden same-name wording derives one FILE_ABSENT target", () => {
    const filename = "phase5_forbidden_sibling.txt"; const cwd = "C:\\Users\\PC";
    const contract = createAcceptanceContract({ missionId: randomUUID(), cwd, knownFolder: () => "F:\\desktop",
      originalUserRequest: `在 Desktop 创建 ${filename}。不得在 ${cwd} 创建同名文件。` });
    expect(contract.requirements.filter(value => value.type === "FILE_ABSENT")).toHaveLength(1);
    expect(contract.requirements.find(value => value.type === "FILE_ABSENT")?.expected?.path).toBe(join(cwd, filename));
  });

  test("direct deterministic harness closes exact bytes, readback operation, and forbidden sibling in one round", () => {
    const item = fixture("placeholder"); const mission = item.repository.getMission(item.context.mission.id)!;
    const filename = `closure_${randomUUID()}.txt`; const desktopPath = join(item.root, filename);
    const cwdPath = join("C:\\Users\\PC", filename);
    const goal = `在真正 Windows Desktop Known Folder 创建 ${filename}，内容必须 byte-exact 等于：\nDIRECT_PASS\n必须重新读取。禁止在 ${cwdPath} 创建同名文件。`;
    const contract = createAcceptanceContract({ missionId: mission.id, originalUserRequest: goal,
      cwd: "C:\\Users\\PC", knownFolder: () => item.root });
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
    writeFileSync(desktopPath, "DIRECT_PASS");
    completedOperation(item, `[System.IO.File]::ReadAllBytes('${desktopPath}')`);
    const verified = item.verifier.verifyDeterministic(mission.id, "C:\\Users\\PC");
    expect(verified.status).toBe("PASS");
    expect(verified.gaps).toHaveLength(0);
    expect(item.repository.listVerificationResults(mission.id)).toHaveLength(0);
    for (const type of ["FILE_EXISTS", "FILE_EXACT", "READBACK_CONFIRMED", "FILE_ABSENT"]) {
      expect(verified.requirements.find(value => value.type === type)?.status).toBe("PASS");
    }
    const exactEvidence = verified.evidence.find(value => value.kind === "FILE_CONTENT_EXACT")!;
    expect(exactEvidence).toMatchObject({ exact: true, actualLength: 11, expectedLength: 11,
      sha256: exactEvidence.expectedSha256 });
    expect(verified.evidence.find(value => value.kind === "FILE_READBACK_OPERATION")?.sourceId).toBeTruthy();
    expect(verified.evidence.find(value => value.kind === "FORBIDDEN_TARGET_ABSENT")?.exists).toBe(false);
    expect(existsSync(cwdPath)).toBe(false);
  });

  test("an existing forbidden target waits for the user instead of being auto-deleted", () => {
    const item = fixture("placeholder"); const mission = item.repository.getMission(item.context.mission.id)!;
    const path = join(item.root, "forbidden.txt"); writeFileSync(path, "user data");
    const contract = deterministicContract(mission.id, "forbidden target", [requirement("REQ_ABSENT", "FILE_ABSENT", { path })]);
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
    const verified = item.verifier.verifyDeterministic(mission.id, item.root);
    expect(verified.status).toBe("WAITING_USER");
    expect(readFileSync(path, "utf8")).toBe("user data");
    expect(item.repository.listOperations(mission.id)).toHaveLength(0);
  });

  test("READBACK requires one successful canonical read operation and rejects failed or node commands", () => {
    const item = fixture("placeholder"); const mission = item.repository.getMission(item.context.mission.id)!;
    const path = join(item.root, "readback.txt");
    const contract = createAcceptanceContract({ missionId: mission.id, originalUserRequest:
      "在桌面创建 readback.txt，内容必须完全等于 OK，必须重新读取", cwd: item.root, knownFolder: () => item.root });
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken); writeFileSync(path, "OK");
    expect(item.verifier.verifyDeterministic(mission.id, item.root).requirements
      .find(value => value.type === "READBACK_CONFIRMED")?.status).toBe("FAIL");
    completedOperation(item, `node -e "require('fs').readFileSync('${path}')"`, 0);
    completedOperation(item, `[IO.File]::ReadAllBytes('${path}')`, 1);
    expect(item.verifier.verifyDeterministic(mission.id, item.root).requirements
      .find(value => value.type === "READBACK_CONFIRMED")?.status).toBe("FAIL");
    completedOperation(item, `[IO.File]::ReadAllBytes('${path}')`, 0);
    expect(item.verifier.verifyDeterministic(mission.id, item.root).requirements
      .find(value => value.type === "READBACK_CONFIRMED")?.status).toBe("PASS");
  });

  test("READBACK conservatively resolves CWD-relative literals and ordered PowerShell variable bindings", () => {
    const makeItem = (filename: string) => {
      const item = fixture("placeholder"); const mission = item.repository.getMission(item.context.mission.id)!;
      const contract = createAcceptanceContract({ missionId: mission.id,
        originalUserRequest: `创建 ${filename}，内容必须完全等于 OK，必须重新读取`, cwd: item.root });
      item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
      writeFileSync(join(item.root, filename), "OK");
      return item;
    };
    const status = (item: ReturnType<typeof fixture>) => item.verifier.verifyDeterministic(item.context.mission.id, item.root)
      .requirements.find(value => value.type === "READBACK_CONFIRMED")?.status;

    const direct = makeItem("direct-relative.txt");
    completedOperation(direct, "Get-Content -LiteralPath '.\\direct-relative.txt'", 0, "OK");
    expect(status(direct)).toBe("PASS");

    const variable = makeItem("variable-relative.txt");
    completedOperation(variable,
      "$p='.\\variable-relative.txt'; Get-Content -LiteralPath $p; (Get-Item -LiteralPath $p).Length", 0, "OK\n2");
    expect(status(variable)).toBe("PASS");

    const reassigned = makeItem("reassigned-relative.txt");
    completedOperation(reassigned,
      "$p='.\\reassigned-relative.txt'; $p='.\\other.txt'; Get-Content -LiteralPath $p", 0, "OTHER");
    expect(status(reassigned)).toBe("FAIL");

    const assignedAfterRead = makeItem("late-relative.txt");
    completedOperation(assignedAfterRead,
      "Get-Content -LiteralPath $p; $p='.\\late-relative.txt'", 0, "UNRELATED");
    expect(status(assignedAfterRead)).toBe("FAIL");

    const importedCsv = makeItem("import-relative.csv");
    completedOperation(importedCsv,
      "Import-Csv -LiteralPath '.\\import-relative.csv' | ConvertTo-Json -Compress", 0,
      '[{"value":"OK"}]');
    expect(status(importedCsv)).toBe("PASS");
  });

  test("READBACK binds an initial Join-Path Get-Location read to the durable tool workdir", () => {
    const cases: Array<{ command: string; expected: "PASS" | "FAIL";
      workdir?: "other" | "missing" | "relative"; exitCode?: number; output?: string }> = [
      { command: "$p = Join-Path (Get-Location) 'joined.txt'; $bytes = [System.IO.File]::ReadAllBytes($p); Write-Output $bytes.Length", expected: "PASS" },
      { command: '$P = Join-Path -Path (Get-Location) -ChildPath "./joined.txt"; [IO.File]::ReadAllText($p)', expected: "PASS" },
      { command: "$p = Join-Path (Get-Location) 'joined.txt'; $text = [System.IO.File]::ReadAllText($p, [System.Text.Encoding]::UTF8); Write-Output $text", expected: "PASS" },
      { command: "$P = Join-Path (Get-Location) 'joined.txt'; [IO.File]::ReadAllText($p, [Text.Encoding]::UTF8)", expected: "PASS" },
      { command: "$p = Join-Path (Get-Location) 'joined.txt'; [IO.File]::ReadAllBytes($p, [Text.Encoding]::UTF8)", expected: "FAIL" },
      { command: "$p = Join-Path (Get-Location) 'joined.txt'; [IO.File]::ReadAllText($p, $encoding)", expected: "FAIL" },
      { command: "$p = Join-Path (Get-Location) 'joined.txt'; [IO.File]::ReadAllText($p, [Text.Encoding]::GetEncoding('utf8'))", expected: "FAIL" },
      { command: "$p = Join-Path (Get-Location) 'joined.txt'; [IO.File]::ReadAllText($p, [Text.Encoding]::UTF8.Clone())", expected: "FAIL" },
      { command: "$p = Join-Path (Get-Location) 'joined.txt'; [IO.File]::ReadAllBytes($p)", workdir: "other", expected: "FAIL" },
      { command: "$p = Join-Path (Get-Location) 'joined.txt'; [IO.File]::ReadAllBytes($p)", workdir: "missing", expected: "FAIL" },
      { command: "$p = Join-Path (Get-Location) 'joined.txt'; [IO.File]::ReadAllBytes($p)", workdir: "relative", expected: "FAIL" },
      { command: "$p = Join-Path (Get-Location) 'joined.txt'; $p = Get-OtherPath; [IO.File]::ReadAllBytes($p)", expected: "FAIL" },
      { command: "$p = Join-Path (Get-Location) 'joined.txt'; Set-Location '..'; [IO.File]::ReadAllBytes($p)", expected: "FAIL" },
      { command: "Set-Location '..'; $p = Join-Path (Get-Location) 'joined.txt'; [IO.File]::ReadAllBytes($p)", expected: "FAIL" },
      { command: "$p = Join-Path (Get-Location) '../joined.txt'; [IO.File]::ReadAllBytes($p)", expected: "FAIL" },
      { command: '$p = Join-Path (Get-Location) "$env:FILE"; [IO.File]::ReadAllBytes($p)', expected: "FAIL" },
      { command: "$p = Join-Path (Get-Location) 'joined.txt'; Write-Output '[IO.File]::ReadAllBytes($p)'", expected: "FAIL" },
      { command: "if ($false) { $p = Join-Path (Get-Location) 'joined.txt'; [IO.File]::ReadAllBytes($p) }", expected: "FAIL" },
      { command: "$p = Join-Path (Get-Location) 'joined.txt'; [IO.File]::ReadAllBytes($other)", expected: "FAIL" },
      { command: "$p = Join-Path (Get-Location) 'joined.txt'; [IO.File]::ReadAllBytes($p)", exitCode: 1, expected: "FAIL" },
      { command: "$p = Join-Path (Get-Location) 'joined.txt'; [IO.File]::ReadAllBytes($p)", output: "ItemNotFoundException", expected: "FAIL" },
    ];
    for (const sample of cases) {
      const item = fixture("创建 joined.txt，内容必须完全等于 OK，必须重新读取");
      writeFileSync(join(item.root, "joined.txt"), "OK");
      const workdir = sample.workdir === "missing" ? undefined : sample.workdir === "relative" ? "."
        : sample.workdir === "other" ? join(item.root, "other") : item.root;
      const operation = completedNamedOperation(item, "shell_command", { command: sample.command, workdir },
        { exitCode: sample.exitCode ?? 0, output: sample.output ?? "OK" });
      const result = item.verifier.verifyDeterministic(item.context.mission.id, item.root);
      expect({ command: sample.command, workdir: sample.workdir, exitCode: sample.exitCode, output: sample.output,
        status: result.requirements.find(value => value.type === "READBACK_CONFIRMED")?.status })
        .toEqual({ command: sample.command, workdir: sample.workdir, exitCode: sample.exitCode, output: sample.output,
          status: sample.expected });
      if (sample.expected === "PASS") {
        expect(result.evidence.find(value => value.kind === "FILE_READBACK_OPERATION")?.sourceId).toBe(operation.id);
      }
    }
  });

  test("every required deterministic requirement type has a closure evaluator", () => {
    expect(MISSION_VERIFIER_CLOSURE_TYPES).toEqual(DETERMINISTIC_REQUIREMENT_TYPES);
    const contract = deterministicContract(randomUUID(), "unsupported", [requirement("REQ_DEAD", "DEAD_REQUIREMENT")]);
    expect(() => acceptanceContractFromJson(JSON.stringify(contract))).toThrow("without a closure evaluator");
  });

  test("verification gaps expose requirement identity, type, target, and reason", () => {
    const item = fixture("create missing.txt");
    const outcome = item.completion.begin(item.context.mission.id, "done", item.root);
    expect(outcome.action).toBe("REPAIR");
    if (outcome.action !== "REPAIR") throw new Error("expected repair");
    const rendered = formatVerificationGap(outcome.result.gaps[0]!);
    expect(rendered).toContain(outcome.result.gaps[0]!.requirementId);
    expect(rendered).toContain("FILE_EXISTS");
    expect(rendered).toContain(join(item.root, "missing.txt"));
    expect(rendered).not.toBe("- missing");
  });

  test("same gaps without new evidence terminate legally without a verification spin", () => {
    const item = fixture("create spin.txt");
    const first = item.completion.begin(item.context.mission.id, "done", item.root);
    expect(first.action).toBe("REPAIR");
    const second = item.completion.begin(item.context.mission.id, "still done", item.root);
    expect(second.action).toBe("TERMINAL");
    if (second.action === "TERMINAL") expect(second.result.reasonCode).toBe("verification_no_progress");
    expect(item.repository.listAttempts(item.context.mission.id).filter(value => value.component === "verify-gap-repair"))
      .toHaveLength(1);
    expect(item.repository.getMission(item.context.mission.id)?.status).toBe("FAILED_TERMINAL");
  });

  test("explicit user-profile path is not rewritten to Desktop", () => {
    const path = "C:\\Users\\PC\\phase5.txt";
    const contract = createAcceptanceContract({ missionId: randomUUID(), cwd: process.cwd(),
      originalUserRequest: `在 ${path} 创建文件`, knownFolder: () => { throw new Error("must not resolve Desktop"); } });
    expect(contract.requirements.find(value => value.type === "FILE_EXISTS")?.expected?.path).toBe(path);
  });

  test("FILE_EXISTS, FILE_EXACT, and READBACK bind deterministic evidence and survive restart", () => {
    const item = fixture("placeholder"); const mission = item.repository.getMission(item.context.mission.id)!;
    const path = join(item.root, "desktop-file.txt");
    const contract = createAcceptanceContract({ missionId: mission.id, cwd: item.root,
      originalUserRequest: "在桌面创建 desktop-file.txt，文件内容必须完全等于 BYTE_OK，必须重新读取确认",
      knownFolder: () => item.root });
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
    writeFileSync(path, "BYTE_OK");
    completedOperation(item, `[IO.File]::ReadAllBytes('${path}')`);
    const first = new MissionVerifier(item.repository, undefined, () => item.root).verifyDeterministic(mission.id, item.root);
    expect(first.status).toBe("PASS");
    for (const type of ["FILE_EXISTS", "FILE_EXACT", "READBACK_CONFIRMED"]) {
      const verified = first.requirements.find(value => value.type === type)!;
      expect(verified.status).toBe("PASS");
      expect(verified.evidenceRefs).toHaveLength(1);
      expect(first.evidence.find(value => value.evidenceId === verified.evidenceRefs[0])?.requirementId)
        .toBe(verified.requirementId);
    }
    const ids = contract.requirements.map(value => value.requirementId);
    const reopened = new MissionVerifier(new MissionRepository(item.database), undefined, () => item.root)
      .verifyDeterministic(mission.id, item.root);
    expect(reopened.status).toBe("PASS");
    expect(reopened.contract.requirements.map(value => value.requirementId)).toEqual(ids);
    expect(reopened.contract.requirements.filter(value => ["FILE_EXISTS", "FILE_EXACT", "READBACK_CONFIRMED"].includes(value.type))
      .every(value => value.status === "PASS" && value.evidenceRefs.length === 1)).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("BYTE_OK");
  });

  test("canonical target identity is immutable while verification status may persist", () => {
    const item = fixture("placeholder"); const mission = item.repository.getMission(item.context.mission.id)!;
    const contract = createAcceptanceContract({ missionId: mission.id, cwd: "C:\\Users\\PC",
      originalUserRequest: "在真正的 Windows 桌面创建 immutable.txt，内容必须完全等于 OK，重新读取",
      knownFolder: () => item.root });
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
    const changed = structuredClone(contract);
    changed.targets![0]!.resolvedAbsolutePath = join("C:\\Users\\PC", "immutable.txt");
    expect(() => item.repository.updateAcceptanceContractVerification(mission.id, changed, mission.fencingToken))
      .toThrow("target identity changed");
    expect(item.repository.getAcceptanceContract(mission.id)?.targets).toEqual(contract.targets);
  });

  test("Known Folder target survives repository and verifier restart before repair", () => {
    const item = fixture("placeholder"); const mission = item.repository.getMission(item.context.mission.id)!;
    const desktopPath = join(item.root, "restart-target.txt");
    const contract = createAcceptanceContract({ missionId: mission.id, cwd: "C:\\Users\\PC",
      originalUserRequest: "在真正的 Windows 桌面创建 restart-target.txt，内容必须完全等于 RESTART_OK，重新读取",
      knownFolder: () => item.root });
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
    const restartedRepository = new MissionRepository(item.database);
    const restartedRecovery = new PostToolRecoveryCoordinator(restartedRepository,
      { instanceId: "phase5-owner", leaseMs: 60_000 });
    const restartedCompletion = new MissionCompletionCoordinator(restartedRecovery,
      new MissionVerifier(restartedRepository, undefined, () => item.root));
    const outcome = restartedCompletion.begin(mission.id, "done", "C:\\Users\\PC");
    expect(outcome.action).toBe("REPAIR");
    if (outcome.action !== "REPAIR") throw new Error("expected repair after restart");
    expect(outcome.prompt).toContain(`\"canonicalTargetId\":\"windows-known-folder:desktop/restart-target.txt\"`);
    expect(outcome.prompt).toContain(JSON.stringify(desktopPath));
    expect(restartedRepository.getAcceptanceContract(mission.id)?.targets).toEqual(contract.targets);
  });

  test("repair envelope uses canonical target and pre-dispatch blocks cwd fallback write", () => {
    const item = fixture("placeholder"); const mission = item.repository.getMission(item.context.mission.id)!;
    const desktopPath = join(item.root, "canonical.txt"); const cwdPath = join("C:\\Users\\PC", "canonical.txt");
    const contract = createAcceptanceContract({ missionId: mission.id, cwd: "C:\\Users\\PC",
      originalUserRequest: "在真正的 Windows 桌面创建 canonical.txt，内容必须完全等于 OK，重新读取",
      knownFolder: () => item.root });
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
    const repair = item.completion.begin(mission.id, "done", "C:\\Users\\PC");
    expect(repair.action).toBe("REPAIR");
    if (repair.action !== "REPAIR") throw new Error("expected repair");
    expect(repair.prompt).toContain(`\"allowedWriteTargets\":[${JSON.stringify(desktopPath)}]`);
    expect(repair.prompt).not.toContain("Do not invoke node, node.exe, Convert.ToHexString");
    expect(repair.prompt).toContain("Runtime has not selected a command, API, path-discovery method, tool, or implementation strategy");
    expect(() => item.recovery.prepareToolBatch(parsedForThread(), [repairRequest(
      `[IO.File]::WriteAllBytes('${cwdPath}', [Text.Encoding]::UTF8.GetBytes('OK'))`)], "wrong-path"))
      .toThrow("outside the Acceptance Contract");
    expect(item.repository.listOperations(mission.id)).toHaveLength(0);
    const externalRead = item.recovery.prepareToolBatch(parsedForThread(), [repairRequest(
      `node -e "require('fs').readFileSync('${desktopPath}')"`)], "external-node");
    expect(externalRead?.operations).toHaveLength(1);
    const allowed = item.recovery.prepareToolBatch(parsedForThread(), [repairRequest(
      `[IO.File]::WriteAllBytes('${desktopPath}', [Convert]::FromBase64String('T0s='))`)], "desktop-path");
    expect(allowed?.operations).toHaveLength(1);
    expect(allowed?.operations[0]?.status).toBe("PREPARED");
  });

  test("Phase 6 acceptance prose keeps the following ASCII literal as authoritative bytes", () => {
    const desktop = join("F:\\onedrive", "桌面");
    const contract = createAcceptanceContract({ missionId: randomUUID(), cwd: "C:\\Users\\PC", knownFolder: () => desktop,
      originalUserRequest: [
        "目标文件必须是 Windows Desktop Known Folder：", "phase6_final_user_acceptance_20260814_0132.txt", "",
        "文件内容必须是 byte-exact ASCII：", "", "PHASE6_FINAL_USER_ACCEPTANCE_PASS", "", "创建完成后必须重新读取。",
      ].join("\n") });
    const exact = contract.requirements.find(value => value.type === "FILE_EXACT")!;
    expect(exact.expected?.content).toBe("PHASE6_FINAL_USER_ACCEPTANCE_PASS");
    expect(exact.expected?.content).not.toBe("byte-exact ASCII：");
    expect(Buffer.from(String(exact.expected?.expectedBytesBase64), "base64").toString("ascii"))
      .toBe("PHASE6_FINAL_USER_ACCEPTANCE_PASS");
    expect(exact.expected).toMatchObject({ expectedByteLength: 33, expectedBytesEncoding: "utf8",
      expectedBytesSource: "USER_REQUEST_LITERAL" });
  });

  test("Phase 6 final human wording keeps modifier-first content as authoritative bytes", () => {
    const desktop = join("F:\\onedrive", "桌面");
    const contract = createAcceptanceContract({ missionId: randomUUID(), cwd: "C:\\Users\\PC", knownFolder: () => desktop,
      originalUserRequest: [
        "目标文件必须位于 Windows Desktop Known Folder：", "phase6_human_final_20260814_1020.txt", "",
        "唯一正确的 byte-exact ASCII 内容：", "", "PHASE6_HUMAN_FINAL_PASS", "",
        "必须使用 byte-exact ASCII 写入：", "", "PHASE6_HUMAN_FINAL_PASS", "", "写入完成后必须重新读取。",
      ].join("\n") });
    const exact = contract.requirements.find(value => value.type === "FILE_EXACT")!;
    expect(exact.expected?.content).toBe("PHASE6_HUMAN_FINAL_PASS");
    expect(Buffer.from(String(exact.expected?.expectedBytesBase64), "base64").toString("ascii"))
      .toBe("PHASE6_HUMAN_FINAL_PASS");
    expect(exact.expected).toMatchObject({ expectedByteLength: 23, expectedBytesEncoding: "utf8",
      expectedBytesSource: "USER_REQUEST_LITERAL" });
  });

  test("authoritative expected bytes fail closed when hash or length is tampered", () => {
    const contract = createAcceptanceContract({ missionId: randomUUID(), cwd: process.cwd(),
      originalUserRequest: "创建 integrity.txt，文件内容必须严格为：\nRIGHT" });
    const exact = contract.requirements.find(value => value.type === "FILE_EXACT")!;
    exact.expected!.expectedBytesSha256 = "0".repeat(64);
    expect(() => acceptanceContractFromJson(JSON.stringify(contract))).toThrow("failed integrity validation");
  });

  test("Desktop Known Folder ReadAllBytes commands bind readback through Join-Path and a variable", () => {
    const item = fixture("placeholder"); const mission = item.repository.getMission(item.context.mission.id)!;
    const filename = "phase6_readback.txt"; const path = join(item.root, filename);
    const contract = createAcceptanceContract({ missionId: mission.id, cwd: "C:\\Users\\PC", knownFolder: () => item.root,
      originalUserRequest: `在 Desktop 创建 ${filename}，文件内容必须严格为：\nPHASE6_OK\n必须重新读取。` });
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken); writeFileSync(path, "PHASE6_OK");
    completedOperation(item, `$path=Join-Path ([Environment]::GetFolderPath([Environment+SpecialFolder]::Desktop)) '${filename}'; `
      + `$bytes=[IO.File]::ReadAllBytes($path); 'PATH='+$path; 'HEX='+[BitConverter]::ToString($bytes)`, 0,
    `PATH=${path}\nHEX=50-48-41-53-45-36-5F-4F-4B\nCWD_DUPLICATE=False\nVERIFIER=PASS`);
    const verified = item.verifier.verifyDeterministic(mission.id, "C:\\Users\\PC");
    expect(verified.requirements.find(value => value.type === "READBACK_CONFIRMED")?.status).toBe("PASS");
  });

  test("verification repair exposes authoritative bytes and rejects prose bytes before dispatch", () => {
    const item = fixture("placeholder"); const mission = item.repository.getMission(item.context.mission.id)!;
    const filename = "phase6_repair.txt"; const target = join(item.root, filename);
    const contract = createAcceptanceContract({ missionId: mission.id, cwd: "C:\\Users\\PC", knownFolder: () => item.root,
      originalUserRequest: `在 Desktop 创建 ${filename}，文件内容必须是 byte-exact ASCII：\n\nPHASE6_FINAL_USER_ACCEPTANCE_PASS` });
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
    const repair = item.completion.begin(mission.id, "PHASE6_FINAL_USER_ACCEPTANCE_PASS", "C:\\Users\\PC");
    expect(repair.action).toBe("REPAIR");
    if (repair.action !== "REPAIR") throw new Error("expected repair");
    const base64 = Buffer.from("PHASE6_FINAL_USER_ACCEPTANCE_PASS", "ascii").toString("base64");
    expect(repair.prompt).toContain(`\"bytesBase64\":\"${base64}\"`);
    expect(repair.prompt).not.toContain(`\"content\":\"byte-exact ASCII：\"`);
    const proseWrite = item.recovery.prepareToolBatch(parsedForThread(), [repairRequest(
      `[IO.File]::WriteAllBytes('${target}', [Text.Encoding]::UTF8.GetBytes('byte-exact ASCII：'))`)], "prose-write");
    expect(proseWrite?.operations).toHaveLength(1);
    const allowed = item.recovery.prepareToolBatch(parsedForThread(), [repairRequest(
      `[IO.File]::WriteAllBytes('${target}', [Convert]::FromBase64String('${base64}'))`)], "authoritative-write");
    expect(allowed?.operations).toHaveLength(1);
  });

  test("final completion re-reads real bytes and rejects a post-check overwrite despite PASS claims", () => {
    const item = fixture("placeholder"); const mission = item.repository.getMission(item.context.mission.id)!;
    const filename = "phase6_final_recheck.txt"; const target = join(item.root, filename);
    const contract = createAcceptanceContract({ missionId: mission.id, cwd: "C:\\Users\\PC", knownFolder: () => item.root,
      originalUserRequest: `在 Desktop 创建 ${filename}，文件内容必须严格为：\nPHASE6_FINAL_USER_ACCEPTANCE_PASS\n必须重新读取。` });
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);
    writeFileSync(target, "PHASE6_FINAL_USER_ACCEPTANCE_PASS");
    completedOperation(item, `[IO.File]::ReadAllBytes('${target}'); 'VERIFIER=PASS'`);
    const verifier = new MissionVerifier(item.repository, undefined, () => item.root);
    const original = verifier.verifyDeterministic.bind(verifier); let calls = 0;
    verifier.verifyDeterministic = (missionId, cwd) => {
      const result = original(missionId, cwd);
      if (++calls === 1) writeFileSync(target, "byte-exact ASCII：");
      return result;
    };
    const completion = new MissionCompletionCoordinator(item.recovery, verifier);
    const pending = completion.begin(mission.id, "PHASE6_FINAL_USER_ACCEPTANCE_PASS", "C:\\Users\\PC");
    expect(pending.action).toBe("MODEL_VERIFY");
    if (pending.action !== "MODEL_VERIFY") throw new Error("independent verifier was not routed");
    const outcome = completion.finishModel(mission.id, pending,
      { status: "PASS", reasonCode: "independent_evidence_pass", gaps: [] });
    expect(outcome.action).toBe("REPAIR");
    expect(item.repository.getMission(mission.id)?.status).not.toBe("COMPLETED");
    expect(readFileSync(target, "utf8")).toBe("byte-exact ASCII：");
    const prevented = item.repository.listCheckpoints(mission.id).find(checkpoint =>
      (checkpoint.state as { missionEvent?: string }).missionEvent === "MISSION_MODEL_ROUTE_OUTCOME");
    expect(prevented?.state).toMatchObject({ finalCorrect: false, falseSuccessCount: 1,
      reasonCode: "deterministic_reread_rejected_candidate_pass", published: false });
    expect(item.repository.adaptiveRoutingHistory("COMPLEX_OR_HIGH_RISK"))
      .toMatchObject({ comparableMissions: 1, falseSuccesses: 1 });
  });

  test("exit zero and VERIFIER=PASS cannot satisfy FILE_EXACT against wrong real bytes", () => {
    const item = fixture("placeholder"); const mission = item.repository.getMission(item.context.mission.id)!;
    const target = join(item.root, "phase6_false_positive.txt");
    const contract = createAcceptanceContract({ missionId: mission.id, cwd: item.root,
      originalUserRequest: "创建 phase6_false_positive.txt，文件内容必须严格为：\nRIGHT" });
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken); writeFileSync(target, "WRONG");
    completedOperation(item, `[IO.File]::ReadAllBytes('${target}'); 'VERIFIER=PASS'`, 0);
    const outcome = item.completion.begin(mission.id, "PASS", item.root);
    expect(outcome.action).toBe("REPAIR");
    if (outcome.action !== "REPAIR") throw new Error("expected repair");
    expect(item.repository.getMission(mission.id)?.status).not.toBe("COMPLETED");
    expect(outcome.result.requirements.find(value => value.type === "FILE_EXACT")?.status).toBe("FAIL");
  });

  test("candidate line count and boundary marker claims must match durable Get-Content output", () => {
    const item = fixture("只读读取 records.jsonl，并报告行数、first marker 和 last marker。已知答案由 oracle 核对。");
    completedOperation(item, "Get-Content -LiteralPath .\\records.jsonl", 0,
      [1, 2, 3].map(ordinal => JSON.stringify({ ordinal, marker: `MARK_${ordinal}` })).join("\r\n") + "\r\n");
    const wrong = item.completion.begin(item.context.mission.id,
      "records.jsonl: 2 lines; first marker: MARK_1; last marker: MARK_2", item.root);
    expect(wrong.action).toBe("REPAIR");
    if (wrong.action !== "REPAIR") throw new Error("expected repair");
    expect(wrong.result.gaps).toEqual(expect.arrayContaining([
      expect.objectContaining({ requirementType: "TOOL_OUTPUT_CLAIM_CONSISTENCY",
        expected: "records.jsonl lineCount=3", actual: "records.jsonl lineCount=2" }),
      expect.objectContaining({ requirementType: "TOOL_OUTPUT_CLAIM_CONSISTENCY",
        expected: "records.jsonl lastMarker=MARK_3", actual: "records.jsonl lastMarker=MARK_2" }),
    ]));
    expect(item.repository.listCheckpoints(item.context.mission.id).filter(checkpoint =>
      (checkpoint.state as { missionEvent?: string }).missionEvent === "MISSION_FALSE_SUCCESS_PREVENTED")).toHaveLength(1);
    expect(item.repository.getMission(item.context.mission.id)?.status).not.toBe("COMPLETED");
  });

  test("Known Folder resolution failure is structured and leaves no queued Mission", async () => {
    const root = mkdtempSync(join(tmpdir(), "zlp-phase5-known-folder-failure-")); roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite")); databases.push(database);
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "phase5-known-folder-failure",
      knownFolder: () => { throw new Error("known-folder resolver unavailable"); } });
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn() {
      throw new Error("runner must not start");
    } };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")),
      undefined, recovery);
    const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/high" });
    let failure: unknown;
    try { await manager.submitTurn(conversation.id, "在桌面创建 resolver.txt"); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(WorkbenchError);
    expect((failure as WorkbenchError).status).toBe(503);
    expect((failure as WorkbenchError).code).toBe("KNOWN_FOLDER_RESOLUTION_FAILED");
    expect((failure as WorkbenchError).message).toContain("Windows 桌面");
    expect(repository.database.sqlite.query("SELECT COUNT(*) AS count FROM missions").get()).toEqual({ count: 0 });
    expect(manager.activeTurnCount()).toBe(0);
  });

  test("PowerShell 5.1-compatible Base64 readback works without Convert.ToHexString", () => {
    if (process.platform !== "win32") return;
    const output = execFileSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      "[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('PHASE5_OK'))"],
    { encoding: "utf8", windowsHide: true, timeout: 10_000 }).trim();
    expect(Buffer.from(output, "base64").toString("utf8")).toBe("PHASE5_OK");
  });

  test("redirected Desktop false completion repairs once then deterministically completes", () => {
    const filename = `phase5_verifier_retest_${randomUUID()}.txt`;
    const item = fixture("placeholder");
    const mission = item.repository.getMission(item.context.mission.id)!;
    const goal = `在桌面创建 ${filename}，文件内容必须完全等于 PHASE5_RETEST_OK，必须重新读取并 exact verify`;
    const contract = createAcceptanceContract({ missionId: mission.id, originalUserRequest: goal, cwd: "C:\\Users\\PC",
      createdAt: mission.createdAt, knownFolder: () => item.root });
    item.repository.setAcceptanceContract(mission.id, contract, mission.fencingToken);

    const falseCompletion = item.completion.begin(mission.id, "任务已经完成。", "C:\\Users\\PC");
    expect(falseCompletion.action).toBe("REPAIR");
    if (falseCompletion.action !== "REPAIR") throw new Error("expected one gap repair");
    expect(falseCompletion.result.repairAttempt).toBe(0);
    expect(falseCompletion.result.gaps.map(value => value.requirementId)).toEqual(
      contract.requirements.filter(value => ["FILE_EXISTS", "FILE_EXACT", "READBACK_CONFIRMED"].includes(value.type))
        .map(value => value.requirementId));

    const target = join(item.root, filename);
    writeFileSync(target, "PHASE5_RETEST_OK");
    completedOperation(item, `[IO.File]::ReadAllBytes('${target}')`);
    const pending = item.completion.begin(mission.id, "已创建、重新读取并精确验证文件。", "C:\\Users\\PC");
    expect(pending.action).toBe("MODEL_VERIFY");
    if (pending.action !== "MODEL_VERIFY") throw new Error("independent verifier was not routed");
    const completed = item.completion.finishModel(mission.id, pending,
      { status: "PASS", reasonCode: "independent_evidence_pass", gaps: [] });
    expect(completed.action).toBe("COMPLETE");
    expect(item.repository.getMission(mission.id)?.status).toBe("COMPLETED");
    const results = item.repository.listVerificationResults(mission.id);
    expect(results).toHaveLength(2);
    expect(results.filter(value => value.status === "PASS")).toHaveLength(1);
    expect(results.some(value => value.status === "WAITING_USER")).toBe(false);
    expect(results.at(-1)?.repairAttempt).toBe(1);
    expect(item.repository.getAcceptanceContract(mission.id)?.requirements.every(value => value.status === "PASS")).toBe(true);
  });

  test("real redirected Desktop manager E2E writes once and never creates cwd sibling", async () => {
    if (process.platform !== "win32") return;
    const desktop = (await resolveWindowsKnownFolderAsync("Desktop")).path;
    const filename = `phase5_verifier_retest_${randomUUID()}.txt`;
    const desktopPath = join(desktop, filename); const cwdPath = join("C:\\Users\\PC", filename);
    let writes = 0;
    const root = mkdtempSync(join(tmpdir(), "zlp-phase5-real-desktop-")); roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite")); databases.push(database);
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "phase5-real-desktop", leaseMs: 60_000 });
    let calls = 0;
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options: RunTurnOptions,
      emit: (event: CodexJsonEvent) => void | Promise<void>) {
      calls += 1; await emit({ type: "thread.started", thread_id: "thread-phase5-real-desktop" });
      if (calls === 1) {
        await emit({ type: "item.completed", item: { id: "false-final", type: "agent_message", text: "任务已经完成。" } });
      } else if (options.prompt.includes("independent completion verifier")) {
        const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
        if (!nonce) throw new Error("verifier nonce missing");
        await emit({ type: "item.completed", item: { id: "verifier", type: "agent_message",
          text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>verified</REASON_CODE>`
            + `<GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
      } else {
        expect(options.prompt).toContain(JSON.stringify(desktopPath));
        expect(options.prompt).not.toContain(`\"allowedWriteTargets\":[${JSON.stringify(cwdPath)}]`);
        const command = `[IO.File]::WriteAllBytes('${desktopPath}', [Text.Encoding]::UTF8.GetBytes('PHASE5_CANONICAL_OK'))`;
        writes += 1; writeFileSync(desktopPath, "PHASE5_CANONICAL_OK");
        await emit({ type: "item.started", item: { id: "write-desktop", type: "command_execution", command } });
        await emit({ type: "item.completed", item: { id: "write-desktop", type: "command_execution", command,
          aggregated_output: "written", status: "completed", exit_code: 0 } });
        const readCommand = `[IO.File]::ReadAllBytes('${desktopPath}')`;
        recovery.prepareToolBatch(parsedForThread("thread-phase5-real-desktop"),
          [repairRequest(readCommand)], "readback-batch");
        await emit({ type: "item.started", item: { id: "read-desktop", type: "command_execution", command: readCommand } });
        await emit({ type: "item.completed", item: { id: "read-desktop", type: "command_execution", command: readCommand,
          aggregated_output: "read", status: "completed", exit_code: 0 } });
        await emit({ type: "item.completed", item: { id: "final", type: "agent_message", text: "已完成桌面文件写入与读取验证。" } });
      }
      await emit({ type: "turn.completed" });
      return { exitCode: 0, threadId: "thread-phase5-real-desktop", stderr: "", cancelled: false, executionClosed: true };
    } };
    try {
      const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")),
        undefined, recovery);
      const conversation = manager.createConversation({ cwd: "C:\\Users\\PC", model: "chatgpt-web/high" });
      await manager.submitTurn(conversation.id,
        `在真正的 Windows“桌面”创建 ${filename}，内容必须 byte-exact 等于 PHASE5_CANONICAL_OK，必须重新读取并 exact verify。禁止在 ${cwdPath} 创建同名文件`);
      const started = Date.now();
      while (manager.activeTurnCount() > 0) {
        if (Date.now() - started > 5_000) throw new Error("real Desktop Phase 5 E2E timed out");
        await Bun.sleep(10);
      }
      expect(calls).toBe(3); expect(writes).toBe(1);
      expect(readFileSync(desktopPath, "utf8")).toBe("PHASE5_CANONICAL_OK");
      expect(existsSync(cwdPath)).toBe(false);
      const mission = repository.database.sqlite.query("SELECT id FROM missions").get() as { id: string };
      expect(repository.getMission(mission.id)?.status).toBe("COMPLETED");
      const verifierRoute = repository.listCheckpoints(mission.id).find(checkpoint =>
        (checkpoint.state as { missionEvent?: string }).missionEvent === "MISSION_MODEL_VERIFIER_ROUTED");
      expect(verifierRoute?.state).toMatchObject({ independentVerifierTurn: true });
      expect((verifierRoute?.state as { requirementIds?: string[] }).requirementIds)
        .toEqual(expect.arrayContaining(repository.getAcceptanceContract(mission.id)!.requirements
          .map(value => value.requirementId)));
      const results = repository.listVerificationResults(mission.id);
      expect(results.map(value => value.status)).toEqual(["FAIL_RECOVERABLE", "PASS"]);
      expect(results.at(-1)?.repairAttempt).toBe(1);
      expect(results.at(-1)?.evidence.filter(value => value.canonicalTargetId
        === `windows-known-folder:desktop/${filename.toLowerCase()}`)
        .every(value => value.path === desktopPath)).toBe(true);
      expect(results.at(-1)?.requirements.find(value => value.type === "FILE_ABSENT")?.status).toBe("PASS");
      expect(repository.listOperations(mission.id).filter(value => /^\s*node(?:\.exe)?\b/i.test(
        String((value.input as Record<string, unknown>)?.command ?? "")))).toHaveLength(0);
    } finally {
      rmSync(desktopPath, { force: true });
    }
  });

  test("no-progress verification failure publishes a structured terminal state without internal error", async () => {
    const root = mkdtempSync(join(tmpdir(), "zlp-phase5-terminal-")); roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite")); databases.push(database);
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "phase5-terminal", leaseMs: 60_000 });
    let calls = 0;
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(_options: RunTurnOptions,
      emit: (event: CodexJsonEvent) => void | Promise<void>) {
      calls += 1; await emit({ type: "thread.started", thread_id: "thread-phase5-terminal" });
      await emit({ type: "item.completed", item: { id: `final-${calls}`, type: "agent_message", text: "任务已经完成。" } });
      await emit({ type: "turn.completed" });
      return { exitCode: 0, threadId: "thread-phase5-terminal", stderr: "", cancelled: false };
    } };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")),
      undefined, recovery);
    const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/high" });
    await manager.submitTurn(conversation.id, "创建 terminal.txt");
    const started = Date.now();
    while (manager.activeTurnCount() > 0) {
      if (Date.now() - started > 3_000) throw new Error("Phase 5 terminal E2E timed out");
      await Bun.sleep(10);
    }
    const messages = database.listMessages(conversation.id);
    expect(calls).toBe(2);
    expect(messages.filter(value => value.metadata.code === "mission_verification_terminal")).toHaveLength(1);
    expect(messages.some(value => value.eventType === "ERROR" || value.content.includes("internal error"))).toBe(false);
    expect(messages.find(value => value.metadata.code === "mission_verification_terminal")?.content)
      .toContain("FILE_EXISTS target=");
    const mission = repository.database.sqlite.query("SELECT id FROM missions").get() as { id: string };
    expect(repository.getMission(mission.id)?.status).toBe("FAILED_TERMINAL");
  });

  test("false completion is withheld, repairs only the gap, then publishes one verified final", async () => {
    const root = mkdtempSync(join(tmpdir(), "zlp-phase5-manager-")); roots.push(root);
    const database = new WorkbenchDatabase(join(root, "workbench.sqlite")); databases.push(database);
    const repository = new MissionRepository(database);
    const recovery = new PostToolRecoveryCoordinator(repository, { instanceId: "phase5-manager", leaseMs: 60_000 });
    const prompts: string[] = [];
    let calls = 0;
    const runner: CodexRunner = { cliVersion: "0.146.1", async runTurn(options: RunTurnOptions,
      emit: (event: CodexJsonEvent) => void | Promise<void>) {
      calls += 1; prompts.push(options.prompt);
      await emit({ type: "thread.started", thread_id: "thread-phase5-manager" });
      if (calls === 1) {
        await emit({ type: "item.completed", item: { id: "premature", type: "agent_message", text: "任务已经完成。" } });
      } else if (options.prompt.includes("independent completion verifier")) {
        const nonce = /<ZLP_VERIFY nonce="([a-f0-9]{32})">/.exec(options.prompt)?.[1];
        if (!nonce) throw new Error("verifier nonce missing");
        await emit({ type: "item.completed", item: { id: "verifier", type: "agent_message",
          text: `<ZLP_VERIFY nonce="${nonce}"><RESULT>PASS</RESULT><REASON_CODE>verified</REASON_CODE>`
            + `<GAPS>NONE</GAPS></ZLP_VERIFY nonce="${nonce}">` } });
      } else {
        expect(options.prompt).toContain("verification_gap_repair");
        writeFileSync(join(root, "result.txt"), "VERIFY_ME_20260812");
        await emit({ type: "item.started", item: { id: "write", type: "command_execution",
          command: "Set-Content result.txt VERIFY_ME_20260812" } });
        await emit({ type: "item.completed", item: { id: "write", type: "command_execution",
          command: "Set-Content result.txt VERIFY_ME_20260812", aggregated_output: "written", status: "completed", exit_code: 0 } });
        await emit({ type: "item.completed", item: { id: "corrected", type: "agent_message",
          text: "已创建并核对 result.txt，内容为 VERIFY_ME_20260812。" } });
      }
      await emit({ type: "turn.completed" });
      return { exitCode: 0, threadId: "thread-phase5-manager", stderr: "", cancelled: false, executionClosed: true };
    } };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")),
      undefined, recovery);
    const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/high" });
    const originalGoal = "创建 result.txt，内容必须 VERIFY_ME_20260812";
    await manager.submitTurn(conversation.id, originalGoal);
    const started = Date.now();
    while (manager.activeTurnCount() > 0) {
      if (Date.now() - started > 3_000) throw new Error("Phase 5 manager repair timed out");
      await Bun.sleep(10);
    }
    const messages = database.listMessages(conversation.id);
    expect(calls).toBe(3);
    expect(prompts[1]).toContain("result.txt");
    expect(prompts[1]).toContain("full original output contract");
    expect(prompts[1]).toContain("every prior ZLP_VERIFY protocol request are finished");
    expect(prompts[1]).toContain("Never emit, repeat, or answer with a ZLP_VERIFY frame");
    expect(prompts[1]).toContain("controlling output contract for your entire response");
    const repairEnvelope = /<verification_gap_repair>(.+)<\/verification_gap_repair>/s.exec(prompts[1]!)?.[1];
    expect(repairEnvelope).toBeTruthy();
    expect(JSON.parse(repairEnvelope!).originalGoal).toBe(originalGoal);
    expect(messages.filter(value => value.eventType === "ASSISTANT").map(value => value.content))
      .toEqual(["已创建并核对 result.txt，内容为 VERIFY_ME_20260812。"]);
    expect(messages.some(value => value.metadata.code === "mission_gap_repair")).toBe(true);
    expect(messages.some(value => value.metadata.code === "mission_verification_passed")).toBe(true);
    expect(repository.listRecoverableMissions()).toHaveLength(0);
    const missionRow = repository.database.sqlite.query("SELECT id FROM missions").get() as { id: string };
    expect(repository.getMission(missionRow.id)?.status).toBe("COMPLETED");
  });
});
