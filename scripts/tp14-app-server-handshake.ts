import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openPinnedAppServerReadOnlyShadow } from "../src/workbench/app-server-stdio";

const PINNED_CODEX_VERSION = "codex-cli 0.146.1";
const PINNED_CODEX_SHA256 = "AE9D865F3D346A1A2A60C4E84775622D74E3E7EF53E0DEDE9C68B81EAB306CCA";
const RESPONSE_TIMEOUT_MS = 5_000;

const codexExe = requiredArgument("--codex-exe");
const schemaRoot = join(import.meta.dir, "..", "docs", "protocol", "codex-0.146.1", "non-experimental");
const isolatedCodexHome = await mkdtemp(join(tmpdir(), "zhiluopan-tp14-codex-home-"));
const isolatedFixtureRoot = await mkdtemp(join(tmpdir(), "zhiluopan-tp14-fs-shadow-"));
const fixtureFile = join(isolatedFixtureRoot, "shadow.txt");
const fixtureBytes = Buffer.from("TP14_APP_SERVER_FS_SHADOW\n", "utf8");

try {
  await writeFile(fixtureFile, fixtureBytes, { flag: "wx" });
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
    observedCodexExecutableSha256: "AE9D865F3D346A1A2A60C4E84775622D74E3E7EF53E0DEDE9C68B81EAB306CCA",
    combinedSchemaPath: join(schemaRoot, "codex_app_server_protocol.schemas.json"),
    v2SchemaPath: join(schemaRoot, "codex_app_server_protocol.v2.schemas.json"),
  });

  let notificationCount = 0;
  try {
    const requestReadOnly = async (id: number, method: string, params: Record<string, unknown>) => {
      await opened.transport.send(opened.handshake.readOnlyRequest(id, method, params));
      const deadline = Date.now() + RESPONSE_TIMEOUT_MS;
      while (Date.now() < deadline) {
        const remainingMs = Math.max(1, deadline - Date.now());
        const message = await opened.transport.receive(remainingMs);
        if (isResponseFor(message, id)) {
          const normalized = opened.handshake.acceptReadOnlyResponse(message);
          if (!normalized.ok) throw new Error(`App Server ${method} failed: ${JSON.stringify(normalized.error)}`);
          return normalized;
        }
        opened.handshake.observeServerMessage(message);
        notificationCount += 1;
      }
      throw new Error(`App Server ${method} response did not arrive within the bounded fixture`);
    };

    const threadList = await requestReadOnly(2, "thread/list", {
      limit: 1,
      useStateDbOnly: true,
    });
    if (threadList.result.kind !== "thread_list") {
      throw new Error("App Server thread/list result does not match the pinned response shape");
    }
    const readOnlyMethodsVerified = ["thread/list"];
    let readThreadId: string | null = null;
    const firstThread = threadList.result.threads[0];
    if (firstThread) {
      const threadRead = await requestReadOnly(9, "thread/read", {
        threadId: firstThread.id,
        includeTurns: true,
      });
      if (threadRead.result.kind !== "thread_read" || threadRead.result.thread.id !== firstThread.id) {
        throw new Error("App Server thread/read result does not match the isolated thread/list result");
      }
      readThreadId = firstThread.id;
      readOnlyMethodsVerified.push("thread/read");
    }

    const modelList = await requestReadOnly(10, "model/list", {});
    if (modelList.result.kind !== "model_list" || modelList.result.models.length === 0) {
      throw new Error("App Server model/list result does not match the pinned response shape");
    }
    readOnlyMethodsVerified.push("model/list");

    const loadedThreads = await requestReadOnly(8, "thread/loaded/list", { limit: 10 });
    if (loadedThreads.result.kind !== "thread_loaded_list") {
      throw new Error("App Server thread/loaded/list result does not match the pinned response shape");
    }
    readOnlyMethodsVerified.push("thread/loaded/list");

    const fileRead = await requestReadOnly(3, "fs/readFile", { path: fixtureFile });
    if (fileRead.result.kind !== "fs_read_file"
      || fileRead.result.sha256 !== createHash("sha256").update(fixtureBytes).digest("hex")
      || fileRead.result.byteLength !== fixtureBytes.byteLength) {
      throw new Error("App Server fs/readFile projection does not match the isolated fixture bytes");
    }
    readOnlyMethodsVerified.push("fs/readFile");

    const metadata = await requestReadOnly(4, "fs/getMetadata", { path: fixtureFile });
    if (metadata.result.kind !== "fs_metadata" || !metadata.result.isFile
      || metadata.result.isDirectory || metadata.result.isSymlink) {
      throw new Error("App Server fs/getMetadata projection does not match the isolated fixture");
    }
    readOnlyMethodsVerified.push("fs/getMetadata");

    const directory = await requestReadOnly(5, "fs/readDirectory", { path: isolatedFixtureRoot });
    if (directory.result.kind !== "fs_directory"
      || !directory.result.entries.some(entry => entry.fileName === "shadow.txt" && entry.isFile)) {
      throw new Error("App Server fs/readDirectory projection omitted the isolated fixture entry");
    }
    readOnlyMethodsVerified.push("fs/readDirectory");

    const watchId = "tp14-isolated-shadow-watch";
    const watch = await requestReadOnly(6, "fs/watch", { path: isolatedFixtureRoot, watchId });
    if (watch.result.kind !== "fs_watch" || !watch.result.path) {
      throw new Error("App Server fs/watch projection does not match the pinned response shape");
    }
    readOnlyMethodsVerified.push("fs/watch");
    const unwatch = await requestReadOnly(7, "fs/unwatch", { watchId });
    if (unwatch.result.kind !== "fs_unwatch") {
      throw new Error("App Server fs/unwatch projection does not match the pinned response shape");
    }
    readOnlyMethodsVerified.push("fs/unwatch");

    const integrity = opened.handshake.integrity;
    const expectedSettledResponses = readThreadId ? 9 : 8;
    if (integrity.pendingResponses !== 0 || integrity.settledResponses !== expectedSettledResponses
      || integrity.duplicates !== 0 || integrity.reordered !== 0
      || integrity.activeTurns !== 0 || integrity.activeItems !== 0
      || integrity.activeWatches !== 0 || integrity.pendingWatchTransitions !== 0) {
      throw new Error(`App Server shadow integrity failed: ${JSON.stringify(integrity)}`);
    }

    console.log(JSON.stringify({
      fixture: "TP14_APP_SERVER_READ_ONLY_HANDSHAKE",
      status: "PASS",
      codexVersion: version,
      codexSha256: executableSha256,
      handshakeState: opened.handshake.state,
      returnedThreads: threadList.result.threads.length,
      returnedLoadedThreads: loadedThreads.result.threadIds.length,
      returnedModels: modelList.result.models.length,
      readThreadId,
      readOnlyMethodsVerified,
      fixtureBytes: fixtureBytes.byteLength,
      fixtureSha256: fileRead.result.sha256,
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
  await Promise.all([
    rm(isolatedCodexHome, { recursive: true, force: true }),
    rm(isolatedFixtureRoot, { recursive: true, force: true }),
  ]);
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
