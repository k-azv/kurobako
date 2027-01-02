# 系统架构

## 概述

本文面向完整 Kurobako，定义系统组成、跨模块职责边界、数据与状态所有权、运行生命周期与验证契约。“已确认的创作与生成约定”及各节明确标记为已确认的约束为已采纳设计，其余仍为初稿；本文不代表相关机制均已实现或性能已达标

系统采用模块化单体架构，按业务模块集中组织实现、入口与验证，通过公开接口协作，桌面界面与 CLI 复用同一组业务操作。产品目标见 [项目介绍](../README.md)，技术选型见 [技术栈](tech-stack.md)，领域术语见 [术语表](../GLOSSARY.md)，画布视觉与交互细则见 [canvas-workspace](../.impeccable/surfaces/canvas-workspace.md)

## 目录

- [架构目标与取舍](#架构目标与取舍)
- [已确认的创作与生成约定](#已确认的创作与生成约定)
- [模块组织与依赖](#模块组织与依赖)
- [数据与状态所有权](#数据与状态所有权)
- [运行结构与生命周期](#运行结构与生命周期)
- [核心协作流程](#核心协作流程)
- [性能与资源管理](#性能与资源管理)
- [验证与问题定位](#验证与问题定位)
- [扩展与维护](#扩展与维护)
- [参考依据](#参考依据)
- [Dev Note](#dev-note)

## 架构目标与取舍

设计优先降低单次功能修改需理解、触及和验证的范围，同时支持媒体复用、长时间生成、编辑输出与全局检索

| 目标 | 架构要求 | 判断依据 |
| --- | --- | --- |
| 高内聚、低耦合 | 共同变化的业务行为集中维护，依赖经由公开接口 | 局部修改在负责模块内完成，接口消费者可直接定位 |
| 易理解、易维护 | 流程沿显式调用追踪，减少转发层与隐式注册 | 能从用户操作直达入口、状态所有者与结果处理位置 |
| 模块可单独验证 | 公开接口同时服务调用方与行为验证 | 无需启动完整桌面即可验证模块完整行为 |
| 交互流畅 | 交互路径避开存储、云端等待与媒体计算，后台受预算约束 | 代表性负载下的输入延迟、帧时间、内存与后台耗时 |
| 问题易定位 | 操作关联模块、执行阶段与资源使用 | 失败或性能异常具备复现步骤与可追踪证据 |
| 人与 Agent 均可维护 | 入口、契约、验证与证据格式一致 | 换人或换 Agent 无需重建隐含上下文 |

模块化单体保持本地应用的单一交付与数据管理，模块间优先直接调用；仅对确有变化的外部依赖（模型服务、桌面能力、媒体引擎）引入适配接口，不为内部函数增加额外抽象。运行隔离与代码组织独立设计：同一业务模块可横跨渲染侧与后台侧，多模块可共用同一进程

## 已确认的创作与生成约定

以下约定区分节点当前准备执行的生成与已有素材的来源，适用于完整产品（见 [ADR 0001](adr/0001-separate-node-configs-from-generated-assets.md)）

### 项目、节点与成果

项目围绕一块无限画布组织创作，本项目素材承担内容保留与管理，资源库承担主动收藏与复用。节点及其配置与实际成果分离：节点当前输入和选用内容可变，已有成果的生成依据不变；删除节点保留素材及其 metadata，不自动收藏到资源库；从资源库取出带生成配置的成果建节点时可带出对应配置

节点拥有持久化的[节点名称](../GLOSSARY.md#创作内容)，由后端在创建、空节点首次填入素材或空节点切换类型时按确定性规则自动命名；重命名走独立写作用域，不受生成任务锁与配置 revision 阻塞，手动名称在替换素材或切换版本时保持不变（见 [node 节点名称与自动命名](../internal/node/README.md#节点名称与自动命名)）。画布允许节点重叠，拖动中节点实时置顶并在释放后保持于被压叠节点之上，叠放层级随项目持久化

### 节点内容与生成输入

术语定义见 [术语表](../GLOSSARY.md#创作内容) 与 [生成与引用](../GLOSSARY.md#生成与引用)。创建节点后可独立执行“设置节点内容”与“编辑生成输入”；上传、资源库取用与生成成果均经节点模块统一的“设置节点内容”操作按类型约束写入当前内容关联，多版本下以一份成果作为当前节点内容，界面与自动化入口复用同一操作

| 操作 | 作用 |
| --- | --- |
| 设置节点内容 | 将选中的已有素材作为该节点展示与供下游引用的当前内容 |
| 编辑生成输入 | 准备提示词、参考素材、模型与参数等生成配置 |
| 从资源库拖拽素材到画布创建节点 | 创建节点并将该素材设为节点内容 |

### 节点类型与职责

各节点类型遵循共同的节点身份、引用关系与当前内容关联规则（画布布局归项目与画布模块），专有规则定义可承载内容、专有操作与编辑展示方式；生成执行归生成模块，素材读写归素材管理模块

节点已有内容或已发起对应类型生成后即固定类型，后续创作与生成版本归属该类型；仅向生成输入添加参考素材不固定节点类型。未来 Agent 参与生成时须遵循节点既有类型约束

#### 类型注册与操作扩展

各节点类型独立实现并按类型标识显式注册：业务侧登记可承载素材范围与专有规则/操作，界面侧登记节点展示与编辑视图；新增类型在两侧登记接入，外部入口以节点标识定位实例并复用相同业务操作

### 生成的归属

| 操作入口 | 节点与结果的处理 |
| --- | --- |
| 媒体生成节点配置提交（含重试或修改配置后提交） | 留在原节点，成功后新增版本 |
| 基于已有媒体成果的确定性本地编辑（裁剪、批注，以及后续同类非生成处理） | 创建新节点，以原成果为输入；记录独立衍生来源而不写入 AI `Asset Metadata` |
| 视频片段后台截取（`video_trim`） | 从就绪画布视频节点（含历史版本预览或任务锁定中的源节点）经统一后台任务引擎（[generation](../internal/generation/README.md) 本地通道 + [mediajob](../internal/mediajob/README.md) 纯执行器）以 FFmpeg 帧精确重编码为标准 MP4，并在原视频右侧异步原子创建独立视频节点与可选 `node_references` 连线；不锁定源节点、不写入 AI `Asset Metadata` 或 `undo.Service`（不清空重做栈），记录衍生来源与截取参数 |
| 视频变速、倒放与往返循环后台处理（`video_speed`） | 从就绪画布视频节点（含历史版本预览或任务锁定中的源节点）经同一统一后台任务引擎执行正放变速、倒放或单周期往返循环及同步保调 `atempo` / 静音重编码（`reverse` 与 `ping_pong` 受 `60s` 源时长与 `2 GiB` 原始帧缓冲预算保护），并在原视频右侧异步原子创建按模式冻结命名的独立视频节点与可选 `node_references` 连线；不锁定源节点、不写入 AI `Asset Metadata` 或 `undo.Service`（不清空重做栈），记录衍生来源与变速参数 |
| 音频淡入淡出后台处理（`audio_fade`） | 从就绪画布音频节点（含历史版本预览或任务锁定中的源节点）经同一统一后台任务引擎按源容器格式应用线性 `afade`（`curve=tri`）重编码（`wav`/`mp3`/`flac`/`ogg`），并在原音频右侧异步原子创建独立音频节点（`224×64`）与可选 `node_references` 连线；不锁定源节点、不写入 AI `Asset Metadata` 或 `undo.Service`（不清空重做栈），记录衍生来源与淡入淡出参数 |
| 视频合入新音轨（`video_mux_audio`） | 从就绪画布视频节点（含历史版本预览或任务锁定中的源节点）经统一原位媒体选择器（画布、项目、资源库三标签与顶栏一键导入本地文件；资源库在任务提交写事务 `PreStatements`/`PendingAssets` 中原子复用且仅新增时推进 `updated_at` 并发布创建事件）选定音轨，经统一后台任务引擎双输入执行器按无损 MP4 流拷贝优先（WebM 或 `shortest` 截短时帧精确重编码）合流并统一归一化音频；在原视频右侧异步原子创建独立视频节点与单条源视频引用连线（不连源音频节点），不锁定源节点、不写入 AI `Asset Metadata` 或清空重做栈，记录双输入衍生来源（`slot 0` 原视频、`slot 1` 合入音轨）与合音参数 |
| 视频叠加标题与字幕（`video_overlay_text`） | 从就绪画布视频节点（含历史版本预览或任务锁定中的源节点）经无锁 Linux `fontconfig` 字体发现与暗室预览工作台编辑多条定时文本，经统一后台任务引擎调用 `libass` `subtitles` 滤镜（`wrap_unicode=true`）、OpenType 字号度量校准与中心锚点 `{\an5\pos(x,y)}` 精确落位（`position_x_permille` / `position_y_permille` `0..1000`、6% 安全边距钳制与独立 `Layer = i` 叠放）生成 H.264 MP4（MP4+AAC 无损流拷贝，其余音频 AAC `128k`，无音轨 `-an`）；在原视频右侧异步原子创建独立视频节点与单条源视频引用连线，不锁定源节点、不写入 AI `Asset Metadata` 或清空重做栈，记录衍生来源与叠加参数 |
| 视频叠加图片水印（`video_overlay_watermark`） | 从就绪画布视频节点（含历史版本预览或任务锁定中的源节点）经统一原位媒体选择器（画布、项目、资源库三标签与顶栏一键导入本地文件；资源库在任务提交写事务 `PreStatements`/`PendingAssets` 中原子复用且仅新增时推进 `updated_at` 并发布创建事件）选定 PNG/JPEG/GIF 水印图片，经统一后台任务引擎双输入执行器按统一纯几何模型、SAR 方形化、EXIF 扶正、GIF 首帧静图与预乘 Alpha 混合烧录输出 H.264 MP4；在原视频右侧异步原子创建独立视频节点与单条源视频引用连线（不对水印图节点建连线），不锁定源节点、不写入 AI `Asset Metadata` 或清空重做栈，记录双输入衍生来源（`slot 0` 原视频、`slot 1` 水印图片）与水印参数 |
| 视频单帧本地提取（`video_extract_frame`） | 从就绪画布视频节点（含历史版本素材或任务锁定中的源节点）经 FFmpeg 同步抽取首个非封面视频流的无损 PNG 并创建独立图片节点与 `node_references` 连线；仅记录衍生来源与抽帧参数，不写入 AI `Asset Metadata` 或 `generation_tasks`，不修改源节点，复用 `create_node` 双向撤销重做 |
| 基于已有媒体成果的节点化 AI 图片编辑（`image_inpaint`、`image_angle`） | `image_inpaint` 经 `/upload/image-inpaint-task`、`image_angle` 经 `Nodes.SubmitImageAngleTask` 在单次写事务内于源节点右侧创建独立图片节点并预填 `Node Config`（源节点当前图建 `Node Reference` 连线，历史预览或提交前已漂移时用固定 `Independent Asset` 无连线；`image_inpaint` 额外将红罩引导图以 `visibility='internal'` 挂入槽位 1），提交标准异步 **Generation Task**（产出写标准 `Generation Versions` 与 `Asset Metadata`，`HasMetadata = true`、`HasDerivation = false`），不推进项目撤销栈 |
| 手动编辑剧本或 LLM 扩写/改写剧本 | 在原文本节点修订正文，不建新节点，不保存生成来源 metadata |

`image_inpaint` 与 `image_angle` 统一按启用图像模型 `reference` 模式可接受参考图数量（`>= 2` / `>= 1`）在标准目录顺序下发现模型，共用四步默认回退（`Asset Metadata` → 源 `Node Config` → 首个兼容模型 → 不可用/保护态引导），并在任务终态释放冻结输入时经 `ReclaimUnreferencedInternalAssets` 自动回收无引用 `'internal'` 引导图（见 [ADR 0023](adr/0023-unified-background-task-engine-and-node-based-image-edits.md)）

### 输入与连线

输入素材按是否跟随源节点当前内容分为节点关联素材与独立素材（见 [术语表](../GLOSSARY.md#生成与引用)）：

| 输入素材分类 | 内容变化 | 引用对象 |
| --- | --- | --- |
| 节点关联素材 | 跟随源节点的当前节点内容 | 源节点（经节点引用取得） |
| 独立素材 | 选定后不随来源节点变化 | 具体内容，不关联来源节点 |

节点引用与画布连线表达同一份事实，由节点模块维护、画布据此呈现。建连线即建引用，移引用或删连线即断链，删源节点时清除目标配置中的该引用；独立素材不受源节点删除影响。连线禁止自环与同向重复边，允许跨类型、反向独立边及任务锁定节点上的连线调整；拖线吸附与批量连线交互见 [canvas 节点几何、版本选择器与连线三态](../src/features/canvas/INTERACTIONS.md#节点几何版本选择器与连线三态)，后端契约见 [node 节点引用](../internal/node/README.md#节点引用)

“添加参考素材”窗口按来源区分引用语义：选择“画布节点”经原子拾取器入口在同一写事务内复验准入与配额并建立真实节点引用（复用连线事务与项目撤销历史），其余来源追加独立媒体素材；不提供纯文本独立参考素材，文本节点仅经“画布节点”建引用传入（交互细则见 [canvas 任务定位、生成面板与批量导出入口](../src/features/canvas/INTERACTIONS.md#任务定位生成面板与批量导出入口)）

| 窗口来源 | 可选择的内容 |
| --- | --- |
| 画布节点 | 除当前节点外的全部非空媒体与非空文本节点（不含历史版本），选入建立真实节点引用 |
| 本项目素材 | 项目内生成或上传的具体媒体素材（含同一节点保留的各成果版本） |
| 资源库 | 当前项目资源库与全局资源库的独立媒体条目，按目标类型过滤并标注范围 |
| 设定卡 | 当前项目与全局资源库的[设定卡](../GLOSSARY.md#创作内容)，选入经原子入口建立动态 `design_sheet` 参考槽位（见 [ADR 0019](adr/0019-dynamic-design-sheet-references-and-submission-expansion.md)） |
| 本地上传 | 本地具体媒体文件 |

连线只表达“源节点当前内容进入目标生成输入”，不承载首帧/尾帧等用途；顺序、用途与输入模式由目标节点管理，切模式无需重连。节点引用严格单跳：A → B → C 时 C 只引用 B，不自动引入 A；建连线不自动触发生成

画布连线显示控制（全部显示 / 仅当前节点 / 全部隐藏）是画布会话内的连线视图投影，仅改变连线呈现与交互可达性，不改写节点引用事实、项目保存内容或撤销历史，重新打开项目回到全部显示；隐藏连线不参与指针命中、框选、键盘选择与右键菜单，进入全部隐藏时同步清除边选区并保留节点选区，连线断开与删除仅作用于可交互连线，节点引用仍归节点模块维护（交互契约见 [canvas 节点几何、版本选择器与连线三态](../src/features/canvas/INTERACTIONS.md#节点几何版本选择器与连线三态)）

### 版本、提交与 metadata

节点模块维护当前节点内容关联与当前配置；生成模块维护任务、冻结输入与成功生成版本；素材管理模块维护 `Blob`、本项目素材与单跳 `Asset Metadata`（见 [ADR 0005](adr/0005-separate-blobs-from-logical-assets-and-two-tier-deletion.md)、[ADR 0006](adr/0006-derive-version-config-restoration-from-asset-metadata.md)）。将外部素材设为已有生成版本节点的当前内容时，节点不再处于某生成版本选用态，历史版本继续保留

生成模块在同一写作用域内校验供应商、模型解析与执行快照并原子创建任务与冻结输入；归档时在单次事务内写入 `generation_versions` 并经节点窄接入入口更新节点状态，提交后广播通知。节点配置、`Asset Metadata` 与 `SavedPrompt` 均持久化供应商无关的结构化提示词 token：配置绑定参考槽位 `id`，归档与已保存提示词绑定容器 `slot_index`（缺失或未附带时为 `-1` detached）并冻结 `fallback_label`，冻结、保存与应用均做显式索引映射，禁止按数组位置猜测。详细字段与归档契约见 [generation 成果归档](../internal/generation/README.md#成果归档)、[node 生成版本历史与配置恢复](../internal/node/README.md#生成版本历史与配置恢复) 与 [asset 媒体归档](../internal/asset/README.md#媒体归档)

仅浏览历史不改变当前内容与配置；切换选用版本与将版本配置应用到当前配置解耦。应用配置直接读取该版本成果的 `Asset Metadata`：**保留当前画布已有输入连线不中断**，按 `(asset_id, role)` 优先于 `(blob_id, role)` 与已保留连线做 1 对 1 去重，其余存活历史直接输入作为独立素材合入；已删除历史输入跳过并给非阻塞提示；超配额或类型不兼容允许保存，由分级校验阻断提交。下游连线保持，下游下次提交取源节点最新当前内容，已选独立素材不变

界面与 CLI 共用同一节点提交操作；任务进入终态（成功、失败、取消、放弃跟踪；前端批次展示态另有派生 `partial_succeeded`）后立即释放冻结输入并解除节点锁定（见 [node 生成任务与锁](../internal/node/README.md#生成任务与锁)、[generation 任务引擎](../internal/generation/README.md#任务引擎)、[undo](../internal/undo/README.md)）。成果 metadata 只存单跳直接输入、提示词、模型与参数，不记录来源节点标识，也不递归绑定上游祖先，删连线或源节点不抹掉已有生成来源

### 本项目素材与资源库

本项目素材随项目持久化；资源库为用户主动保存或上传的独立集合，分项目范围与全局范围，不自动收录全部画布成果。资源库中素材条目（`LibraryAssetItem`）、已保存提示词（`SavedPrompt`）与设定卡（`DesignSheet`）三类一等条目正交维护：素材条目共享产出成果本身并独立持有 `Blob`，不绑定原上游输入；已保存提示词共享生成配方（提示词、模型参数及用户显式勾选的参考图附件），附件独立持有 `Blob`，不包含产出成果；设定卡打包有序多模态参考媒体（上限 16 项，独立持有 `Blob`）与可选纯文本特征描述，不新增第 5 类画布节点，通过 `design_sheet` 动态参考槽位在生成面板中调用并在提交时按当前模式展开冻结（[ADR 0019](adr/0019-dynamic-design-sheet-references-and-submission-expansion.md)）

库条目独立于来源节点存在，全局条目不依赖来源项目。保存提示词仅读取节点当前内容对应成果的 metadata（非当前编辑草稿；无生成 metadata 时不提供保存），已删除历史参考图不可勾选；条目由资源库模块管理并由用户手动取用，不自动应用

### 素材保留与删除

底层受管文件 `Blob` 与 5 类用户可见显式逻辑实体（本项目素材、项目资源库素材条目、全局资源库素材条目、已保存提示词的勾选附件、设定卡媒体项）分离管理（[ADR 0005](adr/0005-separate-blobs-from-logical-assets-and-two-tier-deletion.md)、[ADR 0019](adr/0019-dynamic-design-sheet-references-and-submission-expansion.md)）。`Blob` 仅承载不可变字节流与技术规格，不归属单项目、不携带 `Asset Metadata`；全部显式持有者解除引用且数据库提交后，由素材管理模块回收受管文件（见 [asset Blob 回收](../internal/asset/README.md#blob-回收)、[library](../internal/library/README.md#blob-持有者与项目删除)）

项目内媒体统一登记到本项目素材；文本正文在底层以 `asset_id` 标识但不出现在本项目素材列表与参考拾取器中，仅主动保存时进入资源库。不提供单独清空节点内容操作；画布删节点或移输入仅解除使用关系，不拦截也不删素材。媒体 `Blob` 不可原地修改；文本节点独自持有 `asset_id` 时原地更新正文，一旦被任务冻结输入、成果 metadata 或资源库引用则执行写时分离分配新 `asset_id`，下游连线自动跟随新正文而历史只读引用不受影响

用户可在版本列表主动删除非当前选用版本以解除该版本对成果的占用（成果仍留在本项目素材）；删画布节点后 `Ctrl+Z` 撤销遵循尽力恢复原则：只要节点仍有存活内容、配置或属文本节点即恢复并跳过已删失效引用，纯媒体节点且素材已全删时提示无法撤销；重做删除受任务锁、恢复后新增成果或内容漂移与外部连线变化守卫，整批不满足条件时跳过并保留全部新成果

删除本项目素材由专门入口触发，资源库条目独立持 `Blob` 不阻塞本项目素材或项目删除；项目内删除校验分两级：

- **第一级（硬拦截，禁止删除）**：仍被现存节点当前内容、现存节点配置独立素材槽位、未完成任务冻结输入、现存节点生成版本产出（Output）或编排文档片段（待 `edit` 模块落地后接入）引用时拒绝删除并列出位置，不提供强制删除出口
- **第二级（软拦截，支持确认断链删除）**：无第一级引用但仍被项目内其他存活成果 `Asset Metadata` 作为单跳直接输入引用时默认拦截并列出受影响成果；用户二次确认后在事务内将对应输入槽位标记为已移除（保留原文件名、类型、角色及完整提示词/模型/参数）并删除该本项目素材

各模块只查自身表：`asset` 定义只读 Usage Checker 接口，当前启动装配（[internal/app/assembly.go](../internal/app/assembly.go)）注册 `node` 与 `generation` 实现（统一对云端与本地衍生任务未终结输入返回一级硬拦截 `generation_task_input`；`library` 不注册）；删除或文本写时分离检查在 Go 统一写锁下汇总占用，不另建跨模块引用计数表

### 搜索范围

搜索为独立模块，区分当前项目内搜索与跨项目全局搜索，基础范围覆盖项目名、节点文本、素材名及 metadata 提示词，结果支持定位打开。搜索通过各业务模块公开查询接口取得命中并汇总，不直接查他模块表，不预先建独立索引；匹配规则与索引实现待定

## 模块组织与依赖

后端按业务模块组织，前端按工作区与交互视图组织：

- `cmd/kurobako/`、`cmd/cli/`、`resources/embed.go`、`mygo.config.ts`：桌面可执行入口（`cmd/kurobako` 承载 GUI 与 Linux/macOS 单二进制 CLI 前置分流）、Windows 原生控制台伴生 CLI 薄入口（`cmd/cli`，零 GUI 依赖）、应用图标嵌入资源与 MyGo 配置
- `internal/app/`：无头跨平台业务服务装配层（[assembly.go](../internal/app/assembly.go)、[upload_handler.go](../internal/app/upload_handler.go)），集中组合领域迁移、跨模块回调适配与本地媒体上传 HTTP 路由并承载 Go 跨模块集成测试，不依赖桌面 GUI、本地化目录包或具体供应商实现
- `internal/controlwire/`、`internal/cliinstall/`、`internal/control/`、`internal/cli/`：本机控制通道与 CLI 四包分层——`controlwire` 为零 GUI 叶包（数据目录、OS 锁、发现文件、回环客户端、DTO 与公共错误/退出码表），`cliinstall` 管跨平台软链与 Windows `HKCU\Environment\Path`，`control` 托管桌面内回环 HTTP/JSON 控制服务，`cli` 提供纯在线客户端、单源命令树及离线 `skill`/`discover`
- `locales/`：MyGo ARB 目录（`en` 源语言与 `zh-Hans`）及生成的 Go 嵌入目录包；对应前端生成模块为 `src/locales.ts`，`bun run check:i18n` 校验目录集合与 `mygo i18n check` 零警告，运行期另支持 `en-XA` 伪本地化验收
- `internal/<模块名>/`：Go 业务模块包（`project`、`node`、`asset`、`generation`、`mediajob`、`undo`、`edit`、`search`、`library`），扁平组织各自公开操作、SQL 与测试
- `internal/platform/`：共用基础能力（SQLite 与迁移、回环媒体流、单实例锁、退出协调、事件通知、OpenTelemetry）
- `src/`：WebView 前端，按 `src/api/`（唯一绑定与事件适配层）、`src/features/`（`projects`、`workspace`、`canvas`、`configuration`、`library`、`media`、`image-editor`、`video-editor`、`settings`，平级零跨目录导入，仅 `App.tsx` 与 `Workspace.tsx` 顶层装配）、`src/components/shared/`、`src/components/ui/` 与 `src/lib/` 组织；本地化订阅、消息快照与 `Intl` 格式化统一归口 `src/lib/i18n.ts` 与 `src/lib/formatters.ts`，目录与供应商状态标签经 `src/lib/catalogLabels.ts` 映射，结构化校验/槽位/准入问题经 `src/lib/validationMessages.ts` 渲染，跨 IPC/HTTP 的 `AppError` 载荷与领域状态判定经 `src/lib/errorMessages.ts` 按稳定错误码解码与渲染

### 业务模块

职责边界已确认（节点状态集中维护见 [ADR 0002](adr/0002-own-editable-node-state-in-node-module.md)，提交分工见 [ADR 0003](adr/0003-prepare-generation-requests-in-node-module.md)）：

| 模块 | 拥有的行为与状态 | 主要协作 |
| --- | --- | --- |
| 项目与画布 | 项目生命周期、画布节点组织与布局、选择与连线交互 | 调用节点模块完成节点操作，据节点引用呈现连线 |
| 节点 | 节点身份与类型、当前内容关联、可编辑配置、节点引用、版本应用、生成请求准备与任务锁 | 调用素材管理设置内容，经生成模块提交任务与接入成果 |
| 素材管理 | 底层 `Blob`、本项目素材（文本正文与受管媒体）、预览/另存/批量导出落盘与单跳 `Asset Metadata` | 为项目、生成、编辑与资源库提供 `Blob` 与素材读写 |
| 生成与历史 | 供应商配置与模型白名单、能力声明与校验、统一异步任务与冻结输入、调度恢复、归档协调与成功版本 | 向节点/配置提供目录、动态选项与求值校验，经协议与可选上传能力执行生成并协调归档 |
| 本地媒体处理执行器（`mediajob`） | 无队列纯 FFmpeg 执行器（`BuiltinExecutors`：`video_trim`、`audio_fade`、`video_speed`、`video_mux_audio`、`video_overlay_text`、`video_overlay_watermark`）、`ProbeVideoAudio` 与无锁系统字体发现 `ListOverlayFonts` | 仅依赖 `asset` 与 `platform`，由 `internal/app` 适配为 `generation.LocalRunner` 注册进统一后台任务引擎（[ADR 0023](adr/0023-unified-background-task-engine-and-node-based-image-edits.md)） |
| 编辑与输出 | 片段顺序、时长、剪裁、预览与作品输出任务 | 复用素材管理媒体并调用媒体处理引擎 |
| 搜索 | 项目内与跨项目检索汇总与结果定位 | 委托各业务模块公开查询接口 |
| 资源库管理 | 项目与全局资源库素材条目、已保存提示词（含附件）与设定卡（含多模态媒体项） | 独立持有 `Blob`，从素材管理取内容与 metadata，不参与生成调度 |

生成模块采用统一供应商注册表与协议绑定能力架构（[ADR 0012](adr/0012-unified-provider-registry-and-capability-architecture.md)）及统一异步任务引擎与防重扣费恢复模型（[ADR 0013](adr/0013-unified-lro-engine-and-ambiguous-outcome-recovery.md)），不操控画布或直接写他模块数据。所有模态共用同一套供应商配置与显式模型绑定（媒体按 `model/<namespace>/<id>` 或 `protocol/<namespace>/<protocol_id>` 绑定、文本按 `llm/<protocol>` 绑定），按 `internal/generation/provider/*` 厂商包聚合预设、内置纯数据模型定义、调用粒度媒体 `Protocol`（含官方 `endpoint_path` 与私有参数多语言 `Labels`）、共享客户端与可选 `FileUploader` 并拆出独立 `LLM` 流接口，由后端输出单一能力求值视图；对外统一按内部 `task_id` 异步流运作，内部通过 SQLite 唯一真源、分离式定时回查、显式提交证据与后端 `AllowedActions` 实现异常恢复、防重复扣费与文本流式体验

跨模块回调均在启动装配时反转注入以维持无环依赖：生成归档调用节点模块注册的成果接入语句，素材删除调用各模块注册的只读 Usage Checker

### 模块入口与基础能力

入口适配按模块组织并在启动时统一装配：桌面 WebView 经 MyGo 类型化绑定与事件通信，外部 `kurobako` CLI 经独立于媒体服务的回环 HTTP/JSON 控制通道（`127.0.0.1:0`、`0600` 原子发现文件 `control.json` 与随机 `Authorization: Bearer <token>` 鉴权）与桌面 IPC 平级复用同一组领域服务。公开数据契约归提供模块所有并由 MyGo 生成前端 TypeScript 客户端，CLI/控制面 DTO 归 `internal/controlwire`；各模块维护自身表与 SQL，共用单一 SQLite 连接与迁移能力。跨 IPC 绑定与本地 HTTP 上传通道的业务错误统一编码为 `kurobako_err:` 结构化 `AppError` 载荷，前端经 `src/lib/errorMessages.ts` 单一解码并按当前界面语言渲染，未分类底层错误统一落入业务域本地化兜底

业务模块依赖方向如下（箭头为调用或实现依赖，非跨进程边界）：

```mermaid
flowchart TD
    UI[桌面工作区] --> ENTRY[共用通信与模块入口]
    AUTO[外部 CLI/API 适配入口] --> ENTRY
    ENTRY --> PROJECT[项目与画布]
    ENTRY --> NODE[节点]
    ENTRY --> GENERATION[生成与历史]
    ENTRY --> MEDIAJOB[本地媒体处理执行器]
    ENTRY --> EDIT[编辑与输出]
    ENTRY --> SEARCH[搜索]
    ENTRY --> MEDIA[素材管理]
    ENTRY --> LIBRARY[资源库管理]
    PROJECT --> NODE
    NODE --> MEDIA
    NODE --> GENERATION
    GENERATION --> MEDIA
    GENERATION --> PROVIDER[模型服务适配器]
    MEDIAJOB --> MEDIA
    EDIT --> MEDIA
    SEARCH --> PROJECT
    SEARCH --> NODE
    SEARCH --> MEDIA
    PROJECT --> STORAGE[存储与运行基础能力]
    NODE --> STORAGE
    GENERATION --> STORAGE
    MEDIAJOB --> STORAGE
    EDIT --> STORAGE
    MEDIA --> STORAGE
    LIBRARY --> MEDIA
    LIBRARY --> STORAGE
```

后端由 [deps_test.go](../internal/platform/deps_test.go)（含生成的 Go 目录包导入白名单与零 CGO 守卫）、前端由 [check-arch-gates.mjs](../scripts/check-arch-gates.mjs) 自动拦截越界导入、循环依赖与未约定新依赖

#### 媒体节点配置实现

节点模块持久化 `provider_id`、`model_id`、输入模式、参数与有序参考槽位，经生成模块能力目录完成准入推导与分级校验，节点配置读取统一内嵌后端单一求值视图 `evaluated`（见 [generation](../internal/generation/README.md)、[node 生成配置](../internal/node/README.md#生成配置)）。跨模型/供应商切换保留提示词、参考槽位与连线并按目标模式裁剪不兼容槽位，参数由目标模型默认值换框重置且不跨模型继承；项目撤销与重做时间线可双向按字面恢复切换前后的模型与参数（含已停用、不可用或只读保护态目标），底栏与参数弹框交互见 [canvas 任务定位、生成面板与批量导出入口](../src/features/canvas/INTERACTIONS.md#任务定位生成面板与批量导出入口)

### 状态读取与变化通知

状态同步采用“公开操作写入 → 完成后广播资源变化通知 → 界面按需读取”模式：所属模块维护权威状态，变更后发布通知，界面在首载、重连与收到对应资源通知时按需重读，不使用定时轮询。文本流式生成另走独立高频 `textStream` 事件频道（不递增全局 revision、不触发 `resourceChanged` 查询失效），前端仅经 [events.ts](../src/api/events.ts) 与 [textStream.ts](../src/api/textStream.ts) 受控订阅：先按 `seq` 缓冲事件再调用 `AttachTextTaskStream`，`attached: false` 丢缓冲读数据库 `text_body`，否则载入已发布快照并升序回放 `seq > snapshot_seq`，实时阶段仅应用 `seq > lastAppliedSeq` 并在跳号时幂等重调 attach 自愈。项目批量导出同样走独立轻量 `batchExportProgress` 事件频道（按 `job_id` 与单调递增 `seq` 推送，不递增全局 revision、不触发查询失效），前端仅经 [events.ts](../src/api/events.ts) 先订阅再发起导出并丢弃非本轮或乱序事件。统一任务引擎的本地执行进度走独立轻量 `taskProgress` 事件频道（按 `task_id`、单调递增 `seq` 与 `percent` 推送，不递增全局 revision、不触发查询失效），前端仅经 [events.ts](../src/api/events.ts) 的 `subscribeTaskProgress` 受控订阅并在 `useWorkspaceTasks` 中严格叠加到当前活跃任务（终态或缺失立即丢弃，手动重试重置进度）（[ADR 0023](adr/0023-unified-background-task-engine-and-node-based-image-edits.md)）

## 数据与状态所有权

结构化业务数据存应用级单一 SQLite，媒体存本地受管文件，供应商配置与凭据存用户数据目录 `providers.json`（受控权限，与项目库隔离）；数据所有权按业务模块而非连接或界面位置划分

| 数据 | 所有者 | 关键关系 |
| --- | --- | --- |
| 项目与画布布局（`projects`、`canvas_nodes`、`canvas_groups`） | 项目与画布 | 节点操作经节点模块，连线据节点引用呈现 |
| 节点、当前内容、配置、引用与任务关联（`nodes`、`node_config`、`node_config_assets`、`node_references`） | 节点 | 遵循 [版本、提交与 metadata](#版本提交与-metadata) |
| `Blob`、本项目素材、单跳 metadata 与衍生来源（`blobs`、`project_assets`、`asset_metadata`、`asset_metadata_inputs`、`asset_derivations`、`asset_derivation_inputs`） | 素材管理 | 5 类显式实体共享 `Blob`，归零即回收（见 [asset Blob 回收](../internal/asset/README.md#blob-回收)）；衍生来源含本地确定性编辑、视频单帧提取 `video_extract_frame`、本地片段截取 `video_trim`、视频变速/倒放/往返循环 `video_speed`、音频淡入淡出 `audio_fade`、视频合入新音轨 `video_mux_audio`、视频叠加标题与字幕 `video_overlay_text`与视频叠加图片水印 `video_overlay_watermark`，与 AI 配方隔离（`image_inpaint` 与 `image_angle` 走标准节点化任务并写 `asset_metadata`，见 [ADR 0016](adr/0016-separate-local-derivation-provenance-from-ai-asset-metadata.md) 与 [ADR 0023](adr/0023-unified-background-task-engine-and-node-based-image-edits.md)） |
| 供应商配置与凭据 | 生成与历史 | 存 `providers.json`；配置、任务与 metadata 仅存 `provider_id` |
| 任务、冻结输入与成功版本（`generation_tasks`、`generation_versions`、`generation_task_inputs`） | 生成与历史 | 扁平单表 10 态任务；多输出共享 `batch_id` 与有序 `batch_index`，版本经 `LEFT JOIN` 投影批次归属；未完成任务冻结输入；版本配方以成果 `Asset Metadata` 为唯一权威 |
| 编辑文档、片段、轨道与输出配置 | 编辑与输出 | 引用具体媒体，不修改原文件 |
| 资源库目录、素材条目、已保存提示词与设定卡（`library_folders`、`library_asset_items`、`saved_prompts`、`saved_prompt_attachments`、`library_design_sheets`、`library_design_sheet_items`） | [资源库管理](../internal/library/README.md) | 独立持 `Blob`，不随源节点变化，不阻塞项目/素材或画布删除 |
| 搜索请求与汇总结果 | 搜索 | 原始数据归所属模块，见 [搜索范围](#搜索范围) |
| 选择、悬停、展开与未提交交互 | 工作区界面 | 留交互侧，不以数据库往返驱动高频交互 |

### 写入与事务

数据库变更在存储执行侧以短事务完成，严禁将网络调用、文件下载或媒体计算放入事务。Go 后端使用 MyGo `sqlite` 插件：跨模块原子写（任务提交、成果归档、节点与素材联合创建、项目删除、项目复制）在统一写锁下由各模块提供 `[]sqlite.Statement` 片段组装进单次 `db.Transaction`，不跨前端调用保留开放事务；各模块只写自身表 SQL，关联读按 ID 有界批查后在 Go 组合，多步只读经 [platform 存储](../internal/platform/README.md#存储) 只读作用域与写事务互斥

项目删除由 `project` 校验活跃任务并组织单次事务，各模块提供自身表删除语句，提交后执行装配传入的 Blob 回收（见 [project 项目删除](../internal/project/README.md#项目删除)、[asset Blob 回收](../internal/asset/README.md#blob-回收)、[library](../internal/library/README.md#blob-持有者与项目删除)）。项目复制由 `project` 在写锁内组织单次事务，装配层提供素材、版本节点配置与项目资源库克隆语句，共享不可变 `Blob` 且不触碰全局资源库（见 [project 项目复制](../internal/project/README.md#项目复制)）。渲染侧合并高频编辑并区分待保存/已保存/失败（仅落盘成功反馈已保存，失败保留可重试内容）。文件写入与 DB 提交非原子：先落盘受管文件并确认可用再提交记录，中断残留于启动时按 Blob 回收契约清理

### 桌面右键菜单

右键先由当前表面处理器消费，未消费事件由 window 兜底取消；仅可编辑文本控件及指针直接命中或焦点所属上下文的非折叠有效文本选区放行原生菜单，开发与发布构建一致（[ADR 0007](adr/0007-assign-desktop-context-menu-responsibilities.md)）。`ContextMenu` 与 `Shift+F10` 进入同一动作

业务菜单经 Base UI `Menu` portal 至文档顶层，作为 `Escape` 顶层事实，随发起层退出或更高层接管而关闭；普通关闭恢复触发焦点（断开回退画布兜底），原生文件选择/另存返回仅在焦点仍处页面壳体时恢复焦点。并发与写边界如下（逐表面菜单细则见 [canvas Node Action Bar 与右键菜单分工](../src/features/canvas/INTERACTIONS.md#node-action-bar-与右键菜单分工)）：

- **画布与多选**：单选节点支持任务锁期间独立重命名；多选成员与外框共用多对象菜单，任一成员任务锁定即禁删并在执行时复核实时锁
- **本项目素材与资源库**：添加、拖放、删除与解除历史引用共用按 `assetID` 索引的在途门（开关弹窗或切范围只失效旧 UI 回调，不释放实际命令）；添加到画布走单事务原子创建，失败不留孤立节点
- **生成版本**：切换与删除提交前复核任务锁、选用态与目标存在性；同步应用配置先 flush 再重读实时配置并在写入前复核 revision 与有效连线，部分失败（已切版本但配置写入失败）仅重试配置应用或重读画布，不重复切换

### 项目首页

项目首页维护项目列表、独立互斥的「已置顶 / 全部项目」分区（置顶切换不改写 `updated_at`，多置顶项跟随当前排序且空分区自动隐藏标题）、按最近编辑/创建时间/名称自然数字序切换并本地持久化排序偏好、跨进出项目保留的大小写不敏感名称筛选、统一卡片 `⋯`/右键菜单（含置顶、重命名、无弹窗复制与删除闭环）与内联重命名；复制完成后留在首页聚焦新卡片（超长截断不命中当前搜索词时自动清空搜索），底部展示带「打开」按钮的可关闭轻提示，失败则保留搜索词与列表并恢复源卡片焦点。卡片封面零叠层优先渲染后端缩略图并逐级降级到原图与圆环占位，两行元信息展示节点/素材计数与相对更新时间，打开项目复用在途守卫。卡片“最近编辑”按项目 `updated_at` 排序，只有内容写入推进该时间（画布节点创建、布局、删除恢复，节点内容、配置、引用、版本与撤销/重做恢复，本项目就绪素材、项目资源库写入与成果归档），视口、置顶切换、任务生命周期、全局资源库与索引维护保持原时间（契约见 [project](../internal/project/README.md#画布节点)、[node](../internal/node/README.md#表与类型)、[asset](../internal/asset/README.md#数据模型) 与 [library](../internal/library/README.md#范围与持久化)）；首页项目列表响应项目、节点、素材、资源库与 `canvas-layout` 资源变化失效重读，任务与视口事件不刷新列表。应用设置大模态由顶层 `SettingsModalProvider` 单实例挂载，统一服务首页与工作区，打开与关闭模态保留底层画布实例与视口状态；「供应商」分区由独立左轨列表、原位可搜索添加视图、编辑表单与只读保护横幅组成，未保存离开经 `SettingsLeaveGuard` 二次确认，存在未终结任务时仅锁定站点/`Base URL` 与删除（契约见 [generation 供应商存储](../internal/generation/README.md#供应商持久化存储与只读保护)）

### 画布交互与媒体查看器

本节定义工作区状态、并发、焦点与撤销所有权；布局尺寸、按钮位置、动效与 Tooltip 细则见 [canvas-workspace](../.impeccable/surfaces/canvas-workspace.md)

- **点击与浮层隔离**：单击节点主卡展开固定定位生成面板（不改变画布尺寸与镜头），单击外置名称仅更新选中态、不展开面板并同步关闭异节点已开面板与版本选择器，双击媒体打开共用查看器、双击文本打开 Markdown 编辑器；任务列表定位只居中选中，不自动展开生成面板
- **读状态与任务锁投影**：画布以 `loading`/`ready`/`error` 区分初始状态；工作区同步每个节点的 `taskLocked` 与 `displayTask`，非终结任务期间拦截破坏性写入（删除、替换、拖入/粘贴媒体、资源库/提示词应用、文本暂存），保留拖动、选中、查看、播放与连线调整
- **配置与提示词写入**：参考准入（`reference_admission`）、专职有序图片模式、模型切换推演与分级校验以后端 [node 生成配置](../internal/node/README.md#生成配置) 为单一真相源。结构化提示词编辑器在 IME 组合期暂停上报并在结束/失焦/提交/退出前结算，防抖草稿自动保存仅持久化草稿且不重置会话基线，失焦、关面板、切节点、配置写入、提交生成与项目撤销/重做前经共享实体写入边界冲刷并按基线与最终值经 `CommitPromptEdit` 提交单条项目撤销步骤；提示词 `@` 菜单按「已挂载参考 → 画布节点 → 设定卡」三分组一步完成原子建连或挂载设定卡并插入绑定持久化槽位身份的胶囊（在途暂停草稿保存并在冲突时按 `lastConfirmedPrompt` 守卫决定是否平滑复用）；参考图上传走 Go `pending` 两阶段生命周期；动态选项按 `(provider_id, model_id, param_key)` 缓存并以 `nonce` 丢弃乱序响应；提交前排空提示词并做只读预校验，失败保留配置、不自动重提
- **任务列表同步与阶段操作**：工作区仅经 TanStack Query 与 `resourceChanged` 同步单一有界 `GetProjectTasksSnapshot`（`node_latest_tasks` + `list_tasks`，打开历史批次时按需拉取 `ListBatchTasks`），并经 `subscribeTaskProgress` 在内存中为活跃任务叠加单调 `taskProgress` 百分比（零查询失效、零画布重读，终态或缺失立即丢弃以防僵尸项，手动重试重置进度）；前端 `deriveTaskUnit`/`deriveProjectTaskView` 将扁平任务（含 `target_kind = "node"` 云端任务与 `target_kind = "derived"` 本地衍生任务）按 `batch_id` 或独立 `t:<task_id>` 聚合成展示态 `TaskUnit`（含派生 `partial_succeeded`，不落库），`derived` 任务不进入 `lockedNodeIDs` / `latestUnitByNode` / `activeUnitByNode`，空 `node_id` 失败项互不折叠并保留 Rule 2 手动 `retry`（即使源节点已删除）；顶栏 `TaskListPopover` 单一渲染 `ProjectTaskView`（不拆双 Tab 或贴来源标签），由 `useDerivedOutputSync` 协调衍生完成后的画布同步确认（新输出节点进入投影后展示静态镜头可点击完成轻提示，重读失败走独立错误槽支持重试，避免提前误报「节点已移除」）。操作错误与取消结果轻提示按 unit key / `taskID` 独立保留（打开列表不清除），统一消费后端 10 态 `TaskSummary` 与权威 `allowed_actions`（`local` 驱动失败仅渲染简洁错误横幅，不展示云端指引）；文本流式任务另经受控 `textStream` 订阅驱动节点卡片实时正文与默认折叠的轻量思考状态条（点击展开，严禁混入正文，终态 `closed` 立即释放思考并以数据库正文为准），`finish_reason == "length"` 在节点卡片、生成面板与任务列表展示长度截断轻提示。`provider/tasks_changed` 仅失效 `GetProvidersState`，`task` 事件仅失效任务查询；阶段操作严格按 `AllowedActions` 分流：`pending` 可本地撤回，`abandon` 经确认后本地放弃跟踪，`cancel` 消费 `CancelTaskResult`/`BatchCancelResult` 并刷新任务状态（`accepted`、`already_completed` 与 `unsupported_in_state` 以可关闭的双语轻提示说明且不视为错误），`refresh` 立即回查远端或仅重下直出产物且不重新提交生成，文本 `running` 的 `stop` 调用 `StopTextTask` 立即取消生成、丢弃未完成内容、保持节点原有正文不变、落盘 `cancelled` 并释放节点锁；其余允许动作由对应后端绑定复核状态，越权状态一律返回 `task_state_conflict`。隐藏/清除记录经 `HideTask`/`HideBatch`/`HideCompletedTasks` 持久化 `hidden_at`，不删素材、版本或 metadata
- **资源库与双模式拖拽**：三标签弹窗订阅 `resourceChanged` 刷新当前范围；弹窗内拖拽用于目录整理，拖出进入画布投放模式并按叠放序命中。媒体入画布共享 `Blob` 不复制文件；非空节点应用提示词先做覆盖差异确认，空白画布单事务建节点并写入配方
- **媒体查看器、图片编辑与导出**：查看器共用画布节点、历史版本与资源库条目（资源库按 `blob_id` 读取并跳过项目 metadata 与衍生来源查询），统一管理受管媒体释放、协同/独立播放仲裁与全局音量同步（关闭不自动续播画布）；针对节点具有 `>= 2` 版本或多候选批次（含运行中与部分失败占位槽位）的场景，右上悬浮工具栏提供纯图标网格视图切换开关，在原模态壳体内切入等高 2×2 网格对比视图（支持 `本次 / 全部` 范围筛选、直选/双击回单图、同批免确认直切、直接拉出独立节点与跨卡片严格单流音频互斥播放）；存在 `has_derivation` 且无 AI `Asset Metadata` 时仅展示「来源信息」抽屉而不显示模型、提示词与应用配置控件，其中 `image_crop`/`image_annotate`/`video_extract_frame` 分别展示裁剪、批注与视频抽帧参数（抽帧含模式、毫秒精度时间点、输出尺寸、源视频尺寸与源视频时长，视频来源行按 `input.kind === "video"` 标为「原视频」）以及含已移除占位的单跳来源素材。视频单帧同步提取由画布 `Node Action Bar`「提取帧 ▾」下拉与大查看器单视频舞台右上圆钮/右键子菜单双入口触发（豁免源节点任务锁、支持历史版本快速预览并排除资源库独立条目，打开查看器菜单不中断播放，仅点选「提取当前帧」瞬间自动暂停锁时），经 `Projects.ExtractVideoFrameNode` 调用 FFmpeg 单事务在原视频右侧无重叠创建独立图片节点与普通引用连线（零 `generation_tasks`、复用 `create_node` 双向撤销/重做），查看器内保持打开并由画布独占未恢复重读锁定态与关闭后的轻提示/隐藏态批量成线回显交接。共用图片编辑视口（`src/features/image-editor/`）挂载在工作区顶层 `stage` 模态中，经 `ensureMediaOrigin` 与 CORS `fetch` 读取原图：图片裁剪与批注在前端离屏 Canvas 即时成图并通过 `/upload/derived-image-node` 同步单事务落盘（复用 `create_node` 双向撤销/重做，不进入异步任务列表，不锁定源节点）；画笔蒙版局部重绘仅导出红罩引导图（不再在客户端锁死合成像素）并经 `/upload/image-inpaint-task` 提交为标准异步节点化任务，3D 视角编辑 `ImageAngleModal`（零外部 3D 依赖纯 SVG 轨道球台，复用 `useCorsStageImage`）经 `Nodes.SubmitImageAngleTask` 提交为标准异步节点化任务；两者共用 `useImageEditModelSelection`（四步默认模型回退且手动切换不改源节点配置），入队后立即关闭模态并在 `linked_edge === true` 时触发隐藏态成线回显，产出写入标准 `Generation Versions` 与 `Asset Metadata`（`HasMetadata = true`、`HasDerivation = false`），不进入项目撤销栈（见 [ADR 0023](adr/0023-unified-background-task-engine-and-node-based-image-edits.md)）。另存为由跨入口单一在途状态机持有，固定发起时媒体快照并防重入，关闭查看器后未到期回执交由画布承接。批量导出由左侧工具栏与画布多选右键共同唤起统一 `BatchExportDialog`，双来源视图（`画布节点` / `本项目素材`）经单条 `UNION ALL` SQL 只读快照读取并按底层实体固定去重，前置仅冲刷待保存文本草稿、导出自身零数据库写入且不进入撤销栈；受管目标目录守卫、原子不覆盖编号与取消退出清理见 [asset](../internal/asset/README.md#文本写时分离与导出) 与 [project](../internal/project/README.md#批量导出)，受白名单保护的 `OpenExportDirectory` 仅放行本进程成功导出过的受信任目录，交互细则见 [canvas 任务定位、生成面板与批量导出入口](../src/features/canvas/INTERACTIONS.md#任务定位生成面板与批量导出入口)
- **分层 `Escape` 与统一项目撤销/重做**：`Escape` 按顶层菜单/遮罩/确认框/弹层 → 生成面板 → 选择模式多选集合逐层消费，每次只关一层。window 级快捷键按 DOM 阻塞事实隔离遮罩与文本输入：文本与提示词编辑器（含只读生成面板提示词）在编辑器边界截停本地撤销/重做并在本地历史耗尽后继续截停不穿透；生成面板非输入控件（含任务只读态面板外框）与画布或 `document.body` 焦点按 `Ctrl+Z` / `Cmd+Z` 执行撤销、按 `Ctrl+Shift+Z` / `Cmd+Shift+Z` / `Ctrl+Y` / `Cmd+Y` 执行重做（排除 `Alt` 修饰与 `Ctrl+Shift+Y`，输入法组合态交还输入法），均先冲刷待保存输入再调用同一项目双向时间线，栈空时统一提示无可撤销或可重做操作，契约见 [undo](../internal/undo/README.md) 与 [canvas 工具模式、手势互斥与分层快捷键](../src/features/canvas/INTERACTIONS.md#工具模式手势互斥与分层快捷键)

### 任务身份与删除保护定位

工作区持有画布节点投影（`nodeID` → `name`/`kind`/`media`）并同步 `CanvasReadState`，区分首载未就绪与空画布。任务列表与一级素材删除保护共用 `focusNode` 通道，以 React Flow `getNode` 判定目标存在性：命中则居中选中并将 DOM 焦点移交 `[data-canvas-main-card]`，未命中保留当前弹层与焦点（细则见 [canvas 任务定位、生成面板与批量导出入口](../src/features/canvas/INTERACTIONS.md#任务定位生成面板与批量导出入口)）

### 画布前端模块

画布运行时由 [Canvas.tsx](../src/features/canvas/Canvas.tsx) 与 [canvasStore.ts](../src/features/canvas/canvasStore.ts) 编排，按以下边界隔离高频交互与持久化：

- **受控投影与串行重读**：`canvasStore` 持有工具模式（`select`/`hand` 与 `Space` 临时抓手）、受控多选集合与读模型；命中的 `resourceChanged` 经串行队列重读，并以单调代际号与订阅轮次丢弃迟到响应，节点删除通知先收拢相关编辑/预览层再清理离线状态
- **零 IPC 拖动/缩放与布局优先级**：移动与缩放每帧只更新瞬态叠层 `activeLayoutOverlays`、零 IPC 调用，移动释放后批量提交 `x`/`y`/`z_index`，缩放释放后经 `UpdateNodeLayout` 提交单节点 `x`/`y`/`width`/`height`（不改 `z_index`）；保存失败项留在 FIFO 队列队首保序重试，防止后续移动或缩放越过失败项覆盖；布局投影按“实时手势叠层 > 待存修订 > 已确认布局”覆盖
- **统一落盘屏障**：项目返回、原生退出与项目撤销/重做共用落盘屏障：先同步结算活动编辑器 IME 组合，再并发排空正文、位置与配置写入器，最后按名称、视口顺序保存工作区；任一失败阻止离开并支持按失败范围重试，外部视口通知仅在无在途/待存修订时应用
- **播放仲裁、锚点与回环 origin**：画布单活跃播放互斥与窗口失焦暂停统一集中管理；单选节点锚点按帧跟踪节点与音频抽屉边界（拖动与缩放期间暂隐生成面板并保留编辑实例）；工作区挂载时登记页面 origin 以支持受控回环流式播放与音频解码（见 [platform 回环媒体服务](../internal/platform/README.md#回环媒体服务)）

## 运行结构与生命周期

应用以单一 Go 进程承载桌面生命周期、业务模块、SQLite、任务调度与本地回环媒体流；桌面界面由系统 WebView 承载 React 工作区，保留局部替换 MyGo Native UI 的空间。MyGo 主线程跑原生窗口、托盘与事件循环，绑定操作在独立 goroutine 执行；页面绑定 `context.Context` 随导航/关窗取消，长任务入队即返回并在独立应用级 context 下运行，退出时取消 worker 并等待已启动 worker 退出

| 执行位置 | 职责 | 关键约束 |
| --- | --- | --- |
| WebView 渲染侧 | 工作区、局部交互、画布与预览（Linux 启用 WebKitGTK GPU 加速） | 不直连 DB、凭据或任意路径；昂贵计算避开主线程 |
| MyGo 绑定与事件 | 暴露业务公开操作与类型化通知 | 生成 TS 客户端，限制单次体积；长任务不绑请求 context |
| Go 宿主进程 | 窗口/托盘、业务执行、应用级调度与云端轮询 | 原生 UI 在主线程，业务与 I/O 在受控 goroutine |
| SQLite 存储层 | 连接、参数化查询、短事务与迁移 | 统一写串行化，按需分页，禁长事务 |
| 本地回环媒体服务（`127.0.0.1`） | 向 WebView 提供带 Range 的受控流式读取与上传 | 校验进程 token 与已登记 origin CORS |
| 媒体后台执行 | 探测、缩略图、波形、转码与输出 | 受控 goroutine 或子进程，限并发并可取消释放 |
| 云端模型服务 | 远程生成与状态查询 | 经适配器调用，与本地媒体处理分开调度 |

媒体预览走回环流式 URL，业务 IPC 不搬运完整字节。拖入、本地导入与剪贴板粘贴经回环 HTTP POST 流式入库：画布新建/填充/替换路由在单事务内写 `Blob`、本项目素材与节点内容/布局，提交后移交文件所有权、失败清理未提交文件（前端不补偿删除）；参考图上传走两阶段 `pending` 绑定。window 级拦截外部文件导航、短窗去重桌面与 DOM 拖放、顶层遮罩不穿透且落入非空节点不替换原内容（契约见 [platform 回环媒体服务](../internal/platform/README.md#回环媒体服务)、[node 媒体导入与预提交素材](../internal/node/README.md#媒体导入与预提交素材)）

### 启动、关闭与外部入口

启动按用户数据目录执行 fail-closed 单实例锁与激活端点绑定（同目录已有实例即唤醒并退出，校验失败中止启动；不同目录相互隔离），随后依次执行旧库结构核对（当前 Schema `v9`，与内存基线同时比对 `schema_migrations` 与 `sqlite_schema`，任一不匹配即删库重建）、SQLite 打开与迁移、未完成媒体归档清理（失败中止启动），再经 [internal/app/assembly.go](../internal/app/assembly.go) 装配服务/上传/引擎/调度器并经 [cmd/kurobako/bindings.go](../cmd/kurobako/bindings.go) 绑定公开操作；任务引擎 `Start` 在启动调度循环前按优先级 1→4 执行启动恢复扫描，只读保护态下对携带持久化定位符的任务零出站静默挂起并在修复配置后重扫，原供应商缺失的在途远端任务转 `uncertain(provider_missing)`；界面按当前工作区按需加载（见 [platform 单实例所有权](../internal/platform/README.md#单实例所有权)、[project 装配与生命周期](../internal/project/README.md#装配与生命周期)、[asset Blob 回收](../internal/asset/README.md#blob-回收)）。原生应用菜单、系统托盘菜单、退出确认弹窗与文件对话框按当前界面语言生成，退出确认按进行中任务数展示本地化复数文案；界面语言偏好经 `cmd/kurobako` 的 `App` 绑定命名空间白名单校验后交由 MyGo 持久化，并热重建应用菜单与系统托盘菜单（[cmd/kurobako/app_locale.go](../cmd/kurobako/app_locale.go)）

关闭窗口保留托盘并继续后台任务，重开或点击托盘拉起窗口。明确退出时若存在本地活跃云端或本地衍生任务（`catalog.ActiveLocalTaskCount`，不含仅剩 `uncertain`、终态或本地批量导出作业）先弹窗确认（文案说明本地排队任务与排队/运行中的本地媒体处理任务均将中断）；确认或系统 `SessionEnding` 后进入退出协调：先调用 `catalog.PauseForQuit` 统一阻断云端与本地新派发、终止活跃本地 FFmpeg 进程树并取消进行中的批量导出及等待临时文件清理完毕，在 4s 宽限期等待已过 `ambiguous` 媒体凭据落盘并同步结算预上传与全部文本流，再排空前端与工作区保存。非系统结束若暂停失败或前端保存失败（`ErrQuitSaveFailed`），均对称调用 `catalog.ResumeFromQuit` 恢复调度与接单（被中断本地转码收敛为 `failed(local_transcode_interrupted)`）并重显窗口，控制面与在途远端等待保持在线，已失去执行协程且无定位符的孤儿提交收口为 `uncertain` 且绝不重发 POST；保存成功后进入不可逆停服点，先经 `QuitCoordinator.SetPreStop` 校令牌删除 `control.json`、置 `closing`、唤醒在途 `task wait` 返回 `desktop_shutting_down`（退出码 `3`）并限时 `1s` 停服，再按序停写、关通知/批量导出/调度/媒体服务/DB 并释放单实例锁（`SessionEnding` 最先执行同一前置停服；见 [platform 退出协调](../internal/platform/README.md#退出协调)、[control](../internal/control/README.md)、[generation 启动恢复与退出协作](../internal/generation/README.md#启动与退出生命周期)、[mediajob](../internal/mediajob/README.md) 与 [project 批量导出](../internal/project/README.md#批量导出)）

业务逻辑不依赖 React 或窗口状态，供测试、CLI 与原生 UI 复用。一期 `kurobako` CLI 为纯在线薄客户端：只要桌面进程存活（含关闭主窗口驻留托盘形态）即可实时协同读写，`status` 按需向 WebView 拉取 `active_workspace`（平时零 Push 上报），前端画布同步以 `50ms` 合批且零抢焦点，桌面未运行时快速失败返回 `desktop_not_running`（退出码 `3`）；正式版与开发态默认隔离在 `Kurobako` 与 `Kurobako Dev` 双目录（统一经 `--data-dir` > `KUROBAKO_DATA_DIR` > 平台默认目录解析）

### 任务调度与恢复边界

生成模块持久化扁平单表 10 态 `generation_tasks`（6 非终态 + 4 终态，不持久化 `partial_succeeded`；多输出以 `batch_id`/`batch_index` 关联，并承载 `target_kind`/`driver_kind`/`operation`/`source_node_id`/`derived_params_json`/`output_node_id`/`hidden_at`）、冻结执行快照与冻结输入；调度循环按全局与单供应商 `activeSlots` 配额派发 FIFO `pending` 行并跳过满槽供应商避免队头阻塞，`MaxNativeBatch > 1` 的同批云端任务在认领时动态合波次共享单飞预上传与单次 `Submit`（先原子落盘全部直出 URL 再释放主槽位逐成员独立归档），首个成功成员经同批 `succeeded` 计数门闩设为当前内容、其余静默追加版本且不清空项目撤销栈，文本任务分流至 LLM 协议流式执行器，本地衍生任务（`driver_kind='local'`、`target_kind='derived'`）由已注册的 `LocalRunner` 通道执行（缺失 runner 时确定性落盘 `failed(not_sent, execution_driver_unavailable)`、清理冻结输入并释放槽位）。文本流期间不写 SQLite，增量按 60ms 左右节流批次发布，`AttachTextTaskStream` 与发布共享单任务会话锁；终态严格落实先提交 SQLite 成功、再发布 `closed` 并清空思考缓存，`content_filter`、空输出、异常 EOF 与错误一律保留原正文，`length` 非空成功并持久化 `finish_reason`。任务创建、重开与进入终态同批发布 `provider/tasks_changed`，`GetProjectTasksSnapshot`/`ListBatchTasks`/`GetTask` 返回后端单点投影的 `AllowedActions` 与保护态；启动恢复 4 级优先级矩阵与退出/撤销退出收敛见 [generation 启动与退出生命周期](../internal/generation/README.md#启动与退出生命周期)。详见 [generation 任务引擎](../internal/generation/README.md#任务引擎) 与 [node 生成任务与锁](../internal/node/README.md#生成任务与锁)

## 核心协作流程

以下规定跨模块交接点，具体签名与表结构归各模块文档

### 创作编辑与恢复

1. 工作区即时更新交互状态，布局归项目与画布模块，节点内容/配置/引用归节点模块
2. 需持久化变更经短事务落盘，失败保留编辑内容并提供原位重试
3. 重开项目先恢复轻量画布结构与当前工作内容，媒体预览、配置详情与历史按需加载

### 媒体导入与复用

1. 素材管理写入受管文件并准备 `Blob` 与本项目素材语句；画布新建/填充/替换入口将其与节点及布局拼入单事务提交，失败清理未提交文件
2. 选取已有素材经节点“设置节点内容”写入；编辑文档按素材标识关联；资源库按需独立持有 `Blob`
3. 预览经受控回环 URL 共享 `Blob`，另存与批量导出由素材管理经受管目录守卫写入目标路径（批量导出按原子不覆盖编号平铺落盘）

原始内容、派生预览与作品输出分别记录用途；派生缓存可重建，不承担唯一副本责任

### 生成与历史

1. 节点模块按 [已确认约定](#已确认的创作与生成约定) 准备完整请求，生成模块校验并原子持久化任务与冻结输入
2. 调度器按供应商并发限额推进，适配器执行请求与状态查询并广播阶段变化
3. 远端完成后素材管理归档受管文件、`Blob`、本项目素材与单跳 `Asset Metadata`
4. 生成模块在单事务内写成功版本、经节点接入入口更新当前内容并解除锁定与冻结输入，提交后发布通知；文本流式成功覆写既有非空正文经 Level 0 项目执行锁在释放 `taskMu` 与写事务后登记单条 `text_body` 撤销记录，首次空节点产出与失败路径不入撤销栈；重启中断由 [云端任务恢复](#任务调度与恢复边界) 接续

生成模块区分明确失败与 `uncertain`，不自动重提（详见 [generation 任务引擎](../internal/generation/README.md#任务引擎)、[generation 成果归档](../internal/generation/README.md#成果归档)）

### 编辑与作品输出

编排直接引用具体素材标识，不建节点引用；画布节点变更或删除不影响已选编排素材，删除检查遵循 [素材保留与删除](#素材保留与删除)

### 搜索与定位

搜索委托各模块查询并汇总（见 [搜索范围](#搜索范围)），结果经应用操作定位而不直操他模块内部状态；若引入派生索引，项目打开与普通创作不依赖其就绪

## 性能与资源管理

交互性能以主流笔记本与普通台式机为基准，后台吞吐随资源调整；首组参考负载如下：

| 维度 | 常规场景 | 大型与压力场景 |
| --- | --- | --- |
| 画布规模 | 数百节点 | 数千节点 |
| 视频素材 | 以 1080p 为主 | 加入 4K 视频 |
| 混合数据 | 文本、图片、音频、节点引用与历史版本 | 对应大规模混合数据 |

### 交互与状态更新

遵循 [状态读取与变化通知](#状态读取与变化通知)，高频布局与低频业务记录分离更新。画布采用“完整轻量结构 + 按需详情”加载：首载全部节点/连线轻量信息，配置、正文、历史与可见区媒体预览按需加载，离屏释放解码与播放资源；主线程预算覆盖 JS、布局、绘制与媒体

### 后台预算与释放

媒体计算共用统一调度层限制总并发并优先保障交互预览；云端请求、下载与索引各自设预算，后台任务可取消。缓存设容量与淘汰规则，文件流禁一次性载入大媒体；工作区、项目与任务结束时显式释放订阅、播放器与句柄，性能优化须保留同负载前后实测证据

## 验证与问题定位

模块行为验证通过正式公开操作与真实本地依赖、隔离临时 DB/目录执行，无需启动桌面；真实应用入口验证端到端装配集成；真实供应商环境单独核验远端协议与产物

### 最小充分的行为验证

| 范围 | 使用的真实能力 | 应验证的可观察结果 |
| --- | --- | --- |
| 项目与画布 | 临时 DB 与正式持久化 | 重开恢复节点组织与布局，节点操作经正式接口接通 |
| 节点 | 正式操作、临时 DB 与真实素材 | 配置、内容、引用、版本应用与成果接入符合约定 |
| 素材管理 | 真实文本、临时目录与媒体样本 | 导入、重开、读取、另存、批量导出（去重、清洗、防覆盖与受管目录守卫）与共享 `Blob` 引用有效 |
| 生成与历史 | 正式任务逻辑、本地存储与可控替身 | 冻结输入稳定、单跳 metadata 可读、失败回滚、`RefreshTask` 不重提 |
| 模型适配 | 真实供应商接入环境 | 请求/查询契约成立且返回媒体可用 |
| 编辑与输出 | 实际编辑解释与媒体引擎 | 小型作品画面、时序、音频与输出文件符合预期 |
| 搜索 | 真实业务记录与检索实现 | 项目隔离、跨项目检索与定位正确 |
| 资源库管理 | 真实素材、提示词与项目/全局条目 | 仅主动入库、附件可选、独立于来源节点 |
| 应用集成 | 真实桌面启动与用户入口 | 导入、编辑、生成、历史、重开与输出正确接合 |
| 桌面菜单 | 无头 mutter、`RemoteDesktop` 虚拟指针与合成事件 | 原生菜单放行/抑制、业务菜单动作/禁用/焦点与 Escape 分层正确（见 [scripts/README.md](../scripts/README.md#真实虚拟指针与合成-dom-事件的验证边界)） |
| 多语言界面 | 生产装配二进制、`MYGO_LOCALE=en/zh-Hans/en-XA`、设置模态语言切换重启闭环与隔离无头桌面 | `<html lang>`、原生菜单/托盘、设置模态语言切换实时重渲染与跨重启持久化、退出确认钩子与原生弹窗、核心界面文案与关键控件布局在各语言下同步且无硬编码漏翻或横向溢出（见 [scripts/README.md](../scripts/README.md#业务能力域套件)） |
| 桌面与 CLI 协同（`agent_cli`） | 生产装配二进制（Windows 为伴生 `bin/kurobako.exe`）、隔离 `KUROBAKO_DATA_DIR`（CLI 不继承 `MYGO_AUTOMATION`）与 `FakeProviderServer` | 离线分流、WebView 活选区 Pull、无刷新零抢焦点协同与 `submit --wait` 真实只读产物路径、关窗隐藏态在线不弹窗及正常退出唤醒在途等待返退出码 `3`（见 [scripts/README.md](../scripts/README.md#业务能力域套件)） |

测试断言行为结果与不变量，不耦合内部实现；占用端口、目录、进程与连接须可靠释放并支持并发隔离，模块验证与生产装配共用构造入口

### 诊断与性能验证

采用 [OpenTelemetry](https://opentelemetry.io/docs/what-is-opentelemetry/) 与 [OTLP](https://opentelemetry.io/docs/specs/otlp/) 串联跨模块操作 trace ID、阶段、结果与耗时，长任务保留独立持久化任务标识，严禁记录凭据或完整用户内容。Go 入口、桌面生命周期与资产回收日志用 `github.com/rs/zerolog/log` 默认 logger 以 JSON 写 stderr（`message` 为固定操作名，`error` 为详情，按需附 `path`/`context`）；OTel SDK 与导出配置待集成确定

生成至少区分排队、远端等待、下载与归档，输出区分等待与处理；界面展示可采取动作，底层细节留诊断记录。卡顿定位联合前端 Performance、Go `pprof` 与存储/后台耗时，性能验证从真实应用运行并集中维护负载预算

## 扩展与维护

新能力优先在现有模块内扩展（供应商扩展按厂商包向全局 `Registry` 注册 `Preset`、内置模型、调用粒度媒体 `Protocol` 与可选 `FileUploader`，媒体引擎接编辑/处理接口，新工作区复用业务操作），仅出现独立变化需求时新增模块。修改从用户行为定位到所属模块，公开接口变更同步核对消费者与模块文档，开发闭环以构建、模块验证与真实入口证据推进

### 相关模块契约入口

- 后端模块：[project](../internal/project/README.md)、[node](../internal/node/README.md)、[asset](../internal/asset/README.md)、[generation](../internal/generation/README.md)、[mediajob](../internal/mediajob/README.md)、[library](../internal/library/README.md)、[undo](../internal/undo/README.md)、[platform](../internal/platform/README.md)、[controlwire](../internal/controlwire/README.md)、[control](../internal/control/README.md)、[cli](../internal/cli/README.md)、[cliinstall](../internal/cliinstall/README.md)
- 前端交互契约：[canvas-workspace](../.impeccable/surfaces/canvas-workspace.md)
- 自动化架构门禁：[deps_test.go](../internal/platform/deps_test.go)、[check-arch-gates.mjs](../scripts/check-arch-gates.mjs)、[check-i18n.mjs](../scripts/check-i18n.mjs)
- 本地化边界决策：[ADR 0010](adr/0010-localize-business-contracts-at-frontend-boundary.md)
- 统一项目撤销时间线决策：[ADR 0011](adr/0011-unified-project-undo-timeline.md)
- 双向项目撤销与重做决策：[ADR 0015](adr/0015-bidirectional-project-undo-history.md)
- 本地衍生来源与 AI `Asset Metadata` 分离决策：[ADR 0016](adr/0016-separate-local-derivation-provenance-from-ai-asset-metadata.md)
- 统一供应商注册表与能力声明架构决策：[ADR 0012](adr/0012-unified-provider-registry-and-capability-architecture.md)
- 统一异步任务引擎与异常恢复决策：[ADR 0013](adr/0013-unified-lro-engine-and-ambiguous-outcome-recovery.md)
- 扁平任务模型、调度层批量合并与有界读模型决策：[ADR 0024](adr/0024-flat-task-model-with-batch-coalescing-and-bounded-read-models.md)
- 动态设定卡参考槽位与提交展开冻结决策：[ADR 0019](adr/0019-dynamic-design-sheet-references-and-submission-expansion.md)
- 统一后台任务引擎与节点化 AI 图片编辑决策：[ADR 0023](adr/0023-unified-background-task-engine-and-node-based-image-edits.md)

## 参考依据

以下资料支持工程原则，不构成 Kurobako 运行或性能验证结果

- [VS Code 源码组织](https://github.com/microsoft/vscode-wiki/blob/main/Source-Code-Organization.md)：按职责与运行环境组织代码，不照搬其扩展平台
- [Monolith First](https://martinfowler.com/bliki/MonolithFirst.html)：模块边界演进期以模块化单体降低调整成本
- [MyGo 文档](https://github.com/egoist/mygo/tree/main/docs)：桌面生命周期、类型化绑定与事件、WebView 差异与打包
- [React Flow 性能指南](https://reactflow.dev/learn/advanced-use/performance)：避免高频变化触发无关订阅与重渲染
- [React Flow 自定义节点](https://reactflow.dev/learn/customization/custom-nodes#initialize-nodetypes)：按类型标识显式映射节点视图
- [Google：避免过度使用 Mock](https://testing.googleblog.com/2013/05/testing-on-toilet-dont-overuse-mocks.html)：优先真实依赖与可控替身，减少实现耦合
- [Google：端到端测试的取舍](https://testing.googleblog.com/2016/09/testing-on-toilet-what-makes-good-end.html)：按行为收益与成本选择关键集成验证
- [Anthropic：长期运行 Agent 的工程实践](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents)：增量开发、交接材料与真实入口验证

## Dev Note

本节仅记录尚未定稿或待实测验证的架构提案，不作为已确认契约或工程结论

| 事项 | 待设计或待验证问题 |
| --- | --- |
| 节点类型扩展 | 外部操作契约、自定义类型专有状态及扩展边界待设计 |
| 搜索匹配与索引 | 分词/匹配规则及是否引入独立派生索引待定 |
| 媒体与输出引擎 | 选型须支持预期编辑语义并通过真实格式、预览与输出核对 |
| 性能预算验证 | 以 60 Hz 交互为初始方向，大画布与 4K 负载样本及阈值待实测 |
| 后续 Agent 阶段 | 应用内嵌 ACP 客户端、本地 MCP Server、离线无头后台与持久化人机分轨撤销栈待后续规划 |

### 编排待设计提案

用户将已有媒体编排为编辑文档，时间线、片段组织与独立剪辑工作区围绕该文档提供不同视图；编辑模块解释剪裁、顺序与输出配置，媒体适配器负责执行，不由画布节点布局推导作品结构

输出任务使用提交时编辑快照，后台结果进入素材管理模块；取消、失败与完成分别反馈，未完成文件不作为成功作品展示，预览与输出共享编辑语义
