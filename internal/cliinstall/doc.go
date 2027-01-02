// Package cliinstall 提供零 GUI 依赖的跨平台命令行工具入口安装与 PATH 注册逻辑
//
// 职责：
//   - 在 macOS（/usr/local/bin/kurobako，失败时原生 osascript 提权）与 Linux（~/.local/bin/kurobako）原子创建和修复符号链接
//   - 提供纯 Go Windows PATH 分号列表拼接、大小写不敏感去重与防前缀误删逻辑（无 1024 字符截断）
//   - 在 Windows 上保留 REG_EXPAND_SZ 类型安全读写 HKCU\Environment\Path 并广播 WM_SETTINGCHANGE
//   - 在开发构建与 macOS 只读 DMG / AppTranslocation 路径下禁用全局安装
//
// 核心不变量：
//   - 零传递依赖 github.com/egoist/mygo 与桌面 GUI 包，不修改用户 ~/.zshrc 或 ~/.zprofile
//   - 任何平台均绝不覆写非符号链接的外部同名普通文件或目录
//
// 公开入口：
//   - Status / Error / DisableReason：安装状态投影、错误码与平台禁用判定
//   - DetectStatus / Install：跨平台入口探测与安装主入口
//   - DetectUnixStatus / InstallSymlink / MacOSInstallScript：Unix 符号链接检测、原子创建与 macOS 提权脚本
//   - RegisterUserPath / UnregisterUserPath / RegisterPathInKey / UpdatePathValue / BroadcastEnvironmentChange / WindowsCLIDirFromExe：Windows PATH 注册与广播
package cliinstall
