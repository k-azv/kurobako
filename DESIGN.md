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

<!-- impeccable:design-map -->
Name: Kurobako
Colors: primary: accent-primary #F8FAFC; secondary: status-done #93C4AE; neutral: surface-canvas #08090C; secondary: status-running #F4F6FA; secondary: status-failed #E59494; neutral: surface-panel #12151C (+4 more in the sidecar)
Fonts: Inter (display, headline, title, body, label); JetBrains Mono (mono)
Spacing: xs 6px, sm 8px, md 12px, lg 16px, xl 22px, 2xl 28px
Radius: micro 2px, xs 6px, sm 8px, md 12px, lg 16px, xl 20px, 2xl 22px, pill 999px
North Star: "The Darkroom Optical Aperture"
Token Authority: `src/styles/tokens.css` 为设计 Token 唯一真相源（Layer 1 `:root` 语义变量含 `--control-h-*` 控件高度与 `--space-*` 间距闭集 + Layer 2 Tailwind v4 `@theme inline` 闭集映射）；所有基础视觉令牌、闭集 Tailwind 类、样式表归属与 Base UI 隔离边界（`src/components/ui/`）由 `bun run check:styles` 与 `bun run check:arch` 强制守卫
Rules:
- The Neutral Darkroom Rule. 画布与浮层底色严格保持中性冷灰黑阶，保护创作者对画面冷暖色温的感知
- The Canvas Group Morandi Tint Exception. 画布编组（Canvas Group）容器、标题色标圆点与小地图编组框允许使用 6 档低饱和莫兰迪暗室微弱染色（闭集语义色标键 `neutral`、`slate`、`amber`、`sage`、`rose`、`violet`，默认 `neutral` 为中性冷灰）：所有填充底色、悬停/选中边框、圆点与小地图填充描边仅在 `src/styles/tokens.css` 的 `:root` 声明为 `--group-*` 令牌，组件与样式经 `[data-group-color]` / `[data-swatch-color]` 映射消费，禁止在持久化数据、业务代码或组件样式中写入裸 HEX/RGB 色值，确保未来换色板或接入多主题无需修改业务数据与结构；编组之外的画布、浮层、节点卡片与常规小地图节点仍严格保持中性冷灰黑阶
- The Image Annotation Ink Exception. 图片批注编辑器（`ImageAnnotateModal`）的矢量墨水与文字自适应对比衬底，以及视频标题与字幕工作台（`VideoOverlayTextTool` / `VideoEditorModal` / `video_overlay_text`）的定时文本与自适应对比衬底，允许使用 6 档高对比语义色（闭集色键 `red`〔图片批注默认〕、`amber`、`green`、`blue`、`white`〔视频文字默认〕、`black`）、深/浅半透明文字衬底与文字阴影令牌：全部色值与阴影仅在 `src/styles/tokens.css` 的 `:root` 声明为 `--annotate-ink-*`、`--annotate-text-bg-dark` / `--annotate-text-bg-light` 与 `--elevation-video-text-shadow-dark` / `--elevation-video-text-shadow-light` 令牌，工具栏色点、SVG 矢量预览、行内 `<textarea>` 与视频预览叠层经 `[data-annotate-color]` / `[data-text-bg]` / `data-*` 属性消费，离屏 Canvas 2D 导出边界从 `:root` 计算样式读取后作为显式色表参数传入绘制引擎，后端 `video_overlay_text` ASS 色表由测试直接解析 `tokens.css` 校验零漂移，禁止在业务 CSS、TSX 或纯引擎中写入裸色值或裸 `text-shadow`
- The Specular Rim Rule. 深色容器与满幅画面采用 `1px` 的微弱高光内描边（`--rim-resting: rgba(255, 255, 255, 0.08)`）界定边界
- The Tabular Timecode Rule. 所有涉及时长、帧率、分辨率、进度与版本号的文本统一启用 `font-variant-numeric: tabular-nums`
- The Progressive Disclosure Rule. 悬停控件与常规浮层采用 `160ms–200ms cubic-bezier(0.22, 1, 0.36, 1)` 渐进显隐，折叠版照片叠片与音频抽屉边沿常驻露出触发口，展开过程采用 `280ms–360ms cubic-bezier(0.22, 1, 0.36, 1)` 物理过渡
- The Reduced Motion Rule. 系统开启减弱动态效果时，应用根部 `MotionConfig reducedMotion="user"` 为全应用跳过位移与缩放过渡；文本节点编辑器的遮罩与窗口将过渡时长归零并跳过淡出，关闭后立即从 DOM 卸载
- The Media Overlay Focus Rule. 全局暗底焦点环 `--focus-ring` 为 `rgba(244, 246, 250, 0.56)`；叠在媒体画面上的控件使用 `--focus-media-ring`（`rgba(244, 246, 250, 0.92)`）与 `--focus-media-backdrop`（`rgba(8, 9, 12, 0.85)`）组成的中性双层焦点环，亮帧靠深色衬边显形、暗帧靠亮环显形；`overflow: hidden` 或贴边控件将两层画在内侧，不引入彩色发光环
- The Inpaint Mask Overlay Rule. 局部重绘编辑器仅以 `src/styles/tokens.css` 声明的 `--editor-mask-overlay`（半透明高辨识选区红罩）与 `--editor-brush-ring`（中性笔刷轮廓描边，配合 `--focus-media-backdrop` 外衬）呈现涂抹选区与跟随光标，禁止在业务组件或样式中硬编码裸色值
- The Keyboard Focus Rule. 全局与媒体叠层焦点环仅在键盘输入模态显示，完整模态契约与按键细则见 `.impeccable/design-full.md`
- The Optical Switch Rule. 「更多参数」开关为 `34×20px` 胶囊轨道与 `14×14px` 圆珠；关闭态轨道 `--border-subtle`、描边 `--border-strong`、圆珠 `--ink-secondary`，开启态轨道与描边 `--ink-primary`、圆珠 `--ink-inverse`，状态切换使用 `--motion-normal`（`200ms`）`--motion-ease-optical`
- The Self-Explaining Surface Rule. 全应用遵循 `Signifier（意符）` 与 `Visibility of System Status（系统状态可见性）`：能由样式、图标、禁用态、圆点、必填 `*` 或激活态直接传达的内部状态与动作，禁止用中点拼接字符串、控件冗余动词（如开关前加「支持」）或大段解释横幅重复表达，操作名称与快捷键统一收口到 `title` / Tooltip 与 `aria-label`；反过来，屏幕视觉无法推导但用户决策或排障直接依赖的事实数据（如后台在途任务数、损坏与备份文件完整路径），必须完整展示且支持划选或复制，不因去冗余文案而隐藏真实数据
- The Zero-Redundancy Tooltip Rule. 悬停与键盘聚焦 Tooltip 仅呈现当前界面表面看不到的增量信息，严禁重复展示控件上已经可见的图标语义、常驻角色名或完整名称，也不得额外附加用户无法理解的内部序号（如为已有名称的素材附加 `图片 1`、`视频 1`；用户可读的回退名本身被截断时允许显示其完整回退名）；典型约束：通用参考槽位仅在实际可用宽度内发生截断时显示完整名称，固定角色槽位仅显示来源全名（不重复「首帧 · 」前缀），节点引用不重复「节点引用 / 独立素材」字样，文本引用胶囊仅补充正文摘要（名称被截断时再补全名），有效态行内提示词引用不重复自身已显示的来源名（仅在固定角色槽位补当前角色或文本引用补正文），失效态仅补充失效原因与修复指引
- The Least Astonishment Rule. 遵循 `Principle of Least Astonishment（最小惊讶原则）`：控件行为严格匹配其名称声明，不附带未预期的布局展开或页面跳变；所有临时态、异常态与未保存草稿须有清晰干净的退出路径，退出即卸载对应横幅或移除未保存空壳，不残留失效状态
- The Consistency and Standards Rule. 遵循 `Consistency and Standards（一致性与标准）`：同类列表条目按相同维度呈现事实元信息，不按底层来源区别贴标；行尾操作按稳定性从右向左锚定（恒定主控最右对齐，可选次级动作向左收敛，0 项不渲染空触发器）；全应用四类内容/模型统一排序为 `视频 → 图片 → 音频 → 文本`，图标固定取自 `src/components/ui/icons.tsx` 的 `Film / ImageIcon / AudioLines / FileText`，新增入口默认继承当前视图筛选
- The Scale-Appropriate Disclosure Rule. 遵循 `Progressive Disclosure（渐进式披露）` 与按规模选型：仅 2–4 项固定闭集使用分段控件或平铺，语言、预设等会持续增长的集合首期即采用下拉菜单或可搜索列表；居中大模态内承接二级选择时优先原位平滑切换（`←` 返回 + `200ms` `--motion-ease-optical`），避免弹窗套弹窗
- The Surface Cohesion Rule. 规划与接入新增功能前，先对齐同层级成熟产品的界面归属与入口组织（并入既有界面承载还是拆为独立界面、收敛进既有入口结构还是新增顶层入口），先定承载边界再增量扩展功能，不按功能点清单逐项拆建平行界面或无上限平铺顶层操作
- The Visual Reference Rule. 规划新界面或重构布局与交互外观前，直接采集并审视最新大版本成熟产品的真实界面截图，以实际视觉参考对齐布局比例、控件形态与入口组织
- The Incumbent Refinement Rule. 优化既有控件或边缘态体验及产出设计原型（含 Artideck）时，默认立足现有控件与结构本体演进，不擅自删除原控件、跳过流程或另造新组件（确需替换须单列理由先征得同意），并严守本文既有规则与真实列表数据约束，不在产品界面中塞入解释性文案或虚构标签
- The Honest Microcopy Rule. 面向用户的微文案（按钮、Tooltip、帮助提示、空态等）须主语明确并只描述用户可观察效果，主提交按钮使用指向具体动作的动词短语（不用「开始处理」等空洞泛化词），产品名 `Kurobako` 在所有语言界面均保留原名不作意译，不泄露代码仓库内部术语或穷举随版本扩展的具体能力清单；描述开关与选项的正反状态前须核对真实底层契约，不按直觉臆断反向态
- The Component Shape Taxonomy Rule. 全站操作按钮（`<Button>`、横幅与弹窗确认操作、卡片主操作）、顶栏搜索/排序与悬浮 HUD/参数触发器采用全圆角胶囊（`--corner-pill` `999px`）；表单文本/数字输入框与表单内 `<Select>`/`<Combobox>` 触发器采用 `8px` 圆角矩形（`--corner-sm`，`shape="rect"` 默认态）；资源库平铺筛选页签采用无框细底线（`--ink-primary` 激活文字 + `2px` 底部中性指示线）；容器、弹窗与分段切换控件采用稳态圆角矩形并遵守同心圆角公式 `Outer - padding ≈ Inner`（分段外轨 `--corner-md` `12px` + `3px` 内边距 + 激活块 `--corner-sm` `8px`，选中不变形）；仅多选筛选芯片（如 `Thinking Effort`）允许在勾选态执行 `180ms` `--motion-ease-optical` 无回弹形变（`--corner-sm` `8px` → `--corner-pill` `999px` + `✓`）
- The Zero-Shift Dynamic Controls Rule. 展示文案随选项或语言变化的下拉触发器与切换控件（如首页排序下拉）必须按全部候选文案的自然最大宽度锁定占位（采用 CSS Grid 同格生成内容占位且不污染 `textContent`，禁止硬编码语言像素宽），确保切换选项时不改变自身宽度或推动相邻控件位移
Elevation:
- Aperture Resting: `--elevation-aperture-resting` (`none`)
- Aperture Focused: `--elevation-aperture-focused` (`0 0 0 1px rgba(244, 246, 250, 0.64), 0 0 0 4px rgba(244, 246, 250, 0.11), 0 14px 32px rgba(0, 0, 0, 0.62)`)
- Floating Composer: `--elevation-floating-composer` (`0 20px 52px rgba(0, 0, 0, 0.72), inset 0 1px 0 0 var(--rim-highlight)`)
- HUD Pill: `--elevation-hud-pill` (`0 8px 24px rgba(0, 0, 0, 0.52), inset 0 1px 0 0 var(--rim-highlight)`)
Don't:
- Don't 在媒体画面外围额外包裹一层厚重的实色卡片底板或固定表头栏
- Don't 在界面中使用偏棕或高饱和度的画布背景色，以免干扰创作者对画面色彩的判断
- Don't 将后端数据结构术语直接作为面向用户的界面文案展示
- Don't 使用带有夸张回弹（Overshoot）的弹簧动画
- Don't 在可通过图标、样式、空间层级或激活态自解释的控件（如「选择 / 抓手」工具模式按钮）旁追加说明性文字标签重复解释组件用途
- Don't 在悬停 Tooltip 中重复展示界面表面已可见的文本、角色、引用来源状态，或暴露无上下文的内部序号
Do:
- Do 让图片与视频直接撑满 `8px` 微倒角容器边界（`--corner-sm`），不叠加装饰性文字或发光状态点
- Do 在生成面板内部使用清晰的明度阶梯（`--surface-panel` 面板底 → `--surface-input` 输入井 → `--interactive-rest` 参数胶囊）来建立视觉分区
- Do 将画布底栏最右侧生成按钮渲染为 `34×34px` 纯白圆形（`999px`），箭头图标居中
- Do 将组件圆角限定在 `--corner-xs / sm / md / lg / xl / 2xl / pill` 阶梯（对应 Tailwind `rounded-xs / sm / md / lg / xl / 2xl / pill`）；音频波形条使用 `--corner-micro`（`2px`）微图形圆角，圆形图标使用 `50%`
- (+2 more)
Map: .impeccable/surfaces/canvas-workspace.md
Full: .impeccable/design-full.md (read a section when you need its detail)
