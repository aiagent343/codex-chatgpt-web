# BASELINE DRIFT REPORT

## Scope and authority

- Audit date: 2026-08-31 (Asia/Shanghai)
- Repository: `aiagent343/codex-chatgpt-web`
- Required visibility: `PRIVATE` (verified with `gh repo view`)
- Target branch: `feature/web-workbench-system-chrome`
- Requested audit commit: `3051fbe20ecba2ca8a259c37d770aaf3c2fe5146`
- Construction worktree: `F:\Tools\repos\codex-chatgpt-web-tp00-3051fbe`
- Construction branch: `work/zhiluopan-tp00-3051fbe`
- Construction base: exactly the requested audit commit; the worktree was clean before TP-00 edits

The requested audit commit is the only authority for deciding whether code existed at the requested baseline. The primary working tree, package artifacts, installed files, maintenance events, and design documents are separate evidence layers. None is used to infer that another layer contains the same code.

## Six-layer source identity

| Identity | Observed value | Result |
| --- | --- | --- |
| `requestedAuditCommit` | `3051fbe20ecba2ca8a259c37d770aaf3c2fe5146` | Audit authority |
| `workingHead` | `41dda90dc9792f6e6e854a94b0ffe0abc82ffc56` | DRIFT: one descendant commit; primary tree also had 18 tracked changes and one untracked report |
| `packagedSourceCommit` | `41dda90dc9792f6e6e854a94b0ffe0abc82ffc56` | Separate package identity; fail closed because clean source provenance is not proved |
| `installedSourceCommit` | `505364a17286f189c3f45db5a5faf3f64f651485` | Separate installed identity; not the requested commit |
| `buildId` | package `71ec580344572f43260f2f005d55137264b78ab5f24b720841e6d136eac5b365`; installed `df980ed5867464ca9c713fa1f02297f4cf6df2d5d947a7406dcdebf3fbe68818` | DRIFT: values differ and remain separately bound |
| protocol/schema fingerprint | v1 canonical `C0247D23BAF8CF9ABCD7C1150638537C68B7D2C75DDD80158E514D9B4FF26460`; v2 canonical `0DBB75599E372F1D46ACB5FB31703909ACD5794DE39F6C027A70DEA3DC38D366` | Canonical fingerprints reproducible with the bound binary/options |

Additional byte identities are recorded in `docs/SOURCE_BASELINE.json`, including package/installed manifests, installer/launcher files, the exact Codex executable, and the two checked-in aggregate schema artifacts.

## Codex binary and schema provenance

- Codex version: `0.146.1`
- Codex executable SHA-256: `AE9D865F3D346A1A2A60C4E84775622D74E3E7EF53E0DEDE9C68B81EAB306CCA`
- Generation command: `codex app-server generate-json-schema --out <isolated-output>`
- Experimental schemas: disabled
- Canonicalization: recursive object-key sorting, array order preserved, compact JSON encoded as UTF-8

The v2 aggregate generator emitted different raw byte hashes in consecutive runs with the same executable and arguments, while all regenerated documents produced the same canonical fingerprint. TP-00 therefore binds both (a) the exact checked-in raw bytes and (b) the deterministic canonical semantic fingerprint. Raw-byte equality alone is not used as a regeneration oracle.

## Requested-commit capability audit

The following results come from `git grep`/`git show` against the requested audit commit, not from the working tree or installed version.

| Planned capability | Evidence at requested commit | Baseline status |
| --- | --- | --- |
| Machine-readable source baseline/provenance contract | No `docs/SOURCE_BASELINE.json`; no baseline report | **PENDING** at requested commit; implemented only in the current TP-00 candidate |
| `MissionAcceptanceContract` | `src/workbench/mission/acceptance.ts` defines the contract, deterministic requirements, and independent verifier framing | PRESENT but TP-01 remains **PENDING** until its dedicated acceptance packet proves explicit contracts dominate heuristics end to end |
| Thread-scoped `lease_epoch` / `fence_token` | No matching implementation symbols | **PENDING** |
| Minimal `CanonicalEvent` | No matching implementation symbol | **PENDING** |
| Thin `CodexRuntimePort` | No matching implementation symbol | **PENDING** |
| Durable `DispatchAttempt` state machine | No matching implementation symbol | **PENDING** |
| Two sequenced WORK Turns and the three required counters | No required acceptance counter symbols | **PENDING** |
| `TurnBarrierSnapshot` / Stable Completion Barrier | No matching implementation symbol | **PENDING** |
| Ambiguous-dispatch `Reconciler` | No matching implementation symbol | **PENDING** |
| Fake-driver deterministic two-turn suite | Required two-turn acceptance symbols absent | **PENDING** |
| Crash-point matrix for the six specified dispatch boundaries | Required dispatch/barrier primitives absent | **PENDING** |
| Installed Browser ChatGPT two-turn fixture | Cannot be inferred from installed history and installation is not authorized in this phase | **PENDING** |

## Baseline decision

The requested commit is a valid, immutable construction root, but it is not provenance-equivalent to the primary working tree, the current package, or the formal installation. All capabilities absent from that commit remain PENDING regardless of later documents or artifacts.

TP-00 may proceed only in the isolated construction worktree. The primary dirty tree remains untouched. Package or installed acceptance must fail closed until a clean build produces new byte identities and the authorized gates for packaging/installation are separately satisfied.
