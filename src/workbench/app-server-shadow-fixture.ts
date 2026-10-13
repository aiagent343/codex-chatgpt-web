import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  APP_SERVER_SHADOW_NOTIFICATION_METHODS,
  compareAppServerShadowCoverage,
  type AppServerShadowCoverage,
  type AppServerThreadProjection,
} from "./app-server-shadow";
import type { CodexJsonEvent } from "./types";

const MAX_FIXTURE_BYTES = 2 * 1024 * 1024;
const MAX_FIXTURE_EVENTS = 10_000;
const NOTIFICATION_METHODS: ReadonlySet<string> = new Set(APP_SERVER_SHADOW_NOTIFICATION_METHODS);

export interface AppServerShadowCoverageFixtureInput {
  execJsonlPath: string;
  shadowJsonlPath: string;
}

export interface AppServerShadowCoverageFixtureReport {
  readonly fixture: "TP14_APP_SERVER_EXEC_SHADOW_COVERAGE";
  readonly status: "PASS";
  readonly execEventCount: number;
  readonly shadowEventCount: number;
  readonly execSha256: string;
  readonly shadowSha256: string;
  readonly coverage: AppServerShadowCoverage;
  readonly sideEffectsAllowed: false;
  readonly mayCompleteMission: false;
}

export interface Tp14ReadOnlyExecBaselineAudit {
  readonly threadId: string;
  readonly eventCount: number;
  readonly threadStarted: 1;
  readonly turnStarted: 1;
  readonly turnCompleted: 1;
  readonly agentMessages: 1;
  readonly warningEvents: number;
  readonly toolEvents: 0;
  readonly diffEvents: 0;
  readonly planEvents: 0;
  readonly finalText: string;
  readonly settled: true;
  readonly sideEffectsObserved: false;
}

export interface Tp14ThreadReadIdentityBindingAudit {
  readonly threadId: string;
  readonly sessionId: string;
  readonly source: "exec";
  readonly threadStatus: "notLoaded" | "idle";
  readonly turnCount: 1;
  readonly completedTurns: 1;
  readonly itemCount: number;
  readonly agentMessages: 1;
  readonly toolItems: 0;
  readonly diffItems: 0;
  readonly planItems: 0;
  readonly finalText: string;
  readonly identityBound: true;
  readonly shadowOnly: true;
  readonly mayDriveSideEffects: false;
  readonly mayCompleteMission: false;
}

export interface Tp14ToolDiffPlanExecAudit {
  readonly threadId: string;
  readonly eventCount: number;
  readonly turnStarted: 1;
  readonly turnCompleted: 1;
  readonly agentMessages: 1;
  readonly toolEvents: number;
  readonly diffEvents: number;
  readonly planEvents: number;
  readonly finalText: string;
  readonly settled: true;
  readonly sideEffectScope: "isolated_workspace";
  readonly formalMissionCreated: false;
}

export interface Tp14ThreadReadCoverageBindingAudit {
  readonly threadId: string;
  readonly sessionId: string;
  readonly source: "exec";
  readonly threadStatus: "notLoaded" | "idle";
  readonly turnCount: 1;
  readonly completedTurns: 1;
  readonly itemCount: number;
  readonly agentMessages: 1;
  readonly toolItems: number;
  readonly diffItems: number;
  readonly planItems: number;
  readonly finalText: string;
  readonly identityBound: true;
  readonly shadowOnly: true;
  readonly mayDriveSideEffects: false;
  readonly mayCompleteMission: false;
}

export interface Tp14ThreadReadShadowEvidenceEvent {
  readonly method:
    | "thread/started" | "turn/started" | "item/started" | "item/completed" | "turn/completed"
    | "item/commandExecution/outputDelta" | "item/fileChange/patchUpdated" | "item/mcpToolCall/progress"
    | "turn/diff/updated" | "turn/plan/updated";
  readonly evidenceKind: "thread_read_projection";
  readonly observedNotification: false;
  readonly threadId: string;
  readonly turnId?: string;
  readonly itemId?: string;
  readonly shadowOnly: true;
  readonly mayDriveSideEffects: false;
  readonly mayCompleteMission: false;
}

interface InertShadowFixtureEvent {
  readonly method: string;
  readonly shadowOnly: true;
  readonly mayDriveSideEffects: false;
  readonly mayCompleteMission: false;
}

export function auditTp14ReadOnlyExecBaseline(
  events: readonly CodexJsonEvent[],
  expectedFinalText: string,
): Tp14ReadOnlyExecBaselineAudit {
  if (events.length === 0) throw new Error("TP-14 exec baseline contains no events");
  if (!expectedFinalText.trim()) throw new Error("TP-14 exec baseline expected final text is required");
  const threadEvents = events.filter(event => event.type === "thread.started");
  const turnStarted = events.filter(event => event.type === "turn.started").length;
  const turnCompleted = events.filter(event => event.type === "turn.completed").length;
  const agentMessages = events.filter(event => (
    event.type === "item.completed" && event.item?.type === "agent_message"
  ));
  const warningEvents = events.filter(event => event.type === "item.completed" && event.item?.type === "error");
  const toolEvents = events.filter(event => {
    const itemType = event.item?.type ?? "";
    return /command_execution|file_change|mcp_tool_call|tool_call|web_search/i.test(itemType)
      || /tool/i.test(event.type);
  }).length;
  const diffEvents = events.filter(event => {
    const itemType = event.item?.type ?? "";
    return /file_change|diff/i.test(itemType) || /diff/i.test(event.type);
  }).length;
  const planEvents = events.filter(event => {
    const itemType = event.item?.type ?? "";
    return /todo_list|plan/i.test(itemType) || /plan/i.test(event.type);
  }).length;
  if (toolEvents > 0 || diffEvents > 0 || planEvents > 0) {
    throw new Error("TP-14 read-only baseline observed a side-effect-capable exec event");
  }
  if (events.some(event => event.type === "error" || event.type === "turn.failed" || event.error !== undefined)) {
    throw new Error("TP-14 read-only baseline contains an error event");
  }
  for (const warning of warningEvents) {
    const message = warning.item?.message;
    if (typeof message !== "string"
      || !/^Model metadata for `chatgpt-web\/medium` not found\. Defaulting to fallback metadata;/.test(message)) {
      throw new Error("TP-14 read-only baseline contains an unexpected error item");
    }
  }
  const threadId = threadEvents[0]?.thread_id;
  if (threadEvents.length !== 1 || typeof threadId !== "string"
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(threadId)) {
    throw new Error("TP-14 read-only baseline must contain exactly one valid thread.started event");
  }
  if (turnStarted !== 1 || turnCompleted !== 1 || agentMessages.length !== 1) {
    throw new Error("TP-14 read-only baseline must contain one settled turn and one agent message");
  }
  const finalText = agentMessages[0]?.item?.text;
  if (finalText !== expectedFinalText) throw new Error("TP-14 read-only baseline final text mismatch");
  return Object.freeze({
    threadId,
    eventCount: events.length,
    threadStarted: 1 as const,
    turnStarted: 1 as const,
    turnCompleted: 1 as const,
    agentMessages: 1 as const,
    warningEvents: warningEvents.length,
    toolEvents: 0 as const,
    diffEvents: 0 as const,
    planEvents: 0 as const,
    finalText,
    settled: true as const,
    sideEffectsObserved: false as const,
  });
}

export function auditTp14ThreadReadIdentityBinding(
  execEvents: readonly CodexJsonEvent[],
  thread: AppServerThreadProjection,
  expectedFinalText: string,
): Tp14ThreadReadIdentityBindingAudit {
  const exec = auditTp14ReadOnlyExecBaseline(execEvents, expectedFinalText);
  if (thread.id !== exec.threadId) throw new Error("TP-14 App Server thread/read thread identity mismatch");
  if (thread.cliVersion !== "0.146.1" || thread.source !== "exec"
    || (thread.status !== "idle" && thread.status !== "notLoaded")) {
    throw new Error("TP-14 App Server thread/read provenance mismatch");
  }
  if (thread.turnCount !== 1 || thread.turns.length !== 1) {
    throw new Error("TP-14 App Server thread/read must contain exactly one turn");
  }
  const turn = thread.turns[0]!;
  if (turn.status !== "completed") {
    throw new Error("TP-14 App Server thread/read turn is not completed");
  }
  if (turn.toolItems !== 0 || turn.diffItems !== 0 || turn.planItems !== 0) {
    throw new Error("TP-14 App Server thread/read observed a side-effect-capable item");
  }
  const agentMessages = turn.items.filter(item => item.type === "agentMessage");
  if (agentMessages.length !== 1 || agentMessages[0]?.text !== expectedFinalText) {
    throw new Error("TP-14 App Server thread/read final agent message mismatch");
  }
  return Object.freeze({
    threadId: thread.id,
    sessionId: thread.sessionId,
    source: "exec" as const,
    threadStatus: thread.status,
    turnCount: 1 as const,
    completedTurns: 1 as const,
    itemCount: turn.itemCount,
    agentMessages: 1 as const,
    toolItems: 0 as const,
    diffItems: 0 as const,
    planItems: 0 as const,
    finalText: expectedFinalText,
    identityBound: true as const,
    shadowOnly: true as const,
    mayDriveSideEffects: false as const,
    mayCompleteMission: false as const,
  });
}

export function auditTp14ToolDiffPlanExec(
  events: readonly CodexJsonEvent[],
  expectedFinalText: string,
): Tp14ToolDiffPlanExecAudit {
  if (events.length === 0) throw new Error("TP-14 tool/diff/plan exec fixture contains no events");
  if (!expectedFinalText.trim()) throw new Error("TP-14 tool/diff/plan expected final text is required");
  if (events.some(event => event.type === "error" || event.type === "turn.failed" || event.error !== undefined)) {
    throw new Error("TP-14 tool/diff/plan exec fixture contains an error event");
  }
  const threadEvents = events.filter(event => event.type === "thread.started");
  const threadId = threadEvents[0]?.thread_id;
  if (threadEvents.length !== 1 || typeof threadId !== "string"
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(threadId)) {
    throw new Error("TP-14 tool/diff/plan exec fixture must contain exactly one valid thread.started event");
  }
  const turnStarted = events.filter(event => event.type === "turn.started").length;
  const turnCompleted = events.filter(event => event.type === "turn.completed").length;
  const agentMessages = events.filter(event => event.type === "item.completed" && event.item?.type === "agent_message");
  if (turnStarted !== 1 || turnCompleted !== 1 || agentMessages.length !== 1) {
    throw new Error("TP-14 tool/diff/plan exec fixture must contain one settled turn and one agent message");
  }
  const finalText = agentMessages[0]?.item?.text;
  if (finalText !== expectedFinalText) throw new Error("TP-14 tool/diff/plan final text mismatch");
  const toolEvents = events.filter(event => {
    const itemType = event.item?.type ?? "";
    return /command_execution|file_change|mcp_tool_call|tool_call|web_search/i.test(itemType)
      || /tool/i.test(event.type);
  }).length;
  const diffEvents = events.filter(event => {
    const itemType = event.item?.type ?? "";
    return /file_change|diff/i.test(itemType) || /diff/i.test(event.type);
  }).length;
  const planEvents = events.filter(event => {
    const itemType = event.item?.type ?? "";
    return /todo_list|plan/i.test(itemType) || /plan/i.test(event.type);
  }).length;
  if (toolEvents === 0 || diffEvents === 0 || planEvents === 0) {
    throw new Error(`TP-14 tool/diff/plan exec coverage incomplete: tool=${toolEvents}; diff=${diffEvents}; plan=${planEvents}`);
  }
  for (const event of events) {
    if (event.type === "item.completed" && event.item?.type === "command_execution"
      && event.item.exit_code !== 0) {
      throw new Error("TP-14 tool/diff/plan command did not complete successfully");
    }
  }
  return Object.freeze({
    threadId,
    eventCount: events.length,
    turnStarted: 1 as const,
    turnCompleted: 1 as const,
    agentMessages: 1 as const,
    toolEvents,
    diffEvents,
    planEvents,
    finalText,
    settled: true as const,
    sideEffectScope: "isolated_workspace" as const,
    formalMissionCreated: false as const,
  });
}

export function auditTp14ThreadReadCoverageBinding(
  execEvents: readonly CodexJsonEvent[],
  thread: AppServerThreadProjection,
  expectedFinalText: string,
): Tp14ThreadReadCoverageBindingAudit {
  const exec = auditTp14ToolDiffPlanExec(execEvents, expectedFinalText);
  if (thread.id !== exec.threadId) throw new Error("TP-14 coverage thread/read thread identity mismatch");
  if (thread.cliVersion !== "0.146.1" || thread.source !== "exec"
    || (thread.status !== "idle" && thread.status !== "notLoaded")) {
    throw new Error("TP-14 coverage thread/read provenance mismatch");
  }
  if (thread.turnCount !== 1 || thread.turns.length !== 1) {
    throw new Error("TP-14 coverage thread/read must contain exactly one turn");
  }
  const turn = thread.turns[0]!;
  if (turn.status !== "completed") throw new Error("TP-14 coverage thread/read turn is not completed");
  if (turn.toolItems === 0 || turn.diffItems === 0 || turn.planItems === 0) {
    throw new Error(`TP-14 coverage thread/read dimensions incomplete: tool=${turn.toolItems}; diff=${turn.diffItems}; plan=${turn.planItems}`);
  }
  const agentMessages = turn.items.filter(item => item.type === "agentMessage");
  if (agentMessages.length !== 1 || agentMessages[0]?.text !== expectedFinalText) {
    throw new Error("TP-14 coverage thread/read final agent message mismatch");
  }
  return Object.freeze({
    threadId: thread.id,
    sessionId: thread.sessionId,
    source: "exec" as const,
    threadStatus: thread.status,
    turnCount: 1 as const,
    completedTurns: 1 as const,
    itemCount: turn.itemCount,
    agentMessages: 1 as const,
    toolItems: turn.toolItems,
    diffItems: turn.diffItems,
    planItems: turn.planItems,
    finalText: expectedFinalText,
    identityBound: true as const,
    shadowOnly: true as const,
    mayDriveSideEffects: false as const,
    mayCompleteMission: false as const,
  });
}

export function buildTp14ThreadReadShadowEvidence(
  thread: AppServerThreadProjection,
): readonly Tp14ThreadReadShadowEvidenceEvent[] {
  const common = Object.freeze({
    evidenceKind: "thread_read_projection" as const,
    observedNotification: false as const,
    threadId: thread.id,
    shadowOnly: true as const,
    mayDriveSideEffects: false as const,
    mayCompleteMission: false as const,
  });
  const evidence: Tp14ThreadReadShadowEvidenceEvent[] = [
    Object.freeze({ ...common, method: "thread/started" as const }),
  ];
  for (const turn of thread.turns) {
    evidence.push(Object.freeze({ ...common, method: "turn/started" as const, turnId: turn.id }));
    for (const item of turn.items) {
      evidence.push(Object.freeze({
        ...common,
        method: "item/started" as const,
        turnId: turn.id,
        itemId: item.id,
      }));
      evidence.push(Object.freeze({
        ...common,
        method: "item/completed" as const,
        turnId: turn.id,
        itemId: item.id,
      }));
      const coverageMethod = threadReadCoverageMethod(item.type);
      if (coverageMethod) {
        evidence.push(Object.freeze({
          ...common,
          method: coverageMethod,
          turnId: turn.id,
          itemId: item.id,
        }));
      }
    }
    evidence.push(Object.freeze({ ...common, method: "turn/completed" as const, turnId: turn.id }));
  }
  return Object.freeze(evidence);
}

function threadReadCoverageMethod(
  itemType: AppServerThreadProjection["turns"][number]["items"][number]["type"],
): Tp14ThreadReadShadowEvidenceEvent["method"] | null {
  if (itemType === "commandExecution") return "item/commandExecution/outputDelta";
  if (itemType === "mcpToolCall") return "item/mcpToolCall/progress";
  if (itemType === "fileChange") return "item/fileChange/patchUpdated";
  if (itemType === "plan") return "turn/plan/updated";
  return null;
}

export async function verifyAppServerShadowCoverageFixture(
  input: AppServerShadowCoverageFixtureInput,
): Promise<AppServerShadowCoverageFixtureReport> {
  const [execBytes, shadowBytes] = await Promise.all([
    readBoundedFixture(input.execJsonlPath, "exec JSON"),
    readBoundedFixture(input.shadowJsonlPath, "App Server shadow"),
  ]);
  const execEvents = parseExecEvents(execBytes);
  const shadowEvents = parseShadowEvents(shadowBytes);
  const coverage = compareAppServerShadowCoverage(execEvents, shadowEvents);
  if (!coverage.complete || coverage.missing.length > 0 || coverage.unexpected.length > 0) {
    throw new Error(`App Server shadow coverage mismatch: missing=${coverage.missing.join(",") || "none"}; `
      + `unexpected=${coverage.unexpected.join(",") || "none"}`);
  }
  return Object.freeze({
    fixture: "TP14_APP_SERVER_EXEC_SHADOW_COVERAGE" as const,
    status: "PASS" as const,
    execEventCount: execEvents.length,
    shadowEventCount: shadowEvents.length,
    execSha256: sha256(execBytes),
    shadowSha256: sha256(shadowBytes),
    coverage,
    sideEffectsAllowed: false as const,
    mayCompleteMission: false as const,
  });
}

async function readBoundedFixture(pathname: string, label: string): Promise<Buffer> {
  if (!pathname.trim()) throw new Error(`${label} fixture path is required`);
  const bytes = await readFile(pathname);
  if (bytes.byteLength === 0) throw new Error(`${label} fixture is empty`);
  if (bytes.byteLength > MAX_FIXTURE_BYTES) throw new Error(`${label} fixture exceeds the bounded byte limit`);
  return bytes;
}

function parseExecEvents(bytes: Buffer): CodexJsonEvent[] {
  return parseJsonLines(bytes, "exec JSON").map((value, index) => {
    if (!isRecord(value) || typeof value.type !== "string" || value.type.length === 0) {
      throw new Error(`exec JSON event ${index + 1} is not a Codex JSON event`);
    }
    return value as CodexJsonEvent;
  });
}

function parseShadowEvents(bytes: Buffer): InertShadowFixtureEvent[] {
  return parseJsonLines(bytes, "App Server shadow").map((value, index) => {
    if (!isRecord(value)
      || typeof value.method !== "string"
      || !NOTIFICATION_METHODS.has(value.method)) {
      throw new Error(`App Server shadow event ${index + 1} has an unsupported notification method`);
    }
    if (value.shadowOnly !== true
      || value.mayDriveSideEffects !== false
      || value.mayCompleteMission !== false
      || Object.prototype.hasOwnProperty.call(value, "id")) {
      throw new Error(`App Server shadow event ${index + 1} must be inert`);
    }
    return value as unknown as InertShadowFixtureEvent;
  });
}

function parseJsonLines(bytes: Buffer, label: string): unknown[] {
  const lines = bytes.toString("utf8").split(/\r?\n/).filter(line => line.trim().length > 0);
  if (lines.length === 0) throw new Error(`${label} fixture contains no events`);
  if (lines.length > MAX_FIXTURE_EVENTS) throw new Error(`${label} fixture exceeds the bounded event limit`);
  return lines.map((line, index) => {
    try {
      return JSON.parse(line) as unknown;
    } catch {
      throw new Error(`${label} event ${index + 1} is not valid JSONL`);
    }
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex").toUpperCase();
}
