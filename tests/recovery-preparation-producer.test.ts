import { test, expect } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { checkpointStorage, sha } from "./helpers/checkpoint-storage";
const { collectLauncherCheckpointPreparation: collect } = require("../launcher/electron/recovery-checkpoint-reader.cjs");
const { launcherStartupPolicy, loadLauncherCheckpointPreparation } = require("../launcher/electron/recovery-startup-policy.cjs");
const oldIdentity = { sourceCommit: "a".repeat(40), buildId: "b".repeat(64), bundleId: "c".repeat(64) };
const targetIdentity = { sourceCommit: "d".repeat(40), buildId: "e".repeat(64), bundleId: "f".repeat(64) };
const runtime = { identity: oldIdentity, servicePid: 101, serviceCreatedAtMs: 100,
  bootIdentitySha256: "1".repeat(64), generationSha256: "2".repeat(64) };
function input(f: ReturnType<typeof checkpointStorage>, phase = "candidate") {
  const runtimeRoot = join(f.root, "runtime"); mkdirSync(runtimeRoot);
  const configPath = join(f.root, "config.json");
  writeFileSync(join(runtimeRoot, "manifest.json"), JSON.stringify(targetIdentity));
  writeFileSync(configPath, '{"synthetic":true}\n');
  return { ...f.options, runtimeRoot, configPath, targetIdentity, expectedRuntimeIdentity: oldIdentity,
    phase, installationOperationIdentity: "synthetic-collector-install", now: () => 1000,
    readRuntimeIdentity: async () => structuredClone(runtime) };
}
for (const phase of ["candidate", "rollback", "previous-runtime"]) {
  test("actual storage producer reaches the fixed loader for " + phase + " without history writes", async () => {
    const f = checkpointStorage(); try {
      const options = input(f, phase), dbBefore = sha(readFileSync(f.databasePath));
      const result = await collect(options);
      expect(result.checkpointSample.runtime.identity).toEqual(oldIdentity);
      expect(result.targetIdentity).toEqual(targetIdentity);
      expect(result.before.state.tables).toHaveLength(30);
      expect(result.before.databaseCheckpointSha256).toBe(result.after.databaseCheckpointSha256);
      expect(result.manifestSha256).toBe(sha(readFileSync(join(options.runtimeRoot, "manifest.json"))));
      const filename = join(f.root, "recovery-dependency-prepared-" + result.operationIdentity + ".json");
      // Explicit test publication is not an OS guard or production preparation.
      expect(existsSync(filename)).toBe(false);
      writeFileSync(filename, JSON.stringify(result), { flag: "wx" });
      const policy = launcherStartupPolicy(["--hidden", "--recovery-dependency=" + result.operationIdentity], { packaged: true });
      const loaded = loadLauncherCheckpointPreparation({ policy, userData: f.root,
        runtimeRoot: options.runtimeRoot, configPath: options.configPath, now: options.now });
      loaded.verifyRecoveryPreparation();
      expect(loaded.recoveryDatabaseCheckpoint).toBe(result.before.databaseCheckpointSha256);
      expect(loaded.recoveryStorageCheckpoint).toBe(result.before.storageCheckpointSha256);
      expect(result.before.storageCheckpointSha256).toBe(result.after.storageCheckpointSha256);
      expect(sha(readFileSync(f.databasePath))).toBe(dbBefore);
      expect(result.productionPermission).toBeUndefined();
      expect(result.guardsHeld).toBeUndefined();
    } finally { f.close(); }
  });
}
for (const fault of ["wrong-source", "wrong-target", "runtime-pid", "creation-time", "generation",
  "expired", "clock-backwards", "phase", "active-attempt", "manifest-during-await", "config-during-await",
  "db-during-await", "db-final-await", "source-during-await", "source-final-await", "forged-receipt-ignored"]) {
  test("actual storage producer refuses " + fault, async () => {
    const f = checkpointStorage(); try {
      const options: any = input(f); let calls = 0;
      if (fault === "wrong-source") options.expectedRuntimeIdentity = targetIdentity;
      if (fault === "wrong-target") options.targetIdentity = oldIdentity;
      if (fault === "phase") options.phase = "elsewhere";
      if (fault === "active-attempt") f.db.exec("INSERT INTO mission_attempts VALUES ('a','m','ACTIVE','t')");
      if (fault === "forged-receipt-ignored") {
        options.checkpointReceipt = { stateSha256: "0".repeat(64), productionPermission: true };
        options.before = options.after = { fake: true };
        f.db.exec("INSERT INTO mission_attempts VALUES ('a','m','ACTIVE','t')");
      }
      options.readRuntimeIdentity = async () => {
        calls++; const next = structuredClone(runtime);
        if (calls === 2) {
          if (fault === "runtime-pid") next.servicePid++;
          if (fault === "creation-time") next.serviceCreatedAtMs++;
          if (fault === "generation") next.generationSha256 = "3".repeat(64);
          if (fault === "expired") options.now = () => 32000;
          if (fault === "manifest-during-await") writeFileSync(join(options.runtimeRoot, "manifest.json"), JSON.stringify(oldIdentity));
          if (fault === "config-during-await") writeFileSync(options.configPath, "changed");
          if (fault === "db-final-await") f.db.exec("INSERT INTO mission_attempts VALUES ('a','m','ACTIVE','t')");
          if (fault === "source-final-await") writeFileSync(f.source, "changed");
        }
        if (calls === 1) {
          if (fault === "db-during-await") f.db.exec("INSERT INTO mission_attempts VALUES ('a','m','ACTIVE','t')");
          if (fault === "source-during-await") writeFileSync(f.source, "changed");
        }
        return next;
      };
      let clockCalls = 0;
      if (fault === "expired") options.now = () => ++clockCalls === 1 ? 1000 : 32000;
      if (fault === "clock-backwards") options.now = () => ++clockCalls === 1 ? 1000 : 900;
      await expect(collect(options)).rejects.toThrow();
    } finally { f.close(); }
  });
}
test("an async caller cannot substitute the planned target or phase after sampling starts", async () => {
  const f = checkpointStorage(); try {
    const options = input(f);
    options.readRuntimeIdentity = async () => { options.phase = "rollback"; options.targetIdentity = oldIdentity; return structuredClone(runtime); };
    const result = await collect(options);
    expect(result.phase).toBe("candidate"); expect(result.targetIdentity).toEqual(targetIdentity);
  } finally { f.close(); }
});
