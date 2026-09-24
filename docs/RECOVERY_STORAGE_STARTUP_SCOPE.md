# Recovery storage scope: bounded startup recheck

The prepared startup now carries separate database and storage digests through the
existing Launcher main, RuntimeSupervisor, serve CLI and Workbench constructor.
The storage digest covers managed Artifact and attachment directory membership
(including empty directories), exact-source bytes, and the full journal bytes.
The existing database checkpoint still binds all rows, including the source lineage.
Neither digest is authorization or a DB/filesystem atomic checkpoint.

The private SQLite owner acquires BEGIN IMMEDIATE first. A committed read snapshot
checks the database and storage before any startup SQL, and a second check precedes
exposing the passive read connection. Drift rejects startup without committing any
history. Failed finish cannot be repeated: only the same owned close can settle it.
The existing private writer remains held during the passive runtime lifetime.
Normal task startup and Codex/App Server execution semantics are unchanged.

The reproduced new-file-between-preparation-and-startup case is now rejected.
Deletion, rename, bytes, empty directories, journal, hardlinks and junctions are
covered by targeted tests. Actual constructor and initializer probes use fresh
synthetic databases; an independent Node verifier checks every table and file scope.

Important negative result: a new directory member AFTER the final startup check
can still be written. This change does not supply a continuous directory fence,
protection for absent SQLite sidecars, a producer-to-writer physical handoff,
or production permission. No ACL, security setting, new Agent, Browser execution
path or native framework is introduced.

Production Browser recovery, all three physical recovery phases and packaged
Electron remain unproved. No full build/package/install or formal service restart
was performed for this change. The three independent user tasks remain unstarted.
