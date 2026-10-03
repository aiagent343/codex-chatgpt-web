# 智罗盘AI Long-running Mission Runtime Phase 6

## Scope

Phase 6 adds a compact Mission Control surface and durable safe pause/resume without replacing the Phase 1–5 state machines.

## State model before Phase 6

- Mission: `QUEUED`, `PLANNING`, `RUNNING`, `RECOVERING`, `VERIFYING`, `WAITING_USER`, `COMPLETED`, `FAILED_TERMINAL`, `CANCELLED`.
- Step: `PENDING`, `READY`, `RUNNING`, `RECOVERING`, `VERIFYING`, `COMPLETED`, `WAITING_USER`, `FAILED`, `CANCELLED`.
- Attempt: `CREATED`, `STARTED`, `ACTIVE`, `SUCCEEDED`, `FAILED_RECOVERABLE`, `FAILED_TERMINAL`, `INTERRUPTED`, `ABANDONED`.
- Recovery state is durable in recovery events, checkpoints, lease ownership, and fencing tokens.
- Verification state is durable in the Acceptance Contract, verification results, gap-repair attempts, and candidate-final checkpoints.

## Phase 6 mapping

The user-visible states are derived from durable Mission state; the frontend does not own a second state machine:

- `RUNNING`: Mission is planning/running and the current attempt is ordinary Codex work.
- `RECOVERING`: Mission durable status is recovering.
- `VERIFYING`: Mission durable status is verifying.
- `REPAIRING`: current durable Attempt component is `verify-gap-repair`.
- `PAUSED`: the one-to-one `mission_controls` row is durably paused.
- `WAITING_USER`: Mission durable status is waiting for user.
- `COMPLETED`: Mission durable status is completed after verifier PASS.
- `FAILED`: terminal failure or cancellation.
- `IDLE`: no active Mission state for the conversation.

## Safe pause and resume

- Pause is not cancellation. Mission, Step, Attempt, Operation, Acceptance Contract, candidate final, verification results, recovery records, and Codex thread identity remain durable.
- `pauseRequested` is recorded first. A Mission pauses only after there is a resumable Codex thread and no operation is `DISPATCHING` or `DISPATCHED`.
- A paused Mission releases its lease and is excluded from startup recovery and active-Mission binding.
- Resume reacquires the lease and increments fencing before continuing from the durable checkpoint.
- VERIFYING resumes verification. REPAIRING reconstructs only the remaining gap-repair prompt from the durable verifier result and canonical targets.
- Completed operations remain completed and cannot be replayed.
- An `UNKNOWN` non-idempotent operation moves to `WAITING_USER`; it is never auto-replayed.

## UI

The current conversation displays Mission state, current action, durable elapsed time, last semantic progress, recovery count, verification round, pause/resume controls, acceptance progress, a compact state timeline, and optional runtime identifiers. Conversation-list markers are scoped by conversation ID.

Updates reuse Workbench SSE. Mission snapshots are sent on state messages and the existing 15-second heartbeat; no high-frequency SQLite polling was added.

## Automated acceptance

- Phase 6 targeted tests cover state mapping, durable pause, restart while paused, fenced resume, VERIFYING/REPAIRING phases, completed-operation preservation, unknown side-effect blocking, conversation isolation, durable timing, acceptance progress, and pure UI reads.
- Phase 1–5 regression remains enabled.
- `PAUSE_IS_CANCEL=false`
- `DUPLICATE_SIDE_EFFECT_TOOL=0` by durable operation identity and replay tests.
- `UNKNOWN_NON_IDEMPOTENT_AUTO_REPLAY=false`.

## Acceptance status

`IMPLEMENTATION_STATUS=COMPLETE`

`AUTOMATED_TESTS=PASS`

`USER_VISIBLE_ACCEPTANCE=pending_user_confirmation`

No Phase 6 stable freeze is permitted until the installed visible build is confirmed by the user.

## Final visible acceptance pause-checkpoint regression (2026-08-13)

The installed-build acceptance Mission exposed a real ordering race while `Start-Sleep -Seconds 120` was active. The durable pause request was recorded at `2026-08-13T13:59:38.854Z`; the sleep operation became terminal at `2026-08-13T14:01:23.600Z`, but PAUSED was not committed until `2026-08-13T14:02:32.415Z`. A second read was emitted at `2026-08-13T14:02:32.692Z` before user Resume.

Root cause had two layers:

- native tool output persistence started Browser continuation before consuming a safe `pauseRequested` checkpoint;
- a later generated tool decision could lose active Mission binding after PAUSED and fall through to non-durable relay dispatch without a final pause gate.

The fix makes terminal tool-output persistence commit PAUSED before Browser continuation, prepares operations without dispatching them, and makes the final durable dispatch authorization check `paused`/`pauseRequested`. Startup and component recovery also commit a pending safe pause before recovery scheduling. The gate applies equally to read-only, idempotent, verifiable-side-effect, and non-idempotent operations.

Regression coverage includes the real terminal-output sequence, no continuation before PAUSED, final dispatch rejection for every safety class, restart between terminal persistence and pause commit, recovery/pause priority, same-Mission/same-thread resume, and native relay behavior. The native Windows tool prompt also explicitly requires PowerShell 5.1-compatible commands and forbids `[Convert]::ToHexString`.

`PHASE6_FINAL_ACCEPTANCE=false`

`USER_VISIBLE_ACCEPTANCE=pending_user_confirmation`

The bugfix is ready for a new installed-build user retest; it is not a Phase 6 stable freeze and does not start Phase 7.

## Final visible acceptance operation-resolution regression (2026-08-14)

The next installed-build user retest passed the pause checkpoint itself: the write, first read, and sleep were not replayed, and the second read ran only after Resume. Completion nevertheless failed because two client-side `tool_search` capability lookups had been admitted to `mission_operations` as `NON_IDEMPOTENT_SIDE_EFFECT` and remained `DISPATCHED`.

`tool_search` is an internal Codex protocol operation that loads deferred tool definitions. Its result arrives as `tool_search_output`, not as the `function_call_output` consumed by durable business operations. It therefore must not participate in `OPERATION_RESOLUTION` or block Mission completion.

The fix excludes all new `tool_search` requests at the durable admission boundary. For rows admitted by older installed builds, verifier, paused-Mission resume, and startup recovery reconcile non-terminal `tool_search` rows to a documented safe `CANCELLED` terminal state. Each verification round then reads current authoritative SQLite state. Genuine unknown non-idempotent business operations continue to require `WAITING_USER`, and the verifier no-progress circuit breaker remains unchanged.

`PHASE6_FINAL_ACCEPTANCE=false`

`USER_VISIBLE_ACCEPTANCE=pending_user_confirmation`

## Completion Verifier authoritative-bytes regression (2026-08-14)

The final verifier audit found two independent false-positive paths and fixed both before stable freeze:

- the earlier repair path could preserve the wrong prose label instead of the user-request literal, so repair and final verification now carry integrity-checked authoritative bytes (`expectedBytesBase64`, SHA-256, byte length, encoding, and `USER_REQUEST_LITERAL` source);
- the final human prompt used modifier-first wording (`唯一正确的 byte-exact ASCII 内容：`). The initial line parser recognized content-first wording only, so that historical contract contained `FILE_EXISTS` and `READBACK_CONFIRMED` but omitted `FILE_EXACT`. The parser now recognizes both content-first and modifier-first labels and persists `PHASE6_HUMAN_FINAL_PASS` as the authoritative 23-byte literal.

Completion re-runs the deterministic verifier against current filesystem bytes immediately before the irreversible `COMPLETED` transition. A model final, exit code zero, or a `PASS` token in tool output cannot substitute for `FILE_EXACT`. Wrong or missing authoritative bytes fail closed, and a repair write must use the exact authoritative Base64 payload.

Regression coverage includes the original and final-human prompt wording, hash/length tampering, Desktop Known Folder readback binding, wrong repair bytes, post-check overwrite, and false `VERIFIER=PASS` claims.

## Final user-visible acceptance (2026-08-14)

The user personally confirmed the installed Phase 6 pause/reopen/resume workflow:

- Mission `fcbc4fd6-88d7-4e22-807d-dae2e5ce6511`, conversation `371b3b7b-bebd-4b8c-9b69-ac24b97e15ec`, Codex thread `019ffe13-88f5-73a2-b114-b5c0e891b8b5`;
- pause requested at `2026-08-14T02:26:45.020Z`, safe PAUSED checkpoint committed at `2026-08-14T02:26:50.845Z`, manual resume at `2026-08-14T02:27:22.050Z`;
- the same Mission and Codex thread resumed; no second business read occurred before Resume;
- one business write, zero repair writes, zero duplicate side-effect dispatch, and no overlapping Mission owner;
- final Desktop file is exactly 23 ASCII bytes, `PHASE6_HUMAN_FINAL_PASS`, hex `50-48-41-53-45-36-5F-48-55-4D-41-4E-5F-46-49-4E-41-4C-5F-50-41-53-53`; no CWD duplicate exists;
- SQLite integrity is `ok`, journal outbox pending is zero, stale leases and orphan attempts are zero, and Provider/Workbench active counters returned to zero;
- final regression is `741 pass / 1 skip / 0 fail`; typecheck, build, package, and packaged smoke pass.

`RESTART_WHILE_PAUSED=PASS`

`MANUAL_RESUME=PASS`

`PHASE6_FINAL_ACCEPTANCE=true`

`USER_VISIBLE_ACCEPTANCE=PASS`
