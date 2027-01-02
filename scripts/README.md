# scripts

## 总览与统一入口

日常跨语言增量验证通过 [verify.py](verify.py) 调度（零第三方依赖 Python 标准库，跨平台支持 Linux / macOS / Windows）：根据当前分支相对 `main`（或显式 `--base`）的已提交与未提交变更裁剪静态检查，前端复用 `tsconfig` 增量 `.tsbuildinfo` 与 `bun test --changed` 并自动补齐 CSS/i18n/色板等非静态 `import` 门禁测试，Go 解析 `go list -json ./...` 反向依赖与 `go:embed` 闭包，并在核验用户缓存中 MyGo SQLite 原生库 SHA-256 后启用 `-trimpath` 跨 worktree 共享 `GOCACHE`；命中全局构建配置或无法解析删除包时自动升级为全量

```sh
bun run verify                                           # 按当前 Git 变更集执行增量检查与受影响测试
python3 scripts/verify.py --dry-run                      # 仅打印匹配变更、升级原因与计划执行命令
python3 scripts/verify.py --base HEAD~1                  # 指定对比基准修订
bun run check:reachability                               # 单独运行桌面 IPC 前端引用与 Go 生产可达性门禁（零白名单）
bun run verify:full                                      # 串行执行全量 check、check:reachability、前端并行测试与 Go -short 测试
```

桌面端端到端验收统一通过 [run_e2e.py](run_e2e.py) 调度，采用零第三方依赖的 Python 标准库实现：未传 `--app` 时按源码、`resources/`、`cmd/`、平台/架构、构建配置及 `GOFLAGS`/`MYGO_LDFLAGS`/`MYGO_INSPECTOR` 计算内容指纹，在临时缓存目录按 `cache-meta.json` 复用经 [build.mjs](build.mjs) 触发的单次 `CGO_ENABLED=0 mygo build -debug -skip-installer -skip-dmg` 产物（Windows 额外前置编出伴生控制台 `bin/kurobako.exe`；开发态 CLI 直连 `Kurobako Dev` 可用 [dev-cli.mjs](dev-cli.mjs) 即 `bun run cli`），随后调度 [scripts/e2e/suites/](e2e/suites/) 下的 12 个业务能力域套件（其中 `app_lifecycle`、`media_playback`、`config_and_providers`、`resource_library`、`generation_tasks`、`agent_cli` 共 6 个为跨平台套件）；运行器基于套件显式声明的 `REQUIRED_CAPABILITIES` 与 `SuiteContext.record_skip` 固定汇报 `PASS / FAIL / SKIPPED` 清单，Linux 默认启用 `--strict-skips`（任何非预期跳过直接判失败），macOS / Windows 默认启用 `--allow-skips`（运行全部跨平台套件并打印完整跳过项与缺失能力）

```sh
python3 scripts/run_e2e.py                               # 全量并行运行 12 个领域套件
python3 scripts/run_e2e.py --list                        # 列出全部领域套件与独立子入口
python3 scripts/run_e2e.py generation media              # 按套件名或子串过滤运行
python3 scripts/run_e2e.py agent_cli                     # 仅运行桌面与 CLI 跨进程闭环套件
python3 scripts/run_e2e.py --no-cache image_editing      # 忽略本地指纹缓存强制重新构建
python3 scripts/run_e2e.py --app /path/to/kurobako       # 复用已构建的调试二进制
python3 scripts/run_e2e.py single-instance --app /path/to/kurobako --temp-root /tmp/kb-si
```

运行器常用选项包括 `--jobs N`（并发进程数，Linux 默认 `min(3, cpu_count)`，macOS / Windows 默认 `1`）、`--no-cache`（跳过指纹构建缓存）、`--strict-skips` / `--allow-skips`（跳过防漏门禁开关）、`--artifacts-dir DIR`（统一产物与场景截图输出目录）、`--screenshot PATH`（最终验收截图路径）与 `--temp-root DIR`（隔离临时目录根路径）

## 业务能力域套件

| 套件 | 入口模块 | `REQUIRED_CAPABILITIES` | 核心验证职责 |
| --- | --- | --- | --- |
| `app_lifecycle` | [app_lifecycle.py](e2e/suites/app_lifecycle.py) | `()`（跨平台；非 Linux 跳过 `tray_menu_restore`） | 单实例锁、退出落盘屏障、托盘隐藏恢复、视口跨重启平移/缩放持久化，以及跨项目数据隔离闭环（复制项目 → 打开副本编辑正文 → 原项目不受影响 → 删除副本 → 原项目完好且重启后仍存在）；另导出 `run_single_instance` 供 `single-instance` 子入口调用 |
| `canvas_authoring` | [canvas_authoring.py](e2e/suites/canvas_authoring.py) | `(CAP_TRUSTED_INPUT, CAP_WAYLAND_CLIPBOARD)` | 双进程共享画布闭环：空画布引导、节点创建/拖拽置顶/命名/IME、Tiptap 编辑与 Markdown、真实端口拖拽与业务右键菜单及 WebKitGTK 原生菜单放行与抑制、工具模式与 `Space` 平移、框选删除与单步撤销、节点搜索、单节点等比缩放与持久化、多节点带连线复制粘贴与 `wl-copy` 外部图片覆盖、隐藏态聚合磁吸连接、聚合输出口拖空白创建并按空间顺序连接、提示词 `@` 建连与局部/项目双层撤重、设定卡 `@` 挂载聚合槽位卡、编组与重启持久化 |
| `media_playback` | [media_playback.py](e2e/suites/media_playback.py) | `()`（跨平台；非 Linux 跳过 `viewer_specs_native_menu`） | 图/视/音本地导入与单文件导出逐字节校验、PipeWire 真实播放/跳转与 Wavesurfer、单活跃互斥、离屏流释放与查看器活跃流保持、全局音量同步真实 `<audio>/<video>.volume` 与 `70%` 跨重启持久化、查看器只读规格文本原生右键菜单放行/未命中拦截与选区保持，以及经 [batch_export_flow.py](e2e/batch_export_flow.py) 执行的多选右键批量导出闭环（同 `Blob` 去重、同名 ` (2)` 防覆盖与单文件导出不受影响） |
| `config_and_providers` | [config_and_providers.py](e2e/suites/config_and_providers.py) | `()`（跨平台；非 POSIX 跳过 `providers_file_mode_0600`） | UI 创建保存供应商校验落盘与 API Key 脱敏，以及同进程运行时 `providers.json` 双损坏只读保护态经 UI 重载恢复与「重置配置」生成 `.corrupt.<timestamp>` 备份和 `0600` 权限校验 |
| `resource_library` | [resource_library.py](e2e/suites/resource_library.py) | `()`（跨平台） | 全局资源库 1 项媒体与 1 项 `SavedPrompt` 跨项目复用（共享物理 `Blob` 不增文件）、原生导出逐字节校验、删除项目 A 后全局库存活，以及重启后删除末持有者回收物理 `Blob` |
| `generation_tasks` | [generation_tasks.py](e2e/suites/generation_tasks.py) | `()`（跨平台） | `cmd/kurobako/main.go` 生产装配（先注册后加载 `providers.json`）最小冒烟：图/视/音（动态音色 `e2e-voice-1` 请求校验与可播放）与 `openai_chat` 文本流、1 轮流式主动停止取消并保留原正文、强杀双进程重启恢复（续查归档不重提、过期 `404` 反馈并重提、同步直出中断续下归档）与损坏冷启只读保护态挂起（经设置页保护提示校验未发新请求并在 `ReloadProviders` 后接续归档） |
| `versions_and_viewer` | [versions_and_viewer.py](e2e/suites/versions_and_viewer.py) | `(CAP_TRUSTED_INPUT,)` | 多版本音频抽屉试听与主卡抢占、版本切换应用配置与面板/回执撤销重做、经 [version_branch_flow.py](e2e/version_branch_flow.py) 执行的图片版本条真实指针拖出独立节点、查看器元数据跳过已删参考应用、定点 `elementFromPoint` 检查与双进程重启持久化 |
| `image_editing` | [image_editing.py](e2e/suites/image_editing.py) | `(CAP_TRUSTED_INPUT,)` | 单进程 `1280×860` 共享画布闭环，经 [image_editor_helpers.py](e2e/image_editor_helpers.py) 覆盖共用图片编辑视口 CORS 缓存重加载（`Vary: Origin`）、裁剪（唯一 `1200ms + 150ms` 隐藏回显探针、唯一舞台右键顺序/`Escape` 与第 1 张裁剪撤重、衍生来源抽屉）、经 [image_annotate_flow.py](e2e/image_annotate_flow.py) 执行的 1 笔涂鸦与中文多行文字烧录/Alpha 保留、经 [image_angle_flow.py](e2e/image_angle_flow.py) 执行的 3D 视角工作台拖拽球台与结构化提示词请求，以及假 MiniMax `MiniMax-H3-Image` 局部重绘主干与「生成信息」抽屉 |
| `video_editing` | [video_editing.py](e2e/suites/video_editing.py) | `(CAP_TRUSTED_INPUT, CAP_FONTCONFIG)` | 经 [media_editor_helpers.py](e2e/media_editor_helpers.py) 覆盖视频抽帧、统一视频工作台 `VideoEditorModal` 5 项工具、独立 `AudioFadeModal` 与单一 `en 860×560` 窄视口烟测（顺序切换 5 个工具 tab 与 `AudioFadeModal`，均跑 `assert_no_cjk`、`assert_layout_clean` 与 `elementFromPoint` 命中检查）：（1）视频抽帧（`Node Action Bar` 与历史 V1 大查看器双入口、受管磁盘 PNG 与 `Ctrl+Z`/`Ctrl+Shift+Z` 撤重）；（2）经 [video_trim_flow.py](e2e/video_trim_flow.py) 执行截取视频片段（历史 V1 查看器双入口、45s 压力样本实时进度/源节点不锁/退出确认拦截/取消零残留、25s 720p 异步转码期间撤销+落盘后重做栈完好与精简来源抽屉）；（3）经 [audio_fade_flow.py](e2e/audio_fade_flow.py) 执行音频淡入淡出（大查看器双入口、起播与中段 `audio.volume` 增益上升、1 次 WAV 导出落盘与开头/中段/结尾 3 段 RMS 校验）；（4）经 [video_speed_flow.py](e2e/video_speed_flow.py) 执行视频变速倒放（空视频隐藏入口与 1 次 `reverse 1×` 同步提交落盘、DB 衍生/时长/音轨、`canvas-notice` 聚焦与 `<video>` 可播放）；（5）经 [video_mux_flow.py](e2e/video_mux_flow.py) 执行合入新音轨（混音提交、双来源「来源信息」抽屉与 `SourcePreviewDialog` 真实音视频播放/拖动预览）；（6）经 [video_overlay_text_flow.py](e2e/video_overlay_text_flow.py) 执行叠加标题与字幕（`fontconfig` 默认中文字体核验、1 条 28 字无空格中文长句 2 行均衡折行预览 vs 烧录 MP4 `t=1.5s` 解码帧坐标与行数对照）；（7）经 [video_watermark_flow.py](e2e/video_watermark_flow.py) 执行图片水印（非方形像素 `SAR 64:45` `360×288 → 512×288` + 非居中 `top_left` 预览 DOM vs 烧录包围盒对照与全局库原子复用 1 条 `project_assets` SQL 断言）；（8）工作台内跨工具切换与未保存切换/退出拦截 |
| `a11y_and_motion` | [a11y_and_motion.py](e2e/suites/a11y_and_motion.py) | `(CAP_TRUSTED_INPUT,)` | 单进程 `run_in_desktop` 闭环：首页 `RemoteDesktop` 可信 Tab 与 `Shift+F10` 焦点归还、未保存弹窗模态切换、`zoom-fit` 指针无环 vs Tab 显环，以及直接导入亮/暗 PNG 的查看器舞台 `sample_stage_edge` 原生蓝色焦点环防泄漏 |
| `i18n` | [i18n.py](e2e/suites/i18n.py) | `(CAP_TRUSTED_INPUT, CAP_LINUX_TRAY)` | 4 次冷启闭环：`en` 核心界面烟测、单复数退出载荷、活跃任务阻断删项目内联反馈与 1 次真实 `RemoteDesktopSession` 原生退出弹窗 Esc 取消；`en-XA` 核心界面烟测（均执行 `assert_no_cjk`、委托 [dom_physical_audit.py](e2e/dom_physical_audit.py) 的 3 条通用物理规则与 `assert_controls_clickable` 定点命中检查）；以及清除 `MYGO_LOCALE` 的 `zh-Hans`/系统语言双启动跨重启持久化与托盘热重建 |
| `agent_cli` | [agent_cli.py](e2e/suites/agent_cli.py) | `()`（跨平台；非 POSIX 跳过 `control_json_mode_0600`） | 单生命周期 5 步最小接线闭环（隔离 `KUROBAKO_DATA_DIR` 且 CLI 不继承 `MYGO_AUTOMATION`，Windows 使用伴生 `bin/kurobako.exe`）：离线 `status`/`skill`/`discover` 分流、真实 WebView `active_workspace` 活选区 Pull、`node create → node update → node ref add → node submit --wait` 无刷新零抢焦点协同与真实只读产物路径、关窗隐藏态在线不弹窗及远端媒体任务 `task wait` 退出唤醒返回 `desktop_shutting_down`（退出码 `3`） |

独立子入口 `single-instance` 由 Go 集成测试 `go test -run TestSingleInstanceDesktopProcesses -count=1 ./cmd/kurobako`（见 [cmd/kurobako/main_linux_test.go](../cmd/kurobako/main_linux_test.go)）调用，传入构建二进制与短路径 `--temp-root`，验证同数据目录二次启动激活既有窗口、锁文件不可写启动失败、不同数据目录并发运行、退出保存失败恢复窗口与 IPC、退出落盘屏障 SQLite 一致性及同目录重启恢复

## 共享 E2E 基座

[scripts/e2e/](e2e/) 为全部领域套件与开发冒烟提供统一运行时与测试原语，各套件不再通过动态导入互相耦合

| 模块 | 核心职责 |
| --- | --- |
| [harness.py](e2e/harness.py) | 跨平台桌面会话管理（Linux 隔离 D-Bus / 监听 `NameOwnerChanged` 清理残留条目的 `StatusNotifierWatcher` / 无头 `mutter` / PipeWire 虚拟音频；macOS 与 Windows 直启隔离用户数据目录 `KUROBAKO_DATA_DIR`）、显式平台能力标签与防遗漏跳过记录、`MYGO_AUTOMATION` 客户端、`AppSession`、同桌面多场景隔离复用（`make_scenario_env`、`run_in_desktop`）、双进程编排 `run_two_phase_suite`、托盘菜单标签查询 `tray_menu_labels` 与重试等待 `wait_tray_menu_labels`、带重试的托盘恢复 `restore_from_tray(pid, ...)`、`short_temp_dir`（校验 `sockaddr_un` 108 字节上限）与 `capture_scene`/`capture_visual`；构建与启动打包应用时显式剥离测试侧 `MYGO_NATIVE_SQLITECORE`，`make_app_env` 默认注入 `MYGO_LOCALE=zh-Hans` 并允许通过 `extra` 或 `env_overrides` 单用例覆盖 |
| [dom.py](e2e/dom.py) | 统一 DOM 查询、表单输入、ReactFlow 与 Tiptap 交互、右键菜单、文件拖放、跨 WebKit/WebView2 原生文件对话框页面层桩（`MYGO_BRIDGE_JS`）、动画收敛等待 `wait_settled`（含 `wait_dialog_settled` 兼容别名，供 `drag_slider` 与 `open_config` 消除固定延时）、节点变换坐标收敛等待 `wait_node_positions` 与 `window.mygo.call` 只读断言原语 |
| [dom_physical_audit.py](e2e/dom_physical_audit.py) | 纯物理 DOM 损坏审计探针与定点可点击命中测试：`PHYSICAL_DOM_AUDIT_JS` 与 `assert_physical_dom_health` 仅检查 3 条通用物理规则（`viewport-overflow`、`accessible-name`、`hard-clipped-control` 排除 ellipsis 与 `-webkit-line-clamp`）；另提供基于 `elementFromPoint` 的 `assert_controls_clickable` 检查关键控件可见、在视口内且中心点未被遮挡 |
| [fake_provider.py](e2e/fake_provider.py) | 并发安全的本地回环 `FakeProviderServer`，统一提供 MiniMax V1/V2 全媒体与 `/v1/files/upload` 预上传/下载路由、`H3-Image` 图像及 `/v1/images/edits` 局部重绘双图红罩校验与特征色输出覆写、音频动态音色、模型与音色发现及断网/刷新故障、OpenAI Chat / OpenAI Responses / Anthropic Messages / Google Gemini 4 套可控慢速 SSE 流式（含思考增量）与 HTTP 中断注入 |
| [providers.py](e2e/providers.py) | 共享供应商注册表、IPC 测试夹具与真实磁盘 `providers.json` 保护态辅助：读取 `GetRegistryCatalog` / `GetProvidersState`、构造 `CreateProvider` 预设与自定义输入、模拟双损坏与写配置、等待 `PingProvider` 状态 |
| [media_fixtures.py](e2e/media_fixtures.py) | 最小合法 PNG/WAV 与 `ffmpeg` MP4 样本生成、纯标准库 8-bit RGB/RGBA PNG 解码（`decode_png_rgba`）及逐字节导出校验 |
| [remote_desktop.py](e2e/remote_desktop.py) | `org.gnome.Mutter.RemoteDesktop` 可信键盘与虚拟指针注入、`ensure_focus` 窗口获焦收敛、指针视口校准与事件探针及边缘像素亮度对比（`sample_stage_edge`） |
| [canvas_pointer.py](e2e/canvas_pointer.py) | 画布可信指针交互验收：真实 evdev 框选与单次 `Space` 准模式平移 |
| [undo_flow.py](e2e/undo_flow.py) | 统一项目撤销时间线跨功能共享流程与断言原语（版本切换与回执图标、布局事件断言、可点击撤销/重做轻提示定位与 `verify_canvas_redo_shortcuts` 单次 `Ctrl+Shift+Z` 烟测） |
| [version_branch_flow.py](e2e/version_branch_flow.py) | 多版本选择/右键菜单/查看器公共 helper（`node_versions`、`open_config`、`generate_version`、`ensure_strip`）与 1 次图片版本条真实指针拖出独立节点并核验资产/配方/存活引用落盘闭环 |
| [batch_export_flow.py](e2e/batch_export_flow.py) | 批量导出真实桌面 E2E 闭环（多选右键真实磁盘导出、同 `Blob` 去重、同名 ` (2)` 防覆盖与单文件导出不受影响） |
| [canvas_search.py](e2e/canvas_search.py) | 真实桌面可信键盘验证画布节点搜索（`Ctrl+F` 不被拦截、定位节点、命中校验与 `Esc` 焦点归还） |
| [canvas_resize_flow.py](e2e/canvas_resize_flow.py) | 单节点视觉缩放核心桌面 E2E 闭环（真实指针角点放大、重启持久化与原分辨率导出不变） |
| [canvas_copy_paste.py](e2e/canvas_copy_paste.py) | 画布多节点带连线复制粘贴桌面 E2E 闭环（真实 `Ctrl+C`/`Ctrl+V` 跨 Go token 粘贴与 `wl-copy` 外部图片覆盖粘贴） |
| [canvas_groups.py](e2e/canvas_groups.py) | 画布编组核心桌面 E2E 闭环（`Ctrl+G` 建组、改名变色、整组移动、重启持久化与 `Ctrl+Shift+G` 解组） |
| [canvas_connection_feedback.py](e2e/canvas_connection_feedback.py) | 共享画布真实指针验证聚合输出口隐藏态磁吸连接（覆盖 `CanvasConnection.tsx` `elementsFromPoint` 命中栈） |
| [canvas_wire_create.py](e2e/canvas_wire_create.py) | 共享画布真实指针验证多选聚合输出口拖线至空白创建并按空间顺序连接新节点（槽位序与左端口对齐） |
| [prompt_mention_link.py](e2e/prompt_mention_link.py) | 共享画布真实桌面验证 `@` 提示词建连、编辑器局部 `Ctrl+Z` 保边、失焦查 `Undo.State` 与项目级两步撤销/重做闭环 |
| [design_sheet_mention.py](e2e/design_sheet_mention.py) | 共享画布最小设定卡验收：资源库创建设定卡并在提示词 `@` 一步挂载为聚合槽位卡 |
| [image_editor_helpers.py](e2e/image_editor_helpers.py) | 供 `image_annotate_flow.py`、`image_angle_flow.py` 与 `suites/image_editing.py` 共享的图片编辑 E2E 无下划线辅助函数（连线可见性切换、编辑器就绪与底栏按钮点击、查看器打开、新边回显探针，以及转调 `media_editor_helpers.py` 的重叠与焦点原语） |
| [image_annotate_flow.py](e2e/image_annotate_flow.py) | 图片涂鸦批注核心桌面 E2E 流程（1 笔涂鸦与 1 段中文多行文字经 WebKitGTK SVG→Canvas 烧录、Alpha 保留校验，布局检查委托 `assert_layout_clean`） |
| [image_angle_flow.py](e2e/image_angle_flow.py) | 同步视角编辑工作台核心桌面 E2E 流程（3D 球台拖拽、结构化提示词请求与落盘元数据） |
| [media_editor_helpers.py](e2e/media_editor_helpers.py) | 供 `video_*_flow.py`、`audio_fade_flow.py` 与 `suites/video_editing.py` 共享的音视频 E2E 无下划线辅助函数（任务快照与本地作业轮询、画布几何与重叠断言、焦点确保、资产磁盘路径查询、`ffmpeg` 测试媒体合成与 `/tmp/kb-e2e-media-cache` 确定性压力样本缓存 `make_transcode_stress_mp4`、`decode_audio_to_pcm` 及 `TaskListPopover` 布局校验） |
| [video_trim_flow.py](e2e/video_trim_flow.py) | 截取视频片段与本地 FFmpeg 后台转码队列闭环（历史 V1 查看器双入口含 `Escape` 还原、45s 压力样本实时进度/源节点不锁/退出确认拦截/取消零残留、25s 720p 异步转码期间撤销+落盘后重做栈完好闭环与精简单来源 `MetadataPanel` 断言） |
| [audio_fade_flow.py](e2e/audio_fade_flow.py) | 音频淡入淡出代表性闭环（音频大查看器双入口含 `Escape` 还原、起播与中段 `audio.volume` 增益上升校验、1 次 WAV 导出落盘与开头/中段/结尾 3 段 RMS 校验） |
| [video_speed_flow.py](e2e/video_speed_flow.py) | 视频变速、倒放与往返循环代表性闭环（空视频隐藏入口 + 1 次 `reverse 1×` 同步提交落盘，校验 DB 衍生、实际时长/音轨、`canvas-notice` 静态镜头聚焦与 `<video>` 可播放） |
| [video_mux_flow.py](e2e/video_mux_flow.py) | 给视频合入新音轨与双输入衍生来源闭环（混音提交、双来源 `MetadataPanel` 抽屉、`SourcePreviewDialog` 真实音视频播放/拖动预览与完成任务聚焦） |
| [video_overlay_text_flow.py](e2e/video_overlay_text_flow.py) | 视频叠加标题与字幕代表性闭环（`fontconfig` 默认中文字体核验 + 1 条 28 字无空格中文长句 2 行均衡折行前端预览 vs 烧录 MP4 `t=1.5s` 解码帧坐标与换行行数对照） |
| [video_watermark_flow.py](e2e/video_watermark_flow.py) | 视频叠加图片水印代表性闭环（非方形像素 `SAR 64:45` `360×288 → 512×288` + 非居中 `top_left` 预览 DOM vs 烧录包围盒对照、偏差 `<= 0.02` 与全局库原子复用 1 条 `project_assets` SQL 断言） |
| [i18n_checks.py](e2e/i18n_checks.py) | 共享多语言扫描原语与项目卡片查询辅助：导出 `assert_no_cjk`、委托 `dom_physical_audit.assert_physical_dom_health` 的 `assert_layout_clean`，以及 `wait_card_id_by_title` / `wait_card_titles` |
| [db.py](e2e/db.py) | 只读 URI 模式 SQLite 断言（`connect_readonly`、`query_readonly`）与可控保存失败触发器/夹具注入 |

界面状态变更通过工具栏、右键菜单、Tiptap 编辑器、Handle、播放控件、生成面板、设置大模态与供应商页、任务列表、资源库与键盘快捷键驱动；`window.mygo.call` 与只读 SQLite 仅用于状态断言及少数前置条件准备。全部套件走 `cmd/kurobako/main.go` 生产启动装配（先注册后加载 `providers.json`），供应商、模型绑定与保护态通过 `Generation.CreateProvider` / `GetProvidersState` / `GetRegistryCatalog` 等公开操作配合回环 `FakeProviderServer` 构造，其中 `i18n` 以 `MYGO_LOCALE` 覆盖 `en` 与 `en-XA` 核心烟测，并清除 `MYGO_LOCALE` 验收 `zh-Hans`/系统语言跨重启持久化

## 桌面端到端验证

### Agent 桌面验收隔离规则

Agent 执行桌面自动验收时，只能使用 [run_e2e.py](run_e2e.py) 与 [harness.py](e2e/harness.py) 提供的隔离无头 `mutter` 会话。禁止在宿主 GNOME、Wayland 或 X11 桌面会话启动可见窗口，禁止向宿主桌面注入鼠标或键盘事件

无头会话通过独立 `mutter --wayland --headless --no-x11 --virtual-monitor 1440x1000` 运行，`isolated_display` 固定设置 `WEBKIT_DISABLE_DMABUF_RENDERER=1`（软件光栅化单进程默认设 `LP_NUM_THREADS=2`，[run_e2e.py](run_e2e.py) 在并发 `workers >= 2` 且进程可用核数（Linux 优先 `os.sched_getaffinity(0)`，回退 `os.cpu_count()`）`<= workers * 2` 时默认降为 `LP_NUM_THREADS=1` 以避免低核过载，均保留外部显式设置；且跳过 CSS `backdrop-filter: blur()`，截图中半透明毛玻璃底板呈无模糊半透态属软件渲染特性），子进程默认设置 `KUROBAKO_E2E_CONTENT_SIZE=1280x860` 与 `KUROBAKO_LOOPBACK_ONLY=1`（拦截非回环外网请求），并将 `XDG_CONFIG_HOME`、`XDG_DATA_HOME`、`XDG_RUNTIME_DIR`、`PIPEWIRE_RUNTIME_DIR`、`PULSE_SERVER` 与 `DBUS_SESSION_BUS_ADDRESS` 全部指向当前测试的短临时根目录，支持安全并发并在退出后等待 `runtime/doc` 卸载再清理临时目录；同机同时运行 `i18n` 与 `canvas_authoring` 等密集 `RemoteDesktop` 套件时使用 `--jobs 1` 串行执行以保障输入时序稳定。`isolated_session_bus` 与 `isolated_desktop` 在启动 `dbus-daemon` 及前置钩子前即覆写 `XDG_RUNTIME_DIR` 并剥离宿主会话、显示与音频连接变量；Linux 上 `setpriv` 可用时为隔离后台子进程绑定父进程死亡 `SIGTERM`（缺失 `setpriv` 时退化为直接启动），多进程 worker 通过 `PR_SET_PDEATHSIG` 绑定父死 `SIGTERM`；`run_e2e.py` 在收到 `SIGTERM` 等可捕获终止信号时回收进程组、等待 `runtime/doc` 卸载并清理临时目录（直接 `SIGKILL` 场景无法执行 Python 临时目录删除，仅依赖父死信号触发后台进程退出与 FUSE 自动卸载）

Linux 完整运行依赖系统工具与库：`mutter`、`dbus-daemon`、`setpriv`（`util-linux`）、`python3-dbus`、PyGObject（`gi`）、`pipewire`、`pipewire-pulse`、`wireplumber`、`pw-dump`、`ffmpeg`/`ffprobe`、`gdbus` 与 `wl-copy`（`wl-clipboard`）；macOS / Windows 在 GitHub Actions（[.github/workflows/ci.yml](../.github/workflows/ci.yml)）中无需上述 Linux 桌面栈，直接运行跨平台套件并按 `--allow-skips` 显式汇报跳过的 Linux 专属能力项

### 真实虚拟指针与合成 DOM 事件的验证边界

桌面 E2E 同时使用两种输入方式，分别覆盖真实宿主输入链路和低开销业务交互

[remote_desktop.py](e2e/remote_desktop.py) 中的 `RemoteDesktopSession` 连接隔离无头 `mutter` 的 `org.gnome.Mutter.RemoteDesktop` D-Bus 会话，注入可信键盘按键与虚拟指针事件。输入依次经过 Mutter、Wayland、GTK 与 WebKitGTK，在页面中产生 `isTrusted: true` 事件；具体方法与探针签名见源码

以下行为必须使用 `RemoteDesktopSession` 验证：

- WebKitGTK 原生右键菜单的真实放行与收起，包括确认 Wayland popup grab 消费右键 `pointerup` 与首次外部左键点击，以及同点二次左键恢复送达页面
- 非文本壳体对原生右键菜单的真实抑制，确认 `preventDefault` 未建立原生 popup grab 且后续首次左键点击直接送达页面
- 真实指针命中测试与 `caretRangeFromPoint` 文本选区归属，确认选区内右键放行原生菜单并保留选区与偏移，选区外右键打开节点业务菜单
- CSS `:hover` 伪类以及 `data-focus-modality` 输入模态区分：指针点击与文本键入不显示焦点环，`Shift+F10`、`ContextMenu` 与可信 `Tab` 切换为键盘模态并显示焦点环，项目卡菜单、未保存确认框与版本缩略图的焦点归还不退化
- 依赖真实外部指针事件触发的 Base UI 菜单收起

平台原生菜单的具体条目与文案归平台 WebView 所有，不经 MyGo 过滤，也不作为自动断言，职责分工见 [ADR 0007](../docs/adr/0007-assign-desktop-context-menu-responsibilities.md)

[dom.py](e2e/dom.py) 中的 `click`、`real_click`、`double_click`、`context_menu` 与 `drag_slider` 均通过 `MYGO_AUTOMATION` 在渲染进程内派发 `isTrusted: false` 合成 DOM 事件。这类事件用于低开销覆盖业务菜单动作、菜单禁用条件组合、视口碰撞避让、焦点归属与 `Escape` 分层关闭顺序、拖拽连线与配置交互。合成事件不经过 Wayland 与 GTK 输入栈，不能证明 WebKitGTK 原生菜单是否实际弹出或被抑制，也不能验证依赖可信输入的 `:hover` 与焦点环输入模态行为

## 场景截图与产物目录

设置 `KUROBAKO_SCENE_DIR`（或在 `run_e2e.py` 中传入 `--artifacts-dir`）时，各套件通过 `SuiteContext.capture_scene` 写出关键状态截图，未设置时零开销跳过

```sh
KUROBAKO_SCENE_DIR=/tmp/kurobako-scenes python3 scripts/run_e2e.py
```

设置 `KUROBAKO_E2E_SCREENSHOT_DIR` 时，`i18n` 通过 `SuiteContext.capture_visual` 额外输出多语言核心界面（英文项目首页、英文画布工作区+生成面板、英文媒体查看器、`en-XA` 伪本地化画布+生成面板）视觉盲审截图到该目录，未设置时零开销跳过；该目录应位于仓库之外，不纳入版本控制

| 套件 | 输出文件 | 覆盖场景 |
| --- | --- | --- |
| `app_lifecycle` | `kurobako-scene-01-projects.png` | 含 16:9 媒体封面与 `节点 · 素材` 计数的项目卡片网格 |
| `canvas_authoring` | `kurobako-scene-02-canvas-nodes.png` | 空媒体节点、文本节点、图像节点、视频暂停态与静默态音频节点 |
| `canvas_authoring` | `kurobako-scene-05-text-editor.png` | 双击文本节点后的 Tiptap WYSIWYG 编辑器 |
| `media_playback` | `kurobako-scene-03-audio-playing.png` | 音频播放态纯白动态竖条、唯一底部进度条与居中 Handle/连线 |
| `media_playback` | `kurobako-scene-06-media-viewer.png` | 音频共用大查看器、Wavesurfer 波形与底部控制栏 |
| `media_playback` | `kurobako-scene-08-video-viewer.png` | 视频共用大查看器、分辨率与 fps 规格及叠层工具键 |
| `resource_library` | `kurobako-scene-07-library-modal.png` | 全局资源库（`global`）媒体导入后视图 |
| `resource_library` | `kurobako-scene-09-library.png` | 全局资源库已保存提示词过滤视图 |
| `versions_and_viewer` | `02-audio-version-drawer-and-dock.png` | 音频版本抽屉展开试听态（生成面板已关闭） |
| `versions_and_viewer` | `03-viewer-metadata-apply.png` | 共用查看器的 `Asset Metadata` 面板、已移除输入、应用配置结果与模态内撤销 |
| `versions_and_viewer` | `04-before-restart.png` | 重启前的多版本画布与撤销恢复结果 |
| `image_editing` | `image-editing-01-crop-editor.png` | 共用暗室图片编辑视口、透明棋盘底、`1:1` 预设手柄拖拽与底栏控件 |
| `image_editing` | `image-editing-02-source-info.png` | 大查看器「来源信息」抽屉（图片裁剪参数、来源素材缩略图与零 AI 控件） |
| `image_editing` | `image-editing-03-inpaint-editor.png` | 局部重绘编辑视口、透明棋盘底、红色涂抹选区、提示词输入与共享 `ModelPicker` 触发器 |
| `image_editing` | `image-editing-04-inpaint-source-info.png` | 大查看器「生成信息」抽屉（节点化局部重绘模型、供应商、提示词、应用配置与零衍生参数） |
| `image_editing` | `image-editing-03-annotate-editor.png` | 批注编辑器顶/底栏布局、透明棋盘底与 1 笔涂鸦及中文多行文字批注 |
| `image_editing` | `image-editing-05-angle-workbench.png` | 3D 视角工作台（真实指针拖拽后的背面朝向球台、视角参数、景别与补充说明） |
| `video_editing` | `video-editing-01-canvas-frames.png` | 视频节点与抽帧生成的独立图片节点、右侧无重叠排布及普通引用连线 |
| `video_editing` | `video-editing-03-trim-modal.png` | 统一 `VideoEditorModal` 修剪工具（`00:02.000`–`00:05.000` 选区、实时时长与手柄） |
| `video_editing` | `video-editing-04-trim-source-info.png` | 大查看器「来源信息」抽屉（`video_trim` 5 项参数、「原视频」来源与无 AI 控件） |
| `video_editing` | `video-editing-05-task-list-running.png` | 顶栏 `TaskListPopover` 实时展示本地转码百分比进度条与「取消」按钮 |
| `video_editing` | `video-editing-06-narrow-en-trim-modal.png` | `860×560` 英文窄视口 `VideoEditorModal` 修剪工具（无裁切无溢出） |
| `video_editing` | `video-editing-07-audio-fade-modal.png` | 暗室独立 `AudioFadeModal`（恒幅波形、2s 淡入/淡出斜坡包络遮罩与顶角手柄） |
| `video_editing` | `video-editing-10-narrow-en-audio-fade-modal.png` | `860×560` 英文窄视口 `AudioFadeModal`（无裁切无溢出） |
| `video_editing` | `video-editing-07-mux-modal.png` | 统一 `VideoEditorModal` 音频工具（混音模式、原声音量 `90%`、居中偏移 `00:01.000` 与预计输出 `00:04.000`） |
| `video_editing` | `video-editing-08-mux-source-info.png` | 大查看器「来源信息」抽屉（`video_mux_audio` 7 项参数、双来源「原视频 / 合入音轨」与无 AI 控件） |
| `video_editing` | `video-editing-11-speed-modal.png` | 统一 `VideoEditorModal` 变速工具（`reverse` `1×` 倒放模式） |
| `video_editing` | `video-editing-11-overlay-text-modal.png` | 统一 `VideoEditorModal` 字幕工具（`fontconfig` 默认中文字体、28 字无空格中文长句 2 行均衡折行与右侧检查器） |
| `video_editing` | `video-editing-watermark-modal.png` | 统一 `VideoEditorModal` 水印工具（非方形像素 `SAR 64:45` `512×288` 显示比例、`top_left` 预设、`25%` 大小） |
| `a11y_and_motion` | `a11y-focus-rings.png` | `RemoteDesktop` 可信 Tab 聚焦后的媒体双层焦点环 |
| `i18n` | `i18n-en-projects.png` | 英文项目首页与项目卡片元信息 |
| `i18n` | `i18n-en-workspace-panel.png` | 英文画布工作区、生成面板与底栏 |
| `i18n` | `i18n-en-viewer.png` | 英文媒体查看器与控制栏 |
| `i18n` | `i18n-en-XA-workspace-panel.png` | `en-XA` 伪本地化扩展文案下的画布与生成面板布局 |

## mygo dev 冷启动冒烟

```sh
python3 scripts/smoke-mygo-dev.py
```

脚本将项目复制到临时目录并复用已安装的 `node_modules`，在副本中移除生成绑定后使用 `CGO_ENABLED=0` 启动真实 `mygo dev`，临时配置使用可用回环端口并保留宿主 `5173`，同时复用 [harness.py](e2e/harness.py) 的隔离 D-Bus、托盘 Watcher 与无头 `mutter` 会话。检查先确认 `MYGO_GENERATE` 重新生成 [src/mygo.ts](../src/mygo.ts) 与 Vite 客户端页面，再确认桌面窗口渲染项目列表，最后通过应用菜单退出并验证会话子进程全部结束且端口释放

## 开发期数据目录清空（仅 Linux）

```sh
python3 scripts/reset-dev-data.py --dry-run   # 仅预览将清理的受管条目与保留项
python3 scripts/reset-dev-data.py             # 清空本机 Kurobako Dev 受管数据
```

[reset-dev-data.py](reset-dev-data.py) 仅支持 Linux，严格对齐 Go `os.UserConfigDir()` 与 `mygo dev` 开发态数据目录（`${XDG_CONFIG_HOME:-~/.config}/Kurobako Dev`），并拒绝相对或受保护配置根；全流程基于 `openat2(RESOLVE_NO_SYMLINKS | RESOLVE_NO_XDEV)` 固定目录句柄与白名单受管条目执行（仅删除数据库、受管 `media/` 与供应商配置/缓存，保留用户无关文件），清理前通过非阻塞排他 `flock` 锁定并永久保留 `kurobako.lock` 与数据根目录以维持 [single_instance.go](../internal/platform/single_instance.go) 的单实例不变量，避免在生产代码中编写旧版清扫分支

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
