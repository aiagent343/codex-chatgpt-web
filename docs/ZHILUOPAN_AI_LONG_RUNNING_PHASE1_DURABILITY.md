# 智罗盘AI Long-Running Mission Runtime Phase 1 durability decision

Phase 1 makes SQLite the only authoritative Mission state. The JSONL recovery journal is an
append-only audit and disaster-evidence projection fed by a transactional SQLite outbox. A committed
checkpoint is valid even when its JSONL record has not yet been flushed.

## SQLite policy

File-backed Workbench databases use WAL with `synchronous=FULL`. Existing Workbench tables and API
behavior are unchanged; schema version 3 only adds Mission tables. The stronger setting adds fsync
latency to writes, which is acceptable for the current single-active-turn Workbench and is required
because `TOOL_DISPATCHED` is a side-effect safety boundary.

- Process crash: committed SQLite transactions survive; uncommitted mutations roll back. Pending
  outbox rows are flushed on restart.
- OS crash: WAL recovery preserves transactions acknowledged after the FULL synchronization point,
  subject to the filesystem and storage device honoring flush requests.
- Power loss: SQLite FULL provides its strongest normal durability guarantee, but no software can
  guarantee persistence through storage hardware that lies about cache flushes or suffers physical
  failure. The JSONL journal is secondary evidence, not a second source of truth.

The flusher writes records in outbox sequence order, fsyncs each appended record before marking it
flushed, truncates a partial or divergent trailing record to the last complete SQLite-matching hash
chain entry, and then replays remaining outbox rows.

## Phase boundary

Startup recovery only classifies interrupted Attempts and produces a RecoveryPlan. It never calls
ChatGPT, dispatches a tool, or repeats a side effect. A non-idempotent dispatched operation without
a durable completion becomes `UNKNOWN` and the Mission becomes `WAITING_USER`.
