// Isolated native-process test driver; not a release launcher or business entrypoint.
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { launchPreparedWorkbench } from "../../src/workbench/server";
const { runtimeOwnerConfirmation } = require("../../launcher/electron/recovery-owner-confirmation.cjs");
const arg = (flag: string) => process.argv[process.argv.indexOf(flag) + 1]!;
const root = arg("--recovery-owner-directory"), operationIdentity = arg("--recovery-owner-operation");
const prefix = join(root, `recovery-dependency-owner-${operationIdentity}`);
if (process.argv.includes("--test-owner-early-exit")) process.exit(19);
const baseline = JSON.parse(readFileSync(join(root, `recovery-dependency-prepared-${operationIdentity}.json`), "utf8"));
const options = { startupMode: "recovery-dependency" as const, dataDir: root, port: 0,
  recoveryDatabaseCheckpoint: baseline.before.databaseCheckpointSha256,
  recoveryStorageCheckpoint: baseline.before.storageCheckpointSha256 };
let handle: Awaited<ReturnType<typeof launchPreparedWorkbench>> | undefined;
try {
  handle = await launchPreparedWorkbench(options, runtimeOwnerConfirmation({ userData: root, operationIdentity,
    runtimeRoot: join(root, "runtime"), configPath: join(root, "config.json"),
    databaseCheckpointSha256: options.recoveryDatabaseCheckpoint, storageCheckpointSha256: options.recoveryStorageCheckpoint }));
  writeFileSync(prefix + "-test-passive.json", JSON.stringify({ pid: process.pid, health: handle.health() }), { flag: "wx" });
  const deadline = Date.now() + 15_000;
  while (!existsSync(prefix + "-test-stop.json") && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
} finally { await handle?.stop(); }
