# Codex / OpenAI 对齐矩阵

基线日期：2026-09-01
计分口径：只计算已经进入正式安装版且具有正式回归证据的能力。仓库代码、单元测试、纯 UI、模型自报或待安装功能均不计为完成。

## 1. 总体完成度

加权完成度：**50%**。

这表示基础 Provider、同 thread 运行、持久化和安装恢复已经形成产品骨架，但距离“公开行为高保真 Codex/OpenAI 工作台”仍有明显差距，尤其是 App Server 协议、通用产物链路、Office/PDF/ZIP、完整审批和 Codex 式信息架构。

| 能力域 | 权重 | 正式完成度 | 加权贡献 |
|---|---:|---:|---:|
| Codex Harness / App Server 对齐 | 12% | 20% | 2.4% |
| 长期 Mission 工作流 | 12% | 65% | 7.8% |
| Browser ChatGPT Provider | 10% | 80% | 8.0% |
| 工作台信息架构 | 10% | 48% | 4.8% |
| 上传附件 | 8% | 35% | 2.8% |
| 生成附件 / 下载 | 10% | 45% | 4.5% |
| 文档 / Office / PDF / ZIP | 8% | 12% | 1.0% |
| 持久化 / 恢复 | 10% | 75% | 7.5% |
| 审批 / 沙箱 / 安全 | 7% | 30% | 2.1% |
| Oracle / Verifier / Evals | 7% | 70% | 4.9% |
| 隐藏运行 / 安装恢复 | 3% | 75% | 2.3% |
| 维护进展 / 可观测性 | 3% | 70% | 2.1% |

四舍五入后总计 50%。本次只把 TP-13 正式证明覆盖的通用 artifact registry 字段、source attachment lineage、下载重校验、刷新/SSE 重建和独立 verifier 各上调一个保守档位；App Server、审批、Office/PDF/ZIP 和跨格式预览等缺口未加分。每个重大安装里程碑重新计算；不得通过修改权重掩盖缺口。

## 2. 详细矩阵

| 基准域 | OpenAI/Codex 公开基准 | 智罗盘当前正式证据 | 状态 | 关键 GAP | 优先级 | 下一回归 |
|---|---|---|---|---|---:|---|
| Agent 边界 | Codex Harness 管理 thread/turn/item、工具和审批 | 正式 TP-11 证明 `exec`/`exec resume` 两个 WORK Turn 均由 Harness 编排；Browser 仅模型 relay，remote OpenAI API=0 | PARTIAL | 尚无 App Server 事件和审批协议 | P0 | App Server 影子事件与现有 Harness 权威对账 |
| 初始化与版本 | App Server `initialize` → `initialized`，版本化 schema | 已生成 0.146.1 schema 和哈希 | GAP | 未接入运行时，无 schema compatibility gate | P1 | 错版本/schema 必须 fail closed |
| Thread | start/resume/read/list/fork/name/goal/compact/rollback | start/resume 已通过 CLI JSONL；Mission 记录 thread id | PARTIAL | read/list/fork/name/goal/compact/rollback 未统一 | P1 | 同 thread 恢复、历史分页、Goal 持久化 |
| Turn | start/steer/interrupt/completed、计划与 diff | 正式 TP-11 两个 durable WORK Turn 各一次 dispatch；Round 1 SETTLED + barrier 后才允许 Round 2 `exec_resume` | PARTIAL | steer、interrupt、计划/diff 投影仍不完整 | P1 | 中断后继续，无重复 Operation |
| Item | commentary/final、reasoning、plan、command、file、MCP、review、compaction | 消息、工具调用/结果、部分 artifact 事件 | PARTIAL | Item 类型和 delta/completed 语义未全映射 | P1 | completed 为权威，delta 不产生终态 |
| 长期 Goal/Mission | 同一聊天设置目标、暂停/恢复/编辑 | TP-11 Mission 在同 thread 完成外部 Turn、自动续轮和 verifier；SQLite 保存 sequence/dispatch/barrier/authority | PARTIAL | Goal UI/API、长期 compaction 和多阶段证据不足 | P0 | L3→L4 同 thread checkpoint/recovery |
| Operation Ledger | 工具生命周期、审批和结果可审计 | TP-11 单个 READ_ONLY Operation durable COMPLETED；dispatch/operation key 均唯一，unknown=0，续轮未重派 | PARTIAL | 全工具类型、UNKNOWN 非幂等副作用和历史恢复仍需扩展 | P0 | completed 不重派，UNKNOWN 非幂等等待用户 |
| Browser Provider | 模型选择、流式响应、可靠会话 | 专用 Chrome/CDP、AUTH_READY、nonce relay、L2 与 TP-11 两轮正式 PASS；provider=browser_chatgpt，remote OpenAI API=0 | STRONG_PARTIAL | DOM/认证变化与长上下文恢复仍有风险 | P0 | 长上下文/断线恢复仍保持同 thread |
| 模型/推理 | `model/list` 提供能力、effort、模态和默认值 | requested/selected model 与 routing reason 可持久化 | PARTIAL | 尚未使用 App Server model/list；catalog 证据有限 | P1 | 正式 catalog 证据与持久路由一致 |
| Projects/Chats | Projects 组织 chats、files、sources | Conversation + cwd；基础列表与历史 | PARTIAL | Project 实体、来源和完整最近活动层级不足 | P2 | 刷新后 Project/Conversation 状态一致 |
| 工作台中栏 | Turn、commentary/final、计划、工具、diff/review | 对话、工具卡和部分 Mission 进度 | PARTIAL | reasoning/plan/diff/review/approval 细节不足 | P2 | 每种 Item 从 SQLite 重建 |
| 工作台详情 | owner/lease/checkpoint/ledger/verifier/风险 | 后台状态部分可查 | PARTIAL | 右侧详情和完整 lineage 尚未闭环 | P2 | 活动与历史 lease 不混淆 |
| 上传文本附件 | 上传、解析、引用和持久卡片 | 文本附件已有真实 L2 fixture | PARTIAL | 格式/安全矩阵、UI 操作和连续评测不足 | P1 | 正式上传→读取证据→刷新重建 |
| Office/PDF 输入 | 文件可被解析并保留页/表/幻灯片来源 | 无完整正式纵向证据 | GAP | DOCX/PDF/XLSX/PPTX/ZIP 安全解析缺失 | P2 | 损坏/宏/traversal fail closed |
| 生成 Markdown | 生成文件、预览、下载、修订 | 904785e 正式 TP-12 r7 单一 WORK Turn 生成一个 `READY` managed Markdown；两次下载与刷新重建字节/哈希一致，结构 oracle 和 independent high verifier PASS | STRONG_PARTIAL | 修订、预览和通用 lineage 尚未闭环 | P0 | 修订后保留 lineage，旧版本可审计且下载哈希一致 |
| 生成 PPTX | 生成并下载演示文稿 | 正式 Artifact Service 已生成 PPTX | PARTIAL | 通用 lineage、预览和意图选择不完整 | P1 | 显式格式唯一选择、下载哈希一致 |
| 生成 DOCX/PDF/XLSX/ZIP | 可创建、预览、下载和继续修改 | 无正式能力 | GAP | 生成器、解析/渲染 verifier、安全门缺失 | P2 | 各格式独立解析/渲染与安全 fixture |
| Artifact Ledger | 受管存储、哈希、MIME、lineage、下载 | TP-13 正式证明 managed storage id、generator/parser version、source attachment ids、verification status、download disposition、lineage、两次下载重校验及刷新/SSE 重建一致 | STRONG_PARTIAL | 多格式并发覆盖、保留/移除策略和长期孤儿扫描仍需扩大 fixture | P0 | 多格式 registry/字节/哈希/关联逐项一致 |
| 持久化重建 | history、状态和事件在重连后可恢复 | SQLite WAL、bootstrap、SSE、stale reconciliation；TP-11 durable sequence 可重读，TP-13 artifact 在刷新和 SSE close/reopen 后按 registry 精确重建；正式版已闭合 command/file Approval，施工候选已加入 permissions request/decision/response/resolved 与旧库无损升级 | PARTIAL | App Server 历史、所有 Item 及 MCP/user-input Approval 尚未全覆盖；permissions 候选仍待 fresh gate、正式安装与真实用户旅程 | P1 | Runtime 重启和 SSE 重连后状态等价 |
| Compaction | 长上下文压缩保持 thread 连续 | 依赖 Codex CLI 内部上下文 | GAP | compaction 事件、checkpoint 和 verifier 证据不足 | P2 | L5 长上下文/断线/compaction fixture |
| 审批 | command/file/permissions/MCP/user input 请求可见可决策 | 正式版已实现 command/file 持久纵向链路；施工候选进一步按固定 Codex 0.146.1 的 `item/permissions/requestApproval` 实现精确 request → SQLite 事件 → turn-only grant/empty deny → response → resolved，并把同一 request_permissions Operation 原子结算 | PARTIAL | MCP elicitation、user input 仍分别为明确 GAP；permissions 依赖显式 `request_permissions_tool` 与 granular policy，候选尚待 fresh gate、正式安装与真实用户旅程 | P1 | request/decision/resolved 重启恢复、过期、重复和错 lineage 全部 fail closed |
| 沙箱与权限 | OS sandbox + approval policy；审批不扩大边界 | Codex 启动参数与本地边界存在 | PARTIAL | UI/策略映射、权限差异和审计不足 | P1 | 无审批越界；附件提示注入不改变授权 |
| Oracle/Verifier | Evals、确定性事实和独立判定 | TP-11 exact oracle、TP-12 结构/字节 oracle 与 TP-13 通用 lineage/download oracle 均 PASS；TP-13 独立 high r7 verification `7e74bee9-0ed0-4084-a863-4b33fdf9c001` PASS | PARTIAL | Office/PDF 与复杂恢复 oracle 仍需扩展 | P0 | 错误成功=0，证据缺口必失败 |
| Verifier repair | 失败证据应触发新策略并复用有效结果 | e966988 正式字节已包含 PowerShell ErrorRecord 不可信证据与 no-progress 修复；candidate gates、package/smoke/install 均通过 | PARTIAL | 尚缺一个全新安装版 ErrorRecord/no-progress 缺陷回归 | P0 | 安全失败后用不同只读策略补证，旧 Operation 不重派 |
| 无干扰运行 | 后台任务不抢焦点 | hidden launcher/runtime 流程和窗口巡检 | STRONG_PARTIAL | 长 turn 15 秒窗口门需持续回归 | P1 | 精确进程树 visibleOwnedWindowCount=0 |
| 安装与恢复 | 可恢复客户端和长期任务 | 904785e 已由 rollback/package/smoke/hidden install 正式闭环；双 manifest、A/B/C、SQLite、lock 与窗口门一致 | PARTIAL | 专用 Chrome 生命周期隔离仍需长期 soak | P1 | 多次升级/回滚后 Chrome 与 provenance 持续一致 |
| 维护状态 | 长任务和维护进展可观察 | maintenance API、run/event 去重、bootstrap 与 TP-11/TP-12 in-app DOM 中央卡一致 | PARTIAL | 左侧系统施工可见性与更多阶段证据待完善 | P2 | 刷新后中央卡与左侧活动状态一致 |

## 3. 公开协议覆盖清单

### Approval GAP 清单

- `commandExecution/requestApproval`：正式版已闭合持久请求、精确一次性决定、响应送达状态、`serverRequest/resolved`、SSE/刷新重建与 Operation 执行门。
- `fileChange/requestApproval`：正式版已闭合同一生命周期，并禁止 session 缓存、sandbox 扩权和路径逃逸。
- `permissions/requestApproval`：施工候选已按固定 Codex 0.146.1 真实隔离回合闭合；批准只返回原请求子集与 `scope=turn`，拒绝/取消/超时返回空 grant，绝不写入 session 缓存。固定版本要求 initialize `experimentalApi`、granular `request_permissions=true` 与显式 `request_permissions_tool` 特性，因此保持 `PARTIAL`，待 fresh gate、正式安装与真实用户旅程。
- `mcpServer/elicitation/request`：`GAP`，本切片未实现。
- `item/tool/requestUserInput`：`GAP`，本切片未实现。

以上状态不写作 `COMPLETE`；后续类型必须各自经过独立 schema、持久化、UI、恢复和安全边界验收，不得由 command/file 结果推断。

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

TP-11 正式安装证据：sourceCommit `e9669882fbb4fb4edbe2be384f6f0ec3d1f6b43c`，buildId `7c37dac160b6697efb89838309605d3acd6ce674b9611a719c4bd80fb362da56`，Mission `6b3dc7fb-b6de-47b7-9654-cdcf27cc990d`，conversation `d80d9ee1-6c7b-47de-98bf-e6826d59f43a`，sequence `a27ea72a-ee22-4a7b-810b-b19eb5df9341`，thread `01a05aba-3809-7471-8b8e-06bca63ff3fa`。外部提交数为 1，WORK Turn 为 2（`EXTERNAL_HUMAN`、`AUTOMATIC_CONTINUATION`）；Round 1 barrier `6f9940a9-3214-40ce-b772-e0874c76a85e` 在 Round 2 创建前提交，两轮 dispatch 各 1 且 `SETTLED`，Operation 仅 1 个且 `READ_ONLY/COMPLETED`，duplicate/unknown 均为 0。exact final `TP11_TWO_TURN_OK:E966-8427`；verification `8d100a84-3483-4497-9e92-ac0990812a20` 为 PASS；Mission `COMPLETED`，`FALSE_SUCCESS=0`。

TP-12/P1 正式安装证据：sourceCommit `904785ef7650280c000fa7d125faf446d34f2499`，buildId `9ffd46ea6b4398e93a1fee0ce868507633976fc7642a18db55718bf2a9ea06f0`，bundleId `73b84d71df59ab8f0cee4ae3d21267563fc88d9a61551505cdaf338c949a8e7b`。全新 r7 conversation `f5158b0a-b951-474d-b416-f0b7d66a60cd`、Mission `b9dd58e5-18a2-4d9e-9876-db81a29a68cb`、thread `01a05bc6-fb40-71d2-b720-1bf257b8e47e`、sequence `ded5c5b1-2ac9-4a79-ba3a-48e59b15d2ea`、lineage `CONTRACT_62D27BEAE566`。外部提交数为 1，WORK Turn 为 1；dispatch `570608d3-37c1-47c8-87f8-0256e85642a5` 仅一次且 `SETTLED`，Operation=0、duplicate=0、unknown=0。managed Markdown artifact `e40a214b-065f-4932-bb52-1cb789177c0b` 为 `READY`，3967 bytes，SHA-256 `c71e886e66629fa4e58f5dd34582af067234df6acc887c14bc5aa2a6fe157527`；两次独立下载、registry 和新会话刷新重建一致。assistant final 恰好一个 H1、六个有序 H2；verification `3f3b1e61-1c3d-496a-b541-313bb8e0c84d` PASS；Mission `COMPLETED`，provider=`browser_chatgpt`，remote OpenAI API=0，`FALSE_SUCCESS=0`。

TP-13/P2 正式安装证据：sourceCommit `90f7de393b048b77169fecf414d617f9c7e09f03`，buildId `7970556f2054913ec090ed9549a94d5edcf958416bb860d9eecfaa944a83450e`，bundleId `dec96b8d990efe0f19d01f664ebfaa11de386483d5af27703548b86e4d33e0ac`。r5 conversation `9a9fb2cd-2cf0-4113-b4f2-eaafe114a821`、Mission `2be12647-6729-4fa9-a3b6-9507e0b42cfc`、thread `01a05d15-46ec-7452-a3a6-fd95612915be`、sequence `2441403b-6f24-4578-8546-cd1ecc5a57f4`、lineage `CONTRACT_577FF7CF27F3`；唯一 dispatch `7d4595a6-69f8-4283-b323-4933ece7454a` 为 `exec_json/SETTLED`，WORK Turn=1、Operation=0、recovery=0、duplicate=0、unknown=0。managed artifact `88babf7c-3c62-472f-b2cb-8c2352bcffa4` 为 `READY/passed`，4834 bytes，SHA-256 `35f40c348667ebb701ae47571d55b8fe8c6a0671ed20ef58fcbaf72244ae7411`；source attachment `6fa14526-afbc-4c85-9da2-6f4a224159fc` 的 315 bytes / SHA-256 `d27789c81b937b51d6f0d20a199bf57a32a032b6205faeb97b96ef76f74b2874` 在 lineage 中持久化。两次认证下载、刷新与 SSE 重连一致，deterministic oracle PASS；独立 high r7 conversation `70991f07-447f-4a65-9b26-872e50593e77`、Mission `ced77e5c-00b2-45b5-ac86-df644576976c`、verification `7e74bee9-0ed0-4084-a863-4b33fdf9c001` 均 PASS，最终 `TP13_R7_INDEPENDENT_HIGH_VERIFIER_PASS`，`FALSE_SUCCESS=0`。

早期 Mission `c3467dd2-b497-4a36-9302-d72bc94ce200` 因无效路径证据 fail closed。纠正 fixture 后，Mission `d41ab41e-2485-4ebf-a600-63726a0c6925` 在同一 thread 完成 5/5 只读工具对，并通过 independent high verifier：`USER_INPUT_COUNT=1`、provider=browser_chatgpt、重复 Operation=0、写操作=0、Mission COMPLETED、`FALSE_SUCCESS=0`。因此架构合同先成为独立验证过的候选基线；TP-11 闭合 durable two-turn，TP-12 闭合最小文档纵向链路，TP-13 闭合通用 Artifact lineage 后，`50%` 仍只统计正式已部署且被正式回归证明的能力；App Server 与 Office/PDF/ZIP 等缺口不加分。

产品目的为 `LOCAL_LONG_RUNNING_COMPUTER_ROBOT`。深度研究、公开网页和 Browser ChatGPT 的报告只能补充外部设计证据；本机 App Server schema、Harness 事件、SQLite、受管字节、oracle 和 independent verifier 才能推动矩阵状态。当前 GitHub 交付目标为经 `gh repo view` 证明 `isPrivate=true` 的 `aiagent343/codex-chatgpt-web`；私有推送不替代正式安装证据。

## 5. 官方参考

- [Codex App Server](https://developers.openai.com/codex/app-server/)
- [Long-running work](https://learn.chatgpt.com/docs/long-running-work)
- [Projects and chats](https://learn.chatgpt.com/docs/projects)
- [Work with files](https://learn.chatgpt.com/docs/artifacts-viewer)
- [Agent approvals and security](https://learn.chatgpt.com/docs/agent-approvals-security)
- [Worktrees](https://learn.chatgpt.com/docs/environments/git-worktrees)
