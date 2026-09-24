# Codex Web GPT 2.0.3 Workbench acceptance — 2026-08-11

## Frozen scope

- Baseline: `6ac72ae183e4ddc6047e89227e3c122937468847`
- Feature branch: `feature/web-workbench`
- Codex CLI: `0.146.1`
- Provider: `127.0.0.1:17841`
- Workbench: `127.0.0.1:17842`
- The stable nonce-framed semantic relay, transient recovery, launcher lifecycle, and official Codex Desktop OpenAI route were not replaced.

## Product boundary

Workbench is a loopback-only conversation and history manager. It invokes the isolated Codex CLI and preserves the authoritative CLI thread with:

```text
codex ... exec resume --json --skip-git-repo-check <thread-id> -
```

The prompt is supplied through standard input. Workbench does not rebuild context from transcript text and does not automate the ChatGPT DOM. SQLite WAL stores the local projection, event timeline, tool records, and Codex thread registry under `%APPDATA%\Codex Web GPT\workbench`.

## Automated verification

- Full regression: `544 pass`, `1 skip` (Linux-only update worker), `0 fail`; 545 tests / 58 files.
- Workbench-focused regression: `19 pass`, `0 fail`.
- Root and Launcher TypeScript checks: pass.
- Runtime build and relocated runtime smoke: pass (`RELOCATABLE_RUNTIME_SMOKE_OK`).
- Windows packaged Launcher smoke: pass (`PACKAGED_LAUNCHER_SMOKE_OK win32/x64`).
- Scale regression: 100 conversations / 500 messages.
- Security regression: exact loopback host, Origin and CSRF enforcement, session cookie, CSP, input/path limits, and no secret fields in public payloads.

## Real browser/CLI evidence

- Restart continuity: `JDCLOUD_CONTINUITY_82731` was recovered after closing and reopening Workbench through the persisted Codex thread id.
- Conversation isolation: conversation A returned only `AAA111`; conversation B returned only `BBB222`; their Codex thread ids were distinct and both cross-marker checks were false.
- Real shell: `TOOL_CALL -> TOOL_OUTPUT -> ASSISTANT -> final` completed.
- Failed tool recovery: `Get-Date -NonexistentParameter` produced a PowerShell error, the output continued through ChatGPT Web, corrected `Get-Date` completed, and a final answer was stored.
- Same-thread run: 20 USER events, 20 ASSISTANT events, three TOOL_CALL/TOOL_OUTPUT pairs, one persistent thread id, no duplicate tool dispatch, and final conversation state `idle`.

## Stability evidence

The independent 30-minute soak completed successfully:

- Duration: 30 minutes (`1801.7` seconds wall time)
- Turns: 1,756
- Messages/events: 6,464
- Conversations: 1
- Active turns at completion: 0
- Heap growth: 432,401 bytes
- Peak heap: 2,402,270 bytes
- Peak RSS: 73,969,664 bytes
- SQLite integrity: `ok`

A follow-up instrumented audit completed 21 turns / 75 observed events and recorded:

- active turns: `0 -> 0`
- Workbench listener delta: `0`
- process listener delta: `0`
- pending promises: `0`
- stale conversations: `0`
- orphan child processes: `0`
- SQLite errors: `0`
- SSE reconnect errors: `0`

## Installed package verification

- Installer: `launcher/artifacts/codex-web-gpt-2.0.3-win-x64.exe`
- SHA-256: `4602B40CA1130C74CB9DCD8C14CBC097A3F9A482C8633C651764A5D422474893`
- Silent installer exit code: 0
- Installed runtime: `%USERPROFILE%\.codex-chatgpt-web\versions\2.0.3-win32-x64`
- Packaged assets: `app/workbench/index.html`, `styles.css`, and `app.js`; each returned HTTP 200 from the installed runtime.
- Backend bundle contains Workbench server, history importer, Codex runner, and Bun's `bun:sqlite` runtime.
- Installed health: Provider `ok`, Workbench `ok`, active turn counts 0.
- Bindings: only `127.0.0.1:17841` and `127.0.0.1:17842`.
- Persistent database: WAL, `integrity_check=ok`, seven resumable links, zero stale running conversations.

The installed Workbench is intentionally left running and open for the user's final interactive acceptance. No stable tag, stable backup branch, push, or merge is part of this checkpoint.
