import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openPinnedAppServerReadOnlyShadow } from "../src/workbench/app-server-stdio";

const PINNED_CODEX_VERSION = "codex-cli 0.146.1";
const PINNED_CODEX_SHA256 = "AE9D865F3D346A1A2A60C4E84775622D74E3E7EF53E0DEDE9C68B81EAB306CCA";
const RESPONSE_TIMEOUT_MS = 5_000;

const codexExe = requiredArgument("--codex-exe");
const schemaRoot = join(import.meta.dir, "..", "docs", "protocol", "codex-0.146.1", "non-experimental");
const isolatedCodexHome = await mkdtemp(join(tmpdir(), "zhiluopan-tp14-codex-home-"));

try {
  const executableBytes = await readFile(codexExe);
  const executableSha256 = createHash("sha256").update(executableBytes).digest("hex").toUpperCase();
  if (executableSha256 !== PINNED_CODEX_SHA256) {
    throw new Error(`Codex executable SHA-256 mismatch: ${executableSha256}`);
  }

  const versionProcess = Bun.spawn([codexExe, "--version"], {
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const version = (await new Response(versionProcess.stdout).text()).trim();
  const versionExitCode = await versionProcess.exited;
  if (versionExitCode !== 0 || version !== PINNED_CODEX_VERSION) {
    throw new Error(`Codex version mismatch: exit=${versionExitCode} version=${JSON.stringify(version)}`);
  }

  const opened = await openPinnedAppServerReadOnlyShadow({
    executable: codexExe,
    args: ["app-server", "--stdio", "--strict-config"],
    cwd: process.cwd(),
    env: {
      CODEX_HOME: isolatedCodexHome,
      RUST_LOG: "error",
    },
    stopTimeoutMs: 1_000,
    responseTimeoutMs: RESPONSE_TIMEOUT_MS,
    observedCodexVersion: "0.146.1",
    combinedSchemaPath: join(schemaRoot, "codex_app_server_protocol.schemas.json"),
    v2SchemaPath: join(schemaRoot, "codex_app_server_protocol.v2.schemas.json"),
  });

  let normalizedResponse: ReturnType<typeof opened.handshake.acceptReadOnlyResponse> | null = null;
  let notificationCount = 0;
  try {
    await opened.transport.send(opened.handshake.readOnlyRequest(2, "thread/list", {
      limit: 1,
      useStateDbOnly: true,
    }));
    const deadline = Date.now() + RESPONSE_TIMEOUT_MS;
    while (!normalizedResponse && Date.now() < deadline) {
      const remainingMs = Math.max(1, deadline - Date.now());
      const message = await opened.transport.receive(remainingMs);
      if (isResponseFor(message, 2)) {
        normalizedResponse = opened.handshake.acceptReadOnlyResponse(message);
      } else {
        opened.handshake.observeServerMessage(message);
        notificationCount += 1;
      }
    }
    if (!normalizedResponse) throw new Error("App Server thread/list response did not arrive within the bounded fixture");
    if (!normalizedResponse.ok) throw new Error(`App Server thread/list failed: ${JSON.stringify(normalizedResponse.error)}`);
    const result = normalizedResponse.result;
    if (!isRecord(result) || !Array.isArray(result.data)) {
      throw new Error("App Server thread/list result does not match the pinned response shape");
    }

    const integrity = opened.handshake.integrity;
    if (integrity.pendingResponses !== 0 || integrity.settledResponses !== 1
      || integrity.duplicates !== 0 || integrity.reordered !== 0
      || integrity.activeTurns !== 0 || integrity.activeItems !== 0) {
      throw new Error(`App Server shadow integrity failed: ${JSON.stringify(integrity)}`);
    }

    console.log(JSON.stringify({
      fixture: "TP14_APP_SERVER_READ_ONLY_HANDSHAKE",
      status: "PASS",
      codexVersion: version,
      codexSha256: executableSha256,
      handshakeState: opened.handshake.state,
      method: normalizedResponse.method,
      returnedThreads: result.data.length,
      notificationCount,
      integrity,
      turnsCreated: 0,
      toolsDispatched: 0,
      sideEffectsAllowed: opened.handshake.sideEffectsAllowed,
    }));
  } finally {
    await opened.transport.stop();
  }
} finally {
  await rm(isolatedCodexHome, { recursive: true, force: true });
}

function requiredArgument(name: string): string {
  const index = Bun.argv.indexOf(name);
  const value = index >= 0 ? Bun.argv[index + 1] : undefined;
  if (!value) throw new Error(`Missing required argument: ${name}`);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isResponseFor(message: unknown, id: string | number): boolean {
  return isRecord(message) && message.id === id;
}
