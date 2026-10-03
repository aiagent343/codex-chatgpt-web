import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  auditTp14ThreadReadCoverageBinding,
  auditTp14ToolDiffPlanExec,
  buildTp14ThreadReadShadowEvidence,
  verifyAppServerShadowCoverageFixture,
} from "../src/workbench/app-server-shadow-fixture";
import type { AppServerThreadProjection } from "../src/workbench/app-server-shadow";
import { openPinnedAppServerReadOnlyShadow } from "../src/workbench/app-server-stdio";
import type { CodexJsonEvent } from "../src/workbench/types";

const PINNED_CODEX_VERSION = "codex-cli 0.146.1";
const PINNED_CODEX_SHA256 = "AE9D865F3D346A1A2A60C4E84775622D74E3E7EF53E0DEDE9C68B81EAB306CCA";
const RESPONSE_TIMEOUT_MS = 10_000;
const MAX_EXEC_BYTES = 2 * 1024 * 1024;

const codexExe = requiredArgument("--codex-exe");
const codexHome = requiredArgument("--codex-home");
const execJsonlPath = requiredArgument("--exec-jsonl");
const expectedFinalText = requiredArgument("--expected-final");
const outputDir = requiredArgument("--output-dir");
const schemaRoot = join(import.meta.dir, "..", "docs", "protocol", "codex-0.146.1", "non-experimental");

const executableBytes = await readFile(codexExe);
const executableSha256 = createHash("sha256").update(executableBytes).digest("hex").toUpperCase();
if (executableSha256 !== PINNED_CODEX_SHA256) {
  throw new Error(`Codex executable SHA-256 mismatch: ${executableSha256}`);
}
const versionProcess = Bun.spawn([codexExe, "--version"], { stdout: "pipe", stderr: "pipe", windowsHide: true });
const [version, versionError, versionExitCode] = await Promise.all([
  new Response(versionProcess.stdout).text(),
  new Response(versionProcess.stderr).text(),
  versionProcess.exited,
]);
if (versionExitCode !== 0 || version.trim() !== PINNED_CODEX_VERSION) {
  throw new Error(versionError.trim() || `Codex version mismatch: ${JSON.stringify(version.trim())}`);
}

const execBytes = await readFile(execJsonlPath);
if (execBytes.byteLength === 0 || execBytes.byteLength > MAX_EXEC_BYTES) {
  throw new Error("TP-14 tool/diff/plan exec bytes are empty or exceed the bounded limit");
}
const execEvents = parseExecEvents(execBytes);
const execAudit = auditTp14ToolDiffPlanExec(execEvents, expectedFinalText);
await mkdir(outputDir, { recursive: false });

const opened = await openPinnedAppServerReadOnlyShadow({
  executable: codexExe,
  args: ["app-server", "--stdio", "--strict-config"],
  cwd: process.cwd(),
  env: { CODEX_HOME: codexHome, RUST_LOG: "error" },
  stopTimeoutMs: 1_000,
  responseTimeoutMs: RESPONSE_TIMEOUT_MS,
  observedCodexVersion: "0.146.1",
  observedCodexExecutableSha256: "AE9D865F3D346A1A2A60C4E84775622D74E3E7EF53E0DEDE9C68B81EAB306CCA",
  combinedSchemaPath: join(schemaRoot, "codex_app_server_protocol.schemas.json"),
  v2SchemaPath: join(schemaRoot, "codex_app_server_protocol.v2.schemas.json"),
});

const observedNotificationMethods: string[] = [];
try {
  await opened.transport.send(opened.handshake.readOnlyRequest(2, "thread/read", {
    threadId: execAudit.threadId,
    includeTurns: true,
  }));
  const deadline = Date.now() + RESPONSE_TIMEOUT_MS;
  let projectedThread: AppServerThreadProjection | null = null;
  while (Date.now() < deadline) {
    const message = await opened.transport.receive(Math.max(1, deadline - Date.now()));
    if (isResponseFor(message, 2)) {
      const response = opened.handshake.acceptReadOnlyResponse(message);
      if (!response.ok || response.result.kind !== "thread_read") {
        throw new Error(`App Server coverage thread/read failed: ${JSON.stringify(response)}`);
      }
      projectedThread = response.result.thread;
      break;
    }
    const observed = opened.handshake.observeServerMessage(message);
    observedNotificationMethods.push(observed.method);
  }
  if (!projectedThread) throw new Error("App Server coverage thread/read response did not arrive within the bounded fixture");
  if (observedNotificationMethods.some(method => method.startsWith("turn/") || method.startsWith("item/"))) {
    throw new Error("App Server coverage thread/read unexpectedly emitted turn or item lifecycle notifications");
  }

  const identity = auditTp14ThreadReadCoverageBinding(execEvents, projectedThread, expectedFinalText);
  const shadowEvidence = buildTp14ThreadReadShadowEvidence(projectedThread);
  const shadowJsonlPath = join(outputDir, "shadow-thread-read.jsonl");
  const shadowBytes = Buffer.from(`${shadowEvidence.map(event => JSON.stringify(event)).join("\n")}\n`, "utf8");
  await writeFile(shadowJsonlPath, shadowBytes, { flag: "wx" });
  const coverage = await verifyAppServerShadowCoverageFixture({ execJsonlPath, shadowJsonlPath });
  const integrity = opened.handshake.integrity;
  if (integrity.pendingResponses !== 0 || integrity.settledResponses !== 1
    || integrity.duplicates !== 0 || integrity.reordered !== 0
    || integrity.activeTurns !== 0 || integrity.activeItems !== 0
    || integrity.activeWatches !== 0 || integrity.pendingWatchTransitions !== 0) {
    throw new Error(`App Server coverage thread/read shadow integrity failed: ${JSON.stringify(integrity)}`);
  }

  const report = Object.freeze({
    fixture: "TP14_APP_SERVER_THREAD_READ_TOOL_DIFF_PLAN" as const,
    status: "PASS" as const,
    codexVersion: version.trim(),
    codexSha256: executableSha256,
    execJsonlPath,
    execSha256: createHash("sha256").update(execBytes).digest("hex").toUpperCase(),
    shadowJsonlPath,
    shadowSha256: createHash("sha256").update(shadowBytes).digest("hex").toUpperCase(),
    identity,
    coverage: coverage.coverage,
    observedNotificationMethods: Object.freeze([...observedNotificationMethods]),
    integrity,
    appServerTurnsStarted: 0 as const,
    toolsDispatchedByAppServer: 0 as const,
    sideEffectsAllowedByShadow: false as const,
    formalMissionCreated: false as const,
    mayCompleteMission: false as const,
  });
  await writeFile(join(outputDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
  console.log(JSON.stringify(report));
} finally {
  await opened.transport.stop();
}

function requiredArgument(name: string): string {
  const index = Bun.argv.indexOf(name);
  const value = index >= 0 ? Bun.argv[index + 1] : undefined;
  if (!value) throw new Error(`Missing required argument: ${name}`);
  return value;
}

function parseExecEvents(bytes: Buffer): CodexJsonEvent[] {
  return bytes.toString("utf8").split(/\r?\n/).filter(line => line.trim()).map((line, index) => {
    let event: unknown;
    try { event = JSON.parse(line); } catch { throw new Error(`TP-14 exec event ${index + 1} is not valid JSONL`); }
    if (!isRecord(event) || typeof event.type !== "string") {
      throw new Error(`TP-14 exec event ${index + 1} is not a Codex JSON event`);
    }
    return event as CodexJsonEvent;
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isResponseFor(message: unknown, id: string | number): boolean {
  return isRecord(message) && message.id === id;
}
