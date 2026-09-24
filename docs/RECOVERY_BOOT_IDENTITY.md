# Recovery boot identity across Windows clock correction

Scope: source-only lifecycle correction, not Browser recovery or a production
startup permit. The single Codex Harness and task/Operation semantics are unchanged.

## Evidence and cause

On this host the immutable Kernel-General startup event remained record 763140,
StartTime `2026-09-14T17:11:46.5000000Z`. Real clock-change records 764334 and
764337 explain CIM LastBootUpTime becoming `2026-09-14T17:11:44.2301480Z`.
All formal PID/creation-time pairs and HTTP uptime remained continuous. The old
`digest({bootAtMs: CIM.LastBootUpTime})` therefore rejected the same actual boot.

Microsoft documents Kernel-General event 12 as operating-system startup and
event 1 as a system-time change. The observed CIM shift is tested from frozen
structured events and fresh read-only OS samples, not by changing system time.

## Bounded replacement

`windows-recovery-boot-identity.cjs` reads the latest System/Kernel-General event
12, all following event 1 records (at most 256), current CIM and the same latest
boot event again. A new versioned hash binds provider GUID, channel, event ID,
record ID and original StartTime. Admission producers must use the actual
`readWindowsBootEvidence` result. New owner and previous-owner exit checks use
the same collector and validator. A legacy CIM-only hash is never upgraded in
place and cannot authorize a new phase.

The sum of recorded clock deltas must explain CIM exactly at CIM_DATETIME's
microsecond precision; event XML retains 100 ns precision. There is no allowed
drift tolerance, event-text heuristic or wall-clock override. Missing, truncated,
malformed or inconsistent evidence refuses before startup; a changed boot record
or source timestamp cannot match the old receipt. Real PID reuse/live owners still
refuse. This does not claim arbitrary Windows clock behavior or altered System
logs can always be recovered automatically.

Preparation/confirmation age limits and single-use identities remain unchanged.
A clock change during an in-progress sample may safely reject that sample; no
old identity may be replayed. Pre-stop evidence must be obtained while the old
service is still available so unsupported evidence does not require stopping it.

## Guards and release boundary

This change does not manufacture continuous protection from hashes. The child
retains its existing SQLite writer exclusion, and existing external file guards
must remain held through collection/publication/awaited handoff. Source tests and
passive readiness return `productionPermission=false`; neither is permission to
start Browser or accept a task. Full packaged three-phase lifecycle and actual
guard ownership/failed-guard transition remain required before formal installation.

Sources: https://learn.microsoft.com/en-us/troubleshoot/windows-server/performance/troubleshoot-unexpected-reboots-system-event-logs
and https://learn.microsoft.com/en-us/windows/win32/cimwin32prov/win32-operatingsystem
