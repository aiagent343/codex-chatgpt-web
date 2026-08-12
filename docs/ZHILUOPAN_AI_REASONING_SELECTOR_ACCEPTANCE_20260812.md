# 智罗盘AI reasoning selector P0 验收记录（2026-08-12）

## 现场

- Workbench conversation: `11abd63d-1a0c-4eb9-b50c-4ef91ddbf9ca`
- run: `47e7e399-bb8d-4a78-806f-c772ffec081b`
- Provider request: `req_3f218aa0b7b54484bdd832f6e798604c`
- Provider response: `resp_e7bb5ff0b9a948a199f3aed9d27a9d7a`
- Codex thread: `019ff37b-2d8e-7e71-a51a-d665e677213e`
- Codex turn: `019ff380-9f62-75a1-b962-68a31ccb66e9`
- BrowserTurn/trace: `nr-ec9ae9bf9c14`

BrowserTurn 在 2026-08-12 09:05:27（Asia/Shanghai）创建。`temporary_chat_navigation`、
`composer_ready` 和 `session_verification` 完成后，`effort_selection` 从 09:05:38 运行到
09:07:09，共 90,462 ms。随后 relay 从 `CREATED` 直接进入 `FATAL_ERROR`；
`completedToolOutputs=0`，快照中 `composer.textChars=[0]`、`turns.user=0`。因此没有用户任务文本被
提交，ChatGPT turn 也没有创建。

## 根因证据

失败快照显示 `control=["5.3"]`。截图和实时 CDP DOM 都证明它是 composer 右侧的模型选择按钮：

- button text: `5.3`
- `aria-haspopup=menu`
- 展开一级菜单：`role=menuitem`, `Latest • 5.3`, `aria-haspopup=menu`
- 展开二级菜单：`Latest • 5.3 / 5.2 / 5.1 / 5`
- 二级项目均为 `role=menuitemradio`，表示模型版本，而不是 reasoning effort
- 页面没有独立 `radio`、`radiogroup`、`slider` 或 reasoning/思考/推理语义控件

同一个 BrowserTurn 的 `composer-ready` 和 `session-verified` 快照还包含中文告警
“无法加载订阅：Something went wrong”。Launcher 同期记录 ChatGPT backend Cloudflare challenge。
原实现只匹配英文 `Failed to load subscription`，因此错误地放行这个降级页面；随后又把 composer
中最后一个 neutral menu button 当成 effort control，打开了模型版本菜单并等待不存在的 effort
radio/slider。

同日较早的成功快照证明正常 UI 仍然提供 reasoning picker：控件文本为 `极速/中/高`，展开后的
`composer-intelligence-picker-content` 明确包含 `模型 GPT-5.6 Sol` 与 `思考强度`，并有
`data-model-reasoning-effort-slider`、`role=slider`、`aria-valuenow=0..2`。

## 修复

- 支持可访问名称、legacy `menuitemradio`、`radiogroup/radio`、reasoning slider 和当前
  intelligence picker 多策略发现。
- 所有策略先进行 reasoning-effort 身份验证；版本号选项集合被分类为 model picker 并拒绝。
- 移除 radio 固定索引 fallback；radio 必须有唯一语义匹配。
- slider 选择后回读 `aria-valuenow`，radio 选择后回读 `aria-checked`；失败返回
  `reasoning_effort_verification_failed`，成功日志记录 `requested`、`actual` 与 strategy。
- 中文/英文订阅加载错误在 session verification 阶段返回独立的
  `chatgpt_subscription_unavailable`，不会伪装成 selector failure。
- 诊断增加候选 buttons/menuitems/radios/sliders、ARIA/selected state、页面 URL 与 SHA-256 DOM
  fingerprint；截图超时不再阻止 JSON、DOM 和 accessibility evidence 落盘。
- Workbench 的 model route 成为后端权威 effort：UI 合并显示 `GPT-5.6 Sol · <mode>`，effort
  只读；新建/更新拒绝冲突组合，旧持久化错配在提交前自动归一。

## 回归

- `5.3` 模型版本两级菜单不会被识别为 effort。
- 正常 intelligence picker、legacy radio、slider、no-op、短暂 hydration、overshoot correction 均保留。
- 中文 subscription failure 在 prompt submit 前被识别。
- Workbench `medium + high` 等冲突组合被拒绝；旧错配会话按 route 自动归一。
- Provider、native relay、nonce framing、transient recovery、Workbench resume、PPTX Artifact、SQLite
  和历史 conversation 完整回归为 0 fail。

## 范围

300000 ms absolute timeout 本次没有修改。必须先由安装版真实 High 工具任务验证 selector；之后才单独
进入 progress-aware timeout 工作。

## 安装版真实 High 验收

- installer SHA-256: `0FC41BB6EC374A1F3F093F0D3778AA82B10DB7235899E9D38F6560370363F375`
- Workbench conversation: `3ce0a16c-2255-46f4-9593-675971fcba87`
- run: `b595c962-c800-45da-9341-41ef841d969b`
- Codex thread: `019ff3a5-ef8d-79f2-a02e-2ea271ee35f7`
- Codex turn: `019ff3a5-f029-7672-8521-5bd57b392c47`
- initial BrowserTurn: `nr-8d1f91cf30ef`
- continuation BrowserTurn: `nr-d72b6737f333`

Workbench 选择 `GPT-5.6 Sol · High` 后，组合框值为 `chatgpt-web/high`，只读 effort 为
`high`。两个 BrowserTurn 都记录：

`reasoning effort verified requested=high actual=high strategy=slider ariaValueNow=2`

真实任务只派发一次 `shell_command Get-Date`，退出代码为 0，stdout 为
`2026年8月12日 9:47:20`；tool output continuation 复用同一 Codex thread/turn，最终返回一句话总结。
relay 顺序为 `TOOL_DECISION -> TOOL_DISPATCHED -> TOOL_COMPLETED -> CONTINUING -> FINAL`，
没有重复派发。最终 Provider 三项 active counter 和 Workbench `activeTurns` 均为 0。
