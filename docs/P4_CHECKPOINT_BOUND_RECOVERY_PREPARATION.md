# Checkpoint-bound recovery preparation (2026-09-14)

Scope: `P4-CHECKPOINT-BOUND-AUTONOMOUS-RECOVERY-PREPARATION-34BA94E`.
This is a dependency-install admission contract and read-only collector, not another
Agent or task recovery engine. Codex Harness/App Server execution authority is unchanged.

## Implemented boundary

Recovery-dependency INSTALL requires a read-only checkpoint adapter. Before claiming
the unique operation, acquiring maintenance lock and stopping owned processes, the
controller verifies the same logical state and exact PID/creation/boot/generation.
Candidate, rollback and previous-runtime startup plans must bind that checkpoint,
their existing exact build identity, startup mode and unique startup operation.
Their existing independent startup-handoff checks remain mandatory.

The immutable binding covers all 30 tables (including maintenance, not an exemption),
complete schema, final metadata versions, all current recovery/admission predicates,
normalized ISO leases, historical UNKNOWN approval count, managed/source/attachment
byte indices, pinned parser evidence and the complete journal/outbox chain. Fresh paired
reads must match. The 30-second pre-stop bound cannot be extended by refreshing a sample.

State is checked again after process quiescence and before the single installer dispatch,
before each candidate/restore startup and on each handoff. Drift is not waived by a
`historyUnchanged: true` receipt. Unknown installer execution is never redispatched.
If state changes after stopping, unsafe restoration remains rejected; this failure
containment is **not** the user-requested autonomous recovery delivery.

The collector opens no database itself, requires a query-only connection, explicitly
finalizes every SELECT/PRAGMA statement and performs no recovery constructor, SQL write,
file repair or process start. Exact bytes, final newline/BOM/Unicode and path ownership
are retained; symlinks/junctions/hardlinks, partial journals and duplicate parser pins
are rejected. Caller-supplied parser capsules must originate from independent validated
evidence tied to the unchanged Artifact registry; pinning bytes is not re-running or
independently establishing a parser's semantics.

## Evidence and limitations

Fresh synthetic collector tests and controller tests cover corruption, freshness,
ownership, ISO leases, journal chains, metadata final values, missing bindings, exact
process identities, duplicate claims/UNKNOWN and candidate/restore failures.
The initial collector left temporary cached SQLite statements alive; strict-close
diagnosis refused before garbage collection. Explicit prepare/finalize fixed the
resource lifetime; the new tests now use strict close, with no suppressed cleanup error.

A read-only observation of the current formal checkpoint verified all 30 tables,
32 ready managed files, 38 attachments, 15 exact-source lineages / 14 unique source
paths and 16,029 journal records. Existing parser evidence was pinned, not rerun.
No current production admission receipt was issued from this observation.

Paired reads are **not a continuous write fence or atomic database/filesystem snapshot**.
Changes after the last read and during native startup still need the existing applicable
isolation/ownership controls and a real, independently verified three-phase adapter.
This change does not remove the older startup SQL-protection conflict, authorize old
launchers via unrecognized flags, or prove candidate/rollback/previous-runtime physical
recovery. A generic adapter echoing fields is not physical proof.

Production install remains blocked pending that proof and fresh release gates. No full
build/package/install, formal stop/start, maintenance lock, Chrome, model warm-up, native
old runtime or business input was performed in this package. Browser/provider byte
fidelity and the minimal real journey remain separate requirements before the three
fixed independent user goals. This is not a stability or delivery PASS.
