// Package generation 管理模型供应商配置、模型能力目录与参数校验、统一 11 态多候选任务基座及调度骨架
//
// 核心不变量：
//   - 每个节点同时至多存在一个非终态生成任务，受生成任务保护的节点写入前须通过 EnsureNodeWritable 校验互斥锁；节点连线变更以及 RenameNode、撤销 RestoreNodeName 允许在任务期间执行，不检查任务锁
//   - 父任务显式 11 态（6 非终态 + 5 终态，含 partial_succeeded），单候选使用 10 态（不含 partial_succeeded）并持久化于 generation_task_candidates；父任务状态、计数与进度由纯函数 aggregateTaskFromCandidates 从候选行派生
//   - 任务提交在同一 SQLite 写事务内冻结执行快照（含 requested_count 与 execution_mode）、冻结输入并创建全部候选行，快照不含 api_key；冻结输入持续保留至父任务进入 5 终态；仅在任务创建与进入 5 终态时与任务事件同批发布 provider/tasks_changed
//   - 媒体执行按 execution_mode 分流：single/native_batch 按父任务键提交（native_batch 发包前仅对本轮有序 pending/submitting 候选原子置 ambiguous，不依赖父聚合 submit_evidence；收到直出响应先单事务按位置映射到本轮波次落盘全部 URL/单条错/不足数再按候选并发归档；MiniMax 空响应标 FailureRejected 直接失败整条任务），fanout 在任务级单飞共享预上传去重后按 candidateExecKey 独立并发执行与恢复
//   - 归档按候选校验 status == 'archiving' 与父任务非终态，首个成功候选经 adopted_version_id 门闩置 AdoptAsCurrent=true，其余静默追加为常规生成版本
//   - 控制动作执行前统一经 ActionProjectionContext 复核：ProjectAllowedActions 投影任务级动作（含 retry_failed），ProjectCandidateAllowedActions 投影逐候选动作（含 retry）；WithdrawTask 撤回所有非终态候选均为 pending 的任务并保留已终态兄弟由 aggregateTaskFromCandidates 重算父状态，native_batch 存在 >= 2 个 pending 候选时抑制单候选 withdraw；AbandonTask 与 AbandonCandidate 严守 submitting 及无远端定位符 archiving 禁止放弃；WithdrawCandidate/CancelCandidate/RefreshCandidate/AbandonCandidate 均不推进所属项目 updated_at
//   - 原地失败重试（RetryFailedCandidates/RetryCandidate）仅重开终态多候选媒体任务（partial_succeeded/failed）中的 failed 候选，复用原冻结提示词、参数、输入与模型绑定并刷新连接与能力字段，保留已成功兄弟、adopted_version_id 与 created_at；轮询、刷新、取消与取消核验的跨尝试写回按捕获的 expectedRemoteTaskID 防过期回包串写
//   - 供应商存在非终态任务时锁定站点/Base URL 与删除，单模型禁用、删除与同类型改绑不阻塞
//
// 装配约定：
//   - 调用 Start 前须完成 AttachAssets、AttachOutcomeStatementBuilder 与 AttachRetryNodeVerifier 装配；媒体执行链路通过 PrepareMedia 与成果语句构造器原子归档，含冻结输入素材的任务提交需要素材服务，原地重试在既有写事务内经 RetryNodeVerifier 校验目标节点存在性、项目归属与类型一致性
//   - 文本流式覆写撤销由启动装配调用 AttachTextOverwriteCoordinator 注入 undo 服务；Close 在任务退出后关闭并排空 textStream hub
//
// 公开业务入口集中在 Service（供应商 CRUD 与草稿级连通性探测、预设远端目录发现、模型目录与动态选项、
// 同步图像视角模型查询 ListImageEditModels 与执行 ExecuteImageAngle、
// 同步图像局部重绘模型查询 ListImageInpaintModels 与执行 ExecuteImageInpaint、
// 任务提交/查询/撤回/取消/刷新/放弃、逐候选控制 WithdrawCandidate/CancelCandidate/RefreshCandidate/AbandonCandidate、
// 原地失败重试 RetryFailedCandidates/RetryCandidate 与引擎 Start/Close/PauseForQuit/ResumeFromQuit）；跨模块克隆、删除与迁移入口包括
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
//   - 同步图像视角（CompileImageAnglePrompt/ExecuteImageAngle）与局部重绘（ExecuteImageInpaint）仅直调 protocol/minimax/image 并复用凭据隔离下载与 TaskError 映射，不创建 generation_tasks、不获取节点任务锁；ListImageEditModels 与 ListImageInpaintModels 在只读保护态返回 ProtectedMode 与空列表而不抛错
package generation
