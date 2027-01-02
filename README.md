# Kurobako

又一个 AI 动画工作台

## CLI 快速使用

`kurobako` CLI 是面向运行中桌面实例（主窗口打开或关闭隐藏驻留系统托盘）的纯在线控制入口；桌面未运行时一律快速失败返回 `desktop_not_running`（退出码 `3`），不离线直连 SQLite 也不拉起 GUI

```sh
kurobako status                          # 查看桌面在线态与当前活动工作区（project_id、选区、视口）
kurobako skill                           # 离线直出精简裸 Markdown 使用指引（<= 6000 字节）
kurobako discover                        # 离线输出命令索引、退出码与错误码表 JSON
kurobako discover node ref add           # 下钻查看任意命令的参数与输出 JSON Schema
bun run cli -- status                    # 开发态默认连接 Kurobako Dev 数据目录
```

- **输出与退出码**：默认向 `stdout` 输出单行紧凑 `kurobako.cli/v1` JSON（`--pretty` 缩进），默认 `stderr` 静默 0 字节（告警在 `warnings[]`，仅 `--debug`/`--verbose` 写诊断日志）；退出码为 `0` 成功/预演、`1` 业务失败、`2` 参数校验失败、`3` 离线/停服/鉴权失败、`4` 等待超时、`5` 配置乐观锁冲突、`130` 信号中断（超时与中断均不取消后台任务）
- **跨平台入口**：Linux/macOS 采用单二进制前置参数分流（macOS 与 Linux 可在「设置 → 通用 → 命令行工具」安装或重装软链）；Windows 随安装包在 `$INSTDIR\bin\kurobako.exe` 分发原生控制台伴生入口并注册用户 `PATH`

## 双数据目录隔离

数据目录唯一优先级为 `--data-dir` > `KUROBAKO_DATA_DIR` > 平台默认目录：

- 正式安装版默认使用 `Kurobako`
- 开发态（`mygo dev` 与 `bun run cli`）默认使用 `Kurobako Dev`
- 多实例或自动化脚本可通过 `--data-dir <path>` 或 `KUROBAKO_DATA_DIR=<path>` 彻底隔离，相对路径参数始终按终端当前工作目录解析

## 权威文档入口

- 系统架构与模块边界：[docs/architecture.md](docs/architecture.md)
- 控制面与 CLI 模块：[controlwire](internal/controlwire/README.md)、[control](internal/control/README.md)、[cli](internal/cli/README.md)、[cliinstall](internal/cliinstall/README.md)
- 核心业务不变量与发版手工验收：[docs/agents/test-invariants.md](docs/agents/test-invariants.md)
- 增量验证与跨平台桌面 E2E：[scripts/README.md](scripts/README.md)
- 领域术语与架构决策：[GLOSSARY.md](GLOSSARY.md)、[docs/adr/](docs/adr/)