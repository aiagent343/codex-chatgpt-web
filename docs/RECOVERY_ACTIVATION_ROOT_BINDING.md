# Recovery admission across installed-root activation

The managed runtime uses the same version directory across builds. Before stopping
the current service it still contains the previous build. Pre-stop admission must
not require candidate bytes to have been installed already.

The release adapter can collect its admission against a verified immutable payload
root, then call `loadLauncherCheckpointAdmission` with that `runtimeRoot` and an
explicit `activationRuntimeRoot`. The latter is an existing, non-linked, disjoint
directory whose exact path is captured before stopping. Confirmation and the
RuntimeSupervisor use the final activation root, never the payload root.

Admission still authorizes no spawn. After exact materialization and activation,
phase-local preparation requires the target manifest to equal the admitted
manifest byte-for-byte, real old-owner absence and boot identity, fresh unchanged
database/storage state, and a new exclusively published preparation. That new
preparation pins actual installed file identity through spawn and handoff. The
original payload, admission and config pins remain enforced throughout. Same-byte
replacement of an already prepared manifest or config is still rejected.

The same mechanism applies to candidate, rollback and pre-installer restoration.
All existing installation identity, quiescence, exact-file, launch-pins, deadlines,
OS owner and no-replay gates remain required. It adds no Browser, business-task,
Agent or production-permission capability.

Source-level tests do not grant release permission: changed launcher bytes require
new builds, packaging, fresh recovery validation and independent formal install.
