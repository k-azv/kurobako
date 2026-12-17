// Package generation 管理模型服务商配置、模型能力目录与参数校验、生成任务调度引擎及进程重启恢复
//
// 核心不变量：
//   - 每个节点同时至多存在一个非终态生成任务，受生成任务保护的节点写入前须通过 EnsureNodeWritable 校验互斥锁；节点连线变更以及 RenameNode、撤销 RestoreNodeName 允许在任务期间执行，不检查任务锁
//   - 成功归档在单事务内原子提交：媒体归档合并提交输出素材、生成版本、节点更新与任务成功状态，文本归档提交正文素材、节点更新与任务成功状态且不写版本
//   - 撤回（WithdrawTask）或远端取消确认进入 cancelled、放弃（AbandonTask）进入 abandoned 后停止向节点回写结果；CancelTask 遇远端抢先完成时可无错误返回 downloading_archiving 并继续完成归档回写，调用方须以返回的任务状态判断是否已取消
//   - 服务商存在非终态任务时禁止删除
//
// 装配约定：
//   - 调用 Start 前须完成 AttachAssets 与 AttachOutcomeStatementBuilder 装配，否则 Start 本身不报错，但含冻结输入的任务提交、执行请求构造或媒体归档会返回 asset_service_unavailable，成果归档会返回 ErrOutcomeBuilderUnavailable
//
// 公开业务入口集中在 Service（供应商 CRUD 与草稿级连通性探测、预设远端目录发现、模型目录与动态选项、配置提交前校验、
// 任务提交/查询/撤回/取消/刷新/放弃、引擎生命周期与恢复）；跨模块删除与迁移入口包括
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
