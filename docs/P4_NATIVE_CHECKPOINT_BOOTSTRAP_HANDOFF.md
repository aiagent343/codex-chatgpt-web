# Checkpoint-bound native startup: candidate evidence, not production recovery

## Observed defect and minimum change

At parent `dd8c500`, the real candidate CLI accepted the explicit database
checkpoint and stayed passive. Its two loopback listeners worked, its database
owner blocked an independent SQLite writer, and authenticated task submissions
returned 503. Its ordinary shutdown exited zero and released ownership.

The existing `RuntimeSupervisor.waitForProxy()` nevertheless required
`accepting_turns=true`. This contradicts passive recovery's explicit
`accepting_turns=false`; the real child timed out in that supervisor check.
Earlier startup component tests replaced this readiness boundary and did not
cover the contradiction. This is a lifecycle integration defect, not a model
or prompt failure.

The supervisor now uses a separate **startup** predicate for passive mode:
exact service/version/mode/PID, explicit recovery-dependency, admission and
Provider/model-turn readiness false, and all active-turn counters zero. Normal
startup still requires admission true. Passive resume is rejected before HTTP;
the existing one-start claim and no-retry behavior remain. An optional immutable
database checkpoint is forwarded only in explicit passive mode.

## Hash semantics and scope

The existing read-only checkpoint collector can collect, inside one SQLite
transaction, both its canonical full logical state and the startup database
fingerprint `workbench-startup-database-json-v1`. The latter preserves SQLite
schema ordering and row/column JSON ordering used by the trusted startup owner.
These are intentionally different hashes. Their binding checks the existing
preparation identity, validity window, unchanged full state and matching database
fingerprints. It does not turn a hash into installation or task authority.

The native synthetic exercise uses current DDL and synthetic rows/configuration,
the real candidate `src/cli.ts`, pinned Bun and an exact isolated copy of fixed
Codex 0.146.1. Codex is resolved but not sent a task. Browser is absent; Provider
model/turn/resume endpoints and Workbench writes remain denied. The existing
supervisor class drives the actual CLI child with an explicit source invocation;
this is **not** an Electron/packaged Launcher exercise or a formal startup.

## Old rollback / previous-runtime decision

Frozen `ae5585a` does not implement the new flags or the trusted initialization
seam. Its unchanged ordinary startup was previously proved incompatible with
the required global write guard. Re-running it with unknown flags, passing a
caller hash, or patching prototypes is not a supported recovery route.

The bounded route still needing implementation and proof is a separately
identified recovery image, derived from the pinned old source with only reviewed
passive startup/history-protection changes. It must retain explicit old parent,
new source/build identity, exact diff and independent fresh release gates.
It must never be labeled the unchanged old binary. No such recovery image is
built or installed by this packet. The old external prepared adapter and its
production callbacks remain refused and frozen.

## Remaining gates

- Full Launcher entry and actual candidate/rollback/previous-runtime preparation
  and handoff, not only candidate CLI plus supervisor.
- Continuous filesystem/DB/PID/generation protection; SQLite locking alone does
  not prohibit raw filesystem writes, replace global guards, or permit promotion.
- Real autonomous service recovery and safe task continuation. Passive running
  is not the user-requested continuously working service.
- Fresh build/package/install, live dedicated Browser recovery, authoritative
  Provider byte fidelity, then a minimal ordinary-UI task and the three fixed
  independent user tasks.

Formal source, processes, history and files stay unchanged; no formal lifecycle,
Chrome, warmup, installer, rollback creation or business input is authorized here.
