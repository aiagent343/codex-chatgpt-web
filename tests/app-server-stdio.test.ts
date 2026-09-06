import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppServerStdioTransport, openPinnedAppServerReadOnlyShadow } from "../src/workbench/app-server-stdio";

const fakeServerScript = String.raw`
const reader = Bun.stdin.stream().getReader();
const decoder = new TextDecoder();
let buffered = "";
for (;;) {
  const { done, value } = await reader.read();
  if (done) break;
  buffered += decoder.decode(value, { stream: true });
  for (;;) {
    const newline = buffered.indexOf("\n");
    if (newline < 0) break;
    const line = buffered.slice(0, newline).trim();
    buffered = buffered.slice(newline + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if (message.method === "initialize") {
      console.log(JSON.stringify({ id: message.id, result: {
        codexHome: "C:\\isolated-codex-home", platformFamily: "windows",
        platformOs: "windows", userAgent: "codex_cli_rs/0.146.1",
      }}));
    } else if (message.method === "initialized") {
      console.log(JSON.stringify({ method: "thread/started", params: {
        thread: { id: "thread-shadow-1" },
      }}));
    }
  }
}
`;

describe("App Server hidden stdio transport", () => {
  test("opens a bounded pinned handshake and receives inert JSONL notifications", async () => {
    const opened = await openPinnedAppServerReadOnlyShadow({
      executable: process.execPath,
      args: ["-e", fakeServerScript],
      cwd: process.cwd(),
      responseTimeoutMs: 2_000,
      ...pinnedSchemaPaths(),
      observedCodexVersion: "0.146.1",
      observedCodexExecutableSha256: "AE9D865F3D346A1A2A60C4E84775622D74E3E7EF53E0DEDE9C68B81EAB306CCA",
    });
    try {
      expect(opened.handshake.state).toBe("INITIALIZED_READ_ONLY");
      expect(opened.transport.running).toBe(true);
      const notification = await opened.transport.receive(2_000);
      expect(opened.handshake.observeServerMessage(notification)).toMatchObject({
        source: "codex_app_server_shadow",
        ordinal: 1,
        method: "thread/started",
        shadowOnly: true,
        mayDriveSideEffects: false,
      });
    } finally {
      await opened.transport.stop();
    }
    expect(opened.transport.running).toBe(false);
  });

  test("times out instead of waiting without a bound", async () => {
    const transport = new AppServerStdioTransport({
      executable: process.execPath,
      args: ["-e", "await new Promise(() => {})"],
      cwd: process.cwd(),
    });
    transport.start();
    try {
      await expect(transport.receive(25)).rejects.toThrow("timed out");
    } finally {
      await transport.stop();
    }
  });

  test("waits for a killed hanging child before releasing its Windows working directory", async () => {
    const root = mkdtempSync(join(tmpdir(), "cww-app-server-stop-release-"));
    const script = join(root, "hang.ts");
    writeFileSync(script, "await new Promise(() => {});\n", "utf8");
    const transport = new AppServerStdioTransport({
      executable: process.execPath,
      args: [script],
      cwd: root,
      stopTimeoutMs: 25,
    });
    try {
      transport.start();
      await expect(transport.receive(25)).rejects.toThrow("timed out");
      await transport.stop();
      expect(transport.running).toBeFalse();
      rmSync(root, { recursive: true, force: true });
      expect(existsSync(root)).toBeFalse();
    } finally {
      await transport.stop();
      if (existsSync(root)) rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects pending receives on child exit and keeps stop idempotent", async () => {
    const transport = new AppServerStdioTransport({
      executable: process.execPath,
      args: ["-e", "process.exit(17)"],
      cwd: process.cwd(),
    });
    transport.start();
    await expect(transport.receive(2_000)).rejects.toThrow("exited unexpectedly with code 17");
    await transport.stop();
    await transport.stop();
    expect(transport.running).toBeFalse();
  });
});

function pinnedSchemaPaths() {
  const root = join(import.meta.dir, "..", "docs", "protocol", "codex-0.146.1", "non-experimental");
  return {
    combinedSchemaPath: join(root, "codex_app_server_protocol.schemas.json"),
    v2SchemaPath: join(root, "codex_app_server_protocol.v2.schemas.json"),
  };
}
