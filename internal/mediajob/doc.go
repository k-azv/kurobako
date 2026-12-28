// Package mediajob 提供独立于后台任务队列的纯本地 FFmpeg 执行器与只读媒体探测工具
//
// 核心不变量：
//   - 仅依赖 asset 与 platform，不包含任务调度队列、SQLite 持久化、退出屏障或资产占用检查；所有异步调度、恢复、取消、重试与原子衍生落盘统一由 internal/generation 与 internal/app 装配层承接
//   - 六个内置操作（video_trim、audio_fade、video_speed、video_mux_audio、video_overlay_text 与 video_overlay_watermark）均为纯 Executor 执行单元（BuiltinExecutors、LookupExecutor）：Validate 在纯内存中校验输入并输出规范化 ParamsJSON，BuildPlan/Execute 仅凭持久化参数 JSON 与冻结输入路径确定性重建执行计划，Finalize 复核输出媒体并生成衍生参数
//   - ProbeVideoAudio 与 ListOverlayFonts 为独立无状态只读工具
//
// 公开业务入口集中在 BuiltinExecutors、LookupExecutor、Executor.Execute、ProbeVideoAudio 与 ListOverlayFonts
package mediajob
