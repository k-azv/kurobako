# AGENTS.md

这个是你的代码仓库，不要做任何的向后兼容，要是有什么改了之后原来的什么应用数据再打开就不显示了、没了、报错，全部都给我删了，不要和我说要做什么东西来兼容

## Documentation Maintenance

- 新增功能、修复问题、重构或调整模块结构时，必须评估对项目文档的影响
- 文档维护属于实现工作的一部分；受影响的 README、接口契约、架构文档和其他权威说明应与代码在同一次任务中更新
- 使用 `maintain-repo-docs` Skill 执行文档创建、更新、结构整理、事实核对和审核
- 文档中每项事实必须具有明确的权威归属；其他文档通过链接引用，避免重复维护
- 文档应准确描述当前实现。涉及命令、配置或运行结果的新增陈述必须经过实际验证；无法验证时不得声称已经验证

## Documentation Language

- 项目文档统一使用中文正文，保留英文技术术语
- 不翻译 API、代码标识符、类型、配置项、命令和官方产品名称
- ADR 遵循其自身的英文写作规范

## Local Verification

- 根据实际变更范围选择最小且充分的本地分层验证，不默认每次运行全部无头桌面 E2E
- **静态检查与文档链接**：涉及代码或文档改动时运行 `bun run check`（依次执行 `typecheck`、`lint`、`format:check`、`go vet`、`vet:mygo`、`gofmt`、`check:docs`、`check:tests`、`check:styles`、`check:arch` 与 `check:dead`，具体定义以 `package.json` 为准）
- **绑定生成**：修改 Go 暴露给前端的服务方法或绑定类型后，运行 `bun run generate` 更新 `src/mygo.ts`
- **前端单元测试与组件集成**：修改 `src/` 或前端状态/UI 逻辑后运行 `bun test`（通过 `bunfig.toml` 预加载 Happy-DOM 与 `tests/setup.ts`）
- **Go 单元与集成测试**（源码与发布产物严禁引入任何 CGO 依赖）：
  - 日常快速验证运行 `bun run test:go`（`CGO_ENABLED=0 go test -short ./...`，跳过耗时的桌面多进程 E2E）与 `go tool mygo vet .`
  - 涉及完整 Go 集成或单实例进程行为时运行 `bun run test:go:full`（`CGO_ENABLED=0 go test ./...`）
  - **共享状态竞态检查**：改动并发调度、锁、状态机或跨 goroutine 共享状态时，额外对受影响的纯 Go 内部子包运行 `bun run test:go:race`（`CGO_ENABLED=1 go test -race ./internal/...`）
- **无头桌面端到端验收**：仅在改动真实 Linux GTK/WebKitGTK 渲染、MyGo IPC 序列化、单实例锁与退出屏障、PipeWire 音视频播放、GSettings/RemoteDesktop 或生产装配链路时，运行受影响的领域套件 `python3 scripts/run_e2e.py <domain>`（全量 `bun run test:e2e`），套件说明与隔离规则见 [scripts/README.md](scripts/README.md)
- 对关键集成行为，应通过真实应用入口验证；仅人工拼装内部组件的测试不足以证明实际集成行为
- 测试应验证可观察行为。修改既有行为时，同步检查并更新相关测试
- 获取端口、文件、进程或其他外部资源的测试必须可靠释放资源，并支持与其他测试并发执行
- 没有实际执行的检查，不得声称已经通过
- 不为了使测试通过而绕过应用原有的安全机制
- 执行测试、构建、脚本验证等可能挂死或产生巨量输出的命令时，必须加硬超时（如 `timeout --kill-after=5s <N>s ...`）并限制输出体积或启用早停（如 `--bail`、`head -c` / `tail -n`），避免进程失控写爆日志或耗尽内存与 swap
- 进行临时故障注入或对照探针改动时，每次仅改单点并在同一命令或 `finally` 路径中立即 `git checkout -- <file>` 还原，严禁残留未恢复的生产代码修改
- 三层测试保护的 24 项核心业务不变量抽检清单见 [docs/agents/test-invariants.md](docs/agents/test-invariants.md)

## 注释与接口契约

- 源码注释只写单看当前符号签名与实现代码无法可靠推断的信息：外部平台或依赖绕行原因（Why）、不可破坏的强不变量或顺序约束、反直觉权衡与边界前提
- 禁止在注释中复述代码或符号签名、将短实现翻译成自然语言、在薄转发层（如 `bindings.go`）重复描述下游实现，也禁止记录推理过程、测试经过或代码审查记录
- 修改公开接口或模块契约时，应同步检查受影响的 Consumer 和对应文档
- 使用直接、准确的技术术语描述事实，不用抽象比喻代替具体接口和行为

## Conventions

- 在文档、注释等任何文本且使用全角符号时不要在段尾添加句号
- 禁止在用户界面中使用 emoji，而应该使用 icon
- 不要在样式或组件中使用说明性文字重复解释控件用途与状态，而是通过样式、外观、图标、空间层级与激活态自解释（详见 [DESIGN.md](DESIGN.md) 的 `The Self-Explaining Surface Rule`，反例：不要在「选择 / 抓手」等工具模式图标旁再印出“选择”“抓手”文字）
- Git Commit Message 遵循 Linux Kernel 风格，一次提交只做一件独立、可编译的原子变更
- 复用可靠的轮子优于造一个全新的轮子，如果需要自己实现一个轮子而非复用已有的，那么应当提前告知用户并得到允许
- 禁止使用隐喻，所有的表达都应当追求直白、准确、无歧义
- 术语、模块拆分与目录命名优先采用所属领域通行的行业标准与既有概念，不混搭体系也不创造新概念；现有概念不足时优先组合已有概念

## Agent skills

### Issue tracker

本地 markdown tracker，spec 与 ticket 位于 `.scratch/<feature-slug>/`，约定见 [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md)

### Domain docs

采用单一上下文（single-context）布局，统一使用根目录的 `GLOSSARY.md` 和 `docs/adr/`，阅读与维护规则见 [docs/agents/domain.md](docs/agents/domain.md)

### Navigation

- 文档地图与写作规范：[docs/AGENTS.md](docs/AGENTS.md)
- 代码结构与风格规范（编码与 `code-review` 必读）：[CODING_STANDARDS.md](CODING_STANDARDS.md)
- 前端视觉与交互契约（修改或审查 UI 时必读）：[DESIGN.md](DESIGN.md)、[.impeccable/surfaces/canvas-workspace.md](.impeccable/surfaces/canvas-workspace.md) 与 `.impeccable/reference/`
- 启动桌面端 E2E 前，遵循 [Agent 桌面验收隔离规则](scripts/README.md#agent-桌面验收隔离规则)
