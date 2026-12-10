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
  ink-secondary: "#949CAB"
  ink-muted: "#7C8596"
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
  xs: "5px"
  sm: "10px"
  md: "12px"
  lg: "14px"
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
Radius: micro 2px, xs 5px, sm 10px, md 12px, lg 14px, xl 20px, 2xl 22px, pill 999px
North Star: "The Darkroom Optical Aperture"
Token Authority: `src/styles/tokens.css` 为设计 Token 唯一真相源（Layer 1 `:root` 语义变量 + Layer 2 Tailwind v4 `@theme inline` 闭集映射）；所有基础视觉令牌、闭集 Tailwind 类与 Base UI 隔离边界（`src/components/ui/`）由 `bun run check:styles` 与 `bun run check:arch` 强制守卫
Rules:
- The Neutral Darkroom Rule. 画布与浮层底色严格保持中性冷灰黑阶，保护创作者对画面冷暖色温的感知
- The Specular Rim Rule. 深色容器与满幅画面采用 `1px` 的微弱高光内描边（`--rim-resting: rgba(255, 255, 255, 0.08)`）界定边界
- The Tabular Timecode Rule. 所有涉及时长、帧率、分辨率、进度与版本号的文本统一启用 `font-variant-numeric: tabular-nums`
- The Progressive Disclosure Rule. 悬停控件与常规浮层采用 `160ms–200ms cubic-bezier(0.22, 1, 0.36, 1)` 渐进显隐，折叠版照片叠片与音频抽屉边沿常驻露出触发口，展开过程采用 `280ms–360ms cubic-bezier(0.22, 1, 0.36, 1)` 物理过渡
- The Reduced Motion Rule. 系统开启减弱动态效果时，应用根部 `MotionConfig reducedMotion="user"` 为全应用跳过位移与缩放过渡；文本节点编辑器的遮罩与窗口将过渡时长归零并跳过淡出，关闭后立即从 DOM 卸载
- The Media Overlay Focus Rule. 全局暗底焦点环 `--focus-ring` 为 `rgba(244, 246, 250, 0.56)`；叠在媒体画面上的控件使用 `--focus-media-ring`（`rgba(244, 246, 250, 0.92)`）与 `--focus-media-backdrop`（`rgba(8, 9, 12, 0.85)`）组成的中性双层焦点环，亮帧靠深色衬边显形、暗帧靠亮环显形；`overflow: hidden` 或贴边控件将两层画在内侧，不引入彩色发光环
- The Keyboard Focus Rule. 全局与媒体叠层焦点环仅在键盘输入模态显示，完整模态契约与按键细则见 `.impeccable/design-full.md`
- The Optical Switch Rule. 「更多参数」开关为 `34×20px` 胶囊轨道与 `14×14px` 圆珠；关闭态轨道 `--border-subtle`、描边 `--border-strong`、圆珠 `--ink-secondary`，开启态轨道与描边 `--ink-primary`、圆珠 `--ink-inverse`，状态切换使用 `--motion-normal`（`200ms`）`--motion-ease-optical`
- The Self-Explaining Surface Rule. 全应用页面与组件应通过样式、外观、图标、空间层级与激活状态自解释其用途与当前状态，禁止使用说明性文字重复解释组件本身；仅保留真实业务数据、用户命名、动态取值、无通用图标可无歧义表达的菜单/表单项与错误/确认提示，操作名称与快捷键统一收口到 `title` / Tooltip 与 `aria-label`（典型反例：不要在「选择 / 抓手」等工具模式图标旁再印出“选择”“抓手”文字）
- The Zero-Redundancy Tooltip Rule. 悬停与键盘聚焦 Tooltip 仅呈现当前界面表面看不到的增量信息，严禁重复展示控件上已经可见的图标语义、常驻角色名或完整名称，也不得额外附加用户无法理解的内部序号（如为已有名称的素材附加 `图片 1`、`视频 1`；用户可读的回退名本身被截断时允许显示其完整回退名）；典型约束：通用参考槽位仅在实际可用宽度内发生截断时显示完整名称，固定角色槽位仅显示来源全名（不重复「首帧 · 」前缀），节点引用不重复「节点引用 / 独立素材」字样，文本引用胶囊仅补充正文摘要（名称被截断时再补全名），有效态行内提示词引用不重复自身已显示的来源名（仅在固定角色槽位补当前角色或文本引用补正文），失效态仅补充失效原因与修复指引
Elevation:
- Aperture Resting: `--elevation-aperture-resting` (`0 16px 40px rgba(0, 0, 0, 0.62), inset 0 0 0 1px var(--rim-resting)`)
- Aperture Focused: `--elevation-aperture-focused` (`0 24px 60px rgba(0, 0, 0, 0.82), inset 0 0 0 1px var(--rim-focused)`)
- Floating Composer: `--elevation-floating-composer` (`0 28px 68px rgba(0, 0, 0, 0.82)`)
- HUD Pill: `--elevation-hud-pill` (`0 10px 28px rgba(0, 0, 0, 0.52)`)
Don't:
- Don't 在媒体画面外围额外包裹一层厚重的实色卡片底板或固定表头栏
- Don't 在界面中使用偏棕或高饱和度的画布背景色，以免干扰创作者对画面色彩的判断
- Don't 将后端数据结构术语直接作为面向用户的界面文案展示
- Don't 使用带有夸张回弹（Overshoot）的弹簧动画
- Don't 在可通过图标、样式、空间层级或激活态自解释的控件（如「选择 / 抓手」工具模式按钮）旁追加说明性文字标签重复解释组件用途
- Don't 在悬停 Tooltip 中重复展示界面表面已可见的文本、角色、引用来源状态，或暴露无上下文的内部序号
Do:
- Do 让图片与视频直接撑满 `10px` 微倒角容器边界，不叠加装饰性文字或发光状态点
- Do 在生成面板内部使用清晰的明度阶梯（`--surface-panel` 面板底 → `--surface-input` 输入井 → `--interactive-rest` 参数胶囊）来建立视觉分区
- Do 将画布底栏最右侧生成按钮渲染为 `34×34px` 纯白圆形（`999px`），箭头图标居中
- Do 将组件圆角限定在 `--corner-xs / sm / md / lg / xl / 2xl / pill` 阶梯（对应 Tailwind `rounded-xs / sm / md / lg / xl / 2xl / pill`）；音频波形条使用 `--corner-micro`（`2px`）微图形圆角，圆形图标使用 `50%`
- (+2 more)
Map: .impeccable/surfaces/canvas-workspace.md
Full: .impeccable/design-full.md (read a section when you need its detail)
