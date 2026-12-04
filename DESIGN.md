---
name: Kurobako
description: Darkroom optical aperture and floating glass design system for AI animation creation
colors:
  primary: "#F8FAFC"
  status-done: "#93C4AE"
  status-running: "#F4F6FA"
  status-failed: "#E59494"
  danger-strong: "#B91C1C"
  danger-strong-hover: "#991B1B"
  canvas-pitch: "#08090C"
  surface-obsidian: "#12151C"
  surface-slate: "#1B202B"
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
  mono:
    fontFamily: "JetBrains Mono, SFMono-Regular, monospace"
    fontSize: "0.6875rem"
    fontWeight: 600
    lineHeight: 1.35
rounded:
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
    backgroundColor: "{colors.primary}"
    textColor: "{colors.canvas-pitch}"
    fontSize: "13px"
    fontWeight: 700
    rounded: "{rounded.pill}"
    padding: "8px 24px"
  button-primary-hover:
    backgroundColor: "#FFFFFF"
    textColor: "{colors.canvas-pitch}"
  chip-parameter:
    backgroundColor: "{colors.surface-slate}"
    textColor: "{colors.ink-primary}"
    typography: "{typography.label}"
    rounded: "{rounded.pill}"
    padding: "6px 13px"
  card-floating-composer:
    backgroundColor: "{colors.surface-obsidian}"
    textColor: "{colors.ink-primary}"
    rounded: "{rounded.2xl}"
    padding: "14px 16px"
  input-prompt-well:
    backgroundColor: "{colors.canvas-pitch}"
    textColor: "{colors.ink-primary}"
    fontSize: "13px"
    lineHeight: 1.55
    rounded: "{rounded.lg}"
    padding: "10px 12px"
---

# Design System: Kurobako

<!-- impeccable:design-map -->
Name: Kurobako
Colors: primary: primary #F8FAFC; secondary: status-done #93C4AE; neutral: canvas-pitch #08090C; secondary: status-running #F4F6FA; secondary: status-failed #E59494; neutral: surface-obsidian #12151C (+4 more in the sidecar)
Fonts: Inter (display, headline, title, body, label); JetBrains Mono (mono)
Spacing: xs 6px, sm 8px, md 12px, lg 16px, xl 22px, 2xl 28px
Radius: xs 5px, sm 10px, md 12px, lg 14px, xl 20px, 2xl 22px, pill 999px
North Star: "The Darkroom Optical Aperture"
Rules:
- The Neutral Darkroom Rule. 画布与浮层底色严格保持中性冷灰黑阶，保护创作者对画面冷暖色温的感知
- The Specular Rim Rule. 深色容器与满幅画面采用 `1px` 的微弱高光内描边（`rgba(255, 255, 255, 0.08)`）界定边界
- The Tabular Timecode Rule. 所有涉及时长、帧率、分辨率、进度与版本号的文本统一启用 `font-variant-numeric: tabular-nums`
- The Progressive Disclosure Rule. 悬停控件与常规浮层采用 `160ms–200ms cubic-bezier(0.22, 1, 0.36, 1)` 渐进显隐，折叠版照片叠片与音频抽屉边沿常驻露出触发口，展开过程采用 `280ms–360ms cubic-bezier(0.22, 1, 0.36, 1)` 物理过渡
- The Reduced Motion Rule. 系统开启减弱动态效果时，应用根部 `MotionConfig reducedMotion="user"` 为全应用跳过位移与缩放过渡；文本节点编辑器的遮罩与窗口将过渡时长归零并跳过淡出，关闭后立即从 DOM 卸载
Elevation:
- Aperture Resting: 0 16px 40px rgba(0, 0, 0, 0.62), inset 0 0 0 1px rgba(255, 255, 255, 0.08)
- Aperture Focused: 0 24px 60px rgba(0, 0, 0, 0.82), inset 0 0 0 1px rgba(255, 255, 255, 0.18)
- Floating Composer: 0 28px 68px rgba(0, 0, 0, 0.82)
- HUD Pill: 0 10px 28px rgba(0, 0, 0, 0.52)
Don't:
- Don't 在媒体画面外围额外包裹一层厚重的实色卡片底板或固定表头栏
- Don't 在界面中使用偏棕或高饱和度的画布背景色，以免干扰创作者对画面色彩的判断
- Don't 将后端数据结构术语直接作为面向用户的界面文案展示
- Don't 使用带有夸张回弹（Overshoot）的弹簧动画
Do:
- Do 让图片与视频直接撑满 `10px` 微倒角容器边界，不叠加装饰性文字或发光状态点
- Do 在悬浮编辑舱内部使用清晰的明度阶梯（`#13151B` 面板底 → `rgba(0,0,0,0.36)` 输入井 → `rgba(255,255,255,0.06)` 参数胶囊）来建立视觉分区
- (+2 more)
Map: .impeccable/surfaces/canvas-workspace.md
Full: .impeccable/design-full.md (read a section when you need its detail)
