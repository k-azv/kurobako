# undo

提供纯内存、按项目隔离且并发安全的 GUI 撤销栈，实现见 [stack.go](stack.go)、[commands.go](commands.go) 与 [doc.go](doc.go)

撤销历史不跨应用重启持久化，也不记录 CLI、异步生成归档或不可逆物理删除；项目删除服务完成回收并返回后，桌面 IPC 层（[bindings.go](../../bindings.go)）在删除成功或返回 `ErrProjectReclaimFailed` 时立即经 `ClearProject` 清理对应栈。前端在调用撤销前冲刷待提交写入并等待写入队列排空

## 双域模型与命令标识

每个项目维护两类独立撤销域，同项目撤销串行执行：

- **画布域（`ScopeCanvas = "canvas"`）**：按项目共享单栈，承载节点创建/移动/删除选区、画布连线增删、显式媒体替换、文本正文编辑、节点重命名、节点类型切换与版本切换
- **配置域（`ScopeConfig = "config"`）**：按 `nodeID` 隔离，承载节点生成配置修改、已保存提示词应用、历史版本配置回填与参考槽位调整；纯提示词键入不入栈，节点类型切换时清空该节点旧类型的配置栈

入栈分配唯一 `commandID`，`ApplySavedPrompt`、`ApplyVersionConfig` 与 `SelectNodeVersionWithConfig` 返回 `undo_command_id` 与 `undo_scope`；`UndoCommand` 仅在目标命令位于对应域栈顶时执行

`StackState` 仅暴露稳定 `next_kind`；`UndoResult` 以稳定 `kind` 与 `notice_code` / `notice_params`（`skipped_nodes`、`skipped_assets`、`skipped_versions`、`skipped_edges`）表达跳过与部分恢复计数，不携带本地化文案，由前端按当前界面语言渲染操作名、ICU 复数与列表连接

## 核心不变量

- **写锁内捕获与按提交顺序入栈**：配置与内容命令在 `node.Service` 同一写锁内捕获提交前后快照，同节点配置撤销项按提交 `revision` 顺序入栈
- **绝不覆盖后续异步生成成果**：内容替换、文本编辑与版本切换记录写入后状态，撤销时在写锁内校验当前状态仍匹配才回退；节点创建撤销检测已有生成版本或成功任务，有成果时保留节点并返回 `create_skipped_has_outputs`
- **配置槽位三路逆向合入与字段隔离**：配置逆补丁在写锁内对 `(before, after, current)` 做三路合并，按参考槽位持久化 `id` 比较并保留身份；仅对 `node_references` 做增量增删，不整表删除随后新增的连线，也不复活随后删除的连线；断线与删除快照携带原槽位身份，普通重新连线分配新身份；提示词逆补丁仅在当前提示词仍等于写入值时恢复旧提示词；模型与类型切换恢复参数暂存
- **节点类型强绑定**：配置逆补丁绑定创建时的节点类型，写锁内校验模型与当前类型兼容，阻止跨类型写回
- **组合版本切换原子撤销与链式撤销**：`SelectNodeVersionWithConfig` 要求传入 `expectedConfigRevision` 并在写锁内校验；撤销经 `node.RestoreNodeVersionAndConfig` 单事务原子回退版本指针与匹配配置，缺失旧独立素材时整笔回滚，并支持链式撤销
- **空媒体节点首填不产生替换撤销项**：`FillEmptyNodeFrom*` 与空节点上的 `SetNodeContent`/`SetNodeMediaFrom*` 均不压栈，仅替换已有内容时登记撤销项
- **批量引用单步撤销**：`AddNodeReferences` 只在实际新增非空时压入单条命令，撤销仅删除本次新增的边与槽位并保留连线前已有的同向边，净增为空不产生记录
- **并发清栈与失败回填安全**：撤销入口仅在可重试错误（`generation.ErrNodeLocked`、`context.Canceled`、`context.DeadlineExceeded`）且项目栈未被并发清理替换时回填命令，避免与 `ClearProject` 竞态

## 公开入口与验证

- `New(projects, nodes, assets, catalog, changes)`：构造服务并接入只读修订号查询 `CurrentRevision`
- `Undo`、`UndoNodeConfig`、`UndoCommand`、`State` 与 `ClearProject`：经 `bindings.go` 暴露给 `Undo` 服务
- 验证：`CGO_ENABLED=0 go test ./internal/undo` 与 `bun run test:go:race`
