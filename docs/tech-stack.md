# 技术栈

本文集中记录前期讨论中已确认的关键技术选择、用途和待落实内容。系统结构与协作关系见 [系统架构](architecture.md)

## 已确认的技术选择

| 技术 | 用途 | 待落实内容 |
|---|---|---|
| MyGo | 桌面窗口、应用生命周期、系统原生 WebView 承载、类型化绑定与本地系统能力（保留后续按需混用 MyGo Native UI 的空间） | 构建、打包、Linux WebKitGTK 硬件加速配置及目标平台集成 |
| Go | 业务模块、持久化、任务调度、媒体流服务及 CLI 后台实现 | 模块工程结构与依赖版本 |
| React + TypeScript | WebView 界面与类型化前端开发 | 工程配置及依赖版本 |
| React Flow（`@xyflow/react`） | 节点画布、视口、选择与连线交互 | 自定义媒体节点及实际负载验证 |
| Tailwind CSS v4（`tailwindcss`、`@tailwindcss/vite`、`clsx`、`tailwind-merge`） | 界面样式组织与 [DESIGN.md](../DESIGN.md) 设计 Token（色阶、同心圆角、背景模糊、阴影与 `tabular-nums` 排版）承载 | 主题配置与全局组件层样式接入 |
| `shadcn/ui`（基于 `@base-ui/react` 内核） | 下拉选择器（Select）、模态框（Dialog）、悬浮面板（Popover）、标签页（Tabs）与目录树折叠（Collapsible）的无头交互状态机、视口防越界定位及焦点管理 | 基础 UI 组件封装与暗色主题适配 |
| `motion` | 跨层级共享容器形变（双击文本节点原位放大为编辑器 `layoutId`）、音频节点底部悬浮音轨版本抽屉与照片叠片收放及浮层过渡动画（`AnimatePresence`） | 节点与浮层动画接入 |
| Tiptap（`@tiptap/react`、`@tiptap/pm`、`@tiptap/starter-kit`、`tiptap-markdown`、`@tiptap/extension-placeholder`） | 文本节点展开后的所见即所得（WYSIWYG）Markdown 实时排版编辑与双向序列化 | 编辑器组件封装与画布文本节点同构排版样式 |
| `dnd-kit`（`@dnd-kit/core`、`@dnd-kit/sortable`、`@dnd-kit/utilities`） | 编辑区媒体参考槽位（首尾帧、多图参考）横向拖拽排序、位置互换、自定义圆角拖拽预览层及画布指针事件隔离 | 参考槽位排序组件实现 |
| `lucide-react` | 全局 SVG 矢量图标（含配额预算、播放控制、资源库目录树与任务状态图标），通过统一出口封装以支持后续按需替换为自绘 SVG | 统一图标出口封装 |
| `wavesurfer.js`（配合 `@wavesurfer/react`） | 音频节点与媒体查看器的亮白/暗灰圆角柱状波形解码渲染、播放实时推进及点击/拖拽跳转进度（Seek） | 音频波形组件封装 |
| SQLite（`github.com/egoist/mygo/plugins/sqlite`） | 应用级单一数据库，Go 后端通过 MyGo 官方预编译原生 SQLite 模块执行参数化查询与原子事务 | 迁移和各业务模块表结构 |
| OpenTelemetry / OTLP | 统一可观测性规范及遥测数据导出协议，应用约定见 [诊断与性能验证](architecture.md#诊断与性能验证) | SDK、采集与存储工具、数据保存位置及导出配置 |

以上为已确定但尚待工程集成的选择，实际版本和兼容约束随工程配置落实

## 待选技术

大规模资源库列表虚拟滚动（千级素材规模下拟用 `@tanstack/react-virtual`）、长音频后端峰值（Peaks JSON）预提取、视频编辑引擎及搜索索引实现等，随对应阶段设计和实现确定

当前阶段的模型服务接入事项见 [Demo 待确认事项](demo.md#待确认事项)

## 选型依据

界面、画布及数据库的选择承接外部 `Kurobako` 交接材料中的 `05_技术决策与验证记录.md`；桌面与后端运行框架改用 [MyGo](https://github.com/egoist/mygo)，以单一 Go 二进制承载业务模块、任务调度、SQLite 访问、桌面生命周期与 CLI，并由系统 WebView 承载 React / React Flow 界面；OpenTelemetry / OTLP 承接已确认的可观测性设计。重要技术决策的背景、候选方案和取舍按项目 ADR 机制记录
