# Browser 恢复依赖的安装与启动衔接

本变更只修复部署生命周期，不改变 Codex Harness/Browser Provider 的职责，不包含 TDX PARTIAL 或业务实现。默认健康升级路径仍要求 Browser/auth/model 全部就绪。

## 明确的依赖模式

`runWindowsInstallTransaction` 的 `purpose=BROWSER_RECOVERY_DEPENDENCY` 必须显式绑定 `startupMode=DEFER_BROWSER_RECOVERY`、唯一安装身份、候选/旧版 source/build/bundle、专用 Browser executable/profile/CDP 与保存的会话身份。四个 Browser 健康字段保留真实 boolean；不存在不能冒充健康。

进程审计与独立 Browser ownership 快照必须完整且一致。空 preserved 只在 profile、PID/creation-time 和 CDP 证明专用 Browser 不存在时有效；普通浏览器不能填充它。安装前、停服前后、安装后和恢复后都重核该边界。锁、零活跃/租约/UNKNOWN、SQLite/冻结历史、全字节来源、schema、模块释放、rename round-trip、一次 installer、exact materialization/原子切换/注册/回滚门不放宽。

新增 adapter 契约：

- `verifyPreparedStartup`：取锁/停服前分别验证 candidate、rollback、previous-runtime 三个 byte-bound 启动方案；返回精确 phase/startup identity、source/build/bundle、方案 SHA-256、`byteIdentityVerified`、`prepared`、启动方法，以及 Browser/setup/warmup 动作均为零的证据。方法限 `launcher_deferred` 或 `verified_runtime_bootstrap`。后者必须在外部发布 adapter 中独立验证，名称本身不是证据。
- `stopProcesses` / `waitForProcessExit`：依赖模式接收完整 PID+creation-time identities；停止回执必须证明精确匹配。不得按未来的旧 PID 或进程名批量停止。
- `verifyStartupHandoff`：每个阶段独立绑定安装身份与派生启动身份；必须实际核对服务 PID+creation-time、至少两次同 generation/单调 uptime、窗口为零、历史不变和 Browser/setup/warmup 为零。不能直接把 Launcher 自报 receipt 当成独立证明。
- 旧版未实现新参数时不能直接传参数后猜它会忽略 Browser。必须在停服前验证另一安全的、byte-bound 恢复启动方案；无法证明则拒绝安装，不把恢复风险推迟到回滚时。

成功的依赖事务只返回 `DEPENDENCY_INSTALLED_PENDING_LIVE_BROWSER_RECOVERY`，不会返回普通 `COMPLETED` 或证明业务稳定。依赖模式不发 model catalog GET，记录 requestCount=0。失败恢复使用不同的启动 identity；不能停止候选或不能证明恢复则保留维护锁。实际使用的回滚先为 CONSUMING，验证后为 CONSUMED，不重新标为可复用 READY。

## 正常 Launcher 的明确延后启动

仅 packaged `--hidden --recovery-dependency=<unique-id>` 接受此路径，不兼容 smoke；参数错误直接失败。启动前永久 wx claim，防重复；已有 managed runtime 必须已物化并匹配 packaged manifest，不能隐含重建/升级它。准备 adapter 仍负责 full-file index 与旧 owner 状态安全结算。

该路径不做 Browser open/auth、Desktop 路由迁移、路由修复、managed upgrade、autostart 修复、catalog monitor 或子进程自动重试；拒绝不完整配置、full mode 或尚存/不确定 owner。交互 IPC/BrowserControl/激活窗口被延后。只启动已有配置的本地 browser-only runtime，不启动隧道。

Launcher 的 receipt 明确 `liveBrowserVerified=false`，不声称真实 GUI 隐藏、generation 稳定或认证已恢复。此进程模式下 Browser 控制仍关闭；进入后续 live 恢复必须另以已验证的正常启动/恢复衔接处理，不能调用被禁接口或把恢复按钮假装可用。

## 验证和发布边界

### 2026-09-14：延后契约必须传到子运行时

真实 Supervisor/CLI 组件反例证明：旧 `recoveryDependency=true` 仍生成普通 `serve`，CLI 会在监听前迁移合法 legacy v8 route，改写 config/journal 并删除 model cache。prepared v8 不变；这是恢复模式契约缺陷，不是正常迁移缺陷，也不证明当前正式配置曾被改写。

Supervisor 现在在该模式下传递精确 `serve --recovery-dependency`；CLI 在所有启动动作前解析并拒绝重复/畸形参数。恢复入口仅只读检查配置、真实 route/journal：必须是匹配端口的 active native v8、当前 compaction 设置和 Launcher browser-only 配置。旧版、未配置、断开、漂移或不匹配均拒绝；不自动迁移、激活或删除缓存，也不做 runtime 端代理环境探测。正常 `serve` 保留原迁移顺序。

该 flag 不是安装权限、重复启动许可或 Browser ready 证明；Launcher 原有 wx claim、精确 owner 与外部安装验证仍必要。旧 runtime 不认识该参数时必须在副作用前拒绝，不能当作已支持。三份 byte-bound 原生启动/历史与未来 restore adapter 尚未验证；测试副本绝对路径冲突仍须独立解决。离线组件中的 spawn/HTTP 边界被显式阻断，不计 native、历史恢复、发布或三个业务任务通过。

当前相关测试使用隔离临时文件、实际 materialization/manifest/控制器/Supervisor 代码和完整 main.start 源码执行；外部 installer、进程停止、服务启动、Browser/GUI、维护锁均是拒绝真实副作用的替身。正常 hidden、smoke、deferred 分支分别回归；不能据此宣称正式安装、原生 GUI 隐藏或 live Browser 恢复。

产品字节改变后，旧 ffd61b8 构件仅供历史追溯。必须由新 clean HEAD 在独立 fresh 包重跑 full serial/launcher full、双 typecheck、两次确定性 build、全新 archive-only package、必要的隔离真实隐藏启动验证和全新 rollback exact-copy/smoke。发布 adapter 及候选/旧版各启动方案必须在该包实际验证，缺项不得进入安装。之后才独立单次安装，再独立 live 恢复、Provider 原文保真与用户任务验收。

本离线修复不增加第二个 Agent，不执行三个业务目标，不代表长期稳定版本。
