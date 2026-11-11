# node

管理节点身份、类型与当前素材关联，公开契约见 [service.go](service.go)

业务类型显式登记为 `text`、`image`、`video`、`audio`，`SetNodeContent` 按素材种类与项目归属校验并固定节点类型，`ChangeNodeType` 只允许修改尚未固定的节点

`UpdateTextNodeBody` 通过 [asset](../asset/README.md) 管理文本正文及写时分离，检查与内容关联写入处于同一写锁范围。`AssetUsages` 汇总当前内容与草稿槽位占用

删除节点解除草稿与画布布局引用，底层素材继续保留。`RestoreNode` 供画布撤销恢复节点身份与内容关联

验证：`go test ./internal/node`

`New(store, assets, changes)` 接入应用共享通知器，成功持久化后发布 `platform.NodeResource` 通知

`CreateNodeStatements`、`RestoreNodeStatements` 和 `DeleteNodeStatements` 返回本模块 SQL，由调用模块组合原子批次并在提交成功后发布通知

`ListProjectNodeSummaries` 批量读取节点身份、类型、固定状态及素材引用；`GetNode` 按需补充完整文本正文和草稿详情
