# 智罗盘 AI 目标架构

状态：`INDEPENDENTLY_VERIFIED_CANDIDATE`（正式安装回归尚未完成）
基线日期：2026-08-31
Codex CLI / App Server 协议基线：`0.146.1`

本文定义智罗盘 AI 的长期目标架构。它追求的是对 Codex 与 OpenAI 官方公开工作方式、信息架构、协议语义和可靠性约束的高保真兼容，而不是复制商标、专有素材或猜测未公开实现。公开资料或可观察证据没有覆盖的细节一律标记为 `UNKNOWN` 或 `GAP`。

产品目的固定为 `LOCAL_LONG_RUNNING_COMPUTER_ROBOT`：它不是只回答问题的聊天壳，而是用户可以长期委派本机工作的电脑机器人。用户给出目标、允许访问的 Project/Workspace、附件、约束和完成标准；系统在权限范围内持续计划、执行、生成文件、验证、checkpoint、恢复并交付。任何“自主”都受 Harness、sandbox/approval、Operation Ledger 和 verifier 约束，不等于无限制控制电脑。

## 1. 不可变产品边界

1. `CODEX_HARNESS_ONLY_SEMANTIC_AGENT`：Codex Harness 是唯一语义 Agent，独占任务解释、计划、工具选择、权限请求、任务状态和正确性判断。
2. `BROWSER_CHATGPT_MODEL_PROVIDER_ONLY`：Browser ChatGPT 只提供模型推理能力，不得独立改变 Mission、授权工具、认定完成或绕过 Harness。
3. `DURABLE_STATE_IS_AUTHORITATIVE`：网页状态来自 SQLite、受管存储和 Harness 事件投影，不以模型文本或浏览器临时对象为事实来源。
4. `FALSE_SUCCESS_ZERO`：确定性 oracle 与独立 verifier 未同时通过时，Mission 不得进入 `COMPLETED`。
5. `NO_DUPLICATE_OPERATION`：已完成或不可安全重放的 Operation 不得因重试、重连、恢复或进程重启再次执行。
6. `NO_FAKE_UI`：任何已展示按钮、进度、附件、产物、审批、下载或验证状态都必须连接真实后台能力。
7. `LOCAL_FIRST_FAIL_CLOSED`：控制面只监听 loopback；证据不足、格式不支持、状态不明或安全校验失败时明确失败或等待用户，不静默降级。

## 2. 公开基准与证据层级

采用以下优先级解决架构争议：

1. 当前安装版本生成的 Codex App Server TypeScript/JSON schema。
2. OpenAI 官方 Codex 文档与公开产品说明。
3. 正式安装版和官方客户端的可重复、可记录行为。
4. 本仓库测试、SQLite 事件、日志、下载字节和正式回归证据。
5. 推断只能形成待验证假设，不得进入“已对齐”结论。

本机 `codex-cli 0.146.1` 生成的协议基线包括 90 个客户端请求、1 个客户端通知、70 个服务端通知和 10 个服务端反向请求。两个聚合 schema 的 SHA-256 为：

- `codex_app_server_protocol.schemas.json`: `076851E5AF9B4A7B1940A73BE3E703BEEBF6D390BB5DC0049C8243B47B3DCDBE`
- `codex_app_server_protocol.v2.schemas.json`: canonical `0DBB75599E372F1D46ACB5FB31703909ACD5794DE39F6C027A70DEA3DC38D366`；raw `1087B32757030C1B117BAF179EB9E01AB6335A110EBF80248DD02FE170F6DEB1` 仅为一次有界观测

`0.146.1` 的 v2 生成器会以非确定顺序输出 JSON 对象键，因此 v2 协议权威是固定字节数、canonical SHA-256、解析结构和关键协议 surface；每次 raw SHA-256 仍写入证据 envelope，但不得把单次 raw 观测冒充语义权威。combined schema 继续同时固定 raw、canonical 和字节数。每次允许升级 Codex CLI 前后都必须重新生成、散列并比较 schema；不允许用旧文档猜测新协议。

2026-08-31 的第一次正式独立审查以 `FAILED_TERMINAL` 结束：验证器要求证明 JSON 契约中的三个文档路径存在，但 Codex 生成的只读 PowerShell 命令把自动变量 `$_` 写成了 `$`，且 PowerShell 非终止错误仍返回退出码 0。该失败没有修改文件，也没有形成错误成功。仓库随后加入候选通用修复：识别高置信 PowerShell ErrorRecord，把对应 Operation 保留在账本但标记为不可信验证证据，并禁止不可信的新调用重置 no-progress 门。

纠正 JSON fixture 形状说明后的正式 high Mission `d41ab41e-2485-4ebf-a600-63726a0c6925` 在同一 thread `01a05532-c2f6-78a0-8b84-75190f269056` 中完成 5 对只读工具调用。第一次路径循环仍因 `$_` 损坏而失败；同一 repair sequence 继承禁令，改用命名 `foreach ($path ...)`，得到三个逐路径 `True`，且未重复旧 Operation。最终 `provider=browser_chatgpt`、`USER_INPUT_COUNT=1`、重复 Operation=0、写操作=0、independent high verifier=PASS、Mission=COMPLETED、`FALSE_SUCCESS=0`。这使架构合同成为独立验证过的候选基线；候选代码仍需从聚焦 HEAD 完成 package/smoke、正式安装与安装后回归，才可计入正式能力完成度。

## 3. 系统上下文

```text
用户浏览器
  │ loopback HTTP/SSE，Cookie + Origin + CSRF
  ▼
Workbench Gateway :17842
  ├─ Web UI / API / Download / Maintenance
  ├─ Event Projector（只投影持久状态）
  └─ Mission Control
       ├─ Project / Conversation / Thread / Goal / Mission
       ├─ Step / Attempt / Turn / Item / Operation / Tool Result
       ├─ Owner / Lease / Checkpoint / Recovery / Approval
       ├─ Deterministic Oracle / Independent Verifier
       ├─ Attachment Ingest Service
       └─ Artifact Production Service
              │
              ▼
       Codex Harness Adapter
       ├─ 当前：codex exec --json / exec resume
       └─ 目标：Codex App Server JSON-RPC（渐进切换）
              │仅模型请求
              ▼
Provider Gateway :17841
  └─ BrowserTurn / nonce relay / readiness
              │专用 CDP profile
              ▼
Dedicated System Chrome / ChatGPT Web
```

Launcher/Supervisor 管理 Runtime、Workbench、Provider 和 Browser Helper 的生命周期，但专用 Chrome 必须与 Launcher 的 Windows job/process tree 隔离，避免安装或重启时误关健康会话。普通用户浏览器永不属于该拓扑。

## 4. 领域模型与所有权

权威层级为：

```text
Project / Workspace
└─ Conversation
   └─ Codex Thread
      ├─ Goal
      └─ Mission
         ├─ Step
         │  └─ Attempt
         │     └─ Turn
         │        └─ Item
         │           └─ Operation / Tool Call
         │              └─ Tool Result
         ├─ Checkpoint / Recovery
         ├─ Attachment（输入）
         ├─ Artifact（输出）
         ├─ Verification
         └─ Final
```

- Conversation 是用户可见容器；Codex Thread 是 Harness 的连续语义上下文。
- Mission 是有目标、验收契约和终态的长期任务，不等同于一条模型消息。
- Step 描述计划；Attempt 是某 Step 的有 owner/lease 执行实例。
- Turn/Item 对齐 Codex App Server 的流式语义；Operation 是可审计副作用单位。
- Tool Result 必须与 Operation 一对一或按协议明确分片，完成结果不可被后续模型文本覆盖。
- Checkpoint 只记录可恢复事实；不能把无 owner、过期 lease 或未知副作用伪装成活动状态。
- Attachment 和 Artifact 都有受管字节、哈希、MIME、来源关系和生命周期，但方向相反。

## 5. 状态机

### 5.1 Mission

```text
DRAFT -> QUEUED -> RUNNING -> VERIFYING -> COMPLETED
                    │   │          │
                    │   ├-> PAUSED ├-> REPAIRING -> RUNNING
                    │   ├-> WAITING_USER
                    │   └-> RECOVERING
                    └-----------------> FAILED_TERMINAL / CANCELLED
```

`COMPLETED` 的必要条件是 candidate final、确定性 oracle、独立 verifier、Operation Ledger 完整性和持久化证据全部通过。退出码 0、HTTP 200、文件存在或模型自报均不是充分条件。

### 5.2 Attempt 与 lease

Attempt 只有在 owner 存在、lease 未过期且心跳有效时才是 `ACTIVE`。过期 Attempt 只能进入恢复分类；恢复器必须先读取 checkpoint 和 Operation Ledger，再决定继续、等待用户或终止。

### 5.3 Operation

```text
PREPARED -> DISPATCHED -> SUCCEEDED
                    ├-> FAILED_RETRYABLE
                    ├-> FAILED_TERMINAL
                    └-> UNKNOWN
```

- 幂等键至少绑定 Mission、Attempt、Operation 类型、规范化输入和目标资源。
- `SUCCEEDED` 永不重派。
- `UNKNOWN` 且可能产生非幂等副作用时进入 `WAITING_USER`，不能自动猜测。
- 重试必须复用已完成 Tool Result，且在同一 repair sequence 中累计工具禁令，直到 `AUTONOMOUS_REPAIR_CONVERGED`。

## 6. Codex Harness 适配层

适配层屏蔽执行协议，使 Mission Control 不依赖 `exec` 或 App Server 的具体传输。

### 6.1 当前稳定路径

- 首 Turn 使用 `codex exec --json`。
- 后续 Turn 使用 `codex exec resume <thread-id> --json`。
- Codex thread UUID 是连续上下文的权威标识。
- 标准 JSONL 事件归一化为内部 Thread/Turn/Item/Operation 事件。

### 6.2 App Server 目标路径

按官方握手执行 `initialize` → `initialized`，然后支持：

- Thread：start/resume/read/list/fork/name/goal/compact/rollback。
- Turn：start/steer/interrupt/completed/plan/diff。
- Item：started/completed、agent message、reasoning、command、file change、MCP、review、compaction。
- Approval：command、file change、permissions、MCP elicitation、user input。
- Runtime：model/list、fs/watch、config、sandbox、account readiness。

`item/completed` 和 `turn/completed` 是对应对象的权威完成事件；delta 仅用于实时展示。App Server 接入先做影子读取和事件等价验证，再逐步接管写操作，不允许绕过现有 `exec resume` 回滚路径。

## 7. Provider 边界

Provider :17841 只负责将 Codex Harness 的模型调用可靠地传给专用 ChatGPT 网页会话，并把模型输出无损返回。它不得：

- 创建、完成或修复 Mission；
- 选择或授权工具；
- 解释 stderr 决定下一操作；
- 扫描附件作用域之外的文件；
- 将网页模型回复当成 verifier；
- 调用 OpenAI 远程 API 作为隐藏后备。

认证状态由专用 System Chrome/profile/CDP、readiness、`AUTH_READY`、composer 与模型选择器共同证明。controlToken 仅属于本地控制面，绝不是 OpenAI catalog Bearer。

## 8. 附件输入链路

```text
Browser upload
-> 流式大小限制、文件名/MIME/魔数校验
-> SHA-256 + 字节数
-> Mission/Thread 受管临时文件
-> 安全解析与来源定位
-> SQLite attachment + event + lineage
-> Harness 授权上下文/工作区材料
-> Operation + Tool Result 阅读证据
```

文本/源码优先，随后是 PDF、DOCX、XLSX、PPTX 和 ZIP。解析器必须保留页、表、幻灯片、单元格或文件路径来源。文件内容默认是数据，不能通过提示注入扩大工具授权。损坏、不支持、越界、宏、可执行内容、ZIP traversal/炸弹或部分上传必须 fail closed。

## 9. 生成产物链路

```text
User Turn + source attachments
-> Mission / Step / Attempt
-> Harness 受控生成 Operation
-> 隔离临时输出
-> 格式、结构、大小和安全验证
-> SHA-256 / MIME / bytes / normalized filename
-> 原子写入 Mission/Thread 受管 artifact storage
-> SQLite artifact metadata + event + lineage
-> deterministic oracle
-> independent verifier
-> Artifact card / preview / download
```

每个 Artifact 至少记录：`artifactId`、Project/Conversation/Thread/Mission/Turn/Attempt/Operation 关联、kind、filename、MIME、bytes、SHA-256、managed storage id、generator/parser/version、source attachment ids、verification status、download disposition、createdAt 和 lineage。

下载接口按 registry ID 查找，不接受任意本机路径；下载字节必须重新或缓存校验后与登记哈希一致。架构文档先支持 Markdown，再扩展 DOCX/PDF；表格、演示文稿和代码包分别扩展 XLSX/PPTX/ZIP。格式未实现时明确拒绝，不用纯文本冒充附件。

## 10. 确定性验证与独立 verifier

验收分两层，且执行模型不能自证：

1. Deterministic oracle：状态、计数、哈希、MIME、格式解析、关键字段、测试、diff、同 thread、操作去重、无远程 API 调用等机器事实。
2. Independent verifier：使用独立 high 推理上下文，对目标、candidate final、oracle 和持久化证据逐项 PASS/FAIL。

架构文档的 oracle 至少要求目标与范围、系统上下文、组件与责任、主要接口、数据模型、生命周期、Provider 边界、owner/lease、恢复/幂等、审批/安全、附件输入、产物输出、部署、可观测性、测试、风险和决策记录。

## 11. 持久化、恢复与事件投影

- SQLite WAL 是结构化状态事实源，受管存储是附件/产物字节事实源。
- 所有数据库变更使用显式事务；文件先在受管同卷临时路径完成并 fsync/校验，再原子 rename，最后提交 registry。
- Outbox 将持久事件与 SSE/维护通知解耦；发送成功后标记，重放不产生重复业务事件。
- 页面刷新、SSE 重连、Runtime/Launcher 恢复必须通过 bootstrap + 增量事件重建同一状态。
- Compaction 由 Codex Harness 执行并持久记录；不能由前端丢弃历史来冒充。
- 恢复顺序为：验证 owner/lease → 审计 Operation Ledger → 读取 checkpoint → 恢复同一 thread → 复用 Tool Result → 继续未完成 Step。

## 12. 安全、审批与无干扰运行

- Workbench/Provider 只监听 `127.0.0.1`；Cookie 为 HttpOnly/SameSite，所有写请求校验 Origin 与 CSRF。
- Harness 的 sandbox 和 approval policy 是权限边界；审批只能授权某个明确请求，不能扩大 Mission 作用域。
- 文件工具只能访问显式工作区、附件受管目录和产物临时目录。
- 可执行文件、宏、恶意公式、符号链接/硬链接、绝对路径和目录穿越默认拒绝。
- Launcher、Runtime、Codex、PowerShell、conhost、测试、构建和安装器均必须 `windowsHide`/Hidden；精确进程树 `visibleOwnedWindowCount` 必须为 0。
- 不激活、导航、刷新或关闭普通用户浏览器；不自动绕过 CAPTCHA/MFA/安全挑战。

## 13. Codex 式网页工作台

- 左侧：Projects、Conversations、Mission 状态、附件/产物数量、最近活动。
- 中央：Turn 流、commentary/final、计划、reasoning、Tool Call/Result、终端、diff、review、附件与产物卡片。
- 右侧：Mission/Step/Attempt、模型/推理强度、owner/lease、checkpoint/recovery、Operation Ledger、审批、oracle/verifier、风险与 lineage。
- Composer：消息、上传/拖放、待提交附件、模型/推理、停止、恢复、重试、等待用户状态。
- 产物卡：生成中、验证中、可下载、失败、已移除；预览和下载连接真实 registry。

网页只能投影已持久化状态。任何尚未实现的交互保持隐藏或禁用并说明原因。

## 14. 部署与可观测性

正式安装遵循：工作树审计 → targeted/full tests → 根与 Launcher typecheck → build → package → packaged smoke → 回滚包 → maintenance lock → hidden install → A/B/C/SQLite/outbox/auth/buildId/sourceCommit/窗口门复验 → 对应正式回归。

可观测证据包括：结构化 lifecycle 日志、Mission/Attempt/Operation/Verification 事件、Provider readiness、CDP 身份、SQLite integrity、outbox、恢复分类、构建/安装清单、维护事件和 eval ladder。日志只记录有界、脱敏证据。

## 15. 架构决策

- ADR-001：保留单一 Codex Harness，不建立第二语义 Agent。
- ADR-002：App Server 是目标客户端协议；`exec resume` 在等价验证完成前保留为正式回滚路径。
- ADR-003：输入 Attachment 与输出 Artifact 使用同级别的受管存储、哈希、lineage 和恢复规则。
- ADR-004：正式 UI 以持久事件投影为准，不以模型输出推断状态。
- ADR-005：验证 fail closed；任何证据缺口都不能产生成功终态。
- ADR-006：只对公开行为做高保真兼容，未公开内部实现保持 `UNKNOWN`。

## 16. 相关文档

- [施工方案](./ZHILUOPAN_CONSTRUCTION_PLAN.md)
- [Codex/OpenAI 对齐矩阵](./CODEX_OPENAI_ALIGNMENT_MATRIX.md)
- [机器可检查架构契约](./ZHILUOPAN_ARCHITECTURE_CONTRACT.json)
- [现有 Workbench 架构](./WORKBENCH_ARCHITECTURE.md)
- [Harness 边界审计](./CODEX_HARNESS_PARITY_AUDIT.md)
