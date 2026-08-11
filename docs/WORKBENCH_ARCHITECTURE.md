# Codex Web Workbench

Codex Web Workbench is the local conversation and history surface for the isolated WebGPT Codex CLI. It is deliberately not a second Provider and does not automate ChatGPT DOM state.

## Runtime boundary

```text
Browser (127.0.0.1:17842)
  -> Workbench HTTP/SSE + ConversationManager
  -> Codex CLI 0.146.1 (`exec --json` / `exec resume <thread-id> --json`)
  -> existing Provider (127.0.0.1:17841/v1)
  -> existing BrowserTurn / nonce-framed semantic relay
```

The installed `serve` command starts the Provider and Workbench as separate loopback HTTP servers in the same owned runtime process. Provider request handling, BrowserTurn recovery, native continuation, and relay framing remain unchanged. Provider shutdown invokes Workbench shutdown before the owned runtime exits.

`launchWorkbench()` is exported from `src/workbench/index.ts`. It is the stable start interface for the Launcher and future local shells such as Desktop Pet.

## True session continuity

The first Workbench turn invokes:

```text
codex [global model/cwd/sandbox options] exec --json --skip-git-repo-check -
```

The `thread.started` event supplies the authoritative Codex thread UUID. Every later turn invokes:

```text
codex [global model/cwd/sandbox options] exec resume --json --skip-git-repo-check <thread-id> -
```

Prompts are written through stdin, so command-line quoting never changes prompt bytes. Workbench never rebuilds model context from its own transcript. A transcript without an indexed Codex thread is explicitly read-only.

## Persistence

Durable data lives under `%APPDATA%\Codex Web GPT\workbench\` on Windows:

- `workbench.sqlite` (SQLite WAL)
- `workbench.sqlite-wal` / `workbench.sqlite-shm` while active
- `workbench.log` (redacted structural diagnostics)

Tables:

- `conversations`: title, CWD, model, effort, status, last turn and response
- `messages`: ordered USER / ASSISTANT / TOOL_CALL / TOOL_OUTPUT / ERROR / SYSTEM_STATUS events
- `tool_calls`: one row per Codex command item
- `tool_outputs`: one output per tool call
- `session_links`: Workbench conversation to authoritative Codex thread and rollout

Startup changes stale `running` or `stopping` conversations to `error` and adds an interruption event. It does not replay tools.

## Turn states and dispatch safety

Workbench allows one active Codex execution globally for the MVP:

```text
idle -> running -> idle
              \-> stopping -> idle
              \-> error
```

Tool events are keyed by `(conversation_id, codex_item_id)` and protected by a unique constraint. A completed output has a one-to-one database row. Refresh, SSE reconnect, process restart, and a later `exec resume` therefore cannot cause Workbench itself to dispatch an already completed tool again.

Stopping aborts only the currently owned Codex child. A later user turn resumes the same Codex thread, including its already-recorded tool output.

## Import

Import reads the isolated CLI `state_5.sqlite` in read-only mode and reads rollout JSONL without modifying either source. Indexed threads with an existing rollout are resumable. Orphan rollout files are imported as transcript-only and receive `read_only` status.

## Local security

- Bind is fixed to `127.0.0.1`.
- API requests require a server-generated HttpOnly, SameSite=Strict local-session cookie.
- Mutations additionally require the exact Workbench Origin and an unpredictable CSRF header injected only into the same-origin page.
- Host headers, JSON size, prompt size, title size, model, effort, thread UUID, and absolute existing CWD are validated.
- No CORS opt-in is provided; framing and cross-origin resources are denied.
- Workbench diagnostics record identifiers and state, not prompts, tool content, cookies, authorization, or tokens.
- User-visible event content is passed through bounded secret redaction before it is returned by the HTTP API.
- The MVP executes non-interactive Codex turns with `approval_policy=never` and `danger-full-access`, matching the validated isolated CLI workflow. The UI states this explicitly; users must review the per-conversation CWD before sending. `CODEX_WEB_GPT_WORKBENCH_SANDBOX` can narrow the sandbox for controlled deployments.

## Development

```powershell
bun run workbench
bun test tests/workbench-*.test.ts
```

The standalone command uses port 17842 by default. The Launcher exposes an **Open Workbench** action once the isolated WebGPT runtime is ready.
