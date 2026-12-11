# asset

管理底层 `Blob`、项目逻辑素材、单跳生成元数据及两级删除保护，源码职责与公开契约分别见 [service.go](service.go)（核心类型、迁移、查询与预览）、[archive.go](archive.go)（本地导入、HTTP 上传与归档）、[probe.go](probe.go)（`ffprobe`/`ffmpeg` 探测与容器校验）、[export.go](export.go)（受管素材导出）、[blob.go](blob.go)（`Blob` 读取与回收）、[metadata.go](metadata.go)（生成元数据）、[deletion.go](deletion.go)（两级删除）、[prepared.go](prepared.go)（待提交媒体归档）与 [text.go](text.go)（文本写时分离）

## 数据模型

`Migrations()` 版本 2 创建 `blobs`、`project_assets`（含 `status` 列与状态约束）、`asset_metadata` 与 `asset_metadata_inputs`，版本 8 创建 `project_assets_status` 部分索引以将 `project_assets` 状态演进显式体现在迁移版本号中

`Blob` 保存不可变媒体字节流的技术规格与受管相对路径，不归属单个项目。`ProjectAsset` 保存项目归属、名称、文本正文或 `blob_id`。同一 `blob_id` 可由多个项目素材显式持有

`Asset` 返回 `blob_id`、技术规格、当前进程的 `media_url`、可选的 `thumbnail_url` 与 `has_metadata`。`MediaPreview` 同步返回可选的 `thumbnail_url` 与 `has_metadata`，供缩略图预览与节点右键菜单判断是否提供「生成信息」入口

`ListProjectAssets` 仅返回 `status='ready'` 的图片、视频和音频素材，不包含文本及尚未完成或已失败的上传占位。文本正文通过 `CreateText`、`GetAsset` 与 `EditText` 管理，单条上传状态查询经 `GetAsset` 完成

`ReuseBlobInProject` 在写锁内查找同项目已有的 `blob_id` 逻辑素材；不存在时新建 `ProjectAsset` 并复用同一受管文件。`GetBlob` 读取底层媒体记录

`GetBlobs` 对传入的 `blob_id` 去重后按有界批次读取底层记录，返回以 `blob_id` 为键、包含当前 `media_url` 的映射；不存在的标识不出现在结果中。`EnsureProjectExists` 向资源库等模块暴露项目存在性校验

`ReuseBlobInProjectStatements` 供跨模块单事务调用，必须在 `Store.WithWrite` 内执行；已有同项目 `blob_id` 逻辑素材时返回该素材与 `nil` 语句，否则返回新素材与 `project_assets` 插入语句。`ReuseBlobInProject` 复用该实现

## 媒体归档

`ImportImageFile` 仅接受图片，从本地路径流式读取；`MediaUploadHandler` 回环 HTTP 上传端点流式接收剪贴板和拖拽文件。两者共用同一归档流程：先写入受管目录内的 `*.tmp` 文件，使用 `image.DecodeConfig` 读取 PNG、JPEG、GIF 的尺寸；单边超过 16384 像素或总像素超过 100000000 时直接拒绝。通过尺寸检查后回到文件开头执行完整 `image.Decode`，再核对声明的 MIME 类型，随后 `Sync`、关闭并原子重命名为 `<blob_id><ext>`，最后提交 SQLite 记录

`ImportMediaFile` 支持图片及 MP4、WebM 视频和 WAV、MP3、OGG、FLAC 音频（`audio/x-flac` 归并为 `audio/flac`），共用回环流式上传的归档流程。音视频在临时文件写完后通过系统 `ffprobe` 探测容器、流类型、视频宽高及正数时长，忽略 `attached_pic` 封面流，并按 90°/270° 旋转信息交换显示宽高。视频帧率优先读取 `avg_frame_rate`，缺失或无效时回退 `r_frame_rate`，支持整数及 `30000/1001` 形式的分数帧率；无法得到正数帧率时保留未知值。MP4 要求 `major_brand` 不是 QuickTime、3GP 或 M4A/M4B/M4P；WebM 要求源文件名扩展名为 `.webm`、EBML `DocType` 为 `webm`，且全部音视频流使用 VP8、VP9、AV1、Opus 或 Vorbis。随后使用 `ffmpeg` 实际解码首 0.1 秒，要求产生有效媒体帧，探测、容器校验或解码失败时拒绝归档；运行环境需要提供 `ffprobe` 和 `ffmpeg`。`duration_ms` 与 `fps` 保存于 `blobs`，素材与预览查询返回时长和帧率，未知帧率的值为 `0`

`PrepareBlobFromFile` 复用同一临时文件、探测、`Sync` 与原子重命名流程，只把物理文件落盘为 `<blob_id><ext>` 并返回 `Blob` 与 `INSERT INTO blobs` 语句，不写 `project_assets`。调用方通过 `defer PreparedBlob.Cleanup` 登记清理，在事务成功后调用 `PreparedBlob.Commit` 将文件所有权转移给已提交的 Blob，此后的 `Cleanup` 保留文件

受管文件名使用随机 `blob_id` 加扩展名。`ImportImageFile`、`ImportMediaFile` 与 `MediaUploadHandler` 在同一事务内插入 `blobs` 与 `project_assets`；`PrepareBlobFromFile` 仅返回 `blobs` 插入语句，由 `library` 等调用方在同一事务内连同自身持有者记录一并提交。归档或数据库写入失败时删除临时文件和已重命名文件，不发布素材变化。数据库记录成功后才发布 `platform.AssetResource` 的 `created` 变化

`PrepareMedia` 从上传流程提取同一套临时文件、格式探测、尺寸/容器校验、`Sync`、关闭与原子重命名逻辑，返回尚未提交的 `PreparedMedia`、插入语句和受管文件所有权入口。调用方可以将其插入语句与 metadata、节点和任务语句放入同一事务。`SetAssetName` 在事务提交前替换 `PreparedMedia.Asset.Name` 并同步重写 `project_assets` 插入语句参数。`PrepareMediaFromFile` 从本地路径打开文件并复用同一入口。`PreparedMedia.Release` 幂等删除本次尚未提交的受管文件；事务提交成功后由 `PreparedMedia.Commit` 转移所有权，使文件继续由受管目录持有且不再由本次释放回收。`OpenBlob` 为生成驱动提供受管文件读取流，不暴露访问 token

完整复制后的空文件、图片头或像素解码失败、图片尺寸或格式不支持、声明 MIME 与实际类型不符，以及 `ffprobe`/`ffmpeg` 正常退出且诊断明确指向输入损坏时使用 `ErrInvalidMedia` 分类。信号终止、工具不存在、子进程启动或运行中的权限/IO 失败、上下文取消、探测 JSON 异常、泛化解码诊断、非法或缺失 ffmpeg 进度输出及不明非零退出保留工具故障分类

`ffmpeg` 成功退出后只接受可解析且非负的 `out_time_us`：正进度确认已解码，完整结束且明确为零进度判为空输出，`N/A`、乱码、负值或缺少有效进度按工具协议错误处理。generation 任务引擎依据 `errors.Is(err, asset.ErrInvalidMedia)` 将确定损坏产出归入 `failed`；其余错误是否进入 `failed` 或 `uncertain` 由 [generation](../generation/README.md#成果归档) 的任务状态契约维护

`GetAsset`、`GetAssets` 与 `ListProjectAssets` 根据 `relative_path` 通过 `platform.MediaServer.URL` 与 `ThumbnailURL` 计算当前进程的 `media_url` 与 `thumbnail_url`，不持久化访问 token。`GetAsset`、`GetAssets`、`ListProjectAssets` 与 `GetMediaPreviews` 在 `Store.WithRead` 内读取 `project_assets`，再按 `blob_id` 有界批查 `blobs` 并按原顺序组装；单条与列表读取保留缺失 Blob 的零值字段，预览读取省略没有 Blob 的素材。`GetMediaPreviews` 按 `asset_id` 批量查询本体表，返回非文本受管素材的轻量媒体信息；`Preview` 从已读取的素材返回同一结构，文本或无受管文件的素材返回 `nil`。`GetAssetSummaries` 批量返回 `id`、`project_id` 与 `kind`，供节点恢复校验存活素材，缺失标识不出现在结果中

`RegisterMediaOrigin` 将当前前端 origin 交给 `platform.MediaServer` 登记，使已授权来源可以跨源读取受管媒体并为共用查看器中的 Wavesurfer 提供 CORS 响应头

## 生成元数据

[prompt_tokens.go](prompt_tokens.go) 定义归档侧的结构化提示词 token：文本 token 与绑定容器 `slot_index` 的引用 token（`-1` 表示 detached），`fallback_label` 保存冻结时的可读名称快照；提供编解码、克隆与值相等比较

`RecordAssetMetadataStatements` 校验产出素材存在、直接输入与产出属于同一项目，并校验文本输入无 `blob_id`、媒体输入 `blob_id` 与素材记录一致。`asset_metadata_inputs.name` 保存归档时的真实素材名称（文本输入为空），提示词引用 token 通过 `slot_index` 绑定对应输入；删除本项目素材时对应输入标记 `removed` 并保留名称、类型、角色与槽位，供查看器渲染失效引用标签。`PreparedAssetMetadataStatements` 接受尚未插入的 `Asset`，用于成果归档事务。返回的 `asset_metadata` 与 `asset_metadata_inputs` 插入语句由调用方放入同一事务

`RecordAssetMetadata` 在写锁内提交上述语句并发布素材更新。`GetAssetMetadata` 对存在但无元数据的素材返回 `(nil, nil)`，对不存在的素材返回错误；直接输入按 `slot_index` 升序返回

## 两级删除

`AssetUsage.Tier` 区分一级硬拦截与二级可断链引用。节点模块返回 `node_content` 与 `node_config`，生成模块返回未终结任务的 `generation_task_input` 与现存版本的 `generation_version_output`，`asset` 自身在只读作用域内按输出素材 ID 批查 `asset_metadata` 与 `project_assets`，返回 `metadata_input` 并把槽位与角色编码在 `location`，同时提供产出素材标识与名称

`DeleteProjectAsset` 在 `Store.WithWrite` 内重新汇总占用。存在一级占用时返回 `blocked_tier = 1`。仅存在二级占用时，未确认返回 `blocked_tier = 2`；确认后若出现未包含在预期产出标识中的新成果，返回 `scope_expanded = true` 与最新清单

`DeleteAsset` 封装未确认删除，被阻止时返回 `InUseError`

`DeleteProjectStatements` 返回项目素材删除语句及候选 Blob ID。项目删除提交后，应用装配的删除策略把候选 ID 交给 `ReclaimUnreferencedBlobs` 复核并回收

`RegisterBlobHolderChecker` 接入资源库等外部持有者。`RegisterUsageChecker` 接入节点等一级占用来源。`RegisterProjectChecker` 接入项目存在性校验并在写锁作用域内拒绝写入已删除或不存在的项目

## Blob 回收

`DeleteProjectAsset`、`ReclaimUnreferencedBlobs` 与 `CleanupIncompleteArchives` 统一按显式持有者判定回收条件：先查询 `project_assets` 中指向该 `Blob` 的素材记录，再按注册顺序调用 `RegisterBlobHolderChecker` 注册的检查器，按 `(scope, holder_id, project_id)` 去重；`DeleteProjectAsset` 在判定时排除当前正在删除的素材自身。归零删除通过参数化 `DELETE FROM blobs WHERE id=?` 完成

`DeleteProjectAsset` 与 `ReclaimUnreferencedBlobs` 在事务已提交后尽力删除受管文件及其关联缩略图缓存文件（`platform.ThumbnailPaths`），忽略 `fs.ErrNotExist`，其他错误记录为 `asset: remove managed blob` 的 zerolog JSON 事件，并带 `context`、`path` 与 `error` 字段。`DeleteProjectAsset` 仅在 `relative_path` 非空时尝试删除文件；`ReclaimUnreferencedBlobs` 对空 `relative_path` 也按受管根目录执行删除尝试。`CleanupIncompleteArchives` 使用独立的递归目录扫描，保留存活 Blob 对应的缩略图缓存文件并清理孤立缩略图，在文件删除失败时向上返回错误

`DeleteProjectAsset` 在同一个 `Store.WithWrite` 与单次 `store.Transaction` 内完成确认删除：更新 `asset_metadata_inputs` 的 `removed`、`input_asset_id` 与 `input_blob_id`，删除 `project_assets`，并在 `blob_id` 非空时调用 `GetBlob`，排除当前素材自身的持有记录后仍无其他显式持有者时追加 `blobs` 删除语句。`GetBlob` 找不到对应行时返回 `ErrBlobNotFound`，阻止事务提交。事务提交后仍在同一写作用域内尽力删除受管文件；退出写作用域后先发布该素材的 `deleted`，再按受影响产出 ID 升序发布 `updated`

`ReclaimUnreferencedBlobs` 先跳过空串并按首次出现顺序去重。它在独立 `Store.WithWrite` 内逐项查询 `relative_path`，跳过已缺失的 `blobs` 行；对仍存在且无其他显式持有者的标识收集删除语句，并在有候选时以单次 `store.Transaction` 全部提交。查询、相对路径类型或持有者检查错误会中止整批，事务失败也不会进入文件清理。退出本次写作用域后，它仅对已提交删除的 `relative_path` 执行尽力式文件清理。项目删除提交后在项目外层写作用域内调用该入口；`library` 单项删除则在发布 `library/deleted` 后调用，并将回收错误向上返回

`CleanupIncompleteArchives` 第一阶段在 `Store.WithWrite` 内清理非活跃的 `pending`/`failed` 素材行，并按 `id` 升序扫描全部 `blobs`，跳过活跃上传与进行中归档关联的 `blob_id` 且在显式持有者归零后收集删除语句，并在有候选时以单次事务提交。退出写作用域后，第二阶段无条件重新查询存活 `blobs.relative_path`，再递归遍历 `media.Root()` 删除未受保护的文件与中断留下的 `*.tmp`；对不在初始快照中的文件（及缩略图对应的源文件）先检查内存活跃上传及普通归档保护路径再复核 `blobs` 表，防止并发上传或媒体导入在临时文件创建或刚提交注销时被误删。文件删除仅忽略 `fs.ErrNotExist`；其他错误返回 `asset: remove orphaned media file ...` 包装并立即停止遍历，已提交的第一阶段删行及此前已删除的文件保持生效

应用装配在注册资源库 `BlobHolderChecker` 后、设置上传处理器与绑定前调用 `CleanupIncompleteArchives`；清理错误中止启动

## 文本写时分离

`EditTextStatements` 在写锁作用域内检查全部占用。仅当请求节点独占 `current_asset_id` 时原地更新 `text_body`；存在配置、生成元数据或其他引用时分配新的 `asset_id`。节点模块把文本语句与节点关联更新放入同一事务提交

## 导出

`ExportAssetToFile` 在目标目录创建临时文件，从受管文件复制后执行 `Sync`、关闭并核对大小，全部成功后再通过 `os.Rename` 替换目标路径；复制或写入失败时保留已有目标文件，目标不得指向受管文件自身

`ExportBlobToFile` 与 `ExportAssetToFile` 共用同一受管路径导出流程，从底层 `Blob` 的受管相对路径导出，不要求存在项目素材记录

验证：`CGO_ENABLED=0 go test ./internal/asset`

测试覆盖媒体归档、共享 Blob 生命周期、启动清理、元数据读写、跨项目拒绝、两级删除、写锁内范围扩大、文本写时分离，以及三条回收路径的持有者判定、事务原子回滚、缺失 Blob 行、空或不可删除受管路径与日志记录

`New(store, changes, media)` 接入应用共享通知器与回环媒体服务，素材创建、编辑、元数据和删除持久化成功后发布 `platform.AssetResource` 通知
