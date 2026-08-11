# Codex Web GPT 2.0.3 final acceptance (2026-08-11)

## Scope and routing invariant

This acceptance keeps Codex Desktop on the official OpenAI control plane. The local Provider is
owned only by the isolated WebGPT CLI home:

- Desktop home: `C:\Users\PC\.codex`
- isolated CLI home: `C:\Users\PC\.codex-chatgpt-web\codex-cli`
- isolated integration journal:
  `C:\Users\PC\.codex-chatgpt-web\codex-cli\integration-journal.json`
- Provider endpoint: `http://127.0.0.1:17841/v1`

The Desktop config SHA-256 stayed
`E077BADF79F7BC116184BA968764192EF8D38651B04683893C7BD4B6735E6584` before installation,
after installation, during E2E, and after the Provider shutdown. Its root selection remained
`model_provider = "openai"`, with no active root `openai_base_url` pointing to the local Provider.

## Failure finding and lifecycle repair

The previous disappearance left a supervisor record that still said the Launcher-owned daemon was
ready, while both Launcher and Provider processes were gone. The old logs contained neither an
orderly shutdown nor a crash/WER record. A controlled launch through Windows Shell survived the
transient spawning shell, remained healthy beyond the previous failure window, and completed the
real two-command E2E. The evidence therefore supports external process-tree teardown from the
bounded launch job as the operational cause of that observation, rather than a Provider self-exit.

The audit also found an independent Electron lifecycle gap: `window-all-closed` was not subscribed,
so Electron's default non-macOS exit path could bypass the Launcher's owned `requestQuit` sequence.
The 2.0.3 repair now:

- owns `window-all-closed` and routes normal exits through one explicit quit/exit commit path;
- records synchronous, fsync-backed, redacted JSONL lifecycle evidence;
- records Launcher quit reasons, BrowserWindow and renderer termination, Provider child spawn,
  error, exit and close, and supervisor stop reason/result;
- retains fatal semantics for uncaught failures instead of converting them into false recovery;
- does not add a watchdog, scheduled repair task, or PowerShell restart loop.

## Prior `b0e20e8` regression and package evidence

The following evidence predates the interactive blank-response finding documented below. It remains
valid for the lifecycle and effort-selector fixes, but is not final interactive-product acceptance.

Prior working-tree regression:

```text
494 pass
1 platform skip (Linux AppImage execution on Windows)
0 fail
495 total across 49 files
Launcher TypeScript: passed
Provider and Launcher production builds: passed
Windows packaged smoke: PACKAGED_LAUNCHER_SMOKE_OK win32/x64
```

Final Windows artifact:

```text
path: launcher\artifacts\codex-web-gpt-2.0.3-win-x64.exe
size: 148309076 bytes
SHA-256: D8D1701324772A85ED0AB4E6DAF84DC1630F7A378E39B1C975E8EBC900FA152C
installed ProductVersion: 2.0.3.0
package app.asar SHA-256: AAA12E5568E5CE6D696AA7EE7E73F9B5C242274C8B16BB0CED6AFB54E7158C86
installed app.asar SHA-256: AAA12E5568E5CE6D696AA7EE7E73F9B5C242274C8B16BB0CED6AFB54E7158C86
package runtime manifest SHA-256: C41BCA242F95818E8A621C19B8C1D2534AB6712EAB6EA5943324C137E023B644
installed runtime manifest SHA-256: C41BCA242F95818E8A621C19B8C1D2534AB6712EAB6EA5943324C137E023B644
```

Package smoke extracted the NSIS artifact to a scratch directory and ran the unpacked application;
it did not silently install the package as part of smoke verification.

## multi-turn same-session continuation / reasoning-effort selector regression

### Root cause and repair

Each native tool result continuation is rendered as a new BrowserTurn in a fresh temporary ChatGPT
chat. `runBrowserTurn` therefore re-enters `selectModelAndEffort` for every continuation, even when
the Codex CLI session id is unchanged. The current ChatGPT UI no longer exposes the old
`[role="menuitemradio"]` effort choices on this surface. It exposes an accessible three-position
`[role="slider"]` instead. The old implementation observed zero radio items and ultimately wrapped
the real slider-selection failure as `ChatGPT effort menu did not expose item index 1; item count:
0`. It also advanced a local integer after an Arrow key without re-reading the ARIA value; in real
failed captures one ArrowRight moved the hydrated control from Instant directly to High.

The repair is in `src/adapters/chatgpt-web/browser-worker.ts`,
`src/chatgpt-session.ts`, `src/adapters/chatgpt-web/model.ts`, and the packaged Launcher smoke path
in `launcher/electron/browser-host.cjs`. It now:

- recognizes exact semantic effort labels and no-ops when the requested effort is already selected;
- prefers semantic accessible attributes/text over a fixed menu order;
- supports both radio and ARIA slider surfaces;
- reads the slider min/max/current value after every key, reverses transient overshoot, and uses
  bounded hydration retries;
- reports the requested and observed values when selection cannot converge instead of returning the
  obsolete `item count: 0` wrapper.

### Automated regression

The focused regression names are:

- `reasoning-effort control uses exact semantic labels for pre-menu no-op`;
- `already-correct slider effort is a no-op`;
- `zero radio items use the accessible slider and correct a transient overshoot`;
- `temporarily unhydrated effort slider is retried within a bound`;
- `non-converging slider reports requested target and observed values`;
- `launcher effort slider re-reads DOM state and corrects an overshoot`;
- `one Codex thread completes three sequential tasks across two tool continuations`.

The new focused Browser/relay coverage passed 89 tests; the Launcher browser-host suite passed 43
tests. The complete repository result is the 494-pass, 0-fail, 1-platform-skip result recorded
above. Root and Launcher typechecks, production build, NSIS packaging, and packaged smoke all
passed.

### Real reproduction evidence

The pre-fix failed diagnostics were captured under traces `nr-31e67f6ee5df` and
`nr-30272589e02d`. Both showed `effort-control-ready`, `effort-menu-open-requested`, and
`effort-slider-visible` before `turn-failed`. Their DOM snapshots contained zero radio items but a
real ARIA slider. One capture began at `Instant` and the failed capture ended at `High`, confirming
that the old fixed-index/radio assumption and local counter had diverged from the live UI.

### Automated installed same-session evidence (not interactive acceptance)

The repaired 2.0.3 package was installed and launched. An isolated installed Codex CLI using
`chatgpt-web/medium` then completed three different `codex exec` tasks in the same persisted session
`019fef0c-1666-7463-9f0a-57057136794a`:

1. repository architecture analysis: three read-only Shell calls, all exit code 0, then a complete
   architecture final answer;
2. system and memory inspection: two real PowerShell calls, both exit code 0, then a final answer
   with 31.79 GB total, 16.20 GB used, 15.58 GB available, 50.98% used, and the ten largest
   working-set processes;
3. current time and PowerShell/Codex process inspection: two real PowerShell calls, both exit code
   0, then a complete concise final answer.

All three CLI invocations exited 0 and emitted zero error events. The acceptance window contained
ten BrowserTurns; all ten started, ended, and reached `tab_completed`. Every live diagnostic showed
`effortItems = 0`, while the accessible slider was re-read from ARIA value 2 (`High`) and selected
at value 1 (`Medium`) before the turn continued. The acceptance-window log counts were zero for
the old effort-menu error, `item count: 0`, `stream disconnected`, `10061`, `502`, and reconnect
messages.

This run used originator `Codex Desktop` and source `exec`; it did not use the ordinary interactive
TUI. It proves that the real Provider, browser, native relay, shell, continuation, and final-answer
path worked, but it is not sufficient for final user acceptance.

## Interactive TUI blank-response / BrowserTurn timeout regression

### Real reproduction and timeline

The ordinary interactive command `codex -m chatgpt-web/medium` failed on its first task in session
`019fef28-2819-7522-9e99-00df05de74f8`. The Codex turn id was
`019fef28-78f1-7d93-ba5b-de45c0a66500`, the native-relay/BrowserTurn trace was
`nr-d29e6e87e598`, and the Launcher browser tab was `FcQCFDPaYwDIQOkc`.

The persisted timeline proves that the prompt was attached and submitted successfully. ChatGPT
accepted submission with `generation_running`; the user bubble appeared, the Stop control was
visible, and a response DOM was created. About 32 seconds after submission the Stop control
disappeared, but the assistant turn contained no visible final text or tool decision and exposed no
completed-turn action. The temporary-chat page remained authenticated, with no login, Cloudflare,
error overlay, renderer crash, or lifecycle failure. The old detector waited until the generic
five-minute BrowserTurn deadline and returned only `ChatGPT web turn timed out`.

The automated run and this interactive run used the same Provider, native Responses relay, browser
helper, temporary-chat navigation, model/effort selector, and BrowserTurn implementation. The
automated run used source `exec`, repository cwd, `approval_policy=never`, and
`danger-full-access`; the failed run used source `cli`/originator `codex-tui`, cwd `C:\Users\PC`,
`approval_policy=on-request`, and `workspace-write`. Prompt size, effective Medium UI effort,
14-second effort-selection duration, and send path were all within the successful run's observed
range. The frontend/environment difference is real, but no evidence shows a distinct browser or
relay code path.

### Root cause and repair

Two implementation defects converted the page's empty terminal generation into a vague timeout:

- `ChatGptTurnDomHealthTracker` recognized an empty completion only when a completion action was
  visible. The real terminal state had a response DOM and an observed generation transition from
  running to stopped, but no completion action, so it could never match that branch.
- the configured absolute BrowserTurn deadline began before page acquisition, model/effort
  selection, prompt insertion, and submission. The failed turn consumed about 29 seconds of the
  response budget before ChatGPT accepted the prompt.

The repair in `src/adapters/chatgpt-web/browser-worker.ts` recognizes a response DOM that stops
empty after generation was observed, waits a bounded 10-second terminal grace, and returns the
explicit diagnosis `ChatGPT generation stopped after producing an empty response`. The browser
helper retries that exact condition once in a fresh Temporary Chat; aborts, selector failures,
timeouts, and all other errors remain non-retryable. The parent Provider does not wrap the helper
again, so the retry is globally bounded to one. A 90-second activity-aware idle guard distinguishes
stalls from active generation/DOM growth. The unchanged five-minute hard ceiling now starts only
after ChatGPT accepts submission.

Failure-only diagnostics now persist a bounded response-DOM description and accessibility tree in
addition to the existing URL, screenshot, selector state, composer/send controls, and assistant
snapshot. This does not change normal browser behavior.

Focused regression names:

- `browser DOM health fails closed on a vanished or empty ChatGPT response`;
- `browser response idle timeout refreshes only for explicit activity`;
- `empty-response retries are exact and bounded`;
- `launcher-hosted empty-response retry is owned only by the browser helper`;
- `absolute response timeout starts only after ChatGPT accepts submission`;
- `failed browser diagnostics persist response DOM and accessibility evidence`.

The final interactive TUI acceptance that closes this item is recorded below. It was performed by
a user in an ordinary `codex -m chatgpt-web/medium` session, not by `codex exec`.

## Native relay semantic framing and bounded malformed-envelope recovery

The original native relay required ChatGPT free text to serialize an entire JSON decision. Real
PowerShell commands containing unescaped quotes repeatedly produced invalid JSON before any local
tool could run. The internal relay now uses a unique nonce-framed semantic envelope: ChatGPT chooses
the decision type, tool name, and raw arguments, while the Provider validates the frame and performs
the deterministic Responses/JSON serialization. Strict framing, exactly-one-envelope validation,
length bounds, and bounded whole-decision regeneration remain fail-closed; JSON5, quote repair,
regular-expression guessing, and unbounded retry are not used.

This path is covered by valid, malformed, partial, fenced/prose, special-character round-trip,
property-style, failed-tool, multi-tool, and same-session tests. The real acceptance below confirms
that a PowerShell `ParameterBindingException` can cross the nonce-framed relay as normal tool output,
lead to a corrected second call, and finish normally.

## ChatGPT `Something went wrong` transient recovery

### Real incident and repair boundary

The pre-fix interactive incident was session `019fefda-298b-7ae2-a107-d1083b05da62`, Codex turn
`019fefdf-7152-7203-9cb8-b7c55b0c7feb`, and native trace `nr-8ba7e5b79c39`. The Temporary Chat page
accepted the prompt with `generation_running`, then rendered the response-scoped ChatGPT error card
`Something went wrong`. No local tool had been emitted. Codex HTTP reconnects only replayed the
already-settled failed relay promise, while manually submitting the same task in the same CLI
session succeeded.

The repair at `424c1f8519c53158c4ddd9fcc32ddb99ec0502ab` adds an explicit native relay state machine:
`CREATED`, `SUBMITTED`, `GENERATING`, `TOOL_DECISION`, `TOOL_DISPATCHED`, `TOOL_COMPLETED`,
`CONTINUING`, `FINAL`, `TRANSIENT_ERROR`, and `FATAL_ERROR`. Only the exact response-scoped
`chatgpt_transient_generation_error` is recoverable. Login/subscription failures, authentication,
Cloudflare, selector failures, protocol corruption, malformed envelopes, timeouts, aborts, and
other program errors are not reclassified as transient.

Recovery is bounded to two fresh BrowserTurns after the initial failed BrowserTurn. A pre-tool
failure replays the current semantic request. A post-tool failure replays only the current
continuation containing the already-recorded tool output; it never dispatches the completed call
again. Exhaustion returns `chatgpt_transient_generation_exhausted` with trace, phase, and attempt
count and is cached as a terminal result, preventing transport reconnect loops. Provider-owned
request and response IDs now join trace, BrowserTurn, thread, turn, attempt, and continuation state
in redacted persistent diagnostics.

### Automated regression and soak

Focused coverage includes:

- pre-tool `Something went wrong` followed by tool call and final answer;
- two consecutive transient BrowserTurns followed by success on the third;
- bounded exhaustion with one cached structured error;
- post-tool continuation recovery with no repeat dispatch;
- a write-like mock tool whose effect count remains exactly one;
- failed PowerShell stderr, continuation transient, corrected call, success, and final answer;
- non-transient subscription/authentication/protocol failures with zero automatic retries;
- one interactive-shaped session with ten tasks, twenty logical BrowserTurns, and injected
  continuation transients.

The complete repository result was `524 pass`, `1 Windows-inapplicable Linux AppImage skip`, and
`0 fail` across 52 files. Root and Launcher typechecks, runtime build, NSIS packaging, relocatable
runtime smoke, and packaged Launcher smoke passed. A 30-minute controlled soak completed 2,106
ten-task cycles: 42,120 logical BrowserTurns, 46,332 physical BrowserTurns, and 4,212 injected
transient recoveries. Final active BrowserTurns, Provider relay turns, cached relay entries, pending
browser promises, and listener growth were all zero.

Final package:

```text
path: launcher\artifacts\codex-web-gpt-2.0.3-win-x64.exe
SHA-256: D68595804280558D0F1191A00DC1E4CE46439A3B8C9BEEFAC8E18FDCCED9496F
version: 2.0.3
```

## Final ordinary interactive CLI acceptance

The user completed the four required tasks in one ordinary TUI session:

```text
session: 019ff025-58fb-70c2-9784-d933902b8c7b
originator/source: codex-tui / cli
Codex CLI: 0.146.1
model: chatgpt-web/medium
effort: high
cwd: C:\Users\PC
```

The four Codex turn IDs were, in order:

1. `019ff025-77d6-7a81-ae85-1070e4589bf6` — three distinct read-only shell calls, three matching
   exit-code-0 outputs, then a 2,716-character architecture final answer;
2. `019ff029-d2f9-7dc2-804b-83bb4af2579e` — six distinct PowerShell calls; both CIM attempts
   returned access denied/exit code 1, the model continued with `Get-Process`, `Get-ComputerInfo`,
   and `Measure-Object`, then returned a final answer. Missing complete physical-memory totals are
   an operating-system permission limitation, not a relay failure;
3. `019ff031-228c-74c0-960a-0caf7e5fa1b2` — `Get-Date`, process inspection, two matching
   exit-code-0 outputs, then final answer;
4. `019ff034-122d-7402-99ed-d050a6cff5e1` — call
   `call_web_10e597fa60334b019f75a65d9d76af7b` ran `Get-Date -NonexistentParameter` and returned
   exit code 1 with `ParameterBindingException`; the next continuation emitted the distinct call
   `call_web_62228932d1d5417ca1461925db6baf77`, ran `Get-Date`, returned exit code 0, and produced
   the final answer.

Across the four tasks the CLI journal contains 13 unique calls and 13 matching unique outputs. The
Provider state log contains 17 logical relay traces, 13 unique `TOOL_DISPATCHED` traces, no duplicate
dispatch trace, and four `FINAL` traces. Task 4's final-answer relay initially omitted its nonce
`FINAL_END` marker; the existing bounded semantic-frame regeneration produced a complete frame on
attempt 2 and reached `FINAL`. It did not produce JSON parse failure or a terminal
`native_tool_relay_invalid_envelope` error.

The acceptance interval contained zero `Something went wrong`, transient exhaustion,
`stream disconnected`, BrowserTurn timeout, JSON parse error, terminal invalid-envelope error,
10061, 502, or reconnect-loop records. The final health and stale-state check is recorded in the
private stable-backup manifest created from this acceptance HEAD.

## Real full-chain E2E

The installed Launcher started through Windows Shell ownership. `/healthz` reported version 2.0.3,
status `ok`, and `accepting_turns = true`. The isolated installed Codex CLI then sent a real WebGPT
Medium request through port 17841. The model performed exactly two command executions:

1. wrote `JDCLOUD_WEBGPT_E2E_OK_20260811` as UTF-8 to
   `%TEMP%\JDCLOUD_WEBGPT_E2E_20260811.txt`;
2. read the same file and rejected any mismatch.

Both command executions completed with exit code 0. The file was exactly 30 characters and matched
the requested marker. Codex exited 0 after 200.5 seconds, and the final assistant message was
exactly:

```text
JDCLOUD_WEBGPT_FULL_CHAIN_OK_20260811
```

This demonstrates request -> local Provider -> ChatGPT Web -> function call #1 -> function output ->
function call #2 -> function output -> final response without fabricating a local result.

## Stability and shutdown evidence

The final installed Launcher and Provider remained healthy for 10.49 minutes after E2E; total
Launcher runtime at the final live check was 18.91 minutes. The Provider retained the same PID,
reported `status = "ok"` and `accepting_turns = true`, and recorded no renderer-gone, unexpected
child exit/close, uncaught exception, unhandled rejection, or process-exit event during the window.
After observation, closing the Launcher main window used the explicit owned shutdown path. The
lifecycle log recorded `launcher:window-close`, Provider exit code 0 with `expected = true`,
supervisor result `stopped`, and Launcher exit code 0. Port 17841 then had no listener.

After local shutdown, the same Codex Desktop task executed a fresh local read-only command. The
Desktop config hash and official provider selection were unchanged, and no Codex Desktop process
had a connection to 127.0.0.1:17841.
