# Windows Native Responses E2E evidence — 2026-08-09

This report contains only sanitized runtime evidence. It intentionally excludes cookies, tokens, authorization headers, browser profiles, raw diagnostics, and user configuration contents.

## Scope and isolation

- Branch: `agent/dev-handoff-visible-text-ipc`
- Working-tree base before the fix: `1b457ca7e0ff6987100e22c9a5df7ff83f262a58`
- Platform: real Windows workstation
- Browser: the existing authenticated ChatGPT Web session owned by the Launcher
- Provider: current repository source launched with the installed Bun 1.3.14 runtime
- Codex: official Codex CLI 0.146.1 using an isolated temporary `CODEX_HOME`
- Provider state: isolated temporary `CODEX_CHATGPT_WEB_HOME`
- Control plane: the active development Codex remained on the official OpenAI provider
- Real user `~/.codex/config.toml`: not modified by the E2E

## Initial E2E finding

The first real Native Responses attempt proved that Web ChatGPT could return valid machine JSON and that Codex could execute the requested local tool:

```text
function_call(shell_command)
-> Codex executed the PowerShell read successfully
-> function_call_output was submitted
```

Evidence from the isolated persisted Responses state showed:

- one real browser trace/start;
- one distinct `call_id`;
- valid Windows JSON escaping in `arguments`;
- repeated copies of the same `function_call` after the successful tool output;
- no continuation browser round and therefore no final answer.

The cause was the Native relay cache key. It reused `chatGptTurnExecutionKey(parsed)`, which is intentionally stable throughout one logical Codex turn. A request containing new `function_call_output` therefore collided with the completed first-round request and replayed the original tool call forever.

## Fix

Native relay idempotency now hashes the complete parsed Native Responses request body together with the model/reasoning and native thread/turn identity.

This creates the required boundary:

```text
exact same Responses request
-> replay the existing browser Promise

same Codex turn plus function_call_output
-> new Responses model/browser round
```

The ordinary ChatGPT turn execution key is unchanged because MCP-brokered local tools still execute inside one browser response.

## Successful real tool-loop E2E

The post-fix E2E asked Web ChatGPT to read the first line of the repository sentinel through a native Codex `shell_command` and then return an exact final answer.

Observed Responses state:

```text
round 1:
  response_id: resp_272dc50987c24fa391fcfbb428708b00
  function_call count: 1
  function_call_output count: 0
  call_id: call_web_0ee458177ece47668a663b1969c21ba3

round 2:
  response_id: resp_216518b5987a4a1b83b41f8d93af8a08
  function_call count: 1
  function_call_output count: 1
  output call_id: call_web_0ee458177ece47668a663b1969c21ba3
  final: E2E_NATIVE_OK:NATIVE TOOL DECISION CURRENT SOURCE
```

Observed Launcher lifecycle:

```text
round 1 trace nr-00d3f8b583f0
  browser start count: 1
  2026-08-09T06:57:38.946Z -> 2026-08-09T06:59:04.277Z
  status: completed

round 2 trace nr-705e14c75e9b
  browser start count: 1
  2026-08-09T06:59:06.958Z -> 2026-08-09T07:00:29.886Z
  status: completed
```

This proves the complete native loop:

```text
Web ChatGPT function_call
-> Codex local execution
-> function_call_output with the same call_id
-> a new Web ChatGPT continuation round
-> final answer
```

## Real exact-request replay E2E

A separate non-streaming Responses JSON body was submitted twice without changing a byte of the serialized request.

Both HTTP requests returned `REPLAY_NATIVE_OK`. Response envelopes received different generated response IDs, but the Launcher recorded exactly one browser lifecycle:

```text
trace nr-fdb4c123f482
  browser start count: 1
  2026-08-09T07:03:58.492Z -> 2026-08-09T07:05:20.833Z
  status: completed
```

No second `browser.tab_created` or `browser.turn_started` occurred for the exact replay. This verifies that reconnect/replay reuses the settled browser work and does not create another Temporary Chat.

## Error and serialization checks

The successful isolated Responses state contained:

```text
invalid JSON escape: absent
stream disconnected: absent
Something went wrong: absent
upstream_server_error: absent
expected final answer: present
```

Because the real Web run did not produce `Something went wrong`, no live upstream failure was available to classify. The structured mapping remains covered by the regression suite:

- browser failure text is classified as retryable HTTP 502 / `server_error` / `upstream_server_error`;
- Native relay preserves that structured error instead of reporting a generic stream disconnect;
- exact retry of the failed request replays the settled failure instead of opening another Temporary Chat.

## Validation completed after the fix

```text
root typecheck: PASS
targeted Native relay / harness / visible-text / Launcher helper tests: 45 pass, 0 fail
all root Bun tests with the durable installed Bun: 264 pass, 0 fail
Launcher typecheck: PASS
Launcher Node tests: 166 pass, 0 fail, 1 platform skip
Launcher production renderer build: PASS
standalone runtime bundle: PASS
third-party notices: PASS (110 runtime packages)
relocatable runtime smoke: RELOCATABLE_RUNTIME_SMOKE_OK
git diff --check: PASS
```

On this workstation, `bun run verify` itself remains unsuitable as the final local wrapper because Bun launches nested package scripts through a temporary Bun shim path. The durable-runtime safety tests correctly reject that ephemeral executable. Each equivalent verification stage was therefore run explicitly with the installed Bun and the bundled real Node runtime; the product tests and packaging stages passed.

