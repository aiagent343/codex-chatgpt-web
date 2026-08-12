# 智罗盘AI Long-Running Mission Runtime Phase 4 验收记录

日期：2026-08-12（Asia/Shanghai）  
分支：`feature/web-workbench`  
基线：`c8c799cc2ceb123f933574f8cd7dfb69aaa66fc3`  
实现提交：`c7a5a41c4a18d35aa39ce396992daedaefe91264`

本文记录 Process / Component Crash Recovery、Mission Recovery Coordinator 与 Lease / Fencing Takeover 的实现和自动/真实安装版验收。它不代表 Phase 5 开始，不包含语义完成度 verifier，也不表示 merge main、push、stable tag 或 stable freeze。

## Recovery architecture audit

### PROCESS_RECOVERY_FLOW_BEFORE

Workbench 进程持有 Conversation active turn、Codex child 与 Mission execution；Provider/Browser runtime 由 Launcher 管理。Phase 1/3 已有 SQLite Mission、Attempt、Operation、checkpoint、outbox、lease、fencing 和 post-tool continuation；运行 owner 每 20 秒 renew lease，repository mutation 校验 fencing token。启动/周期扫描能看到过期 Mission，但尚未形成跨 Browser page/worker/process、Codex child、Provider、Workbench 的统一恢复计划、组件 budget/circuit breaker 和 recovery ladder。Codex child 非零退出通常直接结束 Mission；Provider/Browser 故障经 transport 报错；部分进程句柄仅在内存。崩溃后，completed operation 已能由 Phase 3 阻止重放，但组件重建和 Mission 接管仍需要专门协调。

### PROCESS_RECOVERY_FLOW_AFTER

`MissionRecoveryCoordinator` 以 SQLite 为权威执行 startup scan、expired-lease takeover、Attempt/Operation reconciliation、RecoveryPlan、组件重建/true Codex thread resume、独立组件 budget、Mission overall budget、bounded exponential backoff + deterministic jitter、circuit breaker 与 `WAITING_USER` 升级。owner heartbeat 与 Browser semantic progress 保持独立。takeover 将 fencing token 单调加一；旧 owner 的 Mission、checkpoint、operation 与 BrowserTurn mutation 均被拒绝。恢复只调度执行环境，不自行作新的模型语义决定。

Phase 3 operation ledger 继续作为安全边界：`COMPLETED` 永不重放；`READ_ONLY`/`IDEMPOTENT` 可受控重开；`VERIFIABLE_SIDE_EFFECT` 先核验；不确定 `NON_IDEMPOTENT_SIDE_EFFECT` 进入 `UNKNOWN / WAITING_USER`。恢复继续使用真实 `codex exec resume <thread-id>`，不以 Workbench UI 历史伪造上下文。

## Failure domains and recovery ladder

结构化 failure domains：

- `BROWSER_PAGE_CRASH`
- `BROWSER_WORKER_CRASH`
- `BROWSER_PROCESS_CRASH`
- `CODEX_CHILD_CRASH`
- `PROVIDER_PROCESS_LOST`
- `WORKBENCH_PROCESS_LOST`
- `TRANSPORT_DISCONNECT`
- `COMPONENT_START_FAILURE`
- `LEASE_EXPIRED`
- `STALE_OWNER`
- `EXTERNAL_MODEL_CAPACITY`
- `MODEL_STALL`

恢复阶梯从当前 turn/新 BrowserTurn 开始，按证据逐级到 page/worker、browser runtime、Codex resume、Provider、Mission owner takeover，最后才进入 `WAITING_USER`。组件默认 budget=3，Mission overall budget=12；耗尽后生成结构化 failure，不会形成无限 restart loop。

SQLite schema 维持 v3。恢复事件通过合法 checkpoint kind 加 structured subtype 持久化，包括 `COMPONENT_FAILURE_DETECTED`、`RECOVERY_PLAN_CREATED`、`LEASE_TAKEOVER_*`、`COMPONENT_RESTART_*`、`BROWSER_RECREATED`、`CODEX_RESUME_*`、`MISSION_RECOVERY_*`；SQLite transaction 同时写 transactional outbox，JSONL 仅作为 audit/disaster evidence。

## Automated verification

Phase 4 targeted：10 pass / 0 fail。覆盖 Browser page/worker/process、Codex child tool 前后、safe/unknown operation、过期 lease takeover、stale owner fencing、组件和 overall circuit breaker、transactional journal、全部 failure domains，以及连续多组件故障下的唯一 Mission owner。

Phase 1/2/3 compatibility targeted：40 pass / 0 fail。完整回归：622 pass / 1 skip / 0 fail。typecheck、runtime build、NSIS package、packaged smoke 均 PASS。

自动验证结论：

- `PROCESS_RECOVERY_TESTS=PASS`
- `LEASE_TAKEOVER_TESTS=PASS`
- `FENCING_TESTS=PASS`
- `STALE_OWNER_TESTS=PASS`
- `COMPONENT_RESTART_TESTS=PASS`
- `DUPLICATE_MISSION_OWNER=0`
- `STALE_FENCING_WRITE=0 successful writes`
- `UNKNOWN_NON_IDEMPOTENT_AUTO_REPLAY=false`

## Real installed-build fault injection

所有真实 destructive injection 只匹配临时测试 Mission、随机临时目录以及其精确 PID/父 PID。未终止 Codex Desktop、ChatGPT Desktop、其他浏览器、其他 PowerShell 或用户任务，未修改真实 MT5 项目。

### Codex child crash

在随机临时项目中完成 seed read 与唯一一次 `PHASE4_WRITE_ONCE` 写入并持久化 tool output 后，精确终止 Provider 所属且命令行匹配该测试 cwd 的 Codex exec child。新 child 使用原 Codex thread `019ff5e8-fadf-7f70-a76b-e12a337a283f` resume，原 Conversation `8cede5b5-44b4-4597-a2d7-402b869e821d` 收到 final。write dispatch=1，文件 SHA-256=`869BA897312F86539FDB66C724634D2669F8E46878451C422F6821066FB1748F`。

### Provider crash

在 completed write/tool-output checkpoint 后精确停止安装版 Provider PID。Launcher 恢复 Provider/Workbench，startup scan 接管原 Mission，以原 thread `019ff5fe-9c69-7e40-8e62-11367a05db71` 继续并收到 final。Conversation=`fe7538f8-c5de-41c8-a194-5b45fd802c86`，tool events=4，write dispatch=1。一次较早的受控夹具尝试在失败后过早删除临时 cwd，导致 `uv_spawn codex.exe ENOENT`；确认是验收脚本清理时序，不是产品恢复缺陷，修正夹具后重新以全新 Mission 通过。

### Workbench / full app restart

在 completed write/tool-output checkpoint 后，精确关闭并重新启动安装版智罗盘AI根进程。startup recovery scan、lease takeover 与 true Codex resume 自动恢复；用户没有重新输入任务。Conversation=`0614dfef-d5c3-411d-bb00-392ebd46a95b`，thread=`019ff607-bef6-77f2-8cf0-8c5b22716190`，tool events=4，write dispatch=1，final received=true。

三项真实安装版结果均满足：completed side effect 未重放、未知 non-idempotent 未自动重放、没有双 Mission owner。

## Build and acceptance state

- `INSTALLED_BUILD_HEAD=c7a5a41c4a18d35aa39ce396992daedaefe91264`
- `PACKAGE_SHA256=B87B94BAB2CA8B6299253F6DB30AFF03D39B58CA081F636922128B377B9D6A36`
- `REAL_PROVIDER_CRASH_E2E=PASS`
- `REAL_WORKBENCH_RESTART_E2E=PASS`
- `REAL_CODEX_CHILD_CRASH_E2E=PASS`
- `DUPLICATE_SIDE_EFFECT_TOOL=0`
- `COMPLETED_OPERATION_REPLAY=0`
- `USER_VISIBLE_ACCEPTANCE=pending_user_confirmation`

最终用户可见安装版保持启动，等待本人完成 Phase 4 人工验收。人工确认前不 push、不创建 stable backup/tag/bundle、不 merge main。
