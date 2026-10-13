import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { closeSqliteWithBusyRetry } from "./sqlite-close";
const { readRecoveryStorageCheckpoint } = require("../../launcher/electron/recovery-checkpoint-reader.cjs");

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").toUpperCase();
const fail = (message: string): never => { throw new Error("Checkpoint initialization: " + message); };

function rows(db: Database, sql: string): any[] {
  const statement = db.prepare(sql);
  try { return statement.all(); } finally { statement.finalize(); }
}

// Database-only checkpoint. File, process and HTTP admission guards are separate;
// this value must never be advertised as a DB/filesystem atomic checkpoint.
export function startupDatabaseCheckpoint(db: Database): string {
  const schema = rows(db, "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name");
  const tables = schema.filter(row => row.type === "table").map(row => {
    if (!/^[a-z_]+$/.test(row.name)) fail("unsupported table identifier");
    const values = rows(db, "SELECT * FROM " + row.name + " ORDER BY rowid");
    return { table: row.name, count: values.length, sha256: digest(values) };
  });
  return digest({ schema, tables });
}

export interface StartupSqlPolicy {
  readonly ddl: readonly string[];
  readonly writes: readonly { sql: string; bindings: readonly (string | number | null)[] }[];
  // These statements may affect zero rows only. TEMP triggers refuse actual writes.
  readonly zeroRowWrites: readonly string[];
}

export interface CheckpointInitialization {
  readonly connection: Database;
  /** No startup SQL is accepted before this one-shot transition. */
  beginInitialization(): void;
  finish(): Database;
  close(): void;
}

export function openCheckpointInitialization(
  path: string, expectedSha256: string, policy: StartupSqlPolicy, expectedStorageSha256?: string,
  deferred = false,
): CheckpointInitialization {
  if (!/^[A-Fa-f0-9]{64}$/.test(expectedSha256)) fail("SHA-256 required");
  if (expectedStorageSha256 !== undefined && !/^[A-Fa-f0-9]{64}$/.test(expectedStorageSha256)) fail("storage SHA-256 required");
  if (!isAbsolute(path) || path === ":memory:") fail("existing absolute database path required");
  const before = lstatSync(path);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1
    || realpathSync(path).toLowerCase() !== resolve(path).toLowerCase()) fail("regular owned database required");
  const owner = new Database(path, { readwrite: true, create: false, strict: true });
  const statements = new Set<ReturnType<Database["prepare"]>>();
  const ddl = new Set(policy.ddl);
  const writes = new Map(policy.writes.map(entry => [entry.sql, [...entry.bindings]]));
  const zeroRowWrites = new Set(policy.zeroRowWrites);
  let state: "prepared" | "initializing" | "held" | "closing" | "closed" = deferred ? "prepared" : "initializing";
  let reader: Database | undefined;
  const initializing = () => {
    if (state !== "initializing" || !owner.inTransaction) fail("initializer is not active");
  };
  function verifyStorage(db: Database): void {
    if (expectedStorageSha256 !== undefined && readRecoveryStorageCheckpoint({ db, workbenchRoot: dirname(path) })
      .storageCheckpointSha256 !== expectedStorageSha256.toUpperCase()) fail("storage scope changed");
  }
  function finalizeStatements(): void {
    for (const statement of statements) statement.finalize();
    statements.clear();
  }
  function close(): void {
    if (state === "closed") return;
    state = "closing";
    // A failed reader close must not release the owner exclusion or mark the
    // guard closed. The same owned close can be retried; no new startup is issued.
    if (reader) { closeSqliteWithBusyRetry(reader); reader = undefined; }
    finalizeStatements();
    if (owner.inTransaction) owner.exec("ROLLBACK");
    owner.close(true);
    state = "closed";
  }
  try {
    // No implicit migration from DELETE to WAL, nor schema access before ownership.
    if (rows(owner, "PRAGMA journal_mode")[0]?.journal_mode !== "wal") fail("prepared WAL database required");
    owner.exec("PRAGMA foreign_keys=ON");
    owner.exec("PRAGMA busy_timeout=0");
    owner.exec("PRAGMA synchronous=FULL");
    owner.exec("BEGIN IMMEDIATE");
    if (startupDatabaseCheckpoint(owner) !== expectedSha256.toUpperCase()) fail("stale checkpoint");
    if (rows(owner, "PRAGMA integrity_check")[0]?.integrity_check !== "ok"
      || rows(owner, "PRAGMA foreign_key_check").length !== 0) fail("database integrity");
    if (expectedStorageSha256 !== undefined) {
      // Owner exclusion is already held. This reader observes its committed
      // checkpoint before any startup SQL; a failed file scan performs no migration.
      reader = new Database(path, { readonly: true, strict: true });
      reader.exec("PRAGMA query_only=ON; BEGIN");
      if (startupDatabaseCheckpoint(reader) !== expectedSha256.toUpperCase()) fail("storage reader checkpoint mismatch");
      verifyStorage(reader);
      closeSqliteWithBusyRetry(reader); reader = undefined;
    }
    // The protected owner is never exposed. Exact SQL policy blocks DDL/transaction
    // escapes; SQLite triggers independently stop row writes to historical tables.
    const names = rows(owner, "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    for (const { name } of names) {
      if (!/^[a-z_]+$/.test(name)) fail("unsupported history table");
      if (name === "workbench_meta") continue;
      for (const verb of ["INSERT", "UPDATE", "DELETE"]) {
        owner.exec("CREATE TEMP TRIGGER checkpoint_" + name + "_" + verb + " BEFORE " + verb
          + " ON main." + name + " BEGIN SELECT RAISE(ABORT, 'checkpoint historical write refused'); END");
      }
    }
    const prepare = (sql: string) => {
      initializing();
      const write = writes.get(sql);
      const zero = zeroRowWrites.has(sql);
      const readable = !sql.includes(";") && (/^\s*SELECT\b/i.test(sql)
        || /^\s*PRAGMA (?:table_info\([a-z_]+\)|integrity_check|foreign_key_check)\s*$/i.test(sql));
      if (!write && !zero && !readable) fail("SQL is outside startup policy");
      const native = owner.prepare(sql);
      statements.add(native);
      let finalized = false;
      const invoke = (method: "all" | "get" | "run", bindings: unknown[]) => {
        initializing();
        if (finalized) fail("statement finalized");
        if (write && (method !== "run" || JSON.stringify(bindings) !== JSON.stringify(write))) {
          fail("metadata bindings mismatch");
        }
        if (zero && method !== "run") fail("zero-row write requires run");
        const result = (native[method] as (...args: any[]) => any)(...bindings);
        if (zero && result.changes !== 0) fail("historical rows changed");
        return result;
      };
      // No native statement, Database handle, extension loader or prototype escapes.
      return Object.freeze(Object.assign(Object.create(null), {
        all: (...bindings: unknown[]) => invoke("all", bindings),
        get: (...bindings: unknown[]) => invoke("get", bindings),
        run: (...bindings: unknown[]) => invoke("run", bindings),
        finalize: () => { if (!finalized) {
          finalized = true;
          if (statements.delete(native)) native.finalize();
        } },
      }));
    };
    const facade = Object.create(null);
    Object.defineProperties(facade, {
      query: { value: prepare }, prepare: { value: prepare },
      exec: { value: (sql: string) => { initializing(); if (!ddl.has(sql)) fail("exec outside startup policy"); owner.exec(sql); } },
      transaction: { value: (callback: (...args: any[]) => unknown) => {
        initializing();
        const wrapped = owner.transaction((...args: any[]) => {
          initializing();
          const result = callback(...args);
          if (result && typeof (result as any).then === "function") fail("async initialization forbidden");
          initializing();
          return result;
        });
        const run = (...args: any[]) => { initializing(); return wrapped(...args); };
        return Object.freeze(Object.assign(run, { deferred: run, immediate: run, exclusive: run }));
      } },
      inTransaction: { get: () => state !== "closed" && owner.inTransaction },
    });
    Object.freeze(facade);
    return Object.freeze({
      connection: facade as Database,
      beginInitialization(): void {
        if (state !== "prepared" || !owner.inTransaction) fail("preparation already consumed");
        // Async verification may take time. Recheck under the SAME private owner
        // before exposing even the restricted initializer; no ownership handoff.
        try {
          if (startupDatabaseCheckpoint(owner) !== expectedSha256.toUpperCase()) fail("prepared checkpoint mismatch");
          reader = new Database(path, { readonly: true, strict: true });
          reader.exec("PRAGMA query_only=ON; BEGIN");
          verifyStorage(reader);
          closeSqliteWithBusyRetry(reader); reader = undefined;
          state = "initializing";
        } catch (error) { state = "closing"; throw error; }
      },
      finish(): Database {
        initializing();
        try {
        finalizeStatements();
        if (startupDatabaseCheckpoint(owner) !== expectedSha256.toUpperCase()) fail("final checkpoint mismatch");
        // Keep the owner write transaction, not just a hash receipt, for the whole
        // passive lifetime. Read-only runtime components cannot access its handle.
        reader = new Database(path, { readonly: true, strict: true });
        reader.exec("PRAGMA query_only=ON; BEGIN");
        if (startupDatabaseCheckpoint(reader) !== expectedSha256.toUpperCase()) fail("reader checkpoint mismatch");
        // Detect changes during initialization before exposing the passive reader.
        // This is not a lifetime directory/sidecar fence or production permit.
        verifyStorage(reader);
        state = "held";
        return reader;
        } catch (error) {
          // A failed finish cannot allocate another reader or retry startup. Keep
          // the owned exclusion until close settles this same initialization.
          state = "closing";
          throw error;
        }
      },
      close,
    });
  } catch (error) {
    close();
    throw error;
  }
}
