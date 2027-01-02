// Package node 管理画布节点实体、节点生成配置（node_config / node_config_assets）、节点引用连线、生成版本与任务提交编排
//
// 术语约定：持久化在 node_config 中的参数与参考槽位称为「节点生成配置（node config）」，
// 面板中尚未提交的临时变更称为「未提交编辑态」；对外 IPC 结构体为 NodeConfig
//
// 核心不变量：
//   - 节点存在非终态生成任务时，除 AddNodeReference、AddNodeReferences、RemoveNodeReference、RemoveNodeReferences、RestoreNodeReference、RestoreNodeReferences、RewireNodeReferences、RewireNodeReferencesCaptured、RestoreRewiredNodeReferences、RenameNode、只读既有归档版本生成独立节点的 PrepareNodeFromVersionStatements、只读源节点与源素材生成衍生图片节点的 PrepareDerivedImageNodeStatements、只读源视频同步抽帧的 PrepareVideoFrameMedia 与 PrepareVideoFrameNodeStatements、通用异步衍生媒体节点准备 PrepareDerivedMediaNodeStatements 以及只读源节点身份构造带连线新节点的 PrepareNewNodeWithReferencesStatements 外的写操作须经 generation.EnsureNodeWritable 互斥校验
//   - 节点填充内容或产生生成版本后锁定类型（type_locked=1），不可再切换节点类型；仅当撤销无生成版本的首次内容填充时，RestoreNodeContent 可将节点恢复为空并解除类型锁
//   - 节点生成配置落盘须在同一事务内同步维护 node_config_assets 素材占用索引与 node_references 连线表；`design_sheet` 槽位仅保存于 `node_config.references`，不写入 `node_config_assets`
//   - 同一节点内不得重复引用同一 `design_sheet_id`（返回 `design_sheet_already_referenced`）；关联设定卡被删除或跨项目不可见时降级为缺失态（`design_sheet_missing` / `missing_design_sheet`），不阻断配置读取与资源库删除
//   - 当前选用的生成版本不可删除
//
// 公开业务入口集中在 Service（节点生命周期与命名、内容填充与媒体导入、节点生成配置读取/补丁提交/提示词编辑会话提交/编辑规划/校验、复合单事务更新准备 PrepareNodeUpdate 与 PlanNodeUpdate、
// 设定卡读取器注入 AttachDesignSheets 与原子挂载 AddConfigDesignSheetReference、
// 节点引用维护、版本选择/配置回填/按归档版本拉出独立节点准备 PrepareNodeFromVersionStatements、只读源节点与源素材复核 VerifyDerivedImageSource/VerifyDerivedVideoSource/VerifyDerivedAudioSource、衍生图片节点准备 PrepareDerivedImageNodeStatements（image_crop/image_annotate）、节点化 AI 图片编辑节点准备 PrepareImageEditNodeStatements（image_inpaint/image_angle）、受管视频同步抽帧媒体准备 PrepareVideoFrameMedia 与视频抽帧衍生节点准备 PrepareVideoFrameNodeStatements（video_extract_frame）、通用异步衍生媒体节点准备 PrepareDerivedMediaNodeStatements（video_trim/audio_fade/video_speed/video_mux_audio/video_overlay_text/video_overlay_watermark 等）、带入边新节点准备 PrepareNewNodeWithReferencesStatements、画布选区拷贝准备 PrepareCopiedNodesStatements、任务提交、删除快照与撤销恢复、项目克隆准备 PrepareProjectClone），
// 数据库迁移由 Migrations 提供
package node
