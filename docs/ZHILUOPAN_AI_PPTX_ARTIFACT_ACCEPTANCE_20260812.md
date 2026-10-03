# 智罗盘AI PPTX Artifact Service 验收记录 — 2026-08-12

## 原始故障与根因

真实 Workbench 对话 `1760e777-db2f-4c91-8eb8-a397d32ef26b`、Codex thread `019ff1a9-efe7-7f52-a59f-c7629a421cea` 在用户请求“把方案做成ppt，然后发给我”后连续进行了 5 次 shell 尝试。

根因不是 Provider、nonce relay、Codex runner 或 PowerShell 丢失前导空格。Codex rollout 中 Provider 交付给 Codex 的原始 `function_call.arguments.command` 在第 2、3、4 次尝试里已经包含未缩进的 Python 循环体：

```text
for title, body in slides:
slide = prs.slides.add_slide(...)
```

紧跟 `for` 的下一行前导字符数均为 `0`，前导字符 code point 数组均为空。Workbench `TOOL_CALL` 数据库事件包含同一个未缩进子串；第 4 次写入磁盘的 `create_upgrade_ppt.py` 同样是 0 个前导字符。因此缩进错误在模型生成语义命令时已经存在，后续层逐字符保留了错误输入。

| attempt | call id | arguments chars / UTF-8 bytes | arguments SHA-256 | 结果 |
| --- | --- | ---: | --- | --- |
| 1 | `call_web_fd2ee4270b3643f3bf6fd9d3938ef098` | 942 / 1440 | `e493e8403dfdc4fa1794f1eb86724b43a0f520b3a46fe866daf7cb854298c6c8` | 命令把换行写成字面 `\\n`，Python `SyntaxError` |
| 2 | `call_web_fac720bab7db416d8e7522c2ad20e25e` | 1073 / 1519 | `7c18007f7fa1d327f75a410906e9278e69a195e35c41329ab5686f6a33415109` | 循环体前导字符 0，`IndentationError` |
| 3 | `call_web_fa424fe061fe4caa82dd82feff7856f8` | 1075 / 1521 | `6040118816d2580e9c8d3379b9de55a395d0460a09045f7ec0b11800bba91476` | 循环体前导字符 0，`IndentationError` |
| 4 | `call_web_3268b03647e44ac88bc2c18f2c230858` | 1111 / 1513 | `f34a5163d5493bcaac67bb6ae908c0193f9cf0134ef2b1be4bceb168a20c50c5` | 写盘后仍为前导字符 0，`IndentationError` |
| 5 | `call_web_6e53523f780a4e708de2fa7c2bcfd69d` | 899 / 1271 | `f997bc954b37ad833989ad9d46dad5f7557f309c621da615cd52228c35db0d8b` | 避开缩进后因全局环境无 `pptx` 模块失败 |

能力探测结果：Python `3.10.11`、pip `23.0.1` 可执行；`python -c "import pptx"` 返回 `ModuleNotFoundError`；PowerPoint COM 可创建，版本 `16.0`。未执行 pip install，未污染全局 Python。

## 产品修复

- 模型只负责演示文稿标题、页面标题、要点和备注的语义 Markdown。
- 固定 PowerPoint COM helper 是 Windows/Office 可用时的首选后端；helper 不包含模型生成代码。
- 产品依赖中固定 `pptxgenjs@4.0.1`，作为无 COM 环境的隔离回退。
- 两个后端都生成可编辑的原生文本与形状。
- 生成后验证文件边界、大小、SHA-256、OOXML ZIP、`ppt/presentation.xml`、至少一页幻灯片；COM 路径还执行 PowerPoint 只读重开。
- SQLite `artifacts` 表记录 artifact id、conversation、turn、类型、文件名、绝对路径、MIME、大小、SHA-256、状态、后端、页数和错误。
- Workbench 对话时间线显示 `ARTIFACT` 卡片，提供“打开”“下载 / 保存”“打开所在文件夹”。刷新和重启从 SQLite 恢复。
- HTTP 只接受 conversation id + artifact id；不支持 `?path=`；校验 canonical owner directory 与 conversation ownership，公共响应不返回绝对路径。

## 自动与真实验证

- 语义 Markdown 中文与特殊字符解析：通过。
- PptxGenJS 回退生成 11 页：通过。
- PowerPoint COM 固定 helper 生成、OOXML 校验和只读重开：通过。
- CLI 一次语义输入到 nonce-bound artifact result：通过。
- 生成失败、缺失 COM 回退、注册表重启恢复、文件删除、路径穿越、跨 conversation 隔离、伪造 nonce：通过。
- Workbench 单次 tool dispatch、registry 登记和 marker 隐藏：通过。
- Artifact 下载接口与任意路径拒绝：通过。

## 安装版真实 Workbench E2E

- Conversation：`1bd6ae21-e5f4-467c-b5e1-b1ca9fbab387`
- Codex thread：`019ff363-512b-7d03-ba7a-76b7ddb02f67`
- 真实事件：`1 USER → 2 TOOL_CALL → 2 TOOL_OUTPUT → 1 ASSISTANT → completed`
- Artifact：`8df7b8b5-e53b-49d1-9c49-6b7a12c6c0bc`
- 文件：`智罗盘AI_Workbench_PPTX_Artifact_Service_产品方案.pptx`
- 后端：`powerpoint-com`
- 页数：`12`（1 页封面 + 11 个内容页）
- 大小：`64446` bytes
- 文件 SHA-256：`5065689f5b314514561ffc72796f85d5cc9200e6e903496ad008895dcdae504d`
- 安装包 SHA-256：`159157E4419A52276E9C2FF557A0063E437899B67813CE3B4A3A97171993C864`
- 完整回归：`566 pass / 1 skip / 0 fail`，`8159` assertions；root/launcher typecheck、relocatable runtime smoke、packaged launcher smoke 均通过。
- 校验：OOXML ZIP、`ppt/presentation.xml`、12 个 slide parts、PowerPoint 只读重开均通过。
- Registry：SQLite `integrity_check=ok`；该 conversation 恰好一个 `ready` artifact；无 `generating` artifact、无 `running/stopping` conversation。
- UI：刷新后卡片仍存在；“打开”“下载 / 保存”“打开所在文件夹”各一个；公共 API 不泄露绝对路径；浏览器控制台无 error。
- Runtime：Provider 与 Workbench 同 PID 正常运行；`active_http_turns=0`、`active_browser_turns=0`、`active_native_relay_turns=0`、`activeTurns=0`。

真实失败路径还证明：DOM 会移除已渲染 Markdown 标题标记，因此产品使用严格的 DOM 稳定纯文本语义格式；模型只负责 11 页语义，Workbench 负责解析、COM/PptxGenJS 选择、确定性序列化、校验和注册。异步 JSONL 事件处理错误会立即终止对应 Codex 子进程并回到 turn 错误，不再成为导致 daemon 退出的未处理 rejection。

此阶段只创建本地 feature commit，不创建 stable tag、不覆盖 stable backup branch、不 push、不 merge main；等待用户完成 Workbench 人工验收。
