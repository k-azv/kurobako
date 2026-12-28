package main

import (
	"context"
	"errors"

	"github.com/egoist/mygo"
	"github.com/k-azv/kurobako/internal/app"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/mediajob"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/undo"
)

func wireValue[T any](value T, err error) (T, error) {
	return value, platform.WireError(err)
}

func wireError(err error) error {
	return platform.WireError(err)
}

// BatchExportProgress 是独立于 resourceChanged 的批量导出进度频道，不参与全局 revision
var BatchExportProgress = mygo.NewEvent[project.BatchExportProgress]("batchExportProgress")

var TaskProgress = mygo.NewEvent[generation.TaskProgressEvent]("taskProgress")

func bindServices(nodes *node.Service, catalog *generation.Service, assets *asset.Service, files *desktopFiles, projects *project.Service, libraries *library.Service, undoService *undo.Service, services *app.Services, openConfigPath func(string) error) {
	mygo.BindAs("App", newAppAPI(mygoLocaleBackend{}))
	mygo.BindAs("Nodes", nodesAPI{service: nodes, undo: undoService, services: services})
	mygo.BindAs("Generation", generationAPI{service: catalog, openConfigPath: openConfigPath})
	mygo.BindAs("Assets", assetsAPI{service: assets})
	mygo.BindAs("MediaFiles", files)
	mygo.BindAs("Tasks", tasksAPI{services: services})
	mygo.BindAs("Projects", projectsAPI{service: projects, undo: undoService, files: files})
	mygo.BindAs("Library", libraryAPI{service: libraries})
	mygo.BindAs("Undo", undoAPI{service: undoService})
}

// ============================================================================
// Projects
// ============================================================================

type projectsAPI struct {
	service *project.Service
	undo    *undo.Service
	files   *desktopFiles
}

// 项目管理与视口

func (api projectsAPI) CurrentRevision() uint64 {
	return api.undo.CurrentRevision()
}

func (api projectsAPI) CreateProject(ctx context.Context, name string) (project.Project, error) {
	return wireValue(api.service.CreateProject(ctx, name))
}

func (api projectsAPI) RenameProject(ctx context.Context, id, name string) (project.Project, error) {
	return wireValue(api.service.RenameProject(ctx, id, name))
}

func (api projectsAPI) DuplicateProject(ctx context.Context, id string) (project.Project, error) {
	// mygo.App.Locale 在主循环未运行时经主线程屏障挂起；appMessages 经 i18n.Locale 读取同一当前界面语言
	suffix := appMessages().ProjectsDuplicateSuffix()
	return wireValue(api.service.DuplicateProject(ctx, id, suffix))
}

func (api projectsAPI) SetProjectPinned(ctx context.Context, id string, pinned bool) (project.Project, error) {
	return wireValue(api.service.SetProjectPinned(ctx, id, pinned))
}

func (api projectsAPI) ListProjects(ctx context.Context) ([]project.Project, error) {
	return wireValue(api.service.ListProjects(ctx))
}

func (api projectsAPI) GetProject(ctx context.Context, id string) (project.Project, error) {
	return wireValue(api.service.GetProject(ctx, id))
}

func (api projectsAPI) UpdateViewport(ctx context.Context, id string, viewport project.Viewport) (project.Project, error) {
	return wireValue(api.service.UpdateViewport(ctx, id, viewport))
}

func (api projectsAPI) DeleteProject(ctx context.Context, id string) error {
	err := api.service.DeleteProject(ctx, id)
	if (err == nil || errors.Is(err, project.ErrProjectReclaimFailed)) && api.undo != nil {
		_ = api.undo.ClearProject(ctx, id)
	}
	return wireError(err)
}

// 画布查询与定位

func (api projectsAPI) GetCanvas(ctx context.Context, id string) (project.Canvas, error) {
	return wireValue(api.service.GetCanvas(ctx, id))
}

func (api projectsAPI) GetCanvasPositions(ctx context.Context, projectID string, nodeIDs []string) ([]project.Position, error) {
	return wireValue(api.service.GetCanvasPositions(ctx, projectID, nodeIDs))
}

func (api projectsAPI) GetCanvasLayouts(ctx context.Context, projectID string, nodeIDs []string) ([]project.NodeLayout, error) {
	return wireValue(api.service.GetCanvasLayouts(ctx, projectID, nodeIDs))
}

func (api projectsAPI) UpdateNodePositions(ctx context.Context, projectID string, positions []project.Position) error {
	if api.undo != nil {
		return wireError(api.undo.UpdateNodePositions(ctx, projectID, positions))
	}
	return wireError(api.service.UpdateNodePositions(ctx, projectID, positions))
}

func (api projectsAPI) UpdateNodeLayout(ctx context.Context, projectID string, layout project.NodeLayoutUpdate) error {
	if api.undo != nil {
		return wireError(api.undo.UpdateNodeLayout(ctx, projectID, layout))
	}
	return wireError(api.service.UpdateNodeLayout(ctx, projectID, layout))
}

// 画布编组

func (api projectsAPI) CreateCanvasGroup(ctx context.Context, projectID string, nodeIDs []string) (project.CreateCanvasGroupResult, error) {
	prefix := appMessages().CanvasGroupDefaultNamePrefix()
	if api.undo != nil {
		return wireValue(api.undo.CreateCanvasGroup(ctx, projectID, nodeIDs, prefix))
	}
	return wireValue(api.service.CreateCanvasGroup(ctx, projectID, nodeIDs, prefix))
}

func (api projectsAPI) UngroupCanvasGroup(ctx context.Context, projectID, groupID string) (project.UngroupCanvasGroupResult, error) {
	if api.undo != nil {
		return wireValue(api.undo.UngroupCanvasGroup(ctx, projectID, groupID))
	}
	return wireValue(api.service.UngroupCanvasGroup(ctx, projectID, groupID))
}

func (api projectsAPI) RenameCanvasGroup(ctx context.Context, projectID, groupID, name string) (project.CanvasGroup, error) {
	prefix := appMessages().CanvasGroupDefaultNamePrefix()
	if api.undo != nil {
		return wireValue(api.undo.RenameCanvasGroup(ctx, projectID, groupID, name, prefix))
	}
	return wireValue(api.service.RenameCanvasGroup(ctx, projectID, groupID, name, prefix))
}

func (api projectsAPI) UpdateCanvasGroupColor(ctx context.Context, projectID, groupID, color string) (project.CanvasGroup, error) {
	if api.undo != nil {
		return wireValue(api.undo.UpdateCanvasGroupColor(ctx, projectID, groupID, color))
	}
	return wireValue(api.service.UpdateCanvasGroupColor(ctx, projectID, groupID, color))
}

func (api projectsAPI) MoveCanvasGroup(ctx context.Context, projectID, groupID string, groupZIndex int, positions []project.Position) error {
	if api.undo != nil {
		return wireError(api.undo.MoveCanvasGroup(ctx, projectID, groupID, groupZIndex, positions))
	}
	return wireError(api.service.MoveCanvasGroup(ctx, projectID, groupID, groupZIndex, positions))
}

func (api projectsAPI) AddNodesToGroup(ctx context.Context, projectID, groupID string, positions []project.Position) (project.ApplyCanvasGroupMembershipResult, error) {
	if api.undo != nil {
		return wireValue(api.undo.AddNodesToGroup(ctx, projectID, groupID, positions))
	}
	return wireValue(api.service.AddNodesToGroup(ctx, projectID, groupID, positions))
}

func (api projectsAPI) RemoveNodesFromGroup(ctx context.Context, projectID string, nodeIDs []string) (project.ApplyCanvasGroupMembershipResult, error) {
	if api.undo != nil {
		return wireValue(api.undo.RemoveNodesFromGroup(ctx, projectID, nodeIDs))
	}
	return wireValue(api.service.RemoveNodesFromGroup(ctx, projectID, nodeIDs))
}

// 画布节点创建

func (api projectsAPI) CreateCanvasNode(ctx context.Context, projectID, kind string, positionX, positionY float64) (project.CanvasNode, error) {
	if api.undo != nil {
		return wireValue(api.undo.CreateCanvasNode(ctx, projectID, kind, positionX, positionY))
	}
	return wireValue(api.service.CreateCanvasNode(ctx, projectID, kind, positionX, positionY))
}

func (api projectsAPI) CreateCanvasNodeFromAsset(ctx context.Context, projectID, assetID string, positionX, positionY float64) (project.CanvasNode, error) {
	if api.undo != nil {
		return wireValue(api.undo.CreateCanvasNodeFromAsset(ctx, projectID, assetID, positionX, positionY))
	}
	return wireValue(api.service.CreateCanvasNodeFromAsset(ctx, projectID, assetID, positionX, positionY))
}

func (api projectsAPI) CreateCanvasNodeFromLibraryItem(ctx context.Context, projectID, itemID string, positionX, positionY float64) (project.CanvasNode, error) {
	if api.undo != nil {
		return wireValue(api.undo.CreateCanvasNodeFromLibraryItem(ctx, projectID, itemID, positionX, positionY))
	}
	return wireValue(api.service.CreateCanvasNodeFromLibraryItem(ctx, projectID, itemID, positionX, positionY))
}

func (api projectsAPI) CreateCanvasNodeFromLibraryTextItem(ctx context.Context, projectID, itemID string, positionX, positionY float64) (project.CanvasNode, error) {
	if api.undo != nil {
		return wireValue(api.undo.CreateCanvasNodeFromLibraryTextItem(ctx, projectID, itemID, positionX, positionY))
	}
	return wireValue(api.service.CreateCanvasNodeFromLibraryTextItem(ctx, projectID, itemID, positionX, positionY))
}

func (api projectsAPI) CreateCanvasNodeFromMediaFile(ctx context.Context, projectID, sourcePath string, positionX, positionY float64) (project.CanvasNode, error) {
	if api.undo != nil {
		return wireValue(api.undo.CreateCanvasNodeFromMediaFile(ctx, projectID, sourcePath, positionX, positionY))
	}
	return wireValue(api.service.CreateCanvasNodeFromMediaFile(ctx, projectID, sourcePath, positionX, positionY))
}

func (api projectsAPI) CreateCanvasNodeFromSavedPrompt(ctx context.Context, projectID, savedPromptID string, positionX, positionY float64) (project.CanvasNode, error) {
	if api.undo != nil {
		return wireValue(api.undo.CreateCanvasNodeFromSavedPrompt(ctx, projectID, savedPromptID, positionX, positionY))
	}
	return wireValue(api.service.CreateCanvasNodeFromSavedPrompt(ctx, projectID, savedPromptID, positionX, positionY))
}

func (api projectsAPI) CreateCanvasNodeFromVersion(ctx context.Context, projectID, sourceNodeID, versionID string, positionX, positionY float64) (project.CreateCanvasNodeFromVersionResult, error) {
	if api.undo != nil {
		return wireValue(api.undo.CreateCanvasNodeFromVersion(ctx, projectID, sourceNodeID, versionID, positionX, positionY))
	}
	return wireValue(api.service.CreateCanvasNodeFromVersion(ctx, projectID, sourceNodeID, versionID, positionX, positionY))
}

func (api projectsAPI) CreateCanvasNodeWithText(ctx context.Context, projectID, textBody string, positionX, positionY float64) (project.CanvasNode, error) {
	if api.undo != nil {
		return wireValue(api.undo.CreateCanvasNodeWithText(ctx, projectID, textBody, positionX, positionY))
	}
	return wireValue(api.service.CreateCanvasNodeWithText(ctx, projectID, textBody, positionX, positionY))
}

func (api projectsAPI) CreateCanvasNodeWithReferences(ctx context.Context, projectID, kind string, positionX, positionY float64, sourceNodeIDs []string) (project.CreateCanvasNodeWithReferencesResult, error) {
	if api.undo != nil {
		return wireValue(api.undo.CreateCanvasNodeWithReferences(ctx, projectID, kind, positionX, positionY, sourceNodeIDs))
	}
	return wireValue(api.service.CreateCanvasNodeWithReferences(ctx, projectID, kind, positionX, positionY, sourceNodeIDs))
}

func (api projectsAPI) ExtractVideoFrameNode(ctx context.Context, req project.ExtractVideoFrameNodeRequest) (project.CreateDerivedImageNodeResult, error) {
	if api.undo != nil {
		return wireValue(api.undo.ExtractVideoFrameNode(ctx, req))
	}
	return wireValue(api.service.ExtractVideoFrameNode(ctx, req))
}

// 画布选区删除与恢复

func (api projectsAPI) DeleteCanvasNodes(ctx context.Context, projectID string, ids []string) error {
	if api.undo != nil {
		return wireError(api.undo.DeleteCanvasNodes(ctx, projectID, ids))
	}
	return wireError(api.service.DeleteCanvasNodes(ctx, projectID, ids))
}

func (api projectsAPI) DeleteCanvasSelection(ctx context.Context, projectID string, ids []string, edges []node.DeletedReferenceSnapshot) (project.RestoreCanvasSnapshot, error) {
	if api.undo != nil {
		return wireValue(api.undo.DeleteCanvasSelection(ctx, projectID, ids, edges))
	}
	return wireValue(api.service.DeleteCanvasSelection(ctx, projectID, ids, edges))
}

func (api projectsAPI) RestoreCanvasNodes(ctx context.Context, projectID string, snapshot project.RestoreCanvasSnapshot) (node.RestoreNodesResult, error) {
	return wireValue(api.service.RestoreCanvasNodes(ctx, projectID, snapshot))
}

// 画布剪贴板复制、粘贴与复刻

func (api projectsAPI) CopyCanvasSelection(ctx context.Context, projectID string, nodeIDs []string) (project.CopyCanvasSelectionResult, error) {
	result, err := api.service.CopyCanvasSelection(ctx, projectID, nodeIDs)
	if err != nil {
		return project.CopyCanvasSelectionResult{}, wireError(err)
	}
	if api.files != nil {
		if err := api.files.writeCanvasClipboardToken(result.Token); err != nil {
			api.service.ClearCanvasClipboard(projectID)
			return project.CopyCanvasSelectionResult{}, wireError(err)
		}
	}
	return result, nil
}

func (api projectsAPI) PasteCanvasClipboard(ctx context.Context, projectID, token string, placement project.CanvasPastePlacement) (project.PasteCanvasResult, error) {
	suffix := appMessages().CanvasNodeCopySuffix()
	if api.undo != nil {
		return wireValue(api.undo.PasteCanvasClipboard(ctx, projectID, token, suffix, placement))
	}
	return wireValue(api.service.PasteCanvasClipboard(ctx, projectID, token, suffix, placement))
}

func (api projectsAPI) DuplicateCanvasSelection(ctx context.Context, projectID string, nodeIDs []string, offsetX, offsetY float64) (project.PasteCanvasResult, error) {
	suffix := appMessages().CanvasNodeCopySuffix()
	if api.undo != nil {
		return wireValue(api.undo.DuplicateCanvasSelection(ctx, projectID, nodeIDs, suffix, offsetX, offsetY))
	}
	return wireValue(api.service.DuplicateCanvasSelection(ctx, projectID, nodeIDs, suffix, offsetX, offsetY))
}

func (api projectsAPI) ClearCanvasClipboard(ctx context.Context, projectID string) {
	api.service.ClearCanvasClipboard(projectID)
}

// 批量导出

func (api projectsAPI) GetBatchExportCandidates(ctx context.Context, projectID string) (project.BatchExportCandidates, error) {
	return wireValue(api.service.GetBatchExportCandidates(ctx, projectID))
}

func (api projectsAPI) ExportProjectBatch(ctx context.Context, req project.BatchExportRequest) (project.BatchExportResult, error) {
	result, err := api.service.ExportProjectBatch(ctx, req, func(progress project.BatchExportProgress) {
		_ = BatchExportProgress.Broadcast(progress)
	})
	if err == nil && result.ExportedCount > 0 && api.files != nil {
		api.files.registerTrustedExportDir(result.TargetDir)
	}
	return wireValue(result, err)
}

func (api projectsAPI) CancelBatchExport(ctx context.Context, jobID string) bool {
	return api.service.CancelBatchExport(ctx, jobID)
}

// ============================================================================
// Nodes
// ============================================================================

type nodesAPI struct {
	service  *node.Service
	undo     *undo.Service
	services *app.Services
}

// 节点生命周期与查询

func (api nodesAPI) CreateNode(ctx context.Context, projectID, kind string) (node.Node, error) {
	return wireValue(api.service.CreateNode(ctx, projectID, kind))
}

func (api nodesAPI) GetNode(ctx context.Context, id string) (node.Node, error) {
	return wireValue(api.service.GetNode(ctx, id))
}

func (api nodesAPI) ListProjectNodeSummaries(ctx context.Context, projectID string) ([]node.Node, error) {
	return wireValue(api.service.ListProjectNodeSummaries(ctx, projectID))
}

func (api nodesAPI) ProjectSummary(ctx context.Context, projectID string) (node.ProjectSummary, error) {
	return wireValue(api.service.ProjectSummary(ctx, projectID))
}

func (api nodesAPI) ProjectSummaries(ctx context.Context, projectIDs []string) (map[string]node.ProjectSummary, error) {
	return wireValue(api.service.ProjectSummaries(ctx, projectIDs))
}

func (api nodesAPI) ProjectSummariesWithNodeOrder(ctx context.Context, projectIDs []string, nodeOrder map[string][]string) (map[string]node.ProjectSummary, error) {
	return wireValue(api.service.ProjectSummariesWithNodeOrder(ctx, projectIDs, nodeOrder))
}

func (api nodesAPI) RenameNode(ctx context.Context, nodeID, name string) (node.Node, error) {
	if api.undo != nil {
		return wireValue(api.undo.RenameNode(ctx, nodeID, name))
	}
	return wireValue(api.service.RenameNode(ctx, nodeID, name))
}

func (api nodesAPI) ChangeNodeType(ctx context.Context, id, kind string) (node.Node, error) {
	if api.undo != nil {
		return wireValue(api.undo.ChangeNodeType(ctx, id, kind))
	}
	return wireValue(api.service.ChangeNodeType(ctx, id, kind))
}

func (api nodesAPI) DeleteNode(ctx context.Context, id string) error {
	return wireError(api.service.DeleteNode(ctx, id))
}

func (api nodesAPI) RestoreNode(ctx context.Context, nodeRecord node.Node) error {
	return wireError(api.service.RestoreNode(ctx, nodeRecord))
}

// 节点内容与媒体填充

func (api nodesAPI) SetNodeContent(ctx context.Context, id, assetID string) (node.Node, error) {
	if api.undo != nil {
		return wireValue(api.undo.SetNodeContent(ctx, id, assetID))
	}
	return wireValue(api.service.SetNodeContent(ctx, id, assetID))
}

func (api nodesAPI) SetNodeMediaFromFile(ctx context.Context, nodeID, sourcePath string) (node.ImportNodeMediaResult, error) {
	if api.undo != nil {
		return wireValue(api.undo.SetNodeMediaFromFile(ctx, nodeID, sourcePath))
	}
	return wireValue(api.service.SetNodeMediaFromFile(ctx, nodeID, sourcePath))
}

func (api nodesAPI) UpdateTextNodeBody(ctx context.Context, id, body string) (node.Node, error) {
	if api.undo != nil {
		return wireValue(api.undo.UpdateTextNodeBody(ctx, id, body))
	}
	return wireValue(api.service.UpdateTextNodeBody(ctx, id, body))
}

func (api nodesAPI) FillEmptyNodeFromAsset(ctx context.Context, nodeID, assetID string) (node.Node, error) {
	if api.undo != nil {
		return wireValue(api.undo.FillEmptyNodeFromAsset(ctx, nodeID, assetID))
	}
	return wireValue(api.service.FillEmptyNodeFromAsset(ctx, nodeID, assetID))
}

func (api nodesAPI) FillEmptyNodeFromLibraryItem(ctx context.Context, nodeID, itemID string) (node.Node, error) {
	if api.undo != nil {
		return wireValue(api.undo.FillEmptyNodeFromLibraryItem(ctx, nodeID, itemID))
	}
	return wireValue(api.service.FillEmptyNodeFromLibraryItem(ctx, nodeID, itemID))
}

func (api nodesAPI) FillEmptyNodeFromMediaFile(ctx context.Context, nodeID, sourcePath string) (node.Node, error) {
	if api.undo != nil {
		return wireValue(api.undo.FillEmptyNodeFromMediaFile(ctx, nodeID, sourcePath))
	}
	return wireValue(api.service.FillEmptyNodeFromMediaFile(ctx, nodeID, sourcePath))
}

func (api nodesAPI) FillEmptyTextNode(ctx context.Context, nodeID, body string) (node.Node, error) {
	if api.undo != nil {
		return wireValue(api.undo.FillEmptyTextNode(ctx, nodeID, body))
	}
	return wireValue(api.service.FillEmptyTextNode(ctx, nodeID, body))
}

func (api nodesAPI) FillEmptyTextNodeFromLibraryItem(ctx context.Context, nodeID, itemID string) (node.Node, error) {
	if api.undo != nil {
		return wireValue(api.undo.FillEmptyTextNodeFromLibraryItem(ctx, nodeID, itemID))
	}
	return wireValue(api.service.FillEmptyTextNodeFromLibraryItem(ctx, nodeID, itemID))
}

// 节点生成配置与未提交编辑态规划

func (api nodesAPI) GetNodeConfig(ctx context.Context, id string) (node.NodeConfig, error) {
	return wireValue(api.service.GetNodeConfig(ctx, id))
}

func (api nodesAPI) UpdateNodeConfig(ctx context.Context, nodeID string, patch node.NodeConfigPatch) (node.NodeConfig, error) {
	if api.undo != nil {
		return wireValue(api.undo.UpdateNodeConfig(ctx, nodeID, patch))
	}
	return wireValue(api.service.UpdateNodeConfig(ctx, nodeID, patch))
}

func (api nodesAPI) CommitPromptEdit(ctx context.Context, nodeID string, expectedRevision int, baselinePrompt, finalPrompt []generation.PromptToken) (node.NodeConfig, error) {
	if api.undo != nil {
		return wireValue(api.undo.CommitPromptEdit(ctx, nodeID, expectedRevision, baselinePrompt, finalPrompt))
	}
	return wireValue(api.service.CommitPromptEdit(ctx, nodeID, expectedRevision, baselinePrompt, finalPrompt))
}

func (api nodesAPI) PlanNodeConfigEdit(ctx context.Context, nodeID string, req node.PlanNodeConfigEditRequest) (node.NodeConfig, error) {
	return wireValue(api.service.PlanNodeConfigEdit(ctx, nodeID, req))
}

func (api nodesAPI) AssessConfigReferenceAdmission(ctx context.Context, nodeID string, req node.AssessConfigReferenceAdmissionRequest) (node.ConfigReferenceAdmissionResult, error) {
	return wireValue(api.service.AssessConfigReferenceAdmission(ctx, nodeID, req))
}

func (api nodesAPI) AddConfigLibraryReference(ctx context.Context, nodeID string, expectedRevision int, itemID, role string) (node.NodeConfig, error) {
	if api.undo != nil {
		return wireValue(api.undo.AddConfigLibraryReference(ctx, nodeID, expectedRevision, itemID, role))
	}
	return wireValue(api.service.AddConfigLibraryReference(ctx, nodeID, expectedRevision, itemID, role))
}

func (api nodesAPI) AddConfigDesignSheetReference(ctx context.Context, nodeID, designSheetID string, expectedRevision int) (node.AddConfigDesignSheetReferenceResult, error) {
	if api.undo != nil {
		return wireValue(api.undo.AddConfigDesignSheetReference(ctx, nodeID, designSheetID, expectedRevision))
	}
	return wireValue(api.service.AddConfigDesignSheetReference(ctx, nodeID, designSheetID, expectedRevision))
}

func (api nodesAPI) PreviewConfigOverwrite(ctx context.Context, nodeID string, target node.ConfigOverwriteTarget) (node.ConfigOverwritePreviewResult, error) {
	return wireValue(api.service.PreviewConfigOverwrite(ctx, nodeID, target))
}

func (api nodesAPI) ApplySavedPrompt(ctx context.Context, nodeID string, expectedRevision int64, expectedWireSignature string, savedPromptID string) (node.NodeConfig, error) {
	if api.undo != nil {
		return wireValue(api.undo.ApplySavedPrompt(ctx, nodeID, expectedRevision, expectedWireSignature, savedPromptID))
	}
	return wireValue(api.service.ApplySavedPrompt(ctx, nodeID, expectedRevision, expectedWireSignature, savedPromptID))
}

func (api nodesAPI) ApplyVersionConfig(ctx context.Context, nodeID, versionID string, expectedRevision int64, expectedWireSignature string, expectedSelectedVersionID string) (node.ApplyVersionConfigResult, error) {
	if api.undo != nil {
		return wireValue(api.undo.ApplyVersionConfig(ctx, nodeID, versionID, expectedRevision, expectedWireSignature, expectedSelectedVersionID))
	}
	return wireValue(api.service.ApplyVersionConfig(ctx, nodeID, versionID, expectedRevision, expectedWireSignature, expectedSelectedVersionID))
}

// 节点引用连线

func (api nodesAPI) AddNodeReference(ctx context.Context, sourceID, targetID string) error {
	if api.undo != nil {
		return wireError(api.undo.AddNodeReference(ctx, sourceID, targetID))
	}
	return wireError(api.service.AddNodeReference(ctx, sourceID, targetID))
}

func (api nodesAPI) AddPickerNodeReference(ctx context.Context, sourceID, targetID string) (node.AddPickerNodeReferenceResult, error) {
	if api.undo != nil {
		return wireValue(api.undo.AddPickerNodeReference(ctx, sourceID, targetID))
	}
	return wireValue(api.service.AddPickerNodeReference(ctx, sourceID, targetID))
}

func (api nodesAPI) AddNodeReferences(ctx context.Context, sourceIDs []string, targetID string) error {
	if api.undo != nil {
		return wireError(api.undo.AddNodeReferences(ctx, sourceIDs, targetID))
	}
	return wireError(api.service.AddNodeReferences(ctx, sourceIDs, targetID))
}

func (api nodesAPI) RemoveNodeReference(ctx context.Context, sourceID, targetID string) error {
	if api.undo != nil {
		return wireError(api.undo.RemoveNodeReference(ctx, sourceID, targetID))
	}
	return wireError(api.service.RemoveNodeReference(ctx, sourceID, targetID))
}

func (api nodesAPI) PreviewRewireNodeReferences(ctx context.Context, fromSourceID string) (node.RewirePreview, error) {
	return wireValue(api.service.PreviewRewireNodeReferences(ctx, fromSourceID))
}

func (api nodesAPI) RewireNodeReferences(ctx context.Context, fromSourceID, toSourceID string) (node.RewireNodeReferencesResult, error) {
	if api.undo != nil {
		return wireValue(api.undo.RewireNodeReferences(ctx, fromSourceID, toSourceID))
	}
	return wireValue(api.service.RewireNodeReferences(ctx, fromSourceID, toSourceID))
}

// 生成版本与任务提交

func (api nodesAPI) ListNodeVersions(ctx context.Context, nodeID string) ([]node.NodeVersion, error) {
	return wireValue(api.service.ListNodeVersions(ctx, nodeID))
}

func (api nodesAPI) SelectNodeVersion(ctx context.Context, nodeID, versionID string) (node.Node, error) {
	if api.undo != nil {
		return wireValue(api.undo.SelectNodeVersion(ctx, nodeID, versionID))
	}
	return wireValue(api.service.SelectNodeVersion(ctx, nodeID, versionID))
}

func (api nodesAPI) SelectNodeVersionWithConfig(ctx context.Context, nodeID, versionID string, applyConfig bool, expectedConfigRevision int64, expectedWireSignature string) (node.SelectVersionResult, error) {
	if api.undo != nil {
		return wireValue(api.undo.SelectNodeVersionWithConfig(ctx, nodeID, versionID, applyConfig, expectedConfigRevision, expectedWireSignature))
	}
	return wireValue(api.service.SelectNodeVersionWithConfig(ctx, nodeID, versionID, applyConfig, expectedConfigRevision, expectedWireSignature))
}

func (api nodesAPI) DeleteGenerationVersion(ctx context.Context, nodeID, versionID string) ([]node.NodeVersion, error) {
	return wireValue(api.service.DeleteGenerationVersion(ctx, nodeID, versionID))
}

func (api nodesAPI) SubmitNodeTask(ctx context.Context, id string) (generation.TaskSummary, error) {
	return wireValue(api.service.SubmitNodeTask(ctx, id))
}

func (api nodesAPI) SubmitImageAngleTask(ctx context.Context, req app.SubmitImageAngleTaskRequest) (app.SubmitImageEditTaskResult, error) {
	if api.services == nil {
		return wireValue(app.SubmitImageEditTaskResult{}, platform.NewAppError("generation_service_unavailable", nil))
	}
	return wireValue(api.services.SubmitImageAngleTask(ctx, req))
}

// ============================================================================
// Generation
// ============================================================================

type generationAPI struct {
	service        *generation.Service
	openConfigPath func(string) error
}

// 注册表目录、供应商持久化与保护态恢复

func (api generationAPI) GetRegistryCatalog(ctx context.Context) generation.RegistryCatalog {
	return api.service.RegistryCatalog()
}

func (api generationAPI) ListTextModelReferences(ctx context.Context) []generation.TextModelReference {
	return api.service.ListTextModelReferences(ctx)
}

func (api generationAPI) ResolveTextModel(ctx context.Context, input generation.ResolveTextModelInput) (generation.TextModelResolution, error) {
	return wireValue(api.service.ResolveTextModel(ctx, input))
}

func (api generationAPI) GetProvidersState(ctx context.Context) (generation.ProvidersState, error) {
	return wireValue(api.service.GetProvidersState(ctx))
}

func (api generationAPI) ReloadProviders(ctx context.Context) (generation.ProvidersState, error) {
	return wireValue(api.service.ReloadProviders(ctx))
}

func (api generationAPI) ResetProvidersConfig(ctx context.Context) (generation.ResetProvidersResult, error) {
	return wireValue(api.service.ResetProvidersConfig(ctx))
}

func (api generationAPI) OpenProviderConfigFile(ctx context.Context, target generation.ProviderConfigFileTarget) error {
	if api.service == nil {
		return wireError(generation.ErrProviderConfigFileForbidden)
	}
	path, err := api.service.ResolveConfigFileTarget(target)
	if err != nil {
		return wireError(err)
	}
	if api.openConfigPath == nil {
		return wireError(generation.ErrProviderConfigFileForbidden)
	}
	return wireError(api.openConfigPath(path))
}

func (api generationAPI) CreateProvider(ctx context.Context, input generation.CreateProviderInput) (generation.ProviderSummary, error) {
	return wireValue(api.service.CreateProvider(ctx, input))
}

func (api generationAPI) UpdateProvider(ctx context.Context, input generation.UpdateProviderInput) (generation.ProviderSummary, error) {
	return wireValue(api.service.UpdateProvider(ctx, input))
}

func (api generationAPI) DeleteProvider(ctx context.Context, id string) error {
	return wireError(api.service.DeleteProvider(ctx, id))
}

func (api generationAPI) EnableProviderModel(ctx context.Context, providerID, modelID string) (generation.ProviderSummary, error) {
	return wireValue(api.service.EnableProviderModel(ctx, providerID, modelID))
}

// 连通性测试与预设远端发现

func (api generationAPI) PingProvider(ctx context.Context, input generation.PingProviderInput) (generation.PingResult, error) {
	return wireValue(api.service.PingProvider(ctx, input))
}

func (api generationAPI) DiscoverProviderModels(ctx context.Context, input generation.DiscoverProviderModelsInput) (generation.DiscoverModelsResult, error) {
	return wireValue(api.service.DiscoverProviderModels(ctx, input))
}

// 模型目录与动态选项

func (api generationAPI) ListModels(ctx context.Context, nodeKind string) ([]generation.ModelSummary, error) {
	return wireValue(api.service.ListModels(ctx, nodeKind))
}

func (api generationAPI) ListImageEditModels(ctx context.Context, minReferenceImages int) (generation.ImageEditModelsResult, error) {
	return wireValue(api.service.ListImageEditModels(ctx, minReferenceImages))
}

func (api generationAPI) ListOptions(ctx context.Context, providerID, modelID, paramKey string, refresh bool) (generation.DynamicOptionsResult, error) {
	return wireValue(api.service.ListOptions(ctx, providerID, modelID, paramKey, refresh))
}

// 任务查询与控制

func (api generationAPI) GetTask(ctx context.Context, taskID string) (generation.TaskSummary, error) {
	return wireValue(api.service.GetTask(ctx, taskID))
}

func (api generationAPI) GetProjectTasksSnapshot(ctx context.Context, projectID string, recentLimit int) (generation.ProjectTasksSnapshot, error) {
	return wireValue(api.service.GetProjectTasksSnapshot(ctx, projectID, recentLimit))
}

func (api generationAPI) ListBatchTasks(ctx context.Context, batchID string) ([]generation.TaskSummary, error) {
	return wireValue(api.service.ListBatchTasks(ctx, batchID))
}

func (api generationAPI) WithdrawTask(ctx context.Context, taskID string) (generation.TaskSummary, error) {
	return wireValue(api.service.WithdrawTask(ctx, taskID))
}

func (api generationAPI) CancelTask(ctx context.Context, taskID string) (generation.CancelTaskResult, error) {
	return wireValue(api.service.CancelTask(ctx, taskID))
}

func (api generationAPI) RefreshTask(ctx context.Context, taskID string) (generation.TaskSummary, error) {
	return wireValue(api.service.RefreshTask(ctx, taskID))
}

func (api generationAPI) AbandonTask(ctx context.Context, taskID string) (generation.TaskSummary, error) {
	return wireValue(api.service.AbandonTask(ctx, taskID))
}

func (api generationAPI) RetryTask(ctx context.Context, taskID string) (generation.TaskSummary, error) {
	return wireValue(api.service.RetryTask(ctx, taskID))
}

func (api generationAPI) HideTask(ctx context.Context, taskID string) (generation.TaskSummary, error) {
	return wireValue(api.service.HideTask(ctx, taskID))
}

func (api generationAPI) WithdrawBatch(ctx context.Context, batchID string) (generation.BatchControlResult, error) {
	return wireValue(api.service.WithdrawBatch(ctx, batchID))
}

func (api generationAPI) CancelBatch(ctx context.Context, batchID string) (generation.BatchCancelResult, error) {
	return wireValue(api.service.CancelBatch(ctx, batchID))
}

func (api generationAPI) RefreshBatch(ctx context.Context, batchID string) (generation.BatchControlResult, error) {
	return wireValue(api.service.RefreshBatch(ctx, batchID))
}

func (api generationAPI) AbandonBatch(ctx context.Context, batchID string) (generation.BatchControlResult, error) {
	return wireValue(api.service.AbandonBatch(ctx, batchID))
}

func (api generationAPI) RetryBatchFailed(ctx context.Context, batchID string) (generation.BatchControlResult, error) {
	return wireValue(api.service.RetryBatchFailed(ctx, batchID))
}

func (api generationAPI) HideBatch(ctx context.Context, batchID string) (generation.BatchControlResult, error) {
	return wireValue(api.service.HideBatch(ctx, batchID))
}

func (api generationAPI) HideCompletedTasks(ctx context.Context, projectID string) (int, error) {
	return wireValue(api.service.HideCompletedTasks(ctx, projectID))
}

func (api generationAPI) AttachTextTaskStream(ctx context.Context, taskID string) generation.TextStreamSnapshot {
	return api.service.AttachTextTaskStream(taskID)
}

func (api generationAPI) StopTextTask(ctx context.Context, taskID string) (generation.StopTextTaskResult, error) {
	return wireValue(api.service.StopTextTask(ctx, taskID))
}

func (api generationAPI) ResolveStoppedTextTask(ctx context.Context, taskID string, decision generation.StoppedTextDecision) (generation.TaskSummary, error) {
	return wireValue(api.service.ResolveStoppedTextTask(ctx, taskID, decision))
}

// ============================================================================
// Assets
// ============================================================================

type assetsAPI struct {
	service *asset.Service
}

// 素材查询与媒体预览

func (api assetsAPI) GetAsset(ctx context.Context, id string) (asset.Asset, error) {
	return wireValue(api.service.GetAsset(ctx, id))
}

func (api assetsAPI) ListProjectAssets(ctx context.Context, projectID string) ([]asset.Asset, error) {
	return wireValue(api.service.ListProjectAssets(ctx, projectID))
}

func (api assetsAPI) GetMediaPreviews(ctx context.Context, assetIDs []string) (map[string]asset.MediaPreview, error) {
	return wireValue(api.service.GetMediaPreviews(ctx, assetIDs))
}

func (api assetsAPI) AssetUsages(ctx context.Context, id string) ([]asset.AssetUsage, error) {
	return wireValue(api.service.AssetUsages(ctx, id))
}

// 媒体导入与上传生命周期

func (api assetsAPI) RegisterMediaOrigin(origin string) error {
	return wireError(api.service.RegisterMediaOrigin(origin))
}

func (api assetsAPI) ImageUploadURL(origin string) string {
	return api.service.ImageUploadURL(origin)
}

func (api assetsAPI) ImportImageFile(ctx context.Context, projectID, sourcePath string) (asset.Asset, error) {
	return wireValue(api.service.ImportImageFile(ctx, projectID, sourcePath))
}

func (api assetsAPI) ImportAudioFile(ctx context.Context, projectID, sourcePath string) (asset.Asset, error) {
	return wireValue(api.service.ImportAudioFile(ctx, projectID, sourcePath))
}

func (api assetsAPI) ImportMediaFile(ctx context.Context, projectID, sourcePath string) (asset.Asset, error) {
	return wireValue(api.service.ImportMediaFile(ctx, projectID, sourcePath))
}

func (api assetsAPI) BeginPendingUpload(ctx context.Context, projectID, kind, name string) (asset.Asset, error) {
	return wireValue(api.service.BeginPendingUpload(ctx, projectID, kind, name))
}

func (api assetsAPI) FailPendingUpload(ctx context.Context, assetID string) (asset.Asset, error) {
	return wireValue(api.service.FailPendingUpload(ctx, assetID))
}

func (api assetsAPI) CleanupFailedUpload(ctx context.Context, assetID string) error {
	return wireError(api.service.CleanupFailedUpload(ctx, assetID))
}

// 删除、导出与元数据

func (api assetsAPI) DeleteAsset(ctx context.Context, id string) error {
	return wireError(api.service.DeleteAsset(ctx, id))
}

func (api assetsAPI) DeleteProjectAsset(ctx context.Context, id string, expectedAffectedOutputIDs []string, confirmDetach bool) (asset.DeleteAssetResult, error) {
	return wireValue(api.service.DeleteProjectAsset(ctx, id, expectedAffectedOutputIDs, confirmDetach))
}

func (api assetsAPI) ExportAssetToFile(ctx context.Context, assetID, targetPath string) error {
	return wireError(api.service.ExportAssetToFile(ctx, assetID, targetPath))
}

func (api assetsAPI) ExportBlobToFile(ctx context.Context, blobID, targetPath string) error {
	return wireError(api.service.ExportBlobToFile(ctx, blobID, targetPath))
}

func (api assetsAPI) GetAssetMetadata(ctx context.Context, assetID string) (*asset.AssetMetadata, error) {
	return wireValue(api.service.GetAssetMetadata(ctx, assetID))
}

func (api assetsAPI) GetAssetDerivation(ctx context.Context, assetID string) (*asset.AssetDerivation, error) {
	return wireValue(api.service.GetAssetDerivation(ctx, assetID))
}

func (api assetsAPI) RecordAssetMetadata(ctx context.Context, metadata asset.AssetMetadata) error {
	return wireError(api.service.RecordAssetMetadata(ctx, metadata))
}

// ============================================================================
// Library
// ============================================================================

type libraryAPI struct {
	service *library.Service
}

// 查询

func (api libraryAPI) ListLibrary(ctx context.Context, scope, projectID string) (library.LibrarySnapshot, error) {
	return wireValue(api.service.ListLibrary(ctx, scope, projectID))
}

func (api libraryAPI) ListMediaItems(ctx context.Context, projectID string) ([]library.AssetItem, error) {
	return wireValue(api.service.ListMediaItems(ctx, projectID))
}

// 资源项管理

func (api libraryAPI) SaveProjectAssetToLibrary(ctx context.Context, input library.SaveAssetToLibraryInput) (library.AssetItem, error) {
	return wireValue(api.service.SaveProjectAssetToLibrary(ctx, input))
}

func (api libraryAPI) SaveTextToLibrary(ctx context.Context, input library.SaveTextToLibraryInput) (library.AssetItem, error) {
	return wireValue(api.service.SaveTextToLibrary(ctx, input))
}

func (api libraryAPI) ImportMediaFile(ctx context.Context, input library.ImportLibraryMediaInput) (library.AssetItem, error) {
	return wireValue(api.service.ImportMediaFile(ctx, input))
}

func (api libraryAPI) RenameAssetItem(ctx context.Context, id, name string) (library.AssetItem, error) {
	return wireValue(api.service.RenameAssetItem(ctx, id, name))
}

func (api libraryAPI) MoveAssetItem(ctx context.Context, id, folderID string) (library.AssetItem, error) {
	return wireValue(api.service.MoveAssetItem(ctx, id, folderID))
}

func (api libraryAPI) DeleteAssetItem(ctx context.Context, id string) error {
	return wireError(api.service.DeleteAssetItem(ctx, id))
}

// 文件夹管理

func (api libraryAPI) CreateFolder(ctx context.Context, input library.CreateFolderInput) (library.Folder, error) {
	return wireValue(api.service.CreateFolder(ctx, input))
}

func (api libraryAPI) RenameFolder(ctx context.Context, id, name string) (library.Folder, error) {
	return wireValue(api.service.RenameFolder(ctx, id, name))
}

func (api libraryAPI) MoveFolder(ctx context.Context, id, parentID string) (library.Folder, error) {
	return wireValue(api.service.MoveFolder(ctx, id, parentID))
}

func (api libraryAPI) DeleteFolder(ctx context.Context, id string) error {
	return wireError(api.service.DeleteFolder(ctx, id))
}

// 已保存提示词管理

func (api libraryAPI) SavePromptFromAsset(ctx context.Context, input library.SavePromptFromAssetInput) (library.SavedPrompt, error) {
	return wireValue(api.service.SavePromptFromAsset(ctx, input))
}

func (api libraryAPI) GetSavedPrompt(ctx context.Context, id string) (library.SavedPrompt, error) {
	return wireValue(api.service.GetSavedPrompt(ctx, id))
}

func (api libraryAPI) RenameSavedPrompt(ctx context.Context, id, name string) (library.SavedPrompt, error) {
	return wireValue(api.service.RenameSavedPrompt(ctx, id, name))
}

func (api libraryAPI) MoveSavedPrompt(ctx context.Context, id, folderID string) (library.SavedPrompt, error) {
	return wireValue(api.service.MoveSavedPrompt(ctx, id, folderID))
}

func (api libraryAPI) DeleteSavedPrompt(ctx context.Context, id string) error {
	return wireError(api.service.DeleteSavedPrompt(ctx, id))
}

// 设定卡管理

func (api libraryAPI) ListDesignSheets(ctx context.Context, projectID string) ([]library.DesignSheet, error) {
	return wireValue(api.service.ListDesignSheets(ctx, projectID))
}

func (api libraryAPI) GetDesignSheet(ctx context.Context, id string) (library.DesignSheet, error) {
	return wireValue(api.service.GetDesignSheet(ctx, id))
}

func (api libraryAPI) CreateDesignSheet(ctx context.Context, input library.CreateDesignSheetInput) (library.DesignSheet, error) {
	return wireValue(api.service.CreateDesignSheet(ctx, input))
}

func (api libraryAPI) UpdateDesignSheet(ctx context.Context, input library.UpdateDesignSheetInput) (library.DesignSheet, error) {
	return wireValue(api.service.UpdateDesignSheet(ctx, input))
}

func (api libraryAPI) RenameDesignSheet(ctx context.Context, id, name string) (library.DesignSheet, error) {
	return wireValue(api.service.RenameDesignSheet(ctx, id, name))
}

func (api libraryAPI) MoveDesignSheet(ctx context.Context, id, folderID string) (library.DesignSheet, error) {
	return wireValue(api.service.MoveDesignSheet(ctx, id, folderID))
}

func (api libraryAPI) DeleteDesignSheet(ctx context.Context, id string) error {
	return wireError(api.service.DeleteDesignSheet(ctx, id))
}

// ============================================================================
// Undo
// ============================================================================

type undoAPI struct {
	service *undo.Service
}

func (api undoAPI) Undo(ctx context.Context, projectID string) (undo.UndoResult, error) {
	return wireValue(api.service.Undo(ctx, projectID))
}

func (api undoAPI) Redo(ctx context.Context, projectID string) (undo.UndoResult, error) {
	return wireValue(api.service.Redo(ctx, projectID))
}

func (api undoAPI) UndoCommand(ctx context.Context, projectID, commandID string) (undo.UndoResult, error) {
	return wireValue(api.service.UndoCommand(ctx, projectID, commandID))
}

func (api undoAPI) State(ctx context.Context, projectID string) (undo.StackState, error) {
	return wireValue(api.service.State(ctx, projectID))
}

func (api undoAPI) ClearProject(ctx context.Context, projectID string) error {
	return wireError(api.service.ClearProject(ctx, projectID))
}

// ============================================================================
// Tasks
// ============================================================================

type tasksAPI struct {
	services *app.Services
}

func (api tasksAPI) SubmitVideoTrim(ctx context.Context, req app.SubmitVideoTrimRequest) (generation.TaskSummary, error) {
	if api.services == nil {
		return wireValue(generation.TaskSummary{}, platform.NewAppError(mediajob.CodeLocalTranscodeFailed, nil))
	}
	return wireValue(api.services.SubmitVideoTrim(ctx, req))
}

func (api tasksAPI) SubmitAudioFade(ctx context.Context, req app.SubmitAudioFadeRequest) (generation.TaskSummary, error) {
	if api.services == nil {
		return wireValue(generation.TaskSummary{}, platform.NewAppError(mediajob.CodeLocalTranscodeFailed, nil))
	}
	return wireValue(api.services.SubmitAudioFade(ctx, req))
}

func (api tasksAPI) SubmitVideoSpeed(ctx context.Context, req app.SubmitVideoSpeedRequest) (generation.TaskSummary, error) {
	if api.services == nil {
		return wireValue(generation.TaskSummary{}, platform.NewAppError(mediajob.CodeLocalTranscodeFailed, nil))
	}
	return wireValue(api.services.SubmitVideoSpeed(ctx, req))
}

func (api tasksAPI) ProbeVideoAudio(ctx context.Context, projectID, assetID string) (app.VideoAudioProbeResult, error) {
	if api.services == nil {
		return wireValue(app.VideoAudioProbeResult{}, platform.NewAppError(mediajob.CodeLocalTranscodeFailed, nil))
	}
	return wireValue(api.services.ProbeVideoAudio(ctx, projectID, assetID))
}

func (api tasksAPI) SubmitVideoMuxAudio(ctx context.Context, req app.SubmitVideoMuxAudioRequest) (generation.TaskSummary, error) {
	if api.services == nil {
		return wireValue(generation.TaskSummary{}, platform.NewAppError(mediajob.CodeLocalTranscodeFailed, nil))
	}
	return wireValue(api.services.SubmitVideoMuxAudio(ctx, req))
}

func (api tasksAPI) ListOverlayFonts(ctx context.Context) (mediajob.OverlayFontCatalog, error) {
	if api.services == nil {
		return wireValue(mediajob.OverlayFontCatalog{}, platform.NewAppError(mediajob.CodeLocalTranscodeFailed, nil))
	}
	return wireValue(api.services.ListOverlayFonts(ctx))
}

func (api tasksAPI) SubmitVideoOverlayText(ctx context.Context, req app.SubmitVideoOverlayTextRequest) (generation.TaskSummary, error) {
	if api.services == nil {
		return wireValue(generation.TaskSummary{}, platform.NewAppError(mediajob.CodeLocalTranscodeFailed, nil))
	}
	return wireValue(api.services.SubmitVideoOverlayText(ctx, req))
}

func (api tasksAPI) SubmitVideoOverlayWatermark(ctx context.Context, req app.SubmitVideoOverlayWatermarkRequest) (generation.TaskSummary, error) {
	if api.services == nil {
		return wireValue(generation.TaskSummary{}, platform.NewAppError(mediajob.CodeLocalTranscodeFailed, nil))
	}
	return wireValue(api.services.SubmitVideoOverlayWatermark(ctx, req))
}
