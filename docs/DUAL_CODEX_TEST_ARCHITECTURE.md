# Dual-Codex Development / E2E Test Architecture

## Goal

Allow one Codex instance to continuously develop `codex-chatgpt-web` with the official OpenAI provider while a second, isolated Codex instance tests the experimental `chatgpt-web` browser Provider.

The developer/control session must never depend on the system under test.

## Recommended architecture

```text
CONTROL / DEVELOPMENT PLANE

Codex Desktop
model_provider = openai
model = gpt-5.6-sol
workspace = F:\Tools\repos\codex-chatgpt-web
        |
        | edits source / runs unit tests / starts test services
        v
codex-chatgpt-web source tree


SYSTEM UNDER TEST

second Codex CLI process
started only for E2E
profile = chatgpt-web-test
workspace = isolated E2E fixture, NOT the main source tree
        |
        v
chatgpt_web_http Responses Provider
        |
        v
codex-chatgpt-web Bridge / Launcher / Browser Worker
        |
        v
Authenticated Web ChatGPT
        |
        v
Native Responses function_call
        |
        v
second Codex CLI executes safe fixture tool
        |
        v
function_call_output
        |
        v
Web ChatGPT continues -> final answer
```

## Why this solves the circular dependency

The OpenAI Codex Desktop session remains usable even when the browser Provider crashes, hangs, returns malformed JSON, or must be restarted.

The experimental Provider is exercised by a separate client process. Its failure cannot remove the model used by the developer/control Codex session.

The developer Codex can itself launch and inspect the second Codex CLI process as a child-process E2E test.

## Do not globally switch the developer Codex anymore

The top-level user Codex configuration should remain:

```toml
model = "gpt-5.6-sol"
model_provider = "openai"
```

The inactive provider definition may remain in the base config:

```toml
[model_providers.chatgpt_web_http]
name = "ChatGPT Web HTTP"
base_url = "http://127.0.0.1:17841/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
supports_standalone_web_search = false
stream_idle_timeout_ms = 300000
```

Do not run `route connect` against the developer/control Codex merely to perform ordinary E2E testing.

## Dedicated CLI test profile

Current Codex CLI supports launching with a profile layer. For current profile-v2 behavior, use a dedicated file under `CODEX_HOME` rather than changing the base top-level provider.

Recommended path:

```text
C:\Users\PC\.codex\chatgpt-web-test.config.toml
```

Recommended content:

```toml
model = "chatgpt-web/high"
model_provider = "chatgpt_web_http"
model_reasoning_effort = "high"
```

The provider definition itself remains in the base `config.toml`.

Start the E2E client explicitly with:

```powershell
codex -p chatgpt-web-test -s workspace-write exec "<E2E prompt>"
```

Do not use the interactive `/model` picker inside this custom-provider test session. Current Codex versions have had custom-profile/model-picker regressions that can rewrite the model in a custom profile. Treat the test profile as immutable test configuration and launch it explicitly each time.

Specify the sandbox explicitly on the command line for the test invocation because current profile-layer behavior has also had sandbox-field regressions.

## Isolated E2E workspace

Do not use the real `codex-chatgpt-web` source tree as the tool-execution target for the test Codex.

Use a disposable fixture such as:

```text
C:\Users\PC\Downloads\codex-chatgpt-web-e2e-fixture
```

or a temporary Git worktree created only for a controlled test.

Preferred first E2E fixture:

```text
fixture/
  TEST_MARKER.txt
```

First task should require a harmless read-only local tool action, for example reading `TEST_MARKER.txt` and reporting its exact contents.

Second task may perform a harmless write inside the disposable fixture, then read it back.

Never allow the test Codex to modify the main source repository while the OpenAI developer Codex is editing it.

## Developer Codex can launch the test Codex

The OpenAI developer Codex should eventually automate the following orchestration in a repository script:

```text
1. verify main development Codex is still OpenAI
2. build / typecheck current source
3. start current Bridge / Launcher test runtime
4. verify /health and /v1/models
5. create/reset disposable E2E fixture
6. invoke:
      codex -p chatgpt-web-test -s workspace-write exec <prompt>
7. capture stdout/stderr/exit code
8. collect sanitized Browser/Provider diagnostics
9. assert:
      one executionKey
      one browser start
      one unique Temporary Chat surface
      function_call observed
      matching function_call_output observed
      final answer or structured upstream error
10. stop only the test runtime
11. leave the OpenAI developer Codex untouched
```

This should become a first-class E2E runner after the manual proof succeeds.

## Three levels of testing

### Level 1 — unit/integration tests, no Codex client

Use Bun tests and mocks.

Validates parsers, IPC, serialization, idempotency, error mapping and configuration migration.

### Level 2 — direct Responses API/browser test, no Codex CLI

A Bun/PowerShell/curl test client may POST directly to:

```text
http://127.0.0.1:<port>/v1/responses
```

This can validate:

- request acceptance;
- browser submission;
- visible-text machine output;
- SSE/JSON event encoding;
- function_call object generation;
- structured errors;
- retry/idempotency.

It does **not** prove that the real Codex client consumes the function_call, executes the local tool, returns `function_call_output`, and continues correctly.

### Level 3 — real Codex E2E

Use the second Codex CLI process with `chatgpt-web-test` profile.

This is the required final proof for the native tool loop.

## If Codex CLI is not used at all

It is possible, but less convenient.

Option A: use direct `/v1/responses` tests for Levels 1-2 and postpone real Codex E2E. This is useful for development but cannot establish final Codex compatibility.

Option B: run a second Codex Desktop instance under a separate Windows user / VM / separate machine whose `%USERPROFILE%\.codex` is configured for `chatgpt_web_http`, while the main Windows user keeps official OpenAI. This provides real Codex E2E without CLI, but is operationally heavier.

Do not rely on two Windows Codex Desktop sessions in the same Windows user merely by changing `CODEX_HOME`; current Windows Desktop behavior has historically not provided reliable `CODEX_HOME` isolation.

## Recommended decision

Use:

```text
Codex Desktop + OpenAI = developer/control agent
Codex CLI profile       = disposable E2E client
Web ChatGPT Provider    = system under test
```

The CLI is not the primary developer. It is only a test instrument.

This gives the strongest isolation with the least operational complexity.

## Immediate implementation task for the next OpenAI Codex session

1. Read `docs/DEVELOPMENT_HANDOFF.md` and this file.
2. Keep the current developer session on official OpenAI.
3. Inspect the installed Codex CLI version and `codex --help` / profile behavior before creating the profile.
4. Create `chatgpt-web-test.config.toml` without changing the base top-level provider.
5. Create a disposable E2E fixture directory.
6. Manually prove one read-only Native Responses tool loop using `codex -p chatgpt-web-test ... exec`.
7. Capture the exact Provider, Browser, Responses and Codex evidence.
8. If successful, implement a repeatable repository-owned E2E runner that the OpenAI developer Codex can invoke after future code changes.
9. Update the master development handoff with exact commands, versions, logs and outcome.
