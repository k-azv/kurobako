# 代码结构与接口规范

本文件定义 Kurobako 的架构、接口设计与并发可维护性标准，作为实现与 `code-review` 的共同依据

## 定位与分工

语法、类型、复杂度、格式化、样式、导入边界、测试卫生与死代码由工具自动守卫，以 [package.json](package.json) 的 `bun run check`、`bun run check:reachability`（桌面 IPC 前端引用与 Go 全程序生产可达性，随 `bun run verify:full` 与 CI 强制执行，零白名单）及各配置文件为准；本文件只记录工具无法强制的架构与设计标准；源码注释原则见 [AGENTS.md](AGENTS.md#注释与接口契约)

## 架构与状态边界

- **后端唯一业务权威**：领域规则、状态机、生成配置校验（内嵌 `evaluated` 求值视图，任务操作由后端投影 `AllowedActions`）、`pending` 上传生命周期、后台任务队列（新任务操作通过注册接入而不改调度引擎或任务列表 UI 特化分支，不在跨模块重复业务参数校验）、统一撤销栈（[internal/undo](internal/undo/doc.go)）与持久化由 Go `internal/<domain>/` 维护；前端不维护独立业务状态机或第二套项目级撤销栈
- **控制面与 CLI 包边界**：本机控制通道与 CLI 严格拆分——`internal/controlwire` 与 `internal/cliinstall` 零内部业务包依赖且零 GUI 传递依赖（`platform` 单向依赖 `controlwire`：`platform -> controlwire`）；`internal/control` 托管桌面进程内回环 HTTP/JSON 控制服务，可依赖 `internal/app` 等业务包与 `controlwire`，禁止直接导入 `github.com/egoist/mygo`、`locales`、`internal/cli` 或具体供应商实现包；`internal/cli` 仅依赖 `controlwire` 与标准库，`cmd/cli`（Windows 伴生控制台入口）仅依赖 `cli`、`cliinstall` 与 `controlwire`；`cmd/kurobako` 承担桌面原生壳、IPC 绑定与生产装配入口。零 GUI 传递依赖与包依赖方向由 [deps_test.go](internal/platform/deps_test.go) 的 `TestNoTransitiveMyGo` 与 `TestModuleDependencies` 守卫
- **前端状态分层**：TanStack Query（[queries.ts](src/api/queries.ts)）管服务端读模型与 `resourceChanged` 失效重读，事件流与服务端列表快照合并时以最新服务端快照为权威（仅保留快照请求发出后才新收到的在途序号更新）；前端仅自治三类高频或未提交状态——① 纯界面瞬态与模态内未提交草稿（选择、悬停、视口、播放进度、模态内未提交笔迹），② [canvasStore.ts](src/features/canvas/canvasStore.ts) 画布拖拽帧零 IPC 瞬态叠层与 [useEntityWriter.ts](src/api/useEntityWriter.ts) 防抖串行落盘缓冲，③ 高频拖动/输入时的零 IPC 即时预览与前置边界反馈（凡涉及媒体属性或产出预估，须与后端执行层消费后端探测的同一权威字段并保持口径一致）
- **前端事件边界**：`resourceChanged`、高频 `textStream`、`batchExportProgress` 与 `taskProgress` 仅经 [events.ts](src/api/events.ts) 受控暴露，`check-arch-gates.mjs` 禁止 `src/api/` 之外直接访问或订阅原始事件；`textStream` 消费统一经 [textStream.ts](src/api/textStream.ts) 完成先订阅缓冲、`AttachTextTaskStream` 快照与升序回放、跳号幂等重调自愈，终态 `closed` 后立即释放思考状态并以数据库正文为准
- **内聚优先**：不为满足短行数拆出单处调用的薄转发文件，按业务内聚保留完整模块以减少阅读跳转
- **前后端本地化边界**：遵循 [ADR 0010](docs/adr/0010-localize-business-contracts-at-frontend-boundary.md)，Go 侧仅桌面原生壳与 `internal/node` 冻结命名导入生成目录包；前端仅 [src/lib/i18n.ts](src/lib/i18n.ts) 可导入 `mygo-runtime` 语言符号与 `src/locales.ts` 运行时值，界面语言、消息快照与文档 `lang`/`dir` 统一由其响应式入口导出，格式化统一使用 [src/lib/formatters.ts](src/lib/formatters.ts)，目录与供应商反馈标签统一使用 [src/lib/catalogLabels.ts](src/lib/catalogLabels.ts)，结构化校验、槽位与准入问题统一使用 [src/lib/validationMessages.ts](src/lib/validationMessages.ts)，跨 IPC/HTTP 的 `AppError` 载荷与领域状态判定统一经 [src/lib/errorMessages.ts](src/lib/errorMessages.ts) 按稳定错误码解码与渲染，禁止字符串正则或中文字面过滤兜底，生成产物 `locales/catalog_gen.go` 与 `src/locales.ts` 不得手改
- **i18n 目录门禁**：`en` 源语言与 `zh-Hans` 目标语言目录随源码维护，修改后执行 `bun run generate` 同步 Go/TypeScript 访问器；`bun run check:i18n` 校验必需目标目录文件齐全并运行 `mygo i18n check` 要求零错误零警告，`en-XA` 伪本地化仅用于开发验收，不得写入目录文件

## 接口设计与回调约束

- 优先用具名方法、显式联合类型与 `switch` 分发（参考 [taskState.ts](src/lib/taskState.ts)、[playbackVolume.ts](src/components/shared/playbackVolume.ts)），不将多个独立业务动作压缩为泛化 `execute`/`plan` 回调；针对联合类型在多处使用显式 `switch` 分发是有意设计，审查时不得按 `Repeated Switches` 异味打回
- 单个公开方法不堆叠多个可选钩子回调；不同策略拆分为具名方法或独立策略类型
- 禁止多层嵌套回调包装：接收回调的方法内部不再层层构造闭包并转交另一层包装
- 串行队列、锁、屏障等并发原语封装为独立小模块（如 [asyncQueue.ts](src/lib/asyncQueue.ts) 的 `SerialQueue`），不在业务模块手写 `.then()` 链或 `new Promise` 样板

## 模块职责与增量演化

- 单文件、单类、单组件承担单一职责；正交原语独立成小模块，不平铺进巨型组件，也不制造单调透传层
- 增量需求优先调整模块结构与接口边界，不靠持续追加标志位、手工计数器或可选参数维持旧结构
- 同一状态保留单一真相源（如比较已确认序号与最新编辑序号，不并存多份易漂移的布尔值与计数器）
- 持久化到本地的 JSON 配置文件与外部目录缓存均须携带 `schema_version` 并在加载时强校验，版本缺失或不匹配直接判定无效并走回退或重建路径，避免版本升级后被旧结构缓存静默污染
- 未公开发布前零历史兼容：审查 diff 时凡出现面向旧版本的兼容垫片、旧文件启动自动清扫分支或无意义新增 SQLite `Migration` 版本号，一律要求删除或原地改写当前建表 SQL

## TypeScript、React 与 Go 约束

- React Props 超过 3 个字段时定义为具名 `interface`/`type`
- `useSyncExternalStore` 的 `getSnapshot` 在状态未变更时必须返回稳定引用
- 提升为顶层共享实例的弹层/表单/控制器，须按来源隔离未保存状态，并在来源卸载或视图切换时自动收起并丢弃过期回调
- 同源多模式媒体编辑器须由宿主层持久持有 `<video>`/`<audio>` 与 `registerMediaConsumer`，切换模式复用同一媒体管线而不销毁重建
- 会话级后台预热与用户显式请求须共享单一状态机，在途预热若已被用户切入消费，失败后须进入错误重试态而非静默归零
- Go 领域包在 `doc.go` 说明包职责、核心不变量与公开入口，并将纯业务规则与 SQLite 事务编排分层组织
- 新增 SQLite 部分索引（`WHERE ...`）或有界历史读模型时，所属包测试须对完整生产 SQL 执行 `EXPLAIN QUERY PLAN`，断言零全表 `SCAN` 且命中预期索引
- 表驱动/规格表收敛后，构造函数须消费传入的键或 ID，不得忽略入参并硬编码字面量
- 异步屏障等待使用 `while` 循环复检前置条件，不在可重入状态上只做单次 `if` 等待

## 三层测试分工与审查

三层各自守卫边界，禁止高层重复穷举底层组合，坚持高信号克制粒度——少写低价值细粒度单测，不为凑覆盖率构造低概率人为 edge case 或机械穷举无效参数组合，优先经公开入口用跨模块集成测试与核心 E2E 闭环守住真实可观察行为；不变量清单见 [docs/agents/test-invariants.md](docs/agents/test-invariants.md)，E2E 套件与隔离规则见 [scripts/README.md](scripts/README.md)：

- **Go（`internal/*_test.go`、`cmd/kurobako` 与 `cmd/cli`）**：单域契约归属对应 `internal/<domain>/`，跨模块无头装配集成测试归口 `internal/app/`（`internal/app` 仅做跨平台服务装配，不依赖桌面 GUI、本地化目录包或具体供应商实现包，由 [deps_test.go](internal/platform/deps_test.go) 守卫），`cmd/kurobako` 仅保留原生桌面壳、IPC 绑定与跨进程/信号真机集成测试，`cmd/cli` 仅保留无 GUI 伴生入口（零 `mygo` 传递依赖由 `TestNoTransitiveMyGo` 守卫）；优先经服务公开入口与契约套件覆盖存储、事务、防漂移出站载荷、撤销、异常恢复与真实高危并发状态机
- **Bun（`tests/*.test.{ts,tsx}`）**：严格克制，只保留真正具备状态复杂度的核心集成测试（如流式衔接、草稿/表单核心状态流、前端协调器与关键无障碍行为），不为静态渲染、简单禁用态或细碎分支编写低价值组件单测；审查前端测试时要求验证真实可观察状态与交互，打回仅断言静态文案常量或塞入脱离真实组件的假交互测试
- **Linux 无头桌面 E2E（`scripts/e2e/suites/*.py`）**：只测真实 GTK/WebKitGTK、MyGo IPC、单实例锁与退出屏障、PipeWire 音视频、GSettings/RemoteDesktop、生产装配链路与 `en`/`zh-Hans`/`en-XA` 多语言启动和布局验收
- 涉及前端界面、交互或文案的改动，代码与视觉审查须同步对照 [DESIGN.md](DESIGN.md) 核验意符自解释、系统状态可见性、最小惊讶、一致性与渐进式披露原则
- 涉及第三方模型协议或外部目录（如 `models.dev`）解析时，设计与审查前须核对最新一手官方文档或真实响应样本，不以模型内置记忆为准；协议元信息（如 `EndpointPath`）须与真实出站请求路径一致并由 Conformance 守卫
- 复杂功能或跨模块改动完成后，独立执行一次 `code-review`
- 审查新增或修改的平台绕行、FFI 调用、环境变量兜底与防御性判断时，缺少"移除后的具体可观察故障"说明直接打回；清理冗余注释时不得误删既有绕行的故障后果说明

## 门禁维护原则

- **日常开发与缺陷修复**：门禁报错一律通过重构业务代码、提炼共享组件至 `src/components/shared/`、下沉纯工具至 `src/lib/`、按域归置样式至 `src/styles/`（`ui-primitives.css` 仅保留共享原语，`viewer.css` 与 `editors.css` 分别承载查看器与媒体编辑器）或删除死代码解决；严禁新增白名单、豁免列表、基线条目、`ignoreIssues` 或关闭规则绕过检查
- **门禁变更验证**：新增或调整静态与物理 DOM 门禁须经历史真实故障快照回测、当前代码零误报与信息隔离独立黑盒红队盲测通过后再合入
- **允许调整门禁边界的唯一场景**：新增独立业务领域包、引入新的基础设施层或调整仓库级工具链契约，且须在同一次变更中同步更新本文件与对应架构文档说明原因
