# Recovery controller phase identities

The running baseline and a separately built supported restore are distinct
artifacts. Neither successful startup nor an identical bundle permits replacing
one source/build identity with another.

For an INSTALL with purpose BROWSER_RECOVERY_DEPENDENCY, the existing
WindowsInstallTransaction accepts an optional recoveryPhaseIdentities object
with exactly two entries: rollback and previous-runtime. Each entry is an exact
sourceCommit/buildId/bundleId triple. No candidate override, incomplete mapping,
extra field, non-string value, or other transaction purpose is accepted.

previousIdentity still binds the live baseline at preparation and every
pre-stop checkpoint. expectedIdentity still binds the candidate. Explicit
restore identities bind each restore plan, the actual child handoff checkpoint,
and installed/managed postflight. All three startup plans must be byte-verified
before operation claim, maintenance lock, or process drain. Absent the optional
mapping, both restore phases still require previousIdentity; missing proof is
not permission to guess a supported version.

The mapping is copied and frozen before any asynchronous adapter call. A
caller mutation cannot change the admitted version. Existing checkpoint age,
state/hash, exact process ownership, single installer dispatch, UNKNOWN handling,
Browser isolation, and rollback settlement gates are unchanged.

## Evidence boundary

Unit tests cover distinct candidate/rollback/previous-runtime identities,
malformed mappings, wrong phase proofs, baseline substitution, asynchronous
caller mutation, and wrong installed identity after handoff.

The isolated controller integration fixture uses the actual source controller,
concrete startup adapters, supervisors, and real byte-verified runtime children.
Its external installer and registry adapters are explicitly simulated. It does
not execute NSIS, prove Electron main integration, install this source, restore
the live Browser, or establish business-task capability.

The supported-restore source's legacy install controller remains unchanged:
it is not the host of this new transaction. Only its existing, separately
verified recovery child startup implementation is used as a restore target.
