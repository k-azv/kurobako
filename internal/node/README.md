# node

管理节点身份、类型与当前素材关联，公开契约见 [service.go](service.go)

`Migrations()` 版本 4 创建 `nodes`、`node_config`、`node_drafts` 与 `node_references`。`nodes` 保存当前素材、可空 `selected_version_id` 与单调递增的 `next_version_number`；`node_config` 保存草稿 JSON 与单调递增的 `revision`

业务类型显式登记为 `text`、`image`、`video`、`audio`，`SetNodeContent` 按素材种类与项目归属校验并固定节点类型，`ChangeNodeType` 只允许修改尚未固定的节点。类型实际变化时，同一事务内删除该节点的 `node_config` 草稿配置和 `node_drafts` 独立素材槽位，保留 `node_references` 连线；后续 `GetNodeDraft` 返回新类型的默认模型配置

`SetNodeContent` 将 `selected_version_id` 置空，保留既有生成版本。`GetNode` 与 `ListProjectNodeSummaries` 返回 `selected_version_id` 与 `next_version_number`

`UpdateTextNodeBody` 通过 [asset](../asset/README.md) 的 `CreateTextStatements` 或 `EditTextStatements` 生成文本写入语句，与 `UPDATE nodes` 合并进同一次 `store.Transaction`，提交成功后才发布素材与节点通知。`AssetUsages` 返回 `Tier = 1` 的 `node_content` 与 `node_draft` 占用

图片等媒体素材设置为节点内容后，`GetNode` 与 `ListProjectNodeSummaries` 的 `media` 字段携带 `name`、`mime_type`、`media_url`、`size_bytes`、`width`、`height`、`duration_ms` 和 `fps`。节点模块先查询自身节点表与节点引用表，收集非空 `asset_id` 后调用 [asset](../asset/README.md) 的 `GetMediaPreviews` 批量组装展示信息，不读取媒体字节，也不在 SQL 中连接素材表

删除节点解除草稿与画布布局引用，底层素材继续保留。`RestoreNode` 供画布撤销恢复节点身份与内容关联

验证：`go test ./internal/node`

`New(store, assets, changes, catalog)` 接入启动装配注入的模型能力目录与应用共享通知器，成功持久化后发布 `platform.NodeResource` 通知

`CreateNodeStatements`、`RestoreNodeStatements`、`DeleteNodeStatements` 和 `DeleteProjectStatements` 返回本模块 SQL，由调用模块组合原子批次并在提交成功后发布通知

`ListProjectNodeSummaries` 批量读取节点身份、类型、固定状态、当前媒体展示信息及素材引用；`GetNode` 按需补充完整文本正文、媒体信息和草稿详情

`ProjectSummary`、`ProjectSummaries` 与 `ProjectSummariesWithNodeOrder` 返回项目节点数、非文本素材数和封面。候选封面只查询 `nodes` 并按 `rowid` 读取；`ProjectSummariesWithNodeOrder` 再按调用方提供的节点顺序在同媒体类型内重排，图片优先于视频。画布顺序由 [project](../project/README.md#画布节点) 从 `canvas_nodes` 读取并传入；未执行 `CanvasMigrations` 时保持 `nodes` 存储顺序。画布节点都没有可用封面时，按 `ListProjectAssets` 中图片、视频的先后顺序回退到素材预览。未查询到节点或素材时计数与封面均为零值

## 节点引用

`AddNodeReference(ctx, sourceNodeID, targetNodeID)` 建立目标草稿对源节点的直接引用，校验两个节点存在、属于同一项目且不同，并拒绝重复引用。`RemoveNodeReference` 供画布删除连线和配置浮舱文本参考移除共用，成功持久化后发布目标节点的 `NodeResource` 通知

引用由节点模块的 `node_references` 表维护，源或目标节点删除时由外键在同一事务内清理。`GetNode` 与 `ListProjectNodeSummaries` 返回 `node_references`，包含源节点 ID、类型、当前素材 ID 和媒体展示信息；素材关联在读取时解析，因此跟随源节点当前内容。文本正文通过源节点的 `GetNode` 按需读取，图片名称和缩略预览直接使用引用中的 `media`

引用只包含直接来源，建立引用只保存关系。画布节点删除撤销的恢复时序见 [project](../project/README.md#画布节点)

空媒体节点首次设置内容时，`replaceMedia` 直接绑定内容，不清空画布撤销栈，也不推入替换撤销条目；仅当设置前 `current_asset_id` 非空时才记录可撤销的替换

## 音视频预览生命周期

画布视频和音频播放器通过受控回环 URL 加载，视频按探测宽高比展示，节点操作支持选择媒体与另存为。拖入或粘贴媒体到画布时通过流式 HTTP 上传并调用 `SetNodeContent`；兼容类型且当前无内容的空节点接受填充，已有内容的节点保留原内容并提示拖入兼容空节点，画布空白处创建对应类型节点。工具栏与节点右键菜单的本地导入同样先完成素材归档，再创建对应类型节点并设置内容

音频节点以纯白动态指示器表达活跃播放，底部只保留唯一进度与 Seek 条并在右侧显示已播时间；具体视觉和交互契约由 [DESIGN.md](../../DESIGN.md) 与 [画布 Surface Brief](../../.impeccable/surfaces/canvas-workspace.md) 维护。共用查看器使用 Wavesurfer 从受控回环 URL 解码柱状波形。Workspace 挂载时登记当前页面 origin，CORS 契约见 [platform](../platform/README.md#回环媒体服务)，查看器中的 Wavesurfer 因而可以跨源读取本地回环音频

画布按 IntersectionObserver 可见状态及 [活跃消费者注册](../../src/mediaConsumers.ts) 按需加载播放器。`registerMediaConsumer(url)` 返回释放注册的回调，查看器关闭时调用。窗口失焦、页面隐藏、打开查看器或文本编辑器、焦点进入配置面板或文本输入控件、选中其他节点，以及播放节点离开视口时暂停画布内播放；节点离开视口且该媒体没有活跃注册，或播放器随项目关闭卸载时，移除 src 并调用 load 释放资源。重新进入视口恢复加载

## 生成配置草稿

`GetNodeDraft` 与 `SaveNodeDraft` 管理模型、输入模式、提示词、参数、修订号和有序参考槽位。配置存储于 `node_config`，每次 `SaveNodeDraft` 在写入配置的同一语句中把 `revision` 加一，并返回最新修订号。槽位中的 `node_reference` 与 `node_references` 对应，读取时取得源节点当前内容；`independent_asset` 固定绑定本项目媒体素材，并通过 `node_drafts` 纳入一级删除保护

文本节点使用 [generation](../generation/README.md) 声明的演示型号，可保存提示词、参数及文本或图片参考。保存草稿时校验素材归属与媒体类型，通过 generation 检查兼容性并返回类型、用途、参数及参考数量超限警告。前端参考准入与粘贴交互见 [画布交互与媒体查看器](../../docs/architecture.md#画布交互与媒体查看器)。切换模型或输入模式仍保留参考槽位和连线。独立素材的内容在源节点替换或删除后继续保持

配置浮舱中的编辑操作自动保存，焦点位于浮舱内时 Ctrl+Z 按修改顺序恢复草稿，使用独立于画布的撤销栈。参考素材槽位保存横向顺序与用途。添加参考素材窗口提供画布节点、本项目素材、资源库与本地上传四个来源；打开或切换标签时，“画布节点”与“本项目素材”读取当前素材并按目标输入类型筛选媒体，“资源库”在 Slice 1 为结构壳空态，等待 Slice 2 接入持久化。本地上传的文件完成归档后同样以 `independent_asset` 保存具体 `asset_id`

浮舱订阅节点与素材变化，刷新参考槽位及画布素材来源；提示词编辑保存前读取最新引用，保持画布连线同步。文本节点引用在提示词井中显示为可断开的文本胶囊，断开时随草稿保存同步移除画布连线，并可通过浮舱的 Ctrl+Z 一次恢复
