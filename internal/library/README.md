# library

`library` 管理项目资源库与全局资源库的文件夹、素材条目、已保存提示词及参考附件，公开契约见 [service.go](service.go)

## 持久化

`Migrations()` 创建 `library_folders`、`library_asset_items`、`saved_prompts` 与 `saved_prompt_attachments`。项目条目使用 `scope='project'` 并携带 `project_id`，全局条目使用 `scope='global'` 且 `project_id` 为 `NULL`。素材条目直接引用底层 `blobs.id`，已保存提示词附件同样直接引用 `blobs.id`

## Blob 持有者

`BlobHolders` 实现 [asset](../asset/README.md) 的 `asset.BlobHolderChecker`，返回 `library_asset_item` 与 `saved_prompt_attachment` 两类显式持有者。桌面启动装配在素材启动清理前注册该查询，使资源库引用计入底层 `Blob` 回收判定

## 项目删除

`DeleteProjectStatements` 收集项目范围素材条目与提示词附件持有的 `blob_id`，并返回按顺序删除 `saved_prompts`、`library_asset_items`、项目文件夹的语句。删除只匹配 `scope='project' AND project_id=?`，不触碰全局资源库

## 验证

```sh
go test ./internal/library
```
