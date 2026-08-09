# Codex ChatGPT Web Development Handoff Document

## 1. Purpose

This document is the permanent development handoff record for this project.

Any developer, AI agent, or maintainer who reads this file should understand:

- What the project does
- Current architecture
- Data flow
- Important modules
- Current bugs
- Previous fixes
- Next development tasks
- Testing requirements
- Recent project decisions and conversation history

This file is the project's continuity layer. It must stay synchronized with both code changes and development conversations.

---

# 2. Mandatory Conversation Synchronization Protocol

## Rule

Every project-related conversation turn between the user and the assistant must update this document before the assistant gives the final answer for that turn.

This rule applies even when no source code is changed.

Every turn must record, as applicable:

- User request or decision
- Assistant analysis or architectural conclusion
- Code changes made
- Files changed
- Architecture impact
- Test results
- Newly discovered bugs or risks
- Decisions that were rejected or deferred
- Current status
- Remaining problems
- Exact next step

## Required workflow for every project turn

```
1. Read the latest DEVELOPMENT_HANDOFF.md
2. Read the latest relevant repository state
3. Perform the requested analysis / code / test work
4. Update DEVELOPMENT_HANDOFF.md with this turn's result
5. Only then send the final response to the user
```

## If no code changed

The document must still receive a short conversation-log entry stating:

```
- what was discussed
- what was decided
- whether architecture/status changed
- what happens next
```

## If code changed

The document must include:

```
- changed files
- behavioral change
- architecture impact
- validation status
- unresolved risk
- next implementation step
```

## Why this rule exists

A new developer or AI must be able to continue the project without relying on previous chat history.

The handoff document is therefore treated as part of the implementation, not optional documentation.

---

# 3. Project Overview

## Project Name

codex-chatgpt-web

## Goal

Build a local Responses API bridge that allows Codex to use a user's authenticated ChatGPT Web session as the reasoning engine.

High-level architecture:

```
Codex CLI / Desktop
        |
        | Responses API
        |
Local Bridge Server
        |
ChatGPT Web Adapter
        |
Playwright Browser Automation
        |
chatgpt.com
```

The intended responsibility split is:

- ChatGPT Web: reasoning/model layer
- Codex: project context, files, shell, apply_patch, approvals, tools
- Local bridge/provider: protocol, transport, state, idempotency, logging

The provider/relay must not become a second reasoning layer.

---

# 4. Core Architecture

## 4.1 Responses Layer

Responsible for:

- Receiving Codex requests
- Preserving Codex task/tool context
- Managing Native Responses tool relay decisions
- Managing execution identity and retry idempotency
- Returning structured results

Important module:

```
src/adapters/chatgpt-web/index.ts
```

For a non-local-tools ChatGPT Web mode with Codex tools available, the adapter uses the Native Responses tool relay path.

That path creates a browser turn with:

```
responseTextMode: "visible-text"
```

and parses the returned machine JSON with `parseNativeToolDecision`.

---

## 4.2 Browser Worker Layer

Responsible for:

- Opening ChatGPT browser page
- Sending prompts
- Monitoring DOM changes
- Extracting responses
- Returning text

Important module:

```
src/adapters/chatgpt-web/browser-worker.ts
```

Two response modes exist:

### Markdown mode

Used for normal ChatGPT conversation output.

Flow:

```
DOM
 -> Markdown segments
 -> Turndown / Markdown buffer
 -> Markdown output
```

### Visible-text mode

Used for Native Responses machine JSON decisions.

Flow:

```
DOM visibleText
 -> Raw visible text
 -> Native tool decision parser
```

Machine JSON must not pass through Markdown serialization because escaping can corrupt JSON strings such as Windows paths or underscore escapes.

---

# 5. Launcher Helper Architecture

The Windows launcher delegates browser execution through a helper process.

Flow:

```
index.ts Native Relay
      |
      | BrowserTurn(responseTextMode="visible-text")
      v
ChatGptBrowserWorker.run()
      |
      | launcher host selected
      v
LauncherBrowserHelperClient
      |
      | stdin/stdout JSON IPC
      v
browser-helper-main.ts
      |
      | reconstruct BrowserTurn
      v
ChatGptBrowserWorker (helper process)
      |
      v
Playwright / ChatGPT Web
```

Important modules:

```
src/adapters/chatgpt-web/launcher-helper-client.ts
src/adapters/chatgpt-web/browser-helper-main.ts
```

Any BrowserTurn property required by the browser worker must be checked across this IPC boundary.

Examples:

```
responseTextMode
reasoning
capabilities
```

If a BrowserTurn property is semantically required by the helper-side worker, the Launcher IPC contract must preserve it explicitly.

---

# 6. Visible-Text IPC Bug

## Original problem

Native Responses JSON could still be corrupted after the initial visible-text implementation.

Observed symptom family:

```
invalid JSON escape
\\_
Windows path escaping problems
```

## Root cause

`index.ts` correctly created Native Responses browser turns with:

```
responseTextMode="visible-text"
```

but the Windows Launcher helper IPC did not transport that property.

Original broken path:

```
index.ts
  |
  | responseTextMode="visible-text"
  v
LauncherBrowserHelperClient
  |
  | responseTextMode DROPPED
  v
browser-helper-main.ts
  |
  | reconstructed BrowserTurn had undefined responseTextMode
  v
browser-worker.ts
  |
  | defaulted to Markdown serialization
  v
machine JSON could be altered before parsing
```

## Current repair state

The code-level IPC repair is now COMPLETE on the development branch.

### Client side

`src/adapters/chatgpt-web/launcher-helper-client.ts` now sends:

```
responseTextMode: turn.responseTextMode
```

Commit:

```
e10cf35e9dfdce56a56bc165375b4b46ae1576b4
```

### Helper side

`src/adapters/chatgpt-web/browser-helper-main.ts` now:

1. declares `responseTextMode` in the `RunMessage.turn` contract;
2. accepts only `undefined`, `markdown`, or `visible-text`;
3. rejects invalid protocol values;
4. restores the value into the reconstructed `BrowserTurn`.

Core restoration:

```
responseTextMode: message.turn.responseTextMode
```

Commit:

```
d86130bdb030070949d2b2a5114d7c289bbb9124
```

## Repaired path

```
Native Responses Relay
  |
  | responseTextMode="visible-text"
  v
LauncherBrowserHelperClient
  |
  | JSON IPC preserves responseTextMode
  v
browser-helper-main.ts
  |
  | validates + restores responseTextMode
  v
Browser Worker
  |
  | snapshot.visibleText
  v
Native tool decision parser
```

---

# 7. Regression Coverage Added

## Functional Launcher IPC test

File:

```
tests/launcher-helper-client.test.ts
```

The persistent fake Node helper now returns the `responseTextMode` it actually received over IPC.

The caller sends:

```
responseTextMode: "visible-text"
```

and the test requires the helper to return:

```
visible-text
```

This proves the client-to-helper JSON IPC frame carries the property.

Commit:

```
f183656bb8d4100821afe58b9bfad20158aed3e5
```

## Source contract test

File:

```
tests/native-visible-text-contract.test.ts
```

The test now verifies:

- Native Relay requests `visible-text`.
- Browser Worker uses DOM visible text for that mode.
- Launcher Helper Client transmits `responseTextMode`.
- Browser Helper declares the field.
- Browser Helper validates allowed values.
- Browser Helper reconstructs BrowserTurn with the field.
- ordinary turns still default to Markdown.

Commit:

```
8da16875efa8510037f16245c278c73c0f82df80
```

---

# 8. CI / Validation State

## Pull request

Draft PR:

```
#1 Fix visible-text propagation across launcher helper IPC
```

Base:

```
live
```

Head:

```
agent/dev-handoff-visible-text-ipc
```

CI run:

```
31295737706
```

## Confirmed successful checks before the suite blocker

Across CI logs:

- Bun 1.3.14 setup succeeded.
- dependency installation succeeded.
- `bun audit` reported no vulnerabilities.
- TypeScript `tsc --noEmit` completed successfully before tests.
- Actionlint completed successfully.
- The new Launcher IPC test passed on Windows and macOS logs inspected.
- The new visible-text contract tests passed on Windows and macOS logs inspected.

Examples of confirmed passing new tests:

```
(pass) Bun daemon preserves response text mode through the persistent Node helper IPC
(pass) native Responses machine decisions use DOM visible text instead of Markdown serialization
(pass) launcher helper preserves the native response text mode across IPC
(pass) ordinary browser turns retain Markdown as the default response path
```

## Full `bun run verify` status

NOT GREEN YET.

Windows, Ubuntu, and macOS verify jobs all failed during the root `bun test` stage because of the same existing/stale harness test.

Result pattern:

```
261 pass
1 fail
```

Failing test:

```
ChatGPT outer-native harness v3 > runs Pro as one context-complete read-only browser turn with native warning, tracing, and exact replay
```

The failure occurs at the old assertion expecting:

```
ChatGPT Web Pro with no Codex Native bridge to the user's local computer
```

but current production prompt generation correctly emits the newer Native Responses tool relay contract when Codex tools are present, including:

```
Local Codex tools are executed by the outer Codex harness through the native Responses function_call protocol.
```

This failing test file was not changed by the visible-text IPC repair.

The failure is therefore currently classified as TEST DRIFT / STALE ASSERTION, not evidence that the IPC repair failed.

Because `bun run verify` stops at the root test failure, later launcher build/package/smoke steps did not execute in those jobs.

---

# 9. Newly Discovered Test-Contract Bug

File:

```
tests/chatgpt-web-harness.test.ts
```

The test named:

```
runs Pro as one context-complete read-only browser turn with native warning, tracing, and exact replay
```

still models an older architecture.

Current runtime architecture in `src/adapters/chatgpt-web/index.ts` is:

```
non-local-tools mode
+ Codex tools present
=> nativeToolRelay = true
=> responseTextMode = visible-text
=> ChatGPT returns NativeToolDecision JSON
=> Codex executes tools / receives final response
```

Therefore the stale test should be rewritten to validate the current Native Responses relay contract rather than the retired read-only warning contract.

Recommended replacement behavior for that test:

1. Assert `turn.responseTextMode === "visible-text"`.
2. Assert the prepared prompt contains the Native Responses tool relay contract.
3. Assert it does NOT expose `turn_token` or `codex_bind_turn`.
4. Make the mocked browser return valid relay JSON such as:

```
{"decision":"final","content":"## Pro result\n\nPrepared context synthesized."}
```

5. Assert the adapter emits the final answer and done event.
6. Replay the identical request and assert only one browser start, preserving idempotency.

Do not change production code merely to satisfy the obsolete wording assertion.

---

# 10. Known Secondary Runtime Issue

Browser failure snapshots also show:

```
ChatGPT ended the turn with 'Something went wrong'. Retry the turn.
```

This remains a separate issue.

Do not conflate it with the JSON/visible-text bug.

Required order:

1. Finish code-level visible-text IPC propagation — COMPLETE.
2. Repair the stale harness test and obtain green CI.
3. Run a real Windows Native Responses end-to-end turn.
4. Confirm `invalid JSON escape` no longer occurs.
5. If JSON corruption is resolved, analyze the `Something went wrong` browser snapshots separately.

---

# 11. Development Rules

Every project turn must update this file.

Every code modification must record:

```
Current Status
Changed Files
Architecture Impact
Testing Result
Remaining Problems
Next Step
```

Never leave undocumented architectural changes.

Never rely on chat history as the only source of project state.

When code and this document disagree, treat the code as runtime truth and immediately correct this document before continuing development.

Do not claim success when full validation is blocked or failing; distinguish targeted-pass results from whole-suite status.

---

# 12. Current Development State

Date:

2026-08-09

Current branch:

```
agent/dev-handoff-visible-text-ipc
```

Current draft PR:

```
#1 -> live
```

Current objective:

Make Native Responses machine JSON survive the full Windows Launcher helper path without Markdown transformation, then validate the real E2E chain.

## Completed

1. Permanent development handoff document created.
2. Mandatory per-conversation synchronization rule added.
3. `launcher-helper-client.ts` now transmits `responseTextMode`.
4. `browser-helper-main.ts` now declares, validates, and restores `responseTextMode`.
5. Functional Launcher IPC regression coverage added.
6. Static native visible-text/helper contract coverage added.
7. Draft PR #1 created against `live`.
8. CI executed on Windows, Ubuntu, and macOS.
9. New tests and typecheck passed before the unrelated stale-test blocker.

## Not yet complete

1. Full CI is not green because `tests/chatgpt-web-harness.test.ts` contains an obsolete Pro/read-only contract assertion.
2. The stale harness test needs to be updated to the current Native Responses relay architecture.
3. A real Windows Native Responses E2E run has not yet validated that the historical `invalid JSON escape` symptom is gone.
4. The separate ChatGPT Web `Something went wrong` issue remains open.

## Exact next step

Update the obsolete Pro harness test so it validates Native Responses relay JSON + `responseTextMode="visible-text"` + retry idempotency, rerun PR CI, and only after CI is green proceed to real E2E validation.

---

# 13. Conversation / Decision Log

## 2026-08-09 12:55 +08:00

### User request

The user required every conversation between the user and assistant about this project to include an update to the development handoff document.

### Decision

This is now a mandatory development protocol, not an optional documentation practice.

Before every final assistant response in a project turn, `docs/DEVELOPMENT_HANDOFF.md` must be updated with the results of that turn.

### Architecture impact

No runtime architecture change in that turn.

The project's development process now formally treats this document as the persistent project-memory and handoff layer.

### Next step recorded at that time

Continue the visible-text IPC fix in `browser-helper-main.ts`, then add regression tests and validate the full chain.

---

## 2026-08-09 13:02 +08:00

### User request

Continue developing the program.

### Work completed

- Completed helper-side `responseTextMode` propagation and validation.
- Added functional Launcher IPC regression coverage.
- Extended native visible-text contract coverage across both helper modules.
- Opened draft PR #1 from `agent/dev-handoff-visible-text-ipc` to `live`.
- Triggered GitHub Actions CI across Windows, Ubuntu, and macOS.
- Inspected CI and failure logs.

### Key result

The visible-text IPC fix itself has strong targeted validation:

- TypeScript typecheck passed before tests.
- New functional IPC test passed in inspected Windows/macOS logs.
- New visible-text contract tests passed in inspected Windows/macOS logs.

Full verify is still red because all platform jobs encounter one stale, unrelated harness assertion that expects the retired Pro read-only prompt contract.

### Architecture decision

Do NOT regress production Native Responses tool relay behavior to satisfy the old test.

The test must be updated to the current architecture instead.

### Remaining problems

1. Rewrite stale Pro harness test.
2. Obtain green full CI.
3. Run real Native Responses E2E on Windows.
4. Verify no `invalid JSON escape` remains.
5. Then investigate browser `Something went wrong` failures.

### Next step

Rewrite the stale harness test around Native Responses relay JSON and visible-text mode, then rerun CI.
