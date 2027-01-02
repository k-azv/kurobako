# AGENTS.md

公开发布前无任何外部存量用户，严格执行零向后兼容：生产代码只处理当前格式，不写旧数据迁移或旧文件启动自动清扫分支（本机开发期用户数据目录脏状态用 `python3 scripts/reset-dev-data.py` 等外部方式清空）；SQLite 改表直接原地修改所属模块建表 SQL，不新增增量迁移或递增版本号

## 文档与语言

- 代码或结构变更时同步评估并更新受影响的权威文档（归属与流程见 [docs/AGENTS.md](docs/AGENTS.md) 与 `maintain-repo-docs` Skill）；新增命令、配置或结果陈述须实跑验证
- 中文正文保留英文技术术语、API、类型、配置项、命令与产品名；ADR 用英文；中文正文与中文注释段尾不加全角句号「。」（英文注释与「.」不受限）

## 本地验证

按变更范围选最小充分分层验证（命令见 [package.json](package.json)），不默认跑全量 E2E：

- 日常迭代与多 worktree 自测默认跑 `bun run verify`（[scripts/verify.py](scripts/verify.py)，按 Git 变更集裁剪静态检查、前端 `bun test --changed` 与非 `import` 文件读取门禁，以及带 `-trimpath` 的受影响 Go 包反向闭包；支持 `--dry-run` 与 `--base <rev>`）；改 Go 绑定先跑 `bun run generate`
- 收尾或改全局配置时跑全量门禁：`bun run check`（纯前端迭代可先跑 `bun run check:web`）、`bun run check:reachability`（校验 `src/mygo.ts` 零无前端引用 IPC 与 `go tool deadcode` Go 生产可达性，仅挂入 `verify:full` 与 CI 而不阻塞日常增量提交）、`bun run test`（全量前端测试硬超时建议设为 `240s`）、`bun run test:go`（重媒体格式矩阵与单实例完整集成跑 `test:go:full`，并发/共享状态加跑 `test:go:race`，硬超时设为 `600s` 且避免与 `bun run check` 并行跑 Go 重媒体测试），或用 `bun run verify:full` 串行跑全量；仅改 GTK/WebKitGTK、IPC、单实例、PipeWire、GSettings、RemoteDesktop 或生产装配链路时跑 `python3 scripts/run_e2e.py <domain>`（完整判定见 [kurobako-e2e](.agents/skills/kurobako-e2e/SKILL.md)）
- 关键集成走真实应用入口验可观察行为；改既有行为时同步检查更新相关测试；占端口、文件或进程的测试须可靠释放并支持并发；未实跑不声称通过；不绕过安全机制
- 测试失败时，默认保留既有验收标准，先查明根因。修改测试预期须提供独立于当前实现的依据（如已确认的需求变更、平台契约或可复现的测试缺陷），并说明修改后仍能捕获哪些真实故障。未经用户明确同意，禁止降低验收标准、缩减有效覆盖范围或改变既定行为契约
- 易挂死/大输出命令必加硬超时（`timeout --kill-after=5s <N>s`）并限输出或早停；临时故障注入单点改动，并在同命令或 `finally` 立即 `git checkout -- <file>` 还原

## 注释与接口契约

- 源码注释只写单看签名与实现无法推断的外部绕行（Why）、强不变量、顺序约束与边界前提；平台绕行、FFI 调用与反直觉兜底须写明触发条件、移除后的具体可观察故障，以及守卫测试或退出条件，仅复述 API 效果不算 Why
- 禁复述代码/签名、禁在薄转发层（如 `cmd/kurobako/bindings.go`）重复下游实现、禁记推理/测试/审查经过；改公开接口同步查 Consumer 与文档

## 工程约定

- Git 提交遵循 Conventional Commits，默认一个需求一次提交。分支合入 main 时使用 squash，提交正文保留关键变更摘要
- 复用可靠轮子优于自造，自造前须提前告知并征得同意
- 相信通用基模的能力与迭代速度：涉及 AI 创作与编辑能力（文/图/音/视）时，只要现有通用基模的效果不存在显著可用性代差，优先以薄封装复用统一生成链路与标准输入/提示词组装，不为弥补当下基模的局部短板而引入重型本地算法补丁、专有补偿后处理或绑定单一模型的平行执行路径；确定性本地媒体工具（如剪辑、裁剪、混音）与协议适配/安全校验不受此限
- 表达直白准确、禁隐喻；术语与命名优先行业标准与既有概念
- 讨论方案涉及仓库既有实现时，先一句交代其现状与由来再提保留或删除，不预设用户记得全仓历史细节

## Agent skills

### Issue tracker

本地 markdown tracker，spec 与 ticket 位于 `.scratch/<feature-slug>/`，约定见 [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md)

### Domain docs

采用单一上下文（single-context）布局，统一使用根目录的 `GLOSSARY.md` 和 `docs/adr/`，阅读与维护规则见 [docs/agents/domain.md](docs/agents/domain.md)

### Navigation

- 文档地图与写作规范：[docs/AGENTS.md](docs/AGENTS.md)
- 代码结构与风格规范（编码与 `code-review` 必读）：[CODING_STANDARDS.md](CODING_STANDARDS.md)
- 前端视觉与交互契约（修改或审查 UI 时必读）：[DESIGN.md](DESIGN.md)、[.impeccable/surfaces/canvas-workspace.md](.impeccable/surfaces/canvas-workspace.md) 与 `.impeccable/reference/`
- 不变量与桌面验收隔离：[docs/agents/test-invariants.md](docs/agents/test-invariants.md)、[Agent 桌面验收隔离规则](scripts/README.md#agent-桌面验收隔离规则)
