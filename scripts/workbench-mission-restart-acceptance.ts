import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchWorkbench } from "../src/workbench/server";
import { MissionRepository } from "../src/workbench/mission/repository";
import type { CodexRunner } from "../src/workbench/types";

const mode = process.argv[2];
const dataDir = process.argv[3];
const mockRunner: CodexRunner = {
  cliVersion: "0.146.1",
  async runTurn() { throw new Error("Phase 1 restart acceptance must not execute Codex"); },
};

if (mode === "seed") {
  const handle = launchWorkbench({ port: 0, dataDir, runner: mockRunner });
  const conversation = handle.manager.createConversation({ cwd: process.cwd(), model: "chatgpt-web/medium" });
  const repository = new MissionRepository(handle.database);
  let mission = repository.createMission({
    conversationId: conversation.id,
    title: "LONG_RUNNING_PHASE1_RESTART_TEST",
    goal: "Prove durable recovery without executing tools",
  });
  mission = repository.acquireMissionLease(mission.id, "acceptance-owner-a", 1);
  repository.transitionMission(mission.id, "PLANNING", mission.fencingToken);
  repository.transitionMission(mission.id, "RUNNING", mission.fencingToken);
  const step1 = repository.addStep({ missionId: mission.id, ordinal: 1, kind: "MOCK", title: "Step 1", objective: "complete" }, mission.fencingToken);
  repository.transitionStep(step1.id, "READY", mission.fencingToken);
  repository.transitionStep(step1.id, "RUNNING", mission.fencingToken);
  repository.transitionStep(step1.id, "COMPLETED", mission.fencingToken);
  const step2 = repository.addStep({ missionId: mission.id, ordinal: 2, kind: "MOCK", title: "Step 2", objective: "recover", dependencies: [step1.id] }, mission.fencingToken);
  repository.transitionStep(step2.id, "READY", mission.fencingToken);
  repository.transitionStep(step2.id, "RUNNING", mission.fencingToken);
  repository.setCurrentStep(mission.id, step2.id, mission.fencingToken);
  let attempt = repository.createAttempt({ missionId: mission.id, stepId: step2.id, component: "mock" }, mission.fencingToken);
  attempt = repository.transitionAttempt(attempt.id, "STARTED", mission.fencingToken);
  repository.transitionAttempt(attempt.id, "ACTIVE", mission.fencingToken);
  const completed = repository.prepareOperation({ missionId: mission.id, stepId: step2.id, attemptId: attempt.id,
    operationKey: "operation-completed", toolName: "mock", safetyClass: "READ_ONLY", operationInput: { value: 1 } }, mission.fencingToken);
  repository.transitionOperation(completed.id, "DISPATCHING", mission.fencingToken);
  repository.transitionOperation(completed.id, "COMPLETED", mission.fencingToken, { output: { result: "stored" } });
  const prepared = repository.prepareOperation({ missionId: mission.id, stepId: step2.id, attemptId: attempt.id,
    operationKey: "operation-prepared", toolName: "mock", safetyClass: "READ_ONLY", operationInput: { value: 2 } }, mission.fencingToken);
  repository.checkpoint({ missionId: mission.id, stepId: step2.id, attemptId: attempt.id,
    eventType: "MODEL_CONTINUATION", state: { marker: "checkpoint-committed" } }, mission.fencingToken);
  process.stdout.write(`${JSON.stringify({ missionId: mission.id, step1Id: step1.id, step2Id: step2.id,
    attemptId: attempt.id, completedOperationId: completed.id, preparedOperationId: prepared.id,
    fencingToken: mission.fencingToken })}\n`);
  // Deliberately skip handle.stop(): this is the process-crash boundary under acceptance.
  process.exit(0);
}

if (mode === "recover") {
  await Bun.sleep(20);
  const handle = launchWorkbench({ port: 0, dataDir, runner: mockRunner });
  const row = handle.database.sqlite.query("SELECT id FROM missions WHERE title='LONG_RUNNING_PHASE1_RESTART_TEST'").get() as { id: string };
  const repository = new MissionRepository(handle.database);
  const mission = repository.getMission(row.id)!;
  const steps = repository.listSteps(row.id);
  const attempts = repository.listAttempts(row.id);
  const operations = repository.listOperations(row.id);
  const plan = repository.latestRecoveryPlan(row.id);
  const result = {
    missionId: row.id,
    missionStatus: mission.status,
    fencingToken: mission.fencingToken,
    stepStatuses: steps.map(step => step.status),
    attemptStatus: attempts.at(-1)?.status,
    operationStatuses: Object.fromEntries(operations.map(operation => [operation.operationKey, operation.status])),
    recoveryPlan: plan,
    integrity: handle.database.integrityCheck(),
    outboxPending: (handle.database.sqlite.query("SELECT COUNT(*) AS count FROM mission_journal_outbox WHERE flushed_at IS NULL").get() as { count: number }).count,
  };
  process.stdout.write(`${JSON.stringify(result)}\n`);
  await handle.stop();
  process.exit(0);
}

if (mode) throw new Error(`Unknown child mode: ${mode}`);

const root = mkdtempSync(join(tmpdir(), "zhiluopan-phase1-restart-"));
try {
  async function child(childMode: string): Promise<any> {
    const process = Bun.spawn([processExecPath(), import.meta.path, childMode, root], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([
      new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited,
    ]);
    if (code !== 0) throw new Error(`${childMode} child failed: ${stderr}`);
    const line = stdout.trim().split(/\r?\n/).at(-1);
    if (!line) throw new Error(`${childMode} child returned no result`);
    return JSON.parse(line);
  }
  function processExecPath(): string { return Bun.which("bun") ?? process.execPath; }
  const seeded = await child("seed");
  const recovered = await child("recover");
  if (seeded.missionId !== recovered.missionId
    || recovered.missionStatus !== "RECOVERING"
    || recovered.stepStatuses[0] !== "COMPLETED"
    || recovered.stepStatuses[1] !== "RECOVERING"
    || recovered.attemptStatus !== "INTERRUPTED"
    || recovered.operationStatuses["operation-completed"] !== "COMPLETED"
    || recovered.operationStatuses["operation-prepared"] !== "PREPARED"
    || recovered.recoveryPlan?.recommendedAction !== "RESUME_SAFE"
    || !recovered.recoveryPlan?.retryableOperations?.includes(seeded.preparedOperationId)
    || recovered.fencingToken <= seeded.fencingToken
    || recovered.outboxPending !== 0
    || recovered.integrity !== "ok") {
    throw new Error(`Phase 1 restart acceptance failed: ${JSON.stringify({ seeded, recovered })}`);
  }
  process.stdout.write(`${JSON.stringify({ status: "PASS", shellOrToolExecutions: 0, seeded, recovered })}\n`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
