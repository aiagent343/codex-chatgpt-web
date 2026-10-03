# P4 journal pending-count statement lifetime

Status: scoped remediation verified; fresh release and formal installation pending.
Date: 2026-09-14 (Asia/Shanghai).
Parent: `4c18cd3e2a880ce977abc6fa1eee2f26cb8ececd`.

## Proven defect and bounded change

The preceding native inventory captured one unfinalized statement after a natural
strict SQLite close failure under pinned Bun 1.3.14. Its SQL was exactly
`SELECT COUNT(*) AS count FROM mission_journal_outbox WHERE flushed_at IS NULL`.
It belonged to the same connection and was not busy or in a transaction.
The source is the final count in `MissionJournalFlusher.flush()`.

Only that count now uses a privately owned `prepare()` statement and an explicit
`finally` finalization. Count results and the SQLite-authoritative journal/hash
chain are unchanged. Prepare, read, and finalization failures remain observable;
simultaneous read/finalization failures preserve both original thrown values in
an `AggregateError`, including a non-Error/undefined read failure.

No shared cached statement is finalized. No other query, weak close, retry, GC,
timeout, runtime version, agent behavior, or formal state is changed. Existing
file-descriptor `closeSync(fd)` remains unchanged.

## Evidence

Evidence directory:
`F:/onedrive/文档/ChatGPT/网页codex项目/p4-journal-count-lifecycle-remediation-20260914-r1`.

- New lifecycle regression: 11/11, including zero/nonzero count, distinct private
  statements, all exception paths, unrelated live statement, real journal bytes,
  repeated flush, database reopen, and partial-tail recovery.
- Same tests against pinned old journal source: 2 pass / 9 expected failures.
- Related tests: 164/164, 1,068 expectations, 16 files. This count includes the
  new test file; its standalone run is not added twice.
- One predeclared natural-context process completed all 64 cycles, exit 0,
  without a failed close or loading the diagnostic DLL. The 120-second bound
  was unchanged. Process time was 50,623.3938 ms; maximum close was 3,653.6958 ms.
- Root and launcher typechecks passed. Two deterministic oracle reports match.
- Independent Node verification parses/transpiles the actual product source and
  exercises eight independent controls; 164 evidence checks passed. It compares
  close/GC calls against the pinned baseline rather than confusing the unchanged
  journal file close with database close.

The initial test fixture used an unsupported checkpoint event and was rejected
before the intended assertion; only that fixture input was corrected to
`PLAN_CREATED`. The initial source, failure, and corrected run are preserved.
Evidence-runner path-classification and overly broad AST-check failures are also
preserved, along with corrected runner versions; no product gate was weakened.

## Remaining gates

This proves the scoped lifetime repair, not the original full-suite timeout's
causal identity or long-term stability. Historical failures and their database
and WAL bytes are immutable. The formal Browser remains not ready and none of
the three independent user workloads has been accepted by this packet.

Next is a new full release gate from the committed source: full serial and
launcher suites, both typechecks, deterministic build pair, archive-only package
comparison/smoke, new rollback, and real candidate/rollback/previous-runtime
normal-launcher recovery-dependency startup validation. Only subsequent packets
may install, recover the dedicated Browser, prove Provider raw-text fidelity, and
start the three fixed inputs through the ordinary UI. No business solution or
supervisor execution path may be supplied to the tested product.
