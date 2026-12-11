# project

`project` 管理本地项目记录与画布视口，表结构由本模块维护，数据库连接、迁移和写事务由 [`internal/platform`](../platform/README.md) 提供

## 公开操作

| 操作 | 行为 |
| --- | --- |
| `CreateProject(ctx, name)` | 创建项目并返回默认视口 `{x: 0, y: 0, zoom: 1}` |
| `RenameProject(ctx, id, name)` | 更新项目名称并返回当前记录 |
| `ListProjects(ctx)` | 按最近更新时间倒序返回项目 |
| `GetProject(ctx, id)` | 读取单个项目 |
| `UpdateViewport(ctx, id, Viewport)` | 保存画布平移与缩放 |
| `DeleteProject(ctx, id)` | 校验未终结任务后级联删除项目记录 |
| `ProjectExists(ctx, id)` | 查询项目记录是否存在，供素材写入校验使用 |

名称去除首尾空白后不能为空。视口坐标必须有限，`zoom` 必须大于 0

`Project` 的 `node_count`、`asset_count`、`cover_media_url` 和 `cover_media_kind` 由 [node](../node/README.md) 的 `ProjectSummariesWithNodeOrder` 填充。project 模块批量读取 `canvas_nodes` 的 `z_index` 与 `rowid` 顺序并随请求传入；未执行 `CanvasMigrations` 时传入空顺序，节点模块按 `nodes` 存储顺序选择封面。`ListProjects` 使用批量查询。构造服务时若未传入节点模块，这些字段保持零值。`CreateProject` 和 `RenameProject` 通过 `GetProject` 返回同样的摘要，`UpdateViewport` 仅返回持久化后的项目行与视口（摘要字段保持零值）

每次成功写入后发布 `platform.ProjectResource` 变化，`Kind` 分别为 `created`、`renamed` 和 `viewport-updated`。失败写入不发布变化

## 项目删除

`DeleteProject` 在 `Store.WithWrite` 内先确认项目存在，再查询 [generation](../generation/README.md#任务引擎) 是否有该项目的未终结任务。查询失败时返回查询错误，存在未终结任务时返回 `ErrProjectHasActiveTasks`

任务检查通过后，应用装配层提供生成、资源库和素材的清理计划，项目模块组合节点删除语句与该计划，按 `canvas_nodes`、节点、生成版本与任务、项目资源库、项目素材、项目记录的顺序组装语句，在单次事务内提交。构造语句或提交失败时，项目保留原状

提交成功后，项目模块在同一写作用域内执行清理计划的回收步骤，先回收项目资源库的候选 Blob，再回收项目素材的候选 Blob。两批回收各自检查持有者，任一批失败时另一批仍会执行。两批回收结束后发布一次 `platform.ProjectResource` 的 `deleted` 变化并返回汇总错误。已提交的项目删除以数据库记录和通知为准

## 装配

执行 `Migrations()` 与 `CanvasMigrations()` 后，通过 `New(store, changes, deps)` 构造服务，`deps` 提供节点服务，以及由应用装配层提供的 `Deletion` 实现。该实现负责查询未终结任务、生成清理计划及回收两批 Blob。应用以 `Projects` 名称发布 IPC 接口。见 [app_assembly.go](../../app_assembly.go)、[bindings.go](../../bindings.go) 与 [main.go](../../main.go)

## 持久化与退出

项目记录和视口在 SQLite 事务提交后才返回成功。关闭数据库后重新打开同一路径可以恢复记录和视口

应用退出协调器停止写入后，创建、重命名和视口更新返回 `platform.ErrWritesStopped`

## 验证

```sh
CGO_ENABLED=0 go test ./internal/project
```

模块测试使用真实临时 SQLite 数据库，覆盖创建、重命名、列表、视口更新、关闭重开、退出拒绝写入，以及 `DeleteProject` 的缺失项目、任务检查顺序、缺失节点服务、写入前失败和通知行为

跨模块删除与资源库复用生命周期由应用装配级测试验证，覆盖完整删除、SQL 顺序、事务回滚、两批回收的失败隔离及错误汇总、重启清理与画布节点批量删除入口

## 画布节点

执行 `CanvasMigrations()` 后构造项目服务时接入 [node](../node/README.md) 模块。迁移版本 6 创建 `canvas_nodes` 与 `(project_id, z_index)` 索引

`GetCanvas` 返回项目视口与全部节点布局、类型、名称、自动命名标记、固定状态、当前素材、媒体展示信息、配置素材引用及节点引用，完整正文与配置详情通过 `Nodes.GetNode` 按需读取。图片节点的 `media` 包含回环预览 URL、实际宽高与 `has_metadata`，界面据此按内容比例展示并提供生成信息入口。节点布局按 `z_index` 升序排列，同值时按 `rowid` 升序排列。画布节点参考候选消费该读模型：非文本且具备 `current_asset_id` 的媒体节点直接使用 `type`、`current_asset_id`、名称与 `media`，文本节点由前端按需调用 `Nodes.GetNode` 读取正文并仅保留非空候选，点选后经 `Nodes.AddPickerNodeReference` 建立节点引用

`CreateCanvasNode` 创建节点与布局，初始布局尺寸为 `224×126`，并在写事务作用域内分配递增的 `z_index` 与当前类型的最小未占用默认名称，使新节点位于当前项目已有节点之上。`CreateCanvasNodeFromAsset` 绑定已有项目素材并原子分配名称、内容与布局。`UpdateNodePositions` 在拖动结束时批量保存位置与 `z_index`。事务提交后发布 `canvas-layout` 资源的 `updated` 通知，`id` 为项目 ID，`layout.node_ids` 为已更新的节点 ID。`GetCanvasPositions` 只读取该项目下指定节点的坐标与层级，忽略已删除或不属于该项目的节点

`CreateCanvasNodeFromLibraryItem` 从已授权的资源库媒体条目创建媒体节点，经 node 模块取用已由 [library](../library/README.md#素材条目) 授权的媒体条目并复用共享 `Blob`；目标项目中没有该 `blob_id` 的素材时登记新的 `ProjectAsset`，已有则直接复用且不复制物理文件，节点名称按 [node 素材命名规则](../node/README.md#节点名称与自动命名) 从当前资源库条目名分配。`CreateCanvasNodeFromLibraryTextItem` 从已授权文本条目创建带正文的文本节点并沿用条目名称。`CreateCanvasNodeWithText` 为普通文本正文创建机械默认名称。三种入口都通过 node 模块的准备方法组合素材、节点与 `canvas_nodes` 语句，并在同一写作用域提交；提交后按需发布 `AssetResource` 的 `created`，并发布 `canvas-updated` 与 `NodeResource` 的 `created`

`CreateCanvasNodeFromMediaFile` 与 `CreateCanvasNodeFromMediaReader` 分别从本地路径和流式上传取得媒体：先经 node 的 `PrepareMediaFromFile`/`PrepareMediaFromReader` 准备受管文件与素材语句，再在写作用域内与节点、`canvas_nodes` 语句合并为单次事务提交，提交后移交受管文件所有权，失败时释放尚未提交的文件。`CreateCanvasNodeFromSavedPrompt` 经 node 的 `PrepareNodeFromSavedPromptStatements` 在单次事务内创建节点、配置配方与提示词附件素材。两者提交后都先按需发布 `AssetResource` 的 `created`，再发布 `canvas-updated` 与 `NodeResource` 的 `created`；媒体入口的 `AssetResource` 标识为新建素材，提示词入口按附件素材创建顺序逐个发布

创建、批量删除和恢复将 node 语句与布局语句组合成同一次 `store.Transaction`，成功后发布节点通知与 `canvas-updated` 项目通知。删除快照携带节点名称与自动命名标记，恢复语句原样写回；撤销允许与删除后新建的节点重名

`DeleteCanvasSelection` 在同一写作用域内校验并读取待删节点的 `canvas_nodes` 几何布局，调用 [node](../node/README.md#生成任务与锁) 的 `DeleteSelectionStatements` 复用 generation 未终结任务 batch guard，任一目标节点有任务时整批失败并保持节点与布局。通过后它把布局删除、节点与版本删除、下游 `node_config` 修复以及选中连线删除合并到单次事务，成功后发布 `canvas-updated`、被删节点的 `deleted` 与受影响下游的 `updated` 通知，并返回包含布局、节点、版本与连线的 `RestoreCanvasSnapshot`。`DeleteCanvasNodes` 委托该入口并丢弃快照

`RestoreCanvasNodes` 在写作用域内调用 node 的 `RestoreNodesStatements`，只把 `restored_node_ids` 中的节点写回布局；纯媒体全删等被拒绝的节点保持跳过。成功后仅对实际恢复节点发布 `restored`、对实际更新的存活下游发布 `updated`，并发布 `canvas-updated`

公开契约见 [canvas.go](canvas.go)，集成验证见 [canvas_test.go](canvas_test.go)

画布连线从节点摘要的 `node_references` 派生，引用事实与操作由 [node](../node/README.md#节点引用) 维护。`DeleteCanvasSelection` 在删除节点的事务中同时清理关联引用并返回引用快照；`RestoreCanvasNodes` 只恢复两端均存活的连线，并把缺失槽位合入存活下游配置
