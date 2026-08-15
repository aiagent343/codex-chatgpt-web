# Codex Harness Parity / Single-Owner Agent Loop Audit

Date: 2026-08-14
Baseline: `ff621dfced7d90a8492d0ec9cdb3a16e5950881c`
Branch: `feature/web-workbench`
Safety backup: `backup/pre-codex-harness-parity-20260814`

## Decision

`CODEX_HARNESS_OWNS_AGENT_DECISIONS=true`

The Codex harness and model are the only owners of semantic decisions: which tool to call, how to interpret an ordinary tool failure, which alternate path or command to try, and whether to re-plan. The Workbench Mission Runtime owns durability, lifecycle recovery, lease/fencing, idempotency, pause/resume, telemetry, approvals, and completion verification. The ChatGPT-Web Provider maps Responses semantics to browser inference and back; it is not a second agent.

## Reference evidence

### Local Codex 0.146.1 protocol

The locally generated experimental App Server schema defines:

- a Thread as the durable conversation;
- a Turn as one user request plus the agent work performed for it;
- a command execution as an Item with `status`, `aggregatedOutput`, and `exitCode`;
- `failed` as a valid completed command Item status;
- `turn/completed` as the authoritative Turn terminal event;
- `thread/resume` by real thread id as the preferred continuation mechanism.

### Official OpenAI route trace

An isolated temporary `CODEX_HOME` ran Codex CLI 0.146.1 against the official OpenAI route in an empty safe directory. One prompt required a missing-file read followed by a valid time read.

```text
thread.started 01a000f1-7f13-7553-9397-71d2a9969b70
turn.started
item.started   command_execution Get-Content __CODEX_PARITY_MISSING_20260814__.txt
item.completed command_execution status=failed exit_code=1 PathNotFound
item.started   command_execution Get-Date
item.completed command_execution status=completed exit_code=0
item.completed agent_message OFFICIAL_CODEX_FAILED_ITEM_CONTINUED
turn.completed
```

The transport independently fell back from WebSocket to HTTPS before model work. That component recovery did not change the agent semantics. The failed Tool Item remained normal Turn input, and Codex chose the next command without user input.

`OFFICIAL_AGENT_LOOP_TRACE=PASS`

### Current ChatGPT-Web route trace

Mission `fb6ce532-8c45-45ae-a9b7-d4bce8a8e9f4`, conversation `1f54c6af-454f-487f-adcc-c1bb9df4f3cf`, and Codex thread `01a000b4-67f6-7563-836e-ac7e90a6de1b` show:

```text
11 completed read-only command Items
command Item #12: PathNotFound, exitCode=1, durable status=COMPLETED
browser inference completed
Provider completed-operation reconciliation loop
Provider post-tool continuation recovery loop
three explicit ChatGPT "Something went wrong" component failures
adapter error -> stream disconnected
Mission component recovery exhausted -> WAITING_USER
```

The ordinary command failure itself was not a Browser failure. It became coupled to component recovery because the Provider intercepted a repeated completed operation and tried to make the browser model perform semantic re-planning inside the same Responses request. The recovery prompt duplicated up to the complete operation history and grew to about 240k characters.

`WEB_PROVIDER_AGENT_LOOP_TRACE=FAIL_AT_DUPLICATE_SEMANTIC_RECONCILIATION`

## Current flow

```text
user goal
  -> Workbench Mission (one Step assumed to equal one Codex Turn)
  -> codex exec / resume
  -> Codex Responses request
  -> ChatGPT-Web browser inference
  -> Provider tool decision
  -> Codex executes tool
  -> function_call_output
  -> Provider persists ToolOutput
  -> ChatGPT-Web continuation
     -> if identical terminal operation:
        Provider selects evidence and instructs a replacement strategy
        -> bounded semantic reconciliation loop
        -> repeated decision becomes WAITING_USER
     -> if Browser transient:
        Provider rebuilds a large post-tool semantic prompt
        -> recovery exhaustion becomes WAITING_USER/stream disconnect
  -> assistant final
  -> completion verifier
```

Semantic ownership is split across Codex, the browser prompt/adapter, and Mission Runtime.

## Target flow

```text
user goal
  -> durable Mission
  -> Codex Turn #1 in one real Codex thread
  -> model -> tool -> completed Tool Item (success or failure) -> model ...
  -> assistant final ends Turn #1
  -> completion verifier
     -> PASS: Mission COMPLETED
     -> FAIL_RECOVERABLE: Codex Repair Turn #2 in the same thread
        (original goal + verifier gaps + minimal durable evidence)
     -> true user ambiguity/approval/unknown non-idempotent result: WAITING_USER

duplicate terminal operation guard:
  Provider blocks physical redispatch deterministically
  -> emits a non-user runtime handoff terminal response
  -> Workbench starts the next Codex Turn in the same thread
  -> injects only the prior authoritative ToolOutput and operation identity
  -> Codex owns the next semantic decision

actual component failure:
  Browser/Provider/Codex/Workbench lifecycle recovery
  -> preserve Mission, thread, ledger, and checkpoint
  -> resume current request when safe, otherwise start a same-thread continuation Turn
  -> never reinterpret shell stderr as a component failure
```

Browser pages and Temporary Chats remain disposable. SQLite Mission state, the Codex thread, and the operation ledger remain authoritative.

## Module classification

| FILE | CURRENT_RESPONSIBILITY | KEEP | SIMPLIFY | MOVE_TO_CODEX | REMOVE | RISK |
|---|---|---|---|---|---|---|
| `src/workbench/codex-runner.ts` | Launches Codex 0.146.1, true thread resume, streams Thread/Turn/Item JSONL | CLI pin, `exec resume`, Item events | Record explicit Turn lifecycle evidence | All semantic tool/error decisions already belong to Codex | None | Low |
| `src/adapters/chatgpt-web/index.ts` | Responses mapping, BrowserTurn lifecycle, relay framing, transient retry, durable operation admission, semantic reconciliation loop | Responses/tool mapping, strict relay framing, actual transient recovery, ledger dispatch gate | Component recovery payload and terminal handling | Replacement command/path/strategy selection | Nested `completedOperationReconciliation` agent loop and `WAITING_USER` escalation | Medium |
| `src/adapters/chatgpt-web/prompt.ts` | Normal request mapping plus malformed-frame, component recovery, and failed-operation re-plan prompts | Normal Responses mapping and strict nonce-frame instructions | Post-tool component prompt to minimal transport metadata | Failed-operation analysis and re-plan | `mission_reconciliation_priority`, path heuristics, output identity gate | Medium |
| `src/workbench/mission/post-tool-recovery.ts` | Mission/attempt/operation ledger, safety classes, output persistence, Browser recovery, evidence ranking, re-plan exhaustion | Lease/fencing, operation identity, terminal output, pause boundary, unknown non-idempotent gate, verifier repair | Bounded component checkpoint and same-thread handoff | Ordinary failure interpretation and next action | Relevant-success ranking, command/path hints, repeated-failure `WAITING_USER` | Medium |
| `src/workbench/manager.ts` | Runs Codex Turns, records Items, routes all nonzero Turn exits into process recovery, runs verifier/repair | Item persistence, true thread reuse, completion verifier, lifecycle recovery | Distinguish runtime handoff from user assistant final; classify component failures only | Tool correction and re-plan | Task-level repeated-error user escalation | Medium |
| `src/workbench/mission/completion.ts` | Candidate final verification and repair budget | PASS gate and same-thread gap repair | Make Turn/Mission boundary explicit in diagnostics | Repair implementation decisions | None | Low |
| `src/workbench/mission/recovery.ts` | Component recovery plan and lifecycle ladder | Actual component recovery, fencing, safe replay policy | Exhaustion must be terminal unless user input is genuinely required | Task failure strategy | Generic technical-failure-to-`WAITING_USER` promotion | Medium |
| `src/workbench/mission/repository.ts` | Durable Mission/Step/Attempt/Operation/checkpoint transitions | All durable state and idempotency | Treat multiple Codex Attempts/turn ids as 1..N Mission Turns | None | None | Low |

## Invariants

1. A command `exitCode != 0` is a completed Tool Item with a failed Tool Result, not a component failure.
2. `COMPLETED_OPERATION_REAL_REEXECUTION=0` and `DUPLICATE_SIDE_EFFECT_TOOL=0` remain hard gates.
3. Reconciliation returns the prior real ToolOutput; it never invents a corrected path or command.
4. `WAITING_USER` is reserved for true ambiguity, required approval, mutually exclusive business choice, or unknown non-idempotent effect.
5. A model repeating a failed command is not by itself a reason to ask the user.
6. Assistant final ends a Codex Turn. Only verifier PASS completes the Mission.
7. Recovery context is structured, relevant, bounded, and minimal.
8. Browser/DOM state is never authoritative Mission state.

## Implementation groups

1. Add a deterministic completed-operation runtime handoff format and a same-thread Codex repair Turn. Remove Provider semantic replacement prompts and task-level `WAITING_USER` escalation.
2. Reduce actual post-tool component recovery envelopes to bounded transport/checkpoint evidence; component recovery exhaustion remains recoverable/terminal, never an implicit user question.
3. Make Mission 1:N Codex Turn accounting and completion/repair diagnostics explicit.
4. Add official/web parity regressions for ordinary failure, duplicate reconciliation, test failure, plan switch, 10+ tools, long context, Browser reconnect, and Provider restart.

No Phase 7 soak is authorized by this audit.

## Implemented boundary

- `CODEX_HARNESS_OWNS_AGENT_DECISIONS=true`.
- The adapter no longer contains completed-operation semantic retries, path ranking, replacement-command hints, or repeated-task-failure escalation.
- A repeated terminal operation is blocked before physical dispatch and encoded as one strict internal handoff. The Workbench consumes it without publishing a user-facing assistant answer and starts the next Codex Turn on the same `codexThreadId`.
- The handoff contains only the original goal plus bounded authoritative operation input/output, hashes, terminal status, and exit code. The runtime explicitly does not select a new command, path, tool, or strategy.
- Browser continuation recovery carries at most three completed operations and at most 4 KiB of output per operation. It describes transport recovery only.
- Component recovery exhaustion and missing component handlers are structured terminal component failures. They no longer become `WAITING_USER`; unknown non-idempotent outcomes still do.
- Assistant final remains a Turn boundary. `MissionCompletionCoordinator` still requires verifier PASS and uses same-thread repair Turns for recoverable gaps.

Regression coverage:

- `completed operation duplicate returns a deterministic Codex handoff without a second dispatch`
- `PathNotFound is handed to a new same-thread Codex Turn with bounded authoritative output`
- `one Mission automatically continues a failed Tool Item in a new Turn on the same Codex thread`
- `exhausted component recovery remains recoverable and never invents a user decision`
- Phase 3-6 pause/resume, restart, fencing, verifier, and unknown non-idempotent tests remain in the required regression set.

## A-G parity matrix

| Case | Official Codex reference | ChatGPT-Web route acceptance |
|---|---|---|
| A wrong path then correction | Official isolated trace recorded a failed `command_execution` Item followed by a successful `Get-Date` Item and `turn.completed` | Real High harness script requires nonzero `TOOL_OUTPUT`, a later distinct successful Tool Item, final, and verifier PASS |
| B failed test then fix/retest | Failed command Item remains a completed Item; the Turn stays model-owned | Manager and Phase 5 repair tests preserve failed output and permit a later distinct operation in the same thread |
| C first plan fails then strategy switch | The model chooses the replacement; the harness only reports Items | Provider handoff explicitly supplies no corrected path, command, tool, or strategy |
| D 10+ tool calls | One Turn may contain an arbitrary model/tool Item sequence before final | Real High harness script requires at least ten distinct physical calls and outputs |
| E long context | Thread/Turn/Item history is the primary context | Recovery evidence is limited to 3 operations x 4 KiB; handoff fields are limited to 16 KiB |
| F Browser reconnect | Transport is not an agent decision | Native relay transient tests recreate only the Browser component and retain durable Tool Results |
| G Provider restart | Thread resume restores the agent loop | Phase 3/4 restart tests retain Mission, Codex thread, ledger, and zero completed-operation redispatch |

## Installed High context-transport finding (2026-08-15)

The first installed High acceptance reached 12 durable completed operations in one Codex thread,
but a later continuation produced a 186,680-character inline Browser prompt (estimated 54,190 input
tokens). Three independently submitted and accepted BrowserTurns each reached `GENERATING` and then
the ChatGPT page returned the explicit `chatgpt_transient_generation_error`. The terminal trace was
`nr-d2372e635acd`. This was a real Browser transport/component failure, not a Tool Result failure,
selector failure, timeout, malformed relay decision, or duplicate physical dispatch.

The adapter now applies deterministic transport compaction only when the serialized context exceeds
96,000 characters. It preserves every message, role, tool identity, and ordering. Only oversized
`tool_result` strings are replaced with a bounded head/tail excerpt plus the original character
length, omitted length, and SHA-256. Small failure output such as `PathNotFound` remains byte-for-byte
intact. The model is instructed to request a targeted reread when omitted bytes are actually needed;
the Provider does not choose a replacement command, path, tool, or strategy. System, developer,
user, assistant, and small failure content is never truncated to meet this target; the existing
tokenizer/context-window gate remains authoritative when those immutable parts are themselves large.

Regression coverage:

- `deterministically bounds oversized Tool Results without summarizing the task`
- `preserves an ordinary failed Tool Result byte-for-byte while bounding unrelated large success output`

## Progress-aware handoff supervisor (2026-08-15)

Real Mission `7c057c36-1e66-46f3-a5a4-22848bd739a0`, conversation
`8ff1afe3-fad7-42ba-960b-0339e41bd1e9`, and Codex thread
`01a0034b-cd8c-7a31-afc7-d840c11b51a9` proved that the original handoff safety limit was
Mission-cumulative rather than a no-progress streak. `prepareCodexAgentLoopTurn` counted every prior
`codex-agent-loop-handoff` Attempt and terminally failed the Mission at eight. New successful
operations at 11:09 and 11:11 did not reset that counter; the eighth real handoff was accepted after
those operations, and the next requested handoff failed the Mission at 11:17.

The fixed supervisor derives its state from durable Mission checkpoints rather than an in-memory or
cumulative counter:

- `lastMeaningfulProgressSequence` and `lastMeaningfulProgressAt` identify the latest durable new
  operation identity, ToolOutput, filesystem evidence, plan, Step, verifier finding, non-handoff
  Codex Turn, or state advancement.
- `noProgressHandoffStreak` increments only when none of those events occurred since the previous
  handoff. Any new ToolOutput resets it to zero even when that output is an ordinary nonzero exit.
- Re-plan escalation requires both a no-progress streak and minimum progress age. Handoff count,
  operation count, Turn count, and Mission runtime are not terminal conditions.
- Reaching the escalation thresholds starts a same-Mission, same-thread `FORCE_REPLAN_TURN` or
  `AUTONOMOUS_CONTINUATION_TURN`. It never transitions the Mission or Step to a terminal state.
- The continuation envelope contains the original goal, bounded operation identities/hashes, last
  authoritative Tool Results, latest verifier gaps, and progress metadata. It does not choose a
  command, path, tool, or technical strategy.

Regression coverage:

- `11:09 and 11:11 style successful operations reset a long no-progress handoff streak`
- `more than eight cumulative handoffs with real progress never fails the Mission`
- `genuine no-progress handoffs escalate prompts without terminal Mission state`
- `real progress after seven handoffs resets the streak and the Mission completes without user follow-up`
