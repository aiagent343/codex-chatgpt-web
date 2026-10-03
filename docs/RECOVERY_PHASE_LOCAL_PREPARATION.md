# Phase-local recovery preparation

The pre-stop admission and the executable preparation have different lifetimes.
`loadLauncherCheckpointAdmission` reads an initially fresh, immutable
`recovery-dependency-admitted-<phase operation>.json`. It does not allow a spawn.
Pass that opaque admission to `createWindowsRecoveryStartupAdapters` and give
the Supervisor its fixed verifier/database/storage/owner binding.

On selection of a phase, the concrete adapter consumes a preparation claim,
checks the prior PID is absent on the same Windows boot, and collects the real
database/storage checkpoint again. Both OS samples and all physical
admission/manifest/config pins must match. State, runtime lineage, target and
database/storage hashes remain bound to the pre-stop plan. A new canonical
`prepared` file is published with exclusive creation; no prior file is renewed,
overwritten or replayed. Spawn, OS owner confirmation and awaited readiness use
this same new preparation. Its original 30-second freshness limit still applies.

The existing caller must retain its validated storage/connection guards across
collection, publication and handoff. Boundary rereads are not continuous file
protection. This change neither establishes a guard nor authorizes stopping a
process, installation, Browser access, model execution or task replay. OS absence
checks are read-only, and even PID reuse is conservatively rejected. Failed
collection consumes the phase; concurrency and cleanup retain existing limits.

The legacy prepared-only path remains fail-closed, including expiration. Old
packages cannot be called repaired. Isolated source integration is not a fresh
package, complete installation or proof of Browser/business readiness.
