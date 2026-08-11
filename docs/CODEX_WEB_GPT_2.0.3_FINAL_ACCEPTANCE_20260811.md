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

## Regression and package evidence

Final working-tree regression:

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

### Installed same-session acceptance

The repaired 2.0.3 package was installed and launched. An isolated installed Codex CLI using
`chatgpt-web/medium` then completed three different tasks in the same persisted session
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
