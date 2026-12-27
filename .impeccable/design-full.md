---
name: Kurobako
description: Darkroom optical aperture and floating glass design system for AI animation creation
colors:
  accent-primary: "#F8FAFC"
  status-done: "#93C4AE"
  status-running: "#F4F6FA"
  status-failed: "#E59494"
  status-warning: "#D8B07A"
  status-danger-strong: "#B91C1C"
  status-danger-strong-hover: "#991B1B"
  focus-ring: "rgba(244, 246, 250, 0.56)"
  focus-media-ring: "rgba(244, 246, 250, 0.92)"
  focus-media-backdrop: "rgba(8, 9, 12, 0.85)"
  surface-canvas: "#08090C"
  surface-panel: "#12151C"
  surface-well: "#1B202B"
  ink-primary: "#F4F6FA"
  ink-secondary: "#B2BAC8"
  ink-muted: "#98A1B3"
typography:
  display:
    fontFamily: "Inter, PingFang SC, Noto Sans SC, system-ui, sans-serif"
    fontSize: "1.375rem"
    fontWeight: 600
    lineHeight: 1.25
    letterSpacing: "-0.01em"
  headline:
    fontFamily: "Inter, PingFang SC, Noto Sans SC, system-ui, sans-serif"
    fontSize: "1rem"
    fontWeight: 600
    lineHeight: 1.4
  title:
    fontFamily: "Inter, PingFang SC, Noto Sans SC, system-ui, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 600
    lineHeight: 1.4
  body:
    fontFamily: "Inter, PingFang SC, Noto Sans SC, system-ui, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.6
  label:
    fontFamily: "Inter, PingFang SC, Noto Sans SC, system-ui, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 600
    lineHeight: 1.35
  control:
    fontFamily: "Inter, PingFang SC, Noto Sans SC, system-ui, sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 500
    lineHeight: 1.4
  mono:
    fontFamily: "JetBrains Mono, SFMono-Regular, monospace"
    fontSize: "0.6875rem"
    fontWeight: 600
    lineHeight: 1.35
corner:
  micro: "2px"
  xs: "6px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "20px"
  2xl: "22px"
  pill: "999px"
spacing:
  xs: "6px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "22px"
  2xl: "28px"
components:
  button-primary:
    backgroundColor: "{colors.accent-primary}"
    textColor: "{colors.surface-canvas}"
    fontSize: "13px"
    fontWeight: 700
    rounded: "{corner.pill}"
    padding: "8px 24px"
  button-primary-hover:
    backgroundColor: "#FFFFFF"
    textColor: "{colors.surface-canvas}"
  button-generate-circle:
    backgroundColor: "{colors.accent-primary}"
    textColor: "{colors.surface-canvas}"
    rounded: "{corner.pill}"
    padding: "0"
  chip-parameter:
    backgroundColor: "{colors.surface-well}"
    textColor: "{colors.ink-primary}"
    typography: "{typography.label}"
    rounded: "{corner.pill}"
    padding: "6px 13px"
  card-floating-composer:
    backgroundColor: "{colors.surface-panel}"
    textColor: "{colors.ink-primary}"
    rounded: "{corner.2xl}"
    padding: "14px 16px"
  input-prompt-well:
    backgroundColor: "{colors.surface-canvas}"
    textColor: "{colors.ink-primary}"
    fontSize: "13px"
    lineHeight: 1.55
    rounded: "{corner.lg}"
    padding: "10px 12px"
---

# Design System: Kurobako

## Overview

**Creative North Star: "The Darkroom Optical Aperture"**

Kurobako 的设计系统以暗室光学画幅为核心，将深邃纯粹的炭黑背景与满幅呈现的视觉画面结合，设计 Token 唯一真相源为 [src/styles/tokens.css](../src/styles/tokens.css)（Layer 1 `:root` 语义变量 + Layer 2 Tailwind v4 `@theme inline` 闭集映射）。界面容器退居幕后，让动画分镜、色彩参考与视频画面占据全部视觉重心

控制面板采用半透明毛玻璃浮层与内嵌深色输入槽构建清晰的视觉分区。附属信息与多版本缩略图遵循渐进式显隐原则，在悬停或激活时通过克制顺滑的阻尼过渡呈现，兼顾高密度创作操作与画布整洁度

**Key Characteristics:**
- 纯正深黑光学画布背景（`#08090C`），凸显明亮的动画色彩与光影细节
- 100% 满幅圆角画面容器（Full-Bleed Aperture），画面直接构成容器边界
- 悬浮毛玻璃生成面板（Floating Glass Composer），内部以明暗色阶切分参考区、输入井与参数胶囊条
- 渐进式内嵌信息层（In-Frame Scrim & Filmstrip），按需展示标题、状态与多版本帧序列

## Colors

色彩系统以中性深炭黑为基底，配合高对比纯白主操作与语义化状态色，确保审片与调色时的色彩判断准确

### Primary
- **Pure Specular White** (`#F8FAFC`): 用于主生成按钮与最高优先级确认操作，在深色面板上提供即时视觉锚点

### Secondary
- **Restrained Sage** (`#93C4AE`): 用于全部任务完成摘要与就绪标识（无晕光）
- **Specular Progress** (`#F4F6FA`): 用于进行中任务进度环、活跃计数与音频主波形
- **Muted Alert Rose** (`#E59494`): 用于生成异常提示、失败徽标与不可逆删除确认
- **Semantic Surfaces** (`--status-failed-soft`、`--status-failed-soft-strong`、`--status-failed-border`、`--status-failed-muted`、`--status-warning-soft`、`--status-warning-border`): 由语义色派生的透明底色、描边与弱化文字，供错误、警告与任务异常状态统一复用
- **Destructive Confirmation** (`#B91C1C` / hover `#991B1B`): 用于不可逆删除的二次确认底色，配白色文字提供高对比度

### Neutral
- **Canvas Pitch** (`#08090C`): 主工作区底层背景与内嵌输入井深色底面
- **Obsidian Glass** (`#12151C` / `rgba(18, 21, 28, 0.84)`): 悬浮面板、顶部导航胶囊与弹出层的主背景
- **Slate Well** (`#1B202B` / `rgba(255, 255, 255, 0.06)`): 胶囊标签、参数选择器与次级操作块背景
- **Primary Ink** (`#F4F6FA`): 正文输入、主标题与激活态标签文字
- **Secondary Ink** (`#B2BAC8`): 辅助说明、未激活参数与次要元数据文字（在关键暗室表面与交互透明层上满足 WCAG AA 4.5:1）
- **Muted Ink** (`#98A1B3`): 占位符文本、禁用控件与次要时间码（在关键暗室表面与交互透明层上满足 WCAG AA 4.5:1）

### Named Rules
**The Neutral Darkroom Rule.** 画布与浮层底色严格保持中性冷灰黑阶，保护创作者对画面冷暖色温的感知
**The Specular Rim Rule.** 深色容器与满幅画面采用 `1px` 的微弱高光内描边（`rgba(255, 255, 255, 0.08)`）界定边界

### Focus
- **Keyboard Focus Modality** (`data-focus-modality`): 焦点环只在键盘输入模态显示，只改变轮廓绘制，不改写 DOM 焦点归属。根元素记录当前模态：指针按下切换为 `pointer`，抑制包括 WebKitGTK 默认描边在内的全部焦点轮廓；非文本目标上的有效按键以及文本输入中的 `Tab`、`Escape`、`Shift+F10`、`ContextMenu` 与组合框上下方向键、`Enter` 切换为 `keyboard`；行内重命名以非 IME `Enter` 提交时显式切入键盘模态。全部焦点环规则以 `:where(:root[data-focus-modality="keyboard"])` 门控并匹配 `:focus`，不依赖 WebKitGTK 的 `:focus-visible` 启发式
- **Darkroom Focus** (`--focus-ring: rgba(244, 246, 250, 0.56)`): 常规暗房面板中的按钮、输入框与可聚焦控件在键盘模态下使用 `2px` 中性亮白轮廓，保持暗底上的焦点可见性
- **Media Overlay Focus** (`--focus-media-ring: rgba(244, 246, 250, 0.92)` / `--focus-media-backdrop: rgba(8, 9, 12, 0.85)`): 叠在媒体画面上的播放键、查看器舞台与控制条、查看器右上叠层工具键、版本操作键在键盘模态下使用 `2px` 高明度亮环加 `4px` 深色衬边的中性双层焦点环；亮帧靠深色衬边显形，暗帧靠亮环显形，不引入彩色发光环
- **Clipped Surfaces**: 位于 `overflow: hidden` 容器内或贴边的控件（查看器舞台、版本缩略图与操作键）将双层焦点环绘制在内侧，避免被容器裁切

**The Media Overlay Focus Rule.** 媒体叠层控件必须同时绘制亮环与深色衬边，任何一层都不能单独作为焦点提示

## Typography

**Display Font:** Inter (with PingFang SC, Noto Sans SC, system-ui, sans-serif)
**Body Font:** Inter (with PingFang SC, Noto Sans SC, system-ui, sans-serif)
**Label/Mono Font:** JetBrains Mono (with SFMono-Regular, monospace)

**Character:** 现代几何无衬线字体配合中文黑体提供干净克制的界面阅读体验，时间码、时长与帧率统一采用等宽数字排版以保持纵向对齐

### Hierarchy
- **Display** (600, `1.375rem` / `22px`, line-height `1.25`): 用于顶部项目主标题与独立视图标题
- **Headline** (600, `1rem` / `16px`, line-height `1.4`): 用于模态查看器与分组主标题
- **Title** (600, `0.875rem` / `14px`, line-height `1.4`): 用于画面内浮层标题与面板区段标题
- **Body** (400, `0.8125rem–0.875rem` / `13px–14px`, line-height `1.55–1.6`, max `68ch`): 用于提示词输入井（`13px / 1.55`）、脚本正文与详情说明（`14px / 1.6`）
- **Label** (600, `0.75rem` / `12px`, line-height `1.35`): 用于按钮文案、底栏参数胶囊与参数选择器、参考图芯片与「更多参数」行标签
- **Control** (500, `0.8125rem` / `13px`, line-height `1.4`): 用于供应商表单控件与弹层正文控件
- **Mono** (600, `0.6875rem` / `11px`, line-height `1.35`, `tabular-nums`): 用于版本号（`V1` / `V2`）、时长（`00:05`）、分辨率（`1080P`）与进度百分比，是全部微型元数据的字号下限

### Named Rules
**The Tabular Timecode Rule.** 所有涉及时长、帧率、分辨率、进度与版本号的文本统一启用 `font-variant-numeric: tabular-nums`

## Layout

采用全屏画布优先的空间架构，导航与操作面板均以轻量悬浮层形式存在：
- **顶部状态区**：距视口顶部 `16px`、左右 `18px` 悬浮排列胶囊状态栏，中间区域留白给画布内容
- **就近展开拓扑**：选中画布元素时，其附属生成面板（`640px` 稳定基准宽度，视口内宽不足时收缩至视口内宽减 `32px`，不随模型与参数变化）默认水平居中定位在目标容器正下方（间距 `12px`）；下方空间不足时上翻，水平位置与高度均约束在视口内，画布镜头不自动移动
- **面板内部分区**：生成面板内部采用四段式垂直节奏（模式与右上角纯图标配额行 → `54×54px` 可拖拽方形媒体参考槽位行 → 内嵌文本引用胶囊的深色提示词输入井 → 单行不换行的底部参数胶囊与圆形提交按钮行）

## Elevation & Depth

系统通过深邃环境阴影、受控毛玻璃模糊（`--blur-subtle` `4px`、`--blur-scrim` `8px`、`--blur-panel` `16px`）与 `1px` 内缘高光构建纵深感

### Shadow Vocabulary
- **Aperture Resting** (`none`): 用于画布上常规满幅画面容器
- **Aperture Focused** (`0 0 0 1px rgba(244, 246, 250, 0.64), 0 0 0 4px rgba(244, 246, 250, 0.11), 0 14px 32px rgba(0, 0, 0, 0.62)`): 用于当前激活的节点容器，以 `1px` 细腻高光边与柔和光学微晕替代双层硬边（不加彩色焦点环）
- **Floating Composer** (`0 20px 52px rgba(0, 0, 0, 0.72), inset 0 1px 0 0 var(--rim-highlight)`): 用于悬浮在画布上方的毛玻璃生成面板与弹出层
- **HUD Pill** (`0 8px 24px rgba(0, 0, 0, 0.52), inset 0 1px 0 0 var(--rim-highlight)`): 用于顶部悬浮导航胶囊、左侧工具栏与左下角缩放控制栏

### Named Rules
**The Progressive Disclosure Rule.** 悬停控件与常规浮层采用 `160ms–200ms cubic-bezier(0.22, 1, 0.36, 1)` 渐进显隐，折叠版照片叠片与音频抽屉边沿常驻露出触发口，展开过程采用 `280ms–360ms cubic-bezier(0.22, 1, 0.36, 1)` 物理过渡

## Shapes

采用同心圆角阶梯（Concentric Radii）与胶囊控件结合的几何语言，微图形例外使用 `--corner-micro`（`2px`），常规组件圆角仅使用 `--corner-xs`（`6px`）、`--corner-sm`（`8px`）、`--corner-md`（`12px`）、`--corner-lg`（`16px`）、`--corner-xl`（`20px`）、`--corner-2xl`（`22px`）与 `--corner-pill`（`999px`）：
- **画布节点容器**：`8px` 微倒角（`--corner-sm`），降低四角画面遮挡同时保持克制圆润；内部照片叠片采用 `6px` 圆角（`--corner-xs`）
- **悬浮毛玻璃生成面板**：外框 `22px` 圆角，内部嵌套 `16px` 圆角的深色提示词输入井与 `12px` 圆角的方形参考槽位，保持内外边距与圆角曲率同心匹配
- **交互控件与标签**：操作按钮、顶栏搜索与排序触发器、模型参数胶囊、参考图芯片与顶部导航栏采用全圆角胶囊（`999px`）；表单输入与表单下拉采用 `8px` 圆角矩形（`--corner-sm`）
- **微图形例外**：音频波形条使用 `2px` 圆角；圆形图标与圆形按钮使用 `50%`。除此之外不使用阶梯外的圆角字面值

### Component Shape Taxonomy

| 控件类别 | 形态与圆角 Token | 适用范围 | 选中 / 切换规则 |
| --- | --- | --- | --- |
| **Pill（全圆角胶囊）** | `--corner-pill`（`999px`） | `<Button>` 全尺寸（`xs/sm/md/lg/icon`）、横幅与弹窗操作、卡片主操作、顶栏搜索/排序与悬浮 HUD/参数触发器（`shape="pill"`） | 正方形图标按钮自动呈现正圆；不因选中改写圆角 |
| **Rounded Rectangle（稳态圆角矩形）** | `--corner-sm`（`8px`） | 表单文本/数字输入框与表单内 `<Select>` / `<Combobox>` 触发器（默认 `shape="rect"`） | 仅切换描边与背景明度，不变形 |
| **Underline Tab（无框细底线页签）** | 无背景框与圆角 | 资源库平铺文字筛选页签 | 激活文字 `--ink-primary` 配 `2px` 底部中性指示线 |
| **Concentric Segmented Control（同心分段轨道）** | 外轨 `--corner-md`（`12px`）、`padding: 3px`、激活块 `--corner-sm`（`8px`） | 2–4 项固定闭集轨道切换（满足 `Outer - padding ≈ Inner`） | 仅平滑切换激活块背景与 `--elevation-rim-highlight` 顶边微高光，选中不变形 |
| **State Shape Morphing（形变筛选芯片，唯一例外）** | 未选 `--corner-sm`（`8px`）→ 已选 `--corner-pill`（`999px`） | 多选筛选芯片（如 `Thinking Effort` 7 项开关） | 执行 `180ms` `--motion-ease-optical` 无回弹圆角形变并平滑显隐 `✓` |

**The Component Shape Taxonomy Rule.** 全站按钮、表单输入、下拉触发器、页签、分段轨道与多选筛选芯片严格按上述五类形态分工，仅多选筛选芯片允许在勾选态执行圆角形变

## Components

### Buttons
- **Shape:** 全尺寸（`xs/sm/md/lg/icon`）统一采用全圆角胶囊形态（`--corner-pill` `999px`），等宽高的 `--icon` 变体自然呈现正圆
- **Primary:** 纯白高对比底色（`#F8FAFC`）配深炭黑文字（`#08090C`），字号 `13px`、字重 `700`，内边距 `8px 24px`
- **Generate Circle:** 画布底栏最右侧生成按钮为 `34×34px` 纯白圆形（`999px`），箭头图标居中，不使用文字标签
- **Hover / Focus:** 悬停时亮度提升至 `#FFFFFF` 并微幅缩放；暗房面板焦点态使用提亮后的全局中性焦点轮廓 `--focus-ring`（`rgba(244, 246, 250, 0.56)`），媒体叠层按钮使用双层焦点环
- **Secondary / Ghost:** 半透明深灰底色（`rgba(255, 255, 255, 0.12)`）配亮白文字（`#F4F6FA`），内边距 `5px 12px`

### Switches
- **Darkroom Switch:** `34×20px` 胶囊轨道与 `14×14px` 圆形拨珠，通过 `src/components/ui/switch.tsx` 封装 `@base-ui/react/switch` 并以 `role="switch"` 与 `aria-checked` 暴露状态
- **Off:** 轨道 `--border-subtle`、描边 `--border-strong`、拨珠 `--ink-secondary`
- **On:** 轨道与描边 `--ink-primary`、拨珠 `--ink-inverse`，拨珠位移 `14px`
- **Motion:** 背景色、描边色与拨珠位移使用 `--motion-normal`（`200ms`）`--motion-ease-optical`；禁用态降低不透明度且不可切换

### Chips
- **Style:** 用于承载参考缩略图与模型参数选项，背景采用 `rgba(255, 255, 255, 0.06)`，边框 `1px solid rgba(255, 255, 255, 0.10)`，圆角 `999px`
- **Reference Chip:** 左侧内嵌 `22px × 22px` 圆形缩略图预览，内边距 `4px 12px 4px 5px`，右侧配 `12px` 标签文字
- **Sequence Slot Track:** 当承载多帧顺序参考时，芯片按序横向排列并支持拖拽调整顺序

### Multi-Select Filter Chips
- **Thinking Effort Chips:** `.effort-level-pill` 与 `.effort-level-pill-check` 构成 7 项英文单行排布的多选芯片（高度 `28px`、字号 `11.5px`、`white-space: nowrap`）
- **State Transition:** 未选态保持 `8px` 圆角矩形（`--corner-sm`）；选中态在 `180ms` `--motion-ease-optical` 下无回弹形变为 `999px` 胶囊（`--corner-pill`），背景与描边切换为激活 Token 并叠印 `--elevation-effort-pill-active` 顶边微高光，同时以宽度/透明度过渡展开 `11px` 对勾图标

### Tabs & Segmented Controls
- **Underline Tab:** 用于资源库等平铺文字筛选，无边框与胶囊背景，激活项使用 `--ink-primary` 文字并叠加 `2px` 底部中性指示线
- **Concentric Segmented Control:** `.ui-tabs-list--segmented` 采用 `--corner-md`（`12px`）外轨与 `3px` 内边距，内部 `.ui-tabs-tab` 采用 `--corner-sm`（`8px`）稳态圆角并满足 `Outer - padding ≈ Inner` 同心曲率，激活项叠加 `--elevation-rim-highlight` 且不变形

### Cards / Containers
- **Full-Bleed Aperture Card:** 圆角 `8px`（`--corner-sm`），内部媒体 `100%` 填充（不加常驻文字标题遮罩，不在卡片上标写节点类型字样）；图片与视频右下角紧凑放置折叠照片叠片（`6px` 圆角），音频节点底部露出层叠音轨抽屉边沿；连线拖拽命中时以 `1px` 中性内描边提示，对应端口实心亮，卡片几何不变
- **Floating Glass Composer:** 圆角 `22px`（`--corner-2xl`），背景 `--surface-glass-popover`（`rgba(16, 19, 26, 0.84)`），配 `backdrop-filter: blur(var(--blur-panel))`（`16px`）与 `1px` 微弱内描边，内边距 `14px 16px`
- **In-Frame Version Stack:** 图片与视频点击右下角叠片原地展开历史缩略帧（`50px × 31px`），音频点击底部边沿以脱离文档流的离散悬浮卡片向下展开历史音轨，均不触发编辑区展开也不改变节点几何与连线位置

### Inputs / Fields
- **Style:** 采用内嵌暗井式设计（Prompt Well），背景 `rgba(0, 0, 0, 0.36)`，无多余内边框，圆角 `16px`（`--corner-lg`），内边距 `10px 12px`
- **Select / Combobox Trigger Shape:** `<SelectTrigger>` 与 `<ComboboxTrigger>` 默认 `shape="rect"`（`--corner-sm` `8px`），用于设置表单、弹窗与行内参数字段；顶栏搜索/排序与画布悬浮 HUD/配置触发器显式传入 `shape="pill"`（`--corner-pill` `999px`）
- **Focus:** 背景微加深至 `--surface-input-hover`（`rgba(0, 0, 0, 0.48)`），通过明度阶梯区分边界，不滥用内部元素边框
- **Error:** 在输入井与底栏之间内嵌浅红提示条（`var(--status-failed)` on `var(--status-failed-soft)`），完整保留用户已输入的文本与参考项

**The Zero-Shift Dynamic Controls Rule.** 展示文案随选项或语言变化的下拉触发器与切换控件（如首页排序下拉）必须按全部候选文案的自然最大宽度锁定占位（使用 CSS Grid 同格与伪元素生成内容占位，不污染 `textContent` 且禁止硬编码语言像素宽），避免切换选项时引发自身宽度抖动或推动相邻控件位移

### Navigation
- **Top HUD Pills:** 左右分置的悬浮毛玻璃胶囊（`999px` radius，`6px 14px` padding），左侧承载项目返回、名称编辑与保存状态，右侧承载全局音量入口与任务列表，左下角提供独立缩放控制栏；具体布局与控件形态以 [.impeccable/surfaces/canvas-workspace.md](.impeccable/surfaces/canvas-workspace.md) 为准

## Interaction & UX Review Principles

以下六条原则适用于全应用所有新视图、表单、列表、异常恢复流程及前端审查验收：

1. **`Signifier（意符）` 与 `Visibility of System Status（系统状态可见性）`**：能靠控件形态、图标、禁用态、圆点、必填 `*` 与激活态直接表达的内部状态或动作，不退化成中点拼接字符串、控件冗余动词（如开关前加「支持」）或解释性横幅；但屏幕视觉无法推导且用户决策或排障依赖的事实数据（如后台进行中任务数、损坏与备份文件完整路径），须完整展示并支持划选或一键复制
2. **`Principle of Least Astonishment（最小惊讶原则）`**：控件名称声明的契约即其全部行为，不附带未预期的展开面板或页面跳变；任何临时态、异常态与未保存草稿都须具备干净退出路径，退出即卸载对应横幅或移除未保存空壳
3. **`Consistency and Standards（一致性与标准）`**：同类列表条目按相同维度呈现事实元信息，不按底层来源区别贴标；行尾将恒定主控锚定最右、可选次级动作向左收敛（0 项不渲染空触发器）；全应用四类内容/模型统一排序 **`视频 → 图片 → 音频 → 文本`**，图标固定取自 [icons.tsx](../src/components/ui/icons.tsx) 的 `Film`、`ImageIcon`、`AudioLines`、`FileText`，新增入口默认继承当前筛选上下文
4. **`Progressive Disclosure（渐进式披露）` 与按规模选型**：仅 2–4 项固定闭集使用分段控件或平铺；语言、预设、资源目录等可持续增长的集合首期即采用下拉菜单或可搜索列表；已在居中大模态内承接二级选择时，优先原位平滑切换（`←` 返回 + `200ms` `--motion-ease-optical`），避免弹窗套弹窗
5. **既有控件本体演进与原型守卫**：优化既有控件或边缘态体验及产出设计原型（含 Artideck）时，默认立足现有控件与结构本体演进，不擅自删除原控件、跳过流程或另造新组件（确需替换须单列理由先征得同意），并严守本文全部既有规则与真实列表数据约束，不在产品界面中塞入解释性文案或虚构标签
6. **面向用户的诚实微文案**：Tooltip、帮助提示与空态等面向用户的文案须主语明确并只描述用户可观察效果，不泄露代码仓库内部术语，也不穷举随版本演进易过期的具体能力清单；描述开关或选项的正反状态前须核对真实底层契约，不按直觉臆断反向态

## Do's and Don'ts

### Do:
- **Do** 让图片与视频直接撑满 `8px` 微倒角容器边界（`--corner-sm`），不叠加装饰性文字或发光状态点
- **Do** 在生成面板内部使用清晰的明度阶梯（`#12151C` 面板底 `--surface-panel` → `rgba(0,0,0,0.36)` 输入井 → `rgba(255,255,255,0.06)` 参数胶囊）来建立视觉分区
- **Do** 将所有展开的编辑与版本控件就近锚定在当前激活的节点周围，并在全画布范围内保持单一激活展开实例
- **Do** 常规显隐使用 `160ms–200ms cubic-bezier(0.22, 1, 0.36, 1)`，版本展开与共享容器形变使用 `280ms–360ms cubic-bezier(0.22, 1, 0.36, 1)`

### Don't:
- **Don't** 在媒体画面外围额外包裹一层厚重的实色卡片底板或固定表头栏
- **Don't** 在界面中使用偏棕或高饱和度的画布背景色，以免干扰创作者对画面色彩的判断
- **Don't** 将后端数据结构术语直接作为面向用户的界面文案展示
- **Don't** 使用带有夸张回弹（Overshoot）的弹簧动画
