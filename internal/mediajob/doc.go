// Package mediajob 管理纯内存的本地 FFmpeg 后台转码任务队列与注册制转码操作执行器
//
// 核心不变量：
//   - 与云端 AI 生成引擎（internal/generation）完全平行独立，仅依赖 asset 与 platform，不锁定源画布节点、不写入 SQLite 任务表
//   - 严格遵守单向锁序 Store.WithWrite -> mediajob.mu；持有内部互斥锁期间严禁调用任何 SQLite、asset 查询或 OutputCommitter 回调
//   - 单任务临时工作目录隔离于 <TempRoot>/<jobID>/；未提交 *asset.PreparedMedia 与临时目录所有权由 worker 独占，并在 defer 中统一先释放媒体再删目录，完成后才关闭 done 通道
//   - 归档提交经 CommitDerivedOutputRequest.BeforeTransaction 紧邻写事务原子仲裁：回调返回前响应取消/中断并释放未提交受管媒体，返回 nil 后置 committing=true，并发取消等待事务真实结果收敛为 succeeded 或 failed
//   - 活跃任务（queued/running/archiving）经 asset.UsageChecker 将全部输入素材报告为 Tier 1 硬阻塞（local_media_job_input），单项目内存中最多保留 50 条终态记录
//   - 所有转码工具通过 OperationSpec 注册接入（内置操作为 video_trim、audio_fade、video_speed、video_mux_audio、video_overlay_text 与 video_overlay_watermark），队列调度引擎自身不包含任何具体工具条件分支
//
// 公开业务入口集中在 Service（Enqueue、EnqueueWithCommit、ProbeVideoAudio、ListOverlayFonts、ListProjectJobs、CancelJob、AssetUsages、ActiveCount、HasActiveProjectJobs、ClearProject、CleanupTempRoot、PauseForQuit、ResumeFromQuit、Close）
package mediajob
