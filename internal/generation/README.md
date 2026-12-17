# generation

## 统一注册表契约与 Conformance 基座

[ADR 0012](../../docs/adr/0012-unified-provider-registry-and-capability-architecture.md) 与 [ADR 0013](../../docs/adr/0013-unified-lro-engine-and-ambiguous-outcome-recovery.md) 的统一契约以纯领域命名落在核心根包：[binding.go](binding.go) 解析 `model/<vendor>/<model_id>`、`protocol/<vendor>/<protocol_id>` 与 `llm/<protocol>`；[schema.go](schema.go) 定义 `Provider-Owned Schema`（`Capabilities`、`ModeSpec`、`ParamSpec`、`ParamOption`、`ParamOverride`、`ParamConstraint`、`UploadRequirement`）及 `DefaultParamValues`、`EffectiveParamValues`、`ValidateSchemaInputs` 纯函数；[param_reader.go](param_reader.go) 提供受控只读类型安全 `ParamReader`（`NewParamReader` 供 `ValidateExtra`，`NewTrackedParamReader` 的零死参数审计仅统计 `Submit` 阶段）；[contracts.go](contracts.go) 定义 `MediaProtocol`、`AsyncPoller`、`TaskCanceller`、`DynamicOptionSource`、`Prober`、`ExtraValidator`、`FileUploader`、`ModelDiscoverer` 与 `LLMProtocol` 四类流事件契约；[registry.go](registry.go) 维护全局 `Registry`，`Freeze` 交叉校验内置模型协议引用、预设站点与绑定并按注册顺序返回防御性拷贝查询；[prompt_runtime.go](prompt_runtime.go) 导出 `CompilePrompt`、`CompileTextPrompt`、`SniffMediaMIME` 与 `ReadMediaInput` 供实现子包复用；[engine_types.go](engine_types.go) 为 `Connection` 增加 `Fingerprint`，为 `TaskError` 增加 `json:"-"` 的 `Disposition` 与 `RetryAfter`

[conformance](conformance/doc.go) 是仅允许测试导入的共享驱动器，无独立 build tag，默认随 `bun run test:go` 在纯内存与回环 HTTP 上运行：`RunVendorSuite` 执行 Registry 与 Schema 自检、`ModelPayloadChecks`/`ProtocolPayloadChecks` 漏登记硬拦截、`Submit` 阶段 `ParamReader` 未读与未声明读取检查、`Validate-Submit` 一致、`InvalidExtraCases`、出站载荷断言、重定向凭据守卫及中英文出站请求体逐字节一致；`RunLLMSuite` 强制每条 `llm/*` 协议登记夹具并覆盖四类流事件、`stream_truncated`、`MaxOutputTokens <= 0` 兜底、思考开关载荷、多模态图片输入、429 额度与限流分类、只读 `Prober`、凭据守卫及可选 `MetadataChecks`

[llm](llm/doc.go) 实现四套标准文本流式协议（`llm/openai_chat`、`llm/openai_responses`、`llm/anthropic_messages`、`llm/google_gemini`）与 `models.dev` 元数据装饰层：`Register` 一次性向全局 `Registry` 注册协议与 `TextMetadataLookup`；`Stream` 产出 `EventTextDelta`、`EventReasoningDelta`、`EventKeepalive` 与 `EventDone`，出站请求不携带 `temperature`/`top_p`，`ReasoningEnabled=false` 与 `ReasoningEffort=off` 分别对应省略推理字段与按厂商真实 API 语义构造的禁用载荷，未收到协议完成信号即遇 EOF 判不可重试 `stream_truncated`；共享客户端经平台凭据作用域守卫，拦截 2xx JSON 业务错误、区分 429 额度耗尽与限流并对 `APIKey` 脱敏；内嵌压缩快照 `llm/models_dev_snapshot.json.gz` 作为离线兜底，`RefreshAsync` 后台单飞刷新至应用数据目录独立缓存 `models_dev_cache.json`（损坏静默回退），`LookupTextModel` 按原始 ID → 去前缀 bare ID → 归一化 ID 三级匹配自动补全默认元数据

维护双轨服务商配置、模型能力目录、动态选项缓存、生成配置分级校验与进程内任务引擎；公开契约见 [providers.go](providers.go)、[catalog.go](catalog.go)、[options_cache.go](options_cache.go)、[validation.go](validation.go) 与 [engine.go](engine.go)

## 服务商配置

`New(store, changes, dataDir)` 从用户数据目录加载 `providers.json`，`dataDir` 为空时仅用内存。文件损坏时读取失败关闭，后续操作报错且不覆盖原文件；目录 `0700`、文件 `0600`，经同目录临时文件原子替换（[providers_store.go](providers_store.go)）。项目 SQLite 只存不可变 `provider_id`，不存凭据

`Provider` 保存不可变 `ID`、`Name`、轨道、预设、站点、协议、`BaseURL`、`APIKey`、`ManualModels` 与 `DiscoveredModels`；名称去空白后非空且全局唯一。`ListProviders`/`GetProviderSummary` 返回脱敏摘要 `ProviderSummary`（不暴露明文 `APIKey`，对外重点提供 `HasAPIKey`、`APIKeyMasked`、`EffectiveBaseURL`、`Models`、`LockedByTasks` 等视图字段，完整结构见 [providers.go](providers.go)）

媒体轨道只接受 MiniMax 官方预设与 `cn`/`intl` 站点，模型由预设固定；文本轨道接受官方预设或自定义服务商，协议限 `openai_chat`、`openai_responses`、`anthropic_messages`、`google_gemini`，自定义必须填 `BaseURL`。`KeepAPIKey`、非空 `APIKey`、`ClearAPIKey` 分别保留、替换、清除凭据，后两者互斥

写操作在 `Store.WithWrite` 内取服务商锁；更新与删除先原子落盘 `providers.json`，成功后同步内存与选项缓存并尽力写回 `provider_options.json`，缓存失败不撤销变更，落盘失败不改内存；出锁后发布 `platform.ProviderResource`。连接指纹由预设、站点、协议、有效 `BaseURL` 与凭据哈希组成，用于缓存与发现回写校验

## 未终结任务保护

未终结状态为 `local_queued`、`submitting`、`queued`、`running`、`downloading_archiving`、`uncertain`。服务商有未终结任务时 `DeleteProvider` 返回 `ErrProviderLocked`，`UpdateProvider` 拒绝修改轨道、预设、站点、协议或有效 `BaseURL`，改凭据须传 `ConfirmSameAccount`。`EnsureNodeWritable`/`EnsureNodesWritable` 在节点有未终结任务时返回 `ErrNodeLocked`；[node](../node/README.md#生成任务与锁) 的内容、配置与提交写入口调用它，连线与 `RenameNode` 不检查

## 官方预设静态目录

[preset_catalog.json](preset_catalog.json) 是预设公开标识的单一来源（ID、名称、站点 ID 与 Base URL、协议 ID 与产品名、默认站点与默认协议），不含客户端展示文案、能力规则、参数、约束与驱动逻辑。[presets.go](presets.go) 用 `//go:embed` 在 `init` 校验：ID 等于 `PresetMiniMax`，站点 ID 非空且 Base URL 合法，默认站点已列出，协议顺序与 `Protocol*` 一致且带非空产品名，失败阻止启动

`PresetMiniMax`、`MiniMaxMediaModelIDs()` 与 `TextProtocols()` 是公开键；媒体模型按首次出现去重，`TextProtocols()` 返回克隆切片。前端 [presetCatalog.ts](../../src/lib/presetCatalog.ts) 构建期导入 JSON 读取站点与协议结构；站点、输入模式、角色、媒体类型、参数与约束的本地化标签由 [catalogLabels.ts](../../src/lib/catalogLabels.ts) 按当前界面语言渲染

## 双轨能力目录

能力按 `(provider_id, model_id)` 解析；`ListModels` 返回可用模型，`ResolveProviderModel` 在 `nodeKind` 不匹配时返回 `ErrModelNodeKind`，`ModelCapabilities` 含协议、取消能力、输入模式与参数

媒体矩阵见 [minimax_models.go](minimax_models.go)：V2 视频支持 `omni-reference`、`first-frame`、`first-last-frame`、`text-to-video` 与取消；V1 支持 `first-frame`、`first-last-frame`（仅 `MiniMax-Hailuo-02`）、`text-to-video` 且不支持取消；图片、TTS 与音乐覆盖各自模式。文本模型统一 `script` 模式，图片参考上限 5。`InputMode.Limits`、角色与覆盖表始终非空；`DefaultParams` 排除 `Disabled` 参数，跨参数规则使用模式覆写默认值

## 连通性与模型发现

`PingProvider`/`PingProviderInput` 使用 `platform.NewHTTPClient`；回环守卫下非 loopback 与重定向返回 `platform.ErrLoopbackOnly`，跨主机或协议重定向移除认证头与 Cookie。`ReuseStoredAPIKey == false` 时完全使用输入；`== true` 时轨道、预设、站点、协议与 `BaseURL` 用输入值，仅 `APIKey` 为空时补已保存凭据并要求 `ProviderID`

媒体 Ping 校验 `base_resp`，文本 Ping 的 `404`/`405`/`501` 视为发现不支持（`DiscoverySupported = false`）并提示手填模型。`PingResult` 仅返回 `OK` 与 `DiscoverySupported`，`DiscoverModelsResult` 以 `ReasonCode`（`media_preset_unsupported`、`endpoint_unsupported`、`empty_list`）表达受限原因，展示文案由前端按当前界面语言派生。远端错误统一映射为结构化 `AppError` code：`401` 鉴权、`402` 余额、`403` 权限、`429` 限流、`5xx` 暂不可用、其他 `4xx` 检查地址；传输错误区分回环、超时、取消与网络错误并保留 `errors.Is` 契约，MiniMax 业务错误复用 [minimax_errors.go](minimax_errors.go)

`DiscoverProviderModels` 在锁外请求；`404`/`405`/`501` 或空列表返回 `Supported = false` 与稳定 `ReasonCode` 且不改手动模型；成功返回去重与合并结果。回写前重新加锁比较指纹，服务商删除或指纹变化时拒绝写入；媒体预设直接返回固定模型

## 动态选项

`ListOptions` 当前支持 MiniMax `voice_id`。缓存按 `(provider_id, param_key)` 存于 `provider_options.json`（`0600`），记录指纹、选项与时间；指纹匹配时返回缓存，否则返回内置音色表（仅稳定 `Value`，标签由前端按 `catalogVoice*` 映射）。`refresh == true` 调用 `POST {base}/v1/get_voice`，`2xx` 后校验 `base_resp`，合并三类音色并按 `voice_id` 去重，远端音色名仅作为动态选项 `Label` 透传；远端失败且有有效缓存时返回缓存、`FromCache = true` 与 `RefreshError`，无缓存报错。连接或凭据变化及删除服务商时，在 `providers.json` 落盘成功后清缓存

## 分级校验

`ValidateConfig` 是面向 [node](../node/README.md#生成任务与锁) 的服务层分级校验，返回 `ValidationResult`；`Errors` 阻断提交，`Warnings` 仅提示。问题以 `ValidationIssue{Severity, Code, Field, Params}` 返回，不携带展示文案；覆盖服务商/模型可用性、节点类型、输入模式、参考类型与角色兼容、互斥、角色与媒体上限、必填角色与提示词、参数取值与 `ParameterConstraint`。`ParameterConstraint` 以稳定 `Code` 与可选 `Params` 声明规则，违反时直接以该 `Code` 产出问题；参数不可用、角色引用与限制等问题在 `Params` 中携带稳定标识（如 `slot`、`role`、`kind`、`param`、`count`、`limit`）

`Prompt` 为 `[]PromptToken`；引用 token 仅在 `Inputs` 含同一 `slot_id`、输入非空且被当前模式接受时有效，否则返回 `prompt_ref_invalid`（`Params.reason` 区分 `missing_slot_id`、`empty`、`missing_slot`、`unavailable_in_mode`）；`PromptRefSlotIssues` 返回按 `slot_id` 索引的同类结构化问题映射。失效引用不阻断保存与重载，但阻断提交。配置校验按槽位检查，提交校验跳过 `Input.Empty` 空白连线。`Disabled` 参数不参与取值校验，非空 `Default` 优先作为跨参数规则生效值；`toggle` 只接受 `true`/`false`，`dynamic_option` 接受非空值，`ForSubmit` 为假时跳过必填检查

## 任务引擎

`Driver` 是媒体预设与文本协议的内部执行扩展点，含 `Submit`、`GetTask`、`Download`、`Cancel`、`StreamText`；`Submit` 按 `SubmitResult.Mode` 区分同步媒体、异步媒体与文本流，`GetTask`/`Cancel` 共用 `queued`、`running`、`completed`、`failed`、`cancelled`、`not_found`、`unknown` 分类。驱动只处理协议、流与文件传输，不写 SQLite、任务或节点状态

`RegisterMediaDriver`/`RegisterTextDriver` 在 `Start` 前注册，拒绝空实现、重复键与启动后注册。媒体节点按冻结 `provider_id` 读 Provider，用 `preset_id`/`model_id` 选驱动；文本节点用有效协议，媒体轨道上的文本任务用 `openai_chat`。`Start` 固定注册表，先做文本专项恢复与通用恢复扫描，再启动唯一调度循环；`Close` 停止派发、取消 worker context 并等待退出，未注册型号返回 `ErrDriverUnavailable`

文本驱动 `StreamText` 组装请求并解析 SSE（[text_drivers.go](text_drivers.go)、[text_sse.go](text_sse.go)）；四协议都要求完成信号，EOF 提前返回不可重试 `stream_truncated`，无法解析的引用返回不可重试 `prompt_ref_slot_missing`、`prompt_ref_input_missing` 或 `prompt_ref_unsupported_protocol`。非 `2xx` 先按已知状态码归类为稳定错误码（`401` `auth_failed`、`402` `insufficient_balance`、`403` `permission_denied`、`408` `request_timeout`、`429` `rate_limited`、`5xx` `remote_server_error`）且不携带 `detail`；其余 `4xx` 仅 `400`/`422` 提取脱敏 `APIKey` 后的服务端消息返回 `text_http_error(_detail)`（其他状态仅带 `status`），JSON 错误提取脱敏消息返回 `text_api_error(_detail)`，SSE 流错误返回 `text_stream_error(_detail)`，`408`/`429`/`5xx` 可重试；读超时落 `failed` 并保留原正文

驱动出站提示词编译语法（MiniMax 固定首尾帧词与 `<Picture N>`/`<Video N>`/`<Audio N>`，以及多模态文本的 `图片 N`）属于外部协议载荷，不随界面语言本地化，`en` 与 `zh-Hans` 界面语言下发往远端的编译载荷逐字节一致

驱动调用按 `provider_id` 构造连接，已发请求持有连接快照。`TaskError` 只携带稳定 `Code`、可选 `Params` 与 `Retryable`，驱动与引擎不写本地化文案；`TaskSummary` 暴露任务、状态、远端标识、取消能力、进度、结构化失败原因 `error_code` 与 `error_params` 及产出，错误文案由前端按当前界面语言渲染。`GetTask` 读单任务，`ListProjectTasks` 按创建时间倒序，`WithdrawTask` 只撤回 `local_queued`，`CancelTask` 只处理 `queued` 且可取消任务，`RefreshTask` 唤醒轮询任务重查，`AbandonTask` 先落本地终态再取消 worker

状态机：`local_queued` → `submitting`；异步接受后进入 `queued`/`running`；完成先落 `downloading_archiving`；不确定落 `uncertain`；终态为 `succeeded`、`failed`、`cancelled`、`abandoned`。终态同事务删除冻结行；非终态把 `finished_at` 置 `0`，终态统一时间戳。每个任务同时只允许一个 worker，调度器按全局与 Provider 上限派发；`RefreshTask` 在归档、控制命令排队或无空闲槽位时返回 `ErrTaskBusy`；撤回与派发在 `Store.WithWrite` 竞争

`CancelTask` 只接受 `queued`、有远端标识且可取消的任务。取消流程共用 `CancelTimeout` 期限；caller context 结束只停止调用方等待，worker 继续确认。确认中的 `running` 或终态优先，其余等待；期限到达有回包时返回摘要，否则返回 `context.DeadlineExceeded`；worker 最终落带原标识的 `uncertain` 或已确认状态

明确非重试的提交错误、驱动或连接构建失败直接落 `failed`；空状态与 `unknown` 共用失败判定：不可重试错误先关闭未接收媒体再落 `failed` 并保留错误与远端标识，只有空状态带标识时进入 `queued`，其余未确认值落 `uncertain`；传输中断、超时或无分类结果落 `uncertain`。未知查询状态写 `uncertain`；`completed` 先落 `downloading_archiving` 再交给 `Download`。变化时提交后发布 `task/updated`，仅终态发布 `node/updated`

`Nodes.SubmitNodeTask` 在节点写作用域内读取配置与连线，展开输入，执行 `ValidateConfig(ForSubmit: true)`，合并默认参数与合法覆盖，写入任务与冻结输入。`SubmitTask` 成功返回回调，在写作用域退出后发布 `task/created`、`node/updated` 并唤醒调度器，失败不通知也不入队。冻结输入保存实际素材身份、类型、角色、名称与有序槽位；空输入不写冻结行；`slot_id` 按冻结顺序映射为 `slot_index`，`fallback_label` 取源节点名称或去扩展名素材名

## MiniMax 媒体驱动

[minimax_models.go](minimax_models.go) 用单份规格表同时驱动能力目录与注册；公共传输、上传与解码见 [minimax_common.go](minimax_common.go)，错误分类见 [minimax_errors.go](minimax_errors.go)，按媒体与协议拆分在 [minimax_image.go](minimax_image.go)、[minimax_audio.go](minimax_audio.go)、[minimax_video_v1.go](minimax_video_v1.go) 与 [minimax_video_v2.go](minimax_video_v2.go)

- **注册一致性**：注册前与 `MiniMaxMediaModelIDs()` 精确 1:1 校验，缺项、多余或重复项返回错误且不注册；成功后按规格表顺序注册，冲突返回 `ErrDriverConflict`
- **同步与异步边界**：图片、TTS 与音乐在 `Submit` 内直接返回媒体或文件标识（`SubmitModeSyncMedia`）；V1 Hailuo 与 V2 H3 返回远端任务标识（`SubmitModeAsyncMedia`），由引擎轮询并在完成后 `Download`。V1 不支持取消；V2 `Cancel` 先确认远端仍为 `queued` 才发删除请求
- **素材与鉴权**：驱动绝不发送本地回环 URL；参考素材编码为 data URI 或上传为 `mm_file://{file_id}`，MIME 按文件头嗅探；请求经过 `platform.NewHTTPClient`，仅同源接口带 Bearer，跨源下载与重定向不带认证头并脱敏 `APIKey`；响应超限返回 `response_too_large`
- **错误分类**：兼容 V1 `base_resp` 与 V2 `OaiError`；上传前/提交前拦截与明确 4xx/业务拒收返回 `Retryable: false`，主提交后网络、超时、5xx 与暂态错误返回 `Retryable: true` 进入 `uncertain`；`408` 映射 `request_timeout`，404 或 `invalid task_id` 映射 `RemoteStatusNotFound`，无法解析的引用返回不可重试 `prompt_ref_unsupported_model`；已知错误码只记录稳定 `Code`，`401`/`402`/`403`/`422`/`429`/`5xx` 与 `400` 以外的 `4xx` 不携带 `detail`，仅临时故障、请求参数无效（含 `400` 请求参数被拒）与远端业务错误可携带脱敏上游 `detail` 参数

## MiniMax 厂商包

[minimax](minimax/doc.go) 是面向统一契约的独立媒体厂商子包，通过 `Register(reg *generation.Registry, opts Options)` 单点注册 `video-v1`、`video-v2`、`image`、`image-v1`、`tts` 与 `music` 六套调用粒度协议、20 个内置媒体模型及 `minimax` 预设（`cn`/`intl` 站点、`MiniMax-M3.1-Flash` 与 `MiniMax-M3` 默认绑定 `llm/openai_chat`，附带账号级 `Prober` 与 `FileUploader`）；[models.go](minimax/models.go) 以纯数据声明能力，协议内零 `req.ModelID` 分支以支持 `Same as` 重命名模型

H3 视频仅 `MiniMax-H3-Max` 声明 `prompt_expansion_mode` 并映射到出站 `extra.prompt_expansion_mode`；`MiniMax-H3-Image` 文生图发出 `disable_prompt_enhanced`，`reference` 模式通过 `ParamOverrides` 隐藏且 `ValidateExtra` 在关闭增强且画幅自适应时要求有效 `aspect_ratio`；TTS 动态 `voice_id` 由 `POST /v1/get_voice` 合并去重并允许手输自定义音色，音乐模型通过 `ValidateExtra` 校验歌词与风格前置条件

同步图片与音频协议在远端返回下载 URL 时直接返回 `DirectOutput{URL}` 而不在 `Submit` 下载；`video-v2` 优先消费 `FileUploader` 填充的 `mm_file://` 引用，缺失时降级 Base64 data URI 并限制 64 MiB 请求体，取消能力为 `queued_only` 且 `Cancel` 先 `Poll` 核验四态；错误按 `FailureNotSent`、`FailureRejected`、`FailureFileExpired`、`FailureDirectURLExpired` 与 `FailureUnknown` 分类

[uploader.go](minimax/uploader.go) 的 `FileUploader` 将 `mm_file://<file_id>` 缓存于 `<dataDir>/minimax_upload_cache.json`（目录 `0700`、文件 `0600` 原子写，6 天 TTL，键为 `(provider_id, conn_fingerprint, blob_id, purpose)` 长度前缀键），损坏静默清空重建，`Invalidate` 按 `expectedRef` 比较后删除；[conformance_test.go](minimax/conformance_test.go) 全量接入 `conformance.RunVendorSuite` 并覆盖六套协议与全部模型出站断言

## 启动恢复与退出协作

应用在迁移与孤立归档清理后调用 `Start`。`Start` 固定注册表，依次执行文本专项恢复与通用恢复扫描，两阶段各有独立写事务且仅在有语句时开启；无匹配或无可写语句时保持原状且不通知。第一阶段失败不进入第二阶段；第二阶段回滚不撤销第一阶段已提交状态与通知；任一阶段失败中止启动

文本专项恢复扫描文本节点、`local_queued`/`running` 且无远端标识的任务，以单事务落 `failed`、写 `text_interrupted_on_restart`、更新时间戳并清理冻结输入；节点正文、产出与进度保留，提交后按序发布 `task/updated` 与 `node/updated`

通用扫描取统一时间戳后处理剩余未终结任务；无待写语句时不开事务、不通知，但把有远端标识任务入恢复队列。无远端标识任务分别记 `local_queued_interrupted`、`text_stream_interrupted`、`sync_archive_interrupted`、`submit_interrupted_uncertain`；各状态处理如下，提交后终态先 `task/updated` 后 `node/updated`，非终态只发 `task/updated`

| 重启前状态 | 有无 `remote_task_id` | 启动处理 |
| --- | --- | --- |
| 文本 `local_queued`、`running` | 无 | 第一阶段落 `failed`，保留正文、产出与进度并解锁 |
| 其余 `local_queued`、`running`、`downloading_archiving` | 无 | 第二阶段落 `failed`，清理冻结输入并保留配置 |
| `submitting` | 无 | 落 `uncertain`，保留冻结输入、进度与产出并保持锁定 |
| `queued`、`uncertain` | 无 | 保持原记录与锁定 |
| 其他未终结状态 | 有 | `submitting` 先转 `queued`，与其余任务一起进入恢复队列 |

恢复任务只复用 `remote_task_id` 调 `GetTask`，不重新 `Submit`，且先于普通派发。连接失败落 `failed`，查询错误、超时或落盘失败落 `uncertain`，`failed`/`not_found` 落 `failed`，`completed` 转 `downloading_archiving` 后按最新输出归档，`queued`/`running` 接续轮询

`ActiveLocalTaskCount` 只计前五个未终结状态。`PauseForQuit` 暂停并最多等待 `graceTimeout` 让在途提交落盘；`ResumeFromQuit` 清除暂停并唤醒 dispatcher。退出顺序与 `ErrQuitSaveFailed` 见 [platform](../platform/README.md#退出协调)

## 成果归档

`OutcomeStatementBuilder` 由装配注册，node 的 `NewOutcomeStatementBuilder` 提供媒体与文本两个构造方法；generation 仅在已持写作用域调用，实现只构造语句、不开事务、不通知。媒体计划携带预分配 `VersionID` 并返回语句、版本号、归档主干名与资源变化，文本计划返回语句、`OutputAssetID` 与资源变化；装配须在 `Start` 前完成，否则归档阶段返回 `ErrOutcomeBuilderUnavailable`

媒体归档先在写锁外 `PrepareMedia` 写入受管文件并探测 `Sync`；generation 在写锁内重读 `downloading_archiving` 任务、构造 metadata、预分配 `VersionID`，调用构造器读取最新节点名称并分配本次版本号，按 `<清洗后节点名称>-V<版本号>.<扩展名>` 命名归档素材（素材名与版本行同源使用本次版本号，扩展名来自归档后识别的实际媒体格式，后续节点改名不回改历史素材名），再单事务提交素材、metadata 输入、`generation_versions`、`nodes`、任务成功与冻结输入删除。版本行由 generation 插入，节点只更新当前素材、选用版本、类型固定与 `next_version_number`；失败回滚并由 `Release` 清理，成功后 `Commit()` 并依次发布 `node/updated`、`asset/created`、`task/updated`

文本归档在流结束后重读 `running` 任务，空素材用 `CreateTextStatements`，非空用 `EditTextStatements`；正文、节点更新、任务成功与冻结输入同事务提交，不写版本或 metadata，提交后发布素材、`node/updated`、`task/updated`。归档前重读任务，状态不符时丢弃文件；`ErrInvalidMedia` 与不可重试 `TaskError` 落 `failed`，其他有远端标识错误落 `uncertain`，无标识失败落 `failed`；正文 `TrimSpace` 为空时以 `empty_text_output` 落 `failed`

## 任务表与项目删除

`Migrations()` 版本 9 创建 `generation_tasks`、`generation_versions`、`generation_task_inputs`；`generation_tasks` 以 `error_code` 与 `error_params`（JSON 对象，默认 `{}`）存储结构化失败原因，旧版本 schema 在启动时按整库重建策略替换。冻结输入以 `(task_id, slot_index)` 为主键并在任务删除时级联。版本 9 同时创建任务、冻结输入、节点未终结任务与版本任务索引。`HasNonTerminalProjectTasks` 供 [project](../project/README.md#项目删除) 删除前查询，`DeleteProjectStatements` 先删版本再删任务

[versions.go](versions.go) 向 node 暴露版本行读取、计数、删除与恢复：`ListNodeVersionRows` 按版本号与创建时间升序，`GetNodeVersionRow` 限定节点，计数与单行删除由 `CountNodeVersions`/`CountProjectNodeVersions`/`DeleteGenerationVersionStatement` 提供。`RestoreVersionStatements` 仅在任务存在、项目与节点一致且未被占用时保留任务关联，否则写 `NULL`；版本选取与 metadata 恢复由 [node](../node/README.md#生成版本历史与配置恢复) 维护

验证：`CGO_ENABLED=0 go test ./internal/generation/...` 与 `CGO_ENABLED=1 go test -race ./internal/generation/...`
