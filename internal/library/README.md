# library

`library` 管理项目与全局资源库的文件夹、素材条目、已保存提示词及参考附件、设定卡（Design Sheet）及有序媒体项，公开契约见 [service.go](service.go)、[folders.go](folders.go)、[assets.go](assets.go)、[prompts.go](prompts.go)、[design_sheets.go](design_sheets.go) 与 [clone.go](clone.go)

## 范围与持久化

`Migrations()` 创建 `library_folders`、`library_asset_items`、`saved_prompts`、`saved_prompt_attachments`、`library_design_sheets` 与 `library_design_sheet_items`。项目条目使用 `ScopeProject` 并携带有效 `project_id`，全局条目使用 `ScopeGlobal` 且 `project_id` 为空；项目范围写入经 `asset.EnsureProjectExists` 校验，全局范围拒绝非空 `project_id`

项目范围的文件夹增改移删、素材条目保存/导入/重命名/移动/删除、已保存提示词保存/重命名/移动/删除与设定卡创建/编辑/重命名/移动/删除在提交事务内显式追加一次所属项目 `updated_at` 更新；全局范围写入、授权读取与项目删除语句构造保持原时间

## 项目复制

`CloneProjectStatements(ctx, srcProjectID, dstProjectID, now)` 只克隆 `scope='project'` 且归属源项目的文件夹、素材条目、已保存提示词与附件、设定卡与有序媒体项，并返回 `(statements, designSheetIDMap, err)`，不触碰全局资源库；文件夹按父先于子拓扑输出，缺失父目录、孤儿或存在环时返回错误；素材条目、提示词附件与设定卡媒体项共享不可变 `blob_id`，保留目录归属、名称、正文、特征描述、顺序索引、提示词配方与附件槽位、角色、类型和名称，全部克隆记录的 `created_at` 与 `updated_at` 写为 `now`。该入口只构造语句，不提交事务或发布通知，由项目复制事务与目标项目记录一并提交

## 文件夹

`CreateFolder`、`RenameFolder`、`MoveFolder` 与 `DeleteFolder` 均在 `Store.WithWrite` 内校验归属：父目录必须同 `scope` 与 `project_id`，`MoveFolder` 拒绝自移与祖先环并返回 `ErrFolderCycle`，`DeleteFolder` 在子目录、素材条目、提示词或设定卡存在时返回 `ErrFolderNotEmpty`

## 素材条目

`SaveProjectAssetToLibrary` 从 `asset.GetAsset` 读取来源素材，剧本保存 `text_body` 且不持有 `blob_id`，媒体条目保存来源 `blob_id` 且不复制上游输入或 metadata。`SaveTextToLibrary` 独立保存正文，名称去除首尾空白后不能为空。`ImportMediaFile` 在写锁外经 `asset.PrepareBlobFromFile` 归档，再在同一写作用域内校验目录与项目并单事务提交 `blobs` 与条目；文件所有权与失败清理遵循 [PreparedBlob 契约](../asset/README.md#媒体归档)

`ListLibrary` 在 `Store.WithRead` 内返回指定范围的文件夹、素材条目、已保存提示词与设定卡，附件与设定卡媒体项有界批查并水合 `MediaPreview`；`ListMediaItems` 合并项目与全局媒体条目并排除文本；`GetAssetItem` 缺失时返回 `ErrItemNotFound`

`GetAuthorizedMediaItem` 与 `GetAuthorizedTextItem` 按目标项目授权读取条目：`ScopeGlobal` 放行任意目标项目，`ScopeProject` 仅当 `targetProjectID` 等于条目 `project_id` 时放行，否则返回 `ErrScopeMismatch`；媒体入口拒绝文本或空 `blob_id`，文本入口拒绝非 `text` 类型。`RenameAssetItem` 校验非空名称，`MoveAssetItem` 校验目标目录归属；`DeleteAssetItem` 提交删除并发布 `deleted` 后调用 `asset.ReclaimUnreferencedBlobs` 回收归零 `Blob` 并返回回收错误，回收边界见 [asset Blob 回收](../asset/README.md#blob-回收)

## 已保存提示词

`SavePromptFromAsset` 在 `Store.WithWrite` 内 fail-closed 校验：未挂载 `NodeContentChecker` 或 `source_node_id` 为空直接报错；`VerifyCurrentNodeContent` 确认来源素材仍是节点当前内容，无 metadata 返回 `ErrNoAssetMetadata`。`params_json` 须可解码为 `map[string]string`；选中槽位按 `SlotIndex` 去重，只接受未删除的直接参考图片并复核素材与 `blob_id`，失效引用返回 `ErrAttachmentRemoved`

附件 `slot_index` 按选中顺序连续分配；提示词以 `[]asset.ArchivedPromptToken` 保存，按 `archived_slot_index → saved_slot_index` 映射改写引用，未保存或不支持的引用改写为 `slot_index = -1` 的 detached token 并保留 `fallback_label`，与附件同事务写入

`GetAuthorizedSavedPrompt` 复用 `GetSavedPrompt` 后执行同一作用域规则，跨项目返回 `ErrScopeMismatch`；`RenameSavedPrompt` 校验非空名称，`MoveSavedPrompt` 校验目标目录归属。`DeleteSavedPrompt` 删除提示词并级联附件，提交后发布 `deleted` 并回收归零 `Blob`，向上返回回收错误

## 设定卡

`CreateDesignSheet` 与 `UpdateDesignSheet` 校验去除首尾空白后的非空名称、最多 16 项媒体（`MaxDesignSheetItems`）以及「至少 1 项媒体或去空白后非空 `description`」（空壳返回 `ErrDesignSheetEmpty`，超限返回 `ErrDesignSheetLimitExceeded`）。媒体项支持四类单一来源：`project_asset_id`、`library_item_id`、`blob_id` 或本地 `source_path`（类型须属 `image | video | audio` 且与底层 `Blob` 一致）；本地文件在写锁外经 `asset.PrepareBlobFromFile` 探测落盘，事务成功时 `Commit`、失败时由 `Cleanup` 删除孤儿文件。`UpdateDesignSheet` 重写有序媒体项（`item_index` 从 `0` 连续编号），提交并发布 `updated` 后对被移除的 `blob_id` 调用 `asset.ReclaimUnreferencedBlobs`

`GetDesignSheet` 缺失时返回 `ErrDesignSheetNotFound`；`GetAuthorizedDesignSheet` 对跨项目访问返回 `ErrScopeMismatch`；`GetAuthorizedDesignSheets` 批量返回当前项目授权可见的设定卡并省略缺失或越权条目；`ListDesignSheets` 合并当前项目与全局设定卡并批查水合 `MediaPreview`。`RenameDesignSheet`、`MoveDesignSheet` 与 `DeleteDesignSheet` 遵循相同作用域校验与提交后回收约定

## Blob 持有者与项目删除

`BlobHolders` 实现 `asset.BlobHolderChecker`，只读返回素材条目、提示词附件与设定卡媒体项持有者；桌面启动装配在素材启动清理前注册。`DeleteProjectStatements` 收集项目范围 `blob_id`（含设定卡媒体项），返回按序删除设定卡、提示词、素材条目与项目文件夹的语句，只匹配 `scope='project' AND project_id=?`，不触碰全局资源库

## 变化通知与绑定

新增、重命名、移动与删除在提交成功后发布 `platform.LibraryResource` 的 `created`/`updated`/`deleted` 变化。桌面入口以 `Library` 名称绑定公开业务方法，不暴露授权读取、`BlobHolders` 与 `DeleteProjectStatements`；TypeScript 契约位于 [src/mygo.ts](../../src/mygo.ts)

## 验证

`CGO_ENABLED=0 go test ./internal/library`
