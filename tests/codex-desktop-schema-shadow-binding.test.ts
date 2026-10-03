import { describe, expect, test } from "bun:test";
import {
  bindTp14DesktopSchemaShadowEvidence,
  buildTp14DesktopShadowSequence,
  auditTp14DesktopShadowSequence,
} from "../src/workbench/codex-desktop-schema-shadow-binding";
import {
  PINNED_APP_SERVER_PROTOCOL,
  PINNED_APP_SERVER_SCHEMA_GENERATOR,
} from "../src/workbench/app-server-shadow";
import type { Tp14CodexDesktopNativeAuditReport } from "../src/workbench/codex-desktop-native-audit";

const identity = {
  threadId: "019fee52-5ff3-75a2-be85-44821b9c1c62",
  turnId: "01a05f82-1acd-7a90-a14b-802c6c481d8b",
  sourceCommit: "7c9788c813093fec5b006746d2bfcdc747356dea",
  selectedEventSha256: "f85912ea57735fef6adfb5ca5cff8a0a62821bcb6fa2b45fe613f46615bcb530",
} as const;

const desktop: Tp14CodexDesktopNativeAuditReport = Object.freeze({
  fixture: "TP14_CODEX_DESKTOP_NATIVE_PARITY",
  status: "PASS",
  executionSurface: "codex_desktop_native",
  ...identity,
  startedAt: "2026-09-02T00:25:57.225Z",
  completedAt: "2026-09-02T00:47:19.134Z",
  selectedEventCount: 324,
  toolCalls: 56,
  toolOutputs: 56,
  planUpdates: 5,
  diffApplications: 4,
  coverage: Object.freeze({ thread: true, turn: true, item: true, tool: true, diff: true, plan: true }),
  auditorLaunchesExternalCodex: false,
  auditorRequiresSandboxSetup: false,
  auditorRequiresUac: false,
  shadowOnly: true,
  mayDriveSideEffects: false,
  mayCompleteMission: false,
});

const schemas = Object.freeze({
  identity: PINNED_APP_SERVER_PROTOCOL,
  generator: PINNED_APP_SERVER_SCHEMA_GENERATOR,
  combinedSchemaBytes: 590478,
  v2SchemaBytes: 498606,
  v2SchemaObservedRawSha256: "1087B32757030C1B117BAF179EB9E01AB6335A110EBF80248DD02FE170F6DEB1",
});

describe("TP-14 Codex Desktop schema/shadow evidence binding", () => {
  test("binds stable Desktop identity, pinned schema bytes, and complete inert shadow coverage", () => {
    const shadowEvents = buildTp14DesktopShadowSequence(identity);
    const envelope = bindTp14DesktopSchemaShadowEvidence({ desktop, expectedIdentity: identity, schemas, shadowEvents });

    expect(envelope).toMatchObject({
      fixture: "TP14_DESKTOP_SCHEMA_SHADOW_BINDING",
      envelopeVersion: 2,
      status: "PASS",
      desktop: {
        ...identity,
        selectedEventSha256: identity.selectedEventSha256.toUpperCase(),
        toolCalls: 56,
        toolOutputs: 56,
      },
      protocol: {
        identity: PINNED_APP_SERVER_PROTOCOL,
        generator: PINNED_APP_SERVER_SCHEMA_GENERATOR,
        combinedSchemaBytes: 590478,
        v2SchemaBytes: 498606,
        v2SchemaObservedRawSha256: schemas.v2SchemaObservedRawSha256,
      },
      shadow: {
        sequence: {
          eventCount: 13,
          duplicates: 0,
          reordered: 0,
          coverage: {
            missing: [],
            unexpected: [],
            complete: true,
          },
          complete: true,
        },
        shadowOnly: true,
        mayDriveSideEffects: false,
        mayCompleteMission: false,
      },
      safety: {
        launchesExternalCodex: false,
        requiresSandboxSetup: false,
        requiresUac: false,
        createsMission: false,
        createsDispatch: false,
        createsOperation: false,
      },
    });
    expect(envelope.evidenceSha256).toMatch(/^[0-9A-F]{64}$/);
    expect(Object.isFrozen(envelope)).toBe(true);
    expect(Object.isFrozen(envelope.shadow.sequence.coverage.exec)).toBe(true);
    expect(auditTp14DesktopShadowSequence(shadowEvents, identity).coverage)
      .toMatchObject({
        exec: { thread: 1, turn: 2, item: 3, tool: 2, diff: 1, plan: 1 },
        shadow: { thread: 1, turn: 2, item: 8, tool: 2, diff: 2, plan: 1 },
      });
  });

  test("fails closed for Desktop identity or pinned schema mismatch", () => {
    const shadowEvents = buildTp14DesktopShadowSequence(identity);
    expect(() => bindTp14DesktopSchemaShadowEvidence({
      desktop,
      expectedIdentity: { ...identity, sourceCommit: "69d7706650a24a98efb9d7fe7052eb7d8ab8e878" },
      schemas,
      shadowEvents,
    })).toThrow("stable evidence identity mismatch");
    expect(() => bindTp14DesktopSchemaShadowEvidence({
      desktop,
      expectedIdentity: identity,
      schemas: { ...schemas, identity: { ...PINNED_APP_SERVER_PROTOCOL, codexVersion: "0.147.0" } },
      shadowEvents,
    })).toThrow("protocol fingerprint mismatch");
  });

  test("fails closed for duplicate, reordered, incomplete, or identity-mismatched shadow evidence", () => {
    const events = [...buildTp14DesktopShadowSequence(identity)];
    expect(() => auditTp14DesktopShadowSequence([
      events[0]!,
      { ...events[1]!, ordinal: 1 },
    ], identity)).toThrow("reordered");
    expect(() => auditTp14DesktopShadowSequence([
      events[0]!,
      { ...events[1]!, eventId: events[0]!.eventId },
    ], identity)).toThrow("duplicate event id");
    expect(() => auditTp14DesktopShadowSequence(
      events.filter(value => value.method !== "turn/plan/updated")
        .map((value, index) => ({ ...value, ordinal: index + 1 })),
      identity,
    )).toThrow("coverage is incomplete");
    expect(() => auditTp14DesktopShadowSequence([
      events[0]!,
      { ...events[1]!, threadId: "019fee52-5ff3-75a2-be85-44821b9c1c63" },
    ], identity)).toThrow("identity mismatch");
  });

  test("fails closed when Desktop parity coverage is incomplete or unsafe", () => {
    const shadowEvents = buildTp14DesktopShadowSequence(identity);
    expect(() => bindTp14DesktopSchemaShadowEvidence({
      desktop: { ...desktop, toolOutputs: 55 },
      expectedIdentity: identity,
      schemas,
      shadowEvents,
    })).toThrow("parity coverage is incomplete");
    expect(() => bindTp14DesktopSchemaShadowEvidence({
      desktop: { ...desktop, auditorRequiresUac: true } as unknown as Tp14CodexDesktopNativeAuditReport,
      expectedIdentity: identity,
      schemas,
      shadowEvents,
    })).toThrow("inert execution contract");
  });
});
