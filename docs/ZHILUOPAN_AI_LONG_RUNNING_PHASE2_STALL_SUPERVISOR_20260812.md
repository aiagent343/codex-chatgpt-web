# 智罗盘AI Long-Running Mission Runtime Phase 2

## 范围与基线

- Phase：Browser progress-aware stall supervisor。
- 分支：`feature/web-workbench`。
- 基线：`f76742b8cc1336545614c9aa155bc0d12424de79`。
- 断线现场：16 个 Phase 2 修改/新增文件已完整恢复；没有 reset、restore、clean、rebase、merge 或覆盖工作树。
- 本阶段没有进入 Phase 3；post-tool automatic recovery 保持关闭。

## Checkpoint status

- `IMPLEMENTATION_STATUS=COMPLETE`
- `AUTOMATED_TESTS=PASS`
- `REAL_HIGH_ACCEPTANCE=BLOCKED_BY_EXTERNAL_MODEL_CAPACITY`
- `PHASE2_FINAL_ACCEPTANCE=false`
- `MODEL_CAPACITY_ERRORS=3/3`（本轮规定的三次低频 High 验收尝试）
- `OLD_300S_TIMEOUT_SEEN=false`
- `STREAM_DISCONNECT_SEEN=false`

本 checkpoint 只保存已完成的实现与自动验证成果，不表示 Phase 2 最终验收通过。High 恢复后必须另行取得完整的 `requested=high -> actual=high -> tool -> tool output -> continuation -> final` 证据，再创建独立 finalization commit；不得 amend 本 checkpoint。

## Final High acceptance

- `REAL_HIGH_TEST=PASS`
- `REQUESTED_EFFORT=high`
- `ACTUAL_EFFORT=high`
- `REAL_OVER_300S_TEST=PASS`
- `REAL_RUNTIME≈36m20s`
- `TOOL_CALLS=26`
- `FINAL_RECEIVED=true`
- `OLD_300S_TIMEOUT_SEEN=false`
- `STREAM_DISCONNECT_SEEN=false`
- `DUPLICATE_TOOL_DISPATCH=false`
- `FAKE_CLOCK_OVER_300S_TEST=PASS`
- `PROVIDER_SILENCE_FIX=PASS`
- `POST_TOOL_AUTO_RECOVERY=false`
- `FULL_TEST_RESULT=594 pass / 1 skip / 0 fail`
- `PHASE2_FINAL_ACCEPTANCE=true`

2026-08-12 的安装版 2.0.3 最终验收使用 `chatgpt-web/high` 分析
`F:\onedrive\桌面\MT5_AI_自动迭代器_运行包 - 副本`。Workbench conversation
`55ef24cb-eb61-44cb-a536-a4266ad3e5f1`、Codex thread
`019ff4cc-506d-7a50-819c-33955033e425` 从 07:07:33 到 07:43:53（约 36 分 20 秒）
持续执行。每个 BrowserTurn 均记录
`reasoning effort verified requested=high actual=high strategy=slider ariaValueNow=2`。

持久事件为 1 USER、26 TOOL_CALL、26 TOOL_OUTPUT、1 ASSISTANT 和 1 SYSTEM_STATUS；所有工具输出
均已完成，event sequence 无重复，最终 native relay state 为 `FINAL`。任务自然跨过旧 300 秒边界，
没有 300000 ms absolute timeout、Provider silence timeout、stream disconnect 或 capacity error。
完成后 Provider 的 HTTP/browser/native-relay counters 与 Workbench activeTurns 全部归零；SQLite
`integrity_check=ok`，Mission outbox pending=0。

最终验收后的定向测试为 70 pass / 0 fail；typecheck、594 pass / 1 skip / 0 fail 全量回归、
runtime build、relocatable smoke、NSIS package 和 packaged smoke 全部通过。本 finalization 只结束
Phase 2 验收，仍未进入 Phase 3。

## Timeout authority

修改前存在两套可能终止正常长任务的计时：Browser 默认 300,000 ms absolute turn timeout，以及 Provider 对 adapter event silence 的 300 秒 watchdog。Browser 的旧 activity 判据还包含 `running` 和宽泛 DOM/HTML signature 变化，spinner 或 rerender 可能造成假活跃。

修改后：

- Browser 语义停滞的唯一权威是 `ProgressAwareBrowserTurnSupervisor`。
- Provider watchdog 只判定 adapter transport 是否死亡；普通 heartbeat 仅续租 transport，不进入 Browser semantic progress。
- `browser_progress` 是 Provider 内部事件，Responses SSE 消费但不输出，Codex CLI 0.146.1 不会把它解释为模型文本或 reasoning。
- 默认 300,000 ms Browser absolute timeout 已从生产配置移除；显式配置仍作为兼容性 absolute-cap override。
- absolute safety cap 从 prompt 被 ChatGPT 明确接受后开始，且不会被 progress 无限刷新。

### Meaningful progress

- assistant visible text append growth；
- reasoning text append growth；
- nonce-framed relay append growth；
- 已验证的 network semantic sequence 增长；
- tool-decision sequence 增长；
- completion evidence 变化；
- generation semantic state 转换。

以下不算 meaningful progress：相同 DOM 重绘、CSS/HTML signature 变化、spinner 持续存在、`running=true` 的重复采样、普通 10 秒 transport heartbeat。

## Profiles and state machine

| route/effort | semantic idle | absolute safety cap | diagnostic observation |
| --- | ---: | ---: | ---: |
| Instant / low | 90 s | 10 min | 15 s |
| Medium | 120 s | 15 min | 15 s |
| High | 180 s | 30 min | 15 s |
| Extra High / Pro | 240 s | 45 min | 15 s |

状态机：`SUBMITTED -> ACTIVE -> SUSPECTED_STALL -> CONFIRMED_STALL`；独立终态/恢复态为 `EXPLICIT_ERROR`、`TRANSPORT_ERROR`、`RECOVERING`、`COMPLETED`、`ABANDONED`。idle threshold 首次到达时先落盘/采集深 DOM、accessibility tree 与 screenshot；15 秒观察期仍无语义进度才确认 stall。观察期恢复进度会回到 `ACTIVE`。

历史持久日志共配对 88 个 BrowserTurn 的 submit-to-complete 样本：min 8.567 s、P50 14.660 s、P90 18.379 s、P95 18.929 s、max 21.008 s。当前真实样本没有自然超过 300 秒，因此不声称已获得自然 >300 秒验证；>300 秒持续进度由 fake monotonic clock 确定性测试覆盖。

## Recovery boundary and errors

pre-tool confirmed stall（尚无 tool output）最多执行初始 BrowserTurn 加 2 次受控恢复。旧 Temporary Chat 被标记 `ABANDONED`，新 Temporary Chat 使用同一原始语义 prompt；达到上限返回 `chatgpt_browser_stall_recovery_exhausted`。

一旦已有 `TOOL_COMPLETED`，Phase 2 不自动 replay continuation，也绝不重新派发已完成工具；返回 `chatgpt_browser_idle_timeout`，metadata 明确 `phase=continuation`、`toolState=TOOL_COMPLETED`，由后续 Phase 3 的 durable RecoveryPlan 决定恢复方式。

错误 code：

- `chatgpt_browser_idle_timeout`
- `chatgpt_browser_absolute_safety_cap`
- `chatgpt_browser_explicit_error`
- `chatgpt_browser_transport_error`
- `chatgpt_browser_stall_recovery_exhausted`

诊断 metadata 包含 trace/browser turn、phase、model route、adapter effort、elapsed/idle、最后语义进度时间与种类、progress sequence、recovery attempt 和 tool state（按适用路径填写）。不会记录 token、Cookie、authorization 或页面正文。

## Mission durability and write amplification

Mission schema 保持 v3。Browser durable milestones 复用 `MODEL_CONTINUATION`，在 state 的 `browserEvent` 中记录：

- `BROWSER_TURN_SUBMITTED`
- `BROWSER_PROGRESS_SNAPSHOT`
- `BROWSER_STALL_SUSPECTED`
- `BROWSER_STALL_CONFIRMED`
- `BROWSER_RECOVERY_STARTED`
- `BROWSER_RECOVERY_RESULT`

DOM-rate progress 只保存在内存；SQLite checkpoint 以 30 秒或每 100 个 semantic sequence 的 milestone 合并写入。120 秒、1,200 次观察的测试最多 12 次 durable writes，即测试上界 0.1 write/s（360 write/hour）；没有逐 DOM poll 写数据库。checkpoint 继续进入既有 SQLite outbox/hash chain。

## Automated verification

- Fake-clock：持续 meaningful progress 越过旧 300 秒边界仍为 ACTIVE；absolute cap 即使持续 progress 也会终止。
- Spinner、相同 DOM、普通 transport heartbeat 不刷新 semantic idle。
- assistant、reasoning、relay growth 各自刷新 idle。
- suspected observation 期恢复 progress 回到 ACTIVE。
- pre-tool stall 使用新 BrowserTurn 有界恢复；耗尽返回 structured failure。
- post-tool stall 的 tool dispatch count 保持 1；写入型 mock operation 仍为 completed，没有重复执行。
- Provider 内部 progress 不产生 Responses model output。
- Phase 2 定向回归：62 pass / 0 fail。
- 最终全量回归：594 pass / 1 skip / 0 fail，8,272 assertions，595 tests / 66 files。
- Root/Launcher typecheck、runtime bundle、relocatable smoke（`RELOCATABLE_RUNTIME_SMOKE_OK`）、NSIS package 与 packaged smoke（`PACKAGED_LAUNCHER_SMOKE_OK win32/x64`）全部通过。

## Installed High E2E evidence

安装版 2.0.3 的 Provider `127.0.0.1:17841` 与 Workbench `127.0.0.1:17842` 均 ready，Codex CLI 保持 0.146.1。第一次真实 `chatgpt-web/high` 项目分析的初始 BrowserTurn（`nr-d6d68a0864e2`）验证 `requested=high actual=high`，19.0 秒内完成语义增长并产生一个真实 tool decision；shell 执行后 continuation BrowserTurn（`nr-dba4b3a69069`）进入 ChatGPT 明确容量不可用页面，最终返回 `Selected model is at capacity`。已完成的 tool 没有被 Phase 2 自动重放。第二、第三个全新 conversation 分别在 49.7 秒和 52.32 秒后返回相同显式容量错误。三次均没有 idle/absolute timeout、stream disconnect 或 stale active turn，结束后 Provider 三项 active counter 与 Workbench activeTurns 全部归零。

随后在最终重建/重装产物和分段冷却窗口中又进行了三次 bounded 检查，均在 46.32–50.34 秒返回相同容量错误。合计六次受控 High 请求，没有出现 idle timeout、absolute timeout、stream disconnect、重复工具派发或 stale active turn；停止继续重试以避免上游重试风暴。

本轮 checkpoint 前又按规定进行了三次低频 High 验收，分别在 52.33、48.30、52.26 秒返回相同容量错误；三者均为 `USER -> ERROR`，没有 tool dispatch。作为辅助证据的一次 `chatgpt-web/medium` 验收也在 60.34 秒返回相同容量错误，未进入 tool 阶段，不能替代 High 验收。

该外部容量状态不能被重分类为 stall、认证错误或可盲目重放的 post-tool failure。真实 High 的完整 `shell -> tool output -> continuation -> final` 门槛当前尚未通过；结果必须如实记录，不能用 fake clock 或其他 route 冒充真实 High PASS。本 checkpoint commit 仅保存实现现场，不宣称 ready for user test，也不允许进入 Phase 3。
