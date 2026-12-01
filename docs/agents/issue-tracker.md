# 本地 Markdown 工单

本仓库的功能规格和工单保存在 `.scratch/`

## 目录与状态

- 每项功能使用独立目录 `.scratch/<feature-slug>/`，功能规格位于其中的 `spec.md`
- 每张实现工单单独保存为 `issues/<NN>-<slug>.md`，从 `01` 起编号
- 在工单顶部使用 `Blocked by:` 声明前置依赖的工单编号或标题（无依赖时写 `None (can start immediately)`），所有前置工单变为 `resolved` 后方可领取
- 在工单顶部的 `Status:` 字段记录状态
  - `ready-for-agent`：已准备好交给 Agent，依赖满足后可领取
  - `claimed`：已领取，正在处理
  - `resolved`：已解决
- 普通功能工单在实现和约定验证完成后，将 `Status:` 更新为 `resolved`
- 评论和讨论记录追加在文件末尾的 `## Comments` 下

## 发布与读取

发布规格或工单时，按上述目录约定在 `.scratch/` 中创建 Markdown 文件。读取工单时，使用用户提供的路径或编号定位对应文件

## Wayfinding 操作

`/wayfinder` 使用 `.scratch/<effort>/map.md` 记录 Notes、Decisions-so-far 和 Fog，每张子工单对应 `issues/NN-<slug>.md` 中的一个问题。`Type:` 记录 `research`、`prototype`、`grilling` 或 `task`

- 阻塞：在工单顶部用 `Blocked by: NN, NN` 记录依赖。所有依赖均为 `resolved` 后，工单解除阻塞
- 领取：在已解除阻塞且待领取的工单中按编号选择，开始工作前将状态保存为 `claimed`
- 解决：将回答追加到 `## Answer`，把状态更新为 `resolved`，再将结论摘要和工单链接补入 `map.md` 的 Decisions-so-far
