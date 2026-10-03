# 同一 Runtime 的两阶段恢复初始化

状态：候选源码；不是正式恢复完成或安装许可。

旧顺序将完整异步恢复准备放在 Runtime 构造前，而未来 Runtime 的私有 SQLite owner 只能在构造内取得。同步初始化又无法等待异步准备，形成依赖环。

新顺序（仅显式恢复启动）：

1. Launcher 校验既有独立基线、manifest/config 和操作身份；此时的基线不是“未来 owner 已持锁”的证明。
2. Supervisor 仅启动一个带精确 operation/directory 参数的 Runtime。CLI 在 Provider/Workbench listener 之前，取得 `BEGIN IMMEDIATE` 私有 owner。受限 SQL facade 仍不可用，没有 Browser、模型、Mission 或恢复定时器。
3. 同一 Runtime 写一次 `owner-…-request.json`。既有 release controller 使用独立只读数据库连接与实际 PID/creation-time/generation reader 调用 `collectAndPublishOwnerConfirmation`，在两次采样一致后发布完整准备及完成标记。布尔值、旧进程、错误身份、过期或错 hash 不能确认。
4. Runtime 验证完整原样确认、nonce/generation、操作/阶段、source/build/bundle、DB/storage、时限。再于同一个 owner 下复核，单次消费内部不可伪造的初始化 ticket，执行现有受限初始化，保持 owner 到被动服务关闭。无 close/reopen 或连接所有权迁移。
5. 等待最多 30 秒；失败/超时不进入初始化，迟到响应无效，不自动启动第二个 Runtime。请求和拒绝证据保留，不复用身份。确认文件写完并关闭后才发布 ready 标记；中途退出不能形成可消费确认。

普通启动未改为恢复启动。`launchPreparedWorkbench` 的回调是受信任控制器适配接口，不是对用户暴露的授权 API；CLI 只用固定路径、完整证据验证的实现。测试回调和合成 capsule 均不构成正式授权。

Windows控制器现导出 `confirmWindowsRecoveryOwner`：从已有启动动作取得精确子进程PID、父PID、启动时刻、预期完整参数及解释器/入口文件pins，然后通过CIM与Get-Process核对真实创建时间、开机代次、窗口、路径和参数。内部自己采样两次并调用完整checkpoint collector，不接受外部`readRuntimeIdentity`替身。单次controller claim保留，失败不重复确认，错误输出不泄露命令行。真实Windows子进程测试覆盖正确确认、父PID错误及参数错误；被动数据库初始化仍持有同一owner，退出后释放，合成历史不变。

接入顺序必须是：先开始既有启动动作，捕获其真实子Runtime身份，在等待健康完成之前调用该控制器；确认后才等待原启动Promise和完整handoff验证。不能先await健康再确认，否则重新形成等待环。本组件已用真实OS采样接入完整collector并由现有WindowsInstallController导出，但正式发布脚本中candidate/rollback/previous-runtime三个adapter的实际调用与打包启动尚未验收，不得据此发放安装许可。

边界仍然存在：本改动解决异步准备与同一 SQLite owner 的启动顺序，不保护整个文件系统目录成员或不存在的 sidecar。新建/删除/rename/sidecar 的连续保护、release controller 的真实 OS adapter 接线、packaged candidate/rollback/previous-runtime 三阶段和正式 Browser 恢复仍须独立验收。未经这些门，不正式安装，不宣称三项业务或长期稳定已实现。
