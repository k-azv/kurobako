package undo

import (
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"slices"
	"strings"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/project"
)

type moveNodesCommand struct {
	projectID string
	previous  []project.Position
}

func (moveNodesCommand) kind() string  { return KindMoveNodes }
func (moveNodesCommand) label() string { return "移动节点" }
func (cmd moveNodesCommand) undo(ctx context.Context, service *Service) (undoOutcome, error) {
	if err := service.projects.UpdateNodePositions(ctx, cmd.projectID, cmd.previous); err != nil {
		return undoOutcome{}, err
	}
	return undoOutcome{applied: true}, nil
}

type createNodeCommand struct {
	projectID string
	nodeID    string
}

func (createNodeCommand) kind() string  { return KindCreateNode }
func (createNodeCommand) label() string { return "创建节点" }
func (cmd createNodeCommand) undo(ctx context.Context, service *Service) (undoOutcome, error) {
	deleted, err := service.projects.DeleteCreatedCanvasNode(ctx, cmd.projectID, cmd.nodeID)
	if err != nil {
		return undoOutcome{}, err
	}
	if !deleted {
		return undoOutcome{applied: false, notice: "节点已有生成成果，已跳过撤销创建"}, nil
	}
	return undoOutcome{applied: true}, nil
}

type deleteSelectionCommand struct {
	projectID string
	snapshot  project.RestoreCanvasSnapshot
}

func (deleteSelectionCommand) kind() string  { return KindDeleteSelection }
func (deleteSelectionCommand) label() string { return "删除画布元素" }
func (cmd deleteSelectionCommand) undo(ctx context.Context, service *Service) (undoOutcome, error) {
	result, err := service.projects.RestoreCanvasNodes(ctx, cmd.projectID, cmd.snapshot)
	if err != nil {
		return undoOutcome{}, err
	}
	return undoOutcome{applied: true, notice: formatRestoreSkipNotice(result)}, nil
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
func (cmd addReferenceCommand) undo(ctx context.Context, service *Service) (undoOutcome, error) {
	if err := service.nodes.RemoveNodeReference(ctx, cmd.sourceID, cmd.targetID); err != nil {
		return undoOutcome{}, err
	}
	return undoOutcome{applied: true}, nil
}

type addReferencesCommand struct {
	sourceIDs []string
	targetID  string
}

func (addReferencesCommand) kind() string  { return KindAddReferences }
func (addReferencesCommand) label() string { return "添加连线" }
func (cmd addReferencesCommand) undo(ctx context.Context, service *Service) (undoOutcome, error) {
	if err := service.nodes.RemoveNodeReferences(ctx, cmd.sourceIDs, cmd.targetID); err != nil {
		return undoOutcome{}, err
	}
	return undoOutcome{applied: true}, nil
}

type removeReferenceCommand struct {
	ref node.DeletedReferenceSnapshot
}

func (removeReferenceCommand) kind() string  { return KindRemoveReference }
func (removeReferenceCommand) label() string { return "移除连线" }
func (cmd removeReferenceCommand) undo(ctx context.Context, service *Service) (undoOutcome, error) {
	if err := service.nodes.RestoreNodeReference(ctx, cmd.ref); err != nil {
		return undoOutcome{}, err
	}
	return undoOutcome{applied: true}, nil
}

type nodeContentCommand struct {
	nodeID  string
	restore node.NodeContentRestore
}

func (nodeContentCommand) kind() string  { return KindNodeContent }
func (nodeContentCommand) label() string { return "替换节点内容" }
func (cmd nodeContentCommand) undo(ctx context.Context, service *Service) (undoOutcome, error) {
	_, err := service.nodes.RestoreNodeContent(ctx, cmd.nodeID, cmd.restore)
	if errors.Is(err, node.ErrUndoTargetChanged) {
		return undoOutcome{applied: false, notice: "节点当前内容已更新，已跳过本次撤销"}, nil
	}
	if err != nil {
		return undoOutcome{}, err
	}
	return undoOutcome{applied: true}, nil
}

type textBodyCommand struct {
	nodeID  string
	restore node.TextBodyRestore
}

func (textBodyCommand) kind() string  { return KindTextBody }
func (textBodyCommand) label() string { return "编辑文本内容" }
func (cmd textBodyCommand) undo(ctx context.Context, service *Service) (undoOutcome, error) {
	_, err := service.nodes.RestoreTextNodeBody(ctx, cmd.nodeID, cmd.restore)
	if errors.Is(err, node.ErrUndoTargetChanged) {
		return undoOutcome{applied: false, notice: "文本内容已更新，已跳过本次撤销"}, nil
	}
	if err != nil {
		return undoOutcome{}, err
	}
	return undoOutcome{applied: true}, nil
}

type editConfigCommand struct {
	nodeID string
	patch  node.NodeConfigPatch
}

func (editConfigCommand) kind() string  { return KindEditConfig }
func (editConfigCommand) label() string { return "编辑节点配置" }
func (cmd editConfigCommand) undo(ctx context.Context, service *Service) (undoOutcome, error) {
	_, applied, err := service.nodes.RestoreNodeConfigFieldsChecked(ctx, cmd.nodeID, cmd.patch)
	if errors.Is(err, node.ErrUndoTargetChanged) {
		return undoOutcome{applied: false, notice: "节点类型已变更，已跳过本次配置撤销"}, nil
	}
	if err != nil {
		return undoOutcome{}, err
	}
	if !applied {
		if cmd.patch.ExpectedPrompt != nil {
			return undoOutcome{applied: false, notice: "提示词已被后续编辑，已跳过恢复"}, nil
		}
		return undoOutcome{applied: false, notice: "配置已与目标一致或已被后续编辑，已跳过恢复"}, nil
	}
	return undoOutcome{applied: true}, nil
}

type selectVersionCommand struct {
	nodeID              string
	restore             node.NodeContentRestore
	inverseConfig       *node.NodeConfigPatch
	expectedAfterConfig *node.NodeConfig
}

func (selectVersionCommand) kind() string  { return KindSelectVersion }
func (selectVersionCommand) label() string { return "切换版本" }
func (cmd selectVersionCommand) undo(ctx context.Context, service *Service) (undoOutcome, error) {
	result, err := service.nodes.RestoreNodeVersionAndConfig(ctx, cmd.nodeID, node.RestoreVersionAndConfigRequest{
		Content:             cmd.restore,
		InverseConfig:       cmd.inverseConfig,
		ExpectedAfterConfig: cmd.expectedAfterConfig,
	})
	if errors.Is(err, node.ErrUndoTargetChanged) {
		return undoOutcome{applied: false, notice: "节点当前内容已更新，已跳过本次版本撤销"}, nil
	}
	if err != nil {
		return undoOutcome{}, err
	}
	if result.ConfigSkipped {
		return undoOutcome{applied: true, notice: "当前配置已被后续编辑，仅恢复节点版本"}, nil
	}
	return undoOutcome{applied: true}, nil
}

type renameNodeCommand struct {
	nodeID         string
	prevName       string
	prevNameIsAuto bool
}

func (renameNodeCommand) kind() string  { return KindRenameNode }
func (renameNodeCommand) label() string { return "重命名节点" }
func (cmd renameNodeCommand) undo(ctx context.Context, service *Service) (undoOutcome, error) {
	if _, err := service.nodes.RestoreNodeName(ctx, cmd.nodeID, cmd.prevName, cmd.prevNameIsAuto); err != nil {
		return undoOutcome{}, err
	}
	return undoOutcome{applied: true}, nil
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
func (cmd changeNodeTypeCommand) undo(ctx context.Context, service *Service) (undoOutcome, error) {
	if _, err := service.nodes.RestoreNodeType(
		ctx, cmd.nodeID, cmd.prevType, cmd.prevName, cmd.prevNameIsAuto, cmd.inverseConfig,
	); err != nil {
		return undoOutcome{}, err
	}
	return undoOutcome{applied: true}, nil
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
	projectID, added, err := service.nodes.AddNodeReferenceCaptured(ctx, sourceID, targetID)
	if err != nil {
		return err
	}
	if added {
		service.push(projectID, addReferenceCommand{sourceID: sourceID, targetID: targetID})
	}
	return nil
}

func (service *Service) AddPickerNodeReference(ctx context.Context, sourceID, targetID string) error {
	projectID, added, err := service.nodes.AddPickerNodeReferenceCaptured(ctx, sourceID, targetID)
	if err != nil {
		return err
	}
	if added {
		service.push(projectID, addReferenceCommand{sourceID: sourceID, targetID: targetID})
	}
	return nil
}

func (service *Service) AddNodeReferences(ctx context.Context, sourceIDs []string, targetID string) error {
	projectID, added, err := service.nodes.AddNodeReferencesCaptured(ctx, sourceIDs, targetID)
	if err != nil {
		return err
	}
	if len(added) > 0 {
		service.push(projectID, addReferencesCommand{sourceIDs: added, targetID: targetID})
	}
	return nil
}

func (service *Service) RemoveNodeReference(ctx context.Context, sourceID, targetID string) error {
	projectID, removedRef, removed, err := service.nodes.RemoveNodeReferenceCaptured(ctx, sourceID, targetID)
	if err != nil {
		return err
	}
	if removed {
		service.push(projectID, removeReferenceCommand{ref: removedRef})
	}
	return nil
}

func (service *Service) SetNodeContent(ctx context.Context, id, assetID string) (node.Node, error) {
	after, before, err := service.nodes.SetNodeContentCaptured(ctx, id, assetID)
	if err != nil {
		return node.Node{}, err
	}
	// 空媒体节点首填不压入替换撤销栈，仅当设置前已有内容时记录可撤销的显式替换
	if before.AssetID != "" {
		service.recordContentChange(before, after)
	}
	return after, nil
}

func (service *Service) SetNodeMediaFromFile(ctx context.Context, nodeID, sourcePath string) (node.ImportNodeMediaResult, error) {
	result, before, err := service.nodes.SetNodeMediaFromFileCaptured(ctx, nodeID, sourcePath)
	if err != nil {
		return node.ImportNodeMediaResult{}, err
	}
	if before.AssetID != "" {
		service.recordContentChange(before, result.Node)
	}
	return result, nil
}

func (service *Service) SetNodeMediaFromReader(
	ctx context.Context, nodeID, fileName, declaredMIME string, source io.Reader,
) (node.ImportNodeMediaResult, error) {
	result, before, err := service.nodes.SetNodeMediaFromReaderCaptured(ctx, nodeID, fileName, declaredMIME, source)
	if err != nil {
		return node.ImportNodeMediaResult{}, err
	}
	if before.AssetID != "" {
		service.recordContentChange(before, result.Node)
	}
	return result, nil
}

func (service *Service) FillEmptyTextNode(ctx context.Context, nodeID, body string) (node.Node, error) {
	before, beforeErr := service.nodes.GetNode(ctx, nodeID)
	after, err := service.nodes.FillEmptyTextNode(ctx, nodeID, body)
	if err != nil {
		return node.Node{}, err
	}
	if beforeErr == nil {
		service.push(before.ProjectID, textBodyCommand{
			nodeID: nodeID,
			restore: node.TextBodyRestore{
				PrevAssetID:               before.CurrentAssetID,
				PrevSelectedVersionID:     before.SelectedVersionID,
				PrevTypeLocked:            before.TypeLocked,
				PrevTextBody:              before.TextBody,
				CheckExpectedCurrent:      true,
				ExpectedAssetID:           after.CurrentAssetID,
				ExpectedSelectedVersionID: after.SelectedVersionID,
				ExpectedTextBody:          after.TextBody,
			},
		})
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
		service.recordContentChange(node.NodeContentSnapshot{
			ProjectID:         before.ProjectID,
			NodeID:            before.ID,
			NodeType:          before.Type,
			AssetID:           before.CurrentAssetID,
			SelectedVersionID: before.SelectedVersionID,
			TypeLocked:        before.TypeLocked,
			Name:              before.Name,
			NameIsAuto:        before.NameIsAuto,
			TextBody:          before.TextBody,
		}, after)
	}
	return after, nil
}

func (service *Service) recordContentChange(before node.NodeContentSnapshot, after node.Node) {
	nameChanged := before.Name != after.Name || before.NameIsAuto != after.NameIsAuto
	if before.AssetID == after.CurrentAssetID &&
		before.SelectedVersionID == after.SelectedVersionID &&
		before.TypeLocked == after.TypeLocked &&
		!nameChanged {
		return
	}
	service.push(before.ProjectID, nodeContentCommand{
		nodeID: before.NodeID,
		restore: node.NodeContentRestore{
			AssetID:                   before.AssetID,
			SelectedVersionID:         before.SelectedVersionID,
			TypeLocked:                before.TypeLocked,
			RestoreName:               nameChanged,
			Name:                      before.Name,
			NameIsAuto:                before.NameIsAuto,
			CheckExpectedCurrent:      true,
			ExpectedAssetID:           after.CurrentAssetID,
			ExpectedSelectedVersionID: after.SelectedVersionID,
		},
	})
}

func (service *Service) UpdateTextNodeBody(ctx context.Context, id, body string) (node.Node, error) {
	after, before, err := service.nodes.UpdateTextNodeBodyCaptured(ctx, id, body)
	if err != nil {
		return node.Node{}, err
	}
	if before.AssetID == "" || before.TextBody != after.TextBody || before.SelectedVersionID != after.SelectedVersionID {
		service.push(before.ProjectID, textBodyCommand{
			nodeID: id,
			restore: node.TextBodyRestore{
				PrevAssetID:               before.AssetID,
				PrevSelectedVersionID:     before.SelectedVersionID,
				PrevTypeLocked:            before.TypeLocked,
				PrevTextBody:              before.TextBody,
				CheckExpectedCurrent:      true,
				ExpectedAssetID:           after.CurrentAssetID,
				ExpectedSelectedVersionID: after.SelectedVersionID,
				ExpectedTextBody:          after.TextBody,
			},
		})
	}
	return after, nil
}

func (service *Service) RenameNode(ctx context.Context, nodeID, name string) (node.Node, error) {
	after, before, err := service.nodes.RenameNodeCaptured(ctx, nodeID, name)
	if err != nil {
		return node.Node{}, err
	}
	if before.Name != after.Name || before.NameIsAuto != after.NameIsAuto {
		service.push(before.ProjectID, renameNodeCommand{
			nodeID:         nodeID,
			prevName:       before.Name,
			prevNameIsAuto: before.NameIsAuto,
		})
	}
	return after, nil
}

func (service *Service) ChangeNodeType(ctx context.Context, id, kind string) (node.Node, error) {
	after, before, transition, err := service.nodes.ChangeNodeTypeCaptured(ctx, id, kind)
	if err != nil {
		return node.Node{}, err
	}
	if before.NodeType != after.Type {
		// 类型变更会重置节点配置，清空该节点旧类型的配置撤销项，防止旧模型被撤销写回新类型节点
		service.clearNodeConfig(before.ProjectID, id)
		var inverseConfig *node.NodeConfigPatch
		if transition != nil {
			if patch, changed := buildConfigInversePatch(transition.NodeType, transition.Before, transition.After); changed {
				inverseConfig = &patch
			}
		}
		service.push(before.ProjectID, changeNodeTypeCommand{
			nodeID:         id,
			prevType:       before.NodeType,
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
		len(patch.ParamStash) == 0 &&
		len(patch.DeleteStashKeys) == 0 &&
		patch.References == nil
}

func (service *Service) UpdateNodeConfig(ctx context.Context, nodeID string, patch node.NodeConfigPatch) (node.NodeConfig, error) {
	// 纯提示词键入由前端 PromptEditor 独立文本历史管理，不污染结构化配置/画布撤销栈
	if isPromptOnlyConfigPatch(patch) {
		return service.nodes.UpdateNodeConfig(ctx, nodeID, patch)
	}
	afterConfig, transition, err := service.nodes.UpdateNodeConfigWithTransition(ctx, nodeID, patch)
	if err != nil {
		return node.NodeConfig{}, err
	}
	service.recordNodeConfigTransition(nodeID, transition)
	return afterConfig, nil
}

func (service *Service) SaveNodeConfig(ctx context.Context, nodeID string, config node.NodeConfig) (node.NodeConfig, error) {
	afterConfig, transition, err := service.nodes.SaveNodeConfigWithTransition(ctx, nodeID, config)
	if err != nil {
		return node.NodeConfig{}, err
	}
	service.recordNodeConfigTransition(nodeID, transition)
	return afterConfig, nil
}

func (service *Service) ApplySavedPrompt(ctx context.Context, nodeID string, expectedRevision int, savedPromptID string) (node.NodeConfig, error) {
	afterConfig, transition, err := service.nodes.ApplySavedPromptWithTransition(ctx, nodeID, expectedRevision, savedPromptID)
	if err != nil {
		return node.NodeConfig{}, err
	}
	if cmdID := service.recordNodeConfigTransition(nodeID, transition); cmdID != "" {
		afterConfig.UndoCommandID = cmdID
		afterConfig.UndoScope = ScopeConfig
	}
	return afterConfig, nil
}

func (service *Service) AddConfigLibraryReference(ctx context.Context, nodeID string, expectedRevision int, itemID, role string) (node.NodeConfig, error) {
	afterConfig, transition, err := service.nodes.AddConfigLibraryReferenceWithTransition(ctx, nodeID, expectedRevision, itemID, role)
	if err != nil {
		return node.NodeConfig{}, err
	}
	service.recordNodeConfigTransition(nodeID, transition)
	return afterConfig, nil
}

func (service *Service) ApplyVersionConfig(ctx context.Context, nodeID, versionID string, expectedRevision int, expectedSelectedVersionID string) (node.ApplyVersionConfigResult, error) {
	result, transition, err := service.nodes.ApplyVersionConfigWithTransition(ctx, nodeID, versionID, expectedRevision, expectedSelectedVersionID)
	if err != nil {
		return node.ApplyVersionConfigResult{}, err
	}
	if cmdID := service.recordNodeConfigTransition(nodeID, transition); cmdID != "" {
		result.UndoCommandID = cmdID
		result.UndoScope = ScopeConfig
	}
	return result, nil
}

func (service *Service) SetConfigAsset(ctx context.Context, nodeID, slot, assetID string) error {
	transition, err := service.nodes.SetConfigAssetWithTransition(ctx, nodeID, slot, assetID)
	if err != nil {
		return err
	}
	service.recordNodeConfigTransition(nodeID, transition)
	return nil
}

func (service *Service) SelectNodeVersion(ctx context.Context, nodeID, versionID string) (node.Node, error) {
	after, before, err := service.nodes.SelectNodeVersionCaptured(ctx, nodeID, versionID)
	if err != nil {
		return node.Node{}, err
	}
	if before.AssetID != after.CurrentAssetID || before.SelectedVersionID != after.SelectedVersionID {
		service.push(before.ProjectID, selectVersionCommand{
			nodeID: nodeID,
			restore: node.NodeContentRestore{
				AssetID:                   before.AssetID,
				SelectedVersionID:         before.SelectedVersionID,
				TypeLocked:                before.TypeLocked,
				CheckExpectedCurrent:      true,
				ExpectedAssetID:           after.CurrentAssetID,
				ExpectedSelectedVersionID: after.SelectedVersionID,
			},
		})
	}
	return after, nil
}

func (service *Service) SelectNodeVersionWithConfig(ctx context.Context, nodeID, versionID string, applyConfig bool, expectedConfigRevision int, expectedWireSignature string) (node.SelectVersionResult, error) {
	result, before, transition, err := service.nodes.SelectNodeVersionWithConfigCaptured(ctx, nodeID, versionID, applyConfig, expectedConfigRevision, expectedWireSignature)
	if err != nil {
		return node.SelectVersionResult{}, err
	}
	var (
		inverseConfig       *node.NodeConfigPatch
		expectedAfterConfig *node.NodeConfig
	)
	if applyConfig && transition != nil {
		if patch, changed := buildConfigInversePatch(transition.NodeType, transition.Before, transition.After); changed {
			inverseConfig = &patch
			afterCopy := transition.After
			expectedAfterConfig = &afterCopy
		}
	}
	contentChanged := before.AssetID != result.Node.CurrentAssetID || before.SelectedVersionID != result.Node.SelectedVersionID
	if contentChanged || inverseConfig != nil {
		cmdID := service.push(before.ProjectID, selectVersionCommand{
			nodeID: nodeID,
			restore: node.NodeContentRestore{
				AssetID:                   before.AssetID,
				SelectedVersionID:         before.SelectedVersionID,
				TypeLocked:                before.TypeLocked,
				CheckExpectedCurrent:      true,
				ExpectedAssetID:           result.Node.CurrentAssetID,
				ExpectedSelectedVersionID: result.Node.SelectedVersionID,
			},
			inverseConfig:       inverseConfig,
			expectedAfterConfig: expectedAfterConfig,
		})
		result.UndoCommandID = cmdID
		result.UndoScope = ScopeCanvas
	}
	return result, nil
}

func (service *Service) recordNodeConfigTransition(nodeID string, transition node.NodeConfigTransition) string {
	if transition.ProjectID == "" {
		return ""
	}
	if inverse, changed := buildConfigInversePatch(transition.NodeType, transition.Before, transition.After); changed {
		return service.pushNodeConfig(transition.ProjectID, nodeID, transition.After.Revision, editConfigCommand{
			nodeID: nodeID,
			patch:  inverse,
		})
	}
	return ""
}

func buildConfigInversePatch(nodeType string, before, after node.NodeConfig) (node.NodeConfigPatch, bool) {
	patch := node.NodeConfigPatch{
		ExpectedNodeType: nodeType,
	}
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
	if !generation.PromptTokensEqual(before.Prompt, after.Prompt) {
		prevValue := generation.ClonePromptTokens(before.Prompt)
		afterValue := generation.ClonePromptTokens(after.Prompt)
		patch.Prompt = &prevValue
		patch.ExpectedPrompt = &afterValue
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

	restoreStash := map[string]map[string]string{}
	for key, beforeEntry := range before.ParamStash {
		if afterEntry, exists := after.ParamStash[key]; !exists || !maps.Equal(beforeEntry, afterEntry) {
			cloned := make(map[string]string, len(beforeEntry))
			for k, v := range beforeEntry {
				cloned[k] = v
			}
			restoreStash[key] = cloned
		}
	}
	var deleteStashKeys []string
	for key := range after.ParamStash {
		if _, exists := before.ParamStash[key]; !exists {
			deleteStashKeys = append(deleteStashKeys, key)
		}
	}
	if len(restoreStash) > 0 {
		patch.ParamStash = restoreStash
		changed = true
	}
	if len(deleteStashKeys) > 0 {
		slices.Sort(deleteStashKeys)
		patch.DeleteStashKeys = deleteStashKeys
		changed = true
	}

	beforeRefs := canonicalReferenceSlots(before.References)
	afterRefs := canonicalReferenceSlots(after.References)
	if !slices.Equal(beforeRefs, afterRefs) {
		patch.ReferenceRestore = &node.ReferenceRestorePatch{
			Before: beforeRefs,
			After:  afterRefs,
		}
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
