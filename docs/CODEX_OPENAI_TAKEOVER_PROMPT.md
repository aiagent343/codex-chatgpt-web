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

Rollback snapshot:

```text
backup/codex-ready-20260809-1333
5032295f12615f95b0f58b5ce4c68b9ed89c00ad
```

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

Latest runtime code before documentation-only handoff commits:

```text
337894b3c4f4d2cc64681dd39f08af398de490e4
```

CI run `31296668705` is green across Windows, Ubuntu and macOS for verify/package/smoke.

Already fixed and regression-tested:

- Windows Launcher helper IPC preserves `responseTextMode="visible-text"` for Native machine JSON.
- Machine JSON bypasses Markdown serialization.
- Retryable Native relay failures remain idempotent for the same execution key.
- Same logical reconnect must not create another Temporary Chat.
- Native ChatGPT adapter failures are emitted as structured errors such as `502 / upstream_server_error`, not disguised as stream disconnections.
- Windows RuntimeHost CI isolation does not weaken production sandbox repair fail-closed behavior.

## Immediate engineering mission

Do not begin Provider v7 implementation first.

First run a real Windows E2E using the current branch and the authenticated ChatGPT Web Launcher path.

Use a safe task that genuinely requires at least one Codex local tool and collect sanitized evidence for:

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
one browser start
 -> ChatGPT asks for tool
 -> Codex receives native function_call
 -> Codex executes it
 -> matching function_call_output returns
 -> ChatGPT continues
 -> final answer
```

Passing upstream-error behavior:

```text
one browser start
 -> ChatGPT returns terminal failure
 -> structured upstream_server_error
 -> reconnect/replay does not start a new browser turn
```

If `Something went wrong` remains, investigate it as a separate upstream/browser failure. Do not undo the already-tested IPC/idempotency repairs without contrary evidence.

## Provider v7 status

Provider v7 is specified but NOT implemented. Current `src/codex-integration.ts` still uses journal version 6.

Only after the real E2E is understood should work proceed to `PROVIDER_V7_IMPLEMENTATION_TASK.md`.

Provider v7 must remain reversible, preserve unrelated Codex provider tables, use temporary `CODEX_HOME` in tests, avoid hard-coded port 17841, preserve line-ending/format behavior, and produce `PROVIDER_V7_IMPLEMENTATION_REPORT.md` only after real validation.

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
origin/backup/codex-ready-20260809-1333
```

and validate it with `bun run verify` before deciding how to recover forward.