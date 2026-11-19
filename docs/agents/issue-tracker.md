# Issue tracker：本地 Markdown

本仓库的 spec 与实现 issue 以 markdown 文件保存在 `.scratch/` 下，不使用远端 issue tracker

## 目录约定

- 每个 feature 一个目录：`.scratch/<feature-slug>/`
- spec 为 `.scratch/<feature-slug>/spec.md`
- 实现 issue 每个 ticket 一个文件，路径为 `.scratch/<feature-slug>/issues/<NN>-<slug>.md`，从 `01` 起按依赖顺序编号（blocker 在前），不合并成单个 tickets 文件
- 每个 issue 文件顶部用一行 `Status:` 记录状态
- 评论与对话记录追加到文件末尾的 `## Comments` 标题下

现有目录结构可参考 `.scratch/demo-slice-1/issues/`

## 发布与读取

- skill 要求「发布到 issue tracker」时，在 `.scratch/<feature-slug>/` 下新建文件，必要时先创建目录
- skill 要求「读取对应 ticket」时，读取引用路径上的文件，用户通常直接给出路径或 issue 编号

## Wayfinding 操作

由 `/wayfinder` 使用。map 是主文件，每个子 ticket 一个文件

- **Map**：`.scratch/<effort>/map.md`，承载 Notes、Decisions-so-far 与 Fog 正文
- **子 ticket**：`.scratch/<effort>/issues/NN-<slug>.md`，从 `01` 起编号，正文写待解决的问题；`Type:` 行记录 ticket 类型（`research` / `prototype` / `grilling` / `task`），`Status:` 行记录 `claimed` 或 `resolved`
- **阻塞**：顶部附近的 `Blocked by: NN, NN` 行；该行列出的文件全部为 `resolved` 时，此 ticket 解除阻塞
- **Frontier**：扫描 `.scratch/<effort>/issues/` 中处于开启、未阻塞且未认领状态的 ticket，编号最小者优先
- **认领**：任何工作开始前写入 `Status: claimed` 并保存
- **解决**：在 `## Answer` 标题下追加答案，将 `Status:` 置为 `resolved`，再把要点与链接追加到 `map.md` 的 Decisions-so-far
