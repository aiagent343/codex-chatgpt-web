import { createHash } from "node:crypto";

const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
const COVERAGE_DIMENSIONS = Object.freeze(["thread", "turn", "item", "tool", "diff", "plan"] as const);

export interface Tp14CandidateLedgerSnapshot {
  readonly totalMissions: number;
  readonly totalDispatches: number;
  readonly totalOperations: number;
  readonly currentAmbiguousDispatches: number;
  readonly currentUnknownOperations: number;
}

export interface Tp14CandidateVerifierExpected {
  readonly bindingReportRawSha256: string;
  readonly envelopeSha256: string;
  readonly desktop: Readonly<{
    threadId: string;
    turnId: string;
    sourceCommit: string;
    selectedEventSha256: string;
  }>;
  readonly protocol: Readonly<{
    codexVersion: string;
    codexExecutableSha256: string;
    generatorCommand: "codex app-server generate-json-schema";
    combinedSchemaBytes: number;
    v2SchemaBytes: number;
    combinedSchemaRawSha256: string;
    combinedSchemaCanonicalSha256: string;
    v2SchemaCanonicalSha256: string;
  }>;
}

export interface Tp14CandidateVerifierReport {
  readonly fixture: "TP14_CANDIDATE_VERIFIER_GATE";
  readonly reportVersion: 2;
  readonly status: "PASS";
  readonly verifier: Readonly<{
    implementationPathIndependent: true;
    readOnlyEvidence: true;
    deterministicOracle: true;
  }>;
  readonly evidence: Readonly<{
    bindingReportRawSha256: string;
    envelopeSha256: string;
    desktopThreadId: string;
    desktopTurnId: string;
    desktopSourceCommit: string;
    selectedEventSha256: string;
    codexExecutableSha256: string;
    combinedSchemaRawSha256: string;
    combinedSchemaCanonicalSha256: string;
    v2SchemaObservedRawSha256: string;
    v2SchemaCanonicalSha256: string;
    shadowEventCount: number;
    coverageDimensions: readonly string[];
    duplicates: 0;
    reordered: 0;
  }>;
  readonly ledger: Readonly<{
    before: Tp14CandidateLedgerSnapshot;
    after: Tp14CandidateLedgerSnapshot;
    missionDelta: 0;
    dispatchDelta: 0;
    operationDelta: 0;
    currentAmbiguousDispatches: 0;
    currentUnknownOperations: 0;
  }>;
  readonly safety: Readonly<{
    launchesExternalCodex: false;
    requiresSandboxSetup: false;
    requiresUac: false;
    createsMission: false;
    createsDispatch: false;
    createsOperation: false;
    mayDriveSideEffects: false;
    mayCompleteMission: false;
  }>;
  readonly falseSuccess: 0;
  readonly verifierEvidenceSha256: string;
}

export function verifyTp14CandidateEvidence(input: Readonly<{
  bindingReportBytes: Uint8Array;
  combinedSchemaBytes: Uint8Array;
  v2SchemaBytes: Uint8Array;
  expected: Tp14CandidateVerifierExpected;
  ledgerBefore: Tp14CandidateLedgerSnapshot;
  ledgerAfter: Tp14CandidateLedgerSnapshot;
}>): Tp14CandidateVerifierReport {
  assertExpectedDigests(input.expected);
  const bindingReportRawSha256 = sha256(input.bindingReportBytes);
  assertEqualDigest(bindingReportRawSha256, input.expected.bindingReportRawSha256,
    "TP-14 binding report raw bytes");

  const report = parseObject(input.bindingReportBytes, "TP-14 binding report");
  assertExactKeys(report, [
    "fixture", "envelopeVersion", "status", "desktop", "protocol", "shadow", "safety", "evidenceSha256",
  ], "TP-14 binding report");
  assertLiteral(report.fixture, "TP14_DESKTOP_SCHEMA_SHADOW_BINDING", "binding fixture");
  assertLiteral(report.envelopeVersion, 2, "binding envelope version");
  assertLiteral(report.status, "PASS", "binding status");

  const embeddedEnvelopeSha256 = requiredString(report, "evidenceSha256").toUpperCase();
  assertEqualDigest(embeddedEnvelopeSha256, input.expected.envelopeSha256, "TP-14 envelope identity");
  const envelopeBody = { ...report };
  delete envelopeBody.evidenceSha256;
  assertEqualDigest(canonicalSha256(envelopeBody), embeddedEnvelopeSha256, "TP-14 envelope body");

  const desktop = requiredObject(report, "desktop");
  assertExactKeys(desktop, [
    "threadId", "turnId", "sourceCommit", "startedAt", "completedAt", "selectedEventCount",
    "selectedEventSha256", "toolCalls", "toolOutputs", "planUpdates", "diffApplications", "coverage",
  ], "TP-14 Desktop evidence");
  assertStringEquals(desktop, "threadId", input.expected.desktop.threadId);
  assertStringEquals(desktop, "turnId", input.expected.desktop.turnId);
  assertStringEquals(desktop, "sourceCommit", input.expected.desktop.sourceCommit, true);
  assertStringEquals(desktop, "selectedEventSha256", input.expected.desktop.selectedEventSha256, true);
  assertPositiveInteger(desktop.selectedEventCount, "Desktop selected event count");
  const toolCalls = assertPositiveInteger(desktop.toolCalls, "Desktop tool call count");
  if (assertPositiveInteger(desktop.toolOutputs, "Desktop tool output count") !== toolCalls) {
    throw new Error("TP-14 Desktop tool call/output pairing mismatch");
  }
  assertPositiveInteger(desktop.planUpdates, "Desktop plan update count");
  assertPositiveInteger(desktop.diffApplications, "Desktop diff application count");
  const desktopCoverage = requiredObject(desktop, "coverage");
  assertExactKeys(desktopCoverage, [...COVERAGE_DIMENSIONS], "TP-14 Desktop coverage");
  for (const dimension of COVERAGE_DIMENSIONS) assertLiteral(desktopCoverage[dimension], true, `Desktop ${dimension} coverage`);

  const protocol = requiredObject(report, "protocol");
  assertExactKeys(protocol, [
    "identity", "generator", "combinedSchemaBytes", "v2SchemaBytes", "v2SchemaObservedRawSha256",
  ], "TP-14 protocol evidence");
  const protocolIdentity = requiredObject(protocol, "identity");
  assertExactKeys(protocolIdentity, [
    "codexVersion", "combinedSchemaRawSha256", "combinedSchemaCanonicalSha256",
    "v2SchemaCanonicalSha256",
  ], "TP-14 protocol identity");
  assertStringEquals(protocolIdentity, "codexVersion", input.expected.protocol.codexVersion);
  assertStringEquals(protocolIdentity, "combinedSchemaRawSha256",
    input.expected.protocol.combinedSchemaRawSha256, true);
  assertStringEquals(protocolIdentity, "combinedSchemaCanonicalSha256",
    input.expected.protocol.combinedSchemaCanonicalSha256, true);
  assertStringEquals(protocolIdentity, "v2SchemaCanonicalSha256",
    input.expected.protocol.v2SchemaCanonicalSha256, true);
  const generator = requiredObject(protocol, "generator");
  assertExactKeys(generator, ["command", "codexVersion", "codexExecutableSha256"],
    "TP-14 schema generator identity");
  assertStringEquals(generator, "command", input.expected.protocol.generatorCommand);
  assertStringEquals(generator, "codexVersion", input.expected.protocol.codexVersion);
  assertStringEquals(generator, "codexExecutableSha256", input.expected.protocol.codexExecutableSha256, true);
  assertLiteral(protocol.combinedSchemaBytes, input.expected.protocol.combinedSchemaBytes,
    "combined schema pinned byte count");
  assertLiteral(protocol.v2SchemaBytes, input.expected.protocol.v2SchemaBytes, "v2 schema pinned byte count");
  assertLiteral(input.combinedSchemaBytes.byteLength, input.expected.protocol.combinedSchemaBytes,
    "combined schema byte count");
  assertLiteral(input.v2SchemaBytes.byteLength, input.expected.protocol.v2SchemaBytes, "v2 schema byte count");
  assertEqualDigest(sha256(input.combinedSchemaBytes), input.expected.protocol.combinedSchemaRawSha256,
    "combined schema raw bytes");
  assertEqualDigest(canonicalSha256(parseJson(input.combinedSchemaBytes, "combined schema")),
    input.expected.protocol.combinedSchemaCanonicalSha256, "combined schema canonical JSON");
  const v2SchemaObservedRawSha256 = sha256(input.v2SchemaBytes);
  assertEqualDigest(requiredString(protocol, "v2SchemaObservedRawSha256"), v2SchemaObservedRawSha256,
    "v2 schema observed raw bytes");
  assertEqualDigest(canonicalSha256(parseJson(input.v2SchemaBytes, "v2 schema")),
    input.expected.protocol.v2SchemaCanonicalSha256, "v2 schema canonical JSON");

  const shadow = requiredObject(report, "shadow");
  assertExactKeys(shadow, ["sequence", "shadowOnly", "mayDriveSideEffects", "mayCompleteMission"],
    "TP-14 shadow evidence");
  assertLiteral(shadow.shadowOnly, true, "shadow-only contract");
  assertLiteral(shadow.mayDriveSideEffects, false, "shadow side-effect contract");
  assertLiteral(shadow.mayCompleteMission, false, "shadow completion contract");
  const sequence = requiredObject(shadow, "sequence");
  assertExactKeys(sequence, ["eventCount", "duplicates", "reordered", "coverage", "complete"],
    "TP-14 shadow sequence");
  const shadowEventCount = assertPositiveInteger(sequence.eventCount, "shadow event count");
  assertLiteral(sequence.duplicates, 0, "shadow duplicate count");
  assertLiteral(sequence.reordered, 0, "shadow reorder count");
  assertLiteral(sequence.complete, true, "shadow sequence completeness");
  const coverage = requiredObject(sequence, "coverage");
  assertExactKeys(coverage, ["exec", "shadow", "missing", "unexpected", "complete"], "TP-14 shadow coverage");
  assertLiteral(coverage.complete, true, "shadow coverage completeness");
  assertEmptyArray(coverage.missing, "shadow missing coverage");
  assertEmptyArray(coverage.unexpected, "shadow unexpected coverage");
  for (const surface of ["exec", "shadow"] as const) {
    const counts = requiredObject(coverage, surface);
    assertExactKeys(counts, [...COVERAGE_DIMENSIONS], `TP-14 ${surface} coverage`);
    for (const dimension of COVERAGE_DIMENSIONS) assertPositiveInteger(counts[dimension], `${surface} ${dimension} coverage`);
  }

  const safety = requiredObject(report, "safety");
  assertExactKeys(safety, [
    "launchesExternalCodex", "requiresSandboxSetup", "requiresUac", "createsMission", "createsDispatch", "createsOperation",
  ], "TP-14 binding safety");
  for (const key of Object.keys(safety)) assertLiteral(safety[key], false, `binding safety ${key}`);
  assertLedgerSnapshot(input.ledgerBefore, "before");
  assertLedgerSnapshot(input.ledgerAfter, "after");
  const missionDelta = input.ledgerAfter.totalMissions - input.ledgerBefore.totalMissions;
  const dispatchDelta = input.ledgerAfter.totalDispatches - input.ledgerBefore.totalDispatches;
  const operationDelta = input.ledgerAfter.totalOperations - input.ledgerBefore.totalOperations;
  if (missionDelta !== 0 || dispatchDelta !== 0 || operationDelta !== 0) {
    throw new Error(`TP-14 candidate verifier observed a ledger mutation: ${JSON.stringify({ missionDelta, dispatchDelta, operationDelta })}`);
  }
  if (input.ledgerAfter.currentAmbiguousDispatches !== 0 || input.ledgerAfter.currentUnknownOperations !== 0) {
    throw new Error("TP-14 candidate verifier found current AMBIGUOUS/UNKNOWN side effects");
  }

  const body = deepFreeze({
    fixture: "TP14_CANDIDATE_VERIFIER_GATE" as const,
    reportVersion: 2 as const,
    status: "PASS" as const,
    verifier: {
      implementationPathIndependent: true as const,
      readOnlyEvidence: true as const,
      deterministicOracle: true as const,
    },
    evidence: {
      bindingReportRawSha256,
      envelopeSha256: embeddedEnvelopeSha256,
      desktopThreadId: input.expected.desktop.threadId,
      desktopTurnId: input.expected.desktop.turnId,
      desktopSourceCommit: input.expected.desktop.sourceCommit,
      selectedEventSha256: input.expected.desktop.selectedEventSha256.toUpperCase(),
      codexExecutableSha256: input.expected.protocol.codexExecutableSha256.toUpperCase(),
      combinedSchemaRawSha256: input.expected.protocol.combinedSchemaRawSha256.toUpperCase(),
      combinedSchemaCanonicalSha256: input.expected.protocol.combinedSchemaCanonicalSha256.toUpperCase(),
      v2SchemaObservedRawSha256,
      v2SchemaCanonicalSha256: input.expected.protocol.v2SchemaCanonicalSha256.toUpperCase(),
      shadowEventCount,
      coverageDimensions: [...COVERAGE_DIMENSIONS],
      duplicates: 0 as const,
      reordered: 0 as const,
    },
    ledger: {
      before: { ...input.ledgerBefore },
      after: { ...input.ledgerAfter },
      missionDelta: 0 as const,
      dispatchDelta: 0 as const,
      operationDelta: 0 as const,
      currentAmbiguousDispatches: 0 as const,
      currentUnknownOperations: 0 as const,
    },
    safety: {
      launchesExternalCodex: false as const,
      requiresSandboxSetup: false as const,
      requiresUac: false as const,
      createsMission: false as const,
      createsDispatch: false as const,
      createsOperation: false as const,
      mayDriveSideEffects: false as const,
      mayCompleteMission: false as const,
    },
    falseSuccess: 0 as const,
  });
  return deepFreeze({ ...body, verifierEvidenceSha256: canonicalSha256(body) });
}

function assertExpectedDigests(expected: Tp14CandidateVerifierExpected): void {
  const digests = [
    expected.bindingReportRawSha256, expected.envelopeSha256, expected.desktop.selectedEventSha256,
    expected.protocol.codexExecutableSha256,
    expected.protocol.combinedSchemaRawSha256, expected.protocol.combinedSchemaCanonicalSha256,
    expected.protocol.v2SchemaCanonicalSha256,
  ];
  if (digests.some(value => !SHA256_PATTERN.test(value))) throw new Error("TP-14 verifier expected digest is invalid");
  if (!Number.isSafeInteger(expected.protocol.combinedSchemaBytes) || expected.protocol.combinedSchemaBytes < 1
    || !Number.isSafeInteger(expected.protocol.v2SchemaBytes) || expected.protocol.v2SchemaBytes < 1) {
    throw new Error("TP-14 verifier expected schema byte count is invalid");
  }
  if (expected.protocol.generatorCommand !== "codex app-server generate-json-schema") {
    throw new Error("TP-14 verifier expected schema generator command is invalid");
  }
}

function assertLedgerSnapshot(snapshot: Tp14CandidateLedgerSnapshot, label: string): void {
  for (const [key, value] of Object.entries(snapshot)) {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`TP-14 ${label} ledger ${key} is invalid`);
  }
}

function parseJson(bytes: Uint8Array, label: string): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    throw new Error(`TP-14 ${label} is not valid UTF-8 JSON`, { cause: error });
  }
}

function parseObject(bytes: Uint8Array, label: string): Record<string, unknown> {
  const value = parseJson(bytes, label);
  if (!isObject(value)) throw new Error(`${label} must be an object`);
  return value;
}

function requiredObject(record: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = record[key];
  if (!isObject(value)) throw new Error(`TP-14 ${key} evidence is missing or invalid`);
  return value;
}

function requiredString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) throw new Error(`TP-14 ${key} evidence is missing or invalid`);
  return value;
}

function assertStringEquals(record: Record<string, unknown>, key: string, expected: string, caseInsensitive = false): void {
  const actual = requiredString(record, key);
  const matches = caseInsensitive ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;
  if (!matches) throw new Error(`TP-14 ${key} identity mismatch`);
}

function assertExactKeys(record: Record<string, unknown>, keys: readonly string[], label: string): void {
  const actual = Object.keys(record).sort();
  const expected = [...keys].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${label} shape mismatch: ${JSON.stringify({ expected, actual })}`);
  }
}

function assertLiteral(actual: unknown, expected: string | number | boolean, label: string): void {
  if (actual !== expected) throw new Error(`TP-14 ${label} mismatch`);
}

function assertPositiveInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error(`TP-14 ${label} is invalid`);
  return value as number;
}

function assertEmptyArray(value: unknown, label: string): void {
  if (!Array.isArray(value) || value.length !== 0) throw new Error(`TP-14 ${label} is not empty`);
}

function assertEqualDigest(actual: string, expected: string, label: string): void {
  if (actual.toUpperCase() !== expected.toUpperCase()) throw new Error(`${label} SHA-256 mismatch`);
}

function sha256(value: Uint8Array | string): string {
  return createHash("sha256").update(value).digest("hex").toUpperCase();
}

function canonicalSha256(value: unknown): string {
  return sha256(JSON.stringify(canonicalize(value)));
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalize(value[key])]));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
    if (!Object.isFrozen(value)) Object.freeze(value);
  }
  return value;
}
