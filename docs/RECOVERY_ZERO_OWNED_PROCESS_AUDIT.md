# Recovery quiescence: zero owned processes is valid evidence

The Browser-recovery dependency path admits a proved absent dedicated Browser.
After the exact launcher/runtime process tree exits, the Windows collector can
therefore legitimately return a complete global snapshot with
`ownedProcessCount = 0`. The former validator required a positive owned count;
it rejected this successful quiescence before the controller could check module
release and bounded rename round-trips. This was reproduced read-only with the
frozen c84e8e7 package on Windows, before stopping the formal service.

The correction accepts a nonnegative owned count, still bounded by the complete
global process count. It does not accept an empty global snapshot, failed query,
incomplete module inspection, unknown audit scope, invalid identity or malformed
module list. No process is stopped or authorized by normalization. The existing
controller still requires a known runtime before stop, exact PID/creation-time
exit, independent Browser ownership/absence, zero mapped modules, exact rename,
checkpoint continuity and the one-shot installer lifecycle proof.

Earlier controller fixtures supplied already-normalized process snapshots and
did not pass their Browser-absent after-stop result through the production audit
validator. The regression now connects those layers, adds negative evidence
cases, and queries a fresh absent Windows namespace with the actual OS collector.
This is a lifecycle correction, not a change to Codex Agent or Browser Provider
semantics. Source tests do not constitute formal installation or Browser recovery.

The additional real-child probe under a Chinese directory exposed a second
collector boundary error: PowerShell used the system output code page while the
Node reader always decoded UTF-8. This corrupted executable/command/module paths
and prevented exact ownership matching. All three process collectors now set
console output to UTF-8 before querying the OS, matching the existing owner and
boot collectors. No lossy path matching or relaxed identity rule is introduced.
The failed isolated child was identified by independent UTF-8 PID/creation-time,
parent and exact path samples and settled without touching the formal process.

Release evidence: `p4-formal-recovery-c84e8e7-339ecd0-20260916-r1` in the
supervisor workspace. The previous immutable package remains historical evidence;
it must not be installed after this source correction without a new release gate.
