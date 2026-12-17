# generation

## 统一注册表契约与 Conformance 基座


[ADR 0012](../../docs/adr/0012-unified-provider-registry-and-capability-architecture.md) 与 [ADR 0013](../../docs/adr/0013-unified-lro-engine-and-ambiguous-outcome-recovery.md) 的统一契约以纯领域命名落在核心根包：[binding.go](binding.go) 解析 `model/<vendor>/<model_id>`、`protocol/<vendor>/<protocol_id>` 与 `llm/<protocol>`；[schema.go](schema.go) 定义 `Provider-Owned Schema`（`Capabilities`、`ModeSpec`、`ParamSpec`、`ParamOption`、`ParamOverride`、`ParamConstraint`、`UploadRequirement`）及 `DefaultParamValues`、`EffectiveParamValues`、`ValidateSchemaInputs` 纯函数；[param_reader.go](param_reader.go) 提供受控只读类型安全 `ParamReader`（`NewParamReader` 供 `ValidateExtra`，`NewTrackedParamReader` 的零死参数审计仅统计 `Submit` 阶段）；[contracts.go](contracts.go) 定义 `MediaProtocol`、`AsyncPoller`、`TaskCanceller`、`DynamicOptionSource`、`Prober`、`ExtraValidator`、`FileUploader`、`ModelDiscoverer` 与 `LLMProtocol` 四类流事件契约；[registry.go](registry.go) 维护全局 `Registry`，`Freeze` 交叉校验内置模型协议引用、预设站点与绑定并按注册顺序返回防御性拷贝查询；[prompt_runtime.go](prompt_runtime.go) 导出 `CompilePrompt`、`CompileTextPrompt`、`SniffMediaMIME` 与 `ReadMediaInput` 供实现子包复用；[engine_types.go](engine_types.go) 为 `Connection` 增加 `Fingerprint`，为 `TaskError` 增加 `json:"-"` 的 `Disposition` 与 `RetryAfter`

[conformance](conformance/doc.go) 是仅允许测试导入的共享驱动器，无独立 build tag，默认随 `bun run test:go` 在纯内存与回环 HTTP 上运行：`RunVendorSuite` 执行 Registry 与 Schema 自检、`ModelPayloadChecks`/`ProtocolPayloadChecks` 漏登记硬拦截、`Submit` 阶段 `ParamReader` 未读与未声明读取检查、`Validate-Submit` 一致、`InvalidExtraCases`、出站载荷断言、重定向凭据守卫及中英文出站请求体逐字节一致；`RunLLMSuite` 强制每条 `llm/*` 协议登记夹具并覆盖四类流事件、`stream_truncated`、`MaxOutputTokens <= 0` 兜底、思考开关载荷、多模态图片输入、429 额度与限流分类、只读 `Prober`、凭据守卫及可选 `MetadataChecks`

[llm](llm/doc.go) 实现四套标准文本流式协议（`llm/openai_chat`、`llm/openai_responses`、`llm/anthropic_messages`、`llm/google_gemini`）与 `models.dev` 元数据装饰层：`Register` 一次性向全局 `Registry` 注册协议与 `TextMetadataLookup`；`Stream` 产出 `EventTextDelta`、`EventReasoningDelta`、`EventKeepalive` 与 `EventDone`，出站请求不携带 `temperature`/`top_p`，`ReasoningEnabled=false` 与 `ReasoningEffort=off` 分别对应省略推理字段与按厂商真实 API 语义构造的禁用载荷，未收到协议完成信号即遇 EOF 判不可重试 `stream_truncated`；共享客户端经平台凭据作用域守卫，拦截 2xx JSON 业务错误、区分 429 额度耗尽与限流并对 `APIKey` 脱敏；内嵌压缩快照 `llm/models_dev_snapshot.json.gz` 作为离线兜底，`RefreshAsync` 后台单飞刷新至应用数据目录独立缓存 `models_dev_cache.json`（损坏静默回退），`LookupTextModel` 按原始 ID → 去前缀 bare ID → 归一化 ID 三级匹配自动补全默认元数据

维护单一 `generation.Service` 内的注册表、供应商持久化存储与只读保护、节点模型状态解析端口、动态选项缓存、连通性与远端目录发现、生成配置分级校验与进程内任务引擎；公开契约见 [providers.go](providers.go)、[providers_store.go](providers_store.go)、[provider_cache.go](provider_cache.go)、[model_catalog.go](model_catalog.go)、[node_resolve.go](node_resolve.go)、[options_service.go](options_service.go)、[connectivity.go](connectivity.go)、[catalog.go](catalog.go)、[validation.go](validation.go)、[engine.go](engine.go)、[engine_text.go](engine_text.go) 与 [text_stream.go](text_stream.go)

## 供应商持久化存储与只读保护

`New(store, changes, dataDir)` 仅构造内存态服务与空 `Registry`，不触碰磁盘；装配顺序为注册全部协议与预设、`Registry().Freeze()`、`LoadProviders()`，最后 `Start` 启动任务引擎。`providers.json` 的 `schema_version` 必须为 `1`，目录 `0700`、文件 `0600`、缩进格式化并以同目录临时文件 `Write`、`Sync`、`Chmod`、`Rename` 原子替换（[providers_store.go](providers_store.go)、[providers.go](providers.go)）；项目 SQLite 只存不可变 `provider_id`，不存凭据

`Provider` 字段为 `id`、`name`、`preset_id`、`site_id`、`base_url`、`api_key`、`models`、`created_at`、`updated_at`；`id` 与去空白后的 `name` 非空且全局唯一，模型 `model_id` 在单供应商内唯一。预设实例的 `preset_id` 必须存在于冻结的 `Registry`，身份与 `preset_id` 创建后不可变；`site_id` 与 `base_url` 覆盖互斥，自定义供应商禁止 `site_id` 且必须提供合法 `base_url`。`GetProvidersState` 返回 `status`（`ready`、`recovered_from_backup`、`read_only_protected`）、脱敏 `ProviderSummary`（`has_api_key`、`api_key_masked`、`effective_base_url`、`active_task_count`、`models` 投影）与可选 `recovery` / `protection`；`GetRegistryCatalog` 返回会话只读目录

正常写盘前同步轮转 `.bak`（仅当现有主文件可被合法校验），成功后若原状态为 `recovered_from_backup` 自动清空恢复提示；落盘失败不修改内存。主文件损坏且 `.bak` 合法时，将损坏主文件拷贝留档为 `providers.json.corrupt.<UTC timestamp>` 并原子恢复主文件，签发 `recovery.event_id`；主备双损坏或版本不符时进入 `read_only_protected`，不覆写任何原文件，阻断写操作、探针、发现与任务提交并返回 `provider_store_protected`。`ReloadProviders` 重读磁盘；`ResetProvidersConfig` 先将损坏主/备文件拷贝留档为 `.corrupt.<timestamp>`，再原子写入空白 `schema_version: 1` 配置并删除 `.bak`；`OpenProviderConfigFile` 仅放行 `primary`、`backup` 与已登记 `corrupt` `file_id` 的目录内常规文件，越界或符号链接返回 `provider_config_file_forbidden`

`CreateProvider` 校验名称、连接与模型后写盘；`UpdateProvider` 使用唯一权威 `api_key_mode`（`keep` / `replace` / `clear`），在打开 SQLite 写事务内查询未终结任务数；`DeleteProvider` 与写盘均发布 `platform.ProviderResource`，任一任务创建或进入终态时与任务事件同批发布 `provider/tasks_changed`

单数组 `models` 中 `model_id` 在单供应商内唯一（重复返回 `provider_model_id_duplicate`），每条 `ModelEntry` 持久化 `model_id`、`node_kind`、`source`、`enabled` 与可选 `alias`、`binding`、指针型 `text_overrides`（`vision` / `reasoning` 为 `*bool`，`max_output_tokens` 为 `*int`）。仅 `source == "builtin"` 且未改绑、无别名、无覆写的纯内置条目在启用时落盘最小 `{ model_id, node_kind, source: "builtin", enabled: true }` 并由 `Registry` 实时解析默认 `binding`，取消勾选直接从数组移出；显式条目与升级后同名的手动条目保留 `source: "manual"` 与全部配置，关闭开关仅置 `enabled: false`；远端条目改绑自动转为 `source: "manual"`。`TextOverrides` 仅文本模型允许，三项全空落盘为 `nil` 且 `max_output_tokens <= 0` 返回 `provider_config_invalid`

文件级校验通过但单条 `binding` 无法在 `Registry` 解析时不进入只读保护态，凭持久化 `node_kind` 软降级为 `binding_status: "unavailable"` 且 `binding_display_name` 回退原始 `binding`；`LoadProviders` 仍按文件级规则（`schema_version`、唯一 `id`/`name`/`model_id`、`preset_id` 与连接配置）校验。`UpdateProvider` 与 `EnableProviderModel` 仅对新增、改绑与从禁用重新启用的条目强制解析校验（非法返回 `provider_model_binding_invalid`，跨 `node_kind` 改绑返回 `provider_model_rebind_kind_mismatch`），未改动且保持原状的既有坏条目（无论 `enabled` 原值）原样放行，确保多条坏绑定可逐条修复或删除。`EnableProviderModel` 对显式禁用条目仅翻回 `enabled: true` 无损保留其余字段，对纯内置与有效远端快照写入启用项并广播 `provider` 变更，不受在途任务锁限制

可重建缓存 `<dataDir>/provider_cache.json`（`schema_version == 1`，目录 `0700`、文件 `0600` 原子写）由单把互斥锁串行管理 `discovery` 与 `options` 双分区且互不覆盖：`discovery` 按供应商保存远端目录快照，`options` 以 `providerID + "\x00" + modelID + "\x00" + paramKey` 为键并保存 `conn_fingerprint + "|" + binding.Raw` 的选项指纹，确保单模型改绑协议后旧缓存立即失效且在途旧刷新回包写盘前被拒收；`conn_fingerprint` 统一由 `Connection.Fingerprint()` 基于有效 `BaseURL` 与 `api_key` 计算且不存明文。缓存文件缺失、损坏或版本不符时静默清空重建，绝不触发主配置只读保护态；`LoadProviders` 加载缓存，`UpdateProvider` 仅在连接指纹变化时、`DeleteProvider` 删除供应商时与 `ResetProvidersConfig` 重置时清理对应缓存分区且缓存写失败不回滚主配置

## 未终结任务保护

`generation_tasks` 显式 10 态：6 个非终态 `pending`、`submitting`、`queued`、`running`、`archiving`、`uncertain` 与 4 个终态 `succeeded`、`failed`、`cancelled`、`abandoned`；`ActiveLocalTaskCount` 只统计前五个非终态。供应商存在任一非终态任务时仅锁定 `site_id`/`base_url` 修改（返回 `provider_locked`）与删除（返回 `provider_locked_delete`），改名、替换或清空 API Key 及单模型禁用、删除、同类型改绑均放行；`ProviderSummary.active_task_count` 实时查询任务表。`EnsureNodeWritable`/`EnsureNodesWritable` 在节点存在非终态任务时返回 `ErrNodeLocked`；[node](../node/README.md#生成任务与锁) 的内容、配置、类型切换、提交与删除写入口调用它，连线与 `RenameNode` 不检查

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

`SubmitTask` 在调用方写事务内解析 Provider 与启用模型的唯一 `binding`，检查节点无未终结任务与冻结输入素材归属，生成完整 `ExecutionSnapshot`（`version=1`、`provider_id`、`provider_kind`、`preset_id`、`site_id`、不含凭据的 `effective_base_url`、`model_id`、`binding`、`node_kind`、`input_mode`、求值后的有效参数、归档提示词、`FrozenInputDescriptor` 列表（asset/blob/mime/text_body/source_node_id）、三值 `cancel_capability`、`upload_purposes`、`allowed_auth_hosts` 与文本 `llm_capabilities`；仅 `api_key` 不进入快照），以 `status=pending`、`submit_evidence=not_sent` 写入 `generation_tasks` 与 `generation_task_inputs`，成功返回回调在写作用域退出后同批发布 `task/created` 与 `provider/tasks_changed` 并唤醒调度器

`Nodes.SubmitNodeTask` 在同一节点写事务内重读节点、配置与连线，展开输入并调用与读取视图共用的 `evaluateConfig`：`ValidateSchemaInputs`、协议可选 `ExtraValidator.ValidateExtra` 与强制 `FileUploader` 可用性校验产生的问题以 `config_validation_failed` 及结构化 `issues` 返回；双损坏只读保护态返回 `provider_store_protected`，禁用模型返回 `model_disabled`，缺失供应商/模型返回 `provider_unavailable_reselect` / `model_unavailable_reselect`，类型不匹配返回 `model_node_kind_mismatch`；失败不写任务或冻结行。通过后冻结归档提示词与冻结输入，由 `SubmitTask` 在同事务内完成参数求值与执行快照落盘

引擎采用两层并发骨架：`EngineOptions` 的 `GlobalSlotLimit`（默认 `4`）与 `PerProviderSlotLimit`（默认 `2`）构成 `activeSlots` 全局/单供应商配额，只约束 `submitting`、文本流式 `running` 与 `archiving`，不阻塞查询、`WithdrawTask`、`AbandonTask` 或控制动作；按 `task_id` 引用计数互斥的 `lockTask` 串行化单任务控制动作，等待槽位期间绝不持有 SQLite 写锁或引擎全局锁。`dispatchLoop` 每次最多读取 64 条 FIFO `pending` 候选，跳过单供应商满槽候选以消除队头阻塞；`runClaimedTask` 以 CAS `pending → submitting` 取得执行资格，文本任务分流至 [engine_text.go](engine_text.go) `runTextTask`，其余未接线媒体任务在分流点确定性落盘 `status=failed`、`submit_evidence=not_sent`、`error_code=execution_driver_unavailable`，同事务清理冻结输入、释放槽位并发布 `task/updated` 与 `provider/tasks_changed`

文本任务由 [engine_text.go](engine_text.go) 与 [text_stream.go](text_stream.go) 执行：`runTextTask` 按冻结槽位编译未引用文本与提示词引用（未引用文本在前、编译后的提示词在后，图片标签按发送顺序编号并受 32 MiB 上限约束），在 `streamCtx` 上消费 `LLMProtocol.Stream` 的四类事件；`EventKeepalive` 仅刷新上游读空闲计时器、不外推事件，流式期间绝不写 SQLite。增量按会话经 `EngineOptions.After` + `TextBatchInterval`（默认 60ms）节流合批为对外发布批次，经独立高频 `textStream` 事件频道发布 `{task_id, project_id, node_id, seq, text_delta?, reasoning_delta?, phase}`，`seq` 按对外发布批次单调递增且不参与 `resourceChanged` revision；`AttachTextTaskStream(taskID)` 与批次发布共享同一单任务会话锁，原子截取 `(snapshot, snapshot_seq)` 且仅返回已发布正文与思考快照（`awaiting_decision` 返回冻结正文 `frozen_text`），流式结束或会话关闭后返回 `attached: false`。终态提交前将未推增量作为末批发布，随后严格执行「先写 SQLite 终态成功，再发布 `closed` 批次并清空思考与正文缓存」，写库失败不关闭会话也不锁死节点；任务进入 `running` 发布 `task/updated`（不发布 `provider/tasks_changed`）；终态保护：正常 `EventDone` 且正文非空时单事务覆写文本节点正文、落 `succeeded`、清理冻结输入并同批发布节点变化、`task/updated` 与 `provider/tasks_changed`；`finish_reason == "length"` 时非空正文按成功落盘并持久化 `finish_reason = "length"`；`content_filter` 一律落 `failed(content_filtered)` 与 `finish_reason = "content_filter"` 且保留原正文；仅思考无正文落 `failed(empty_text_output)`；未收 `EventDone` 的异常 EOF 落 `failed(stream_truncated)`；网络、超时与协议错误透传协议层脱敏后的 `TaskError.Code`（超时 `request_timeout`、取消 `canceled`），所有失败与空输出路径绝不覆写原正文。写库使用独立 10s `dbCtx` 与 `streamCtx` 分离。文本成功覆写既有非空正文时，经装配注册的 `TextOverwriteUndoCoordinator`（[undo](../undo/README.md)）在 Level 0 `WithProjectExecLock` 内提交并在释放 `taskMu` 与写事务后登记 1 次 `text_body` 撤销记录；首次空节点产出与失败路径不入撤销栈

主动停止由 `StopTextTask(taskID)` 与 `ResolveStoppedTextTask(taskID, decision)` 在单任务互斥锁内以内存 `phase` 门控与 SQLite `status == 'running'` CAS 串行裁决：`streaming` 允许正常 `EventDone`、网络错误/EOF、`stop` 与 `PauseForQuit`；`StopTextTask` 先立即取消 `streamCtx` 并冻结完整正文，再返回精确 5 态 `{outcome, task, frozen_text?}`：`already_completed`、`already_terminal`、`cancelled_unchanged`（裁剪后正文为空，原正文不动且不入撤销栈）、`cancelled_saved_partial`（原节点为空时单事务写入已生成正文并落 `cancelled`，不入撤销栈）或 `awaiting_decision`（原正文非空且生成正文非空时保持数据库 `running` 与节点锁定、清空思考并发布 `awaiting_decision` 事件）。`awaiting_decision` 下重复 `StopTextTask` 幂等返回同一冻结快照，`AbandonTask`/`CancelTask`/`RefreshTask` 等未命中 `AllowedActions` 的控制动作返回 `task_state_conflict`，迟到的 `EventDone`、EOF 与取消错误在终态复核处静默丢弃；仅 `ResolveStoppedTextTask` 或 `PauseForQuit` 可提交终态。`ResolveStoppedTextTask` 同时复核内存 `phase == awaiting_decision` 与 SQLite `status == 'running'`，以独立 `dbCtx` 单事务落 `cancelled`：`"keep"` 覆写冻结正文并经 Level 0 `WithProjectExecLock` 在释放 `taskMu` 与写事务后登记 1 次 `text_body` 撤销，`"restore"` 保持原正文不入栈，非法 `decision` 返回 `invalid_decision`。所有写库路径仅在 SQLite 终态事务提交成功后才翻转 `phase = closed`、清空思考缓存并发布 `closed`，写库失败保持原 `phase` 与冻结正文以允许重试。`PauseForQuit` 同步取消全部活跃文本流（含 `awaiting_decision`）并以独立 `dbCtx` 结算 `failed(text_stream_interrupted)`，完好保留原正文并释放节点锁

`ProjectAllowedActions(task, protectedMode, textStopEnabled)` 是全仓唯一动作投影入口，基于状态、节点类型、`cancel_capability`、`HasRemoteLocator()`（持久化 `remote_task_id` 或 `remote_meta_json.direct_output.url`）、保护态与 `provider_missing` 输出非空 `allowed_actions`（`withdraw` / `cancel` / `stop` / `refresh` / `abandon` / `open_settings`）；文本 `running` 固定投影 `stop`。`GetTask` 与 `ListProjectTasks`（创建时间倒序）返回含 20 字段的 `TaskSummary`，`error_params` 恒为非 nil 映射，`protected_mode` 按当前只读保护态投影。`WithdrawTask` 仅撤回 `pending` 至 `cancelled` 并清理冻结输入；`AbandonTask` 仅对允许 `abandon` 的非终态（非文本）原子落 `abandoned` 并清理冻结输入，文本 `running` 等越权状态返回 `task_state_conflict`；`CancelTask` / `RefreshTask` 执行同样的 `AllowedActions` 门禁，远端核验与刷新执行链路随媒体引擎接入。`provider/tasks_changed` 仅与任务创建及进入 4 终态的任务事件同批发布，普通非终态流转不发布

## MiniMax 厂商包


[minimax](minimax/doc.go) 是面向统一契约的独立媒体厂商子包，通过 `Register(reg *generation.Registry, opts Options)` 单点注册 `video-v1`、`video-v2`、`image`、`image-v1`、`tts` 与 `music` 六套调用粒度协议、20 个内置媒体模型及 `minimax` 预设（`cn`/`intl` 站点、`MiniMax-M3.1-Flash` 与 `MiniMax-M3` 默认绑定 `llm/openai_chat`，附带账号级 `Prober` 与 `FileUploader`）；[models.go](minimax/models.go) 以纯数据声明能力，协议内零 `req.ModelID` 分支以支持 `Same as` 重命名模型

H3 视频仅 `MiniMax-H3-Max` 声明 `prompt_expansion_mode` 并映射到出站 `extra.prompt_expansion_mode`；`MiniMax-H3-Image` 文生图发出 `disable_prompt_enhanced`，`reference` 模式通过 `ParamOverrides` 隐藏且 `ValidateExtra` 在关闭增强且画幅自适应时要求有效 `aspect_ratio`；TTS 动态 `voice_id` 由 `POST /v1/get_voice` 合并去重并允许手输自定义音色，音乐模型通过 `ValidateExtra` 校验歌词与风格前置条件

同步图片与音频协议在远端返回下载 URL 时直接返回 `DirectOutput{URL}` 而不在 `Submit` 下载；`video-v2` 优先消费 `FileUploader` 填充的 `mm_file://` 引用，缺失时降级 Base64 data URI 并限制 64 MiB 请求体，取消能力为 `queued_only` 且 `Cancel` 先 `Poll` 核验四态；错误按 `FailureNotSent`、`FailureRejected`、`FailureFileExpired`、`FailureDirectURLExpired` 与 `FailureUnknown` 分类

[uploader.go](minimax/uploader.go) 的 `FileUploader` 将 `mm_file://<file_id>` 缓存于 `<dataDir>/minimax_upload_cache.json`（目录 `0700`、文件 `0600` 原子写，6 天 TTL，键为 `(provider_id, conn_fingerprint, blob_id, purpose)` 长度前缀键），损坏静默清空重建，`Invalidate` 按 `expectedRef` 比较后删除；[conformance_test.go](minimax/conformance_test.go) 全量接入 `conformance.RunVendorSuite` 并覆盖六套协议与全部模型出站断言

## 启动与退出生命周期

应用在迁移与孤立归档清理后调用 `Start(ctx, options)`：规范化引擎配置并启动唯一 `dispatchLoop`，唤醒已有 `pending` 任务；`Close` 取消引擎上下文、等待调度循环与活动任务退出、关闭空闲 HTTP 连接并关闭排空文本流事件 hub；`PauseForQuit`/`ResumeFromQuit` 切换暂停闸门并唤醒调度器，`PauseForQuit` 同时同步断流并结算全部活跃文本流（含 `awaiting_decision`）为 `failed(text_stream_interrupted)`、保留原正文并释放节点锁。供应商存储的初始化顺序与保护态恢复入口见 [供应商持久化存储与只读保护](#供应商持久化存储与只读保护)，退出协调与写入停止见 [platform](../platform/README.md#退出协调)

## 成果归档

`OutcomeStatementBuilder` 由装配注册并在 `Start` 前完成，generation 仅在已持写作用域内调用；[node](../node/README.md#生成任务与锁) 的 `NewOutcomeStatementBuilder` 提供媒体与文本两个构造方法，只构造语句、不开事务、不通知，媒体计划携带预分配 `VersionID`、归档主干名、版本号与资源变化，文本计划返回语句、`OutputAssetID`、资源变化与覆写前撤销快照。文本执行成功提交在单事务内消费文本计划并落任务终态；媒体归档执行链路随统一媒体执行器接入，归档写盘沿用 [asset](../asset/README.md#媒体归档) 的 `PrepareMedia` 与节点成果语句契约

## 任务表与项目删除

`Migrations()` 版本 9 创建显式 10 态 `generation_tasks`、`generation_versions` 与 `generation_task_inputs`：任务表包含 `status` 10 态 CHECK、`submit_evidence` 四值、`cancel_capability` 三值、`execution_snapshot_json`、`remote_meta_json`、`next_poll_at`、`poll_fail_count`、`finish_reason`、`error_code`、`error_params`（JSON 对象，默认 `{}`）与 `finished_at`；索引覆盖项目状态、项目创建时间倒序、节点状态、供应商状态、节点非终态部分唯一约束 `generation_tasks_node_nonterminal` 与 `Control Loop` 到期回查部分索引 `generation_tasks_control_poll_due`（`queued`/`running` 且有 `remote_task_id` 且 `next_poll_at > 0`）。冻结输入以 `(task_id, slot_index)` 为主键并随任务删除级联；版本 9 同时创建冻结输入索引与版本任务部分唯一索引。启动期 schema 比对发现旧同版本异构 DDL 时由 `platform.RebuildDatabaseOnSchemaMismatch` 整库重建。`HasNonTerminalProjectTasks` 供 [project](../project/README.md#项目删除) 删除前查询，`DeleteProjectStatements` 先删版本再删任务

[versions.go](versions.go) 向 node 暴露版本行读取、计数、删除与恢复：`ListNodeVersionRows` 按版本号与创建时间升序，`GetNodeVersionRow` 限定节点，计数与单行删除由 `CountNodeVersions`/`CountProjectNodeVersions`/`DeleteGenerationVersionStatement` 提供。`RestoreVersionStatements` 仅在任务存在、项目与节点一致且未被占用时保留任务关联，否则写 `NULL`；版本选取与 metadata 恢复由 [node](../node/README.md#生成版本历史与配置恢复) 维护

验证：`CGO_ENABLED=0 go test ./internal/generation/...` 与 `CGO_ENABLED=1 go test -race ./internal/generation/...`
