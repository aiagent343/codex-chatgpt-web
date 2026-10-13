import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
const { TABLES, META, digest } = require("../../launcher/electron/recovery-checkpoint.cjs");
export const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

// Synthetic SQL only: this tests collection, not compatibility of the real startup constructor.
export function checkpointStorage() {
  const root = mkdtempSync(join(tmpdir(), "zhiluopan-checkpoint-synthetic-"));
  const databasePath = join(root, "workbench.sqlite");
  const db = new Database(databasePath);
  const special: Record<string, string> = {
    conversations: "id TEXT, cwd TEXT, status TEXT",
    artifacts: "id TEXT, conversation_id TEXT, status TEXT, absolute_path TEXT, type TEXT, size_bytes INTEGER, sha256 TEXT, generator TEXT, lineage_json TEXT",
    approval_requests: "id TEXT, status TEXT, response_state TEXT",
    dispatch_attempts: "id TEXT, state TEXT, thread_id TEXT",
    round_one_completion_authority: "id TEXT, sequence_id TEXT",
    turn_barrier_snapshots: "id TEXT, sequence_id TEXT",
    missions: "id TEXT, status TEXT, lease_expires_at TEXT",
    mission_controls: "mission_id TEXT, paused INTEGER, pause_requested INTEGER",
    mission_attempts: "id TEXT, mission_id TEXT, status TEXT, codex_thread_id TEXT",
    mission_operations: "id TEXT, mission_id TEXT, attempt_id TEXT, status TEXT",
    mission_thread_leases: "id TEXT, lease_expires_at TEXT",
    mission_journal_outbox: "sequence INTEGER, payload TEXT, payload_hash TEXT, previous_record_hash TEXT, flushed_at TEXT",
    workbench_meta: "key TEXT PRIMARY KEY, value TEXT",
  };
  for (const table of TABLES) db.exec(`CREATE TABLE ${table} (${special[table] ?? "id TEXT, payload TEXT"})`);
  for (const [key, value] of Object.entries(META)) db.query("INSERT INTO workbench_meta VALUES (?,?)").run(key, value as string);
  const sourceRoot = join(root, "source");
  const managedRoot = join(root, "artifacts", "conversation", "artifact");
  for (const dir of [sourceRoot, managedRoot, join(root, "attachments")]) mkdirSync(dir, { recursive: true });
  db.query("INSERT INTO workbench_meta VALUES (?,?)").run("new_conversation_cwd", sourceRoot);
  db.query("INSERT INTO conversations VALUES (?,?,?)").run("conversation", sourceRoot, "idle");
  db.exec("INSERT INTO approval_requests VALUES ('historical','DECIDED','UNKNOWN')");
  db.exec("INSERT INTO mission_operations VALUES ('completed','mission','attempt','COMPLETED')");
  const source = join(sourceRoot, "synthetic.md"), managed = join(managedRoot, "synthetic.md");
  const bytes = Buffer.from("# Synthetic only\n\n".padEnd(456, "x"));
  writeFileSync(source, bytes); writeFileSync(managed, bytes);
  const lineage = { sourcePath: source, sourceFilename: "synthetic.md", sourceSizeBytes: bytes.length, sourceSha256: sha(bytes) };
  db.query("INSERT INTO artifacts VALUES (?,?,?,?,?,?,?,?,?)").run("artifact", "conversation", "ready", managed, "markdown", bytes.length, sha(bytes), "exact-source-copy", JSON.stringify(lineage));
  writeFileSync(join(root, "attachments", "sample.txt"), "synthetic attachment\n");
  const journalPath = join(root, "mission-recovery.jsonl");
  const journalRecord = { schemaVersion: 1, sequence: 1, previousRecordHash: null, payload: "synthetic" };
  const raw = JSON.stringify(journalRecord);
  writeFileSync(journalPath, raw + "\n");
  db.query("INSERT INTO mission_journal_outbox VALUES (?,?,?,?,?)").run(1, raw, sha(raw), null, "2020-01-01T00:00:00Z");
  const parser = join(root, "synthetic-parser.cjs"), evidence = join(root, "synthetic-evidence.json");
  writeFileSync(parser, "// Synthetic parser source identity; not a native parser proof.\n");
  writeFileSync(evidence, '{"scope":"synthetic collector only"}\n');
  const capsule = { artifactRegistrySha256: digest(db.query("SELECT * FROM artifacts WHERE status='ready' ORDER BY id").all()),
    parserSources: [{ path: parser, sha256: sha(readFileSync(parser)) }], evidence: [{ path: evidence, sha256: sha(readFileSync(evidence)) }] };
  const readonly = new Database(databasePath, { readonly: true }); readonly.exec("PRAGMA query_only=ON");
  return { root, db, readonly, databasePath, source, managed, parser, evidence, capsule, journalPath, journalRecord,
    options: { db: readonly, workbenchRoot: root, parserCapsule: capsule },
    close() {
      readonly.close(true); db.close(true);
      const rel = relative(resolve(tmpdir()), resolve(root));
      if (!rel || rel.startsWith(`..${sep}`) || !rel.startsWith("zhiluopan-checkpoint-synthetic-")) throw new Error("Unsafe fixture cleanup");
      rmSync(root, { recursive: true, force: true });
    } };
}
