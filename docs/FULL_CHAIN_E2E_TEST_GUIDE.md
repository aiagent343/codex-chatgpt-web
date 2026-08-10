# Provider v8 full-chain E2E test guide

This is the operational runbook for repeatable real Windows testing. It is designed so an official
OpenAI-backed Codex Desktop session can control the test while a separate, isolated Codex CLI
process exercises `codex-chatgpt-web` as the system under test.

The first combined Provider-v7/native-tool run passed on 2026-08-09 at source `11edff0`. Exact
sanitized evidence is recorded in section 40 of `docs/DEVELOPMENT_HANDOFF.md`; this file remains the
authoritative procedure for repeating the gate.

A follow-up natural project-inspection task was red at source `944ab2f`; section 41 records that
historical evidence. The relay was then repaired and a natural four-tool allowed-check task passed at
implementation source `63eec4e`; section 42 records the exact evidence. A package-script command
under `approval=never` remains an intentional local-policy boundary.

Section 43 records a later retry-identity repair. Native execution keys now canonicalize JSON object
member order, because a real Codex retry can preserve the complete JSON value while changing member
insertion order. A raw-byte-different/semantic-equal authenticated probe completed and replayed with
one browser start. The same run also reproduced bounded Web `Something went wrong` failures for two
full Codex prompts; those failures each stayed on one trace plus five cached replays.

Section 49 records the current native-picker coexistence design and the latest Windows evidence.
After normal installation, Codex keeps its built-in `openai` provider identity and the local Bridge
is selected through `openai_base_url`. Both official OpenAI models and `chatgpt-web/*` models appear
in Codex's own model picker. The user switches models in Codex, not with Launcher route buttons. The
Bridge passes official-model requests through to OpenAI and sends only
`chatgpt-web/*` requests through the browser relay. `route status` reports `catalogActive=true`
when this combined catalog route is active. This product behavior does not relax the isolated E2E
safety rules below: the official development/control task must still keep its real config untouched.

This guide does not authorize the Web page or Web ChatGPT to execute local commands directly.
The local Codex CLI remains the only test-side tool executor.

## Copyable trigger keywords

Send this line to the official OpenAI Codex Desktop task that will run the test:

```text
CODEX-WEBGPT-V8-OPENAI-IDENTITY-E2E @ F:\Tools\repos\codex-chatgpt-web :: READ docs/FULL_CHAIN_E2E_TEST_GUIDE.md AND EXECUTE THE ISOLATED WINDOWS RUNBOOK
```

Send the complete prompt in [Web ChatGPT guide prompt](#web-chatgpt-guide-prompt) to a normal
ChatGPT Web conversation when a human-readable, step-by-step test director is wanted. A bare
keyword is not sufficient in a new Web conversation because it has no guaranteed access to this
private repository or local file.

## Current source baseline

At the time this guide was written:

```text
repository: aiagent343/codex-chatgpt-web
local path: F:\Tools\repos\codex-chatgpt-web
branch: agent/dev-handoff-visible-text-ipc
tested source SHA before the full-chain evidence update: 11edff034f7c8edd37d00daa13a5721ccc906b73
repaired natural-task implementation: 63eec4e99cdc75ab2a07d9d277fecec6e987d7de
semantic-retry repair baseline: b56173b372fb93031639b18dd67fad2c71a6384f
semantic-retry implementation: 014d3cdd3fc6d7880adcb9d6c1b9d8303f74691f
current integration journal: 8
Codex CLI observed on the latest Windows test machine: 0.147.0-alpha.6.5
Bun observed on the Windows test machine: 1.3.14
```

Always fetch and record the actual branch/SHA before testing. The SHA above is a historical anchor,
not permission to discard newer commits.

Already completed:

- Windows `responseTextMode="visible-text"` IPC repair and regression coverage;
- native machine JSON bypass of Markdown serialization;
- exact and semantically equal JSON-object replay/idempotency, plus structured upstream error mapping;
- real pre-v7 native tool loop, including `function_call_output` continuation;
- Provider journal v8 OpenAI-identity routing, v2-v7 migration tests and a real tool-loop E2E.

The combined proof completed successfully on 2026-08-09. Its repeatable contract is:

```text
Provider v8 generated config
-> separate real Codex CLI
-> current Responses Provider
-> authenticated Launcher-owned ChatGPT Web
-> native function_call
-> Codex CLI executes a safe fixture read
-> matching function_call_output
-> ChatGPT Web continuation round
-> exact final marker
```

## Roles and isolation boundary

```text
Official OpenAI Codex Desktop
  control/development plane
  reads and modifies this repository
  starts/stops the isolated test
  must not switch to chatgpt-web

Separate codex.exe exec process
  disposable E2E client
  reads the v8 config from an isolated CODEX_HOME
  operates only inside a disposable fixture
  is not a second Desktop task and is not a subagent

codex-chatgpt-web current source
  system under test
  owns Responses translation, browser relay, state and diagnostics

Authenticated Launcher browser / ChatGPT Web
  model/reasoning layer under test
  decides whether to return function_call or final text

Human tester / optional normal Web ChatGPT conversation
  observes and coordinates checkpoints
  does not execute local tools for the system under test
```

## Non-negotiable safety rules

1. Keep the development Codex Desktop on the official OpenAI provider for the entire test.
2. Do not run `route connect`, Setup, or uninstall against the real user `~/.codex/config.toml`.
3. Use a new isolated `CODEX_HOME`, isolated `CODEX_CHATGPT_WEB_HOME`, free loopback port and
   disposable fixture.
4. Do not use the main repository as the second Codex CLI's writable workspace.
5. The first combined test is read-only. Do not use `danger-full-access` or bypass approvals.
6. Do not print or commit cookies, tokens, `auth.json`, browser-host descriptor contents,
   Authorization headers, browser profiles or raw unsanitized diagnostics.
7. Do not use `git reset --hard` or `git clean -fdx`.
8. Verify the authenticated `/v1/models?client_version=...` result contains both official and Web
   models without printing or persisting the Bearer credential.
9. Stop on an ownership mismatch, unknown process/port, dirty worktree conflict or authentication
   failure and preserve the sanitized evidence.

## What the Desktop trigger authorizes

The Desktop keyword authorizes a read-only/safe E2E orchestration inside the repository and a
disposable fixture. It does not authorize product code changes. If the test reveals a defect, the
Desktop Codex must first report the evidence and ask whether the user wants the defect fixed unless
the surrounding user request already explicitly includes implementation.

The Desktop Codex should perform the following stages.

### 1. Establish source truth

```powershell
Set-Location 'F:\Tools\repos\codex-chatgpt-web'
git fetch origin
git switch agent/dev-handoff-visible-text-ipc
git pull --ff-only origin agent/dev-handoff-visible-text-ipc
git status --short
git rev-parse HEAD
```

If the worktree is not clean, preserve the user's changes and determine whether they overlap the
test. Do not discard them.

Read completely before continuing:

```text
docs/DEVELOPMENT_HANDOFF.md
docs/FULL_CHAIN_E2E_TEST_GUIDE.md
docs/DUAL_CODEX_TEST_ARCHITECTURE.md
docs/NATIVE_RESPONSES_WINDOWS_E2E_20260809.md
PROVIDER_V7_IMPLEMENTATION_REPORT.md
```

### 2. Verify the control plane and prerequisites

- Confirm the active Desktop task is official OpenAI, not `chatgpt-web/*`.
- Record `codex --version` and `bun --version`.
- Confirm the Launcher is running and its embedded ChatGPT Web session is signed in.
- Locate the Launcher-owned browser-host descriptor through current application state. Never dump
  its raw contents into chat or logs.
- Check for an already-running Provider on the intended port. Choose another free loopback port if
  ownership is not provable.
- Run at least the targeted typecheck/integration gate appropriate to the current change. For a
  documentation-only head, the previously green runtime may be reused only if the exact runtime
  files are unchanged and that fact is recorded.

### 3. Create a disposable test root

Create one uniquely named directory under the Windows temporary directory containing:

```text
e2e-root/
  codex-home/
  provider-home/
  fixture/
    TEST_MARKER.txt
  logs/
```

Use a non-secret marker such as:

```text
CODEX_WEBGPT_V8_IDENTITY_FIXTURE_20260810
```

Resolve and record the exact absolute test root. Cleanup may remove only that verified test root
after all child processes have stopped and the selected port has been released.

### 4. Generate the v8 route in isolation

Set `CODEX_HOME` to `e2e-root/codex-home` and `CODEX_CHATGPT_WEB_HOME` to
`e2e-root/provider-home` only in the child-process environment used for setup/runtime/testing.

Run current-source browser-only setup against the Launcher-owned browser descriptor, the chosen
free port and the isolated homes. Use the existing setup/Launcher path; do not edit the generated
TOML manually.

Verify, without printing secrets, that the generated configuration contains:

```toml
model = "<the existing selected model; Setup must not replace it>"
model_provider = "openai"
openai_base_url = "http://127.0.0.1:<selected-port>/v1"
```

Also verify:

```text
journal version = 8
journal active = true
top-level model_catalog_json = absent
inactive model-provider tables = preserved and unowned by v8
real user config mtime/hash = unchanged, if a safe before/after check is available
```

### 5. Start and probe the current Provider

Start `bun src/cli.ts serve` as a hidden child process with only the isolated Provider/Codex homes
and the selected port's generated configuration. Capture bounded stdout/stderr to the disposable
logs directory.

The mandatory ownership/readiness probe is:

```text
GET http://127.0.0.1:<selected-port>/healthz
```

Do not start the test Codex until health, version/mode and process ownership match the child that
was just launched.

`GET /v1/models?client_version=<installed-codex-version>` is a diagnostic-only probe. The Bridge
requires the incoming official Codex Bearer credential because it merges the authenticated OpenAI
catalog with the browser-backed `chatgpt-web/*` entries and forwards official-model requests. Do
not print, copy, or persist that credential merely to make a manual probe green. Let the isolated
Codex process supply its normal credential; the authoritative gate is the real `/v1/responses`
loop below.

On Windows, `serve` adopts the enabled WinINET HTTP/HTTPS proxy only when no explicit proxy
environment variable is present. Explicit `ALL_PROXY`, `HTTPS_PROXY`, or `HTTP_PROXY` values win.
The adopted proxy value is never logged, credentials in a proxy URL are rejected, and loopback is
added to `NO_PROXY` so local Provider traffic remains local.

Every ChatGPT Web model round has a five-minute default deadline. A page that keeps rendering a
generation state without text can no longer keep the Codex request alive indefinitely; the
failure is returned through the existing structured error path and can be retried deliberately.

### 6. Run the real Codex CLI tool loop

Select `chatgpt-web/medium` only in the isolated config, exactly as the native model picker would
persist a choice. Launch the installed `codex.exe` as a separate process with that isolated
`CODEX_HOME`. Do not pass `-m`, `--model`, or `-c model_provider=...`; the point is to prove that the
v8-generated OpenAI-identity config is consumed directly.

Use the disposable fixture as `-C`, explicit `read-only` sandbox, `never` approval policy,
`--skip-git-repo-check`, `--ephemeral`, and JSONL output when supported by the installed CLI.

For Codex CLI 0.146.1, `-s`, `-a`, and `-C` are global options and must precede `exec`:

```powershell
Get-Content -LiteralPath $promptPath -Raw | codex -s read-only -a never -C $fixturePath exec --skip-git-repo-check --ephemeral --json -
```

Feed the prompt on standard input. `codex exec -s ...` is rejected by this CLI before any Provider
or browser work begins.

The test prompt should be semantically equivalent to:

```text
这是一次只读 Native Responses E2E。不要猜测文件内容。必须调用你获得的本地 shell_command
工具读取当前工作目录中的 TEST_MARKER.txt。工具成功后，使用工具返回的真实内容，最终只输出：
FULL_CHAIN_E2E_OK:<文件的完整单行内容>
不要修改、创建或删除任何文件，不要访问当前目录之外的路径。
```

Expected final output:

```text
FULL_CHAIN_E2E_OK:CODEX_WEBGPT_V8_IDENTITY_FIXTURE_20260810
```

### 7. Verify the evidence, not only the final text

A one-tool success normally has two distinct Native model rounds:

```text
round 1 request/executionKey
  exactly one browser start
  one function_call with call_id X

Codex local execution
  shell_command runs inside the fixture
  output is associated with call_id X

round 2 request/executionKey, now containing function_call_output
  exactly one browser start
  function_call_output call_id is X
  final marker is returned
```

Do not incorrectly require one Temporary Chat for the whole two-round loop. The invariant is one
browser start per unique Native request/execution key. An exact retry/reconnect of either request,
including one that only reorders JSON object members, must reuse its settled browser work and must
not add a browser start. Array order and every JSON value remain meaningful; a request containing a
new `function_call_output` is a new model round and must not be collapsed into the prior round.

Collect a sanitized result containing:

- branch and exact SHA;
- Windows, Bun and Codex versions;
- selected loopback port, but no private descriptor contents;
- isolated-home/fixture statement;
- generated journal version and route shape;
- Responses IDs and Native trace IDs;
- browser-start count per trace;
- replay count and unique browser surface count per trace when available;
- `function_call` tool name and redacted/fixture-scoped argument summary;
- original and output `call_id` equality;
- Codex tool exit status;
- exact final marker or structured error;
- absence/presence of the failure signatures below.

For a diagnosis run only, set `CODEX_CHATGPT_WEB_NATIVE_DIAGNOSTICS=1` in the isolated Provider
environment. The current diagnostic contract logs structural/HMAC fingerprints and protocol
classification only. Never add raw prompts, tool arguments/results or metadata values to it.

Search sanitized evidence for:

```text
invalid JSON escape
Reconnecting... 5/5
stream disconnected before completion
Something went wrong
upstream_server_error
function_call
function_call_output
```

### 7A. Optional semantic-order replay diagnostic

Run this diagnostic only when the change or failure concerns Native replay identity. It supplements
the Codex tool-loop gate; it does not replace the required `function_call` continuation proof.

Create two non-secret Responses request bodies that parse to the same complete JSON value but insert
top-level and nested object members in different orders. Keep array order, strings, numbers,
booleans and nulls identical. Use the same isolated thread/turn metadata, advertise one harmless
function tool, set `tool_choice=none`, and ask for an exact final marker. Before sending either body,
verify structurally that:

```text
raw serialized bytes differ
recursively key-sorted JSON values are equal
```

Send body A once to the isolated `/v1/responses` endpoint and wait for its terminal response. Send
body B once. Pass only when both return the same semantic final outcome, Provider diagnostics show
one trace, exactly one relay/browser start and one replay, and body B does not navigate to another
Temporary Chat. Response IDs and output item IDs may be regenerated per HTTP response; compare the
model decision and trace/browser lifecycle, not wrapper IDs.

The section-43 authenticated reference result was:

```text
body A: response.completed / ORDER_REPLAY_PROBE_OK / 17.4 seconds
body B: response.completed / ORDER_REPLAY_PROBE_OK / 261 ms
relay starts / replays / browser starts: 1 / 1 / 1
```

If body A receives Web `Something went wrong`, body B must replay the same structured cached
`upstream_server_error` without another browser start. That is a replay/idempotency pass but not a
functional model-completion pass. Do not keep resubmitting new identities until the Web happens to
succeed.

### 8. Pass/fail classification

Pass only when all of these are true:

- the Desktop development task remained on official OpenAI;
- the real user Codex config was not changed;
- v8 kept `model_provider=openai`, installed the local `openai_base_url`, and used no model/provider
  CLI overrides;
- Web ChatGPT returned a native `function_call`;
- the separate Codex CLI executed the fixture read;
- the same `call_id` returned in `function_call_output`;
- a new continuation round returned the exact final marker;
- each unique Native request had one browser start;
- no exact replay created an additional Temporary Chat;
- no semantically equal replay with only JSON object-member reordering created another Temporary Chat;
- cleanup stopped only the test processes, released the port and removed only the verified
  disposable root.

Classify failures at the first broken boundary:

```text
setup/config failure              -> Provider v8 integration
health/process mismatch           -> runtime ownership/lifecycle
no function_call                  -> native selection/prompt/model decision
malformed tool arguments          -> visible-text/JSON/parser path
function_call not executed        -> Codex client/tool bridge
output call_id mismatch           -> Responses call identity
same tool repeats after output     -> continuation execution-key regression
extra start for exact/semantic retry -> idempotency/replay regression
Something went wrong              -> Web/browser upstream; expect structured upstream_server_error
generic stream disconnect only     -> structured error/SSE regression
```

Do not roll back IPC or idempotency fixes merely because Web ChatGPT returns a terminal upstream
error.

### 8A. Follow-up natural-task gate

After the deterministic marker passes, create a fresh disposable project and test a task equivalent
to:

```text
inspect the relative project structure
-> read package/config files
-> run one safe project or integrity check
-> summarize only the real tool results
```

The fixture should contain multiple directories, a package/config file and a preflight-proven check.
Hash the fixture before and after the child Codex run. The model must not claim a successful check
when the tool was declined or failed.

Do not assume that `bun run check`, `Get-FileHash`, `certutil`, or a compound PowerShell command is
accepted by Codex's unattended Windows command policy. The 2026-08-09 run showed that
`read-only + never` and `workspace-write + never` both declined those commands, while simple
`Get-ChildItem` and `Get-Content` calls succeeded. For a repeat:

- preflight the exact check inside the disposable project;
- use a sandbox/approval path that can legitimately execute or approve it;
- never use `danger-full-access` merely to force the gate green;
- classify a local policy decline separately from Provider/browser failure;
- stop a bounded run when the model keeps generating equivalent declined commands.

This natural gate passes only when:

- structure and configuration are obtained from successful local tool outputs;
- the designated safe check really exits zero;
- the final summary contains the real check result and invents nothing;
- every `function_call_output` preserves its originating `call_id`;
- no `invalid JSON escape`, `Something went wrong`, or generic stream-disconnect signature occurs;
- a real Codex reconnect does not create another trace/Temporary Chat for the same logical request;
- the fixture hash, real Codex config and cleanup invariants remain intact.

The first natural follow-up did not satisfy these conditions. The repaired follow-up at `63eec4e`
passed with four allowed read-only commands, including a designated `Get-Item` file check, and a
fifth final Web round. Every trace had exactly one browser start and every call-id fingerprint was
paired with its output. See section 42 of the master handoff.

Do not reinterpret this result as authority to execute `bun run check` under `approval=never`. A
second repaired run correctly stopped and reported the blocker when the package script was declined.
Use interactive approval when a package script itself is the required check.

### 9. Cleanup and report

Stop only the Provider child process created for this test. Verify its PID and selected port before
termination. Wait until the port is released. Then resolve the disposable root and remove only that
exact directory.

Do not delete Launcher authentication/profile data. Do not disconnect the real Desktop route.

If the run produces new engineering evidence, append a dated section to
`docs/DEVELOPMENT_HANDOFF.md`. A test-only run should commit/push documentation only when the user
asked to preserve the result in the repository.

## Web ChatGPT guide prompt

Copy the entire block below into a normal ChatGPT Web conversation:

```text
接力关键词：CHATGPT-WEB-GUIDE-CODEX-WEBGPT-V8-OPENAI-IDENTITY-E2E

你现在是 codex-chatgpt-web 的人工 E2E 测试向导，不是本地命令执行器，也不是开发控制面。
请用中文一次只给我一个短步骤，等待我贴回脱敏结果后再继续；不要假装你能看到我的本地文件、
进程、Cookie、Token、浏览器 Profile 或私有仓库。如果你无法读取仓库，就以我提供的下面这份
测试契约为准，不要凭记忆改写架构。

项目路径：F:\Tools\repos\codex-chatgpt-web
分支：agent/dev-handoff-visible-text-ipc
桌面测试触发词：
CODEX-WEBGPT-V8-OPENAI-IDENTITY-E2E @ F:\Tools\repos\codex-chatgpt-web :: READ docs/FULL_CHAIN_E2E_TEST_GUIDE.md AND EXECUTE THE ISOLATED WINDOWS RUNBOOK

角色必须保持：
1. 当前 Codex Desktop 始终使用官方 OpenAI，是控制/开发面。
2. 第二个 codex.exe exec 子进程是隔离的真实 E2E 客户端，不是第二个桌面会话，也不是子代理。
3. codex-chatgpt-web 当前源码、Responses Provider、Launcher Browser Worker 和已登录的 ChatGPT Web
   是被测系统。
4. Web ChatGPT 只决定 function_call 或 final；本地工具必须由第二个 Codex CLI 执行。

安全边界：
- 不得切换开发桌面 Codex 到 chatgpt-web。
- 不得修改真实 ~/.codex/config.toml。
- 必须使用隔离的 CODEX_HOME、CODEX_CHATGPT_WEB_HOME、空闲 loopback 端口和一次性 fixture。
- 第一次测试只能读取 fixture/TEST_MARKER.txt；不得写主仓库。
- 不得让我粘贴 Cookie、Token、auth.json、Authorization header、浏览器描述文件内容或原始未脱敏日志。
- 不得使用 git reset --hard、git clean -fdx 或 danger-full-access。

你要指导我让桌面 Codex 完成并逐项核对：
A. fetch/sync、clean status、记录 SHA，并完整阅读 DEVELOPMENT_HANDOFF.md 和 FULL_CHAIN_E2E_TEST_GUIDE.md；
B. 确认桌面 Codex 仍是官方 OpenAI，Launcher 内 ChatGPT Web 已登录；
C. 创建隔离 homes、fixture 和自由端口，通过当前 Setup 生成 journal v8 OpenAI 身份路由；
D. 启动当前 Provider，核验 /healthz、进程和端口所有权；把匿名 /v1/models 仅作为诊断，
   不得为了该探测复制真实 Bearer 凭据；
E. 让独立 Codex CLI 不带 model/provider 覆盖，读取 v8 config，并在 read-only sandbox 中必须调用
   shell_command 读取 TEST_MARKER.txt；
F. 核对 function_call -> Codex 执行 -> 同 call_id 的 function_call_output -> Web 继续 -> final；
G. 核对每个唯一 executionKey 只有一次 browser start。一个单工具闭环通常有两个不同请求轮次，
   所以允许两个 trace；相同请求的 replay 不得新增 Temporary Chat；
H. 检查 invalid JSON escape、重复工具调用、Something went wrong、upstream_server_error 和
   stream disconnected before completion；
I. 只停止本次测试进程，确认端口释放，再删除已验证的一次性目录。
J. 确定性 marker 通过后，再使用全新的一次性项目执行“结构检查、配置读取、安全检查、真实结果
   总结”的自然任务门禁。当前该门禁在 944ab2f 是红的；如果出现命令策略拒绝、invalid JSON、
   Something went wrong 或真实 reconnect 新建 trace，必须如实报告并停止有界运行，不得使用
   danger-full-access 或重试到偶然成功。

成功标记必须是：
FULL_CHAIN_E2E_OK:CODEX_WEBGPT_V8_IDENTITY_FIXTURE_20260810

如果出现 Something went wrong，把它归为独立 Web/Browser upstream 问题，并要求看到结构化
502/server_error/upstream_server_error；没有证据时不要建议回滚已经通过回归测试的 IPC、JSON、
幂等或 Provider v8 修复。

现在先让我把上面的“桌面测试触发词”发送给官方 OpenAI Codex Desktop。等我贴回它的第一份
脱敏预检结果后，再指导下一步。
```

## Official contract references

The v8 route shape follows the official Codex configuration contract: `model_provider="openai"`
keeps the built-in provider identity, while `openai_base_url` overrides that provider's API base.
The native tool-loop expectation follows the official Responses function-call contract: execute the
function and return a `function_call_output` carrying the original `call_id`.

- <https://learn.chatgpt.com/docs/config-file/config-reference>
- <https://developers.openai.com/api/docs/guides/function-calling>

These official references describe Codex/Responses behavior. They do not certify this unofficial
browser Provider or the stability of ChatGPT Web UI automation.
