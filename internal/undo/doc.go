// Package undo 提供纯内存、按项目隔离且并发安全的统一 GUI 双向撤销/重做时间线
//
// 每个项目维护配对的撤销栈与重做栈，共享 100 条容量上限并统一覆盖画布操作与节点配置变更；
// 撤销与重做历史不跨应用重启持久化，仅记录经由 GUI 白名单入口发起的可逆编辑操作，
// 并根据每次实际提交结果生成对侧反向命令，避免整节点快照覆盖后续异步生成成果
//
// 核心不变量：
//   - 同一项目的可逆写入、入栈、Undo、UndoCommand、Redo 与可重试失败保留共用项目级串行锁，ClearProject 不等待该锁并推进 epoch 丢弃在途写入的迟到入栈
//   - Undo、UndoCommand 与 Redo 仅在执行成功后于锁内弹出源栈顶，并将本次实际应用产生的反向命令压入对侧栈顶；全部命令实际应用后必须返回有效 inverse，缺失按 internal_error 消费死项，可重试错误保留原栈顶
//   - State 与 UndoResource 变更事件只暴露最终已提交的双栈状态，事件在释放全部撤销锁后发布
//   - 版本切换、内容替换、文本正文、引用槽位与画布恢复均在写锁或写作用域内捕获实际提交快照并校验现状，防止异步生成成果被覆盖与提示词引用静默错绑
//   - paste_nodes 统一承接画布剪贴板粘贴与单步复刻：撤销批量校验任务锁与生成成果守卫（同步清理归零副本编组并冻结编组元数据），重做按节点判定 RequirePrimaryAsset（局部缺失返回 restored_with_skipped，全缺失返回 ErrRestoreMediaDeleted 并消耗死项）
//   - 5 类画布编组纯组织命令（create_group、ungroup、update_group_members、rename_group、recolor_group）均豁免节点生成任务锁：归属变更复用 ApplyCanvasGroupMembership 并以 OnlyIfCurrentGroup 保护新编组不被旧 ungroup 撤销拆散；move_nodes 支持对称恢复编组 z_index；UndoResult 通过与 target_node_id 互斥的 target_group_id 支持可点击编组定位轻提示（opens_config 恒为 false）
//   - WithProjectExecLock 在 Level 0 项目串行锁内承接文本流式生成终态提交（正常/length 成功与停止 keep），仅对覆盖既有非空正文的成功写入登记单条 text_body 恢复命令，首次空节点产出、restore 与失败路径不入栈
package undo
