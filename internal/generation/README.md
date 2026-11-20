# generation

维护双轨服务商配置、模型能力目录、动态选项缓存与生成草稿的分级校验，公开契约见 [service 与 providers](providers.go)、[能力目录](catalog.go)、[动态选项](options_cache.go) 与 [校验](validation.go)

## 服务商配置

`New(store, changes, dataDir)` 从应用用户数据目录加载 `providers.json`。`dataDir` 为空时只在内存中维护状态，不读写磁盘；文件损坏时读取失败关闭，后续服务商操作返回错误且不覆盖原文件。目录权限为 `0700`，文件通过同目录临时文件、`Sync`、`Chmod(0600)` 与 `Rename` 原子替换。项目 SQLite 只保存草稿与任务中的不可变 `provider_id`，不保存认证凭据

`Provider` 保存不可变 `ID`、展示 `Name`、轨道、预设、站点、协议、可选 `BaseURL`、`APIKey`、`ManualModels` 与 `DiscoveredModels`。`CreateProvider` 用 `rand.Text()` 生成 `ID`；`Name` 去除首尾空白后必须非空且全局唯一。`ListProviders` 与 `GetProviderSummary` 返回脱敏的 `ProviderSummary`，只暴露 `HasAPIKey` 与 `APIKeyMasked`，并提供 `EffectiveBaseURL`、合并去重后的 `Models` 与当前 `LockedByTasks`

媒体轨道只接受 MiniMax 官方预设与 `cn`、`intl` 站点，模型清单由预设固定，不接受手动模型。文本轨道接受 MiniMax 官方预设或自定义服务商，协议限定为 `openai_chat`、`openai_responses`、`anthropic_messages` 与 `google_gemini`；自定义服务商必须填写 `BaseURL` 且不使用预设站点。`UpdateProviderInput` 的 `KeepAPIKey`、非空 `APIKey` 与 `ClearAPIKey` 分别表示保留、替换与清除凭据；`KeepAPIKey` 与 `ClearAPIKey` 同时为真时拒绝更新

写操作在 `store.WithWrite` 内（`store != nil` 时）获取服务商互斥锁；`UpdateProvider` 与 `DeleteProvider` 先把 `providers.json` 原子落盘，成功后同步更新内存 `service.providers` 与 `service.options`，再尽力写回 `provider_options.json`，缓存写入失败不撤销已提交的服务商变更或阻断通知。`providers.json` 落盘失败时不改写内存与选项缓存。`UpdateProvider` 返回的摘要复用提交前同一写锁内取得的任务锁定状态，落盘成功后不再查询数据库。出锁后发布 `platform.ProviderResource`。连接配置指纹由预设、站点、协议、有效 `BaseURL` 与凭据哈希组成，用于动态选项缓存与模型发现回写校验

## 未终结任务保护

`NonTerminalTaskStatuses` 是 `local_queued`、`submitting`、`queued`、`running`、`downloading_archiving` 与 `uncertain`；`HasNonTerminalProjectTasks` 与 `HasNonTerminalProviderTasks` 共用该集合。服务商存在未终结任务时，`DeleteProvider` 返回 `ErrProviderLocked`；`UpdateProvider` 拒绝修改 `track`、`preset_id`、`site_id`、`protocol` 或有效 `BaseURL`，修改凭据时必须传入 `ConfirmSameAccount`

## 双轨能力目录

能力按 `(provider_id, model_id)` 解析。`ListModels(ctx, nodeKind)` 返回全部可用服务商的模型，`ResolveProviderModel` 解析单个模型并在指定非空 `nodeKind` 不匹配时返回 `ErrModelNodeKind`。`ModelCapabilities` 携带 `ProviderID`、`ProviderName`、`Protocol`、`SupportsCancel`、输入模式、参数与约束

媒体轨道使用 `presets.go` 中的 MiniMax 静态型号矩阵，覆盖 H3 V2 视频、Hailuo V1 视频、H3 与 image-01 系列图片、TTS 与音乐型号。V2 视频声明 `text-to-video`、`first-frame`、`first-last-frame` 与 `omni-reference`，`SupportsCancel` 为真；V1 视频不支持取消。`MiniMax-H3` 与 `MiniMax-H3-Max` 支持 `480P`、`768P`、`1080P` 与 `2K`，默认 `768P`。图片与音频型号覆盖各自输入模式，TTS `voice_id` 为动态选项。MiniMax 官方预设同时为 `text` 节点提供 `MiniMax-M3.1-Flash` 与 `MiniMax-M3`

`Parameter.Advanced` 标记前端固定收纳到「更多参数」的进阶参数。V2 视频、V1 视频、H3 图片与 image-01 图片的 `prompt_optimizer` 默认值均为 `false` 且 `Advanced` 为真；`fast_pretreatment` 与 `aigc_watermark` 同样为进阶参数

文本轨道的模型列表由预设内置型号、`ManualModels` 与 `DiscoveredModels` 非破坏性合并去重。所有文本模型使用 `script` 输入模式，图片参考上限为 5。`InputMode.Limits` 始终序列化为空对象而非 `null`；`Roles`、`RoleRules` 与 `ParameterOverrides` 同样保持非空

`DefaultParams(model, modeID)` 返回节点草稿初始化使用的可编辑参数默认值；模式内 `Disabled` 参数不写入该字典，跨参数规则通过 `effectiveParamValue` 使用其强制默认值

## 连通性与模型发现

`PingProvider` 与 `PingProviderInput` 使用 `platform.NewHTTPClient` 创建的客户端，返回 `PingResult`；启用回环守卫时，非 loopback 请求及重定向返回 `platform.ErrLoopbackOnly`，跨主机或跨协议重定向会移除认证头与 Cookie。媒体 MiniMax 预设调用 `POST {base}/v1/get_voice`，请求体为 `{"voice_type":"system"}` 并使用 Bearer 认证。文本协议分别调用模型列表端点：`openai_chat` 与 `openai_responses` 使用 `GET {base}/models`，`anthropic_messages` 使用 `GET {base}/models` 或 `{base}/v1/models`，`google_gemini` 使用 `GET {base}/v1beta/models`。MiniMax 文本连接在有效站点后追加 `/v1`

`PingProviderInput` 在 `ReuseStoredAPIKey == false` 时完全使用输入字段，不读取 `ProviderID` 指向的已保存配置或凭据。`ReuseStoredAPIKey == true` 时，`Track`、`PresetID`、`SiteID`、`Protocol` 与 `BaseURL` 全部采用当前输入值，仅在输入 `APIKey` 为空时从已保存服务商补充 `APIKey`，因此可以测试清空 `BaseURL` 或切换轨道后的待保存配置；输入 `APIKey` 为空时必须提供 `ProviderID`

媒体 Ping 在 HTTP `2xx` 后解析 MiniMax 响应的 `base_resp`，存在非零 `status_code` 时返回包含 `status_msg` 的错误。文本 Ping 在 `401`、`403`、其他非 `2xx` 状态或网络错误时返回错误；状态码为 `404`、`405` 或 `501` 时返回 `OK = true`、`DiscoverySupported = false` 与手动填写模型标识的提示；其他 `2xx` 返回 `OK = true`、`DiscoverySupported = true`

`DiscoverProviderModels` 在锁外发起协议对应请求，状态码 `404`、`405`、`501` 或空列表时返回 `Supported = false` 与非空 `Notice`，不修改手动模型。成功返回去重后的 `DiscoveredModels` 与合并后的 `Models`。回写前重新加锁比较连接配置指纹，服务商已删除或指纹变化时返回错误且不写入。媒体预设不进行远程发现，直接返回固定模型

## 动态选项

`ListOptions(ctx, providerID, paramKey, refresh)` 当前支持 MiniMax 的 `voice_id`。缓存按 `(provider_id, param_key)` 保存在用户数据目录 `provider_options.json`，权限 `0600`，记录连接配置指纹、选项与更新时间。`refresh == false` 且指纹匹配时返回缓存；未命中时返回内置音色表

`refresh == true` 调用 `POST {base}/v1/get_voice`，请求体为 `{"voice_type":"all"}`，HTTP `2xx` 后同样校验 `base_resp`，再合并 `system_voice`、`voice_cloning` 与 `voice_generation` 并按 `voice_id` 去重。远端失败且存在有效缓存时返回缓存选项、`FromCache = true` 与 `RefreshError`；无缓存时返回错误。回写前同样校验服务商存在与指纹未变。`UpdateProvider` 改变连接配置或凭据以及 `DeleteProvider` 时，在 `providers.json` 持久化成功后清除对应服务商缓存

## 分级校验

`ValidateDraft` 接收 `ValidationRequest` 并返回 `ValidationResult`。`Errors` 阻断提交，`Warnings` 仅提示，草稿仍可保存。校验覆盖服务商与模型可用性、节点类型归属、输入模式、参考类型与角色兼容、角色互斥、角色与媒体数量上限、提交时的必填角色与提示词、参数存在性与取值，以及 `ParameterConstraint` 跨参数规则

`Input.Empty` 表示节点引用指向的源节点尚无当前内容。空输入仍参与类型与角色兼容、角色互斥、角色上限和媒体数量上限计数，但不满足角色必填或文本参考对提示词的替代；`ForSubmit == true` 时产生 `input_empty` 错误，草稿校验时产生同码警告并保留槽位

模式级 `ParameterOverride.Disabled` 为真时该参数不参与取值校验；若同时声明非空 `Default`，该值优先作为跨参数规则读取到的生效值，忽略草稿残留。`toggle` 只接受 `true` 与 `false`；`dynamic_option` 接受任意非空已选值。`ForSubmit` 为假时跳过必填角色与提示词检查

## 任务表与项目删除

`Migrations()` 版本 3 创建 `generation_tasks` 与 `generation_versions`。`NewProjectTaskChecker` 把项目未终结任务查询适配给 [project](../project/README.md#项目删除)。`DeleteProjectStatements` 返回先删除版本再删除任务的语句

验证：`go test ./internal/generation`
