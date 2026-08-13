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
