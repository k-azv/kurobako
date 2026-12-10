# generation

维护双轨服务商配置、模型能力目录、动态选项缓存、生成草稿分级校验及进程内生成任务引擎，公开契约见 [providers](providers.go)、[能力目录](catalog.go)、[动态选项](options_cache.go)、[校验](validation.go) 与 [任务引擎](engine.go)

## 服务商配置

`New(store, changes, dataDir)` 从应用用户数据目录加载 `providers.json`。`dataDir` 为空时只在内存中维护状态，不读写磁盘；文件损坏时读取失败关闭，后续服务商操作返回错误且不覆盖原文件。目录权限为 `0700`，文件通过同目录临时文件、`Sync`、`Chmod(0600)` 与 `Rename` 原子替换，加载与落盘逻辑由 [providers_store.go](providers_store.go) 维护。项目 SQLite 只保存草稿与任务中的不可变 `provider_id`，不保存认证凭据

`Provider` 保存不可变 `ID`、展示 `Name`、轨道、预设、站点、协议、可选 `BaseURL`、`APIKey`、`ManualModels` 与 `DiscoveredModels`。`CreateProvider` 用 `rand.Text()` 生成 `ID`；`Name` 去除首尾空白后必须非空且全局唯一。`ListProviders` 与 `GetProviderSummary` 返回脱敏的 `ProviderSummary`，只暴露 `HasAPIKey` 与 `APIKeyMasked`，并提供 `EffectiveBaseURL`、合并去重后的 `Models` 与当前 `LockedByTasks`

媒体轨道只接受 MiniMax 官方预设与 `cn`、`intl` 站点，模型清单由预设固定，不接受手动模型。文本轨道接受 MiniMax 官方预设或自定义服务商，协议限定为 `openai_chat`、`openai_responses`、`anthropic_messages` 与 `google_gemini`；自定义服务商必须填写 `BaseURL` 且不使用预设站点。`UpdateProviderInput` 的 `KeepAPIKey`、非空 `APIKey` 与 `ClearAPIKey` 分别表示保留、替换与清除凭据；`KeepAPIKey` 与 `ClearAPIKey` 同时为真时拒绝更新

写操作在 `store.WithWrite` 内（`store != nil` 时）获取服务商互斥锁；`UpdateProvider` 与 `DeleteProvider` 先把 `providers.json` 原子落盘，成功后同步更新内存 `service.providers` 与 `service.options`，再尽力写回 `provider_options.json`，缓存写入失败不撤销已提交的服务商变更或阻断通知。`providers.json` 落盘失败时不改写内存与选项缓存。`UpdateProvider` 返回的摘要复用提交前同一写锁内取得的任务锁定状态，落盘成功后不再查询数据库。出锁后发布 `platform.ProviderResource`。连接配置指纹由预设、站点、协议、有效 `BaseURL` 与凭据哈希组成，用于动态选项缓存与模型发现回写校验

## 未终结任务保护

未终结任务的状态包括 `local_queued`、`submitting`、`queued`、`running`、`downloading_archiving` 与 `uncertain`；`HasNonTerminalProjectTasks` 与 `HasNonTerminalProviderTasks` 共用该集合。服务商存在未终结任务时，`DeleteProvider` 返回 `ErrProviderLocked`；`UpdateProvider` 拒绝修改 `track`、`preset_id`、`site_id`、`protocol` 或有效 `BaseURL`，修改凭据时必须传入 `ConfirmSameAccount`

## 官方预设静态目录

[preset_catalog.json](preset_catalog.json) 是官方预设公开标识与展示事实的单一来源，维护预设 ID 与名称、站点及默认站点、文本协议及默认协议，以及区分能力目录与资源库的输入模式标签。能力规则、参数、约束与驱动逻辑不进入该文件

[presets.go](presets.go) 通过 `//go:embed` 在 `init` 中解析并校验该文件：预设 ID 必须等于 `PresetMiniMax`，协议顺序必须与 `Protocol*` 常量一致，默认站点与默认协议必须存在，能力目录标签必须覆盖全部官方预设输入模式。校验失败会阻止进程启动

`PresetMiniMax`、`MiniMaxMediaModelIDs()` 与 `TextProtocols()` 是跨包注册与展示的公开键。媒体模型列表按首次出现顺序去重；`TextProtocols()` 返回目录顺序的克隆切片，`RegisterTextDrivers(service)` 为其中每个协议注册内置文本驱动。`ListModels(ctx, nodeKind)` 返回已配置服务商在指定节点类型下的可用模型

桌面前端 [presetCatalog.ts](../../src/lib/presetCatalog.ts) 构建期静态导入该 JSON，提供站点、协议、默认值与 `inputModeLabel`，不经过 IPC。资源库沿用 `reference` → `参考生成` 与 `script` 原样透传，能力目录使用同一文件中的 `reference` → `参考生图` 与 `script` → `剧本生成`

## 双轨能力目录

能力按 `(provider_id, model_id)` 解析。`ListModels(ctx, nodeKind)` 返回全部可用服务商的模型，`ResolveProviderModel` 解析单个模型并在指定非空 `nodeKind` 不匹配时返回 `ErrModelNodeKind`。`ModelCapabilities` 携带 `ProviderID`、`ProviderName`、`Protocol`、`SupportsCancel`、输入模式、参数与约束

媒体轨道使用 [minimax_models.go](minimax_models.go) 中的 MiniMax 静态型号矩阵，覆盖 H3 V2 视频、Hailuo V1 视频、H3 与 image-01 系列图片、TTS 与音乐型号。V2 视频模式依次为 `omni-reference`、`first-frame`、`first-last-frame`、`text-to-video`，`SupportsCancel` 为真。V1 视频模式依次为 `first-frame`、`first-last-frame`（仅 `MiniMax-Hailuo-02` 支持）、`text-to-video`，不支持取消。`MiniMax-H3` 与 `MiniMax-H3-Max` 支持 `480P`、`768P`、`1080P` 与 `2K`，默认 `768P`。图片与音频型号覆盖各自输入模式，TTS `voice_id` 为动态选项。MiniMax 官方预设同时为 `text` 节点提供 `MiniMax-M3.1-Flash` 与 `MiniMax-M3`

`Parameter.Advanced` 标记前端固定收纳到「更多参数」的进阶参数，`Parameter.Group` 声明其用途分组，前端只按该字段分节展示，`Group` 为空时 JSON 省略该字段。V2 视频与 V1 视频的 `prompt_optimizer`、`fast_pretreatment` 归入「生成优化」；H3 图片与 image-01 图片的 `prompt_optimizer` 归入「生成优化」、`aigc_watermark` 归入「输出规格」；TTS 的 `emotion` 与 `english_normalization` 归入「表达与优化」、`format` 归入「输出规格」；音乐模型的 `format`、`sample_rate`、`bitrate` 归入「输出规格」；文本模型的 `temperature` 归入「生成参数」

文本轨道的模型列表由预设内置型号、`ManualModels` 与 `DiscoveredModels` 非破坏性合并去重。所有文本模型使用 `script` 输入模式，图片参考上限为 5。`InputMode.Limits` 始终序列化为空对象而非 `null`；`Roles`、`RoleRules` 与 `ParameterOverrides` 同样保持非空

`DefaultParams(model, modeID)` 返回节点草稿初始化使用的可编辑参数默认值；模式内 `Disabled` 参数不写入该字典，跨参数规则通过 `effectiveParamValue` 使用其强制默认值

## 连通性与模型发现

`PingProvider` 与 `PingProviderInput` 使用 `platform.NewHTTPClient` 创建的客户端，返回 `PingResult`；启用回环守卫时，非 loopback 请求及重定向返回 `platform.ErrLoopbackOnly`，跨主机或跨协议重定向会移除认证头与 Cookie。媒体 MiniMax 预设调用 `POST {base}/v1/get_voice`，请求体为 `{"voice_type":"system"}` 并使用 Bearer 认证。文本协议分别调用模型列表端点：`openai_chat` 与 `openai_responses` 使用 `GET {base}/models`，`anthropic_messages` 使用 `GET {base}/models` 或 `{base}/v1/models`，`google_gemini` 使用 `GET {base}/v1beta/models`。MiniMax 文本连接在有效站点后追加 `/v1`

`PingProviderInput` 在 `ReuseStoredAPIKey == false` 时完全使用输入字段，不读取 `ProviderID` 指向的已保存配置或凭据。`ReuseStoredAPIKey == true` 时，`Track`、`PresetID`、`SiteID`、`Protocol` 与 `BaseURL` 全部采用当前输入值，仅在输入 `APIKey` 为空时从已保存服务商补充 `APIKey`，因此可以测试清空 `BaseURL` 或切换轨道后的待保存配置；输入 `APIKey` 为空时必须提供 `ProviderID`

媒体 Ping 在 HTTP `2xx` 后解析 MiniMax 响应的 `base_resp`，存在非零 `status_code` 时返回按错误码映射的中文摘要，不拼接原始 `status_msg`。文本 Ping 在 `401`、`403`、其他非 `2xx` 状态或网络错误时返回中文错误；状态码为 `404`、`405` 或 `501` 时返回 `OK = true`、`DiscoverySupported = false` 与手动填写模型标识的提示；其他 `2xx` 返回 `OK = true`、`DiscoverySupported = true`

连通性测试、模型发现与音色列表的远端错误统一收敛为用户可读中文：`401` 映射为鉴权失败并提示检查 `API Key`，`402` 为余额或额度不足，`403` 为无权限，`429` 为请求过于频繁，`5xx` 为远端服务暂时不可用，其他 `4xx` 提示检查服务地址与配置；非 `2xx` 响应不拼接原始响应体或 `errorSnippet`。JSON 解析失败返回固定的数据格式异常提示。传输错误按回环守卫、超时、取消与其他网络错误分别汇总，其他网络错误统一为无法连接到服务地址，`platform.ErrLoopbackOnly`、`context.DeadlineExceeded` 与 `context.Canceled` 通过 `%w` 保留 `errors.Is` 契约；MiniMax `base_resp` 业务错误复用 [minimax_errors.go](minimax_errors.go) 的鉴权、余额、限流与权限语义，未知业务码返回服务返回异常，不向调用方暴露原始业务文案与数字码

`DiscoverProviderModels` 在锁外发起协议对应请求，状态码 `404`、`405`、`501` 或空列表时返回 `Supported = false` 与非空 `Notice`，不修改手动模型。成功返回去重后的 `DiscoveredModels` 与合并后的 `Models`。回写前重新加锁比较连接配置指纹，服务商已删除或指纹变化时返回错误且不写入。媒体预设不进行远程发现，直接返回固定模型

## 动态选项

`ListOptions(ctx, providerID, paramKey, refresh)` 当前支持 MiniMax 的 `voice_id`。缓存按 `(provider_id, param_key)` 保存在用户数据目录 `provider_options.json`，权限 `0600`，记录连接配置指纹、选项与更新时间。`refresh == false` 且指纹匹配时返回缓存；未命中时返回内置音色表

`refresh == true` 调用 `POST {base}/v1/get_voice`，请求体为 `{"voice_type":"all"}`，HTTP `2xx` 后同样校验 `base_resp`，再合并 `system_voice`、`voice_cloning` 与 `voice_generation` 并按 `voice_id` 去重。远端失败且存在有效缓存时返回缓存选项、`FromCache = true` 与 `RefreshError`；无缓存时返回错误。回写前同样校验服务商存在与指纹未变。`UpdateProvider` 改变连接配置或凭据以及 `DeleteProvider` 时，在 `providers.json` 持久化成功后清除对应服务商缓存

## 分级校验

`ValidateDraft` 作为面向 [node](../node/README.md#生成任务与锁) 等内部调用方的服务层分级校验契约，接收 `ValidationRequest` 并返回 `ValidationResult`（桌面前端不直接绑定 `Generation.ValidateDraft`，提交前预校验经由 `Nodes.ValidateNodeDraft` 接入）。`Errors` 阻断提交，`Warnings` 仅提示，草稿仍可保存。校验覆盖服务商与模型可用性、节点类型归属、输入模式、参考类型与角色兼容、角色互斥、角色与媒体数量上限、提交时的必填角色与提示词、参数存在性与取值，以及 `ParameterConstraint` 跨参数规则

`ValidationRequest.Prompt` 是服务商无关的 `[]PromptToken`（文本 token 或绑定参考槽位 `id` 的引用 token）。引用 token 只有在 `Inputs` 中存在同一 `slot_id`、该输入非空且会被当前输入模式实际接受（角色与类型兼容、未超角色上限、无互斥冲突、未超类型上限与媒体总数上限）时才有效；否则返回 `prompt_ref_invalid`（`field: "prompt"`）。非空白文本 token、有效引用与非空文本输入均满足提示词非空条件；失效引用不阻断配置保存与重载，但会阻断提交

草稿校验按槽位检查类型、角色、互斥与配额。提交校验跳过标记为 `Input.Empty` 的空白连线，按有效输入检查类型、角色、互斥、配额与必填条件。面向用户的校验文案使用中文角色与素材类型标签，未知枚举回退为通用描述，不拼接后端参数 key 或原始取值；多个未知参数只产生一条提示

模式级 `ParameterOverride.Disabled` 为真时该参数不参与取值校验；若同时声明非空 `Default`，该值优先作为跨参数规则读取到的生效值，忽略草稿残留。`toggle` 只接受 `true` 与 `false`；`dynamic_option` 接受任意非空已选值。`ForSubmit` 为假时跳过必填角色与提示词检查

## 任务引擎

`Driver` 是媒体官方预设模型与文本协议的内部执行扩展点，包含 `Submit`、`GetTask`、`Download`、`Cancel` 与 `StreamText`。`Submit` 按 `SubmitResult.Mode` 区分同步媒体直出、异步媒体提交与文本流；`GetTask` 与 `Cancel` 共用 `queued`、`running`、`completed`、`failed`、`cancelled`、`not_found` 与 `unknown` 分类。驱动只负责协议、流和文件传输，不写 SQLite、任务状态或节点状态

`RegisterMediaDriver(presetID, modelID, driver)` 与 `RegisterTextDriver(protocol, driver)` 在 `Start` 前注册，拒绝空实现、重复键和启动后的注册。媒体节点按任务冻结的 `provider_id` 读取当前 Provider，再用 `preset_id` 与 `model_id` 选择驱动；文本节点使用同一 Provider 的有效协议，媒体轨道上的文本任务使用 `openai_chat`。`Start` 固定注册表，在调度循环启动前依次完成文本重启专项恢复与通用启动恢复扫描，再启动单一调度循环，`Close` 停止派发、取消应用级 worker context 并等待 worker 退出。桌面主程序在 [main.go](../../main.go) 中注册 `RegisterTextDrivers`（`openai_chat`、`openai_responses`、`anthropic_messages` 与 `google_gemini`）与 `RegisterMiniMaxMediaDrivers`（注册清单来自 [minimax_models.go](minimax_models.go)，覆盖全部 20 个 MiniMax 官方媒体预设型号：V2 H3 视频、V1 Hailuo 视频、H3/image-01 图片、TTS 语音合成与音乐生成）；未注册型号提交时返回 `ErrDriverUnavailable`

文本驱动的 `Submit` 只返回 `text` 模式，`StreamText` 负责请求组装、SSE 解析与错误分类；请求组装与驱动实现位于 [text_drivers.go](text_drivers.go)，通用 SSE 扫描器与四协议流事件解码器位于 [text_sse.go](text_sse.go)。四协议共用 `protocolEndpointBase` 与 `protocolAuthHeaders`：MiniMax 预设追加 `/v1`，`openai_chat` 与 `openai_responses` 分别请求 `/chat/completions` 与 `/responses`，`anthropic_messages` 请求 `/v1/messages`，`google_gemini` 请求 `v1beta` 下的 `:streamGenerateContent?alt=sse`。`ExecutionRequest.Prompt` 是归档后的 `[]asset.ArchivedPromptToken`：已引用的文本输入在 token 位置原地展开，未引用文本输入按冻结顺序前置，编译后提示词随后追加，最终组成单一合并文本；图片引用按发送图片数组的 1-based 顺序编译为 `图片 N`。无法解析的槽位索引与不受协议支持的引用类型返回不可重试的 `prompt_ref_invalid`，不会按数组位置猜测。图片通过 `ExecutionInput.Open` 读取，限制 32 MiB，只接受 PNG、JPEG、GIF 与 WebP，并以 base64 data URL 或协议对应字段发送；不传本地素材 URL。`temperature` 从 `params` 解析，非法值在发请求前失败

`StreamText` 在未启用 `KUROBAKO_LIVE_MINIMAX=1` 时不向请求体注入未在模型能力中声明的 `max_tokens`（仅 Anthropic 使用默认 `4096`）；仅在显式设置 `KUROBAKO_LIVE_MINIMAX=1` 且请求模型为 `MiniMax-M3` 或 `MiniMax-M3.1-Flash` 时，由 `StreamText` 在出站请求按协议写入 `64` 上限（`max_tokens`、`max_output_tokens` 或 `generationConfig.maxOutputTokens`），其他文本模型不受影响，且不改动 `EffectiveParams` 与 `ValidateDraft` 的参数契约

四协议都要求收到完成信号，EOF 早于完成信号时返回不可重试的 `stream_truncated` 错误，已流出的正文不会归档。HTTP 非 `2xx` 与 `2xx application/json` 错误响应读取受限正文，提取 `error.message` 或 `base_resp.status_msg`，脱敏 `APIKey` 后返回 `TaskError`；`429` 与 `5xx` 可重试。流内错误事件直接终止

文本任务从开始执行 `StreamText` 起有 15 分钟总时限。任务引擎提供的文本 HTTP 客户端在写完请求后最多等待响应头 60 秒，`StreamText` 未收到 `Connection.Client` 时使用同样配置的客户端。内置文本驱动每次读取最终响应体最多等待 45 秒。读取到 SSE 心跳注释、推理内容或正文后，下一次读取重新计时。超时会取消 HTTP 请求，将任务标记为 `failed`，保留节点原正文

每次 `Submit`、`GetTask`、`Download`、`Cancel` 与 `StreamText` 前都按 `provider_id` 重新读取 Provider 副本，并使用当前 API key、有效 Base URL、原 `model_id` 与该任务类型的 HTTP 客户端构造连接。媒体执行由每次调用的 `ctx` 控制请求和下载时限，`PingProvider`、`DiscoverProviderModels` 与 `ListOptions` 使用 20 秒 HTTP 客户端。已发出的请求持有自己的连接快照，因此未终结任务期间确认的同账号密钥轮换只影响后续请求

## MiniMax 媒体驱动

[minimax_models.go](minimax_models.go) 用单份媒体型号规格表同时提供能力目录构建与 `RegisterMiniMaxMediaDrivers` 注册，覆盖全部 20 个 MiniMax 官方媒体预设型号；规格表切片顺序保持注册顺序，显式目录序号保持能力目录与前端展示顺序。公共传输、文件上传与多态解码由 [minimax_common.go](minimax_common.go) 提供，错误信封、错误码映射与分阶段分类由 [minimax_errors.go](minimax_errors.go) 提供，按媒体类型与协议拆分在 [minimax_image.go](minimax_image.go)、[minimax_audio.go](minimax_audio.go)、[minimax_video_v1.go](minimax_video_v1.go) 与 [minimax_video_v2.go](minimax_video_v2.go)：

- **注册清单一致性**：`RegisterMiniMaxMediaDrivers` 在写入前将驱动清单与 `MiniMaxMediaModelIDs()` 做精确 1:1 校验；缺项、多余项或重复项返回显式错误且不注册任何驱动。校验通过后按规格表切片顺序注册，预置冲突返回首个 `ErrDriverConflict`，冲突前已注册的前缀保留。根包 [e2e_loopback_driver.go](../../e2e_loopback_driver.go) 复用同一导出的媒体模型与文本协议集合，测试保留独立静态清单交叉断言
- **端点与鉴权**：`miniMaxV1Base` 与 `miniMaxV2Base` 从有效 `BaseURL` 规范化 `/v1` 与 `/v2` 基地址；全部请求经过 `platform.NewHTTPClient` 守卫。仅同源 API 与文件接口附带 `Authorization: Bearer <APIKey>`，跨源下载与跨源重定向不携带认证头；任何错误消息均对 `APIKey` 做脱敏替换。同步内联媒体 JSON 响应上限为 64 MiB（`miniMaxInlineMediaResponseLimit`），文件检索、视频提交/查询/取消等控制与查询响应上限为 4 MiB（`maxResponseBytes`），超出上限返回 `response_too_large`
- **本地 Blob 预处理**：驱动绝不发送本地回环媒体 URL。图片与 V1 Hailuo 视频首尾帧通过 `encodeInputDataURI` 编码为 `data:<mime>;base64,...`（V1 图片上限 10 MiB，H3-Image 上限 64 MiB）；V2 H3 视频参考图片（≤ 30 MiB）、视频（≤ 50 MiB）与音频（≤ 15 MiB）通过 `uploadMiniMaxFile` 调用 `POST /v1/files/upload`（`purpose=video_generation_input`）获取 `mm_file://{file_id}`，并以 `json.Decoder.UseNumber()` 保留大整数 `file_id` 精度。媒体 MIME 优先按文件头魔数嗅探
- **提示词引用编译**：`ExecutionRequest.Prompt` 的文本 token 原样拼接，引用 token 按冻结槽位索引解析。V2 视频把通用媒体按实际上传顺序对每类媒体 1-based 编译为 `<Picture N>`、`<Video N>` 与 `<Audio N>`，固定首尾帧图片占用图片上传序但编译为 `首帧`、`尾帧`，因此重排槽位或交换首尾帧后上传顺序、`role` 字段与编译文本保持一致；V1 视频与图片驱动只接受图片引用。已引用的文本输入在引用位置原地展开且不重复追加，未引用文本输入追加在编译后提示词之后；TTS 将两者合并为最终合成文本。音乐纯音乐模式把未引用文本并入 `prompt`，歌曲模式把未引用文本作为 `lyrics`，旧型号缺少未引用歌词时继续返回既有校验错误。无法解析的槽位索引与不受当前驱动支持的媒体引用返回不可重试的 `prompt_ref_invalid`
- **模型协议与前置校验**：V1 `image-01`/`image-01-live` 与 H3 `MiniMax-H3-Image`（无图走 `/v1/images/generations`，有图走 `/v1/images/edits`；无图文生图关闭增强时禁止 `auto` 比例，有图编辑接口允许）、TTS（`POST /v1/t2a_v2`）与音乐（`POST /v1/music_generation`，区分 `music-2.0`/`2.5` 与 `2.6`/`3.0` 纯音乐及自动歌词能力）走同步 `SubmitModeSyncMedia`；V1 Hailuo（`POST /v1/video_generation`，拦截 `first-last-frame` + `512P` 与非 `MiniMax-Hailuo-02` 型号，不支持取消）与 V2 H3（`POST /v2/video_generation`，上传前校验文生视频/纯文本参考与 `MiniMax-H3-Lite` 全能参考禁止 `adaptive` 比例及全能参考 9 图 / 3 视 / 3 音 / 12 总量上限）走异步 `SubmitModeAsyncMedia`
- **分阶段错误与生命周期**：兼容 V1 `base_resp` 与 V2 `OaiError`；`loopback_blocked`、上传前/提交前拦截与明确 4xx/业务拒收返回 `Retryable: false`，主提交后网络/超时/5xx/暂态错误返回 `Retryable: true` 进入 `uncertain`。`GetTask` 将 HTTP 404 或 `invalid task_id`（含 7 天保留期过期）映射为 `RemoteStatusNotFound`；`Download` 在缺少定位符时先调 `GetTask` 重查刷新，再通过 `/v1/files/retrieve`（空链接回退 `/v1/files/retrieve_content`）或 V2 `content.url` 流式返回 `MediaOutput.Body`。V2 `Cancel` 先查 `GetTask` 确认远端仍为 `queued` 才发 `DELETE /v2/video_generation/{task_id}`，避免误删已进入 `running`、`succeeded` 或 `failed` 的任务

`TaskSummary` 暴露任务 ID、项目与节点、节点类型、服务商与模型、十态 `TaskStatus`、远端标识、取消能力、进度、脱敏错误、产出素材、创建/更新/完成时间。`GetTask` 读取单任务，`ListProjectTasks` 按创建时间和 ID 倒序返回项目任务，`WithdrawTask` 只撤回 `local_queued`，`CancelTask` 只处理 `queued` 且 `supports_cancel` 为真的任务，`RefreshTask` 同步等待一次远端查询的持久化摘要：正在轮询的 `queued`/`running` 任务唤醒现有 worker 立即重查，其他可重查状态尝试立即获取并发槽位，后续处理由 worker 接续，`AbandonTask` 先落本地终态再取消局部 worker

持久化未终结状态为 `local_queued`、`submitting`、`queued`、`running`、`downloading_archiving` 与 `uncertain`，终态为 `succeeded`、`failed`、`cancelled` 与 `abandoned`。提交只从 `local_queued` 进入 `submitting`；异步接受保存远端标识后进入 `queued` 或 `running`；远端完成先落 `downloading_archiving`；结果不确定落 `uncertain`。任何终态在同一事务中删除 `generation_task_inputs` 冻结行，任务摘要、配置字段与项目关联继续保留

运行时普通任务状态更新写入非终态时将 `finished_at` 置为 `0`；运行时任意终态写入（含普通终态与媒体、文本成功归档）均将 `finished_at` 与 `updated_at` 统一为同一时间戳

每个任务在同一时刻只允许一个拥有并发槽位的 worker 执行，调度器按全局并发上限和 `provider_id` 上限派发，跨节点并行、同节点串行。自动派发和手动控制共用配额判断，配额从当前运行的任务推导。`RefreshTask` 对正在轮询的 `queued`/`running` 任务立即唤醒现有 worker 执行一次远端查询并同步等待该次查询的持久化摘要；对正在下载归档、已有排队控制命令或无空闲并发槽位时返回 `ErrTaskBusy`。`WithdrawTask` 与派发在 `Store.WithWrite` 中竞争，先提交的一方决定状态

`CancelTask` 只接受 `queued`、具备非空远端标识且 `supports_cancel` 的任务。命令入队、回包等待、Provider 连接准备、远端 `Cancel` 与确认 `GetTask` 共用 `time.Now().Add(CancelTimeout)` 形成的单一绝对期限；caller context 结束只停止调用方等待，worker 继续确认并以任务 context 落盘。Provider 连接准备跨越期限后跳过本次远端 Cancel，并继续普通轮询。确认查询中明确的 `running` 或终态保持结果优先，查询错误与未确认状态统一等待；确认期限到达且已有回包时返回回包摘要，否则立即返回零值摘要和 `context.DeadlineExceeded`；worker 最终落盘带原远端标识的 `uncertain` 或已确认状态

明确非重试的提交错误、驱动或连接构建失败直接进入 `failed`。空状态与 `unknown`、任意未知状态共用同一失败判定：非空且不可重试的错误先关闭未接收媒体，再落 `failed` 并保留原错误与远端标识；只有空状态携带远端标识时进入 `queued` 继续查询，其余未确认值落 `uncertain`。传输中断、超时或没有分类结果进入 `uncertain`，已经解析出的远端标识与进度随状态保留。远端查询统一映射 `queued`、`running`、`completed`、`failed`、`not_found`、`cancelled` 与未知状态，未知状态写 `uncertain`；`completed` 先落 `downloading_archiving`，再把查询得到的 `RemoteOutput` 原样交给 `Download`

运行时普通任务状态更新中，任务状态、远端标识、进度、错误与产出均未变化的重复更新返回原摘要并保留 `UpdatedAt`，不发布 `task/updated` 或节点通知；任一字段实际变化时，事务提交成功后才发布 `task/updated`，且仅当本次实际写入的目标状态为终态时发布 `node/updated`，订阅回调读到的已是提交后的摘要

`Nodes.SubmitNodeTask` 在节点写作用域内读取当前草稿与连线，展开直接输入，先执行 `ValidateDraft(ForSubmit: true)`，再合并模式默认参数与合法覆盖，写入任务和 `generation_task_inputs`。`SubmitTask` 在成功时返回提交后回调，节点外层写作用域退出后同步执行该回调；回调依次发布 `task/created`、`node/updated`，然后唤醒调度器。失败不发布通知也不入队。冻结输入只保存实际使用的素材身份、Blob 身份、类型、角色、名称与有序冻结槽位；空输入不会写入冻结行，并因未满足必填角色或文本参考替代而可能触发 `role_required` 或 `prompt_required`。冻结提示词与输入在同一读边界内改写：`config.Prompt` 的 `slot_id` 引用按跳过空槽后的冻结顺序映射为 `slot_index`，并以源节点当前名称或去掉扩展名的素材名冻结 `fallback_label`；存在无法解析为冻结输入的引用时拒绝提交。任务以 `[]asset.ArchivedPromptToken` 的 JSON 形式保存到 `generation_tasks.prompt`

## 启动恢复与退出协作

应用在数据库迁移与孤立归档清理完成后调用 `Start`。`Start` 固定注册表，在调度循环启动前依次执行文本重启专项恢复与通用启动恢复扫描。两个阶段各自有独立的写事务提交边界，只在存在待写语句时开启事务；无匹配记录或无可写语句时保持记录原状且不发布通知。第一阶段失败时不进入第二阶段且不发布该批变化；第二阶段回滚不会撤销第一阶段已提交的任务状态、冻结输入清理或已发布通知。任一阶段失败都会中止启动

文本重启专项恢复按 `created_at, id` 扫描 `node_kind='text'`、状态为 `local_queued` 或 `running` 且 `remote_task_id` 为空的任务。存在记录时，在写作用域内读取完整批次后取得该阶段统一时间戳，以单事务将全部匹配任务写为 `failed`、写入 `文本生成因应用重启中断，已保留原正文`、将 `updated_at` 与 `finished_at` 置为该时间戳，并在同一事务清理冻结输入。节点原有正文、`output_asset_id`、进度及未赋值字段保持不变；提交后按扫描顺序逐任务依次发布 `task/updated` 与 `node/updated`

通用启动恢复扫描在进入写作用域前取得该阶段统一时间戳，再按 `created_at, id` 扫描第一阶段后剩余的全部未终结任务。无待写语句时不开启事务且不发布变化，但仍会将已有远端标识的任务加入恢复队列。无远端标识的 `local_queued`、`running`、`downloading_archiving` 以各自原有中断说明写 `failed`，同一事务清理冻结输入、将 `updated_at` 与 `finished_at` 置为该时间戳并保留进度、`output_asset_id` 等未赋值字段；无远端标识的 `submitting` 写 `uncertain`，保留冻结输入、`finished_at`、进度与产出素材；其他无远端标识的 `queued` 与已有 `uncertain` 保持原记录。有远端标识的 `submitting` 仅将状态改为 `queued` 并更新 `updated_at`，随后与其余全部带远端标识的未终结任务按扫描顺序进入恢复队列。事务提交后按扫描顺序发布变化，终态先 `task/updated` 后 `node/updated`，非终态只发布 `task/updated`；随后入队并启动调度循环

| 重启前状态 | 有无 `remote_task_id` | 启动处理 |
| --- | --- | --- |
| 文本 `local_queued`、`running` | 无 | 第一阶段落 `failed`（`文本生成因应用重启中断，已保留原正文`），保留节点正文、`output_asset_id` 与进度，清理冻结输入并解锁 |
| 其余 `local_queued`、`running` | 无 | 第二阶段落 `failed`，错误说明为中断原因，清理冻结输入、解锁并保留草稿 |
| `downloading_archiving` | 无 | 第二阶段落 `failed`，错误说明为同步媒体归档未完成，清理冻结输入、解锁并保留草稿 |
| `submitting` | 无 | 第二阶段落 `uncertain`（`提交期间应用中断，远端状态待确认`），保留冻结输入、`finished_at`、进度与产出素材并保持锁定 |
| `queued`、`uncertain` | 无 | 保持原记录与未终结锁定 |
| `submitting` | 有 | 先转 `queued`，再进入恢复队列 |
| `local_queued`、`queued`、`running`、`downloading_archiving`、`uncertain` | 有 | 保持原记录并进入恢复队列 |

恢复任务只复用已持久化的 `remote_task_id` 调用 `GetTask`，不会重新调用 `Submit`；恢复队列先于后续普通派发执行。恢复 worker 对每个恢复任务先重新构建驱动连接并调用一次 `GetTask`。连接构建失败落 `failed`，查询错误、超时或状态落盘失败落 `uncertain` 并保留原远端标识，`failed` 与 `not_found` 落 `failed` 并写入安全错误消息，`completed` 转 `downloading_archiving` 后用最新输出定位下载并原子归档，`queued` 与 `running` 接续现有轮询。重启前已处于 `downloading_archiving` 的任务同样先查询一次，避免使用过期的输出定位

`ActiveLocalTaskCount` 只统计 `local_queued`、`submitting`、`queued`、`running` 与 `downloading_archiving`，`uncertain` 与终态不计入退出确认。`PauseForQuit(ctx, graceTimeout)` 设置 engine 暂停，拒绝新的 `SubmitTask` 与派发，并在 `submittingIdle` 可用时最多等待 `graceTimeout` 让在途提交落盘远端标识。`ResumeFromQuit` 在保存阶段失败后清除暂停并唤醒 dispatcher；清理成功后的 `Close` 不会恢复调度。桌面退出顺序与 `ErrQuitSaveFailed` 语义由 [platform](../platform/README.md#退出协调) 维护

## 成果归档

`OutcomeStatementBuilder` 由应用装配注册，当前节点实现由 `NewOutcomeStatementBuilder` 提供，包含 `BuildMediaOutcomeStatements(context.Context, MediaOutcome)` 与 `BuildTextOutcomeStatements(context.Context, TextOutcome)` 两个方法。generation 只在已持 `Store.WithWrite` 时调用构造器；实现只构造接入所需的数据库语句，媒体路径只构造 `nodes` 更新语句，文本路径构造正文素材与 `nodes` 更新语句，不开启事务，也不发布通知。`MediaOutcome` 携带目标节点身份、generation 预分配的 `VersionID` 与输出素材的项目、类型和标识，`MediaOutcomePlan` 返回 `Statements`、本次 `VersionNumber`、由节点名称清洗得到的 `ArchiveBaseName` 与资源变化；`TextOutcome` 携带目标节点身份与完整正文，`TextOutcomePlan` 返回 `Statements`、`OutputAssetID` 与资源变化

媒体归档先用 `asset.PrepareMedia` 在写锁外写入受管文件、完成格式探测与 `Sync`。generation 在写锁内重新读取仍为 `downloading_archiving` 的任务并构造 metadata（`AssetMetadata.Prompt` 仍为纯文本期间，由冻结文本 token 与 `@fallback_label` 投影填充），预分配 `VersionID`，调用 `BuildMediaOutcomeStatements` 取得 `VersionNumber`、`ArchiveBaseName` 与节点 SQL，再以 `<ArchiveBaseName>-V<VersionNumber><真实媒体扩展名>` 调用 `PreparedMedia.SetAssetName` 覆盖待插入素材名；扩展名取自探测后的 `PreparedMedia.Blob.RelativePath`，不采用驱动回退文件名。随后通过一次 `store.Transaction` 依次提交 `blobs`、`project_assets`、`asset_metadata`、`asset_metadata_inputs`、`generation_versions`、`nodes`、任务成功状态及冻结输入删除。版本行插入由 generation 内部完成，不向节点公开版本插入入口；节点只更新当前素材、选用版本、类型固定状态与 `next_version_number`。事务失败时整批回滚并由 `PreparedMedia.Release` 删除未接入文件；成功后退出写锁调用 `PreparedMedia.Commit()` 转移媒体文件所有权，再依次发布 `node/updated`、媒体 `asset/created` 与 `task/updated`

文本归档在完整流结束后重新读取仍为 `running` 的任务，经 `BuildTextOutcomeStatements` 在同一写作用域内准备正文素材与 `nodes` 更新。目标当前素材标识为空时使用 `CreateTextStatements`；非空时使用 `EditTextStatements` 并复用写时分离，可能原地更新或创建新素材。`TextOutcomePlan.OutputAssetID` 作为任务成功结果，正文素材语句、节点更新、任务成功状态与冻结输入删除在同一事务提交，不写 `generation_versions` 或 metadata。事务提交并退出写锁后依次发布 `asset/created` 或 `asset/updated`、`node/updated`、`task/updated`

归档事务前重新读取任务，任务已终结或不再处于 `downloading_archiving` 时丢弃本次文件。`asset.ErrInvalidMedia` 与不可重试 `TaskError` 进入 `failed`；其他有远端标识的下载、读流或归档错误进入 `uncertain`，没有远端标识的归档失败进入 `failed`。文本流完整结束后若正文经 `TrimSpace` 为空，任务以 `empty_output` 进入 `failed` 且不调用文本归档，已有正文保持不变。成功提交后按成果类型发布素材、节点与任务变化，失败或待确认不发布成功成果

`AssetUsages` 把未终结任务的冻结输入与现存 `generation_versions` 产出报告为一级硬拦截，供 [asset](../asset/README.md#两级删除) 在删除和文本写时分离时统一查询；冻结输入先按素材读取，再按任务 ID 有界批查 `generation_tasks`，并按 [TaskStatus 分类](engine_types.go) 判定未终结状态

## 任务表与项目删除

`Migrations()` 版本 3 创建 `generation_tasks`、`generation_versions` 与 `generation_task_inputs`。任务记录由 `generation_tasks` 保存，执行期冻结输入由 `generation_task_inputs` 保存，并以 `(task_id,slot_index)` 为主键在任务删除时级联删除。版本 3 同时创建任务索引、冻结输入素材索引、节点未终结任务唯一索引与 `generation_versions.task_id` 唯一索引。`HasNonTerminalProjectTasks` 供 [project](../project/README.md#项目删除) 在删除前查询。状态约束、未终结任务索引和退出计数使用 [TaskStatus 分类](engine_types.go)。`DeleteProjectStatements` 返回先删除版本再删除任务的语句

生成模块通过 [versions.go](versions.go) 向节点模块暴露版本行读取、计数、删除与恢复 SQL。`ListNodeVersionRows` 按 `version_number ASC, created_at ASC` 返回节点版本，`GetNodeVersionRow` 同时限定 `id` 与 `node_id`，`CountNodeVersions` 统计单节点版本数，`CountProjectNodeVersions` 批量返回项目内各节点版本数，`DeleteGenerationVersionStatement` 只删除指定节点拥有的单行。`RestoreVersionStatements` 在写作用域内恢复版本行，仅当 `task_id` 对应的任务仍存在、项目与节点一致且未被现有或其他本批版本占用时保留任务关联，否则写入 `NULL`。版本选取、当前内容切换与 metadata 恢复由 [node](../node/README.md#生成版本历史与配置恢复) 的业务写入口维护

`Start` 的启动收敛、恢复矩阵与退出暂停语义见 [启动恢复与退出协作](#启动恢复与退出协作)。`GetTask` 与 `ListProjectTasks` 用于读取持久化摘要，`RefreshTask(taskID)` 用于对单个有远端标识任务发起显式重查，两者都不重提远端提交请求

验证：`CGO_ENABLED=0 go test ./internal/generation` 与 `CGO_ENABLED=1 go test -race ./internal/generation`
