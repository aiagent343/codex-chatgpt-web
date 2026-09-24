import { Database } from "bun:sqlite";

const database = new Database(process.argv[2]!, { readonly: true });
const scalar = (sql: string) => (database.query(sql).get() as { value: string | number }).value;
console.log(`SQLITE_INTEGRITY=${scalar("SELECT 'ok' AS value FROM pragma_integrity_check WHERE integrity_check='ok'")}`);
console.log(`OUTBOX_PENDING=${scalar("SELECT COUNT(*) AS value FROM mission_journal_outbox WHERE flushed_at IS NULL")}`);
console.log(`ACTIVE_MISSIONS=${scalar("SELECT COUNT(*) AS value FROM missions WHERE status IN ('RUNNING','RECOVERING','VERIFYING')")}`);
console.log(`ORPHAN_ATTEMPTS=${scalar(`SELECT COUNT(*) AS value FROM mission_attempts a JOIN missions m ON m.id=a.mission_id
  WHERE a.status IN ('CREATED','STARTED','ACTIVE') AND m.status NOT IN ('RUNNING','RECOVERING','VERIFYING')`)}`);
console.log(JSON.stringify(database.query(`SELECT m.id,m.status,COUNT(DISTINCT o.id) AS operations,
  COUNT(DISTINCT v.id) AS verifications FROM missions m LEFT JOIN mission_operations o ON o.mission_id=m.id
  LEFT JOIN mission_verification_results v ON v.mission_id=m.id GROUP BY m.id ORDER BY m.created_at DESC LIMIT 2`).all()));
