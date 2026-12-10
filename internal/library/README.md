# library

`library` 管理项目资源库与全局资源库的文件夹、素材条目、已保存提示词及参考附件，公开契约见 [service.go](service.go)、[folders.go](folders.go)、[assets.go](assets.go) 与 [prompts.go](prompts.go)

## 范围与持久化

`Migrations()` 创建 `library_folders`、`library_asset_items`、`saved_prompts` 与 `saved_prompt_attachments`。项目条目使用 `ScopeProject` 并携带有效 `project_id`，全局条目使用 `ScopeGlobal` 且 `project_id` 为空。项目范围写入通过 `asset.EnsureProjectExists` 校验项目；全局范围拒绝非空 `project_id`

## 文件夹

`CreateFolder`、`RenameFolder`、`MoveFolder` 与 `DeleteFolder` 全部在 `Store.WithWrite` 内校验归属。父目录必须与被操作目录同 `scope` 与 `project_id`；`MoveFolder` 拒绝自移与祖先环并返回 `ErrFolderCycle`；`DeleteFolder` 在同一写作用域内检查子目录、素材条目与已保存提示词，任一存在时返回 `ErrFolderNotEmpty`

## 素材条目

`SaveProjectAssetToLibrary` 从 `asset.GetAsset` 读取来源素材，剧本保存 `text_body` 且不持有 `blob_id`，媒体条目保存来源 `blob_id` 且不复制上游项目输入或 metadata。`SaveTextToLibrary` 独立保存剧本正文，名称去除首尾空白后不能为空。`ImportMediaFile` 先在写锁外调用 `asset.PrepareBlobFromFile` 归档文件，再在同一写作用域内校验目标目录与项目并在同一事务提交 `blobs` 与 `library_asset_items`；物理文件的所有权转移与失败清理遵循 [PreparedBlob 契约](../asset/README.md#媒体归档)

`ListLibrary` 在 `Store.WithRead` 内返回指定范围的文件夹、素材条目与已保存提示词，按 `created_at, id` 排序；提示词附件按提示词 ID 有界批查，素材条目与附件再通过 `asset.GetBlobs` 批量水合 `MediaPreview`。`ListMediaItems` 合并当前项目的项目资源库与全局资源库媒体条目，排除 `text` 并同样水合 `MediaPreview`。`GetAssetItem` 按 `id` 读取单个素材条目，不存在时返回 `ErrItemNotFound`，`blob_id` 非空时水合 `MediaPreview`

`GetAuthorizedMediaItem` 供 Go 后端取用链路按目标项目授权读取媒体条目。它先复用 `GetAssetItem` 的服务可用性检查、记录查询与水合顺序，再执行共享作用域规则：`ScopeGlobal` 放行任意目标项目，`ScopeProject` 仅当 `targetProjectID` 非空且等于条目 `project_id` 时放行，其余返回 `ErrScopeMismatch`；最后拒绝 `kind='text'` 或空 `blob_id` 并返回 `library: 非媒体条目不能复用`

`GetAuthorizedTextItem` 使用同一目标项目作用域规则读取文本条目，拒绝非 `text` 类型并返回条目名称与正文供节点模块创建或填充文本节点

`RenameAssetItem` 与 `MoveAssetItem` 校验目标目录同 `scope` 与 `project_id`。`DeleteAssetItem` 先在 `Store.WithWrite` 内提交条目删除，提交后发布 `platform.LibraryResource` 的 `deleted` 变化，再调用 `asset.ReclaimUnreferencedBlobs` 回收归零 `Blob`，并向上返回回收错误；回收的事务阶段、缺行容忍与文件错误边界见 [asset Blob 回收](../asset/README.md#blob-回收)

## 已保存提示词

`SavePromptFromAsset` 在 `Store.WithWrite` 内强制校验节点内容（fail-closed）：未通过 `AttachNodeContent` 挂载 `NodeContentChecker` 或 `source_node_id` 去除首尾空白后为空时直接返回错误，随后调用 `VerifyCurrentNodeContent` 确认 `source_asset_id` 仍为来源节点当前的 `Node Content`，再读取来源素材与 `asset.GetAssetMetadata`，无 metadata 时返回 `ErrNoAssetMetadata`。`params_json` 必须是可解码为 `map[string]string` 的 JSON 对象；选中槽位按 `asset.AssetMetadataInput.SlotIndex` 去重，只接受 `Kind='image'` 且未标记 `Removed` 的直接参考图片，并再次确认输入素材与 `blob_id` 仍存在；失效槽位、缺失的素材或 Blob，以及 Blob 不匹配返回 `ErrAttachmentRemoved`；查询失败原样返回。提示词与附件在同一事务写入，附件 `slot_index` 按选中顺序从 `0` 连续分配；提示词以 `[]asset.ArchivedPromptToken` 保存，按选中附件建立 `archived_slot_index → saved_slot_index` 映射改写引用，未勾选保存的附件或当前不支持保存为附件的引用改写为 `slot_index = -1` 的 detached token 并保留 `fallback_label`

`GetSavedPrompt` 返回提示词及其水合后的附件。`GetAuthorizedSavedPrompt` 供 Go 后端取用链路按目标项目授权读取提示词，先复用 `GetSavedPrompt` 的服务可用性检查、提示词与附件查询及水合顺序，再执行与媒体条目相同的共享作用域规则，跨项目访问项目级提示词返回 `ErrScopeMismatch`。`RenameSavedPrompt` 与 `MoveSavedPrompt` 校验名称与目标目录归属。`DeleteSavedPrompt` 先在 `Store.WithWrite` 内收集附件 `blob_id`，删除提示词并依赖外键级联删除附件；提交后发布 `deleted`，再调用 `asset.ReclaimUnreferencedBlobs` 回收归零 `Blob`，并向上返回回收错误。回收的权威契约见 [asset Blob 回收](../asset/README.md#blob-回收)

## Blob 持有者

`BlobHolders` 实现 [asset](../asset/README.md) 的 `asset.BlobHolderChecker`，在只读作用域内返回按 `(scope, holder_id)` 排序的 `library_asset_item` 与 `saved_prompt_attachment` 两类显式持有者；附件先按提示词 ID 批查所属提示词，全局范围保持空 `project_id`。桌面启动装配在素材启动清理前注册该查询，使资源库引用计入底层 `Blob` 回收判定

## 项目删除

`DeleteProjectStatements` 收集项目范围素材条目与提示词附件持有的 `blob_id`，并返回按顺序删除 `saved_prompts`、`library_asset_items`、项目文件夹的语句。删除只匹配 `scope='project' AND project_id=?`，不触碰全局资源库

## 变化通知

所有新增、重命名、移动与删除操作在事务提交成功后发布 `platform.Change{Resource: platform.LibraryResource, ID: <记录标识>, Kind: "created"|"updated"|"deleted"}`

## MyGo 绑定

桌面入口以 `Library` 名称绑定 `libraryAPI`，仅暴露文件夹、素材条目与已保存提示词的公开业务方法，不暴露 `GetAuthorizedMediaItem`、`GetAuthorizedTextItem`、`GetAuthorizedSavedPrompt`、`BlobHolders` 与 `DeleteProjectStatements`。输入类型使用 snake_case JSON 字段，生成的 TypeScript 契约位于 [src/mygo.ts](../../src/mygo.ts)

## 验证

```sh
CGO_ENABLED=0 go test ./internal/library
```
