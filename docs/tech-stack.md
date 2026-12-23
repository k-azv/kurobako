# 技术栈

本文集中记录前期讨论中已确认的关键技术选择、用途和落实状态。系统结构与协作关系见 [系统架构](architecture.md)

## 已确认的技术选择

| 技术 | 用途 | 落实状态 |
|---|---|---|
| MyGo | 桌面窗口、应用生命周期、系统原生 WebView 承载、类型化绑定、原生 ARB i18n 目录（`en`/`zh-Hans`）与本地系统能力（保留后续按需混用 MyGo Native UI 的空间） | 桌面运行、构建、打包、Linux WebKitGTK 硬件加速与双端强类型消息目录已接入；目标平台安装验证按阶段完成 |
| Go | 业务模块、持久化、任务调度、媒体流服务及 CLI 后台实现 | 业务模块与本地服务已接入；依赖版本以 `go.mod` 为准 |
| React + TypeScript | WebView 界面与类型化前端开发 | 工程配置与依赖版本已接入 |
| Zustand（`zustand`） | 画布高频热路径状态（节点/连线/内容投影、移动与缩放瞬态叠层 `activeLayoutOverlays`、项目同步）及跨模块轻量外部状态订阅 | `canvasStore`、未落盘写失败状态与共享媒体/播放控制状态已接入 |
| TanStack Query（`@tanstack/react-query`） | 前端服务端读模型缓存、失效重读与按 `resourceChanged` 事件桥接的统一刷新 | `src/api/queries.ts` 与项目、任务、资源库、素材元数据及供应商查询已接入 |
| Knip（`knip`） | 前端死代码、未使用文件/导出/类型与依赖的静态门禁检测 | 已接入 `bun run check:dead` 与 `knip.json` |
| React Flow（`@xyflow/react`） | 节点画布、视口、选择与连线交互 | 画布、视口、选择、连线、四类自定义节点、拖动置顶与 `z_index` 持久化已接入；实际负载验证待完成 |
| Tailwind CSS v4（`tailwindcss`、`@tailwindcss/vite`、`clsx`、`tailwind-merge`） | 界面样式组织与 [DESIGN.md](../DESIGN.md) 设计 Token（色阶、同心圆角、背景模糊、阴影与 `tabular-nums` 排版）承载 | 已接入 `@tailwindcss/vite`、`@theme` token 与全局样式层 |
| Base UI（`@base-ui/react`，shadcn/ui 无头内核） | 下拉选择器（Select）、可搜索组合框（Combobox）、模态框（Dialog）、悬浮面板（Popover）、标签页（Tabs）与目录树折叠（Collapsible）的无头交互状态机、视口防越界定位及焦点管理 | 暗色 Button、Dialog、Popover、Select、Combobox、Tabs、Collapsible 原语已封装于 `src/components/ui/`；节点类型、模型与音色选择、四来源参考窗口、三标签资源库、占用提示及共用媒体查看器已接入 |
| `motion` | 文本编辑器从源节点实测矩形放大入场、生成面板与媒体层出现/退出动画、工具栏和弹层过渡（`AnimatePresence`），应用根部通过 `MotionConfig reducedMotion="user"` 接入系统减弱动态效果偏好 | 文本编辑器源矩形形变、生成面板与媒体层过渡、系统减弱动态效果已接入 |
| Tiptap（`@tiptap/react`、`@tiptap/pm`、`@tiptap/starter-kit`、`tiptap-markdown`、`@tiptap/extension-placeholder`、`markdown-it`） | 文本节点展开后的所见即所得（WYSIWYG）Markdown 编辑、生成面板的纯文本文档编辑、双向序列化及画布预览 | 文本节点编辑器、行内/段落分组格式化工具栏、Markdown 双向序列化、提示词纯文本编辑器、跨模式文本历史、只读参数、编辑器局部撤销及 `markdown-it` token 预览渲染已接入 |
| `dnd-kit`（`@dnd-kit/core`、`@dnd-kit/sortable`、`@dnd-kit/utilities`） | 编辑区媒体参考槽位（首尾帧、多图参考）横向拖拽排序、位置互换、自定义圆角拖拽预览层及画布指针事件隔离 | 生成面板参考槽位排序、`54×54px` 拖拽预览、`PointerSensor` 距离阈值、`KeyboardSensor` 键盘排序与持久化顺序已接入；资源库到画布的跨层拖放使用指针事件与固定预览层 |
| `kubai-icons-react`（`kubai-icons-react/line`） | 全局 24×24 线框 SVG 矢量图标（含配额预算、播放控制、资源库目录树与任务状态图标），统一在 `src/components/ui/icons.tsx` 通过包装器封装并默认开启 `trigger="auto"` | 统一出口与默认 `trigger="auto"` 包装器已封装于 `src/components/ui/icons.tsx` |
| `wavesurfer.js`（配合 `@wavesurfer/react`） | 共用媒体查看器的亮白/暗灰圆角柱状波形解码渲染、播放实时推进及点击/拖拽跳转进度（Seek） | 音频查看器的柱状波形、Token 驱动的未播/已播颜色、回环媒体 CORS、播放控制与波形/进度条 Seek 已接入；画布音频节点使用纯白播放态动态指示器与底部进度条 |
| SQLite（`github.com/egoist/mygo/plugins/sqlite`） | 应用级单一数据库，Go 后端通过 MyGo 官方预编译原生 SQLite 模块执行参数化查询与原子事务 | 数据库迁移与业务表已接入；依赖版本以 `go.mod` 为准 |
| OpenTelemetry / OTLP | 统一可观测性规范及遥测数据导出协议，应用约定见 [诊断与性能验证](architecture.md#诊断与性能验证) | SDK、采集与存储工具、数据保存位置及导出配置待实现 |

以上选择中，桌面壳、前端基座、React Flow 画布、Tailwind v4 与基础 UI 原语已接入；其余按阶段落实，实际版本以 `package.json` 与 `go.mod` 为准

## 待选技术

大规模资源库列表虚拟滚动（千级素材规模下拟用 `@tanstack/react-virtual`）、长音频后端峰值（Peaks JSON）预提取、视频编辑引擎及搜索索引实现等，随对应阶段设计和实现确定

## 选型依据

界面、画布及数据库的选择承接外部 `Kurobako` 交接材料中的 `05_技术决策与验证记录.md`；桌面与后端运行框架改用 [MyGo](https://github.com/egoist/mygo)，以单一 Go 二进制承载业务模块、任务调度、SQLite 访问、桌面生命周期与 CLI，并由系统 WebView 承载 React / React Flow 界面；OpenTelemetry / OTLP 承接已确认的可观测性设计。重要技术决策的背景、候选方案和取舍按项目 ADR 机制记录
