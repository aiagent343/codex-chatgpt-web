# Owned recovery exit settlement

The release-host rehearsal reproduced a blocking transition: the candidate's
real bundled CLI exited, but its supervisor record remained `stopping` with
null child PIDs. The next recovery supervisor treated that record as potentially
live and returned `external` before spawning. Separate per-phase tests had not
covered the same-core sequential transition.

The existing RuntimeSupervisor now retains its captured ChildProcess and adds
the recovery operation identity to its own state. After bounded owned-child
termination, it waits for the original startup promise to settle before
persisting `stopped`. It preserves the record instead of deleting it.
Foreign owners, another phase, live or replacement children, an unsettled
startup, and persistence failures still fail closed. No task execution,
Browser recovery, or automatic replay policy is added.

Regression evidence uses the existing concrete startup adapters, actual bundled
CLI, real Windows owner sampling and real HTTP readiness. The release host binds
the sealed package version and executable paths through the existing supervisor
constructor; it does not impersonate Electron's `app.isPackaged` and does not
override config, health, spawn, or cleanup methods.

This source-level fix requires fresh candidate and supported-restore packaging
before formal installation. Passive startup/exit evidence is not proof of
Browser readiness, complete install recovery, or independent business tasks.
