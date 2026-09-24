import { test, expect, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { WorkbenchDatabase } from "../src/workbench/database";
import { launchPreparedWorkbench } from "../src/workbench/server";
import { openCheckpointInitialization, startupDatabaseCheckpoint } from "../src/workbench/checkpoint-initialization";
import { takeRecoveryOwnerPreparation } from "../src/runtime-startup";
const { collectLauncherCheckpointPreparation: collect } = require("../launcher/electron/recovery-checkpoint-reader.cjs");
const { runtimeOwnerConfirmation, publishOwnerConfirmation, validateOwnerConfirmation, collectAndPublishOwnerConfirmation } = require("../launcher/electron/recovery-owner-confirmation.cjs");
const { digest } = require("../launcher/electron/recovery-checkpoint.cjs");
const { createHash } = require("node:crypto");
const hash = (b: string) => createHash("sha256").update(b).digest("hex");
const pause = () => new Promise(resolve => setTimeout(resolve, 10));

async function fixture(phase = "candidate", installationOperationIdentity = "synthetic-" + randomUUID()) {
  const root = mkdtempSync(join(tmpdir(), "zlp-two-phase-")), path = join(root, "workbench.sqlite");
  const seed = new WorkbenchDatabase(path);
  seed.setMeta("new_conversation_cwd", root);
  seed.createConversation({ cwd: root, model: "chatgpt-web/high", effort: "high" }); seed.close();
  // Seed a fully prepared normal database BEFORE freezing independent evidence.
  // Metadata INSERT OR REPLACE ordering is part of the exact startup checkpoint.
  const preparedSeed = new WorkbenchDatabase(path); preparedSeed.close();
  for (const name of ["artifacts", "attachments", "runtime"]) mkdirSync(join(root, name));
  writeFileSync(join(root, "mission-recovery.jsonl"), "");
  const parser = "// isolated test capsule, NOT a production parser proof\n";
  writeFileSync(join(root, "parser.txt"), parser);
  const targetIdentity = { sourceCommit: "a".repeat(40), buildId: "b".repeat(64), bundleId: "c".repeat(64) };
  writeFileSync(join(root, "runtime/manifest.json"), JSON.stringify(targetIdentity));
  writeFileSync(join(root, "config.json"), '{"scope":"synthetic only"}');
  const db = new Database(path, { readonly: true, strict: true }); db.exec("PRAGMA query_only=ON; BEGIN");
  const runtime = { identity: targetIdentity, servicePid: 101, serviceCreatedAtMs: 100,
    bootIdentitySha256: "d".repeat(64), generationSha256: "e".repeat(64) };
  const currentCreationTime = Math.floor(Date.now() - process.uptime() * 1000);
  const input = { db, workbenchRoot: root, runtimeRoot: join(root, "runtime"), configPath: join(root, "config.json"),
    parserCapsule: { artifactRegistrySha256: digest([]), parserSources: [{ path: join(root, "parser.txt"), sha256: hash(parser) }],
      evidence: [{ path: join(root, "parser.txt"), sha256: hash(parser) }] }, targetIdentity, expectedRuntimeIdentity: targetIdentity,
    phase, installationOperationIdentity, readRuntimeIdentity: async () => runtime };
  const baseline = await collect(input);
  writeFileSync(join(root, `recovery-dependency-prepared-${baseline.operationIdentity}.json`), JSON.stringify(baseline));
  const options = { startupMode: "recovery-dependency" as const, recoveryDatabaseCheckpoint: baseline.before.databaseCheckpointSha256,
    recoveryStorageCheckpoint: baseline.before.storageCheckpointSha256 };
  const wait = runtimeOwnerConfirmation({ ...input, operationIdentity: baseline.operationIdentity, userData: root,
    databaseCheckpointSha256: options.recoveryDatabaseCheckpoint, storageCheckpointSha256: options.recoveryStorageCheckpoint });
  const prefix = join(root, `recovery-dependency-owner-${baseline.operationIdentity}`);
  const competitor = new Database(path, { readwrite: true }); competitor.exec("PRAGMA busy_timeout=0");
  return { root, path, db, baseline, input, options, wait, prefix, competitor,
    async request() { for (let i = 0; i < 100 && !existsSync(prefix + "-request.json"); i++) await pause(); return JSON.parse(readFileSync(prefix + "-request.json", "utf8")); },
    async proof(request: any) { return collect({ ...input, readRuntimeIdentity: async () => {
      expect(() => competitor.exec("BEGIN IMMEDIATE")).toThrow("locked"); await pause();
      return { ...runtime, servicePid: process.pid, serviceCreatedAtMs: currentCreationTime,
        generationSha256: request.generationSha256 };
    } }); },
    async close() { db.close(true); competitor.close(true); const rel = relative(tmpdir(), root);
      if (!rel.startsWith("zlp-two-phase-") || rel.includes("..")) throw Error("unsafe fixture");
      for (let n = 0; ; n++) {
        try { await rm(root, { recursive: true, force: true }); break; }
        catch (error: any) {
          if (error.code !== "EBUSY" || n === 40) throw error;
          await new Promise(resolve => setTimeout(resolve, 50));
        }
      } },
  };
}

test("actual two-phase entrypoint: owner -> async independent collection -> same-owner schema -> passive HTTP", async () => {
  const f = await fixture(), events: string[] = [];
  const original = (WorkbenchDatabase.prototype as any).initializePreparedSchema;
  const initialize = spyOn(WorkbenchDatabase.prototype as any, "initializePreparedSchema").mockImplementation(function(this: any) {
    events.push("INITIALIZE"); expect(() => f.competitor.exec("BEGIN IMMEDIATE")).toThrow("locked"); return original.call(this);
  });
  let handle: Awaited<ReturnType<typeof launchPreparedWorkbench>> | undefined;
  try {
    const pending = launchPreparedWorkbench({ ...f.options, dataDir: f.root, port: 0 }, async signal => {
      events.push("OWNER_HELD"); expect(initialize).not.toHaveBeenCalled(); await f.wait(signal); events.push("CONFIRMED");
    });
    const request = await f.request();
    expect(request.servicePid).toBe(process.pid); expect(initialize).not.toHaveBeenCalled();
    const preparation = await f.proof(request); events.push("CONTROLLER_COLLECTED");
    const controllerReceipt = await collectAndPublishOwnerConfirmation({ ...f.input, userData: f.root,
      operationIdentity: f.baseline.operationIdentity, readRuntimeIdentity: async () => {
        expect(() => f.competitor.exec("BEGIN IMMEDIATE")).toThrow("locked"); await pause();
        return structuredClone(preparation.checkpointSample.runtime);
      } });
    expect(controllerReceipt).toMatchObject({ servicePid: process.pid, productionPermission: false, liveBrowserVerified: false });
    handle = await pending; events.push("PASSIVE_HTTP");
    expect(events).toEqual(["OWNER_HELD", "CONTROLLER_COLLECTED", "CONFIRMED", "INITIALIZE", "PASSIVE_HTTP"]);
    expect(handle.health()).toMatchObject({ acceptingTurns: false, activeTurns: 0, startupMode: "recovery-dependency" });
    expect(() => f.competitor.exec("BEGIN IMMEDIATE")).toThrow("locked");
    expect(startupDatabaseCheckpoint(handle.database.sqlite)).toBe(f.options.recoveryDatabaseCheckpoint);
    expect(() => publishOwnerConfirmation({ userData: f.root, request, preparation, baseline: f.baseline })).toThrow();
    await expect(f.wait(new AbortController().signal)).rejects.toThrow();
    await handle.stop(); handle = undefined;
    f.competitor.exec("BEGIN IMMEDIATE; ROLLBACK");
    expect(startupDatabaseCheckpoint(f.db)).toBe(f.options.recoveryDatabaseCheckpoint);
  } finally { initialize.mockRestore(); await handle?.stop(); await f.close(); }
});

test("prepared facade refuses startup SQL until one-shot transition; no owner release between phases", async () => {
  const f = await fixture();
  const guard = openCheckpointInitialization(f.path, f.options.recoveryDatabaseCheckpoint,
    { ddl: [], writes: [], zeroRowWrites: [] }, f.options.recoveryStorageCheckpoint, true);
  try {
    expect(() => guard.connection.prepare("SELECT 1")).toThrow("not active");
    expect(() => guard.finish()).toThrow("not active"); await pause();
    expect(() => f.competitor.exec("BEGIN IMMEDIATE")).toThrow("locked");
    guard.beginInitialization(); expect(guard.connection.prepare("SELECT 1").get()).toEqual({ "1": 1 });
    expect(() => guard.beginInitialization()).toThrow("consumed");
    guard.finish(); expect(() => f.competitor.exec("BEGIN IMMEDIATE")).toThrow("locked");
  } finally { guard.close(); await f.close(); }
});

test.each(["timeout", "rejected", "source-change", "late-confirmation", "partial-publication"])("%s cannot initialize or leave a writer lock", async fault => {
  const f = await fixture(); const initialize = spyOn(WorkbenchDatabase.prototype as any, "initializePreparedSchema");
  let settle: (() => void) | undefined;
  try {
    const result = WorkbenchDatabase.prepareRecovery(f.path, f.options, async signal => {
      expect(() => f.competitor.exec("BEGIN IMMEDIATE")).toThrow("locked");
      if (fault === "rejected") throw Error("controller rejection");
      if (fault === "source-change") { writeFileSync(join(f.root, "attachments/new-file"), "changed"); return; }
      if (fault === "late-confirmation") return new Promise<void>(resolve => { settle = resolve; });
      if (fault === "partial-publication") writeFileSync(f.prefix + "-confirmed.json", '{"incomplete":');
      await f.wait(signal);
    }, 80);
    await expect(result).rejects.toThrow();
    settle?.(); await new Promise(resolve => setTimeout(resolve, 40));
    expect(initialize).not.toHaveBeenCalled();
    f.competitor.exec("BEGIN IMMEDIATE; ROLLBACK");
    expect(startupDatabaseCheckpoint(f.db)).toBe(f.options.recoveryDatabaseCheckpoint);
    if (fault === "timeout") expect(JSON.parse(readFileSync(f.prefix + "-rejected.json", "utf8")).automaticReplayAllowed).toBe(false);
  } finally { initialize.mockRestore(); await f.close(); }
});

test.each(["wrong-request", "previous-runtime", "wrong-generation", "wrong-identity", "wrong-phase", "wrong-version", "wrong-mode", "boolean", "expired"])("confirmation rejects %s", async fault => {
  const f = await fixture(); let request: any;
  try {
    await expect(WorkbenchDatabase.prepareRecovery(f.path, f.options, async signal => {
      const waiting = f.wait(signal); request = await f.request();
      let preparation = await f.proof(request), confirmation: any = { version: 1, requestSha256: digest(request), preparation };
      if (fault === "wrong-request") confirmation.requestSha256 = "f".repeat(64);
      if (fault === "previous-runtime") confirmation.preparation = f.baseline;
      if (fault === "wrong-generation") preparation.checkpointSample.runtime.generationSha256 = "f".repeat(64);
      if (fault === "wrong-identity") preparation.operationIdentity = "different-identity";
      if (fault === "wrong-phase") preparation.phase = "rollback";
      if (fault === "wrong-version") preparation.version = 2;
      if (fault === "wrong-mode") preparation.startupMode = "normal";
      if (fault === "boolean") confirmation = true;
      if (fault === "expired") expect(() => validateOwnerConfirmation(request, confirmation, f.baseline, request.expiresAtMs + 1)).toThrow();
      writeFileSync(f.prefix + "-confirmed.json", JSON.stringify(fault === "expired" ? true : confirmation));
      writeFileSync(f.prefix + "-confirmed-ready.json", JSON.stringify({ confirmationSha256: digest(fault === "expired" ? true : confirmation) }));
      await waiting;
    })).rejects.toThrow();
    f.competitor.exec("BEGIN IMMEDIATE; ROLLBACK");
  } finally { await f.close(); }
});

test("concurrent preparation cannot acquire a second owner or call its verifier", async () => {
  const f = await fixture(); let called = 0;
  try {
    await expect(WorkbenchDatabase.prepareRecovery(f.path, f.options, async () => {
      await expect(WorkbenchDatabase.prepareRecovery(f.path, f.options, async () => { called++; })).rejects.toThrow("locked");
      throw Error("test settles first owner without startup");
    })).rejects.toThrow("test settles");
    expect(called).toBe(0); f.competitor.exec("BEGIN IMMEDIATE; ROLLBACK");
  } finally { await f.close(); }
});

test("owner CLI is explicit, paired and passive; duplicate/alias/normal flags refuse", () => {
  const valid = ["--recovery-owner-operation", "test-identity", "--recovery-owner-directory", tmpdir()];
  expect(takeRecoveryOwnerPreparation([...valid], "recovery-dependency", "A".repeat(64))).toEqual({ operationIdentity: "test-identity", userData: tmpdir() });
  for (const args of [valid, valid.slice(0, 2), [...valid, ...valid], ["--recovery-owner-operation=x"]]) {
    expect(() => takeRecoveryOwnerPreparation([...args], "normal", "A".repeat(64))).toThrow();
  }
  expect(() => takeRecoveryOwnerPreparation([...valid], "recovery-dependency")).toThrow();
});

const windowsTest = process.platform === "win32" ? test : test.skip;
for (const fault of ["none", "parent-mismatch", "argument-mismatch"]) windowsTest(`real Windows owner controller: ${fault}`, async () => {
  const { confirmWindowsRecoveryOwner } = require("../launcher/electron/windows-install-controller.cjs");
  const f = await fixture(), entry = join(import.meta.dir, "fixtures/recovery-owner-child.ts");
  // The developer Bun installation is hardlinked. Keep the strict no-hardlink
  // release rule and use an exact, ordinary, disposable executable copy.
  const executable = join(f.root, "runtime/bun.exe"); copyFileSync(process.execPath, executable);
  const args = [entry, "serve", "--recovery-dependency", "--recovery-owner-operation", f.baseline.operationIdentity,
    "--recovery-owner-directory", f.root, "--recovery-database-checkpoint", f.options.recoveryDatabaseCheckpoint,
    "--recovery-storage-checkpoint", f.options.recoveryStorageCheckpoint];
  const spawnedAfterMs = Date.now();
  const child = spawn(executable, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = ""; child.stderr.on("data", b => { stderr += b; }); child.stdout.resume();
  const exited = new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  let settled = false;
  try {
    const request = await f.request(); expect(request.servicePid).toBe(child.pid);
    expect(() => f.competitor.exec("BEGIN IMMEDIATE")).toThrow("locked");
    expect(existsSync(f.prefix + "-test-passive.json")).toBe(false);
    const input = { ...f.input, readRuntimeIdentity: undefined, userData: f.root, operationIdentity: f.baseline.operationIdentity,
      owner: { pid: child.pid, parentPid: fault === "parent-mismatch" ? process.pid + 1 : process.pid,
        executable, args: fault === "argument-mismatch" ? [...args, "unexpected"] : args, spawnedAfterMs },
      launchPins: [executable, entry].map(path => ({ path, sha256: hash(readFileSync(path) as any) })) };
    let evidence: any;
    if (fault !== "none") {
      await expect(confirmWindowsRecoveryOwner(input)).rejects.toThrow("failed closed");
      expect(existsSync(f.prefix + "-controller-failed.json")).toBe(true);
      const diagnostic = JSON.parse(readFileSync(f.prefix + "-controller-failed.json", "utf8"));
      expect(diagnostic).toMatchObject({ diagnosticVersion: 1, stage: "OS_SAMPLE_VALIDATE",
        reason: fault === "parent-mismatch" ? "PARENT_MISMATCH" : "ARGV_MISMATCH",
        completedOsSamples: 0, automaticReplayAllowed: false, command: { status: 0, timedOut: false } });
      expect(JSON.stringify(diagnostic)).not.toContain(executable);
      expect(JSON.stringify(diagnostic)).not.toContain(entry);
      expect(existsSync(f.prefix + "-confirmed-ready.json")).toBe(false);
      expect(existsSync(f.prefix + "-test-passive.json")).toBe(false);
      child.kill(); await exited; settled = true;
      evidence = { fault, pid: child.pid, controllerRejected: true, confirmationPublished: false, passiveInitialized: false, diagnostic };
    } else {
      const receipt = await confirmWindowsRecoveryOwner(input);
      expect(receipt).toMatchObject({ servicePid: child.pid, osSamples: 2, initializationConfirmed: true,
        productionPermission: false, liveBrowserVerified: false });
      expect(receipt.serviceCreatedAtMs).toBeGreaterThanOrEqual(spawnedAfterMs);
      for (let n = 0; n < 500 && !existsSync(f.prefix + "-test-passive.json"); n++) await pause();
      expect(JSON.parse(readFileSync(f.prefix + "-test-passive.json", "utf8"))).toMatchObject({ pid: child.pid,
        health: { acceptingTurns: false, activeTurns: 0, startupMode: "recovery-dependency" } });
      expect(() => f.competitor.exec("BEGIN IMMEDIATE")).toThrow("locked");
      await expect(confirmWindowsRecoveryOwner(input)).rejects.toThrow();
      writeFileSync(f.prefix + "-test-stop.json", "stop", { flag: "wx" });
      expect(await exited).toBe(0); settled = true; expect(stderr).toBe("");
      evidence = { fault, pid: child.pid, receipt, passiveInitialized: true, gracefulExit: true };
    }
    f.competitor.exec("BEGIN IMMEDIATE; ROLLBACK");
    expect(startupDatabaseCheckpoint(f.db)).toBe(f.options.recoveryDatabaseCheckpoint);
    if (process.env.ZHILUOPAN_OWNER_TEST_EVIDENCE_DIR) writeFileSync(join(process.env.ZHILUOPAN_OWNER_TEST_EVIDENCE_DIR,
      `native-${fault}.json`), JSON.stringify({ ...evidence, request, parentPid: process.pid,
        databaseCheckpoint: f.options.recoveryDatabaseCheckpoint, databaseUnchanged: true, ownerReleased: true,
        scope: "REAL_WINDOWS_PROCESS_WITH_SYNTHETIC_DATA_NOT_PACKAGED_OR_FORMAL" }, null, 2), { flag: "wx" });
  } finally { if (!settled) { child.kill(); await exited; } await f.close(); }
}, 45_000);

for (const phase of ["candidate", "rollback", "previous-runtime"]) {
  for (const fault of ["none", "early-exit", "before-start-storage-change", "late-storage-change", "late-preparation-change", "cleanup-unproved"]) windowsTest(`three concrete startup adapters / ${phase} / ${fault}`, async () => {
    const { createWindowsRecoveryStartupAdapters } = require("../launcher/electron/windows-install-controller.cjs");
    const { RuntimeSupervisor } = require("../launcher/electron/runtime-supervisor.cjs");
    const { loadLauncherCheckpointPreparation } = require("../launcher/electron/recovery-startup-policy.cjs");
    const installationIdentity = "synthetic-" + randomUUID();
    const fixtures = [] as Awaited<ReturnType<typeof fixture>>[];
    const plans: Record<string, any> = {}, supervisors: any[] = [], childClosures: Promise<unknown>[] = [];
    let spawned = 0, failureInjectedAt = 0;
    try {
      for (const p of ["candidate", "rollback", "previous-runtime"]) {
        const f = await fixture(p, installationIdentity); fixtures.push(f);
        const executable = join(f.root, "runtime/bun.exe"), entry = join(import.meta.dir, "fixtures/recovery-owner-child.ts");
        copyFileSync(process.execPath, executable);
        const prepared = loadLauncherCheckpointPreparation({ policy: { deferred: true, operationIdentity: f.baseline.operationIdentity },
          userData: f.root, runtimeRoot: join(f.root, "runtime"), configPath: join(f.root, "config.json") });
        const supervisor = new RuntimeSupervisor({ app: { getVersion: () => "2.0.3" }, coreHome: f.root,
          installedRuntimeRoot: join(f.root, "runtime"), logger: { info() {}, warn() {}, error() {} },
          recoveryDependency: true, recoveryDatabaseCheckpoint: f.options.recoveryDatabaseCheckpoint,
          recoveryStorageCheckpoint: f.options.recoveryStorageCheckpoint, verifyRecoveryPreparation: prepared.verifyRecoveryPreparation,
          recoveryOwnerOperationIdentity: f.baseline.operationIdentity, recoveryOwnerDirectory: f.root,
          systemProxyEnvironment: () => ({}),
          runtimeInvocationFactory: ({ args }: any) => ({ executable,
            args: [entry, ...args, ...(fault === "early-exit" && p === phase ? ["--test-owner-early-exit"] : [])], cwd: f.root }),
          spawnProcess: (...args: Parameters<typeof spawn>) => {
            spawned++; const child = spawn(...args);
            childClosures.push(new Promise(resolve => child.once("close", resolve))); return child;
          } });
        // Only the health transport/config is fixture-specific. The existing
        // Supervisor lifecycle, actual child process and OS proof are unmocked.
        supervisor.readConfig = () => ({ mode: "browser-only", releaseVersion: "2.0.3", host: "127.0.0.1" });
        supervisor.proxyHealth = async () => false;
        supervisor.waitForProxy = async (_: any, timeout: number) => {
          const deadline = Date.now() + timeout;
          while (!existsSync(f.prefix + "-test-passive.json")) {
            if (!supervisor.daemon || supervisor.daemon.exitCode !== null || Date.now() >= deadline) throw Error("synthetic child not ready");
            await pause();
          }
          expect(JSON.parse(readFileSync(f.prefix + "-test-passive.json", "utf8"))).toMatchObject({ pid: supervisor.daemon.pid,
            health: { acceptingTurns: false, startupMode: "recovery-dependency", activeTurns: 0 } });
          // Inject AFTER the child finalized its own startup checks, but BEFORE
          // the awaited health transport lets the controller report readiness.
          if (p === phase && ["late-storage-change", "cleanup-unproved"].includes(fault)) {
            failureInjectedAt = Date.now(); writeFileSync(join(f.root, "attachments/late.txt"), "external drift");
          }
          if (p === phase && fault === "late-preparation-change") {
            failureInjectedAt = Date.now(); writeFileSync(join(f.root, "config.json"), '{"changed":true}');
          }
        };
        supervisors.push(supervisor);
        if (p === phase && fault === "cleanup-unproved") supervisor.abortRecoveryStartup = async () => { throw Error("synthetic cleanup refused"); };
        plans[p] = { runtimeSupervisor: supervisor, startupOptions: { hidden: true, startupMode: "DEFER_BROWSER_RECOVERY",
          operationIdentity: f.baseline.operationIdentity, installationOperationIdentity: installationIdentity, phase: p,
          checkpointStateSha256: f.baseline.checkpointReceipt.stateSha256,
          checkpointRuntimeSha256: f.baseline.checkpointReceipt.runtimeSha256, startupPlanSha256: digest({ phase: p }) },
          confirmationOptions: { ...f.input, readRuntimeIdentity: undefined, userData: f.root, operationIdentity: f.baseline.operationIdentity,
            launchPins: [executable, entry].map(path => ({ path, sha256: hash(readFileSync(path) as any) })) } };
      }
      const adapters = createWindowsRecoveryStartupAdapters(plans);
      const method = ({ candidate: "startRuntime", rollback: "startRollbackRuntime", "previous-runtime": "restorePreviousRuntime" } as any)[phase];
      const f = fixtures.find(f => f.input.phase === phase)!;
      const p = plans[phase], started = Date.now();
      await expect(adapters[method]({ ...p.startupOptions, phase: "mismatch" })).rejects.toThrow();
      expect(spawned).toBe(0);
      if (fault === "before-start-storage-change") {
        writeFileSync(join(f.root, "attachments/before-start.txt"), "external drift");
        await expect(adapters[method](p.startupOptions)).rejects.toThrow();
        expect(spawned).toBe(0);
        expect(existsSync(f.prefix + "-adapter-claim.json")).toBe(false);
        expect(startupDatabaseCheckpoint(f.db)).toBe(f.options.recoveryDatabaseCheckpoint);
        if (process.env.ZHILUOPAN_OWNER_TEST_EVIDENCE_DIR) writeFileSync(join(process.env.ZHILUOPAN_OWNER_TEST_EVIDENCE_DIR,
          `adapter-${phase}-${fault}.json`), JSON.stringify({ phase, fault, spawned, claimCreated: false,
            databaseUnchanged: true, automaticReplayAllowed: false }, null, 2), { flag: "wx" });
        return;
      }
      const pending = adapters[method](p.startupOptions);
      await expect(adapters[method](p.startupOptions)).rejects.toThrow();
      let receipt: any;
      if (fault === "none") {
        receipt = await pending;
        expect(receipt).toMatchObject({ status: "ready", phase, ownerConfirmation: { initializationConfirmed: true, osSamples: 2 },
          checkpointRevalidated: true, liveBrowserVerified: false, productionPermission: false });
        expect(() => f.competitor.exec("BEGIN IMMEDIATE")).toThrow("locked");
        const child = p.runtimeSupervisor.daemon;
        const exited = new Promise(resolve => child.once("close", resolve));
        writeFileSync(f.prefix + "-test-stop.json", "stop", { flag: "wx" });
        expect(await exited).toBe(0);
      } else {
        const failure: any = await pending.then(() => null, (error: unknown) => error);
        expect(failure?.code).toBe(fault === "cleanup-unproved" ? "recovery_startup_cleanup_unproved" : "recovery_startup_failed_settled");
        // The cleanup budget begins at fault injection, not before two permitted
        // six-second OS samples. The existing full startup/test bound is 45 s.
        // Early exit happens during startup and retains the original start bound.
        const rejectedAt = Date.now();
        expect(rejectedAt - started).toBeLessThan(45_000);
        if (fault !== "early-exit") expect(failureInjectedAt).toBeGreaterThan(started);
        expect(rejectedAt - (fault === "early-exit" ? started : failureInjectedAt)).toBeLessThan(10_000);
        expect(existsSync(f.prefix + "-confirmed-ready.json")).toBe(fault !== "early-exit");
        expect(existsSync(f.prefix + "-test-passive.json")).toBe(fault !== "early-exit");
        expect(JSON.parse(readFileSync(f.prefix + "-adapter-failed.json", "utf8"))).toMatchObject({ cleanupProved: fault !== "cleanup-unproved", replayAllowed: false });
        if (fault === "cleanup-unproved") {
          // Unproved cleanup disables all three adapters, even another fresh
          // phase. The test settles its own passive child; the product does not retry.
          for (const [other, method] of Object.entries({ candidate: "startRuntime", rollback: "startRollbackRuntime", "previous-runtime": "restorePreviousRuntime" })) {
            await expect(adapters[method](plans[other].startupOptions)).rejects.toThrow();
          }
          const child = p.runtimeSupervisor.daemon, exited = new Promise(resolve => child.once("close", resolve));
          writeFileSync(f.prefix + "-test-stop.json", "stop", { flag: "wx" });
          expect(await exited).toBe(0);
        }
      }
      expect(spawned).toBe(1); expect(p.runtimeSupervisor.daemon).toBe(null);
      await expect(adapters[method](p.startupOptions)).rejects.toThrow();
      if (fault === "late-preparation-change") {
        expect(() => createWindowsRecoveryStartupAdapters(plans)).toThrow();
      } else {
        const recreated = createWindowsRecoveryStartupAdapters(plans);
        await expect(recreated[method](p.startupOptions)).rejects.toThrow();
      }
      f.competitor.exec("BEGIN IMMEDIATE; ROLLBACK");
      expect(startupDatabaseCheckpoint(f.db)).toBe(f.options.recoveryDatabaseCheckpoint);
      if (process.env.ZHILUOPAN_OWNER_TEST_EVIDENCE_DIR) writeFileSync(join(process.env.ZHILUOPAN_OWNER_TEST_EVIDENCE_DIR,
        `adapter-${phase}-${fault}.json`), JSON.stringify({ phase, fault, spawned, receipt, ownerReleased: true,
          databaseUnchanged: true, automaticReplayAllowed: false, elapsedMs: Date.now() - started,
          failureInjectedAt: failureInjectedAt || null,
          failureSettlementMs: failureInjectedAt ? Date.now() - failureInjectedAt : null,
          scope: "REAL_SUPERVISOR_AND_WINDOWS_OWNER_SYNTHETIC_HEALTH_TRANSPORT_NOT_PACKAGED_OR_FORMAL" }, null, 2), { flag: "wx" });
    } finally {
      for (const p of supervisors) if (p.daemon) await p.stopChild("daemon");
      await Promise.all(childClosures);
      for (const f of fixtures) await f.close();
    }
  }, 45_000);
}

test("controller cancellation during collection cannot publish a late confirmation", async () => {
  const f = await fixture(), cancellation = new AbortController();
  try {
    await expect(WorkbenchDatabase.prepareRecovery(f.path, f.options, async signal => {
      const waiting = f.wait(signal); void waiting.catch(() => {});
      const request = await f.request(), proof = await f.proof(request);
      await expect(collectAndPublishOwnerConfirmation({ ...f.input, userData: f.root,
        operationIdentity: f.baseline.operationIdentity, signal: cancellation.signal,
        readRuntimeIdentity: async () => { cancellation.abort(); return proof.checkpointSample.runtime; } })).rejects.toThrow();
      expect(existsSync(f.prefix + "-confirmed-ready.json")).toBe(false);
      throw Error("test cancels owned startup");
    })).rejects.toThrow("test cancels");
    f.competitor.exec("BEGIN IMMEDIATE; ROLLBACK");
  } finally { await f.close(); }
});
