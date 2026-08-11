# Provider v7 implementation report

> Historical report: v7 was validated, then superseded by journal v8 after the real Desktop showed
> that selecting a named global provider hid the user's normal OpenAI task view. Current behavior is
> documented in section 49 of `docs/DEVELOPMENT_HANDOFF.md`.

## Outcome

Provider v7 is implemented in the current working copy. The active Codex integration now installs the named Responses provider required by `PROVIDER_V7_IMPLEMENTATION_TASK.md`:

```toml
model = "chatgpt-web/high"
model_provider = "chatgpt_web_http"

[model_providers.chatgpt_web_http]
name = "ChatGPT Web HTTP"
base_url = "<routeUrl(config)>"
wire_api = "responses"
requires_openai_auth = true
supports_websockets = false
supports_standalone_web_search = false
stream_idle_timeout_ms = 300000
```

The active configuration has no top-level `openai_base_url` or `model_catalog_json`.

> **2026-08-10 aggregate-provider correction:** the original v7 implementation used
> `requires_openai_auth = false` while the Provider only exposed Web models. The Provider now owns
> one combined official + Web catalog and forwards official-model requests, so the current managed
> value is `true`. Existing v7 journals containing the old value are upgraded conservatively in
> place; the journal version remains 7. Section 48 of `docs/DEVELOPMENT_HANDOFF.md` is authoritative.

## Files changed

```text
src/codex-integration.ts
src/cli.ts
tests/codex-integration.test.ts
PROVIDER_V7_IMPLEMENTATION_REPORT.md
docs/DEVELOPMENT_HANDOFF.md
```

## Design summary

- Introduced a distinct current `CodexIntegrationJournal` version 7.
- Kept explicit v2, v3, v4, v5, and v6 journal types and read paths; no legacy schema is reinterpreted as v7.
- v7 snapshots the previous top-level `model`, `model_provider`, `openai_base_url`, and `model_catalog_json` assignments.
- v7 snapshots any pre-existing `[model_providers.chatgpt_web_http]` table as raw text plus structural position/line-ending evidence so it can be restored byte-for-byte.
- Added structured helpers to locate, snapshot, verify, remove, restore, install, and update the target provider table.
- Active verification fails closed if the managed model, model provider, provider table, provider base URL, another provider field, or a managed feature changes.
- Disconnected verification checks the restored route/table/features before reconnect or uninstall.
- Repeated installation changes only the managed provider `base_url` line and preserves the original baseline journal snapshots.
- Foreign routing and a pre-existing target provider table require explicit `--replace-codex-route`; a normal model or explicit built-in `model_provider = "openai"` is reversibly replaceable without that flag.
- Unrelated provider tables, including `[model_providers.jdcloud_local]`, are not removed or rewritten.
- Existing atomic writes, compensation, config-path identity checks, model-cache invalidation, feature management, and fail-closed behavior remain in place.
- The CLI help now describes `--replace-codex-route` as replacing foreign model routing rather than only `openai_base_url`.

## Journal migration strategy

Migration is evidence-preserving and does not change a legacy journal's interpretation:

1. Read the exact v2-v6 schema.
2. Verify the legacy active managed state with its original route/feature semantics, or verify the already-restored baseline for an inactive v4-v6 journal.
3. Reconstruct the user's pre-integration configuration in memory.
4. Install the v7 named provider and managed features on that reconstructed baseline.
5. Write the new config and v7 journal transactionally and invalidate `models_cache.json`.
6. Preserve the original route, provider table, feature values, text format, and uninstall behavior in the v7 snapshots.

The regression suite covers active v6, inactive v6, active v5, active v4, and legacy v2 static-catalog migration fixtures.

## Tests and validation

Commands were run from `F:\Tools\repos\codex-chatgpt-web` on Windows with Bun 1.3.14.

### Required commands

```text
bun run typecheck
PASS

bun test ./tests/codex-integration.test.ts
35 pass / 0 fail / 182 expectations
```

### Normal root test command

```text
bun run test
FAIL: 266 pass / 6 fail / 1141 expectations
```

The six failures are the pre-existing Windows nested-script runtime issue: `bun run` launches the test child through a temporary `bun-node-*\bun.exe`, and the durable-runtime safety tests correctly reject temporary executables. They are not Provider v7 assertion failures.

The identical 31 root test files were then run directly with the durable installed Bun executable:

```text
C:\Users\PC\.bun\bin\bun.exe test <all tests/*.test.ts files>
272 pass / 0 fail / 1148 expectations
```

### Launcher and packaging

```text
Launcher TypeScript                         PASS
Launcher Node tests                        166 pass / 0 fail / 1 platform skip
Launcher production renderer build         PASS
standalone runtime bundle                   PASS
third-party notices                         PASS (110 runtime packages)
relocatable runtime smoke                   RELOCATABLE_RUNTIME_SMOKE_OK
git diff --check                            PASS
```

### Real Windows named-provider E2E

The real user Codex configuration was not used. Setup ran with repository-local, ignored, isolated Codex and Provider homes and the authenticated Launcher browser session.

Setup evidence:

```text
journal version: 7
active: true
managed base_url: http://127.0.0.1:17844/v1
model = chatgpt-web/high: present
model_provider = chatgpt_web_http: present
target provider table: present
top-level openai_base_url: absent
model_catalog_json: absent
```

Codex CLI 0.146.1 was then launched without any model/provider `-c` override. It read the generated v7 configuration, routed through the current source Provider and real authenticated ChatGPT Web, and returned:

```text
PROVIDER_V7_E2E_OK
```

Launcher evidence contained exactly one completed browser lifecycle for trace `nr-e3e0b68abd58` and no duplicate browser start.

The same isolated journal also passed a real route lifecycle check:

```text
route status      -> installed=true, active=true, errors=[]
route disconnect  -> changed=true, active=false, empty original baseline restored
route connect     -> changed=true, active=true, named provider reinstalled
```

The isolated service was stopped, its port was released, and the repository-local E2E/build temporary directories were removed.

## Remaining risks

- Codex CLI currently warns that `chatgpt-web/high` is not in its built-in model metadata and uses fallback metadata. The named provider still completed the real E2E. Provider v7 intentionally removes `model_catalog_json` as required; changing model metadata is outside this task.
- Authenticated ChatGPT Web UI remains an upstream dependency and can change independently of this integration.
- The `bun run test` nested temporary-executable behavior remains a local Windows wrapper issue. Direct durable-Bun execution is green.

## Real user configuration confirmation

The real user `~/.codex/config.toml` was **NOT modified** during Provider v7 implementation or validation. No cookie, token, API key, browser profile, authorization header, or raw diagnostic was added to the working tree.
