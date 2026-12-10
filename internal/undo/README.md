# undo

提供纯内存、按项目隔离且并发安全的 GUI 撤销栈，栈状态与执行调度见 [stack.go](stack.go)，业务命令与逆操作构建见 [commands.go](commands.go)，包级说明见 [doc.go](doc.go)

撤销历史不跨应用重启持久化，也不记录 CLI、异步生成任务归档或不可逆物理删除操作；项目删除事务提交后立即经 `ClearProject` 清理对应内存栈，不因后续 Blob 回收失败而残留

## 双域模型与命令标识

每个项目维护两类独立撤销域，并通过 `projectStack.execMu` 串行化同项目撤销执行：

- **画布域（`ScopeCanvas = "canvas"`）**：按项目共享单栈，承载节点创建/移动/删除选区、画布连线增删（含多选聚合批量连线）、显式媒体内容替换、文本正文编辑、节点重命名、节点类型切换与版本切换（含可选联动草稿切换）
- **配置域（`ScopeConfig = "config"`）**：按 `nodeID` 隔离，承载节点生成配置结构化修改、已保存提示词应用、历史版本配置回填与参考槽位调整；纯提示词键入不入栈，节点类型切换时清空该节点旧类型的配置栈

每条入栈记录都会分配唯一 `commandID` 并在 `ApplySavedPrompt`、`ApplyVersionConfigToDraft` 与 `SelectNodeVersionWithConfig` 返回值中附带 `undo_command_id` 与 `undo_scope`。`UndoCommand(ctx, projectID, scope, nodeID, commandID)` 仅在目标命令仍位于对应域栈顶时弹栈执行，避免应用提示条误撤更新操作或跨栈误弹

## 核心不变量与防覆盖保护

- **写锁内精确捕获与按提交顺序入栈**：配置与内容命令在 `node.Service` 同一 `Store.WithWrite` 写作用域内捕获提交前后的实际快照；同节点配置撤销项按提交 `revision` 顺序入栈，消除锁外预读与并发乱序
- **绝不覆盖后续异步生成成果**：内容替换、文本编辑与版本切换命令记录写入后的状态（`ExpectedAssetID`、`ExpectedSelectedVersionID`、`ExpectedTextBody`），撤销时在写锁内校验当前状态仍匹配才回退；节点创建撤销经 `project.DeleteCreatedCanvasNode` 在删除事务写作用域内检测是否已有生成版本或成功生成任务，有成果时保留节点并返回跳过提示
- **配置槽位三路逆向合入与字段隔离**：配置逆补丁使用 `ReferenceRestorePatch` 在写锁内对 `(before, after, current)` 执行三路合并，并按参考槽位持久化 `id` 比较与保留身份，使同素材、同角色的独立槽位交换或单独变更也能精确逆转；仅对 `node_references` 做增量 `INSERT`/`DELETE`，绝不整表删除随后经画布新增的连线，也不会复活随后经画布删除的连线；断线与删除快照携带原 `slot_id`，撤销写回原身份，普通重新连线分配新身份；提示词逆补丁携带 `ExpectedPrompt`，仅当当前提示词仍等于写入值时才恢复旧提示词；模型切换与节点类型切换完整记录并恢复或清理受影响的 `ParamStash` 条目
- **节点类型强绑定**：每条配置逆补丁绑定创建时的 `ExpectedNodeType`，且 `node` 写锁内无条件校验模型与当前节点类型兼容，阻止跨类型写回不兼容模型
- **组合版本切换原子撤销与链式撤销**：`SelectNodeVersionWithConfig` 要求传入 `expectedDraftRevision` 在写锁内校验；撤销经 `node.RestoreNodeVersionAndConfig` 在单事务内原子回退版本指针与匹配的联动草稿，缺失旧独立素材时整笔回滚不半提交，并通过比较写入字段值支持连续版本切换的链式撤销
- **统一空媒体节点首填语义**：`FillEmptyNodeFromAsset`、`FillEmptyNodeFromLibraryItem`、`FillEmptyNodeFromMediaFile`、`FillEmptyNodeFromMediaReader` 以及空节点上的 `SetNodeContent`/`SetNodeMediaFrom*` 均不压入替换撤销项，仅替换已有内容时登记 `nodeContentCommand`
- **批量引用单步撤销**：`AddNodeReferences` 只在实际新增非空时压入单条画布命令，`Undo` 经 `node.RemoveNodeReferences` 仅删除本次新增的边与槽位，保留连线前目标节点已有的同向边与其他输入；净增为空不产生撤销记录
- **并发清栈与失败回填安全**：`Undo`、`UndoNodeConfig` 与 `UndoCommand` 仅在可重试错误（`generation.ErrNodeLocked`、`context.Canceled`、`context.DeadlineExceeded`）且当前 `service.stacks[projectID]` 仍指向原栈时回填命令，避免与并发 `ClearProject` 竞态触发 nil map panic

## 公开入口与验证

- `New(projects, nodes, assets, catalog, changes)`：构造撤销服务并接入只读修订号查询 `CurrentRevision`
- `Undo(ctx, projectID)`、`UndoNodeConfig(ctx, projectID, nodeID)`、`UndoCommand(ctx, projectID, scope, nodeID, commandID)`、`State(ctx, projectID)`、`ClearProject(ctx, projectID)`：经 `bindings.go` 暴露给 `Undo` 服务
- 验证：`CGO_ENABLED=0 go test ./internal/undo` 与 `bun run test:go:race`
