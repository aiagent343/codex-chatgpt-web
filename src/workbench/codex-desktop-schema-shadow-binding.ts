import { canonicalJsonSha256 } from "../provenance/source-baseline";
import {
  APP_SERVER_SHADOW_COVERAGE_DIMENSIONS,
  PINNED_APP_SERVER_SCHEMA_BYTES,
  assertPinnedAppServerProtocol,
  assertPinnedAppServerSchemaGenerator,
  compareAppServerShadowCoverage,
  type AppServerProtocolIdentity,
  type AppServerShadowCoverage,
  type VerifiedAppServerSchemaFiles,
} from "./app-server-shadow";
import type { Tp14CodexDesktopNativeAuditReport } from "./codex-desktop-native-audit";
import type { CodexJsonEvent } from "./types";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;

export interface Tp14DesktopSchemaShadowBindingIdentity {
  readonly threadId: string;
  readonly turnId: string;
  readonly sourceCommit: string;
  readonly selectedEventSha256: string;
}

export interface Tp14DesktopShadowSequenceEvent {
  readonly ordinal: number;
  readonly eventId: string;
  readonly method:
    | "thread/started"
    | "turn/started"
    | "item/started"
    | "item/completed"
    | "item/commandExecution/outputDelta"
    | "item/fileChange/patchUpdated"
    | "turn/diff/updated"
    | "turn/plan/updated"
    | "turn/completed";
  readonly threadId: string;
  readonly turnId?: string;
  readonly itemId?: string;
  readonly evidenceKind: "deterministic_schema_shadow";
  readonly shadowOnly: true;
  readonly mayDriveSideEffects: false;
  readonly mayCompleteMission: false;
}

export interface Tp14DesktopShadowSequenceAudit {
  readonly eventCount: number;
  readonly duplicates: 0;
  readonly reordered: 0;
  readonly coverage: AppServerShadowCoverage;
  readonly complete: true;
}

export interface Tp14DesktopSchemaShadowBindingEnvelope {
  readonly fixture: "TP14_DESKTOP_SCHEMA_SHADOW_BINDING";
  readonly envelopeVersion: 2;
  readonly status: "PASS";
  readonly desktop: Readonly<{
    threadId: string;
    turnId: string;
    sourceCommit: string;
    startedAt: string;
    completedAt: string;
    selectedEventCount: number;
    selectedEventSha256: string;
    toolCalls: number;
    toolOutputs: number;
    planUpdates: number;
    diffApplications: number;
    coverage: Tp14CodexDesktopNativeAuditReport["coverage"];
  }>;
  readonly protocol: Readonly<{
    identity: AppServerProtocolIdentity;
    generator: VerifiedAppServerSchemaFiles["generator"];
    combinedSchemaBytes: number;
    v2SchemaBytes: number;
    v2SchemaObservedRawSha256: string;
  }>;
  readonly shadow: Readonly<{
    sequence: Tp14DesktopShadowSequenceAudit;
    shadowOnly: true;
    mayDriveSideEffects: false;
    mayCompleteMission: false;
  }>;
  readonly safety: Readonly<{
    launchesExternalCodex: false;
    requiresSandboxSetup: false;
    requiresUac: false;
    createsMission: false;
    createsDispatch: false;
    createsOperation: false;
  }>;
  readonly evidenceSha256: string;
}

export function buildTp14DesktopShadowSequence(
  identity: Pick<Tp14DesktopSchemaShadowBindingIdentity, "threadId" | "turnId">,
): readonly Tp14DesktopShadowSequenceEvent[] {
  assertStableIdentity(identity.threadId, identity.turnId);
  const common = {
    threadId: identity.threadId,
    evidenceKind: "deterministic_schema_shadow" as const,
    shadowOnly: true as const,
    mayDriveSideEffects: false as const,
    mayCompleteMission: false as const,
  };
  const turn = { ...common, turnId: identity.turnId };
  const events: Tp14DesktopShadowSequenceEvent[] = [
    event(1, "thread-started", "thread/started", common),
    event(2, "turn-started", "turn/started", turn),
    event(3, "tool-started", "item/started", { ...turn, itemId: "desktop-tool-coverage" }),
    event(4, "tool-output", "item/commandExecution/outputDelta", { ...turn, itemId: "desktop-tool-coverage" }),
    event(5, "tool-completed", "item/completed", { ...turn, itemId: "desktop-tool-coverage" }),
    event(6, "diff-started", "item/started", { ...turn, itemId: "desktop-diff-coverage" }),
    event(7, "diff-updated", "item/fileChange/patchUpdated", { ...turn, itemId: "desktop-diff-coverage" }),
    event(8, "turn-diff", "turn/diff/updated", turn),
    event(9, "diff-completed", "item/completed", { ...turn, itemId: "desktop-diff-coverage" }),
    event(10, "plan-started", "item/started", { ...turn, itemId: "desktop-plan-coverage" }),
    event(11, "plan-updated", "turn/plan/updated", turn),
    event(12, "plan-completed", "item/completed", { ...turn, itemId: "desktop-plan-coverage" }),
    event(13, "turn-completed", "turn/completed", turn),
  ];
  return deepFreeze(events);
}

export function auditTp14DesktopShadowSequence(
  events: readonly Tp14DesktopShadowSequenceEvent[],
  identity: Pick<Tp14DesktopSchemaShadowBindingIdentity, "threadId" | "turnId">,
): Tp14DesktopShadowSequenceAudit {
  assertStableIdentity(identity.threadId, identity.turnId);
  if (events.length === 0) throw new Error("TP-14 Desktop shadow sequence contains no events");
  const eventIds = new Set<string>();
  const activeItems = new Set<string>();
  let threadStarted = false;
  let turnStarted = false;
  let turnCompleted = false;
  for (const [index, value] of events.entries()) {
    if (value.ordinal !== index + 1) throw new Error("TP-14 Desktop shadow sequence is reordered");
    if (!value.eventId || eventIds.has(value.eventId)) {
      throw new Error("TP-14 Desktop shadow sequence contains a duplicate event id");
    }
    eventIds.add(value.eventId);
    if (value.threadId !== identity.threadId
      || (value.turnId !== undefined && value.turnId !== identity.turnId)) {
      throw new Error("TP-14 Desktop shadow sequence identity mismatch");
    }
    if (value.evidenceKind !== "deterministic_schema_shadow"
      || value.shadowOnly !== true
      || value.mayDriveSideEffects !== false
      || value.mayCompleteMission !== false) {
      throw new Error("TP-14 Desktop shadow sequence is not inert");
    }
    if (value.method === "thread/started") {
      if (index !== 0 || threadStarted) throw new Error("TP-14 Desktop shadow thread lifecycle is reordered");
      threadStarted = true;
      continue;
    }
    if (!threadStarted) throw new Error("TP-14 Desktop shadow event arrived before thread/started");
    if (value.method === "turn/started") {
      if (turnStarted || turnCompleted) throw new Error("TP-14 Desktop shadow turn lifecycle is reordered");
      turnStarted = true;
      continue;
    }
    if (!turnStarted || turnCompleted) throw new Error("TP-14 Desktop shadow event is outside the active turn");
    if (value.method === "item/started") {
      if (!value.itemId || activeItems.has(value.itemId)) {
        throw new Error("TP-14 Desktop shadow item lifecycle is duplicated");
      }
      activeItems.add(value.itemId);
      continue;
    }
    if (value.method === "item/completed") {
      if (!value.itemId || !activeItems.delete(value.itemId)) {
        throw new Error("TP-14 Desktop shadow item completion is reordered");
      }
      continue;
    }
    if (value.method.startsWith("item/") && (!value.itemId || !activeItems.has(value.itemId))) {
      throw new Error("TP-14 Desktop shadow item evidence is reordered");
    }
    if (value.method === "turn/completed") {
      if (index !== events.length - 1 || activeItems.size > 0) {
        throw new Error("TP-14 Desktop shadow turn completed before all items settled");
      }
      turnCompleted = true;
    }
  }
  if (!threadStarted || !turnStarted || !turnCompleted || activeItems.size > 0) {
    throw new Error("TP-14 Desktop shadow lifecycle is incomplete");
  }
  const coverage = compareAppServerShadowCoverage(deterministicExecCoverageEvents(), events);
  if (!coverage.complete || coverage.missing.length > 0 || coverage.unexpected.length > 0
    || APP_SERVER_SHADOW_COVERAGE_DIMENSIONS.some(dimension => (
      coverage.exec[dimension] < 1 || coverage.shadow[dimension] < 1
    ))) {
    throw new Error("TP-14 Desktop shadow coverage is incomplete");
  }
  return deepFreeze({
    eventCount: events.length,
    duplicates: 0 as const,
    reordered: 0 as const,
    coverage,
    complete: true as const,
  });
}

export function bindTp14DesktopSchemaShadowEvidence(input: Readonly<{
  desktop: Tp14CodexDesktopNativeAuditReport;
  expectedIdentity: Tp14DesktopSchemaShadowBindingIdentity;
  schemas: VerifiedAppServerSchemaFiles;
  shadowEvents: readonly Tp14DesktopShadowSequenceEvent[];
}>): Tp14DesktopSchemaShadowBindingEnvelope {
  const { desktop, expectedIdentity, schemas } = input;
  assertExpectedDesktopIdentity(desktop, expectedIdentity);
  assertPinnedAppServerProtocol(schemas.identity);
  assertPinnedAppServerSchemaGenerator(schemas.generator);
  if (schemas.combinedSchemaBytes !== PINNED_APP_SERVER_SCHEMA_BYTES.combined
    || schemas.v2SchemaBytes !== PINNED_APP_SERVER_SCHEMA_BYTES.v2) {
    throw new Error("TP-14 Desktop schema byte counts mismatch");
  }
  if (!SHA256_PATTERN.test(schemas.v2SchemaObservedRawSha256)) {
    throw new Error("TP-14 Desktop observed v2 schema raw digest is invalid");
  }
  if (desktop.status !== "PASS" || desktop.executionSurface !== "codex_desktop_native"
    || desktop.selectedEventCount < 1 || desktop.toolCalls < 1
    || desktop.toolCalls !== desktop.toolOutputs || desktop.planUpdates < 1 || desktop.diffApplications < 1
    || Object.values(desktop.coverage).some(value => value !== true)) {
    throw new Error("TP-14 Desktop parity coverage is incomplete");
  }
  if (desktop.auditorLaunchesExternalCodex !== false
    || desktop.auditorRequiresSandboxSetup !== false
    || desktop.auditorRequiresUac !== false
    || desktop.shadowOnly !== true
    || desktop.mayDriveSideEffects !== false
    || desktop.mayCompleteMission !== false) {
    throw new Error("TP-14 Desktop parity evidence violates the inert execution contract");
  }
  const sequence = auditTp14DesktopShadowSequence(input.shadowEvents, expectedIdentity);
  const body = deepFreeze({
    fixture: "TP14_DESKTOP_SCHEMA_SHADOW_BINDING" as const,
    envelopeVersion: 2 as const,
    status: "PASS" as const,
    desktop: {
      threadId: desktop.threadId,
      turnId: desktop.turnId,
      sourceCommit: desktop.sourceCommit,
      startedAt: desktop.startedAt,
      completedAt: desktop.completedAt,
      selectedEventCount: desktop.selectedEventCount,
      selectedEventSha256: desktop.selectedEventSha256.toUpperCase(),
      toolCalls: desktop.toolCalls,
      toolOutputs: desktop.toolOutputs,
      planUpdates: desktop.planUpdates,
      diffApplications: desktop.diffApplications,
      coverage: desktop.coverage,
    },
    protocol: {
      identity: schemas.identity,
      generator: schemas.generator,
      combinedSchemaBytes: schemas.combinedSchemaBytes,
      v2SchemaBytes: schemas.v2SchemaBytes,
      v2SchemaObservedRawSha256: schemas.v2SchemaObservedRawSha256.toUpperCase(),
    },
    shadow: {
      sequence,
      shadowOnly: true as const,
      mayDriveSideEffects: false as const,
      mayCompleteMission: false as const,
    },
    safety: {
      launchesExternalCodex: false as const,
      requiresSandboxSetup: false as const,
      requiresUac: false as const,
      createsMission: false as const,
      createsDispatch: false as const,
      createsOperation: false as const,
    },
  });
  return deepFreeze({
    ...body,
    evidenceSha256: canonicalJsonSha256(JSON.stringify(body)),
  });
}

function assertExpectedDesktopIdentity(
  desktop: Tp14CodexDesktopNativeAuditReport,
  expected: Tp14DesktopSchemaShadowBindingIdentity,
): void {
  assertStableIdentity(expected.threadId, expected.turnId);
  if (!/^[0-9a-f]{7,64}$/i.test(expected.sourceCommit)) {
    throw new Error("TP-14 Desktop expected source commit is invalid");
  }
  if (!SHA256_PATTERN.test(expected.selectedEventSha256)) {
    throw new Error("TP-14 Desktop expected event digest is invalid");
  }
  if (desktop.threadId !== expected.threadId
    || desktop.turnId !== expected.turnId
    || desktop.sourceCommit.toLowerCase() !== expected.sourceCommit.toLowerCase()
    || desktop.selectedEventSha256.toLowerCase() !== expected.selectedEventSha256.toLowerCase()) {
    throw new Error("TP-14 Desktop stable evidence identity mismatch");
  }
}

function assertStableIdentity(threadId: string, turnId: string): void {
  if (!UUID_PATTERN.test(threadId) || !UUID_PATTERN.test(turnId)) {
    throw new Error("TP-14 Desktop thread/turn identity is invalid");
  }
}

function event(
  ordinal: number,
  eventId: string,
  method: Tp14DesktopShadowSequenceEvent["method"],
  identity: Omit<Tp14DesktopShadowSequenceEvent, "ordinal" | "eventId" | "method">,
): Tp14DesktopShadowSequenceEvent {
  return Object.freeze({ ordinal, eventId, method, ...identity });
}

function deterministicExecCoverageEvents(): readonly CodexJsonEvent[] {
  return Object.freeze([
    { type: "thread.started" },
    { type: "turn.started" },
    { type: "item.started", item: { id: "desktop-tool-coverage", type: "command_execution" } },
    { type: "item.completed", item: { id: "desktop-diff-coverage", type: "file_change" } },
    { type: "item.completed", item: { id: "desktop-plan-coverage", type: "todo_list" } },
    { type: "turn.completed" },
  ]);
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
    if (!Object.isFrozen(value)) Object.freeze(value);
  }
  return value;
}
