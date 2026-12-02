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

名称去除首尾空白后不能为空。视口坐标必须有限，`zoom` 必须大于 0

`Project` 的 `node_count`、`asset_count`、`cover_media_url` 和 `cover_media_kind` 由 [node](../node/README.md) 的 `ProjectSummariesWithNodeOrder` 填充。project 模块批量读取 `canvas_nodes` 的 `z_index` 与 `rowid` 顺序并随请求传入；未执行 `CanvasMigrations` 时传入空顺序，节点模块按 `nodes` 存储顺序选择封面。`ListProjects` 使用批量查询。未通过 `AttachNodes` 接入节点模块时这些字段保持零值。`CreateProject`、`RenameProject` 和 `UpdateViewport` 通过 `GetProject` 返回同样的摘要

每次成功写入后发布 `platform.ProjectResource` 变化，`Kind` 分别为 `created`、`renamed` 和 `viewport-updated`。失败写入不发布变化

## 项目删除

`RegisterTaskChecker` 注册实现 `NonTerminalTaskChecker` 的模块。`DeleteProject` 在 `Store.WithWrite` 内先确认项目存在，再按注册顺序调用任务检查器；任一检查器返回错误时原样返回，发现未终结任务时返回 `ErrProjectHasActiveTasks`

`RegisterCleanupHook` 注册实现 `ProjectCleanupHook` 的模块；`ProjectCleanupFunc` 把 `func(context.Context, string) (ProjectCleanup, error)` 适配为该接口。任务检查通过后，`DeleteProject` 校验 `AttachNodes` 已注入 `nodes` 服务；缺失时在构造任何清理语句或写入之前返回 `project: nodes service is not attached`。随后它通过 [node](../node/README.md) 的 `DeleteProjectStatements` 取得 `DELETE FROM nodes WHERE project_id=?`，按 `canvas_nodes`、`nodes`、各注册钩子、`projects` 顺序组装并在单次事务内提交。任一钩子构造失败时整批不提交，也不执行 `PostCommit`。`ProjectExists` 供素材模块通过 `RegisterProjectChecker` 在写锁作用域内校验项目是否存在

钩子可返回提交后回调，用于复核并回收显式持有者归零的 `Blob`。提交成功后，`DeleteProject` 仍在外层写作用域内按注册顺序执行全部 `PostCommit`，并用 `errors.Join` 汇总错误；之后发布一次 `platform.ProjectResource` 的 `deleted` 变化并返回汇总错误。`PostCommit` 错误不会回滚已提交删除或阻止该通知

## 装配

执行 `Migrations()` 与 `CanvasMigrations()` 后，通过 `New(store, changes)` 构造服务，并通过 `AttachNodes(nodes)` 注入 [node](../node/README.md) 服务。应用装配入口注册 generation 任务检查器与 generation、library、asset 清理钩子，再以 `Projects` 名称绑定服务；当前初始化、装配与绑定顺序见 [app_assembly.go](../../app_assembly.go)、[bindings.go](../../bindings.go) 与 [main.go](../../main.go)

## 持久化与退出

项目记录和视口在 SQLite 事务提交后才返回成功。关闭数据库后重新打开同一路径可以恢复记录和视口

应用退出协调器停止写入后，创建、重命名和视口更新返回 `platform.ErrWritesStopped`

## 验证

```sh
CGO_ENABLED=0 go test ./internal/project
```

模块测试使用真实临时 SQLite 数据库，覆盖创建、重命名、列表、视口更新、关闭重开、退出拒绝写入，以及 `DeleteProject` 的缺失项目、任务检查顺序、缺失 `AttachNodes`、语句与 `PostCommit` 顺序、`errors.Join` 和 `deleted` 通知

跨模块删除与资源库复用生命周期由应用装配级测试验证，覆盖完整删除、SQL 顺序、事务回滚、`PostCommit` 隔离、重启清理与画布节点批量删除入口

## 画布节点

执行 `CanvasMigrations()` 后通过 `AttachNodes` 接入 [node](../node/README.md) 模块。迁移版本 6 创建 `canvas_nodes` 与 `(project_id, z_index)` 索引

`GetCanvas` 返回项目视口与全部节点布局、类型、固定状态、当前素材、媒体展示信息、草稿素材引用及节点引用，完整正文与草稿详情通过 `Nodes.getNode` 按需读取。图片节点的 `media` 包含回环预览 URL、实际宽高与 `has_metadata`，界面据此按内容比例展示并提供生成信息入口。节点布局按 `z_index` 升序排列，同值时按 `rowid` 升序排列。画布节点参考候选直接由该读模型提供：按返回顺序筛选非文本且具备 `current_asset_id` 的节点，直接消费 `type`、`current_asset_id` 与 `media`，无需逐节点读取素材

`CreateCanvasNode` 创建节点与布局，初始布局尺寸为 `224×126`，并在写事务作用域内分配递增的 `z_index`，使新节点位于当前项目已有节点之上。`UpdateNodePositions` 在拖动结束时批量保存位置与 `z_index`。事务提交后发布 `canvas-layout` 资源的 `updated` 通知，`id` 为项目 ID，`layout.node_ids` 为已更新的节点 ID。`GetCanvasPositions` 只读取该项目下指定节点的坐标与层级，忽略已删除或不属于该项目的节点

`CreateCanvasNodeFromLibraryItem` 从已授权的资源库媒体条目创建媒体节点，经 node 模块取用已由 [library](../library/README.md#素材条目) 授权的媒体条目并复用共享 `Blob`；目标项目中没有该 `blob_id` 的素材时登记新的 `ProjectAsset`，已有则直接复用且不复制物理文件。`CreateCanvasNodeWithText` 创建带正文的文本节点。两者都通过 node 模块的准备方法组合素材、节点与 `canvas_nodes` 语句，并在同一写作用域提交；提交后按需发布 `AssetResource` 的 `created`，并发布 `canvas-updated` 与 `NodeResource` 的 `created`

创建、批量删除和恢复将 node 语句与布局语句组合成同一次 `store.Transaction`，成功后发布节点通知与 `canvas-updated` 项目通知。位置与叠放层级保存成功后发布 `canvas-updated` 项目通知

`DeleteCanvasSelection` 在同一写作用域内校验并读取待删节点的 `canvas_nodes` 几何布局，调用 [node](../node/README.md#生成任务与锁) 的 `DeleteSelectionStatements` 复用 generation 未终结任务 batch guard，任一目标节点有任务时整批失败并保持节点与布局。通过后它把布局删除、节点与版本删除、下游 `node_config` 修复以及选中连线删除合并到单次事务，成功后发布 `canvas-updated`、被删节点的 `deleted` 与受影响下游的 `updated` 通知，并返回包含布局、节点、版本与连线的 `RestoreCanvasSnapshot`。`DeleteCanvasNodes` 委托该入口并丢弃快照

`RestoreCanvasNodes` 在写作用域内调用 node 的 `RestoreNodesStatements`，只把 `restored_node_ids` 中的节点写回布局；纯媒体全删等被拒绝的节点保持跳过。成功后仅对实际恢复节点发布 `restored`、对实际更新的存活下游发布 `updated`，并发布 `canvas-updated`

公开契约见 [canvas.go](canvas.go)，集成验证见 [canvas_test.go](canvas_test.go)

画布连线从节点摘要的 `node_references` 派生，引用事实与操作由 [node](../node/README.md#节点引用) 维护。`DeleteCanvasSelection` 在删除节点的事务中同时清理关联引用并返回引用快照；`RestoreCanvasNodes` 只恢复两端均存活的连线，并把缺失槽位合入存活下游草稿
