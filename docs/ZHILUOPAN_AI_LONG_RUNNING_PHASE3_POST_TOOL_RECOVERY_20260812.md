# 智罗盘AI Long-Running Mission Runtime Phase 3 验收记录

日期：2026-08-12（Asia/Shanghai）

基线：`a879a737e31a2081c3d5a36c7bd958a8615b9d03`，分支 `feature/web-workbench`。Phase 2 stable branch/tag 未修改；本文不表示 merge main 或远端 stable 发布。

## Post-tool flow audit

改造前：Browser tool decision 由 nonce-framed native relay 产生，Provider 返回 Responses function call，Codex CLI 执行后将 `function_call_output` 放入下一次 Responses request；Workbench 只把 `item.started/item.completed` 写入 UI 表。`mission_operations` 未接入真实 dispatch/output 路径，Provider relay run、execution registry 与 Workbench active turn 仍主要是进程内状态。Phase 2 对 post-tool stall 明确 fail-fast（`POST_TOOL_AUTO_RECOVERY=false`），避免在没有 durable tool identity 时重放副作用。

改造后：Workbench turn 创建 Mission/Step/Attempt；Provider 在 function call 返回前按 Step + tool name + canonical input hash 创建稳定 operation，依次 durable `TOOL_PREPARED -> TOOL_DISPATCH_STARTED`。Workbench `item.started` 是实际 dispatch evidence，提交 `TOOL_DISPATCHED`；`item.completed` 以及下一次 `function_call_output` 均可幂等提交 `TOOL_COMPLETED`、output 与 SHA-256。只有所有 operation 均已安全确定时才允许 post-tool recovery。完成的 operation 在程序层阻断重复 Browser decision。

## Recovery contract

- Safety：`READ_ONLY`、`IDEMPOTENT` 可安全 retry；`VERIFIABLE_SIDE_EFFECT` 必须先验证 effect；无法确认的 `NON_IDEMPOTENT_SIDE_EFFECT` 转为 `UNKNOWN / WAITING_USER`，禁止自动 replay。
- `ContinuationRecoveryEnvelope` 包含 schemaVersion、Mission/Step/Attempt、前后 BrowserTurn、model/effort、上下文 hash、当前 Step 的 completed operations/output hash/bounded output、last safe checkpoint 与随机 nonce。
- capacity、confirmed stall、temporary generation、transport/page crash 均按每个 failure episode 最多 2 次、Mission overall 最多 6 次进行 durable bounded exponential backoff；一次 fresh BrowserTurn 成功后重置 per-error episode budget，但不重置 overall budget。
- 恢复耗尽明确写入 structured checkpoint 并进入 `WAITING_USER`。进程重启恢复失败也进入 `WAITING_USER`，避免下次启动循环。
- schema 继续保持 v3；新增状态使用既有 checkpoint event + structured `missionEvent` subtype。

## Tests and fault injection

Phase 3 定向测试：18 pass / 0 fail。覆盖 completed/multiple/failed tool no replay、corrected tool 新 identity、crash windows A–E、四 safety class、文件 SHA、临时 git commit identity、artifact UUID/SHA、stale fencing、duplicate Browser decision、per-error/overall durable budget、capacity/stall/temporary/transport/page-crash 单次门控 fault、Provider/Workbench process restart，以及 restart recovery exhaustion fail-closed。

最终完整回归：612 pass / 1 skip / 0 fail。Root/Launcher typecheck、runtime build、relocatable smoke、NSIS package、packaged smoke 均 PASS。

测试专用环境变量 `CODEX_CHATGPT_WEB_PHASE3_POST_TOOL_FAULT` 默认关闭，仅接受 `stall|capacity|transport_disconnect|page_crash`，且每个 Mission 单次触发；只有 completed 非只读 operation 存在后才可注入。

## Installed High evidence

安装版自定义 2.0.3，Codex CLI 0.146.1，requested/actual route 为 `chatgpt-web/high` / High。

临时项目真实 High stall 注入：read -> write `PHASE3_WRITE_ONCE` -> write operation `VERIFIABLE_SIDE_EFFECT/COMPLETED` -> injected stall -> new BrowserTurn -> SHA/read tool -> final。3 TOOL_CALL / 3 TOOL_OUTPUT，write dispatch=1，SHA-256=`3FAB542AB13C99892A0EC0AA47C4229F1A99749B8B48A659A9D15C86D4E69255`。

临时项目真实 High capacity 注入：同样在 write durable COMPLETED 之后进入 `errorClass=capacity`，new BrowserTurn 完成 SHA/read 与 final；write dispatch=1。

正常 MT5 High 回归：第一次宽泛分析自然执行 11 个只读 tool，跨多个独立 transient episode；该运行暴露并修复 per-error budget 未按成功 episode 重置的问题。重启扫描证明 11 个 COMPLETED operation 没有重放，但该次上游 fresh BrowserTurn 3 次 pre-tool recovery 未收敛，因此不计 final PASS。收敛后的受控只读 High 回归严格执行 3 TOOL_CALL / 3 TOOL_OUTPUT 并返回 final，write dispatch=0。

真实安装版 process restart PASS：在全新临时 Mission 中完成 seed read 与一次 `VERIFIABLE_SIDE_EFFECT` 文件写入后，精确停止 Launcher/Provider；原 HTTP 客户端如预期 connection refused。lease 过期后以无 fault-injection 的普通安装版重启，startup scan 记录 `turn.post_tool_restart_recovery_started`，同一 Mission 只新增一次 SHA/read tool 并返回 final。持久 operation 恰为 read、write、restart 后 read 三条且全部 COMPLETED；write operation 仅一条、dispatch=1。最终 SHA-256=`F1F215F065E0B448B2DEBE21D3D93BA47803132D6C73D32EE20E09DA458CC33D`。

最终要求：`POST_TOOL_AUTO_RECOVERY=true`；`UNKNOWN_NON_IDEMPOTENT_AUTO_REPLAY=false`；已完成副作用重复派发=0。

## Final installed user-visible acceptance

冻结结论：

- `PHASE3_FINAL_ACCEPTANCE=true`
- `USER_VISIBLE_ACCEPTANCE=PASS`
- `VISIBLE_INSTALLED_BUILD=PASS`
- `INSTALLED_BUILD_HEAD=76d2ae804fe6e7b95010cb1227bf094fbda31ad7`
- `REAL_PHASE3_E2E=PASS`
- `REAL_HIGH_REGRESSION_TEST=PASS`
- `POST_TOOL_AUTO_RECOVERY=true`
- `DUPLICATE_SIDE_EFFECT_TOOL=0`
- `PROCESS_RESTART_RECOVERY=PASS`
- `WRITE_FILE_IDEMPOTENCY=PASS`
- `GIT_IDEMPOTENCY=PASS`
- `ARTIFACT_IDEMPOTENCY=PASS`
- `FULL_TEST_RESULT=612 pass / 1 skip / 0 fail`

本人在可见安装版智罗盘AI Workbench 中完成真实人工操作。人工任务要求在桌面写入并读取验证文件，结果为：

- `PATH=F:\onedrive\桌面\phase3_user_acceptance.txt`
- `CONTENT=Phase 3 user acceptance test`
- `EXACT_MATCH=true`
- `LENGTH=28`
- `FINAL_RECEIVED=true`

测试工具调用、stdout 与最终回复均在 Workbench 中正常可见。必须如实说明：测试文件在最终 `Set-Content` 之前已经可以由 `Get-Content` 成功读取，因此本次人工测试不声称“首次创建此前不存在的文件”。它实际验证的是可见 Workbench、真实工具执行、写入/读取、精确内容校验以及最终回复的完整用户链路。
