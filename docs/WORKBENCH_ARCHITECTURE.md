# Codex Web Workbench

> 长期目标架构、正式差距和施工顺序现以
> [智罗盘 AI 目标架构](./ZHILUOPAN_TARGET_ARCHITECTURE.md)、
> [施工方案](./ZHILUOPAN_CONSTRUCTION_PLAN.md) 与
> [Codex/OpenAI 对齐矩阵](./CODEX_OPENAI_ALIGNMENT_MATRIX.md) 为准。
> 本文继续记录当前已实现的 Workbench 结构，不能单独视为目标完成状态。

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
- `artifacts`: conversation-owned generated files, turn id, type, filename, canonical path, MIME, size, SHA-256, backend, slide count, lifecycle status, and bounded failure detail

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

## Deterministic PPTX artifacts

Presentation requests use a product-owned Artifact Service instead of asking the model to author Python, VBA, or PowerPoint COM source code. After any necessary serial read-only shell inspection, the model's final answer supplies only a strict DOM-stable semantic presentation: deck title, `Subtitle:`, then exactly eleven title-plus-point content-page pairs. Workbench binds that final to the already-created conversation/turn artifact request and performs deterministic serialization:

```text
final semantic presentation text
  -> bounded parser
  -> fixed PowerPoint COM helper (preferred when Office is available)
  -> bundled PptxGenJS fallback (no global Python or package installation)
  -> OOXML ZIP + ppt/presentation.xml + slide-count + size + SHA-256 validation
  -> optional PowerPoint read-only reopen validation
  -> SQLite artifact registry
  -> Workbench ARTIFACT card
```

The registry request is created before the turn and owns a random nonce, artifact id, conversation id, turn id, and canonical output root. The normal Workbench path consumes the final semantic text directly in that owned request and never asks the model to serialize or execute a generator command. The standalone installed artifact CLI remains available for controlled generation and emits one nonce-bound result marker; Workbench accepts that compatibility result only when the request identity, MIME type, canonical owner directory, SHA-256, and slide count agree.

Artifact HTTP routes accept registry ids only. They never accept a filesystem path query. Download, open, and reveal actions re-resolve the registered canonical path beneath the product artifact root and verify conversation ownership. The public API omits absolute paths. A missing or moved file remains visible in history with an unavailable state instead of reading a replacement path.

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
- Artifact files can be downloaded or opened only through a conversation-owned registry id; arbitrary-path reads and cross-conversation ids are rejected.
- The MVP executes non-interactive Codex turns with `approval_policy=never` and `danger-full-access`, matching the validated isolated CLI workflow. The UI states this explicitly; users must review the per-conversation CWD before sending. `CODEX_WEB_GPT_WORKBENCH_SANDBOX` can narrow the sandbox for controlled deployments.

## Development

```powershell
bun run workbench
bun test tests/workbench-*.test.ts
```

The standalone command uses port 17842 by default. The Launcher exposes an **Open Workbench** action once the isolated WebGPT runtime is ready.
