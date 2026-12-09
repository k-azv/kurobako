# 代码结构与接口规范

本文件定义 Kurobako 仓库的代码结构、接口设计与并发可维护性标准，作为日常实现与 `code-review` 的共同依据

## 定位与分工

语法正确性、类型检查、复杂度阈值、代码格式化、样式规范、架构边界与死代码检测由工具自动强制执行，具体配置以 [.oxlintrc.json](.oxlintrc.json)、[.oxfmtrc.json](.oxfmtrc.json)、[tsconfig.json](tsconfig.json)、[knip.json](knip.json)、[check-style-gates.mjs](scripts/check-style-gates.mjs)、[check-arch-gates.mjs](scripts/check-arch-gates.mjs) 与 [package.json](package.json) 中的 `bun run check` 为准，本文件不重复维护工具规则清单；源码注释与文档分工的通用约定见 [AGENTS.md](AGENTS.md)

## 前后端架构与状态边界

- **后端唯一业务权威**：领域规则、状态机、节点生成配置校验、待绑定媒体上传生命周期（`pending`）、统一撤销栈（[internal/undo](internal/undo/doc.go)）与持久化统一由 Go 后端 `internal/<domain>/` 包维护；前端不重复维护业务规则镜像或第二套撤销栈
- **前端唯一绑定入口（`src/api/`）**：业务代码严禁直接导入自动生成的 [src/mygo.ts](src/mygo.ts) 或直接订阅 `resourceChanged`；所有后端调用、错误翻译与事件桥接统一经 [client.ts](src/api/client.ts)、[events.ts](src/api/events.ts) 与 [queries.ts](src/api/queries.ts) 进出（由 `bun run check:arch` 强制守卫）
- **前端状态分层**：
  - 服务端查询与失效重读统一交由 TanStack Query（[queries.ts](src/api/queries.ts)），经 `bridgeResourceChangesToQueries` 响应 `resourceChanged`
  - 画布高频热路径（节点与连线投影、拖拽瞬态坐标 `activeDragPositions`、项目同步与文本/位置保存器）集中收拢于 [canvasStore.ts](src/features/canvas/canvasStore.ts)，拖动帧零 IPC 以维持 HiDPI 流畅交互
  - 防抖输入、本地 dirty 保护与按实体串行落盘统一复用 [useEntityWriter.ts](src/api/useEntityWriter.ts)
- **内聚优先与低阅读成本**：不为了机械满足短行数拆出单处调用的薄转发文件或 `index.ts(x)` barrel 出口；允许按业务内聚保留完整模块至 [.oxlintrc.json](.oxlintrc.json) 的文件长度上限（1200 有效行，不设单函数行数硬限），优先减少阅读跳转与中间层

## 接口设计与回调约束

- 优先使用具名方法、显式联合类型与 `switch` 分发（参考 [taskState.ts](src/lib/taskState.ts) 与 [playbackVolume.ts](src/components/shared/playbackVolume.ts)），不要为了泛化将多个独立业务动作压缩为接收通用 `execute` 或 `plan` 回调的单一入口
- 单个公开方法不得堆叠多个可选行为或生命周期钩子回调；需要不同策略时应拆分为具名方法或独立策略类型
- 禁止多层嵌套回调包装：接收回调的方法内部不得再层层构造闭包并转交给另一层回调包装执行
- 串行队列、锁、屏障等并发原语应封装为独立小模块（如 [asyncQueue.ts](src/lib/asyncQueue.ts) 的 `SerialQueue`），不在业务模块中重复手写 `.then()` 链或 `new Promise` 延迟解析样板

## 模块职责与增量演化

- 单文件、单类、单组件承担单一明确职责；正交的底层原语（如异步队列、媒体播放控制、键盘分域判定）独立成清晰小模块，不将无关状态平铺进同一巨型组件，也不为了形式拆分制造单调透传层
- 增量新增需求时应优先调整模块结构与接口边界，不得通过持续向既有大模块追加标志位、手工计数器或可选参数维持原有结构
- 同一状态保留单一真相源；例如通过比较已确认序号与最新编辑序号判断是否存在未保存变更，不并存多份易漂移的布尔值、计数器与集合

## TypeScript 与 React 边界

- React 组件 Props 超过 3 个字段时，应定义为具名 `interface` 或 `type`，不全部内联在函数参数签名中
- 对接 `useSyncExternalStore` 的外部状态 `getSnapshot` 在状态未变更时必须返回稳定引用，避免每次读取分配新对象
- 将局部弹层、表单或控制器提升为顶层共享实例时，须按调用来源隔离未保存状态，并在来源组件卸载或视图切换时自动收起实例并丢弃过期回调

## Go 后端与 IPC 绑定

- 每个 Go 领域包（`internal/{project,node,asset,library,generation,undo}`）维护 `doc.go` 说明包职责、核心不变量与公开入口；纯业务规则与 SQLite 事务编排分层组织，严禁引入任何 CGO 依赖
- 表驱动或规格表收敛后，被调用的构造函数须消费传入的键或 ID，不得忽略入参并在函数体内硬编码同一字面量

## 注释与并发不变量

- 源码注释原则以 [AGENTS.md](AGENTS.md#注释与接口契约) 为权威；涉及异步排队、竞态屏障、序号或纪元判断、重试回滚状态机及平台特定绕行（如 WebKitGTK 行为）时，仅对无法从实现直接推断的不变量、时序前提、所有权或绕行原因附简明注释，作为代码审查必查项
- 异步屏障等待应使用 `while` 循环复检前置条件，不在可能重入或并发重置的状态上只做单次 `if` 等待

## 测试结构与工程约束

仓库测试划分为三层，各自承担明确边界，禁止在高层重复穷举底层已覆盖的排列组合；核心业务不变量抽检清单见 [docs/agents/test-invariants.md](docs/agents/test-invariants.md)，测试命名、禁用反模式、硬睡眠与单文件行数门禁由 `bun run check:tests`、[.oxlintrc.json](.oxlintrc.json) 与 [hygiene_test.go](internal/testkit/hygiene_test.go) 自动强制执行：

- **Go 服务与存储层（`internal/*_test.go`）**：验证 SQLite 迁移、事务原子性、服务契约、撤销命令与并发状态机、HTTP 驱动适配与回环守卫；共用 [internal/testkit](internal/testkit/) 提供的 `OpenStore`、`NewMediaServer`、`NewChanges`、`MiniMaxFakeServer`、`Eventually` 与媒体夹具；测试及辅助函数须使用 `t.Helper()`、`t.Cleanup()` 自动回收资源，禁止对关键写操作静默 `_ =` / `_, _ =` 吞错，不修改进程级全局状态的测试启用 `t.Parallel()`（串行测试须标注 `// serial:` 说明原因）
- **前端状态与组件层（`tests/*.test.{ts,tsx}`）**：验证纯 TypeScript 状态机、`canvasStore`、`useEntityWriter`、Hook、组件交互、配额/校验边界与无障碍属性；通过 [bunfig.toml](bunfig.toml) 预加载 [tests/setup.ts](tests/setup.ts)（注册 Happy-DOM、挂载 `nodejs.util.inspect.custom` 单行摘要防止循环 DOM/React Fiber 展开阻塞、收敛 Happy-DOM `Element.prototype.animate` 异常并在 `afterEach` 重置 DOM 与存储），复用 [tests/helpers/](tests/helpers/)（`dom.ts`、`factories.ts`、`coordinators.ts`）构建夹具与渲染；测试代码类型检查纳入 [tsconfig.test.json](tsconfig.test.json)（随 `bun run typecheck` 执行）
- **无头桌面 E2E 层（`scripts/e2e/suites/*.py`）**：只验证 Go/Bun 无法替代的真实 Linux GTK/WebKitGTK 渲染、MyGo IPC 序列化、单实例进程锁与退出屏障、D-Bus 托盘、PipeWire 音视频解码播放、GSettings/RemoteDesktop 可信输入及生产装配链路；套件按业务能力域命名并归入 [scripts/e2e/suites/](scripts/e2e/suites/)，复用 [scripts/e2e/](scripts/e2e/) 基座并由 [scripts/run_e2e.py](scripts/run_e2e.py) 统一调度，禁止以阶段 Ticket 编号命名脚本或跨套件动态导入耦合

## 静态检查与代码审查

- `bun run lint` 扫描仓库中的手写 JavaScript 和 TypeScript；MyGo 生成的 [src/mygo.ts](src/mygo.ts) 由生成器维护，Oxlint 规则和目录依赖约束由 [.oxlintrc.json](.oxlintrc.json) 定义
- `bun run check:styles` 执行基于 PostCSS AST 的样式门禁（[check-style-gates.mjs](scripts/check-style-gates.mjs)），零白名单守卫全仓 CSS 的 7 项约束：`no-raw-color`、`no-raw-radius`、`no-raw-shadow`、`no-raw-blur`、`no-sub-11px-font`、`no-base-ui-data-in-feature-css` 与 `css-file-budget`（`src/styles/` 仅允许定稿的 9 个样式文件）
- `bun run check:arch` 依次执行基于 AST 的前端架构门禁（[check-arch-gates.mjs](scripts/check-arch-gates.mjs)）与 Go 包依赖测试（`internal/platform` 的 `TestModuleDependencies`）：强制禁止 `index.ts(x)/mts/cts` barrel 文件、禁止平级 `src/features/*` 跨目录导入（仅 `src/App.tsx` 与 `src/features/workspace/Workspace.tsx` 做顶层单向装配）、禁止 `src/components/` 反向导入 `src/features/`、禁止 `src/api/` 之外直接导入 `src/mygo.ts` 或 `mygo-runtime` 的底层 `call`/`event`、禁止 `src/api/` 之外直接订阅 `resourceChanged`、限制 `src/lib/asyncQueue.ts` 仅由 `src/api/` 与 `src/features/canvas/` 导入、禁止 `src/features/` 导出 `class` 或直接调用 `useSyncExternalStore`、禁止 `src/components/ui/` 之外导入或再导出 `@base-ui/react`（`base-ui-only-in-ui`），并禁止 TSX 中使用未受约束的视觉 arbitrary 值、默认 Tailwind 物理色类、`<11px` 字号与内联裸色/裸圆角/裸阴影（`no-unconstrained-tailwind`）
- `bun run check:dead`（[knip.json](knip.json)）检测未使用的文件、导出、类型与依赖，阻止废弃代码与临时 shim 残留
- 完成复杂功能或跨模块改动后，应独立执行一次 `code-review`，清理增量实现阶段遗留的临时钩子与冗余状态

## 门禁维护规则

仓库的 8 处自动门禁配置（[.oxlintrc.json](.oxlintrc.json)、[.oxfmtrc.json](.oxfmtrc.json)、[tsconfig.json](tsconfig.json)、[check-style-gates.mjs](scripts/check-style-gates.mjs)、[check-arch-gates.mjs](scripts/check-arch-gates.mjs)、[knip.json](knip.json)、[check-test-hygiene.mjs](scripts/check-test-hygiene.mjs) 及 `internal/platform` 的 `TestModuleDependencies` / [hygiene_test.go](internal/testkit/hygiene_test.go)）遵循统一维护边界：

- **日常功能开发与缺陷修复**：门禁报错一律通过重构业务代码、提炼共享组件至 `src/components/shared/`、下沉纯工具至 `src/lib/` 或删除死代码解决；严禁通过新增白名单、豁免列表、基线条目、`ignoreIssues` 或关闭规则来绕过检查
- **允许调整门禁边界的唯一场景**：新增独立业务领域包（如 Go `internal/<new-domain>/` 或前端新顶层装配壳）、引入新的基础设施层或调整仓库级工具链契约，且须在同一次变更中同步更新本文件与对应架构文档说明原因
