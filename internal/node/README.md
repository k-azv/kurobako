# node

管理节点身份、类型、名称与当前素材关联，领域模型见 [model.go](model.go)，公开契约见 [service.go](service.go)，名称分配与重命名见 [naming.go](naming.go)；媒体导入与预提交素材见 [media_import.go](media_import.go)；节点生成配置持久化见 [config.go](config.go)，纯规则计算见 [config_rules.go](config_rules.go)，补丁提交见 [config_commit.go](config_commit.go)，未提交编辑态只读推演见 [config_plan.go](config_plan.go)，资源库参考选入与校验见 [config_library.go](config_library.go)；画布引用写入见 [references.go](references.go)，角色与准入规则见 [reference_rules.go](reference_rules.go)；撤销字段恢复见 [undo_restore.go](undo_restore.go)，删除与恢复快照见 [delete_snapshot.go](delete_snapshot.go) 与 [restore.go](restore.go)

`Migrations()` 版本 4 创建 `nodes`、`node_config`、`node_config_assets` 与 `node_references`；版本 7 为 `nodes` 增加 `name TEXT NOT NULL DEFAULT ''` 与 `name_is_auto INTEGER NOT NULL DEFAULT 1 CHECK(name_is_auto IN (0, 1))`。`nodes` 保存当前素材、节点名称与自动标记、可空 `selected_version_id` 与单调递增的 `next_version_number`；`node_config` 保存配置 JSON 与单调递增的 `revision`

业务类型显式登记为 `text`、`image`、`video`、`audio`，`SetNodeContent` 按素材种类与项目归属校验并固定节点类型，`ChangeNodeType` 只允许修改尚未固定的节点。类型实际变化时，同一事务内删除该节点的 `node_config_assets` 独立素材槽位、把 `node_config` 重置为新类型的默认配置并为保留的连线重建带新 `id` 的 `node_reference` 槽位、递增 `revision`，保留 `node_references` 连线；返回的配置包含新类型的默认服务商、模型与参数

`SetNodeContent` 将 `selected_version_id` 置空，保留既有生成版本。`GetNode` 与 `ListProjectNodeSummaries` 返回 `selected_version_id` 与 `next_version_number`

## 节点名称与自动命名

`Node` 公开 `name` 与 `name_is_auto`。`CreateNode`、`PrepareNewNodeStatements` 及所有创建画布节点的入口在同一 `Store.WithWrite` 内扫描当前项目名称并分配最小未占用的 `<类型前缀> <序号>`，前缀固定为 `文本`、`图片`、`视频`、`音频`。名称查询和插入之间不释放写作用域，因此并发创建不会产生相同的自动名称

素材驱动的空节点首填按来源分流。`FillEmptyNodeFromAsset` 与 `PrepareNodeFromAssetStatements` 对本地文件、本项目非 AI 上传素材使用去除扩展名后的素材名，对 `has_metadata = true` 的生成成果、`media-<时间戳>` 无名上传和 `kurobako-clipboard-*` 临时位图回退为类型默认名；同一自动名称已占用时顺序追加 ` 2`、` 3`。`FillEmptyNodeFromMediaFile`、`FillEmptyNodeFromMediaReader`、`SetNodeMediaFromFile` 与 `SetNodeMediaFromReader` 在空节点首填时复用同一命名判定，替换已有内容时保持原名称；`PrepareNodeFromPreparedMediaStatements` 为新建节点分配同一规则下的自动名称。`FillEmptyNodeFromLibraryItem` 与 `PrepareNodeFromLibraryItemStatements` 使用资源库媒体条目去除扩展名后的名称，同一 Blob 的不同条目不会共享名称；文本对应入口为 `FillEmptyTextNodeFromLibraryItem` 与 `PrepareNodeFromLibraryTextItemStatements`。普通 `FillEmptyTextNode` 保留原节点名称，`PrepareNodeWithTextStatements` 和已保存提示词新建节点使用机械默认名

只有 `name_is_auto = 1` 且当前内容为空的节点会在首次填入素材或 `ChangeNodeType` 时重新分配名称。手动名称在生成、版本切换、`SetNodeContent` 显式替换和首次填入文本后保持原值。`RenameNode` 在独立写作用域读取节点，非空名称去首尾空白后写入并置 `name_is_auto = 0`，空名称按当前类型重新分配最小未占用默认名并置 `name_is_auto = 1`；该入口不检查未终结任务锁，也不依赖配置 revision，提交后发布 `NodeResource` 的 `renamed`

删除快照与单节点、批量撤销恢复完整保存 `name` 与 `name_is_auto`。自动命名只避开当时已占用的名称；手动重命名和撤销恢复允许与后来创建的节点重名

## 媒体导入与预提交素材

`PreparedNodeMedia` 包装 [asset](../asset/README.md#媒体归档) 的 `PreparedMedia`，在提交前持有受管文件所有权。`PrepareMediaFromFile` 打开本地路径，`PrepareMediaFromReader` 直接接收请求流，两者都经 `asset.PrepareMedia` 完成临时文件写入、探测与格式校验，并拒绝文本素材。调用方在成功提交后调用 `Commit` 移交文件所有权，否则由 `Release` 删除尚未提交的文件

`PrepareNodeFromPreparedMediaStatements` 在调用方 `Store.WithWrite` 内校验素材归属与节点类型规则，分配自动名称并返回节点插入语句与准备素材语句，语句顺序满足 `blobs` → `project_assets` → `nodes` 的外键依赖。[project](../project/README.md#画布节点) 的 `CreateCanvasNodeFromMediaFile` 与 `CreateCanvasNodeFromMediaReader` 将这批语句与画布布局合并提交

`FillEmptyNodeFromMediaFile`、`FillEmptyNodeFromMediaReader`、`SetNodeMediaFromFile` 与 `SetNodeMediaFromReader` 共用 `importNodeMedia`：先校验节点存在、非文本、空节点填充要求与未终结任务锁，再准备媒体，并在 `withWritableNode` 写作用域内以单次事务写入素材与节点内容。空节点首填写入新内容与自动名称；已有内容的替换保持名称、清空 `selected_version_id` 并返回 `ImportNodeMediaResult`，其 `previous_asset_id` 供前端登记显式替换撤销。提交成功后发布素材 `created` 与节点 `updated`；任一步失败时不产生素材、节点变更或通知，准备的受管文件由 `Release` 清理。`FillEmptyNodeFromAsset`/`SetNodeContent` 的既有素材绑定入口保持不变，仅接收已提交的项目素材标识

## 生成版本历史与配置恢复

`GetNode` 与 `ListProjectNodeSummaries` 返回 `version_count`。`GetNode` 调用 [generation](../generation/README.md#任务表与项目删除) 的 `CountNodeVersions`，`ListProjectNodeSummaries` 调用 `CountProjectNodeVersions` 批量统计，节点模块不直接查询 `generation_versions`

`ListNodeVersions` 在 `store.WithWrite` 内读取节点选中版本并保证快照一致，按 `version_number` 升序返回版本行，并批量通过 [asset](../asset/README.md) 的 `GetMediaPreviews` 水合 `media` 与 `selected`。该读取不检查未终结任务锁，任务运行期间仍可浏览历史

`SelectNodeVersion` 在统一节点写锁内校验版本属于当前节点与项目，成果素材存在、属于同项目且种类匹配节点类型，只更新 `nodes.current_asset_id`、`nodes.selected_version_id` 与 `type_locked`。配置 `node_config`、`node_config_assets` 与 `next_version_number` 保持不变

`DeleteGenerationVersion` 拒绝删除 `selected_version_id` 指向的版本，并返回 `ErrCannotDeleteSelectedVersion`。允许删除时只删除 `generation_versions` 单行，保留 `next_version_number`、其他版本编号、产出素材与 `Asset Metadata`

`ApplyVersionConfig` 在节点写锁内以 `expected_revision` 执行乐观锁，读取版本成果的单跳 `Asset Metadata`，把提示词、服务商、模型、输入模式与参数恢复到配置，并保留 `param_stash`。当前节点全部既有 `node_references` 连线按原顺序与角色保留；历史文本输入仅在已有连线仍指向同一素材时视为去重，其他断线文本跳过、计入 `skipped_unwired_text_count` 并追加名称到 `skipped_unwired_text_names`，不创建文本独立素材。历史媒体输入按 `(asset_id, role)` 优先于 `(blob_id, role)` 与当前连线执行 1 对 1 匹配去重，仍存活的非重复输入以 `independent_asset` 替换旧的独立素材槽位，同一素材的多个角色分别保留；`removed` 或已删除输入计入 `skipped_removed_count` 并追加名称到 `skipped_removed_names`。同 Blob 多角色去重只针对已保留连线，保留单跳 metadata 本身的多槽位角色。合入结果与递增后的 `revision` 在同一事务写入 `node_config_assets` 与 `node_config`，分级校验错误或警告随返回配置反馈，不阻止保存但会阻止 `SubmitNodeTask`

`UpdateTextNodeBody` 在 `withWritableNode` 的节点写锁与未终结任务锁内先校验目标为 `text`，再经内部文本接入准备流程按当前内容是否为空调用 [asset](../asset/README.md) 的 `CreateTextStatements` 或 `EditTextStatements` 并更新节点关联。当前内容为空时创建正文素材；非空时按写时分离原地更新或创建新素材。正文语句与 `UPDATE nodes` 合并进该入口自己的 `store.Transaction`，提交成功后依次发布素材 `created|updated` 与 `node/updated`，返回更新后的节点视图。`BuildTextOutcomeStatements` 复用同一准备流程，但只向 generation 的归档事务返回语句，不自行提交或发布通知。`AssetUsages` 返回 `Tier = 1` 的 `node_content` 与 `node_config` 占用

图片等媒体素材设置为节点内容后，`GetNode` 与 `ListProjectNodeSummaries` 的 `media` 字段携带 `name`、`mime_type`、`media_url`、`size_bytes`、`width`、`height`、`duration_ms` 和 `fps`。节点模块先查询自身节点表与节点引用表，收集非空 `asset_id` 后调用 [asset](../asset/README.md) 的 `GetMediaPreviews` 批量组装展示信息，不读取媒体字节，也不在 SQL 中连接素材表

删除节点解除配置与画布布局引用，底层素材继续保留。`DeleteSelectionStatements` 位于 [delete_snapshot.go](delete_snapshot.go)，在删除前通过 generation 的未终结任务谓词校验整批节点，在同一写作用域内捕获每个待删节点的身份、配置、独立素材槽位、当前素材、选用版本、下一版本号与全部版本行，并记录源端或目标端被删的 `node_references` 边以及调用方选中的额外边。记录边时从目标 `node_config` 读取原始角色、槽位序号与槽位 `id`；删除批次同时删除这些边，从存活下游节点移除对应 `node_reference` 槽位并递增 `revision`，再通过 generation SQL builder 删除节点版本记录和节点。返回的 `DeleteNodesResult` 携带节点与连线快照、受影响节点 ID 和待执行语句

`DeleteNode` 在 `store.WithWrite` 内直接调用 `DeleteSelectionStatements(ctx, []string{id}, nil)`，把 `DeleteNodesResult.Statements` 交给同一事务提交。提交成功后先发布 `platform.NodeResource` 中该节点的 `deleted`，再按 `AffectedNodeIDs` 发布受影响下游的 `updated`

`RestoreNodesStatements` 位于 [restore.go](restore.go)，拒绝重复 ID、跨项目节点和数据库中已存在的 ID。它按节点类型通过 [asset](../asset/README.md) 的 `GetAssetSummaries` 核查当前素材与版本产出，过滤已删除的独立素材槽位并累计 `SkippedAssetCount`、`SkippedVersionCount`。文本节点、从未持有媒体的空媒体节点、仍有存活媒体或存活独立素材的媒体节点可恢复；曾持有媒体但当前素材、全部版本产出与独立素材都已删除的媒体节点，仅在配置保留非空提示词、参数暂存、相对默认参数的自定义配置，或存在指向存活/可恢复源节点的入边时恢复，否则计入 `SkippedNodeCount`。整批无一节点可恢复时返回 `ErrRestoreMediaDeleted`

恢复语句按外键依赖排序：先插入节点且 `selected_version_id` 暂为空、当前素材仅在其存活时写入、`next_version_number` 保持原值；再通过 generation 的 `RestoreVersionStatements` 恢复存活版本，仅当原选用版本已恢复且其产出仍是恢复后的当前素材时回填 `selected_version_id`；随后恢复两端均存活的连线，写入过滤后的配置与 `node_config_assets`，最后为接收恢复入边的既有下游节点补入缺失槽位并递增 `revision`。补入既有下游配置的缺失连线按捕获的 `SlotIndex` 升序插回原槽位，超出当前长度时追加，并写回快照中的 `SlotID`，仅快照未携带 `slot_id` 时分配新身份。现有下游节点的新编辑与槽位角色保持不变。`RestoreNode` 委托 [restore.go](restore.go) 中的同一恢复流程

验证：`go test ./internal/node`

`New(store, assets, changes, catalog)` 接入启动装配注入的 generation 服务与应用共享通知器，成功持久化后发布 `platform.NodeResource` 通知

`CreateNodeStatements`、`DeleteSelectionStatements`、`RestoreNodesStatements` 和 `DeleteProjectStatements` 返回本模块 SQL，由调用模块组合原子批次并在提交成功后发布通知。`DeleteProjectStatements(projectID)` 返回 `DELETE FROM nodes WHERE project_id=?`，供 [project](../project/README.md#项目删除) 在项目删除事务中执行；`node_config`、`node_config_assets` 与 `node_references` 随节点删除级联清理

`BuildMediaOutcomeStatements` 与 `BuildTextOutcomeStatements` 由 `NewOutcomeStatementBuilder` 返回的 `OutcomeBuilder` 实现，供 generation 在已持写作用域内调用。媒体成果输入携带 generation 预分配的 `VersionID`；构造器在同一写作用域内读取目标节点当前名称与 `next_version_number`，校验目标节点与输出素材的项目、类型和标识后，返回推进 `next_version_number` 的 `nodes` 更新语句、本次版本号、归档主干名（节点名称中的非法路径字符与控制字符替换为 `-`，去除首尾空白与点，清洗后为空时回退到节点类型前缀）与 `node/updated`，不写 `generation_versions`，也不发布媒体 `asset/created`。文本成果经共享正文接入准备流程返回正文素材语句、`OutputAssetID`、素材通知与 `node/updated`，不创建生成版本或 metadata。构造器只构造语句，不开启事务，也不发布通知

`ListProjectNodeSummaries` 在只读作用域内批量读取节点身份、类型、固定状态、版本计数、当前媒体展示信息及节点引用，连线按已查目标节点 ID 批查后按实际源节点 ID 读取来源信息（不再投影独立配置素材，独立素材占用由 `AssetUsages` 直查 `node_config_assets`）；`GetNode` 按需补充完整文本正文、媒体信息和配置详情

`ProjectSummary`、`ProjectSummaries` 与 `ProjectSummariesWithNodeOrder` 返回项目节点数、非文本素材数和封面。候选封面只查询 `nodes` 并按 `rowid` 读取；`ProjectSummariesWithNodeOrder` 再按调用方提供的节点顺序在同媒体类型内重排，图片优先于视频。画布顺序由 [project](../project/README.md#画布节点) 从 `canvas_nodes` 读取并传入；未执行 `CanvasMigrations` 时保持 `nodes` 存储顺序。画布节点都没有可用封面时，按 `ListProjectAssets` 中图片、视频的先后顺序回退到素材预览。未查询到节点或素材时计数与封面均为零值

## 节点引用

`AddNodeReference(ctx, sourceNodeID, targetNodeID)` 建立目标配置对源节点的直接引用，校验两个节点存在、属于同一项目且不同，并拒绝重复引用。写入在同一 `store.WithWrite` 事务内插入 `node_references`、确保目标 `node_config` 包含对应 `node_reference` 槽位并把 `revision` 加一；目标尚无配置时先写入该类型的默认配置。新槽位与通过配置推演新增的槽位都分配新的持久化 `id`；`RemoveNodeReference` 的断线快照记录被移除槽位的 `role`、`SlotIndex` 与 `SlotID`，撤销经 `RestoreNodeReference` 原样写回该 `id`，普通重新连线则分配新 `id`。槽位角色依据目标当前配置的有效模型与输入模式选择：优先使用接受源类型且未超限、无角色互斥的 `reference`，否则选择其他兼容空余角色；无法解析模型或找不到兼容角色时回退 `reference`，专职图片角色已满时不会重复返回 `last_frame`。当输入模式不接受通用图片 `reference` 且只提供 `first_frame`、`last_frame` 等专职图片角色时，添加、删除与保存配置都按参考槽位中的图片顺序重规范角色，文本槽位保持不变；超出专职角色容量的图片保存为非专职 `reference` 标记并由分级校验处理。`RemoveNodeReference` 供画布删除连线和生成面板文本参考移除共用，存在连线时删除边、移除目标槽位、重规范剩余图片角色并递增 `revision`，连线不存在时幂等成功且不发布通知。两者成功持久化后都发布目标节点的 `NodeResource` 通知

`AddNodeReferencesCaptured(ctx, sourceIDs, targetNodeID)` 与 `AddNodeReferences` 在单次写锁与单次 SQLite 事务内批量建立引用，按调用方传入顺序去重，校验目标与全部源节点存在且同项目；缺失源或跨项目源混入有效源时整批回滚，自环与数据库中已存在的 `(source_node_id, target_node_id)` 边被跳过。写入时把已有实时边（含缺少配置槽位的边）与已有配置槽位按源 ID 去重合并，再按调用顺序追加新 `node_reference` 槽位，基于写入后的完整引用源类型映射分配角色并执行专职图片角色规范化，`revision` 只递增一次并发布单次目标节点通知；净增为空时不写库、不递增 `revision` 且不发布通知，调用方通过 captured 返回值取得本次实际新增的源节点。`RemoveNodeReferences(ctx, sourceIDs, targetNodeID)` 在同一写锁与事务内删除指定源节点的边与目标配置槽位、重规范剩余图片角色并单次递增 `revision`；指定边均不存在时不写库、不递增 `revision` 且不发布通知。批量接口与单边接口一致，不受未终结生成任务锁限制

画布连线增删与数据库事务同步位于 [references.go](references.go)，角色兼容、专职图片排序与参考准入评估等纯规则位于 [reference_rules.go](reference_rules.go)

引用由节点模块的 `node_references` 表维护，源或目标节点删除时由外键在同一事务内清理。`GetNode` 与 `ListProjectNodeSummaries` 返回 `node_references`，包含源节点 ID、类型、当前素材 ID 和媒体展示信息；素材关联在读取时解析，因此跟随源节点当前内容。文本正文通过源节点的 `GetNode` 按需读取，图片名称和缩略预览直接使用引用中的 `media`

引用只包含直接来源，建立引用只保存关系。画布节点删除撤销的恢复时序见 [project](../project/README.md#画布节点)

空媒体节点首次填入内容时使用 `FillEmptyNodeFromAsset`、`FillEmptyNodeFromMediaFile`、`FillEmptyNodeFromMediaReader` 或资源库填充入口，内容与自动名称在同一写作用域提交，不清空画布撤销栈，也不推入替换撤销条目；仅当设置前 `current_asset_id` 非空时才走显式替换并记录可撤销的替换

## 跨项目 Blob 复用与资源库授权

`AttachLibraryItems` 注入 `LibraryItemReader`，`AttachLibraryTextItems` 注入 `LibraryTextItemReader`。桌面入口分别委托给 [library](../library/README.md#素材条目) 的 `GetAuthorizedMediaItem` 与 `GetAuthorizedTextItem`，由资源库按 `targetProjectID` 完成作用域与条目类型校验，适配器与项目测试连接替身只做字段映射；跨项目访问返回 `library.ErrScopeMismatch`。媒体填充与新建入口在未注入 `LibraryItemReader` 时拒绝执行，文本填充与新建入口在未注入 `LibraryTextItemReader` 时拒绝执行

`FillEmptyNodeFromLibraryItem` 在 `Store.WithWrite` 内读取节点，始终拒绝已有内容的节点并返回 `ErrNodeNotEmpty`，随后通过 `LibraryItemReader.GetLibraryMediaItem` 读取已由资源库授权的媒体条目，并通过 [asset](../asset/README.md) 的 `ReuseBlobInProjectStatements` 为目标项目登记或复用共享同一 `blob_id` 的 `ProjectAsset`。项目归属、节点类型与素材种类校验完成后，自动名称按资源库条目名称分配，素材语句、节点内容与名称在同一 `store.Transaction` 提交；提交成功后只在新建素材时发布 `AssetResource` 的 `created`，并发布 `NodeResource` 的 `updated`

`FillEmptyTextNode` 只接受当前内容为空的文本节点，并在自身的 `withWritableNode` 写锁与未终结任务锁内先校验 `text` 类型，再以 `ErrNodeNotEmpty` 拒绝已有内容。它保留自身独立的校验与仅创建空节点正文的独立事务入口，只通过 `CreateTextStatements` 生成正文素材，并在自己的事务中写入素材、机械默认名与节点关联，提交后依次发布 `AssetResource` 的 `created` 与 `NodeResource` 的 `updated`，返回更新后的节点视图

`PrepareNodeFromAssetStatements`、`PrepareNodeFromPreparedMediaStatements`、`PrepareNodeFromSavedPromptStatements`、`PrepareNodeFromLibraryItemStatements`、`PrepareNodeFromLibraryTextItemStatements` 与 `PrepareNodeWithTextStatements` 供 [project](../project/README.md#画布节点) 组合节点、素材与画布布局的单事务批次。它们分别绑定既有项目素材、待提交媒体、已保存提示词配方、资源库媒体条目、资源库文本条目或新建普通文本正文，并在同一写作用域分配名称；全部返回已准备好的节点视图与完整 SQL 批次，自身不提交事务或发布通知；已保存提示词入口额外返回新建素材标识，待提交媒体的受管文件由调用方的 `PreparedNodeMedia` 管理

## 已保存提示词应用

`AttachSavedPrompts` 注入 `SavedPromptReader`。桌面入口将该接口委托给 [library](../library/README.md#已保存提示词) 的 `GetAuthorizedSavedPrompt`，由资源库按 `targetProjectID` 完成作用域校验，适配器只做字段映射；目标项目不等于提示词的项目范围时返回 `library.ErrScopeMismatch`，node 模块不导入 library 包

`AddConfigLibraryReference` 位于 [config_library.go](config_library.go)，在写作用域内按 `expected_revision`、`LibraryItemReader.GetLibraryMediaItem` 项目范围授权、模型与输入模式角色/类型校验、角色上限与双向互斥、媒体配额、共享 Blob 登记与事务提交的顺序执行；角色上限与双向互斥判断复用参考准入引擎的同一核心，同时保留资源库入口原有的中文错误、`expected_revision` 优先级与事务语义。媒体配额同时计入已有 `node_reference` 连线与 `independent_asset` 槽位，任一校验失败即返回错误且不创建 `ProjectAsset` 或递增 `revision`。校验通过后把共享 Blob 登记到节点所在项目，提交前使用待提交素材完成返回视图，独立引用索引遵循 [生成配置](#生成配置) 的统一写入规则

`ApplySavedPrompt` 读取提示词配方并校验节点类型，解析 `params_json` 为 `map[string]string`，保留现有画布连线及其顺序与角色。附件按 `slot_index` 升序处理：同一 `(blob_id, role)` 已由保留连线提供时消耗一次匹配，其余附件按 `blob_id` 在本次批次内只登记一个 `ProjectAsset`，多个附件槽位共享该素材标识。旧的 `independent_asset` 由配方附件替换，`param_stash` 保持不变；素材、配置槽位、过期独立槽位删除与配置 revision 在同一事务提交。返回视图通过待提交素材水合附件媒体与校验输入，服务商已删除时仍保留提示词、参数与附件，并给出重新选型错误

`PrepareNodeFromSavedPromptStatements` 与 `ApplySavedPrompt` 共用参数解析与附件准备流程 `prepareSavedPromptAttachments`，在调用方写作用域内直接构造新建节点的自动名称、配置配方与附件素材语句，返回节点视图、SQL 批次与新建素材标识。[project](../project/README.md#画布节点) 的 `CreateCanvasNodeFromSavedPrompt` 将其与画布布局合并为单次事务提交，空白画布应用已保存提示词因此不需要前端先建节点再补写配置

`VerifyCurrentNodeContent` 供 `library.NodeContentChecker` 在同一写作用域内校验来源节点仍存在、类型匹配且当前 `Node Content` 仍为指定成果，防止保存已被替换或非当前节点选用的历史版本

MyGo 以 `nodesAPI` 包装绑定 `Nodes`，暴露命名矩阵、`RenameNode`、`FillEmptyNodeFromAsset`、`FillEmptyNodeFromMediaFile`、`FillEmptyNodeFromLibraryItem`、`FillEmptyTextNodeFromLibraryItem`、`SetNodeMediaFromFile` 等公开业务方法，并隐藏多返回值与持有未提交资源的 `PrepareMediaFromFile`、`PrepareMediaFromReader`、`PrepareNodeFromAssetStatements`、`PrepareNodeFromPreparedMediaStatements`、`PrepareNodeFromSavedPromptStatements`、`PrepareNodeFromLibraryItemStatements`、`PrepareNodeFromLibraryTextItemStatements`、`PrepareNodeWithTextStatements` 与内部校验方法 `VerifyCurrentNodeContent`

## 音视频预览生命周期

画布视频和音频播放器通过受控回环 URL 加载，视频按探测宽高比展示，节点操作支持选择媒体与另存为。拖入或粘贴媒体到画布时，本地路径调用 `FillEmptyNodeFromMediaFile` 或 `SetNodeMediaFromFile`，浏览器与剪贴板文件经 `/upload/node-fill-empty`、`/upload/node-replace` 流式上传并调用对应的 Reader 入口。这些入口在单事务内完成素材与节点写入：兼容类型且当前无内容的空节点写入内容与自动名称，已有内容的显式替换保持名称并返回 `ImportNodeMediaResult`。画布空白处通过 `Projects.CreateCanvasNodeFromMediaFile` 或 `/upload/canvas-node` 原子创建节点、内容与布局。工具栏与节点右键菜单的本地导入复用同一组入口，不在前端先归档再绑定

音频节点以纯白动态指示器表达活跃播放，底部只保留唯一进度与 Seek 条并在右侧显示已播时间；具体视觉和交互契约由 [DESIGN.md](../../DESIGN.md) 与 [画布 Surface Brief](../../.impeccable/surfaces/canvas-workspace.md) 维护。共用查看器使用 Wavesurfer 从受控回环 URL 解码柱状波形。Workspace 挂载时登记当前页面 origin，CORS 契约见 [platform](../platform/README.md#回环媒体服务)，查看器中的 Wavesurfer 因而可以跨源读取本地回环音频

画布按 IntersectionObserver 可见状态及 [活跃消费者注册](../../src/components/shared/managedMedia.ts) 按需加载播放器。`registerMediaConsumer(url)` 返回释放注册的回调，查看器关闭时调用。窗口失焦、页面隐藏、打开查看器或文本编辑器、焦点进入配置面板或文本输入控件（`.volume-control` 除外）、选中其他节点，以及播放节点离开视口时暂停画布内播放；节点离开视口且该媒体没有活跃注册，或播放器随项目关闭卸载时，移除 src 并调用 load 释放资源。重新进入视口恢复加载。前端画布播放仲裁、集中焦点监听与共用媒体播放控制职责划分见 [画布前端模块](../../docs/architecture.md#画布前端模块) 与 [画布交互与媒体查看器](../../docs/architecture.md#画布交互与媒体查看器)

## 生成配置

`GetNodeConfig`、`SaveNodeConfig` 与 `SetConfigAsset` 位于 [config.go](config.go)，管理服务商、模型、输入模式、提示词、参数、按 `(provider_id, model_id)` 隔离的 `param_stash`、修订号和有序参考槽位。提示词以服务商无关的 `[]generation.PromptToken` 持久化：`text` token 保存文本，`ref` token 保存绑定参考槽位的 `slot_id` 与最近一次有效显示名 `fallback_label`；引用失效的配置仍可保存、重载与撤销，仅在 `ValidateNodeConfig` 与 `SubmitNodeTask` 的提交级校验中返回 `prompt_ref_invalid`。每个参考槽位以 `id` 持久化唯一身份，在重排、角色变更与输入模式或模型切换期间保持不变；同一素材挂载为多个独立槽位时各自拥有独立 `id`，缺失身份的外部写入在提交时补齐。`param_stash` 外层键由 `ParamStashKey` 生成，格式为 `provider_id + "|" + model_id`。持久化 JSON 只保存这些配置事实；`revision`、`expected_revision`、服务商与模型可用性、`ordered_image_mode`、`reference_admission`、`errors`、`warnings` 与 `submit_errors` 是读取视图（均不写入 `node_config`）。`errors` 与 `warnings` 来自配置级校验，`submit_errors` 来自提交级校验且包含必填提示词与角色检查，为空时省略；读取时 `expected_revision` 与 `revision` 相等，`SaveNodeConfig` 再把 `expected_revision` 作为并发乐观锁前置条件。`node_config` 尚无记录时返回 `revision = 0`，并选用当前节点类型的首个可用服务商与模型及默认参数；没有可用服务商时服务商与模型为空且 `provider_available` 为假

`NodeConfig.ReferenceAdmission` 是只读准入摘要，`Ready` 表示当前模型与输入模式已解析，`Kinds` 为 `image`、`video`、`audio` 各媒体类型的 `Accepted`、`Used`、`HasLimit`/`Limit`、`RoleAvailable` 与 `DefaultRole`；`HasLimit` 精确区分缺省不限与显式 `0` 上限，角色可用性按排序后的角色检查支持类型、规则上限与双向互斥。`GetNodeConfig`、`SaveNodeConfig`、`AddConfigLibraryReference`、`ApplySavedPrompt` 与 `PlanNodeConfigEdit`（含 `refresh_view`）均同步刷新该视图，字段本身不写入 `node_config`

`AssessConfigReferenceAdmission(ctx, nodeID, req)` 接收当前有效配置、`source_types`、候选媒体 `kind` 与 `reserved_pending_kinds`，按 `Media.MIMEType`、`source_types`/`node_references`、`nodes`/`project_assets` 回退与默认 `"image"` 的既有优先级解析现有槽位类型，再复用同一准入引擎判断模型/模式是否就绪、媒体类型是否接受、计入预留后的媒体配额以及可用角色。拒绝顺序固定为 `"节点配置尚未加载"`、`"当前输入模式不接受该媒体类型"`、媒体数量上限文案与 `"没有可用的参考角色"`，成功时返回确定的 `Role`；查询不锁节点、不写入存储、不递增 `revision`，也不发布变更通知

`GetNodeConfig` 在 `store.WithRead` 内以单条 JOIN SELECT 读取节点类型、连线与源节点内容和一份 `node_config`，保证 `revision`、参考槽位、服务商与模型视图来自同一已提交快照。所有配置写入都在写作用域内完成

每次写入配置时，从配置中的有序独立引用重建 `node_config_assets` 索引，两者一同提交。索引位置 `reference:<index>:<role>` 中的 `index` 是引用在配置中的下标，包含排在它之前的连线槽位。应用启动时校验并重建与配置不一致的索引。若配置中的独立素材已经被删除，启动时清理该引用并递增配置修订号

`SetConfigAsset` 对同一素材 ID 去重后追加引用，`slot` 决定参考角色。`SaveNodeConfig` 要求 `expected_revision` 等于当前 `revision`，不匹配时返回 `ErrConfigRevisionConflict`；保存前完成引用源节点与独立素材校验、服务商摘要与模型能力解析、媒体预览和分级校验，事务提交前只要任一步失败都不会写入。成功时在同一事务内替换 `node_config_assets`、`node_references` 与 `node_config`，把 `revision` 加一并直接返回内存中已准备的视图，提交后不再回查数据库或磁盘。服务商或模型当前可用时校验模型与节点类型一致；原服务商已删除或模型已移除时仍允许保存 `provider_id` 与 `model_id`，返回的 `errors` 提示重新选型。`AddNodeReference`、`RemoveNodeReference`、`ChangeNodeType` 与 `SetConfigAsset` 共用同一修订契约

`PlanNodeConfigEdit(ctx, nodeID, req)` 位于 [config_plan.go](config_plan.go)，为无持久化只读推演入口（支持 `switch_input_mode`、`switch_model`、`reorder_references`、`set_reference_role`、`remove_reference`、`add_independent_asset` 与 `refresh_view`），以请求传入的当前有效配置（含未保存、保存失败暂停或撤销后的状态）与最小源节点类型快照为基础计算推演结果。`switch_model` 通过 `ResolveProviderModel` 按节点类型解析 `req.ProviderID` 与 `req.ModelID`：服务商缺失、模型缺失与节点类型不匹配分别返回包裹 `generation.ErrProviderNotFound`、`generation.ErrModelNotFound`、`generation.ErrModelNodeKind` 的 `node: 所选服务商不可用`、`node: 所选模型不可用`、`node: 所选模型与节点类型不匹配`，`catalog` 缺失返回 `node: 生成服务不可用`。目标模式按显式合法 `target_mode_id`、与目标模型兼容的当前 `config.input_mode`、目标模型首个模式的顺序选择

`switch_model` 先把当前 `params` 写入当前 `(provider_id, model_id)` 的 `param_stash`，再按目标键读取暂存值：合法暂存值优先，其次为合法的当前参数（动态选项仅同服务商可继承），最后为模式覆写值或模型默认值；模式禁用参数保留当前配置中的同名值，不从暂存值恢复。`reorder_references` 按 `from_slot_index` 与 `to_slot_index` 仅重排媒体槽位并保持文本 `node_reference` 槽位相对下标不动，并在专职有序图片模式下按最新图片顺序重规范专职角色；`set_reference_role` 修改指定 `slot_index` 的 `role` 并交由分级校验诊断；`remove_reference` 移除指定 `slot_index` 槽位（媒体或文本引用）并在剩余槽位上按需重规范专职有序图片角色；`add_independent_asset` 校验 `asset_id` 对应本项目媒体素材，通过同一准入引擎取得角色后追加 `independent_asset` 槽位，并在专职有序图片模式下重规范角色；`refresh_view` 保持槽位顺序、角色、参数与提示词不变，供本地撤销合并刷新只读视图。各操作按 `Media.MIMEType`、`req.SourceTypes`、`node_references`、库回退（`nodes`/`project_assets`）与默认 `"image"` 的优先级解析类型，在命中模式时完成相应重映射；当 `catalog` 可用时，共用收尾路径构建 `inputs` 并刷新服务商可用性、`ordered_image_mode`、`reference_admission` 与只读校验诊断，当 `catalog == nil` 时除 `switch_model` 返回 `node: 生成服务不可用` 外，其余操作会先将 `provider_available`、`model_available`、`ordered_image_mode` 置为假并清空 `provider_name`、`errors` 与 `warnings`，再直接返回已完成槽位与模式更新的推演配置并跳过诊断刷新。推演不检查未终结任务锁，不写入 SQLite，不递增 `revision`，也不发布变更通知

槽位中的 `node_reference` 与 `node_references` 对应，读取时取得源节点当前内容；源节点尚无当前内容时仍保留槽位、参考准入与角色，但该槽位标记为 `Input.Empty`。读取视图组装 `Input.Empty` 时与提交路径使用同一判空规则：媒体源以当前素材标识为空为 `Empty`，文本源在标识为空、素材不存在或 `TrimSpace` 后正文为空时为 `Empty`，文本素材按批次读取。`independent_asset` 固定绑定本项目媒体素材，并通过 `node_config_assets` 纳入一级删除保护。保存配置时校验素材归属与媒体类型，通过 [generation](../generation/README.md#分级校验) 返回配置诊断，提交时按当前有效输入重新校验。前端参考准入与粘贴交互见 [画布交互与媒体查看器](../../docs/architecture.md#画布交互与媒体查看器)。切换模型或输入模式仍保留参考槽位和连线。独立素材的内容在源节点替换或删除后继续保持

生成面板中的编辑操作自动保存，焦点位于生成面板非文本输入控件时 Ctrl+Z 按修改顺序恢复配置，使用独立于画布的撤销栈；`input`、`textarea`、`select` 与 `contenteditable` 内的 Ctrl+Z 保留原生文本撤销。节点级保存控制器串行提交最新待确认配置；普通失败后暂停该节点的后台保存，后续提示词、参数与参考编辑合并到失败配置，重试只发送一笔携带当前确认 `revision` 的请求。修订冲突会清空该节点撤销栈、刷新服务端配置并取消失效上传，放弃则恢复确认配置并删除未落盘的独占素材。错误条跨生成面板关闭保留，项目返回、生成与原生退出共用保存门禁。参考素材槽位保存横向顺序与用途。首帧与首尾帧等专职有序图片模式按图片槽位从左到右自动分配角色，不在槽位内显示用途下拉；文本参考槽位保持 `reference`，拖动图片只交换位置并随位置重算首帧与尾帧。添加参考素材窗口提供画布节点、本项目素材、资源库与本地上传四个来源；「画布节点」列出除当前节点外的非空媒体与非空文本节点，点选通过 `AddPickerNodeReference` 原子建立节点引用，其余来源按目标输入类型筛选独立媒体

本地路径与浏览器文件导入先由生成面板依据当前 `reference_admission` 同步预检，并由 [useNodeReferenceActions](../../src/features/configuration/configurationReferences.tsx) 的 `reservedUploadKinds` 登记在途上传预留，通过 `getReservedKinds` 把按媒体类型的实时预留计数注入预检；随后在 `enqueueEntityWrite` 的节点串行写队列内经 `AssessConfigReferenceAdmission` 按最新配置复检准入，再执行本地导入或浏览器流式上传。归档完成后通过 `PlanNodeConfigEdit(add_independent_asset)` 按后端探测的真实媒体类型完成准入、选角、槽位追加与专职有序图片重规范。入口层负责未绑定前的取消与未知类型素材清理，绑定提交成功后由 `runTrackedUpload` 释放预留，素材随配置引用归项目持有。`resetUploadTracking()` 在切换节点与会话重置时退役全部在途预留，使其立即停止计入新配置配额；会话纪元保证仍在后台传输的旧上传不释放新会话预留，并自行清理其素材

本地路径无法从扩展名推断媒体类型时，入口层先调用 `Assets.importMediaFile` 完成导入探测，再抛出 `"无法识别媒体类型"` 并立即调用 `Assets.deleteAsset` 清理刚导入的素材

普通保存失败（`failedSave`）期间保留待确认素材供重试，`SaveNodeConfig` 落盘包含该素材后解除待确认所有权；控制器仅在节点已删除、推演被拒、重置、修订冲突或放弃未保存修改时清理未落盘的孤立或独占素材

生成面板订阅节点、素材与服务商变化，仅在本地编辑队列排空且无失败保存时刷新参考槽位、模型目录及画布素材来源；被门禁延后的刷新在保存恢复后补跑。文本节点引用在提示词井中显示为可断开的文本胶囊，断开时随配置保存同步移除画布连线，并可通过生成面板的 Ctrl+Z 一次恢复

## 生成任务与锁

`ValidateNodeConfig(ctx, nodeID, patch)` 是生成面板生成按钮专用的只读提交前预校验入口：在 `store.WithRead` 内读取节点、连线与当前已存配置，应用可选 `NodeConfigPatch` 后解析服务商、模型与输入模式，再按当前连线实时读取源节点内容构建输入，最终委托 [generation](../generation/README.md#分级校验) 的 `ValidateConfig(ForSubmit: true)` 返回 `ValidationResult`。校验不锁定节点、不写入存储、不递增 `revision`，也不发布变更通知。配置读取视图的 `submit_errors` 复用同一 `ForSubmit: true` 校验结果。服务缺少 `generation` 依赖时返回 `node: 生成服务不可用`，节点不存在时返回 `node: not found`；服务商、模型或输入模式不可解析时返回阻断错误 `"请选择可用的服务商与模型"`

预校验与 `SubmitNodeTask` 共用真实素材读取判空规则：空标识或 `TrimSpace` 后为空的文本置 `Empty`，其他读取错误直接返回。`node_reference` 槽位按 `node_references` 中源节点的当前 `current_asset_id` 实时读取，现有文本正文为空时置 `Empty`；源节点尚无当前内容或素材已不存在时置 `Empty`。`independent_asset` 不适用空引用豁免，缺失或读取错误仍返回错误。只有既无有效文本输入、提示词中也没有非空白文本或有效引用时，预校验才触发 `prompt_required`；引用 token 绑定已移除槽位、空来源或当前输入模式拒绝的输入时返回 `prompt_ref_invalid`

`SubmitNodeTask` 通过统一的私有节点写边界重新读取节点、配置与当前连线，先执行 generation 的统一节点任务谓词，再按配置引用顺序解析源节点当前内容与独立素材。解析结果使用素材实际的 kind、name、asset id 与正文，按同一判空规则保留空或缺失的 `node_reference`，其他读取错误传播；只把实际可用的直接输入交给 generation 冻结，并保留其相对顺序与角色。冻结时在同一读边界写入 `slot_id → 冻结槽位索引` 映射（跳过空槽后按 `0..N-1` 分配），并把配置提示词改写为 `[]asset.ArchivedPromptToken`：引用 token 的 `fallback_label` 取源节点当前 `nodes.name`，为空时回落到 token 快照，独立素材取去扩展名后的素材名；`generation_task_inputs.name` 继续保存真实素材名称。任何无法解析为冻结输入的引用都拒绝提交。空首帧不满足首帧必填，即使尾帧有效也返回 `role_required`。先使用原始配置参数执行 `ForSubmit` 校验，错误时不写入任务或冻结行，警告允许提交；随后 generation 合并模式默认参数、确认 Provider 与驱动，并在同一写作用域创建 `local_queued` 任务

提交成功后 generation 返回提交后回调，节点外层写作用域退出后同步调用一次。回调依次发布 `task/created`、`node/updated`，然后唤醒调度器，通知与调度器都不会在写锁内执行。提交失败不发布节点或任务通知，也不入队

`SaveNodeConfig`、`SetConfigAsset`、`AddConfigLibraryReference`、`ApplySavedPrompt`、`ChangeNodeType`、`SetNodeContent`、`FillEmptyNodeFromAsset`、`FillEmptyNodeFromLibraryItem`、`FillEmptyNodeFromMediaFile`、`FillEmptyNodeFromMediaReader`、`SetNodeMediaFromFile`、`SetNodeMediaFromReader`、`FillEmptyTextNode`、`FillEmptyTextNodeFromLibraryItem`、`UpdateTextNodeBody`、`SubmitNodeTask` 与单节点删除共用未终结任务锁。`AddNodeReference`、`RemoveNodeReference` 与 `RenameNode` 不受该锁限制，任务期间仍可修改画布连线、配置修订号与节点名称。`DeleteCanvasNodes` 在整批节点删除前复用同一 batch guard，任一目标节点有任务时整批保持原状。节点锁错误为 `generation.ErrNodeLocked`

任务成功、失败、取消或放弃后 generation 清理冻结行，上述受锁节点写入口和再次提交恢复可用。`SaveNodeConfig`、`SetConfigAsset`、`AddConfigLibraryReference`、`ApplySavedPrompt`、`ChangeNodeType`、`SetNodeContent`、`FillEmptyNodeFromAsset`、`FillEmptyNodeFromLibraryItem`、`FillEmptyNodeFromMediaFile`、`SetNodeMediaFromFile`、`FillEmptyTextNode`、`FillEmptyTextNodeFromLibraryItem`、`UpdateTextNodeBody` 与 `SubmitNodeTask` 共用 `withWritableNode` 的先读节点再校验写锁边界，提交成功后才发布节点变化；`RenameNode` 只使用常规 `Store.WithWrite`
