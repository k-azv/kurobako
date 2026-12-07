# 代码结构与接口规范

本文件定义 Kurobako 仓库的代码结构、接口设计与并发可维护性标准，作为日常实现与 `code-review` 的共同依据

## 定位与分工

语法正确性、类型检查、复杂度阈值与代码格式化由工具自动强制执行，具体配置以 [.oxlintrc.json](.oxlintrc.json)、[.oxfmtrc.json](.oxfmtrc.json)、[tsconfig.json](tsconfig.json) 与 [package.json](package.json) 中的 `bun run check` 为准，本文件不重复维护工具规则清单；源码注释与文档分工的通用约定见 [AGENTS.md](AGENTS.md)

## 接口设计与回调约束

- 优先使用具名方法、显式联合类型与 `switch` 分发（参考 [taskState.ts](src/lib/taskState.ts) 与 [playbackVolume.ts](src/features/media/playbackVolume.ts)），不要为了泛化将多个独立业务动作压缩为接收通用 `execute` 或 `plan` 回调的单一入口
- 单个公开方法不得堆叠多个可选行为或生命周期钩子回调；需要不同策略时应拆分为具名方法或独立策略类型
- 禁止多层嵌套回调包装：接收回调的方法内部不得再层层构造闭包并转交给另一层回调包装执行
- 串行队列、锁、屏障等并发原语应封装为独立小模块，不在业务类中重复手写 `.then()` 链或 `new Promise` 延迟解析样板

## 模块职责与增量演化

- 单文件、单类、单组件承担单一明确职责；当同一模块同时管理状态存储、撤销历史、上传追踪或异步队列等正交职责时，应拆分为独立协作者，不得将大量字段平铺在单一类中
- 增量新增需求时应优先调整模块结构与接口边界，不得通过持续向既有大类追加标志位、手工计数器或可选参数维持原有结构
- 同一状态保留单一真相源；例如通过比较已确认序号与最新编辑序号判断是否存在未保存变更，不并存多份易漂移的布尔值、计数器与集合

## TypeScript 与 React 边界

- React 组件 Props 超过 3 个字段时，应定义为具名 `interface` 或 `type`，不全部内联在函数参数签名中
- 对接 `useSyncExternalStore` 的外部状态 `getSnapshot` 在状态未变更时必须返回稳定引用，避免每次读取分配新对象
- 将局部弹层、表单或控制器提升为顶层共享实例时，须按调用来源隔离未保存状态，并在来源组件卸载或视图切换时自动收起实例并丢弃过期回调

## Go 后端与 IPC 绑定

- 编写或更新 `bindings.go` 契约注释时，须逐项核对下游 Service 实现的输入规范化范围、空目标默认值、失败清理对象与提交后后置步骤错误边界
- 表驱动或规格表收敛后，被调用的构造函数须消费传入的键或 ID，不得忽略入参并在函数体内硬编码同一字面量

## 注释与并发不变量

- 源码注释原则以 [AGENTS.md](AGENTS.md#注释与接口契约) 为权威；凡涉及异步排队、竞态屏障、序号或纪元判断、重试回滚状态机及平台特定绕行（如 WebKitGTK 行为）的代码，必须附简明注释说明不变量、时序前提与所有权，作为代码审查必查项
- 异步屏障等待应使用 `while` 循环复检前置条件，不在可能重入或并发重置的状态上只做单次 `if` 等待

## 测试结构与工程约束

仓库测试划分为三层，各自承担明确边界，禁止在高层重复穷举底层已覆盖的排列组合；核心业务不变量抽检清单见 [docs/agents/test-invariants.md](docs/agents/test-invariants.md)，测试命名、禁用反模式、硬睡眠与单文件行数门禁由 `bun run check:tests`、[.oxlintrc.json](.oxlintrc.json) 与 [hygiene_test.go](internal/testkit/hygiene_test.go) 自动强制执行：

- **Go 服务与存储层（`internal/*_test.go`）**：验证 SQLite 迁移、事务原子性、服务契约、并发状态机、HTTP 驱动适配与回环守卫；共用 [internal/testkit](internal/testkit/) 提供的 `OpenStore`、`NewMediaServer`、`NewChanges`、`MiniMaxFakeServer`、`Eventually` 与媒体夹具；测试及辅助函数须使用 `t.Helper()`、`t.Cleanup()` 自动回收资源，禁止对关键写操作静默 `_ =` / `_, _ =` 吞错，不修改进程级全局状态的测试启用 `t.Parallel()`（串行测试须标注 `// serial:` 说明原因）
- **前端状态与组件层（`tests/*.test.{ts,tsx}`）**：验证纯 TypeScript 状态机、协调器、Hook、组件交互、配额/校验边界与无障碍属性；通过 [bunfig.toml](bunfig.toml) 预加载 [tests/setup.ts](tests/setup.ts)（注册 Happy-DOM、挂载 `nodejs.util.inspect.custom` 单行摘要防止循环 DOM/React Fiber 展开阻塞、收敛 Happy-DOM `Element.prototype.animate` 异常并在 `afterEach` 重置 DOM 与存储），复用 [tests/helpers/](tests/helpers/)（`dom.ts`、`factories.ts`、`coordinators.ts`、`draftController.ts`）构建夹具与渲染；测试代码类型检查纳入 [tsconfig.test.json](tsconfig.test.json)（随 `bun run typecheck` 执行）
- **无头桌面 E2E 层（`scripts/e2e/suites/*.py`）**：只验证 Go/Bun 无法替代的真实 Linux GTK/WebKitGTK 渲染、MyGo IPC 序列化、单实例进程锁与退出屏障、D-Bus 托盘、PipeWire 音视频解码播放、GSettings/RemoteDesktop 可信输入及生产装配链路；套件按业务能力域命名并归入 [scripts/e2e/suites/](scripts/e2e/suites/)，复用 [scripts/e2e/](scripts/e2e/) 基座并由 [scripts/run_e2e.py](scripts/run_e2e.py) 统一调度，禁止以阶段 Ticket 编号命名脚本或跨套件动态导入耦合

## 静态检查与代码审查

- `bun run lint` 扫描仓库中的手写 JavaScript 和 TypeScript。MyGo 生成的 [src/mygo.ts](src/mygo.ts) 由生成器维护，Oxlint 的规则和模块依赖约束由 [.oxlintrc.json](.oxlintrc.json) 定义
- 完成复杂功能或跨模块改动后，应独立执行一次 `code-review`，清理增量实现阶段遗留的临时钩子与冗余状态
