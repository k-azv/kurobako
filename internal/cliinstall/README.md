# cliinstall

`cliinstall` 是零 GUI 依赖的跨平台命令行入口注册包，供桌面设置页与 Windows 伴生入口 `cmd/cli` 安装和清理 `kurobako` `PATH` 入口

## 安装策略与限制

- **macOS**：`Install` 优先原子软链 `/usr/local/bin/kurobako`；目录无写权限时通过原生 `osascript` 执行 `MacOSInstallScript` 提权建链，不修改 `~/.zshrc` 或 `~/.zprofile`（SecurityAgent 管理员密码弹窗为唯一发版手工验收项，见 [test-invariants.md](../../docs/agents/test-invariants.md#发版手工验收项)）
- **Linux**：`Install` 原子软链 `~/.local/bin/kurobako`（安装包另通过 `mygo.config.ts` 的 `linux.command` 自动建链）
- **Windows**：`RegisterUserPath` / `UnregisterUserPath`（底层 `RegisterPathInKey`）保留 `REG_EXPAND_SZ` 类型并绕过 NSIS `1024` 字符上限读写 `HKCU\Environment\Path`，随后调用 `BroadcastEnvironmentChange` 广播环境变更；纯函数 `UpdatePathValue` 负责大小写不敏感去重、末尾反斜杠归一化与防前缀误删；`WindowsCLIDirFromExe` 解析伴生 `bin` 目录

`DisableReason` 在开发构建与 macOS 只读 DMG 卷 / `AppTranslocation` 路径下返回禁用原因；`InstallSymlink` 拒绝覆写非符号链接的外部同名普通文件或目录

## 状态与验证

`DetectStatus` 返回当前 `Status`（Windows 与 Unix 统一口径）；`Install` 在目标冲突或受限时返回带稳定错误码（`CodeConflict`、`CodeDisabled`）的 `Error`

`go test ./internal/cliinstall`
