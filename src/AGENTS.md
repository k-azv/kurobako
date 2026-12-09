# 前端目录结构约定

前端采用 Bulletproof React 目录结构，遵循以下边界约束：

- `src/` 根目录只保留 `main.tsx`、`App.tsx`（顶层单向导航与全局 Provider 装配）、`mygo.ts`（受 `mygo.config.ts` 与 `scripts/smoke-mygo-dev.py` 绑定，禁止移动）与 `style.css`
- `src/api/` 是前端与 Go 后端通信的唯一绑定与事件适配层，包含 [client.ts](api/client.ts)、[events.ts](api/events.ts)、[queries.ts](api/queries.ts) 与 [useEntityWriter.ts](api/useEntityWriter.ts)；业务模块禁止直接导入 `src/mygo.ts`、`mygo-runtime` 的底层 `call`/`event` 或直接订阅原始 `resourceChanged`
- 业务域模块归入 `src/features/<domain>/`（画布节点卡片位于 `src/features/canvas/nodes/`）；平级 `src/features/*` 之间保持零跨目录导入，仅 `src/App.tsx` 与 `src/features/workspace/Workspace.tsx` 作为顶层单向装配层组合多个 feature；`src/features/` 下禁止导出 `class` 或直接调用 `useSyncExternalStore`
- `src/components/` 承载跨模块共享组件，禁止反向导入 `src/features/`：
  - `src/components/ui/` 只容纳无业务状态的 Design System 原语
  - `src/components/shared/` 容纳跨 feature 共用的业务组件、媒体播放/导出控制、共享上下文（如 `NodeNameControl`、`providerManagerContext`）与跨工作区契约类型（`workspaceContracts.ts`）
  - `src/components/tasks/` 与 `src/components/*.ts(x)` 容纳通用任务反馈与节点缩略图组件
- `src/lib/` 承载跨模块纯 TypeScript 工具，禁止反向依赖 `features/` 或 `components/`；其中 `src/lib/asyncQueue.ts` 仅允许 `src/api/` 与 `src/features/canvas/` 导入（以上全部由 `../.oxlintrc.json` 与 `../scripts/check-arch-gates.mjs` 强制检查）
- `src/styles/` 依赖 `src/style.css` 中的 `@import` 层叠顺序（`tokens.css` 最先、`responsive.css` 最后，目录内仅保留定稿的 9 个样式文件），禁止将全局 CSS 散落移入 TSX 功能目录；基础视觉 Token、Base UI 隔离边界与闭集 Tailwind 约束由 `bun run check:styles` 与 `bun run check:arch` 强制守卫
