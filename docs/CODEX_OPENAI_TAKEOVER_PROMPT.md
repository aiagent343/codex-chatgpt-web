# OpenAI Codex Takeover Prompt

Use this prompt when handing the project from ChatGPT Web development work back to an official OpenAI-backed Codex session.

## Control-plane rule

The Codex session that develops this repository must remain on the official OpenAI provider while doing normal development. Do not route the development/control Codex session through the `chatgpt-web/*` provider it is actively modifying. That avoids circular self-hosting and preserves a known-good control plane.

The Web provider may be started only as the system under test for explicit E2E validation.

## Current v8 correction (authoritative over historical v7 text below)

The current integration journal is version 8. v7 remains only as a migration format. v8 does not
replace Codex's global provider identity with `chatgpt_web_http`; that design hid the user's normal
Desktop task view and official connection after restart.

The active route is now:

```toml
model = "<user selection; Setup does not replace it>"
model_provider = "openai"
openai_base_url = "http://127.0.0.1:<configured-port>/v1"
```

The local Bridge's authenticated `/v1/models?client_version=...` response combines official OpenAI
models with `chatgpt-web/light|medium|high`. Official slugs are forwarded to OpenAI; Web slugs use
the signed-in Launcher browser. Codex therefore keeps its built-in OpenAI identity and existing
tasks while both model families are selected in the same native model picker.

Fresh install, active v7, inactive v7 (including a newer unowned field in the inactive provider
table), v2-v6 migration, disconnect, reconnect, uninstall, line endings, cache invalidation and
fail-closed drift are regression-tested. A real Windows v8 run completed:

```text
model_provider=openai + model=chatgpt-web/medium
-> browser function_call(shell_command)
-> Codex local execution and function_call_output
-> browser continuation
-> FULL_CHAIN_E2E_OK:CODEX_WEBGPT_V8_IDENTITY_FIXTURE_20260810
```

An authenticated catalog probe returned 11 models (8 official + 3 Web). The browser loop took about
seven minutes across its model rounds and one client transport retry, so upstream Web latency remains
a stability risk even though the closed loop passed.

## Project

Repository:

```text
aiagent343/codex-chatgpt-web
```

Preferred local path:

```text
F:\Tools\repos\codex-chatgpt-web
```

Development branch:

```text
agent/dev-handoff-visible-text-ipc
```

Primary handoff:

```text
docs/DEVELOPMENT_HANDOFF.md
```

Current full-chain test runbook:

```text
docs/FULL_CHAIN_E2E_TEST_GUIDE.md
```

Current staged stability runbook:

```text
docs/LONG_RUNNING_STABILITY_RUNBOOK.md
```

Emergency recovery snapshot requested by the user:

```text
backup/openai-codex-takeover-20260809-1344
34620b79bf2659577c34d7244d096d3aaaf7a4d2
```

This snapshot predates the completed Native continuation and Provider v7 commits. The current
development branch remains the source for completed work; use the snapshot only as the user's
known-good takeover/recovery baseline and recover forward by evidence.

## First actions

1. Confirm Codex is using the official OpenAI provider, not `chatgpt-web`, `jdcloud_local`, or another custom provider.
2. Open `F:\Tools\repos\codex-chatgpt-web`.
3. Run `git fetch origin`.
4. Switch to `agent/dev-handoff-visible-text-ipc` and fast-forward from origin.
5. Confirm a clean working tree and record `git rev-parse HEAD`.
6. Read `docs/DEVELOPMENT_HANDOFF.md` completely before changing code.
7. Inspect current source/tests rather than trusting older `STATUS.md`, `CURRENT_ISSUES.md`, README text, or historical chat summaries when they disagree.

## Architecture that must not be redesigned from zero

```text
Web ChatGPT = reasoning/model layer
Codex = local agent/harness and tool executor
Bridge/Provider = Responses protocol, browser transport, state, idempotency, logging and recovery
```

The Provider must not silently summarize, delete, reorder, rewrite, or lossy-truncate Codex context. Codex compaction remains the semantic compaction authority.

Do not make Web ChatGPT directly execute local PowerShell/files as the primary architecture. Do not make MCP/Connector mandatory for the native Codex tool loop. The intended native loop is:

```text
Web model decision
 -> Responses function_call
 -> Codex executes locally
 -> function_call_output
 -> Web model continues
 -> final answer or another tool call
```

## Current validated runtime state

Current tested semantic-retry implementation:

```text
014d3cdd3fc6d7880adcb9d6c1b9d8303f74691f
fix(native-relay): canonicalize semantic retry identity
```

Section 43 of the master handoff records this repair, which canonicalizes JSON object member order
for Native execution keys. A following documentation-only commit may be the branch tip; use
`git log -2` and the latest handoff text after takeover.

The long-running lifecycle implementation is commit `65dfbad`, built from branch head
`137ba326da1d6ccffeed2737bb605d394975ed12`. Section 44 records the repair:
Native work participates in health/drain/cancel/shutdown, replay state has a 256-entry hard bound and
10-minute last-replay TTL, and HTTP disconnect still detaches without cancelling shared browser
work.

The Launcher UI after section 45 has a dedicated startup **Model route** surface with two buttons:
restore the pre-install OpenAI route or connect Codex to this program. The buttons call the existing
fail-closed `RuntimeHost.setBridgeEnabled` transaction; they do not directly edit Codex TOML. A
route change requires a complete Codex restart. Implementation commit: `32d7f49`.

Section 46 records the first manual route-page failure and its repair. Launcher startup now treats
the journal-backed `route status` as authoritative: if the integration is absent it clears stale
setup/restart state and does not start the Provider or an impossible catalog monitor. The explicit
Setup action also supplies the existing reversible `--replace-codex-route` authorization so a
preserved inactive provider table can be adopted and later restored without manual TOML editing.
The exact remaining gate is one user-run updated-Launcher install, Codex restart and successful model
catalog verification; do not diagnose an unchanged old Launcher process by waiting longer.
Implementation and evidence commit: `ca6815b325049067abdad17ff5e3cfc530c57799`.

The Native relay/runtime fixes remain based on the fully green three-platform CI line. The current
head additionally contains:

```text
bccc1cd1a881c9d7b23d7159cc5fe489cbf24831
fix(native-relay): continue after function output

3bd638b
Document dual-Codex development and E2E test architecture

a5141bdfc70b1e580d786a17c923ca11f52b196f
feat(codex): install named Responses provider v7
```

Already fixed and regression-tested:

- Windows Launcher helper IPC preserves `responseTextMode="visible-text"` for Native machine JSON.
- Machine JSON bypasses Markdown serialization.
- Semantically identical Native JSON request replay is idempotent for the same execution key,
  including retries whose JSON object members arrive in a different order. Array order and every
  value remain identity-bearing. The red regression formerly opened two browser rounds; the repair
  opens one.
- Native ChatGPT adapter error emission has structured `502 / upstream_server_error` regression
  coverage. The natural run surfaced a generic disconnect at the Codex client, so the live wire
  boundary still needs direct observation.
- Windows RuntimeHost CI isolation does not weaken production sandbox repair fail-closed behavior.
- A real Windows Native Responses tool loop completed through a separate Codex CLI, including a
  second Web round after `function_call_output` and an exact final marker.
- Provider journal v7 installs the formal `chatgpt_web_http` named Responses provider and restores
  prior configuration conservatively.
- Provider v7 passed 35 focused integration tests, all 272 root tests with the durable installed
  Bun, Launcher validation/package/smoke, a real named-provider Codex text E2E, and isolated
  disconnect/reconnect.
- The combined v7-generated configuration/native marker tool loop passed on real Windows and is
  recorded in section 40 of the master handoff.
- Opt-in Native diagnostics now capture only structural/HMAC request evidence, bounded visible-text
  escape evidence and SSE terminal classifications.
- A repaired natural four-tool inspection/read/check/summarize task passed on real Windows; section
  42 records the exact commands, call-id fingerprints and browser lifecycle.
- A real authenticated reordered-request probe passed with one browser start and one cached replay.
  Two full Codex attempts in the same run reproduced Web `Something went wrong`; each initial request
  plus five Codex retries remained on one trace/Temporary Chat and returned structured
  `server_error / upstream_server_error`. Section 43 contains the exact bounded evidence.

## Immediate engineering mission

The historical effort-menu blocker described below was repaired in section 48. The current next
gate is the packaged 2.0.2 installation: migrate the real inactive v7 journal to v8, confirm the
Launcher remains in the tray, restart Codex once, verify the original task list remains visible and
verify the native picker contains both official and Web models. Then run the deterministic v8 marker
and one natural read-only task. Do not switch the development/control task away from official OpenAI.

Read section 44 before doing more Native relay work. The local lifecycle/resource repair and its
5,000-round stress regression are complete. The immediate real-world blocker is the authenticated
Launcher precheck: Temporary Chat was reached, but the current ChatGPT page did not expose/open the
semantic effort menu (`open=false; itemCount=0`). Diagnose that owned UI contract once, with bounded
sanitized evidence. Do not bypass Launcher ownership or retry until accidental success.

After the effort-control precheck is green, execute Stage A and then the later staged gates in:

```text
docs/LONG_RUNNING_STABILITY_RUNBOOK.md
```

Do not call the product indefinitely stable from unit tests alone. Current Native settled-decision
replay is process-local, so exactly-once behavior across a Provider crash/restart remains an explicit
gap. Planned restarts must drain first.

Provider v7, the deterministic marker and an allowed-command natural multi-step task are complete.
Read sections 41-43 together: section 41 is the historical red natural evidence, section 42 is the
prompt/parser repair and passing follow-up, and section 43 is the semantic JSON retry-identity repair
plus its authenticated Windows replay evidence.

The red natural run proved all of the following simultaneously:

```text
simple Get-ChildItem/Get-Content tools can execute
call_id continuity is preserved across successful continuations
package/hash check commands can be declined by unattended Windows policy
Invalid escape character _ can still occur in a natural machine decision
Something went wrong can surface to Codex as stream disconnected
real Codex reconnects can produce new Native traces/Temporary Chats
```

Do not repeat the completed diagnosis. Raw Web visible text still contains narrow `\_` Markdown
escapes, but the conservative parser recovered all repaired-run decisions. Real Codex retries can
reorder JSON object members even when the canonical value is unchanged; the execution key now
canonicalizes that order and real replay uses one browser start. The Provider emits a correct
structured `response.failed`; Codex 0.146.1 wraps generic retryable failures as
`stream disconnected before completion`.

At 2026-08-09 23:45 +08:00, two full Codex-generated relay prompts (about 46.4k characters) hit the
Web UI `Something went wrong`, while a 4.9k-character direct Native prompt completed and replayed.
Treat this as a separate Web/browser upstream investigation. Do not truncate or discard Codex
instructions/tools based on a size hypothesis without a controlled one-variable matrix and new
regression coverage.

Future work should not weaken sandbox policy, add broad JSON repair, mislabel upstream errors or
roll back visible-text/idempotency work. A package script under `approval=never` may still be declined;
use a legitimate interactive approval path when that execution is part of the test contract.

The repeatable deterministic and natural gates remain in:

```text
docs/FULL_CHAIN_E2E_TEST_GUIDE.md
```

## Provider v8 status

Provider v8 is the current implementation. `PROVIDER_V7_IMPLEMENTATION_REPORT.md` and
`PROVIDER_V7_IMPLEMENTATION_TASK.md` are historical inputs, not the active route contract. Preserve
their reversibility, unrelated-provider preservation, config-path identity, fail-closed ownership
checks, atomic compensation and formatting behavior while using the v8 OpenAI-identity route.

## Development discipline

- Do not use `git reset --hard` or `git clean -fdx` as normal development operations.
- Do not change the real user's Codex config in automated tests.
- Do not commit cookies, auth tokens, browser profiles, API keys, raw Authorization headers, private Codex databases, or unsanitized diagnostics.
- Make the smallest justified change.
- Add/update regression tests for every behavioral fix.
- Run the real repository validation commands; trust exit codes, not decorative PASS text.
- Keep official OpenAI Codex as the development/control session; treat Web ChatGPT provider as the system under test.
- Update `docs/DEVELOPMENT_HANDOFF.md` before ending every development session.
- Commit/push meaningful changes and record the exact SHA and test result in the handoff.

## Recovery

If takeover development becomes confused or corrupts the branch, do not reconstruct the state from memory. Start a recovery branch from:

```text
origin/backup/openai-codex-takeover-20260809-1344
```

This recovery snapshot predates the completed Native continuation and Provider v7 commits. After
opening it, read the latest `origin/agent/dev-handoff-visible-text-ipc` handoff and recover forward
by evidence; do not silently treat the older snapshot as the current product head.
