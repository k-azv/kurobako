# project

`project` 管理本地项目记录与画布视口，表结构由本模块维护，数据库连接、迁移与写事务由 [`internal/platform`](../platform/README.md) 提供

## 公开操作

| 操作 | 行为 |
| --- | --- |
| `CreateProject(ctx, name)` | 创建项目并返回默认视口 `{x: 0, y: 0, zoom: 1}` |
| `RenameProject(ctx, id, name)` | 更新名称并返回当前记录 |
| `DuplicateProject(ctx, id, copySuffix)` | 在单事务内复制项目及其画布、素材、版本、节点配置、连线与项目资源库 |
| `ListProjects(ctx)` | 按置顶优先、最近更新时间倒序、`id` 升序返回 |
| `GetProject(ctx, id)` | 读取单个项目 |
| `SetProjectPinned(ctx, id, pinned)` | 写入当前毫秒 `pinned_at` 或清空为 `NULL`，不刷新 `updated_at`；不存在返回 `ErrProjectNotFound` |
| `UpdateViewport(ctx, id, Viewport)` | 保存画布平移与缩放，不刷新 `updated_at` |
| `DeleteProject(ctx, id)` | 校验未终结云端与本地任务后级联删除（含显式清理 `canvas_groups` 与项目剪贴板快照） |
| `CommitDerivedMediaNode(ctx, req)` | 在单次写事务内实时执行右侧网格避让并原子落盘异步衍生媒体资产、节点、可选引用连线与画布布局（绕过撤销栈） |
| `ResolveDerivedSourceBounds(ctx, projectID, nodeID)` | 在调用方 `Store.WithWrite` 内读取并归一化源节点显示边界，供提交前冻结落点边界 |
| `DeleteCanvasSelection` / `DeleteCreatedCanvasNode` / `DeleteCreatedCanvasNodes` | 原子删除画布选区、单个新建节点或整批粘贴副本，清理成员归零编组并捕获含受影响编组元数据的完整恢复快照 |
| `CreateCanvasGroup` / `UngroupCanvasGroup` | 创建单层自动包裹编组（支持重编组与同完整组幂等）或解散编组并保留全部成员节点 |
| `RenameCanvasGroup` / `RenameCanvasGroupCaptured` / `RestoreCanvasGroupNameCaptured` | 更新编组名称（空串按默认前缀重分配自动名）或按撤销/重做快照恢复 `(name, name_is_auto)` |
| `UpdateCanvasGroupColor` / `UpdateCanvasGroupColorCaptured` | 按 6 档闭合语义色标键更新编组色标，非法值返回 `ErrInvalidCanvasGroupColor` |
| `MoveCanvasGroup` / `MoveCanvasGroupCaptured` | 单事务原子更新编组 `z_index` 与全部变化成员坐标及层级 |
| `AddNodesToGroup` / `RemoveNodesFromGroup` / `ApplyCanvasGroupMembership` | 单事务吸纳无编组自由节点（含规整坐标）或移出成员并清理空组，以及供撤销重做复用的受条件归属回放原语 |
| `CopyCanvasSelection(ctx, projectID, nodeIDs)` | 单条 `UNION ALL` SQL 原子冻结选区快照与被完整覆盖的编组至项目内存剪贴板，返回轻量令牌与包围盒摘要 |
| `PasteCanvasClipboard(ctx, projectID, token, copySuffix, placement)` | 校验有限落点与项目令牌，单事务原子创建副本并支持 `offset` 与存活集 `center` 居中 |
| `DuplicateCanvasSelection(ctx, projectID, nodeIDs, copySuffix, offsetX, offsetY)` | 单写作用域冻结源选区并复用粘贴核心落盘，不覆写内存剪贴板 |
| `ClearCanvasClipboard(projectID)` | 清空指定项目的内存画布剪贴板快照（`DeleteProject` 提交后自动调用） |
| `ProjectExists(ctx, id)` | 查询记录是否存在，供素材写入校验 |
| `GetBatchExportCandidates(ctx, projectID)` | 在 `Store.WithRead` 内用单条 `UNION ALL` SQL 原子快照返回画布节点与本项目就绪媒体候选（零写库） |
| `ExportProjectBatch(ctx, req, onProgress)` | 登记单活跃作业、校验目录与预期指纹、按请求序去重并顺序落盘，严守零 SQLite 写入与零撤销变更 |
| `CancelBatchExport(ctx, jobID)` | 取消当前匹配活跃作业，或在作业启动前记录有界提前取消标记（上限 64） |
| `CloseBatchExports()` / `BatchExportCloser()` | 幂等取消活跃作业并阻塞等待当前文件句柄与临时文件清理完毕 |

名称去除首尾空白后不能为空；视口坐标必须有限，`zoom` 必须大于 0。`Project` 返回 `created_at`、`updated_at`（毫秒 Unix 时间戳）、可空 `pinned_at`（未置顶为 `NULL` / 省略）与可空 `cover_thumbnail_url`；创建、重命名与产生实际写入的画布内容操作更新 `updated_at`，置顶切换与画布视口写入保持原时间。`projects` 表建索引 `projects_pinned_updated(pinned_at IS NOT NULL DESC, updated_at DESC, id ASC)` 支撑默认列表顺序。节点数、素材数、封面媒体与封面缩略图摘要由 [node](../node/README.md) 的 `ProjectSummariesWithNodeOrder` 填充，project 批量读取 `canvas_nodes` 的 `z_index` 与 `rowid` 顺序并随请求传入，未执行 `CanvasMigrations` 则传入空顺序。成功写入后发布 `platform.ProjectResource` 变化（置顶切换发布 `pinned` / `unpinned`），失败写入不发布

## 项目复制

`DuplicateProject` 在 `Store.WithWrite` 内确认源项目存在（缺失返回 `ErrProjectNotFound`），读取全部项目名称后在全部记录（含置顶项目）中精确去重生成 `<原名> <后缀>`、`<原名> <后缀> 2`… 名称总长按 UTF-16 码元上限 120 截断原名前缀且不劈裂字符或代理对，计数递增时按当前后缀重新计算前缀预算，最终名称落盘冻结。`copySuffix` 由调用方传入，桌面 IPC 绑定读取当前界面语言目录的 `projectsDuplicateSuffix`

复制语句由应用装配层的 `Duplication.PrepareClone` 与项目模块在写锁内组装为单次事务，装配顺序为 `assets` → `libraries`（返回 `designSheetIDMap`）→ `nodes`（传入素材与项目设定卡两份映射，全局设定卡保持原绑定），SQL 提交顺序为项目记录、就绪素材与单跳元数据、生成版本、节点与配置及连线、项目资源库（含项目设定卡）、画布编组（生成新组 ID 并保留名称、`name_is_auto`、`color` 与 `z_index`）、画布布局（映射克隆 `group_id`）。新项目保留源视口，`pinned_at` 清空，`created_at` 与 `updated_at` 取提交时刻；不复制 `generation_tasks` 与 `generation_task_inputs`，不阻断源项目未终结任务，不修改源项目与全局资源库，共享不可变 `Blob`。节点或配置引用未就绪素材、缺失版本/节点/文件夹等脏数据时整笔回滚且不发布通知；提交后重新读取项目并发布一次 `ProjectResource` 的 `created`

## 项目删除

`DeleteProject` 在 `Store.WithWrite` 内确认项目存在，再查询 [generation](../generation/README.md#任务引擎) 是否存在未终结任务（统一覆盖云端生成与本地衍生任务）；查询失败返回错误，存在返回 `ErrProjectHasActiveTasks`

检查通过后，应用装配层提供生成、资源库与素材的清理计划，项目模块组合节点删除语句与该计划，按 `canvas_nodes`、`canvas_groups`、节点、生成版本与任务、项目资源库、项目素材、项目记录的顺序在单次事务内提交；失败时项目保留原状。提交成功后，项目模块在同一写作用域内先回收项目资源库候选 Blob，再回收项目素材候选 Blob；两批回收各自检查持有者，任一批失败时另一批仍执行，结束后发布一次 `deleted` 并返回汇总错误

## 装配与生命周期

执行 `Migrations()` 与 `CanvasMigrations()` 后通过 `New(store, changes, deps)` 构造服务，`deps` 提供节点服务与应用装配层的 `Deletion`、`Duplication` 与 `BatchExport` 实现；应用以 `Projects` 名称发布 IPC 接口，装配见 [internal/app/assembly.go](../app/assembly.go)。项目记录与视口在事务提交后返回成功，关闭并重新打开同一路径可恢复；退出协调器停止写入后，创建、重命名、置顶切换、视口更新与项目复制返回 `platform.ErrWritesStopped`

## 批量导出

[batch_export.go](batch_export.go) 通过 `Dependencies.BatchExport` 接入 `asset.Service`（零导入 `asset`）。`GetBatchExportCandidates` 在单条 `UNION ALL` SQL 中同时读取项目存在性、`canvas_nodes`（文本经 `strings.TrimSpace` 过滤并附带正文 SHA-256 `text_hash` 与首行 `text_preview`）与 `project_assets`（仅 `ready` 且 `visibility='project'` 媒体，不含文本），并按画布 `z_index ASC, rowid ASC` 及素材 `created_at DESC, id ASC` 排序

`ExportProjectBatch` 先校验请求并原子登记唯一活跃作业（已有活跃作业返 `batch_export_busy`，并消费已记录的提前取消标记），再校验目标目录，随后在单条 SQL 快照中解析来源行；画布项强制核对 `expected_asset_id`（文本项含 `expected_text_hash`），缺失或不匹配均在去重前标记 `failed(export_source_changed)`。仅有效规划项按请求序以 `blob:<blob_id>` / `asset:<asset_id>` / `text:<asset_id>` 去重，退出读作用域后在当前调用栈顺序写盘并发送单调递增 `seq` 进度事件（`current_name` 为清洗后的目标文件名）；批量导出本身零数据库写入、不刷新 `updated_at`、不触碰撤销栈也不发布 `resourceChanged`，也不计入 `ActiveLocalTaskCount`。`BatchExportCloser` 与 `CloseBatchExports` 已同时接入 `QuitCoordinator`、`forceShutdownResources` 与 `Services.Close`

## 画布节点

执行 `CanvasMigrations()` 后接入 [node](../node/README.md) 模块；迁移版本 6 原地创建 `canvas_nodes`（含可空 `group_id` 列及 `(project_id, z_index)`、`(project_id, group_id)` 索引）与 `canvas_groups`（含 `(project_id, z_index ASC)` 索引）

`GetCanvas` 在单条 `UNION ALL` SQL 的同一已提交 WAL 快照内同时读取项目存在性、节点布局（含 `group_id`）与全部编组元数据（按 `z_index ASC, rowid ASC` 排序），杜绝并发取消编组或删除导致的跨查询撕裂读，正文与配置经 `Nodes.GetNode` 按需读取；布局按 `z_index` 升序、同值按 `rowid` 升序。全部建节点写入路径按节点类型写入默认持久化尺寸（`image`/`video` 为 `224×126`、`audio` 为 `224×64`、`text` 为 `224×0` 表示自适应高度），在写事务内分配递增 `z_index` 与最小未占用默认名称；`CreateCanvasNodeFromAsset` 绑定已有素材并原子分配名称、内容与布局；`UpdateNodePositions` 在写作用域内读取当前布局，仅对存在且坐标或层级实际变化的节点写库、追加一次项目时间更新并发布 `canvas-layout` 的 `updated`，空请求、无变化或未知节点不写库不通知也不推进 `updated_at`；`UpdateNodePositionsCaptured` 在同一写作用域内返回实际变化节点的提交前与提交后坐标（同一 ID 重复输入取最后值），`UpdateNodePositions` 委托该入口；`GetCanvasPositions` 只返回该项目存活节点的坐标与层级；`GetCanvasLayouts` 批量返回完整布局字段 `(id, x, y, width, height, z_index)` 供增量同步。`UpdateNodeLayout` 委托 `UpdateNodeLayoutCaptured` 在单一写作用域内校验有限数并按节点当前类型强校验边界（`image`/`video` 宽 `[160, 1200]` 且高 `> 0`、`audio` 宽 `[180, 1200]` 且高 `== 64`、`text` 宽 `[160, 1200]` 且高 `== 0` 或 `[126, 960]`，非法返回 `invalid_canvas_layout`），原子更新 `(x, y, width, height)` 且保持 `z_index` 不变，目标缺失或无变化时不写库不推进 `updated_at` 也不发事件；`RestoreNodeLayoutCaptured` 供撤销/重做调用，仅校验有限且 `width > 0 && height >= 0` 以兼容跨类型切换后的历史布局值回放

`CreateCanvasNodeFromLibraryItem`/`CreateCanvasNodeFromLibraryTextItem`/`CreateCanvasNodeWithText` 分别绑定资源库媒体条目、文本条目与普通正文：媒体条目复用共享 `Blob`，目标项目缺少该 `blob_id` 时登记新的 `ProjectAsset`，名称按 [node 素材命名规则](../node/README.md#节点名称与自动命名) 从条目名分配；文本条目沿用条目名，普通正文使用机械默认名称。`CreateCanvasNodeFromMediaFile`/`CreateCanvasNodeFromMediaReader` 从本地路径或流式上传准备受管媒体，提交成功后移交所有权，失败时释放未提交文件；`CreateCanvasNodeFromSavedPrompt` 应用已保存提示词配方；`CreateCanvasNodeFromVersion` 先校验有限画布坐标，再在单次写锁内调用 `node.PrepareNodeFromVersionStatements` 组合新节点、初始配置（若元数据有效）、顶层画布布局与一次项目 `updated_at` 更新并单事务提交，仅发布 `canvas-updated` 与新节点 `created`（不修改也不发布源节点或素材事件），返回包含 `node`、`config_restored`、`config_fallback_reason` 与跳过输入摘要的 `CreateCanvasNodeFromVersionResult`；`CreateDerivedImageNodeFromReader` 先校验项目、源节点、源素材 ID、有限画布坐标及衍生操作与参数，在写锁外调用 `node.PrepareImageMediaFromReader` 落临时 Blob 并用 `defer prepared.Release()` 保证失败零残留，再在单次写锁内调用 `node.PrepareDerivedImageNodeStatements` 组合新素材、衍生来源、新图片节点、默认配置、引用连线、默认画布尺寸顶层布局与一次项目 `updated_at` 更新单事务提交，仅发布 `AssetResource(newAssetID, "created")`、`canvas-updated` 与新节点 `created`（不修改也不发布源节点事件），返回 `CreateDerivedImageNodeResult{Node, SourceNodeID}`；`/upload/derived-image-node` 在应用层白名单仅放行 `image_crop` 与 `image_annotate`（`image_inpaint`、`image_angle` 及其他操作返回 `unsupported_derivation_operation`）；节点化 AI 图片编辑（`image_inpaint` 经 `/upload/image-inpaint-task`，`image_angle` 经 `Nodes.SubmitImageAngleTask`）由 `project.ResolveImageEditCanvasLayout` 计算右侧无重叠坐标并与 `node.PrepareImageEditNodeStatements` 及 `generation.SubmitTask` 单事务原子入队；`ExtractVideoFrameNode` 先校验必填字段、有限画布坐标与项目存在，在写锁外调用 `node.PrepareVideoFrameMedia` 同步抽帧并准备未提交 PNG 媒体（`defer prepared.Release()`），再在单次写锁内复核项目、分配顶层 `z_index`、调用 `node.PrepareVideoFrameNodeStatements` 组合新素材、衍生来源、新图片节点、默认配置、引用连线、默认画布尺寸布局与一次项目 `updated_at` 更新并单事务提交，仅发布 `AssetResource(newAssetID, "created")`、`canvas-updated` 与新节点 `created`，不发布源节点事件也不写 `generation_tasks`，返回 `CreateDerivedImageNodeResult{Node, SourceNodeID}`；`CommitDerivedMediaNode`（见 [derived_media.go](derived_media.go)）供后台异步本地转码任务（如 `video_trim`、`audio_fade`、`video_speed`、`video_mux_audio`、`video_overlay_text`、`video_overlay_watermark`）在单次写锁内读取最新 `canvas_nodes` 布局并按右侧网格避让（间距 `36px`/`24px`、每列最多 `6` 行，源节点存活时建普通引用连线，中途已删时按冻结 `SourceBounds` 无连线落位，未传有效边界则回退至最右节点外加 `36px`）组合 `node.PrepareDerivedMediaNodeStatements` 与单次项目 `updated_at` 更新，在紧邻事务提交前调用 `BeforeTransaction` 完成不可取消临界区仲裁，事务成功后才调用 `Prepared.Commit()` 并发布 `AssetResource`、`canvas-updated` 与 `NodeResource`，全程不依赖 `asset` 包且不触碰撤销栈；`CreateCanvasNodeWithReferences` 先校验有限画布坐标，再在单次写锁内调用 `node.PrepareNewNodeWithReferencesStatements` 组合新节点、兼容初始配置、全部存活入边、默认持久化尺寸与顶层 `z_index` 以及一次项目 `updated_at` 更新并单事务提交（不受源节点任务锁阻断，仅发布 `canvas-updated` 与新节点 `created`），返回 `CreateCanvasNodeWithReferencesResult{Node, ConnectedSourceIDs}`。所有入口经 node 准备方法组合素材、节点与布局语句，在同一写作用域单事务提交并追加一次项目 `updated_at` 更新，提交后按需发布 `AssetResource`、`canvas-updated` 与 `NodeResource` 通知

`DeleteCanvasSelection` 在写作用域内读取待删节点布局，调用 [node](../node/README.md#生成任务与锁) 的 `DeleteSelectionStatements` 复用未终结任务 batch guard，任一目标有任务时整批失败并保持节点与布局；通过后将布局、空编组清理、节点、版本、下游配置及选中连线删除合并到单次事务并追加一次项目时间更新，冻结全部被删成员所涉编组的完整元数据（无论是否当次归零解散）写入 `RestoreCanvasSnapshot.Groups`，成功后发布 `canvas-updated`、被删节点的 `deleted` 与下游的 `updated` 并返回 `RestoreCanvasSnapshot`，`DeleteCanvasNodes` 委托该入口。`DeleteCreatedCanvasNode` 在同一写作用域内复用选区删除快照组装逻辑，先检查 `HasGenerationOutcomes` 守卫（已有生成版本或成功任务时返回 `deleted=false` 与空快照），成功删除时返回包含节点身份、布局、配置、内容素材、版本、`NextVersionNumber`、关联连线与受影响编组的完整 `RestoreCanvasSnapshot` 并发布与选区删除一致的事件，空节点 ID 不写库不通知。`RestoreCanvasNodes` 委托 `RestoreCanvasNodesWithOptions`（返回内嵌 `node.RestoreNodesResult` 与可选 `TargetGroupID` 的 `RestoreCanvasNodesResult`）调用 node 的 `RestoreNodesStatements` 透传 `RestoreNodesOptions`：对实际恢复节点的原 `group_id` 优先复用存活编组，原编组缺失且快照存在元数据则按原 `id/name/name_is_auto/color/z_index` 补建复活（0 成员恢复不建空组，缺元数据清空 `group_id` 防悬空），仅当实际恢复节点非空且全部同属单一存活/复活编组时设置 `TargetGroupID`；仅在实际恢复节点或连线（`RestoredNodeIDs` 或 `RestoredReferences` 非空）时提交事务、追加一次项目时间更新并发布 `restored`、`updated` 与 `canvas-updated`，纯连线或净恢复为空时不写库、不推进 `updated_at` 且不发事件，只返回跳过计数。`RestoreNodesResult` 同时携带最终落盘连线快照 `RestoredReferences` 与逐恢复节点成果基线 `RestoredBaselines` 供删除重做守卫使用。`RedoDeleteCanvasSelection` 在单一写作用域内解析仍存活且在画布上的恢复节点与身份匹配 `(SourceNodeID, TargetNodeID, SlotID)` 的存活纯连线，全空返回 `targets_unavailable`；对存活节点先校验任务锁（返回 `ErrNodeLocked`），再经 `node.NodeOutcomeBaseline` 核对版本集合、成功任务集合、当前素材、选用版本与文本正文，出现基线外新增版本、新成功任务或内容漂移时整批返回 `new_outputs` 并保留全部节点与成果；关联边集合及目标配置 `SlotID` 出现预期恢复边之外的新增外部连线或同端点新槽位时整批返回 `references_changed`，外部已移除的预期连线则允许继续删除剩余存活目标；校验通过后复用选区删除逻辑提交并返回含最新受影响编组元数据的新 `RestoreCanvasSnapshot`，导航目标取首个仍存活且被更新的连线目标节点。连线身份与缺失槽位合入规则由 [node](../node/README.md#节点引用) 与 [undo](../undo/README.md) 维护。`DeleteCreatedCanvasNodes` 供 `paste_nodes` 撤销使用：在单写作用域内筛选仍存活且位于该项目画布上的节点（全空返 `RedoDeleteSkipTargetsUnavailable`），先调用 `node.EnsureNodesWritable` 校验批量任务锁（任一锁定返 `ErrNodeLocked`），再逐一校验 `HasGenerationOutcomes`（任一有成果整批跳过返 `RedoDeleteSkipNewOutputs` 零删除），通过后复用画布选区原子删除流程（同步清理归零副本编组并冻结进恢复快照）并发布删除事件

## 画布编组

[canvas_groups.go](canvas_groups.go) 维护单层扁平、自动包裹且无空壳的画布编组模型（[ADR 0017](../../docs/adr/0017-canvas-groups-auto-wrap-and-absolute-coordinates.md)）：`canvas_groups` 表不持久化 `x`/`y`/`width`/`height`，几何边界始终由成员节点真实显示尺寸推导；`canvas_nodes.group_id` 以 SQL `NULL` 表示无编组（Go 层为空字符串 `""`，写语句使用 `NULLIF(?,'')`）。色标限制为 6 档闭合语义键（`neutral`、`slate`、`amber`、`sage`、`rose`、`violet`），`IsValidCanvasGroupColor` 拦截非法值并返回 `ErrInvalidCanvasGroupColor`；因生产 SQLite 未启用 `PRAGMA foreign_keys=ON`，删除项目、删除节点与移出最后成员均在同事务内显式删除成员归零的 `canvas_groups` 行

`CreateCanvasGroup` 校验目标节点非空且均属该项目画布（所选节点恰好完整构成同一既有编组时零写库幂等返回 `changed = false`），否则分配顶层 `z_index` 与最小未占用自动名（`defaultNamePrefix` 由调用方传入，空值回退 `"Group"`，置 `name_is_auto = true` 落盘冻结），统一重编所选节点至新组、清理被掏空旧组并冻结全部受影响旧组元数据；`UngroupCanvasGroup` 将成员 `group_id` 置空并删除编组行；`RenameCanvasGroupCaptured` 去除首尾空白，空串重分配自动名并置 `name_is_auto = true`，非空置 `name_is_auto = false`，无净变化零写库；`UpdateCanvasGroupColorCaptured` 校验色标闭集且无变化零写库；`MoveCanvasGroupCaptured` 单事务原子更新编组 `z_index` 与变化成员的 `(x, y, z_index)`；`AddNodesToGroup` 校验目标编组存在且全部目标为无编组自由节点（否则返 `ErrCanvasNodeAlreadyGrouped`）并单事务写入规整坐标与 `group_id`；`RemoveNodesFromGroup` 将目标成员置空并清理空组；`ApplyCanvasGroupMembership` 为归属类撤销/重做命令提供受 `OnlyIfCurrentGroup` 保护的单事务回放原语（统一冻结全部受影响旧组元数据，防止分次删除与局部撤销失败后留下悬空 `group_id`）。全部实际变更推进单次项目 `updated_at` 并发布 `canvas-updated`

## 画布剪贴板复制、粘贴与复刻

[canvas_clipboard.go](canvas_clipboard.go) 维护由 `clipboardMu` 保护的按项目内存剪贴板槽位（零 SQLite 持久化、零 GUI 依赖）：`CopyCanvasSelection` 在 `Store.WithRead` 内通过单条 `WITH selected(id) AS (SELECT value FROM json_each(?))` + `UNION ALL` SQL 原子快照读取项目存在性、选区节点行、`project_assets.text_body`、`blobs.width/height`、`node_config.config`（按 `z_index ASC, rowid ASC` 排序）、全部入边以及成员全部落在选区内的完整编组（仅部分成员被选中的编组不冻结），不检查源节点任务锁、不采集跨界出边与历史版本，返回 `CopyCanvasSelectionResult{Token, NodeCount, PrimaryNodeName, Bounds}`（`Bounds` 使用与前端 `nodeGeometry.ts` 一致的展示尺寸回退）

`PasteCanvasClipboard` 校验有限坐标与可选 `DisplaySizes` 并核对项目令牌（缺失或不匹配返 `ErrClipboardEmptyOrExpired`）；`DuplicateCanvasSelection` 在同一写作用域内直接读取源选区冻结视图而不触碰内存剪贴板。两者共用同一冻结副本落盘流程：调用 `node.PrepareCopiedNodesStatements` 筛选存活副本并构建全部语句（存活数为 0 时零写库、零事件、不推进 `updated_at` 并返 `node.ErrRestoreMediaDeleted`）；`center` 模式仅基于**实际存活副本集合**的源几何包围盒中心（优先采用 `placement.DisplaySizes`）对齐 `(anchorX + offsetX, anchorY + offsetY)`；在当前项目画布顶层按原相对顺序分配递增 `z_index`、保留源节点持久化宽高，并对每个拥有 `>= 1` 个存活副本的冻结完整编组在同事务内创建副本编组（沿用项目复制的查重编号规则在项目编组名集合内附加 `copySuffix` 去重递增、置 `name_is_auto = true`、继承原 `color` 并分配递增顶层编组 `z_index`，结果经 `PasteCanvasResult.Groups` 返回；局部复制产无编组自由节点），单事务提交并追加一次项目 `updated_at` 更新；提交后按批发布新建文本素材 `created`、`canvas-updated` 与新节点 `created`（不发布未改动源节点事件）。`DeleteProject` 在事务提交后（含 `ErrProjectReclaimFailed` 路径）自动调用 `ClearCanvasClipboard` 清空对应项目快照

## 验证

`CGO_ENABLED=0 go test ./internal/project`
