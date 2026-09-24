# Actual Launcher checkpoint data wiring

This change connects the existing `main.start` path, existing RuntimeSupervisor and
passive CLI. It adds no Agent, task planner, execution engine or hot handoff framework.

The release preparation data has separate installation and phase-derived startup
identities, target source/build/bundle and manifest/config bytes, canonical checkpoint
state/runtime receipt, and the ordered-JSON startup database fingerprint. The latter
is re-derived from the collector binding, never substituted with a canonical hash.
The Launcher resolves a fixed preparation filename under its own userData directory;
caller-supplied hash/path flags cannot replace it. Missing, malformed, mismatched,
expired, linked or subsequently changed data is rejected. The existing wx startup
claim remains single-use, including failed attempts. Revalidation occurs immediately
before the existing supervisor spawns the child, after asynchronous UI initialization.

This file/manifest/data validation is NOT authentication of a caller or a production
permit. A user-writable record or synthetic receipt is not continuous historical-file,
PID, generation or DB protection. The Windows controller's pre-stop/prepared three-phase
proofs and other release gates remain mandatory. No production preparation producer
is claimed by this source change. No normal task is admitted by passive startup.

Tests run the actual main.start body with explicit Electron/host fixture boundaries
and exercise the existing native supervisor separately or with a real synthetic child.
They do not prove packaged Electron startup, installed recovery, live Browser readiness,
automatic service recovery or independent business-task success. Frozen old executables
are unchanged and are never assumed to understand the new preparation data.

Source bases: candidate ba0eb93ba9332d7e8a3f52af493b9fd3b20b37f9;
supported restore 145726d968f1d319aa1f70908b59f9d5844db29e, whose parent is
ae5585a3008c5b1e4a2977c3d5c7605b8dd8c513. Explicit supported-source revisions
preserve original donor pins rather than rewriting historical provenance.
