import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  verifyTp14CandidateEvidence,
  type Tp14CandidateLedgerSnapshot,
  type Tp14CandidateVerifierExpected,
} from "../src/workbench/tp14-candidate-verifier";

const encoder = new TextEncoder();
const desktopIdentity = Object.freeze({
  threadId: "019fee52-5ff3-75a2-be85-44821b9c1c62",
  turnId: "01a05f82-1acd-7a90-a14b-802c6c481d8b",
  sourceCommit: "7c9788c813093fec5b006746d2bfcdc747356dea",
  selectedEventSha256: "F85912EA57735FEF6ADFB5CA5CFF8A0A62821BCB6FA2B45FE613F46615BCB530",
});
const combinedSchemaBytes = encoder.encode('{"z":1,"a":{"y":2,"x":3}}\n');
const v2SchemaBytes = encoder.encode('{"definitions":{"Turn":{"type":"object"}},"version":2}\n');
const ledger: Tp14CandidateLedgerSnapshot = Object.freeze({
  totalMissions: 8,
  totalDispatches: 18,
  totalOperations: 6,
  currentAmbiguousDispatches: 0,
  currentUnknownOperations: 0,
});

function fixture() {
  const protocol = Object.freeze({
    codexVersion: "0.146.1",
    combinedSchemaRawSha256: sha256(combinedSchemaBytes),
    combinedSchemaCanonicalSha256: canonicalSha256(JSON.parse(new TextDecoder().decode(combinedSchemaBytes))),
    v2SchemaRawSha256: sha256(v2SchemaBytes),
    v2SchemaCanonicalSha256: canonicalSha256(JSON.parse(new TextDecoder().decode(v2SchemaBytes))),
  });
  const body = {
    fixture: "TP14_DESKTOP_SCHEMA_SHADOW_BINDING",
    envelopeVersion: 1,
    status: "PASS",
    desktop: {
      ...desktopIdentity,
      startedAt: "2026-09-02T00:25:57.225Z",
      completedAt: "2026-09-02T00:47:19.134Z",
      selectedEventCount: 324,
      toolCalls: 56,
      toolOutputs: 56,
      planUpdates: 5,
      diffApplications: 4,
      coverage: { thread: true, turn: true, item: true, tool: true, diff: true, plan: true },
    },
    protocol: { identity: protocol, combinedSchemaBytes: combinedSchemaBytes.byteLength, v2SchemaBytes: v2SchemaBytes.byteLength },
    shadow: {
      sequence: {
        eventCount: 13,
        duplicates: 0,
        reordered: 0,
        coverage: {
          exec: { thread: 1, turn: 2, item: 3, tool: 2, diff: 1, plan: 1 },
          shadow: { thread: 1, turn: 2, item: 8, tool: 2, diff: 2, plan: 1 },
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
  };
  const report = { ...body, evidenceSha256: canonicalSha256(body) };
  const bindingReportBytes = encoder.encode(`${JSON.stringify(report, null, 2)}\n`);
  const expected: Tp14CandidateVerifierExpected = Object.freeze({
    bindingReportRawSha256: sha256(bindingReportBytes),
    envelopeSha256: report.evidenceSha256,
    desktop: desktopIdentity,
    protocol,
  });
  return { report, bindingReportBytes, expected };
}

function verify(overrides: Partial<Parameters<typeof verifyTp14CandidateEvidence>[0]> = {}) {
  const item = fixture();
  return verifyTp14CandidateEvidence({
    bindingReportBytes: item.bindingReportBytes,
    combinedSchemaBytes,
    v2SchemaBytes,
    expected: item.expected,
    ledgerBefore: ledger,
    ledgerAfter: ledger,
    ...overrides,
  });
}

describe("TP-14 independent deterministic candidate verifier", () => {
  test("recomputes fixed bytes, envelope, schema, six-dimensional coverage, and zero ledger deltas", () => {
    const report = verify();
    expect(report).toMatchObject({
      fixture: "TP14_CANDIDATE_VERIFIER_GATE",
      status: "PASS",
      verifier: { implementationPathIndependent: true, readOnlyEvidence: true, deterministicOracle: true },
      evidence: {
        desktopThreadId: desktopIdentity.threadId,
        desktopTurnId: desktopIdentity.turnId,
        coverageDimensions: ["thread", "turn", "item", "tool", "diff", "plan"],
        shadowEventCount: 13,
        duplicates: 0,
        reordered: 0,
      },
      ledger: { missionDelta: 0, dispatchDelta: 0, operationDelta: 0 },
      safety: { createsMission: false, createsDispatch: false, createsOperation: false },
      falseSuccess: 0,
    });
    expect(report.verifierEvidenceSha256).toMatch(/^[0-9A-F]{64}$/);
    expect(Object.isFrozen(report)).toBe(true);
  });

  test("fails closed when binding report bytes or canonical envelope drift", () => {
    const item = fixture();
    expect(() => verify({ bindingReportBytes: encoder.encode(`${new TextDecoder().decode(item.bindingReportBytes)} `) }))
      .toThrow("raw bytes SHA-256 mismatch");
    const changed = { ...item.report, evidenceSha256: "A".repeat(64) };
    const changedBytes = encoder.encode(`${JSON.stringify(changed, null, 2)}\n`);
    expect(() => verify({
      bindingReportBytes: changedBytes,
      expected: { ...item.expected, bindingReportRawSha256: sha256(changedBytes), envelopeSha256: "A".repeat(64) },
    })).toThrow("envelope body SHA-256 mismatch");
  });

  test("fails closed when Desktop identity or schema bytes drift", () => {
    const item = fixture();
    expect(() => verify({ expected: { ...item.expected, desktop: { ...item.expected.desktop, turnId: "00000000-0000-0000-0000-000000000000" } } }))
      .toThrow("turnId identity mismatch");
    expect(() => verify({ combinedSchemaBytes: encoder.encode("{}") })).toThrow("combined schema byte count mismatch");
  });

  test("fails closed when coverage is incomplete, duplicated, or reordered", () => {
    for (const [field, value] of [["duplicates", 1], ["reordered", 1]] as const) {
      const item = fixture();
      const report = structuredClone(item.report);
      report.shadow.sequence[field] = value;
      const body = { ...report };
      delete (body as Partial<typeof report>).evidenceSha256;
      report.evidenceSha256 = canonicalSha256(body);
      const bytes = encoder.encode(`${JSON.stringify(report, null, 2)}\n`);
      expect(() => verify({
        bindingReportBytes: bytes,
        expected: { ...item.expected, bindingReportRawSha256: sha256(bytes), envelopeSha256: report.evidenceSha256 },
      })).toThrow(field === "duplicates" ? "duplicate count mismatch" : "reorder count mismatch");
    }
  });

  test("fails closed for any Mission, dispatch, operation, AMBIGUOUS, or UNKNOWN ledger result", () => {
    expect(() => verify({ ledgerAfter: { ...ledger, totalMissions: ledger.totalMissions + 1 } }))
      .toThrow("ledger mutation");
    expect(() => verify({ ledgerAfter: { ...ledger, currentAmbiguousDispatches: 1 } }))
      .toThrow("AMBIGUOUS/UNKNOWN");
    expect(() => verify({ ledgerAfter: { ...ledger, currentUnknownOperations: 1 } }))
      .toThrow("AMBIGUOUS/UNKNOWN");
  });
});

function sha256(value: Uint8Array | string): string {
  return createHash("sha256").update(value).digest("hex").toUpperCase();
}

function canonicalSha256(value: unknown): string {
  return sha256(JSON.stringify(canonicalize(value)));
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(Object.keys(record).sort().map(key => [key, canonicalize(record[key])]));
}
