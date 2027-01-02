# mediajob

提供纯本地 FFmpeg 衍生操作执行器（`Executor`）、共享流探测（`ProbeVideoAudio`）与系统字体目录发现（`ListOverlayFonts`），公开契约见 [doc.go](doc.go)、[types.go](types.go)、[executor.go](executor.go)、[video_trim.go](video_trim.go)、[audio_fade.go](audio_fade.go)、[video_speed.go](video_speed.go)、[video_mux_audio.go](video_mux_audio.go)、[overlay_fonts.go](overlay_fonts.go)、[video_overlay_text.go](video_overlay_text.go)、[video_overlay_watermark.go](video_overlay_watermark.go) 与 [process.go](process.go)

## 职责与依赖边界

- 纯执行器仅承担单次校验、执行与产物组装；持久化、调度、并发控制、取消、重试与崩溃恢复统一由 [generation](../generation/README.md) 本地执行通道承担，在 [internal/app](../app/local_media.go) 注册接入
- 仅依赖 [asset](../asset/README.md) 与 [platform](../platform/README.md)，不导入 `generation`、`node`、`project`、`undo`、`locales` 或桌面 GUI 包
- `BuiltinExecutors()` 导出 6 个纯执行器：`OperationVideoTrim`（`"video_trim"`）、`OperationAudioFade`（`"audio_fade"`）、`OperationVideoSpeed`（`"video_speed"`）、`OperationVideoMuxAudio`（`"video_mux_audio"`）、`OperationVideoOverlayText`（`"video_overlay_text"`）与 `OperationVideoOverlayWatermark`（`"video_overlay_watermark"`）
- 每个执行器负责纯内存参数校验（`Validate`）、执行计划构造与 FFmpeg 调用（`Execute`）及产物复核与衍生参数组装（`Finalize`），业务参数校验不复制到 `internal/node`

## 进程控制与只读工具

- **FFmpeg 进度与进程树回收**：子进程附加 `-nostdin -progress pipe:1 -nostats` 解析 `out_time_us`（缺失回退 `out_time_ms`），进度 ratio 封顶 `0.99`；Unix/Linux/macOS 以独立进程组隔离 FFmpeg 并在取消时发 `SIGTERM`、宽限后 `SIGKILL`（见 [proc_unix.go](proc_unix.go)）；Windows 使用 Job Object / 进程树终止机制（见 [proc_windows.go](proc_windows.go)）
- **`ProbeVideoAudio(ctx, ffprobePath, path)`**：复用共享流探测跳过 `attached_pic` 封面流解析首个可播放视频流、音频流存在性与按 SAR 换算的方形像素显示尺寸（`DisplayWidth` / `DisplayHeight`），缺失 `ffprobe` 时返回 `CodeFFmpegNotFound`
- **`ListOverlayFonts(ctx)`**：无锁只读枚举系统字体目录：Linux 通过 `fc-list` 与 `fc-match` 按规范英文家族名去重并排序（默认推荐 CJK → 其余 CJK → 其余字体）；缺失 `fc-list`/`fc-match` 时安全返回空目录；非 Linux 平台（`overlay_fonts_other.go`）返回空目录

## 内置操作契约

### `video_trim`

- 输入固定为单个 `kind = "video"`、`role = "source"` 引用，`VideoTrimParams` 校验 `0 <= start_ms < end_ms <= source_duration_ms`、`source_duration_ms > 100`、`end_ms - start_ms >= 100` 且拒绝整段原片（`CodeVideoTrimFullRangeUnchanged`）
- 探测首个非封面可播放视频流与音频流，统一帧精确重编码输出标准 MP4（H.264 `yuv420p` + `faststart`）；自动旋转先于 `-vf` 偶数补边滤镜执行；有音频流时同步编码 AAC，无音频流时传 `-an`
- 产出 `VideoTrimOutputParams`（归档后缀 `-trim-<mm>m<ss>s<mmm>ms-<mm>m<ss>s<mmm>ms`）

### `audio_fade`

- 输入固定为单个 `kind = "audio"`、`role = "source"` 引用，`AudioFadeParams` 校验 `source_duration_ms >= 100`、非负时长、禁止双侧同时为 `0`、非零单侧 `>= 100` 及 `fade_in_ms + fade_out_ms <= source_duration_ms`
- `ffprobe` 跳过 `attached_pic` 选取首个可播放音频流并显式 `-map 0:<audioIndex> -vn`；滤镜使用线性 `tri` 曲线并保持源容器格式（`wav` → `pcm_s16le`、`mp3` → `libmp3lame -q:a 2`、`flac` → `flac`、`ogg` → `libvorbis` 或 `libopus`）
- 输出校验要求与有效音轨时长双向容差不超过 `min(250, max(50, effective_duration_ms / 2))` 毫秒；产出 `AudioFadeOutputParams`（归档后缀 `-fade-in<mm>m<ss>s<mmm>ms-out<mm>m<ss>s<mmm>ms`）

### `video_speed`

- 输入固定为单个 `kind = "video"`、`role = "source"` 引用，`VideoSpeedParams` 校验 `mode`（`"normal"` / `"reverse"` / `"ping_pong"`）、`audio_mode`（`"sync"` / `"mute"`）、`speed_percent`（`25..400`）与 `source_duration_ms > 0`；拒绝 `normal + 100`；`reverse` 与 `ping_pong` 校验源时长 `<= 60_000ms` 且按帧缓冲上限 `2 GiB` 校验
- `sync` 且源含音轨时按相对起始偏移对齐视频时间轴，再级联保调 `atempo` 与 `areverse` / 交错 `concat`；静音或无音轨显式 `-an`；产出 `VideoSpeedOutputParams`（归档后缀 `-speed-<pct>pct` / `-reverse-<pct>pct` / `-pingpong-<pct>pct`）

### `video_mux_audio`

- 输入固定为双槽位：`slot 0` 为 `role = "source"`、`kind = "video"`，`slot 1` 为 `role = "audio"`、`kind = "audio"`
- 校验模式闭集（`replace` / `mix`）、时长策略（`match_video` / `loop_audio` / `shortest`）、偏移区间与两轨音量；MP4 未截短画面时直接 `-c:v copy` 无损保留视频流与旋转元数据，否则重编码 H.264 `yuv420p`
- 音频统一重采样至 `48000 Hz` 立体声并编码 AAC `192k`；产出 `VideoMuxAudioOutputParams`（归档后缀 `-mux`）

### `video_overlay_text`

- 输入固定为单槽位 `slot 0`（`role = "source"`、`kind = "video"`）；校验 `source_duration_ms >= 100`、`1..50` 条定时文本、时间窗、`position_x_permille` / `position_y_permille`（`0..1000`，中心锚点）、字号 `2..15`、字重、6 色语义闭集、3 态衬底、不透明度 `20..100` 与 `font_family`
- 在受管工作目录内实跑 1 帧 `lavfi` 探针验证 `subtitles` + `wrap_unicode=true` 能力并校验 `fc-match` 字体命中；生成 ASS 字幕脚本（`6%` 安全边距、`WrapStyle: 0`、中心锚点 `{\an5\pos(x,y)}` 精确落位与独立 `Layer = i` 按列表序叠放）
- MP4 且选中音轨为 `aac` 时流拷贝（`-c:a copy`），其余含音频源编码 AAC `128k`；产出 `VideoOverlayTextOutputParams`（归档后缀 `-text`）

### `video_overlay_watermark`

- 输入固定为双槽位：`slot 0` 为 `role = "source"`、`kind = "video"`，`slot 1` 为 `role = "watermark"`、`kind = "image"`
- 校验 `source_duration_ms >= 100`、`scale_pct`（`5..100`）、`opacity_pct`（`10..100`）、`position_x_permille` / `position_y_permille`（`0..1000`）、水印尺寸及图片 MIME 闭集（`image/png`、`image/jpeg`、`image/gif`）
- 非方形像素源归一化为 `1:1` 方形像素；`image/jpeg` 解析 EXIF Orientation `5..8` 交换显示宽高；GIF 固定取首帧并预乘缩放消除黑边；产出 `VideoWatermarkOutputParams`（归档后缀 `-watermark`）

## 错误码与验证

稳定错误码定义于 [types.go](types.go)：`ffmpeg_not_found`、`video_trim_invalid_range`、`video_trim_too_short`、`video_trim_full_range_unchanged`、`audio_fade_invalid_params`、`audio_fade_source_too_short`、`audio_fade_too_short`、`audio_fade_overlap`、`audio_fade_unchanged`、`video_speed_invalid_params`、`video_speed_unchanged`、`video_speed_reverse_too_long`、`video_speed_reverse_memory_limit`、`video_speed_output_too_short`、`video_mux_invalid_params`、`video_mux_invalid_offset`、`video_mux_output_too_short`、`video_mux_source_no_audio`、`video_mux_silent_output`、`video_overlay_text_invalid_params`、`video_overlay_text_empty_text`、`video_overlay_text_invalid_range`、`video_overlay_text_font_unavailable`、`video_overlay_text_filter_unavailable`、`video_watermark_invalid_params`、`local_transcode_failed`

- 单域契约与真实 FFmpeg 验证：`CGO_ENABLED=0 go test ./internal/mediajob`
- 跨平台构建核查：`GOOS=windows CGO_ENABLED=0 go test -c ./internal/mediajob -o /dev/null`
- 统一任务引擎装配、重试与桌面退出保护见 [internal/app/local_media_retry_test.go](../app/local_media_retry_test.go)、[internal/app/media_jobs_test.go](../app/media_jobs_test.go) 与 [cmd/kurobako/desktop_media_jobs_test.go](../../cmd/kurobako/desktop_media_jobs_test.go)
