// Package project 管理项目元数据、视口状态、画布节点布局（canvas_nodes）、画布编组（canvas_groups）、项目级删除与复制编排以及只读批量导出编排
//
// 核心不变量：
//   - 每条画布布局对应同项目中的一个节点，每个节点至多有一条布局；视口缩放恒为正有限数、画布坐标恒为有限数
//   - 画布编组采用单层扁平、自动包裹且零空组模型（不持久化独立宽高，canvas_nodes.group_id 以 NULL 表示无编组），色标限制为 6 档闭合语义键（neutral/slate/amber/sage/rose/violet）；GetCanvas 经单条 UNION ALL SQL 无撕裂同时读取项目、节点与编组，DeleteProject、选区删除与成员归零路径同事务显式清理 canvas_groups，DuplicateProject 同步克隆并映射 group_id
//   - 单节点布局更新按节点当前类型校验宽高边界（image/video 宽 [160, 1200] 且高 > 0；audio 宽 [180, 1200] 且高 == 64；text 宽 [160, 1200] 且高 == 0 或 [126, 960]），并保持原 z_index 不变；撤销/重做恢复路径仅校验有限数、宽 > 0 且高 >= 0 以兼容跨类型切换后的历史尺寸回放
//   - 置顶切换只写 pinned_at 不推进 updated_at；项目 updated_at 仅由内容写事务显式推进，视口写入与置顶切换保持原值
//   - 项目存在非终态生成任务时禁止删除；删除须在单事务内清理画布、编组、节点、素材与历史后再回收孤儿 Blob
//   - 项目复制在单事务内克隆画布、编组、素材、版本与项目资源库，名称按 UTF-16 120 码元去重截断且落盘冻结；不复制生成任务，脏引用使整笔回滚
//   - 批量导出同一时刻至多运行一个活跃作业，候选与来源行各由单条 SQL 只读快照读取；导出全程零数据库写入、不推进 updated_at、不触碰撤销栈且不发布 resourceChanged，退出时须取消活跃作业并等待当前文件句柄与临时文件清理完成
//   - 画布剪贴板按项目在内存保存最新一条冻结快照（单条 UNION ALL SQL 读快照，同步冻结完整覆盖编组，零持久化、零 GUI 依赖，项目删除提交后含 ErrProjectReclaimFailed 路径自动清空）；粘贴与复刻共享单写作用域原子落盘，有存活副本的完整编组生成副本编组（继承色标并去重编号），局部复制产自由节点，中心锚定在筛选存活副本后按存活集包围盒精准居中，全部跳过时零写库返回 node.ErrRestoreMediaDeleted
//
// 公开业务入口集中在 Service（项目 CRUD、置顶切换、项目复制、视口更新、画布读取与节点创建/原子复合更新 UpdateCanvasNode/衍生图片节点创建 CreateDerivedImageNodeFromReader/受管视频抽帧节点创建 ExtractVideoFrameNode/通用异步衍生媒体节点语句构造 PrepareDerivedMediaNodeCommit 与落盘 CommitDerivedMediaNode/定位/布局更新与恢复/选区删除/快照恢复/批量撤销新建节点、
// 画布编组 CreateCanvasGroup/UngroupCanvasGroup/RenameCanvasGroup/RenameCanvasGroupCaptured/RestoreCanvasGroupNameCaptured/UpdateCanvasGroupColor/UpdateCanvasGroupColorCaptured/MoveCanvasGroup/MoveCanvasGroupCaptured/AddNodesToGroup/RemoveNodesFromGroup/ApplyCanvasGroupMembership、
// 画布剪贴板 CopyCanvasSelection/PasteCanvasClipboard/DuplicateCanvasSelection/ClearCanvasClipboard、
// 批量导出 GetBatchExportCandidates/ExportProjectBatch/CancelBatchExport/CloseBatchExports/BatchExportCloser），
// 数据库迁移由 Migrations 与 CanvasMigrations 提供
package project
