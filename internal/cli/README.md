# cli

`cli` 提供零 GUI 依赖的纯在线 `kurobako` 命令行客户端、单源声明式命令注册表与离线自发现能力

## 入口分流与在线边界

`ShouldRunCLI` / `ShouldRunCLIForOS` 与 `ExtractDesktopDataDir` / `ExtractDesktopDataDirForOS` 在桌面 GUI/WebKit 初始化前完成单二进制参数分流（双击或 macOS `-psn_*` 与仅传 `--data-dir` 走桌面 GUI，其余参数走 CLI）；Windows 由零 GUI 伴生控制台入口 `cmd/cli` 承载并转发至 `Run`

桌面未运行时 `Client` 非阻塞探测 `kurobako.lock`：若启动竞态持锁则在 `2.5s` 窗口内重试，确认离线后懒清理过期 `control.json` 并快速失败返回 `desktop_not_running`（退出码 `3`），不离线直连 SQLite 也不拉起 GUI；全部本地文件与导出目录参数在发送前按 CLI 工作目录解析为绝对路径

## 单源命令树与输出契约

`DefaultCommands` 返回全部 `CommandSpec`（8 个业务域共 43 个叶子命令 + 2 个离线元命令 `skill` / `discover`），同时驱动参数解析、离线 `RenderHelp`、`RenderSkill`（无 frontmatter 裸 Markdown，≤ `6000` 字节）与 `discover`（经 `GenerateOutputSchema` 从响应 DTO 反射生成 `JSONSchema`）

业务输出与参数错误默认向 `stdout` 输出单行紧凑 `kurobako.cli/v1` JSON（`--pretty` 缩进），默认 `stderr` 严格 0 字节静默（告警进 `warnings[]`，仅 `--debug`/`--verbose` 写诊断日志）；`--version`、各级 `--help` 与 `skill` 离线直出纯文本；任务等待与 `node submit --wait` 在超时（退出码 `4`）与 `SIGINT`/`SIGTERM`/Windows `CTRL_C_EVENT` 中断（退出码 `130`）时均不取消后台任务，并在顶层并列保留 `data` 快照

## 验证

`go test ./internal/cli`（完整契约与零漂移校验覆盖 `skill` / `discover`、离线分流与全部业务命令）
