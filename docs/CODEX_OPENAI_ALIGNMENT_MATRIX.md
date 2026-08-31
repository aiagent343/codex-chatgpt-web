# Codex / OpenAI 对齐矩阵

基线日期：2026-08-31
计分口径：只计算已经进入正式安装版且具有正式回归证据的能力。仓库代码、单元测试、纯 UI、模型自报或待安装功能均不计为完成。

## 1. 总体完成度

加权完成度：**43%**。

这表示基础 Provider、同 thread 运行、持久化和安装恢复已经形成产品骨架，但距离“公开行为高保真 Codex/OpenAI 工作台”仍有明显差距，尤其是 App Server 协议、通用产物链路、Office/PDF/ZIP、完整审批和 Codex 式信息架构。

| 能力域 | 权重 | 正式完成度 | 加权贡献 |
|---|---:|---:|---:|
| Codex Harness / App Server 对齐 | 12% | 20% | 2.4% |
| 长期 Mission 工作流 | 12% | 60% | 7.2% |
| Browser ChatGPT Provider | 10% | 80% | 8.0% |
| 工作台信息架构 | 10% | 40% | 4.0% |
| 上传附件 | 8% | 30% | 2.4% |
| 生成附件 / 下载 | 10% | 20% | 2.0% |
| 文档 / Office / PDF / ZIP | 8% | 8% | 0.6% |
| 持久化 / 恢复 | 10% | 60% | 6.0% |
| 审批 / 沙箱 / 安全 | 7% | 30% | 2.1% |
| Oracle / Verifier / Evals | 7% | 55% | 3.9% |
| 隐藏运行 / 安装恢复 | 3% | 70% | 2.1% |
| 维护进展 / 可观测性 | 3% | 65% | 2.0% |

四舍五入后总计 43%。每个重大安装里程碑重新计算；不得通过修改权重掩盖缺口。

## 2. 详细矩阵

| 基准域 | OpenAI/Codex 公开基准 | 智罗盘当前正式证据 | 状态 | 关键 GAP | 优先级 | 下一回归 |
|---|---|---|---|---|---:|---|
| Agent 边界 | Codex Harness 管理 thread/turn/item、工具和审批 | `exec/exec resume` 驱动 Harness；Browser 仅模型 relay | PARTIAL | 尚无 App Server 事件和审批协议 | P0 | Provider 路由、同 thread、工具配对、远程 API=0 |
| 初始化与版本 | App Server `initialize` → `initialized`，版本化 schema | 已生成 0.146.1 schema 和哈希 | GAP | 未接入运行时，无 schema compatibility gate | P1 | 错版本/schema 必须 fail closed |
| Thread | start/resume/read/list/fork/name/goal/compact/rollback | start/resume 已通过 CLI JSONL；Mission 记录 thread id | PARTIAL | read/list/fork/name/goal/compact/rollback 未统一 | P1 | 同 thread 恢复、历史分页、Goal 持久化 |
| Turn | start/steer/interrupt/completed、计划与 diff | submit/stop/resume 和 JSONL 事件存在 | PARTIAL | steer、权威 completed、计划/diff 投影不完整 | P1 | 中断后继续，无重复 Operation |
| Item | commentary/final、reasoning、plan、command、file、MCP、review、compaction | 消息、工具调用/结果、部分 artifact 事件 | PARTIAL | Item 类型和 delta/completed 语义未全映射 | P1 | completed 为权威，delta 不产生终态 |
| 长期 Goal/Mission | 同一聊天设置目标、暂停/恢复/编辑 | Mission/Step/Attempt/lease/checkpoint/verifier 已有结构 | PARTIAL | Goal UI/API、长期 compaction 和多阶段证据不足 | P0 | L3→L4 同 thread checkpoint/recovery |
| Operation Ledger | 工具生命周期、审批和结果可审计 | operation/tool result 配对和去重约束已有 | PARTIAL | 全工具类型、UNKNOWN 副作用和历史恢复仍需扩展 | P0 | completed 不重派，UNKNOWN 非幂等等待用户 |
| Browser Provider | 模型选择、流式响应、可靠会话 | 专用 Chrome/CDP、AUTH_READY、nonce relay、L2 PASS | STRONG_PARTIAL | DOM/认证变化与长上下文恢复仍有风险 | P0 | provider=browser_chatgpt，远程 OpenAI API=0 |
| 模型/推理 | `model/list` 提供能力、effort、模态和默认值 | requested/selected model 与 routing reason 可持久化 | PARTIAL | 尚未使用 App Server model/list；catalog 证据有限 | P1 | 正式 catalog 证据与持久路由一致 |
| Projects/Chats | Projects 组织 chats、files、sources | Conversation + cwd；基础列表与历史 | PARTIAL | Project 实体、来源和完整最近活动层级不足 | P2 | 刷新后 Project/Conversation 状态一致 |
| 工作台中栏 | Turn、commentary/final、计划、工具、diff/review | 对话、工具卡和部分 Mission 进度 | PARTIAL | reasoning/plan/diff/review/approval 细节不足 | P2 | 每种 Item 从 SQLite 重建 |
| 工作台详情 | owner/lease/checkpoint/ledger/verifier/风险 | 后台状态部分可查 | PARTIAL | 右侧详情和完整 lineage 尚未闭环 | P2 | 活动与历史 lease 不混淆 |
| 上传文本附件 | 上传、解析、引用和持久卡片 | 文本附件已有真实 L2 fixture | PARTIAL | 格式/安全矩阵、UI 操作和连续评测不足 | P1 | 正式上传→读取证据→刷新重建 |
| Office/PDF 输入 | 文件可被解析并保留页/表/幻灯片来源 | 无完整正式纵向证据 | GAP | DOCX/PDF/XLSX/PPTX/ZIP 安全解析缺失 | P2 | 损坏/宏/traversal fail closed |
| 生成 Markdown | 生成文件、预览、下载、修订 | 仓库 HEAD 已实现，正式版尚未安装 | NOT_COUNTED | 意图识别污染、正式 verifier 未通过 | P0 | 全新 fixture 生成→登记→下载→刷新→验证 |
| 生成 PPTX | 生成并下载演示文稿 | 正式 Artifact Service 已生成 PPTX | PARTIAL | 通用 lineage、预览和意图选择不完整 | P1 | 显式格式唯一选择、下载哈希一致 |
| 生成 DOCX/PDF/XLSX/ZIP | 可创建、预览、下载和继续修改 | 无正式能力 | GAP | 生成器、解析/渲染 verifier、安全门缺失 | P2 | 各格式独立解析/渲染与安全 fixture |
| Artifact Ledger | 受管存储、哈希、MIME、lineage、下载 | artifacts 表、受管路径、SHA-256、下载卡片 | PARTIAL | 通用 source ids、verification、lineage、孤儿恢复缺失 | P0 | registry/字节/哈希/关联逐项一致 |
| 持久化重建 | history、状态和事件在重连后可恢复 | SQLite WAL、bootstrap、SSE、stale reconciliation | PARTIAL | App Server 历史、所有 Item/Approval/Artifact 未全覆盖 | P1 | Runtime 重启和页面刷新状态等价 |
| Compaction | 长上下文压缩保持 thread 连续 | 依赖 Codex CLI 内部上下文 | GAP | compaction 事件、checkpoint 和 verifier 证据不足 | P2 | L5 长上下文/断线/compaction fixture |
| 审批 | command/file/permissions/MCP/user input 请求可见可决策 | Mission 有人工门概念 | GAP | 未覆盖 App Server server-request 生命周期 | P1 | 请求/决定/resolved 全链持久化 |
| 沙箱与权限 | OS sandbox + approval policy；审批不扩大边界 | Codex 启动参数与本地边界存在 | PARTIAL | UI/策略映射、权限差异和审计不足 | P1 | 无审批越界；附件提示注入不改变授权 |
| Oracle/Verifier | Evals、确定性事实和独立判定 | 独立 verifier 已成为完成门；失败能 fail closed | PARTIAL | 产物/复杂恢复 oracle 仍需扩展 | P0 | 错误成功=0，证据缺口必失败 |
| Verifier repair | 失败证据应触发新策略并复用有效结果 | 候选代码已把 PowerShell ErrorRecord 标为不可信证据，并让 no-progress 忽略新的失败调用；targeted/full/typecheck/build 与正式 independent high 均通过 | NOT_COUNTED_VERIFIED_CANDIDATE | package/smoke、正式安装和安装后缺陷回归未完成 | P0 | 安全失败后用不同只读策略补证，旧 Operation 不重派 |
| 无干扰运行 | 后台任务不抢焦点 | hidden launcher/runtime 流程和窗口巡检 | STRONG_PARTIAL | 长 turn 15 秒窗口门需持续回归 | P1 | 精确进程树 visibleOwnedWindowCount=0 |
| 安装与恢复 | 可恢复客户端和长期任务 | 正式 Launcher、A/B/C 健康门、回滚/lock | PARTIAL | 专用 Chrome 生命周期隔离需长期证明 | P1 | 安装前后 Chrome 存活、build/source 一致 |
| 维护状态 | 长任务和维护进展可观察 | maintenance API、run/event 去重与 bootstrap | PARTIAL | UI 卡片和更多阶段证据待完善 | P2 | POST 后 GET/bootstrap 持久且不重复 |

## 3. 公开协议覆盖清单

### 已纳入目标契约

- 初始化：`initialize`、`initialized`。
- Thread：start/resume/read/list/fork/name/goal/compact/rollback/status。
- Turn：start/steer/interrupt/completed/plan/diff。
- Item：started/completed、agent message、reasoning、plan、command、file change、MCP、review、context compaction。
- 反向请求：command/file/permission approval、MCP elicitation、user input、tool call。
- Runtime：model/list、fs/read/write/watch、config、sandbox、account readiness。

### 明确 UNKNOWN / 非当前范围

- OpenAI 未公开的服务端编排、模型训练、内部路由和专有安全实现。
- 官方客户端未公开的视觉素材和内部 UI 组件源码。
- 真实收费、购买、远程业务账户、MT5/SSH 和普通用户浏览器自动化。
- 未经 schema 或官方文档证明的新方法语义。

## 4. 正式证据纪律

矩阵中的 `COMPLETE` 只能由安装版证据支持：

1. buildId/sourceCommit 可追溯。
2. A/B/C、AUTH_READY、SQLite=ok、outbox=0、窗口门通过。
3. 全新隔离 known-answer Mission。
4. provider、model routing、USER_INPUT_COUNT、thread、Operation/Tool Result 配对和重复数可查。
5. 文件哈希/MIME/bytes/解析或渲染可查。
6. deterministic oracle 与 independent high verifier 均 PASS。
7. Mission `COMPLETED` 且 `FALSE_SUCCESS=0`。

只满足其中一部分时保持 `PARTIAL` 或 `GAP`。

早期 Mission `c3467dd2-b497-4a36-9302-d72bc94ce200` 因无效路径证据 fail closed。纠正 fixture 后，Mission `d41ab41e-2485-4ebf-a600-63726a0c6925` 在同一 thread 完成 5/5 只读工具对，并通过 independent high verifier：`USER_INPUT_COUNT=1`、provider=browser_chatgpt、重复 Operation=0、写操作=0、Mission COMPLETED、`FALSE_SUCCESS=0`。因此架构合同已是独立验证过的候选基线；`43%` 仍只统计正式已部署能力，未安装候选修复不加分。

产品目的为 `LOCAL_LONG_RUNNING_COMPUTER_ROBOT`。深度研究、公开网页和 Browser ChatGPT 的报告只能补充外部设计证据；本机 App Server schema、Harness 事件、SQLite、受管字节、oracle 和 independent verifier 才能推动矩阵状态。当前 GitHub 交付目标为经 `gh repo view` 证明 `isPrivate=true` 的 `aiagent343/codex-chatgpt-web`；私有推送不替代正式安装证据。

## 5. 官方参考

- [Codex App Server](https://developers.openai.com/codex/app-server/)
- [Long-running work](https://learn.chatgpt.com/docs/long-running-work)
- [Projects and chats](https://learn.chatgpt.com/docs/projects)
- [Work with files](https://learn.chatgpt.com/docs/artifacts-viewer)
- [Agent approvals and security](https://learn.chatgpt.com/docs/agent-approvals-security)
- [Worktrees](https://learn.chatgpt.com/docs/environments/git-worktrees)
