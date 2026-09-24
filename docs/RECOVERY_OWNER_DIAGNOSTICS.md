# Bounded recovery-owner failure evidence

The prior packaged first candidate failure retained only
`OWNER_CONFIRMATION_FAILED_CLOSED`. Later successful runs cannot recover its
missing OS sample or identify its cause. That historical run remains unclassified
and consumed; this change does not retrospectively mark it fixed.

The existing owner controller now records a versioned finite stage/reason, number
of completed OS samples, monotonic elapsed time and bounded command metrics. The
PowerShell collector emits fixed failure-stage labels only. Collection, preparation
recheck and confirmation publication retain the innermost classified stage.
Command lines, environment, paths, raw output, exception messages and credentials
are never copied into this diagnostic. Private error metadata and explicit field
projection prevent arbitrary error objects from supplying a trusted diagnosis.

This is evidence, not permission: unchanged 30-second owner/request boundaries,
6-second OS-command bound, exact PID/parent/creation/argv/boot/byte checks, two
matching samples, one-shot claims and fail-closed cleanup remain in force.
No automatic replay, new Agent, Browser startup or installation action is added.

Use the recorded stage to select the next isolated engineering diagnosis. A
timeout is not proof of antivirus interference, and a publication rejection is
not proof that the process was absent. Missing/unknown evidence must stay unknown.
Source regressions alone do not prove packaged/controller/Electron recovery or
independent completion of a user's business task.

## Regression timing boundary

The native late-fault test previously started its 10-second *failure cleanup*
stopwatch before normal initialization and two independently bounded OS queries
(up to six seconds each). On this host an otherwise successful initialization
itself took 12 seconds; the late-fault assertions therefore included time before
the fault existed. The test now records the exact injected fault time and retains
the same ten-second rejection/cleanup limit from that point. Early exits retain
the pre-start ten-second limit; the existing total 45-second bound also remains.
No production timeout is enlarged. Both original failing and newly measured
results must remain in release evidence; this correction does not explain the
old unclassified packaged owner refusal.
