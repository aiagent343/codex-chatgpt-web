# Long-running stability runbook

This runbook defines what “stable for a long time” means for `codex-chatgpt-web` and how to prove it
without switching the development Codex away from official OpenAI, modifying the real Codex config,
or generating unbounded ChatGPT Web traffic.

Read these files first:

```text
docs/DEVELOPMENT_HANDOFF.md
docs/FULL_CHAIN_E2E_TEST_GUIDE.md
docs/CODEX_OPENAI_TAKEOVER_PROMPT.md
```

## Stability contract

A run is stable only when all of the following remain true:

1. Every unique Native execution key starts at most one browser round while its replay entry is
   retained. HTTP/SSE disconnects detach the client but do not cancel that browser work.
2. A `function_call_output` request is a new model round and is not collapsed into its preceding
   `function_call` request.
3. `/healthz` reports Native work in both `active_browser_turns` and
   `active_native_relay_turns`. `cached_native_relay_runs` never exceeds 256 in the current runtime.
4. Drain refuses new work. Shutdown refuses while any ordinary or Native browser turn is active.
   Explicit cancel aborts both types and releases their lifecycle state.
5. Completed replay entries expire 10 minutes after their most recent replay. Active work is never
   evicted to satisfy the replay-cache limit.
6. Web `Something went wrong` remains a structured `upstream_server_error`; it is not reported as a
   successful task and is not retried under a new identity until an accidental success occurs.
7. Cookie, token, Authorization, profile and raw prompt/tool/result content never enter the report.
8. The real `~/.codex/config.toml`, fixture hash, process ownership and selected port remain intact.

These are process-lifetime guarantees. Settled Native replay decisions are currently memory-only;
a Provider crash/restart is not an exactly-once boundary. Planned restarts must drain first. A crash
recovery test must record possible duplicate submission honestly rather than calling it a pass.

## Required local gate

Use the durable installed Bun, not a temporary nested Windows shim:

```powershell
Set-Location 'F:\Tools\repos\codex-chatgpt-web'
C:\Users\PC\.bun\bin\bun.exe run typecheck
C:\Users\PC\.bun\bin\bun.exe test
C:\Users\PC\.bun\bin\bun.exe run build
C:\Users\PC\.bun\bin\bun.exe run licenses
C:\Users\PC\.bun\bin\bun.exe run smoke
C:\Users\PC\.bun\bin\bun.exe run --cwd launcher build
```

Run Launcher tests with a real Node executable. On the 2026-08-10 control machine it was:

```powershell
$testFiles = @(Get-ChildItem -LiteralPath launcher\tests -Filter '*.test.cjs' |
  Sort-Object Name | ForEach-Object { $_.FullName })
& 'C:\Users\PC\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe' --test @testFiles
```

The lifecycle gate must include the named regressions in:

```text
tests/turn-broker-lifecycle.test.ts
tests/server-lifecycle.test.ts
tests/native-relay-error-idempotency.test.ts
```

The 5,000-round test is a completed-round/resource-bound stress test, not a substitute for the real
browser soak.

## Authenticated preflight

Follow `docs/FULL_CHAIN_E2E_TEST_GUIDE.md` for isolation and ownership. Use a new disposable test
root, isolated `CODEX_HOME`, isolated `CODEX_CHATGPT_WEB_HOME` and one verified free loopback port.
Never print the Launcher browser descriptor or control token.

Stop before submitting a prompt if any of these occurs:

- Launcher descriptor ownership or PID cannot be proved;
- ChatGPT authentication or Temporary Chat cannot be verified;
- the semantic effort control/menu cannot be opened and inspected;
- another active browser task owns the Launcher surface;
- the selected Provider port has an unknown listener;
- the real Codex config hash or mtime changes.

Do not repeatedly rerun a failed preflight. Capture one bounded, sanitized result and classify the
first broken boundary.

## Staged real stability gate

Advance one stage at a time:

### Stage A: deterministic closed loop

Run the marker task from the full-chain guide. Require:

```text
function_call
-> local Codex tool exit 0
-> matching call_id function_call_output
-> Web continuation
-> exact final marker
```

For every unique execution key require one Native trace and one browser start. Replay the exact
request once and require zero additional browser starts.

### Stage B: natural bounded task

Use a fresh disposable fixture. Inspect structure, read configuration, run one preflight-proven safe
check, then summarize only real outputs. Keep concurrency at one. Stop on repeated equivalent tool
declines rather than generating alternatives indefinitely.

### Stage C: one-hour soak

- Poll `/healthz` every 30 seconds; health polling must not create browser work.
- Run at most one deterministic or natural canary every 15 minutes.
- Never overlap canaries.
- After each canary require `active_http_turns=0`, `active_browser_turns=0`,
  `active_native_relay_turns=0` and `cached_native_relay_runs<=256`.
- Include one controlled HTTP disconnect/replay and prove one browser start.
- Drain and resume once while idle. Do not terminate the Provider under active work.

### Stage D: eight-hour soak

Run only after Stage C passes. Poll health every minute and run at most one canary every 30 minutes.
Record process working set, handle count, active counts and cached count as numeric time series. A
single noisy memory sample is not a leak; investigate a sustained post-warmup rise that does not
plateau after the replay cache has reached its bound.

### Stage E: 24-hour soak

Run only after Stage D passes. Poll health every two minutes and run at most one canary per hour.
Include one planned idle drain/shutdown/start cycle. Because replay decisions are process-local, do
not replay a pre-restart request and call a second browser start an idempotency regression; record it
as the current crash/restart boundary.

## Pass/fail report

Record only sanitized evidence:

```text
branch and exact SHA
Windows / Bun / Node / Codex versions
stage and start/end time
number of unique execution keys, starts and replays
maximum active HTTP/browser/Native counts
maximum cached_native_relay_runs
working-set and handle-count trend after warmup
completed / structured upstream failure / parser failure counts
drain, cancel and planned restart results
real Codex config hash/mtime before and after
owned process and port cleanup
```

Fail the stage for duplicate browser starts within one retained execution key, stuck active counts,
cache count above 256, shutdown acceptance during active Native work, unstructured terminal errors,
process crash, ownership drift or secret leakage. Report Web UI failure separately from local
lifecycle failure.

## Trigger keyword

Send this to an official OpenAI-backed Codex Desktop task:

```text
CODEX-WEBGPT-LONG-STABILITY @ F:\Tools\repos\codex-chatgpt-web :: READ docs/DEVELOPMENT_HANDOFF.md, docs/LONG_RUNNING_STABILITY_RUNBOOK.md, AND docs/FULL_CHAIN_E2E_TEST_GUIDE.md; EXECUTE THE NEXT UNPASSED ISOLATED STAGE WITHOUT CHANGING THE REAL CODEX CONFIG
```
