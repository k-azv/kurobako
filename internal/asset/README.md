# asset

管理项目文本及媒体素材，公开契约见 [service.go](service.go)

`ListProjectAssets` 返回图片、视频和音频素材。文本正文通过 `CreateText`、`GetAsset` 和 `EditText` 管理

启动装配通过 `RegisterUsageChecker` 注册上层模块的只读引用查询。`EditText` 在统一写锁内检查全部引用，只有当前节点独占 `current_asset_id` 时原地更新，其余情况返回新的文本素材

`DeleteAsset` 返回的 `InUseError.Usages` 包含具体节点与位置，未被占用的素材可删除

验证：`go test ./internal/asset`

`New(store, changes)` 接入应用共享通知器，素材创建、编辑和删除持久化成功后发布 `platform.AssetResource` 通知
