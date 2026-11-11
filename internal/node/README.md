# node

管理节点身份、类型与当前素材关联，公开契约见 [service.go](service.go)

业务类型显式登记为 `text`、`image`、`video`、`audio`，`SetNodeContent` 按素材种类与项目归属校验并固定节点类型，`ChangeNodeType` 只允许修改尚未固定的节点

`UpdateTextNodeBody` 通过 [asset](../asset/README.md) 管理文本正文及写时分离，检查与内容关联写入处于同一写锁范围。`AssetUsages` 汇总当前内容与草稿槽位占用

图片等媒体素材设置为节点内容后，`GetNode` 与 `ListProjectNodeSummaries` 的 `media` 字段携带 `name`、`mime_type`、`media_url`、`size_bytes`、`width` 和 `height`。节点模块先查询自身节点表与节点引用表，收集非空 `asset_id` 后调用 [asset](../asset/README.md) 的 `GetMediaPreviews` 批量组装展示信息，不读取媒体字节，也不在 SQL 中连接素材表

删除节点解除草稿与画布布局引用，底层素材继续保留。`RestoreNode` 供画布撤销恢复节点身份与内容关联

验证：`go test ./internal/node`

`New(store, assets, changes)` 接入应用共享通知器，成功持久化后发布 `platform.NodeResource` 通知

`CreateNodeStatements`、`RestoreNodeStatements` 和 `DeleteNodeStatements` 返回本模块 SQL，由调用模块组合原子批次并在提交成功后发布通知

`ListProjectNodeSummaries` 批量读取节点身份、类型、固定状态、当前媒体展示信息及素材引用；`GetNode` 按需补充完整文本正文、媒体信息和草稿详情

## 节点引用

`AddNodeReference(ctx, sourceNodeID, targetNodeID)` 建立目标草稿对源节点的直接引用，校验两个节点存在、属于同一项目且不同，并拒绝重复引用。`RemoveNodeReference` 供画布删除连线和参考列表移除共用，成功持久化后发布目标节点的 `NodeResource` 通知

引用由节点模块的 `node_references` 表维护，源或目标节点删除时由外键在同一事务内清理。`GetNode` 与 `ListProjectNodeSummaries` 返回 `node_references`，包含源节点 ID、类型、当前素材 ID 和媒体展示信息；素材关联在读取时解析，因此跟随源节点当前内容。文本正文通过源节点的 `GetNode` 按需读取，图片名称和缩略预览直接使用引用中的 `media`

引用只包含直接来源，建立引用只保存关系。画布节点删除撤销的恢复时序见 [project](../project/README.md#画布节点)

空图片节点首次设置内容成功时，前端清空画布撤销栈，后续操作从该保存边界开始撤销
