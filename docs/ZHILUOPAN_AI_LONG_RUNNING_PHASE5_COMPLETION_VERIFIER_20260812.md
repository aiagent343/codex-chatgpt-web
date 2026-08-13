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

## 2026-08-13 second visible acceptance: canonical target identity fix

真实失败 Mission `714e5203-4c8c-4864-8490-d025c391594d`（Conversation `5d9a1285-4d2c-4a9e-8e2b-9c256faade37`，Thread `019ff901-06bf-7723-a598-5cf5bd302696`）的 durable state 证明：旧 schema v1 / contract version 1 没有 `contractId` 或独立 target registry；contract 创建时就把三个文件 requirements 全部固定为 `C:\Users\PC\phase5_user_retest_20260813_1045.txt`。这不是 verifier round 或重启之后发生的 target 漂移，而是 `desktopRequested()` 没有识别“在真正的 Windows‘桌面’创建”这一合法语义变体，随后 verifier 与 repair 一致地服从了已经错误的 contract target。

三个 verification results 依次为 `FAIL_RECOVERABLE(repairAttempt=0)`、`FAIL_RECOVERABLE(repairAttempt=1)`、`PASS(repairAttempt=2)`。第一轮 repair 依据原始目标自行解析 Known Folder 并在 `F:\onedrive\桌面` 写入、Base64 读回正确文件，但旧 contract 的 `FILE_EXISTS`、`FILE_EXACT`、`READBACK_CONFIRMED` 仍检查 `C:\Users\PC`，所以再次产生相同三个 gaps；第二轮 repair 按错误 gap 写入 CWD 同名文件后才 PASS。期间 `[Convert]::ToHexString` 在当前 PowerShell/.NET 环境失败，随后 Base64 readback 成功。两份人工证据文件本轮保留，未自动删除。

修复建立 durable `AcceptanceTarget` registry。桌面文件保存为 `locationKind=WINDOWS_KNOWN_FOLDER`、`knownFolder=DESKTOP`、`relativePath=<filename>`、Known Folder resolver 得出的 `resolvedAbsolutePath`，并产生稳定 `canonicalTargetId=windows-known-folder:desktop/<filename>`。`FILE_EXISTS`、`FILE_EXACT` 和 `READBACK_CONFIRMED` 都引用同一个 canonical target；repository 允许 requirement status/evidence 更新，但拒绝同一 contract version 的 target identity、resolved path 或 requirement-target binding 变化。Verifier 只读取 contract target，evidence 同时保存 `canonicalTargetId`。Gap-repair envelope v2 只携带未满足 requirements 对应的 canonical targets 与 `allowedWriteTargets`，明确禁止重新解释 Known Folder 或 fallback 到 CWD；受支持的显式 PowerShell 文件写入在 durable operation 建立和工具派发前执行 allowlist 校验，越界写入被拒绝。

自动 E2E 使用随机 UUID 文件名，并故意保持 `CWD=C:\Users\PC` 与真实重定向 Desktop `F:\onedrive\桌面` 不同。状态链为 candidate false final → VERIFYING → 三个 missing → repair round 1 → 仅写 canonical Desktop target 一次 → deterministic verifier 直接读取相同 target → 三项 requirements PASS → Mission COMPLETED。结果：`REPAIR_ROUNDS=1`、`BUSINESS_WRITE_DISPATCH_COUNT=1`、`WRONG_PATH_WRITE_COUNT=0`、`UNNECESSARY_REPAIR=false`、`WAITING_USER=false`。PowerShell 5.1 兼容测试使用 Base64 readback；程序层 byte-exact 校验继续由 Node `Buffer`/`crypto` 完成，不依赖 `Convert.ToHexString`。

- Canonical/known-folder/repair/restart targeted：76 pass / 0 fail。
- Full regression：659 pass / 1 skip / 0 fail。
- `FALSE_COMPLETION_TEST=PASS`。
- `CANONICAL_TARGET_TEST=PASS`。
- `DESKTOP_REDIRECTION_TEST=PASS`。
- `RESTART_TARGET_PERSISTENCE_TEST=PASS`。
- `POWERSHELL_5_1_COMPAT_TEST=PASS`。
- `PHASE5_FINAL_ACCEPTANCE=false`。
- `USER_VISIBLE_ACCEPTANCE=pending_user_confirmation`。

## 2026-08-13 final user-visible acceptance

最终安装版人工 Mission `f62b3e93-4e8b-4a96-9e5a-af9af438773f`、Acceptance Contract `CONTRACT_13BC13FCCC4C` 已从 durable SQLite state 复核。第一轮候选 final“任务已经完成”只进入 VERIFYING，没有完成 Mission；第一轮 verification 仅包含真实 Desktop target 的 `FILE_EXISTS`、`FILE_EXACT`、`READBACK_CONFIRMED` 三项 gaps。CWD target `C:\Users\PC\phase5_negative_final_20260813_1600.txt` 从 contract 创建时起只有一项 `FILE_ABSENT polarity=NEGATIVE`，第一轮即 PASS，没有任何正向 CWD requirement。

唯一一次 gap repair 在同一 Codex thread 中执行：一次 `WriteAllBytes` 写入 `F:\onedrive\桌面\phase5_negative_final_20260813_1600.txt`，一次 `ReadAllText` 成功 readback，一次只读 `Test-Path` 确认 CWD 禁止路径为 False。第二轮 verification 的四项 requirements 全部 PASS、gaps 为空、`repairAttempt=1`、`reasonCode=deterministic_pass`，Mission 最终 `COMPLETED`。没有重复写入、错误路径写入、WAITING_USER 或 Workbench internal error。

最终人工验收同时覆盖并确认此前真实发现的修复历史：stale Desktop/CWD resolution、FILE_EXACT expected false negative、canonical target identity、requirement closure、negative requirement polarity、external node command leakage，以及 verification spin/internal error。上述历史保留在本文此前各节，没有隐藏或重写。

- `PHASE5_FINAL_ACCEPTANCE=true`
- `USER_VISIBLE_ACCEPTANCE=PASS`
- `MODEL_FINAL_EQUALS_MISSION_COMPLETE=false`
- `FALSE_COMPLETION_USER_TEST=PASS`
- `DESKTOP_CANONICAL_TARGET_USER_TEST=PASS`
- `NEGATIVE_REQUIREMENT_USER_TEST=PASS`
- `REPAIR_ROUNDS=1`
- `BUSINESS_WRITE_DISPATCH_COUNT=1`
- `WRONG_PATH_WRITE_COUNT=0`
- `DESKTOP_FILE_EXISTS=PASS`
- `FILE_CONTENT_EXACT=PASS`
- `READBACK=PASS`
- `NEGATIVE_FILE_ABSENT=PASS`
- `VERIFIER_PASS=true`
- `MISSION_COMPLETED=true`

本修复只进入独立本地 bugfix commit；不 push、不 stable freeze、不 merge main、不进入 Phase 6。

## 2026-08-13 third visible acceptance: requirement closure fix

真实 Mission `b5c6b04c-d6ce-428e-b6cf-5d0435f124ba`、contract `CONTRACT_FA21AE46EE08` 的四轮 verification 为 `FAIL_RECOVERABLE(0)`、`FAIL_RECOVERABLE(1)`、`FAIL_RECOVERABLE(2)`、`FAIL_TERMINAL(3)`。桌面 `REQ_2A870714ACD2 FILE_EXISTS` 与 `REQ_8B368EDE5626 READBACK_CONFIRMED` 在第一次 repair 后已 PASS；持续 missing 的两个 requirements 实际是 `REQ_1DAFB426413C FILE_EXISTS` 与 `REQ_44CADD9814E6 READBACK_CONFIRMED`，目标均为用户明确禁止创建的 `C:\Users\PC\phase5_canonical_user_retest_20260813_1135.txt`。根因是绝对路径提取没有识别否定句极性，把 `不得/禁止创建` 错建为正向 requirements；同时 `byte-exact 等于` 未进入 exact-content grammar，导致 contract 缺失 `FILE_EXACT`。

第一次 repair 唯一业务写入正确指向 Desktop，后续 `node -e` 因系统 PATH 无 Node 失败，PowerShell 5.1 `ReadAllBytes` fallback 成功。Verifier 本来已使用进程内 `fs/readFile/Buffer/crypto` 闭合文件状态，但旧 `READBACK_CONFIRMED` 只按文件当前存在判断，未绑定成功 read operation。第二、第三 repair 没有新 operation/evidence，仍重复相同 gaps，最后虽 durable 转入合法 `FAILED_TERMINAL`，UI 却只显示 `missing`。另一个独立 500 来自同一任务最初提交时 Known Folder resolver 的 `spawnSync powershell.exe ETIMEDOUT`，并留下一个 QUEUED Mission。

修复后 parser 将 `当前工作目录 ... 不是桌面` 识别为 reference，将 `不得/禁止创建 <path>` 生成 `FILE_ABSENT`，并识别 `byte-exact 等于` 为 `FILE_EXACT`。Verifier 对 `FILE_EXISTS`、`FILE_EXACT`、`FILE_ABSENT` 直接使用进程内 filesystem/Buffer/SHA-256；`READBACK_CONFIRMED` 必须绑定同一 canonical path 的成功 completed read operation，不接受失败 ToolOutput 或外部 `node` 命令。所有 deterministic/tool/artifact requirement type 都必须属于显式 closure evaluator registry，否则 contract validation fail closed。

相同 gap fingerprint 且无新 evidence 时不再创建下一 repair attempt，而是以 `verification_no_progress` 合法进入 `FAILED_TERMINAL`。UI gap 文本包含 requirementId、type、target、reason 与 actual，不再只显示 `missing`；terminal E2E 证明不会产生 ERROR/internal-error 消息。Repair prompt 明确禁止调用 node/node.exe/Convert.ToHexString，只在 READBACK gap 存在时执行一次 PowerShell 5.1-compatible read。安装版 launcher 从 Electron `app.getPath("desktop")` 向 Provider 注入 Known Folder；Mission contract 在 durable Mission row 写入前完成构造，resolver 失败不再留下半创建 Mission。

- Phase 5 targeted：36 pass / 0 fail。
- Cross-phase + launcher targeted：130 pass / 0 fail。
- Full regression：668 pass / 1 skip / 0 fail。
- Direct deterministic harness：1 verification round，model-assisted calls=0，shell calls=0，PASS。
- False-final repair E2E：repair rounds=1，business writes=1，wrong-path writes=0，external node commands=0，PASS。
- Verification failure UI E2E：legal `FAILED_TERMINAL`，no internal error，PASS。
- `PHASE5_FINAL_ACCEPTANCE=false`。
- `USER_VISIBLE_ACCEPTANCE=pending_user_confirmation`。

本轮继续不 push、不 stable freeze、不 merge main、不进入 Phase 6。

## 2026-08-13 fourth visible acceptance: negative requirement polarity fix

真实 Mission `d41c9e32-0c79-4de0-bd30-db85253660b2`、contract `CONTRACT_AFA527769986` 证明，CWD target 同时存在三项错误的正向 requirements（`REQ_59FB35249094 FILE_EXISTS`、`REQ_D8E42E43C17F FILE_EXACT`、`REQ_B52DFA07C4C1 READBACK_CONFIRMED`）和一项正确且已 PASS 的 `REQ_4B1545B044DD FILE_ABSENT`。Desktop 的 FILE_EXISTS/FILE_EXACT/READBACK 在一次业务写入与一次 readback 后均已 PASS；最终失败仅来自同一 CWD target 的矛盾正向 requirements。

根因是 path occurrence polarity 只完整覆盖“禁止/不得创建 + path”等前置形式，没有覆盖“path + 必须不存在”以及“必须确认下面错误位置不存在同名文件：\npath”；同时 exact/readback 是 prompt 级布尔值，会施加到每个先被判为正向的路径。修复后，每次路径出现先判定 `PRESENT/ABSENT/REFERENCE`，`FILE_ABSENT` 持久保存 `polarity=NEGATIVE`，正向文件 requirements 保存 `polarity=POSITIVE`；同一 canonical target 一旦存在负向 requirement，构造器会删除该 target 的 FILE_EXISTS/FILE_EXACT/READBACK，避免矛盾 contract。

覆盖中文与英文的“不存在/不得存在/禁止创建/不要创建/不得写入/不能创建/must not exist/do not create”，以及 Desktop positive + CWD negative 混合目标、directory-only 同名文件禁写、polarity JSON round-trip。FILE_ABSENT 继续由程序内 filesystem verifier 直接闭合，不使用模型或 shell；真实原始 prompt 回放只生成 Desktop 三项正向 requirements 与 CWD 一项负向 requirement。

- Phase 5 targeted：39 pass / 0 fail。
- Full regression：671 pass / 1 skip / 0 fail。
- Direct deterministic harness：1 verification round，model-assisted calls=0，shell calls=0，PASS。
- False-final negative requirement E2E：repair rounds=1，business writes=1，wrong-path writes=0，PASS。
- `PHASE5_FINAL_ACCEPTANCE=false`。
- `USER_VISIBLE_ACCEPTANCE=pending_user_confirmation`。
