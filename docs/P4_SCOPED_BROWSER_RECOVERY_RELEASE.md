# P4 最小浏览器恢复依赖发布范围

日期：2026-09-13。状态：`SCOPED_SOURCE_CANDIDATE_ONLY_NOT_INSTALLED`。

## 来源与用户授权

用户已授权常规本地工程决定及独立发布分支，不再要求逐项人工放行。此授权不代替真实测试、审计和发布门，不扩大安全或业务范围。

- 正式来源：`ae5585a3008c5b1e4a2977c3d5c7605b8dd8c513`。
- 独立分支：`codex/zhiluopan-browser-recovery-ae5585a`。
- 原施工分支 `work/zhiluopan-tp00-3051fbe` 保留在 `ba26cf0cc26c077c6d0398131c658a2981c48c80`，其历史与工作区不变。
- 此分支只承载下述七文件差异及本文，不将整个 PARTIAL TDX 候选作为恢复版本发布。主仓库工作区只读；不 push、tag 或 merge main。

## 精确范围

生产文件仅三个：

1. `launcher/electron/system-browser-ownership.cjs`：只读核验专用浏览器进程、创建时间、可执行文件、profile 与 loopback CDP listener 归属。
2. `launcher/electron/system-browser.cjs`：重新核验失效会话和实际认证就绪；串行化打开、登录、恢复；持久单次启动和恢复回执阻止 UNKNOWN 盲重派。
3. `src/workbench/runtime/durable-work-turn.ts`：仅移植 `7e272ac08b906f4822be7e9357ab5981f0dd1a4c` 的启动历史保护，不带入取消或工具额度实现。

配套测试文件：`launcher/tests/system-browser.test.cjs`、`launcher/tests/system-browser-recovery.test.cjs`、`launcher/tests/fixtures/system-browser-recovery.cjs`、`tests/durable-work-turn-startup.test.ts`。

五个浏览器文件与 ba26cf0 对应 Git blob 逐字一致；历史保护的生产变更及聚焦测试来自已验证的最小移植层。除这七文件和本文以外，所有已跟踪文件保持正式 base。Codex Harness 仍为唯一语义 Agent，Browser ChatGPT 仍仅是 Provider；不增加规划器或伪造工具。

## 已有证据与明确限制

离线覆盖层 fixture：`p4-system-chrome-minimal-overlay-20260913-r1`。

- 封存 SHA-256：`19ABFC84881B98CC8B74DEDD745C9871A0F10E274566831A313E5D3BC07B132D`。
- 相关 Browser 66/66、root 46/46、双 typecheck、diff/secret scan 已通过。本包只绑定原证据，没有把重复运行这些测试算作新进展。
- 实际 launch/stop、Artifact/recovery/approval 实现经过私有正式 SQLite 快照、两代重开和手动触发的实际 interval 回调验证；外部 runner、审批发射、HTTP 监听和时间边界为隔离替身。不是 live Browser/App Server 或长期业务验收。
- 候选通过 25 个 inactive Mission × dispatch 场景。原 ae5585a 的合成负对照会改变 15 条 dispatch；原版回滚仅在本次实际已 SETTLED 快照上离线通过，不能宣称其通用历史保护已通过。任何未来安装必须重核当时数据库的回滚兼容性。
- 原文逐字保真、真实 Chrome 恢复以及三个固定目标的独立验收仍未通过；此候选不能因此被称为可稳定交付业务任务。

本包可重建补丁 SHA-256：`358ED18A40D63E47156B5E7DF8F9948C47744908C5809E7CF686A721E6667C7F`，基于新的正式 base 导出后得到与已验证覆盖层逐字一致的 468 文件。本文作为独立范围说明另加一份。首次重建因继承外层 Git 工作区、跳过全部补丁路径而被文件索引拒绝；失败保留，独立临时 Git 根下的重建才是有效证据。

## 后续自动工程门

从此干净、聚焦候选 HEAD 单独执行 fresh full serial、launcher full、双 typecheck、至少两次确定性构建、全新 archive-only package/hidden smoke、静态候选 uninstaller、staged materialization、全新正式 program/managed 精确回滚和独立 hidden smoke。fresh 包不启动 installer/NSIS，不停正式服务；前后完整正式字节、PID/创建时间/代次、注册、SQLite 历史及账本必须不变。

全部门真实通过后，下一独立身份才允许隐藏正式安装并验证回滚、安全历史和全部就绪门；再独立执行有界专用 Browser 恢复，保护 profile/登录态，不操作普通浏览器、不绕过认证挑战。该依赖版本只解除浏览器生命周期阻塞，不以尚未完成的 TDX 保真包充当发布前提，也不声称保真已完成。恢复后另包处理真实 Provider 原文保真与三个固定原始目标的独立 UI 验收。

任何失败均保留、定位并在授权范围修复，不等待例行人工批准、不降低门、不改写冻结历史。未完成三项真实独立验收及长期稳定性门，不冻结为独立成品。
