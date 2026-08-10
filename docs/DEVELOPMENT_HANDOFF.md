# Codex ChatGPT Web — Master Development Handoff

> **Purpose:** this is the authoritative development handoff for `aiagent343/codex-chatgpt-web`.
> A new Codex session, developer, or AI agent must be able to read this file and continue development without access to the previous ChatGPT conversations.
>
> **Last consolidated:** 2026-08-10 18:10 +08:00
>
> **Important:** runtime code is the final truth. Several older repository documents (`STATUS.md`, `CURRENT_ISSUES.md`, parts of `README*` and `docs/architecture.md`) describe older architecture states. Where they conflict with this document, inspect current code and tests before acting.

---

# 0. Codex takeover — read this first

If you are Codex taking over this project, do **not** start by redesigning the system. The
architecture, Native Responses continuation fix and Provider v8 OpenAI-identity route have
already been implemented and validated. Sections 4-35 below intentionally preserve chronological
history; when an old section says a now-completed step is still next, this section and the latest
dated decision-log entry are authoritative.

## Immediate operating context

```text
private repository: aiagent343/codex-chatgpt-web
canonical base branch: live
current development branch: agent/dev-handoff-visible-text-ipc
preferred local path: F:\Tools\repos\codex-chatgpt-web
current remote head inspected before the semantic-retry repair:
  b56173b372fb93031639b18dd67fad2c71a6384f
  docs: record repaired natural E2E

current implementation head tested in section 43:
  014d3cdd3fc6d7880adcb9d6c1b9d8303f74691f
  fix(native-relay): canonicalize semantic retry identity

current branch head inspected before the section-44 stability repair:
  137ba326da1d6ccffeed2737bb605d394975ed12
  docs: record semantic retry repair commit

section-44 long-running lifecycle implementation:
  65dfbad
  fix(native-relay): bound long-running lifecycle

section-45 two-button Launcher route switcher:
  32d7f49
  feat(launcher): add two-button model route switcher

section-48 aggregate-provider reliability baseline before the current repair:
  b656af666b5b47d0c5310dad9499aac36cfd817f
  fix: keep native and web models in one Codex picker

section-49 v8 starting source / origin before implementation:
  ccd2807fba3b08e623face6ac1c834d0f5cecb64
  fix: stabilize aggregate OpenAI and WebGPT routing
```

Important recent commits:

```text
bccc1cd1a881c9d7b23d7159cc5fe489cbf24831
  Native continuation request starts a new Web round after function_call_output

3bd638b
  dual-Codex control/test architecture documentation

a5141bdfc70b1e580d786a17c923ca11f52b196f
  named Responses Provider journal v7

11edff034f7c8edd37d00daa13a5721ccc906b73
  full-chain precheck control-plane verification; tested source for the combined E2E

944ab2fab84524f8d7c44509e52d79786e514a57
  combined full-chain evidence documentation; tested source for the natural-task follow-up

fdbab7c40cba0e4cd9ba85aad34efee398e5362d
  documentation of the first red natural-task evidence

63eec4e99cdc75ab2a07d9d277fecec6e987d7de
  strict Native JSON/atomic-shell relay guidance plus opt-in sanitized diagnostics

b56173b372fb93031639b18dd67fad2c71a6384f
  documentation of the repaired natural E2E and current operating truth

014d3cdd3fc6d7880adcb9d6c1b9d8303f74691f
  canonical JSON-object Native retry identity, regression, real replay evidence and updated runbooks
```

The branch and `origin/agent/dev-handoff-visible-text-ipc` were equal at `b56173b` with a clean
worktree before the section-43 repair. Implementation commit `63eec4e` contains the runtime/tests
described in section 42; `b56173b` records that evidence. Section 43 records the later semantic
JSON-object retry repair and its authenticated Windows evidence.

Historical three-platform runtime CI anchor:

```text
GitHub Actions run 31296668705 at 337894b
Windows / Ubuntu / macOS verify-package-smoke: PASS
actionlint: PASS
```

Later local validation and real E2E evidence is recorded in sections 36-37,
`docs/NATIVE_RESPONSES_WINDOWS_E2E_20260809.md` and
`PROVIDER_V7_IMPLEMENTATION_REPORT.md`.

## Current product truth

Already completed and validated:

1. Windows Launcher IPC preserves `responseTextMode="visible-text"`.
2. Native machine JSON bypasses Markdown serialization.
3. Retryable failures and semantically identical JSON request replay remain idempotent for the same
   Native execution key, including retries that reorder JSON object members. Array order and values
   remain identity-bearing.
4. Regression coverage proves that the adapter maps ChatGPT terminal browser failures to structured
   `502 / server_error / upstream_server_error`; the natural run did not prove that the live Codex
   client preserves that presentation.
5. Requests containing `function_call_output` use a new complete-request Native execution key and
   therefore start the required continuation Web round.
6. A real Windows/authenticated Native loop completed:
   `function_call -> Codex local tool -> same call_id function_call_output -> Web continuation -> final`.
7. Provider v8 is implemented in `src/codex-integration.ts`; current journal version is 8. v7 is
   retained as an explicit migration format, not the active architecture.
8. v8 keeps `model_provider="openai"`, sets the built-in provider's `openai_base_url` to the local
   Bridge, and leaves the selected model untouched during installation. This preserves Codex's
   built-in OpenAI identity and existing Desktop task view while the Bridge supplies one combined
   official + `chatgpt-web/*` model catalog.
9. v8 migrates active v7, inactive v7 (including newer unowned fields in the inactive named-provider
   table), and v2-v6 conservatively. Disconnect/uninstall restores the prior route and never owns or
   deletes an inactive `[model_providers.chatgpt_web_http]` table.
10. Historical v7 and current v8 generated configurations have both completed the real Windows loop:
    `function_call -> Codex shell_command -> same call_id function_call_output -> Web continuation
    -> exact final marker`.
11. An opt-in Native diagnostic mode records request-field shapes/keyed fingerprints, bounded raw
    visible-text syntax evidence and exact SSE terminal classification without prompt/tool/result
    content.
12. Real Codex 0.146.1 retry probes sent six byte-semantically identical request bodies for a
    structured failure and six identical bodies for a terminal-less disconnect; no reconnect field
    changed.
13. Native relay guidance now requires strict JSON, one simple Windows inspection command per tool
    round, exact command syntax and authoritative declined-tool handling.
14. A real Windows/authenticated natural inspection task completed four successful local commands,
    preserved every call identity and returned a truthful final summary from real results.
15. Native relay work is now included in Provider health, drain, cancel and shutdown accounting;
    reconnects still detach from HTTP without cancelling the owned browser round.
16. Native replay memory is TTL- and capacity-bounded (10 minutes / 256 entries), renews from the
    most recent replay and never evicts active work merely to admit another request.
17. The old two-button exclusive route switcher is historical. The current Launcher opens on a
    Models page and directs the user to Codex's native model picker; ordinary model selection must
    not disconnect/reconnect the Provider.
18. Launcher startup now reconciles persisted setup state against the real journal-backed route.
    A missing integration clears stale `coreSetupComplete`/restart state instead of waiting forever
    for a model-catalog request that Codex cannot send. Explicit Setup also authorizes the existing
    reversible route-replacement transaction, so an inactive preserved provider table can be
    adopted without manual TOML editing.
19. Under v8, Codex uses its built-in authenticated OpenAI provider identity, so it supplies its
    normal credential to the local `openai_base_url`. The Bridge uses that incoming credential both
    to merge the official catalog and to forward official-model Responses requests.
20. On Windows, Provider startup adopts an enabled WinINET HTTP/HTTPS proxy only when the user has
    not supplied an explicit proxy environment variable. Proxy values are never logged and
    credential-bearing or unsupported proxy URLs are rejected.
21. Every browser-backed model round has a five-minute default deadline, preventing an upstream
    page that remains in an empty generating state from holding a Codex task forever.
22. Effort selection sends trusted arrow keys directly to ChatGPT's semantic slider instead of an
    incidental menu-row ancestor whose key handler is no longer reliable on the current Web UI.
23. A fresh isolated Windows E2E on the section-48 source completed the entire deterministic
    Native loop through `chatgpt-web/medium`, with one browser tab per execution key, matching
    `call_id`, unchanged fixture, and the exact final marker.
24. A fresh v8 isolated real-config migration and authenticated Windows E2E completed with
    `model_provider=openai`, `model=chatgpt-web/medium`, and no model/provider CLI override. The
    browser chose `shell_command`; Codex executed it locally (one Windows sandbox launch failure was
    truthfully returned and retried); the final marker was
    `FULL_CHAIN_E2E_OK:CODEX_WEBGPT_V8_IDENTITY_FIXTURE_20260810`. An authenticated `/v1/models`
    probe returned 11 models: 8 official and 3 Web models.

Remaining boundaries, not open evidence for rolling back the relay:

- ChatGPT Web still renders tool-decision identifiers with raw `\_` Markdown escapes in DOM visible
  text. The conservative parser recovered every captured decision, so no invalid-JSON error reached
  Codex in the repaired runs; the raw upstream text itself is not strict JSON.
- `bun scripts/check.ts` remains intentionally blocked by Codex `read-only + approval=never`. The
  same repaired flow completed when the designated safe check was an allowed read-only `Get-Item`.
  Use a legitimate interactive approval path for package scripts; do not weaken policy in Provider.
- Codex 0.146.1 displays a valid generic `response.failed` 5xx as
  `stream disconnected before completion: <upstream message>` and retries 5 times. Direct Windows
  wire coverage proves the Provider emits `response.failed` with
  `server_error / upstream_server_error / retryable=true / [DONE]`; this prefix is Codex client
  behavior, not missing Provider serialization.
- The section-43 authenticated run reproduced `Something went wrong` twice. Each logical Codex
  request produced one browser start and five cached replays, with all six wire responses carrying
  structured `upstream_server_error`. A separate pair of raw-byte-different but semantically equal
  JSON requests completed and replayed through one trace/Temporary Chat.

Known remaining risk:

- authenticated ChatGPT Web UI is an external upstream dependency;
- at 2026-08-09 23:45 +08:00 the full Codex-generated relay prompt (about 46.4k characters) failed
  twice at the Web UI while a 4.9k-character direct Native probe completed. This is bounded upstream
  evidence, not yet proof that size alone is causal; investigate with a controlled size/content
  matrix before changing context fidelity;
- historical v7 clients could fall back to built-in metadata; the authenticated v8 catalog probe
  returned all 8 official models plus `chatgpt-web/light|medium|high`;
- anonymous `GET /v1/models` currently returns a structured authorization error because native
  model-catalog passthrough needs an incoming official Bearer credential; do not copy credentials
  merely for this optional probe—the real `/v1/responses` loop is green;
- Windows `bun run test` may invoke a temporary Bun shim rejected by durable-runtime safety tests;
  direct `C:\Users\PC\.bun\bin\bun.exe test` at section 44 passed all 453 discovered tests with one
  platform skip.
- Settled Native relay replay state is intentionally in-memory. Graceful drain/cancel/shutdown is
  covered, but a Provider process crash/restart cannot replay a terminal Native decision from the
  previous process. Do not claim crash-spanning exactly-once behavior until a bounded private
  persistence design is implemented and tested.
- The section-44 authenticated precheck reached Temporary Chat but the current Web UI did not open
  a semantic effort menu (`open=false; itemCount=0`). No real request was submitted in that run.
  Treat this as a current Launcher/Web UI compatibility blocker, not evidence against the local
  lifecycle registry tests or reason to retry without a bound.

## Control-plane rule

```text
official OpenAI Codex Desktop = control/development plane
separate isolated codex.exe   = disposable real E2E client
codex-chatgpt-web + Launcher + authenticated Web ChatGPT = system under test
```

Do not switch the development/control Desktop task to `chatgpt-web`. The second Codex is a child
CLI process, not a second Desktop task and not an agent delegated to edit the repository.

## First commands in a new takeover session

```powershell
Set-Location 'F:\Tools\repos\codex-chatgpt-web'
git fetch origin
git switch agent/dev-handoff-visible-text-ipc
git pull --ff-only origin agent/dev-handoff-visible-text-ipc
git status --short
git rev-parse HEAD
Get-Content .\docs\DEVELOPMENT_HANDOFF.md -Raw
Get-Content .\docs\CODEX_OPENAI_TAKEOVER_PROMPT.md -Raw
```

Before changing code, confirm the worktree is clean and record the exact SHA. Preserve any user
changes if it is not clean.

## Current next engineering objective

Section 44 adds the first dedicated long-running lifecycle hardening pass. Native relay activity is
now visible to `/healthz`, prevents graceful shutdown while active, participates in explicit cancel,
and uses a 256-entry replay ceiling with a 10-minute replay TTL. The new registry passed a 5,000
completed-round stress regression and the complete local validation matrix.

Section 45 adds the user-facing route switcher requested for repeated testing. Normal Launcher opens
now land on **Model route** rather than the embedded browser. The current route is explicit, the two
choices are buttons rather than a hidden Settings toggle, and the page always warns that Codex must
be fully restarted after a change. This UI reuses `RuntimeHost.setBridgeEnabled`; do not replace it
with direct TOML editing.

The immediate next objective is to repair or revalidate the authenticated Launcher effort-control
contract against the current ChatGPT Web UI, then run the repository-owned staged stability soak in
`docs/LONG_RUNNING_STABILITY_RUNBOOK.md`. Do not bypass the owned Launcher control channel or use
blind retries. After the Web precheck is green, run the deterministic full-chain marker before the
natural task and before any multi-hour soak.

Latest hardening status (section 43): the execution key now canonicalizes JSON object member order.
The new regression was red before the implementation (`browserStarts=2`) and green after it
(`browserStarts=1`). A real authenticated reordered-request probe also used one trace/browser start,
returned `ORDER_REPLAY_PROBE_OK`, then replayed the same successful decision in 261 ms.

The same isolated run attempted one deterministic Codex marker and one natural Codex task. Both
were stopped by a real ChatGPT Web `Something went wrong` before the first function call. Each
request was nevertheless correctly bounded to one Temporary Chat plus five cached replays. Do not
retry until an accidental success or claim that this specific run proved a full tool continuation;
the full closed loop remains established by sections 40 and 42. The next evidence-driven upstream
investigation is a bounded prompt size/content matrix that preserves complete Codex semantics. Do
not truncate, summarize or delete instructions/tools merely to make the Web UI green.

The combined Provider-v7/native-tool real Windows E2E is complete:

```text
v7-generated isolated config
-> separate real Codex CLI with no model/provider overrides
-> current Provider and authenticated Launcher browser
-> Web ChatGPT function_call
-> Codex CLI executes a safe read-only fixture tool
-> matching function_call_output
-> new Web continuation request
-> exact final marker
```

The executable repeatable manual runbook is:

```text
docs/FULL_CHAIN_E2E_TEST_GUIDE.md
```

Repeat-test Desktop trigger:

```text
CODEX-WEBGPT-V7-FULL-CHAIN-E2E @ F:\Tools\repos\codex-chatgpt-web :: READ docs/FULL_CHAIN_E2E_TEST_GUIDE.md AND EXECUTE THE ISOLATED WINDOWS RUNBOOK
```

The 2026-08-09 combined run produced the expected two unique Native request rounds, one browser turn
for each, and preserved `call_id` continuity. It did not itself force a reconnect; exact-request
replay was already proven separately against the same unchanged runtime and remains covered by
regression tests. Do not incorrectly require a single browser turn for the entire two-round loop.

The historical red natural-task gate in section 41 was diagnosed and a repaired allowed-command
gate passed at `63eec4e`; see section 42. The Provider can now complete a natural multi-round
inspection/read/check/summarize flow while Codex remains the local executor. A package-script check
under `approval=never` is still a legitimate policy blocker rather than a Provider failure.

Another hardening task may be a repository-owned isolated E2E runner, provided it preserves the
same control/test-plane split, exact-target cleanup and credential redaction. Another useful gate is
an interactive approval-aware package-script run. Do not redesign the Provider or normalize Native
execution-key values beyond JSON object-member canonicalization without new contradictory evidence.

If the run returns `Something went wrong`, preserve it as independent Web/browser upstream evidence
and require structured `upstream_server_error` behavior. Do not roll back already-tested IPC,
visible-text, idempotency or v7 fixes without contrary evidence.

---

# 1. Mandatory development-memory protocol

This file is part of the implementation, not optional documentation.

Every project-related development turn must update this handoff before declaring the turn complete.

Record, as applicable:

- user request / decision;
- branch and exact SHA inspected;
- architecture conclusion;
- code changed;
- files changed;
- commits created;
- tests executed and exact pass/fail result;
- runtime/E2E evidence;
- new bugs / risks;
- rejected approaches and why;
- current status;
- exact next action;
- rollback point when a risky change is made.

Required development loop:

```text
1. Read latest DEVELOPMENT_HANDOFF.md
2. Verify repository branch/SHA and working-tree state
3. Read the relevant runtime code, tests, and diagnostics
4. Make the smallest justified change
5. Run the real repository validation commands
6. Record evidence in this document
7. Commit/push
8. Only then announce completion
```

Never treat console text saying `PASS` as success when the underlying process exit code is non-zero.

Never rely only on previous chat history.

---

# 2. User's final product goal

The original goal evolved through several prototypes, but the stable product goal is now clear:

> **Use authenticated Web ChatGPT as the reasoning/model layer behind Codex while Codex remains the native local agent/harness.**

This is **not** a project to let a webpage directly remote-control the computer.

Correct responsibility split:

```text
ChatGPT Web
  - reason over the complete Codex task context
  - decide whether to answer or request a tool
  - return final text or machine-readable tool intent

Codex
  - source of truth for task history
  - workspace and project context
  - file reads/writes
  - Shell / PowerShell
  - apply_patch
  - Git
  - tests
  - approvals
  - sandbox / permission enforcement
  - tool execution
  - feeding real tool results into the next Responses round

Local Provider / Bridge / Relay
  - OpenAI Responses-compatible protocol boundary
  - preserve request semantics
  - model selection / routing
  - browser transport
  - SSE / JSON encoding
  - machine-decision parsing
  - call identity / ordering
  - idempotency / replay
  - lifecycle / cancellation
  - diagnostic logging / redaction
  - reversible Codex configuration
```

The Provider must **not** become a second reasoning agent.

Hard context rule:

```text
no semantic summarization by the Provider
no silent deletion
no silent truncation
no reordering
no rewriting of Codex history/tool results
```

Codex compaction is the authority for semantic context reduction.

---

# 3. Why this architecture was chosen

The project originally came from two related directions:

1. a custom `JdCloud_Codex_Communication_Monitor` / Provider concept;
2. the open-source `codex-chatgpt-web` project that already supplied a strong browser/Responses/Launcher base.

The key realization was that Codex already has the correct local execution harness. Reimplementing a second local agent inside JdCloud would duplicate:

- file permissions;
- command execution;
- approvals;
- task history;
- tool lifecycle;
- workspace boundaries;
- patch application;
- Git operations.

Therefore the correct design became:

```text
Codex <-> Responses-compatible Provider <-> Web ChatGPT
```

rather than:

```text
Web ChatGPT -> custom local agent directly controlling computer
```

The standard Responses model/tool pattern that this project is trying to reproduce is:

```text
Codex sends request including tools
        |
        v
model decides it needs a tool
        |
        v
Provider emits function_call
        |
        v
Codex executes the real tool locally
        |
        v
next request includes function_call_output with the same call_id
        |
        v
model continues reasoning
        |
        +--> another function_call
        or
        +--> final response
```

This is the core non-negotiable architecture.

---

# 4. Historical development timeline from the previous two long conversations

This section intentionally preserves historical decisions and failures so Codex does not repeat them.

## Phase A — JdCloud Communication Monitor prototypes

Earlier program family:

```text
JdCloud_Codex_Communication_Monitor
v0.4.6 -> v0.5.15 era
```

Desired functions included:

- one-click connect Codex;
- local Responses API / Provider endpoint;
- live display of Codex <-> program communication;
- exact protocol fields and message logging;
- switch local provider <-> OpenAI;
- restore Codex to OpenAI button;
- detailed runtime logs for every operation;
- a closed-loop test ending only when `JDCLOUD_AGENT_LOOP_OK` appeared;
- ability to inspect desktop Codex input and Provider exchanges.

Repeated problems in that prototype family included:

- console opened then immediately exited;
- web UI error pages;
- buttons did nothing;
- Codex returned data but UI did not update;
- closed-loop test never showed `JDCLOUD_AGENT_LOOP_OK`;
- launcher PowerShell exceptions and garbled messages;
- port ownership conflicts;
- old service could not be shut down cleanly;
- repeated Windows permission prompts;
- self-check counts such as `7 Response / 3 Call` when a complete flow was expected to be closer to `13 / 13`;
- `恢复 Codex 到 OpenAI` could fail and leave Codex still routed to the local provider;
- Codex could remain in a thinking state after ChatGPT had already ended its turn;
- browser/UI and Provider state could drift after closing and reopening the program.

Important lesson:

> Do not solve these by adding more ad-hoc UI state. The protocol/lifecycle layer must be authoritative and observable.

## Phase B — Provider-first architecture was defined

The design was then reframed as an OpenAI-style Responses service.

Early milestone concept:

```text
P0 request recorder
P1 fake-brain tool loop
P2 generic/local model forwarding
P3 single Web ChatGPT brain
P4 state / safety / recovery
```

The Provider concept was decomposed into responsibilities such as:

```text
api/          /v1/responses /models /health
transport/    lossless request storage/transport
browser/      browser automation
brain/        WebChatGPT adapter
 decision/    strict machine JSON parsing/schema
responses/    Responses objects + SSE
state/        idempotency/call identity/recovery
telemetry/    logs/diagnostics/hashes/redaction
```

The exact source tree later evolved, but these responsibility boundaries remain useful.

Important early requirement that still applies:

```text
Codex request != only the latest user sentence
```

The request may contain:

- instructions;
- complete accumulated input items;
- tool definitions + JSON schemas;
- previous function calls;
- function_call_output items;
- reasoning options;
- metadata / turn identity;
- images / references;
- streaming mode.

The Provider must preserve this contract.

## Phase C — open-source `codex-chatgpt-web` became the implementation base

The upstream project was identified as already containing much of the required infrastructure:

```text
Responses API on loopback
launcher-owned daemon
Browser Worker
embedded authenticated ChatGPT
fresh Temporary Chat per browser turn
full Codex context serialization
image support
streaming
compaction
cancellation
launcher / packaging / diagnostics
```

Historical text-only E2E evidence showed the main model path could work:

```text
CLI:     WEB-CODEX-OK
Desktop: DESKTOP-WEB-OK-2
```

This proved that a complete rewrite was unnecessary.

## Phase D — the original tool architecture mismatch was identified

The upstream architecture originally distinguished roughly:

```text
browser-only
  - Web ChatGPT model path
  - local Codex tools unavailable

full harness
  - Web ChatGPT uses ChatGPT Connector / OpenAI tunnel / MCP
  - Browser response keeps tool lifecycle inside the Web/MCP path
```

A real task requiring local file access exposed the problem:

```text
stream disconnected before completion
connector menu opened but no row named "Codex Native"
```

This showed that the program was trying to make **Web ChatGPT call a connector/MCP path**, rather than returning a native Responses `function_call` to Codex.

Architectural decision:

> Keep optional MCP/full-harness compatibility, but add/drive the native Responses relay so Codex itself executes local tools.

This was the turning point from "browser chat bridge" to "OpenAI Responses model-layer substitute".

## Phase E — clean/dev/donor environment work

Historical Windows experiment directories:

```text
clean  = C:\Users\PC\Downloads\codex-chatgpt-web-clean
donor  = codex-chatgpt-web-sliderfix
dev    = C:\Users\PC\Downloads\codex-chatgpt-web-dev
```

Historical runtime versions:

```text
Bun:      1.3.14
Electron: 41.7.1
Vite dev UI: typically 127.0.0.1:4178
Bridge:      typically 127.0.0.1:17841
```

The effort-slider fix was migrated from donor to dev around:

```text
src/chatgpt-session.ts
src/adapters/chatgpt-web/browser-worker.ts
launcher/electron/browser-host.cjs
```

Root and Launcher typecheck passed.

Historical test pitfalls:

- `node --test` was used on tests expecting Bun's runner and produced `Cannot use test outside of the test runner`;
- `bun test tests/*.test.ts` glob behavior caused false assumptions;
- PowerShell scripts printed success after commands that had already failed;
- `if/else` blocks pasted separately into PowerShell caused misleading errors.

Permanent lesson:

> Trust process exit code + actual test runner output, not decorative script messages.

## Phase F — Electron/network issue on the `F:\Tools` line

An earlier `F:\Tools\repos\codex-chatgpt-web` install attempt had Electron postinstall/network failures:

```text
RequestError: socket connection closed
ECONNREFUSED
node_modules\electron\path.txt missing
```

A later script printing `ELECTRON REPAIR = PASS` was a false positive because `path.txt` / the real executable had not been proven.

This was an environment/download issue, not evidence that application logic was fixed or broken.

Current GitHub CI packaging has since validated Electron/package build paths on Windows, macOS, and Ubuntu, but a local workstation installation should still verify the actual executable before blaming runtime code.

## Phase G — Provider v7 task defined

`PROVIDER_V7_IMPLEMENTATION_TASK.md` defines a major productization migration from the older top-level `openai_base_url` routing to a formal named Responses provider:

```toml
model = "chatgpt-web/high"
model_provider = "chatgpt_web_http"

[model_providers.chatgpt_web_http]
name = "ChatGPT Web HTTP"
base_url = "<routeUrl(config)>"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
supports_standalone_web_search = false
stream_idle_timeout_ms = 300000
```

It also requires:

- journal v7;
- reversible migration from v2-v6;
- exact restoration of previous configuration;
- no hard-coded 17841;
- preserve unrelated provider tables;
- managed feature values:
  - `remote_compaction_v2=false`
  - `multi_agent=true`
  - `multi_agent_v2=false`;
- fail closed on ownership conflicts;
- atomic writes + compensation;
- temporary `CODEX_HOME` only in tests;
- CRLF / mixed line endings / missing-final-newline preservation;
- `PROVIDER_V7_IMPLEMENTATION_REPORT.md` at completion.

**Historical truth at Phase G:** Provider v7 was not implemented at that point. It was later
implemented and validated at commit `a5141bd`; see section 37 and
`PROVIDER_V7_IMPLEMENTATION_REPORT.md`. Current `src/codex-integration.ts` declares journal version
7. This paragraph is retained only to explain the sequence of work.

## Phase H — GitHub became the development middle layer

The workflow was changed to avoid repeated huge ChatGPT file uploads.

Private source repository:

```text
aiagent343/codex-chatgpt-web
```

A public/generated AI-readable mirror also exists:

```text
aiagent343/codex-chatgpt-web-ai-mirror
```

Important branch correction discovered during handoff:

```text
private main != current source at that time
private live = active source
```

The public mirror recorded its source as private `live`, including source commit metadata.

Working rule established with the user:

```text
local run/change/log
 -> git push
 -> user says pushed
 -> ChatGPT reads GitHub code + commits + diagnostics directly
 -> diagnose / patch / repeat
```

Do not ask the user to upload a diagnostic ZIP/TXT if the same diagnostics have already been pushed to GitHub.

Historical HTTPS push experienced connection-reset failures, but GitHub Desktop / mirror flow was subsequently established. Always verify remote SHA rather than assuming push success.

---

# 5. Current source-of-truth hierarchy

Use the following order when documents disagree:

```text
1. current runtime source code
2. current tests
3. current GitHub Actions evidence
4. docs/DEVELOPMENT_HANDOFF.md
5. current diagnostics
6. older STATUS.md / CURRENT_ISSUES.md / README / architecture docs
7. historical PPTs / chats
```

Known stale/conflicting documents on the current branch:

## `STATUS.md`

Still says Provider v7 is blocked on Markdown serialization and visible-text is only planned. That is outdated: the visible-text IPC repair is already implemented and CI-green.

## `CURRENT_ISSUES.md`

Still lists Native machine JSON Markdown serialization as ACTIVE and says reconnect idempotency is resolved in an older form. It predates the discovery that retryable upstream failures could still delete Native relay replay state.

## `docs/architecture.md` and `README*`

These primarily document the upstream browser-only/full-MCP product architecture. The current development branch has added a Native Responses tool-relay path in `src/adapters/chatgpt-web/index.ts` when tools are advertised and the selected mode is not using the old local-tools browser bridge.

Treat those docs as product background, not the sole description of the current development branch.

---

# 6. Current high-level runtime architecture

Current target flow:

```text
Codex CLI / Desktop
        |
        | Responses request including context + tools
        v
Local daemon / Responses bridge
        |
        v
src/adapters/chatgpt-web/index.ts
        |
        | chooses Native tool relay when applicable
        v
ChatGptBrowserWorker
        |
        | Windows launcher host may delegate
        v
LauncherBrowserHelperClient
        |
        | JSON IPC over child process stdin/stdout
        v
browser-helper-main.ts
        |
        v
helper-side BrowserWorker / Playwright
        |
        v
fresh ChatGPT Temporary Chat
        |
        | strict NativeToolDecision machine output
        v
parseNativeToolDecision
        |
        +--> final -> Responses text/final
        |
        +--> tools -> native Responses function_call(s)
                           |
                           v
                        Codex executes
                           |
                           v
                  function_call_output in next request
                           |
                           v
                     Web reasoning continues
```

For non-native-relay modes, the older Markdown/browser stream and optional broker/MCP paths still exist.

---

# 7. Native Responses tool-relay selection

Important file:

```text
src/adapters/chatgpt-web/index.ts
```

Current condition is conceptually:

```text
not compaction
AND selected mode is not old local-tools mode
AND Codex advertised >= 1 tool
=> nativeToolRelay
```

Native relay properties:

- stable execution identity derived from the Codex turn;
- trace ID shaped as `nr-<digest>`;
- one shared browser Promise per execution key;
- `responseTextMode="visible-text"`;
- machine decision parsed by `parseNativeToolDecision`;
- `decision=final` emits final answer;
- `decision=tools` validates requested tools against the active Codex tool registry, then emits Codex tool calls;
- browser/ChatGPT adapter errors should be returned as structured adapter errors, not transport corruption.

---

# 8. Machine-output contract: Markdown vs visible text

Important file:

```text
src/adapters/chatgpt-web/browser-worker.ts
```

Two response modes now matter.

## Human/normal answer

```text
DOM -> Markdown segments -> Turndown/Markdown buffer -> Markdown
```

## Native machine decision

```text
DOM snapshot.visibleText -> raw visible text -> NativeToolDecision parser
```

Machine JSON must not pass through Markdown transformation.

Reason:

Markdown serialization can alter escaping around:

- Windows paths;
- backslashes;
- underscore escapes;
- structural quotes.

Historical symptom:

```text
invalid JSON escape
\_
```

The parser still contains conservative repair logic for historical malformed output, but parser repair is a fallback. The primary architecture must deliver unmodified visible machine text.

---

# 9. Bug A — Windows Launcher IPC dropped `responseTextMode`

## Symptom

Even after `index.ts` requested `visible-text`, Native machine JSON could still arrive after Markdown conversion on Windows Launcher execution.

## Root cause

`BrowserTurn.responseTextMode` existed in the parent worker path but was omitted from Launcher helper IPC.

Broken flow:

```text
index.ts sets visible-text
 -> LauncherBrowserHelperClient drops field
 -> browser-helper-main reconstructs BrowserTurn without it
 -> helper BrowserWorker sees undefined
 -> default Markdown serialization
 -> machine JSON can be corrupted
```

## Repair commits

```text
e10cf35e9dfdce56a56bc165375b4b46ae1576b4
Propagate response text mode through launcher helper IPC

 d86130bdb030070949d2b2a5114d7c289bbb9124
(helper declaration/validation/restoration)

f183656bb8d4100821afe58b9bfad20158aed3e5
functional Launcher IPC test

8da16875efa8510037f16245c278c73c0f82df80
visible-text source contract coverage
```

Current required IPC behavior:

```text
LauncherBrowserHelperClient
  responseTextMode: turn.responseTextMode

browser-helper-main
  accepts only undefined | markdown | visible-text
  restores message.turn.responseTextMode onto BrowserTurn
```

Regression tests prove the field survives real child-process JSON IPC.

---

# 10. Stale Pro harness test discovered during Bug A work

CI initially failed with an old expectation describing Pro as a read-only Web turn with no native tool bridge.

That was test drift, not a request to regress production behavior.

The test was updated to validate the current Native Responses relay contract, including:

- `responseTextMode="visible-text"`;
- native tool-relay prompt contract;
- no legacy `turn_token` / `codex_bind_turn` exposure;
- valid final-decision JSON;
- exact retry replay / one browser start.

Commit:

```text
14fdb1958ff1dd3963fe29f1ed48e7250adf110e
```

Rule:

> Do not change production code back to an obsolete documentation/test architecture simply to satisfy stale wording.

---

# 11. Windows RuntimeHost CI isolation issue

Windows CI then failed because `RuntimeHost.setupCore()` intentionally performs Codex sandbox repair before setup, while GitHub-hosted Windows runners do not have the user's real `codex.exe` installation.

Decision:

- keep production Windows sandbox repair fail-closed;
- isolate/stub the external dependency in the RuntimeHost unit test;
- add explicit test coverage proving that a real sandbox-repair failure blocks setup.

Commit:

```text
c700ac629943e0981902c22891321ba5eb7c944a
```

Do not weaken this production safety property in future CI fixes.

---

# 12. Bug A validation

CI run:

```text
31296219258
head c700ac629943e0981902c22891321ba5eb7c944a
```

Full result:

```text
actionlint PASS
Windows verify/package/smoke PASS
Ubuntu  verify/package/smoke PASS
macOS   verify/package/smoke PASS
```

Therefore Bug A is complete at source/test/CI level.

At that stage a real authenticated Windows E2E was still required. Section 36 records that it later
passed on the user's Windows/authenticated path.

---

# 13. Bug B — one ChatGPT upstream failure produced six Temporary Chats

Baseline diagnostics at:

```text
956b78d2c79a214a7ff46ce3aacb59864e9a222e
Capture ChatGPT browser failure snapshots
```

showed one logical Native trace:

```text
nr-8f9a55450fde
```

with six separate failure snapshot directories / different browser `surfaceId` values.

Typical failure state:

```text
URL: https://chatgpt.com/?temporary-chat=true
error: ChatGPT ended the turn with 'Something went wrong'. Retry the turn.
bodyTextChars: ~74307
visible composer: 1
composer textChars: 0
effort: 高
selectedConnectors: []
```

Codex log ended with behavior such as:

```text
Reconnecting... 5/5
stream disconnected before completion: ChatGPT ended the turn with 'Something went wrong'. Retry the turn.
```

This proved that reconnect handling was amplifying one upstream failure into multiple real Web submissions.

---

# 14. Bug B root cause 1 — retryable failure deleted the replay entry

The Native relay already had:

```text
executionKey
nativeRelayRuns Map
shared Promise
10-minute settled replay TTL
```

but the rejection handler deleted the entry for a retryable `ChatGptWebAdapterError`.

Effect:

```text
first Web turn fails 502
 -> cache deleted
 -> Codex reconnects same logical request
 -> entry absent
 -> new BrowserTurn
 -> new Temporary Chat
 -> repeat
```

TDD/regression test added:

```text
c8c4f8d0b65364df6b810327cfbedccfdeea4493
Test retryable native relay failure idempotency
```

Production repair:

```text
2d2c917a06d89586cec3c1f4ff6bcce3b3f96c66
Keep retryable native relay failures idempotent
```

Current invariant:

```text
same executionKey
 -> exactly one browser Promise
 -> exactly one Web submission
 -> success OR failure stays cached until replay TTL
 -> transport reconnect attaches/replays
```

A true user retry must arrive with a new turn identity/execution key rather than abusing transport reconnect semantics.

---

# 15. Bug B root cause 2 — upstream 502 escaped as transport disconnect

The regular adapter path already emitted `ChatGptWebAdapterError` as a structured error event.

The Native relay path previously let the exception escape.

That made Codex classify the turn as:

```text
stream disconnected before completion
```

instead of an upstream model/browser failure.

The test was deliberately changed first to require structured error behavior.

RED commit:

```text
190fe8da3702a1a81b410a2259a5a1d8a2bc50f1
Expect structured native relay upstream errors
```

RED CI:

```text
31296632384
262 pass
1 fail
```

The one failing test was the intentionally new requirement.

Production GREEN fix:

```text
337894b3c4f4d2cc64681dd39f08af398de490e4
Emit structured native relay upstream errors
```

Expected structured event shape:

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

Non-ChatGPT programming/internal errors still throw rather than being misclassified.

---

# 16. Bug B full CI result

Latest runtime-code CI:

```text
31296668705
head 337894b3c4f4d2cc64681dd39f08af398de490e4
```

Final result:

```text
actionlint                 PASS
Windows installer check    PASS
Windows verify              PASS
Windows package             PASS
Windows smoke               PASS
Ubuntu verify               PASS
Ubuntu package              PASS
Ubuntu smoke                PASS
macOS verify                PASS
macOS package               PASS
macOS smoke                 PASS
```

Therefore Bug B is complete at source/test/CI level.

What remains unknown is whether Web ChatGPT itself will still return `Something went wrong` in the real authenticated workload.

The fix guarantees that if it does, one failure should not create six real Web executions and should not be mislabeled as a broken SSE connection.

---

# 17. Known upstream/browser failure still open

The underlying condition:

```text
ChatGPT ended the turn with 'Something went wrong'. Retry the turn.
```

is still a separate open investigation.

Do not conflate it with:

- JSON escaping;
- Launcher helper IPC;
- Native execution-key idempotency;
- structured adapter error reporting.

Possible investigation dimensions **only after current real E2E**:

- request/context size;
- Temporary Chat page state;
- Web model/effort state;
- account/service transient behavior;
- browser DOM/UI transition;
- submission acceptance timing;
- rate/capacity state;
- whether the failure is correlated with a specific Native tool prompt shape.

Use diagnostics, not speculation.

---

# 18. Diagnostics currently in the repository

Important paths include:

```text
diagnostics/latest/CODEX_WEB_GPT_ERROR_DIAGNOSTIC.txt
diagnostics/history/CODEX_WEB_GPT_ERROR_DIAGNOSTIC_20260809-*.txt
```

Latest historical diagnostic captured six browser failure snapshots under the user's runtime diagnostics directory.

Browser Worker diagnostics are designed to record bounded/sanitized state and critical checkpoints without committing secrets.

When adding diagnostics, preserve the existing security model:

Never commit:

- ChatGPT cookies;
- auth tokens;
- `auth.json`;
- raw Authorization headers;
- browser profile contents;
- Codex databases containing private state;
- unsanitized browser diagnostics;
- SSH/private keys or API secrets.

Preferred useful fields:

```text
request/trace identity
branch / code version
model route
input item count
tool count
payload bytes/hash (not secret raw content in public artifacts)
browser start/replay count
surfaceId count
response mode
DOM stage/checkpoint
call_id/tool name/argument hash
result exit code/output size/hash
duration
structured error code/status/retryable
```

---

# 19. GitHub source and mirror workflow

Private repository is the authoritative source.

Historical public AI mirror:

```text
aiagent343/codex-chatgpt-web-ai-mirror
```

A mirror metadata file previously confirmed:

```text
PRIVATE_SOURCE_BRANCH=live
PRIVATE_SOURCE_COMMIT=956b78d2c79a214a7ff46ce3aacb59864e9a222e
```

Do not edit the generated public mirror as the source of truth. It can be overwritten by the next mirror generation.

Normal future workflow:

```text
Codex modifies current private source branch
 -> run tests / real local E2E
 -> commit/push private repo
 -> GitHub/mirror sync
 -> ChatGPT or next Codex session reads latest source + diagnostics
```

Always verify exact remote SHA after push.

---

# 20. Current branch changes relative to `live`

Development branch is ahead of baseline `live=956b78d...` with the handoff/IPC/test/idempotency/error-contract work.

Important runtime/test files changed during this work include:

```text
src/adapters/chatgpt-web/launcher-helper-client.ts
src/adapters/chatgpt-web/browser-helper-main.ts
src/adapters/chatgpt-web/index.ts
tests/launcher-helper-client.test.ts
tests/native-visible-text-contract.test.ts
tests/chatgpt-web-harness.test.ts
tests/native-relay-error-idempotency.test.ts
launcher/tests/runtime-host.test.cjs
```

Plus:

```text
docs/DEVELOPMENT_HANDOFF.md
```

Before merging PR #1, inspect PR patch and verify that no unrelated generated/public-mirror content was accidentally included.

---

# 21. Provider v7 — historical pre-implementation status

This section records the requirements at the time v7 was still pending. Provider v7 was later
implemented and validated at `a5141bd`; section 37 and `PROVIDER_V7_IMPLEMENTATION_REPORT.md` are
the current evidence.

Task specification:

```text
PROVIDER_V7_IMPLEMENTATION_TASK.md
```

Completion report:

```text
PROVIDER_V7_IMPLEMENTATION_REPORT.md
```

Current Provider v7 state:

```text
SPECIFIED: yes
IMPLEMENTED: yes
VALIDATED: yes
JOURNAL VERSION: 7
COMBINED v7 + NATIVE TOOL E2E: next manual gate
```

The implementation inspected and changed these primary areas:

```text
src/codex-integration.ts
tests/codex-integration.test.ts
src/setup.ts
package.json
PROVIDER_V7_IMPLEMENTATION_TASK.md
```

Do not modify real user `~/.codex/config.toml` during automated tests.

Use temporary `CODEX_HOME` fixtures.

The completed implementation did not fake migration by changing only the journal version number;
explicit v2-v6 types and migration fixtures remain covered.

---

# 22. Real Windows E2E — historical procedure, completed

The procedure below is retained as the plan that produced the evidence in section 36 and
`docs/NATIVE_RESPONSES_WINDOWS_E2E_20260809.md`. It is no longer the current next task. The current
combined v7/tool-loop runbook is `docs/FULL_CHAIN_E2E_TEST_GUIDE.md`.

## A. Sync current branch locally

```powershell
Set-Location 'F:\Tools\repos\codex-chatgpt-web'
git fetch origin
git switch agent/dev-handoff-visible-text-ipc
git pull --ff-only origin agent/dev-handoff-visible-text-ipc
git status --short
git rev-parse HEAD
```

Record exact SHA.

## B. Build/verify current source locally before E2E

Use repository-defined commands, currently including:

```powershell
bun --version
bun run typecheck
bun test ./tests/native-visible-text-contract.test.ts
bun test ./tests/launcher-helper-client.test.ts
bun test ./tests/native-relay-error-idempotency.test.ts
bun test ./tests/native-tool-decision.test.ts
bun run verify
```

Do not proceed past a real non-zero validation failure without recording it.

## C. Run authenticated browser/Launcher chain

Use the current Launcher's normal local workflow rather than inventing a second browser process.

Verify the ChatGPT authenticated session is valid and the intended Web model is selected.

## D. Use a tool-requiring test task

The task must genuinely require at least one Codex local tool, for example a safe read-only repository inspection followed by a final answer.

Then a second controlled task can exercise a harmless write/test loop if read-only succeeds.

## E. Collect evidence

For one logical Native trace verify:

```text
native Responses tool relay start = 1
native Responses tool relay replay >= 0 allowed
unique browser Temporary Chat surfaceId = 1
```

Search logs for absence/presence of:

```text
invalid JSON escape
Reconnecting... 5/5
stream disconnected before completion
Something went wrong
upstream_server_error
function_call
function_call_output
```

## F. Passing outcomes

### Success path

```text
Browser start 1
 -> ChatGPT machine decision requests tool
 -> Codex receives native function_call
 -> Codex executes real tool
 -> next request contains matching function_call_output
 -> Web model continues
 -> final answer
```

### Upstream-error path

It is acceptable for the Web service to still fail during investigation if the adapter behavior is correct:

```text
Browser start 1
 -> ChatGPT terminal 502
 -> structured upstream_server_error returned
 -> same logical reconnect does NOT start browser again
```

## G. Required E2E report

Commit a sanitized E2E report/log summary to the development branch containing:

```text
code SHA
Windows version
Bun version
Launcher/runtime version if available
model route
test task description
trace ID
browser-start count
replay count
unique surface count
tool-call count
tool-output count
final outcome
error type/code if any
paths to sanitized diagnostics
```

Do not include private prompt contents unless necessary and explicitly sanitized.

---

# 23. Historical development sequence after the first real E2E

Steps 1 and 3 below are complete. This sequence is retained for decision history. Use section 0 and
`docs/FULL_CHAIN_E2E_TEST_GUIDE.md` for the current next action.

## Step 1 — Real E2E of current Native relay fixes

Goal:

```text
prove or disprove the two repaired failure classes on the real Windows/authenticated path
```

## Step 2 — If `Something went wrong` remains, isolate the upstream/browser cause

Do not reopen already-proven IPC/idempotency fixes without evidence.

Prefer a matrix of controlled tests:

```text
small context vs large context
text-only vs tool-advertised
read-only tool vs write-capable task
effort/model route
fresh Temporary Chat each true turn
```

## Step 3 — Provider v7

Only after runtime path is sufficiently stable.

Implement exactly to `PROVIDER_V7_IMPLEMENTATION_TASK.md` with tests first/alongside implementation.

## Step 4 — documentation convergence

After runtime/Provider architecture is stable, update stale:

```text
STATUS.md
CURRENT_ISSUES.md
README.md
README.zh-CN.md
docs/architecture.md
```

Do this from runtime truth, not from historical descriptions.

## Step 5 — merge PR #1 to `live`

Merge only when:

- real Windows E2E has a recorded result;
- no critical unresolved regression exists;
- CI is green on the final head;
- PR diff has been reviewed;
- rollback branch exists.

---

# 24. Development and safety rules Codex must follow

1. **Do not use destructive Git commands casually.** No `git reset --hard`, `git clean -fdx`, or forced rewrite of `live` as a normal development step.
2. **Do not modify real user Codex configuration in tests.** Use temporary `CODEX_HOME`.
3. **Do not expose secrets in logs or Git.**
4. **Do not bypass Codex approvals/sandbox by moving command execution into the Provider.**
5. **Do not add lossy context summarization inside the Provider.**
6. **Do not make parser repair more aggressive as the first solution to transport corruption.** Fix the transport/source contract first.
7. **Do not create a new Temporary Chat on a transport reconnect of the same logical request.**
8. **Do not turn a model/browser error into a fake network disconnect.** Preserve structured error semantics.
9. **Do not declare success from targeted tests alone when full `bun run verify`/packaging/smoke is required.**
10. **Prefer small commits with one reason each.** Keep diagnostics/test changes separable from production logic.
11. **Keep Browser/Provider behavior fail-closed on unknown tools, malformed machine decisions, ownership conflicts, or ambiguous state.**
12. **Preserve unrelated Codex providers/config entries byte-for-byte where the integration contract requires it.**
13. **Never edit the public mirror as canonical source.**
14. **After every project session, update this handoff.**

---

# 25. Historical architectural ideas that should not be blindly reintroduced

## Web page directly runs PowerShell/files

Rejected as the main architecture. Codex already provides the correct execution/security layer.

## MCP/Connector as mandatory tool path for Plus

Rejected as the core solution because it made tool ability depend on ChatGPT workspace/connector capabilities and previously failed when `Codex Native` was unavailable.

MCP/full harness may remain an optional product mode, but the native Responses Provider path must work independently.

## Provider as a second autonomous agent

Rejected. The Provider translates protocol and maintains transport/state; it should not independently decide project actions.

## Silent context summarization to fit Web limits

Rejected. Use Codex compaction / explicit failure boundaries, not hidden semantic loss.

## Retrying the same request by resubmitting to Web ChatGPT

Rejected for same execution identity because it can duplicate side-effectful tool decisions and consume multiple Web turns.

## Weakening Windows setup security just to make CI pass

Rejected. Unit tests must isolate external `codex.exe`; production sandbox repair remains fail-closed.

---

# 26. Historical environment / recovery references

These may be useful for archaeology, but do not automatically treat them as current source:

```text
C:\Users\PC\Downloads\codex-chatgpt-web-clean
C:\Users\PC\Downloads\codex-chatgpt-web-dev
C:\Users\PC\Downloads\codex-chatgpt-web-sliderfix
C:\Users\PC\Downloads\codex-chatgpt-web-productize-20260808-193208
F:\Tools\repos\codex-chatgpt-web
```

Historical backup/freeze work also preserved the user's Codex config and old `.codex-chatgpt-web` state before experiments.

If troubleshooting local startup, first establish one unique runtime environment and check old port/process ownership before touching code.

Historical ports:

```text
4178  Launcher/Vite dev UI
17841 local Responses bridge typical port
```

Provider v7 explicitly requires using `routeUrl(config)` rather than hard-coding 17841.

---

# 27. Repository backup and rollback policy

The user explicitly requires a rollback point before Codex continues development.

Two GitHub backup stages are used for this handoff.

## Backup A — before master handoff rewrite

Created from the exact development head that existed when the user requested this full takeover handoff:

```text
branch: backup/pre-codex-handoff-20260809-1333
source SHA: b63cd57e310ce8edb7bca03a8a0b4ee49938cad5
```

This preserves the program and earlier handoff exactly as they existed before this master rewrite.

## Backup B — Codex-ready final snapshot

After this master handoff commit is created, create:

```text
backup/codex-ready-20260809-1333
```

from the exact final development SHA containing this document.

That branch is the preferred rollback point if later Codex development fails.

### Rollback procedure

Do not force-reset `live` first.

Safer recovery sequence:

```powershell
git fetch origin
git switch -c recovery/codex-ready origin/backup/codex-ready-20260809-1333
bun run verify
```

Once the snapshot is verified, decide whether to open a recovery PR back to `live` or create a new development branch from it.

Do not continue normal development directly on the backup branch.

---

# 28. Key historical evidence / artifacts

Useful previous-conversation artifacts include:

```text
Codex集成ChatGPT方法_完整对话总结_20260809.pptx
Codex_Web_GPT_Responses原生工具闭环_问题分析与改造方案_详细版.pptx
JdCloud_OpenAI式链路_网页ChatGPT推理层替换_完整架构.pptx
JdCloud_Codex_Provider_方案详解.pptx
PROVIDER_V7_CODEX_RUN_V23.log
```

Repository-side evidence includes:

```text
PROVIDER_V7_IMPLEMENTATION_TASK.md
PROVIDER_V7_FIRST_RECONNECT_DIAG.txt
PROVIDER_PRODUCTIZATION_FULL_SOURCE.txt
LAUNCHER_PRODUCTIZATION_CODE_CONTEXT.txt
LAUNCHER_PRODUCTIZATION_INVENTORY.txt
NATIVE_TOOL_DECISION_CURRENT_SOURCE.txt
diagnostics/latest/CODEX_WEB_GPT_ERROR_DIAGNOSTIC.txt
```

Historical task diagnostic zip from the older JdCloud monitor phase:

```text
JdCloud_诊断包_v0.5.14_20260807-104342_20260807-103426-pid62632-a53846(1).zip
```

A previous task on:

```text
F:\onedrive\桌面\MT5_AI_自动迭代器_运行包 - 副本
```

ran two loops successfully, then ChatGPT ended while Codex remained `thinking`. That failure helped motivate strict separation of model completion, Responses stream completion, and Codex tool/turn lifecycle.

---

# 29. Known milestone interpretation

Historical milestone language should be interpreted carefully:

```text
P0 request recorder              achieved historically
P1 fake-brain tool loop          achieved historically
text Web Responses path          achieved historically
native Responses tool path       implemented and tested in current architecture
Windows visible-text IPC         fixed + CI green
retryable failure idempotency    fixed + CI green
structured Native upstream error fixed + CI green
real authenticated Native E2E    passed before v7 (section 36)
Provider v7                      implemented + validated at a5141bd
combined v7 + native tool E2E    passed at tested source 11edff0
full final product stability     NOT yet declared
```

The pre-v7 Native loop, the v7 text route and the combined v7/native-tool run now each have separate
evidence. Do not collapse them into one undifferentiated claim.

---

# 30. Definition of done for the overall project

The project is not done merely when the Launcher opens or text can be exchanged.

A production-quality completion requires all of the following:

## Protocol integrity

- complete relevant Codex Responses semantics preserved;
- tools/schema/history/function outputs not silently lost;
- stable call IDs and event ordering;
- correct JSON + SSE behavior;
- compaction compatibility.

## Native tool loop

- Web ChatGPT requests real Codex function calls;
- Codex executes local tools;
- results return under the correct call identity;
- multiple tool rounds work;
- no duplicate side effects on retry.

## Browser reliability

- authenticated session handling stable;
- Temporary Chat lifecycle understood;
- UI changes fail explicitly;
- one logical execution does not multiply browser submissions;
- cancellation and closed pages terminate safely.

## Windows Launcher reliability

- helper IPC preserves semantic BrowserTurn fields;
- setup/upgrade/uninstall rollback works;
- sandbox safety stays fail-closed;
- no stale process/port ambiguity.

## Provider productization

- journal v7 implemented;
- exact reversible Codex routing;
- other provider tables untouched;
- models cache correctly invalidated;
- no real config corruption during tests.

## Observability

- detailed sanitized logs;
- request/trace/call identity;
- error classification;
- diagnostics sufficient to distinguish Provider, browser, ChatGPT Web, Codex, and local tool failures.

## Recovery

- backup/recovery branch available;
- source and config changes reversible;
- failures stop in a known state.

---

# 31. Exact first task for the next Codex session

After reading this document, Codex should execute the following engineering mission unless the user gives a newer instruction:

```text
MISSION: Run the isolated Provider-v7 + Native-tool full-chain Windows E2E.

1. Remain on official OpenAI in the development Codex Desktop task.
2. Verify branch/SHA and preserve any dirty worktree changes.
3. Read docs/FULL_CHAIN_E2E_TEST_GUIDE.md completely.
4. Create disposable Codex/Provider homes, a read-only fixture and a free loopback port.
5. Use current Setup to generate the journal-v7 named-provider config in isolation.
6. Start the current Provider against the already authenticated Launcher browser.
7. Launch a separate real codex.exe exec process with the isolated v7 config and no model/provider
   override.
8. Require a shell_command fixture read and prove:
   function_call -> Codex execution -> same call_id function_call_output -> Web continuation ->
   FULL_CHAIN_E2E_OK marker.
9. Verify one browser start per unique request/execution key and no additional start for exact replay.
10. Classify Something went wrong as Web/browser upstream evidence and require structured
    upstream_server_error behavior.
11. Stop only test processes, release the port and remove only the verified disposable root.
12. Record sanitized evidence in this handoff if the user requests the run result to be preserved.
```

---

# 32. Conversation / decision log

## 2026-08-09 — previous long-conversation consolidation

Recovered history established that the project had moved from JdCloud monitor/UI troubleshooting into a Provider-first architecture. The decisive principle was that Web ChatGPT is the reasoning layer, Codex is the execution harness, and the Provider preserves the Responses contract.

The historical clean/dev/donor workflow, Electron/runner false positives, port uniqueness requirement, Provider v7 specification, and raw JSON diagnostics were preserved as lessons rather than blindly retained as current blockers.

## 2026-08-09 — GitHub continuity workflow

GitHub became the persistent source/middle layer. The active source branch was corrected from assumed `main` to `live`, with a generated public mirror available for AI reading. The workflow was standardized around push -> inspect GitHub code/logs -> modify -> test -> push.

## 2026-08-09 — current development conversation

Work on branch `agent/dev-handoff-visible-text-ipc` completed:

- Windows Launcher `responseTextMode` propagation;
- helper-side validation/restoration;
- functional IPC coverage;
- native visible-text contract coverage;
- stale Native/Pro harness test correction;
- Windows RuntimeHost test isolation without weakening production sandbox safety;
- retryable Native failure idempotency;
- structured Native `ChatGptWebAdapterError` emission;
- full green CI on Windows/Ubuntu/macOS for runtime commit `337894b...`.

The remaining immediate work was narrowed to real authenticated Windows E2E and, after that, Provider v7 / any still-reproducible `Something went wrong` investigation.

## 2026-08-09 13:33 +08:00 — full Codex takeover preparation

User requested a comprehensive review of the previous two conversations plus the current conversation, an expanded Codex-readable handoff, and a rollback backup before handing development to Codex.

Actions:

- recovered historical conversation summaries and previous architecture artifacts;
- reconciled them against current GitHub source/tests/CI;
- explicitly identified stale repository docs;
- confirmed Provider v7 is still journal v6 in current code and is not yet implemented;
- confirmed CI run `31296668705` is fully green including Windows smoke;
- created pre-rewrite backup branch:
  `backup/pre-codex-handoff-20260809-1333` at `b63cd57e310ce8edb7bca03a8a0b4ee49938cad5`;
- rewrote this master handoff for direct Codex continuation;
- required creation of final backup branch `backup/codex-ready-20260809-1333` from this handoff commit before the user is told the handoff is complete.

---

# 33. Final reminder to the next developer/AI

Do not restart the architecture debate from zero.

The project already has a tested direction:

```text
Web ChatGPT = model/reasoning
Codex = local agent/harness
Bridge = Responses protocol/state/browser adapter
```

The most important engineering discipline now is **evidence-preserving incremental work**:

```text
one change
 -> one explicit reason
 -> one regression test
 -> full validation where required
 -> real E2E when behavior depends on authenticated Web UI
 -> update handoff
 -> commit/push
```

If a future change breaks the chain, use the `backup/codex-ready-20260809-1333` snapshot rather than reconstructing state from chat history.

---

# 34. Official OpenAI Codex takeover / control-plane transition

## 2026-08-09 13:44 +08:00

### User request

The user requested that Codex be restored to the official OpenAI route and then take over continued development of this repository. The user also requested a reusable takeover keyword/prompt so a fresh Codex session can immediately continue from the current project state.

### Control-plane decision

The Codex session used to **develop and repair** this repository should use the official OpenAI provider rather than the `chatgpt-web/*` provider that the repository itself is modifying.

Reason:

```text
control/development plane = known-good official OpenAI Codex
system under test         = codex-chatgpt-web Web Provider
```

This avoids a circular failure mode in which the developer agent depends on the same experimental Provider it is trying to repair.

When practical, real Provider E2E should be launched as an isolated test process / isolated `CODEX_HOME` rather than making the active development/control session depend on the experimental route. If an isolated real E2E is not practical, treat route switching as an explicit test step and preserve a known-good OpenAI recovery path first.

### Verified safe restore mechanism

Current repository source explicitly exposes:

```text
codex-chatgpt-web route status
codex-chatgpt-web route connect
codex-chatgpt-web route disconnect
```

In `src/cli.ts`, `route disconnect` calls `deactivateCodexIntegration()`.

Current `src/codex-integration.ts` shows that `deactivateCodexIntegration()`:

- reads the integration journal;
- verifies the journal belongs to the active Codex config;
- verifies managed route/features still match what this installation owns;
- fails closed if the managed configuration has drifted;
- restores the pre-install route from the journal;
- restores managed feature values for supported journal versions;
- writes the journal back with `active=false` so the route can later be reconnected;
- invalidates `models_cache.json`.

Therefore the preferred local restoration path is **not manual TOML surgery**. First use the project's reversible route-disconnect operation.

Recommended external PowerShell sequence:

```powershell
$repo = 'F:\Tools\repos\codex-chatgpt-web'
$codexConfig = Join-Path $env:USERPROFILE '.codex\config.toml'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'

Set-Location $repo
Copy-Item -LiteralPath $codexConfig -Destination "$codexConfig.before-openai-$stamp" -Force

bun src/cli.ts route status
if ($LASTEXITCODE -ne 0) { throw 'route status failed' }

bun src/cli.ts route disconnect
if ($LASTEXITCODE -ne 0) { throw 'route disconnect failed; do not manually overwrite config yet' }

bun src/cli.ts route status
if ($LASTEXITCODE -ne 0) { throw 'route status after disconnect failed' }

Get-Content -LiteralPath $codexConfig -Raw
```

Expected route status after a successful disconnect:

```text
installed: true
active: false
errors: []
```

The local restore is not considered complete until the user actually executes the commands and confirms the result.

After disconnect, completely restart Codex and select an official OpenAI model. For difficult development work, the intended control model is official GPT-5.6 Sol (or another current official OpenAI model if the account/model picker dictates otherwise).

### Takeover prompt created

Created repository file:

```text
docs/CODEX_OPENAI_TAKEOVER_PROMPT.md
```

Creation commit:

```text
3832e680785c06e78600ab004eb1bd4b670070e3
```

The prompt instructs the next Codex session to:

- remain on the official OpenAI control plane;
- enter `F:\Tools\repos\codex-chatgpt-web`;
- sync `agent/dev-handoff-visible-text-ipc`;
- read this master handoff completely;
- preserve the established architecture;
- run the real Windows Native Responses E2E before Provider v7;
- update this handoff at the end of every development session;
- use the existing rollback branch instead of reconstructing state from memory.

### Current development state

No runtime behavior was changed in this transition turn.

Runtime code remains based on:

```text
337894b3c4f4d2cc64681dd39f08af398de490e4
```

The only repository changes in this transition are documentation/takeover-control changes.

### Historical next action, now completed

1. User runs the reversible PowerShell route-disconnect sequence outside the Codex session being switched.
2. Confirm `route status` reports `active=false` with no errors.
3. Restart Codex and select official OpenAI GPT-5.6 Sol or another official OpenAI model available to the account.
4. Start a fresh Codex development session.
5. Give it the takeover keyword/prompt from `docs/CODEX_OPENAI_TAKEOVER_PROMPT.md`.
6. Codex reads this handoff and proceeds with the real Windows E2E mission before Provider v7.
7. If route disconnect fails closed, do not blindly edit `config.toml`; preserve the output and diagnose the journal/config ownership mismatch first.

---

# 35. OpenAI control-plane restoration completed successfully

## 2026-08-09 14:02 +08:00

The user executed the recovery procedure from a separate Administrator PowerShell session and supplied the complete console log.

### What the first failure revealed

Before the successful recovery, `route status` showed an ownership mismatch: the v6 integration journal still expected the older managed `openai_base_url=http://127.0.0.1:17841/v1` route, while the user's live Codex config had already moved to the newer `model_provider="chatgpt_web_http"` style. The existing fail-closed behavior correctly refused to overwrite the newer configuration.

### Recovery procedure used

A full backup was created at:

```text
C:\Users\PC\.codex\OPENAI_RESTORE_20260809-140135
```

The recovery then:

1. read journal version 6 and confirmed its expected route;
2. temporarily reconstructed the journal-owned legacy route state;
3. verified `route status` returned no errors;
4. ran the project's own `route disconnect`, which returned:

```text
changed: true
active: false
```

5. verified disconnected state:

```text
installed: true
active: false
errors: []
```

6. ran `uninstallCodexIntegration()`, which returned `changed: true` and removed the stale journal ownership;
7. explicitly set official OpenAI control-plane routing;
8. removed the stale models cache.

### Final verified Codex configuration

The console log showed the final top-level routing values as exactly:

```toml
model = "gpt-5.6-sol"
model_provider = "openai"
```

The validation search did **not** show a remaining top-level `openai_base_url` or `model_catalog_json` assignment.

Final bridge route status was:

```json
{
  "installed": false,
  "active": false,
  "errors": []
}
```

Therefore the development/control Codex is now restored to the official OpenAI provider and the old Web Provider integration journal is no longer installed.

### Important distinction for future Codex development

A `[model_providers.chatgpt_web_http]` table may remain in `config.toml` as an inactive provider definition. That is not the active route when the top-level setting is:

```toml
model_provider = "openai"
```

Do not delete unrelated provider definitions merely to prove OpenAI is active.

### Next action now

The local control-plane restoration step is complete. The user should:

1. completely exit/restart Codex so the model catalog/config is reloaded;
2. start a fresh Codex development conversation using official OpenAI GPT-5.6 Sol;
3. provide the takeover keyword/prompt in `docs/CODEX_OPENAI_TAKEOVER_PROMPT.md`;
4. let Codex sync `agent/dev-handoff-visible-text-ipc`, read this handoff, and begin the real Windows/authenticated Native Responses E2E mission;
5. keep the active developer Codex on official OpenAI while launching `codex-chatgpt-web` only as the system under test whenever practical.

---

# 36. Official Codex takeover: real Windows Native Responses E2E and continuation idempotency fix

## 2026-08-09 15:05 +08:00

The official OpenAI Codex development session completed the required real Windows + authenticated ChatGPT Web Native Responses E2E before starting Provider v7.

Detailed sanitized evidence is recorded in:

```text
docs/NATIVE_RESPONSES_WINDOWS_E2E_20260809.md
```

### Takeover baseline

```text
branch: agent/dev-handoff-visible-text-ipc
base SHA before this change: 1b457ca7e0ff6987100e22c9a5df7ff83f262a58
official control route: installed=false, active=false, errors=[]
```

The real E2E used isolated temporary Codex and Provider homes and the current repository source. It did not modify the real user `~/.codex/config.toml` and did not make the development/control session depend on `chatgpt-web`.

### Initial real E2E failure and evidence

The first real run successfully reached:

```text
Web ChatGPT function_call
-> Codex local shell execution
-> function_call_output
```

Machine JSON was valid, the Windows path was correctly escaped, one browser trace was created, and one `call_id` was used. The failure occurred after tool output: the Provider replayed the same completed `function_call` indefinitely instead of starting the continuation model round.

Root cause:

```text
Native relay cache key = chatGptTurnExecutionKey(parsed)
```

That key is deliberately stable across one logical Codex turn for the ordinary MCP/browser-session path. It therefore could not distinguish an exact transport retry from a new Native Responses request containing `function_call_output`.

### Minimal fix

Added `chatGptNativeRelayExecutionKey(parsed)`, which hashes the complete Native Responses request body under the native thread/turn identity. The Native relay now uses that key while the ordinary turn/session key remains unchanged.

Behavior after the change:

```text
exact request retry                         -> replay one existing browser Promise
request plus new function_call_output       -> start one new continuation browser round
```

Files changed:

```text
src/adapters/chatgpt-web/turn-execution.ts
src/adapters/chatgpt-web/index.ts
tests/native-relay-error-idempotency.test.ts
docs/NATIVE_RESPONSES_WINDOWS_E2E_20260809.md
docs/DEVELOPMENT_HANDOFF.md
```

The new regression test first failed against the old implementation because the continuation did not create a second browser round. It now proves both boundaries: exact replay per round and one new round after `function_call_output`.

### Real E2E result after the fix

The complete native loop passed:

```text
function_call(shell_command)
-> Codex executed the requested local file read
-> function_call_output used the original call_id
-> Web ChatGPT continued in a second browser round
-> E2E_NATIVE_OK:NATIVE TOOL DECISION CURRENT SOURCE
```

The first and continuation requests each produced exactly one completed browser trace. A separate real exact-request replay submitted the same serialized Responses request twice and produced only one browser trace / Temporary Chat.

The isolated persisted state and logs contained no:

```text
invalid JSON escape
stream disconnected
Something went wrong
upstream_server_error
```

The real service did not encounter an upstream `Something went wrong` event, so there was no live failure to classify. Existing regression coverage still verifies its structured retryable HTTP 502 / `server_error` / `upstream_server_error` mapping and idempotent failed-request replay.

### Validation

```text
root typecheck                                      PASS
targeted Native relay/harness/visible-text tests   45 pass / 0 fail
all root tests with durable Bun                    264 pass / 0 fail
Launcher typecheck                                 PASS
Launcher Node tests                                166 pass / 0 fail / 1 skip
Launcher renderer build                            PASS
standalone runtime bundle                          PASS
third-party notices                                PASS (110 packages)
relocatable smoke                                  RELOCATABLE_RUNTIME_SMOKE_OK
git diff --check                                   PASS
real authenticated Native Responses E2E            PASS
real exact-request replay E2E                       PASS (one browser start)
```

Local `bun run verify` still inherits Bun's temporary nested-script shim on this workstation, which is intentionally rejected by the durable-runtime safety tests. Equivalent stages were run explicitly with the installed Bun 1.3.14 executable and the bundled real Node runtime and passed.

### Historical next action, now completed

The required real Native Responses E2E gate became green at this point. Provider v7 was then
implemented and validated in section 37. Do not repeat that already-completed step; use section 0
for the current combined full-chain gate.

---

# 37. Provider v7 named Responses integration implemented and validated

## 2026-08-09 15:38 +08:00

Provider v7 is now implemented from the existing journal v6 code after the real Native Responses E2E gate passed.

Full implementation and validation details are recorded in:

```text
PROVIDER_V7_IMPLEMENTATION_REPORT.md
```

### Runtime configuration

The managed active Codex route is now:

```toml
model = "chatgpt-web/high"
model_provider = "chatgpt_web_http"

[model_providers.chatgpt_web_http]
name = "ChatGPT Web HTTP"
base_url = "<routeUrl(config)>"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
supports_standalone_web_search = false
stream_idle_timeout_ms = 300000
```

No top-level `openai_base_url` or `model_catalog_json` remains while the route is active.

### Journal and restoration design

- Current journal version is 7.
- v2-v6 remain explicit legacy types with their original verification/restoration semantics.
- v7 records the previous model, model provider, legacy route/catalog assignments, exact target provider table, three managed feature baselines, active state, config path, managed base URL, and text format.
- Existing `[model_providers.chatgpt_web_http]` configuration requires explicit replacement and is restored byte-for-byte.
- Unrelated providers such as `jdcloud_local` survive install/uninstall unchanged.
- Repeated install with a new port changes only the managed provider `base_url`; the pre-install baseline remains unchanged.
- Disconnect, reconnect, uninstall, config-path identity, atomic writes, compensation, cache invalidation, mixed line endings, missing final newline, and fail-closed ownership checks remain covered.

### Legacy migration

Legacy migration now:

```text
verify legacy v2-v6 state with original semantics
-> reconstruct or accept the verified restored baseline in memory
-> install formal v7 provider on that baseline
-> transactionally write config + v7 journal
```

Regression fixtures cover active v6, inactive v6, active v5, active v4, and v2 static-catalog migration.

### Validation result

```text
typecheck                                      PASS
Provider v7 integration tests                 35 pass / 0 fail
all root tests with durable installed Bun     272 pass / 0 fail
Launcher typecheck                            PASS
Launcher Node tests                           166 pass / 0 fail / 1 skip
Launcher renderer build                       PASS
standalone runtime bundle                     PASS
third-party notices                           PASS (110 packages)
relocatable runtime smoke                     RELOCATABLE_RUNTIME_SMOKE_OK
real v7 named-provider Codex E2E               PASS: PROVIDER_V7_E2E_OK
real isolated disconnect/reconnect             PASS
```

The repository's `bun run test` wrapper still fails six durable-runtime tests because Windows Bun executes the nested script through a temporary `bun-node-*` shim. Running the same test files directly with the installed Bun passes all 272 tests.

### Real E2E isolation

The E2E used repository-local ignored temporary Codex/Provider homes and the authenticated Launcher browser. Codex CLI used the v7-generated configuration directly, with no model/provider command-line override. The real user `~/.codex/config.toml` was not modified. The isolated port was released and temporary directories were removed afterward.

### Remaining known risk

Codex CLI reports fallback metadata for the custom `chatgpt-web/high` model because Provider v7 intentionally removes `model_catalog_json`. The real named-provider request still completed successfully. Authenticated ChatGPT Web UI behavior remains an external upstream dependency.

### Historical next action, now completed

The Provider v7 implementation was committed and pushed as `a5141bd`, and the local/remote branch
heads were verified equal. The combined v7/native-tool test named here later passed at tested source
`11edff0`; see section 40. Do not switch the development/control Codex away from the official
OpenAI provider.

---

# 38. Full-chain manual test handoff and copyable triggers

## 2026-08-09 16:04 +08:00

### User request

The user asked for the development handoff to be detailed enough that any new developer or Codex
session can continue without the previous conversation. The user also intends to send a keyword to
the official OpenAI Codex Desktop to test the complete chain, and requested a separate copyable
keyword/prompt for a normal ChatGPT Web conversation to guide the human through that test.

### Baseline inspected

```text
branch: agent/dev-handoff-visible-text-ipc
HEAD before documentation changes: a5141bdfc70b1e580d786a17c923ca11f52b196f
origin branch before documentation changes: a5141bdfc70b1e580d786a17c923ca11f52b196f
working tree before documentation changes: clean
Codex CLI observed: 0.146.1
```

The current master handoff, official takeover prompt, dual-Codex architecture, Native Windows E2E
report, Provider v7 task and Provider v7 report were read in full before editing.

### Documentation changes

Created:

```text
docs/FULL_CHAIN_E2E_TEST_GUIDE.md
```

Updated:

```text
docs/DEVELOPMENT_HANDOFF.md
docs/CODEX_OPENAI_TAKEOVER_PROMPT.md
docs/DUAL_CODEX_TEST_ARCHITECTURE.md
```

The new guide defines:

- the exact control/test-plane split;
- current completed and still-unproven milestones;
- isolated homes/port/fixture requirements;
- v7 generated-config checks;
- separate real Codex CLI invocation constraints;
- the safe read-only marker task;
- per-request browser-start and replay semantics;
- `call_id`/continuation evidence requirements;
- failure-boundary classification;
- cleanup and secret-redaction rules;
- a copyable Desktop trigger;
- a self-contained Web ChatGPT human-guide prompt.

The official OpenAI configuration and function-calling documentation was checked while writing the
guide. Those references support the Codex custom-provider and Responses `call_id` contracts only;
they do not certify this unofficial ChatGPT Web browser automation.

### Copyable Desktop trigger

```text
CODEX-WEBGPT-V7-FULL-CHAIN-E2E @ F:\Tools\repos\codex-chatgpt-web :: READ docs/FULL_CHAIN_E2E_TEST_GUIDE.md AND EXECUTE THE ISOLATED WINDOWS RUNBOOK
```

### Copyable Web ChatGPT guide package

The Web keyword is:

```text
CHATGPT-WEB-GUIDE-CODEX-WEBGPT-V7-FULL-CHAIN-E2E
```

A bare keyword is intentionally not claimed to be globally discoverable. The complete prompt that
must accompany it is stored under `Web ChatGPT guide prompt` in
`docs/FULL_CHAIN_E2E_TEST_GUIDE.md` so a new Web conversation has all role, safety, acceptance and
triage instructions even without private-repository access.

### Validation for this documentation turn

```text
bun run typecheck                         PASS
git diff --check                         PASS
Markdown code-fence parity               PASS for all four edited/created documents
strict UTF-8 replacement-character scan  PASS
documentation-scope check                PASS (no runtime/source files changed)
targeted secret-pattern scan             PASS
real Web/Browser E2E                     NOT RUN; intentionally deferred to the trigger above
```

### Historical exact next action, now completed

No runtime behavior was changed in this documentation turn, and the combined test was not run as
part of writing the runbook. The next explicit test request should use the Desktop trigger above.

Passing final marker:

```text
FULL_CHAIN_E2E_OK:CODEX_WEBGPT_V7_FIXTURE_20260809
```

After that run, record the exact source SHA, generated v7 route evidence, Native trace/Responses
IDs, browser-start count per unique execution key, `function_call`/`function_call_output` `call_id`
continuity, final/error result, cleanup result and any remaining risk in this handoff.

---

# 39. Full-chain manual precheck started

## 2026-08-09 16:33 +08:00

The user chose to run the full-chain E2E manually through PowerShell, one guided step at a time, instead of handing the whole runbook to the Desktop task at once.

Verified from the user's sanitized PowerShell output before starting any Provider or test Codex process:

```text
branch: agent/dev-handoff-visible-text-ipc
local HEAD: 452f960e3d9004c4324a844a86e6fe6064b5cb9b
remote HEAD observed at precheck: 452f960e3d9004c4324a844a86e6fe6064b5cb9b
worktree: clean
guide baseline present: yes
Codex CLI: 0.146.1
Bun: 1.3.14
real Codex model: gpt-5.6-sol
real Codex model_provider: openai
```

The real Codex configuration was read only; the user reported its last-modified time as `2026-08-09 14:11:23` and SHA-256 as `4E5576D4EE724BECDA89E47D85DA4D1B4D9C9C0F62EE438CDFF6F4E9911A11C3`. Keep those values as the before-test integrity anchor and verify them again after cleanup.

The first PowerShell precheck script exposed an interaction quirk in the user's console helper: multi-line `if { ... } else { ... }` blocks can be submitted as separate commands, causing standalone `else` parse failures. This was a shell-input artifact, not a repository/runtime failure. Subsequent guide commands should prefer one-line expressions or avoid separated `else` blocks.

No Provider process, isolated Codex CLI, test fixture, or E2E browser turn has been started yet. No runtime/source files were changed in this guide turn.

Historical exact next action, now completed: sync this documentation-only handoff commit locally, then inspect the Launcher/browser prerequisite state without printing descriptor contents or secrets. Do not modify the real Codex config and do not start the isolated E2E client until the Launcher/authenticated browser prerequisite is verified.

---

# 40. Provider-v7/native-tool full-chain Windows E2E passed

## 2026-08-09 17:08 +08:00

The official OpenAI-backed Codex Desktop executed the isolated Windows runbook from
`docs/FULL_CHAIN_E2E_TEST_GUIDE.md`. The development/control task remained on the official OpenAI
provider throughout; `codex-chatgpt-web`, the separate Codex CLI and the authenticated Launcher
browser were the system under test.

### Tested source and preconditions

```text
branch: agent/dev-handoff-visible-text-ipc
tested local HEAD: 11edff034f7c8edd37d00daa13a5721ccc906b73
tested remote HEAD: 11edff034f7c8edd37d00daa13a5721ccc906b73
worktree before test: clean
runtime delta a5141bd..11edff0: none; documentation only
Codex CLI: 0.146.1
Bun: 1.3.14
Launcher browser check: authenticated surface reachable
selected loopback port: 49796
```

The Launcher browser-host descriptor was passed by path and never printed. No cookie, token,
Authorization header, browser profile or descriptor content was copied into diagnostics or this
handoff.

### Isolation and Provider v7 evidence

A unique directory under the Windows temporary directory contained independent `codex-home`,
`provider-home`, `fixture` and `logs` directories. Setup generated, rather than manually editing,
the following isolated route:

```text
model: chatgpt-web/high
model_provider: chatgpt_web_http
provider base_url: http://127.0.0.1:49796/v1
wire_api: responses
requires_openai_auth: false
supports_websockets: false
supports_standalone_web_search: false
stream_idle_timeout_ms: 300000
journal version: 7
journal active: true
top-level openai_base_url: absent
top-level model_catalog_json: absent
route errors: none
```

The current-source Provider owned the single listener as durable Bun PID 11752. `/healthz` reported
`codex-chatgpt-web`, `browser-only`, version `2.0.0` and the matching PID. An anonymous
`GET /v1/models` returned the current structured `upstream_server_error` explaining that native
model-catalog passthrough requires an incoming Bearer credential. No credential was injected for
that optional diagnostic. Codex continued with the known fallback model metadata and the real
Responses loop succeeded.

### Real Native Responses tool loop

The successful child invocation used the isolated v7 configuration directly and supplied no model
or provider override:

```text
codex -s read-only -a never -C <fixture> exec --skip-git-repo-check --ephemeral --json -
```

For Codex CLI 0.146.1, the global `-s`, `-a` and `-C` options must precede `exec`. The first attempted
spelling, `codex exec -s ...`, failed locally during argument parsing before any Provider request or
browser start. This was a runbook compatibility issue, not a product failure; the two runbook
documents now record the correct order.

The successful JSONL evidence was:

```text
Codex thread ID: 019fe5c0-9c93-73d3-9eeb-9ae2cae51c29
tool: shell_command
command scope: Get-Content of fixture/TEST_MARKER.txt
tool exit code: 0
tool output: CODEX_WEBGPT_V7_FIXTURE_20260809
final: FULL_CHAIN_E2E_OK:CODEX_WEBGPT_V7_FIXTURE_20260809
turn status: completed
```

Responses-state continuity:

```text
round 1 response: resp_9d6125826d024f96890fffaa44bcac48
round 1 function_call call_id: call_web_ec4da801ed9242a29d0548470c24da0c
round 2 response: resp_719bc85f9e584c69b6068f577c86a893
round 2 function_call_output call_id: call_web_ec4da801ed9242a29d0548470c24da0c
call_id equality: true
```

Authenticated Launcher traces:

```text
nr-5b7718e95e97: tab_created=1, turn_started=1, tab_completed=1, turn_ended(completed)=1
nr-f5a0456f4936: tab_created=1, turn_started=1, tab_completed=1, turn_ended(completed)=1
unique browser surfaces: 1 per unique request/trace
diagnostic completion checkpoint: 15-turn-completed for both traces
```

The two browser starts are expected: round 1 asks for the tool and round 2 contains
`function_call_output` and asks Web ChatGPT to continue. This combined run had no retry or reconnect,
so it created no replay browser start. Exact-request replay/reconnect idempotency had already passed
in the separate real Native E2E and regression suite against the runtime unchanged in this test.

### Failure-signature scan and fixture integrity

The isolated evidence contained zero matches for:

```text
invalid JSON escape
Reconnecting... 5/5
stream disconnected before completion
Something went wrong
upstream_server_error
```

The last item refers to the full Responses-loop evidence; the separately invoked anonymous
`/v1/models` diagnostic returned the structured authorization error described above. The fixture
contained only `TEST_MARKER.txt`, and its SHA-256 remained
`75976F7CA76D125DEDBADABD1F823D46B279E4C1D16A9D8382DC2BE54006937D` after the read-only run.

### Cleanup and user-config integrity

Only the verified test Provider PID 11752 was stopped. Port 49796 was released, the exact resolved
temporary E2E root was removed, and the real user Codex configuration remained unchanged:

```text
real config SHA-256 before/after: 4E5576D4EE724BECDA89E47D85DA4D1B4D9C9C0F62EE438CDFF6F4E9911A11C3
real config mtime before/after: 2026-08-09 14:11:23
test Provider absent after cleanup: yes
selected port free after cleanup: yes
verified disposable root absent after cleanup: yes
```

### Outcome and next action

The combined Provider-v7/native-tool gate is **PASS**. The exact target architecture worked:

```text
Web ChatGPT decides function_call
-> Bridge emits Responses function_call
-> Codex executes locally
-> Codex returns same-call_id function_call_output
-> Web ChatGPT continues
-> final answer
```

No product code rollback or runtime fix is supported by this evidence. Authenticated ChatGPT Web UI
availability remains an external dependency, and anonymous native model-catalog probing remains a
documented diagnostic limitation. If further implementation is authorized, the recommended next
hardening step is a repository-owned repeatable runner for this exact isolated runbook.

---

# 41. Natural multi-step project task exposed remaining gaps

## 2026-08-09 17:58 +08:00

### User request and scope

After the deterministic marker gate passed, the user requested a more natural task in another
one-time directory: inspect a project tree, read configuration, run a safe check and summarize only
the real tool results.

This turn was authorized to test and record evidence, not to change product runtime code. The
official OpenAI Codex Desktop remained the control plane; a separate isolated `codex.exe exec`, the
current Provider and authenticated Launcher browser remained the system under test.

### Tested source and isolation

```text
branch: agent/dev-handoff-visible-text-ipc
tested local HEAD: 944ab2fab84524f8d7c44509e52d79786e514a57
tested remote HEAD: 944ab2fab84524f8d7c44509e52d79786e514a57
worktree before test: clean
runtime delta a5141bd..944ab2f: none; documentation only
Codex CLI: 0.146.1
Bun: 1.3.14
Launcher browser check: authenticated surface reachable
isolated Provider mode: browser-only
isolated Provider port: 52060
isolated Provider PID: 71016
journal version/active: 7 / true
route status errors: none
```

The real Codex control config was read only and remained:

```text
model: gpt-5.6-sol
model_provider: openai
SHA-256: 4E5576D4EE724BECDA89E47D85DA4D1B4D9C9C0F62EE438CDFF6F4E9911A11C3
mtime: 2026-08-09 14:11:23
```

The one-time fixture contained six files:

```text
README.md
package.json
config/app.json
scripts/check.ts
src/index.ts
src/health.ts
```

The configuration described `inventory-preview`, environment `isolated-e2e`, two expected modules
and `writeMode=false`. The check script was intentionally read-only. A control-plane preflight ran
it successfully before the model test:

```text
bun run check exit: 0
SAFE_CHECK_OK service=inventory-preview environment=isolated-e2e modules=2 writeMode=false
fixture manifest before/after preflight:
  1674CCECFC8D17FD6EE5DD32EAABFADE5094A839E428796B8BFD814E4F9ECCF4
```

This proves the fixture and script were valid independently of the later Codex command-policy
declines.

### Attempt matrix

Three bounded child-Codex attempts were made. All used the isolated v7-generated provider directly
with no model/provider override and no access outside the disposable fixture.

#### Attempt 1 — read-only / never / `bun run check`

```text
Codex thread: 019fe5dc-c636-7d93-a3b1-4a067f4bc87f
completed command items: 5
successful command items: 3
policy-declined command items: 2
Something went wrong reconnect messages: 2
invalid escape messages: 0
turn completed: yes
```

`Get-ChildItem` and `Get-Content` succeeded. A malformed compound PowerShell request and the later
standalone `bun run check` were declined. The final answer correctly stated that no real
`SAFE_CHECK_OK` output existed and did not fabricate success.

#### Attempt 2 — workspace-write / never / `bun run check`

```text
Codex thread: 019fe5e0-4ed1-7f80-af93-f3661ecbeaa3
completed command items: 9
successful command items: 4
policy-declined command items: 5
Something went wrong reconnect messages: 3
invalid escape messages: 1
turn completed: yes
```

Changing from read-only to `workspace-write` did not make `bun run check`, `bun.exe run check` or
`cmd.exe /d /c bun run check` executable under the unattended policy. Simple structure/config reads
still succeeded. The final answer again accurately reported that the required check never ran.

#### Attempt 3 — read-only / never / explicit SHA-256 integrity check

```text
Codex thread: 019fe5e6-2ee9-73f1-9cf0-08229803340d
completed command items before bound: 10
successful command items: 3
policy-declined command items: 7
Something went wrong reconnect messages: 3
invalid escape messages: 6
Reconnecting... 5/5 observed: 1
turn completed: no; bounded test child stopped after repeated equivalent attempts
```

The task replaced the package script with the explicit read-only command
`Get-FileHash -LiteralPath .\config\app.json -Algorithm SHA256`. Codex policy also declined that
command, module-qualified variants, a .NET SHA implementation and `certutil`. After the model kept
generating equivalent alternatives and the same invalid-machine-JSON failure replayed through 5/5,
the exact owned test Codex PID 75416 was stopped to avoid unbounded Web turns. No product process or
user session was terminated.

The independently verified expected configuration hash was:

```text
FD30EC56B5A885C50E40C8B016ED1096AF4676A367512E7C54704030AADC656D
```

It never appeared as a successful child-Codex tool output, so the natural gate did not pass.

### Responses and call identity evidence

The isolated `responses-state.json` contained 26 settled Responses states. Every persisted
continuation preserved the immediately preceding tool call identity:

```text
attempt 1: 6 states, 5/5 continuation call_id matches
attempt 2: 10 states, 9/9 continuation call_id matches
attempt 3: 10 states, 9/9 continuation call_id matches
```

Therefore the multi-round `function_call -> function_call_output` identity contract remained green
even when individual local commands were declined. The Provider correctly carried the decline text
back as tool output, and Web ChatGPT continued to choose another tool or produce a truthful final.

### Browser starts and real reconnect behavior

Launcher evidence for the exact test window was:

```text
attempt 1: 8 unique traces, 6 completed, 2 failed, 8 browser starts
attempt 2: 14 unique traces, 11 completed, 3 failed, 14 browser starts
attempt 3: 20 unique traces, 17 completed, 3 failed, 20 browser starts
total: 42 unique traces / 42 browser starts
```

Every individual trace had exactly one `browser.tab_created` and one unique tab ID. That narrow
per-execution-key invariant held.

However, Provider stdout contained 42 `native Responses tool relay start` lines for 42 unique trace
IDs and **zero** `native Responses tool relay replay` lines. When Codex logged a reconnect for one
unchanged Codex turn ID, the next Browser request used a new Native trace ID and created another
Temporary Chat. This was especially clear when one invalid-JSON outcome advanced through
`Reconnecting... 2/5` to `5/5`: each attempt received a new trace/browser start rather than replaying
the settled failed entry.

The earlier exact-serialized-request replay test remains valid, but it is not sufficient to prove
idempotency for the real Codex client's reconnect shape. The complete raw request body is currently
part of `chatGptNativeRelayExecutionKey`; a future investigation must identify which field changes
between real reconnects before proposing normalization. Do not guess or remove fields broadly.

### Failure signatures and error-boundary limitation

Across the three Codex JSONL logs:

```text
Something went wrong: 8
Invalid escape character _: 7
Reconnecting... 5/5: 1
stream disconnected before completion: present on all 15 retry messages
literal upstream_server_error in Codex logs: 0
```

Browser diagnostics independently recorded terminal `Something went wrong` failures, including a
failed trace such as `nr-9646482a936f`. Browser-completed machine decisions also produced the Native
parser error `JSON Parse error: Invalid escape character _` in both attempts 2 and 3.

The persisted successful function-call arguments also showed malformed/overcomplicated PowerShell
quoting in some decisions. Because the bounded browser diagnostics retain lengths/checkpoints rather
than raw assistant machine text, this run cannot prove whether the invalid escape originated in Web
model output, DOM extraction, helper transport or a later parser boundary. Do not roll back the
already-tested visible-text IPC fix or add broad escape repair without capturing that missing
pre-parser evidence.

Similarly, Codex displayed `stream disconnected before completion` for live Web terminal errors
even though current Provider source emits structured `ChatGptWebAdapterError` fields. The exact SSE
wire event was not recorded in this run. A future test must observe the wire boundary to distinguish
Provider serialization from Codex client presentation before declaring the structured error mapping
regressed.

### Fixture integrity and cleanup

Despite using `workspace-write` in attempt 2, the disposable fixture remained byte-for-byte
unchanged after all attempts:

```text
file count: 6
final fixture manifest:
  1674CCECFC8D17FD6EE5DD32EAABFADE5094A839E428796B8BFD814E4F9ECCF4
```

All three child Codex processes were absent before cleanup. Provider health reported zero active
HTTP and browser turns. Only verified Provider PID 71016 was stopped, port 52060 was released and
the exact resolved one-time root was removed. The Launcher profile/authentication and real Codex
configuration were untouched.

### Outcome and exact next action

```text
deterministic marker full-chain gate: PASS (section 40)
natural structure/config/check/summarize gate: FAIL (this section)
call_id continuity: PASS
truthful handling of declined tools: PASS
fixture isolation/integrity: PASS
unattended safe-check execution: FAIL
natural machine JSON stability: FAIL
real Codex reconnect idempotency: FAIL
live user-visible structured upstream error: NOT PROVEN
```

No runtime code was changed in this test-only turn. The next step requires explicit user authority
to diagnose and repair. When authorized, proceed in this order:

1. add bounded/sanitized request-field hashing to compare the first request with real Codex
   reconnects without logging private content;
2. capture bounded/redacted raw `visible-text` immediately before `parseNativeToolDecision`;
3. capture the actual Responses SSE error event delivered to Codex;
4. reproduce each failure with focused tests before changing runtime behavior;
5. make the smallest evidenced fix, rerun deterministic and natural gates, update this handoff,
   commit and push.

Do not use `danger-full-access`, weaken Codex command policy, or retry until an upstream response
happens to pass merely to turn this gate green.

---

# 42. Natural Native tool rounds repaired and full closed loop validated

## 2026-08-09 21:08 +08:00

### User authorization and baseline

The user explicitly authorized diagnosis and repair so the program can complete a normal Codex task
flow through Web ChatGPT reasoning and local Codex tool execution.

```text
branch: agent/dev-handoff-visible-text-ipc
clean synchronized base: fdbab7c40cba0e4cd9ba85aad34efee398e5362d
implementation commit: 63eec4e99cdc75ab2a07d9d277fecec6e987d7de
control plane: official OpenAI Codex Desktop
test plane: isolated Codex CLI 0.146.1 + Provider + authenticated Launcher browser
Bun: 1.3.14
```

The real user Codex configuration was read only. Its integrity anchor remained:

```text
SHA-256: 4E5576D4EE724BECDA89E47D85DA4D1B4D9C9C0F62EE438CDFF6F4E9911A11C3
mtime UTC: 2026-08-09T06:11:23.9703132Z
model/provider: gpt-5.6-sol / openai
```

### Evidence-first diagnostics

Added opt-in diagnostics controlled by:

```text
CODEX_CHATGPT_WEB_NATIVE_DIAGNOSTICS=1
```

The flag is disabled by default. When enabled it records only:

- Native trace IDs;
- top-level request field names or HMAC labels for unknown names;
- value types, lengths/counts and process-keyed HMAC fingerprints;
- per-input-item structural/call-id fingerprints;
- visible-text character/line counts and invalid-escape code points/offsets;
- parser outcome category without raw parser input;
- exact SSE terminal event name, byte length, response ID, status, error type/code and retryable flag.

It does not record prompt text, tool arguments, tool output, response content, metadata values,
Authorization headers, cookies or browser profile data. The HMAC key is random per Provider process
and is not written to disk, so short private values cannot be recovered from persisted fingerprints.

Changed diagnostic/runtime files:

```text
src/diagnostics/native-responses.ts
src/adapters/chatgpt-web/index.ts
src/bridge.ts
tests/native-responses-diagnostics.test.ts
tests/bridge-platform.test.ts
```

### Invalid-escape diagnosis

The captured DOM `visible-text` before `parseNativeToolDecision` showed that Web ChatGPT itself
returned single-line machine decisions containing `\_` for identifiers such as `tool_call` and
`shell_command`.

In the passing natural run:

```text
tool-decision rounds: 4
direct JSON.parse status: invalid for all 4
invalid escape code point: 95 (underscore)
Native parser decision errors: 0
final-decision round: direct JSON valid
Codex-visible invalid JSON errors: 0
```

Therefore the visible-text IPC did not introduce the slash. The existing conservative parser
correctly repairs this narrow upstream Markdown artifact. No broad new JSON repair was added and no
visible-text/Launcher fix was rolled back.

The relay prompt now additionally requires strict JSON and tells Web not to add Markdown punctuation
escapes. The UI still produced `\_` in tool rounds, so parser fallback remains necessary.

### Real Codex SSE and reconnect probe

A disposable loopback Responses server used the production Windows `bridgeToResponsesSSE` path and
a real isolated Codex CLI. Two bounded probes were run:

```text
structured response.failed probe:
  six /v1/responses requests (initial + 5 retries)
  unique complete request fingerprint: 1
  changing top-level fields: none

terminal-less disconnect probe:
  six /v1/responses requests (initial + 5 retries)
  unique complete request fingerprint: 1
  changing top-level fields: none
```

The structured wire contained exactly one `response.failed` terminal frame per HTTP response with:

```text
status=failed
error.type=server_error
error.code=upstream_server_error
retryable=true
data: [DONE]
```

Codex 0.146.1 still displayed:

```text
Reconnecting... 1/5 ... 5/5
stream disconnected before completion: Synthetic bounded upstream failure for Codex SSE classification.
```

Current official Codex source explains this behavior: generic `response.failed` errors become a
retryable API error, while only selected codes receive special presentation. The Provider must not
mislabel a generic ChatGPT UI failure as `server_is_overloaded` or `invalid_request` merely to alter
the Codex UI. The prior hypothesis that Codex changes a reconnect request body is superseded by the
new direct evidence.

### Minimal behavioral repair

The red run showed Web packing unrelated reads/checks into one complex PowerShell command, including
semicolons, pipes, variables, loops and malformed `$_` syntax. Codex correctly declined the entire
command under `read-only + approval=never`.

The Native relay contract now says:

- emit strict JSON without Markdown punctuation escaping;
- for multi-step Windows inspection, prefer one simple read-only command per tool round;
- do not pack unrelated operations or synthetic success text into one command;
- preserve `$_` and underscores exactly;
- treat a declined result as authoritative and never repeat the identical call;
- report the blocker or choose one materially simpler direct operation.

No Provider-side command splitting or semantic rewriting was added. Web still decides tool intent,
Codex still enforces local policy and executes the exact function call.

### Real authenticated E2E results

All tests used one isolated journal-v7 configuration on loopback port 65465, isolated Codex/Provider
homes and a disposable six-file project. Setup reported journal version 7, active route, the formal
`chatgpt_web_http` provider, no legacy top-level base URL/catalog and no route errors.

#### Final deterministic marker

```text
tool: Get-Content -LiteralPath .\TEST_MARKER.txt
tool status: completed / exit 0
tool output: CODEX_WEBGPT_REPAIR_FIXTURE_20260809
final: REPAIR_MARKER_OK:CODEX_WEBGPT_REPAIR_FIXTURE_20260809
Native rounds/browser starts: 2 / 2
SSE completed/failed: 2 / 0
reconnect/parser error/Something went wrong: 0 / 0 / 0
```

#### Natural package-script attempt after prompt repair

The prompt repair immediately changed the model behavior from compound commands to these successful
atomic rounds:

```text
Get-ChildItem -Recurse -Force       exit 0
Get-Content -Raw package.json       exit 0
Get-Content -Raw config/app.json    exit 0
Get-Content -Raw scripts/check.ts   exit 0
```

`bun scripts/check.ts` was then declined once by Codex policy. The final answer accurately reported
the project/config values and stated that the package check was not executed. This validates truthful
decline handling but is not a successful package-script check.

#### Passing natural allowed-check gate

The final natural task designated `Get-Item -LiteralPath .\config\app.json` as its safe check. Real
Codex executed:

```text
Get-ChildItem -Recurse -Force                 completed / exit 0
Get-Content -LiteralPath .\package.json       completed / exit 0
Get-Content -LiteralPath .\config\app.json   completed / exit 0
Get-Item -LiteralPath .\config\app.json      completed / exit 0
```

The final answer correctly summarized:

```text
project: inventory-preview-fixture
service: inventory-preview
environment: isolated-repair-e2e
expected modules: 2
writeMode: false
safe check: app.json exists and is a normal file; exit 0
```

Protocol/browser evidence:

```text
Native rounds: 5 (four tools + final)
unique Native traces: 5
browser.tab_created: exactly 1 for every trace
browser.turn_started: exactly 1 for every trace
browser.tab_completed: exactly 1 for every trace
browser.turn_ended(completed): exactly 1 for every trace
Provider replay lines: 0 (no reconnect occurred)
decision errors / response.failed: 0 / 0
Something went wrong / reconnect / stream disconnect: 0 / 0 / 0
```

Each accumulated tool call fingerprint appeared exactly twice in the next complete request: once on
the `function_call` and once on its matching `function_call_output`. Round 5 contained four distinct
call-id fingerprints, each with count 2. This proves call identity across every continuation without
persisting raw call IDs in diagnostics.

### Validation

```text
root typecheck                                      PASS
focused Native diagnostics/prompt/bridge tests     40 pass / 0 fail
all root tests with durable installed Bun          279 pass / 0 fail
Launcher typecheck                                 PASS
Launcher tests with real bundled Node              166 pass / 0 fail / 1 skip
Launcher renderer build                            PASS
standalone runtime bundle                          PASS
third-party notices                                PASS (110 packages)
relocatable runtime smoke                          RELOCATABLE_RUNTIME_SMOKE_OK
git diff --check                                   PASS
real authenticated deterministic marker           PASS
real authenticated natural allowed-check task     PASS
```

`bun run launcher:test` still demonstrates the documented nested Bun/Node shim problem on this
Windows machine. Running the same 14 Launcher test files with the real bundled Node executable
passed 166 tests; the single skip is the Linux AppImage execution test.

### Integrity, cleanup and current status

```text
fixture manifest before/after:
  5289E925D06A3B98957E19E0686537DCBDF631A60DEE934A27242844BB76E9F7
real Codex config hash before/after:
  4E5576D4EE724BECDA89E47D85DA4D1B4D9C9C0F62EE438CDFF6F4E9911A11C3
real Codex config mtime before/after:
  2026-08-09T06:11:23.9703132Z
owned test processes after run: 0
port 65465 after run: free
verified disposable root: removed
self-deleting cleanup helper: removed
```

Current product conclusion:

```text
deterministic Native tool loop: PASS
natural multi-round read/check/summarize loop with allowed tools: PASS
call identity and truthful declined-tool handling: PASS
machine decision stability at Provider/Codex boundary: PASS
raw Web visible decision strict JSON: NO (narrow \_ artifact remains and is repaired)
package-script execution under approval=never: intentionally blocked
Provider structured response.failed wire: PASS
Codex user-visible structured error code: client limitation
```

The program has reached the requested closed-loop level for tasks whose local operations are allowed
or approved by Codex. Provider must continue to respect Codex policy; it cannot promise completion of
a command that the harness intentionally declines.

---

# 43. Semantic JSON retry identity repaired; authenticated replay passed, current long Codex prompts hit Web upstream failure

Date: 2026-08-09 23:58 +08:00

## User request and takeover baseline

The user asked Codex to continue modifying the program until the Codex/Web/Provider task loop is
reliable enough for normal user work. The official OpenAI Desktop task remained the development
control plane throughout this work.

The required takeover sequence was repeated before code changes:

```text
git fetch origin
git switch agent/dev-handoff-visible-text-ipc
git pull --ff-only origin agent/dev-handoff-visible-text-ipc
git status --short
git rev-parse HEAD
```

Observed baseline:

```text
branch: agent/dev-handoff-visible-text-ipc
local/remote head: b56173b372fb93031639b18dd67fad2c71a6384f
worktree: clean
control model/provider: gpt-5.6-sol / openai
```

Repair commit created after validation:

```text
014d3cdd3fc6d7880adcb9d6c1b9d8303f74691f
fix(native-relay): canonicalize semantic retry identity
```

`docs/DEVELOPMENT_HANDOFF.md` and `docs/CODEX_OPENAI_TAKEOVER_PROMPT.md` were read completely before
the repair. No production user configuration was changed.

## New evidence that exposed the gap

The user's earlier separate real Codex task was functionally successful: the deterministic marker
and a natural multi-tool task completed, all six tool outputs matched their call IDs and every local
command exited zero. Sanitized Provider diagnostics nevertheless showed a strict idempotency failure:

```text
two canonical request fingerprints occurred three times each
each occurrence used a different Native trace/Temporary Chat
12 traces / 12 browser starts total
4 browser starts were duplicate retries
Provider replay lines: 0
```

The request diagnostic already canonicalized JSON object keys before computing its fingerprint. The
runtime Native execution key did not: `src/adapters/chatgpt-web/turn-execution.ts` hashed the direct
`JSON.stringify` output. Therefore two JSON objects with identical members and values but a different
member insertion order were semantically the same request to Responses while producing different
execution keys. This reconciled the apparently contradictory evidence: canonical diagnostic
fingerprint equality plus different traces.

JSON object order is not semantically meaningful. Array order and all values are meaningful. This
repair does not reorder messages, tools, content blocks or function outputs; it only sorts object
member names recursively for hashing.

## Minimal implementation and regression

Changed runtime file:

```text
src/adapters/chatgpt-web/turn-execution.ts
```

The execution-key encoder now:

1. serializes once with native `JSON.stringify` so `toJSON`, `undefined` and non-finite number
   behavior stays consistent with JSON;
2. parses the encoded JSON value;
3. recursively sorts object member names while preserving array order and scalar values;
4. hashes the resulting canonical JSON string.

Changed test file:

```text
tests/native-relay-error-idempotency.test.ts
```

The new regression creates two deeply equal Native bodies whose top-level and nested object members
are inserted in different orders. It verifies that raw `JSON.stringify` differs, both attempts return
the same cached structured failure and the browser worker starts once.

Red/green evidence:

```text
before runtime repair:
  expected browserStarts=1
  actual browserStarts=2
  focused file: 2 pass / 1 fail

after runtime repair:
  browserStarts=1
  focused file: 3 pass / 0 fail / 19 expectations
```

No browser transport, visible-text parser, Responses call identity, sandbox, Provider v7 or Codex
configuration behavior was changed.

## Local validation

```text
root typecheck                                      PASS
focused Native relay/diagnostic/bridge tests       78 pass / 0 fail / 373 expectations
all root tests, installed durable Bun              280 pass / 0 fail / 1181 expectations
Launcher typecheck                                 PASS
Launcher tests with real bundled Node              166 pass / 0 fail / 1 skip
Launcher renderer build                            PASS
standalone runtime bundle                          PASS (dist/runtime)
third-party notices                                PASS (110 packages)
relocatable runtime smoke                          RELOCATABLE_RUNTIME_SMOKE_OK
git diff --check                                   PASS
```

As in section 42, the single Launcher skip is the Linux AppImage execution test. The real bundled
Node path avoids the documented nested Bun/Node shim issue on this Windows host.

## Authenticated Windows E2E isolation

The real test used:

```text
disposable root: %TEMP%\codex-webgpt-order-fix-20260809-234011-e5603130
isolated CODEX_HOME: disposable root\codex-home
isolated CODEX_CHATGPT_WEB_HOME: disposable root\provider-home
Provider loopback port: 51777
Provider mode/browser host: browser-only / Launcher
Provider journal route: chatgpt_web_http -> http://127.0.0.1:51777/v1
real child client: installed Codex 0.146.1, no model/provider CLI override
sandbox/approval: read-only / never
```

The Launcher browser precheck reached the authenticated ChatGPT surface. Setup generated only the
isolated Codex/Provider homes. The Provider health response reported the expected PID, port, mode and
`accepting_turns=true`.

## Real Codex marker and natural-task results

One deterministic marker task and one different natural project-inspection task were attempted once.
Both reached the authenticated Temporary Chat, submitted the full Native relay prompt and then
received ChatGPT Web's visible `Something went wrong` before any `function_call` decision.

Each failed logical request produced exactly:

```text
canonical request fingerprints: 1
Native traces: 1
browser/Temporary Chat starts: 1
Codex requests: 6 (initial + 5 retries)
Provider cached replays: 5
response.failed: 6
error.type/code: server_error / upstream_server_error
decision parser errors: 0
```

Codex 0.146.1 displayed its already-documented client wrapper:

```text
stream disconnected before completion: ChatGPT ended the turn with 'Something went wrong'.
```

The Provider wire still emitted a terminal structured `response.failed` and `[DONE]` for every
connection. This run therefore proves live failed-browser idempotency and structured failure
classification. It does not prove a new successful tool continuation because Web failed before the
first tool decision. The historical successful closed loops in sections 40 and 42 remain valid and
the new execution-key change does not alter continuation values.

## Real reordered-JSON success/replay probe

A separate direct Native Responses probe isolated the exact repaired behavior. The two request files
had different raw bytes and different object-member insertion order but parsed to the same JSON value:

```text
raw bytes different: true
canonical semantic equality: true
request size: 1114 characters each
```

The first request advertised one function tool with `tool_choice=none` and asked for an exact final
marker. Authenticated Web completed normally:

```text
first duration: 17.4 seconds
browser starts: 1
response.completed: 1
final: ORDER_REPLAY_PROBE_OK
```

The reordered second request returned:

```text
duration: 261 ms
same Native trace: yes
additional browser/Temporary Chat start: 0
Provider replay lines: 1
response.completed: 1
final: ORDER_REPLAY_PROBE_OK
```

Aggregate Provider metrics for the two Codex attempts plus the reordered success probe were:

```text
relay starts / unique traces: 3 / 3
relay replays: 11
browser opened: 3
browser completed / failed: 1 / 2
SSE response.completed / response.failed: 2 / 12
decision errors: 0
```

This is the real Windows/authenticated counterpart to the new red/green regression: JSON member
order no longer creates another Web conversation.

## Upstream boundary and next evidence

The direct probe compiled to about 4.9k prompt characters and completed. The two real Codex requests
compiled to about 46.4k characters and both produced the Web UI failure shortly after submission.
This is evidence that the authenticated browser/session and basic Native parser path were working at
the same time. It is not proof that length alone caused the upstream failure: content, model load,
temporary service state and Web policy are still possible variables.

Do not respond by silently dropping Codex instructions, tool definitions or context. The next
upstream investigation, if continued, should be a bounded controlled matrix that changes one factor
at a time (prompt length, tool count/schema size, effort and content class), preserves credentials
and records only sanitized structural fingerprints. Any context-reduction feature must be explicit,
lossless for required semantics and regression-tested before adoption.

## Integrity and cleanup

```text
real Codex config SHA-256 before/after:
  4E5576D4EE724BECDA89E47D85DA4D1B4D9C9C0F62EE438CDFF6F4E9911A11C3
real Codex config mtime before/after:
  2026-08-09T06:11:23.9703132Z
real Codex model/provider after test:
  gpt-5.6-sol / openai
owned Provider/Codex test processes after run: 0
port 51777 after run: free
verified disposable root: removed
self-deleting cleanup helper: removed
```

No Cookie, token, API key, browser profile, Authorization header, raw call ID, prompt body or
unredacted diagnostics were added to the repository.

## Current conclusion

```text
semantic JSON-object retry identity: PASS
exact and reordered success replay: PASS
live retryable-failure replay: PASS
one browser start per execution key: PASS
structured upstream_server_error wire: PASS
historical full Codex function-call continuation: PASS (sections 40 and 42)
new full Codex continuation in this run: BLOCKED before first function_call by Web upstream
guaranteed completion of every user task: impossible while Web and Codex policy are external bounds
```

The implementation is now stricter at the boundary that caused real duplicate conversations. It can
complete normal allowed task loops when ChatGPT Web responds, replay transport retries without
duplicate browser starts and report upstream failure truthfully when the Web service does not.

---

# 44. Long-running Native relay lifecycle hardening

Date: 2026-08-10 +08:00. User priority: the Provider must remain stable during long-running use, not
merely complete one short task.

## Takeover and source anchor

The official OpenAI-backed Desktop remained the control plane. Before code changes:

```text
git fetch origin                                      PASS
branch                                                agent/dev-handoff-visible-text-ipc
local HEAD / origin                                   equal
source SHA                                            137ba326da1d6ccffeed2737bb605d394975ed12
worktree                                              clean
DEVELOPMENT_HANDOFF.md                                read completely
CODEX_OPENAI_TAKEOVER_PROMPT.md                       read completely
```

The real user Codex configuration was not used as the test client and was not modified.

## Evidence-driven audit

The Native relay idempotency cache was a module-level `Map` with a 10-minute TTL. It correctly kept
the underlying browser work alive across HTTP disconnects, but it had four lifecycle gaps for a
long-lived Provider:

1. `/healthz.active_browser_turns` counted ordinary turn sessions but not active Native relay
   browser rounds, so an active process could report itself idle.
2. `/admin/cancel-browser-turns` cleared only ordinary sessions. An active Native browser round
   survived the explicit cancellation contract.
3. `/admin/shutdown` used the incomplete active count and could accept graceful shutdown during
   Native work.
4. Settled Native entries expired by time but had no hard count ceiling. A high request rate within
   the TTL could grow replay memory without a deterministic bound. The TTL also ran from settlement,
   so a replay near expiry did not renew its useful replay window.

The worker already has a five-active-tab account-safety limit. This repair does not raise it and
does not make Web ChatGPT or MCP execute local commands.

## Minimal implementation

`src/adapters/chatgpt-web/turn-execution.ts` now owns a generic
`ChatGptNativeRelayRuns<T>` lifecycle registry:

- default replay TTL: 10 minutes;
- default total entry limit: 256;
- one independent `AbortController` per logical Native browser round;
- active entries are never TTL- or capacity-evicted;
- the oldest settled entry is evicted first at capacity;
- replay updates `lastTouchedAt`, so expiry is measured from the most recent replay;
- `activeCount()`, `cachedCount()` and `clear()` provide lifecycle observation/control;
- `clear()` aborts active browser work, removes all replay state and returns the active-cancel count.

`src/adapters/chatgpt-web/index.ts` replaces the raw Map with the exported singleton
`chatGptNativeRelayRuns`. The registry's signal owns the browser turn. The incoming HTTP abort still
applies only while awaiting the registry Promise: disconnecting Codex detaches that client and does
not abort the shared browser operation. A reconnect attaches to the same Promise and same trace.

`src/server.ts` now reports:

```text
active_http_turns
active_browser_turns              ordinary + Native
active_native_relay_turns
cached_native_relay_runs
```

Admin cancel and process shutdown clear both registries. Drain/shutdown refusal now sees active
Native work through the combined browser count.

## Regression and stress coverage

Changed tests:

```text
tests/native-relay-error-idempotency.test.ts
tests/server-lifecycle.test.ts
tests/turn-broker-lifecycle.test.ts
```

The new tests prove:

- an HTTP disconnect returns `AbortError` to that client while the registry-owned browser signal
  remains live; a replay receives the eventual final decision with `browserStarts=1`;
- health exposes an active Native round;
- drain followed by shutdown returns 409 while that round is active;
- explicit cancel aborts it and returns all activity/cache counts to zero;
- active work is never evicted at capacity;
- settled replay expiry renews from the most recent replay;
- 5,000 completed unique rounds leave exactly the configured 64-entry test cache bound.

Red/green evidence:

```text
before implementation:
  focused tests failed to import ChatGptNativeRelayRuns/chatGptNativeRelayRuns

after implementation:
  focused lifecycle/idempotency tests              31 pass / 0 fail / 5127 expectations
  5,000-round bounded-cache stress                  PASS (cached=64)
```

## Complete local validation

```text
root typecheck                                      PASS
all repository tests, durable installed Bun        453 pass / 0 fail / 1 skip / 6220 expectations
Launcher typecheck + renderer build                 PASS
Launcher tests, real bundled Node                   166 pass / 0 fail / 1 skip
standalone runtime bundle                           PASS (dist/runtime)
third-party notices                                 PASS (110 packages)
relocatable runtime smoke                           RELOCATABLE_RUNTIME_SMOKE_OK
git diff --check                                    PASS
```

The single Launcher skip is the Linux AppImage execution test on Windows. An earlier command spelling
with a PowerShell `tests/*.test.ts` argument did not expand the glob; the correct full durable-Bun
run above is the authoritative result.

## Authenticated Windows result

A uniquely named disposable root with isolated Codex/Provider homes and free loopback port 51893
was created. The existing owner-only Launcher descriptor identified a live Launcher process. No
descriptor contents, token, cookie, profile or Authorization header were printed.

Initial current-source browser-only Setup reached the authenticated Launcher session and Temporary
Chat, then stopped before configuration or request submission:

```text
Launcher ChatGPT session could not be verified:
ChatGPT effort menu did not expose item index 0 (open=false; itemCount=0)
```

The descriptor PID remained live and the descriptor ownership shape was valid. One bounded direct
CDP structural probe then reached the loopback browser endpoint but timed out opening a Playwright
CDP session; no ownership bypass, forced page mutation or repeated ChatGPT submission was attempted.

Classification:

```text
local lifecycle/resource validation                 PASS
authenticated ownership/authentication path         reached
current semantic effort-menu compatibility          BLOCKED
real Native request submitted in this run            no
new real browser replay/continuation evidence         not claimed
```

This result must not be rewritten as a successful real soak, and it is not evidence for rolling
back Native JSON, IPC, continuation or idempotency fixes. The next real action is a bounded diagnosis
of the current effort-control DOM/Launcher contract, followed by Stage A of
`docs/LONG_RUNNING_STABILITY_RUNBOOK.md`.

## Integrity and cleanup

```text
real Codex config SHA-256 before/after:
  4E5576D4EE724BECDA89E47D85DA4D1B4D9C9C0F62EE438CDFF6F4E9911A11C3
real Codex config mtime before/after:
  2026-08-09T06:11:23.9703132Z
isolated Setup files created:                       0
isolated Provider/Codex child processes created:    0
verified disposable root:                           removed
selected port had no test listener:                 51893
```

The empty disposable root was removed after its resolved path was verified beneath the Windows temp
directory. Removal is permanent; it contained no files or user data.

## Remaining stability boundaries

The repair gives bounded process-lifetime replay state and correct graceful lifecycle accounting. It
does not honestly support these stronger claims yet:

- exactly-once replay across a Provider crash/restart (settled Native decisions are memory-only);
- guaranteed completion while authenticated ChatGPT Web/UI is unavailable or changes semantics;
- multi-hour or 24-hour real-browser soak success on this implementation;
- execution of commands that Codex sandbox/approval policy declines.

The new staged runbook makes those boundaries testable. Do not claim “perfect” or “indefinite”
stability until Stage C/D/E evidence exists and crash-spanning replay has a private, bounded,
schema-versioned persistence design with recovery tests.

Implementation commit:

```text
65dfbad
fix(native-relay): bound long-running lifecycle
```

---

# 45. Launcher startup model-route page with two safe switch buttons

Date: 2026-08-10 +08:00.

## User request and baseline

The user wants normal program startup to display a simple local page with two buttons:

```text
让 Codex 连接 OpenAI 模型
让 Codex 连接本程序
```

The goal is fast manual switching during Web Provider testing without editing `config.toml`.

Takeover baseline:

```text
branch: agent/dev-handoff-visible-text-ipc
local/remote HEAD before changes: 8820578c6af89b0ef1051cdba9c611b8a96f3498
worktree before changes: clean
control plane: official OpenAI Codex Desktop
```

The Sites existing-interface workflow was used only for the React renderer implementation rules.
This remains a local Electron Launcher page; it is not a public hosted site and does not add a new
network listener.

## Architecture decision

The Launcher already had the correct reversible backend operation:

```text
renderer api.setBridgeEnabled(boolean)
-> authenticated Electron IPC
-> RuntimeHost.setBridgeEnabled(boolean)
```

Connecting this program performs:

```text
read and verify installed route ownership
-> start configured local runtime
-> require runtime status=ready
-> route connect
-> update persisted Launcher state
```

If route connect fails, the newly started unused runtime is stopped. Switching away performs:

```text
prove the runtime can stop safely
-> stop it
-> route disconnect
-> restore the journal-recorded pre-install route
```

If route restoration fails after stopping, the Launcher attempts to restart the previous local
runtime. Active work, drift, missing installation and concurrent operations remain fail-closed.

Therefore the UI change reuses this transaction. It does not add direct TOML editing, shell commands
from the page, a second route journal, a public HTTP control endpoint or a Web-executed local tool
path.

## User interface implementation

Changed renderer files:

```text
launcher/src/App.tsx
launcher/src/i18n.ts
launcher/src/styles.css
launcher/electron/main.cjs
launcher/electron/runtime.cjs
launcher/src/types.ts
```

Changed user documentation/tests:

```text
launcher/tests/design-contract.test.cjs
launcher/tests/runtime-host.test.cjs
README.md
README.zh-CN.md
docs/DEVELOPMENT_HANDOFF.md
docs/CODEX_OPENAI_TAKEOVER_PROMPT.md
```

Behavior:

- after onboarding, every normal Launcher render starts on the new `routing` surface;
- the sidebar exposes **Model route / 模型连接** as a permanent first item;
- current selection is displayed above the buttons;
- the OpenAI button calls `setBridgeEnabled(false)`;
- the local-program button calls `setBridgeEnabled(true)`;
- the current selection cannot be redundantly submitted;
- both choices are disabled during any active Launcher operation;
- if setup/catalog verification is incomplete, the local-program choice is disabled and the page
  links to Setup; the OpenAI choice remains the displayed safe route;
- route errors use the existing error toast and do not optimistically change state;
- the page explicitly requires completely closing and reopening Codex after a successful change;
- English and Simplified Chinese copy are both complete;
- the existing Settings toggle remains available as a secondary control.

The two-button page uses the existing Electron renderer that already opens on a normal manual app
launch. `--hidden` autostart remains hidden in the tray by design and does not interrupt login.

## Red/green evidence

The design contract was added before implementation. Initial real-Node result:

```text
18 pass / 1 fail
failure: routing Surface/start page/two buttons did not exist
```

After implementation:

```text
design contract: 19 pass / 0 fail
```

The contract checks the default `routing` surface, both button labels in both languages,
`aria-pressed` current state, false/true route calls, restart warning and required CSS states.
Existing RuntimeHost regressions continue to prove start-before-connect, idle-stop-before-disconnect,
failure compensation, ownership checks and state persistence.

## Validation

```text
Launcher typecheck + renderer production build       PASS
Launcher real-Node tests                             167 pass / 0 fail / 1 skip
root typecheck                                       PASS
all repository tests, durable installed Bun         454 pass / 0 fail / 1 skip / 6220 expectations
focused design contract                              19 pass / 0 fail
```

The single skip is the Linux AppImage execution test on Windows.

An additional Windows installer build was attempted with `bun run app:package`. Renderer build and
runtime preparation completed, but Electron Builder did not produce an installer before the bounded
304-second command timeout. Its exact owned process tree was stopped, no installer was reported as
complete, and the empty verified temporary package directory was removed. This is recorded as
`PACKAGE TIMEOUT`, not a product pass and not a renderer/test failure. No unrelated Electron or
Launcher process was stopped.

No real route switch was performed from the official development/control Codex. That would mutate
the real user route and make this development task depend on the system under test. Manual use of the
new page is the explicit next user test after installing/running this source.

Final read-only control-config observation:

```text
model/provider: gpt-5.6-sol / openai
top-level openai_base_url: absent
observed SHA-256: 1385A3661D129CC4BB5585D0A6F1E92D6AE00AE29584EE05AE38C5C876CB1F9E
observed mtime UTC: 2026-08-10T00:57:42.6368280Z
```

This differs from the previous section-44 integrity anchor. The timestamp precedes this turn's
package attempt, and this turn invoked no route/config mutation command. Because a fresh hash was not
captured before the first read-only takeover commands, the actor cannot be proven; it may be Codex
Desktop, the user or another concurrent task. The active route is still official OpenAI. Do not
overwrite or “repair” this external state from the feature branch without separate evidence.

## Manual use

```text
1. Start Codex Web GPT normally (not with --hidden).
2. The Model route / 模型连接 page opens automatically.
3. Click the inactive choice.
4. Wait until it is shown as the current Codex route.
5. Completely exit all Codex windows/processes and reopen Codex.
6. When testing is finished, reopen the Launcher, choose OpenAI, wait for confirmation, then restart
   Codex again.
```

Switching does not uninstall the integration or delete the private ChatGPT login profile.

Implementation commit:

```text
32d7f49
feat(launcher): add two-button model route switcher
```

---

# 46. Launcher stale setup state and reinstall path repaired after first manual route test

Date: 2026-08-10 10:17 +08:00.

## User report and source baseline

The user ran the new source Launcher and opened **Model route -> Setup**. ChatGPT login and the
browser smoke test were green, but step 3 remained disabled as **Restart Codex**. Completely exiting
and reopening Codex, then waiting ten seconds, did not change step 3 to **Installed**.

Development/control remained the official OpenAI-backed Codex Desktop. Before code changes:

```text
branch: agent/dev-handoff-visible-text-ipc
local/origin HEAD: d7d33dda84a92995f2ea623364b049f92ed9eaa7
worktree: clean
git fetch/switch/pull: PASS / already synchronized
DEVELOPMENT_HANDOFF.md: read completely (3,785 lines)
CODEX_OPENAI_TAKEOVER_PROMPT.md: read completely (248 lines)
```

No route connect/disconnect/setup command and no direct config edit was executed by the development
task while diagnosing or implementing this repair.

## Sanitized real-machine evidence

The Launcher renderer was not merely slow. Its persisted state disagreed with the journal-backed
route source of truth:

```text
Launcher state path:
  C:\Users\PC\AppData\Roaming\Codex Web GPT\launcher-state.json

persisted Launcher state:
  coreSetupComplete=true
  codexCatalogVerified=false
  codexRestartRequired=true
  bridgeEnabled=true
  last write UTC=2026-08-09T12:00:02Z

project route status (read only):
  installed=false
  active=false
  errors=[]

real top-level Codex route (read only):
  model="gpt-5.6-sol"
  model_provider="openai"
  no top-level openai_base_url/model_catalog_json

inactive provider definition still present:
  [model_providers.chatgpt_web_http]
  base_url="http://127.0.0.1:17841/v1"
  wire_api="responses"
  requires_openai_auth=false
```

The old source Launcher had also started a healthy browser-only Provider on port 17841, but
`/healthz.successful_model_catalog_requests` remained exactly zero. That was expected because Codex
was routed to OpenAI and there was no active v7 journal for Codex to reach the local `/v1/models`.

Codex started at `2026-08-10T01:49:31Z`; the real config mtime observed afterward was
`2026-08-10T01:50:02Z`. That timing alone does not prove which process wrote the file. The decisive
evidence is the missing active journal plus the older persisted Launcher state, so this repair does
not claim that Codex overwrote a valid Launcher install.

## Root causes

### 1. Startup did not clear stale setup state when the integration was absent

Startup called `RuntimeHost.bridgeStatus()`, but `launcher/electron/main.cjs` only reconciled state
inside `if (route.installed)`. When the authoritative result was `installed=false`, it left
`coreSetupComplete=true`, `bridgeEnabled=true` and `codexRestartRequired=true` untouched, started the
configured Provider anyway and launched the catalog-verification monitor. The UI then permanently
showed **Restart Codex**, while the local-program route button stayed disabled because catalog
verification could never occur.

### 2. The next reinstall would have failed on the preserved provider table

The prior safe OpenAI restoration intentionally allowed the inactive
`[model_providers.chatgpt_web_http]` definition to remain. Provider v7 correctly requires explicit
`--replace-codex-route` authority before adopting any pre-existing table with that identifier, even
though it records and restores the previous table byte-for-byte. Launcher `setupCore()` did not pass
that flag. Therefore resetting the stale UI alone would have exposed a second deterministic failure
when the user clicked Install.

## Minimal implementation

Changed:

```text
launcher/electron/state.cjs
launcher/electron/main.cjs
launcher/electron/runtime.cjs
launcher/tests/state.test.cjs
launcher/tests/design-contract.test.cjs
launcher/tests/runtime-host.test.cjs
```

`bridgeRouteStartupPlan(current, route)` is a pure, validated startup reconciliation function:

```text
route installed + active
  -> core setup true
  -> bridge state active
  -> start configured runtime

route installed + disconnected
  -> core setup true
  -> bridge state false
  -> do not start runtime

route not installed
  -> bridge state false
  -> core setup false
  -> catalog verification false
  -> restart-required false
  -> do not start runtime
```

An impossible `installed=false, active=true` result fails closed. Startup writes only changed fields,
publishes the corrected state and emits the sanitized `bridge.route_state_reconciled` event.

The explicit user-triggered core Setup now supplies `--replace-codex-route`. This reuses Provider
v7's existing journal, exact-baseline restoration, ownership checks, atomic write/compensation and
model-cache invalidation. Automatic runtime upgrade was not changed and still follows the existing
journal ownership path. No renderer directly edits TOML.

## Red/green evidence

State reconciliation test before implementation:

```text
state.test.cjs: 4 pass / 2 fail
failure: bridgeRouteStartupPlan is not a function
```

After implementation, one assertion initially required a redundant write of an already-false field.
The test was corrected to verify the projected final state rather than implementation noise. Final
focused state/design result:

```text
26 pass / 0 fail
```

Setup replacement test before the runtime flag:

```text
runtime-host.test.cjs: 22 pass / 1 fail
failure: --replace-codex-route absent
```

After the one-argument implementation, combined focused result:

```text
runtime-host + state + design: 49 pass / 0 fail
```

## Complete validation

```text
root typecheck                                      PASS
all repository tests, durable installed Bun        458 pass / 0 fail / 1 skip / 6220 expectations
Launcher tests, real bundled Node                   171 pass / 0 fail / 1 skip
Launcher typecheck + renderer production build     PASS
git diff --check                                    PASS
read-only project route status                      installed=false / active=false / errors=[]
```

The single skip is the Linux AppImage execution test on Windows. Automated tests did not use or
modify the real user Codex config.

A read-only projection using the user's actual four Launcher state fields and the real route-status
result produced:

```text
before: core=true, catalog=false, restart=true, bridge=true
after:  core=false, catalog=false, restart=false, bridge=false
shouldStartRuntime=false
```

This proves the next updated Launcher process will leave the impossible waiting state without manual
state-file editing. It is not yet a claim that the subsequent authenticated user install/catalog
refresh passed; that is the exact manual gate below.

Final post-push control-plane observation remained read-only:

```text
model/provider: gpt-5.6-sol / openai
route status: installed=false / active=false / errors=[]
config SHA-256: 8FE2BEAE603EC331DF18D8B0D2191BDAD7DDEBC4109E0A67E1F8AEA03D40D3E5
config mtime UTC: 2026-08-10T01:50:02.1539067Z
```

The mtime was already observed during diagnosis immediately after the user's Codex restart. This
development turn executed no route/setup/config mutation command, so it does not attribute that
external write to a specific actor or attempt to restore an older hash.

## Exact next manual gate

The currently running source Electron process still contains the old code. After this change is
committed and pushed, the user should:

```text
1. Fully exit Codex Web GPT from the tray and stop the old `bun run app` PowerShell process.
2. Start the updated source again from F:\Tools\repos\codex-chatgpt-web with `bun run app`.
3. Wait a few seconds for startup route reconciliation.
4. Open Setup. Step 3 must now show an enabled Install action, not a disabled Restart Codex action.
5. Click Install once. The Launcher will explicitly invoke the reversible v7 replacement path.
6. Wait until Setup asks for one Codex restart; keep the Launcher running.
7. Completely exit/reopen Codex.
8. Wait for the first successful native model-catalog request. Step 3 must become Installed/green.
9. Open a new Codex task and choose ChatGPT Web — High for the full-chain test.
```

Do not manually delete the preserved provider table or edit `config.toml`. If step 4, 5 or 8 fails,
capture the visible sanitized error and the Launcher Activity event names; do not retry repeatedly.

Implementation and evidence commit:

```text
ca6815b325049067abdad17ff5e3cfc530c57799
fix(launcher): reconcile stale Codex route setup
```

# 47. Native Codex model-picker coexistence and typographic JSON recovery

Date: 2026-08-10 (Asia/Shanghai)

## User request and control-plane baseline

The user reported two problems after a real Codex Desktop test:

1. Official OpenAI models and ChatGPT Web models should be selectable directly from the same native
   Codex model picker. The Launcher must not require an exclusive **OpenAI / this program** route
   switch for normal use.
2. The Native Responses loop was not stable enough to finish tasks. The user explicitly asked for
   the recent real logs to be inspected and for evidence-backed repairs, with long-running stability
   taking priority.

The development/control task remained on the official OpenAI provider for the whole change and test.
Before modifying code:

```text
repository: F:\Tools\repos\codex-chatgpt-web
branch: agent/dev-handoff-visible-text-ipc
local/origin HEAD: 1c01930ec1216da3470a0dc0a11e0c48165157e7
git fetch/switch/pull: PASS / already synchronized
worktree: clean
DEVELOPMENT_HANDOFF.md: read completely (4,017 lines)
CODEX_OPENAI_TAKEOVER_PROMPT.md: read completely (257 lines)
```

The official Codex configuration reference was checked before implementation. It confirms that
`model_provider` selects a provider table and that custom providers can use the Responses wire API.
The repository's existing `/v1/models` implementation already augments the official catalog with
`chatgpt-web/*` entries and transparently passes native model requests through to OpenAI. No new
protocol or second local tool executor was required.

## Sanitized evidence from the user's preceding real Desktop test

The prior Desktop test contained four unique Native traces. Each trace had exactly one real browser
turn start. Two traces produced usable tool decisions; two traces completed in the browser but were
reported to Codex as:

```text
ChatGPT native tool relay returned invalid JSON:
JSON Parse error: Unterminated string
```

For each failed logical request, Codex made five retries. The Provider emitted five settled cached
replays and did not start another browser turn or Temporary Chat. Therefore replay/idempotency was
working; the retry loop was faithfully replaying one already-settled parser failure.

The completed-turn screenshots for both parser failures showed a full, visually closed object, but
the DOM had rendered the JSON's structural ASCII quotes as Unicode typographic quotes (`“` and `”`).
This is invalid JSON even though the object looks complete to a human. The parser's later fallback
attempt surfaced `Unterminated string`, which obscured the original typography transformation.

Two unrelated browser diagnostic screenshots at the `send-accepted` checkpoint exceeded their
five-second diagnostic timeout, but the corresponding browser turns later completed. This added
diagnostic latency; it was not the task failure boundary.

The real route journal and top-level config also disagreed before this repair:

```text
journal: installed=true, active=true, version=7
top-level model: gpt-5.6-sol
top-level model_provider: openai
route status error: Codex model changed after setup; refusing to overwrite the user's newer value
```

The Provider table was still installed. Selecting an official model was a legitimate user model
choice, but v7 verification incorrectly treated `model` and `model_provider` as immutable
installation-owned fields.

A later read-only check of the real `models_cache.json` found eight official slugs and zero
`chatgpt-web/*` slugs. This proves that leaving the top-level provider on `openai` across a restart
does not satisfy the user's coexistence requirement: the official provider refreshes an
official-only catalog. The combined Provider must remain the routing/catalog layer even while the
selected `model` is an official slug.

## Root causes

### 1. The Launcher UI modeled provider installation as an exclusive route switch

The existing Provider already returns a combined native + ChatGPT Web catalog. Its native entries
continue to the official OpenAI backend, while `chatgpt-web/*` entries use the browser relay. The
two Launcher route buttons duplicated the model choice at the wrong layer and encouraged stopping
the Provider/removing its route whenever the user wanted an official model.

### 2. Provider v7 owned the user's mutable model selection

`verifyInstalledV7Route()` required the exact setup-time pair:

```text
model=chatgpt-web/high
model_provider=chatgpt_web_http
```

Codex can legitimately persist another installed Web model, a native model through the combined
Provider, or an official model/provider pair selected from its UI. Treating those choices as
configuration corruption caused false-negative setup/status results and made ordinary model-picker
use conflict with the Launcher journal.

### 3. ChatGPT prose typography can corrupt an unfenced machine JSON object

The Native relay prompt already required strict, unfenced JSON and DOM visible-text transport.
ChatGPT nevertheless rendered some machine objects as prose and substituted curly structural
quotes. The existing repairs covered Markdown underscore escapes, raw Windows backslashes,
one-level structural quote escaping and fenced/surrounded JSON, but not U+201C/U+201D delimiters.

## Minimal implementation

Changed product files:

```text
src/adapters/chatgpt-web/native-tool-decision.ts
src/adapters/chatgpt-web/prompt.ts
src/codex-integration.ts
launcher/src/App.tsx
launcher/src/i18n.ts
launcher/src/styles.css
```

Changed regression files:

```text
tests/native-tool-decision.test.ts
tests/prompt-contract.test.ts
tests/codex-integration.test.ts
launcher/tests/design-contract.test.cjs
```

### Parser repair

`buildJsonAttempts()` now adds a fallback candidate that replaces U+201C/U+201D with ASCII U+0022.
The exact received text and all pre-existing candidates are attempted first, so valid JSON containing
legitimate curly punctuation is not modified. The Native relay prompt now also explicitly requires
ASCII U+0022 delimiters and forbids typographic replacements.

The regression fixture uses an unfenced, all-curly `tool_call` object and proves that it becomes one
validated `shell_command` request with intact arguments.

### Provider installation versus model selection

The v7 journal still owns and verifies:

```text
[model_providers.chatgpt_web_http]
provider base URL and Responses capabilities
managed remote-compaction and multi-agent compatibility settings
absence of conflicting openai_base_url/model_catalog_json overrides
the exact reversible pre-install baseline
```

For a standard built-in OpenAI baseline with no foreign base URL or catalog override, it no longer
owns the current model selection. These states are recognized without declaring journal corruption:

```text
chatgpt_web_http + any model from the Provider's combined catalog (catalog active)
openai (or the built-in default) + a non-chatgpt-web model (detached catalog; repair required)
```

An inconsistent `chatgpt-web/* + openai` pair and foreign providers still fail closed. Preflight
does not overwrite a legitimate official model selection. `route connect`, idempotent Setup and the
Launcher startup repair preserve that selected model while normalizing only `model_provider` back
to `chatgpt_web_http`; they also invalidate the official-only model cache so Codex fetches the
combined catalog again. `route status` exposes this distinction as `catalogActive`.

During uninstall/disconnect:

- a newer native model selection is preserved;
- a built-in OpenAI provider selection is preserved;
- a selected `chatgpt-web/*` model is restored to the recorded pre-install native model;
- the managed Provider table and managed feature values are removed/restored exactly as before.

Foreign-route replacement keeps the original strict ownership behavior.

### Launcher model page

The Renderer no longer exposes the two mutually exclusive route buttons or the duplicate bridge
route switch in Settings. The first page now reports both model families as simultaneously
available and instructs the user to switch from Codex's native model picker after the one required
post-install restart. On startup, an active journal with `catalogActive=false` starts the runtime,
preserves the selected native model, reconnects the combined Provider, invalidates the stale model
cache and sets the existing restart/catalog-verification flags. The underlying IPC remains for
lifecycle/recovery compatibility, but normal UI use no longer disconnects the Provider merely to
select an official model.

## Regression and build evidence

Focused tests after implementation:

```text
native-tool-decision + prompt-contract + codex-integration:
  67 pass / 0 fail / 313 expectations

Launcher tests with the real bundled Node runtime:
  172 pass / 0 fail / 1 skip
```

Complete local validation:

```text
root TypeScript typecheck                         PASS
Launcher TypeScript typecheck                     PASS
all repository tests                              462 pass / 0 fail / 1 skip / 6,240 expectations
standalone runtime bundle                         PASS (dist/runtime)
relocatable runtime smoke                         RELOCATABLE_RUNTIME_SMOKE_OK
Launcher renderer production build                PASS
git diff --check                                  PASS
read-only real route status after source repair   installed=true / active=true / catalogActive=false / errors=[]
```

The single skip is the Linux AppImage execution test on Windows. Automated tests used isolated
homes and did not modify the real user config.

## Authenticated isolated Windows E2E after the repair

The current-source Provider was tested with:

```text
control plane: official OpenAI Codex Desktop
test client: Codex CLI 0.147.0-alpha.6.5 copied from the installed Desktop package into the fixture
CODEX_HOME: isolated disposable directory
CODEX_CHATGPT_WEB_HOME: isolated disposable directory
Provider port: 17842 (ownership verified before and after)
Provider mode/browser host: browser-only / authenticated Launcher browser
sandbox/approval: read-only / never
fixture: one immutable TEST_MARKER.txt
model/provider CLI overrides: none
Native diagnostics: enabled, structural fingerprints only
```

Setup generated journal version 7, the named provider table and the exact managed bootstrap
model/provider pair. `openai_base_url` and `model_catalog_json` were absent. The real config hash was
unchanged before/after setup.

### Round 1: parser and local execution passed

The first Web round returned one `shell_command` decision. Its visible-text structural diagnostic
reported a complete `{...}` object with raw invalid Windows-path escapes. The new parser produced:

```text
decision outcome: tool_calls
tool call count: 1
decision_error diagnostics: 0
Codex command execution: completed
local exit code: 0
captured output length: 34 characters
browser starts for this unique trace: 1
```

There was no `invalid JSON`, `Unterminated string` or generic stream-disconnect signature. This is
real evidence that the repaired machine-JSON path can now reach local Codex execution instead of
ending at the parser.

### Round 2: continuation identity passed, Web upstream failed

The continuation request contained both the originating `function_call` and its
`function_call_output`. Their privacy-safe `call_id` fingerprints were identical. The Provider
started exactly one new browser turn for this new execution key, as required.

ChatGPT Web then displayed `Something went wrong` before returning a final decision. The Provider
classified every client attempt as:

```text
response.failed
error.type: server_error
error.code: upstream_server_error
retryable: true
```

Codex made five retries. All five were settled replays of the same continuation execution key; there
was no second browser start or Temporary Chat for that key. This run therefore proves:

```text
function_call -> local Codex execution                  PASS
same-call_id function_call_output in continuation       PASS
one browser start per unique execution key              PASS
retry/replay idempotency after upstream failure         PASS
typographic/escape parser failure signature absent      PASS
final answer marker                                     NOT REACHED (Web upstream failure)
```

Per the established failure policy, the last boundary is an independent ChatGPT Web/browser
upstream failure. It is not evidence to roll back the visible-text IPC, parser, Responses call
identity or replay fixes. A natural-task gate was not started because the deterministic marker did
not reach final completion.

## Integrity and cleanup

```text
fixture SHA-256 before/after: identical
real config SHA-256 before/after:
  505C8D330065ABB3613E23C01FA5E5B292B9635AEF9E006F94EF45484723F9C4
isolated Provider process: stopped after PID/port ownership verification
port 17842: released
disposable root: moved to the Windows Recycle Bin; recoverable
credentials/cookies/profile/Authorization content printed or committed: none
```

## Exact next steps for the next developer/tester

1. Start the newly built Launcher source/package; the process that was already running during this
   change still contains the previous Renderer and Provider code. Startup should preserve the
   current official model, change only the provider layer back to `chatgpt_web_http`, invalidate the
   official-only cache and request one Codex restart.
2. Complete Setup once only if startup reports the integration absent, then fully restart Codex once
   so the combined catalog is loaded.
3. Confirm the Launcher **Models** page shows both **Official OpenAI models** and **ChatGPT Web
   models** as available, with no route-switch buttons.
4. In Codex's own model picker, select an official model, start a harmless task, then select
   **ChatGPT Web — High** without using Launcher route controls. A read-only `route status` must stay
   `errors=[]` after each legitimate choice.
5. Repeat the deterministic isolated Runbook once when the Web surface is healthy. Pass requires the
   final `FULL_CHAIN_E2E_OK` marker; do not retry new identities until an upstream failure happens to
   disappear.
6. Only after that marker passes, run the fresh natural project-inspection gate described in
   `docs/FULL_CHAIN_E2E_TEST_GUIDE.md`.
7. If `Something went wrong` recurs, preserve the structured `upstream_server_error`, browser-start
   count and replay count as an upstream incident. Do not weaken idempotency or accept malformed
   local commands to manufacture a green result.

The current implementation materially improves the chain and reaches real local execution plus
continuation, but this specific live run is not a claim of perfect or final-answer-complete
reliability because the second Web round failed upstream.

# 48. Aggregate provider authentication, Windows proxying and final full-chain completion

## User report, authority and starting point

The user restarted Codex after the section-47 coexistence repair and observed two failures:

1. Codex showed the local program route, but the official OpenAI connection/models disappeared.
2. Entering the test keyword produced no visible reaction in the Launcher-owned ChatGPT browser.

The requested product behavior is one native Codex model picker containing both official OpenAI
models and `chatgpt-web/*` models. The user must not have to disconnect/reconnect providers to
switch model families. Stability over long-running use is the primary requirement.

The control session remained on the official OpenAI model. The tested program was always a child
Provider/Codex/browser fixture, never the development control plane.

Starting repository state:

```text
branch: agent/dev-handoff-visible-text-ipc
HEAD/origin: b656af666b5b47d0c5310dad9499aac36cfd817f
worktree: clean before this repair
real Codex config: read-only evidence only
```

`docs/DEVELOPMENT_HANDOFF.md` and `docs/CODEX_OPENAI_TAKEOVER_PROMPT.md` were read completely before
code changes. No reset/clean operation was used.

The official Codex configuration contract was rechecked before implementation. It confirms that
`model_provider` is one global provider selection, custom providers use the Responses wire, the
user-level config is `~/.codex/config.toml`, and `requires_openai_auth` controls whether Codex sends
its normal OpenAI credential to that provider. Therefore coexistence is implemented through one
aggregate provider/catalog; it is not two simultaneously selected top-level providers.

## Sanitized real-machine evidence

Read-only inspection established:

```text
real config model: gpt-5.6-sol
real config model_provider: openai
installed local provider: chatgpt_web_http at 127.0.0.1:17841/v1
installed provider requires_openai_auth: false (legacy section-47 state)
route journal installed/active: true/true
catalogActive: false
real models cache: official entries only; no chatgpt-web/* entry
listener on 17841: none
Launcher/Electron/Bun program process: none
launcher-state autoStart: true
```

The real config integrity anchor was recorded without printing its contents:

```text
SHA-256: 99C0948FBDDFE0981330F55B6850B99197F29C5AE9261679D45A3AD256F4300E
mtime UTC: 2026-08-10T05:45:51.7275518Z
```

Launcher activity showed that an earlier source-development Launcher had started the Provider,
repaired the route, authenticated the browser and recovered a Cloudflare challenge. That source
process was no longer alive after the later Codex restart. Source-mode PowerShell development
launches are not a durable login/tray installation; the packaged Launcher is the supported
persistent owner.

Windows network evidence was also decisive:

```text
proxy environment variables: absent
WinHTTP: direct
WinINET proxy: enabled on loopback
Provider official-upstream socket: direct SYN_SENT / no useful response
same Bun request with explicit HTTP_PROXY/HTTPS_PROXY: HTTP 200 from chatgpt.com
```

The proxy endpoint and owning process were inspected locally but are intentionally not copied into
committed diagnostics. No authorization value, Cookie, browser descriptor token or profile content
was printed or committed.

## Root causes

### 1. The runtime was not alive

The provider configuration alone cannot move a Codex task into the browser. With no Launcher and
no listener on the configured loopback port, Codex has nothing to call and the browser cannot
react. The packaged app must stay running in the system tray; closing a source PowerShell process
also closes its runtime ownership.

### 2. The aggregate provider did not request the credential it needs

Section 47 changed the provider into a combined catalog/router: official slugs are fetched from and
forwarded to the official OpenAI backend; `chatgpt-web/*` slugs use the browser. The managed table
still said `requires_openai_auth=false`. That was valid for the earlier Web-only provider but not
for the aggregate design. The same local endpoint could not authenticate `/v1/models` or an
official `/v1/responses` request.

### 3. Bun did not inherit the user's Windows system proxy

The installed browser and Codex could reach ChatGPT through WinINET. The Bun Provider tried the
official upstream directly because no proxy environment variable was present. This explains why
browser-backed traffic and official passthrough had different behavior on the same machine.

### 4. An empty Web generation had no overall round deadline

One real ChatGPT High turn stayed in a generating state with zero response text for fifteen
minutes. Heartbeats kept the Responses stream open, so the existing stream-idle timeout was not an
overall browser-turn limit. This is unacceptable for long-running task stability.

### 5. ChatGPT changed which DOM node owns effort-slider keys

The current Web UI sometimes renders the semantic slider inside a non-interactive menu row. The
worker focused the row ancestor and pressed arrow keys there. During a continuation it waited the
full 40-second verification budget because `aria-valuenow` never changed. The slider itself is the
stable semantic target.

## Minimal implementation

### Aggregate provider and legacy upgrade

`src/codex-integration.ts` now manages:

```toml
[model_providers.chatgpt_web_http]
name = "ChatGPT Web HTTP"
base_url = "http://127.0.0.1:<configured-port>/v1"
wire_api = "responses"
requires_openai_auth = true
supports_websockets = false
supports_standalone_web_search = false
stream_idle_timeout_ms = 300000
```

Journal version remains 7. This is a compatible correction, not a new route schema. An existing v7
journal with `requires_openai_auth=false` is first verified against its recorded table, then the
managed base URL/auth fields and journal are upgraded transactionally. The current selected model
is preserved, `model_provider` is normalized to `chatgpt_web_http`, and the stale model cache is
invalidated. Foreign drift still fails closed. `catalogActive` remains false until both the
aggregate provider is selected and the corrected auth flag is recorded, which makes Launcher
startup repair old installations automatically.

Regression: `tests/codex-integration.test.ts` creates an exact legacy unauthenticated v7 fixture,
selects an official model, writes a stale cache, activates the route, and proves model preservation,
auth upgrade, journal upgrade, cache invalidation and healthy catalog status.

### Windows proxy adoption

New `src/system-proxy.ts` is invoked by `src/cli.ts` immediately before `serve` loads its config.
On Windows only, and only when none of the upper/lower-case `ALL_PROXY`, `HTTPS_PROXY` or
`HTTP_PROXY` variables is already set, it reads the current user's Internet Settings with hidden,
bounded `reg.exe` execution. It accepts an enabled single proxy or protocol map, normalizes only
HTTP/HTTPS URLs, rejects embedded credentials and unsupported schemes, sets HTTP/HTTPS proxy
variables in the child process, and adds `127.0.0.1`, `localhost` and `::1` to `NO_PROXY`.

The function never logs the proxy value and fails open to the previous direct-network behavior if
registry inspection or parsing fails. Explicit operator configuration always wins. Five isolated
regressions cover parsing, protocol maps, unsafe values, precedence, loopback bypass and non-Windows
behavior.

### Bounded Web rounds and reliable effort input

`src/config.ts` defines a five-minute default `chatgptWeb.turnTimeoutMs`. This is an overall Web
model-round deadline in addition to stream idle detection; it bounds an upstream page that keeps
generating without usable text.

`src/adapters/chatgpt-web/browser-worker.ts` now focuses and presses the semantic effort slider
directly. The existing value verification and 40-second bounded failure remain intact. Contract
tests prevent a return to the non-interactive menu-row ancestor.

### Durable product and UI instruction

The product version is 2.0.1 across the root package, Launcher package, runtime constant and Unix
installer. Launcher copy now explicitly tells the user to keep Codex Web GPT running in the system
tray, restart Codex once after installation, and then switch model families in Codex's own model
picker. Generated `launcher/artifacts/` output is ignored by Git but remains locally available to
the tester.

Changed implementation/release files:

```text
.gitignore
package.json
launcher/package.json
scripts/install.sh
src/version.ts
src/codex-integration.ts
src/system-proxy.ts
src/cli.ts
src/config.ts
src/adapters/chatgpt-web/browser-worker.ts
launcher/src/i18n.ts
```

Changed regression/documentation files:

```text
tests/codex-integration.test.ts
tests/system-proxy.test.ts
tests/runtime-layout.test.ts
tests/browser-worker-contract.test.ts
launcher/tests/design-contract.test.cjs
launcher/tests/runtime-supervisor.test.cjs
docs/FULL_CHAIN_E2E_TEST_GUIDE.md
docs/DUAL_CODEX_TEST_ARCHITECTURE.md
PROVIDER_V7_IMPLEMENTATION_TASK.md
PROVIDER_V7_IMPLEMENTATION_REPORT.md
docs/DEVELOPMENT_HANDOFF.md
```

The RuntimeHost test wait was increased from 1 ms to 50 ms because the full real-Node suite could
assert before the first Windows clock tick. Ten isolated repetitions and the full suite passed;
runtime behavior was not weakened.

## Authenticated isolated Windows E2E

The final gate used a disposable root under `%TEMP%`, an isolated `CODEX_HOME`, an isolated
`CODEX_CHATGPT_WEB_HOME`, a copied Launcher user-data/profile directory, an immutable one-file
fixture and a free loopback Provider port. The real authenticated profile was not mutated. Codex
CLI `0.147.0-alpha.6.5` and its helper binaries were copied into the fixture. The control Codex
remained the official Desktop session.

Setup produced journal v7, `active=true`, `catalogActive=true`, no route errors and the corrected
authenticated aggregate provider. An authenticated `/v1/models` request returned 11 entries,
including `gpt-5.6-sol` and `chatgpt-web/light`, `chatgpt-web/medium`, and `chatgpt-web/high`.

### Official-model forwarding

With the isolated model set to `gpt-5.6-sol` and the provider still
`chatgpt_web_http`, the auto-adopted Windows proxy reached the official backend in about 16
seconds. The backend then returned the account's real structured usage-limit response, including a
next-use date of 2026-08-16. This proves local aggregate routing and upstream connectivity, but the
account quota prevents claiming a successful official-model answer until it resets or is increased.

### Failure classification retained

One High request displayed `Something went wrong while generating the response`. The Bridge
returned `server_error/upstream_server_error`, retryable true. Five Codex reconnects were settled
replays of the same execution key; the Launcher recorded one real `browser.tab_created`, not six
Temporary Chats. The failure remains a Web upstream incident, not an IPC/idempotency regression.

A separate High request remained in an empty generating state for fifteen minutes before the
external test harness cancelled it; this directly motivated the five-minute product deadline.

A Light response produced malformed/unsafe command JSON. The strict parser/policy failed closed,
no local tool executed, and the fixture hash remained unchanged. This is model output quality, not
the old native-machine-JSON Markdown serializer bug.

### Final deterministic full-chain pass

The passing task used `chatgpt-web/medium`, an ASCII-only deterministic prompt, read-only sandbox,
approval `never`, and exactly this safe command:

```powershell
Get-Content -LiteralPath TEST_MARKER.txt
```

Observed result:

```text
Codex thread: 019fea9c-4688-7720-8034-aaa04fe55d02
round 1 response: resp_272c423767874387b55b554cdc773322
round 1 trace: nr-30bd29252d79
round 2 response: resp_71b4935fc5834050b6c5b2f03cbc9fdd
round 2 trace: nr-5bb555987b55
call_id equality across function_call/function_call_output: true
tool exit code: 0
tool output: CODEX_WEBGPT_V7_FIXTURE_20260810
final answer: FULL_CHAIN_E2E_OK:CODEX_WEBGPT_V7_FIXTURE_20260810
Codex exit code: 0
```

For each trace the Launcher logged exactly one `browser.tab_created`, one `browser.turn_started`,
one `browser.tab_completed`, one `browser.turn_ended`, and one tab release. Provider logs contained
two `response.completed` events. The successful traces contained no `invalid JSON`,
`upstream_server_error`, `stream disconnected` or browser-failure signature.

The fixture SHA-256 remained:

```text
9971C249055F1510C8FF849AB747E43A1E43B4933F16EF334D18FDCB1221C94F
```

The real Codex config hash and mtime remained exactly equal to the anchors recorded above.

## Complete validation and distributable

Final local validation on Windows/Bun 1.3.14:

```text
bun test                                           468 pass / 0 fail / 1 Windows-irrelevant skip / 6268 expectations
Launcher tests with real bundled Node              172 pass / 0 fail / 1 Windows-irrelevant skip
root TypeScript typecheck                          PASS
Launcher TypeScript typecheck                      PASS
standalone runtime bundle                          PASS
relocatable runtime smoke                          RELOCATABLE_RUNTIME_SMOKE_OK
Launcher production build                          PASS
version synchronization                            PASS after synchronizing scripts/install.sh
Windows installer package                          PASS
packaged relocated Launcher smoke                  PACKAGED_LAUNCHER_SMOKE_OK win32/x64
```

Final installer:

```text
F:\Tools\repos\codex-chatgpt-web\launcher\artifacts\codex-web-gpt-2.0.1-win-x64.exe
size: 148303431 bytes
SHA-256: 190D17F5736EBD1D907B070DC0776AB88B115761EAB5122ED8764CADC53329BC
```

The package was built through electron-builder checksum-verified downloads using reachable mirror
endpoints because direct GitHub artifact downloads stalled on this machine. No download integrity
check was disabled.

## Cleanup and security

Only the verified isolated Provider, Launcher, browser-helper and their child processes were
stopped. Ports 60999, 4178 and 61066 were released. The exact resolved disposable E2E root was moved
to the Windows Recycle Bin and is recoverable. The final real config hash/mtime were unchanged.

No Cookie, token, API key, Authorization header, browser descriptor, browser profile or raw
unsanitized diagnostic was added to Git. Automated tests used only isolated temporary homes.

## Current operating procedure and remaining gates

For the user's next Desktop test:

1. Install the section-48 2.0.1 executable above.
2. Open **Codex Web GPT**, log into ChatGPT if requested, complete Setup, and leave the app running
   in the system tray.
3. Fully exit and reopen Codex once so it refreshes the aggregate catalog.
4. Use Codex's native model picker. Select an official slug for official OpenAI, or
   `ChatGPT Web - Light/Medium/High` for the browser route. Do not disconnect the integration to
   change model families.
5. For the first Web test, use Medium and the deterministic read-only marker task from
   `docs/FULL_CHAIN_E2E_TEST_GUIDE.md`. High remains valid but had two live upstream incidents in
   this session; Light's malformed unsafe output was correctly rejected.
6. After the deterministic marker passes in the installed app, run the fresh natural read-only
   project-inspection gate from the same guide. This is the remaining product-level manual gate.

Important honest boundaries:

- The end-to-end browser tool loop is now proven complete, but no unofficial Web automation can be
  guaranteed perfect against future ChatGPT DOM/upstream changes.
- Official-model forwarding is connected, but the current OpenAI account quota prevented a green
  official answer during this run. Retest after 2026-08-16 or after quota is increased.
- `Something went wrong` and malformed model decisions remain structured/fail-closed incidents;
  do not weaken parser, policy, call identity or replay invariants to hide them.
- Long-duration soak testing is still valuable. The five-minute per-round deadline prevents one
  silent Web page from blocking the whole harness indefinitely, while existing health/drain/replay
  bounds remain in force.

# 49. Provider v8 preserves the Codex OpenAI identity and existing Desktop tasks

Date: 2026-08-10 (Asia/Shanghai).

## User report and recovery first

After installing 2.0.1 and restarting Codex, the user saw the local connection but the original
Desktop conversations/tasks and official OpenAI connection appeared to be gone. The requirement is
one unchanged Codex Desktop: existing tasks remain visible and both official OpenAI models and the
browser-backed models are selectable from Codex's native model picker.

Read-only Desktop task inspection found the current task plus many earlier pinned/recent tasks in the
app index. No conversation was deleted. The visible loss correlated with v7 changing the global
provider identity from built-in `openai` to `chatgpt_web_http`.

Before changing source, the installed 2.0.1 route was disconnected with the project's own reversible
transaction. The real top-level route returned to:

```toml
model = "gpt-5.6-sol"
model_provider = "openai"
```

The current development/control task remained on official OpenAI throughout. The running 2.0.1
Provider was treated only as the system under test.

## Takeover baseline and official configuration evidence

```text
repository: F:\Tools\repos\codex-chatgpt-web
branch: agent/dev-handoff-visible-text-ipc
starting local/origin HEAD: ccd2807fba3b08e623face6ac1c834d0f5cecb64
starting worktree: clean
DEVELOPMENT_HANDOFF.md: read completely
CODEX_OPENAI_TAKEOVER_PROMPT.md: read completely
```

The official Codex configuration reference was checked before implementation. It establishes that:

- `model_provider` is one global provider ID and defaults to `openai`;
- `openai_base_url` overrides the API base URL of the built-in OpenAI provider;
- `model_catalog_json` is only a startup-loaded catalog and does not bind individual models to
  different providers;
- project config cannot override provider-routing keys.

Therefore the product cannot model this as two concurrently selected top-level providers. The
correct identity-preserving route is one built-in OpenAI provider pointed at the local Bridge. The
Bridge already routes official slugs to OpenAI and `chatgpt-web/*` slugs to the browser.

## Root cause

The 2.0.1/journal-v7 active route was:

```toml
model_provider = "chatgpt_web_http"
```

That custom global identity made combined model forwarding work, but it changed the Desktop's
provider identity and therefore changed which task/account surface the user saw after restart. A
combined model catalog is not sufficient if it replaces the native provider identity.

The user's inactive v7 journal also reported drift after the safe disconnect. Sanitized comparison
showed that the restored inactive `[model_providers.chatgpt_web_http]` table still contained every
recorded baseline field, but a newer unowned `CODEX_CLI_PATH` assignment and comment had later been
added inside that table. v8 has no reason to modify that inactive table, so treating this harmless
newer field as a migration blocker would be both unnecessary and user-hostile.

## Provider v8 design and implementation

The new managed active route is:

```toml
model = "<current user selection; Setup does not replace it>"
model_provider = "openai"
# Managed by codex-chatgpt-web; uninstall restores prior values.
openai_base_url = "http://127.0.0.1:<configured-port>/v1"
```

`model_catalog_json` remains absent. Codex authenticates as its built-in OpenAI provider and the
Bridge's `/v1/models?client_version=...` endpoint returns the authenticated official catalog plus
`chatgpt-web/light`, `chatgpt-web/medium`, and `chatgpt-web/high`.

Journal v8:

- owns the exact top-level `model_provider="openai"`, local `openai_base_url`, absence of
  `model_catalog_json`, and the three managed feature values;
- records the prior model only so disconnect/uninstall can replace an active `chatgpt-web/*`
  selection with the last native baseline; it does not own ordinary model selection;
- preserves a newer official model selection on disconnect/uninstall;
- does not create, delete, replace or verify the inactive historical
  `[model_providers.chatgpt_web_http]` table;
- migrates active v7 by verifying/restoring the v7 route first;
- migrates inactive v7 while verifying every still-owned route/feature baseline but deliberately
  leaves newer inactive-table fields byte-for-byte;
- retains v2-v6 migration, config-path identity, explicit foreign-route replacement, atomic
  compensation, model-cache invalidation, mixed-line-ending behavior and fail-closed drift checks.

The product version is 2.0.2. Launcher copy now explicitly tells the user that the built-in OpenAI
identity and existing tasks are retained. Historical Provider-v7 task/report files are marked as
superseded rather than rewritten as if v7 never existed.

## Regression and real-machine validation

```text
focused integration tests: 39 pass / 0 fail
all repository tests before final packaging: 469 pass / 0 fail / 1 Windows-only skip
root TypeScript typecheck: PASS
Launcher real-Node tests: 172 pass / 0 fail / 1 Windows-only skip
Launcher typecheck/Renderer build: PASS
standalone runtime/licenses/relocatable smoke: PASS
```

The focused suite includes fresh v8 install/uninstall, active-v7 migration, inactive-v7 migration
with the exact newer-table-field shape seen on this machine, v2-v6 migrations, Web/native model
selection, port update, disconnect/reconnect, cache invalidation, exact restoration, foreign drift,
feature drift and Windows/mixed line endings.

A copy of the real config plus real inactive v7 journal was migrated only inside a repository-ignored
isolated directory. Result:

```text
journal version: 8
active/catalogActive/errors: true / true / []
model_provider: openai
openai_base_url: http://127.0.0.1:17841/v1
model_catalog_json: absent
newer inactive-table CODEX_CLI_PATH: preserved
real ~/.codex/config.toml: not modified by the isolated test
```

An authenticated model-catalog probe supplied the copied credential in-memory without printing or
committing it:

```text
HTTP status: 200
models: 11
official: 8
Web: chatgpt-web/light, chatgpt-web/medium, chatgpt-web/high
```

The isolated config then selected `chatgpt-web/medium` and launched the installed Codex CLI without
`-m` or provider overrides. Real result:

```text
model_provider: openai
openai_base_url: local Bridge
browser function_call: shell_command reading TEST_MARKER.txt
first local execution: failed truthfully because Windows cancelled the sandbox setup helper
second local execution: exit 0, real marker returned
continuation: one client decoding reconnect, then completed
final: FULL_CHAIN_E2E_OK:CODEX_WEBGPT_V8_IDENTITY_FIXTURE_20260810
Codex exit: 0
elapsed: about 444 seconds across the complete multi-round task
```

This proves the exact requested identity-preserving closed loop. It also shows an honest remaining
stability cost: Web model rounds can take several minutes, and one transport retry still occurred.
No local result was fabricated and the task progressed through the real failure.

## Exact next actions

Completed after the source E2E:

```text
2.0.2 installer: F:\Tools\repos\codex-chatgpt-web\launcher\artifacts\codex-web-gpt-2.0.2-win-x64.exe
size: 148303555 bytes
SHA-256: A30C929A9EAA7C8B1EC8B21D0B6E5654D60248E8E870C62A1D15F999BF39F937
packaged relocated smoke: PACKAGED_LAUNCHER_SMOKE_OK win32/x64
installed file version: 2.0.2
installed Provider health version: 2.0.2
installed route: v8 / active=true / catalogActive=true / errors=[]
installed selected model/provider: gpt-5.6-sol / openai
installed authenticated catalog: 11 total / 8 official / 3 Web
Launcher state: core=true / bridge=true / catalog=true / browser smoke=true
autostart + keep-running-on-close: true / true
current Desktop task index after v8 install: 21 pinned + 10 requested recent entries accessible
real config SHA-256 after authorized v8 install: E0EA60B8F288CBEE65F22EB45A0F085223EBF09EBD4F33E163B874BF715E1772
real config mtime UTC: 2026-08-10T10:46:19.6110397Z
```

The first package command used Bun's temporary Node shim and remained silent until its 15-minute
bound. Only the exact owned Builder PID was stopped; its empty temporary directory was recycled.
The successful package used the bundled real Node runtime and checksum-verifying Electron mirrors,
then finished NSIS in about 8 minutes 55 seconds. No download integrity check was disabled.

Remaining user-visible gate:

1. Fully restart Codex once. Confirm the original task list remains visible and the native model
   picker contains official models plus ChatGPT Web Light/Medium/High.
2. Run the deterministic v8 marker once from the installed Desktop, then one fresh natural read-only
   project inspection task.
3. Record task-list/model-picker observation and installed Desktop E2E
   outcome here; commit and push the final evidence.

Do not reintroduce the named global-provider v7 route merely because it historically passed CLI
tests. Do not promise that unofficial browser automation can eliminate ChatGPT Web upstream latency,
DOM changes or service failures. Preserve structured errors, strict local policy and replay identity.

Implementation, regression, package and installation evidence commit:

```text
989ce9b
fix(codex): preserve OpenAI identity in v8 route
```
