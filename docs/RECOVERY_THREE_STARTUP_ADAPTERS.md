# Existing lifecycle two-phase startup wiring

Scope: source component; not packaged, installed, or a live Browser readiness proof.

The Windows recovery-dependency installation controller accepts the branded
`recoveryStartupAdapters` object from `createWindowsRecoveryStartupAdapters`.
Its three methods replace the existing candidate, rollback and previous-runtime
startup adapters; other transaction gates and healthy installation remain unchanged.

Each phase binds a distinct prepared identity to the same installation identity.
RuntimeSupervisor starts its existing lifecycle once and returns the spawned owner
before awaiting health. The controller independently checks Windows PID, parent,
creation time, executable/entrypoint hashes and exact argv, then publishes the
same-owner initialization confirmation. Only afterward may passive health pass.

Wrong phase, concurrent call, prior claim or consumed identity cannot spawn.
Child failure cancels pending confirmation; cancellation is checked before
publication. Cleanup must settle before another phase is eligible; unresolved
cleanup disables all three adapters. This is not permission to replay UNKNOWN.

Native tests use actual RuntimeSupervisor spawning, Windows identity queries and
the passive Workbench database entrypoint with synthetic data. Config/health
transport is fixture-specific; no Browser, provider turn or installer is executed.
Existing transaction tests cover the three call sites separately. The supported
restore exports the same factory for its prepared runtime; its older healthy
installation controller is not silently upgraded into a recovery installer.

Remaining release gates include guarded history/byte preservation, actual
handoff revalidation and packaged three-path verification. The protection scope
is clarified in RECOVERY_PROTECTION_SCOPE_CORRECTION.md; it does not require
global prevention of arbitrary same-user directory writes. Source-component PASS
must not be reported as formal recovery or independent business-task success.
