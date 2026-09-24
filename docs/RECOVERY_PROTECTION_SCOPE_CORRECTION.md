# Recovery guarantee and handoff boundary

This correction removes an assistant-added release requirement, not a user data
protection requirement. The architecture requires durable history, ownership,
safe recovery and no duplicate side effects. It does not require this application
to prevent every other same-user process from creating any directory entry.

The earlier directory/oplock/notification experiments remain valid negative
evidence for that stronger property. They are not a reason to wait for permission
to continue ordinary recovery engineering. No historical evidence is rewritten,
no user consent to a different security policy is invented, and no ACL, UAC,
sandbox or Codex security configuration is changed.

## Retained requirements

- Prepared recovery retains the same private SQLite writer exclusion. Startup SQL
  cannot alter historical rows; the passive service cannot dispatch work.
- Preserve registered Artifact/attachment/source bytes and the recovery journal.
  Keep existing file/process ownership guards where required. Hashes are not locks.
- Check the full Artifact/attachment membership (including empty directories),
  source bytes and journal at actual preparation/initialization/handoff boundaries.
  Detected drift refuses the transition and settles only the owned startup.
- Candidate, rollback and previous-runtime have distinct consumed identities.
  Cleanup must be proved before another phase; UNKNOWN is never blindly replayed.

SQLite may write its own WAL/SHM and the process may append its diagnostic log.
That does not permit a history mutation, task dispatch or journal rewrite.
Boundary checks do not promise global write prevention or detection of every
external create-delete ABA sequence between checks.

## Implemented boundary correction

The concrete Windows startup adapter now revalidates the prepared files and the
full checkpoint before claiming/spawning, and again synchronously after awaited
passive readiness, before returning its handoff result. Previously, storage
changed during that awaited health interval could still receive a ready result.
The final check uses the existing read-only collector while the child retains its
SQLite owner. It grants neither business admission nor production permission.

The regression first failed on the previous implementation: a real hidden child,
Windows PID/creation-time confirmation and synthetic Workbench reached passive
HTTP; storage then changed and the adapter incorrectly resolved ready.
Candidate/rollback/previous-runtime tests cover pre-spawn drift, late storage
drift and late preparation-file drift, plus existing early exit and duplicate
claims. The unchanged-data path must remain usable.

Expanded native regression also exposed synchronous Windows taskkill timeouts
while settling a rejected passive startup. That recovery-only abort now uses the
existing asynchronous bounded-command runner and awaits the captured child's
exit. It issues one stop command; timeout, ambiguous exit or changed ownership
does not clear the owner or permit a second phase. Normal startup/stop behavior
is unchanged. Tests explicitly inject unproved cleanup and require all three
adapters to refuse further starts.

## Still required

Source tests are not a release. Verify the packaged three-path lifecycle,
preparation producer/guard lifetime, safe failure recovery, actual Browser
ownership/readiness and eventual safe task admission through the existing
controllers. Never install on a source-only PASS or call a passive service a
working model. No additional semantic Agent or business-specific execution path
is introduced.
