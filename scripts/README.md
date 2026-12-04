# scripts

## E2E 脚本与职责对照

> TODO: 后续对 E2E 脚本进行整体治理，按领域能力与功能流重组测试套件，解耦对历史开发阶段 Ticket 编号及实现中途任务状态的绑定

| 脚本文件 | 所属阶段与原始编号 | 当前核心验证职责 |
| --- | --- | --- |
| [e2e_harness.py](e2e_harness.py) | 共享基座 | 隔离 D-Bus、托盘 Watcher、无头 mutter、PipeWire 虚拟音频、`MYGO_AUTOMATION` 客户端与窗口生命周期 |
| [smoke-mygo-dev.py](smoke-mygo-dev.py) | 开发入口冒烟 | `mygo dev` 冷启动、绑定重新生成、Vite 页面加载与开发子进程完整回收 |
| [e2e-single-instance.py](e2e-single-instance.py) | Slice 2 / Ticket 01 | 单实例文件锁、二次启动激活既有窗口、退出落盘屏障与同数据目录视口重启恢复 |
| [e2e-ticket01.py](e2e-ticket01.py) | Slice 1 / Ticket 01；桌面右键菜单 / 03 | 项目列表网格、项目卡片右键/键盘菜单与内联重命名、顶栏 HUD 保存状态、任务列表空态、缩放控件与托盘恢复 |
| [e2e-ticket02.py](e2e-ticket02.py) | Slice 1 / Ticket 02 | 画布左栏工具栏、四类节点创建与拖拽置顶、Tiptap 文本编辑、画布选区批量删除与撤销、`z_index` 持久化 |
| [e2e-node-naming.py](e2e-node-naming.py) | 节点命名与画布重命名 / 01 | 节点自动名称、空节点素材命名分流、双击/配置浮舱/右键三种重命名入口、IME 与取消焦点、资源库默认名及跨重启保留 |
| [e2e-desktop-context-menu.py](e2e-desktop-context-menu.py) | 桌面右键菜单 / 01 | 桌面 DOM 兜底、文本编辑与同段字符选区边界、画布空白/节点/连线菜单、菜单分组与分隔线、节点与连线焦点键盘分派、边缘避让、创建落点与 Escape/焦点分层 |
| [e2e-resource-library-menu.py](e2e-resource-library-menu.py) | 桌面右键菜单 / 02 | 资源库卡片菜单与 Escape 分层、本项目素材菜单动作、同素材画布原子创建与落点、关闭重开在途门、撤销、创建失败无残留节点与重读失败区分 |
| [e2e-canvas-selection-menu.py](e2e-canvas-selection-menu.py) | 桌面右键菜单 / 04 | 框选矩形、选中节点与画布键盘菜单、节点/独立连线计数、任务锁定禁用、一次撤销及重启恢复 |
| [e2e-generation-version-menu.py](e2e-generation-version-menu.py) | 桌面右键菜单 / 05 | 图片/视频叠片与音频抽屉版本菜单、版本菜单分组与分隔线、延迟单击与双击快速预览、`300ms` 间隔双击、Esc 与画布空白取消待触发单击、查看器跨版导航和选用确认、生成锁定期间打开旧版后随任务完成更新选用与版本列表且不跳转预览、精确版本动作、选中与任务锁定禁用、确认弹层隔离、版本删除确认、草稿覆盖确认与配置应用 |
| [e2e-media-viewer-stage-menu.py](e2e-media-viewer-stage-menu.py) | 桌面右键菜单 / 06 | 查看器舞台另存为与可读生成信息、视口避让、播放控件与波形右键拦截、文本选区放行、Escape 分层，以及共享导出状态、切版快照和项目素材/资源库 Blob 回执 |
| [e2e-ticket03.py](e2e-ticket03.py) | Slice 1 / Ticket 03 | 节点 Handle/主卡/反向引用连线、`12px` 端口磁吸、错误方向/自环/重复/空白/`Esc` 取消、浮舱排除与预览端点贴合、配置浮舱文本引用胶囊同步、断开连线与源节点删除恢复 |
| [e2e-ticket04.py](e2e-ticket04.py) | Slice 1 / Ticket 04 | 图片节点本地导入、替换、拖放/粘贴创建、宽高比渲染、媒体查看器与逐字节导出 |
| [e2e-ticket05.py](e2e-ticket05.py) | Slice 1 / Ticket 05 | 视频与音频节点导入播放、Wavesurfer 波形、播放进度 Seek、自动暂停策略、另存后画布焦点与全局音量同步 |
| [e2e-ticket06.py](e2e-ticket06.py) | Slice 1 / Ticket 06 | 节点配置浮舱、服务商管理、参考素材配额与拖拽排序、草稿自动保存冲突与失败门禁 |
| [e2e-ticket07.py](e2e-ticket07.py) | Slice 1 / Ticket 07 | 媒体查看器与生成信息、项目资源库过滤、两级删除保护、一级引用整行定位与混合媒体配额及 Slice 1 串联回归 |
| [e2e-ticket08.py](e2e-ticket08.py) | Slice 1.5 / Ticket 08 | 项目与全局资源库目录树、剧本文本与 `SavedPrompt` 跨项目复用、非空草稿覆盖取消保持资源库、Blob 引用计数清理 |
| [e2e-ticket09.py](e2e-ticket09.py) | Slice 2 / Ticket 05 | 画布任务提交与节点锁定覆盖层、顶栏任务列表节点缩略图/名称/时间与 DOM 焦点、阶段动作、失败原位重试、退出二次确认与跨重启远端任务恢复（`AC-13a` / `AC-13b`） |
| [e2e-ticket10.py](e2e-ticket10.py) | Slice 2 / Ticket 06 | 节点多版本横向版本条与音频版本抽屉、版本切换内联差异预览、历史配置应用、查看器 `Asset Metadata` 独立应用确认与绑定撤销、画布与浮舱分域 `Ctrl+Z` 撤销 |
| [e2e-ticket11.py](e2e-ticket11.py) | Slice 2 / Ticket 09 阶段 2 | 生产注册驱动下的官方 MiniMax 预设与四种文本协议全链路、图片/音频/视频真实生成、文本流式改写与写时复制、远端取消及跨重启恢复 |
| [e2e-empty-canvas-project-search.py](e2e-empty-canvas-project-search.py) | 节点命名与信息清晰度 / 06 | 空画布引导的初始读取、导入与创建焦点交接、删除最后节点与撤销恢复，以及项目首页大小写不敏感搜索、清空、无匹配态、搜索词保留、重命名退出筛选后的搜索焦点和重启恢复 |
| [e2e-reduced-motion-editor.py](e2e-reduced-motion-editor.py) | 控件规范 / 03 | 隔离 GSettings 下的系统减弱动态效果偏好、真实画布入口打开文本编辑器、关闭即时卸载与焦点释放、正文保存与立即重开、跨重启恢复，以及可信 Tab 的项目卡片焦点顺序 |
| [e2e-media-focus-rings.py](e2e-media-focus-rings.py) | 控件规范 / 05 | 隔离 Mutter RemoteDesktop 真实 Tab 驱动的画布音视频播放键、查看器舞台与播放控件、音量与进度滑轨、查看器右上叠层工具键、版本操作键双层焦点环；亮白/暗黑媒体帧像素对比、`keydown.isTrusted` 与 `:focus-visible` 断言及贴边控件不裁切；每次运行创建独立产物目录并输出路径 |

## 桌面端到端验证

### Agent 桌面验收隔离规则

Agent 执行桌面自动验收时，只能使用脚本默认的隔离无头 `mutter` 会话。禁止使用 `--headed`、在宿主 GNOME、Wayland 或 X11 桌面会话启动可见窗口，以及向宿主桌面注入鼠标或指针事件

默认自动构建保留 inspector 且嵌入前端资源的 Linux 应用，在独立的 `mutter --wayland --headless --no-x11 --virtual-monitor 1440x1000` 中运行，临时构建目录随测试结束清理。无头测试通过 `KUROBAKO_E2E_CONTENT_SIZE=1280x860` 将窗口页面区固定为验收视口，虚拟显示器预留窗口装饰所需空间：

```sh
python3 scripts/e2e-ticket01.py
```

空画布引导与项目首页搜索：

```sh
python3 scripts/e2e-empty-canvas-project-search.py --screenshot /tmp/kurobako-empty-canvas-project-search.png
```

也可传入已有构建：

```sh
out=$(mktemp -d /tmp/kurobako-e2e-build.XXXXXX)
node_modules/.bin/mygo build -debug -skip-installer -o "$out"
```

运行 Ticket 01 验证：

```sh
scripts/e2e-ticket01.py "$out/linux-amd64/kurobako"
```

脚本在临时 `XDG_CONFIG_HOME`、`XDG_DATA_HOME` 与隔离 D-Bus 会话中启动应用，通过 `MYGO_AUTOMATION` Unix socket 驱动页面。验证内容包括顶部新建按钮与创建项目弹窗、项目卡片网格及 16:9 封面区域、`节点 · 素材` 计数、卡片内联重命名且不误入画布、HUD 保存状态与失败重试、任务列表浮窗空态、左下角缩放控制、画布拖拽与滚轮平移、两种 Shift 滚轮增量下的水平平移、Ctrl 滚轮缩放、关闭窗口隐藏、从应用注册的 StatusNotifierItem 托盘菜单恢复窗口、通过绑定接口更新后由 `resourceChanged` 同步已打开项目名称和画布视口、退出前待保存视口落盘、重启恢复以及截图

托盘恢复依赖 `python3-dbus`、PyGObject 与 `dbus-daemon`；脚本自行启动测试用 `org.kde.StatusNotifierWatcher`，不依赖桌面环境预先提供 watcher

截图默认写入临时目录下带进程 ID 的文件，例如 `/tmp/kurobako-ticket01-e2e-<pid>.png`；`--screenshot PATH` 可指定输出路径

默认模式依赖 `mutter`、`pipewire`、`pipewire-pulse`、`wireplumber` 与 `pw-dump`，测试子环境设置 `WEBKIT_DISABLE_DMABUF_RENDERER=1`。无头模式将 `XDG_RUNTIME_DIR` 与 `PIPEWIRE_RUNTIME_DIR` 指向测试的 `runtime/` 目录，Wayland socket 与 PipeWire socket 均位于此隔离路径。脚本通过临时 `pipewire.conf` 加载 `libpipewire-module-protocol-native`、`libpipewire-module-client-node`、`libpipewire-module-adapter`、`libpipewire-module-access`、`libpipewire-module-metadata`、`libpipewire-module-session-manager` 与 `libpipewire-module-link-factory`，并用 `support.null-audio-sink` 创建 `kurobako-e2e-null` 虚拟音频输出（名称由 `e2e_harness.py` 的 `NULL_SINK_NAME` 定义）；随后启动仅加载策略的 `wireplumber -p policy` 设置默认节点与流连线，并在 `runtime/pulse/native` 启动 `pipewire-pulse`，通过 `PULSE_SERVER`、`PULSE_COOKIE` 与 `PULSE_RUNTIME_PATH` 将该会话的 Pulse 客户端限制在隔离 socket 内。无头测试的音频只进入虚拟 null sink，不连接宿主音频设备；测试退出时终止 `pipewire`、`pipewire-pulse`、WirePlumber 与 `mutter`，每个进程使用独立临时 runtime，支持并发运行。`--headed` 是人工验收选项，会使用当前桌面及其音频输出

## 共享 E2E 基座

[e2e_harness.py](e2e_harness.py) 负责 D-Bus 会话、托盘 watcher、无头 mutter、隔离 PipeWire、`MYGO_AUTOMATION` socket 客户端、应用启动与退出、截图、项目创建、保存与视口断言，以及配置浮舱的 Escape 收起；沙盒临时目录默认通过 `short_temp_dir` 建在 `/tmp` 短路径下，不受宿主长 `TMPDIR` 触发 `sockaddr_un` 长度上限影响

桌面测试使用自己的临时目录，避免测试退出时卸掉桌面上 Flatpak 共用的文件入口。测试结束后，脚本等自己挂载的 `runtime/doc` 卸载，再清理本次测试的临时目录

各 Ticket 脚本维护自己的验收流程，通过 `main(script_name, run_flow, verify_restart, after_run=None)` 显式传入首次运行与重启回调；入口继续接受可选二进制路径、`--screenshot` 和 `--headed`，Ticket 09 使用独立的多进程编排入口。需要修改隔离环境的脚本可传入 `prepare_environment` 回调，它在隔离 D-Bus 与无头显示器启动前执行，使经总线激活的服务与随后启动的应用继承同一设置后端

## Slice 2 单实例验证

```sh
go test -run TestSingleInstanceDesktopProcesses -count=1 .
```

测试通过 `mygo build -debug` 生成真实桌面二进制，并在 `scripts/e2e-single-instance.py` 的独立 headless mutter 会话中验证：同一数据目录的第二个进程激活既有窗口后退出、锁文件不可写时启动失败且不建库、不同数据目录的两个实例并发运行并各自建立数据库。首次实例通过真实 `window.mygo.call` 创建项目与文本节点，读取节点、画布与空任务列表，确认前后端绑定的 `resourceChanged` 通知，并核对缺失任务查询和未配置 Provider 的提交被后端拒绝

脚本在 Workspace 挂载后验证退出保存失败时窗口恢复且进程继续、拒绝后 IPC 仍可写；随后通过画布平移触发待保存视口，暂扣该次自动保存，在退出保存屏障中读取 SQLite 确认旧视口未落盘，放行后核对新视口持久化。同数据目录重启后同时断言画布挂载视口与 `Projects.GetProject` 经真实 IPC 返回的项目视口。桌面构建与应用子进程各用独立外部期限，Linux 测试通过独立进程组回收应用、会话总线、mutter 与脚本后代，`WaitDelay` 限制输出管道尾部等待。子进程设置 `KUROBAKO_LOOPBACK_ONLY=1`

单实例脚本通过 `--temp-root` 在 `/tmp` 下的短根目录运行，D-Bus、PipeWire、PulseAudio、Wayland 与 automation Unix socket 使用沙盒内短路径并检查 `sockaddr_un` 长度预算；单实例激活通过数据目录锁文件记录的回环 TCP（`127.0.0.1`）端点完成，长 `TMPDIR` 不影响实际 socket 路径。退出保存屏障使用单个小于 3 秒的绝对期限传递到 automation 读写、窗口可见性、SQLite 读取与 gate 放行，失败恢复使用独立有界期限重连，先放行 gate 再恢复页面 wrapper

## mygo dev 冷启动冒烟

```sh
python3 scripts/smoke-mygo-dev.py
```

脚本将项目复制到临时目录并复用已安装的 `node_modules`，在副本中移除生成绑定，使用 `CGO_ENABLED=0` 启动真实 `mygo dev`。临时配置同时指定可用的回环端口和 Vite 启动参数，保留宿主 `5173`；D-Bus、无头 mutter、音频与应用配置沿用共享基座的隔离机制

检查先确认 `MYGO_GENERATE` 重新生成绑定、Vite 返回带开发客户端的页面，再确认 Go 桌面窗口从该地址渲染项目列表。通过应用菜单退出后，检查 `mygo dev` 正常退出、会话子进程全部结束、开发端口释放；失败路径输出开发日志并清理本次会话进程和临时目录

## ocr 隔离运行

每次使用独立临时 `HOME`，只将宿主登录目录 `~/.opencodereview/auth` 软链到临时配置目录。下面的预览命令可核对审查范围，实际审查使用相同参数执行 `ocr review` 并省略 `--preview`：

```sh
ocr_home=$(mktemp -d /tmp/kurobako-ocr.XXXXXX)
(
  trap 'python3 -c '\''import shutil, sys; shutil.rmtree(sys.argv[1])'\'' "$ocr_home"' EXIT
  mkdir -p "$ocr_home/.opencodereview"
  ln -s "$HOME/.opencodereview/auth" "$ocr_home/.opencodereview/auth"
  HOME="$ocr_home" ocr review --preview --provider chatgpt --model gpt-6.1-sol --effort high
)
```

审查配置、缓存和会话记录由各自的临时 HOME 持有，避免并发实例共享这些写入位置；登录凭据由软链共享，登录和刷新凭据应单独进行

## 桌面右键菜单验证

六个切片共用 [e2e_harness.py](e2e_harness.py) 的隔离 D-Bus、无头 mutter、隔离 PipeWire、`MYGO_AUTOMATION` 客户端与临时数据目录，默认不显示宿主桌面窗口。业务处理器对 `contextmenu` 的消费与 window 兜底通过合成 DOM 事件核对，测试不注入宿主鼠标；宿主原生菜单条目的视觉与可用项不在自动断言范围

| 切片 | 入口命令 | 脚本覆盖 |
| --- | --- | --- |
| 01 | `python3 scripts/e2e-desktop-context-menu.py --screenshot /tmp/kurobako-desktop-context-menu.png` | 桌面壳体取消、文本编辑与画布 Markdown 同段选区边界、画布空白/节点/连线菜单、画布空白与节点菜单分组及分隔线、节点与连线焦点键盘分派、视口边缘避让、菜单创建落点不受视觉避让影响，以及菜单与配置浮舱之间的 Escape 和焦点顺序 |
| 02 | `python3 scripts/e2e-resource-library-menu.py --screenshot /tmp/kurobako-resource-library-menu.png` | 资源库目录卡片与项目素材卡片的菜单内容、键盘召唤、菜单按键隔离和逐层 Escape；项目素材预览、另存、添加及失败后重试；延迟首次原子创建后关闭重开资源库，同一素材仍保持忙碌且只创建一个节点，旧结果不关闭新会话；新节点复用原素材标识、落在可见画布中心，撤销只删除新节点；创建失败保留资源库且无残留节点，重读失败关闭资源库并显示已添加提示 |
| 03 | `python3 scripts/e2e-ticket01.py` | 项目卡片指针与键盘菜单、首个可用项焦点、Escape 后主打开按钮焦点恢复、打开动作在途守卫、重命名焦点移交与 Escape 取消，以及重命名输入保留平台编辑菜单 |
| 04 | `python3 scripts/e2e-canvas-selection-menu.py --screenshot /tmp/kurobako-canvas-selection-menu.png` | 框选矩形与画布键盘入口显示同一组节点和独立连线计数，节点指针右键保持实体菜单；节点任务锁定时删除禁用；一次删除及一次撤销同时恢复节点、关联连线和独立选中连线，并核对重启后的恢复结果 |
| 05 | `python3 scripts/e2e-generation-version-menu.py` | 图片/视频版本叠片与音频抽屉的指针和键盘菜单、版本菜单分组与分隔线、动作作用于触发版本、当前选用版本与任务锁定的禁用组合、菜单首项预览在锁定状态下可用；图片、视频、音频条目通过真实指针序列区分单击与双击，双击打开共用查看器，左右方向键按可用媒体跨版并更新「Vn / 共 M 版」与「当前选用」，信息面板跨版保持，底栏选用复用切换确认；查看器关闭后焦点回到触发版本；切换确认框默认不应用配置，Tab 留在弹层，遮罩与确认框隔离父级右键和菜单快捷键，Escape 保留画布层；菜单应用配置经共享草稿覆盖确认，版本删除经锚定确认，确认后删除并落到剩余版本或节点主卡 |
| 06 | `python3 scripts/e2e-media-viewer-stage-menu.py --screenshot /tmp/kurobako-media-viewer-stage-menu.png` | 查看器舞台菜单的焦点、视口边界、可读服务商/模型/参数表、原始 JSON 折叠与 Escape 分层；项目素材和资源库 Blob 分别经共享导出状态落盘，验证选择路径时禁用重复触发、切版后仍导出点击时版本、查看器内文件名/路径回执、关闭后画布承接回执及取消静默；查看器规格文本选区保留原生菜单；叠层工具键、播放器控制区与音频波形右键均不打开舞台菜单，右键波形不改变播放进度 |

## 文本编辑器减弱动态效果验证

```sh
python3 scripts/e2e-reduced-motion-editor.py --screenshot /tmp/kurobako-reduced-motion-editor.png
```

在隔离无头 mutter 会话中设置 `GSETTINGS_BACKEND=keyfile`，并通过隔离 `XDG_CONFIG_HOME` 执行 `gsettings set org.gnome.desktop.interface enable-animations false` 后启动应用，真实 WebView 内 `prefers-reduced-motion` 为 `reduce`。脚本从画布双击文本节点打开编辑器，以编辑器窗口首次挂载为采样起点，断言挂载后的每一帧都没有源矩形位移、完成按钮为暗底描边 `11px` 样式、关闭在正常 `320ms` 过渡时长内完成 DOM 卸载、焦点释放且正文已保存并可立即重开；返回项目首页后通过 Mutter RemoteDesktop 注入可信 Tab，验证焦点从卡片主打开按钮移动到重命名按钮；重启后再次确认偏好与正文

## 媒体双层焦点环验证

```sh
python3 scripts/e2e-media-focus-rings.py
```

脚本在隔离无头 mutter 会话中通过 `org.gnome.Mutter.RemoteDesktop` 注入可信 Tab，核验画布音视频播放键、查看器舞台与播放控件、音量与进度滑轨、查看器右上叠层工具键以及版本操作键的 `:focus-visible` 双层焦点环，断言 `keydown.isTrusted`、亮白与暗黑媒体帧的舞台边缘像素对比，以及 `overflow: hidden` 容器内版本操作键的内侧绘制不裁切；每次运行在 `/tmp/kurobako-focus-rings-e2e-*` 下创建独立产物目录，结束前打印截图、命令日志与产物目录的绝对路径

## Ticket 02 画布验证

```sh
python3 scripts/e2e-ticket02.py --screenshot /tmp/kurobako-stage1b-02.png
```

复用桌面启动与独立 mutter 环境，通过窗口页面事件验证左栏创建菜单、三标签资源库弹窗、四类节点、右键坐标创建、Tiptap 正文编辑与 Markdown 形变、编辑器局部撤销、文本框选、单引用正文原位更新、空节点类型切换、嵌套及有序列表标记、批量移动、画布选区批量删除与撤销、拖动实时置顶、`z_index` 落盘及重启恢复。拖拽专项对 `text`、`image`、`video`、`audio` 四类节点执行多步 `mousemove` 与逐帧采样，验证拖拽中配置浮舱暂隐、释放后回中锚定、无回弹及 `x`/`y`/`z_index` 持久化，并核对拖动与撤销的布局通知以及资源库打开时的外部位置同步。资源库与配置浮舱通过 `Escape` 收起；文本变化通过 `window.kurobakoFlushPending()` 落盘，后台主动推送用例单独调用 `Nodes.UpdateTextNodeBody` 触发 `resourceChanged` 同步

截图默认写入临时目录下带进程 ID 的文件，例如 `/tmp/kurobako-ticket02-e2e-<pid>.png`；`--screenshot PATH` 可指定输出路径

## 节点命名验证

```sh
python3 scripts/e2e-node-naming.py --screenshot /tmp/kurobako-node-naming.png
```

在隔离无头桌面中创建两个图片节点，验证机械默认名、外置名称的 `11px`、`6px` 间距与静息透明度；通过真实右键导入把空节点名称切换为去扩展名素材名，再依次验证双击外置名称、配置浮舱模式行名称和节点右键「重命名」三个入口。脚本覆盖中文输入提交、Escape 取消后的名称不写入与焦点回到触发名称、保存到资源库的默认名称，以及退出重启后名称与自动标记一致保留

`--screenshot` 指定的最终截图在首次运行与重启验证后写入同一路径

## Ticket 03 节点引用验证

```sh
python3 scripts/e2e-ticket03.py --screenshot /tmp/kurobako-stage1b-03.png
```

通过真实 Handle 与节点主卡拖拽建立和取消直接节点引用，覆盖输出拖目标主卡、输入反拖另一节点主卡并吸附其右输出、反向独立边、`12px` 空白端口磁吸、同类端口/自环/同向重复/空白释放/`Esc` 取消、`Esc` 停止边缘自动平移、配置浮舱排除、点击端口连线、悬停端口后改在空白处释放，以及拖线预览端点贴合与中性内描边/实心端口反馈；以 `.react-flow__edge` 和 `Nodes.GetNode`、`Nodes.GetNodeDraft` 的 `node_references` 作为引用事实，验证配置浮舱 `.configuration-text-pill` 随来源正文更新、文本参考移除与 `Ctrl+Z` 恢复、连线右键「断开连线」与撤销、源节点删除与恢复，以及项目重开后的引用和连线一致。脚本按实时 DOM 矩形计算端点并在运行时打印每次预览命中的 client 坐标

## Ticket 04 图片素材验证

```sh
python3 scripts/e2e-ticket04.py --screenshot /tmp/kurobako-stage1b-04.png
```

脚本通过节点右键菜单验证空图片节点导入、已有内容替换与另存为，并覆盖拖入已有内容节点时拒绝覆盖并提示、拖入兼容空节点填充、拖入/粘贴创建、224px 内容宽度与真实宽高比、回环图片加载、替换和创建撤销、双击媒体查看器，以及重启后的右键另存为字节一致。原生选择与另存对话框在页面运行时层返回测试路径，导入、归档、导出仍由 Go 后端执行

## Ticket 05 音视频素材验证

```sh
python3 scripts/e2e-ticket05.py --screenshot /tmp/kurobako-stage1b-05.png
```

依赖系统 `ffmpeg` 生成小型 MP4 与 WAV 样本、`ffprobe` 探测媒体，以及独立 mutter 环境。通过工具栏本地导入、拖入和剪贴板粘贴真实 MP4 字节、播放按钮、播放态视频进度条、音频纯白动态指示器与底部进度条 Seek、从 Handle 拖线到视频播放按钮并核对吸附反馈和暂停状态，以及键盘删除验证视频和音频实际播放、画布单活跃播放仲裁、共用查看器 Wavesurfer 跨源解码、音频主卡静默态 `224×64px`、播放态 `88px`、左右 Handle 垂直居中跟随、窗口失焦、查看器打开（关闭后保持画布暂停不自动续播）、选中其他节点和配置输入/工具栏/任务触发器聚焦时暂停（`.volume-control` 聚焦豁免）、默认 `50%` 全局音量与顶栏横向音量调节、正交静音切换、键盘与滚轮微调、封面视频保持静音、`localStorage` 跨重启恢复、离开视口及关闭项目时释放播放器资源、右键另存为字节一致且焦点回到画布，以及项目重开和应用重启后的播放恢复

## Ticket 06 节点草稿与独立素材验证

```sh
python3 scripts/e2e-ticket06.py --screenshot /tmp/kurobako-stage1c-06.png
```

通过真实界面创建图片、视频与文本节点，验证文本节点配置、未锁定与锁定节点的类型胶囊、居中配置浮舱的尺寸与锚定、输入模式胶囊与随模型能力变化的纯图标配额、`first-frame` 与 `first-last-frame` 参考数量上限拦截、并发上传争抢最后配额、上传完成复查被拒清理、参考窗口选入与本地拖入超限时不新增或上传、模型与参数选择、提示词保存与跨模式/跨模型连续 `Ctrl+Z`/`Ctrl+Y` 文本撤销、快速切换模式/模型后立即追加提示词合并落盘、首尾帧无用途下拉且按槽位位置显示静态「首帧」「尾帧」、拖动交换后角色跟随位置互换、同一 `asset_id` 重复槽位与文本连线混排时的稳定身份及单槽移除、整张槽位卡片的 `@dnd-kit` 指针与键盘排序、`54×54px` 拖拽预览、`File` 与 `text/uri-list` 本地路径拖入槽位、非槽位浮舱区域不向画布穿透、四来源参考窗口的目标节点/模式/剩余配额/首尾帧待补槽位、跨来源搜索与空筛选动作、不兼容或超配额卡片的 `aria-disabled` 拦截、独立素材具体 `asset_id` 保存、源节点内容替换或删除后的独立素材保持、配置撤销保留后来编辑的提示词、参考窗口遮罩下 `Ctrl+Z`/`Ctrl+Y` 不修改背景草稿、空引用槽位实际渲染后不显示 `input_empty` 提示，以及项目重开和应用重启后的草稿恢复。生成按钮通过真实 `Nodes.SubmitNodeTask` 提交；全能参考模式下空白文本连线与有效参考混合时，点击生成经预校验进入 `Nodes.SubmitNodeTask`；该脚本未启用回环执行驱动时，验证提交失败以执行服务不可用或非回环网络请求拦截显式返回且不留下占位提示；两阶段提交基线验证空白正文在预校验以 `prompt_required` 拦截，以及预校验后上游文本变空时由权威提交写作用域再次拦截；空首帧提交断言 `role_required`。配置场景使用经真实界面导入并暂停的已加载视频。配置浮舱不渲染 HUD 式「已保存 / 正在保存」文字与关闭按钮；错误与兼容警告使用 `.configuration-feedback`，草稿冲突使用 `.configuration-notice`；删除正在配置或被下游引用的节点后浮舱立即关闭且不残留 `.canvas-error`

服务商专项通过真实管理界面创建、编辑、Ping、删除官方媒体与文本服务商，使用 `127.0.0.1` HTTP 替身验证文本模型发现与手填合并、音色搜索、刷新及断网缓存回退。重新载入已保存字段时验证未保存修改确认：继续编辑保留待替换密钥，放弃后恢复已保存凭据，后续连通性请求使用已保存密钥；关闭带未保存密钥的服务商时同样经确认放弃。隔离 SQLite 触发器制造真实 `Nodes.SaveNodeDraft` 失败，结合页面保存尝试计数验证失败期间不再派发保存、连续修改参数/模式/提示词后重试只发送一笔携带原确认修订号的请求、生成被失败保存阻断、失败期间本地修改配置后冲突刷新清空撤销栈且不覆盖服务端草稿、关闭浮舱后错误条保持、返回项目与原生退出被阻断，以及放弃时清理未落盘上传素材。`generation_tasks` 临时行验证 `locked_by_tasks` 对连接字段、删除与同账号密钥轮换的约束；`1280x860` 与 `860x560` 视口使用长模型名和服务商名验证底栏稳定基准宽度、单行显示与完整可访问名称，切换模型和输入模式时模型胶囊与生成按钮左右锚点不漂移，并验证 `760px` 断点两侧的常规参数收纳、「更多参数」的 `Parameter.Group` 分组与暗房 Switch，以及 `780px` 以下服务商表单的单列切换与长名称媒体服务商底栏

`Nodes.UpdateTextNodeBody` 仅在验证来源节点变更通知（`resourceChanged`）与两阶段提交空白/上游变更基线时调用，其他节点与草稿操作全部通过真实界面完成

## Ticket 07 查看器、资源库与 Slice 1 集成验证

```sh
python3 scripts/e2e-ticket07.py --screenshot /tmp/kurobako-stage1c-07.png
```

在真实桌面应用中验证文本双击编辑器的居中尺寸与行内/段落分组格式栏、`Escape` 收起、三类媒体双击共用查看器、图片原比例、视频分辨率与已知 fps、播放态视频进度条、音频纯白动态指示器与唯一底部进度条、视频与音频查看器右侧竖向音量条同材质无投影与无裁切展开及顶栏/画布跨入口实时同步、节点移出视口时查看器保留流（`emptied` 计数为 `0`）并在关闭后释放、查看器无顶部栏的 `.viewer-footer` 标题与可复制规格及逐字节另存、三标签资源库及「全部 / 视频 / 图片 / 音频」过滤顺序、素材卡片预览按钮与键盘 Enter/Space 打开查看器、画布右键菜单键盘导航与焦点恢复、查看器与资源库的 `Escape` 分层、一级资源占用删除保护、二级历史参考断链确认、影响范围扩大重确认、无占用素材删除、半透明避让与拖拽预览、拖入空节点填充及拖入空白处创建节点。媒体节点右键「生成信息」与查看器 `Info` 切换验证单跳元数据、已移除输入占位和分层 `Escape`。混合媒体配额专项验证图片上限已满时视频仍可添加、参考窗口与本地选择在图片上传前拒绝、满额图片拖入和粘贴不归档也不改变画布、余量视频拖入和粘贴成功，以及普通文字粘贴进入提示词编辑器而不被媒体导入拦截。独立 `860x560` 短视口启动使用长播放器名称、长模型名与长服务商名验证查看器边界和配置底栏单行显示。随后串联 Ticket 02–06 回归。重启快照比较会剔除节点 `media_url` 与项目 `cover_media_url`，因为 `MediaServer` 端口和 token 会随进程重启变化

一级资源占用删除保护专项核对引用行展示实时节点名称、图片缩略图与「当前节点内容 · 图片节点」说明，且不出现画布坐标；整行按钮的 `title` 与 `aria-label` 指向画布节点。按 `Escape` 只关闭删除保护并保留资源库；再次打开确认框后点击整行按钮，删除保护与资源库同时关闭，画布居中选中目标节点，DOM 键盘焦点落到节点主卡

## Ticket 08 独立资源库与跨项目复用

```sh
python3 scripts/e2e-ticket08.py --screenshot /tmp/kurobako-stage2-08.png
```

在真实桌面应用中验证项目与全局资源库默认打开与切换范围定位到根目录并保留 `全部内容` 入口、目录创建保持当前目录、行内重命名 `Escape` 取消、`FolderMoveDialog` 移动、菜单两步确认删除与非空删除拒绝（「该文件夹不为空」），媒体与剧本文本通过 darkroom `Select` 与内联建目录保存到两个范围并验证切换范围重置为根目录；历史参考图片二级断链后「保存提示词」显示存活附件默认勾选与已移除附件禁用占位并保存到全局库。项目 B 中验证全局媒体双击预览不查询项目素材 metadata、逐字节另存、目录内整理拖拽与非目录静默取消、跨弹窗边界进入画布模式并释放节点高亮且拒绝覆盖非空节点而不新增物理 `Blob` 文件；参考窗口合并项目与全局媒体，按输入类型过滤选入草稿，配置浮舱 `Ctrl+Z` 保留现有 `node_reference` 连线。删除原服务商后验证未选中兼容节点时点击复用按钮自动新建节点，再选中兼容未锁定节点应用全局 `SavedPrompt`，核对提示词、参数与附件恢复及重新选型提示并切换到可用服务商；在非空目标草稿上验证共用覆盖预览，取消后资源库保持打开且草稿不变，确认后才写入。删除原画布节点、二级断链删除原 `ProjectAsset`、删除 Project A 并重启后，全局资源库、已保存提示词与 Project B 持续可用；在确认删除最后一个持有条目后核对受管媒体文件立即清理

## Ticket 09（Ticket 05）画布任务与退出恢复

```sh
python3 scripts/e2e-ticket09.py
```

脚本文件名沿既有 `e2e-ticket01.py` 到 `e2e-ticket08.py` 的下一序号，验证范围是 Ticket 05「画布任务交互、顶栏任务列表、退出二次确认与重启恢复」。流程在同一临时 `XDG_CONFIG_HOME`、`XDG_DATA_HOME` 与隔离 mutter 会话中启动两次真实桌面进程，并启动一个跨进程存活的本地 HTTP Fake Provider；测试子进程设置 `KUROBAKO_E2E_DRIVER=loopback` 与 `KUROBAKO_E2E_PROVIDER_URL`，该驱动只用于测试，不是正式服务商实现

首次进程验证配置浮舱提交前草稿落盘、任务非终态时节点 `data-task-locked`、224×126 节点几何与 Handle 零位移、2px 进度条与微胶囊角标、浮舱只读状态条、只读提示词文本可选中复制、锁定节点删除拒绝且平移缩放/拖动/其他节点操作/引用连线保持可用；顶栏摘要胶囊、置顶与最近完成分区、四种阶段动作、任务卡片定位和终态清除；三个放弃入口经共享确认框校验节点与模型摘要、远端计费提示、远端标识查询入口的条件显示、查询结果与返回后任务状态，并在确认后转为放弃；任务列表清除失败记录后节点失败角标与浮舱原因保留；只读浮舱拦截粘贴与拖放；单节点位置保存失败及拖动撤销写入失败后通过画布错误条就地重试；失败原因回显、草稿与参考保留及原地重试；取消退出不暂停调度；退出保存失败中止退出、恢复窗口与调度器。随后提交两个异步任务并在确认退出后由 Fake Provider 分别推进到完成与过期，第二次进程验证 `AC-13a` 复用原 `remote_task_id` 取回归档且不重复提交、`AC-13b` 过期任务转失败解锁并允许草稿重提，最后验证仅剩 `uncertain` 时退出不触发确认

任务列表专项核对每条任务展示节点缩略图、节点名称、模型与本地提交时间；运行中视频任务使用类型图标，已完成图片任务使用成果缩略图，节点名称与任务状态进入主定位按钮的无障碍名称。点击任务行关闭列表后，画布继续校验居中、选中与节点主卡 DOM 焦点

`scripts/e2e-ticket09.py` 接受可选二进制路径与 `--headed`。验收截图固定写入 `/tmp/kurobako-ticket05-e2e-screenshots/`，脚本结束打印全部绝对路径且不删除该目录：

| 文件 | 场景 |
| --- | --- |
| `01-node-locked-and-dock-readonly.png` | 节点锁定、进度覆盖层、浮舱状态条与只读表单 |
| `02-top-hud-task-list-popover.png` | 顶栏任务列表置顶区、最近完成、阶段动作与摘要胶囊 |
| `03-failure-feedback-and-retry.png` | 失败角标、原配置保留与浮舱错误原因 |
| `04-restart-recovery-completed.png` | 重启接回远端成果、过期任务解锁与草稿重提后的画布 |

## Ticket 10（Ticket 06）多版本选择器、元数据应用与分域撤销

```sh
python3 scripts/e2e-ticket10.py --screenshot /tmp/kurobako-ticket10-e2e.png
```

脚本在同一临时 `XDG_CONFIG_HOME`、`XDG_DATA_HOME` 与隔离 mutter 会话中启动两次真实桌面进程，并启动本地 HTTP Fake Provider；测试子进程设置 `KUROBAKO_E2E_DRIVER=loopback` 与 `KUROBAKO_E2E_PROVIDER_URL`。Fake Provider 通过 `sync_media` 按 `node_kind` 与 `prompt` 返回不同的 320×180 PNG 或可解码 WAV，使生成版本具有可区分的媒体字节

图片流程从带文本连线与独立参考图的 `image-01` 节点生成 V1，修改提示词与参数后生成 V2，验证版本计数、触发器显隐、浏览历史不改变当前内容、轻量锚定确认弹窗、默认不应用配置的版本切换、勾选应用配置后确认框内展开草稿差异摘要并保留当前画布连线、提示词编辑不进入配置撤销栈且浮舱焦点 `Ctrl+Z` 保留当前提示词、画布焦点 `Ctrl+Z` 连续撤销两次耦合切换、连线保留和独立素材去重、应用配置后的单次撤销、后续草稿编辑后的降级撤销与提示、经确认删除非当前版本后递增到 V3。随后生成到 V5，验证四个版本时横向滚动并自动定位到最右最新版本；经确认逐个删除到仅剩一个版本时版本条自动收起、触发器隐藏且配置浮舱保持打开

元数据与删除流程验证从版本条单独应用配置、在共用查看器的单跳 `Asset Metadata` 面板跳过已删除参考并应用剩余配置、查看器应用在取消覆盖确认后保持查看器与草稿不变、确认后在原位提供绑定本次应用的撤销图标，点击后只回退草稿并保留当前选用版本、二级断链删除、经确认删除历史版本后产出素材继续保留在本项目素材，以及批量节点删除与 `Ctrl+Z` 恢复节点、连线和草稿。删除节点后清除纯媒体素材再撤销时验证「素材已删除，无法撤销」；删除草稿独立参考素材后撤销时验证节点尽力恢复并展示跳过提示

音频流程生成两个可试听的 WAV 版本，验证折叠态两层叠片压在主卡下缘且层叠序低于主卡、展开态离散悬浮音轨卡片没有统一外框、独立试听按钮与波形轨道、试听轨与主卡及另一画布播放器双向播放抢占、主卡接管播放后收起抽屉卸载试听轨仍保持主卡播放、抽屉不改变主卡几何，以及抽屉展开时配置浮舱顶部位于抽屉底部以下。第二次进程重新打开项目，核对图片版本列表、选用版本、节点内容、两版本音频以及撤销恢复的节点与连线

关键截图固定写入 `/tmp/kurobako-ticket10-e2e-screenshots/`，`--screenshot` 指定重启后的最终验证总览图：

| 文件 | 场景 |
| --- | --- |
| `01-image-version-strip.png` | 图片版本条展开与版本缩略图 |
| `02-audio-version-drawer-and-dock.png` | 音频版本抽屉、独立试听/波形轨道与下移后的配置浮舱 |
| `03-viewer-metadata-apply.png` | 共用查看器的 `Asset Metadata` 面板、已移除输入与应用配置反馈 |
| `04-before-restart.png` | 重启前的多版本画布与撤销恢复结果 |

## Ticket 11 生产驱动全链路验收

```sh
python3 scripts/e2e-ticket11.py
```

脚本在同一临时 `XDG_CONFIG_HOME`、`XDG_DATA_HOME` 与隔离 mutter 会话中启动两次真实桌面进程，并启动跨进程存活的本地 HTTP Fake Provider。测试子进程只设置 `KUROBAKO_LOOPBACK_ONLY=1`，不设置 `KUROBAKO_E2E_DRIVER`，因此服务商请求走 `main.go` 的生产注册路径：`generation.RegisterTextDrivers` 与 `generation.RegisterMiniMaxMediaDrivers`

Fake Provider 实现 MiniMax V1/V2 媒体端点、文件上传与下载、音色列表、四类文本协议 SSE、模型发现、V2 查询与删除，并返回可解码的 PNG、MP4 与 WAV 字节。首轮进程通过真实界面验证 MiniMax CN、MiniMax Intl、四种文本协议的服务商保存与连通性反馈，以及图片 `V1`/`V2`/`V3`、TTS 音色刷新与缓存回退、音乐双版本与权限错误回退、视频 V1/V2 文生视频、首帧/首尾帧/全能参考、文本四协议流式改写、写时复制和中断回滚，随后提交远端排队取消与两条首帧图生视频待重启任务。第二次进程验证 `AC-13a` 取回归档及其首帧输入 metadata、`AC-13b` 过期失败解锁、原草稿提示词和文本正文持久化

脚本默认把验收截图写入 `/tmp/kurobako-ticket11-e2e-screenshots/`，`--screenshot-dir` 可替换目录，`--screenshot` 指定重启后的最终总览图

| 文件 | 场景 |
| --- | --- |
| `01-provider-configuration.png` | 双站点官方媒体预设、四种文本协议与连通性成功反馈 |
| `02-image-versions.png` | `image-01` 文生图/参考生图与 H3 图片的三版本胶片条 |
| `03-image-metadata-panel.png` | 图片成果的单跳 `Asset Metadata` 与配置应用入口 |
| `04-image-filmstrip.png` | 图片版本切换和导出后的画布 |
| `05-tts-viewer-waveform.png` | TTS 查看器波形与另存为入口 |
| `06-music-version-drawer.png` | 音乐生成版本抽屉、独立试听与波形 |
| `07-music-permission-feedback.png` | `status_code: 2013` 音乐权限错误反馈与草稿保留 |
| `08-video-version-strip.png` | V1/V2 文生视频版本条 |
| `09-video-omni-reference.png` | 首尾帧与全能参考连线、V3 成果和版本条 |
| `10-text-streaming-cow.png` | 文本流式改写、下游引用跟随与写时复制结果 |
| `11-text-failure-rollback.png` | SSE 中断后的原正文保留与失败反馈 |
| `12-remote-cancel.png` | V2 远端 `queued` 取消后的任务列表 |
| `13-restart-queued-tasks.png` | 退出前的两条 V2 排队任务 |
| `14-restart-recovery.png` | `AC-13a` 取回、`AC-13b` 过期解锁与文本正文恢复 |

## 验收截图回归

设置 `KUROBAKO_SCENE_DIR` 后，相关 Ticket 会在真实无头窗口完成对应操作时写出固定文件名截图；未设置时只保留各脚本默认的 `--screenshot` 输出：

```sh
KUROBAKO_SCENE_DIR=/tmp python3 scripts/e2e-ticket01.py
KUROBAKO_SCENE_DIR=/tmp python3 scripts/e2e-ticket07.py
KUROBAKO_SCENE_DIR=/tmp python3 scripts/e2e-ticket08.py
```

| 文件 | 场景 |
| --- | --- |
| `kurobako-scene-01-projects.png` | 含 16:9 媒体封面与 `节点 · 素材` 计数的项目卡片网格 |
| `kurobako-scene-02-canvas-nodes.png` | 空媒体节点、文本节点、图像节点、视频暂停态与静默态音频节点 |
| `kurobako-scene-03-audio-playing.png` | 音频播放态纯白动态竖条、唯一底部进度条与居中 Handle/连线 |
| `kurobako-scene-04-config-dock.png` | 已加载视频暂停态正下方的居中配置浮舱、参考缩略图与纯图标配额 |
| `kurobako-scene-05-text-editor.png` | 双击文本节点后的 Tiptap WYSIWYG 编辑器 |
| `kurobako-scene-06-media-viewer.png` | 音频共用大查看器、Wavesurfer 波形、底部标题规格与纯图标另存/关闭 |
| `kurobako-scene-07-library-modal.png` | 本项目素材视图与「全部 / 视频 / 图片 / 音频」过滤顺序 |
| `kurobako-scene-08-video-viewer.png` | 已加载视频的共用大查看器、分辨率与 fps 规格、底部纯图标另存/关闭 |
| `kurobako-ticket08-library.png` | 全局资源库目录树、媒体条目、剧本文本与已保存提示词 |
| `kurobako-ticket08-save-prompt.png` | 保存提示词弹窗、存活参考图勾选与已移除历史参考占位 |

## 界面操作与只读断言

Ticket 02–11 的用户状态变更通过工具栏、右键菜单、Tiptap 编辑器、Handle、播放控件、配置浮舱、版本选择器、服务商管理、任务列表、资源库与键盘快捷键完成。Ticket 06、Ticket 07、Ticket 10 与 Ticket 11 不通过 `window.mygo.call` 模拟创建、导入、引用增删、提交或删除；`window.mygo.call` 用于 `Projects.GetCanvas`、`Projects.GetProject`、`Nodes.GetNode`、`Nodes.GetNodeDraft`、`Nodes.ListNodeVersions`、`Assets.GetAsset`、`Assets.GetAssetMetadata`、`Assets.ListProjectAssets`、`Generation.GetTask`、`Generation.ListProjectTasks` 与 `Library.ListLibrary` 等只读断言。`e2e-generation-version-menu.py` 的视频快速预览使用真实界面导入的两个视频素材作为成果文件，隔离 SQLite 只用于写入对应的 `generation_versions` 夹具，并通过 `Nodes.SelectNodeVersion` 发布刷新；视频条目的单击、双击、查看器导航、选用确认与焦点返回仍通过真实指针和键盘序列完成。Ticket 06 的冲突专项通过原始 `Nodes.SaveNodeDraft` 推进一次外部修订，隔离 SQLite 只用于制造保存失败和临时任务锁定；Ticket 07 额外调用 `Assets.RecordAssetMetadata` 写入测试用单跳元数据，因为生成任务界面属于后续 Ticket。Ticket 08 通过真实界面完成目录树、条目保存、预览与另存、拖放、参考选入、提示词应用和删除，并通过 `window.mygo.call` 准备第二个服务商、测试元数据、项目 B 素材条目和删除生命周期前置状态。Ticket 11 的全部生成、版本切换、配置应用和导出通过真实界面触发，Fake Provider 只记录请求并返回测试媒体。`Nodes.UpdateTextNodeBody` 仅在 Ticket 02 与 Ticket 06 的 `resourceChanged` 实时刷新专项及两阶段提交空白/上游变更基线中调用，用于构造来源节点正文资产或触发来源节点变更通知。`Projects.UpdateNodePositions` 在 Ticket 02 的外部布局专项中模拟资源库打开期间收到的外部位置更新及还原，用户拖动与撤销通过画布操作完成。类型锁定、多引用写时分离等服务契约由 `internal/node/service_test.go` 覆盖，Ticket 02 E2E 不直接调用节点写接口验证这些契约。原生文件选择与保存对话框通过页面运行时层返回预设路径，实际导入、归档与导出仍由应用后端执行
