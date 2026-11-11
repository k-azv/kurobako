# asset

管理项目文本及媒体素材，公开契约见 [service.go](service.go)

`ListProjectAssets` 返回图片、视频和音频素材。文本正文通过 `CreateText`、`GetAsset` 和 `EditText` 管理

启动装配通过 `RegisterUsageChecker` 注册上层模块的只读引用查询。`EditText` 在统一写锁内检查全部引用，只有当前节点独占 `current_asset_id` 时原地更新，其余情况返回新的文本素材

## 图片归档

迁移版本 6 为 `assets` 增加 `name`、`mime_type`、`relative_path`、`size_bytes`、`width` 和 `height` 字段，并为非空受管路径建立唯一索引

`ImportImageFile` 从本地路径流式读取，回环 HTTP 上传端点流式接收剪贴板和拖拽文件。两者共用同一归档流程：先写入受管目录内的 `*.tmp` 文件，使用 `image.Decode` 完整解码 PNG、JPEG、GIF，从解码后的图像边界取得宽高并核对声明的 MIME 类型，随后 `Sync`、关闭并原子重命名为 `<asset_id>.<ext>`，最后提交 SQLite 记录

归档或数据库写入失败时会删除临时文件和已重命名文件，不发布素材变化。数据库记录成功后才发布 `platform.AssetResource` 的 `created` 变化

`GetAsset` 与 `ListProjectAssets` 根据 `relative_path` 通过 `platform.MediaServer.URL` 计算当前进程的 `media_url`，不持久化访问 token。`GetMediaPreviews` 按 `asset_id` 批量查询本体表，返回非文本受管素材的轻量媒体信息；`Preview` 从已读取的素材返回同一结构，文本或无受管文件的素材返回 `nil`

`CleanupIncompleteArchives` 查询 `assets` 中已登记的 `relative_path`，递归删除受管目录内没有对应素材记录的孤立文件，包括导入中断留下的 `*.tmp`。应用在迁移完成后、开放绑定前调用它清理上次中断留下的归档

## 复用、删除与导出

同一 `asset_id` 可由多个节点的 `current_asset_id` 或草稿槽位引用，对应唯一受管文件

`DeleteAsset` 返回的 `InUseError.Usages` 包含具体节点与位置；未被占用的素材先删除数据库记录，再删除受管文件。物理文件已不存在时仍完成记录删除

`ExportAssetToFile` 从受管文件复制到用户目标路径，执行 `Sync`、关闭并核对源文件与目标文件大小；目标不得指向受管文件自身

验证：`go test ./internal/asset`

`New(store, changes, media)` 接入应用共享通知器与回环媒体服务，素材创建、编辑和删除持久化成功后发布 `platform.AssetResource` 通知
