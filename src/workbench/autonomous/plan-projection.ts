import { createHash, randomBytes } from "node:crypto";
import type { MissionContext, PostToolRecoveryCoordinator } from "../mission/post-tool-recovery";
import { AUTONOMOUS_PATCH_FORMAT_REPAIR_POLICY } from "./repair-escalation";
import { MISSION_CHECKPOINT_PLAN_CONTRACT } from "./mission-checkpoint-resume";

const MAX_PLAN_ITEMS = 32;
const MAX_FIELD_CHARS = 2_000;

export const CODEX_PLAN_PROGRESS = ["PENDING", "IN_PROGRESS", "COMPLETED", "BLOCKED"] as const;
export type CodexPlanProgress = typeof CODEX_PLAN_PROGRESS[number];

export interface CodexPlanItemProjection {
  phase: string;
  step: string;
  progress: CodexPlanProgress;
  evidence: string[];
}

export interface CodexPlanProjection {
  schemaVersion: 1;
  source: "CODEX";
  missionId: string;
  nonce: string;
  items: CodexPlanItemProjection[];
  sha256: string;
}

interface NativeCodexPlanInput {
  explanation?: string;
  plan: Array<{ step: string; status: "pending" | "in_progress" | "completed" }>;
}

export interface CodexPlanExecution {
  projection: CodexPlanProjection;
  context: MissionContext;
  prompt: string;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function framedBody(raw: string, nonce: string): string | null {
  const escaped = nonce.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const matches = [...raw.matchAll(new RegExp(
    `<ZLP_CODEX_PLAN nonce="${escaped}">([\\s\\S]*?)<\\/ZLP_CODEX_PLAN nonce="${escaped}">`, "g"))];
  if (matches.length !== 1 || raw.trim() !== matches[0]![0]) return null;
  return matches[0]![1]!;
}

function exactlyOneTag(body: string, tag: string): string | null {
  const matches = [...body.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "g"))];
  if (matches.length !== 1) return null;
  const value = matches[0]![1]!.trim();
  return value && value.length <= MAX_FIELD_CHARS ? value : null;
}

export function encodeCodexPlanProjection(nonce: string, items: CodexPlanItemProjection[]): string {
  const rendered = items.map(item => [
    "<PLAN_ITEM>",
    `<PHASE>${item.phase}</PHASE>`,
    `<STEP>${item.step}</STEP>`,
    `<PROGRESS>${item.progress}</PROGRESS>`,
    ...(item.evidence.length ? item.evidence.map(value => `<EVIDENCE>${value}</EVIDENCE>`) : ["<EVIDENCE>NONE</EVIDENCE>"]),
    "</PLAN_ITEM>",
  ].join("\n")).join("\n");
  return `<ZLP_CODEX_PLAN nonce="${nonce}">\n${rendered}\n</ZLP_CODEX_PLAN nonce="${nonce}">`;
}

export function parseCodexPlanProjection(raw: string, missionId: string, nonce: string): CodexPlanProjection | null {
  const body = framedBody(raw, nonce);
  if (body === null) return null;
  const itemBodies = [...body.matchAll(/<PLAN_ITEM>([\s\S]*?)<\/PLAN_ITEM>/g)].map(value => value[1]!);
  if (!itemBodies.length || itemBodies.length > MAX_PLAN_ITEMS) return null;
  const items: CodexPlanItemProjection[] = [];
  for (const itemBody of itemBodies) {
    const phase = exactlyOneTag(itemBody, "PHASE");
    const step = exactlyOneTag(itemBody, "STEP");
    const progress = exactlyOneTag(itemBody, "PROGRESS") as CodexPlanProgress | null;
    const evidenceMatches = [...itemBody.matchAll(/<EVIDENCE>([\s\S]*?)<\/EVIDENCE>/g)]
      .map(value => value[1]!.trim()).filter(Boolean);
    if (!phase || !step || !progress || !CODEX_PLAN_PROGRESS.includes(progress) || !evidenceMatches.length
      || evidenceMatches.some(value => value.length > MAX_FIELD_CHARS)) return null;
    const evidence = evidenceMatches.length === 1 && /^NONE$/i.test(evidenceMatches[0]!) ? [] : evidenceMatches;
    items.push({ phase, step, progress, evidence });
  }
  // Reject unframed or duplicated plan-item material rather than guessing at a partial plan.
  const residue = body.replace(/<PLAN_ITEM>[\s\S]*?<\/PLAN_ITEM>/g, "").trim();
  if (residue) return null;
  return { schemaVersion: 1, source: "CODEX", missionId, nonce, items, sha256: sha256(raw) };
}

/**
 * Projects a plan emitted by the one native Codex agent. It does not derive a
 * plan from the user goal, assistant prose, commands, failures, or Tool Results.
 */
export class CodexPlanProjectionCoordinator {
  constructor(readonly recovery: PostToolRecoveryCoordinator) {}

  request(missionId: string, goal: string): { nonce: string; prompt: string } {
    const mission = this.recovery.ensureMissionLease(missionId);
    if (!mission) throw new Error(`Autonomous Mission not found: ${missionId}`);
    const nonce = randomBytes(16).toString("hex");
    this.recovery.repository.checkpoint({ missionId, ...(mission.currentStepId ? { stepId: mission.currentStepId } : {}),
      eventType: "PLAN_CREATED", state: { schemaVersion: 1, missionEvent: "CODEX_PLAN_PROJECTION_REQUESTED",
        planSource: "CODEX", runtimeGeneratedPlan: false, nonce } }, mission.fencingToken);
    return { nonce, prompt: this.promptFor(goal, nonce) };
  }

  pending(missionId: string): { nonce: string } | null {
    let pending: { nonce: string } | null = null;
    for (const checkpoint of this.recovery.repository.listCheckpoints(missionId)) {
      if (!checkpoint.state || typeof checkpoint.state !== "object" || Array.isArray(checkpoint.state)) continue;
      const state = checkpoint.state as Record<string, unknown>;
      if (state.missionEvent === "CODEX_PLAN_PROJECTION_REQUESTED" && typeof state.nonce === "string") {
        pending = { nonce: state.nonce };
      } else if (state.missionEvent === "CODEX_PLAN_PROJECTED" && state.nonce === pending?.nonce) {
        pending = null;
      }
    }
    return pending;
  }

  project(missionId: string, raw: string): CodexPlanProjection | null {
    const request = this.pending(missionId);
    if (!request) return null;
    const projection = parseCodexPlanProjection(raw, missionId, request.nonce);
    if (!projection) return null;
    const mission = this.recovery.ensureMissionLease(missionId);
    if (!mission) throw new Error(`Autonomous Mission not found: ${missionId}`);
    this.recovery.repository.checkpoint({ missionId, ...(mission.currentStepId ? { stepId: mission.currentStepId } : {}),
      eventType: "PLAN_CREATED", state: { schemaVersion: 1, missionEvent: "CODEX_PLAN_PROJECTED",
        planSource: "CODEX", runtimeGeneratedPlan: false, nonce: projection.nonce,
        phase: projection.items[0]!.phase, step: projection.items[0]!.step,
        progress: projection.items[0]!.progress, evidence: projection.items[0]!.evidence,
        items: projection.items, sha256: projection.sha256 } }, mission.fencingToken);
    return projection;
  }

  projectNativePlan(missionId: string): CodexPlanProjection | null {
    const pending = this.pending(missionId);
    const operations = this.recovery.repository.listOperations(missionId);
    const projectedOperationIds = new Set(this.recovery.repository.listCheckpoints(missionId).flatMap(checkpoint => {
      if (!checkpoint.state || typeof checkpoint.state !== "object" || Array.isArray(checkpoint.state)) return [];
      const sourceOperationId = (checkpoint.state as Record<string, unknown>).sourceOperationId;
      return typeof sourceOperationId === "string" ? [sourceOperationId] : [];
    }));
    const operation = [...operations].reverse().find(value => value.toolName === "update_plan"
      && value.status === "COMPLETED" && !projectedOperationIds.has(value.id));
    if (!operation || !operation.input || typeof operation.input !== "object" || Array.isArray(operation.input)) return null;
    const input = operation.input as Partial<NativeCodexPlanInput>;
    if (!Array.isArray(input.plan) || !input.plan.length || input.plan.length > MAX_PLAN_ITEMS) return null;
    const explanation = typeof input.explanation === "string" && input.explanation.trim().length <= MAX_FIELD_CHARS
      ? input.explanation.trim() : "";
    const progress = { pending: "PENDING", in_progress: "IN_PROGRESS", completed: "COMPLETED" } as const;
    const items: CodexPlanItemProjection[] = [];
    for (const item of input.plan) {
      if (!item || typeof item.step !== "string" || !item.step.trim() || item.step.trim().length > MAX_FIELD_CHARS
        || !(item.status in progress)) return null;
      const step = item.step.trim();
      items.push({ phase: explanation || step, step, progress: progress[item.status],
        evidence: explanation ? [explanation] : [] });
    }
    const encoded = JSON.stringify(input);
    const projection: CodexPlanProjection = { schemaVersion: 1, source: "CODEX", missionId,
      nonce: pending?.nonce ?? `native-${operation.id}`, items, sha256: sha256(encoded) };
    const mission = this.recovery.ensureMissionLease(missionId);
    if (!mission) throw new Error(`Autonomous Mission not found: ${missionId}`);
    this.recovery.repository.checkpoint({ missionId, ...(mission.currentStepId ? { stepId: mission.currentStepId } : {}),
      operationId: operation.id, eventType: "PLAN_CREATED", state: { schemaVersion: 1,
        missionEvent: "CODEX_PLAN_PROJECTED", planSource: "CODEX", planTransport: "NATIVE_UPDATE_PLAN",
        runtimeGeneratedPlan: false, nonce: projection.nonce, sourceOperationId: operation.id,
        phase: items[0]!.phase, step: items[0]!.step, progress: items[0]!.progress,
        evidence: items[0]!.evidence, items, sha256: projection.sha256 } }, mission.fencingToken);
    return projection;
  }

  isFramedPlan(missionId: string, raw: string): boolean {
    const pending = this.pending(missionId);
    return Boolean(pending && parseCodexPlanProjection(raw, missionId, pending.nonce));
  }

  prepareExecution(missionId: string, projection: CodexPlanProjection): CodexPlanExecution {
    const mission = this.recovery.ensureMissionLease(missionId);
    if (!mission?.currentStepId) throw new Error(`Autonomous Mission Step not found: ${missionId}`);
    const step = this.recovery.repository.listSteps(missionId).find(value => value.id === mission.currentStepId);
    const previous = step ? this.recovery.repository.listAttempts(missionId)
      .find(value => value.id === step.currentAttemptId) : null;
    if (!step || !previous?.codexThreadId) throw new Error("Codex thread unavailable after plan projection");
    if (previous.status === "STARTED" || previous.status === "ACTIVE") {
      this.recovery.repository.transitionAttempt(previous.id, "SUCCEEDED", mission.fencingToken);
    }
    const attempt = this.recovery.repository.createAttempt({ missionId, stepId: step.id,
      component: "autonomous-plan-execution", recoveryFromAttemptId: previous.id }, mission.fencingToken);
    this.recovery.repository.transitionAttempt(attempt.id, "STARTED", mission.fencingToken);
    let active = this.recovery.repository.transitionAttempt(attempt.id, "ACTIVE", mission.fencingToken);
    active = this.recovery.repository.bindAttemptRuntime(active.id, mission.fencingToken,
      { codexThreadId: previous.codexThreadId });
    this.recovery.repository.checkpoint({ missionId, stepId: step.id, attemptId: active.id,
      eventType: "MODEL_CONTINUATION", state: { schemaVersion: 1,
        missionEvent: "AUTONOMOUS_PLAN_EXECUTION_READY", planSource: "CODEX",
        runtimeGeneratedPlan: false, planSha256: projection.sha256, sameThreadRequired: true } }, mission.fencingToken);
    return {
      projection,
      context: { mission: this.recovery.repository.getMission(missionId)!, step,
        attempt: this.recovery.repository.listAttempts(missionId).find(value => value.id === active.id)! },
      prompt: [
        "Continue autonomously in this same native Codex thread.",
        "The technical plan in native thread history was generated by you and has only been projected durably for progress display.",
        "Now execute that plan using the normal Codex agent loop: inspect, edit, run tests, repair failures, retest, and provide a complete final answer.",
        "Do not ask the user to type continue. The controller does not choose commands, paths, implementation details, or repair strategy.",
        AUTONOMOUS_PATCH_FORMAT_REPAIR_POLICY,
        MISSION_CHECKPOINT_PLAN_CONTRACT,
      ].join("\n"),
    };
  }

  promptFor(goal: string, nonce: string): string {
    return [
      "Work autonomously on the user's goal using the normal native Codex agent loop.",
      "For a multi-step task, generate and maintain the technical plan through Codex's native update_plan mechanism, then inspect, implement, test, repair failures, retest, and finish without asking the user to type continue.",
      "You, the Codex agent, choose every technical phase, step, command, path, and repair strategy. The controller only projects native plan fields verbatim and never generates a technical plan.",
      AUTONOMOUS_PATCH_FORMAT_REPAIR_POLICY,
      MISSION_CHECKPOINT_PLAN_CONTRACT,
      "If the native plan mechanism is unavailable, return the following nonce-framed plan as a planning-only final; the controller will resume this same thread to execute it.",
      "The fallback uses 2 to 32 PLAN_ITEM blocks. PROGRESS is PENDING. Keep every field concise and omit text outside the frame.",
      `<ZLP_CODEX_PLAN nonce="${nonce}">`,
      "<PLAN_ITEM>",
      "<PHASE>phase chosen by Codex</PHASE>",
      "<STEP>technical step chosen by Codex</STEP>",
      "<PROGRESS>PENDING</PROGRESS>",
      "<EVIDENCE>evidence Codex will obtain</EVIDENCE>",
      "</PLAN_ITEM>",
      `(repeat PLAN_ITEM as needed)`,
      `</ZLP_CODEX_PLAN nonce="${nonce}">`,
      `USER_GOAL:\n${goal}`,
    ].join("\n\n");
  }
}
