# 前端目录结构约定

前端采用 Bulletproof React 目录结构，遵循以下边界约束：

- `src/` 根目录只保留 `main.tsx`、`App.tsx`、`mygo.ts`（受 `mygo.config.ts` 与 `scripts/smoke-mygo-dev.py` 绑定，禁止移动）与 `style.css`
- 业务域模块归入 `src/features/<domain>/`（画布节点卡片位于 `src/features/canvas/nodes/`）；跨模块 UI 业务组件归入 `src/components/`；跨模块纯 TypeScript 工具归入 `src/lib/`
- `src/components/ui/` 只容纳无业务状态的 Design System 原语，禁止导入 `features/`；`src/lib/` 禁止反向依赖 `features/` 或 `components/`（由 `../.oxlintrc.json` 强制检查）
- `src/styles/` 依赖 `src/style.css` 中的 `@import` 层叠顺序（`tokens-base.css` 最先、`responsive.css` 最后），禁止将全局 CSS 散落移入 TSX 功能目录
