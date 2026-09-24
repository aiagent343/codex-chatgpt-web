# 智罗盘 AI 施工方案

状态：`ACTIVE — P0/P1/P2 FORMALLY_INSTALLED; P3 NEXT`
基线日期：2026-09-01
目标架构：[ZHILUOPAN_TARGET_ARCHITECTURE.md](./ZHILUOPAN_TARGET_ARCHITECTURE.md)

## 1. 施工原则

1. 每轮先检查并恢复正式版 A/B/C、AUTH_READY、SQLite、outbox 和无干扰门，再推进一个可验证步骤。
2. 一次只解决一个有证据的问题；先记录复现、预期行为和验收契约，再做最小通用修复。
3. 有用户 Mission、有效 lease、不可重放 Operation、构建或安装时只读监测，不创建并发工程任务。
4. `exec resume` 是当前已验证正式路径；App Server 通过适配层和影子验证渐进接入，不进行高风险整体替换。
5. 未经 targeted/full tests、typecheck、build/package/smoke、回滚和正式回归的能力不计完成。
6. 每个交付必须同时有确定性 oracle 和独立 high verifier；`FALSE_SUCCESS=0`。
7. 每个阶段都要更新对齐矩阵、能力百分比、风险和乐观/最可能/保守工期。

## 2. 当前基线

截至 2026-09-01：

- P2 正式运行时提交为 `90f7de393b048b77169fecf414d617f9c7e09f03`；正式 buildId 为 `7970556f2054913ec090ed9549a94d5edcf958416bb860d9eecfaa944a83450e`，bundleId 为 `dec96b8d990efe0f19d01f664ebfaa11de386483d5af27703548b86e4d33e0ac`，双 manifest 一致。
- TP-11 正式 Mission `6b3dc7fb-b6de-47b7-9654-cdcf27cc990d` 在同一 Codex thread `01a05aba-3809-7471-8b8e-06bca63ff3fa` 完成两个 durable WORK Turn：Round 1 `exec_json` 的 Stable Completion Barrier 先提交，Round 2 才以 `exec_resume` 自动续轮；两轮各一次 dispatch、单个只读 Operation、unknown/duplicate 均为 0。
- TP-11 exact final 为 `TP11_TWO_TURN_OK:E966-8427`，deterministic oracle 与 independent high verifier 均 PASS，Mission `COMPLETED`，`FALSE_SUCCESS=0`；正式 maintenance、bootstrap 与 in-app DOM 已回读同一终态。
- Provider/Workbench 正式端口为 17841/17842；专用 Browser ChatGPT 路由已具有真实 L2 多工具评测证据。
- 当前 Harness 使用 Codex CLI `0.146.1` 的 `exec --json` / `exec resume`。
- App Server `0.146.1` schema 已生成并散列，但尚未接入运行时。
- 输入附件已有文本类纵向能力和 L2 证据；Office/PDF/ZIP 摄取仍不完整。
- TP-12 正式 Mission `b9dd58e5-18a2-4d9e-9876-db81a29a68cb` 在全新隔离 thread `01a05bc6-fb40-71d2-b720-1bf257b8e47e` 完成一个且仅一个 WORK Turn；dispatch `570608d3-37c1-47c8-87f8-0256e85642a5` 已 `SETTLED` 且仅派发一次，Operation=0、unknown=0、duplicate=0。
- TP-12 managed Markdown artifact `e40a214b-065f-4932-bb52-1cb789177c0b` 为 `READY`，3967 bytes，SHA-256 `c71e886e66629fa4e58f5dd34582af067234df6acc887c14bc5aa2a6fe157527`；两次独立下载、SQLite registry 和新会话刷新重建的字节/哈希一致。
- TP-12 架构章节 deterministic oracle 与 independent high verification `3f3b1e61-1c3d-496a-b541-313bb8e0c84d` 均 PASS；Mission `COMPLETED`、provider=`browser_chatgpt`、远程 OpenAI API=0、`FALSE_SUCCESS=0`。因此 P1 已正式安装，P2 是下一施工阶段。
- TP-13 r5 Mission `2be12647-6729-4fa9-a3b6-9507e0b42cfc` 在全新隔离 thread `01a05d15-46ec-7452-a3a6-fd95612915be` 完成；唯一 WORK dispatch `7d4595a6-69f8-4283-b323-4933ece7454a` 为 `exec_json/SETTLED`，Operation=0、recovery=0、duplicate=0、unknown=0。
- TP-13 managed artifact `88babf7c-3c62-472f-b2cb-8c2352bcffa4` 为 `READY/passed`，4834 bytes，SHA-256 `35f40c348667ebb701ae47571d55b8fe8c6a0671ed20ef58fcbaf72244ae7411`；source attachment `6fa14526-afbc-4c85-9da2-6f4a224159fc` 的 315 bytes / SHA-256 `d27789c81b937b51d6f0d20a199bf57a32a032b6205faeb97b96ef76f74b2874` 持久存在于 lineage。
- 两次认证下载、刷新和 SSE 重连均重建同一 registry/bytes/hash/lineage 投影；deterministic oracle 全项 PASS，独立 high verifier r7 Mission `ced77e5c-00b2-45b5-ac86-df644576976c` 与 verification `7e74bee9-0ed0-4084-a863-4b33fdf9c001` PASS，最终为 `TP13_R7_INDEPENDENT_HIGH_VERIFIER_PASS`。因此 P2 已正式安装，P3 是下一施工阶段。
- 架构基线独立 high 审查 Mission `c3467dd2-b497-4a36-9302-d72bc94ce200` 在同一 thread 完成 6 对只读工具调用后以 `FAILED_TERMINAL` 结束。路径补证命令将 `$_` 变为 `$`，PowerShell 输出错误但退出码为 0；verifier 连续拒绝旧证据并耗尽有界 repair budget。`FALSE_SUCCESS=0`，但 P0 不能宣告完成。
- 修正 fixture 对 `documents` 对象形状的说明后，正式 high Mission `d41ab41e-2485-4ebf-a600-63726a0c6925` 在 thread `01a05532-c2f6-78a0-8b84-75190f269056` 完成 5/5 工具对；失败的 `$_` 命令没有重复派发，同一 repair sequence 改用命名变量补齐三个路径 `True`。最终 independent verifier PASS、Mission COMPLETED、重复 Operation=0、写操作=0、`FALSE_SUCCESS=0`。

## 3. 阶段与验收门

### P0 — 架构与协议基线固化

状态：`FORMALLY_INSTALLED`

交付：

- 目标架构、施工方案、Codex/OpenAI 对齐矩阵。
- 机器可检查的不可变架构契约。
- Codex CLI/App Server 版本、schema 哈希和协议面清单。
- 当前正式版与仓库版的明确区分。

退出门：文档链接和 JSON 契约通过测试；`git diff --check`、targeted test、full test 和 typecheck 通过；独立 high 审查必须以有效路径证据 PASS；形成单一聚焦本地 commit。

候选修复及后续 durable two-turn 生产接入已形成单一正式提交 `e9669882fbb4fb4edbe2be384f6f0ec3d1f6b43c`。最终门为 full 1090/1090（13831 assertions）、根与 Launcher typecheck、runtime build、diff-check、secret scan、package、packaged smoke、rollback validation、隐藏安装、安装后 A/B/C/SQLite/窗口/DOM、deterministic oracle 和 independent high verifier 全 PASS。TP-11 durable sequence `a27ea72a-ee22-4a7b-810b-b19eb5df9341`、barrier `6f9940a9-3214-40ce-b772-e0874c76a85e` 与 verification `8d100a84-3483-4497-9e92-ac0990812a20` 已在正式 SQLite 持久化；P0 正式退出门闭合。

### P1 — Markdown 架构文档最小纵向链路

状态：`FORMALLY_INSTALLED`

范围：

1. 修复产物意图识别：示例、历史证据或“不要 PPTX”不能触发 PPTX；显式目标格式优先且只能选择一个规范类型。
2. 用户请求架构文档时，由 Harness 生成 Markdown 语义内容。
3. Artifact Service 做结构验证、规范化文件名、原子写入、SHA-256/MIME/bytes 登记。
4. Artifact 关联 Conversation/Thread/Mission/Turn/Attempt/Operation 和 Verification。
5. 工作台从 SQLite 展示卡片并按 registry ID 下载；刷新/bootstrap 后状态一致。
6. 用全新隔离 fixture 验证，不复用被污染的 PPTX prompt。

退出门：正式 17842 请求一次用户输入；`provider=browser_chatgpt`；远程 OpenAI API 调用 0；同一 thread；生成/登记/验证 Operation 不重复；下载字节哈希一致；架构章节 oracle 全过；独立 high verifier PASS；Mission COMPLETED；`FALSE_SUCCESS=0`。

正式证据：提交 `904785ef7650280c000fa7d125faf446d34f2499` 已通过 targeted 32/32（121 assertions）、full serial 1093/1093（13852 assertions）、两套 typecheck、runtime build、diff-check、secret scan、package、packaged smoke、rollback validation、隐藏安装与安装后 A/B/C/SQLite/DOM/窗口门。全新 TP-12 r7 Mission 只产生一个 Markdown requirement 和一个 `READY` artifact；两次下载与刷新重建均匹配 registry SHA-256，deterministic oracle 与 independent high verifier PASS，`FALSE_SUCCESS=0`。P1 退出门闭合。

### P2 — 通用 Artifact Ledger 与 lineage

状态：`FORMALLY_INSTALLED`

范围：

- 将 PPTX/Markdown 的专用字段提升为通用 Artifact 模型。
- 补齐 managed storage id、generator/parser version、source attachment ids、verification status、download disposition 和 lineage。
- 文件与数据库事务编排、孤儿扫描、并发覆盖和部分写入恢复。
- 下载重新校验、Content-Disposition 清洗、移除与保留策略。
- 生成中/验证中/ready/failed/removed 状态事件与 UI 投影。

退出门：重启、刷新、SSE 重连后 registry 与字节一致；孤儿数 0；越界读取 0；重复 Operation 0。

正式证据：提交 `90f7de393b048b77169fecf414d617f9c7e09f03` 已通过 targeted 114/114（547 expectations）、browser lifecycle 22/22、full serial 1103/1103（13903 expectations）、两套 typecheck、runtime build、diff-check、secret scan、package、packaged smoke、rollback validation、隐藏安装和安装后 A/B/C/SQLite/DOM/窗口门。TP-13 r5 的单一 source attachment、managed storage id、generator/parser version、verification status、download disposition 与 lineage 均在 SQLite 持久化；两次下载、刷新与 SSE 重连一致，deterministic oracle 与独立 high verifier r7 均 PASS，Mission `COMPLETED`，`FALSE_SUCCESS=0`。P2 退出门闭合。

### P3 — App Server 只读影子适配器

状态：`IN_PROGRESS`

范围：

- 实现 initialize/initialized 生命周期和 version-pinned schema 解码。
- 影子读取 thread/list/read、turn/item/status、model/list 和 fs/watch。
- 将 App Server 事件归一为当前内部事件，但不驱动副作用。
- 对同一隔离任务比较 `exec --json` 与 App Server 的 thread/turn/item/tool/diff/plan 完整性。
- Windows 施工和验证以当前受信任的 Codex Desktop 原生任务为执行面：只读审计其已落盘 rollout，并要求同一稳定 turn 的 tool/diff/plan 证据齐全；审计器不得启动额外 Codex 进程、不得触发 sandbox setup/UAC，也不得完成正式 Mission。
- `exec --json` 继续作为固定 `0.146.1` 协议兼容基线和历史证据，但外部 elevated helper 不是 P3 的安装前置条件；失败的 R4e 仅保留为不可重放证据。

有界施工证据：`TP14-DESKTOP-NATIVE-PARITY r1` 已把稳定 Desktop turn `01a05f82-1acd-7a90-a14b-802c6c481d8b` 的 324 个事件、56/56 工具调用/结果、5 个计划更新和 4 个 diff 应用绑定到 source `7c9788c813093fec5b006746d2bfcdc747356dea`。随后 Desktop schema/shadow binding 将该 turn identity 与固定 `0.146.1` 两套 schema 的确定性语义指纹及只读 shadow 序列封装为不可变证据；combined schema 固定 raw/canonical/bytes，v2 schema 固定 canonical/bytes/结构与关键协议 surface，同时保存每次 observed raw、生成命令和 Codex exact digest。六维 coverage 完整，duplicate/reordered 均为 0，schema/身份/coverage 错配均 fail closed，且不会创建 Mission、dispatch 或 operation。以上仍是待正式安装的 P3 候选证据，不改变正式完成度。

`TP14-CANDIDATE-VERIFIER-GATE r2` 由不依赖 shadow/binding 实现路径的只读 oracle 重新计算 binding report 原始字节、envelope canonical hash、Desktop 稳定 identity、双 schema raw/canonical 指纹与六维 coverage。r1 因把两条已中断历史 Mission 的终态 `UNKNOWN` 错算为当前未知副作用而 fail closed，未写出报告且不再复用；r2 改为按权威 active attempt 口径核验“当前 UNKNOWN”，并继续以全表前后计数证明本包 `Mission/dispatch/operation` 增量均为 0。r2 report SHA-256 为 `50512F76DB2425A63C8C964612F40B57163B304FE2FF70B259D7F718EB597CD4`，verifier evidence SHA-256 为 `FF03AE54EDABDFFF6DCB9E7840B1892DF5740F7995877324B6649C81B214F2B4`；相关 TP-14、`exec_resume` 回滚、Stable Completion Barrier、Dispatch Reconciler 与 1000/1000 两轮确定性回归共 72/72 PASS（3468 expectations），证明只读 shadow 没有改变正式 resume/去重路径。该证据仍不代表 P3 已正式安装。

退出门：影子层不改变正式任务；事件丢失/重排/重复均为 0；schema 不匹配 fail closed；`exec resume` 回滚路径保持绿色。

### P4 — App Server 受控执行、审批与恢复

状态：`PLANNED`

范围：

- thread start/resume/fork/goal/compact/rollback。
- turn start/steer/interrupt 和 completed 权威终态。
- command/file/permission/MCP/user-input 反向请求映射到持久 Approval。
- 断线重连、历史分页、同 thread 恢复、Operation Ledger 去重。
- sandbox/approval policy 的工作台配置与可审计展示。

退出门：代表性任务在断开/reconnect/checkpoint 后同 thread 完成；审批不越界；已完成 Operation 不重放；unknown 非幂等副作用进入 WAITING_USER。

### P5 — DOCX 与 PDF 输入/输出和预览

状态：`PLANNED`

范围：

- 安全解析 DOCX/PDF，保留段落、页码、标题和表格来源。
- 由同一 Markdown/结构化文档模型生成 DOCX 与 PDF。
- DOCX/PDF 独立打开、解析和逐页渲染验证。
- 架构图保存可审计图源和渲染结果。
- 页面预览、下载和修订回路。

退出门：格式可独立解析/渲染；内容 oracle 与页级视觉 QA 通过；宏、损坏包、扩展名/MIME 不符和越界全部 fail closed。

### P6 — XLSX、PPTX 与 ZIP/代码包

状态：`PLANNED`

范围：

- XLSX：安全公式策略、工作表/单元格来源、结构和计算结果验证。
- PPTX：统一现有生成器到通用 Artifact Ledger，增加幻灯片级预览与 lineage。
- ZIP：只接受/生成隔离源码包；防 traversal、绝对路径、链接、深目录和压缩炸弹。
- 多文件代码生成、测试、diff、回归和可下载包。

退出门：每种格式均有上传、生成、下载、刷新重建、安全失败和独立 verifier fixture。

### P7 — Codex 式工作台信息架构

状态：`PLANNED`

范围：

- 左侧 Projects/Conversations/Missions/附件与产物状态。
- 中央 commentary/final、计划、reasoning、工具结果、终端、diff/review、附件/产物卡。
- 右侧 Step/Attempt/lease/checkpoint/recovery/ledger/approval/oracle/verifier/lineage。
- Composer 上传、生成格式选择、停止/恢复/重试、后台与等待用户状态。
- 断线/刷新后完全从 SQLite 重建。

退出门：不存在虚假按钮；后台 API/DOM 验证每个状态均可重建；可访问性、窄屏和长内容行为通过。

### P8 — L3 到 L8 恢复、复杂度与长期 soak

状态：`PLANNED`

范围：

- L3 安全失败后同 thread 自主纠错。
- L4 多 Turn、Goal、Checkpoint、暂停/恢复。
- L5 长上下文、compaction、断开/重连和 transient fixture。
- L6 跨附件/文件约束推理和多个 oracle。
- L7 临时 git/ZIP 多文件修改、测试、diff 与回归。
- L8 长时架构文档、实现、构建包、报告和恢复验证。

每级至少三个不同 fixture 连续 PASS，且至少一个上传 fixture 和一个生成产物 fixture；任何产品缺陷、重复 Operation 或 `FALSE_SUCCESS` 立即停级。

## 4. 每轮标准作业

```text
1. 正式版健康/认证/SQLite/活动门
2. 读取上一 checkpoint、维修记录和矩阵
3. 选择一个最高优先级证据缺口
4. 写复现、预期行为、验收契约
5. 最小通用实现
6. git diff --check
7. targeted tests
8. full tests
9. root + launcher typecheck
10. build -> package -> packaged smoke（运行时受影响时）
11. 回滚包 + active=0 + hidden install
12. A/B/C/SQLite/outbox/window/buildId/sourceCommit 复验
13. 全新隔离正式 Mission + oracle + independent verifier
14. 更新矩阵、施工状态、维护事件与下一步
```

长命令必须记录命令、PID、日志、HEAD 和 checkpoint；下一轮接续，不能重复启动相同构建。

## 5. 完成定义

“完整”仅指对官方公开且选定范围内的行为完成高保真兼容。必须同时满足：

- App Server 目标协议的选定 thread/turn/item/approval/fs/model 面完成版本化对齐。
- Browser ChatGPT 始终只是 Provider；Harness 唯一语义 Agent。
- 长期 Mission 在 checkpoint、compaction、断开和进程恢复后同 thread 继续。
- 上传与生成附件覆盖 MD/TXT/JSON/CSV、DOCX/PDF、XLSX/PPTX、ZIP/代码包。
- 工作台可实时且重连后准确重建计划、工具、diff、审批、附件、产物和验证。
- Operation 重复数 0；错误成功 0；无未登记文件；下载哈希一致。
- L1-L8 持久化 eval 与长期 soak 达标。
- 所有正式能力均有安装版回归证据和安全回滚。

## 6. 工期估算

以下是从当前基线起、单机持续维护且没有长期认证挑战的工程估算，不是承诺：

| 里程碑 | 乐观 | 最可能 | 保守 | 主要前提 |
|---|---:|---:|---:|---|
| P1 Markdown 架构文档正式纵向闭环 | 2 天 | 3–5 天 | 1–2 周 | 修复意图污染，正式 verifier 可稳定运行 |
| P1–P4 可用的 Codex 式核心 | 3 周 | 4–7 周 | 8–10 周 | App Server schema 稳定，审批/恢复无重大缺陷 |
| P1–P7 公开行为高保真产品 | 8 周 | 10–16 周 | 20–24 周 | Office/PDF 渲染安全、UI 和安装链路顺利 |
| P8 L8 与长期 soak | 再 2 周 | 再 4–8 周 | 再 12 周 | 无认证挑战、无新的 FALSE_SUCCESS 类缺陷 |

风险最高的变量是 ChatGPT 网页认证/DOM 变化、Codex schema 变化、Office/PDF 渲染安全、Windows 隐藏生命周期和复杂恢复中的未知副作用。任何风险都不能通过减少 verifier、回滚或正式安装门来换取工期。

## 7. 下一三个有界步骤

1. TP-12 先固定“显式输出格式优先”的失败复现：示例、历史证据、否定语义和无关 `PPTX` 字样不得覆盖用户明确的 Markdown/架构文档目标；ArtifactService 与 Mission acceptance 必须复用同一 canonical resolver，一个请求只能选择一个规范产物类型。
2. 做最小通用实现并依次通过 diff-check、targeted/full tests、两套 typecheck、runtime build、独立 high verifier；运行时受影响时生成唯一聚焦 commit、package、packaged smoke 与验证过的回滚包。
3. 在 active=0 与所有安装前门通过后无人值守隐藏安装；用一个全新隔离 Markdown Mission 闭合生成、managed storage 登记、下载哈希、刷新重建、deterministic oracle、independent high verifier、Mission `COMPLETED` 与 `FALSE_SUCCESS=0`。未经另行授权仍不 push/tag/merge。
