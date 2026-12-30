# scripts

## 总览与统一入口

日常跨语言增量验证通过 [verify.py](verify.py) 调度（零第三方依赖 Python 标准库，跨平台支持 Linux / macOS / Windows）：根据当前分支相对 `main`（或显式 `--base`）的已提交与未提交变更裁剪静态检查，前端复用 `tsconfig` 增量 `.tsbuildinfo` 与 `bun test --changed` 并自动补齐 CSS/i18n/色板等非静态 `import` 门禁测试，Go 解析 `go list -json ./...` 反向依赖与 `go:embed` 闭包，并在核验用户缓存中 MyGo SQLite 原生库 SHA-256 后启用 `-trimpath` 跨 worktree 共享 `GOCACHE`；命中全局构建配置或无法解析删除包时自动升级为全量

```sh
bun run verify                                           # 按当前 Git 变更集执行增量检查与受影响测试
python3 scripts/verify.py --dry-run                      # 仅打印匹配变更、升级原因与计划执行命令
python3 scripts/verify.py --base HEAD~1                  # 指定对比基准修订
bun run verify:full                                      # 串行执行全量 check、前端并行测试与 Go -short 测试
```

桌面端端到端验收统一通过 [run_e2e.py](run_e2e.py) 调度，采用零第三方依赖的 Python 标准库实现：未传 `--app` 时按源码、`resources/`、平台/架构、构建配置及 `GOFLAGS`/`MYGO_LDFLAGS`/`MYGO_INSPECTOR` 计算内容指纹，在临时缓存目录按 `cache-meta.json` 复用单次 `CGO_ENABLED=0 mygo build -debug -skip-installer -skip-dmg` 产物，随后调度 [scripts/e2e/suites/](e2e/suites/) 下的 11 个业务能力域套件；运行器基于套件显式声明的 `REQUIRED_CAPABILITIES` 与 `SuiteContext.record_skip` 固定汇报 `PASS / FAIL / SKIPPED` 清单，Linux 默认启用 `--strict-skips`（任何非预期跳过直接判失败），macOS / Windows 默认启用 `--allow-skips`（运行全部跨平台套件并打印完整跳过项与缺失能力）

```sh
python3 scripts/run_e2e.py                               # 全量并行运行 11 个领域套件
python3 scripts/run_e2e.py --list                        # 列出全部领域套件与独立子入口
python3 scripts/run_e2e.py generation media              # 按套件名或子串过滤运行
python3 scripts/run_e2e.py --no-cache image_editing      # 忽略本地指纹缓存强制重新构建
python3 scripts/run_e2e.py --app /path/to/kurobako       # 复用已构建的调试二进制
python3 scripts/run_e2e.py single-instance --app /path/to/kurobako --temp-root /tmp/kb-si
```

运行器常用选项包括 `--jobs N`（并发进程数，Linux 默认 `min(3, cpu_count)`，macOS / Windows 默认 `1`）、`--no-cache`（跳过指纹构建缓存）、`--strict-skips` / `--allow-skips`（跳过防漏门禁开关）、`--artifacts-dir DIR`（统一产物与场景截图输出目录）、`--screenshot PATH`（最终验收截图路径）与 `--temp-root DIR`（隔离临时目录根路径）

## 业务能力域套件

| 套件 | 入口模块 | 核心验证职责 |
| --- | --- | --- |
| `app_lifecycle` | [app_lifecycle.py](e2e/suites/app_lifecycle.py) | 单实例锁、退出落盘屏障、托盘隐藏恢复、项目首页搜索/重命名与视口持久化，以及项目管理跨功能闭环（编辑刷新最近编辑排序、置顶、跨置顶副本名去重与不继承置顶、新卡聚焦与底部轻提示打开副本、副本独立编辑与删除、源项目可打开、取消置顶及重启后名称自然排序持久化而搜索词清除）（并导出 `run_single_instance` 供 `single-instance` 子入口调用） |
| `canvas_authoring` | [canvas_authoring.py](e2e/suites/canvas_authoring.py) | 空画布引导、节点创建/拖拽置顶/命名/IME、Tiptap 编辑与本地撤销隔离、提示词编辑器本地撤销/重做隔离、Handle 磁吸连线、空媒体首填两步撤销、框选批量删除撤销与画布撤销轻提示定位、画布移动撤销与真实 `Ctrl+Shift+Z` / `Ctrl+Y` 重做及可点击重做轻提示定位、Select/Hand 工具模式与底部 HUD 布局、聚合输出口批量连线与单步撤销、业务右键菜单及 `RemoteDesktop` 虚拟指针原生菜单放行与抑制、画布节点搜索可信键盘多结果循环与窄/短视口布局、单节点角点拖拽等比缩放与外置名称/连线端点/搜索居中跟随、`resize_node` 同进程 `Ctrl+Z`/`Ctrl+Shift+Z` 双向撤销重做可点击轻提示与重启持久化及原始像素导出不变、多节点带连线复制粘贴（真实 `Ctrl+C`/`Ctrl+V` 自定义 MIME 令牌与媒体共享/文本独立）、小地图/节点搜索/「仅当前节点」连线显示同步、`paste_nodes` 整批原子撤销与按原标识重做及外部 PNG（`wl-copy`）覆盖剪贴板后再次 `Ctrl+V` 粘贴新图片且不误贴旧副本、底部连线显示三态单选菜单与隐藏边真实点击/右键穿透、框选与 Tab 隔离、切回全部显示引用完好及 `860×560` 窄视口底栏/菜单非交叠验收、隐藏模式单节点正反拖线与聚合批量拖线的既有连线只读显露、预览磁吸、目标描边、`+N` 净增胶囊、成线短暂回显收回与切回全部显示引用完好验收，单节点与多选聚合输出口拖线至空白弹出「创建并连接」菜单、左端口对齐、空间行聚类排序、隐藏态多边回显与一步撤销/重做闭环，按住 `Shift` 批量改接整束输出连线（隐藏态起拖原边降暗显露、多目标 `1200ms + 150ms` 成线回显、下游提示词 `@` 引用名称同步与一步双向撤销/重做闭环），生成面板提示词 `@` 搜索并选择未连线画布节点触发隐藏态成线回显与有效行内胶囊、全部显示真实边核验、局部 `Ctrl+Z`/`Ctrl+Shift+Z` 保留连线与项目级两步双向撤销/重做闭环，资源库新建设定卡、提示词 `@` 三分组一步挂载、聚合槽位卡与胶囊双层对称撤销/重做及编辑实时同步闭环，以及画布小地图真实比例同步、框外点击直线居中缩放恒定、框内拖拽连续平移落盘、底栏开关与右上角无框 `−` 收起按钮切换及 `860×560` 窄视口防交叠验收 |
| `media_playback` | [media_playback.py](e2e/suites/media_playback.py) | 图/视/音本地导入/拖放/粘贴、PipeWire 真实播放与 Wavesurfer、单活跃仲裁、全局音量同步、大查看器双容器工具区右键拦截与舞台菜单导出、`RemoteDesktop` 虚拟指针在只读规格文本上的原生菜单放行与拦截，以及批量导出双入口闭环（多选右键与工具栏、双来源视图与历史 V1 归档文件名、媒体与 `.md` 逐字节核对、同 `Blob` 去重、预置同名文件 ` (2)` 防覆盖、真实同批部分失败后一键补齐重试、受管目录错误换目录重试与单文件另存为/撤销栈零副作用） |
| `config_and_providers` | [config_and_providers.py](e2e/suites/config_and_providers.py) | 设置大模态开关不卸载画布与视口、预设与自定义供应商及模型 `binding`（媒体「等同于 / 按协议绑定」分组协议选择与文本 Scheme B 思考力度胶囊）、自定义别名文本模型经「等同于」检索关联标准模型（确定性 `models_dev_cache.json`）及生成面板 Thinking Effort 档位一致性、0 模型草稿 `Ping` 返回 `unsupported` 可保存、在途任务锁胶囊与禁用控件、生成面板汇总胶囊/音频独立音色胶囊（含手输自定义 ID）/文本合并模型与思考力度滑杆弹层/互斥自动吸附/`disabled` 模型原地一键启用/切模型换框重置与 `Ctrl+Z` 恢复、真实磁盘双损坏只读保护态经「重新加载」与「重置配置」退出 |
| `resource_library` | [resource_library.py](e2e/suites/resource_library.py) | 项目与全局资源库目录树、跨项目复用与 `SavedPrompt`、跨弹窗拖放、两级删除保护定位与物理 Blob 清理 |
| `generation_tasks` | [generation_tasks.py](e2e/suites/generation_tasks.py) | 真实生产启动装配（先注册后加载 `providers.json`）全链路：MiniMax 全模态媒体生成、4 协议 `textStream` 流式渲染与默认折叠思考终态丢弃、非空节点主动停止「保留并还原」二选一、任务锁定、顶栏列表、取消/放弃、退出二次确认，以及真实双进程强制终止重启恢复闭环（`RemoteHandle` 轻退避续查归档、同步直出有效 URL 跨重启续下归档、过期/失效 URL 反馈与双损坏保护态挂起在途远端任务不误杀） |
| `versions_and_viewer` | [versions_and_viewer.py](e2e/suites/versions_and_viewer.py) | 多版本胶片条与音频抽屉、快览与跨版导航、`Asset Metadata` 应用、统一项目撤销时间线与版本配置应用回执、生成信息结构化提示词、归档引用标签与历史正文及原图预览，以及经 [version_branch_flow.py](e2e/version_branch_flow.py) 执行的真实 `RemoteDesktop` 图片缩略图/音频抽屉行拖出（`>600ms` 无误弹与原选择器保持开启）、版本右键菜单连续拉出右侧无重叠排布、生成面板历史配方与独立参考恢复及独立接线、大查看器拉出反馈与关闭交接、真实 `Ctrl+Z` / `Ctrl+Shift+Z` / `Ctrl+Y` 撤销重做闭环 |
| `image_editing` | [image_editing.py](e2e/suites/image_editing.py) | 经统一共享辅助模块 [image_editor_helpers.py](e2e/image_editor_helpers.py) 覆盖画布 `Node Action Bar` 与大查看器双入口（含舞台菜单与右上圆钮不叠弹窗）打开共用图片编辑视口、多版本带生成信息图片节点单图模式 3+2 双区圆钮全部可见且展开信息抽屉后两区控制与标题零重叠/无截断、画布无 CORS `<img>` 缓存后的真实 CORS 安全加载（`Vary: Origin`）与透明棋盘底、`RemoteDesktop` 虚拟指针拖动裁剪框手柄与 `1:1`/`16:9` 预设与经 [image_annotate_flow.py](e2e/image_annotate_flow.py) 执行的画笔/箭头/矩形/椭圆/中文多行文字组合批注、局部 `Ctrl+Z`/`Ctrl+Shift+Z` 撤重、共享 3 键未保存退出确认保护、Canvas 即时成图同步落盘（不进任务列表、直接解码磁盘 PNG 核验烧录与 Alpha 保留、裁剪/批注源图 SHA-256 零变动）、假 MiniMax `MiniMax-H3-Image` 节点化画笔蒙版局部重绘全链路（双入口不叠弹窗、共享 `ModelPicker` 与底栏 `ImageZoomControls`、虚拟指针涂抹、`/upload/image-inpaint-task` 立即关模态入队标准后台任务且不推进撤销栈、`/v1/images/edits` 双图红罩校验、槽位 1 `visibility='internal'` 引导图排除在素材库外且删节点及产出素材后即时回收、直接使用供应商返回字节无像素锁死合成、自动引用连线与隐藏回显、可点击轻提示定位、`HasMetadata=true`/`HasDerivation=false`、右键含「保存提示词」与「生成信息」抽屉、多模型长名称选择器触发器在 `1280×860` 与 `860×560` 零溢出零重叠且弹出菜单条目完整可读）、右侧无重叠新建节点与自动连线、「全部隐藏」`1200ms + 150ms` 只读成线回显淡出与「仅当前节点」正常可见、裁剪/批注衍生图右键无「保存提示词」且查看器「来源信息」抽屉准确展示裁剪/批注参数及来源图、复用 `MediaEditorShell` + `MediaEditorInspector` 的节点化 3D 视角双入口与假 MiniMax 服务 `/v1/images/edits` 结构化角度提示词/共享 `ModelPicker`/真实指针拖拽球台/后台任务与 `Asset Metadata`（按 `provider_id` 实时解析供应商名）/隐藏成线回显及 `860×560` 英文窄视口全链路（经 [image_angle_flow.py](e2e/image_angle_flow.py) 执行）、裁剪/批注单步 `Ctrl+Z`/`Ctrl+Shift+Z` 双向撤销重做闭环 |
| `video_editing` | [video_editing.py](e2e/suites/video_editing.py) | 动态 `ffmpeg` 合成多时段色块 MP4、三频音调色块 MP4、62s 轻量守卫 MP4、高噪点 720p 带音轨 MP4、恒幅 WAV 与 360s 单声道粉红噪声 OGG Vorbis，经统一共享辅助模块 [media_editor_helpers.py](e2e/media_editor_helpers.py) 覆盖视频抽帧、统一视频工作台 `VideoEditorModal` 5 项工具闭环、独立 `AudioFadeModal` 与三语言 `860×560` 窄视口验收（预览舞台高度与检查器宽度均 `>= 240px`）：（1）视频抽帧（`Node Action Bar`「提取帧 ▾」与大查看器圆钮/舞台右键，含右键菜单已移除抽帧项断言）、真实受管磁盘 PNG 像素与逻辑命名校验、隐藏成线回显、可点击轻提示、5 项抽帧参数来源抽屉及 `Ctrl+Z`/`Ctrl+Shift+Z` 单步双向撤重；（2）经 [video_trim_flow.py](e2e/video_trim_flow.py) 执行截取视频片段（`Node Action Bar`「编辑 ▾」与大查看器圆钮/舞台右键，含历史 V1 预览先关查看器不叠弹窗）、`RemoteDesktop` 拖拽起止手柄与 `Shift+方向键` 1s 微调、`TaskListPopover` 实时进度与完成卡片聚焦、源节点不锁定、活跃本地转码期间退出确认保护、中途取消零临时文件与零 Blob 残留、撤销后待转码落地再重做不清空重做栈、`video_trim` 来源信息抽屉（无音轨与已保留音轨），以及 `en` 与 `zh-Hans` 在 `1280×860` 与 `860×560` 窄视口下 `VideoEditorModal`（`trim` 工具）、`TaskListPopover` 与来源抽屉无裁切布局检查；（3）经 [audio_fade_flow.py](e2e/audio_fade_flow.py) 执行独立音频淡入淡出（空音频隐藏、`Node Action Bar` 与大查看器圆钮/舞台右键先关查看器不叠弹窗）、波形与顶角拖拽手柄定位断言/键盘/高对比预设/输入框/未保存退出 3 键确认交互、播放期 `audio.volume` 线性淡入淡出包络曲线核验、360s OGG Vorbis 压力夹具观测进度并取消零残留、完成 WAV 输出校验 `224×64` 右置节点与引用连线/原音频不变/磁盘解码对称 RMS/无 AI 控件/`audio_fade` 来源信息抽屉与重做栈保护，以及 `zh-Hans`/`en` × `1280×860`/`860×560` 窄视口零裁切布局核验；（4）经 [video_speed_flow.py](e2e/video_speed_flow.py) 执行视频变速/倒放/往返循环（空视频隐藏、`Node Action Bar` 与大查看器历史 V1 圆钮/舞台右键先关查看器不叠弹窗）、暗室模式/倍速/滑块/音轨控件与实时预览、`62s` 倒放/往返内联警告恢复、长时任务进度与取消零残留、完成态磁盘 MP4 帧序/Goertzel 音调/静音与静态镜头完成轻提示、`video_speed` 6 行来源信息抽屉与重做栈保护，以及 `zh-Hans`/`en`/`en-XA` × `860×560` 窄视口零裁切零重叠核验；（5）经 [video_mux_flow.py](e2e/video_mux_flow.py) 执行给视频合入新音轨（历史 V1 查看器圆钮/舞台菜单先关查看器且静音锁定替换）、短样本 `Node Action Bar` 打开统一工作台并经原位媒体选择器挑选画布音频混音与居中偏移提交、右侧无重叠与单源引用连线、双输入 SQLite 衍生记录与「来源信息」抽屉中的源视频及音轨播放和定位（双来源零 AI 控件）、任务列表聚焦新节点、`shortest` 长耗时重编码样本实时进度与取消零残留，以及 `zh-Hans`/`en` × `860×560` 窄视口舞台高度与检查器宽度核验；（6）经 [video_overlay_text_flow.py](e2e/video_overlay_text_flow.py) 执行视频叠加标题与字幕（`Node Action Bar` 与历史 V1 大查看器圆钮/舞台菜单先关查看器不叠弹窗、自动选中系统发现的中文字体）、多条定时中文字幕（无空格中文长句均衡折行、自由中心坐标 `position_x_permille`/`position_y_permille` 精确落位与独立图层、时间窗外干净帧）预览叠层相对 `videoRect` 采样与落盘 MP4 解码帧直接一致性断言、右侧无重叠建独立视频节点与单源引用连线（原视频零变动、重做栈未清空且重做不损新节点）、时长与音轨校验、6 行 `video_overlay_text` 来源信息抽屉、长耗时样本实时进度与取消零临时目录/进程残留，以及 `zh-Hans`/`en` × `860×560` 窄视口零裁切零交叠核验；（7）经 [video_watermark_flow.py](e2e/video_watermark_flow.py) 执行图片水印（历史 V1 查看器圆钮/舞台菜单先关查看器不叠弹窗、并发本地任务不阻塞源节点）、全局资源库透明 PNG 试选取消零污染与提交原子复用、九宫格快捷停靠与真实指针拖拽/大小/透明度预览-烧录像素包围盒与透明混合一致对照（含 `360×288 SAR 64:45` 非方形像素源视频方形化对齐验证）、右侧无重叠单源引用连线与原视频/重做栈保护、6 行参数与双来源「来源信息」抽屉、长耗时样本 `TaskListPopover` 实时进度与取消零残留，以及 `zh-Hans`/`en` × `860×560` 窄视口工作台与统一原位媒体选择器零裁切零交叠核验；（8）工作台内跨工具切换与未保存 3 键确认闭环（无修改自由切换、变速脏态切换至音频触发 `keep`/`discard`、修剪脏态按 `Escape` 触发 `keep`/`discard`/`commit` 并核验 `commit` 入队且完成） |
| `a11y_and_motion` | [a11y_and_motion.py](e2e/suites/a11y_and_motion.py) | `Mutter RemoteDesktop` 虚拟指针 `:hover` 与 `data-focus-modality` 输入模态区分、`Shift+F10` 菜单焦点归还、未保存确认框与版本缩略图的指针/键盘焦点环对比、可信 Tab 媒体双层焦点环与亮暗帧边缘像素对比 |
| `i18n` | [i18n.py](e2e/suites/i18n.py) | 生产装配二进制在 `en`、`zh-Hans` 与 `en-XA` 下的 `<html lang>` 同步、原生应用菜单与托盘标签、退出确认钩子载荷与在途任务多语言复数弹窗及原生弹窗取消路径、核心界面与项目管理新文案（排序、置顶/取消置顶、卡片菜单、复制轻提示、删除确认/在途阻断/回收告警、相对时间）在双语下无硬编码漏翻与顶栏/卡片/弹层横向溢出、副本名称按创建瞬间语言冻结，画布节点搜索入口与悬浮搜索栏（含上下跳转按钮、计数与状态）、连线显示触发器与三选项单选菜单、画布小地图底栏开关、区域与角落收起按钮无障碍标签、画布撤销/重做轻提示、版本拉出入口（版本右键菜单、大查看器底栏、查看器内反馈与底部交接轻提示）、图片裁剪、图片涂鸦批注、节点化局部重绘与 3D 视角工作流（`Node Action Bar` 与大查看器「编辑 ▾」双入口、共用编辑视口、双容器查看器与信息抽屉标题零重叠无截断、裁剪/批注/重绘顶/底栏与动作区非重叠、创建轻提示、裁剪/批注查看器「来源信息」抽屉与局部重绘「生成信息」抽屉）、视频抽帧（`Node Action Bar` 与大查看器视频圆钮菜单及展开信息抽屉标题/圆钮零重叠无截断、抽帧图「来源信息」抽屉 5 项参数与「原视频」角色）、批量导出弹窗（选单态、双来源视图、筛选页签、重复标注、结果态与目录错误重试）及多选右键「导出选中成果…」在 `1280×860` 与 `860×560` 窄视口下的双语完整性与 [dom_physical_audit.py](e2e/dom_physical_audit.py) 五项物理 DOM 健康审计，以及清除 `MYGO_LOCALE` 的设置模态语言切换跨重启持久化闭环 |

独立子入口 `single-instance` 由根目录 Go 集成测试 `go test -run TestSingleInstanceDesktopProcesses -count=1 .`（见 [main_linux_test.go](../main_linux_test.go)）调用，传入构建二进制与短路径 `--temp-root`，验证同数据目录二次启动激活既有窗口、锁文件不可写启动失败、不同数据目录并发运行、退出保存失败恢复窗口与 IPC、退出落盘屏障 SQLite 一致性及同目录重启恢复

## 共享 E2E 基座

[scripts/e2e/](e2e/) 为全部领域套件与开发冒烟提供统一运行时与测试原语，各套件不再通过动态导入互相耦合

| 模块 | 核心职责 |
| --- | --- |
| [harness.py](e2e/harness.py) | 跨平台桌面会话管理（Linux 隔离 D-Bus / `StatusNotifierWatcher` / 无头 `mutter` / PipeWire 虚拟音频；macOS 与 Windows 直启隔离用户数据目录 `KUROBAKO_USER_DATA_DIR`）、显式平台能力标签与防遗漏跳过记录、`MYGO_AUTOMATION` 客户端、`AppSession`、同桌面多场景隔离复用（`make_scenario_env`、`run_in_desktop`）、双进程编排 `run_two_phase_suite`、托盘菜单标签查询 `tray_menu_labels`、`short_temp_dir`（校验 `sockaddr_un` 108 字节上限）与 `capture_scene`；构建与启动打包应用时显式剥离测试侧 `MYGO_NATIVE_SQLITECORE`，`make_app_env` 默认注入 `MYGO_LOCALE=zh-Hans` 并允许通过 `extra` 或 `env_overrides` 单用例覆盖 |
| [dom.py](e2e/dom.py) | 统一 DOM 查询、表单输入、ReactFlow 与 Tiptap 交互、右键菜单、文件拖放、跨 WebKit/WebView2 原生文件对话框页面层桩（`MYGO_BRIDGE_JS`）与 `window.mygo.call` 只读断言原语 |
| [dom_physical_audit.py](e2e/dom_physical_audit.py) | 通用双视口纯物理 DOM 健康审计原语（`PHYSICAL_DOM_AUDIT_JS` 与 `assert_physical_dom_health`）：强阻断视口溢出、缺可访问名、WCAG AA 对比度及无衬底渐变/媒体背景、内容溢出与非省略号硬截断、同层交互控件几何碰撞，并输出悬浮圆钮与一级菜单项诊断计数 |
| [fake_provider.py](e2e/fake_provider.py) | 并发安全的本地回环 `FakeProviderServer`，统一提供 MiniMax V1/V2 全媒体与 `/v1/files/upload` 预上传/下载路由、`H3-Image` 图像及 `/v1/images/edits` 局部重绘双图红罩校验与特征色输出覆写、音频动态音色、模型与音色发现及断网/刷新故障、OpenAI Chat / OpenAI Responses / Anthropic Messages / Google Gemini 4 套可控慢速 SSE 流式（含思考增量）与 HTTP 中断注入 |
| [providers.py](e2e/providers.py) | 共享供应商注册表、IPC 测试夹具与真实磁盘 `providers.json` 保护态辅助：读取 `GetRegistryCatalog` / `GetProvidersState`、构造 `CreateProvider` 预设与自定义输入、模拟双损坏与写配置、等待 `PingProvider` 状态 |
| [media_fixtures.py](e2e/media_fixtures.py) | 最小合法 PNG/WAV 与 `ffmpeg` MP4 样本生成、纯标准库 8-bit RGB/RGBA PNG 解码（`decode_png_rgba`）及逐字节导出校验 |
| [remote_desktop.py](e2e/remote_desktop.py) | `org.gnome.Mutter.RemoteDesktop` 可信键盘与虚拟指针注入、指针视口校准与事件探针及边缘像素亮度对比 |
| [canvas_pointer.py](e2e/canvas_pointer.py) | 画布可信指针框选（真实 evdev 左键拖拽）、Select/Hand 与 `Space` 准模式、抓手拖动来源、底部 HUD 与导出回执避让辅助、聚合输出口批量连线与净增过滤验收 |
| [undo_flow.py](e2e/undo_flow.py) | 统一项目撤销/重做时间线共享流程：版本切换对话框与合并回执校验、布局事件断言、可点击撤销/重做轻提示定位、画布移动重做快捷键与探针校验、提示词与文本编辑器本地撤销/重做隔离、空媒体节点首填两步撤销及提示词编辑会话提交验证 |
| [version_branch_flow.py](e2e/version_branch_flow.py) | 多版本选择/右键菜单/查看器交互原语与历史生成版本拉出独立节点桌面 E2E 闭环（图片版本条与音频抽屉真实 `RemoteDesktop` 拖出、右键菜单连续无重叠排布、生成面板配方与参考恢复及独立接线、大查看器拉出反馈与关闭交接、真实 `Ctrl+Z` / `Ctrl+Shift+Z` / `Ctrl+Y` 撤销重做） |
| [batch_export_flow.py](e2e/batch_export_flow.py) | 批量导出桌面 E2E 闭环（多选右键与工具栏双入口、媒体与 `.md` 逐字节核对、同 `Blob` 去重、预置同名文件 ` (2)` 防覆盖、历史 V1 导出、同批部分失败后一键补齐重试、受管目录级错误换目录重试与单文件另存为/撤销栈/`updated_at` 零副作用） |
| [canvas_resize_flow.py](e2e/canvas_resize_flow.py) | 单节点视觉缩放桌面 E2E 闭环（真实 `RemoteDesktop` 角点拖拽等比放大、外置名称与左右连线端点实时跟随、搜索居中定位对准放大中心、`Ctrl+Z` / `Ctrl+Shift+Z` 双向撤销重做与可点击轻提示、跨重启持久化还原与底层素材/导出原始像素不变） |
| [canvas_minimap.py](e2e/canvas_minimap.py) | 画布小地图桌面 E2E 闭环（真实 `RemoteDesktop` 验证单节点缩放比例同步、框外点击远端直线居中且全程缩放恒定、框内拖拽连续平移并落盘、底栏开关与右上角无框 `−` 收起按钮切换，以及 `860×560` 桌面最小窗口下与底栏、设置按钮及左侧工具栏非交叠可命中） |
| [canvas_copy_paste.py](e2e/canvas_copy_paste.py) | 画布多节点带连线复制粘贴桌面 E2E 闭环（真实 `RemoteDesktop` `Ctrl+C`/`Ctrl+V` 自定义 MIME 令牌读写、媒体共享与文本独立、小地图/搜索/「仅当前节点」连线显示同步、`paste_nodes` 整批原子撤销与按原标识重做，以及 `wl-copy` 外部 PNG 覆盖系统剪贴板后的仲裁与像素校验） |
| [canvas_groups.py](e2e/canvas_groups.py) | 画布编组全链路桌面 E2E 闭环（`Ctrl+G` 框选编组、双击标题重命名与莫兰迪色标切换、拖拽编组整体移动、拖入外部自由节点虚线吸纳与无重叠规整落位、`Ctrl+F` 搜索编组名称高亮居中与小地图绘制、选中编组 `Ctrl+C`/`Ctrl+V` 副本编组、`Ctrl+Z`/`Ctrl+Shift+Z` 双向撤销重做、重启持久化还原、`Delete` 删除编组与节点并恢复，以及 `Ctrl+Shift+G` 取消编组保留节点） |
| [canvas_wire_create.py](e2e/canvas_wire_create.py) | 单节点与多选聚合输出口拖线至空白创建并连接桌面 E2E 闭环（真实 `RemoteDesktop` 拖线弹出「创建并连接」菜单、冻结预览与聚合计数微胶囊、左端口对齐、空间行聚类排序、隐藏态成线回显与一步 `Ctrl+Z`/`Ctrl+Shift+Z` 撤销重做） |
| [canvas_rewire.py](e2e/canvas_rewire.py) | 画布按住 `Shift` 批量改接整束输出连线桌面 E2E 闭环（真实 `RemoteDesktop` 在「全部隐藏」模式起拖并中途松开 `Shift`、原出边只读降暗显露、磁吸计数微胶囊、多目标 `1200ms + 150ms` 成线回显、下游提示词 `@` 引用原槽位名称同步与一步 `Ctrl+Z`/`Ctrl+Shift+Z` 撤销重做） |
| [prompt_mention_link.py](e2e/prompt_mention_link.py) | 生成面板提示词 `@` 搜索并连线画布新节点桌面 E2E 闭环（隐藏态 `1200ms + 150ms` 成线回显与焦点/镜头静止核验、切回「全部显示」核验真实边、输入框局部 `Ctrl+Z`/`Ctrl+Shift+Z` 保留连线与失焦后项目级两步双向撤销/重做） |
| [design_sheet_mention.py](e2e/design_sheet_mention.py) | 资源库新建设定卡、画布图片节点提示词 `@` 一步挂载、聚合槽位卡与行内胶囊呈现、局部与项目级双层双向撤销/重做及资源库编辑后实时同步桌面 E2E 闭环 |
| [image_editor_helpers.py](e2e/image_editor_helpers.py) | 供 `image_annotate_flow.py`、`image_angle_flow.py` 与 `suites/image_editing.py` 共享的图片编辑 E2E 无下划线辅助函数（连线可见性切换、编辑器就绪与底栏按钮点击、查看器打开、新边回显探针，以及转调 `media_editor_helpers.py` 的重叠与焦点原语） |
| [image_annotate_flow.py](e2e/image_annotate_flow.py) | 图片涂鸦与批注桌面 E2E 闭环（多版本带生成信息图片查看器 3+2 双区圆钮与信息抽屉标题零重叠/无截断测量、双入口无堆叠交接、`RemoteDesktop` 画笔/箭头/矩形/椭圆/中文多行文字组合绘制与局部撤重、共享 3 键未保存退出确认保护、零依赖 8-bit PNG 磁盘字节解码校验烧录与 Alpha 保留、源图 SHA-256 零变动、隐藏模式 `1200ms + 150ms` 成线回显、「来源信息」抽屉批注参数、单步双向撤销重做）及 `en`/`zh-Hans`/`en-XA` × `1280×860`/`860×560` 布局核验 |
| [image_angle_flow.py](e2e/image_angle_flow.py) | 节点化 3D 视角编辑桌面 E2E 闭环（本地假 MiniMax 供应商启用 `MiniMax-H3-Image`、共享 `ModelPicker`、大查看器圆钮/舞台菜单与画布右键双入口、`RemoteDesktop` 真实指针拖拽球台、立即关模态入队标准后台任务且不入撤销栈、假服务 `/v1/images/edits` 与英文结构化角度提示词、右侧无重叠建节点与普通引用连线、隐藏模式 `1200ms + 150ms` 成线回显、源节点与源图 SHA-256 零变动、供应商更名后「生成信息」抽屉按 `provider_id` 展示最新供应商名与结构化提示词、无 `asset_derivations` 记录，以及 `860×560` 英文窄视口双入口/模态/生成信息抽屉零裁切溢出） |
| [media_editor_helpers.py](e2e/media_editor_helpers.py) | 供 `video_*_flow.py`、`audio_fade_flow.py` 与 `suites/video_editing.py` 共享的音视频 E2E 无下划线辅助函数（任务快照与本地作业轮询、画布几何与重叠断言、焦点确保、资产磁盘路径查询、`ffmpeg` 测试媒体合成与 `/tmp/kb-e2e-media-cache` 确定性压力样本缓存 `make_transcode_stress_mp4` / `make_transcode_stress_ogg`、`decode_audio_to_pcm` 及 `TaskListPopover` 布局校验） |
| [video_trim_flow.py](e2e/video_trim_flow.py) | 截取视频片段与统一后台任务引擎本地通道桌面 E2E 闭环（`Node Action Bar` 与大查看器圆钮/舞台右键双入口进入统一 `VideoEditorModal`、历史 V1 预览无叠弹窗、`RemoteDesktop` 拖拽起止手柄与 `Shift+方向键` 1s 微调、`TaskListPopover` 实时进度与完成卡片聚焦、源节点不锁定、活跃转码退出确认保护、中途取消零残留、撤销后异步落地不清空重做栈、`video_trim` 来源信息抽屉及 `en`/`zh-Hans` × `1280×860`/`860×560` 舞台/检查器布局核验） |
| [audio_fade_flow.py](e2e/audio_fade_flow.py) | 独立音频淡入淡出与统一后台任务引擎本地通道桌面 E2E 闭环（恒幅 WAV `Node Action Bar` 与大查看器双入口无叠弹窗、波形渲染与顶角拖拽手柄定位断言/键盘/高对比预设/输入交互/未保存退出 3 键确认、播放期线性淡入淡出 `audio.volume` 包络曲线核验、360s OGG Vorbis 压力进度与取消零残留、WAV 完成落盘 `224×64` 与引用连线/磁盘解码 RMS/无 AI 控件/`audio_fade` 来源信息抽屉、OGG 重做栈保护及 `zh-Hans`/`en` × `1280×860`/`860×560` 波形/检查器布局核验） |
| [video_speed_flow.py](e2e/video_speed_flow.py) | 视频变速、倒放与往返循环桌面 E2E 闭环（空视频隐藏、`Node Action Bar` 与查看器历史 V1 双入口打开统一 `VideoEditorModal`、`62s` 倒放/往返守卫恢复、长时 `normal 0.5×` 进度观测与取消零残留、完成态 MP4 帧序/Goertzel 音调/静音与静态镜头完成轻提示、6 行 `video_speed` 来源信息抽屉、重做栈保护及 `zh-Hans`/`en`/`en-XA` × `860×560` 舞台/检查器布局核验） |
| [video_mux_flow.py](e2e/video_mux_flow.py) | 给视频合入新音轨桌面 E2E 闭环（历史 V1 大查看器圆钮与舞台菜单先关查看器且静音锁定替换、短样本 `Node Action Bar` 打开统一 `VideoEditorModal` 并经原位媒体选择器挑选画布音频、设置混音与居中偏移提交、右侧无重叠与单源引用连线、原视频与原音频零改动、双输入 SQLite 衍生记录与「来源信息」抽屉中的源视频及音轨播放和定位、完成任务聚焦、`shortest` 长耗时重编码实时进度与取消零残留及 `zh-Hans`/`en` × `860×560` 舞台/检查器布局核验） |
| [video_overlay_text_flow.py](e2e/video_overlay_text_flow.py) | 视频叠加标题与字幕桌面 E2E 闭环（`Node Action Bar` 与历史 V1 大查看器圆钮/舞台菜单进入统一 `VideoEditorModal`、自动选中 `fontconfig` 默认中文字体、无空格中文长句均衡折行与自由中心坐标精确落位预览 vs 落盘 MP4 解码帧一致性断言、右侧无重叠建节点与单源引用连线、原视频零变动、重做栈保护、6 行 `video_overlay_text` 来源信息抽屉、长耗时任务进度与取消零残留，以及 `zh-Hans`/`en` × `860×560` 舞台/检查器布局核验） |
| [video_watermark_flow.py](e2e/video_watermark_flow.py) | 视频叠加图片水印桌面 E2E 闭环（历史 V1 大查看器圆钮与舞台菜单进入统一 `VideoEditorModal`、全局资源库透明 PNG 试选取消零污染与提交原子复用、九宫格快捷停靠与真实指针拖拽/滑块交互、常规与非方形像素 `SAR 64:45` 视频预览-烧录像素包围盒及透明孔洞/透明度混合对照、右侧无重叠单源引用连线、原视频零变动与重做栈保护、6 行参数与双来源「来源信息」抽屉、长耗时进度/并发不阻塞/取消零残留及 `zh-Hans`/`en` × `860×560` 统一原位媒体选择器与工作台布局核验） |
| [i18n_checks.py](e2e/i18n_checks.py) | 多语言界面硬编码 CJK 漏翻与关键区域/控件横向溢出扫描原语，项目管理排序、置顶、卡片菜单、复制轻提示、删除确认/在途阻断/回收告警与相对时间双语文案和布局验收流程，以及画布节点搜索入口与悬浮搜索栏、画布连线显示触发器与三选项单选菜单、画布小地图底栏开关/区域/角落收起按钮标签、画布撤销/重做轻提示、图片裁剪视口及来源信息抽屉、节点化局部重绘视口及生成信息抽屉（含 `860×560` 窄视口顶/底工具栏与动作区非重叠与零溢出）、图片批注编辑器与来源信息抽屉、3D 视角工作台/生成信息抽屉（含英文窄视口零裁切溢出）、视频抽帧右键子菜单/大查看器圆钮菜单与抽屉重叠校验及来源信息抽屉（含 `860×560` 窄视口）和批量导出弹窗（含 `860×560` 窄视口裁切与控件非交叠校验）多语言文案和布局验收 |
| [db.py](e2e/db.py) | 只读 URI 模式 SQLite 断言（`connect_readonly`、`query_readonly`）与可控保存失败触发器/夹具注入 |

界面状态变更通过工具栏、右键菜单、Tiptap 编辑器、Handle、播放控件、生成面板、设置大模态与供应商页、任务列表、资源库与键盘快捷键驱动；`window.mygo.call` 与只读 SQLite 仅用于状态断言及少数前置条件准备。全部套件走 `main.go` 生产启动装配（先注册后加载 `providers.json`），供应商、模型绑定与保护态通过 `Generation.CreateProvider` / `GetProvidersState` / `GetRegistryCatalog` 等公开操作配合回环 `FakeProviderServer` 构造，其中 `i18n` 以 `MYGO_LOCALE` 分别覆盖 `en`、`zh-Hans` 与 `en-XA`

## 桌面端到端验证

### Agent 桌面验收隔离规则

Agent 执行桌面自动验收时，只能使用 [run_e2e.py](run_e2e.py) 与 [harness.py](e2e/harness.py) 提供的隔离无头 `mutter` 会话。禁止在宿主 GNOME、Wayland 或 X11 桌面会话启动可见窗口，禁止向宿主桌面注入鼠标或键盘事件

无头会话通过独立 `mutter --wayland --headless --no-x11 --virtual-monitor 1440x1000` 运行，子进程默认设置 `KUROBAKO_E2E_CONTENT_SIZE=1280x860`、`WEBKIT_DISABLE_DMABUF_RENDERER=1`（软件光栅化默认设 `LP_NUM_THREADS=2` 且跳过 CSS `backdrop-filter: blur()`，截图中半透明毛玻璃底板呈无模糊半透态属软件渲染特性；`isolated_desktop` 与 `isolated_display` 支持通过 `disable_dmabuf=False` 关闭，供硬件 DMA-BUF 与高刷新率门禁按需启用）与 `KUROBAKO_LOOPBACK_ONLY=1`（拦截非回环外网请求），并将 `XDG_CONFIG_HOME`、`XDG_DATA_HOME`、`XDG_RUNTIME_DIR`、`PIPEWIRE_RUNTIME_DIR`、`PULSE_SERVER` 与 `DBUS_SESSION_BUS_ADDRESS` 全部指向当前测试的短临时根目录，支持安全并发并在退出后等待 `runtime/doc` 卸载再清理临时目录；同机同时运行 `i18n` 与 `canvas_authoring` 等密集 `RemoteDesktop` 套件时使用 `--jobs 1` 串行执行以保障输入时序稳定。`isolated_session_bus` 与 `isolated_desktop` 在启动 `dbus-daemon` 及前置钩子前即覆写 `XDG_RUNTIME_DIR` 并剥离宿主会话、显示与音频连接变量；Linux 上 `setpriv` 可用时为隔离后台子进程绑定父进程死亡 `SIGTERM`（缺失 `setpriv` 时退化为直接启动），多进程 worker 通过 `PR_SET_PDEATHSIG` 绑定父死 `SIGTERM`；`run_e2e.py` 在收到 `SIGTERM` 等可捕获终止信号时回收进程组、等待 `runtime/doc` 卸载并清理临时目录（直接 `SIGKILL` 场景无法执行 Python 临时目录删除，仅依赖父死信号触发后台进程退出与 FUSE 自动卸载）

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

设置 `KUROBAKO_E2E_SCREENSHOT_DIR` 时，`app_lifecycle`、`versions_and_viewer` 与 `i18n` 通过 `SuiteContext.capture_visual` 额外输出项目首页项目管理关键状态（已置顶/全部项目分区与展开排序下拉、`⋯` 卡片菜单、删除确认弹窗、底部复制轻提示）、查看器提示词引用直接输入高亮、查看器生成信息与多语言核心界面（英文项目首页、英文画布工作区+生成面板、英文媒体查看器、`en-XA` 伪本地化画布+生成面板）视觉盲审截图到该目录，未设置时零开销跳过；该目录应位于仓库之外，不纳入版本控制

| 套件 | 输出文件 | 覆盖场景 |
| --- | --- | --- |
| `app_lifecycle` | `kurobako-scene-01-projects.png` | 含 16:9 媒体封面与 `节点 · 素材` 计数的项目卡片网格 |
| `app_lifecycle` | `project-management-01-pinned-sort.png` | 已置顶与全部项目分区及展开的排序下拉 |
| `app_lifecycle` | `project-management-02-card-menu.png` | 项目卡片 `⋯` 菜单 |
| `app_lifecycle` | `project-management-03-delete-dialog.png` | 删除项目确认弹窗 |
| `app_lifecycle` | `project-management-04-duplicate-toast.png` | 复制副本后的聚焦新卡与底部带「打开」按钮轻提示 |
| `canvas_authoring` | `kurobako-scene-02-canvas-nodes.png` | 空媒体节点、文本节点、图像节点、视频暂停态与静默态音频节点 |
| `canvas_authoring` | `kurobako-scene-05-text-editor.png` | 双击文本节点后的 Tiptap WYSIWYG 编辑器 |
| `canvas_authoring` | `kurobako-scene-11-canvas-tool-hand.png` | Hand 工具模式下的底部合并胶囊、画布抓手光标与多选矩形 |
| `canvas_authoring` | `kurobako-scene-12-canvas-bottom-feedback.png` | 底部导出回执与合并控制栏的避让 |
| `canvas_authoring` | `kurobako-scene-13-canvas-space-hand.png` | 按住 `Space` 的临时抓手准模式与抓手按钮高亮 |
| `canvas_authoring` | `kurobako-scene-14-canvas-bottom-feedback-panel.png` | 导出回执、生成面板与底部合并控制栏同时存在时的底部布局 |
| `canvas_authoring` | `kurobako-scene-15-canvas-aggregate-port.png` | 三节点多选外框右侧垂直居中的聚合输出口与等宽计数 |
| `canvas_authoring` | `kurobako-scene-16-canvas-aggregate-wire.png` | 聚合输出口自由拖动时的单条主干 Bézier 与选区总数微胶囊 |
| `canvas_authoring` | `kurobako-scene-17-canvas-aggregate-snap.png` | 聚合拖线磁吸有效目标时的 `1px` 内描边、实心亮白端口与净增反白微胶囊 |
| `media_playback` | `kurobako-scene-03-audio-playing.png` | 音频播放态纯白动态竖条、唯一底部进度条与居中 Handle/连线 |
| `media_playback` | `kurobako-scene-06-media-viewer.png` | 音频共用大查看器、Wavesurfer 波形与底部控制栏 |
| `media_playback` | `kurobako-scene-08-video-viewer.png` | 视频共用大查看器、分辨率与 fps 规格及叠层工具键 |
| `resource_library` | `kurobako-scene-07-library-modal.png` | 本项目素材视图与「全部 / 视频 / 图片 / 音频」过滤顺序 |
| `resource_library` | `kurobako-scene-09-library.png` | 全局资源库目录树、媒体条目、剧本文本与已保存提示词 |
| `resource_library` | `kurobako-scene-10-save-prompt.png` | 保存提示词弹窗、存活参考图勾选与已移除历史参考占位 |
| `versions_and_viewer` | `01-image-version-strip.png` | 图片版本条展开与版本缩略图 |
| `versions_and_viewer` | `02-audio-version-drawer-and-dock.png` | 音频版本抽屉悬停展开对齐操作槽与下移让位后的生成面板 |
| `versions_and_viewer` | `03-viewer-metadata-apply.png` | 共用查看器的 `Asset Metadata` 面板、已移除输入、应用配置结果与模态内撤销 |
| `versions_and_viewer` | `04-before-restart.png` | 重启前的多版本画布与撤销恢复结果 |
| `versions_and_viewer` | `05-audio-drawer-resting.png` | 音频满滚动列表、长时长与 `V10+` 在静息态下的信息列贴右对齐 |
| `versions_and_viewer` | `06-image-strip-apply-receipt.png` | 图片版本条展开态与画布底部合并回执胶囊 |
| `versions_and_viewer` | `07-short-viewport-bottom-feedback.png` | `860×560` 短视口下合并回执、错误条、生成面板与控制栏避让态 |
| `image_editing` | `image-editing-01-crop-editor.png` | 共用暗室图片编辑视口、透明棋盘底、`1:1` 预设手柄拖拽与底栏控件 |
| `image_editing` | `image-editing-02-source-info.png` | 大查看器「来源信息」抽屉（图片裁剪参数、来源素材缩略图与零 AI 控件） |
| `image_editing` | `image-editing-03-inpaint-editor.png` | 局部重绘编辑视口、透明棋盘底、红色涂抹选区、提示词输入与共享 `ModelPicker` 触发器 |
| `image_editing` | `image-editing-04-inpaint-source-info.png` | 大查看器「生成信息」抽屉（节点化局部重绘模型、供应商、提示词、应用配置与零衍生参数） |
| `image_editing` | `image-editing-03-annotate-editor.png` | 批注编辑器顶/底栏单行布局、透明棋盘底与五类组合批注（含中文多行文字自适应衬底） |
| `image_editing` | `image-editing-04-annotate-source-info.png` | 大查看器「来源信息」抽屉（图片批注参数、本地化工具列表、双区圆钮与零 AI 控件） |
| `image_editing` | `image-editing-05-angle-workbench.png` | 3D 视角工作台（真实指针拖拽后的背面朝向球台、视角参数、景别与补充说明） |
| `image_editing` | `image-editing-06-angle-source-info.png` | 大查看器「生成信息」抽屉（节点化视角编辑模型、实时解析供应商名与结构化提示词） |
| `image_editing` | `image-editing-07-angle-narrow-en-workbench.png` | `860×560` 英文窄视口 3D 视角工作台（无裁切无溢出） |
| `video_editing` | `video-editing-01-canvas-frames.png` | 视频节点与抽帧生成的独立图片节点、右侧无重叠排布及普通引用连线 |
| `video_editing` | `video-editing-02-source-info.png` | 大查看器「来源信息」抽屉（视频抽帧 5 项参数、「原视频」来源与双区圆钮零重叠） |
| `video_editing` | `video-editing-03-trim-modal.png` | 统一 `VideoEditorModal` 修剪工具（`00:02.000`–`00:05.000` 选区、实时时长与手柄） |
| `video_editing` | `video-editing-04-trim-source-info.png` | 大查看器「来源信息」抽屉（`video_trim` 5 项参数、「原视频」来源与无 AI 控件） |
| `video_editing` | `video-editing-05-task-list-running.png` | 顶栏 `TaskListPopover` 实时展示本地转码百分比进度条与「取消」按钮 |
| `video_editing` | `video-editing-06-narrow-en-trim-modal.png` | `860×560` 英文窄视口 `VideoEditorModal` 修剪工具（无裁切无溢出） |
| `video_editing` | `video-editing-07-audio-fade-modal.png` | 暗室独立 `AudioFadeModal`（恒幅波形、2s 淡入/淡出斜坡包络遮罩与顶角手柄） |
| `video_editing` | `video-editing-08-audio-fade-source-info.png` | 大查看器「来源信息」抽屉（`audio_fade` 4 项参数、「原音频」来源、无裁切图标与无 AI 控件） |
| `video_editing` | `video-editing-09-audio-fade-task-running.png` | 顶栏统一 `TaskListPopover` 实时展示 `audio_fade` 百分比进度条与「取消」按钮 |
| `video_editing` | `video-editing-10-narrow-en-audio-fade-modal.png` | `860×560` 英文窄视口 `AudioFadeModal`（1.5s 单侧淡入、超限预设禁用、无裁切无溢出） |
| `video_editing` | `video-editing-07-mux-modal.png` | 统一 `VideoEditorModal` 音频工具（混音模式、原声音量 `90%`、居中偏移 `00:01.000` 与预计输出 `00:04.000`） |
| `video_editing` | `video-editing-08-mux-source-info.png` | 大查看器「来源信息」抽屉（`video_mux_audio` 7 项参数、双来源「原视频 / 合入音轨」与无 AI 控件） |
| `video_editing` | `video-editing-09-mux-task-running.png` | 顶栏 `TaskListPopover` 实时展示 `video_mux_audio` 百分比进度条与「取消」按钮 |
| `video_editing` | `video-editing-mux-narrow-en.png` | `860×560` 英文窄视口 `VideoEditorModal` 音频工具混音态（无裁切无溢出） |
| `video_editing` | `video-editing-mux-narrow-zh-Hans.png` | `860×560` 中文窄视口 `VideoEditorModal` 音频工具混音态（无裁切无溢出） |
| `video_editing` | `video-editing-11-speed-modal.png` | 统一 `VideoEditorModal` 变速工具（`ping_pong` `1.5×` 静音、倍速预设芯片、滑块与预计输出时长） |
| `video_editing` | `video-editing-12-speed-task-running.png` | 顶栏统一 `TaskListPopover` 实时展示 `video_speed` 百分比进度条与「取消」按钮 |
| `video_editing` | `video-editing-13-speed-source-info.png` | 大查看器「来源信息」抽屉（`video_speed` 6 项参数、「原视频」来源与无 AI 控件） |
| `video_editing` | `video-editing-14-narrow-en-speed-modal.png` | `860×560` 英文窄视口 `VideoEditorModal` 变速工具（无裁切无重叠） |
| `video_editing` | `video-editing-11-overlay-text-modal.png` | 统一 `VideoEditorModal` 字幕工具（`Noto Sans CJK SC`、无空格中文长句 2 行均衡折行与右侧检查器） |
| `video_editing` | `video-editing-12-overlay-text-source-info.png` | 大查看器「来源信息」抽屉（`video_overlay_text` 6 行参数、「原视频」来源与无 AI 控件） |
| `video_editing` | `video-editing-13-overlay-text-task-running.png` | 顶栏统一 `TaskListPopover` 实时展示 `video_overlay_text` 百分比进度条与「取消」按钮 |
| `video_editing` | `video-editing-14-overlay-text-narrow-en.png` | `860×560` 英文窄视口 `VideoEditorModal` 字幕工具（零裁切零交叠、无中文漏翻） |
| `video_editing` | `video-editing-14-overlay-text-narrow-zh-Hans.png` | `860×560` 中文窄视口 `VideoEditorModal` 字幕工具（零裁切零交叠） |
| `video_editing` | `video-editing-watermark-modal.png` | 统一 `VideoEditorModal` 水印工具（透明边框 PNG、拖拽自定义位置、`30%` 大小、`60%` 不透明度） |
| `video_editing` | `video-editing-watermark-source-info.png` | 大查看器「来源信息」抽屉（`video_overlay_watermark` 6 行参数、双来源「原视频 / 水印图片」与无 AI 控件） |
| `video_editing` | `video-editing-watermark-task-running.png` | 顶栏统一 `TaskListPopover` 实时展示 `video_overlay_watermark` 百分比进度条与「取消」按钮（及画布左侧常规/SAR 成品对照） |
| `video_editing` | `video-editing-watermark-narrow-en.png` | `860×560` 英文窄视口 `VideoEditorModal` 水印工具（已选图无裁切无重叠） |
| `video_editing` | `video-editing-watermark-narrow-zh-Hans.png` | `860×560` 中文窄视口 `VideoEditorModal` 水印工具（已选图无裁切无重叠） |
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
python3 scripts/reset-dev-data.py             # 清空本机 Kurobako 受管数据
```

[reset-dev-data.py](reset-dev-data.py) 仅支持 Linux，严格对齐 Go `os.UserConfigDir()` 与 `mygo.App.SetName("Kurobako")`（`${XDG_CONFIG_HOME:-~/.config}/Kurobako`），并拒绝相对或受保护配置根；全流程基于 `openat2(RESOLVE_NO_SYMLINKS | RESOLVE_NO_XDEV)` 固定目录句柄与白名单受管条目执行（仅删除数据库、受管 `media/` 与供应商配置/缓存，保留用户无关文件），清理前通过非阻塞排他 `flock` 锁定并永久保留 `kurobako.lock` 与数据根目录以维持 [single_instance.go](../internal/platform/single_instance.go) 的单实例不变量，避免在生产代码中编写旧版清扫分支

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
