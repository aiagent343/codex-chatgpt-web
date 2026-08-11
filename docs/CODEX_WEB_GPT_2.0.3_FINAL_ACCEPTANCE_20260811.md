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
487 pass
1 platform skip (Linux AppImage execution on Windows)
0 fail
488 total across 48 files
Launcher TypeScript: passed
Provider and Launcher production builds: passed
Windows packaged smoke: PACKAGED_LAUNCHER_SMOKE_OK win32/x64
```

Final Windows artifact:

```text
path: launcher\artifacts\codex-web-gpt-2.0.3-win-x64.exe
size: 148307082 bytes
SHA-256: F3655773F39F2F884D9C4C4D9FDE267DB4E2849FE17DB446B1BCE73B65D66BC3
installed ProductVersion: 2.0.3.0
package app.asar SHA-256: A6BDAE1F85D372AA0491DF36C58B42859672E300AA3402B91A8B2F88EE10DCF3
installed app.asar SHA-256: A6BDAE1F85D372AA0491DF36C58B42859672E300AA3402B91A8B2F88EE10DCF3
package runtime manifest SHA-256: D16CBE0F47E7FE01EC543F1F882FC7504B8C02D74D931A64F2E60D6A50F12ECD
installed runtime manifest SHA-256: D16CBE0F47E7FE01EC543F1F882FC7504B8C02D74D931A64F2E60D6A50F12ECD
```

Package smoke extracted the NSIS artifact to a scratch directory and ran the unpacked application;
it did not silently install the package as part of smoke verification.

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
