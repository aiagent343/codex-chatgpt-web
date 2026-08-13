import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WorkbenchDatabase } from "../src/workbench/database";
import { WorkbenchLogger } from "../src/workbench/logging";
import { resolveWindowsKnownFolder } from "../src/workbench/known-folders";
import { ConversationManager } from "../src/workbench/manager";
import { acceptanceContractFromJson, createAcceptanceContract, mergeModelAcceptanceContract,
  modelAcceptanceContractPrompt, parseModelVerifierDecision, verifierNonce,
  type MissionAcceptanceContract } from "../src/workbench/mission/acceptance";
import { MissionCompletionCoordinator } from "../src/workbench/mission/completion";
import { PostToolRecoveryCoordinator } from "../src/workbench/mission/post-tool-recovery";
import type { BrokerToolRequest } from "../src/adapters/chatgpt-web/turn-broker";
import { MissionRepository } from "../src/workbench/mission/repository";
import { MissionVerifier } from "../src/workbench/mission/verifier";
import type { CodexJsonEvent, CodexRunner, RunTurnOptions } from "../src/workbench/types";
import type { CodexParsedRequest } from "../src/types";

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

function repairRequest(command: string, callId = randomUUID()): BrokerToolRequest {
  return { callId, wireName: "shell_command", freeform: false, arguments: { command } };
}

function parsedForThread(threadId = "thread-phase5"): CodexParsedRequest {
  return { modelId: "gpt-5.6-sol", stream: true, options: { reasoning: "high" },
    context: { messages: [], tools: [{ type: "function", name: "shell_command", description: "shell",
      parameters: { type: "object" } }] },
    _rawBody: { model: "gpt-5.6-sol", client_metadata: { "x-codex-turn-metadata": JSON.stringify({
      thread_id: threadId, turn_id: "turn-phase5-repair" }) }, input: [] } } as unknown as CodexParsedRequest;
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

  test("exact file evidence PASS is the only completion path", () => {
    const item = fixture("write result.txt content VERIFY_ME_20260812");
    const contract = item.repository.getAcceptanceContract(item.context.mission.id)!;
    const path = join(item.root, "result.txt");
    contract.requirements = [requirement("REQ_FILE", "FILE_EXACT", { path, content: "VERIFY_ME_20260812" })];
    item.repository.setAcceptanceContract(item.context.mission.id, contract, item.repository.getMission(item.context.mission.id)!.fencingToken);
    writeFileSync(path, "VERIFY_ME_20260812");
    const outcome = item.completion.begin(item.context.mission.id, "verified", item.root);
    expect(outcome.action).toBe("COMPLETE");
    expect(item.repository.getMission(item.context.mission.id)?.status).toBe("COMPLETED");
    expect(item.repository.latestVerificationResult(item.context.mission.id)?.status).toBe("PASS");
  });

  test("repository rejects VERIFYING to COMPLETED without a matching PASS", () => {
    const item = fixture("simple semantic task");
    item.recovery.beginVerification(item.context.mission.id, "claim");
    const mission = item.repository.getMission(item.context.mission.id)!;
    expect(() => item.repository.transitionMission(mission.id, "COMPLETED", mission.fencingToken)).toThrow("verifier PASS");
  });

  test("uncorrected nonzero tool exit is a recoverable gap but later success resolves it", () => {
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
    expect(item.verifier.verifyDeterministic(mission.id, item.root).status).toBe("FAIL_RECOVERABLE");
    const corrected = item.repository.prepareOperation({ missionId: mission.id, stepId: item.context.step.id,
      attemptId: item.context.attempt.id, operationKey: "corrected", toolName: "shell_command", safetyClass: "READ_ONLY",
      operationInput: { command: "Get-Date" } }, mission.fencingToken);
    item.repository.transitionOperation(corrected.id, "DISPATCHING", mission.fencingToken);
    item.repository.transitionOperation(corrected.id, "DISPATCHED", mission.fencingToken);
    item.repository.transitionOperation(corrected.id, "COMPLETED", mission.fencingToken, { output: { exitCode: 0, output: "date" } });
    expect(item.verifier.verifyDeterministic(mission.id, item.root).status).toBe("PASS");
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
      expect(outcome.result.reasonCode).toBe("deterministic_verification_repair_budget_exhausted");
    }
  });

  test("contract generator is deterministic for identical Mission identity", () => {
    const missionId = randomUUID(); const root = process.cwd(); const createdAt = "2026-08-12T00:00:00.000Z";
    expect(createAcceptanceContract({ missionId, originalUserRequest: "create result.txt", cwd: root, createdAt }))
      .toEqual(createAcceptanceContract({ missionId, originalUserRequest: "create result.txt", cwd: root, createdAt }));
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
    expect(repair.prompt).toContain("Do not use Convert.ToHexString");
    expect(() => item.recovery.prepareToolBatch(parsedForThread(), [repairRequest(
      `[IO.File]::WriteAllBytes('${cwdPath}', [Text.Encoding]::UTF8.GetBytes('OK'))`)], "wrong-path"))
      .toThrow("outside the Acceptance Contract");
    expect(item.repository.listOperations(mission.id)).toHaveLength(0);
    const allowed = item.recovery.prepareToolBatch(parsedForThread(), [repairRequest(
      `[IO.File]::WriteAllBytes('${desktopPath}', [Text.Encoding]::UTF8.GetBytes('OK'))`)], "desktop-path");
    expect(allowed?.operations).toHaveLength(1);
    expect(allowed?.operations[0]?.status).toBe("DISPATCHING");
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
    const completed = item.completion.begin(mission.id, "已创建、重新读取并精确验证文件。", "C:\\Users\\PC");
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
    const desktop = resolveWindowsKnownFolder("Desktop");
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
      } else {
        expect(options.prompt).toContain(JSON.stringify(desktopPath));
        expect(options.prompt).not.toContain(`\"allowedWriteTargets\":[${JSON.stringify(cwdPath)}]`);
        const command = `[IO.File]::WriteAllBytes('${desktopPath}', [Text.Encoding]::UTF8.GetBytes('PHASE5_CANONICAL_OK'))`;
        writes += 1; writeFileSync(desktopPath, "PHASE5_CANONICAL_OK");
        await emit({ type: "item.started", item: { id: "write-desktop", type: "command_execution", command } });
        await emit({ type: "item.completed", item: { id: "write-desktop", type: "command_execution", command,
          aggregated_output: "written", status: "completed", exit_code: 0 } });
        await emit({ type: "item.completed", item: { id: "final", type: "agent_message", text: "已完成桌面文件写入与读取验证。" } });
      }
      await emit({ type: "turn.completed" });
      return { exitCode: 0, threadId: "thread-phase5-real-desktop", stderr: "", cancelled: false };
    } };
    try {
      const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")),
        undefined, recovery);
      const conversation = manager.createConversation({ cwd: "C:\\Users\\PC", model: "chatgpt-web/high" });
      await manager.submitTurn(conversation.id,
        `在真正的 Windows“桌面”创建 ${filename}，内容必须完全等于 PHASE5_CANONICAL_OK，必须重新读取并 exact verify`);
      const started = Date.now();
      while (manager.activeTurnCount() > 0) {
        if (Date.now() - started > 5_000) throw new Error("real Desktop Phase 5 E2E timed out");
        await Bun.sleep(10);
      }
      expect(calls).toBe(2); expect(writes).toBe(1);
      expect(readFileSync(desktopPath, "utf8")).toBe("PHASE5_CANONICAL_OK");
      expect(existsSync(cwdPath)).toBe(false);
      const mission = repository.database.sqlite.query("SELECT id FROM missions").get() as { id: string };
      expect(repository.getMission(mission.id)?.status).toBe("COMPLETED");
      const results = repository.listVerificationResults(mission.id);
      expect(results.map(value => value.status)).toEqual(["FAIL_RECOVERABLE", "PASS"]);
      expect(results.at(-1)?.repairAttempt).toBe(1);
      expect(results.at(-1)?.evidence.filter(value => value.canonicalTargetId)
        .every(value => value.path === desktopPath)).toBe(true);
    } finally {
      rmSync(desktopPath, { force: true });
    }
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
      return { exitCode: 0, threadId: "thread-phase5-manager", stderr: "", cancelled: false };
    } };
    const manager = new ConversationManager(database, runner, new WorkbenchLogger(join(root, "workbench.log")),
      undefined, recovery);
    const conversation = manager.createConversation({ cwd: root, model: "chatgpt-web/high" });
    await manager.submitTurn(conversation.id, "创建 result.txt，内容必须 VERIFY_ME_20260812");
    const started = Date.now();
    while (manager.activeTurnCount() > 0) {
      if (Date.now() - started > 3_000) throw new Error("Phase 5 manager repair timed out");
      await Bun.sleep(10);
    }
    const messages = database.listMessages(conversation.id);
    expect(calls).toBe(2);
    expect(prompts[1]).toContain("result.txt");
    expect(messages.filter(value => value.eventType === "ASSISTANT").map(value => value.content))
      .toEqual(["已创建并核对 result.txt，内容为 VERIFY_ME_20260812。"]);
    expect(messages.some(value => value.metadata.code === "mission_gap_repair")).toBe(true);
    expect(messages.some(value => value.metadata.code === "mission_verification_passed")).toBe(true);
    expect(repository.listRecoverableMissions()).toHaveLength(0);
    const missionRow = repository.database.sqlite.query("SELECT id FROM missions").get() as { id: string };
    expect(repository.getMission(missionRow.id)?.status).toBe("COMPLETED");
  });
});
