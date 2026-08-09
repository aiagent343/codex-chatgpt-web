# OpenAI Codex Takeover Prompt

Use this prompt when handing the project from ChatGPT Web development work back to an official OpenAI-backed Codex session.

## Control-plane rule

The Codex session that develops this repository must remain on the official OpenAI provider while doing normal development. Do not route the development/control Codex session through the `chatgpt-web/*` provider it is actively modifying. That avoids circular self-hosting and preserves a known-good control plane.

The Web provider may be started only as the system under test for explicit E2E validation.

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

Current source head before the full-chain-runbook documentation update:

```text
a5141bdfc70b1e580d786a17c923ca11f52b196f
feat(codex): install named Responses provider v7
```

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
- Retryable Native relay failures remain idempotent for the same execution key.
- Same logical reconnect must not create another Temporary Chat.
- Native ChatGPT adapter failures are emitted as structured errors such as `502 / upstream_server_error`, not disguised as stream disconnections.
- Windows RuntimeHost CI isolation does not weaken production sandbox repair fail-closed behavior.
- A real Windows Native Responses tool loop completed through a separate Codex CLI, including a
  second Web round after `function_call_output` and an exact final marker.
- Provider journal v7 installs the formal `chatgpt_web_http` named Responses provider and restores
  prior configuration conservatively.
- Provider v7 passed 35 focused integration tests, all 272 root tests with the durable installed
  Bun, Launcher validation/package/smoke, a real named-provider Codex text E2E, and isolated
  disconnect/reconnect.

## Immediate engineering mission

Provider v7 is complete. The next test combines the two previously separate proofs: use the
v7-generated named-provider config and a separate real Codex CLI to complete a Native tool loop
through the current authenticated ChatGPT Web Launcher path.

Use this Desktop trigger:

```text
CODEX-WEBGPT-V7-FULL-CHAIN-E2E @ F:\Tools\repos\codex-chatgpt-web :: READ docs/FULL_CHAIN_E2E_TEST_GUIDE.md AND EXECUTE THE ISOLATED WINDOWS RUNBOOK
```

Read `docs/FULL_CHAIN_E2E_TEST_GUIDE.md` completely before running it. Use a disposable fixture and
isolated `CODEX_HOME`/`CODEX_CHATGPT_WEB_HOME`; do not modify the real user Codex config.

Collect sanitized evidence for:

```text
trace ID
native relay browser-start count
replay count
unique Temporary Chat surfaceId count
responseTextMode path
function_call count
function_call_output count
final/error outcome
```

Explicitly check for:

```text
invalid JSON escape
Reconnecting... 5/5
stream disconnected before completion
Something went wrong
upstream_server_error
```

Passing success path:

```text
v7 named provider loaded without model/provider CLI overrides
 -> ChatGPT asks for tool
 -> Codex receives native function_call
 -> Codex executes it
 -> matching function_call_output returns
 -> ChatGPT continues in a new Native request round
 -> exact final marker
```

A one-tool loop normally has two unique Native request rounds. Each unique execution key must have
exactly one browser start. An exact replay/reconnect of either request must not create another
Temporary Chat.

Passing upstream-error behavior:

```text
one browser start
 -> ChatGPT returns terminal failure
 -> structured upstream_server_error
 -> reconnect/replay does not start a new browser turn
```

If `Something went wrong` remains, investigate it as a separate upstream/browser failure. Do not undo the already-tested IPC/idempotency repairs without contrary evidence.

## Provider v7 status

Provider v7 is implemented and validated. `src/codex-integration.ts` now uses journal version 7.
The design, legacy migration strategy, exact test counts, real named-provider E2E and remaining risks
are recorded in `PROVIDER_V7_IMPLEMENTATION_REPORT.md`.

Do not repeat the v7 implementation task. Preserve its reversibility, unrelated-provider
preservation, config-path identity, fail-closed ownership checks, atomic compensation and formatting
behavior in future changes.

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
