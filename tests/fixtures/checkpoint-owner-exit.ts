import { WorkbenchDatabase } from "../../src/workbench/database";
import { openCheckpointInitialization } from "../../src/workbench/checkpoint-initialization";
import { resolve, dirname } from "node:path";

const [mode, path, checkpoint, root] = process.argv.slice(2);
if (!path || !root || dirname(resolve(path)) !== resolve(root)
  || !checkpoint || !/^[A-F0-9]{64}$/.test(checkpoint)
  || !["constructor-exit", "initialization-exit"].includes(mode!)) throw new Error("synthetic invocation required");
if (mode === "constructor-exit") {
  const db = new WorkbenchDatabase(path, { startupMode: "recovery-dependency", recoveryDatabaseCheckpoint: checkpoint });
  console.log(JSON.stringify({ phase: "passive-owner-held", readonlyVersion: db.getMeta("approval_schema_version") }));
} else {
  const sql = "UPDATE workbench_meta SET value=? WHERE key='approval_schema_version'";
  const guard = openCheckpointInitialization(path, checkpoint, { ddl: [], writes: [{ sql, bindings: ["4"] }], zeroRowWrites: [] });
  guard.connection.prepare(sql).run("4");
  console.log(JSON.stringify({ phase: "uncommitted-initialization", version: guard.connection.prepare("SELECT value FROM workbench_meta WHERE key='approval_schema_version'").get() }));
}
// Deliberately no close/finally: only this newly spawned synthetic process exits.
process.exit(23);
