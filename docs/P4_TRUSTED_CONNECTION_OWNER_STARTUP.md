# Checkpoint-bound startup connection ownership

Status: candidate component implementation; **not release, production restore, or automatic recovery acceptance**.

## Supported seam

`serve --recovery-dependency --recovery-database-checkpoint <sha256>` forwards one explicit database-only checkpoint to the existing Workbench constructor. The option is invalid in normal mode; no environment variable silently enables it. Existing recovery mode without this option remains read-only. Existing normal startup continues to initialize/reconcile normally.

The new path opens an existing prepared WAL database, takes `BEGIN IMMEDIATE` on its private connection before schema/data inspection, and compares the complete logical checkpoint (schema plus all user tables). The same connection runs the existing initialization method through a startup-only facade. Exact DDL and six metadata writes are permitted; historical table row changes are denied by temporary SQLite triggers. Direct/prepared transaction escapes and unlisted mutations are refused. Nested callbacks cannot release the outer ownership transaction. No prototype patch or native handle is exposed to initialization callers.

The final logical state must equal the initial checkpoint. Runtime components then receive a separate read-only connection, while the private writer remains held throughout the passive lifetime. Closing rolls the owner back, not commits it. If reader close fails, ownership remains held until the same close succeeds. There is no promote-to-active or production handoff method. HTTP task admission and recovery timers remain disabled by the existing passive path.

## Verified scope

- Related tests: 106 passed / 0 failed, including normal-mode regressions, actual CLI main argument forwarding, real passive Workbench HTTP admission, prepared/direct SQL refusal, stale checkpoints, interrupted artifacts, unknown approval history, close failure, and two newly spawned process exits.
- Root and Launcher typechecks passed.
- Three separate current-DDL synthetic fixtures exercised the new implementation without prototype interception. Independent Node SQLite verification compared all 30 tables, schema, journal, UNKNOWN response state, and post-exit writer availability. A competing Node writer was rejected while the owner was held.
- Independent implementation-path verifier: 156 checks. Deterministic evidence oracle: 113 checks, twice identical. This is not a second-model business verifier or proof of a successful user task.
- Initial failed test/evidence-reader and verifier-field attempts are preserved under the external packet directory. They were corrected without loosening strict close, authentication, exact bytes, or historical-state assertions.

## Remaining boundaries

The checkpoint is database-only. SQLite writer ownership excludes other SQLite writers, **not arbitrary raw file writes**. Existing filesystem, PID/creation-time, Windows Job, generation and admission protections remain required; none is removed or replaced by this component. A caller-supplied hash alone is not a complete trusted production checkpoint.

The installed `ae5585a` binary has no such supported option/seam. It is not modified and must not be treated as understanding the new flag. Candidate source component success does not prove packaged candidate, rollback, previous runtime, or three-phase restore compatibility. Their bound bootstrap/lifecycle integration and continuous file protection remain pending, followed by fresh release/installation, Browser recovery, Provider byte fidelity and a real UI task journey. Restoring files and staying offline awaiting a user is not an accepted recovery outcome.

Formal services, files, business ledger and Browser were not changed by this packet. Three independent business tasks have not started; long-running stability is not proved.

Evidence: `F:/onedrive/文档/ChatGPT/网页codex项目/p4-trusted-connection-owner-startup-20260914-r1`.
