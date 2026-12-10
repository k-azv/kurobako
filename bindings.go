package main

import (
	"context"
	"errors"

	"github.com/egoist/mygo"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/undo"
)

func bindServices(nodes *node.Service, catalog *generation.Service, assets *asset.Service, files *desktopFiles, projects *project.Service, libraries *library.Service, undoService *undo.Service) {
	mygo.BindAs("Nodes", nodesAPI{service: nodes, undo: undoService})
	mygo.BindAs("Generation", generationAPI{service: catalog})
	mygo.BindAs("Assets", assetsAPI{service: assets})
	mygo.BindAs("MediaFiles", files)
	mygo.BindAs("Projects", projectsAPI{service: projects, undo: undoService})
	mygo.BindAs("Library", libraryAPI{service: libraries})
	mygo.BindAs("Undo", undoAPI{service: undoService})
}

// ============================================================================
// Projects
// ============================================================================

type projectsAPI struct {
	service *project.Service
	undo    *undo.Service
}

// 项目管理与视口

func (api projectsAPI) CurrentRevision() uint64 {
	return api.undo.CurrentRevision()
}

func (api projectsAPI) CreateProject(ctx context.Context, name string) (project.Project, error) {
	return api.service.CreateProject(ctx, name)
}

func (api projectsAPI) RenameProject(ctx context.Context, id, name string) (project.Project, error) {
	return api.service.RenameProject(ctx, id, name)
}

func (api projectsAPI) ListProjects(ctx context.Context) ([]project.Project, error) {
	return api.service.ListProjects(ctx)
}

func (api projectsAPI) GetProject(ctx context.Context, id string) (project.Project, error) {
	return api.service.GetProject(ctx, id)
}

func (api projectsAPI) UpdateViewport(ctx context.Context, id string, viewport project.Viewport) (project.Project, error) {
	return api.service.UpdateViewport(ctx, id, viewport)
}

func (api projectsAPI) DeleteProject(ctx context.Context, id string) error {
	err := api.service.DeleteProject(ctx, id)
	if (err == nil || errors.Is(err, project.ErrProjectReclaimFailed)) && api.undo != nil {
		_ = api.undo.ClearProject(ctx, id)
	}
	return err
}

// 画布查询与定位

func (api projectsAPI) GetCanvas(ctx context.Context, id string) (project.Canvas, error) {
	return api.service.GetCanvas(ctx, id)
}

func (api projectsAPI) GetCanvasPositions(ctx context.Context, projectID string, nodeIDs []string) ([]project.Position, error) {
	return api.service.GetCanvasPositions(ctx, projectID, nodeIDs)
}

func (api projectsAPI) UpdateNodePositions(ctx context.Context, projectID string, positions []project.Position) error {
	if api.undo != nil {
		return api.undo.UpdateNodePositions(ctx, projectID, positions)
	}
	return api.service.UpdateNodePositions(ctx, projectID, positions)
}

// 画布节点创建

func (api projectsAPI) CreateCanvasNode(ctx context.Context, projectID, kind string, positionX, positionY float64) (project.CanvasNode, error) {
	if api.undo != nil {
		return api.undo.CreateCanvasNode(ctx, projectID, kind, positionX, positionY)
	}
	return api.service.CreateCanvasNode(ctx, projectID, kind, positionX, positionY)
}

func (api projectsAPI) CreateCanvasNodeFromAsset(ctx context.Context, projectID, assetID string, positionX, positionY float64) (project.CanvasNode, error) {
	if api.undo != nil {
		return api.undo.CreateCanvasNodeFromAsset(ctx, projectID, assetID, positionX, positionY)
	}
	return api.service.CreateCanvasNodeFromAsset(ctx, projectID, assetID, positionX, positionY)
}

func (api projectsAPI) CreateCanvasNodeFromLibraryItem(ctx context.Context, projectID, itemID string, positionX, positionY float64) (project.CanvasNode, error) {
	if api.undo != nil {
		return api.undo.CreateCanvasNodeFromLibraryItem(ctx, projectID, itemID, positionX, positionY)
	}
	return api.service.CreateCanvasNodeFromLibraryItem(ctx, projectID, itemID, positionX, positionY)
}

func (api projectsAPI) CreateCanvasNodeFromLibraryTextItem(ctx context.Context, projectID, itemID string, positionX, positionY float64) (project.CanvasNode, error) {
	if api.undo != nil {
		return api.undo.CreateCanvasNodeFromLibraryTextItem(ctx, projectID, itemID, positionX, positionY)
	}
	return api.service.CreateCanvasNodeFromLibraryTextItem(ctx, projectID, itemID, positionX, positionY)
}

func (api projectsAPI) CreateCanvasNodeFromMediaFile(ctx context.Context, projectID, sourcePath string, positionX, positionY float64) (project.CanvasNode, error) {
	if api.undo != nil {
		return api.undo.CreateCanvasNodeFromMediaFile(ctx, projectID, sourcePath, positionX, positionY)
	}
	return api.service.CreateCanvasNodeFromMediaFile(ctx, projectID, sourcePath, positionX, positionY)
}

func (api projectsAPI) CreateCanvasNodeFromSavedPrompt(ctx context.Context, projectID, savedPromptID string, positionX, positionY float64) (project.CanvasNode, error) {
	if api.undo != nil {
		return api.undo.CreateCanvasNodeFromSavedPrompt(ctx, projectID, savedPromptID, positionX, positionY)
	}
	return api.service.CreateCanvasNodeFromSavedPrompt(ctx, projectID, savedPromptID, positionX, positionY)
}

func (api projectsAPI) CreateCanvasNodeWithText(ctx context.Context, projectID, textBody string, positionX, positionY float64) (project.CanvasNode, error) {
	if api.undo != nil {
		return api.undo.CreateCanvasNodeWithText(ctx, projectID, textBody, positionX, positionY)
	}
	return api.service.CreateCanvasNodeWithText(ctx, projectID, textBody, positionX, positionY)
}

// 画布选区删除与恢复

func (api projectsAPI) DeleteCanvasNodes(ctx context.Context, projectID string, ids []string) error {
	if api.undo != nil {
		return api.undo.DeleteCanvasNodes(ctx, projectID, ids)
	}
	return api.service.DeleteCanvasNodes(ctx, projectID, ids)
}

func (api projectsAPI) DeleteCanvasSelection(ctx context.Context, projectID string, ids []string, edges []node.DeletedReferenceSnapshot) (project.RestoreCanvasSnapshot, error) {
	if api.undo != nil {
		return api.undo.DeleteCanvasSelection(ctx, projectID, ids, edges)
	}
	return api.service.DeleteCanvasSelection(ctx, projectID, ids, edges)
}

func (api projectsAPI) RestoreCanvasNodes(ctx context.Context, projectID string, snapshot project.RestoreCanvasSnapshot) (node.RestoreNodesResult, error) {
	return api.service.RestoreCanvasNodes(ctx, projectID, snapshot)
}

// ============================================================================
// Nodes
// ============================================================================

type nodesAPI struct {
	service *node.Service
	undo    *undo.Service
}

// 节点生命周期与查询

func (api nodesAPI) CreateNode(ctx context.Context, projectID, kind string) (node.Node, error) {
	return api.service.CreateNode(ctx, projectID, kind)
}

func (api nodesAPI) GetNode(ctx context.Context, id string) (node.Node, error) {
	return api.service.GetNode(ctx, id)
}

func (api nodesAPI) ListProjectNodeSummaries(ctx context.Context, projectID string) ([]node.Node, error) {
	return api.service.ListProjectNodeSummaries(ctx, projectID)
}

func (api nodesAPI) ProjectSummary(ctx context.Context, projectID string) (node.ProjectSummary, error) {
	return api.service.ProjectSummary(ctx, projectID)
}

func (api nodesAPI) ProjectSummaries(ctx context.Context, projectIDs []string) (map[string]node.ProjectSummary, error) {
	return api.service.ProjectSummaries(ctx, projectIDs)
}

func (api nodesAPI) ProjectSummariesWithNodeOrder(ctx context.Context, projectIDs []string, nodeOrder map[string][]string) (map[string]node.ProjectSummary, error) {
	return api.service.ProjectSummariesWithNodeOrder(ctx, projectIDs, nodeOrder)
}

func (api nodesAPI) RenameNode(ctx context.Context, nodeID, name string) (node.Node, error) {
	if api.undo != nil {
		return api.undo.RenameNode(ctx, nodeID, name)
	}
	return api.service.RenameNode(ctx, nodeID, name)
}

func (api nodesAPI) ChangeNodeType(ctx context.Context, id, kind string) (node.Node, error) {
	if api.undo != nil {
		return api.undo.ChangeNodeType(ctx, id, kind)
	}
	return api.service.ChangeNodeType(ctx, id, kind)
}

func (api nodesAPI) DeleteNode(ctx context.Context, id string) error {
	return api.service.DeleteNode(ctx, id)
}

func (api nodesAPI) RestoreNode(ctx context.Context, nodeRecord node.Node) error {
	return api.service.RestoreNode(ctx, nodeRecord)
}

// 节点内容与媒体填充

func (api nodesAPI) SetNodeContent(ctx context.Context, id, assetID string) (node.Node, error) {
	if api.undo != nil {
		return api.undo.SetNodeContent(ctx, id, assetID)
	}
	return api.service.SetNodeContent(ctx, id, assetID)
}

func (api nodesAPI) SetNodeMediaFromFile(ctx context.Context, nodeID, sourcePath string) (node.ImportNodeMediaResult, error) {
	if api.undo != nil {
		return api.undo.SetNodeMediaFromFile(ctx, nodeID, sourcePath)
	}
	return api.service.SetNodeMediaFromFile(ctx, nodeID, sourcePath)
}

func (api nodesAPI) UpdateTextNodeBody(ctx context.Context, id, body string) (node.Node, error) {
	if api.undo != nil {
		return api.undo.UpdateTextNodeBody(ctx, id, body)
	}
	return api.service.UpdateTextNodeBody(ctx, id, body)
}

func (api nodesAPI) FillEmptyNodeFromAsset(ctx context.Context, nodeID, assetID string) (node.Node, error) {
	return api.service.FillEmptyNodeFromAsset(ctx, nodeID, assetID)
}

func (api nodesAPI) FillEmptyNodeFromLibraryItem(ctx context.Context, nodeID, itemID string) (node.Node, error) {
	return api.service.FillEmptyNodeFromLibraryItem(ctx, nodeID, itemID)
}

func (api nodesAPI) FillEmptyNodeFromMediaFile(ctx context.Context, nodeID, sourcePath string) (node.Node, error) {
	return api.service.FillEmptyNodeFromMediaFile(ctx, nodeID, sourcePath)
}

func (api nodesAPI) FillEmptyTextNode(ctx context.Context, nodeID, body string) (node.Node, error) {
	if api.undo != nil {
		return api.undo.FillEmptyTextNode(ctx, nodeID, body)
	}
	return api.service.FillEmptyTextNode(ctx, nodeID, body)
}

func (api nodesAPI) FillEmptyTextNodeFromLibraryItem(ctx context.Context, nodeID, itemID string) (node.Node, error) {
	if api.undo != nil {
		return api.undo.FillEmptyTextNodeFromLibraryItem(ctx, nodeID, itemID)
	}
	return api.service.FillEmptyTextNodeFromLibraryItem(ctx, nodeID, itemID)
}

// 节点生成配置与未提交编辑态规划

func (api nodesAPI) GetNodeDraft(ctx context.Context, id string) (node.NodeDraft, error) {
	return api.service.GetNodeDraft(ctx, id)
}

func (api nodesAPI) SaveNodeDraft(ctx context.Context, id string, draft node.NodeDraft) (node.NodeDraft, error) {
	if api.undo != nil {
		return api.undo.SaveNodeDraft(ctx, id, draft)
	}
	return api.service.SaveNodeDraft(ctx, id, draft)
}

func (api nodesAPI) UpdateNodeConfig(ctx context.Context, nodeID string, patch node.NodeConfigPatch) (node.NodeDraft, error) {
	if api.undo != nil {
		return api.undo.UpdateNodeConfig(ctx, nodeID, patch)
	}
	return api.service.UpdateNodeConfig(ctx, nodeID, patch)
}

func (api nodesAPI) ValidateNodeConfig(ctx context.Context, nodeID string, patch node.NodeConfigPatch) (generation.ValidationResult, error) {
	return api.service.ValidateNodeConfig(ctx, nodeID, patch)
}

func (api nodesAPI) ValidateNodeDraft(ctx context.Context, nodeID string, req node.ValidateNodeDraftRequest) (generation.ValidationResult, error) {
	return api.service.ValidateNodeDraft(ctx, nodeID, req)
}

func (api nodesAPI) PlanNodeDraftEdit(ctx context.Context, nodeID string, req node.PlanNodeDraftEditRequest) (node.NodeDraft, error) {
	return api.service.PlanNodeDraftEdit(ctx, nodeID, req)
}

func (api nodesAPI) AssessDraftReferenceAdmission(ctx context.Context, nodeID string, req node.AssessDraftReferenceAdmissionRequest) (node.DraftReferenceAdmissionResult, error) {
	return api.service.AssessDraftReferenceAdmission(ctx, nodeID, req)
}

func (api nodesAPI) SetDraftAsset(ctx context.Context, id, slot, assetID string) error {
	if api.undo != nil {
		return api.undo.SetDraftAsset(ctx, id, slot, assetID)
	}
	return api.service.SetDraftAsset(ctx, id, slot, assetID)
}

func (api nodesAPI) AddDraftLibraryReference(ctx context.Context, nodeID string, expectedRevision int, itemID, role string) (node.NodeDraft, error) {
	if api.undo != nil {
		return api.undo.AddDraftLibraryReference(ctx, nodeID, expectedRevision, itemID, role)
	}
	return api.service.AddDraftLibraryReference(ctx, nodeID, expectedRevision, itemID, role)
}

func (api nodesAPI) ApplySavedPrompt(ctx context.Context, nodeID string, expectedRevision int, savedPromptID string) (node.NodeDraft, error) {
	if api.undo != nil {
		return api.undo.ApplySavedPrompt(ctx, nodeID, expectedRevision, savedPromptID)
	}
	return api.service.ApplySavedPrompt(ctx, nodeID, expectedRevision, savedPromptID)
}

func (api nodesAPI) ApplyVersionConfigToDraft(ctx context.Context, nodeID, versionID string, expectedRevision int, expectedSelectedVersionID string) (node.ApplyVersionConfigResult, error) {
	if api.undo != nil {
		return api.undo.ApplyVersionConfigToDraft(ctx, nodeID, versionID, expectedRevision, expectedSelectedVersionID)
	}
	return api.service.ApplyVersionConfigToDraft(ctx, nodeID, versionID, expectedRevision, expectedSelectedVersionID)
}

// 节点引用连线

func (api nodesAPI) AddNodeReference(ctx context.Context, sourceID, targetID string) error {
	if api.undo != nil {
		return api.undo.AddNodeReference(ctx, sourceID, targetID)
	}
	return api.service.AddNodeReference(ctx, sourceID, targetID)
}

func (api nodesAPI) AddPickerNodeReference(ctx context.Context, sourceID, targetID string) error {
	if api.undo != nil {
		return api.undo.AddPickerNodeReference(ctx, sourceID, targetID)
	}
	return api.service.AddPickerNodeReference(ctx, sourceID, targetID)
}

func (api nodesAPI) AddNodeReferences(ctx context.Context, sourceIDs []string, targetID string) error {
	if api.undo != nil {
		return api.undo.AddNodeReferences(ctx, sourceIDs, targetID)
	}
	return api.service.AddNodeReferences(ctx, sourceIDs, targetID)
}

func (api nodesAPI) RemoveNodeReference(ctx context.Context, sourceID, targetID string) error {
	if api.undo != nil {
		return api.undo.RemoveNodeReference(ctx, sourceID, targetID)
	}
	return api.service.RemoveNodeReference(ctx, sourceID, targetID)
}

// 生成版本与任务提交

func (api nodesAPI) ListNodeVersions(ctx context.Context, nodeID string) ([]node.NodeVersion, error) {
	return api.service.ListNodeVersions(ctx, nodeID)
}

func (api nodesAPI) SelectNodeVersion(ctx context.Context, nodeID, versionID string) (node.Node, error) {
	if api.undo != nil {
		return api.undo.SelectNodeVersion(ctx, nodeID, versionID)
	}
	return api.service.SelectNodeVersion(ctx, nodeID, versionID)
}

func (api nodesAPI) SelectNodeVersionWithConfig(ctx context.Context, nodeID, versionID string, applyConfig bool, expectedDraftRevision int, expectedWireSignature string) (node.SelectVersionResult, error) {
	if api.undo != nil {
		return api.undo.SelectNodeVersionWithConfig(ctx, nodeID, versionID, applyConfig, expectedDraftRevision, expectedWireSignature)
	}
	return api.service.SelectNodeVersionWithConfig(ctx, nodeID, versionID, applyConfig, expectedDraftRevision, expectedWireSignature)
}

func (api nodesAPI) DeleteGenerationVersion(ctx context.Context, nodeID, versionID string) ([]node.NodeVersion, error) {
	return api.service.DeleteGenerationVersion(ctx, nodeID, versionID)
}

func (api nodesAPI) SubmitNodeTask(ctx context.Context, id string) (generation.TaskSummary, error) {
	return api.service.SubmitNodeTask(ctx, id)
}

// ============================================================================
// Generation
// ============================================================================

type generationAPI struct {
	service *generation.Service
}

// 服务商管理与连通性探测

func (api generationAPI) CreateProvider(ctx context.Context, input generation.CreateProviderInput) (generation.ProviderSummary, error) {
	return api.service.CreateProvider(ctx, input)
}

func (api generationAPI) UpdateProvider(ctx context.Context, input generation.UpdateProviderInput) (generation.ProviderSummary, error) {
	return api.service.UpdateProvider(ctx, input)
}

func (api generationAPI) DeleteProvider(ctx context.Context, id string) error {
	return api.service.DeleteProvider(ctx, id)
}

func (api generationAPI) ListProviders(ctx context.Context) ([]generation.ProviderSummary, error) {
	return api.service.ListProviders(ctx)
}

func (api generationAPI) GetProviderSummary(ctx context.Context, id string) (generation.ProviderSummary, error) {
	return api.service.GetProviderSummary(ctx, id)
}

func (api generationAPI) HasProvider(ctx context.Context, id string) bool {
	return api.service.HasProvider(ctx, id)
}

func (api generationAPI) HasNonTerminalProviderTasks(ctx context.Context, providerID string) (bool, error) {
	return api.service.HasNonTerminalProviderTasks(ctx, providerID)
}

func (api generationAPI) PingProvider(ctx context.Context, id string) (generation.PingResult, error) {
	return api.service.PingProvider(ctx, id)
}

func (api generationAPI) PingProviderInput(ctx context.Context, input generation.PingProviderInput) (generation.PingResult, error) {
	return api.service.PingProviderInput(ctx, input)
}

func (api generationAPI) DiscoverProviderModels(ctx context.Context, id string) (generation.DiscoverModelsResult, error) {
	return api.service.DiscoverProviderModels(ctx, id)
}

// 模型目录与动态选项

func (api generationAPI) ListModels(ctx context.Context, nodeKind string) ([]generation.ModelCapabilities, error) {
	return api.service.ListModels(ctx, nodeKind)
}

func (api generationAPI) ResolveProviderModel(ctx context.Context, providerID, modelID, nodeKind string) (generation.ModelCapabilities, error) {
	return api.service.ResolveProviderModel(ctx, providerID, modelID, nodeKind)
}

func (api generationAPI) ListOptions(ctx context.Context, providerID, paramKey string, refresh bool) (generation.DynamicOptionsResult, error) {
	return api.service.ListOptions(ctx, providerID, paramKey, refresh)
}

// 任务查询与控制

func (api generationAPI) GetTask(ctx context.Context, taskID string) (generation.TaskSummary, error) {
	return api.service.GetTask(ctx, taskID)
}

func (api generationAPI) ListProjectTasks(ctx context.Context, projectID string) ([]generation.TaskSummary, error) {
	return api.service.ListProjectTasks(ctx, projectID)
}

func (api generationAPI) WithdrawTask(ctx context.Context, taskID string) (generation.TaskSummary, error) {
	return api.service.WithdrawTask(ctx, taskID)
}

func (api generationAPI) CancelTask(ctx context.Context, taskID string) (generation.TaskSummary, error) {
	return api.service.CancelTask(ctx, taskID)
}

func (api generationAPI) RefreshTask(ctx context.Context, taskID string) (generation.TaskSummary, error) {
	return api.service.RefreshTask(ctx, taskID)
}

func (api generationAPI) AbandonTask(ctx context.Context, taskID string) (generation.TaskSummary, error) {
	return api.service.AbandonTask(ctx, taskID)
}

// ============================================================================
// Assets
// ============================================================================

type assetsAPI struct {
	service *asset.Service
}

// 素材查询与媒体预览

func (api assetsAPI) GetAsset(ctx context.Context, id string) (asset.Asset, error) {
	return api.service.GetAsset(ctx, id)
}

func (api assetsAPI) ListProjectAssets(ctx context.Context, projectID string) ([]asset.Asset, error) {
	return api.service.ListProjectAssets(ctx, projectID)
}

func (api assetsAPI) GetMediaPreviews(ctx context.Context, assetIDs []string) (map[string]asset.MediaPreview, error) {
	return api.service.GetMediaPreviews(ctx, assetIDs)
}

func (api assetsAPI) AssetUsages(ctx context.Context, id string) ([]asset.AssetUsage, error) {
	return api.service.AssetUsages(ctx, id)
}

// 媒体导入与上传生命周期

func (api assetsAPI) RegisterMediaOrigin(origin string) error {
	return api.service.RegisterMediaOrigin(origin)
}

func (api assetsAPI) ImageUploadURL(origin string) string {
	return api.service.ImageUploadURL(origin)
}

func (api assetsAPI) ImportImageFile(ctx context.Context, projectID, sourcePath string) (asset.Asset, error) {
	return api.service.ImportImageFile(ctx, projectID, sourcePath)
}

func (api assetsAPI) ImportMediaFile(ctx context.Context, projectID, sourcePath string) (asset.Asset, error) {
	return api.service.ImportMediaFile(ctx, projectID, sourcePath)
}

func (api assetsAPI) BeginPendingUpload(ctx context.Context, projectID, kind, name string) (asset.Asset, error) {
	return api.service.BeginPendingUpload(ctx, projectID, kind, name)
}

func (api assetsAPI) FailPendingUpload(ctx context.Context, assetID string) (asset.Asset, error) {
	return api.service.FailPendingUpload(ctx, assetID)
}

func (api assetsAPI) CleanupFailedUpload(ctx context.Context, assetID string) error {
	return api.service.CleanupFailedUpload(ctx, assetID)
}

// 删除、导出与元数据

func (api assetsAPI) DeleteAsset(ctx context.Context, id string) error {
	return api.service.DeleteAsset(ctx, id)
}

func (api assetsAPI) DeleteProjectAsset(ctx context.Context, id string, expectedAffectedOutputIDs []string, confirmDetach bool) (asset.DeleteAssetResult, error) {
	return api.service.DeleteProjectAsset(ctx, id, expectedAffectedOutputIDs, confirmDetach)
}

func (api assetsAPI) ExportAssetToFile(ctx context.Context, assetID, targetPath string) error {
	return api.service.ExportAssetToFile(ctx, assetID, targetPath)
}

func (api assetsAPI) ExportBlobToFile(ctx context.Context, blobID, targetPath string) error {
	return api.service.ExportBlobToFile(ctx, blobID, targetPath)
}

func (api assetsAPI) GetAssetMetadata(ctx context.Context, assetID string) (*asset.AssetMetadata, error) {
	return api.service.GetAssetMetadata(ctx, assetID)
}

func (api assetsAPI) RecordAssetMetadata(ctx context.Context, metadata asset.AssetMetadata) error {
	return api.service.RecordAssetMetadata(ctx, metadata)
}

// ============================================================================
// Library
// ============================================================================

type libraryAPI struct {
	service *library.Service
}

// 查询

func (api libraryAPI) ListLibrary(ctx context.Context, scope, projectID string) (library.LibrarySnapshot, error) {
	return api.service.ListLibrary(ctx, scope, projectID)
}

func (api libraryAPI) ListMediaItems(ctx context.Context, projectID string) ([]library.AssetItem, error) {
	return api.service.ListMediaItems(ctx, projectID)
}

// 资源项管理

func (api libraryAPI) SaveProjectAssetToLibrary(ctx context.Context, input library.SaveAssetToLibraryInput) (library.AssetItem, error) {
	return api.service.SaveProjectAssetToLibrary(ctx, input)
}

func (api libraryAPI) SaveTextToLibrary(ctx context.Context, input library.SaveTextToLibraryInput) (library.AssetItem, error) {
	return api.service.SaveTextToLibrary(ctx, input)
}

func (api libraryAPI) ImportMediaFile(ctx context.Context, input library.ImportLibraryMediaInput) (library.AssetItem, error) {
	return api.service.ImportMediaFile(ctx, input)
}

func (api libraryAPI) RenameAssetItem(ctx context.Context, id, name string) (library.AssetItem, error) {
	return api.service.RenameAssetItem(ctx, id, name)
}

func (api libraryAPI) MoveAssetItem(ctx context.Context, id, folderID string) (library.AssetItem, error) {
	return api.service.MoveAssetItem(ctx, id, folderID)
}

func (api libraryAPI) DeleteAssetItem(ctx context.Context, id string) error {
	return api.service.DeleteAssetItem(ctx, id)
}

// 文件夹管理

func (api libraryAPI) CreateFolder(ctx context.Context, input library.CreateFolderInput) (library.Folder, error) {
	return api.service.CreateFolder(ctx, input)
}

func (api libraryAPI) RenameFolder(ctx context.Context, id, name string) (library.Folder, error) {
	return api.service.RenameFolder(ctx, id, name)
}

func (api libraryAPI) MoveFolder(ctx context.Context, id, parentID string) (library.Folder, error) {
	return api.service.MoveFolder(ctx, id, parentID)
}

func (api libraryAPI) DeleteFolder(ctx context.Context, id string) error {
	return api.service.DeleteFolder(ctx, id)
}

// 已保存提示词管理

func (api libraryAPI) SavePromptFromAsset(ctx context.Context, input library.SavePromptFromAssetInput) (library.SavedPrompt, error) {
	return api.service.SavePromptFromAsset(ctx, input)
}

func (api libraryAPI) GetSavedPrompt(ctx context.Context, id string) (library.SavedPrompt, error) {
	return api.service.GetSavedPrompt(ctx, id)
}

func (api libraryAPI) RenameSavedPrompt(ctx context.Context, id, name string) (library.SavedPrompt, error) {
	return api.service.RenameSavedPrompt(ctx, id, name)
}

func (api libraryAPI) MoveSavedPrompt(ctx context.Context, id, folderID string) (library.SavedPrompt, error) {
	return api.service.MoveSavedPrompt(ctx, id, folderID)
}

func (api libraryAPI) DeleteSavedPrompt(ctx context.Context, id string) error {
	return api.service.DeleteSavedPrompt(ctx, id)
}

// ============================================================================
// Undo
// ============================================================================

type undoAPI struct {
	service *undo.Service
}

func (api undoAPI) Undo(ctx context.Context, projectID string) (undo.UndoResult, error) {
	return api.service.Undo(ctx, projectID)
}

func (api undoAPI) UndoNodeConfig(ctx context.Context, projectID, nodeID string) (undo.UndoResult, error) {
	return api.service.UndoNodeConfig(ctx, projectID, nodeID)
}

func (api undoAPI) UndoCommand(ctx context.Context, projectID, scope, nodeID, commandID string) (undo.UndoResult, error) {
	return api.service.UndoCommand(ctx, projectID, scope, nodeID, commandID)
}

func (api undoAPI) State(ctx context.Context, projectID string) (undo.StackState, error) {
	return api.service.State(ctx, projectID)
}

func (api undoAPI) ClearProject(ctx context.Context, projectID string) error {
	return api.service.ClearProject(ctx, projectID)
}
