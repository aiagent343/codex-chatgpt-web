import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

const EXPECTED = Object.freeze({
  codexVersion: "0.146.1",
  codexExecutableSha256: "AE9D865F3D346A1A2A60C4E84775622D74E3E7EF53E0DEDE9C68B81EAB306CCA",
  combinedBytes: 590_478,
  combinedRawSha256: "076851E5AF9B4A7B1940A73BE3E703BEEBF6D390BB5DC0049C8243B47B3DCDBE",
  combinedCanonicalSha256: "C0247D23BAF8CF9ABCD7C1150638537C68B7D2C75DDD80158E514D9B4FF26460",
  v2Bytes: 498_606,
  v2CanonicalSha256: "0DBB75599E372F1D46ACB5FB31703909ACD5794DE39F6C027A70DEA3DC38D366",
} as const);
const REQUIRED_REQUESTS = Object.freeze([
  "thread/list", "thread/loaded/list", "thread/read", "model/list", "fs/readFile",
  "fs/getMetadata", "fs/readDirectory", "fs/watch", "fs/unwatch",
]);
const REQUIRED_NOTIFICATIONS = Object.freeze([
  "thread/started", "turn/started", "turn/completed", "item/started", "item/completed",
  "item/commandExecution/outputDelta", "item/fileChange/patchUpdated", "turn/diff/updated", "turn/plan/updated",
]);

const schemaRoot = requiredArgument("--schema-root");
const codexExecutable = requiredArgument("--codex-executable");
const bindingReportPath = requiredArgument("--binding-report");
const candidateVerifierPath = requiredArgument("--candidate-verifier");
const outputPath = optionalArgument("--output");

const codexBytes = await readFile(codexExecutable);
assertEqual(sha256(codexBytes), EXPECTED.codexExecutableSha256, "Codex executable SHA-256");
const versionText = execFileSync(codexExecutable, ["--version"], { encoding: "utf8", windowsHide: true }).trim();
if (!versionText.endsWith(EXPECTED.codexVersion)) throw new Error(`Codex version mismatch: ${versionText}`);

const runs = [] as Array<Record<string, unknown>>;
let firstV2: unknown;
const observedV2Raw = new Set<string>();
for (let index = 1; index <= 4; index += 1) {
  const root = resolve(schemaRoot, `run-${index}`);
  const [combinedBytes, v2Bytes] = await Promise.all([
    readFile(resolve(root, "codex_app_server_protocol.schemas.json")),
    readFile(resolve(root, "codex_app_server_protocol.v2.schemas.json")),
  ]);
  const combined = parseJson(combinedBytes, `combined run ${index}`);
  const v2 = parseJson(v2Bytes, `v2 run ${index}`);
  const combinedRawSha256 = sha256(combinedBytes);
  const combinedCanonicalSha256 = canonicalSha256(combined);
  const v2RawSha256 = sha256(v2Bytes);
  const v2CanonicalSha256 = canonicalSha256(v2);
  assertEqual(combinedBytes.byteLength, EXPECTED.combinedBytes, `combined bytes run ${index}`);
  assertEqual(combinedRawSha256, EXPECTED.combinedRawSha256, `combined raw run ${index}`);
  assertEqual(combinedCanonicalSha256, EXPECTED.combinedCanonicalSha256, `combined canonical run ${index}`);
  assertEqual(v2Bytes.byteLength, EXPECTED.v2Bytes, `v2 bytes run ${index}`);
  assertEqual(v2CanonicalSha256, EXPECTED.v2CanonicalSha256, `v2 canonical run ${index}`);
  assertProtocolSurface(v2);
  if (index === 1) firstV2 = v2;
  else if (!isDeepStrictEqual(firstV2, v2)) throw new Error(`v2 parsed structure mismatch at run ${index}`);
  observedV2Raw.add(v2RawSha256);
  runs.push(Object.freeze({
    run: index,
    combinedBytes: combinedBytes.byteLength,
    combinedRawSha256,
    combinedCanonicalSha256,
    v2Bytes: v2Bytes.byteLength,
    v2ObservedRawSha256: v2RawSha256,
    v2CanonicalSha256,
    parsedDeepEqualToRun1: true,
  }));
}
if (observedV2Raw.size < 2) throw new Error("v2 raw nondeterminism was not reproduced across four fresh runs");

const [bindingReportBytes, candidateVerifierBytes] = await Promise.all([
  readFile(bindingReportPath), readFile(candidateVerifierPath),
]);
const bindingReport = parseObject(bindingReportBytes, "binding report");
const candidateVerifier = parseObject(candidateVerifierBytes, "candidate verifier");
assertEqual(bindingReport.envelopeVersion, 2, "binding envelope version");
assertEqual(candidateVerifier.reportVersion, 2, "candidate verifier report version");
assertEqual(candidateVerifier.status, "PASS", "candidate verifier status");
assertEqual(candidateVerifier.falseSuccess, 0, "candidate verifier FALSE_SUCCESS");
const bindingProtocol = requiredObject(bindingReport, "protocol");
const bindingIdentity = requiredObject(bindingProtocol, "identity");
assertEqual(bindingIdentity.v2SchemaCanonicalSha256, EXPECTED.v2CanonicalSha256, "binding v2 canonical");
const bindingGenerator = requiredObject(bindingProtocol, "generator");
assertEqual(bindingGenerator.codexExecutableSha256, EXPECTED.codexExecutableSha256, "binding Codex digest");
const verifierSafety = requiredObject(candidateVerifier, "safety");
for (const key of ["createsMission", "createsDispatch", "createsOperation", "mayDriveSideEffects", "mayCompleteMission"]) {
  assertEqual(verifierSafety[key], false, `candidate safety ${key}`);
}
const ledger = requiredObject(candidateVerifier, "ledger");
for (const key of ["missionDelta", "dispatchDelta", "operationDelta", "currentAmbiguousDispatches", "currentUnknownOperations"]) {
  assertEqual(ledger[key], 0, `candidate ledger ${key}`);
}

const body = deepFreeze({
  fixture: "TP14_V2_SCHEMA_DETERMINISM_REMEDIATION" as const,
  reportVersion: 1 as const,
  status: "PASS" as const,
  generator: {
    command: "codex app-server generate-json-schema" as const,
    version: EXPECTED.codexVersion,
    executableSha256: EXPECTED.codexExecutableSha256,
  },
  runs,
  semanticAuthority: {
    combinedRawRequired: true as const,
    v2RawAuthority: "OBSERVED_ONLY" as const,
    v2ObservedRawCount: observedV2Raw.size,
    v2CanonicalSha256: EXPECTED.v2CanonicalSha256,
    v2Bytes: EXPECTED.v2Bytes,
    parsedStructuresEqual: true as const,
    objectKeyOrderOnly: true as const,
    requestSurfaceComplete: true as const,
    notificationSurfaceComplete: true as const,
  },
  binding: {
    rawSha256: sha256(bindingReportBytes),
    envelopeSha256: String(bindingReport.evidenceSha256).toUpperCase(),
  },
  candidateVerifier: {
    rawSha256: sha256(candidateVerifierBytes),
    evidenceSha256: String(candidateVerifier.verifierEvidenceSha256).toUpperCase(),
    implementationPathIndependent: true as const,
  },
  safety: {
    launchesExternalCodexTurn: false as const,
    createsMission: false as const,
    createsDispatch: false as const,
    createsOperation: false as const,
    mayDriveSideEffects: false as const,
    mayCompleteMission: false as const,
  },
  falseSuccess: 0 as const,
});
const report = deepFreeze({ ...body, evidenceSha256: canonicalSha256(body) });
const serialized = `${JSON.stringify(report, null, 2)}\n`;
if (outputPath) await writeFile(outputPath, serialized, { flag: "wx" });
process.stdout.write(serialized);

function assertProtocolSurface(value: unknown): void {
  const schema = requireRecord(value, "v2 schema");
  const definitions = requireRecord(schema.definitions, "v2 definitions");
  const requests = methods(definitions.ClientRequest, "ClientRequest");
  const notifications = methods(definitions.ServerNotification, "ServerNotification");
  for (const method of REQUIRED_REQUESTS) if (!requests.has(method)) throw new Error(`Missing request surface: ${method}`);
  for (const method of REQUIRED_NOTIFICATIONS) {
    if (!notifications.has(method)) throw new Error(`Missing notification surface: ${method}`);
  }
}

function methods(value: unknown, label: string): Set<string> {
  const definition = requireRecord(value, label);
  if (!Array.isArray(definition.oneOf)) throw new Error(`${label}.oneOf is missing`);
  return new Set(definition.oneOf.map((entry, index) => {
    const variant = requireRecord(entry, `${label}[${index}]`);
    const properties = requireRecord(variant.properties, `${label}[${index}].properties`);
    const method = requireRecord(properties.method, `${label}[${index}].method`);
    if (!Array.isArray(method.enum) || method.enum.length !== 1 || typeof method.enum[0] !== "string") {
      throw new Error(`${label}[${index}] method enum is invalid`);
    }
    return method.enum[0];
  }));
}

function parseJson(bytes: Uint8Array, label: string): unknown {
  try { return JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes)); }
  catch (error) { throw new Error(`${label} is not valid UTF-8 JSON`, { cause: error }); }
}

function parseObject(bytes: Uint8Array, label: string): Record<string, unknown> {
  return requireRecord(parseJson(bytes, label), label);
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} is not an object`);
  return value as Record<string, unknown>;
}

function requiredObject(record: Record<string, unknown>, key: string): Record<string, unknown> {
  return requireRecord(record[key], key);
}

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

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return value;
}

function assertEqual(actual: unknown, expected: unknown, label: string): void {
  if (actual !== expected) throw new Error(`${label} mismatch: ${JSON.stringify({ expected, actual })}`);
}

function requiredArgument(name: string): string {
  const value = optionalArgument(name);
  if (!value) throw new Error(`Missing required argument: ${name}`);
  return value;
}

function optionalArgument(name: string): string | undefined {
  const index = Bun.argv.indexOf(name);
  return index >= 0 ? Bun.argv[index + 1] : undefined;
}
