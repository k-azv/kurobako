# asset

管理底层 `Blob`、项目逻辑素材、单跳生成元数据、衍生来源与两级删除，公开契约见 [service.go](service.go)、[archive.go](archive.go)、[pending.go](pending.go)、[derivation.go](derivation.go)、[deletion.go](deletion.go)、[blob.go](blob.go)、[extract_frame.go](extract_frame.go)、[duplicate.go](duplicate.go)、[export.go](export.go) 与 [batch_export.go](batch_export.go)

## 数据模型

`Migrations()` 版本 2 创建 `blobs`、`project_assets`（含 `pending`/`ready`/`failed` 状态与 `project`/`internal` 可见性约束）、`asset_metadata`、`asset_metadata_inputs`、`asset_derivations` 与 `asset_derivation_inputs`，版本 8 增加 `project_assets_status` 部分索引

`Blob` 保存不可变媒体字节流与受管相对路径，不归属单个项目；`ProjectAsset` 保存项目归属、可见性（`visibility` 默认 `'project'`，仅供单次生成流程使用的临时引导素材设为 `'internal'`）、名称与文本正文或 `blob_id`，同一 `blob_id` 可由多个素材显式持有。`ListProjectAssets`、`CountProjectMediaAssets`、`FirstProjectCovers` 与 `ReuseBlobInProjectStatements` 仅匹配 `visibility='project'`，避免 `'internal'` 素材出现在本项目素材列表/计数/封面或被导入复用劫持；`GetAsset`/`GetAssets`/`GetAssetSummaries`/`GetMediaPreviews` 按 ID 直读仍返回 `'internal'` 素材，文本经 `CreateText`、`GetAsset` 与 `EditText` 管理；媒体地址由当前进程的 `platform.MediaServer` 计算，不持久化访问 token

`ReuseBlobInProjectStatements` 供跨模块单事务登记或复用同一 `blob_id` 的素材，`GetBlobs` 去重后按有界批次读取且不返回缺失标识，`GetAssetRecords` 按有界批次只读 `project_assets` 核心字段与正文（不查 `blobs`、不依赖 `MediaServer`）。`BeginPendingUpload` 在写锁内插入 `pending` 素材并登记活跃状态；`CompletePendingUpload` 以唯一认领阻止并发提交，成功后单事务写入 `blobs` 并把素材置为 `ready`，失败置为 `failed`；`FailPendingUpload` 标记占位为失败，后续由 `DeleteAsset` 或启动期 `CleanupIncompleteArchives` 清理。素材变化在提交后发布 `AssetResource`

就绪态本项目素材写入（`ImportImageFile`、`ImportAudioFile`、`ImportMediaFile`、`CreateText`、`EditText`、`ReuseBlobInProject` 实际新建素材、`CompletePendingUpload` 成功转 `ready` 与就绪素材删除）在提交事务内显式追加一次所属项目 `updated_at` 更新；`BeginPendingUpload`、`FailPendingUpload`、失败提交、复用已有素材、`pending`/`failed` 素材删除与项目级联清理保持原时间。`CreateTextStatements`、`EditTextStatements`、`ReuseBlobInProjectStatements` 等语句构造器只返回素材业务语句，由实际提交入口按上述语义追加一次项目时间更新

`CloneProjectStatements` 为目标项目生成就绪素材（保留 `visibility`）、单跳生成元数据与衍生来源语句并返回源/目标素材 ID 映射：只复制 `ready` 素材，跳过 `pending`/`failed`，克隆后就绪素材保持源 ID 相对顺序；文本携带正文，媒体共享 `blob_id`；元数据与衍生输入均保留 `removed` 与 detached 的空 `input_asset_id`，非空输入须能映射，否则返回错误。该入口只构造语句，不执行写入或发布通知，由项目复制事务与目标项目记录一并提交

## 媒体归档

`ImportImageFile` 与 `MediaUploadHandler` 流式接收本地图片与回环 HTTP 上传：写受管目录的 `*.tmp`，用 `image.DecodeConfig` 校验 PNG、JPEG、GIF 尺寸（单边上限 16384 像素、总像素上限 100000000），完整解码并核对声明 MIME，`Sync` 后原子重命名，最后提交 SQLite

`ImportAudioFile` 对称限定 `requiredKind = "audio"`，在提交入库前拦截图片、视频及伪装扩展名并返回 `media_type_mismatch`，绝不将非音频写入 `project_assets`

`ImportMediaFile` 支持图片与 MP4、WebM 视频及 WAV、MP3、OGG、FLAC 音频；音视频经 `ffprobe` 探测容器、流类型、尺寸、时长与旋转，按格式规则校验容器与编解码器，再以 `ffmpeg` 解码首 0.1 秒；失败即拒绝，运行环境必须提供两者。`duration_ms`（容器总时长）、`video_duration_ms`（首个非封面视频流有效时长：优先取流时长，WebM 无 `stream.duration` 时回退解析 `tags.DURATION` 并扣除正 `start_time`，缺失回退容器时长，非视频固定为 `0`）与 `fps` 保存在 `blobs`，未知帧率为 `0`；`Asset.EffectiveVideoDurationMS()` 优先返回正值 `video_duration_ms` 并在缺失时回退 `duration_ms`

`PrepareBlobFromFile` 只落盘文件并返回 `Blob` 与插入语句，调用方用 `defer PreparedBlob.Cleanup` 登记清理、事务成功后 `Commit` 转移所有权。`PrepareMedia`/`PrepareMediaFromFile` 返回 `PreparedMedia`、插入语句与所有权入口，供调用方与 metadata、节点或任务合并事务；`SetAssetName` 与 `SetVisibility` 在提交前改写名称或可见性，`Release` 删除未提交文件，`OpenBlob` 提供读取流，`ResolveBlobPath` 按 `blob_id` 只读解析受管文件路径（复用路径越界守卫，供 [mediajob](../mediajob/README.md) 的 FFmpeg 直接读取而无需拷贝大视频）。归档或数据库失败时删除临时与已重命名文件，提交成功后才发布 `created`

空文件、解码失败、尺寸或格式不支持、声明 MIME 不符，以及工具正常退出且诊断明确指向输入损坏时归入 `ErrInvalidMedia`；信号终止、工具缺失、权限/IO 失败、取消、探测 JSON 异常与不明非零退出保留工具故障分类，`ffmpeg` 只接受可解析且非负的 `out_time_us`。generation 依据 `errors.Is(err, asset.ErrInvalidMedia)` 把确定损坏产出归入 `failed`，其余归属见 [generation](../generation/README.md#成果归档)。读取在 `Store.WithRead` 内按 `blob_id` 有界批查，单条与列表保留缺失 Blob 的零值字段，预览省略无 Blob 素材；`RegisterMediaOrigin` 登记前端 origin

## 视频单帧提取

`PrepareVideoFrameMedia(ctx, projectID, sourceBlobID, mode, timestampMS, sourceDurationMS)` 对受管视频 Blob 同步抽取单帧无损 `image/png`，返回尚未提交的 `PreparedMedia` 与相对播放起点的 `VideoFrameExtractResult.TimestampMS`；调用方须持有 `PreparedMedia` 并在事务提交后 `Commit`（失败用 `Release` 清理）。`mode` 仅接受 `first`、`current` 与 `last`（非法值返回 `invalid_video_frame_mode`），负时间戳返回 `invalid_video_frame_timestamp`，非视频 Blob 返回 `invalid_media_kind`

三条路径统一使用 `-map 0:V:0` 选择首个非封面可播放视频流并保留 FFmpeg 默认自动旋转，输出经 `PrepareMedia(..., "image/png", ..., "image")` 完成 PNG 解码、单边 16384 像素与总像素 100000000 上限校验及受管归档；单帧输出字节上限为 64 MiB（超限返回 `video_frame_output_too_large`），每次调用派生独立 15 秒硬超时并在系统临时目录创建独立工作目录，取消、超时或解码失败映射为 `video_frame_extract_canceled`、`video_frame_extract_timeout` 或 `ErrInvalidMedia` 结构化错误且不遗留临时文件

所有 FFmpeg 时间轴命令带 `-copyts` 并在 Go 侧扣除视频流（缺失时回退容器）`start_time`：`first` 提取首帧并记录 `timestamp_ms = 0`；`current` 将请求时间钳制至 `[0, duration_ms]`，按媒体包 PTS 选择满足 `PTS[i] <= t < PTS[i+1]` 的帧（早于首帧取首帧、末帧延续至片尾，优先经最近关键帧快进后按精确 `pts` 匹配，失败时回退时间过滤），记录实际抽出帧相对播放起点的毫秒 PTS；`last` 先经 `-sseof -1` 片尾窗口提取最后可解码帧，窗口无输出时回退全流，两条路径均以 `-copyts` 输出原始时间轴并记录一致的相对毫秒 PTS；容器无可用帧 PTS 时 `current` 回退钳制后的请求时间、`last` 回退 `duration_ms`

## 生成元数据

[prompt_tokens.go](prompt_tokens.go) 定义文本 token 与按 `slot_index` 绑定输入的引用 token（`-1` 为 detached），`fallback_label` 保存冻结名称快照

`RecordAssetMetadataStatements` 校验产出素材存在、输入与产出同项目、文本输入无 `blob_id` 且媒体输入 `blob_id` 一致；删除本项目素材时把对应输入标记 `removed` 并保留名称、类型、角色与槽位。`PreparedAssetMetadataStatements` 供成果归档事务使用；`GetAssetMetadata` 对无元数据素材返回 `(nil, nil)`，直接输入按 `slot_index` 升序返回

## 衍生来源元数据

`asset_derivations` 与 `asset_derivation_inputs`（见 [derivation.go](derivation.go)、[ADR 0016](../../docs/adr/0016-separate-local-derivation-provenance-from-ai-asset-metadata.md) 与 [ADR 0023](../../docs/adr/0023-unified-background-task-engine-and-node-based-image-edits.md)）记录非配方媒体衍生操作（当前为 `image_crop`、`image_annotate`、视频单帧提取 `video_extract_frame`、本地视频片段截取 `video_trim`、视频变速/倒放/往返循环 `video_speed`、音频淡入淡出 `audio_fade`、视频合入音轨 `video_mux_audio`、视频叠加标题与字幕 `video_overlay_text` 与视频叠加图片水印 `video_overlay_watermark`）的操作标识、参数 JSON 与单跳直接来源输入，与 AI 生成配方表物理分离（`image_inpaint` 与 `image_angle` 已改为标准节点化 **Generation Task**，产出写 `asset_metadata` 且 `HasMetadata = true`、`HasDerivation = false`）；`video_extract_frame` 由后端经 FFmpeg 同步抽帧产生，`video_trim`、`video_speed`、`audio_fade`、`video_mux_audio`、`video_overlay_text` 与 `video_overlay_watermark` 经 [generation](../generation/README.md) 本地执行通道调用 [mediajob](../mediajob/README.md) 纯执行器异步落盘产生（`video_mux_audio` 固定记录 `slot 0` 视频 `source` 与 `slot 1` 音频 `audio` 双输入，`video_overlay_watermark` 固定记录 `slot 0` 视频 `source` 与 `slot 1` 图片 `watermark` 双输入），上述操作均仅写衍生来源并保持 `HasMetadata = false`。`Asset` 与 `MediaPreview` 的 `HasMetadata` 严格仅表示存在 `asset_metadata`，`HasDerivation` 仅表示存在 `asset_derivations`，确保「保存提示词」、版本配置恢复与批量导出 AI 标识不误作用于衍生图

`PreparedAssetDerivationStatements` 校验产出与来源同项目、操作标识非空、参数为合法 JSON 对象、槽位序号不重复、输入 `role` 非空、文本输入无 `blob_id` 且媒体输入 `blob_id` 一致；`GetAssetDerivation` 对无衍生记录的素材返回 `(nil, nil)`，来源输入按 `slot_index` 升序返回

## 两级删除

`AssetUsage.Tier` 区分一级硬拦截与二级可断链引用：节点返回 `node_content` 与 `node_config`，生成返回未终结任务（含云端与本地衍生任务的 `generation_task_input`）与现存版本占用，`asset` 自身返回 `metadata_input`（AI 生成输入）与 `derivation_input`（衍生来源输入，含 `image_crop`、`image_annotate`、`video_extract_frame`、`video_trim`、`video_speed`、`audio_fade`、`video_mux_audio`、`video_overlay_text`、`video_overlay_watermark` 等所有衍生操作，位置形如 `derivation_input:<slot>:<role>`）。`DeleteProjectAsset` 在写锁内重新汇总：存在一级占用返回 `blocked_tier = 1`；仅二级占用时未确认返回 `blocked_tier = 2`，确认后出现预期产出之外的新成果返回 `scope_expanded = true` 与最新清单，确认断链时同事务更新 `asset_metadata_inputs` 与 `asset_derivation_inputs` 置 `removed = 1`、`input_asset_id = NULL`、`input_blob_id = NULL` 并对受影响产出发布 `updated`。`DeleteAsset` 被阻止时返回 `InUseError`；`DeleteProjectStatements` 返回删除语句与候选 Blob ID，提交后交给 `ReclaimUnreferencedBlobs` 复核。`RegisterBlobHolderChecker`、`RegisterUsageChecker` 与 `RegisterProjectChecker` 分别接入外部持有者、一级占用与项目存在性校验

## Blob 回收

三条回收路径统一按显式持有者判定：先查 `project_assets` 中的引用，再按注册顺序调用持有者检查器并按 `(scope, holder_id, project_id)` 去重；`DeleteProjectAsset` 排除当前素材自身，归零后删除 `blobs` 行

`DeleteProjectAsset` 在单事务内更新输入引用、删除素材并在无其他持有者时删除 `blobs`，`GetBlob` 缺行返回 `ErrBlobNotFound` 阻止提交；提交后尽力删除受管文件与缩略图缓存，忽略 `fs.ErrNotExist`，其他错误记录 `asset: remove managed blob`；退出写作用域后发布 `deleted` 与受影响产出的 `updated`

`ReclaimUnreferencedBlobs` 去重后逐项查询，跳过缺失行，对无持有者标识以单次事务删除；查询或检查错误中止整批，事务失败不进入文件清理，退出写作用域后仅清理已提交路径。`ReclaimUnreferencedInternalAssets` 在调用方 `Store.WithWrite` 内、引用移除事务提交后复核 `AssetUsages`（含一级与二级占用），仅当无任何占用时原子删除 `'internal'` 素材及归零 `blobs` 并在事务成功后清理受管文件，供 `DeleteProjectAsset`（级联清理输入引用后）、节点配置更新/覆写与节点删除路径调用。项目删除在项目外层写作用域内调用；`library` 单项删除发布 `library/deleted` 后调用并向上返回回收错误

`CleanupIncompleteArchives` 第一阶段单事务清理非活跃 `pending`/`failed` 素材并删除无持有者的 `blobs` 行，第二阶段递归清理 `media.Root()` 下未受保护文件与 `*.tmp`，对快照外文件先检查活跃上传与归档保护再复核 `blobs` 表；文件删除仅忽略 `fs.ErrNotExist`，其他错误包装后立即停止遍历。应用装配在注册资源库持有者后、设置上传处理器与绑定前调用，错误中止启动

## 文本写时分离与导出

`EditTextStatements` 在写锁内检查占用：仅当请求节点独占 `current_asset_id` 时原地更新 `text_body`，否则分配新的 `asset_id`。`ExportAssetToFile`/`ExportBlobToFile` 写临时文件、复制后 `Sync` 并核对大小，成功后才 `os.Rename` 替换；失败保留已有目标，目标不得指向受管文件自身

批量目录导出原语见 [batch_export.go](batch_export.go)：`CanonicalExtension` 按规范化 MIME（缺失回退源路径扩展名及类型默认）确定真实扩展名（文本固定 `.md`）；`SanitizeExportFileName` 剥离匹配扩展名、替换非法与控制字符、去除首尾空白与点、为 Windows 保留设备名前加 `_` 并在 192 字节 UTF-8 rune 边界内截断；`ValidateExportTargetDir` 在写探针之前对目标与 `media.Root()` 做绝对路径及符号链接解析，凡落入受管根目录即 fail-closed 返回 `export_target_invalid`；`ExportMediaToDirectory`/`ExportTextToDirectory` 以 `os.OpenRoot` 打开受管源、按 64 KiB 分块可取消写入临时文件并 `Sync` 校验大小后通过 `os.Link`（不支持硬链时回退 `O_CREATE|O_EXCL`）按 ` (2)`、` (3)`… 原子不覆盖落盘，取消或失败仅清理自身临时/占位文件；`MediaPreviewURLs` 复用 `media.URL`/`ThumbnailURL` 供只读候选查询直接组装预览地址

验证：`CGO_ENABLED=0 go test ./internal/asset`

`New(store, changes, media)` 接入共享通知器与回环媒体服务，持久化成功后发布 `platform.AssetResource` 通知
