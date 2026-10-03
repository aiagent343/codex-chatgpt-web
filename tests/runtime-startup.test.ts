import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deactivateCodexIntegration, getCodexJournalPath, getCodexModelsCachePath, installCodexIntegration } from "../src/codex-integration";
import { defaultConfig, saveConfig } from "../src/config";
import { prepareRuntimeStartup, takeRecoveryDatabaseCheckpoint, takeRecoveryStorageCheckpoint, takeRuntimeStartupMode, takeRecoveryOwnerPreparation } from "../src/runtime-startup";
import { WorkbenchStartupCleanupError } from "../src/workbench/server";

const roots: string[] = [];
const environment = ["CODEX_HOME", "CODEX_CHATGPT_WEB_HOME", "CODEX_CHATGPT_WEB_CODEX_JOURNAL"] as const;
const original = Object.fromEntries(environment.map(key => [key, process.env[key]]));
afterEach(() => {
  for (const key of environment) {
    if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key];
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(legacy = false) {
  const root = mkdtempSync(join(tmpdir(), "runtime-startup-contract-"));
  roots.push(root);
  const codex = join(root, "codex"), app = join(root, "app");
  mkdirSync(codex); mkdirSync(app);
  process.env.CODEX_HOME = codex;
  process.env.CODEX_CHATGPT_WEB_HOME = app;
  process.env.CODEX_CHATGPT_WEB_CODEX_JOURNAL = join(codex, "route.json");
  const config = { ...defaultConfig("browser-only"), browserHost: "launcher" as const,
    browserHostDescriptorPath: join(root, "browser.json"), runtimeCommand: [process.execPath] };
  saveConfig(config);
  installCodexIntegration(config);
  const configPath = join(codex, "config.toml"), journal = getCodexJournalPath(), cache = getCodexModelsCachePath();
  if (legacy) {
    writeFileSync(configPath, readFileSync(configPath, "utf8").replace(
      "remote_compaction_v2 = true # Managed by codex-chatgpt-web: enables native Codex context lifecycle.",
      "remote_compaction_v2 = false # Managed by codex-chatgpt-web: bounds retained Web image history.",
    ));
    const value = JSON.parse(readFileSync(journal, "utf8"));
    value.installed.remote_compaction_v2 = false;
    writeFileSync(journal, JSON.stringify(value) + "\n");
  }
  writeFileSync(cache, '{"synthetic":"startup-cache"}\n');
  const snapshot = () => [configPath, journal, cache, join(app, "config.json")]
    .map(path => existsSync(path) ? readFileSync(path).toString("base64") : null);
  return { config, configPath, journal, cache, app, snapshot };
}

test("runtime startup mode is explicit, exact, single-use parsing rather than ambient configuration", () => {
  expect(takeRuntimeStartupMode([])).toBe("normal");
  const args = ["--recovery-dependency"];
  expect(takeRuntimeStartupMode(args)).toBe("recovery-dependency");
  expect(args).toEqual([]);
  for (const args of [["--recovery-dependency", "--recovery-dependency"], ["--recovery-dependency=wrong"], ["--recovery-dependency-other"]]) {
    const before = args.slice();
    expect(() => takeRuntimeStartupMode(args)).toThrow("one exact");
    expect(args).toEqual(before);
  }
  expect(() => prepareRuntimeStartup("unrecognized" as never)).toThrow("Unsupported");
});

test("prepared v8 recovery reads actual route and preserves config/journal/cache bytes across reentry", () => {
  const f = fixture(), before = f.snapshot();
  for (let i = 0; i < 2; i++) {
    expect(prepareRuntimeStartup("recovery-dependency").reconciled).toEqual({ changed: false, active: true });
    expect(f.snapshot()).toEqual(before);
  }
});

test("normal legacy v8 startup still migrates and invalidates its model cache", () => {
  const f = fixture(true), before = f.snapshot();
  expect(prepareRuntimeStartup("normal").reconciled).toEqual({ changed: true, active: true });
  const after = f.snapshot();
  expect(after[0]).not.toBe(before[0]); expect(after[1]).not.toBe(before[1]); expect(after[2]).toBeNull();
  expect(prepareRuntimeStartup("normal").reconciled).toEqual({ changed: false, active: true });
  expect(f.snapshot()).toEqual(after);
});

for (const fault of ["legacy", "missing-journal", "inactive", "wrong-endpoint", "actual-config-drift", "false-metadata", "managed-browser", "missing-app-config", "invalid-app-config"]) {
  test(`recovery refuses ${fault} without migration or cache invalidation`, () => {
    const f = fixture(fault === "legacy");
    if (fault === "missing-journal") rmSync(f.journal);
    if (fault === "inactive") deactivateCodexIntegration();
    if (fault === "wrong-endpoint") saveConfig({ ...f.config, port: f.config.port + 1 });
    if (fault === "actual-config-drift") writeFileSync(f.configPath, readFileSync(f.configPath, "utf8").replace("multi_agent = true", "multi_agent = false"));
    if (fault === "false-metadata") {
      const j = JSON.parse(readFileSync(f.journal, "utf8")); j.installed.remote_compaction_v2 = false;
      writeFileSync(f.journal, JSON.stringify(j));
    }
    if (fault === "managed-browser") saveConfig({ ...f.config, browserHost: "managed-chrome" });
    if (fault === "missing-app-config") rmSync(join(f.app, "config.json"));
    if (fault === "invalid-app-config") writeFileSync(join(f.app, "config.json"), "{}");
    const before = f.snapshot();
    expect(() => prepareRuntimeStartup("recovery-dependency")).toThrow();
    expect(f.snapshot()).toEqual(before);
  });
}

// Execute the unedited CLI main and its parser helpers. Only the OS proxy lookup
// and HTTP listener are replaced; route/config functions above are real components.
async function cliBoundary(args: string[], events: string[], reachWorkbench = false) {
  const source = readFileSync(join(import.meta.dir, "../src/cli.ts"), "utf8");
  const helpers = source.slice(source.indexOf("function takeOption("), source.indexOf("async function confirm("))
    + source.slice(source.indexOf("function assertNoArgs("), source.indexOf("async function setupCommand("));
  const main = source.slice(source.indexOf("async function main():"), source.indexOf("\nmain().catch"));
  expect(main).toContain("prepareRuntimeStartup(startupMode)");
  const body = new Bun.Transpiler({ loader: "ts" }).transformSync(helpers + main);
  const execute = new (Object.getPrototypeOf(async function () {}).constructor)("dependencies",
    "const {process,stdout,prepareRuntimeStartup,takeRuntimeStartupMode,takeRecoveryDatabaseCheckpoint,takeRecoveryStorageCheckpoint,takeRecoveryOwnerPreparation,applySystemProxyEnvironment,startServer,launchWorkbench,launchPreparedWorkbench,WorkbenchStartupCleanupError,runtimeOwnerConfirmation,getConfigPath}=dependencies;\n"
    + body + "\nreturn main();");
  await execute({ process: { argv: ["bun", "cli.ts", "serve", ...args], env: {}, cwd: () => tmpdir() }, stdout: { write() {} },
    takeRuntimeStartupMode, takeRecoveryDatabaseCheckpoint, takeRecoveryStorageCheckpoint, takeRecoveryOwnerPreparation, WorkbenchStartupCleanupError,
    getConfigPath: () => join(tmpdir(), "synthetic-config.json"),
    runtimeOwnerConfirmation() { events.push("owner-baseline"); return async () => { events.push("owner-confirm"); }; },
    async launchPreparedWorkbench(_options: unknown, confirm: () => Promise<void>) {
      events.push("owner-acquired"); await confirm(); throw new Error("BLOCKED_PREPARED_WORKBENCH");
    },
    prepareRuntimeStartup(mode: Parameters<typeof prepareRuntimeStartup>[0]) { events.push("prepare"); return prepareRuntimeStartup(mode); },
    applySystemProxyEnvironment() { events.push("proxy"); },
    startServer(_config: unknown, options: { startupMode: string }) {
      events.push("server");
      expect(options.startupMode).toBe(args.includes("--recovery-dependency") ? "recovery-dependency" : "normal");
      if (!reachWorkbench) throw new Error("BLOCKED_HTTP_LISTENER");
      return { async shutdown() { events.push("server-stopped"); } };
    },
    launchWorkbench(options: { startupMode: string; recoveryDatabaseCheckpoint?: string; recoveryStorageCheckpoint?: string }) {
      expect(options.startupMode).toBe(args.includes("--recovery-dependency") ? "recovery-dependency" : "normal");
      const checkpointAt = args.indexOf("--recovery-database-checkpoint");
      expect(options.recoveryDatabaseCheckpoint).toBe(checkpointAt < 0 ? undefined : args[checkpointAt + 1]!.toUpperCase());
      const storageAt = args.indexOf("--recovery-storage-checkpoint");
      expect(options.recoveryStorageCheckpoint).toBe(storageAt < 0 ? undefined : args[storageAt + 1]!.toUpperCase());
      events.push("workbench"); throw new Error("BLOCKED_WORKBENCH_LISTENER");
    },
  });
}

test("real CLI two-phase branch waits under owner before creating either listener", async () => {
  const f = fixture(), before = f.snapshot(), events: string[] = [];
  await expect(cliBoundary(["--recovery-dependency", "--recovery-database-checkpoint", "ab".repeat(32),
    "--recovery-storage-checkpoint", "cd".repeat(32), "--recovery-owner-operation", "synthetic-owner",
    "--recovery-owner-directory", tmpdir()], events, true)).rejects.toThrow("BLOCKED_PREPARED_WORKBENCH");
  expect(events).toEqual(["prepare", "owner-baseline", "owner-acquired", "owner-confirm"]);
  expect(f.snapshot()).toEqual(before);
});

test("actual serve main passes the same explicit startup mode to Provider and Workbench", async () => {
  fixture();
  for (const args of [["--recovery-dependency"], []]) {
    const events: string[] = [];
    await expect(cliBoundary(args, events, true)).rejects.toThrow("BLOCKED_WORKBENCH_LISTENER");
    expect(events).toEqual(args.length ? ["prepare", "server", "workbench", "server-stopped"]
      : ["proxy", "prepare", "server", "workbench", "server-stopped"]);
  }
});

test("actual CLI rejects deferred legacy before proxy lookup, HTTP or Workbench creation", async () => {
  const f = fixture(true), before = f.snapshot(), events: string[] = [];
  await expect(cliBoundary(["--recovery-dependency"], events)).rejects.toThrow("already prepared");
  expect(events).toEqual(["prepare"]); expect(f.snapshot()).toEqual(before);
});

test("actual CLI forwards an explicit checkpoint only to passive Workbench initialization", async () => {
  const f = fixture(), before = f.snapshot(), events: string[] = [];
  await expect(cliBoundary(["--recovery-dependency", "--recovery-database-checkpoint", "ab".repeat(32),
    "--recovery-storage-checkpoint", "cd".repeat(32)], events, true))
    .rejects.toThrow("BLOCKED_WORKBENCH_LISTENER");
  expect(events).toEqual(["prepare", "server", "workbench", "server-stopped"]);
  expect(f.snapshot()).toEqual(before);
});

test("actual CLI refuses invalid checkpoint combinations before any startup side effect", async () => {
  const f = fixture(), before = f.snapshot();
  for (const args of [
    ["--recovery-database-checkpoint", "AB".repeat(32)],
    ["--recovery-dependency", "--recovery-database-checkpoint", "AB".repeat(32)],
    ["--recovery-dependency", "--recovery-storage-checkpoint", "CD".repeat(32)],
    ["--recovery-dependency", "--recovery-database-checkpoint"],
    ["--recovery-dependency", "--recovery-database-checkpoint", "invalid"],
    ["--recovery-dependency", "--recovery-database-checkpoint", "AB".repeat(32), "--recovery-database-checkpoint", "AB".repeat(32)],
  ]) {
    const events: string[] = [];
    await expect(cliBoundary(args, events, true)).rejects.toThrow();
    expect(events).toEqual([]); expect(f.snapshot()).toEqual(before);
  }
});

test("actual CLI prepared deferred reaches listener boundary with zero route writes; normal still migrates", async () => {
  const f = fixture(), before = f.snapshot(), events: string[] = [];
  await expect(cliBoundary(["--recovery-dependency"], events)).rejects.toThrow("BLOCKED_HTTP_LISTENER");
  expect(events).toEqual(["prepare", "server"]); expect(f.snapshot()).toEqual(before);
  const normal = fixture(true), previous = normal.snapshot(); events.length = 0;
  await expect(cliBoundary([], events)).rejects.toThrow("BLOCKED_HTTP_LISTENER");
  expect(events).toEqual(["proxy", "prepare", "server"]); expect(normal.snapshot()).not.toEqual(previous);
});

test("actual CLI malformed or duplicate recovery arguments refuse before all startup work", async () => {
  const f = fixture(true), before = f.snapshot();
  for (const args of [["--recovery-dependency=identity"], ["--recovery-dependency", "--recovery-dependency"], ["--recovery-dependency", "--unknown"]]) {
    const events: string[] = [];
    await expect(cliBoundary(args, events)).rejects.toThrow();
    expect(events).toEqual([]); expect(f.snapshot()).toEqual(before);
  }
});
