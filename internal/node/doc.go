// Package node 管理画布节点实体、节点生成配置（node_config / node_config_assets）、节点引用连线、生成版本与任务提交编排
//
// 术语约定：持久化在 node_config 中的参数与参考槽位称为「节点生成配置（node config）」，
// 面板中尚未提交的临时变更称为「未提交编辑态」；对外 IPC 结构体为 NodeConfig
//
// 核心不变量：
//   - 节点存在非终态生成任务时，除 AddNodeReference、AddNodeReferences、RemoveNodeReference、RemoveNodeReferences、RestoreNodeReference、RestoreNodeReferences、RewireNodeReferences、RewireNodeReferencesCaptured、RestoreRewiredNodeReferences、RenameNode、只读既有归档版本生成独立节点的 PrepareNodeFromVersionStatements、只读源节点与源素材生成衍生图片节点的 PrepareDerivedImageNodeStatements 与只读源节点身份构造带连线新节点的 PrepareNewNodeWithReferencesStatements 外的写操作须经 generation.EnsureNodeWritable 互斥校验
//   - 节点填充内容或产生生成版本后锁定类型（type_locked=1），不可再切换节点类型；仅当撤销无生成版本的首次内容填充时，RestoreNodeContent 可将节点恢复为空并解除类型锁
//   - 节点生成配置落盘须在同一事务内同步维护 node_config_assets 素材占用索引与 node_references 连线表
//   - 当前选用的生成版本不可删除
//
// 公开业务入口集中在 Service（节点生命周期与命名、内容填充与媒体导入、节点生成配置读取/补丁提交/提示词编辑会话提交/编辑规划/校验、
// 节点引用维护、版本选择/配置回填/按归档版本拉出独立节点准备 PrepareNodeFromVersionStatements、衍生图片节点准备 PrepareDerivedImageNodeStatements、带入边新节点准备 PrepareNewNodeWithReferencesStatements、画布选区拷贝准备 PrepareCopiedNodesStatements、任务提交、删除快照与撤销恢复、项目克隆准备 PrepareProjectClone），
// 数据库迁移由 Migrations 提供
package node
