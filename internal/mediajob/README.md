# mediajob

管理纯内存的本地 FFmpeg 后台转码任务队列与注册制操作执行器，公开契约见 [doc.go](doc.go)、[types.go](types.go)、[service.go](service.go)、[video_trim.go](video_trim.go)、[audio_fade.go](audio_fade.go)、[video_speed.go](video_speed.go)、[video_mux_audio.go](video_mux_audio.go)、[overlay_fonts.go](overlay_fonts.go)、[video_overlay_text.go](video_overlay_text.go)、[video_overlay_watermark.go](video_overlay_watermark.go) 与 [process.go](process.go)

## 职责与依赖边界

- 与云端 AI 生成引擎（[generation](../generation/README.md)）完全平行独立，仅依赖 [asset](../asset/README.md) 与 [platform](../platform/README.md)，不写入 SQLite 任务表，不锁定画布源节点，也不导入 `generation`、`node`、`project`、`undo`、`locales` 或桌面 GUI 包
- 所有本地转码工具通过 `OperationSpec` 注册接入，队列调度引擎本身不包含具体工具的条件分支；内置操作为 `OperationVideoTrim`（`"video_trim"`）、`OperationAudioFade`（`"audio_fade"`）、`OperationVideoSpeed`（`"video_speed"`）、`OperationVideoMuxAudio`（`"video_mux_audio"`）、`OperationVideoOverlayText`（`"video_overlay_text"`）与 `OperationVideoOverlayWatermark`（`"video_overlay_watermark"`）
- 业务参数校验、预期输出时长计算、FFmpeg 命令构造与衍生参数组装唯一归属各自 `OperationSpec`（不在 `internal/node` 重复编写工具参数校验），产物落盘通过装配层注入的 `OutputCommitter` 完成

## 核心状态与生命周期

任务状态闭集为 `queued`、`running`、`archiving`（活跃/非终态）与 `succeeded`、`failed`、`cancelled`（终态），单项目内存中最多保留 `DefaultMaxTerminalPerProject`（50）条终态记录，按完成时间与序列号淘汰最旧终态

- **并发与进度**：默认最大并发槽位由 `DefaultMaxConcurrency(runtime.NumCPU())` 计算（`min(2, max(1, NumCPU/2))`），支持 `Config.MaxConcurrency` 覆盖；超出上限的任务按 FIFO 排队并在槽位释放时自动补位。FFmpeg 子进程附加 `-nostdin -progress pipe:1 -nostats` 解析 `out_time_us`（缺失回退 `out_time_ms`），进度封顶 `0.99` 直至提交成功后跃迁 `1.0`，经 `Config.OnEvent` 按节流间隔推送（桌面端映射为独立 `localMediaJobEvent` 频道，不推进全局 revision）
- **单向锁序与准入协作**：全链路遵守 `Store.WithWrite -> mediajob.mu` 单向锁序；`OperationSpec.Validate` 须在纯内存中完成，且队列持有内部互斥锁期间不得调用任何 SQLite、`asset` 查询或 `OutputCommitter` 回调。`EnqueueWithCommit(req, commitFn)`（`Enqueue` 复用同一核心）仅执行一次输入与参数校验，持锁通过暂停/关闭检查并递增 `admitting` 后释放锁，在无队列锁状态下执行 `commitFn`，结束后重新持锁递减 `admitting` 并广播唤醒：若 `commitFn` 失败则原样报错且零任务注册；若 `Close()` 超时强行收口置 `closed`/`paused`，则登记后不挂入队列，直接结算为终态 `failed`（`CodeLocalTranscodeInterrupted`）并返回 `(summary, nil)`（无僵尸 `queued` 任务且保持调用方已提交素材的创建事件一致）。`PauseForQuit` 先置 `pausing` 拒绝新准入并等待 `admitting == 0` 再置 `paused` 中断队列（期间不拉起新 worker），`Close()` 进入前先置 `closing` 阻断并发 `ResumeFromQuit`，`ResumeFromQuit` 仅在未关闭/未关闭中时对称复位 `pausing` 与 `paused`
- **临时工作目录**：受管临时根目录由装配层设置为 `<DataDir>/tmp/media-jobs`，启动时调用 `CleanupTempRoot()` 清扫崩溃遗留子目录；单任务在 `<TempRoot>/<jobID>/` 独立执行，未提交 `*asset.PreparedMedia` 与工作目录由 worker 独占并在结束前先释放媒体再删除目录
- **跨平台进程树回收**：Unix/Linux/macOS 以独立进程组隔离 FFmpeg 并在取消或退出时发 `SIGTERM`、宽限后 `SIGKILL`（见 [proc_unix.go](proc_unix.go)）；Windows 使用 Job Object / 进程树终止机制（见 [proc_windows.go](proc_windows.go)）
- **取消与不可取消提交边界**：`queued` 立即出队置 `cancelled`；`running` 终止进程树并清理临时目录；`archiving` 准备期仍响应取消并释放未提交受管媒体；`OutputCommitter` 紧邻数据库写事务调用 `CommitDerivedOutputRequest.BeforeTransaction`，返回前取消中止提交并释放资源，返回 `nil` 后进入不可取消临界区，并发取消等待事务真实结算为 `succeeded` 或 `failed`
- **删除与退出保护**：实现 `asset.UsageChecker`，对活跃任务全部输入素材报告一级硬阻塞 `UsageTierBlocking`（`Kind: UsageKindLocalMediaJobInput` / `"local_media_job_input"`）；提供 `ActiveCount`、`HasActiveProjectJobs` 与 `ClearProject`（项目删除成功或返回 `ErrProjectReclaimFailed` 时调用）；提供幂等的 `PauseForQuit`、`ResumeFromQuit` 与 `Close`，退出中止或保存失败时对称恢复接单，被中断任务收敛为 `failed`（`CodeLocalTranscodeInterrupted`）

## `video_trim` 操作契约

- 输入固定为单个 `kind = "video"`、`role = "source"` 引用，`VideoTrimParams` 校验 `0 <= start_ms < end_ms <= source_duration_ms`、`source_duration_ms > 100`、`end_ms - start_ms >= 100` 且拒绝整段原片（`start_ms == 0 && end_ms == source_duration_ms` 返回 `CodeVideoTrimFullRangeUnchanged`）
- 探测首个非封面可播放视频流（跳过 `attached_pic`）与音频流，统一帧精确重编码输出标准 MP4（H.264 `yuv420p` + `faststart`）；自动旋转先于 `-vf` 偶数补边滤镜执行，确保竖拍与奇数尺寸源输出正方向偶数像素 MP4；有音频流时同步编码 AAC，无音频流时传 `-an`
- 产出 `VideoTrimOutputParams` 写入 `asset_derivations.params_json`（含 `start_ms`、`end_ms`、`clip_duration_ms`、`source_duration_ms`、`source_width`、`source_height`、`output_width`、`output_height`、`has_audio`），归档后缀格式为 `-trim-<mm>m<ss>s<mmm>ms-<mm>m<ss>s<mmm>ms`

## `audio_fade` 操作契约

- 输入固定为单个 `kind = "audio"`、`role = "source"` 引用，`AudioFadeParams` 在纯内存中校验 `source_duration_ms >= 100`（否则 `CodeAudioFadeSourceTooShort`）、非负时长（`CodeAudioFadeInvalidParams`）、禁止双侧同时为 `0`（`CodeAudioFadeUnchanged`）、非零单侧 `>= 100`（`CodeAudioFadeTooShort`）及不重叠约束 `fade_in_ms + fade_out_ms <= source_duration_ms`（`CodeAudioFadeOverlap`）
- `ffprobe` 跳过 `attached_pic` 封面流选取首个可播放音频流并显式 `-map 0:<audioIndex> -vn`；有效音轨时长优先取选中流时长，缺失回退容器时长与入队 `source_duration_ms`，以此复核最小时长与不重叠约束、计算 `ExpectedDurationUS` 与淡出起点；滤镜固定使用线性 `tri` 曲线（`afade=t=in/out:...:curve=tri`）并保持源容器格式输出：`wav` → `pcm_s16le`、`mp3` → `libmp3lame -q:a 2`、`flac` → `flac`、`ogg` 按源流编码选 `libvorbis -q:a 5` 或 `libopus -b:a 128k`
- 输出校验要求就绪音频且 `DurationMS > 0`，与有效音轨时长双向容差不超过 `min(250, max(50, effective_duration_ms / 2))` 毫秒；产出 `AudioFadeOutputParams` 写入 `asset_derivations.params_json`（含 `fade_in_ms`、`fade_out_ms`、`curve`、`source_duration_ms`、`output_duration_ms`、`output_format`），归档后缀格式为 `-fade-in<mm>m<ss>s<mmm>ms-out<mm>m<ss>s<mmm>ms`

## `video_speed` 操作契约

- 输入固定为单个 `kind = "video"`、`role = "source"` 引用，`VideoSpeedParams` 在纯内存中校验 `mode`（`"normal"` / `"reverse"` / `"ping_pong"`）、`audio_mode`（`"sync"` / `"mute"`）、整数百分比 `speed_percent`（`25..400`）与按源视频有效流时长传入的 `source_duration_ms > 0`（否则 `CodeVideoSpeedInvalidParams`）；无论 `audio_mode` 为何，拒绝 `normal + 100`（`CodeVideoSpeedUnchanged`）；`reverse` 与 `ping_pong` 校验源时长 `<= 60_000ms`（`CodeVideoSpeedReverseTooLong`），预期输出时长下限 `>= 100ms`（`CodeVideoSpeedOutputTooShort`）
- `Prepare` 复用共享 `ffprobe` 流探测跳过 `attached_pic` 封面流定位首个可播放视频与音频流（含旋转后显示宽高、帧率、起始偏移与流时长，WebM 无 `stream.duration` 时回退解析 `tags.DURATION` 并扣除正 `start_time`），以视频流有效时长（缺失回退容器时长与入队时长）复核 `60s` 与 `100ms` 边界并将目标恒定帧率钳制至 `[1, 120]`（缺失默认 `30`）；`reverse` 与 `ping_pong` 先转 `yuv420p` 且仅在探测帧率 `> 120fps` 时下采样再进 `reverse`（及 `ping_pong` 的 `split=2`），按 `width * height * 1.5 * targetFPS * durationSec <= 2 GiB` 复核帧缓冲上限（`CodeVideoSpeedReverseMemoryLimit`）；`sync` 且源含音轨时先按相对起始偏移 `adelay` 或 `atrim` 并串联 `apad,atrim=0:<effectiveVideoDurationSec>` 对齐至视频时间轴，再按每级 `[0.5, 2.0]` 级联保调 `atempo` 与 `areverse` / 交错 `concat`，静音或无音轨显式 `-an`；附加 `-loglevel error -xerror` 输出标准恒定帧率 H.264/AAC MP4
- 输出校验复核存在视频流（`mute` 模式下同时要求无音频流），按帧量化容差 `clamp(ceil(3000 / targetFPS), 80, 300)` 对输出容器时长及视频流时长（存在时）均执行双向容差校验；产出 `VideoSpeedOutputParams` 写入 `asset_derivations.params_json`（含 `mode`、`speed_percent`、`audio_mode`、`has_audio`、`source_duration_ms`、`output_duration_ms`、`source_width`、`source_height`、`output_width`、`output_height`），归档后缀格式为 `-speed-<pct>pct` / `-reverse-<pct>pct` / `-pingpong-<pct>pct`

## `video_mux_audio` 操作契约与只读音轨探测

- `ProbeVideoAudio(ctx, path)` 复用共享流探测辅助函数解析首个非封面视频流（跳过 `attached_pic`）、音频流存在性与经 `squarePixelDimensions` 换算后的方形像素显示尺寸（`DisplayWidth` / `DisplayHeight`，供图片水印暗室预览在 Linux WebKitGTK 下对齐非方形像素 SAR 视频的 FFmpeg 烧录比例），缺失 `ffprobe` 时返回 `CodeFFmpegNotFound`
- 输入固定为双槽位：`slot 0` 为 `role = "source"`、`kind = "video"`（源视频），`slot 1` 为 `role = "audio"`、`kind = "audio"`（待合入音频）
- `VideoMuxAudioParams` 校验模式闭集（`replace` / `mix`）、时长策略闭集（`match_video` / `loop_audio` / `shortest`）、`video_duration_ms >= 100`、`audio_duration_ms > 0`、偏移区间 `0 <= audio_offset_ms <= video_duration_ms - min(100, audio_duration_ms)`（兼容 `<100ms` 短音效尾部对齐）、`shortest` 预期输出时长 `>= 100ms`、两轨音量 `0..100`；`replace` 将 `original_volume_pct` 规范化为 `0` 且要求 `audio_volume_pct >= 1`，`mix` 要求两轨音量之和 `>= 1`
- 源视频为 MP4 且未因 `shortest` 截短画面时直接 `-c:v copy` 无损保留视频流与旋转元数据；WebM 或 `shortest` 截短画面时复用 H.264 `yuv420p` + 偶数补边帧精确重编码
- 参与处理的音频统一重采样至 `48000 Hz` 立体声并编码 AAC `192k` + `+faststart` 输出标准 MP4；新增音轨重采样后经 `asetpts=N/SR/TB` 重建连续样本时间轴以防止 `-stream_loop -1` 循环压缩音频提前截断；`mix` 模式若源视频无音轨返回 `CodeVideoMuxSourceNoAudio`，否则原声经 `aresample=async=1:first_pts=0` 保留既有起始偏移，经 `amix=normalize=0` 与 `alimiter=latency=1:level=0` 合成
- 结果复核双向校验容器与音频流时长，以及视频流下界（`shortest` 截短视频时同步校验上界）；产出 `VideoMuxAudioOutputParams` JSON，归档后缀固定为 `-mux`

## `video_overlay_text` 操作契约与系统字体发现

- `ListOverlayFonts(ctx)` 为完全无锁只读入口，不持有 `Service.mu`：Linux 通过 `fc-list` 与 `fc-match` 枚举并按规范英文家族名去重（保留 `display_name_zh` 中文别名与 `supports_cjk` 标记），探测默认简体中文字体（`sans-serif:lang=zh-cn` → `sans-serif:lang=zh` → `sans-serif`）并按「默认推荐 CJK → 其余 CJK → 其余系统字体」排序；缺失 `fc-list`/`fc-match` 时安全返回空目录；非 Linux 平台经构建标签（`overlay_fonts_other.go`）返回空目录并在烧录解析字体时返回字体不可用错误码
- 输入固定为单槽位 `slot 0`（`role = "source"`、`kind = "video"`）；`VideoOverlayTextParams` 在纯内存中校验 `source_duration_ms >= 100`、`1..50` 条定时文本、非空且 `<= 500` 字符正文、`>= 100ms` 且不越界时间窗、9 宫格位置、字号 `2..15`、字重、6 色语义闭集、3 态衬底、不透明度 `20..100` 以及 `font_family`（空或无控制字符且 `<= 200` 字符）
- 准备阶段在受管工作目录内执行：实跑 1 帧 `lavfi` 探针（`-v warning`，无全局可变缓存）验证 `subtitles` + `wrap_unicode=true` 能力（遇不支持警告或退出失败返回 `CodeVideoOverlayTextFilterUnavailable`）；校验指定字体家族精确命中 `fc-match` 返回别名（未命中返回 `CodeVideoOverlayTextFontUnavailable`，空字体回退默认推荐字体）；纯 Go 读取真实字体文件及掩码低 16 位（`rawIndex & 0xFFFF`）后的 `.ttc` 子字面 OpenType `OS/2`（缺失回退 `hhea`）度量比值校准 ASS 字号（失败回退 `1.0`）
- ASS 字幕脚本使用 `6%` 安全边距、`WrapStyle: 0`、九宫格独立 `Layer 1..9`（避免跨锚点水平相交错行），并对同锚点按厘秒量化断点切分原子区间（重叠期间按固定顺序堆叠，重叠结束后存活条目立即回落首行）；文本与滤镜路径均执行安全转义；6 色与深/浅半透明衬底色值与 `src/styles/tokens.css` 同步（由域内测试直接解析校核）
- FFmpeg 自动旋转后偶数补边串联 `subtitles=filename=<escaped>:wrap_unicode=true` 输出 H.264 `yuv420p` `+faststart` MP4；显式 `-map 0:<videoIndex>`，无音轨传 `-an`，有音轨显式 `-map 0:<audioIndex>` 并仅当 `source_video_mime == "video/mp4"` 且该选中音轨编码为 `aac` 时流拷贝（`-c:a copy`），其余重编码 AAC `128k`
- 完成阶段复核音轨存在性一致与双向帧率容差时长约束，产出 `VideoOverlayTextOutputParams` JSON（含去重实际解析字体列表与首条单行 `<= 60` 字符摘要），归档后缀固定为 `-text`

## `video_overlay_watermark` 操作契约

- 输入固定为双槽位：`slot 0` 为 `role = "source"`、`kind = "video"`（源视频），`slot 1` 为 `role = "watermark"`、`kind = "image"`（水印图片）
- `VideoWatermarkParams` 在纯内存中校验 `source_duration_ms >= 100`、`scale_pct`（`5..100`）、`opacity_pct`（`10..100`）、`position_x_permille` / `position_y_permille`（`0..1000`）、有效水印宽高及归一化图片 MIME 闭集（`image/png`、`image/jpeg`、`image/gif`）；任一业务参数不合法统一返回 `CodeVideoWatermarkInvalidParams`（通用输入结构检查沿用队列既有错误码）
- `ffprobe` 共享流探测额外读取音频流编码 `codec_name` 与有效 `sample_aspect_ratio`（90°/270° 旋转时同步交换宽高与 SAR 分子分母）；非方形像素源先经 `scale=<squareW>:<squareH>:flags=lanczos,setsar=1` 归一化为 `1:1` 方形像素再做偶数补边；`image/jpeg` 水印经 `platform.ReadJPEGEXIFOrientation` 解析 EXIF Orientation `5..8` 并交换显示宽高以对齐 FFmpeg 自动旋转解码
- 几何公式以偶数输出分辨率 `outW × outH` 与扶正水印显示分辨率为输入，按视频宽度百分比计算缩放并施加视频高度上限钳制（渲染尺寸钳制在 `[1, outW] × [1, outH]`），偏移按可移动空间千分比 `round((outW - wmW) * position_x_permille / 1000)` 计算；滤镜链执行 `[1:v]trim=end_frame=1,format=rgba,premultiply=inplace=1,scale=<wmW>:<wmH>:flags=lanczos,unpremultiply=inplace=1,colorchannelmixer=aa=<opacity>[wm]` 与 `overlay=<offsetX>:<offsetY>:eof_action=repeat:format=yuv444[out]`，固定取 GIF 首帧、消除透明黑底暗边并保留奇数像素偏移；视频统一编码 H.264 `yuv420p` `+faststart` MP4，MP4+AAC 源无损 `-c:a copy`，其余含音频源转 AAC `128k`，无音轨 `-an`
- 结果复核输出视频就绪、宽高匹配 `outW × outH`、音轨存在性与源视频一致及双向帧率容差时长校验；产出 `VideoWatermarkOutputParams` JSON（记录方形化显示尺寸与 EXIF 扶正水印尺寸），归档后缀固定为 `-watermark`

## 错误码与验证

稳定错误码定义于 [types.go](types.go)：`ffmpeg_not_found`、`video_trim_invalid_range`、`video_trim_too_short`、`video_trim_full_range_unchanged`、`audio_fade_invalid_params`、`audio_fade_source_too_short`、`audio_fade_too_short`、`audio_fade_overlap`、`audio_fade_unchanged`、`video_speed_invalid_params`、`video_speed_unchanged`、`video_speed_reverse_too_long`、`video_speed_reverse_memory_limit`、`video_speed_output_too_short`、`video_mux_invalid_params`、`video_mux_invalid_offset`、`video_mux_output_too_short`、`video_mux_source_no_audio`、`video_mux_silent_output`、`video_overlay_text_invalid_params`、`video_overlay_text_empty_text`、`video_overlay_text_invalid_range`、`video_overlay_text_font_unavailable`、`video_overlay_text_filter_unavailable`、`video_watermark_invalid_params`、`local_transcode_failed`、`local_transcode_interrupted`、`local_job_not_found`、`local_job_state_conflict`，由前端统一错误映射层本地化渲染，不向 UI 透出裸 FFmpeg stderr

- 单域契约与真实 FFmpeg 验证：`CGO_ENABLED=0 go test ./internal/mediajob`
- 并发安全验证：`CGO_ENABLED=1 go test -race ./internal/mediajob`
- 跨平台构建核查：`GOOS=windows CGO_ENABLED=0 go test -c ./internal/mediajob -o /dev/null`
- 无头装配与桌面退出保护见 [internal/app/media_jobs_test.go](../app/media_jobs_test.go)、[internal/app/audio_fade_test.go](../app/audio_fade_test.go)、[internal/app/video_speed_test.go](../app/video_speed_test.go)、[internal/app/video_mux_audio_test.go](../app/video_mux_audio_test.go)、[internal/app/video_overlay_watermark_test.go](../app/video_overlay_watermark_test.go) 与 [desktop_media_jobs_test.go](../../desktop_media_jobs_test.go)

## 扩展新操作

接入新的本地 FFmpeg 操作时，在 [internal/mediajob](doc.go) 注册新 `OperationSpec`、在 [internal/node](../node/README.md) 补齐冻结自动命名模板、在 `internal/app` 与 `bindings.go` 增薄强类型提交入口、在前端 `src/lib/localMediaJobs.ts` 与 `mediaViewerDerivation.tsx` 登记本地化文案与参数渲染即可，不修改队列调度引擎或顶栏 `TaskListPopover`
