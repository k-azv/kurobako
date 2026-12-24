# node

管理节点身份、类型、名称、当前素材与生成配置，维护引用连线、设定卡动态绑定、版本选择、删除快照与撤销恢复；公开契约见 [service.go](service.go)，模型见 [model.go](model.go)，命名见 [naming.go](naming.go)，媒体导入见 [media_import.go](media_import.go)，配置见 [config.go](config.go)、[config_commit.go](config_commit.go)、[config_plan.go](config_plan.go)、[config_library.go](config_library.go)、[design_sheet.go](design_sheet.go)、[saved_prompt.go](saved_prompt.go)、[config_overwrite.go](config_overwrite.go)、[evaluated.go](evaluated.go)、[config_snap.go](config_snap.go) 与 [config_switch.go](config_switch.go)，版本见 [versions.go](versions.go)，复制见 [clone.go](clone.go)，引用见 [references.go](references.go)，批量改接见 [rewire.go](rewire.go)，带连线新建准备见 [wire_create.go](wire_create.go)，衍生图片节点准备见 [derived.go](derived.go)，删除恢复见 [delete_snapshot.go](delete_snapshot.go) 与 [restore.go](restore.go)，选区复制准备见 [copy.go](copy.go)

## 表与类型

`Migrations()` 版本 4 创建 `nodes`、`node_config`、`node_config_assets` 与 `node_references`，版本 7 为 `nodes` 增加 `name` 与 `name_is_auto`；`nodes` 保存当前素材、名称、可空 `selected_version_id` 与单调递增 `next_version_number`，`node_config` 保存配置 JSON 与单调递增 `revision`。类型为 `text`、`image`、`video`、`audio`

`SetNodeContent` 校验素材并固定类型；`ChangeNodeType` 只允许未固定节点，变化时同一事务删除独立素材槽位、重置默认配置、为保留连线重建带新 `id` 的槽位并递增 `revision`。`RestoreNodeContent` 委托 `RestoreNodeContentCaptured` 在节点写锁内返回提交前后快照供双向命令构造对侧基线，撤销无生成版本的首次填充时可解除类型锁，并在记录名称变化时还原快照保存的名称与 `name_is_auto`（自定义名称保持不变），`NodeContentRestore` 还可附带 `CheckExpectedTextBody` 与 `ExpectedTextBody` 校验文本正文基线；`SetNodeContent` 置空 `selected_version_id` 并保留版本

`ProjectSummary` 返回节点数、就绪媒体素材数、封面类型、`cover_media_url` 与可空 `cover_thumbnail_url`；封面优先取画布图片/视频节点当前素材，无媒体节点时回退本项目首个图片/视频素材，缩略图地址直接复用 [asset](../asset/README.md) `MediaPreview.ThumbnailURL`

节点内容写入（节点创建与删除、当前内容设置/空节点填充/替换、文本正文编辑、类型切换、重命名、配置保存与补丁、应用已保存提示词、版本选择与配置应用、版本删除、引用增删、撤销恢复与生成成果归档）在成功写事务内显式追加一次所属项目 `updated_at` 更新；同类型切换早退、`ReconcileConfigAssetIndex`、无净增或无删除的引用批量操作及未写入的跳过恢复保持原时间。`CreateNodeStatements`、`Prepare*Statements`、`DeleteSelectionStatements` 与 `RestoreNodesStatements` 只返回业务语句，不内置项目时间更新；实际执行这些语句的入口在确有写入时于同一事务追加一次。`BuildMediaOutcomeStatements` 与 `BuildTextOutcomeStatements` 返回的 `Statements` 自带一次所属项目时间更新，供成果终态事务原子提交

## 节点名称与自动命名

`Node` 公开 `name` 与 `name_is_auto`。创建画布节点的入口在同一 `Store.WithWrite` 内分配最小未占用的 `<类型前缀> <序号>`；类型前缀与编号模板来自生成 Go 目录，按发生瞬间的界面语言生成（`en` 为 `Text`/`Image`/`Video`/`Audio`/`Node`，`zh-Hans` 为 `文本`/`图片`/`视频`/`音频`/`节点`），名称落盘后冻结，切换界面语言不回改已有节点名称；查询与插入不释放写作用域，并发创建不会重名

空节点首填按来源取名：本地文件与本项目非 AI 素材取去扩展名后的素材名，生成成果、无名上传与临时位图回退类型默认名，重名追加 ` 2`、` 3`；资源库条目取条目名去扩展名且同一 Blob 的不同条目不共享名称；文本入口为 `FillEmptyTextNodeFromLibraryItem`/`PrepareNodeFromLibraryTextItemStatements`，普通 `FillEmptyTextNode` 保留原名，新建节点用机械默认名

只有 `name_is_auto = 1` 且内容为空的节点会在首次填素材或 `ChangeNodeType` 时改名；手动名称在后续内容与版本变化后保持。`RenameNode`（[naming.go](naming.go)）在独立写作用域写非空名称并置 `name_is_auto = 0`，空名称按类型重分配默认名并置回 `1`；`RenameNodeCaptured` 在同一写作用域内返回提交前节点快照，`RenameNode` 委托该入口；`RestoreNodeName`（[undo_restore.go](undo_restore.go)）按传入名称与 `name_is_auto` 写回并在写作用域内捕获被替换前的快照供撤销与重做构造反向命令；两者均不检查任务锁也不依赖 revision，`RenameNode` 发布 `renamed`。快照与撤销恢复保存两个字段；自动命名只避开当时已占用名称

## 媒体导入与预提交素材

`PreparedNodeMedia`（[media_import.go](media_import.go)）包装 [asset](../asset/README.md#媒体归档) 的 `PreparedMedia`，提交前持有受管文件所有权；`PrepareMediaFromFile`/`PrepareMediaFromReader` 经 `asset.PrepareMedia` 写入临时文件、探测并校验格式，拒绝文本素材。成功提交后调用方 `Commit` 移交所有权，否则 `Release` 删除未提交文件

`PrepareNodeFromPreparedMediaStatements` 在调用方 `Store.WithWrite` 内校验素材归属与类型规则并分配名称，返回满足 `blobs` → `project_assets` → `nodes` 顺序的语句；[project](../project/README.md#画布节点) 的两个 `CreateCanvasNodeFromMedia*` 将其与布局合并提交

`FillEmptyNodeFromMedia*`/`SetNodeMediaFrom*` 入口共用流程：校验节点、非文本、空节点填充要求与任务锁，准备媒体后在节点写锁内单事务写入。空节点首填写内容与自动名称；替换保持名称、清空 `selected_version_id` 并返回 `ImportNodeMediaResult`。成功后发布素材 `created` 与节点 `updated`，失败不产生素材、节点变更或通知并被 `Release` 清理

`VerifyDerivedImageSource`、`PrepareImageMediaFromReader`、`ValidateDerivedImageOperation` 与 `PrepareDerivedImageNodeStatements`（[derived.go](derived.go)）供 [app](../app/upload_handler.go) 与 [project](../project/README.md#画布节点) 校验并准备非配方衍生图片节点（当前支持 `DerivationOpImageCrop` / `"image_crop"` 与 `ImageCropParams`、`DerivationOpImageAnnotate` / `"image_annotate"` 与 `ImageAnnotateParams`，以及 `DerivationOpImageInpaint` / `"image_inpaint"` 与 `ImageInpaintParams`）：只读校验源节点存在、同项目且类型为 `image`（不检查源节点任务锁且不修改源节点），校验 `sourceAssetID` 为同项目就绪图片素材（不强制等于源节点 `current_asset_id`，同时支持历史版本预览与后台任务并发更新后的提交）；强校验输出 MIME 与源图契约一致，严格拒绝未知字段与尾随内容

- `image_crop`：维持源图格式契约（`image/jpeg` 须输出 `image/jpeg`，`image/png` 或 `image/gif` 须输出 `image/png`），验证裁剪矩形坐标、宽高、`aspect_ratio` 10 项枚举同时匹配源图与导出图实际像素（含 JPEG EXIF Orientation `5..8` 旋转宽高互换），归档名按 `<archiveAssetStem>-crop<ext>` 写入、节点自动命名为 `<源节点名> 裁剪` / `<SourceName> Crop`
- `image_annotate`：维持源图格式契约（`image/jpeg` 须输出 `image/jpeg`，`image/png` 或 `image/gif` 须输出 `image/png`），校验正整数 `source_width`/`source_height` 匹配源图逻辑像素及导出图实际像素（同享 JPEG EXIF Orientation `5..8` 兼容）、`annotation_count >= 1` 与非空 `tools_used` 数组（仅允许 `brush`、`arrow`、`rect`、`ellipse`、`text`，拒绝重复项且长度不超过 `annotation_count`，合法数组按固定顺序 `brush → arrow → rect → ellipse → text` 规范化序列化为 canonical JSON 落盘），归档名按 `<archiveAssetStem>-annotate<ext>` 写入、节点自动命名为 `<源节点名> 批注` / `<SourceName> Annotate`
- `image_inpaint`：无论源图为 JPEG、PNG 或 GIF 均强制要求无损 `image/png` 输出（消除有损重编码导致的未涂抹像素漂移并保留透明通道），严格反序列化 `ImageInpaintParams`（禁止未知字段，校验非空且 `<= 4000` Unicode 字符用户提示词、供应商与模型展示名快照、`1K`/`2K`/`4K` 分辨率、正方向显示尺寸 `source_width`/`source_height`、边界合法 `mask_bounds` 与 `0 < mask_coverage <= 1`），且对 JPEG EXIF 方向 `5..8` 仅接受旋转后显示尺寸并显式拒绝未旋转编码尺寸，归档名按 `<archiveAssetStem>-inpaint.png`、自动命名为 `<源节点名> 局部重绘` / `<SourceName> Inpaint`
- 公共落盘契约：空白源名回退当前语言图片前缀、重名递增并置 `name_is_auto = true`；新节点置 `type_locked = true`、`selected_version_id = ""`、`next_version_number = 1`、`HasDerivation = true` 与 `HasMetadata = false`，与 `PrepareNewNodeWithReferencesStatements` 共用默认图片模型及参考槽位规则构建初始配置（`revision = 1`）并按外键顺序返回 `blobs` → `project_assets` → `asset_derivations` → `asset_derivation_inputs` → `nodes` → `node_config` → `node_config_assets` → `node_references` 语句

## 生成版本历史与配置恢复

`GetNode`、`ListProjectNodeSummaries` 与 `EnrichNodeSummaries`（供 `project.GetCanvas` 为单快照读取的节点身份行补齐摘要）的 `version_count` 来自 generation 的 `CountNodeVersions`/`CountProjectNodeVersions`；当节点类型为 `image`/`video` 且 `version_count >= 2` 时，额外填充按 `version_number` 升序（同号按创建时间升序）排列的最近至多 3 条 `version_previews`（`NodeVersionPreview` 仅含 `id`、`version_number` 与可选 `media`，为空时在 JSON 中省略），0/1 版本及 `audio`/`text` 节点不查询也不下发该字段。项目级读取仅在存在符合条件节点时按筛出的候选节点 ID 分批调用 `generation.ListProjectRecentVersionRows`，单节点读取调用 `generation.ListNodeRecentVersionRows`（仅扫目标节点索引），并将产出素材合并进既有批量 `GetMediaPreviews` 一次性水合。`NodeProjectID` 在 `Store.WithRead` 内按节点 ID 解析所属项目供撤销服务串行化定位，节点缺失返回 `node_not_found`；`ListNodeVersions` 在 `Store.WithRead` 内按 `version_number` 升序读取并水合媒体预览，不检查任务锁

`NodeVersion` 透出 `candidate_index` 字段并随删除快照与 `RestoreVersionStatements` 端到端往返；`SelectNodeVersion` 在节点写锁内校验版本归属与成果素材，只更新当前素材、`selected_version_id` 与 `type_locked`，并在写锁内直接沿用已读取节点的 `version_previews` 构造提交后的节点快照返回，不额外查库；`DeleteGenerationVersion` 拒绝删除当前选用版本并返回 `ErrCannotDeleteSelectedVersion`，允许时只删版本单行

`ApplyVersionConfig`（[versions.go](versions.go)）在节点写锁内强校验 `expected_revision` 与非空 `expected_wire_signature`（任一不匹配返回 `ErrConfigRevisionConflict`），从版本成果单跳 `Asset Metadata` 恢复提示词、供应商、模型、模式与参数。既有连线按原顺序与角色保留；历史文本输入仅在已有连线指向同一素材时去重，断线文本跳过并计入 `skipped_unwired_text_count`，不创建独立素材。媒体输入按 `(asset_id, role)` 优先于 `(blob_id, role)` 与连线 1 对 1 去重，存活且非重复者以 `independent_asset` 替换旧槽位，同素材多角色分别保留；`removed` 或已删除输入计入 `skipped_removed_count`，同 Blob 多角色去重只针对已保留连线并保留 metadata 多槽位角色。结构化提示词按原 `slot_index` 重映射到复用的连线槽位或新建独立槽位 `id`，无法匹配或指向被跳过输入的引用保留 `fallback_label`（保存允许通过，提交返回 `prompt_ref_invalid`）。结果与递增 `revision` 同事务写入，分级校验诊断不阻止保存但阻止 `SubmitNodeTask`

`PrepareNodeFromVersionStatements`（[versions.go](versions.go)）供 [project](../project/README.md#画布节点) 在调用方 `Store.WithWrite` 内按历史归档版本构造独立新节点语句：校验源节点与版本同属目标项目且存在、输出素材就绪且为与源节点类型匹配的媒体类型（拒绝文本节点），不校验源节点任务锁也不限制 `version_count`。新节点以 `<源节点名> V<version_number>`（源节点名为空白时按当前界面语言回退节点类型默认前缀）经项目内自动命名查重分配唯一名称并置 `name_is_auto = true`，直接共享输出素材标识并置 `type_locked = true`、`selected_version_id = ""`、`next_version_number = 1`，不拷贝版本行或复制底层 `Blob`/`ProjectAsset`；初始 `candidate_count` 重置为 `1`（不继承源节点的批次数）。配置推导与 `ApplyVersionConfig` / `PreviewConfigOverwrite` 共用单跳 `Asset Metadata` 输入推导规则（[config_overwrite.go](config_overwrite.go)），不传入任何画布连线去重：存活且就绪的媒体输入全部挂载为新建 `independent_asset` 槽位并重映射提示词引用绑定，已删或未就绪输入计入 `skipped_removed_count`/`skipped_removed_names`，未移除文本输入计入 `skipped_unwired_text_count`/`skipped_unwired_text_names`（切片恒非 `nil`）；元数据缺失时返回 `config_restored = false` 与 `VersionBranchConfigFallbackMissing`（`metadata_missing`），跨项目元数据或参数 JSON 解析失败时返回 `VersionBranchConfigFallbackInvalid`（`metadata_invalid`）并保持默认空配置（不阻断建节点且不写 `node_config` 行），完整推导时写入初始配置（`revision = 1`）并置 `config_restored = true`

文本正文经 `UpdateTextNodeBody` 在节点写锁与任务锁内按内容调用 [asset](../asset/README.md) 的 `CreateTextStatements`/`EditTextStatements` 并发布素材与节点通知；`RestoreTextNodeBody` 委托 `RestoreTextNodeBodyCaptured` 在写锁内校验当前素材、选用版本与正文，切回既有素材时额外校验目标素材当前正文与捕获值一致，原地恢复因外部共享触发写时复制时返回已分叉的新独占素材与提交前后快照而不改动共享原素材

删除节点解除配置与画布布局引用，素材保留。`DeleteSelectionStatements` 先经 generation 未终结任务谓词校验整批节点，在同一写作用域捕获节点身份、配置、素材槽位、当前素材、选用版本、下一版本号、全部版本行与被删边（含目标配置 `role`、槽位序号与 `id`）；批次删边、从存活下游移槽并递增 `revision`，再删除版本与节点。`DeleteNode` 提交后先发布被删节点 `deleted`，再发布下游 `updated`

`RestoreNodesStatements` 拒绝重复、跨项目与已存在 ID，核查素材与版本产出，过滤已删独立槽位并累计 `SkippedAssetCount`/`SkippedVersionCount`。文本节点、从未持有媒体的空节点、仍有存活媒体或独立素材的节点可恢复；媒体全删的节点仅在配置保留非空提示词、相对默认参数的自定义配置，或存在指向存活/可恢复源节点的入边时恢复，否则计入 `SkippedNodeCount`；整批无一可恢复时返回 `ErrRestoreMediaDeleted`。`RestoreNodesOptions{RequirePrimaryAsset}` 为 `create_node` 与 `paste_nodes` 重做启用：按节点判定可恢复性，快照原有非空主内容素材缺失时仅将该候选节点置为不可恢复并计入 `SkippedNodeCount`（过滤其关联边并计入 `SkippedReferenceCount`，不再将该已跳过节点自身的主素材或其未恢复配置中的独立素材、版本重复计入 `SkippedAssetCount`/`SkippedVersionCount`），仅存活待恢复节点丢失的独立参考素材计入 `SkippedAssetCount`；整批（含单节点 `create_node`）无一可恢复时仍返回 `ErrRestoreMediaDeleted` 且不插入空节点；`RestoreNodesResult` 额外返回不序列化的 `RestoredReferences`（完成全部槽位分配与缺失槽位身份补齐后最终落盘的连线快照，含 `SlotID`、`Role` 与 `SlotIndex`）和 `RestoredBaselines`（逐恢复节点的 `VersionIDs`、`SucceededTaskIDs`、`CurrentAssetID`、`SelectedVersionID` 与 `TextBody`），已存在连线计入 `SkippedReferenceCount`。`EnsureNodesWritable` 在调用方写作用域内批量校验节点任务锁，`NodeOutcomeBaseline` 读取节点当前版本集合、成功任务集合与内容基线供删除重做守卫比对

恢复按外键顺序插入节点（`selected_version_id` 暂空、`next_version_number` 保留、当前素材仅存活时写入），恢复存活版本并在原选用版本恢复且仍为当前素材时回填 `selected_version_id`，恢复两端存活连线，写入过滤后的配置与 `node_config_assets`，最后为接收入边的下游补槽并递增 `revision`。补入槽位按快照 `SlotIndex` 升序插回，写回 `SlotID` 或分配新身份，下游新编辑与角色不变

`New` 接入 generation 服务与共享通知器；`CreateNodeStatements`（拒绝预设 `SelectedVersionID`）、`DeleteSelectionStatements`、`RestoreNodesStatements` 与 `DeleteProjectStatements` 返回 SQL 供调用方组合原子批次，`DeleteProjectStatements` 删除 `nodes` 并级联其余表

`NewOutcomeStatementBuilder` 的 `OutcomeBuilder` 供 generation 在已持写作用域内构造语句：媒体成果携带预分配 `VersionID` 与 `AdoptAsCurrent`，返回推进 `next_version_number` 的节点更新、版本号、归档主干名与 `node/updated`，不写版本表也不发素材通知（`AdoptAsCurrent = true` 时同步更新 `current_asset_id` 与 `selected_version_id`，流式后续成功候选传 `false` 仅递增 `next_version_number` 并置 `type_locked = 1` 而不改动当前主卡）；文本成果返回正文语句、`OutputAssetID`、素材通知、`node/updated` 与覆写前 `TextOverwriteSnapshot`（含项目/节点 ID、覆盖前正文与非空判定、旧/新素材 ID、选用版本 ID 与类型锁），供文本成功提交在撤销边界登记 `text_body` 恢复而不由构造器自身写撤销栈。`OutcomeBuilder` 同时实现 `generation.RetryNodeVerifier`（`VerifyRetryTargetNode(ctx, projectID, nodeID, expectedKind)`），在原地重试已持有的 SQLite 写事务内复用目标节点查询校验存在性、项目归属与类型匹配：节点缺失返回 `node_not_found`，归属或节点类型不匹配返回 `retry_node_kind_mismatch`（防止全失败空节点切换类型后被原地重试）。构造器不开启事务、不通知；归档主干名清洗非法字符并去除首尾空白与点，为空按归档瞬间界面语言回退类型前缀，落盘后不回改

## 节点引用

`AddNodeReference` 校验两节点存在、同项目且不同并拒绝重复，在同一事务插入 `node_references`、确保目标配置含对应槽位并递增 `revision`，目标无配置时先写默认配置。新槽位分配持久化 `id`；`RemoveNodeReference` 的断线快照记录 `role`、`SlotIndex` 与 `SlotID`，撤销经 `RestoreNodeReference` 写回原 `id`，普通重连改用新 `id`。`RemoveNodeReferenceCaptured` 在单写锁与事务内捕获实际移除边的 `DeletedReferenceSnapshot`；`RestoreNodeReference` 委托 `RestoreNodeReferenceCaptured`，目标边已存在时不写库、不递增 `revision` 并返回 `applied=false`，否则空闲原 `SlotID` 精确恢复、外部占用冲突时改分配新的唯一 `SlotID`，返回最终落盘快照。`RemoveNodeReferenceCapturedIfSlotMatches` 与 `RemoveNodeReferenceCaptured` 共用单写锁与事务实现，额外校验目标配置对应槽位的 `id` 等于期望 `SlotID`，槽位存在但身份不符时不删除连线、不写配置、不推进项目时间也不发布通知并返回 `removed=false`。角色优先取接受源类型、未超限且无互斥的 `reference`，否则取其他兼容角色，无法解析模型或无兼容角色时回退 `reference`，专职图片角色已满不重复返回 `last_frame`。模式只提供专职图片角色时，增删与保存按图片顺序重规范，文本槽位不变，超容量图片存为非专职 `reference` 交分级校验。`RemoveNodeReference` 供画布删线与文本参考移除共用，有连线时删边、移槽、重规范并递增 `revision`，无连线时幂等成功且不通知

`AddNodeReferencesCaptured`/`AddNodeReferences` 在单次写锁与事务内按传入顺序去重批量建引用；缺失或跨项目源混入有效源时整批回滚，自环与已存在边跳过。写入把已有实时边（含缺槽位边）与配置槽位按源 ID 去重合并后追加并重规范专职图片角色，`revision` 只加一次并发布单次通知；净增为空不写库不通知。`RemoveNodeReferencesCaptured`/`RemoveNodeReferences` 在同写锁与事务内从删除前配置捕获全部移除边的 `role`、`SlotIndex` 与 `SlotID`，删除边与槽位、重规范并单次递增 `revision`，边均不存在时不写库不通知。`RestoreNodeReferences` 在单写锁与事务内先校验全部来源节点存在、非自引用且同项目，任意非法或缺失时整批回滚且不改变配置与 `revision`，再过滤当前已有边仅恢复缺失子集并按原 `SlotIndex` 稳定排序插入槽位、去重 `SlotID`、重规范专职图片角色、单次递增 `revision` 并返回实际新增来源 ID；净增为空时不写库不递增 `revision`。连线增删与恢复（含 `RestoreNodeReference`、`RestoreNodeReferences`）均不受任务锁限制

批量改接整束输出连线与方向中性回放见 [rewire.go](rewire.go)：`PreviewRewireNodeReferences` 在单次只读 JOIN 快照内对 `text`/`image`/`video`/`audio` 四类源返回 `RewirePreview`（`OutgoingTargetIDs` 与 `CompatibleTargetIDsByKind`，零写库且不推进项目时间）；`RewireNodeReferences` / `RewireNodeReferencesCaptured` 在单一写作用域与单事务内校验双源同项目（缺失返 `node_not_found`、跨项目返 `incompatible_node_reference`，自改接零写库返回空结果），同类换源直通保留原槽位角色（不受未配置/停用/保护态或既有超配额阻断），跨类型换源基于移除原源槽位后的剩余输入集合按目标可用模型与 `InputMode` 校验类型接受度、角色可用性与配额（无可用模型或模式回退 `"reference"`，绝不自动切换下游 `InputMode` 或改写参数/提示词），跳过项按 `self_target`、`already_connected` 与 `incompatible_slot` 原样保留原边；对净可改接子集原地替换 `SourceNodeID`、严格保留原 `SlotID` 与 `SlotIndex`（缺配置槽位时补建新身份），跨类型变更后按槽位顺序规范化专职有序图片角色，递增各目标 `revision` 并仅追加单次项目 `updated_at` 更新；净改接为 `0` 时零写库不通知，提交后按确定性顺序发布各实际变更目标 `updated`。`RestoreRewiredNodeReferences` 供双向撤销/重做共用：接收源缺失返 `SourceUnavailable` 零写库，逐目标校验存活、当前边、`SlotID` 匹配与无重复边且不因当前模式拒绝历史不兼容旧源而丢线，跨类型回放同样规范化专职有序图片角色并返回实际提交记录与跳过数。上述批量改接与回放入口均不受任务锁限制

画布连线事务见 [references.go](references.go)，角色、准入与模式择优纯规则见 [reference_rules.go](reference_rules.go)。`PrepareNewNodeWithReferencesStatements`（[wire_create.go](wire_create.go)）供 [project](../project/README.md#画布节点) 在调用方 `Store.WithWrite` 内按去重保序的源节点列表准备带入边新节点语句：校验目标类型与全部已存在源节点同属目标项目（跨项目返 `incompatible_node_reference`），过滤并发缺失源节点（存活为 0 时零写库返 `source_node_not_found`）且不检查源节点任务锁；分配本地化自动编号名称（`type_locked = false`、`next_version_number = 1`），存在可用默认模型时调用 [reference_rules.go](reference_rules.go) 的模式择优纯规则严格按 `Capabilities.Modes` 声明顺序执行 3 级 Schema 规则选择兼容 `InputMode`（第 1 级全满足类型覆盖、单项/总媒体上限及全部 `Min > 0` 必填角色互不互斥的联合分配；第 2 级先选覆盖全部源类型、再退而选接受任一出现媒体类型的首个模式；第 3 级回退首个模式）并初始化该模式默认参数、按源顺序分配兼容角色且归位专职有序图片角色；无默认模型或只读保护态时写入空模型默认配置并将全部槽位设为 `reference`，返回 `PreparedWiredNode{Node, ConnectedSourceIDs, Statements}`（`revision = 1`、全新唯一持久化 `SlotID`，不修改源节点）。引用由 `node_references` 维护，节点删除时外键清理；`GetNode` 与 `ListProjectNodeSummaries` 返回源节点 ID、类型、当前素材 ID 与媒体展示，读取时跟随源节点当前内容。引用只含直接来源；删除撤销时序见 [project](../project/README.md#画布节点)。节点层 `FillEmptyNodeFrom*Captured`、`FillEmptyTextNode*Captured`、`SetNodeContentCaptured` 与 `SetNodeMediaFrom*Captured` 在节点写锁内捕获提交前 `NodeContentSnapshot`，供撤销服务将空节点首填与已有内容替换均登记为单条内容撤销项

## 项目复制

`PrepareProjectClone` 接收项目素材与项目设定卡（`designSheetIDMap`）两份映射并返回节点、配置与连线克隆语句及节点 ID 映射：按 `nodeOrder`（来自画布 `z_index ASC,rowid ASC`）优先、其余按 `rowid` 复制节点并保留名称、自动命名标记、类型锁定与 `next_version_number`。版本语句排在节点前以满足选中版本外键；配置保留槽位 `id` 与结构化提示词 token，重映射 `source_node_id`、`independent_asset` 的 `asset_id` 及命中 `designSheetIDMap` 的项目范围 `design_sheet_id`（全局设定卡与缺失绑定保持原值），并重建 `node_config_assets` 索引；连线端点重映射并保留指向空节点的边。当前素材、选中版本、配置引用或连线端点缺少已克隆映射时返回错误，由调用方整笔回滚；该入口只构造语句，不提交事务或发布通知

## 画布选区复制准备

`PrepareCopiedNodesStatements(ctx, projectID, inputs, copySuffix)`（[copy.go](copy.go)）供 [project](../project/README.md#画布剪贴板复制粘贴与复刻) 在调用方 `Store.WithWrite` 内单批次准备节点副本语句（不提交事务也不发布事件）：

- 媒体节点主内容在写锁内通过 `GetAssetSummaries` 核验同项目就绪且类型匹配；存活则直接共享原 `current_asset_id` 并设 `type_locked = true`（零 Blob 与项目素材复制），缺失或未就绪则按节点跳过并计入 `SkippedNodeCount`/`SkippedAssetCount`（其关联内部边一并跳过）；非空文本节点经 `CreateTextStatements` 在同事务内创建独立专属文本 `ProjectAsset` 并写入冻结正文；空节点保持 `current_asset_id = ""` 与 `type_locked = false`；全部副本归零版本历史（`selected_version_id = ""`、`next_version_number = 1`、零版本行）
- 命名复用自动命名查重规则（见 [naming.go](naming.go)）：基于源名称（空白回退当前语言节点类型前缀）剥离尾部已有的 `copySuffix` 或 `copySuffix <正整数>`（剥离后主干须非空，避免纯后缀名被剥空），再拼接 `copySuffix`（空则回退 `locales.CanvasNodeCopySuffix()`），一次性在项目内与本批次内查重递增编号并全部设 `name_is_auto = true`（重复粘贴同一快照或连续复刻副本均不叠套后缀）
- 仅依据冻结 `IncomingSourceIDs` 存在的真实入边重映射选区内部边与存活的同项目外部源跨界入边（绝不复活幽灵配置槽位），为全部保留参考槽位保持原顺序与语义角色并分配全新持久化 `SlotID`，配置写入 `revision = 1` 并重建 `node_config_assets`；无配置源节点只重建有效 `node_references` 行而不伪造 `node_config`；已删外部源节点与失效 `independent_asset` 槽位跳过并计入跳过计数，提示词中指向被跳过或已失效槽位的引用分配不在新槽位表中的孤立 `SlotID` 并保留原 `FallbackLabel`（遵循 ADR 0009）

## 跨项目 Blob 复用与资源库授权

`AttachLibraryItems`/`AttachLibraryTextItems` 注入 `LibraryItemReader`/`LibraryTextItemReader`；`AttachDesignSheets` 注入只读 `DesignSheetReader`（[design_sheet.go](design_sheet.go)），node 模块不导入 library 包。桌面入口委托 [library](../library/README.md#素材条目) 与 [设定卡](../library/README.md#设定卡) 的授权读取按 `targetProjectID` 校验，跨项目返回 `library.ErrScopeMismatch`，未注入时相应入口拒绝执行

## 设定卡动态绑定与提交展开

`ReferenceSlot` 支持 `kind = "design_sheet"`：持久化 JSON 仅存 `id`、`kind`、`design_sheet_id` 与固定 `role = "reference"`，不缓存设定卡名称、描述或媒体列表，每次读取配置批量实时水合非持久化预览视图 `design_sheet`（含 `missing` 与逐项 `compatible` 标志）。`node_config_assets` 不索引设定卡，资源库删除设定卡不受画布节点反向阻断，引用槽位与提示词胶囊降级为失效红态（`design_sheet_missing` / `missing_design_sheet`）

读取求值、准入统计、跨模型换框裁剪与任务提交共用同一设定卡展开投影规则：专职有序图片模式或无通用 `reference` 角色的模式判定整卡不可用（`design_sheet_unavailable_in_mode`）；其余模式仅过滤出通用 `reference` 接受的兼容媒体项参与配额统计与路径诊断，零兼容媒体时仅在接受 `text` 且特征描述非空时按 `PromptContextOnly` 上下文保留（不占媒体配额、不满足 `music` 歌词输入），否则报 `design_sheet_no_compatible_inputs`；同一设定卡兼容媒体按 `SlotID` 全有或全无参与配额与引用有效性判定，非空特征描述通过 `evaluated.has_implicit_prompt_content` 参与有效提示词判定；同节点禁止重复挂载同一 `design_sheet_id`（`design_sheet_already_referenced`），跨模型换框按目标模式整卡裁剪，同模型切模式保留槽位

`AddConfigDesignSheetReference` / `AddConfigDesignSheetReferenceWithTransition` 在单写锁与单事务内依次校验任务锁、`expected_revision`、授权存在、同节点防重、目标模式与剩余配额后分配新 `SlotID` 追加槽位，供参考选择器、提示词 `@` 菜单、资源库引用与画布拖放共用。`PreviewConfigOverwrite` 将现有 `design_sheet` 槽位与 `independent_asset` 一并视作待替换的非连线槽位；画布复制（[copy.go](copy.go)）与删除恢复（[restore.go](restore.go)）批量核验存活状态，存活保留绑定（复制分配新 `SlotID`、恢复保留原 `SlotID`），已删除则跳过并计入 `SkippedAssetCount`

`SubmitNodeTask` 在单事务内按槽位顺序展开兼容媒体项并经 `ReuseBlobInProjectStatements` 复用登记为 `ProjectAsset`（按 `blob_id` 去重，经 `generation.TaskSubmission.PreStatements` 与 `PendingAssets` 原子提交，失败零残留）；绑定设定卡的 `@` 引用原位展开为兼容媒体序词序列及冻结特征描述，未引用且描述非空的已挂载设定卡按槽位顺序追加描述文本至归档提示词末尾，随后再处理未引用上游文本节点。历史 `Asset Metadata` 仅记录单跳展开后的输入与冻结提示词，零耦合可变 `design_sheet_id`

`FillEmptyNodeFromLibraryItem` 在 `Store.WithWrite` 内以 `ErrNodeNotEmpty` 拒绝非空节点，经授权条目与 [asset](../asset/README.md) 的 `ReuseBlobInProjectStatements` 登记或复用同一 `blob_id` 的 `ProjectAsset`，名称按条目名分配，素材、内容与名称同事务提交；新建素材时发布 `AssetResource` 的 `created` 与 `NodeResource` 的 `updated`。`FillEmptyTextNode` 只接受空文本节点，在写锁与任务锁内校验类型并写正文与机械默认名，同样发布两类通知

`PrepareNodeFrom*Statements` 系列供 [project](../project/README.md#画布节点) 组合节点、素材与布局的单事务批次，在同一写作用域分配名称并返回节点视图与 SQL 批次；自身不提交、不通知，已保存提示词入口额外返回新建素材标识，待提交媒体文件由 `PreparedNodeMedia` 管理

## 已保存提示词应用

`AttachSavedPrompts`（[saved_prompt.go](saved_prompt.go)）注入 `SavedPromptReader`；桌面入口委托 [library](../library/README.md#已保存提示词) 的 `GetAuthorizedSavedPrompt` 按 `targetProjectID` 校验，跨范围返回 `library.ErrScopeMismatch`，node 模块不导入 library 包

`ApplySavedPrompt` 在节点写锁内先强校验 `expected_revision` 与非空 `expected_wire_signature`（冲突返回 `ErrConfigRevisionConflict`），再校验节点类型，把 `params_json` 解析为 `map[string]string` 并保留现有连线及顺序与角色。附件按 `slot_index` 升序：同一 `(blob_id, role)` 已由保留连线提供时消耗一次匹配，其余按 `blob_id` 每批只登记一个 `ProjectAsset`；旧 `independent_asset` 由附件替换。结构化提示词按原 `slot_index` 映射到复用连线或新建独立槽位 `id`，无法匹配的引用（含 detached）保留 `fallback_label`（保存允许通过，提交返回 `prompt_ref_invalid`）。素材、槽位与递增 `revision` 同事务提交；供应商已删除时保留提示词、参数与附件并提示重新选型

`PrepareNodeFromSavedPromptStatements` 与 `ApplySavedPrompt` 共用参数解析与附件准备，构造新节点的自动名称、配置与附件语句并返回视图、SQL 批次与新建素材标识；`CreateCanvasNodeFromSavedPrompt` 将其与布局合并提交

## 配置覆写预览

`PreviewConfigOverwrite(nodeID, target)`（[config_overwrite.go](config_overwrite.go)）只读单跳支持 `target.kind` 为 `version`（带 `version_id`）或 `saved_prompt`（带 `saved_prompt_id`），与 `ApplyVersionConfig`、`ApplySavedPrompt` 及 `SelectNodeVersionWithConfig` 共用同一规划核：先在当前写作用域内按 `node_references` 对齐当前配置槽位并水合每个 `node_reference` 的实时 `nodes.current_asset_id`，再生成规范化 `basis.wire_signature`（仅含 `node_reference` 的 `source_node_id`、`asset_id` 与归一化 `role`，无连线固定为 `[]`）；预览不写配置、不递增 `revision`、不创建素材

预览返回 `needs_confirm`、`basis(revision, wire_signature)`、`source_kind` / `version_number` / `source_name`、`before_model` / `after_model`（解析目标模型 `available` / `disabled` / `unavailable` 三态、展示名与保护态）、`model_changed`、带可读 `fallback_label` 的 `prompt_before` / `prompt_after`、`prompt_changed`、`changed_parameter_keys`、`preserved_wire_count` 与 `replaced` / `added` / `skipped` 参考明细；`needs_confirm` 依据当前提示词在有效槽位集合上是否有内容、是否存在独立素材槽位，以及模型、输入模式与参数相对当前类型默认配置的差异判定。版本目标复用三阶段 `(asset_id, role)` 优先于 `(blob_id, role)` 连线匹配与跳过统计；已保存提示词目标校验附件 `blob_id`、非文本类型与角色匹配，预览阶段仅列出待新增附件，提交阶段按 `blob_id` 复用或创建本项目素材并与配置更新同事务提交。历史配置指向已停用或不可用模型时预览与三条应用入口仍照常完成字面恢复，由生成面板按三态提示引导启用或重选

三条应用入口均以调用方原样回传的 `basis` 在同一 SQLite 写事务内强校验 `expected_revision` 与非空 `expected_wire_signature`；`ApplyVersionConfig` 同时保留 `expected_selected_version_id` 校验，`SelectNodeVersionWithConfig` 仅在 `apply_config = true` 时校验配置基线，纯切版本跳过配置基线校验

`AddConfigLibraryReference`（[config_library.go](config_library.go)）在写作用域内按 `expected_revision`、资源库授权、角色/类型与上限互斥、媒体配额、共享 Blob 登记、事务提交执行，失败不创建 `ProjectAsset` 也不递增 `revision`。`VerifyCurrentNodeContent` 供 `library.NodeContentChecker` 校验来源节点、类型与当前成果

## 生成配置

`GetNodeConfig`、`SaveNodeConfig` 与 `SetConfigAsset` 管理供应商、模型、输入模式、提示词、参数、顶级 `candidate_count`（媒体节点归一化至 `1..4`、默认 `1`，文本强制 `1`；不进入供应商 `Params`、`AssetMetadata.ParamsJSON` 或 `SavedPrompt`，跨模型切换与画布复制保留，配置覆写预览与版本/已保存提示词应用均保留目标节点既有值且不计入变更差异，提交后原样保留并参与 `node_config` 撤销/重做）、修订号与有序参考槽位。提示词以 `[]generation.PromptToken` 持久化：`text` 保存文本，`ref` 保存槽位 `slot_id` 与显示名 `fallback_label`；失效引用仍可保存、重载与撤销，仅在提交级校验返回 `prompt_ref_invalid`。所有配置读视图（`GetNodeConfig`、`UpdateNodeConfig`、`PlanNodeConfigEdit`、`CommitPromptEdit`、`AddConfigLibraryReference`、`ApplySavedPrompt`、`ApplyVersionConfig`）内嵌后端唯一权威求值视图 `evaluated: EvaluatedNodeConfig`（[evaluated.go](evaluated.go)），包含 `model_status`（`available` / `disabled` / `unavailable`）、`protected_mode`、`provider_name`、`model_display_name`、`active_mode`、按当前模式裁剪的 `modes`、逐参数 `parameters`（`effective_value`、`locked` 与 `lock_source_code` / `lock_source_fallback_label`、约束禁用的 `disabled` 与 `disabled_reason_code` / `disabled_reason_params`、逐选项禁用原因）、底栏 `summary_items`、`input_path_issues`、去重后的 `submit_errors` / `warnings` 与 `can_submit`。`GetNodeConfig` 通过 generation 的 `ResolveModelForNode` 解析三态与保护态（保护态绝不抛错），按模式投影参数、把跨参数约束投影为选项禁用与参数禁用、把协议 `ExtraValidator` 与缺失 `FileUploader` 的强依赖诊断收口到 `input_path_issues` 与 `submit_errors`；参数校验先经 `generation.EffectiveParamValues` 过滤当前模型/模式未声明或隐藏的遗留持久化参数（不改写磁盘值），再调用 `ValidateSchemaInputs` 与 `ExtraValidator`。`prompt_slot_issues` 为按槽位 id 索引的结构化问题映射，克隆与初始化均深拷贝 `Params`。槽位 `id` 在重排、角色变更与模式或模型切换时保持不变，同一素材的多个独立槽位各自拥有 `id`，缺失身份的外部写入在提交时补齐。持久化 JSON 只保存配置事实，`revision`、`evaluated`、`ordered_image_mode`、`reference_admission` 与诊断字段是读取视图，读取时 `expected_revision` 等于 `revision` 并作为保存的乐观锁前置条件；无记录时返回 `revision = 0` 与首个可用供应商、模型和默认参数（由 `DefaultModelForKind` + `DefaultParamValues` 计算），无可用供应商时 `evaluated.model_status` 为 `unavailable`

`ReferenceAdmission` 与 `AssessConfigReferenceAdmission` 提供只读准入：前者暴露模型/模式就绪、各媒体类型配额与可用角色，后者按素材 MIME、源类型回退与最新配置计算角色与配额，返回 `ReasonCode`（`not_loaded`、`text_not_accepted`、`media_not_accepted`、`kind_limit_reached`、`media_limit_reached`、`no_available_role`）与 `ReasonParams`，拒绝顺序固定为配置未加载、类型不接受、数量上限与无可用角色，查询不写存储、不递增 `revision`。`GetNodeConfig` 用单条 JOIN 在 `Store.WithRead` 内读取节点、连线、源内容与配置，保证同一已提交快照

每次写配置从有序独立引用重建 `node_config_assets` 并同事务提交，索引 `reference:<index>:<role>` 的 `index` 包含其前的连线槽位；启动时校验并重建不一致索引，独立素材已删除时清理引用并递增修订号。`SetConfigAsset` 按素材 ID 去重追加并指定角色。`SaveNodeConfig`、`UpdateNodeConfig` 与 `AddConfigLibraryReference` 由调用方传入 `expected_revision` 执行乐观锁校验，`ApplyVersionConfig`、`ApplySavedPrompt` 与 `SelectNodeVersionWithConfig(apply_config=true)` 额外强校验非空 `expected_wire_signature`，冲突返回 `ErrConfigRevisionConflict`；`AddNodeReference`、`RemoveNodeReference`、`ChangeNodeType` 与 `SetConfigAsset` 在节点写锁内读取当前 `revision` 并在成功写入时单调递增。`SaveNodeConfig` 保存前校验源节点、独立素材、供应商、模型能力、预览与分级校验，成功后同事务替换索引、`node_references` 与配置并返回内存视图；供应商或模型已删除时仍可保存并在 `evaluated.submit_errors` 中返回 `provider_unavailable` / `model_unavailable` 等问题

`CommitPromptEditWithTransition`（[config_commit.go](config_commit.go)）供提示词编辑会话结算调用：在写作用域内校验任务锁与 `expected_revision`，先构造完整读取视图再提交事务；仅当归一化最终提示词与已存提示词不同时写库并发布 `node/updated`、递增 `revision`，相同时零写库且不递增 `revision`；返回的 `NodeConfigTransition` 携带归一化基线与最终提示词供撤销栈判定净变更

`PlanNodeConfigEdit`（[config_plan.go](config_plan.go)）提供无持久化只读推演，操作包括 `switch_input_mode`、`switch_model`、`reorder_references`、`set_reference_role`、`remove_reference`、`add_independent_asset` 与 `refresh_view`；`switch_model` 经 `ResolveModelForNode` 解析，失败时返回 `provider_unavailable_reselect`、`model_unavailable_reselect`、`model_disabled`、`model_node_kind_mismatch` 或 `provider_store_protected`，无 catalog 返回 `generation_service_unavailable`，参数按目标模型默认值换框重置（与 `UpdateNodeConfig` 共用 `applyCleanModelSwitch`：目标支持当前或指定输入模式则保留，否则回落目标默认模式并按角色、类型、配额与互斥逐槽裁剪不兼容参考槽位，不继承旧模型参数），参考操作按需重规范专职图片角色；推演不锁节点、不写 SQLite、不递增 `revision`、不通知，推演结果同样内嵌 `evaluated`

读取时 `node_reference` 取源节点当前内容，无内容时保留槽位、准入与角色但标记 `Input.Empty`；读取与提交共用判空：媒体源看当前素材标识，文本源看标识、素材存在性与 `TrimSpace` 正文。`independent_asset` 绑定本项目素材并纳入一级删除保护；保存校验归属与类型并经 [generation](../generation/README.md#分级校验) 返回诊断，提交按有效输入复检；前端保存、撤销与上传预留契约见 [画布交互与媒体查看器](../../docs/architecture.md#画布交互与媒体查看器)

## 生成任务与锁

`UpdateNodeConfig` 在同一 SQLite 写事务内对跨参数互斥约束执行确定性自动吸附（[config_snap.go](config_snap.go) `autoSnapParamsForMode`）：先清理 Hidden 参数并强制 Locked 默认值，`modeChanged` 时把不在新合法选项集且非自定义值的参数回退到模式默认值；随后固定点迭代匹配当前模式 `WhenParam -> TargetParam` 约束，仅当主参数在本次 patch 被显式修改、被吸附或切换模式，且目标参数未被本次 patch 显式指定时触发吸附。候选交集按约束 `AllowedValues` 声明顺序与模式选项求交，当前值非法时数值型取距离最近合法值（平局优先接近默认值或序前项），非数值型优先默认值再取首项；吸附与主参数变更同事务落盘并返回最新 `NodeConfig`（含最新 `evaluated`），`NodeConfigTransition` 完整捕获前后快照以支持单次撤销恢复两个参数。切换模型或供应商时在同一事务内执行换框重置，并将裁剪或重排后的参考槽位原子同步重建 `node_references` 表；`applyModelRules == false` 的项目撤销时间线字面恢复放行目标模型 `disabled`、`unavailable` 与双损坏只读保护态，仅拒绝非保护态的节点类型不匹配，同时保留修订号、提示词防覆盖、节点锁与版本联合撤销守卫

项目撤销恢复经 `RestoreNodeConfigFieldsWithTransition` 返回事务内实际提交的 `NodeConfigTransition`；`NodeConfigPatch.ExpectedPromptSlotSources` 记录待恢复提示词引用槽位的期望来源（`node_reference` 比对 `Kind + SourceNodeID`，`independent_asset` 比对 `Kind + AssetID`，`design_sheet` 比对 `Kind + DesignSheetID`），配置提交与 `RestoreNodeTypeChecked` 在最终 `References` 三路合并后统一校验来源，槽位来源已被外部占用改绑时不覆盖当前提示词，仅提示词补丁返回未应用。`RestoreNodeVersionAndConfig` 在节点写锁与单事务内校验现状并原子恢复版本指针与匹配配置，返回 `BeforeContent`、`ConfigTransition`、`ConfigSkipped` 与 `Applied`，内容与配置均未写入时不提交事务、不推进项目时间；`RestoreNodeTypeChecked` 在写锁内依次校验任务锁（`ErrNodeLocked` 可重试）、预期当前类型（不匹配返回 `ErrUndoTargetChanged`）与 `TypeLocked`（返回 `node_type_locked`），并返回实际前后快照与配置过渡供反向命令构造

求值与 `SubmitNodeTask` 共用判空：空标识或 `TrimSpace` 后为空的文本置 `Empty`，其他读取错误返回；`node_reference` 按源节点当前 `current_asset_id` 读取，无内容或素材不存在时置 `Empty`；`independent_asset` 不豁免。仅当无有效文本输入且提示词无非空白文本或有效引用时触发 `prompt_required`，引用绑定已移除槽位、空来源或模式拒绝输入时返回 `prompt_ref_invalid`

`SubmitNodeTask` 在统一节点写锁边界内重读节点、配置与连线，执行 generation 的节点任务谓词，再按引用顺序解析源内容与独立素材，使用素材实际 kind、name、asset id 与正文，保留空引用并传播其他读取错误，只冻结可用输入并保留顺序与角色与 `source_node_id`。提交前调用与读取视图相同的 `evaluateConfig`，校验输入模式、参数取值、`ExtraValidator.ValidateExtra` 与强制 `FileUploader` 可用性；双损坏只读保护态返回 `provider_store_protected`，禁用模型返回 `model_disabled`，缺失供应商/模型返回 `provider_unavailable_reselect` / `model_unavailable_reselect`，模型类型不匹配返回 `model_node_kind_mismatch`，其余问题把 `evaluated.SubmitErrors` 经 `platform.NewValidationAppError` 编码为 `config_validation_failed`（保留完整 `Code`、`Field` 与 `Params`，含 `provider_file_uploader_required` 等），失败不写任务或冻结行。通过后以 `EffectiveParamValues` 过滤后的有效参数与归一化 `CandidateCount` 提交，`generation.SubmitTask` 在同一写事务内冻结 `execution_snapshot_json`（解析后 `binding`、有效连接地址、节点类型与输入模式、有效参数、`requested_count`、`execution_mode`、文本能力与三值 `cancel_capability`，不含凭据）并创建 `pending` / `not_sent` 任务与全部候选行；`slot_id` 按冻结顺序映射为跳过空槽后的 `slot_index`，提示词改写为 `[]asset.ArchivedPromptToken`（引用 `fallback_label` 取源节点当前 `nodes.name`，为空回落 token 快照，独立素材取去扩展名名称；机械素材名按提交瞬间界面语言生成 `<类型前缀> <序号>` 并冻结落盘）。无法解析为冻结输入的引用拒绝提交；空首帧即使尾帧有效也返回 `role_required`。提交回调在写作用域退出后同批发布 `task/created` 与 `provider/tasks_changed` 并唤醒调度器，失败不通知也不入队

配置保存与撤销恢复、内容写入与恢复、类型切换与恢复、文本正文更新与恢复、版本切换与恢复、任务提交及单节点删除共用未终结任务锁；连线增删、连线恢复、批量改接与回放及 `RenameNode` 不受限制。`DeleteCanvasNodes` 删除前复用同一 batch guard，任一节点有任务时整批保持原状，锁错误为 `generation.ErrNodeLocked`。任务终结并清理冻结行后受锁入口恢复；受锁入口共用同一写锁边界，提交成功后才发布节点变化

验证：`go test ./internal/node`
