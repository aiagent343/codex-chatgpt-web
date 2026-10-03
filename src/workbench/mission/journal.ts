import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, truncateSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import type { WorkbenchDatabase } from "../database";
import { MissionRuntimeError } from "./types";

interface OutboxRow {
  sequence: number;
  payload: string;
  payload_hash: string;
  previous_record_hash: string | null;
  flushed_at: string | null;
}

interface JournalRecord {
  schemaVersion: number;
  sequence: number;
  previousRecordHash: string | null;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export interface JournalFlushResult {
  validRecords: number;
  truncatedBytes: number;
  appendedRecords: number;
  pendingRecords: number;
}

/** SQLite outbox is authoritative; JSONL is a repaired, fsynced audit projection. */
export class MissionJournalFlusher {
  constructor(readonly database: WorkbenchDatabase, readonly path: string) {}

  flush(): JournalFlushResult {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const reconciled = this.reconcileJournal();
    const pending = this.database.sqlite.query(
      "SELECT sequence,payload,payload_hash,previous_record_hash,flushed_at FROM mission_journal_outbox WHERE flushed_at IS NULL ORDER BY sequence",
    ).all() as OutboxRow[];
    let appendedRecords = 0;
    if (pending.length) {
      for (const row of pending) {
        const fd = openSync(this.path, "a", 0o600);
        try {
          writeSync(fd, Buffer.from(`${row.payload}\n`, "utf8"));
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        this.database.sqlite.query("UPDATE mission_journal_outbox SET flushed_at=? WHERE sequence=? AND flushed_at IS NULL")
          .run(new Date().toISOString(), row.sequence);
        appendedRecords += 1;
      }
    }
    // Own this statement rather than relying on the query cache/GC at shutdown.
    const pendingCount = this.database.sqlite.prepare("SELECT COUNT(*) AS count FROM mission_journal_outbox WHERE flushed_at IS NULL");
    let readFailed = false;
    let readError: unknown;
    try {
      const remaining = (pendingCount.get() as { count: number }).count;
      return { ...reconciled, appendedRecords, pendingRecords: remaining };
    } catch (error) {
      readFailed = true;
      readError = error;
      throw error;
    } finally {
      try {
        pendingCount.finalize();
      } catch (finalizeError) {
        if (readFailed) {
          throw new AggregateError([readError, finalizeError], "Mission journal pending count read and statement finalization failed", { cause: readError });
        }
        throw finalizeError;
      }
    }
  }

  private reconcileJournal(): Pick<JournalFlushResult, "validRecords" | "truncatedBytes"> {
    if (!existsSync(this.path)) {
      this.database.sqlite.query("UPDATE mission_journal_outbox SET flushed_at=NULL").run();
      return { validRecords: 0, truncatedBytes: 0 };
    }
    const bytes = readFileSync(this.path);
    let offset = 0;
    let validEnd = 0;
    let validRecords = 0;
    let previousHash: string | null = null;
    while (offset < bytes.length) {
      const newline = bytes.indexOf(0x0a, offset);
      if (newline < 0) break;
      const raw = bytes.subarray(offset, newline).toString("utf8").replace(/\r$/, "");
      if (!raw) throw new MissionRuntimeError("Mission journal contains an unexpected complete empty record", "journal_hash_mismatch");
      const row = this.database.sqlite.query(
        "SELECT sequence,payload,payload_hash,previous_record_hash,flushed_at FROM mission_journal_outbox WHERE sequence=?",
      ).get(validRecords + 1) as OutboxRow | null;
      if (!row || raw !== row.payload || sha256(raw) !== row.payload_hash || row.previous_record_hash !== previousHash) {
        throw new MissionRuntimeError("Mission journal complete record disagrees with SQLite authority", "journal_hash_mismatch");
      }
      let parsed: JournalRecord;
      try { parsed = JSON.parse(raw) as JournalRecord; } catch {
        throw new MissionRuntimeError("Mission journal contains invalid complete JSON", "journal_hash_mismatch");
      }
      if (parsed.schemaVersion !== 1 || parsed.sequence !== row.sequence || parsed.previousRecordHash !== previousHash) {
        throw new MissionRuntimeError("Mission journal hash-chain record is invalid", "journal_hash_mismatch");
      }
      previousHash = row.payload_hash;
      validRecords += 1;
      validEnd = newline + 1;
      offset = newline + 1;
    }
    const truncatedBytes = bytes.length - validEnd;
    if (truncatedBytes > 0) truncateSync(this.path, validEnd);
    this.database.sqlite.transaction(() => {
      this.database.sqlite.query("UPDATE mission_journal_outbox SET flushed_at=COALESCE(flushed_at,?) WHERE sequence<=?")
        .run(new Date().toISOString(), validRecords);
      this.database.sqlite.query("UPDATE mission_journal_outbox SET flushed_at=NULL WHERE sequence>?").run(validRecords);
    })();
    const firstPending = this.database.sqlite.query(
      "SELECT sequence,previous_record_hash FROM mission_journal_outbox WHERE sequence>? ORDER BY sequence LIMIT 1",
    ).get(validRecords) as { sequence: number; previous_record_hash: string | null } | null;
    if (firstPending && firstPending.previous_record_hash !== previousHash) {
      throw new MissionRuntimeError("Mission journal outbox hash chain disagrees with SQLite authority", "journal_hash_mismatch");
    }
    return { validRecords, truncatedBytes };
  }
}
