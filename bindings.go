package main

import (
	"context"

	"github.com/egoist/mygo"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/project"
)

func bindServices(nodes *node.Service, catalog *generation.Service, assets *asset.Service, files *desktopFiles, projects *project.Service, libraries *library.Service) {
	mygo.BindAs("Nodes", nodesAPI{service: nodes})
	mygo.BindAs("Generation", generationAPI{service: catalog})
	mygo.BindAs("Assets", assetsAPI{service: assets})
	mygo.BindAs("MediaFiles", files)
	mygo.BindAs("Projects", projectsAPI{service: projects})
	mygo.BindAs("Library", libraryAPI{service: libraries})
}

type nodesAPI struct {
	service *node.Service
}

// AddDraftLibraryReference 在同一写作用域内校验节点可写、项目范围授权与模型配额后，将资源库媒体加入草稿
func (api nodesAPI) AddDraftLibraryReference(ctx context.Context, nodeID string, expectedRevision int, itemID, role string) (node.NodeDraft, error) {
	return api.service.AddDraftLibraryReference(ctx, nodeID, expectedRevision, itemID, role)
}

// AddNodeReference 建立从 sourceID 到 targetID 的节点引用，并给目标草稿追加对应有序槽位
func (api nodesAPI) AddNodeReference(ctx context.Context, sourceID, targetID string) error {
	return api.service.AddNodeReference(ctx, sourceID, targetID)
}

// AssessDraftReferenceAdmission 基于当前有效草稿与预留计数评估候选媒体类型是否允许作为参考加入并返回确定用途
func (api nodesAPI) AssessDraftReferenceAdmission(ctx context.Context, nodeID string, req node.AssessDraftReferenceAdmissionRequest) (node.DraftReferenceAdmissionResult, error) {
	return api.service.AssessDraftReferenceAdmission(ctx, nodeID, req)
}

// ApplyVersionConfigToDraft 按指定生成版本的 Asset Metadata 恢复草稿配置，保留当前节点全部既有连线
func (api nodesAPI) ApplyVersionConfigToDraft(ctx context.Context, nodeID, versionID string, expectedRevision int) (node.ApplyVersionConfigResult, error) {
	return api.service.ApplyVersionConfigToDraft(ctx, nodeID, versionID, expectedRevision)
}

// ApplySavedPrompt 在保留现存画布连线的前提下恢复已保存提示词配方
func (api nodesAPI) ApplySavedPrompt(ctx context.Context, nodeID string, expectedRevision int, savedPromptID string) (node.NodeDraft, error) {
	return api.service.ApplySavedPrompt(ctx, nodeID, expectedRevision, savedPromptID)
}

// ChangeNodeType 修改尚未锁定类型的节点，并用新类型的默认配置替换草稿
// 节点存在未终结生成任务时拒绝写入
func (api nodesAPI) ChangeNodeType(ctx context.Context, id, kind string) (node.Node, error) {
	return api.service.ChangeNodeType(ctx, id, kind)
}

// CreateNode 在指定项目中创建空节点，插入提交后发布 created 通知
func (api nodesAPI) CreateNode(ctx context.Context, projectID, kind string) (node.Node, error) {
	return api.service.CreateNode(ctx, projectID, kind)
}

// DeleteNode 删除单个节点及其生成版本，保留产出素材和 metadata
// 节点存在未终结生成任务时拒绝删除
func (api nodesAPI) DeleteNode(ctx context.Context, id string) error {
	return api.service.DeleteNode(ctx, id)
}

// DeleteGenerationVersion 删除非当前选用的生成版本，保留成果素材、metadata 与版本计数器
func (api nodesAPI) DeleteGenerationVersion(ctx context.Context, nodeID, versionID string) ([]node.NodeVersion, error) {
	return api.service.DeleteGenerationVersion(ctx, nodeID, versionID)
}

// FillEmptyNodeFromLibraryItem 授权资源库媒体条目并仅在目标节点内容为空时写入节点内容
func (api nodesAPI) FillEmptyNodeFromLibraryItem(ctx context.Context, nodeID, itemID string) (node.Node, error) {
	return api.service.FillEmptyNodeFromLibraryItem(ctx, nodeID, itemID)
}

// FillEmptyNodeFromAsset 仅在目标媒体节点内容为空时绑定已有项目素材，并按素材来源同步自动名称
func (api nodesAPI) FillEmptyNodeFromAsset(ctx context.Context, nodeID, assetID string) (node.Node, error) {
	return api.service.FillEmptyNodeFromAsset(ctx, nodeID, assetID)
}

// FillEmptyTextNode 仅在文本节点尚无当前素材时创建并设置正文内容
func (api nodesAPI) FillEmptyTextNode(ctx context.Context, nodeID, body string) (node.Node, error) {
	return api.service.FillEmptyTextNode(ctx, nodeID, body)
}

// FillEmptyTextNodeFromLibraryItem 仅在文本节点为空时写入已授权资源库文本条目，并沿用条目名称
func (api nodesAPI) FillEmptyTextNodeFromLibraryItem(ctx context.Context, nodeID, itemID string) (node.Node, error) {
	return api.service.FillEmptyTextNodeFromLibraryItem(ctx, nodeID, itemID)
}

// GetNode 读取节点、草稿、引用关系与当前媒体展示信息
func (api nodesAPI) GetNode(ctx context.Context, id string) (node.Node, error) {
	return api.service.GetNode(ctx, id)
}

// GetNodeDraft 读取可编辑草稿及当前 revision，不修改节点内容
func (api nodesAPI) GetNodeDraft(ctx context.Context, id string) (node.NodeDraft, error) {
	return api.service.GetNodeDraft(ctx, id)
}

// ListProjectNodeSummaries 按存储顺序读取项目全部节点摘要、引用与媒体预览
func (api nodesAPI) ListProjectNodeSummaries(ctx context.Context, projectID string) ([]node.Node, error) {
	return api.service.ListProjectNodeSummaries(ctx, projectID)
}

// ListNodeVersions 按版本号升序读取节点的生成历史及媒体预览，任务锁期间仍可浏览
func (api nodesAPI) ListNodeVersions(ctx context.Context, nodeID string) ([]node.NodeVersion, error) {
	return api.service.ListNodeVersions(ctx, nodeID)
}

// PlanNodeDraftEdit 基于当前有效草稿无持久化推演单次草稿编辑结果（输入模式/模型切换、槽位重排/改用途/移除、独立素材追加及视图刷新），不修改存储或递增 revision
func (api nodesAPI) PlanNodeDraftEdit(ctx context.Context, nodeID string, req node.PlanNodeDraftEditRequest) (node.NodeDraft, error) {
	return api.service.PlanNodeDraftEdit(ctx, nodeID, req)
}

// ProjectSummaries 读取指定项目的节点数、素材数与封面，空或不存在项目返回零值摘要
func (api nodesAPI) ProjectSummaries(ctx context.Context, projectIDs []string) (map[string]node.ProjectSummary, error) {
	return api.service.ProjectSummaries(ctx, projectIDs)
}

// ProjectSummariesWithNodeOrder 按调用方节点顺序选择各项目封面
func (api nodesAPI) ProjectSummariesWithNodeOrder(ctx context.Context, projectIDs []string, nodeOrder map[string][]string) (map[string]node.ProjectSummary, error) {
	return api.service.ProjectSummariesWithNodeOrder(ctx, projectIDs, nodeOrder)
}

// ProjectSummary 读取单个项目的节点数、素材数与封面
func (api nodesAPI) ProjectSummary(ctx context.Context, projectID string) (node.ProjectSummary, error) {
	return api.service.ProjectSummary(ctx, projectID)
}

// RemoveNodeReference 删除引用关系与对应草稿槽位，关系不存在时幂等成功且不发布通知
func (api nodesAPI) RemoveNodeReference(ctx context.Context, sourceID, targetID string) error {
	return api.service.RemoveNodeReference(ctx, sourceID, targetID)
}

// RenameNode 独立于生成任务锁与草稿 revision 更新节点名称
// 非空名称去首尾空白后作为手动名称，空名称回退为当前类型的最小未占用默认名
func (api nodesAPI) RenameNode(ctx context.Context, nodeID, name string) (node.Node, error) {
	return api.service.RenameNode(ctx, nodeID, name)
}

// RestoreNode 恢复节点快照，选用版本不存在时清空，保留当前素材与下一版本号
func (api nodesAPI) RestoreNode(ctx context.Context, nodeRecord node.Node) error {
	return api.service.RestoreNode(ctx, nodeRecord)
}

// SaveNodeDraft 仅在 expected_revision 与已存 revision 一致时替换草稿，非法引用不写入
// 节点存在未终结生成任务时拒绝保存
func (api nodesAPI) SaveNodeDraft(ctx context.Context, id string, draft node.NodeDraft) (node.NodeDraft, error) {
	return api.service.SaveNodeDraft(ctx, id, draft)
}

// SetDraftAsset 校验节点可写且素材属于同一项目，按素材 ID 去重后追加独立引用
// slot 决定参考角色，草稿、revision 与独立素材索引在同一事务写入
func (api nodesAPI) SetDraftAsset(ctx context.Context, id, slot, assetID string) error {
	return api.service.SetDraftAsset(ctx, id, slot, assetID)
}

// SetNodeContent 替换当前节点内容，清空选用生成版本并固定节点类型
// 素材须匹配节点类型与项目，节点存在未终结生成任务时拒绝写入
func (api nodesAPI) SetNodeContent(ctx context.Context, id, assetID string) (node.Node, error) {
	return api.service.SetNodeContent(ctx, id, assetID)
}

// SelectNodeVersion 切换节点当前选用版本，不改写草稿与下一版本号
func (api nodesAPI) SelectNodeVersion(ctx context.Context, nodeID, versionID string) (node.Node, error) {
	return api.service.SelectNodeVersion(ctx, nodeID, versionID)
}

// SubmitNodeTask 按当前引用校验已保存草稿，只冻结实际使用的直接输入
// 成功时以生效参数创建 local_queued 任务并异步受理
// 草稿无效、服务商或驱动不可用、节点已有未终结任务时拒绝，且不创建任务或发出请求
func (api nodesAPI) SubmitNodeTask(ctx context.Context, id string) (generation.TaskSummary, error) {
	return api.service.SubmitNodeTask(ctx, id)
}

// UpdateTextNodeBody 原子替换文本节点正文，共享正文仍有其他持有者时复制新素材
// 节点存在未终结生成任务时拒绝写入
func (api nodesAPI) UpdateTextNodeBody(ctx context.Context, id, body string) (node.Node, error) {
	return api.service.UpdateTextNodeBody(ctx, id, body)
}

// ValidateNodeDraft 基于最新有效草稿与源节点视图事实执行只读提交前预校验
// 不锁定节点、不写入存储、不递增 revision，也不发布变更通知
func (api nodesAPI) ValidateNodeDraft(ctx context.Context, nodeID string, req node.ValidateNodeDraftRequest) (generation.ValidationResult, error) {
	return api.service.ValidateNodeDraft(ctx, nodeID, req)
}

type assetsAPI struct {
	service *asset.Service
}

// AssetUsages 报告单个项目素材的全部一级与二级占用
func (api assetsAPI) AssetUsages(ctx context.Context, id string) ([]asset.AssetUsage, error) {
	return api.service.AssetUsages(ctx, id)
}

// DeleteAsset 删除无占用素材，存在一级占用时拒绝
func (api assetsAPI) DeleteAsset(ctx context.Context, id string) error {
	return api.service.DeleteAsset(ctx, id)
}

// DeleteProjectAsset 拒绝一级占用，二级 metadata 引用需确认并复核影响范围
func (api assetsAPI) DeleteProjectAsset(ctx context.Context, id string, expectedAffectedOutputIDs []string, confirmDetach bool) (asset.DeleteAssetResult, error) {
	return api.service.DeleteProjectAsset(ctx, id, expectedAffectedOutputIDs, confirmDetach)
}

// ExportAssetToFile 通过临时文件 Sync 与原子换名导出一个受管素材
func (api assetsAPI) ExportAssetToFile(ctx context.Context, assetID, targetPath string) error {
	return api.service.ExportAssetToFile(ctx, assetID, targetPath)
}

// ExportBlobToFile 通过底层 Blob 的受管路径导出受管媒体文件
func (api assetsAPI) ExportBlobToFile(ctx context.Context, blobID, targetPath string) error {
	return api.service.ExportBlobToFile(ctx, blobID, targetPath)
}

// GetAsset 读取单个项目素材及当前 media URL
func (api assetsAPI) GetAsset(ctx context.Context, id string) (asset.Asset, error) {
	return api.service.GetAsset(ctx, id)
}

// GetAssetMetadata 读取单个素材的单跳生成 metadata
func (api assetsAPI) GetAssetMetadata(ctx context.Context, assetID string) (*asset.AssetMetadata, error) {
	return api.service.GetAssetMetadata(ctx, assetID)
}

// GetMediaPreviews 批量读取媒体素材的轻量预览
func (api assetsAPI) GetMediaPreviews(ctx context.Context, assetIDs []string) (map[string]asset.MediaPreview, error) {
	return api.service.GetMediaPreviews(ctx, assetIDs)
}

// ImageUploadURL 返回指定 origin 可用的回环上传地址
func (api assetsAPI) ImageUploadURL(origin string) string {
	return api.service.ImageUploadURL(origin)
}

// ImportImageFile 归档单个图片文件，拒绝非图片或无效媒体
func (api assetsAPI) ImportImageFile(ctx context.Context, projectID, sourcePath string) (asset.Asset, error) {
	return api.service.ImportImageFile(ctx, projectID, sourcePath)
}

// ImportMediaFile 在媒体探测通过后归档图片、视频或音频文件
func (api assetsAPI) ImportMediaFile(ctx context.Context, projectID, sourcePath string) (asset.Asset, error) {
	return api.service.ImportMediaFile(ctx, projectID, sourcePath)
}

// ListProjectAssets 读取项目媒体素材，不返回文本正文
func (api assetsAPI) ListProjectAssets(ctx context.Context, projectID string) ([]asset.Asset, error) {
	return api.service.ListProjectAssets(ctx, projectID)
}

// RegisterMediaOrigin 授权一个前端 origin 跨源读取受管媒体
func (api assetsAPI) RegisterMediaOrigin(origin string) error {
	return api.service.RegisterMediaOrigin(origin)
}

// RecordAssetMetadata 在占用与归属校验后为既存素材写入单跳生成 metadata
func (api assetsAPI) RecordAssetMetadata(ctx context.Context, metadata asset.AssetMetadata) error {
	return api.service.RecordAssetMetadata(ctx, metadata)
}

type projectsAPI struct {
	service *project.Service
}

// CreateProject 创建项目，提交后发布 created 通知
func (api projectsAPI) CreateProject(ctx context.Context, name string) (project.Project, error) {
	return api.service.CreateProject(ctx, name)
}

// RenameProject 去除首尾空白并校验后更新项目显示名称
func (api projectsAPI) RenameProject(ctx context.Context, id, name string) (project.Project, error) {
	return api.service.RenameProject(ctx, id, name)
}

// ListProjects 按持久化展示顺序返回项目
func (api projectsAPI) ListProjects(ctx context.Context) ([]project.Project, error) {
	return api.service.ListProjects(ctx)
}

// GetProject 读取单个项目及当前视口
func (api projectsAPI) GetProject(ctx context.Context, id string) (project.Project, error) {
	return api.service.GetProject(ctx, id)
}

// UpdateViewport 持久化画布视口供后续恢复
func (api projectsAPI) UpdateViewport(ctx context.Context, id string, viewport project.Viewport) (project.Project, error) {
	return api.service.UpdateViewport(ctx, id, viewport)
}

// DeleteProject 在同一事务中删除项目、节点、版本、任务、素材与资源库条目
// 存在任一未终结任务时拒绝删除
func (api projectsAPI) DeleteProject(ctx context.Context, id string) error {
	return api.service.DeleteProject(ctx, id)
}

// GetCanvas 读取项目画布布局与节点摘要
func (api projectsAPI) GetCanvas(ctx context.Context, id string) (project.Canvas, error) {
	return api.service.GetCanvas(ctx, id)
}

// GetCanvasPositions 读取指定节点在项目内现存的画布坐标与层级
// 忽略空 ID、重复 ID 和不属于该项目的节点，查询无匹配时返回空数组
func (api projectsAPI) GetCanvasPositions(ctx context.Context, projectID string, nodeIDs []string) ([]project.Position, error) {
	return api.service.GetCanvasPositions(ctx, projectID, nodeIDs)
}

// CreateCanvasNode 在同一事务中创建节点与画布布局
func (api projectsAPI) CreateCanvasNode(ctx context.Context, projectID, kind string, positionX, positionY float64) (project.CanvasNode, error) {
	return api.service.CreateCanvasNode(ctx, projectID, kind, positionX, positionY)
}

// CreateCanvasNodeFromAsset 在同一事务中绑定已有项目素材、分配节点名称并创建画布布局
func (api projectsAPI) CreateCanvasNodeFromAsset(ctx context.Context, projectID, assetID string, positionX, positionY float64) (project.CanvasNode, error) {
	return api.service.CreateCanvasNodeFromAsset(ctx, projectID, assetID, positionX, positionY)
}

// CreateCanvasNodeFromLibraryItem 在同一事务中校验资源库媒体条目、复用共享 Blob 并创建画布节点
func (api projectsAPI) CreateCanvasNodeFromLibraryItem(ctx context.Context, projectID, itemID string, positionX, positionY float64) (project.CanvasNode, error) {
	return api.service.CreateCanvasNodeFromLibraryItem(ctx, projectID, itemID, positionX, positionY)
}

// CreateCanvasNodeFromLibraryTextItem 在同一事务中登记资源库文本正文并创建沿用条目名的画布节点
func (api projectsAPI) CreateCanvasNodeFromLibraryTextItem(ctx context.Context, projectID, itemID string, positionX, positionY float64) (project.CanvasNode, error) {
	return api.service.CreateCanvasNodeFromLibraryTextItem(ctx, projectID, itemID, positionX, positionY)
}

// CreateCanvasNodeWithText 在同一事务中创建带正文素材的文本节点并放入画布
func (api projectsAPI) CreateCanvasNodeWithText(ctx context.Context, projectID, textBody string, positionX, positionY float64) (project.CanvasNode, error) {
	return api.service.CreateCanvasNodeWithText(ctx, projectID, textBody, positionX, positionY)
}

// UpdateNodePositions 在同一事务中更新画布坐标与层级顺序
func (api projectsAPI) UpdateNodePositions(ctx context.Context, projectID string, positions []project.Position) error {
	return api.service.UpdateNodePositions(ctx, projectID, positions)
}

// DeleteCanvasNodes 整批删除请求节点，任一节点存在未终结任务时整批拒绝
func (api projectsAPI) DeleteCanvasNodes(ctx context.Context, projectID string, ids []string) error {
	return api.service.DeleteCanvasNodes(ctx, projectID, ids)
}

// DeleteCanvasSelection 在同一事务中删除节点与选中连线，并返回完整恢复快照
func (api projectsAPI) DeleteCanvasSelection(ctx context.Context, projectID string, ids []string, edges []node.DeletedReferenceSnapshot) (project.RestoreCanvasSnapshot, error) {
	return api.service.DeleteCanvasSelection(ctx, projectID, ids, edges)
}

// RestoreCanvasNodes 在同一事务中恢复可恢复节点、存活版本、布局与两端均存活的连线
func (api projectsAPI) RestoreCanvasNodes(ctx context.Context, projectID string, snapshot project.RestoreCanvasSnapshot) (node.RestoreNodesResult, error) {
	return api.service.RestoreCanvasNodes(ctx, projectID, snapshot)
}

type generationAPI struct {
	service *generation.Service
}

// CreateProvider 校验并持久化服务商配置，返回摘要中的凭据已脱敏并包含任务锁状态
func (api generationAPI) CreateProvider(ctx context.Context, input generation.CreateProviderInput) (generation.ProviderSummary, error) {
	return api.service.CreateProvider(ctx, input)
}

// DeleteProvider 仅在服务商没有未终结任务时删除
func (api generationAPI) DeleteProvider(ctx context.Context, id string) error {
	return api.service.DeleteProvider(ctx, id)
}

// DiscoverProviderModels 查询服务商模型端点，成功时将发现结果合并到已存模型列表
func (api generationAPI) DiscoverProviderModels(ctx context.Context, id string) (generation.DiscoverModelsResult, error) {
	return api.service.DiscoverProviderModels(ctx, id)
}

// GetProviderSummary 读取单个服务商，凭据脱敏并解析任务锁状态
func (api generationAPI) GetProviderSummary(ctx context.Context, id string) (generation.ProviderSummary, error) {
	return api.service.GetProviderSummary(ctx, id)
}

// HasNonTerminalProviderTasks 报告当前是否禁止删除服务商或修改连接字段
func (api generationAPI) HasNonTerminalProviderTasks(ctx context.Context, providerID string) (bool, error) {
	return api.service.HasNonTerminalProviderTasks(ctx, providerID)
}

// HasProvider 报告服务商标识当前是否已配置
func (api generationAPI) HasProvider(ctx context.Context, id string) bool {
	return api.service.HasProvider(ctx, id)
}

// ListModels 读取指定节点类型可用的模型能力、输入模式、角色与参数
func (api generationAPI) ListModels(ctx context.Context, nodeKind string) ([]generation.ModelCapabilities, error) {
	return api.service.ListModels(ctx, nodeKind)
}

// ListOptions 读取缓存或内置动态选项，可按需从服务商刷新
func (api generationAPI) ListOptions(ctx context.Context, providerID, paramKey string, refresh bool) (generation.DynamicOptionsResult, error) {
	return api.service.ListOptions(ctx, providerID, paramKey, refresh)
}

// ListProviders 返回全部服务商，凭据已脱敏并包含任务锁状态
func (api generationAPI) ListProviders(ctx context.Context) ([]generation.ProviderSummary, error) {
	return api.service.ListProviders(ctx)
}

// PingProvider 使用已保存凭据测试服务商连接
func (api generationAPI) PingProvider(ctx context.Context, id string) (generation.PingResult, error) {
	return api.service.PingProvider(ctx, id)
}

// PingProviderInput 测试未保存的服务商草稿，可按需仅复用已存凭据
func (api generationAPI) PingProviderInput(ctx context.Context, input generation.PingProviderInput) (generation.PingResult, error) {
	return api.service.PingProviderInput(ctx, input)
}

// ResolveProviderModel 解析服务商模型，非空节点类型不匹配时拒绝
func (api generationAPI) ResolveProviderModel(ctx context.Context, providerID, modelID, nodeKind string) (generation.ModelCapabilities, error) {
	return api.service.ResolveProviderModel(ctx, providerID, modelID, nodeKind)
}

// UpdateProvider 替换服务商字段，存在未终结任务时拒绝连接变更
// 此时更换 API key 需要同账号确认
func (api generationAPI) UpdateProvider(ctx context.Context, input generation.UpdateProviderInput) (generation.ProviderSummary, error) {
	return api.service.UpdateProvider(ctx, input)
}

// GetTask 读取已持久化任务摘要，包括远端标识、进度、产出素材与安全错误消息
func (api generationAPI) GetTask(ctx context.Context, taskID string) (generation.TaskSummary, error) {
	return api.service.GetTask(ctx, taskID)
}

// ListProjectTasks 按创建时间和 ID 稳定倒序读取项目任务
func (api generationAPI) ListProjectTasks(ctx context.Context, projectID string) ([]generation.TaskSummary, error) {
	return api.service.ListProjectTasks(ctx, projectID)
}

// WithdrawTask 仅在任务为 local_queued 时撤回，已进入 submitting 时返回 ErrTaskStateConflict
func (api generationAPI) WithdrawTask(ctx context.Context, taskID string) (generation.TaskSummary, error) {
	return api.service.WithdrawTask(ctx, taskID)
}

// CancelTask 要求任务为 queued、具备远端标识且支持取消，并在单一引擎期限内核验远端结果
// caller context 结束只终止调用方等待，任务 worker 继续确认并持久化结果
func (api generationAPI) CancelTask(ctx context.Context, taskID string) (generation.TaskSummary, error) {
	return api.service.CancelTask(ctx, taskID)
}

// RefreshTask 尝试立即获取并发槽位并同步等待一次远端查询的持久化摘要，后续处理由 worker 接续
// 任务已有 worker 或没有服务商/全局并发槽位时返回 ErrTaskBusy
func (api generationAPI) RefreshTask(ctx context.Context, taskID string) (generation.TaskSummary, error) {
	return api.service.RefreshTask(ctx, taskID)
}

// AbandonTask 先持久化 abandoned 终态并释放冻结输入与节点锁，再取消本地 worker 且不等待远端取消
func (api generationAPI) AbandonTask(ctx context.Context, taskID string) (generation.TaskSummary, error) {
	return api.service.AbandonTask(ctx, taskID)
}

type libraryAPI struct {
	service *library.Service
}

// ListLibrary 读取指定范围的文件夹、素材条目与已保存提示词，按创建时间与 ID 稳定排序并水合媒体预览
func (api libraryAPI) ListLibrary(ctx context.Context, scope, projectID string) (library.LibrarySnapshot, error) {
	return api.service.ListLibrary(ctx, scope, projectID)
}

// ListMediaItems 合并当前项目的项目级与全局媒体条目，排除文本并水合媒体预览
func (api libraryAPI) ListMediaItems(ctx context.Context, projectID string) ([]library.AssetItem, error) {
	return api.service.ListMediaItems(ctx, projectID)
}

// SaveProjectAssetToLibrary 在同一写作用域内校验范围与目标文件夹，从项目素材复制正文或共享 Blob 为资源库条目
func (api libraryAPI) SaveProjectAssetToLibrary(ctx context.Context, input library.SaveAssetToLibraryInput) (library.AssetItem, error) {
	return api.service.SaveProjectAssetToLibrary(ctx, input)
}

// SaveTextToLibrary 在同一写作用域内校验范围与目标文件夹，去除名称首尾空白并校验非空，原样保存正文文本
func (api libraryAPI) SaveTextToLibrary(ctx context.Context, input library.SaveTextToLibraryInput) (library.AssetItem, error) {
	return api.service.SaveTextToLibrary(ctx, input)
}

// ImportMediaFile 先在写锁外归档为受管媒体文件，再在同一事务提交 Blob 与资源库条目，事务失败时尽力删除已写入的受管文件
func (api libraryAPI) ImportMediaFile(ctx context.Context, input library.ImportLibraryMediaInput) (library.AssetItem, error) {
	return api.service.ImportMediaFile(ctx, input)
}

// RenameAssetItem 去除首尾空白并校验非空后更新素材条目名称
func (api libraryAPI) RenameAssetItem(ctx context.Context, id, name string) (library.AssetItem, error) {
	return api.service.RenameAssetItem(ctx, id, name)
}

// MoveAssetItem 移动到指定文件夹或根层级（folderID 为空），非空时校验目标文件夹与条目同范围同项目
func (api libraryAPI) MoveAssetItem(ctx context.Context, id, folderID string) (library.AssetItem, error) {
	return api.service.MoveAssetItem(ctx, id, folderID)
}

// DeleteAssetItem 删除素材条目并发布 deleted 通知，随后回收归零的 Blob；回收失败时会返回错误，但条目本身已删除
func (api libraryAPI) DeleteAssetItem(ctx context.Context, id string) error {
	return api.service.DeleteAssetItem(ctx, id)
}

// CreateFolder 在同一写作用域内校验范围与父文件夹后创建文件夹
func (api libraryAPI) CreateFolder(ctx context.Context, input library.CreateFolderInput) (library.Folder, error) {
	return api.service.CreateFolder(ctx, input)
}

// RenameFolder 去除首尾空白并校验非空后更新文件夹名称
func (api libraryAPI) RenameFolder(ctx context.Context, id, name string) (library.Folder, error) {
	return api.service.RenameFolder(ctx, id, name)
}

// MoveFolder 移动到指定父文件夹或根层级（parentID 为空），非空时校验同范围同项目并拒绝自移与祖先环
func (api libraryAPI) MoveFolder(ctx context.Context, id, parentID string) (library.Folder, error) {
	return api.service.MoveFolder(ctx, id, parentID)
}

// DeleteFolder 子文件夹、素材条目或已保存提示词任一存在时拒绝删除
func (api libraryAPI) DeleteFolder(ctx context.Context, id string) error {
	return api.service.DeleteFolder(ctx, id)
}

// SavePromptFromAsset 强制校验来源节点当前内容与素材 metadata，在单一事务内保存提示词及选中图片附件
func (api libraryAPI) SavePromptFromAsset(ctx context.Context, input library.SavePromptFromAssetInput) (library.SavedPrompt, error) {
	return api.service.SavePromptFromAsset(ctx, input)
}

// GetSavedPrompt 读取提示词及其水合后的参考附件
func (api libraryAPI) GetSavedPrompt(ctx context.Context, id string) (library.SavedPrompt, error) {
	return api.service.GetSavedPrompt(ctx, id)
}

// RenameSavedPrompt 去除首尾空白并校验非空后更新提示词名称
func (api libraryAPI) RenameSavedPrompt(ctx context.Context, id, name string) (library.SavedPrompt, error) {
	return api.service.RenameSavedPrompt(ctx, id, name)
}

// MoveSavedPrompt 移动到指定文件夹或根层级（folderID 为空），非空时校验目标文件夹与提示词同范围同项目
func (api libraryAPI) MoveSavedPrompt(ctx context.Context, id, folderID string) (library.SavedPrompt, error) {
	return api.service.MoveSavedPrompt(ctx, id, folderID)
}

// DeleteSavedPrompt 删除提示词及级联附件并发布 deleted 通知，随后回收归零的 Blob；回收失败时会返回错误，但提示词本身已删除
func (api libraryAPI) DeleteSavedPrompt(ctx context.Context, id string) error {
	return api.service.DeleteSavedPrompt(ctx, id)
}
