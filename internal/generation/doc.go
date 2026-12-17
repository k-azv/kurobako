// Package generation 管理模型服务商配置、模型能力目录与参数校验、统一 10 态任务基座及调度骨架
//
// 核心不变量：
//   - 每个节点同时至多存在一个非终态生成任务，受生成任务保护的节点写入前须通过 EnsureNodeWritable 校验互斥锁；节点连线变更以及 RenameNode、撤销 RestoreNodeName 允许在任务期间执行，不检查任务锁
//   - 任务提交在同一 SQLite 写事务内冻结执行快照与冻结输入，快照不含 api_key；仅在任务创建与进入 4 终态时与任务事件同批发布 provider/tasks_changed
//   - 撤回（WithdrawTask）仅处理 pending，放弃（AbandonTask）仅处理 AllowedActions 允许 abandon 的非终态，越权一律返回 task_state_conflict；控制动作执行前统一经 ProjectAllowedActions 复核
//   - 服务商存在非终态任务时锁定站点/Base URL 与删除，单模型禁用、删除与同类型改绑不阻塞
//
// 装配约定：
//   - 调用 Start 前须完成 AttachAssets 与 AttachOutcomeStatementBuilder 装配；媒体执行链路通过 PrepareMedia 与成果语句构造器原子归档，含冻结输入素材的任务提交需要素材服务
//
// 公开业务入口集中在 Service（供应商 CRUD 与草稿级连通性探测、预设远端目录发现、模型目录与动态选项、
// 任务提交/查询/撤回/放弃与引擎 Start/Close/PauseForQuit/ResumeFromQuit）；跨模块删除与迁移入口包括
// HasNonTerminalProjectTasks、DeleteProjectStatements、DeleteNodeVersionStatements 与 Migrations
//
// 统一注册表与能力契约不变量：
//   - 全局 Registry 冻结后拒绝一切写操作并按注册顺序返回防御性拷贝；核心根包严禁导入任何厂商或 llm 实现子包
//   - Provider-Owned Schema（Capabilities/ModeSpec/ParamSpec/ParamConstraint）由模型或协议单点声明，ValidateSchemaInputs 只执行通用规则
//   - MediaProtocol 仅暴露 Submit，不得触碰 FileUploader、预上传缓存或 submit_evidence；Provider 级可选能力为 Discoverer、Prober、FileUploader
//   - ParamReader 是受控只读类型安全读取器，零死参数消费追踪严格限定在 Submit 阶段，ValidateExtra 使用非追踪实例
//   - LLMProtocol 以 iter.Seq2 输出 EventTextDelta、EventReasoningDelta、EventKeepalive 与 EventDone 四类事件，不携带 temperature 与 top_p
//   - 出站 HTTP 凭据作用域由 platform.WrapCredentialScopedClient 守卫，第三方 CDN 首跳与跨源重定向均剥离凭据
package generation
