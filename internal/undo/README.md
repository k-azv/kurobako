# undo

提供纯内存、按项目隔离且并发安全的统一 GUI 双向撤销/重做时间线，实现见 [stack.go](stack.go)、[commands.go](commands.go) 与 [doc.go](doc.go)

撤销与重做历史不跨应用重启持久化，也不记录 CLI、异步生成归档或不可逆物理删除；项目删除服务完成回收并返回后，桌面 IPC 层（[bindings.go](../../bindings.go)）在删除成功或返回 `ErrProjectReclaimFailed` 时立即经 `ClearProject` 清理对应双栈。前端在调用撤销或重做前冲刷待提交写入并等待写入队列排空

实际执行的撤销与重做经节点与画布恢复写路径提交并推进所属项目 `updated_at`；因目标内容变化、提示词漂移、素材缺失或连线状态变化而跳过且未写入的执行保持原项目时间

## 双向时间线与命令标识

每个项目维护一条按实际提交顺序入栈的单一撤销栈与配对重做栈，画布操作与节点配置变更共用同一条时间线，两栈共享 100 条总容量上限（按两栈条目总数计）；`Undo(projectID)` 弹出并撤销撤销栈顶命令，`Redo(projectID)` 弹出并重做重做栈顶命令；`UndoCommand(projectID, commandID)` 仅在目标命令位于撤销栈顶时执行，目标被压在下方返回 `superseded_by_newer_edit`，已撤销或不在栈内返回 `already_undone_or_expired`，两者均不弹栈，成功撤销后以原 `commandID` 进入重做栈

命令类型包括 `move_nodes`、`create_node`、`delete_selection`、`add_reference`、`add_references`、`remove_reference`、`node_content`、`text_body`、`edit_config`、`select_version`、`select_version_with_config`、`rename_node` 与 `change_node_type`；纯提示词防抖草稿补丁由 `UpdateNodeConfig` 直接落盘，不入栈也不占用项目串行锁；提示词编辑会话结算经 `CommitPromptEdit` 在项目串行锁与节点写锁内校验 `expected_revision`，先确保最终文本落盘再按归一化基线与最终值比较，净变更非空时压入单条 `edit_config` 命令，基线与最终值一致时只落盘不入栈

命令统一以方向中性的同一执行入口提交并按实际结果返回是否生效、提示码、目标节点、是否展开配置与反向命令：`move_nodes` 经 `project.Service.UpdateNodePositionsCaptured` 用实际变化节点的提交前坐标构造反向移动，`rename_node` 经 `node.Service.RestoreNodeName` 捕获的提交前名称与 `name_is_auto` 构造反向命名，`add_reference`、`add_references` 与 `remove_reference` 双向往返均保持原操作 `kind`：`add_reference` 撤销经 `node.Service.RemoveNodeReferenceCaptured` 捕获实际移除的 `DeletedReferenceSnapshot`，`add_references` 撤销经 `node.Service.RemoveNodeReferencesCaptured` 在同写锁与事务内捕获全部移除槽位的 `SlotID`、`Role` 与 `SlotIndex`，重做分别经 `RestoreNodeReferenceCaptured` 与 `RestoreNodeReferences` 原子恢复原顺序与空闲原 `SlotID`（外部占用时去重分配，实际落盘身份写回反向命令），`remove_reference` 重做经 `node.Service.RemoveNodeReferenceCapturedIfSlotMatches` 按原断线快照 `SlotID` 校验槽位身份后捕获删除并刷新反向快照，边已缺失或槽位身份不符时返回 `reference_changed_skipped` 并消耗死项且不改动现有连线；`add_reference` 或全部目标边已存在的 `add_references` 重做同样跳过，纯连线恢复不受任务锁限制；`node_content` 经 `node.Service.RestoreNodeContentCaptured` 以写锁内实际提交前后快照对称恢复素材、版本指针、类型锁、名称与文本正文基线，`text_body` 经 `node.Service.RestoreTextNodeBodyCaptured` 对称恢复文本状态并生成本次实际提交的反向命令；`create_node` 撤销经 `project.Service.DeleteCreatedCanvasNode` 捕获完整画布快照并在重做时以原节点 ID 与 `RequirePrimaryAsset` 恢复（原主内容素材缺失返回 `ErrRestoreMediaDeleted` 消耗死项，仅附属素材或连线缺失时尽力恢复并返回 `restored_with_skipped`），`delete_selection` 撤销在写作用域内捕获实际恢复节点、实际恢复连线与逐节点生成成果基线，重做经 `project.Service.RedoDeleteCanvasSelection` 再次删除存活目标并受任务锁、新增成果或内容漂移（`delete_skipped_new_outputs`）、外部新增连线或同端点新槽位（`reference_changed_skipped`）守卫，净恢复为空时不写库并返回 `reference_changed_skipped` 或 `targets_unavailable_skipped`；`edit_config` 经 `node.Service.RestoreNodeConfigFieldsWithTransition` 取得事务内实际提交的 `NodeConfigTransition`，按 `(Before, After)` 构造下一方向字段级补丁；`select_version` 与 `select_version_with_config` 经 `node.Service.RestoreNodeVersionAndConfig` 取得提交前内容快照、配置快照与是否实际写入，回写内容与（未漂移的）配置并构造反向版本切换；`change_node_type` 经 `node.Service.RestoreNodeTypeChecked` 按实际前后类型、名称、配置快照与槽位身份构造反向切换

`edit_config` 的提示词回放携带 `ExpectedPromptSlotSources`（`node_reference` 比对 `Kind + SourceNodeID`，`independent_asset` 比对 `Kind + AssetID`），字面配置恢复与 `RestoreNodeTypeChecked` 在完成最终 `References` 三路合并后、生成 SQL 前统一校验槽位来源：待恢复提示词引用的槽位若仍在最终 `References` 中存在但来源已被外部占用改绑，跳过提示词恢复并保持当前提示词（槽位已不在最终 `References` 中时放行保留断链引用）；补丁仅含提示词时返回 `applied=false` 与 `prompt_edited_skipped`，混合补丁继续恢复其他字段并按实际快照构造反向补丁

`select_version` 与 `select_version_with_config` 在同一节点写锁与单次事务内校验并恢复版本指针与匹配配置：内容指针与配置均未写入（无变化或因漂移跳过）时不提交事务、不推进项目 `updated_at`、不发布节点事件，返回 `applied=false` 与 `config_unchanged_or_edited_skipped`；`select_version_with_config` 若配置因外部漂移被跳过（`version_restored_config_skipped`），其反向命令永久收缩为纯版本切换（保留 `select_version_with_config` 类型，清空配置补丁与预期），后续重做与再次撤销只重放版本指针且不再展开配置；配置实际参与且通过校验时定位目标节点并展开配置

`change_node_type` 重放前在节点写锁内依次校验任务锁（`ErrNodeLocked` 可重试保留栈顶）、预期当前类型（不匹配返回 `node_type_changed_skipped`）与类型锁定（返回 `node_type_locked_skipped`），成功后按实际提交结果构造反向命令，重做直接恢复原切换已提交的名称、默认配置与槽位身份

`Undo`、命中栈顶的 `UndoCommand` 与 `Redo` 共用统一结算规则：成功应用时弹出源栈并将反向命令以原 `commandID` 压入对侧栈顶，全部 13 类命令在任一方向实际应用后都必须返回有效反向命令（强不变量，缺失按 `internal_error` 消费源栈死项，绝不静默清空或推进对侧时间线）；守卫跳过（`applied=false`）与永久错误消费源栈死项且不压对侧栈；`ErrNodeLocked`、`context.Canceled` 与 `context.DeadlineExceeded` 保留源栈顶可重试且不发布 `undo` 事件；成功或跳过按结果写入 `UndoResult`，仅在实际栈状态变化时发布 `undo` 事件。任何新历史条目成功入栈（含异步文本覆写入栈）在校验栈身份与 `epoch` 后清空重做栈，零净变化写入、纯提示词防抖草稿、失败或锁定写入与异步媒体生成不清空重做栈

入栈分配唯一 `commandID`，`ApplySavedPrompt`、`ApplyVersionConfig` 与 `SelectNodeVersionWithConfig` 在内容或配置实际变化时返回 `undo_command_id`；三者透传 `expected_wire_signature` 至节点写事务基线校验；`SelectNodeVersionWithConfig` 在 `applyConfig` 为真时记录 `select_version_with_config`，并以本次应用后的配置基线校验后续外部漂移

`StackState` 暴露 `can_undo`、`depth`、`next_kind`、`head_command_id`、`can_redo`、`redo_depth` 与 `next_redo_kind`；`UndoResult` 以稳定 `kind`、`notice_code` / `notice_params`（`skipped_nodes`、`skipped_assets`、`skipped_versions`、`skipped_edges`）以及 `target_node_id` / `opens_config` 表达结构与导航语义，不携带本地化文案，由前端按操作方向与当前界面语言渲染操作名、ICU 复数与列表连接。稳定 `notice_code` 包含 `already_undone_or_expired`、`superseded_by_newer_edit`、`create_skipped_has_outputs`、`content_changed_skipped`、`text_changed_skipped`、`node_type_changed_skipped`、`prompt_edited_skipped`、`config_unchanged_or_edited_skipped`、`version_content_changed_skipped`、`version_restored_config_skipped`、`restored_with_skipped`、`targets_unavailable_skipped`、`delete_skipped_new_outputs`、`reference_changed_skipped` 与 `node_type_locked_skipped`。逐命令目标定位：`edit_config`、`change_node_type` 定位目标节点并展开配置；`select_version_with_config` 仅在配置实际恢复或原本一致未跳过时展开配置；`select_version`、`node_content`、`text_body`、`rename_node`、`add_reference`、`add_references`、`remove_reference` 定位对应节点且不展开配置；`move_nodes` 定位首个移动节点；`delete_selection` 撤销优先取实际恢复节点首项、仅恢复连线时回退更新目标节点首项，重做取首个仍存活且被更新的连线目标节点；`create_node` 撤销删除节点无目标节点，重做定位复活的原节点且不展开配置

生成模块在文本任务成功覆写既有非空正文时（含正常与 `length` 成功，以及停止 `awaiting_decision` 裁决的 `keep`）经 `WithProjectExecLock(projectID, fn)` 在 Level 0 项目执行串行锁内执行终态写库；generation 在释放 `taskMu` 与 SQLite 写事务后通过回调提交 `TextOverwriteSnapshot`，仅当覆盖前正文非空且提交后正文变化时，在解锁前压入 1 条 `text_body` 恢复命令并清空重做栈（`node.TextBodyRestore` 携带 `CheckExpectedCurrent`、目标素材 ID、选用版本 ID 与最新正文基线，撤销与重做均在写锁内校验现状并按实际提交后节点构造下一方向基线；覆写发生写时分离即前后素材 ID 不同时撤销直接恢复原素材绑定以保持连续撤销链路，撤销恢复旧正文后可重做恢复实际生成的正文、素材与选用版本绑定），解锁后若有入栈则发布 `undo` 变更事件；首次空节点产出、停止 `restore` 与失败路径不入撤销栈且不清空重做栈

## 核心不变量

- **统一项目串行化与配对双栈非阻塞清栈**：同一项目的可逆写入、入栈、`Undo`、`UndoCommand`、`Redo` 与可重试失败保留在项目级串行执行中依次进行，数据库提交顺序与入栈顺序一致；两栈共享容量上限，空栈回收与 `ClearProject` 同时覆盖双栈，`ClearProject` 无需等待在途执行即可清空双栈并丢弃在途写入的迟到入栈
- **提示词编辑会话按净变更入栈**：`CommitPromptEdit` 在同一项目串行锁内调用节点写锁，先持久化最终提示词再比较归一化基线与最终值，两者一致时不入栈也不发布 `undo` 事件；版本冲突返回 `ErrConfigRevisionConflict`，任务锁返回 `ErrNodeLocked` 且不改变栈
- **最终状态可见性与事件时序**：`Undo`、命中栈顶的 `UndoCommand` 与 `Redo` 在执行命令期间只窥视各自源栈顶，仅在成功或非可重试错误后弹出；`State` 独立读取双栈，`undo` 资源变更事件（`resource: "undo"`、`id: projectID`、`kind: "updated"`）只反映成功入栈、成功出栈、反向入对侧栈或项目清空后的最终状态，事件在释放项目执行与状态锁后发布，可重试错误不会暴露暂时弹栈或迟到回填
- **写锁内快照与提交后可读**：版本切换（仅切换与同步应用配置）在节点写锁内直接捕获本次提交的素材与版本标识作为现状校验基线，避免写锁释放后的异步生成完成污染 `ExpectedAssetID` / `ExpectedSelectedVersionID`；重命名与位置变更在对应写锁或写作用域内捕获实际提交前后快照供反向命令使用；撤销恢复在事务提交后使用不随外部上下文取消的读取或锁内构造状态，已提交撤销不会因 `context.Canceled` 被错误保留在栈上
- **绝不覆盖后续异步生成成果**：内容替换、文本编辑、版本切换与文本流式生成覆写记录写入后状态，撤销与重做时在写锁内校验当前素材、选用版本、正文与配置仍匹配才回退；文本节点的 `node_content` 额外校验正文基线，`text_body` 切回既有素材时校验目标素材正文，节点创建撤销检测已有生成版本或成功任务，有成果时保留节点并返回 `create_skipped_has_outputs`；删除选区重做在写锁内核对实际恢复节点的版本集合、成功任务集合、当前素材、选用版本与文本正文，出现基线外新增版本、新成功任务或内容漂移时整批跳过并返回 `delete_skipped_new_outputs`，关联边集合或目标配置 `SlotID` 超出预期恢复边时整批跳过并返回 `reference_changed_skipped`，外部已移除的预期连线不阻断剩余存活目标删除
- **异步文本生成覆写遵循 Level 0 锁序**：`WithProjectExecLock` 在项目执行锁内调用生成终态提交，生成侧在释放 `taskMu` 与 `WithWrite` 后才回调登记 `text_body`，避免与 `Ctrl+Z` 形成锁反转；生成失败、空输出、首次空节点产出、停止 `restore` 与退出结算均不写撤销栈
- **配置槽位三路逆向合入与字段隔离**：配置逆补丁在写锁内对 `(before, after, current)` 做三路合并，按参考槽位持久化 `id` 比较并保留身份；仅对 `node_references` 做增量增删，不整表删除随后新增的连线，也不复活随后删除的连线；断线与删除快照携带原槽位身份，普通重新连线分配新身份；提示词逆补丁仅在当前提示词仍等于写入值且引用槽位来源未被外部改绑时恢复旧提示词；模型、模式与类型切换按前后快照增删参数并字面恢复切换前的模型与参数（含已停用、不可用或只读保护态目标）
- **节点类型强绑定**：配置逆补丁绑定创建时的节点类型，写锁内校验模型与当前类型兼容，阻止跨类型写回；节点类型切换保留该节点此前的配置撤销记录，线性时间线顺序保证先撤销类型切换再到达更早的配置编辑
- **组合版本切换原子撤销与链式撤销**：`SelectNodeVersionWithConfig` 在 `applyConfig` 为真时要求传入 `expectedConfigRevision` 与非空 `expectedWireSignature` 并在写锁内校验；撤销经 `node.RestoreNodeVersionAndConfig` 单事务原子回退版本指针与匹配配置，配置原本一致时无需写回但仍校验外部漂移（漂移时跳过配置恢复并返回 `version_restored_config_skipped`，且将该历史条目的反向命令永久收缩为纯版本切换），缺失旧独立素材时整笔回滚，并支持链式撤销与双向重做；仅配置变化且版本未变而配置又被守卫跳过时返回 `applied=false` 并保持项目时间
- **空节点首填与已有内容替换均登记单条撤销项**：`FillEmptyNodeFromAsset`、`FillEmptyNodeFromLibraryItem`、`FillEmptyNodeFromMediaFile`、`FillEmptyNodeFromMediaReader` 与空节点上的 `SetNodeContent`/`SetNodeMediaFrom*` 在节点写锁内捕获提交前快照并记录 `node_content`，撤销后恢复为空节点（无生成版本时还原自动名称并解除类型锁，保留自定义名称）且重做恢复填充后的素材、名称与类型锁；显式替换已有内容同样对称恢复先前内容与替换后内容；原子创建带媒体节点与版本拉出（`CreateCanvasNodeFromVersion`）均仅压入单条既有 `create_node` 命令（不新增命令类型，经 `bindings.go` 暴露于 `Projects.CreateCanvasNodeFromVersion`），撤销删除新节点并受 `create_skipped_has_outputs` 守卫保护，重做以原节点 ID 与 `RequirePrimaryAsset` 复活（主内容素材缺失返回 `ErrRestoreMediaDeleted`，仅附属参考素材缺失返回 `restored_with_skipped`）
- **文本正文双向恢复与写时复制重绑定**：`text_body` 覆盖空文本节点首填、原地编辑、写时复制、编辑已选生成版本与异步文本覆写，每次恢复都返回写锁内实际提交后的节点用于构造下一方向基线；原地恢复因外部节点共享触发写时复制产生新独占素材时，本次反向命令在新独占素材上原地恢复，结算同步将同一项目双栈中该节点待执行的 `text_body`（原地编辑重绑定目标与期望素材，真实指针切换仅重绑定期望素材）、`node_content` 与 `select_version` 条目的期望素材以及 `delete_selection` 重做命令对应节点的内容基线素材（仅匹配无选用版本的原地文本编辑基线）重绑定到新独占素材并保留正文、版本与成功任务集合校验，绝不改写外部共享原素材
- **批量引用单步双向重放**：`AddNodeReferences` 只在实际新增非空时压入单条命令，撤销仅删除本次新增的边与槽位并保留连线前已有的同向边，重做仅恢复缺失子集并按原 `SlotIndex` 与 `SlotID` 身份稳定恢复，净增为空不产生记录
- **强不变量与并发清栈安全**：实际应用的命令必须返回有效反向命令，缺失按 `internal_error` 消费死项；可重试错误（`generation.ErrNodeLocked`、`context.Canceled`、`context.DeadlineExceeded`）保留源栈顶，非可重试错误弹出死项且不压对侧栈，`UndoCommand` 继续仅校验撤销栈顶；`ClearProject` 与在途写入、撤销或重做并发时不会写入已清空栈或触发 nil map

## 公开入口与验证

- `New(projects, nodes, assets, catalog, changes)`：构造服务并接入只读修订号查询 `CurrentRevision`
- `Undo`、`Redo`、`UndoCommand`、`State` 与 `ClearProject`：经 `bindings.go` 暴露给 `Undo` 服务；`CommitPromptEdit` 经同一文件的 `Nodes` 服务暴露；`WithProjectExecLock` 供启动装配接入 `generation.AttachTextOverwriteCoordinator`
- `node.Service` 为配置、版本与类型重放提供 `RestoreNodeConfigFieldsWithTransition`、`RestoreNodeVersionAndConfig`（返回 `BeforeContent`、`ConfigTransition`、`Applied`）与 `RestoreNodeTypeChecked`，三者均返回实际提交快照或写入状态供撤销栈构造下一方向命令
- 验证：`CGO_ENABLED=0 go test ./internal/undo` 与 `bun run test:go:race`
