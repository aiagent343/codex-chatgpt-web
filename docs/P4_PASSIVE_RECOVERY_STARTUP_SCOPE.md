# P4 candidate passive recovery dependency startup

This change is a candidate-source component, not release, installation, Browser
recovery, or production history-handoff approval. The legacy ae5585a binary does
not implement this mode; its rollback and previous-runtime gates remain refused.

## Confirmed cause and write-set boundaries

Before this fix, `serve --recovery-dependency` delayed route reconciliation and
proxy discovery, but did not forward the mode into Provider or Workbench startup.
The same ordinary startup still ran the following paths:

| Path / trigger | Writes or execution possible in ordinary startup | Passive candidate |
| --- | --- | --- |
| WorkbenchDatabase constructor | WAL settings, SCHEMA/upgrades, workbench_meta markers, optimize | Existing compatible DB only; no migrations or initialization |
| recoverInterruptedConversations | running/stopping conversations become error; ERROR messages appended | Not invoked |
| recoverInterruptedArtifacts | generating/verifying artifacts become failed | Not invoked |
| ArtifactService constructor/reconcileStorage | ready validation can fail ledger rows; unregistered files/request files removed | No mkdir/reconciliation; result explicitly deferred |
| AttachmentService constructor | attachment directory creation | Deferred |
| ApprovalLifecycle constructor | DECIDED/PENDING responses become UNKNOWN; approval_events appended | Deferred |
| DurableWorkTurn.recoverOnStartup | dispatch transitions; authority/barrier reconstruction for eligible missions | Deferred, including old ACK/UNKNOWN history |
| MissionRecovery.scan | journal reconciliation, pause commits, lease takeover, attempts/operations/steps/missions changes, recovery_events/checkpoints/outbox | Deferred |
| journal flush (start, 1 second, shutdown) | file append/truncate, outbox flushed_at repair | All three deferred |
| lease/recovery (20 seconds) | heartbeat/mission_thread_leases; safe recovery may call manager resume | Timer not created |
| approval expiry (1 second) | decision/event/response lifecycle; possible App Server response dispatch | Timer not created |
| HTTP API | even Artifact GET can validate and revoke ready | Only health/static/bootstrap/maintenance-read allowed; mutations and other GETs return 503 |
| Provider | model catalog and Responses may cause upstream/Browser activity | No broker, catalog, turn, resume, or Browser cancellation; authenticated drain/shutdown retained |

MissionRepository recovery writes include mission_controls, mission_thread_leases,
mission_attempts, missions, mission_steps, mission_operations, mission_recovery_events,
mission_checkpoints and mission_journal_outbox. Durable recovery writes dispatch_attempts
and may materialize turn_barrier_snapshots through existing barrier logic. This is
the traced ordinary startup entrypoint map, **not** exhaustive proof that every
legacy state can safely take that path.

## Candidate boundary

The exact explicit flag is passed to both real server constructors. In passive
mode Workbench opens an existing database using SQLite readonly/query_only and
holds a read transaction until shutdown. Schema-version markers and integrity
must already be compatible. Missing/incompatible DBs are refused without creation,
migration or historical failure settlement. Normal startup remains unchanged.

This deliberately avoids the old failed method of starting an ordinary writable
runtime under OS-level DB write denial. It changes the candidate behavior so that
no historical initialization/recovery is attempted. It adds no semantic Agent,
business planner, or task-specific completion route.

Workbench reports degraded/passive/acceptingTurns=false. Provider is draining and
reports accepting_turns/provider_ready/model_turns_ready=false. No ambient flag
or `/admin/resume` can upgrade the passive lifetime to active execution. A later
normal generation requires independently verified restore/activation gates.

## Proof limits and next gate

Related tests use freshly synthesized histories, including CANCELLED/COMPLETED,
UNKNOWN side effects, interrupted conversation/Artifact, pending approval delivery
and an incomplete journal. They compare all schema objects and user-table rows,
DB bytes and protected artifact/journal bytes. Read-snapshot consistency under an
external WAL writer is verified; **a stable old snapshot is not proof that the
current database or production handoff is unchanged**.

The continuing native prepared host must still bind plan/config/program/identity,
the actual candidate read snapshot and external DB/sidecar changes throughout the
startup. Guarded native CLI startup, crash/EOF/expiry and packaged candidate proof
remain separate outstanding gates. Do not convert source/component PASS into a
production prepared/handoff receipt, or let the old rollback binary inherit the
new flag. No formal DB, artifact, Browser profile or failed task is copied/replayed.
