# Codex ChatGPT Web — Development Handoff

> This file is the persistent project-memory and development handoff record.
> A new developer or AI should be able to read this file and continue work without reading previous chat history.

Last updated: **2026-08-09 13:30 +08:00**

---

# 1. Mandatory conversation synchronization rule

Every project-related user/assistant turn MUST update this document before the assistant sends its final reply.

This applies even when no source code changes.

For every turn, record as applicable:

- user request / decision;
- analysis and architecture conclusion;
- code changes;
- changed files and commits;
- tests / CI results;
- newly discovered bugs and risks;
- deferred or rejected alternatives;
- current state;
- exact next action.

Required turn workflow:

```text
1. Read latest DEVELOPMENT_HANDOFF.md
2. Read latest repository state
3. Perform analysis / code / tests
4. Update DEVELOPMENT_HANDOFF.md
5. Send final user response
```

Never rely on chat history as the only source of project state.

When this document and runtime code disagree, code is runtime truth; correct this document immediately.

Never claim a fix is complete when only targeted tests pass and the full required validation has not passed.

---

# 2. Repository source of truth

Private source repository:

```text
aiagent343/codex-chatgpt-web
```

The active source branch before the current work was:

```text
live
```

Do NOT assume private `main` is current.

Baseline used by this development branch:

```text
live = 956b78d2c79a214a7ff46ce3aacb59864e9a222e
message: Capture ChatGPT browser failure snapshots
```

Current development branch:

```text
agent/dev-handoff-visible-text-ipc
```

Current draft PR:

```text
PR #1
Fix visible-text propagation across launcher helper IPC
base: live
```

Latest runtime-code commit at this handoff update:

```text
337894b3c4f4d2cc64681dd39f08af398de490e4
Emit structured native relay upstream errors
```

The handoff-document update itself creates a newer documentation-only commit after that runtime-code commit.

---

# 3. Project objective and responsibility split

The project builds a local Responses-compatible bridge that lets Codex use an authenticated ChatGPT Web session as its reasoning engine while Codex remains the execution layer.

Intended responsibility split:

```text
ChatGPT Web
  = reasoning / model

Codex
  = project context
  = files
  = Shell
  = apply_patch
  = approvals
  = tools

Provider / Relay
  = Responses protocol
  = state
  = idempotency
  = transport
  = logging
  = recovery
```

The Provider/Relay MUST NOT become a second reasoning brain.

It must not silently summarize, delete, reorder, rewrite, or lossy-truncate Codex's raw task/tool context.

---

# 4. High-level architecture

```text
Codex CLI / Desktop
        |
        | OpenAI Responses-style request
        v
Local Bridge / Provider
        |
        v
src/adapters/chatgpt-web/index.ts
        |
        | BrowserTurn
        v
ChatGptBrowserWorker
        |
        | Windows Launcher host path
        v
LauncherBrowserHelperClient
        |
        | stdin/stdout JSON IPC
        v
browser-helper-main.ts
        |
        v
helper-side ChatGptBrowserWorker
        |
        v
Playwright / ChatGPT Web
        |
        | machine decision JSON or normal answer
        v
Local Native Responses adapter
        |
        v
Codex function_call / final answer
```

---

# 5. Native Responses tool-relay architecture

Important file:

```text
src/adapters/chatgpt-web/index.ts
```

When all of the following are true:

```text
not a compaction request
selected Web mode does not use the old local-tools browser bridge
Codex advertised one or more tools
```

the adapter uses the Native Responses tool relay.

Current intended Native relay flow:

```text
Codex request
  |
  v
stable native executionKey
  |
  v
one shared browser Promise
  |
  v
BrowserTurn(responseTextMode="visible-text")
  |
  v
ChatGPT Web returns NativeToolDecision JSON
  |
  +--> decision=tools -> emit native function calls to Codex
  |
  +--> decision=final -> emit final answer
  |
  +--> ChatGptWebAdapterError -> emit structured Responses error
```

A transport/SSE reconnect for the SAME executionKey must attach to the same browser Promise. It must never submit the same prompt to ChatGPT again.

---

# 6. Browser response serialization contract

Important file:

```text
src/adapters/chatgpt-web/browser-worker.ts
```

There are two response-text modes.

## 6.1 Normal Markdown mode

Used for normal human-readable ChatGPT responses.

```text
DOM
 -> Markdown segments
 -> Markdown buffer / Turndown
 -> Markdown output
```

## 6.2 Visible-text mode

Used for Native Responses machine JSON.

```text
DOM snapshot.visibleText
 -> raw visible text
 -> parseNativeToolDecision
```

Machine JSON MUST NOT pass through Markdown serialization.

Reason: Markdown transformation can change escaping, including Windows paths and underscore escapes, and produce errors such as:

```text
invalid JSON escape
\_
Windows path backslash corruption
```

---

# 7. Windows Launcher helper IPC contract

Important files:

```text
src/adapters/chatgpt-web/launcher-helper-client.ts
src/adapters/chatgpt-web/browser-helper-main.ts
```

Windows launcher execution delegates browser work into a helper process.

Any BrowserTurn property that changes browser semantics must be explicitly preserved through the helper IPC contract.

Current critical property:

```text
responseTextMode
```

Correct path:

```text
index.ts
  responseTextMode="visible-text"
        |
        v
LauncherBrowserHelperClient
  responseTextMode: turn.responseTextMode
        |
        v
stdin/stdout JSON IPC
        |
        v
browser-helper-main.ts
  validate responseTextMode
  restore responseTextMode onto BrowserTurn
        |
        v
BrowserWorker uses snapshot.visibleText
```

---

# 8. Bug A — Native machine JSON passed through Markdown

## Historical symptom

Native Responses machine output could fail parsing with invalid JSON escapes, especially around Windows paths / Markdown escapes.

## Confirmed root cause

The initial visible-text implementation existed in `index.ts` and `browser-worker.ts`, but the Windows Launcher helper IPC dropped `responseTextMode`.

Therefore helper-side BrowserWorker received `undefined` and used the default Markdown path.

## Repair

### Client side

File:

```text
src/adapters/chatgpt-web/launcher-helper-client.ts
```

Commit:

```text
e10cf35e9dfdce56a56bc165375b4b46ae1576b4
```

Added:

```ts
responseTextMode: turn.responseTextMode
```

### Helper side

File:

```text
src/adapters/chatgpt-web/browser-helper-main.ts
```

Commit:

```text
d86130bdb030070949d2b2a5114d7c289bbb9124
```

The helper now:

1. declares `responseTextMode` in the run message;
2. allows only `undefined`, `markdown`, or `visible-text`;
3. rejects invalid protocol values;
4. restores the value onto the reconstructed `BrowserTurn`.

### Functional IPC regression test

File:

```text
tests/launcher-helper-client.test.ts
```

Commit:

```text
f183656bb8d4100821afe58b9bfad20158aed3e5
```

The fake persistent Node helper returns the mode actually received through IPC. The test sends `visible-text` and requires `visible-text` back.

### Static architecture contract test

File:

```text
tests/native-visible-text-contract.test.ts
```

Commit:

```text
8da16875efa8510037f16245c278c73c0f82df80
```

It verifies the full source contract:

```text
Native Relay requests visible-text
 -> Browser Worker consumes visibleText
 -> Launcher client transports responseTextMode
 -> Helper declares/validates/restores it
 -> normal browser turns still use Markdown by default
```

---

# 9. Stale test-contract issue discovered during Bug A validation

Initial CI exposed a stale test, not a production regression.

Old test expected the retired read-only wording:

```text
ChatGPT Web Pro with no Codex Native bridge to the user's local computer
```

Current production architecture correctly uses the Native Responses tool relay when Codex tools are present.

The obsolete test was rewritten to model the current architecture.

File:

```text
tests/chatgpt-web-harness.test.ts
```

Commit:

```text
14fdb1958ff1dd3963fe29f1ed48e7250adf110e
```

The replacement test verifies:

- `turn.responseTextMode === "visible-text"`;
- prompt contains the Native Responses function_call relay contract;
- prompt does not expose `turn_token` / `codex_bind_turn`;
- browser returns valid `NativeToolDecision` JSON;
- final answer is emitted;
- identical replay produces only one browser start.

Production code was NOT regressed to satisfy the stale wording.

---

# 10. Windows CI sandbox-test isolation

After the stale test was fixed, Windows CI exposed another unrelated test-environment problem.

`RuntimeHost.setupCore()` intentionally runs Windows Codex sandbox repair fail-closed, but GitHub's Windows runner has no real `codex.exe` installation.

Do NOT remove or weaken the production sandbox repair.

Instead the RuntimeHost unit test isolates this external dependency.

File:

```text
launcher/tests/runtime-host.test.cjs
```

Commit:

```text
c700ac629943e0981902c22891321ba5eb7c944a
```

The test suite now stubs the sandbox repair for ordinary RuntimeHost tests and adds a specific safety test proving:

```text
if Windows Codex sandbox repair fails
 -> setupCore fails closed
 -> setup is not executed
```

This preserves production safety while making CI deterministic.

---

# 11. Bug A validation result — COMPLETE at code/CI level

CI run:

```text
31296219258
head: c700ac629943e0981902c22891321ba5eb7c944a
```

Result:

```text
actionlint          PASS
macOS verify        PASS
macOS package       PASS
macOS smoke         PASS
Windows verify      PASS
Windows package     PASS
Windows smoke       PASS
Ubuntu verify       PASS
Ubuntu package      PASS
Ubuntu smoke        PASS
```

Therefore the visible-text Launcher IPC repair has full repository CI coverage.

What is NOT yet proven by CI is the real authenticated Windows ChatGPT Web E2E behavior on the user's machine.

---

# 12. Bug B — one upstream ChatGPT failure created six Temporary Chats

Historical diagnostics captured at baseline commit:

```text
956b78d2c79a214a7ff46ce3aacb59864e9a222e
Capture ChatGPT browser failure snapshots
```

The same Native relay trace was observed repeatedly:

```text
nr-8f9a55450fde
```

Six failure snapshots were captured with different browser `surfaceId` values.

Each snapshot showed approximately:

```text
URL: https://chatgpt.com/?temporary-chat=true
error: ChatGPT ended the turn with 'Something went wrong'. Retry the turn.
bodyTextChars: 74307
composer visibleCount: 1
composer textChars: 0
selectedConnectors: []
effort control: 高
```

Codex eventually reported:

```text
Reconnecting... 5/5
stream disconnected before completion: ChatGPT ended the turn with 'Something went wrong'. Retry the turn.
```

The different `surfaceId` values for the same `nr-...` trace prove the same logical task was being submitted to multiple Temporary Chats.

---

# 13. Bug B root cause 1 — retryable error deleted Native relay replay state

Important file:

```text
src/adapters/chatgpt-web/index.ts
```

The Native relay already had a stable `executionKey` and `nativeRelayRuns` Promise cache.

However its rejection handler previously treated a retryable `ChatGptWebAdapterError` as permission to delete the cached entry.

That contradicted the surrounding invariant that an SSE reconnect is the same logical Responses request.

Effect:

```text
ChatGPT returns retryable 502
 -> Native relay cache entry deleted
 -> Codex reconnects same logical request
 -> no cache entry
 -> new BrowserTurn
 -> new Temporary Chat
 -> repeated up to reconnect limit
```

This directly explains the six surfaces for one trace.

## TDD regression test

New file:

```text
tests/native-relay-error-idempotency.test.ts
```

Initial test commit:

```text
c8c4f8d0b65364df6b810327cfbedccfdeea4493
```

The test executes the same Native Responses request twice while BrowserWorker produces a retryable 502 and requires:

```text
browserStarts === 1
```

## Production fix

Commit:

```text
2d2c917a06d89586cec3c1f4ff6bcce3b3f96c66
Keep retryable native relay failures idempotent
```

The Native relay no longer deletes its execution entry for retryable upstream failures.

Successes and failures are both retained for the existing 10-minute settled replay TTL.

Invariant after the fix:

```text
same native executionKey
 -> one browser Promise
 -> one ChatGPT submission
 -> reconnects replay the same settled outcome
```

A genuine new user retry should have a new native turn identity / executionKey and may therefore start a new browser turn.

---

# 14. Bug B root cause 2 — upstream 502 was misreported as stream disconnection

The normal ChatGPT adapter path already converts `ChatGptWebAdapterError` into a structured adapter `error` event.

The Native relay path did not.

It awaited the Native browser Promise without an error catch, so a terminal ChatGPT 502 escaped as a thrown exception.

Codex then interpreted the closed stream as transport failure:

```text
stream disconnected before completion
```

This was incorrect classification: ChatGPT had returned a terminal upstream failure, not a local network/SSE disconnect.

## RED test change

Test file:

```text
tests/native-relay-error-idempotency.test.ts
```

Commit:

```text
190fe8da3702a1a81b410a2259a5a1d8a2bc50f1
Expect structured native relay upstream errors
```

The test was intentionally changed to require `runTurn()` to complete with a structured final error event instead of throwing.

Expected event:

```json
{
  "type": "error",
  "message": "ChatGPT ended the turn with 'Something went wrong'. Retry the turn.",
  "status": 502,
  "errorType": "server_error",
  "code": "upstream_server_error",
  "retryable": true
}
```

RED CI run:

```text
31296632384
```

Before production code was changed, the new test failed exactly because `ChatGptWebAdapterError` escaped from `runTurn()`.

Observed root-suite result:

```text
262 pass
1 fail
```

This is intentional RED evidence that the regression test detects the real protocol bug.

## Production fix

Commit:

```text
337894b3c4f4d2cc64681dd39f08af398de490e4
Emit structured native relay upstream errors
```

The Native relay now catches `ChatGptWebAdapterError` while awaiting its shared Promise and emits the same structured error contract used elsewhere.

Non-ChatGPT-programming errors still throw and remain real internal failures.

Expected behavior after both Bug B fixes:

```text
first logical request
 -> one ChatGPT Temporary Chat
 -> ChatGPT terminal 502
 -> shared Promise settles as failure
 -> adapter emits structured Responses error

same execution reconnect/replay
 -> same cached failure
 -> no new ChatGPT submission
 -> same structured error
```

---

# 15. Current validation status for Bug B

## Test-only RED evidence

Run:

```text
31296632384
head contained structured-error expectation but not production catch
```

Result:

```text
262 pass
1 fail
```

Failing test was exactly:

```text
retryable Native Responses browser failure replays one structured cached error without resubmitting ChatGPT
```

The failure showed the old uncaught `ChatGptWebAdapterError`, proving the test was meaningful.

## Latest runtime-code CI

Run:

```text
31296668705
head: 337894b3c4f4d2cc64681dd39f08af398de490e4
```

Status at this handoff update:

```text
actionlint                 PASS
Ubuntu verify              PASS
Ubuntu package             PASS
Ubuntu smoke               PASS
macOS verify               PASS
macOS package              PASS
macOS smoke                PASS
Windows installer check    PASS
Windows verify             IN PROGRESS
Windows package/smoke      pending behind verify
```

Therefore the structured-error + retry-idempotency fix is green on Ubuntu and macOS at the full workflow level. Windows is the remaining CI confirmation at the moment this document was written.

Do not state that the latest Bug B code has full three-platform CI until Windows run `31296668705` finishes successfully.

---

# 16. Important distinction: fixes vs remaining upstream failure

The new Bug B changes fix **retry amplification and error classification**.

They do NOT prove that ChatGPT Web itself will stop producing:

```text
Something went wrong
```

After these changes, if ChatGPT still returns that error, the program should:

- create only one browser execution for one Native executionKey;
- preserve the same trace;
- return a structured 502 error;
- not manufacture five additional Temporary Chats;
- not mislabel the terminal upstream error as an SSE/network disconnect.

The actual cause of ChatGPT's upstream `Something went wrong` is still a separate investigation after real E2E validation.

---

# 17. Real Windows E2E acceptance checklist

CI cannot reproduce the user's authenticated ChatGPT Web session. The next authoritative validation must run on the real Windows environment after the development branch changes are deployed locally.

For one Native Responses test task, capture detailed logs and verify all of the following.

## Visible-text / JSON acceptance

```text
[ ] Native relay logs exactly one start for the executionKey
[ ] Launcher IPC transports responseTextMode=visible-text
[ ] helper-side BrowserTurn receives visible-text
[ ] Native decision parser no longer reports invalid JSON escape
[ ] raw Windows paths do not require Markdown repair as the primary path
```

## Retry / idempotency acceptance

If ChatGPT returns `Something went wrong`:

```text
[ ] one trace has one browser start
[ ] only one Temporary Chat surface is created
[ ] no six unique surfaceIds for the same nr-* trace
[ ] same logical retry logs native relay replay, not another start
[ ] Codex receives structured upstream error
[ ] Codex does not report the failure as "stream disconnected before completion"
```

## Success-path acceptance

If ChatGPT succeeds:

```text
[ ] NativeToolDecision JSON parses
[ ] function/tool call reaches Codex
[ ] Codex executes tool
[ ] tool output returns through the native Responses chain
[ ] ChatGPT continues or finalizes correctly
[ ] final response reaches Codex
```

Do not merge PR #1 into `live` until the real Windows E2E has been reviewed unless there is an explicit decision to merge based only on CI.

---

# 18. Important modules for the next developer

```text
src/adapters/chatgpt-web/index.ts
  Native Responses relay, execution identity, replay cache, error events

src/adapters/chatgpt-web/browser-worker.ts
  ChatGPT browser lifecycle, DOM extraction, diagnostics, responseTextMode

src/adapters/chatgpt-web/launcher-helper-client.ts
  launcher -> helper JSON IPC

src/adapters/chatgpt-web/browser-helper-main.ts
  helper protocol validation and BrowserTurn reconstruction

src/adapters/chatgpt-web/native-tool-decision.ts
  NativeToolDecision JSON parsing / legacy repairs

src/adapters/chatgpt-web/prompt.ts
  context and Native Responses relay prompt contract

tests/native-visible-text-contract.test.ts
  visible-text architecture contract

tests/launcher-helper-client.test.ts
  functional launcher IPC test

tests/native-relay-error-idempotency.test.ts
  retryable upstream failure replay + structured error contract

tests/chatgpt-web-harness.test.ts
  broader Native Responses integration/idempotency tests

launcher/tests/runtime-host.test.cjs
  launcher runtime setup safety/isolation
```

---

# 19. Current state summary

## Completed

```text
[done] permanent handoff document
[done] mandatory per-conversation handoff updates
[done] Native relay visible-text mode in Browser Worker
[done] Windows Launcher IPC responseTextMode propagation
[done] helper-side responseTextMode validation/restoration
[done] functional IPC regression test
[done] visible-text source contract test
[done] stale Pro harness test migrated to Native Responses architecture
[done] Windows RuntimeHost CI isolation without weakening fail-closed sandbox repair
[done] Bug A full Windows/macOS/Ubuntu verify/package/smoke CI
[done] Native relay retryable-failure cache retention
[done] Native relay structured upstream-error emission
[done] TDD RED evidence for structured-error behavior
[done] Ubuntu/macOS validation for latest Bug B code
```

## Still open

```text
[open] finish Windows CI run 31296668705 for latest Bug B code
[open] deploy/test current branch on real Windows authenticated ChatGPT session
[open] prove historical invalid JSON escape is gone in real E2E
[open] prove one nr-* execution no longer creates six Temporary Chats
[open] determine underlying ChatGPT Web "Something went wrong" cause if it still occurs once
[open] review PR #1 for merge only after E2E decision
```

---

# 20. Exact next action

1. Check Windows result for CI run `31296668705`.
2. If Windows verify/package/smoke is green, consider Bug B code/CI validation complete.
3. Sync/deploy the branch to the user's Windows program environment.
4. Run one real Native Responses E2E task with detailed logging.
5. Inspect:
   - `native Responses tool relay start` count;
   - `native Responses tool relay replay` count;
   - browser `surfaceId` count per trace;
   - `responseTextMode` path;
   - Native JSON parser errors;
   - structured 502 vs stream disconnect;
   - function_call/tool-result/final path.
6. If only one ChatGPT attempt still ends in `Something went wrong`, investigate that one failure snapshot separately rather than debugging retry/idempotency again.

---

# 21. Development / decision log

## 2026-08-09 — handoff protocol established

User required every project conversation to update the handoff document. This became a mandatory repository protocol.

## 2026-08-09 — visible-text IPC root cause fixed

Found that `responseTextMode="visible-text"` was lost across Windows Launcher helper IPC. Added client transport, helper declaration/validation/restoration, and regression tests.

## 2026-08-09 — stale Pro test corrected

CI showed an old read-only Pro prompt assertion. Production Native Responses architecture was retained; the obsolete test was rewritten instead.

## 2026-08-09 — Windows test dependency isolated

Windows RuntimeHost unit tests accidentally depended on a real `codex.exe`. Tests were isolated while production first-time setup remained fail-closed on sandbox-repair failure.

First-stage CI run `31296219258` became fully green across Windows/macOS/Ubuntu, including package and smoke.

## 2026-08-09 — repeated Temporary Chat root cause found

Six browser snapshots for the same `nr-8f9a55450fde` trace were traced to Native relay rejection logic deleting the retry cache for retryable upstream errors.

Commit `2d2c917...` changed failures to retain the settled replay entry.

## 2026-08-09 — upstream error / stream-disconnect mismatch found

Native relay let `ChatGptWebAdapterError` escape, causing Codex to report `stream disconnected before completion` and reconnect repeatedly.

The regression test was first changed to require a structured error. RED CI run `31296632384` failed exactly at that test, proving the bug.

Commit `337894b...` then added structured Native relay error emission.

At the time of this handoff update, latest CI run `31296668705` is fully green on Ubuntu/macOS and still running Windows verify.
