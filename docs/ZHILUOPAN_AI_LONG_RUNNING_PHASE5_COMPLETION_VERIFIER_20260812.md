# 智罗盘AI Long-Running Mission Runtime Phase 5 验收记录

日期：2026-08-12  
基线：`c002ca6af511316465813907df91f575bf878ae4`  
分支：`feature/web-workbench`

## Completion architecture audit

Phase 5 前，`item.completed(agent_message)` 会立即写入 Workbench `ASSISTANT`；Codex runner exit code 为 0 且见到 final 后，`completeMission(true)` 会把 Attempt/Step 标为完成，并执行 `RUNNING -> VERIFYING -> COMPLETED`。VERIFYING 没有独立 verifier，模型 final 与 Mission completion 实际绑定。

原始请求保存在 `missions.goal`，Step 目标保存在 `mission_steps.objective`。Phase 1–4 已有的 `mission_operations`、ToolOutput/output hash、observed effect、Artifact registry/SHA、checkpoints、transactional outbox 和 lease/fencing 可作为 verifier authority；但旧的 `acceptance_criteria_json` 只有宽泛文本，不能执行。风险路径是“模型声称完成 + runner exit 0”，即使文件、Artifact 或必要步骤缺失也可完成 Mission。

## Phase 5 architecture

`MODEL_FINAL != MISSION_COMPLETED`。执行模型 final 仅作为 `MODEL_FINAL_CANDIDATE` checkpoint 持久化，并进入 `VERIFYING`；候选答案不会提前写入 `ASSISTANT`。`MissionAcceptanceContract` 使用 schema v3 既有 `acceptance_criteria_json` 持久保存，稳定 requirement ID；`VerificationResult` 使用既有 `mission_verification_results`、`VERIFY_RESULT` checkpoint 和 outbox。

验证采用 deterministic-first：文件/目录、exact bytes、SHA-256、文件数量、Artifact registry/file/SHA/PPTX signature、git identity、durable Operation、ToolOutput exit code、Step dependency 和 unsafe UNKNOWN 优先由程序判断。无法确定的语义完整性才使用 nonce-framed verifier envelope，并复用现有 Browser ChatGPT Adapter 发起独立 inference；verifier 不允许执行工具，也不接受候选答案自我声明作为 evidence。

仓储层 `VERIFYING -> COMPLETED` 有硬门禁：只有最新 `VerificationResult=PASS`、contract version 匹配且 candidate-final hash 匹配时才能完成。`FAIL_RECOVERABLE` 创建 `verify-gap-repair` Attempt，只携带 gaps 与已完成 operation identities；总修复预算为 3。真正的 `USER_CONFIRMATION` 或未知非幂等副作用才进入 `WAITING_USER`；纯 deterministic gap 耗尽预算后明确 `FAIL_TERMINAL`，不会伪装成人工确认。

VERIFYING 重启保留 `fromStatus=VERIFYING` 和 durable candidate，启动扫描恢复验证而非重做业务工具；verifier BrowserTurn 的 capacity/stall/crash/disconnect 继续交给 Phase 2/4 有界 component recovery。repair Attempt 崩溃继续由 Phase 4 durable continuation 接管。

## Automated verification

- Phase 5 targeted：16 pass / 0 fail。
- Full regression：648 pass / 1 skip / 0 fail。
- Typecheck：PASS。
- Production build：PASS。
- Windows 2.0.3 package：PASS。
- Packaged smoke：`PACKAGED_LAUNCHER_SMOKE_OK win32/x64`。
- `FALSE_COMPLETION_TEST=PASS`：候选“任务已经完成”未显示；缺文件被发现，gap repair 创建并 exact read-back 后才发布一个 final。
- `PARTIAL_COMPLETION_TEST=PASS`：A/B 已存在、C 缺失时仅产生 C gap。
- `GAP_REPAIR_TEST=PASS`：bounded budget，完成 operation identities 保留。
- `VERIFY_RESTART_TEST=PASS`：恢复 VERIFYING，不重派业务工具。
- `REPAIR_RESTART_TEST=PASS`：沿用 Phase 4 durable Attempt/Operation recovery。
- `UNSAFE_OPERATION_GATE=PASS`：UNKNOWN non-idempotent -> WAITING_USER。
- duplicate verifier event idempotent；stale owner verifier write fenced。

## Installed GPT-5.6 Sol High E2E

安装包：`launcher/artifacts/codex-web-gpt-2.0.3-win-x64.exe`  
SHA-256：`E48C391498A09ECC5E9525BBD6A66DC3236F105BFDE268BB0B9B27A8574F0306`

假完成恢复：PASS。Conversation `db1429e4-18bb-4758-a3bd-1f56d3bfe5df`，thread `019ff689-0558-7e33-ba37-68fdafed7558`，requested effort high，2 次真实工具调用。状态链：`mission_verifying -> mission_gap_repair -> mission_verifying -> mission_verification_passed`，最终答案只发布一次。

正常 High 只读项目回归：PASS。Conversation `2472ea9b-89ef-43d0-9c59-84c09f7cbacf`，thread `019ff68f-b54f-7b30-a13b-58b40c923273`，14 次真实工具调用，约 23m46s。状态链：`mission_verifying -> mission_verification_passed`。

最终运行状态：Provider 17841 ready，Workbench 17842 ready，HTTP/browser/native relay active=0，activeTurns=0，SQLite integrity=ok，outbox pending=0，active Missions=0，orphan Attempts=0，Codex CLI 0.146.1。

## Acceptance state

## 2026-08-13 visible acceptance bugfix audit

人工 Mission `2926688b-6ca0-4d59-b635-4d4a95809874` durable 审计确认两个独立问题。原 contract 将相对文件名直接 `resolve(cwd, filename)`，而当时 CWD 为 `C:\Users\PC`，因此“桌面”语义丢失；同时 exact-content 正则从“文件最终内容必须完全等于”错误捕获了 `完全等于`，而不是下一行的 `PHASE5_VERIFIER_USER_ACCEPTANCE_OK`。四个 verification results 的 contract version 与 requirement IDs 始终稳定，但正确的 34-byte 文件/SHA evidence 被绑定到错误 expected，第三轮 repair budget 耗尽后通用分支又把 deterministic FAIL 错升为 `WAITING_USER`。

修复后，Windows Desktop 通过 `[Environment]::GetFolderPath('Desktop')` 运行时解析，支持 OneDrive Known Folder 重定向；contract 同时保存 `semanticLocation=DESKTOP`、`resolvedPath` 和稳定 `targetRef`。`FILE_EXISTS`、`FILE_EXACT`、`READBACK_CONFIRMED` 分别生成 requirement-scoped evidence，保存实际 byte/text SHA 与 ordinal exact 结果，并把 PASS/evidenceRefs durable 回写 contract；重启后重新读取真实文件，requirement IDs 不变。模型输出中的 `EXACT_MATCH` 等字符串不作为完成证据。

- Phase 5 targeted：20 pass / 0 fail。
- Phase 1–5/CWD/recovery/idempotency targeted：69 pass / 0 fail。
- Full regression：652 pass / 1 skip / 0 fail。
- Redirected Desktop test：PASS。
- Deterministic evidence binding + restart test：PASS。
- Random filename false-completion E2E：首次 missing，1 次 repair，第二轮唯一 PASS，Mission COMPLETED，USER_CONFIRMATION=false。
- `PHASE5_FINAL_ACCEPTANCE=false`：等待本人重新执行可见安装版验收。

`PHASE5_IMPLEMENTATION=COMPLETE`  
`AUTOMATED_TESTS=PASS`  
`REAL_PHASE5_E2E=PASS`  
`REAL_HIGH_REGRESSION_TEST=PASS`  
`USER_VISIBLE_ACCEPTANCE=pending_user_confirmation`

在本人可见人工验收前不 push、不创建 stable tag/branch/bundle、不 merge main、不进入 Phase 6。
