# 智罗盘AI 2.0.3 品牌验收 — 2026-08-11

## 品牌与兼容边界

- 正式用户展示名称：`智罗盘AI`
- Workbench 副标题：`AI 工作台`
- 技术仓库、package name、appId、Provider/model id、协议字段、环境变量、端口与 Git refs 均未改名。
- Windows 内部安装目录继续使用 `%LOCALAPPDATA%\Programs\codex-web-gpt-launcher`。
- 内部 EXE 文件继续使用 `Codex Web GPT.exe`，避免破坏进程所有权、更新、卸载和启动脚本。
- 已有用户数据继续使用 `%APPDATA%\Codex Web GPT`，没有迁移或重新初始化。

## Windows 安装证据

- NSIS `productName`：`智罗盘AI`
- Installed Apps `DisplayName`：`智罗盘AI`
- `DisplayVersion`：`2.0.3`
- 桌面快捷方式：`智罗盘AI.lnk`
- 开始菜单快捷方式：`智罗盘AI.lnk`
- 主窗口标题：`智罗盘AI`
- EXE ProductName：`智罗盘AI`
- EXE FileDescription：`智罗盘AI`
- 内部 EXE：`Codex Web GPT.exe`
- 安装目录：`%LOCALAPPDATA%\Programs\codex-web-gpt-launcher`
- 安装与重新安装均成功，没有中文路径、编码、快捷方式或卸载注册表错误。

## Workbench 证据

- 浏览器标签标题：`智罗盘AI`
- 左上角品牌：`智罗盘AI`
- 副标题：`AI 工作台`
- 会话标题区域：`智罗盘AI · Codex`
- 普通健康状态：`AI 服务：已连接`
- URL 与技术端口保持 `http://127.0.0.1:17842`。

## 数据与真实链路证据

安装前后均使用同一数据库：

`%APPDATA%\Codex Web GPT\workbench\workbench.sqlite`

- 安装前：11 conversations、129 messages、11 session links、WAL、integrity `ok`。
- 品牌安装后上述历史记录与 thread links 完整保留，数据库没有重新初始化。
- 原 continuity conversation 保持 conversation id `566f9645-42bf-43fd-b868-365f42114fd0` 与 Codex thread id `019ff0c7-546a-7ba0-8919-582cfaecd2f9`。
- 品牌安装后真实 resume 再次精确返回 `JDCLOUD_CONTINUITY_82731`。
- 品牌安装后新建真实任务完成 `USER -> TOOL_CALL(Get-Date) -> TOOL_OUTPUT -> ASSISTANT`，final 含 `BRAND_TOOL_OK`。
- 一次合并了 continuity 与工具的复杂验证提示在工具派发前达到既有 300000ms absolute timeout；没有工具副作用。拆分后的 continuity 与工具验证均成功完成。
- 最终数据库：12 conversations、139 messages、12 session links、0 stale running conversations、integrity `ok`。
- 最终 Provider/Workbench active turn counts 均为 0。

## 自动化与安装包

- 完整回归：545 pass、1 个 Linux-only skip、0 fail（546 tests / 58 files）。
- TypeScript：root 与 Launcher 均通过。
- Relocated runtime smoke：`RELOCATABLE_RUNTIME_SMOKE_OK`。
- Packaged smoke：`PACKAGED_LAUNCHER_SMOKE_OK win32/x64`。
- 安装包：`launcher/artifacts/codex-web-gpt-2.0.3-win-x64.exe`
- SHA-256：`31E52813D302D8D73D3A62CD8CD2ACA85AAD3B86907746BEE30C233D32BCA86F`

最终安装版已启动，Provider 17841 与 Workbench 17842 仅监听 `127.0.0.1`，Workbench 页面保持打开，等待用户人工界面验收。本阶段不 push、不 merge main、不创建或覆盖 stable tag/backup branch。
