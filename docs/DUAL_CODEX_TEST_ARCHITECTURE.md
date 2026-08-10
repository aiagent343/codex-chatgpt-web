# Dual-Codex Development / E2E Test Architecture

## Goal

Allow one Codex instance to continuously develop `codex-chatgpt-web` with the official OpenAI provider while a second, isolated Codex instance tests the experimental `chatgpt-web` browser Provider.

The developer/control session must never depend on the system under test.

## Current status

The isolation model has already been proven manually:

- a separate Codex CLI 0.146.1 completed a real Native Responses tool loop;
- exact-request replay produced one browser start;
- Provider v7 generated a formal named-provider configuration and completed a real Codex text E2E;
- the combined v7-generated configuration/native tool loop passed at source `11edff0`;
- Provider v8 keeps the built-in OpenAI identity, migrates v2-v7, and completed a real
  `chatgpt-web/medium` tool loop with the exact v8 marker;
- a natural multi-step inspection task was red at source `944ab2f` and exposed command-policy,
  machine-JSON, upstream-error and reconnect-observability gaps;
- the repaired allowed-command natural task passed at implementation source `63eec4e`; a package
  script under `approval=never` remains correctly blocked;
- the real user `~/.codex/config.toml` was not modified during those isolated runs.

The authoritative repeatable runbook and copyable triggers are in:

```text
docs/FULL_CHAIN_E2E_TEST_GUIDE.md
```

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
CODEX_HOME = disposable v8-generated home
workspace = isolated E2E fixture, NOT the main source tree
        |
        v
built-in OpenAI provider identity + local openai_base_url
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

An inactive historical provider definition may remain in the base config; v8 leaves it untouched:

```toml
[model_providers.chatgpt_web_http]
name = "ChatGPT Web HTTP"
base_url = "http://127.0.0.1:17841/v1"
wire_api = "responses"
requires_openai_auth = true
supports_websockets = false
supports_standalone_web_search = false
stream_idle_timeout_ms = 300000
```

Do not run `route connect` against the developer/control Codex merely to perform ordinary E2E testing.

## Isolated v8 CLI configuration

The preferred current E2E path is a completely disposable `CODEX_HOME`. Run current-source Setup
with that environment so Provider v8 generates `config.toml` and its integration journal exactly as
the product would. Then run the second CLI with the same isolated `CODEX_HOME` and no model/provider
command-line override.

This is stronger than creating a permanent test profile under the real user Codex home because it
also proves v8 installation and leaves the real home untouched.

Use explicit CLI controls for the fixture:

```text
-C <disposable-fixture>
-s read-only
-a never
--skip-git-repo-check
--ephemeral
--json
```

Do not use `--ignore-user-config`, because the v8-generated isolated `config.toml` is the behavior
being tested. Do not pass `-m`, `--model`, or `-c model_provider=...`.

A dedicated profile layer remains a fallback for diagnosing Codex profile behavior, not the primary
product E2E. Select the Web model only inside the isolated config, then launch the child without
model/provider command-line overrides.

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
4. verify /health and process ownership; characterize anonymous /v1/models without copying auth
5. create/reset disposable E2E fixture
6. invoke:
      Get-Content -LiteralPath $promptPath -Raw | codex -s read-only -a never -C $fixturePath exec --skip-git-repo-check --ephemeral --json -
   with the isolated CODEX_HOME and no model/provider override
7. capture stdout/stderr/exit code
8. collect sanitized Browser/Provider diagnostics
9. assert:
      one browser start per unique request/executionKey
      no extra start for exact replay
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

Use the second Codex CLI process with the isolated v7-generated `CODEX_HOME`.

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
isolated Codex CLI      = disposable E2E client
Web ChatGPT Provider    = system under test
```

The CLI is not the primary developer. It is only a test instrument.

This gives the strongest isolation with the least operational complexity.

## Next recommended hardening task

The deterministic and repaired allowed-command natural gates are complete. Section 42 of the master
handoff records the sanitized request/visible-text/SSE evidence and passing real E2E. A
repository-owned runner may now automate the same isolation, ownership checks, credential redaction,
evidence assertions and exact-target cleanup. It must preserve the proven control/test-plane
separation and must not weaken Codex approvals to force package scripts through unattended tests.
