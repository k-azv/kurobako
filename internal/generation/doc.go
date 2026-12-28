// Package generation 管理模型供应商配置、模型能力目录与参数校验、统一 10 态扁平后台任务引擎及调度骨架
//
// 核心不变量：
//   - 每个 target_kind='node' 节点同时至多存在一个非终态生成任务，受生成任务保护的节点写入前须通过 EnsureNodeWritable 校验互斥锁；节点连线变更以及 RenameNode、撤销 RestoreNodeName 允许在任务期间执行，不检查任务锁
//   - generation_tasks 采用扁平单表 10 态（6 非终态 pending/submitting/queued/running/archiving/uncertain + 4 终态 succeeded/failed/cancelled/abandoned），不持久化 partial_succeeded 且移除 generation_task_candidates；批次成员通过共享 batch_id 与有序 batch_index 关联，展示态 partial_succeeded 与汇总计数仅在前端从成员实时派生
//   - 任务提交在同一 SQLite 写事务内冻结执行快照、冻结输入并插入 1..N 行扁平任务（媒体 N<=4 共享 batch_id，文本固定 1 行），快照不含 api_key；每条任务独立持有冻结输入并在进入终态时清理；仅在任务创建、重开与进入终态时与任务事件同批发布 provider/tasks_changed
//   - 媒体派发按协议 MaxNativeBatch 在线波次合批：MaxNativeBatch > 1 的云端批次首个 pending 成员认领时原子拉取最多 MaxNativeBatch 个同批 pending 兄弟进入 submitting/not_sent 并共享一次预上传与单次 Submit（发包前仅对本波次置 ambiguous）；收到直出响应后先单事务按位置映射到本波次落盘全部 URL/单条错/不足数，再释放主槽位并逐成员独立归档；MiniMax 空响应标 FailureRejected 直接失败本波次
//   - 归档按单条任务校验 status == 'archiving' CAS，首个成功成员经零额外列查询（SELECT COUNT(*) FROM generation_tasks WHERE batch_id=? AND status='succeeded'）决定 AdoptAsCurrent=true，其余成员静默追加为常规生成版本
//   - 控制动作执行前统一经 ActionProjectionContext 复核：ProjectAllowedActions 为唯一单行动作投影入口，单行 WithdrawTask/CancelTask/RefreshTask/AbandonTask/RetryTask/HideTask 与批次 WithdrawBatch/CancelBatch/RefreshBatch/AbandonBatch/RetryBatchFailed/HideBatch/HideCompletedTasks 均不推进所属项目 updated_at；AbandonTask 严守 submitting 及无远端定位符 archiving 禁止放弃，CancelBatch 与 RefreshBatch 逐成员并发执行并返回 BatchMemberError 明细
//   - Rule 2 手动重试（RetryTask/RetryBatchFailed）支持重开终态失败任务：云端失败任务（含云端文本，保持流式/停止/覆写撤销）在非保护态复核活节点与模型绑定；本地衍生失败任务（driver_kind='local'）在对应 LocalRunner 已注册时绕过保护态与源节点锁，按冻结快照复核素材/Blob 并允许源节点已删除后重试，未注册 runner 时返回 ErrExecutionDriverUnavailable；均复用原 id、batch_id、batch_index、created_at 与冻结输入并清除 hidden_at；轮询、刷新、取消与取消核验的跨尝试写回按捕获的 expectedRemoteTaskID 防过期回包串写
//   - 读模型有界化：GetProjectTasksSnapshot 结合 node_latest_tasks（index skip-scan，忽略 hidden_at）、非终态/可操作失败项与按 finished_at DESC 分页展开的完整批次返回摘要（不含大快照/提示词），ListBatchTasks 按 batch_id 返回完整成员，GetTask 返回单行详情
//   - 供应商存在非终态任务时锁定站点/Base URL 与删除，单模型禁用、删除与同类型改绑不阻塞
//
// 装配约定：
//   - 调用 Start 前须完成 AttachAssets、AttachOutcomeStatementBuilder 与 AttachRetryNodeVerifier 装配；媒体执行链路通过 PrepareMedia 与成果语句构造器原子归档，含冻结输入素材的任务提交需要素材服务，原地重试在既有写事务内经 RetryNodeVerifier 校验目标节点存在性、项目归属与类型一致性
//   - 本地衍生任务经 RegisterLocalRunner 与 AttachDerivedOutputCommitter 接入独立有界本地工作池（不受云端槽位与供应商只读保护态阻塞，不锁源节点）：SubmitLocalTask 支持 PreStatements/PendingAssets 原子入队，归档在单次 Store.WithWrite 事务内原子提交衍生节点、asset_derivations、任务 succeeded/output_node_id/output_asset_id 与冻结输入释放，事务成功后才调用 PreparedMedia.Commit 并在写锁外发布事件；高频进度经内存 OnLocalTaskProgress 回调发射而不推进全局 revision，启动恢复将所有非终态本地任务收敛为 failed(local_queued_interrupted) 并清理 LocalTempRoot 而不自动重试
//   - 文本流式覆写撤销由启动装配调用 AttachTextOverwriteCoordinator 注入 undo 服务；Close 在任务退出后关闭并排空 textStream hub
//
// 公开业务入口集中在 Service（供应商 CRUD 与草稿级连通性探测、预设远端目录发现、模型目录与动态选项、
// 基于参考图能力的图像编辑模型查询 ListImageEditModels 与校验/参数推导工具、
// 任务提交 SubmitTask/SubmitLocalTask、有界快照 GetProjectTasksSnapshot/批次查询 ListBatchTasks/单行查询 GetTask、
// 本地执行器注册 RegisterLocalRunner/衍生提交器装配 AttachDerivedOutputCommitter、
// 单行控制 WithdrawTask/CancelTask/RefreshTask/AbandonTask/RetryTask/HideTask、
// 批次控制 WithdrawBatch/CancelBatch/RefreshBatch/AbandonBatch/RetryBatchFailed/HideBatch/HideCompletedTasks、
// 与引擎 Start/Close/PauseForQuit/ResumeFromQuit）；跨模块克隆、删除与迁移入口包括
// HasNonTerminalProjectTasks、DeleteProjectStatements、DeleteNodeVersionStatements、
// CloneProjectVersionStatements 与 Migrations
//
// 统一注册表与能力契约不变量：
//   - 全局 Registry 冻结后拒绝一切写操作并按注册顺序返回防御性拷贝；核心根包严禁导入任何厂商或 llm 实现子包
//   - Provider-Owned Schema（Capabilities/ModeSpec/ParamSpec/ParamConstraint）由模型或协议单点声明，ValidateSchemaInputs 只执行通用规则
//   - MediaProtocol 仅暴露 Submit，不得触碰 FileUploader、预上传缓存或 submit_evidence；Provider 级可选能力为 Discoverer、Prober、FileUploader
//   - ParamReader 是受控只读类型安全读取器，零死参数消费追踪严格限定在 Submit 阶段，ValidateExtra 使用非追踪实例
//   - LLMProtocol 以 iter.Seq2 输出 EventTextDelta、EventReasoningDelta、EventKeepalive 与 EventDone 四类事件，不携带 temperature 与 top_p
//   - 文本流按对外发布批次递增 seq 经独立 textStream 事件频道发布，不参与 resourceChanged revision；AttachTextTaskStream 与批次发布共用单任务会话锁，awaiting_decision 返回冻结正文；终态必须先在 SQLite 落盘成功，再关闭会话、清空思考缓存并发布 closed，写库失败保持会话
//   - 文本主动停止经单任务互斥锁内的内存 phase 门控与 SQLite status == 'running' CAS 串行裁决：StopTextTask 返回精确 5 态，awaiting_decision 仅允许幂等 Stop 返回冻结快照、ResolveStoppedTextTask 或 PauseForQuit 终态结算，迟到 EventDone/EOF/错误一律静默丢弃；写库失败不翻转 closed，keep 覆写既有非空正文登记单条 text_body 撤销，restore 与空节点不入栈
//   - 文本流式成功仅在正文非空且非 content_filter 时覆写原正文；length 仍成功并持久化 finish_reason，空输出/异常 EOF/错误保留原正文；既有非空正文覆写经 TextOverwriteUndoCoordinator 在 Level 0 锁内登记单条 text_body 撤销
//   - 文本模型公开入口为 TextModelConfig、TextModelView、TextModelResolution、ResolveTextModel、ListTextModelReferences 与 SyncTextModelBaselines；TextModelConfig 中 same_as 与 baseline 必须成对出现，SyncTextModelBaselines 仅对目录来源为 online 的精确命中条目刷新 baseline，任务提交瞬间冻结 reasoning_model_id（取非空 same_as，否则回退 model_id）
//   - 出站 HTTP 凭据作用域由 platform.WrapCredentialScopedClient 守卫，第三方 CDN 首跳与跨源重定向均剥离凭据
//   - image_inpaint 与 image_angle 复用标准异步节点任务链路（`ListImageEditModels(ctx, minReferenceImages)` 按启用图像模型 `reference` 模式可接受图片数筛选并保持标准目录顺序，保护态返回 ProtectedMode 与空列表；`PendingBlobs` 传入未提交引导图 MIME）；全部终态 `DELETE FROM generation_task_inputs` 路径在事务提交后调用 `ReclaimUnreferencedInternalAssets` 回收无引用 `'internal'` 素材
package generation
