# Codex Harness Parity Architecture Audit

Date: 2026-08-16

Branch: `feature/web-workbench`

Protected pre-convergence checkpoint: `bd0d0173e237ee287c5e96606cc1c493f760fa5a`

## Decision

The architecture has one semantic agent: the native Codex Harness and its durable Codex thread.
Browser ChatGPT is a model transport. Mission Runtime is a reliability boundary. Neither Provider
nor Runtime may interpret a shell error, choose a path, command, API, tool, or replacement strategy.

```mermaid
flowchart LR
  U["User / Workbench"] --> M["Mission Runtime\ndurability, lease, idempotency"]
  M --> C["Codex Harness\nonly semantic agent"]
  C --> P["Local Responses Provider\nlossless protocol relay"]
  P --> B["Browser ChatGPT\nmodel inference only"]
  B --> P --> C
  C --> T["Native Codex tools"]
  T -->|"Tool Result, including stderr/nonzero"| C
  C -->|"candidate final"| V["Deterministic completion verifier"]
  V -->|"PASS"| M
  V -->|"authoritative gaps"| C
```

## Responsibility classification

### A. Codex Harness semantic ownership

- Understand the user goal and technical evidence.
- Interpret every successful or failed Tool Result.
- Select tools, arguments, paths, commands, APIs, and strategies.
- Decide whether to continue, correct, re-plan, or produce a final answer.
- Own thread history, compaction, context management, and the model/tool loop.

### B. Browser ChatGPT Provider protocol ownership

- Map Responses request/response/tool items to and from the browser.
- Preserve complete message roles, text, tool arguments, and Tool Results losslessly.
- Use strict nonce-framed semantic relay and deterministic serialization.
- Preserve IDs, ordering, SSE behavior, and request integrity.
- Recover only actual browser/transport/transient failures.

### C. Mission Runtime reliability ownership

- Persist Mission/Step/Attempt/Operation/checkpoint state.
- Bind and resume the same real Codex thread.
- Enforce lease/fencing, pause/resume, exact-operation idempotency, and crash recovery.
- Detect structural liveness only: new tool item/result, model item, step, filesystem state,
  verifier result, final candidate, or state advancement.
- Enforce immutable acceptance/safety boundaries and deterministic completion verification.
- Keep `NON_IDEMPOTENT_SIDE_EFFECT + UNKNOWN` at the `WAITING_USER` safety boundary.

## Evidence and removed boundary violations

The pre-convergence implementation had three semantic owners:

1. `agent-loop-progress.ts` parsed `PathNotFound`, Windows paths, operation inputs, stderr, and exit
   codes into rejected hypotheses. A canonically different command could be suppressed because the
   Runtime considered its technical hypothesis equivalent.
2. `post-tool-recovery.ts` assembled successful/failing technical evidence, prescribed autonomous
   semantic re-plan turns, classified task-level command outcomes, and instructed verifier repairs
   to use particular Node/PowerShell/Base64 techniques.
3. `prompt.ts` advised the browser model which PowerShell strategy to use and independently reduced
   large Tool Results, duplicating Codex context-management ownership.

Those violations were removed:

- Runtime liveness no longer reads tool name, command, path, stdout, stderr, exit code, or hypothesis.
- A new distinct Codex operation is admitted without Runtime semantic veto. Only an exact durable
  operation identity is protected from physical redispatch.
- Ordinary failed commands remain durable `COMPLETED` Tool Results and create zero component-recovery
  events.
- Duplicate and component-recovery handoffs contain structural identities/hashes/counters only;
  raw goal, command, Tool Result, and replacement-strategy context are not reconstructed.
- Verifier repair contains authoritative acceptance facts and immutable target boundaries, but no
  prescribed command, API, path-discovery method, tool, or implementation strategy.
- Provider context transport is lossless and tiered: integrity-verified inline text for bounded
  requests, exact UTF-8 request plus manifest attachments for larger requests, and a lossless ZIP
  fallback when the ordinary attachment surface rejects the files. Context reduction remains
  delegated to native Codex compaction rather than a Provider excerpt or summary algorithm.

The first installed short-High acceptance exposed one additional Runtime boundary violation: a
filename named only as guaranteed-missing read-only input was incorrectly derived as a positive
`FILE_EXISTS` output requirement. Verifier repair consequently dispatched `apply_patch` despite the
user's explicit no-modification constraint. The turn was stopped, its single test marker was
removed, and the Mission was safely paused with no active operation. Acceptance extraction now
derives positive file requirements only from explicit creation, writing, delivery, existence, or
location intent. Read-only/input filename references remain Codex evidence and cannot authorize a
repair write. Dedicated Chinese and English regressions protect this boundary.

## Structural liveness and safety

Activity is not progress. Status, handoff, retry, and recovery scheduling never update
`lastMeaningfulProgressAt`. After three structurally idle handoffs and two minutes, Runtime emits a
minimal same-thread liveness continuation. After eight structurally idle handoffs and ten minutes,
it closes the non-progress edge as a structured model stall. It does not claim to know which
technical hypothesis is correct.

Exact completed operation identities are never physically redispatched. Distinct operations remain
Codex decisions. Unknown non-idempotent effects still fail closed to `WAITING_USER`. Browser or
transport failures continue through the component-recovery ladder; ordinary tool stderr does not.

## Official-route structural reference

An isolated Codex CLI 0.146.1 official-OpenAI trace performed a missing-file command, persisted a
failed command Item, autonomously selected `Get-Date`, completed it, produced one agent message, and
ended the Turn without user follow-up. Browser parity compares this structure, not answer wording:

```text
thread.started
turn.started
item.completed command_execution status=failed exit_code=1
item.completed command_execution status=completed exit_code=0
item.completed agent_message
turn.completed
```

## Automated parity contract

The required regression set proves:

- `BROWSER_CHATGPT_IS_MODEL_ONLY=true`
- `CODEX_IS_ONLY_SEMANTIC_AGENT=true`
- `RUNTIME_SEMANTIC_PLANNER=false`
- `PROVIDER_SEMANTIC_PLANNER=false`
- `TOOL_RESULT_RETURNS_TO_CODEX_LOOP=true`
- `ORDINARY_TOOL_ERROR_COMPONENT_RECOVERY=0`
- `CUSTOM_CONTEXT_DUPLICATION=false`
- `SAME_THREAD_RESUME=true`
- `IDENTICAL_COMPLETED_OPERATION_REAL_REEXECUTION=0`
- `USER_FOLLOWUP_COUNT=0`

Architecture guard tests inspect the relevant source boundaries so path/error hypothesis parsing,
Provider strategy prompts, or custom Tool Result compaction cannot silently return.

## Large-request transport evidence and boundary

The failed JdCloud BrowserTurn reached the browser worker with the complete 247,309-character
compiled prompt, but failed before submission because composer readback had the same character
count and only a 199,963-character common prefix. No outbound model request existed for that failed
turn. Historical diagnostics did not retain source/readback hashes or bounded mismatch windows, so
the exact original pair cannot be reconstructed after the fact.

A no-submit launcher-surface capacity probe on 2026-08-16 used mixed ASCII, Chinese, backslashes,
quotes, newlines, JSON, and unique head/tail sentinels. It recorded UTF-8 lengths and SHA-256 values
at 100k, 150k, 180k, 200k, 220k, 250k, and 300k characters. Through 200k, the editor performed a
visible-space to NBSP normalization at paragraph boundaries, but the space-normalized text and both
sentinels remained complete. At 220k and above, the second bounded insertion mutated content near
character 199,975, destroyed the tail sentinel, and left no common suffix even though the total
character count was unchanged. The durable probe artifact is under the private local diagnostics
directory `diagnostics/composer-capacity/capacity-1786873916041.json`.

There is therefore no unconditional character-only safe capacity for arbitrary editor content.
The browser worker uses 180k only as a preferred direct-attempt ceiling and still requires exact
post-insert string/SHA integrity. Any normalization or mutation fails closed into the attachment
tier. The attachment contains the original UTF-8 bytes unchanged plus a manifest with request id,
character/byte lengths, SHA-256, filenames, and association sentinels. ChatGPT receives only a short
fixed transport instruction in the composer. It is never asked to consume a Provider summary.

If ordinary TXT/JSON attachments are rejected, one bounded retry uses a ZIP containing those exact
files. File tiles are verified by exact generated name before send. Outbound POST diagnostics retain
only endpoint, byte length, SHA-256, exact-composer-value presence, and exact uploaded-file matches;
they do not persist headers, cookies, authorization, or full bodies.

## Codex App Server 0.146.1 assessment

The pinned CLI already exposes an experimental App Server thread/turn/item model and real
`thread/resume` semantics. It is a credible future driver because it would make Turn and Item
lifecycle ownership more explicit than parsing `codex exec --json`. It is not adopted in this
change: 0.146.1 is pinned, the interface is experimental, and the existing `codex exec resume
<THREAD_ID> <PROMPT> --json` path is proven. A future migration should be a separately frozen phase
with side-by-side lifecycle parity and crash-recovery tests, not an incidental refactor.

## Acceptance status

Automated parity, full regression, build/package, installed smoke, and short installed GPT-5.6 Sol
High evidence are recorded in the delivery report for the final commit. Phase 7 soak is explicitly
out of scope.
