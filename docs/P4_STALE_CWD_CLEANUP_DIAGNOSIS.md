# Stale-CWD cleanup ownership diagnosis

Status: `PARTIAL_SECONDARY_CLEANUP_RACE_FIXED_PRIMARY_TIMEOUT_UNRESOLVED`.

The `9f5ca8b` fresh full suite remains failed: 1692 passed and two failed.
The frozen log reports an `afterEach` timeout in the restart case followed by
`EBUSY` from cleanup in the next SQLite-history case. Three fresh standalone
runs passed; these do not overturn the failed full run.

## Confirmed code defect and bounded causal evidence

The original hook removed handles from its shared array before awaiting stop,
but did not remove roots from their shared array until after that await. Bun
can start the next case after a hook deadline while the old asynchronous hook
is still pending. The next hook can therefore take the prior, still-open
SQLite directory and attempt to remove it.

An external diagnostic copy retaining the original assertions and deadline
inserted a **test-only 6200 ms delay before stop**. It reproduced the same two
failure classes. Trace records show the later hook taking both roots while the
older hook was pending, followed by `EBUSY` on the older root. With only early
root ownership detachment changed, the secondary error disappeared while the
injected timeout still failed. These are deliberate negative controls, not
release tests, and the delay is not claimed to have occurred in production.

`cleanupOwnedFixtures` now detaches both collections synchronously, then awaits
the captured handles before removing only their captured roots. Close and
removal errors still propagate. Fast regressions cover overlapping batches,
failed close, an actual open SQLite fixture, and removal failure. No runtime,
Agent, Provider, approval, or formal-history behavior was changed.

## Unresolved primary failure

The original full-run delay has no captured stage timing or handle owner.
The timed four-file context run passed 41 cases; a timing-observed standalone
passed 13. This does not prove an antivirus, load, GC, SQLite, HTTP, or filesystem
cause. The observer's builtin `rmSync` wrapper did not see Bun named-import
calls; the diagnostic copy separately records those directory operations.

Do not widen timeouts, swallow cleanup errors, repeat full suites until green,
or mark the release ready on these results. Further bounded observation must
identify the actual delayed phase. The original failed release, frozen
history, and consumed execution identities remain immutable. Builds, package,
installation, formal Browser recovery, and independent business workloads are
not authorized by this partial result.
