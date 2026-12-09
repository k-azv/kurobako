package undo

import (
	"context"
	"fmt"
	"io"
	"slices"
	"strings"

	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/project"
)

type moveNodesCommand struct {
	projectID string
	previous  []project.Position
}

func (moveNodesCommand) kind() string  { return KindMoveNodes }
func (moveNodesCommand) label() string { return "移动节点" }
func (cmd moveNodesCommand) undo(ctx context.Context, service *Service) (string, error) {
	return "", service.projects.UpdateNodePositions(ctx, cmd.projectID, cmd.previous)
}

type createNodeCommand struct {
	projectID string
	nodeID    string
}

func (createNodeCommand) kind() string  { return KindCreateNode }
func (createNodeCommand) label() string { return "创建节点" }
func (cmd createNodeCommand) undo(ctx context.Context, service *Service) (string, error) {
	return "", service.projects.DeleteCanvasNodes(ctx, cmd.projectID, []string{cmd.nodeID})
}

type deleteSelectionCommand struct {
	projectID string
	snapshot  project.RestoreCanvasSnapshot
}

func (deleteSelectionCommand) kind() string  { return KindDeleteSelection }
func (deleteSelectionCommand) label() string { return "删除画布元素" }
func (cmd deleteSelectionCommand) undo(ctx context.Context, service *Service) (string, error) {
	result, err := service.projects.RestoreCanvasNodes(ctx, cmd.projectID, cmd.snapshot)
	if err != nil {
		return "", err
	}
	return formatRestoreSkipNotice(result), nil
}

func formatRestoreSkipNotice(result node.RestoreNodesResult) string {
	skipped := make([]string, 0, 4)
	if result.SkippedNodeCount > 0 {
		skipped = append(skipped, fmt.Sprintf("%d 个节点", result.SkippedNodeCount))
	}
	if result.SkippedAssetCount > 0 {
		skipped = append(skipped, fmt.Sprintf("%d 个素材", result.SkippedAssetCount))
	}
	if result.SkippedVersionCount > 0 {
		skipped = append(skipped, fmt.Sprintf("%d 个版本", result.SkippedVersionCount))
	}
	if result.SkippedReferenceCount > 0 {
		skipped = append(skipped, fmt.Sprintf("%d 条失效连线", result.SkippedReferenceCount))
	}
	if len(skipped) == 0 {
		return ""
	}
	return "已恢复，跳过 " + strings.Join(skipped, "、")
}

type addReferenceCommand struct {
	sourceID string
	targetID string
}

func (addReferenceCommand) kind() string  { return KindAddReference }
func (addReferenceCommand) label() string { return "添加连线" }
func (cmd addReferenceCommand) undo(ctx context.Context, service *Service) (string, error) {
	return "", service.nodes.RemoveNodeReference(ctx, cmd.sourceID, cmd.targetID)
}

type removeReferenceCommand struct {
	ref node.DeletedReferenceSnapshot
}

func (removeReferenceCommand) kind() string  { return KindRemoveReference }
func (removeReferenceCommand) label() string { return "移除连线" }
func (cmd removeReferenceCommand) undo(ctx context.Context, service *Service) (string, error) {
	return "", service.nodes.RestoreNodeReference(ctx, cmd.ref)
}

type nodeContentCommand struct {
	nodeID  string
	restore node.NodeContentRestore
}

func (nodeContentCommand) kind() string  { return KindNodeContent }
func (nodeContentCommand) label() string { return "替换节点内容" }
func (cmd nodeContentCommand) undo(ctx context.Context, service *Service) (string, error) {
	_, err := service.nodes.RestoreNodeContent(ctx, cmd.nodeID, cmd.restore)
	return "", err
}

type textBodyCommand struct {
	nodeID                string
	prevAssetID           string
	prevSelectedVersionID string
	prevTypeLocked        bool
	prevTextBody          string
}

func (textBodyCommand) kind() string  { return KindTextBody }
func (textBodyCommand) label() string { return "编辑文本内容" }
func (cmd textBodyCommand) undo(ctx context.Context, service *Service) (string, error) {
	if cmd.prevAssetID == "" || cmd.prevSelectedVersionID != "" {
		_, err := service.nodes.RestoreNodeContent(ctx, cmd.nodeID, node.NodeContentRestore{
			AssetID:           cmd.prevAssetID,
			SelectedVersionID: cmd.prevSelectedVersionID,
			TypeLocked:        cmd.prevTypeLocked,
		})
		return "", err
	}
	_, err := service.nodes.UpdateTextNodeBody(ctx, cmd.nodeID, cmd.prevTextBody)
	return "", err
}

type editConfigCommand struct {
	nodeID string
	patch  node.NodeConfigPatch
}

func (editConfigCommand) kind() string  { return KindEditConfig }
func (editConfigCommand) label() string { return "编辑节点配置" }
func (cmd editConfigCommand) undo(ctx context.Context, service *Service) (string, error) {
	_, err := service.nodes.RestoreNodeConfigFields(ctx, cmd.nodeID, cmd.patch)
	return "", err
}

type selectVersionCommand struct {
	nodeID                string
	restore               node.NodeContentRestore
	inverseConfig         *node.NodeConfigPatch
	expectedDraftRevision int
}

func (selectVersionCommand) kind() string  { return KindSelectVersion }
func (selectVersionCommand) label() string { return "切换版本" }
func (cmd selectVersionCommand) undo(ctx context.Context, service *Service) (string, error) {
	if _, err := service.nodes.RestoreNodeContent(ctx, cmd.nodeID, cmd.restore); err != nil {
		return "", err
	}
	// 仅在切换后未发生后续草稿编辑时联动回退草稿，否则降级为仅恢复节点版本内容
	if cmd.inverseConfig != nil && cmd.expectedDraftRevision > 0 {
		currentDraft, err := service.nodes.GetNodeDraft(ctx, cmd.nodeID)
		if err == nil && currentDraft.Revision == cmd.expectedDraftRevision {
			if _, err := service.nodes.RestoreNodeConfigFields(ctx, cmd.nodeID, *cmd.inverseConfig); err != nil {
				return "", err
			}
		}
	}
	return "", nil
}

type renameNodeCommand struct {
	nodeID         string
	prevName       string
	prevNameIsAuto bool
}

func (renameNodeCommand) kind() string  { return KindRenameNode }
func (renameNodeCommand) label() string { return "重命名节点" }
func (cmd renameNodeCommand) undo(ctx context.Context, service *Service) (string, error) {
	_, err := service.nodes.RestoreNodeName(ctx, cmd.nodeID, cmd.prevName, cmd.prevNameIsAuto)
	return "", err
}

type changeNodeTypeCommand struct {
	nodeID         string
	prevType       string
	prevName       string
	prevNameIsAuto bool
	inverseConfig  *node.NodeConfigPatch
}

func (changeNodeTypeCommand) kind() string  { return KindChangeNodeType }
func (changeNodeTypeCommand) label() string { return "切换节点类型" }
func (cmd changeNodeTypeCommand) undo(ctx context.Context, service *Service) (string, error) {
	_, err := service.nodes.RestoreNodeType(
		ctx, cmd.nodeID, cmd.prevType, cmd.prevName, cmd.prevNameIsAuto, cmd.inverseConfig,
	)
	return "", err
}

func (service *Service) UpdateNodePositions(ctx context.Context, projectID string, positions []project.Position) error {
	ids := make([]string, 0, len(positions))
	targetByID := make(map[string]project.Position, len(positions))
	for _, pos := range positions {
		ids = append(ids, pos.ID)
		targetByID[pos.ID] = pos
	}
	before, beforeErr := service.projects.GetCanvasPositions(ctx, projectID, ids)
	if err := service.projects.UpdateNodePositions(ctx, projectID, positions); err != nil {
		return err
	}
	if beforeErr != nil {
		return nil
	}
	changed := make([]project.Position, 0, len(before))
	for _, prev := range before {
		next, ok := targetByID[prev.ID]
		if !ok {
			continue
		}
		if prev.X != next.X || prev.Y != next.Y || prev.ZIndex != next.ZIndex {
			changed = append(changed, prev)
		}
	}
	if len(changed) > 0 {
		service.push(projectID, moveNodesCommand{projectID: projectID, previous: changed})
	}
	return nil
}

func (service *Service) CreateCanvasNode(ctx context.Context, projectID, kind string, positionX, positionY float64) (project.CanvasNode, error) {
	created, err := service.projects.CreateCanvasNode(ctx, projectID, kind, positionX, positionY)
	if err == nil {
		service.push(projectID, createNodeCommand{projectID: projectID, nodeID: created.Node.ID})
	}
	return created, err
}

func (service *Service) CreateCanvasNodeFromAsset(ctx context.Context, projectID, assetID string, positionX, positionY float64) (project.CanvasNode, error) {
	created, err := service.projects.CreateCanvasNodeFromAsset(ctx, projectID, assetID, positionX, positionY)
	if err == nil {
		service.push(projectID, createNodeCommand{projectID: projectID, nodeID: created.Node.ID})
	}
	return created, err
}

func (service *Service) CreateCanvasNodeFromLibraryItem(ctx context.Context, projectID, itemID string, positionX, positionY float64) (project.CanvasNode, error) {
	created, err := service.projects.CreateCanvasNodeFromLibraryItem(ctx, projectID, itemID, positionX, positionY)
	if err == nil {
		service.push(projectID, createNodeCommand{projectID: projectID, nodeID: created.Node.ID})
	}
	return created, err
}

func (service *Service) CreateCanvasNodeFromLibraryTextItem(ctx context.Context, projectID, itemID string, positionX, positionY float64) (project.CanvasNode, error) {
	created, err := service.projects.CreateCanvasNodeFromLibraryTextItem(ctx, projectID, itemID, positionX, positionY)
	if err == nil {
		service.push(projectID, createNodeCommand{projectID: projectID, nodeID: created.Node.ID})
	}
	return created, err
}

func (service *Service) CreateCanvasNodeFromSavedPrompt(ctx context.Context, projectID, savedPromptID string, positionX, positionY float64) (project.CanvasNode, error) {
	created, err := service.projects.CreateCanvasNodeFromSavedPrompt(ctx, projectID, savedPromptID, positionX, positionY)
	if err == nil {
		service.push(projectID, createNodeCommand{projectID: projectID, nodeID: created.Node.ID})
	}
	return created, err
}

func (service *Service) CreateCanvasNodeWithText(ctx context.Context, projectID, textBody string, positionX, positionY float64) (project.CanvasNode, error) {
	created, err := service.projects.CreateCanvasNodeWithText(ctx, projectID, textBody, positionX, positionY)
	if err == nil {
		service.push(projectID, createNodeCommand{projectID: projectID, nodeID: created.Node.ID})
	}
	return created, err
}

func (service *Service) CreateCanvasNodeFromMediaFile(ctx context.Context, projectID, sourcePath string, positionX, positionY float64) (project.CanvasNode, error) {
	created, err := service.projects.CreateCanvasNodeFromMediaFile(ctx, projectID, sourcePath, positionX, positionY)
	if err == nil {
		service.push(projectID, createNodeCommand{projectID: projectID, nodeID: created.Node.ID})
	}
	return created, err
}

func (service *Service) CreateCanvasNodeFromMediaReader(
	ctx context.Context, projectID, fileName, declaredMIME string, source io.Reader, positionX, positionY float64,
) (project.CanvasNode, error) {
	created, err := service.projects.CreateCanvasNodeFromMediaReader(
		ctx, projectID, fileName, declaredMIME, source, positionX, positionY,
	)
	if err == nil {
		service.push(projectID, createNodeCommand{projectID: projectID, nodeID: created.Node.ID})
	}
	return created, err
}

func (service *Service) DeleteCanvasSelection(ctx context.Context, projectID string, ids []string, edges []node.DeletedReferenceSnapshot) (project.RestoreCanvasSnapshot, error) {
	snapshot, err := service.projects.DeleteCanvasSelection(ctx, projectID, ids, edges)
	if err == nil && (len(snapshot.Nodes) > 0 || len(snapshot.References) > 0) {
		service.push(projectID, deleteSelectionCommand{projectID: projectID, snapshot: snapshot})
	}
	return snapshot, err
}

func (service *Service) DeleteCanvasNodes(ctx context.Context, projectID string, ids []string) error {
	_, err := service.DeleteCanvasSelection(ctx, projectID, ids, nil)
	return err
}

func (service *Service) AddNodeReference(ctx context.Context, sourceID, targetID string) error {
	target, beforeErr := service.nodes.GetNode(ctx, targetID)
	alreadyLinked := false
	if beforeErr == nil {
		for _, ref := range target.NodeReferences {
			if ref.SourceNodeID == sourceID {
				alreadyLinked = true
				break
			}
		}
	}
	if err := service.nodes.AddNodeReference(ctx, sourceID, targetID); err != nil {
		return err
	}
	if beforeErr == nil && !alreadyLinked {
		service.push(target.ProjectID, addReferenceCommand{sourceID: sourceID, targetID: targetID})
	}
	return nil
}

func (service *Service) RemoveNodeReference(ctx context.Context, sourceID, targetID string) error {
	target, beforeErr := service.nodes.GetNode(ctx, targetID)
	linked := false
	if beforeErr == nil {
		for _, ref := range target.NodeReferences {
			if ref.SourceNodeID == sourceID {
				linked = true
				break
			}
		}
	}
	role := "reference"
	slotIndex := -1
	if beforeErr == nil && linked {
		if draft, err := service.nodes.GetNodeDraft(ctx, targetID); err == nil {
			for index, slot := range draft.References {
				if slot.Kind == "node_reference" && slot.SourceNodeID == sourceID {
					if slot.Role != "" {
						role = slot.Role
					}
					slotIndex = index
					break
				}
			}
		}
	}
	if err := service.nodes.RemoveNodeReference(ctx, sourceID, targetID); err != nil {
		return err
	}
	if beforeErr == nil && linked {
		service.push(target.ProjectID, removeReferenceCommand{
			ref: node.DeletedReferenceSnapshot{
				SourceNodeID: sourceID,
				TargetNodeID: targetID,
				Role:         role,
				SlotIndex:    slotIndex,
			},
		})
	}
	return nil
}

func (service *Service) SetNodeContent(ctx context.Context, id, assetID string) (node.Node, error) {
	before, beforeErr := service.nodes.GetNode(ctx, id)
	after, err := service.nodes.SetNodeContent(ctx, id, assetID)
	if err != nil {
		return node.Node{}, err
	}
	if beforeErr == nil {
		service.recordContentChange(before, after)
	}
	return after, nil
}

func (service *Service) SetNodeMediaFromFile(ctx context.Context, nodeID, sourcePath string) (node.ImportNodeMediaResult, error) {
	before, beforeErr := service.nodes.GetNode(ctx, nodeID)
	result, err := service.nodes.SetNodeMediaFromFile(ctx, nodeID, sourcePath)
	if err != nil {
		return node.ImportNodeMediaResult{}, err
	}
	if beforeErr == nil && before.CurrentAssetID != "" {
		service.recordContentChange(before, result.Node)
	}
	return result, nil
}

func (service *Service) SetNodeMediaFromReader(
	ctx context.Context, nodeID, fileName, declaredMIME string, source io.Reader,
) (node.ImportNodeMediaResult, error) {
	before, beforeErr := service.nodes.GetNode(ctx, nodeID)
	result, err := service.nodes.SetNodeMediaFromReader(ctx, nodeID, fileName, declaredMIME, source)
	if err != nil {
		return node.ImportNodeMediaResult{}, err
	}
	if beforeErr == nil && before.CurrentAssetID != "" {
		service.recordContentChange(before, result.Node)
	}
	return result, nil
}

func (service *Service) FillEmptyNodeFromAsset(ctx context.Context, nodeID, assetID string) (node.Node, error) {
	before, beforeErr := service.nodes.GetNode(ctx, nodeID)
	after, err := service.nodes.FillEmptyNodeFromAsset(ctx, nodeID, assetID)
	if err != nil {
		return node.Node{}, err
	}
	if beforeErr == nil {
		service.recordContentChange(before, after)
	}
	return after, nil
}

func (service *Service) FillEmptyNodeFromLibraryItem(ctx context.Context, nodeID, itemID string) (node.Node, error) {
	before, beforeErr := service.nodes.GetNode(ctx, nodeID)
	after, err := service.nodes.FillEmptyNodeFromLibraryItem(ctx, nodeID, itemID)
	if err != nil {
		return node.Node{}, err
	}
	if beforeErr == nil {
		service.recordContentChange(before, after)
	}
	return after, nil
}

func (service *Service) FillEmptyTextNode(ctx context.Context, nodeID, body string) (node.Node, error) {
	before, beforeErr := service.nodes.GetNode(ctx, nodeID)
	after, err := service.nodes.FillEmptyTextNode(ctx, nodeID, body)
	if err != nil {
		return node.Node{}, err
	}
	if beforeErr == nil {
		service.recordContentChange(before, after)
	}
	return after, nil
}

func (service *Service) FillEmptyTextNodeFromLibraryItem(ctx context.Context, nodeID, itemID string) (node.Node, error) {
	before, beforeErr := service.nodes.GetNode(ctx, nodeID)
	after, err := service.nodes.FillEmptyTextNodeFromLibraryItem(ctx, nodeID, itemID)
	if err != nil {
		return node.Node{}, err
	}
	if beforeErr == nil {
		service.recordContentChange(before, after)
	}
	return after, nil
}

func (service *Service) recordContentChange(before, after node.Node) {
	nameChanged := before.Name != after.Name || before.NameIsAuto != after.NameIsAuto
	if before.CurrentAssetID == after.CurrentAssetID &&
		before.SelectedVersionID == after.SelectedVersionID &&
		before.TypeLocked == after.TypeLocked &&
		!nameChanged {
		return
	}
	service.push(before.ProjectID, nodeContentCommand{
		nodeID: before.ID,
		restore: node.NodeContentRestore{
			AssetID:           before.CurrentAssetID,
			SelectedVersionID: before.SelectedVersionID,
			TypeLocked:        before.TypeLocked,
			RestoreName:       nameChanged,
			Name:              before.Name,
			NameIsAuto:        before.NameIsAuto,
		},
	})
}

func (service *Service) UpdateTextNodeBody(ctx context.Context, id, body string) (node.Node, error) {
	before, beforeErr := service.nodes.GetNode(ctx, id)
	after, err := service.nodes.UpdateTextNodeBody(ctx, id, body)
	if err != nil {
		return node.Node{}, err
	}
	if beforeErr == nil && (before.CurrentAssetID == "" || before.TextBody != after.TextBody || before.SelectedVersionID != after.SelectedVersionID) {
		service.push(before.ProjectID, textBodyCommand{
			nodeID:                id,
			prevAssetID:           before.CurrentAssetID,
			prevSelectedVersionID: before.SelectedVersionID,
			prevTypeLocked:        before.TypeLocked,
			prevTextBody:          before.TextBody,
		})
	}
	return after, nil
}

func (service *Service) RenameNode(ctx context.Context, nodeID, name string) (node.Node, error) {
	before, beforeErr := service.nodes.GetNode(ctx, nodeID)
	after, err := service.nodes.RenameNode(ctx, nodeID, name)
	if err != nil {
		return node.Node{}, err
	}
	if beforeErr == nil && (before.Name != after.Name || before.NameIsAuto != after.NameIsAuto) {
		service.push(before.ProjectID, renameNodeCommand{
			nodeID:         nodeID,
			prevName:       before.Name,
			prevNameIsAuto: before.NameIsAuto,
		})
	}
	return after, nil
}

func (service *Service) ChangeNodeType(ctx context.Context, id, kind string) (node.Node, error) {
	before, beforeErr := service.nodes.GetNode(ctx, id)
	beforeDraft, draftErr := service.nodes.GetNodeDraft(ctx, id)
	after, err := service.nodes.ChangeNodeType(ctx, id, kind)
	if err != nil {
		return node.Node{}, err
	}
	if beforeErr == nil && before.Type != after.Type {
		var inverseConfig *node.NodeConfigPatch
		if draftErr == nil {
			if afterDraft, err := service.nodes.GetNodeDraft(ctx, id); err == nil {
				if patch, changed := buildConfigInversePatch(beforeDraft, afterDraft); changed {
					inverseConfig = &patch
				}
			}
		}
		service.push(before.ProjectID, changeNodeTypeCommand{
			nodeID:         id,
			prevType:       before.Type,
			prevName:       before.Name,
			prevNameIsAuto: before.NameIsAuto,
			inverseConfig:  inverseConfig,
		})
	}
	return after, nil
}

func isPromptOnlyConfigPatch(patch node.NodeConfigPatch) bool {
	return patch.Prompt != nil &&
		patch.ProviderID == nil &&
		patch.ModelID == nil &&
		patch.InputMode == nil &&
		len(patch.Params) == 0 &&
		len(patch.DeleteParamKeys) == 0 &&
		patch.References == nil
}

func (service *Service) UpdateNodeConfig(ctx context.Context, nodeID string, patch node.NodeConfigPatch) (node.NodeDraft, error) {
	// 纯提示词键入由前端 PromptEditor 独立文本历史管理，不污染结构化配置/画布撤销栈
	if isPromptOnlyConfigPatch(patch) {
		return service.nodes.UpdateNodeConfig(ctx, nodeID, patch)
	}
	projectID, beforeConfig, captured := service.captureNodeConfigBefore(ctx, nodeID)
	afterConfig, err := service.nodes.UpdateNodeConfig(ctx, nodeID, patch)
	if err != nil {
		return node.NodeDraft{}, err
	}
	if captured {
		service.recordNodeConfigChange(projectID, nodeID, beforeConfig, afterConfig)
	}
	return afterConfig, nil
}

func (service *Service) SaveNodeDraft(ctx context.Context, nodeID string, draft node.NodeDraft) (node.NodeDraft, error) {
	projectID, beforeConfig, captured := service.captureNodeConfigBefore(ctx, nodeID)
	afterConfig, err := service.nodes.SaveNodeDraft(ctx, nodeID, draft)
	if err != nil {
		return node.NodeDraft{}, err
	}
	if captured {
		service.recordNodeConfigChange(projectID, nodeID, beforeConfig, afterConfig)
	}
	return afterConfig, nil
}

func (service *Service) ApplySavedPrompt(ctx context.Context, nodeID string, expectedRevision int, savedPromptID string) (node.NodeDraft, error) {
	projectID, beforeConfig, captured := service.captureNodeConfigBefore(ctx, nodeID)
	afterConfig, err := service.nodes.ApplySavedPrompt(ctx, nodeID, expectedRevision, savedPromptID)
	if err != nil {
		return node.NodeDraft{}, err
	}
	if captured {
		service.recordNodeConfigChange(projectID, nodeID, beforeConfig, afterConfig)
	}
	return afterConfig, nil
}

func (service *Service) AddDraftLibraryReference(ctx context.Context, nodeID string, expectedRevision int, itemID, role string) (node.NodeDraft, error) {
	projectID, beforeConfig, captured := service.captureNodeConfigBefore(ctx, nodeID)
	afterConfig, err := service.nodes.AddDraftLibraryReference(ctx, nodeID, expectedRevision, itemID, role)
	if err != nil {
		return node.NodeDraft{}, err
	}
	if captured {
		service.recordNodeConfigChange(projectID, nodeID, beforeConfig, afterConfig)
	}
	return afterConfig, nil
}

func (service *Service) ApplyVersionConfigToDraft(ctx context.Context, nodeID, versionID string, expectedRevision int) (node.ApplyVersionConfigResult, error) {
	projectID, beforeConfig, captured := service.captureNodeConfigBefore(ctx, nodeID)
	result, err := service.nodes.ApplyVersionConfigToDraft(ctx, nodeID, versionID, expectedRevision)
	if err != nil {
		return node.ApplyVersionConfigResult{}, err
	}
	if captured {
		service.recordNodeConfigChange(projectID, nodeID, beforeConfig, result.Draft)
	}
	return result, nil
}

func (service *Service) SetDraftAsset(ctx context.Context, nodeID, slot, assetID string) error {
	projectID, beforeConfig, captured := service.captureNodeConfigBefore(ctx, nodeID)
	if err := service.nodes.SetDraftAsset(ctx, nodeID, slot, assetID); err != nil {
		return err
	}
	if captured {
		if afterConfig, err := service.nodes.GetNodeDraft(ctx, nodeID); err == nil {
			service.recordNodeConfigChange(projectID, nodeID, beforeConfig, afterConfig)
		}
	}
	return nil
}

func (service *Service) SelectNodeVersion(ctx context.Context, nodeID, versionID string) (node.Node, error) {
	before, beforeErr := service.nodes.GetNode(ctx, nodeID)
	after, err := service.nodes.SelectNodeVersion(ctx, nodeID, versionID)
	if err != nil {
		return node.Node{}, err
	}
	if beforeErr == nil && (before.CurrentAssetID != after.CurrentAssetID || before.SelectedVersionID != after.SelectedVersionID) {
		service.push(before.ProjectID, selectVersionCommand{
			nodeID: nodeID,
			restore: node.NodeContentRestore{
				AssetID:           before.CurrentAssetID,
				SelectedVersionID: before.SelectedVersionID,
				TypeLocked:        before.TypeLocked,
			},
		})
	}
	return after, nil
}

func (service *Service) SelectNodeVersionWithConfig(ctx context.Context, nodeID, versionID string, applyConfig bool) (node.SelectVersionResult, error) {
	before, beforeErr := service.nodes.GetNode(ctx, nodeID)
	var (
		beforeDraft node.NodeDraft
		draftErr    error
	)
	if applyConfig {
		beforeDraft, draftErr = service.nodes.GetNodeDraft(ctx, nodeID)
	}
	result, err := service.nodes.SelectNodeVersionWithConfig(ctx, nodeID, versionID, applyConfig)
	if err != nil {
		return node.SelectVersionResult{}, err
	}
	if beforeErr != nil {
		return result, nil
	}
	var (
		inverseConfig         *node.NodeConfigPatch
		expectedDraftRevision int
	)
	if applyConfig && draftErr == nil && result.ApplyResult != nil {
		if patch, changed := buildConfigInversePatch(beforeDraft, result.ApplyResult.Draft); changed {
			inverseConfig = &patch
			expectedDraftRevision = result.ApplyResult.Draft.Revision
		}
	}
	contentChanged := before.CurrentAssetID != result.Node.CurrentAssetID || before.SelectedVersionID != result.Node.SelectedVersionID
	if contentChanged || inverseConfig != nil {
		service.push(before.ProjectID, selectVersionCommand{
			nodeID: nodeID,
			restore: node.NodeContentRestore{
				AssetID:           before.CurrentAssetID,
				SelectedVersionID: before.SelectedVersionID,
				TypeLocked:        before.TypeLocked,
			},
			inverseConfig:         inverseConfig,
			expectedDraftRevision: expectedDraftRevision,
		})
	}
	return result, nil
}

func (service *Service) captureNodeConfigBefore(ctx context.Context, nodeID string) (string, node.NodeDraft, bool) {
	record, err := service.nodes.GetNode(ctx, nodeID)
	if err != nil {
		return "", node.NodeDraft{}, false
	}
	config, err := service.nodes.GetNodeDraft(ctx, nodeID)
	if err != nil {
		return "", node.NodeDraft{}, false
	}
	return record.ProjectID, config, true
}

func (service *Service) recordNodeConfigChange(projectID, nodeID string, before, after node.NodeDraft) {
	if inverse, changed := buildConfigInversePatch(before, after); changed {
		service.pushNodeConfig(projectID, nodeID, editConfigCommand{nodeID: nodeID, patch: inverse})
	}
}

func buildConfigInversePatch(before, after node.NodeDraft) (node.NodeConfigPatch, bool) {
	var patch node.NodeConfigPatch
	changed := false

	if before.ProviderID != after.ProviderID {
		value := before.ProviderID
		patch.ProviderID = &value
		changed = true
	}
	if before.ModelID != after.ModelID {
		value := before.ModelID
		patch.ModelID = &value
		changed = true
	}
	if before.InputMode != after.InputMode {
		value := before.InputMode
		patch.InputMode = &value
		changed = true
	}
	if before.Prompt != after.Prompt {
		value := before.Prompt
		patch.Prompt = &value
		changed = true
	}

	restoreParams := map[string]string{}
	for key, beforeVal := range before.Params {
		if afterVal, exists := after.Params[key]; !exists || afterVal != beforeVal {
			restoreParams[key] = beforeVal
		}
	}
	var deleteKeys []string
	for key := range after.Params {
		if _, exists := before.Params[key]; !exists {
			deleteKeys = append(deleteKeys, key)
		}
	}
	if len(restoreParams) > 0 {
		patch.Params = restoreParams
		changed = true
	}
	if len(deleteKeys) > 0 {
		slices.Sort(deleteKeys)
		patch.DeleteParamKeys = deleteKeys
		changed = true
	}

	beforeRefs := canonicalReferenceSlots(before.References)
	afterRefs := canonicalReferenceSlots(after.References)
	if !slices.Equal(beforeRefs, afterRefs) {
		patch.References = &beforeRefs
		changed = true
	}

	return patch, changed
}

func canonicalReferenceSlots(slots []node.ReferenceSlot) []node.ReferenceSlot {
	out := make([]node.ReferenceSlot, len(slots))
	for index, slot := range slots {
		slot.Media = nil
		if slot.Kind == "node_reference" {
			slot.AssetID = ""
		}
		out[index] = slot
	}
	return out
}
