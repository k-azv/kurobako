# generation

## 统一注册表契约与 Conformance 基座


[ADR 0012](../../docs/adr/0012-unified-provider-registry-and-capability-architecture.md) 与 [ADR 0013](../../docs/adr/0013-unified-lro-engine-and-ambiguous-outcome-recovery.md) 的统一契约以纯领域命名落在核心根包：[binding.go](binding.go) 解析 `model/<vendor>/<model_id>`、`protocol/<vendor>/<protocol_id>` 与 `llm/<protocol>`；[schema.go](schema.go) 定义 `Provider-Owned Schema`（`Capabilities`、`ModeSpec`、`ParamSpec`、`ParamOption`、`ParamOverride`、`ParamConstraint`、`UploadRequirement`）及 `DefaultParamValues`、`EffectiveParamValues`、`ValidateSchemaInputs` 纯函数；[param_reader.go](param_reader.go) 提供受控只读类型安全 `ParamReader`（`NewParamReader` 供 `ValidateExtra`，`NewTrackedParamReader` 的零死参数审计仅统计 `Submit` 阶段）；[contracts.go](contracts.go) 定义 `MediaProtocol`、`AsyncPoller`、`TaskCanceller`、`DynamicOptionSource`、`Prober`、`ExtraValidator`、`FileUploader`、`ModelDiscoverer` 与 `LLMProtocol` 四类流事件契约；[registry.go](registry.go) 维护全局 `Registry`，`Freeze` 交叉校验内置模型协议引用、预设站点与绑定并按注册顺序返回防御性拷贝查询；[prompt_runtime.go](prompt_runtime.go) 导出 `CompilePrompt`、`CompileTextPrompt`、`SniffMediaMIME` 与 `ReadMediaInput` 供实现子包复用；[engine_types.go](engine_types.go) 为 `Connection` 增加 `Fingerprint`，为 `TaskError` 增加 `json:"-"` 的 `Disposition` 与 `RetryAfter`

[conformance](conformance/doc.go) 是仅允许测试导入的共享驱动器，无独立 build tag，默认随 `bun run test:go` 在纯内存与回环 HTTP 上运行：`RunVendorSuite` 执行 Registry 与 Schema 自检、`ModelPayloadChecks`/`ProtocolPayloadChecks` 漏登记硬拦截、`Submit` 阶段 `ParamReader` 未读与未声明读取检查、`Validate-Submit` 一致、`InvalidExtraCases`、出站载荷断言、重定向凭据守卫及中英文出站请求体逐字节一致；`RunLLMSuite` 强制每条 `llm/*` 协议登记夹具并覆盖四类流事件、`stream_truncated`、`MaxOutputTokens <= 0` 兜底、思考开关载荷、多模态图片输入、429 额度与限流分类、只读 `Prober`、凭据守卫及可选 `MetadataChecks`

[llm](llm/doc.go) 实现四套标准文本流式协议（`llm/openai_chat`、`llm/openai_responses`、`llm/anthropic_messages`、`llm/google_gemini`）与 `models.dev` 元数据装饰层：`Register` 一次性向全局 `Registry` 注册协议与 `TextMetadataLookup`；`Stream` 产出 `EventTextDelta`、`EventReasoningDelta`、`EventKeepalive` 与 `EventDone`，出站请求不携带 `temperature`/`top_p`，`ReasoningEnabled=false` 与 `ReasoningEffort=off` 分别对应省略推理字段与按厂商真实 API 语义构造的禁用载荷，未收到协议完成信号即遇 EOF 判不可重试 `stream_truncated`；共享客户端经平台凭据作用域守卫，拦截 2xx JSON 业务错误、区分 429 额度耗尽与限流并对 `APIKey` 脱敏；内嵌压缩快照 `llm/models_dev_snapshot.json.gz` 作为离线兜底，`RefreshAsync` 后台单飞刷新至应用数据目录独立缓存 `models_dev_cache.json`（损坏静默回退），`LookupTextModel` 按原始 ID → 去前缀 bare ID → 归一化 ID 三级匹配自动补全默认元数据

维护单一 `generation.Service` 内的注册表、供应商持久化存储与只读保护、节点模型状态解析端口、动态选项缓存、连通性与远端目录发现、生成配置分级校验与进程内任务引擎；公开契约见 [providers.go](providers.go)、[providers_store.go](providers_store.go)、[provider_cache.go](provider_cache.go)、[model_catalog.go](model_catalog.go)、[node_resolve.go](node_resolve.go)、[options_service.go](options_service.go)、[connectivity.go](connectivity.go)、[catalog.go](catalog.go)、[validation.go](validation.go) 与 [engine.go](engine.go)

## 供应商持久化存储与只读保护

`New(store, changes, dataDir)` 仅构造内存态服务与空 `Registry`，不触碰磁盘；装配顺序为注册全部协议与预设、`Registry().Freeze()`、`LoadProviders()`，最后 `Start` 启动任务引擎。`providers.json` 的 `schema_version` 必须为 `1`，目录 `0700`、文件 `0600`、缩进格式化并以同目录临时文件 `Write`、`Sync`、`Chmod`、`Rename` 原子替换（[providers_store.go](providers_store.go)、[providers.go](providers.go)）；项目 SQLite 只存不可变 `provider_id`，不存凭据

`Provider` 字段为 `id`、`name`、`preset_id`、`site_id`、`base_url`、`api_key`、`models`、`created_at`、`updated_at`；`id` 与去空白后的 `name` 非空且全局唯一，模型 `model_id` 在单供应商内唯一。预设实例的 `preset_id` 必须存在于冻结的 `Registry`，身份与 `preset_id` 创建后不可变；`site_id` 与 `base_url` 覆盖互斥，自定义供应商禁止 `site_id` 且必须提供合法 `base_url`。`GetProvidersState` 返回 `status`（`ready`、`recovered_from_backup`、`read_only_protected`）、脱敏 `ProviderSummary`（`has_api_key`、`api_key_masked`、`effective_base_url`、`active_task_count`、`models` 投影）与可选 `recovery` / `protection`；`GetRegistryCatalog` 返回会话只读目录

正常写盘前同步轮转 `.bak`（仅当现有主文件可被合法校验），成功后若原状态为 `recovered_from_backup` 自动清空恢复提示；落盘失败不修改内存。主文件损坏且 `.bak` 合法时，将损坏主文件拷贝留档为 `providers.json.corrupt.<UTC timestamp>` 并原子恢复主文件，签发 `recovery.event_id`；主备双损坏或版本不符时进入 `read_only_protected`，不覆写任何原文件，阻断写操作、探针、发现与任务提交并返回 `provider_store_protected`。`ReloadProviders` 重读磁盘；`ResetProvidersConfig` 先将损坏主/备文件拷贝留档为 `.corrupt.<timestamp>`，再原子写入空白 `schema_version: 1` 配置并删除 `.bak`；`OpenProviderConfigFile` 仅放行 `primary`、`backup` 与已登记 `corrupt` `file_id` 的目录内常规文件，越界或符号链接返回 `provider_config_file_forbidden`

`CreateProvider` 校验名称、连接与模型后写盘；`UpdateProvider` 使用唯一权威 `api_key_mode`（`keep` / `replace` / `clear`），在打开 SQLite 写事务内查询未终结任务数；`DeleteProvider` 与写盘均发布 `platform.ProviderResource`，任一任务创建或进入终态时与任务事件同批发布 `provider/tasks_changed`

单数组 `models` 中 `model_id` 在单供应商内唯一（重复返回 `provider_model_id_duplicate`），每条 `ModelEntry` 持久化 `model_id`、`node_kind`、`source`、`enabled` 与可选 `alias`、`binding`、指针型 `text_overrides`（`vision` / `reasoning` 为 `*bool`，`max_output_tokens` 为 `*int`）。仅 `source == "builtin"` 且未改绑、无别名、无覆写的纯内置条目在启用时落盘最小 `{ model_id, node_kind, source: "builtin", enabled: true }` 并由 `Registry` 实时解析默认 `binding`，取消勾选直接从数组移出；显式条目与升级后同名的手动条目保留 `source: "manual"` 与全部配置，关闭开关仅置 `enabled: false`；远端条目改绑自动转为 `source: "manual"`。`TextOverrides` 仅文本模型允许，三项全空落盘为 `nil` 且 `max_output_tokens <= 0` 返回 `provider_config_invalid`

文件级校验通过但单条 `binding` 无法在 `Registry` 解析时不进入只读保护态，凭持久化 `node_kind` 软降级为 `binding_status: "unavailable"` 且 `binding_display_name` 回退原始 `binding`；`LoadProviders` 仍按文件级规则（`schema_version`、唯一 `id`/`name`/`model_id`、`preset_id` 与连接配置）校验。`UpdateProvider` 与 `EnableProviderModel` 仅对新增、改绑与从禁用重新启用的条目强制解析校验（非法返回 `provider_model_binding_invalid`，跨 `node_kind` 改绑返回 `provider_model_rebind_kind_mismatch`），未改动且保持原状的既有坏条目（无论 `enabled` 原值）原样放行，确保多条坏绑定可逐条修复或删除。`EnableProviderModel` 对显式禁用条目仅翻回 `enabled: true` 无损保留其余字段，对纯内置与有效远端快照写入启用项并广播 `provider` 变更，不受在途任务锁限制

可重建缓存 `<dataDir>/provider_cache.json`（`schema_version == 1`，目录 `0700`、文件 `0600` 原子写）由单把互斥锁串行管理 `discovery` 与 `options` 双分区且互不覆盖：`discovery` 按供应商保存远端目录快照，`options` 以 `providerID + "\x00" + modelID + "\x00" + paramKey` 为键并保存 `conn_fingerprint + "|" + binding.Raw` 的选项指纹，确保单模型改绑协议后旧缓存立即失效且在途旧刷新回包写盘前被拒收；`conn_fingerprint` 统一由 `Connection.Fingerprint()` 基于有效 `BaseURL` 与 `api_key` 计算且不存明文。缓存文件缺失、损坏或版本不符时静默清空重建，绝不触发主配置只读保护态；`LoadProviders` 加载缓存，`UpdateProvider` 仅在连接指纹变化时、`DeleteProvider` 删除供应商时与 `ResetProvidersConfig` 重置时清理对应缓存分区且缓存写失败不回滚主配置

## 未终结任务保护

未终结状态为 `local_queued`、`submitting`、`queued`、`running`、`downloading_archiving`、`uncertain`。供应商存在未终结任务时仅锁定 `site_id`/`base_url` 修改（返回 `provider_locked`）与删除（返回 `provider_locked_delete`），改名、替换或清空 API Key 及模型增删改仍放行；`ProviderSummary.active_task_count` 实时查询任务表。`EnsureNodeWritable`/`EnsureNodesWritable` 在节点有未终结任务时返回 `ErrNodeLocked`；[node](../node/README.md#生成任务与锁) 的内容、配置与提交写入口调用它，连线与 `RenameNode` 不检查

## 注册表目录与能力投影

`RegistryCatalog` 聚合 `presets`（`supported_node_kinds` 固定按 `video / image / audio / text` 排序，`builtin_models` 携带完整内置模型与展示名）、全局 `builtin_media_models`、`media_protocols` 与 `llm_protocols`，前端通过 `GetRegistryCatalog` 渲染勾选目录与类型筛选

`resolveProviderModels` 按唯一优先级 `用户显式配置 > 预设内置定义 > 当前有效远端发现快照 > unavailable` 合并去重，按绑定解析 `model/<vendor>/<model_id>`、`protocol/<vendor>/<protocol_id>` 或 `llm/<protocol>`，生成 `ProviderModelView`（含 `binding_status`、`binding_display_name`、`stale`、文本能力有效值合并指针覆写、`can_configure` 与 `can_delete`）；媒体条目的 `binding_display_name` 在条目 `model_id` 与其绑定的内置媒体模型 `model_id` 一致时展示底层 `MediaProtocol` 展示名，以 `Same as` 引用其他内置模型时展示被引用内置模型的展示名；预设内置与远端发现同名时内置优先且不标 `stale`，仅完整远端快照缺失已启用 `source: "remote"` 条目时为 `stale: true`；删除仅移除用户显式条目并重走同一解析链（命中内置或有效远端快照且类型兼容时恢复为未勾选可选项）。`ListModels(nodeKind)` 仅返回已启用且绑定可解析、类型匹配的轻量 `ModelSummary{provider_id, provider_name, model_id, display_name, node_kind, binding_display_name}`，不携带模式、参数或约束规则表；只读保护态下返回空切片与 `nil` 错误

[node_resolve.go](node_resolve.go) 提供节点侧只读模型状态端口：`StoreStatus` 暴露供应商存储状态，`ResolveModelForNode(providerID, modelID, expectedNodeKind)` 返回 `ResolvedNodeModel`（`available` / `disabled` / `unavailable` 三态、`ProtectedMode`、`ProviderExists`、展示名、`NodeKindMismatch`、统一 `Capabilities`、`UploadSupport`、`HasFileUploader` 与 `ExtraValidator`），`DefaultModelForKind(nodeKind)` 按供应商与解析顺序返回首个启用且绑定可解析的默认模型。保护态下两者均返回 `unavailable` 或不存在而不抛错，保证节点配置、版本历史与撤销在只读保护态下可读；文本模型能力投影为固定 `script` 模式（`Vision` 决定是否接受图片参考）与按需启用的 `reasoning_effort` 参数

## 连通性探针与预设远端发现

`PingProvider(input PingProviderInput)` 在草稿态校验身份、连接地址与 `api_key_mode("stored" | "inline")`，不校验 `name`、在途任务锁、别名、文本覆写或半成品模型项；`"stored"` 要求已保存供应商存在并复用其凭据，`"inline"` 严格使用输入 `api_key`（清空 Key 即空凭据，绝不回退磁盘旧值）。探针收集预设自身厂商 `Prober` 与已启用模型 `binding` 解析出的媒体协议或 LLM 协议 `Prober`（自定义供应商不提供厂商探针且不借用 `Same as` 被引用厂商探针），按 `ProbeSpec().ProbeKey` 去重后以并发上限 `4`、单探针超时 `15s` 在锁外执行，按收集顺序返回 `PingResult{Status, Items}`（`passed`、`partial`、`failed`、`unsupported`；零探针返回 `unsupported`）；失败项携带经 API Key 脱敏的 `platform.AppErrorPayload`，回环守卫下非 loopback 探测保留平台错误码，跨源重定向凭据剥离由平台受控客户端守卫

`DiscoverProviderModels(input DiscoverProviderModelsInput)` 仅面向实现 `ModelDiscoverer` 的预设，自定义供应商或未实现发现的预设直接返回 `Supported = false`。网络请求在锁外执行，写回前在同一服务锁临界区复核归属：已保存供应商连接指纹未漂移时合并部分失败快照（`Complete == false` 保留旧项并置 `complete: false`）或替换完整快照，写入 `provider_cache.json` 的 `discovery` 分区并按 `(provider_id, conn_fingerprint)` 校验后返回更新投影与广播 `provider` 变更，漂移则丢弃写盘并返回 `provider_config_changed`；未保存草稿或已修改未保存连接按 `(preset_id, conn_fingerprint)` 暂存于短时内存（TTL `10m`、最多 `32` 条 LRU）且不写盘，`CreateProvider` / `UpdateProvider` 落盘后按保存后的连接指纹自动将未勾选远端目录快照转正写入 `provider_cache.json` 并清除暂存，已勾选远端模型按 `source: "remote"` + `binding` 持久化（改绑自动转 `source: "manual"`）。`complete == true` 仅参与已启用 `source: "remote"` 条目缺失于快照时的纯计算 `stale` 投影，`builtin`、`manual` 与未启用条目不标失效

## 动态选项

`ListOptions(ctx, providerID, modelID, paramKey, refresh)`（[options_service.go](options_service.go)）按 `(provider_id, model_id)` 经统一绑定解析定位目标媒体协议并断言 `DynamicOptionSource`，校验参数声明 `DynamicOptions`，以含 `binding.Raw` 的选项指纹查询 `provider_cache.json` 的 `options` 分区；只读保护态返回 `provider_store_protected`，供应商或模型不存在返回 `provider_not_found` / `model_not_found`，参数不支持或协议未实现返回 `provider_dynamic_options_unsupported`。`refresh == false` 命中缓存返回 `source: "cache"`，否则返回 Schema `ParamSpec.Options` 兜底 `source: "builtin"`；`refresh == true` 在无内存锁与 SQLite 写锁状态下调用远端 `ListOptions(ctx, conn, remoteModelID, paramKey)`，失败或返回空列表时携带结构化 `refresh_error` 平滑降级为 `cache` 或 `builtin`，成功后在 `service.mu -> cache.mu` 锁序内复核供应商、绑定与选项指纹一致再写回缓存（过期响应不覆盖新缓存）；结果包含 `allow_custom_value`，开启该标志的参数在 `ValidateSchemaInputs` 中放行任意非空字符串

## 分级校验


`ValidateSchemaInputs(caps, modeID, prompt, inputs, params, forSubmit)` 是 [node](../node/README.md#生成任务与锁) 求值与提交共用的 Schema 分级校验纯函数，问题以 `ValidationIssue{Severity, Code, Field, Params}` 返回，不携带展示文案；覆盖输入模式、参考类型与角色兼容、互斥、角色与媒体上限、必填角色与提示词、参数取值、跨参数 `ParamConstraint` 与自定义值放行。`ParamConstraint` 以稳定 `Code` 与可选 `Params` 声明规则，违反时直接以该 `Code` 产出问题；`EffectiveSchemaParamValue` 计算模式覆写与锁定后的有效参数值供约束判断与自动吸附共用；协议高阶校验由 `ExtraValidator.ValidateExtra` 承担

`Prompt` 为 `[]PromptToken`；引用 token 仅在 `Inputs` 含同一 `slot_id`、输入非空且被当前模式接受时有效，否则返回 `prompt_ref_invalid`（`Params.reason` 区分 `missing_slot_id`、`empty`、`missing_slot`、`unavailable_in_mode`）；`PromptRefSlotIssues` 返回按 `slot_id` 索引的同类结构化问题映射。失效引用不阻断保存与重载，但阻断提交。配置校验按槽位检查，提交校验跳过 `Input.Empty` 空白连线。`Disabled` 参数不参与取值校验，非空 `Default` 优先作为跨参数规则生效值；`toggle` 只接受 `true`/`false`，`dynamic_option` 接受非空值，`ForSubmit` 为假时跳过必填检查

## 任务引擎

`Driver` 接口（`Submit`/`GetTask`/`Download`/`Cancel`/`StreamText`）及测试用 `RegisterMediaDriver`/`RegisterTextDriver` 为过渡期任务引擎桩保留；生产装配不注册任何 `Driver`，在新的 `MediaProtocol`/`LLMProtocol` 引擎接入前新任务提交返回 `ErrDriverUnavailable`。驱动只处理协议、流与文件传输，不写 SQLite、任务或节点状态

注册仅在 `Start` 前允许，拒绝空实现、重复键与启动后注册。媒体任务按冻结 `provider_id` 读取 `Provider`，用 `(preset_id, model_id)` 查找驱动；文本任务按模型绑定解析的 `LLM` 协议查找（缺失时回落 `openai_chat`）。`Start` 固定注册表，先做文本专项恢复与通用恢复扫描，再启动唯一调度循环；`Close` 停止派发、取消 worker context 并等待退出。恢复任务在只读保护态、供应商缺失或驱动不可用时直接挂起，不将远端在途任务误写为 `failed`

驱动出站提示词编译语法（MiniMax 固定首尾帧词与 `<Picture N>`/`<Video N>`/`<Audio N>`，以及多模态文本的 `图片 N`）由 [prompt_runtime.go](prompt_runtime.go) 提供，属于外部协议载荷，不随界面语言本地化，`en` 与 `zh-Hans` 界面语言下发往远端的编译载荷逐字节一致

驱动出站提示词编译语法（MiniMax 固定首尾帧词与 `<Picture N>`/`<Video N>`/`<Audio N>`，以及多模态文本的 `图片 N`）属于外部协议载荷，不随界面语言本地化，`en` 与 `zh-Hans` 界面语言下发往远端的编译载荷逐字节一致

驱动调用按 `provider_id` 构造连接，已发请求持有连接快照。`TaskError` 只携带稳定 `Code`、可选 `Params` 与 `Retryable`，驱动与引擎不写本地化文案；`TaskSummary` 暴露任务、状态、远端标识、取消能力、进度、结构化失败原因 `error_code` 与 `error_params` 及产出，错误文案由前端按当前界面语言渲染。`GetTask` 读单任务，`ListProjectTasks` 按创建时间倒序，`WithdrawTask` 只撤回 `local_queued`，`CancelTask` 只处理 `queued` 且可取消任务，`RefreshTask` 唤醒轮询任务重查，`AbandonTask` 先落本地终态再取消 worker

状态机：`local_queued` → `submitting`；异步接受后进入 `queued`/`running`；完成先落 `downloading_archiving`；不确定落 `uncertain`；终态为 `succeeded`、`failed`、`cancelled`、`abandoned`。终态同事务删除冻结行；非终态把 `finished_at` 置 `0`，终态统一时间戳。每个任务同时只允许一个 worker，调度器按全局与 Provider 上限派发；`RefreshTask` 在归档、控制命令排队或无空闲槽位时返回 `ErrTaskBusy`；撤回与派发在 `Store.WithWrite` 竞争

`CancelTask` 只接受 `queued`、有远端标识且可取消的任务。取消流程共用 `CancelTimeout` 期限；caller context 结束只停止调用方等待，worker 继续确认。确认中的 `running` 或终态优先，其余等待；期限到达有回包时返回摘要，否则返回 `context.DeadlineExceeded`；worker 最终落带原标识的 `uncertain` 或已确认状态

明确非重试的提交错误、驱动或连接构建失败直接落 `failed`；空状态与 `unknown` 共用失败判定：不可重试错误先关闭未接收媒体再落 `failed` 并保留错误与远端标识，只有空状态带标识时进入 `queued`，其余未确认值落 `uncertain`；传输中断、超时或无分类结果落 `uncertain`。未知查询状态写 `uncertain`；`completed` 先落 `downloading_archiving` 再交给 `Download`。变化时提交后发布 `task/updated`，仅终态发布 `node/updated`

`Nodes.SubmitNodeTask` 在节点写作用域内读取配置与连线，展开输入，执行 `ValidateConfig(ForSubmit: true)`，合并默认参数与合法覆盖，写入任务与冻结输入。`SubmitTask` 成功返回回调，在写作用域退出后发布 `task/created`、`node/updated` 并唤醒调度器，失败不通知也不入队。冻结输入保存实际素材身份、类型、角色、名称与有序槽位；空输入不写冻结行；`slot_id` 按冻结顺序映射为 `slot_index`，`fallback_label` 取源节点名称或去扩展名素材名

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

恢复任务只复用 `remote_task_id` 调 `GetTask`，不重新 `Submit`，且先于普通派发；只读保护态、供应商缺失或驱动不可用时挂起不改状态。连接失败落 `failed`，查询错误、超时或落盘失败落 `uncertain`，`failed`/`not_found` 落 `failed`，`completed` 转 `downloading_archiving` 后按最新输出归档，`queued`/`running` 接续轮询

`ActiveLocalTaskCount` 只计前五个未终结状态。`PauseForQuit` 暂停并最多等待 `graceTimeout` 让在途提交落盘；`ResumeFromQuit` 清除暂停并唤醒 dispatcher。退出顺序与 `ErrQuitSaveFailed` 见 [platform](../platform/README.md#退出协调)

## 成果归档


`OutcomeStatementBuilder` 由装配注册，node 的 `NewOutcomeStatementBuilder` 提供媒体与文本两个构造方法；generation 仅在已持写作用域调用，实现只构造语句、不开事务、不通知。媒体计划携带预分配 `VersionID` 并返回语句、版本号、归档主干名与资源变化，文本计划返回语句、`OutputAssetID` 与资源变化；装配须在 `Start` 前完成，否则归档阶段返回 `ErrOutcomeBuilderUnavailable`

媒体归档先在写锁外 `PrepareMedia` 写入受管文件并探测 `Sync`；generation 在写锁内重读 `downloading_archiving` 任务、构造 metadata、预分配 `VersionID`，调用构造器读取最新节点名称并分配本次版本号，按 `<清洗后节点名称>-V<版本号>.<扩展名>` 命名归档素材（素材名与版本行同源使用本次版本号，扩展名来自归档后识别的实际媒体格式，后续节点改名不回改历史素材名），再单事务提交素材、metadata 输入、`generation_versions`、`nodes`、任务成功与冻结输入删除。版本行由 generation 插入，节点只更新当前素材、选用版本、类型固定与 `next_version_number`；失败回滚并由 `Release` 清理，成功后 `Commit()` 并依次发布 `node/updated`、`asset/created`、`task/updated`

文本归档在流结束后重读 `running` 任务，空素材用 `CreateTextStatements`，非空用 `EditTextStatements`；正文、节点更新、任务成功与冻结输入同事务提交，不写版本或 metadata，提交后发布素材、`node/updated`、`task/updated`。归档前重读任务，状态不符时丢弃文件；`ErrInvalidMedia` 与不可重试 `TaskError` 落 `failed`，其他有远端标识错误落 `uncertain`，无标识失败落 `failed`；正文 `TrimSpace` 为空时以 `empty_text_output` 落 `failed`

## 任务表与项目删除


`Migrations()` 版本 9 创建 `generation_tasks`、`generation_versions`、`generation_task_inputs`；`generation_tasks` 以 `error_code` 与 `error_params`（JSON 对象，默认 `{}`）存储结构化失败原因，旧版本 schema 在启动时按整库重建策略替换。冻结输入以 `(task_id, slot_index)` 为主键并在任务删除时级联。版本 9 同时创建任务、冻结输入、节点未终结任务与版本任务索引。`HasNonTerminalProjectTasks` 供 [project](../project/README.md#项目删除) 删除前查询，`DeleteProjectStatements` 先删版本再删任务

[versions.go](versions.go) 向 node 暴露版本行读取、计数、删除与恢复：`ListNodeVersionRows` 按版本号与创建时间升序，`GetNodeVersionRow` 限定节点，计数与单行删除由 `CountNodeVersions`/`CountProjectNodeVersions`/`DeleteGenerationVersionStatement` 提供。`RestoreVersionStatements` 仅在任务存在、项目与节点一致且未被占用时保留任务关联，否则写 `NULL`；版本选取与 metadata 恢复由 [node](../node/README.md#生成版本历史与配置恢复) 维护

验证：`CGO_ENABLED=0 go test ./internal/generation/...` 与 `CGO_ENABLED=1 go test -race ./internal/generation/...`
