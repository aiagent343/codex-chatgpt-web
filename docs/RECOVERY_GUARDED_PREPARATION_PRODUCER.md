# Guarded preparation producer: component boundary

The existing recovery checkpoint reader now collects Launcher preparation data from
the actual query-only database, complete 30-table state, registry-bound files and
journal, plus actual manifest/config bytes. It no longer needs a caller to fabricate
before/after samples or receipt hashes. The source runtime identity is checked against
the separately selected source plan, not against itself; the target build identity
comes from the selected manifest. Candidate, rollback and previous-runtime identities
remain separate. Caller plan fields are cloned before asynchronous identity reads.

Both storage observations bracket the asynchronous runtime check. Source, target,
PID/creation/generation, bytes, active predicates, clock and 30-second expiry failures
refuse preparation. This is data collection, not authentication or a write fence.
Existing Codex/App Server task authority and normal startup are unchanged.

The independent packet's new synthetic Windows host reuses the previously frozen
LifetimeFileGuards, invokes the actual collector against new synthetic SQLite DDL,
and publishes to the existing fixed Launcher filename with CREATE_NEW, a held native
handle and DELETE_ON_CLOSE. The real loader succeeds while protection is held.
Write-open and record-rename probes are denied. Normal settlement and injected host
exit both invalidate the transient record; subsequent loader reads fail. The archived
record evidence is a separate immutable file and never a reusable startup record.

These are two consumed component runs, not production preparation or a new recovery
engine. Only the collector and related tests are included in these source revisions.
The external synthetic host is NOT installed as a production adapter. The full native
runtime was not started, and packaged Electron was not used. Directory membership/
absent-sidecar protection, actual service PID/generation lifetime, process-job/guard
handoff through spawn and all three physical recovery phases remain unproved.
A file record disappearing after its owner exits does not close a check-to-spawn
race by itself. Production stays refused before any service stop until that boundary
is proved with the existing lifecycle mechanisms.

No full build/package/install/rollback, formal lifecycle, maintenance lock, Chrome,
model warm-up or business input occurred. Three independent tasks and long-term
stability remain unstarted/unproved. Targeted success does not clear the historical
primary full-suite timeout.
