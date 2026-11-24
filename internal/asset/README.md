# asset

管理底层 `Blob`、项目逻辑素材、单跳生成元数据及两级删除保护，公开契约见 [service.go](service.go)、[blob.go](blob.go)、[metadata.go](metadata.go) 与 [deletion.go](deletion.go)

## 数据模型

`Migrations()` 版本 2 创建 `blobs`、`project_assets`、`asset_metadata` 与 `asset_metadata_inputs`

`Blob` 保存不可变媒体字节流的技术规格与受管相对路径，不归属单个项目。`ProjectAsset` 保存项目归属、名称、文本正文或 `blob_id`。同一 `blob_id` 可由多个项目素材显式持有

`Asset` 返回 `blob_id`、技术规格、当前进程的 `media_url` 与 `has_metadata`。`MediaPreview` 同步返回 `has_metadata`，供节点右键菜单判断是否提供「生成信息」入口

`ListProjectAssets` 返回图片、视频和音频素材，不包含文本。文本正文通过 `CreateText`、`GetAsset` 与 `EditText` 管理

`ReuseBlobInProject` 在写锁内查找同项目已有的 `blob_id` 逻辑素材；不存在时新建 `ProjectAsset` 并复用同一受管文件。`GetBlob` 读取底层媒体记录

`GetBlobs` 对传入的 `blob_id` 去重后批量读取底层记录，返回以 `blob_id` 为键、包含当前 `media_url` 的映射；不存在的标识不出现在结果中。`EnsureProjectExists` 向资源库等模块暴露项目存在性校验

`ReuseBlobInProjectStatements` 供跨模块单事务调用，必须在 `Store.WithWrite` 内执行；已有同项目 `blob_id` 逻辑素材时返回该素材与 `nil` 语句，否则返回新素材与 `project_assets` 插入语句。`ReuseBlobInProject` 复用该实现

## 媒体归档

`ImportImageFile` 仅接受图片，从本地路径流式读取；`MediaUploadHandler` 回环 HTTP 上传端点流式接收剪贴板和拖拽文件。两者共用同一归档流程：先写入受管目录内的 `*.tmp` 文件，使用 `image.DecodeConfig` 读取 PNG、JPEG、GIF 的尺寸；单边超过 16384 像素或总像素超过 100000000 时直接拒绝。通过尺寸检查后回到文件开头执行完整 `image.Decode`，再核对声明的 MIME 类型，随后 `Sync`、关闭并原子重命名为 `<blob_id><ext>`，最后提交 SQLite 记录

`ImportMediaFile` 支持图片及 MP4、WebM 视频和 WAV、MP3、OGG、FLAC 音频（`normalizeMediaMIME` 将 `audio/x-flac` 归并为 `audio/flac`），共用回环流式上传的归档流程。音视频在临时文件写完后通过系统 `ffprobe` 探测容器、流类型、视频宽高及正数时长，忽略 `attached_pic` 封面流，并按 90°/270° 旋转信息交换显示宽高。视频帧率优先读取 `avg_frame_rate`，缺失或无效时回退 `r_frame_rate`，支持整数及 `30000/1001` 形式的分数帧率；无法得到正数帧率时保留未知值。MP4 要求 `major_brand` 不是 QuickTime、3GP 或 M4A/M4B/M4P；WebM 要求源文件名扩展名为 `.webm`、EBML `DocType` 为 `webm`，且全部音视频流使用 VP8、VP9、AV1、Opus 或 Vorbis。随后使用 `ffmpeg` 实际解码首 0.1 秒，要求产生有效媒体帧，探测、容器校验或解码失败时拒绝归档；运行环境需要提供 `ffprobe` 和 `ffmpeg`。`duration_ms` 与 `fps` 保存于 `blobs`，素材与预览查询返回时长和帧率，未知帧率的值为 `0`

`PrepareBlobFromFile` 复用同一临时文件、探测、`Sync` 与原子重命名流程，只把物理文件落盘为 `<blob_id><ext>` 并返回 `Blob` 与 `INSERT INTO blobs` 语句，不写 `project_assets`。调用方通过 `defer PreparedBlob.Cleanup` 登记清理，在事务成功后调用 `PreparedBlob.Commit` 将文件所有权转移给已提交的 Blob，此后的 `Cleanup` 保留文件

受管文件名使用随机 `blob_id` 加扩展名。`ImportImageFile`、`ImportMediaFile` 与 `MediaUploadHandler` 在同一事务内插入 `blobs` 与 `project_assets`；`PrepareBlobFromFile` 仅返回 `blobs` 插入语句，由 `library` 等调用方在同一事务内连同自身持有者记录一并提交。归档或数据库写入失败时删除临时文件和已重命名文件，不发布素材变化。数据库记录成功后才发布 `platform.AssetResource` 的 `created` 变化

`PrepareMedia` 从上传流程提取同一套临时文件、格式探测、尺寸/容器校验、`Sync`、关闭与原子重命名逻辑，返回尚未提交的 `PreparedMedia`、插入语句和受管文件所有权入口。调用方可以将其插入语句与 metadata、节点和任务语句放入同一事务。`PreparedMedia.Release` 幂等删除本次尚未提交的受管文件；事务提交成功后由 `PreparedMedia.Commit` 转移所有权，使文件继续由受管目录持有且不再由本次释放回收。`OpenBlob` 为生成驱动提供受管文件读取流，不暴露访问 token

完整复制后的空文件、图片头或像素解码失败、图片尺寸或格式不支持、声明 MIME 与实际类型不符，以及 `ffprobe`/`ffmpeg` 正常退出且诊断明确指向输入损坏时使用 `ErrInvalidMedia` 分类。信号终止、工具不存在、子进程启动或运行中的权限/IO 失败、上下文取消、探测 JSON 异常、泛化解码诊断、非法或缺失 ffmpeg 进度输出及不明非零退出保留工具故障分类

`ffmpeg` 成功退出后只接受可解析且非负的 `out_time_us`：正进度确认已解码，完整结束且明确为零进度判为空输出，`N/A`、乱码、负值或缺少有效进度按工具协议错误处理。generation 任务引擎依据 `errors.Is(err, asset.ErrInvalidMedia)` 将确定损坏产出归入 `failed`；其余错误是否进入 `failed` 或 `uncertain` 由 [generation](../generation/README.md#成果归档) 的任务状态契约维护

`GetAsset` 与 `ListProjectAssets` 根据 `relative_path` 通过 `platform.MediaServer.URL` 计算当前进程的 `media_url`，不持久化访问 token。`GetMediaPreviews` 按 `asset_id` 批量查询本体表，返回非文本受管素材的轻量媒体信息；`Preview` 从已读取的素材返回同一结构，文本或无受管文件的素材返回 `nil`。`GetAssetSummaries` 批量返回 `id`、`project_id` 与 `kind`，供节点恢复校验存活素材，缺失标识不出现在结果中

`RegisterMediaOrigin` 将当前前端 origin 交给 `platform.MediaServer` 登记，使已授权来源可以跨源读取受管媒体并为共用查看器中的 Wavesurfer 提供 CORS 响应头

`CleanupIncompleteArchives` 在写锁内删除全部显式持有者归零的 `blobs` 行，再按剩余 `blobs.relative_path` 递归删除受管目录内未登记文件与中断留下的 `*.tmp`。应用在注册资源库 `BlobHolderChecker` 后、开放绑定前调用它

## 生成元数据

`RecordAssetMetadataStatements` 校验产出素材存在、直接输入与产出属于同一项目，并校验文本输入无 `blob_id`、媒体输入 `blob_id` 与素材记录一致。`PreparedAssetMetadataStatements` 接受尚未插入的 `Asset`，用于成果归档事务。返回的 `asset_metadata` 与 `asset_metadata_inputs` 插入语句由调用方放入同一事务

`RecordAssetMetadata` 在写锁内提交上述语句并发布素材更新。`GetAssetMetadata` 对存在但无元数据的素材返回 `(nil, nil)`，对不存在的素材返回错误；直接输入按 `slot_index` 升序返回

## 两级删除

`AssetUsage.Tier` 区分一级硬拦截与二级可断链引用。节点模块返回 `node_content` 与 `node_draft`，生成模块返回未终结任务的 `generation_task_input` 与现存版本的 `generation_version_output`，`asset` 自身返回 `metadata_input` 并把槽位与角色编码在 `location`，同时提供产出素材标识与名称

`DeleteProjectAsset` 在 `Store.WithWrite` 内重新汇总占用。存在一级占用时返回 `blocked_tier = 1`。仅存在二级占用时，未确认返回 `blocked_tier = 2`；确认后若出现未包含在预期产出标识中的新成果，返回 `scope_expanded = true` 与最新清单

确认删除后，同一事务先标记 `asset_metadata_inputs` 的 `removed`、清空输入标识，再删除 `project_assets`。若当前素材的 `Blob` 没有其他项目素材或注册的外部持有者，同一事务删除 `blobs` 行；提交后删除受管文件，文件已缺失时忽略

`DeleteAsset` 封装未确认删除，被阻止时返回 `InUseError`

`DeleteProjectStatements` 返回项目素材删除语句与提交后的 Blob 回收函数。`ReclaimUnreferencedBlobs` 在写锁内复核全部显式持有者，只删除归零记录

`RegisterBlobHolderChecker` 接入资源库等外部持有者。`RegisterUsageChecker` 接入节点等一级占用来源。`RegisterProjectChecker` 接入项目存在性校验并在写锁作用域内拒绝写入已删除或不存在的项目

## 文本写时分离

`EditTextStatements` 在写锁作用域内检查全部占用。仅当请求节点独占 `current_asset_id` 时原地更新 `text_body`；存在草稿、生成元数据或其他引用时分配新的 `asset_id`。节点模块把文本语句与节点关联更新放入同一事务提交

## 导出

`ExportAssetToFile` 在目标目录创建临时文件，从受管文件复制后执行 `Sync`、关闭并核对大小，全部成功后再通过 `os.Rename` 替换目标路径；复制或写入失败时保留已有目标文件，目标不得指向受管文件自身

`ExportBlobToFile` 与 `ExportAssetToFile` 共用 `exportRelativePathToFile`，从底层 `Blob` 的受管相对路径导出，不要求存在项目素材记录

验证：`CGO_ENABLED=0 go test ./internal/asset`

测试覆盖媒体归档、共享 Blob 回收、启动清理、元数据读写、跨项目拒绝、两级删除、写锁内范围扩大与文本写时分离

`New(store, changes, media)` 接入应用共享通知器与回环媒体服务，素材创建、编辑、元数据和删除持久化成功后发布 `platform.AssetResource` 通知
