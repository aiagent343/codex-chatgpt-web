# 智罗盘AI Workbench 最终稳定验收 — 2026-08-12

## 冻结范围

- 产品展示名称：`智罗盘AI`
- 功能分支：`feature/web-workbench`
- 人工 UI 验收代码 HEAD：`50b733f2193fbb0f02bd4983f93116701ca9df93`
- Workbench 基线：`6ac72ae183e4ddc6047e89227e3c122937468847`
- Codex CLI：`0.146.1`
- 自定义 WebGPT：`2.0.3`
- Provider：`127.0.0.1:17841`
- Workbench：`http://127.0.0.1:17842`
- 未升级到 WebGPT 2.1.7，未恢复 watchdog，未修改 Codex Desktop 官方 OpenAI 路由。

本次冻结只包含 Workbench 最终 UI、工具输出投影、中文产品文案及其测试和打包验证。已经通过真实验收的 nonce-framed semantic relay、transient recovery、reasoning effort、Provider 和 Launcher 生命周期链路没有被重新实现或替换。

## 最终 UI 人工验收

用户于 2026-08-12 明确确认：`智罗盘AI Workbench 最终 UI 人工验收通过`。

验收界面包含：

- 中文导航：新建对话、最近、已归档、导入 CLI 历史。
- 紧凑设置栏：工作目录、真实 `chatgpt-web/*` 模型 slug、推理强度、应用。
- 对话列表标题最多两行，元数据展示更新时间、模型和可继续状态。
- 用户/助手标签分别显示“我”和“智罗盘AI”。
- 工具卡显示 PowerShell 命令、执行状态、退出代码和真实输出。
- 长输出默认显示安全预览，并提供“展开全部 / 收起 / 复制”；SQLite 中的完整数据不被裁剪。

## 工具输出链路证据

完整链路已核对：

```text
ProcessCodexRunner
→ Codex CLI JSONL item.started / item.completed
→ ConversationManager
→ SQLite TOOL_CALL / TOOL_OUTPUT
→ Workbench API / SSE
→ 前端 runId:itemId 精确投影
→ 可见工具卡
```

数据库继续分别保存 `TOOL_CALL` 与 `TOOL_OUTPUT` 事件。前端只做视觉合并，不改变持久化语义。现代事件使用真正的 `${runId}:${itemId}`；每个 call 只匹配一个 output，没有恢复到全局 `item_0` 配对。

安装版真实任务证据：

1. 成功工具调用：
   - conversation：`4173b4b4-1dd3-4dcd-a95f-fb00d44d1859`
   - Codex thread：`019ff191-2bc7-74d1-928e-f4aa3ba8626e`
   - item：`84e6cbae-7935-4516-bdfd-b2f682abb81a:item_1`
   - `Get-Date` → exit `0` → 非空 stdout → final。
2. 失败工具恢复：
   - conversation：`68f4cbdf-5896-4408-97ef-9281ab4513cb`
   - Codex thread：`019ff194-493c-7b70-ae9b-587119547e68`
   - `item_0`：不存在路径 → exit `1` → 446 字符 PowerShell error/stack trace。
   - `item_1`：纠正为 `Get-Date` → exit `0` → 非空 stdout。
   - 随后生成 final；两个工具均只派发一次。
3. F5 刷新后工具输出仍可见。
4. 关闭并重新打开 Workbench 页面后工具输出仍可见。

Codex CLI 0.146.1 的 `command_execution` 事件提供 `aggregated_output`。UI 根据完成状态和退出代码明确呈现成功输出或错误输出，不伪造 CLI 未提供的独立 stream 字段。

## Continuity 与隔离证据

- `WB_USER_TEST_88123`：通过已保存的 Codex thread resume，最后仅返回 `WB_USER_TEST_88123`。
- `USER_A_111`：thread `019ff13c-6378-7660-bd88-1b8561712eee`，最后仅返回 `USER_A_111`。
- `USER_B_222`：thread `019ff13d-9052-7722-8ace-50197432981c`，最后仅返回 `USER_B_222`。
- A/B 使用不同 thread，未发生上下文串话。

Workbench 继续使用真实机制：

```text
codex exec resume <SESSION_ID> <PROMPT> --json
```

没有通过重新拼接历史文本模拟 continuity。

## 数据与运行状态

- 数据库：`%APPDATA%\Codex Web GPT\workbench\workbench.sqlite`
- SQLite：WAL，`integrity_check=ok`
- 最终真实数据：14 conversations、160 messages、15 tool calls、15 tool outputs。
- 历史标记 `WB_USER_TEST_88123`、`USER_A_111`、`USER_B_222`、`JDCLOUD_CONTINUITY_82731` 均保留。
- Provider：`status=ok`、`accepting_turns=true`、HTTP/browser/native-relay active turns 均为 0。
- Workbench：`status=ok`、`activeTurns=0`、Codex CLI `0.146.1`。
- 没有 stale running conversation 或重复工具派发证据。

## 自动化、构建与安装包

- 完整回归：`548 pass`、`1 skip`（既有 Linux-only updater）、`0 fail`；549 tests / 59 files。
- TypeScript：root 与 Launcher 均通过。
- Relocated runtime smoke：`RELOCATABLE_RUNTIME_SMOKE_OK`。
- Windows packaged smoke：`PACKAGED_LAUNCHER_SMOKE_OK win32/x64`。
- 安装包：`launcher/artifacts/codex-web-gpt-2.0.3-win-x64.exe`
- SHA-256：`CD66C44CA527FA8095ED0AF045004D9637FD732F96E83E0A5EC50CC878056B25`
- 最终安装退出码：0。
- 安装版 `app/workbench/tool-view.js` 存在并通过 HTTP 200 提供。
- 安装后 Provider 17841 与 Workbench 17842 均 ready，页面无 JavaScript error。

## Git 冻结约束

- 本文档提交后，以 `feature/web-workbench` 的最终文档 HEAD 同时冻结到独立 backup branch、annotated tag 和完整 `git bundle --all`。
- 不移动或 merge `main`。
- 不覆盖任何已有 stable branch、tag 或 bundle。
- 禁止 force push。
