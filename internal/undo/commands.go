package undo

import (
	"context"
	"errors"
	"io"
	"slices"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
)

type moveNodesCommand struct {
	projectID   string
	positions   []project.Position
	groupID     string
	groupZIndex int
	hasGroup    bool
}

func (moveNodesCommand) kind() string { return KindMoveNodes }
func (cmd moveNodesCommand) apply(ctx context.Context, service *Service) (applyOutcome, error) {
	if cmd.hasGroup {
		beforeGroupZ, groupZChanged, beforePos, _, err := service.projects.MoveCanvasGroupCaptured(
			ctx, cmd.projectID, cmd.groupID, cmd.groupZIndex, cmd.positions,
		)
		if errors.Is(err, project.ErrCanvasGroupNotFound) {
			return applyOutcome{applied: false, noticeCode: NoticeTargetsUnavailableSkipped}, nil
		}
		if err != nil {
			return applyOutcome{}, err
		}
		if !groupZChanged && len(beforePos) == 0 {
			return applyOutcome{applied: false, noticeCode: NoticeTargetsUnavailableSkipped}, nil
		}
		return applyOutcome{
			applied:       true,
			targetGroupID: cmd.groupID,
			inverse: moveNodesCommand{
				projectID:   cmd.projectID,
				positions:   beforePos,
				groupID:     cmd.groupID,
				groupZIndex: beforeGroupZ,
				hasGroup:    true,
			},
		}, nil
	}
	before, _, err := service.projects.UpdateNodePositionsCaptured(ctx, cmd.projectID, cmd.positions)
	if err != nil {
		return applyOutcome{}, err
	}
	if len(before) == 0 {
		return applyOutcome{applied: false, noticeCode: NoticeTargetsUnavailableSkipped}, nil
	}
	return applyOutcome{
		applied:      true,
		targetNodeID: before[0].ID,
		inverse:      moveNodesCommand{projectID: cmd.projectID, positions: before},
	}, nil
}

type resizeNodeCommand struct {
	projectID string
	layout    project.NodeLayoutUpdate
}

func (resizeNodeCommand) kind() string { return KindResizeNode }
func (cmd resizeNodeCommand) apply(ctx context.Context, service *Service) (applyOutcome, error) {
	before, _, changed, err := service.projects.RestoreNodeLayoutCaptured(ctx, cmd.projectID, cmd.layout)
	if err != nil {
		return applyOutcome{}, err
	}
	if !changed {
		return applyOutcome{applied: false, noticeCode: NoticeTargetsUnavailableSkipped}, nil
	}
	return applyOutcome{
		applied:      true,
		targetNodeID: cmd.layout.ID,
		opensConfig:  false,
		inverse:      resizeNodeCommand{projectID: cmd.projectID, layout: before},
	}, nil
}

type createNodeCommand struct {
	projectID string
	nodeID    string
}

func (createNodeCommand) kind() string { return KindCreateNode }
func (cmd createNodeCommand) apply(ctx context.Context, service *Service) (applyOutcome, error) {
	snapshot, deleted, err := service.projects.DeleteCreatedCanvasNode(ctx, cmd.projectID, cmd.nodeID)
	if err != nil {
		return applyOutcome{}, err
	}
	if !deleted {
		return applyOutcome{applied: false, noticeCode: NoticeCreateSkippedHasOutputs}, nil
	}
	return applyOutcome{
		applied: true,
		inverse: restoreCreatedNodeCommand{projectID: cmd.projectID, snapshot: snapshot},
	}, nil
}

type restoreCreatedNodeCommand struct {
	projectID string
	snapshot  project.RestoreCanvasSnapshot
}

func (restoreCreatedNodeCommand) kind() string { return KindCreateNode }
func (cmd restoreCreatedNodeCommand) apply(ctx context.Context, service *Service) (applyOutcome, error) {
	result, err := service.projects.RestoreCanvasNodesWithOptions(
		ctx, cmd.projectID, cmd.snapshot, node.RestoreNodesOptions{RequirePrimaryAsset: true},
	)
	if err != nil {
		return applyOutcome{}, err
	}
	if len(result.RestoredNodeIDs) == 0 {
		return applyOutcome{applied: false, noticeCode: NoticeTargetsUnavailableSkipped}, nil
	}
	outcome := restoreNodesOutcome(result)
	outcome.inverse = createNodeCommand{projectID: cmd.projectID, nodeID: result.RestoredNodeIDs[0]}
	return outcome, nil
}

type pasteNodesCommand struct {
	projectID string
	nodeIDs   []string
}

func (pasteNodesCommand) kind() string { return KindPasteNodes }
func (cmd pasteNodesCommand) apply(ctx context.Context, service *Service) (applyOutcome, error) {
	snapshot, skipReason, err := service.projects.DeleteCreatedCanvasNodes(ctx, cmd.projectID, cmd.nodeIDs)
	if err != nil {
		return applyOutcome{}, err
	}
	if skipReason != "" {
		noticeCode := NoticeTargetsUnavailableSkipped
		if skipReason == project.RedoDeleteSkipNewOutputs {
			noticeCode = NoticeCreateSkippedHasOutputs
		}
		return applyOutcome{applied: false, noticeCode: noticeCode}, nil
	}
	return applyOutcome{
		applied: true,
		inverse: restorePastedNodesCommand{projectID: cmd.projectID, snapshot: snapshot},
	}, nil
}

type restorePastedNodesCommand struct {
	projectID string
	snapshot  project.RestoreCanvasSnapshot
}

func (restorePastedNodesCommand) kind() string { return KindPasteNodes }
func (cmd restorePastedNodesCommand) apply(ctx context.Context, service *Service) (applyOutcome, error) {
	result, err := service.projects.RestoreCanvasNodesWithOptions(
		ctx, cmd.projectID, cmd.snapshot, node.RestoreNodesOptions{RequirePrimaryAsset: true},
	)
	if err != nil {
		return applyOutcome{}, err
	}
	if len(result.RestoredNodeIDs) == 0 {
		return applyOutcome{applied: false, noticeCode: NoticeTargetsUnavailableSkipped}, nil
	}
	outcome := restoreNodesOutcome(result)
	outcome.inverse = pasteNodesCommand{projectID: cmd.projectID, nodeIDs: result.RestoredNodeIDs}
	return outcome, nil
}

type deleteSelectionCommand struct {
	projectID string
	snapshot  project.RestoreCanvasSnapshot
}

func (deleteSelectionCommand) kind() string { return KindDeleteSelection }
func (cmd deleteSelectionCommand) apply(ctx context.Context, service *Service) (applyOutcome, error) {
	result, err := service.projects.RestoreCanvasNodesWithOptions(ctx, cmd.projectID, cmd.snapshot, node.RestoreNodesOptions{})
	if err != nil {
		return applyOutcome{}, err
	}
	if len(result.RestoredNodeIDs) == 0 && len(result.RestoredReferences) == 0 {
		noticeCode := NoticeTargetsUnavailableSkipped
		if result.SkippedNodeCount > 0 || result.SkippedAssetCount > 0 ||
			result.SkippedVersionCount > 0 || result.SkippedReferenceCount > 0 {
			noticeCode = NoticeReferenceChangedSkipped
		}
		return applyOutcome{applied: false, noticeCode: noticeCode}, nil
	}
	outcome := restoreNodesOutcome(result)
	outcome.inverse = redoDeleteSelectionCommand{
		projectID: cmd.projectID,
		request: project.RedoDeleteCanvasSelectionRequest{
			Baselines:  result.RestoredBaselines,
			References: result.RestoredReferences,
		},
	}
	return outcome, nil
}

type redoDeleteSelectionCommand struct {
	projectID string
	request   project.RedoDeleteCanvasSelectionRequest
}

func (redoDeleteSelectionCommand) kind() string { return KindDeleteSelection }
func (cmd redoDeleteSelectionCommand) apply(ctx context.Context, service *Service) (applyOutcome, error) {
	result, err := service.projects.RedoDeleteCanvasSelection(ctx, cmd.projectID, cmd.request)
	if err != nil {
		return applyOutcome{}, err
	}
	if !result.Applied {
		noticeCode := NoticeTargetsUnavailableSkipped
		switch result.SkipReason {
		case project.RedoDeleteSkipNewOutputs:
			noticeCode = NoticeDeleteSkippedNewOutputs
		case project.RedoDeleteSkipReferencesChanged:
			noticeCode = NoticeReferenceChangedSkipped
		}
		return applyOutcome{applied: false, noticeCode: noticeCode}, nil
	}
	return applyOutcome{
		applied:      true,
		targetNodeID: result.TargetNodeID,
		inverse:      deleteSelectionCommand{projectID: cmd.projectID, snapshot: result.Snapshot},
	}, nil
}

func (cmd redoDeleteSelectionCommand) rebindTextAsset(rebind textAssetRebind) command {
	baselines := slices.Clone(cmd.request.Baselines)
	matched := false
	for index, baseline := range baselines {
		if baseline.NodeID == rebind.nodeID &&
			baseline.CurrentAssetID == rebind.oldAssetID &&
			baseline.SelectedVersionID == "" {
			baselines[index].CurrentAssetID = rebind.newAssetID
			matched = true
		}
	}
	if !matched {
		return cmd
	}
	cmd.request.Baselines = baselines
	return cmd
}

func restoreNodesOutcome(result project.RestoreCanvasNodesResult) applyOutcome {
	targetNode := ""
	targetGroup := result.TargetGroupID
	if targetGroup == "" {
		if len(result.RestoredNodeIDs) > 0 {
			targetNode = result.RestoredNodeIDs[0]
		} else if len(result.UpdatedNodeIDs) > 0 {
			targetNode = result.UpdatedNodeIDs[0]
		}
	}
	if result.SkippedNodeCount == 0 && result.SkippedAssetCount == 0 &&
		result.SkippedVersionCount == 0 && result.SkippedReferenceCount == 0 {
		return applyOutcome{applied: true, targetNodeID: targetNode, targetGroupID: targetGroup}
	}
	return applyOutcome{
		applied:       true,
		noticeCode:    NoticeRestoredWithSkipped,
		targetNodeID:  targetNode,
		targetGroupID: targetGroup,
		noticeParams: &UndoNoticeParams{
			SkippedNodes:    result.SkippedNodeCount,
			SkippedAssets:   result.SkippedAssetCount,
			SkippedVersions: result.SkippedVersionCount,
			SkippedEdges:    result.SkippedReferenceCount,
		},
	}
}

type addReferenceCommand struct {
	sourceID string
	targetID string
}

func (addReferenceCommand) kind() string { return KindAddReference }
func (cmd addReferenceCommand) apply(ctx context.Context, service *Service) (applyOutcome, error) {
	_, removedRef, removed, err := service.nodes.RemoveNodeReferenceCaptured(ctx, cmd.sourceID, cmd.targetID)
	if err != nil {
		return applyOutcome{}, err
	}
	if !removed {
		return applyOutcome{
			applied: false, noticeCode: NoticeReferenceChangedSkipped, targetNodeID: cmd.targetID,
		}, nil
	}
	return applyOutcome{
		applied:      true,
		targetNodeID: cmd.targetID,
		inverse:      restoreReferenceCommand{opKind: KindAddReference, ref: removedRef},
	}, nil
}

type addReferencesCommand struct {
	sourceIDs []string
	targetID  string
}

func (addReferencesCommand) kind() string { return KindAddReferences }
func (cmd addReferencesCommand) apply(ctx context.Context, service *Service) (applyOutcome, error) {
	_, removedRefs, err := service.nodes.RemoveNodeReferencesCaptured(ctx, cmd.sourceIDs, cmd.targetID)
	if err != nil {
		return applyOutcome{}, err
	}
	if len(removedRefs) == 0 {
		return applyOutcome{
			applied: false, noticeCode: NoticeReferenceChangedSkipped, targetNodeID: cmd.targetID,
		}, nil
	}
	return applyOutcome{
		applied:      true,
		targetNodeID: cmd.targetID,
		inverse:      restoreReferencesCommand{opKind: KindAddReferences, refs: removedRefs},
	}, nil
}

type restoreReferenceCommand struct {
	opKind string
	ref    node.DeletedReferenceSnapshot
}

func (cmd restoreReferenceCommand) kind() string { return cmd.opKind }
func (cmd restoreReferenceCommand) apply(ctx context.Context, service *Service) (applyOutcome, error) {
	restored, applied, err := service.nodes.RestoreNodeReferenceCaptured(ctx, cmd.ref)
	if err != nil {
		return applyOutcome{}, err
	}
	if !applied {
		return applyOutcome{
			applied: false, noticeCode: NoticeReferenceChangedSkipped, targetNodeID: cmd.ref.TargetNodeID,
		}, nil
	}
	return applyOutcome{
		applied:      true,
		targetNodeID: cmd.ref.TargetNodeID,
		inverse:      removeReferenceCommand{opKind: cmd.opKind, ref: restored},
	}, nil
}

type removeReferenceCommand struct {
	opKind string
	ref    node.DeletedReferenceSnapshot
}

func (cmd removeReferenceCommand) kind() string { return cmd.opKind }
func (cmd removeReferenceCommand) apply(ctx context.Context, service *Service) (applyOutcome, error) {
	_, removedRef, removed, err := service.nodes.RemoveNodeReferenceCapturedIfSlotMatches(
		ctx, cmd.ref.SourceNodeID, cmd.ref.TargetNodeID, cmd.ref.SlotID,
	)
	if err != nil {
		return applyOutcome{}, err
	}
	if !removed {
		return applyOutcome{
			applied: false, noticeCode: NoticeReferenceChangedSkipped, targetNodeID: cmd.ref.TargetNodeID,
		}, nil
	}
	return applyOutcome{
		applied:      true,
		targetNodeID: cmd.ref.TargetNodeID,
		inverse:      restoreReferenceCommand{opKind: cmd.opKind, ref: removedRef},
	}, nil
}

type restoreReferencesCommand struct {
	opKind string
	refs   []node.DeletedReferenceSnapshot
}

func (cmd restoreReferencesCommand) kind() string { return cmd.opKind }
func (cmd restoreReferencesCommand) apply(ctx context.Context, service *Service) (applyOutcome, error) {
	targetID := ""
	if len(cmd.refs) > 0 {
		targetID = cmd.refs[0].TargetNodeID
	}
	_, addedSourceIDs, err := service.nodes.RestoreNodeReferences(ctx, cmd.refs)
	if err != nil {
		return applyOutcome{}, err
	}
	if len(addedSourceIDs) == 0 {
		return applyOutcome{
			applied: false, noticeCode: NoticeReferenceChangedSkipped, targetNodeID: targetID,
		}, nil
	}
	return applyOutcome{
		applied:      true,
		targetNodeID: targetID,
		inverse:      removeReferencesCommand{opKind: cmd.opKind, targetID: targetID, sourceIDs: addedSourceIDs},
	}, nil
}

type removeReferencesCommand struct {
	opKind    string
	targetID  string
	sourceIDs []string
}

func (cmd removeReferencesCommand) kind() string { return cmd.opKind }
func (cmd removeReferencesCommand) apply(ctx context.Context, service *Service) (applyOutcome, error) {
	_, removedRefs, err := service.nodes.RemoveNodeReferencesCaptured(ctx, cmd.sourceIDs, cmd.targetID)
	if err != nil {
		return applyOutcome{}, err
	}
	if len(removedRefs) == 0 {
		return applyOutcome{
			applied: false, noticeCode: NoticeReferenceChangedSkipped, targetNodeID: cmd.targetID,
		}, nil
	}
	return applyOutcome{
		applied:      true,
		targetNodeID: cmd.targetID,
		inverse:      restoreReferencesCommand{opKind: cmd.opKind, refs: removedRefs},
	}, nil
}

type rewireReferencesCommand struct {
	currentSourceID string
	restoreSourceID string
	records         []node.RewiredReferenceRecord
}

func (rewireReferencesCommand) kind() string { return KindRewireReferences }
func (cmd rewireReferencesCommand) apply(ctx context.Context, service *Service) (applyOutcome, error) {
	res, err := service.nodes.RestoreRewiredNodeReferences(ctx, node.RestoreRewiredNodeReferencesRequest{
		CurrentSourceID: cmd.currentSourceID,
		RestoreSourceID: cmd.restoreSourceID,
		Records:         cmd.records,
	})
	if err != nil {
		return applyOutcome{}, err
	}
	if len(res.AppliedRecords) == 0 {
		noticeCode := NoticeReferenceChangedSkipped
		if res.SourceUnavailable || res.AllTargetsGone {
			noticeCode = NoticeTargetsUnavailableSkipped
		}
		return applyOutcome{applied: false, noticeCode: noticeCode}, nil
	}
	outcome := applyOutcome{
		applied:      true,
		targetNodeID: cmd.restoreSourceID,
		opensConfig:  false,
		inverse: rewireReferencesCommand{
			currentSourceID: cmd.restoreSourceID,
			restoreSourceID: cmd.currentSourceID,
			records:         res.AppliedRecords,
		},
	}
	if res.SkippedCount > 0 {
		outcome.noticeCode = NoticeRestoredWithSkipped
		outcome.noticeParams = &UndoNoticeParams{SkippedEdges: res.SkippedCount}
	}
	return outcome, nil
}

type nodeContentCommand struct {
	nodeID  string
	restore node.NodeContentRestore
}

func (nodeContentCommand) kind() string { return KindNodeContent }
func (cmd nodeContentCommand) apply(ctx context.Context, service *Service) (applyOutcome, error) {
	after, before, err := service.nodes.RestoreNodeContentCaptured(ctx, cmd.nodeID, cmd.restore)
	if errors.Is(err, node.ErrUndoTargetChanged) {
		return applyOutcome{applied: false, noticeCode: NoticeContentChangedSkipped, targetNodeID: cmd.nodeID}, nil
	}
	if err != nil {
		return applyOutcome{}, err
	}
	return applyOutcome{
		applied:      true,
		targetNodeID: cmd.nodeID,
		inverse: nodeContentCommand{
			nodeID:  cmd.nodeID,
			restore: nodeContentRestoreFromSnapshots(before, after),
		},
	}, nil
}

func (cmd nodeContentCommand) rebindTextAsset(rebind textAssetRebind) command {
	if cmd.nodeID != rebind.nodeID ||
		cmd.restore.ExpectedAssetID != rebind.oldAssetID ||
		cmd.restore.ExpectedSelectedVersionID != "" {
		return cmd
	}
	cmd.restore.ExpectedAssetID = rebind.newAssetID
	return cmd
}

type textBodyCommand struct {
	nodeID  string
	restore node.TextBodyRestore
}

func (textBodyCommand) kind() string { return KindTextBody }
func (cmd textBodyCommand) apply(ctx context.Context, service *Service) (applyOutcome, error) {
	after, before, cowForked, err := service.nodes.RestoreTextNodeBodyCaptured(ctx, cmd.nodeID, cmd.restore)
	if errors.Is(err, node.ErrUndoTargetChanged) {
		return applyOutcome{applied: false, noticeCode: NoticeTextChangedSkipped, targetNodeID: cmd.nodeID}, nil
	}
	if err != nil {
		return applyOutcome{}, err
	}
	inverseRestore := textBodyRestoreFromSnapshots(before, after)
	var rebind *textAssetRebind
	if cowForked {
		inverseRestore.PrevAssetID = after.CurrentAssetID
		inverseRestore.ExpectedAssetID = after.CurrentAssetID
		rebind = &textAssetRebind{
			nodeID:     cmd.nodeID,
			oldAssetID: before.AssetID,
			newAssetID: after.CurrentAssetID,
		}
	}
	return applyOutcome{
		applied:         true,
		targetNodeID:    cmd.nodeID,
		inverse:         textBodyCommand{nodeID: cmd.nodeID, restore: inverseRestore},
		textAssetRebind: rebind,
	}, nil
}

func (cmd textBodyCommand) rebindTextAsset(rebind textAssetRebind) command {
	if cmd.nodeID != rebind.nodeID || cmd.restore.ExpectedAssetID != rebind.oldAssetID {
		return cmd
	}
	if cmd.restore.PrevAssetID == rebind.oldAssetID {
		cmd.restore.PrevAssetID = rebind.newAssetID
	}
	cmd.restore.ExpectedAssetID = rebind.newAssetID
	return cmd
}

type editConfigCommand struct {
	nodeID string
	patch  node.NodeConfigPatch
}

func (editConfigCommand) kind() string { return KindEditConfig }
func (cmd editConfigCommand) apply(ctx context.Context, service *Service) (applyOutcome, error) {
	_, transition, applied, err := service.nodes.RestoreNodeConfigFieldsWithTransition(ctx, cmd.nodeID, cmd.patch)
	if errors.Is(err, node.ErrUndoTargetChanged) {
		return applyOutcome{
			applied: false, noticeCode: NoticeNodeTypeChangedSkipped,
			targetNodeID: cmd.nodeID, opensConfig: true,
		}, nil
	}
	if err != nil {
		return applyOutcome{}, err
	}
	if !applied {
		if cmd.patch.ExpectedPrompt != nil {
			return applyOutcome{
				applied: false, noticeCode: NoticePromptEditedSkipped,
				targetNodeID: cmd.nodeID, opensConfig: true,
			}, nil
		}
		return applyOutcome{
			applied: false, noticeCode: NoticeConfigUnchangedOrEditedSkipped,
			targetNodeID: cmd.nodeID, opensConfig: true,
		}, nil
	}
	var inverse command
	if patch, changed := buildConfigInversePatch(transition.NodeType, transition.Before, transition.After); changed {
		inverse = editConfigCommand{nodeID: cmd.nodeID, patch: patch}
	}
	return applyOutcome{
		applied: true, targetNodeID: cmd.nodeID, opensConfig: true, inverse: inverse,
	}, nil
}

type selectVersionCommand struct {
	nodeID              string
	restore             node.NodeContentRestore
	inverseConfig       *node.NodeConfigPatch
	expectedAfterConfig *node.NodeConfig
	withConfig          bool
	configNarrowed      bool
}

func (cmd selectVersionCommand) kind() string {
	if cmd.withConfig {
		return KindSelectVersionWithConfig
	}
	return KindSelectVersion
}

func (cmd selectVersionCommand) apply(ctx context.Context, service *Service) (applyOutcome, error) {
	result, err := service.nodes.RestoreNodeVersionAndConfig(ctx, cmd.nodeID, node.RestoreVersionAndConfigRequest{
		Content:             cmd.restore,
		InverseConfig:       cmd.inverseConfig,
		ExpectedAfterConfig: cmd.expectedAfterConfig,
	})
	if errors.Is(err, node.ErrUndoTargetChanged) {
		return applyOutcome{
			applied: false, noticeCode: NoticeVersionContentChangedSkipped,
			targetNodeID: cmd.nodeID,
		}, nil
	}
	if err != nil {
		return applyOutcome{}, err
	}
	if !result.Applied {
		return applyOutcome{
			applied: false, noticeCode: NoticeConfigUnchangedOrEditedSkipped,
			targetNodeID: cmd.nodeID,
		}, nil
	}
	narrowed := cmd.configNarrowed || (cmd.withConfig && result.ConfigSkipped)
	var (
		inverseConfig       *node.NodeConfigPatch
		expectedAfterConfig *node.NodeConfig
	)
	if cmd.withConfig && !narrowed {
		if result.ConfigTransition != nil {
			if patch, changed := buildConfigInversePatch(
				result.ConfigTransition.NodeType, result.ConfigTransition.Before, result.ConfigTransition.After,
			); changed {
				inverseConfig = &patch
			}
			afterCopy := result.ConfigTransition.After
			expectedAfterConfig = &afterCopy
		} else if cmd.expectedAfterConfig != nil {
			expectedCopy := *cmd.expectedAfterConfig
			expectedAfterConfig = &expectedCopy
		}
	}
	noticeCode := ""
	if cmd.withConfig && result.ConfigSkipped {
		noticeCode = NoticeVersionRestoredConfigSkipped
	}
	return applyOutcome{
		applied:      true,
		noticeCode:   noticeCode,
		targetNodeID: cmd.nodeID,
		opensConfig:  cmd.withConfig && cmd.expectedAfterConfig != nil && !narrowed,
		inverse: selectVersionCommand{
			nodeID: cmd.nodeID,
			restore: node.NodeContentRestore{
				AssetID:                   result.BeforeContent.AssetID,
				SelectedVersionID:         result.BeforeContent.SelectedVersionID,
				TypeLocked:                result.BeforeContent.TypeLocked,
				CheckExpectedCurrent:      true,
				ExpectedAssetID:           result.Node.CurrentAssetID,
				ExpectedSelectedVersionID: result.Node.SelectedVersionID,
			},
			inverseConfig:       inverseConfig,
			expectedAfterConfig: expectedAfterConfig,
			withConfig:          cmd.withConfig,
			configNarrowed:      narrowed,
		},
	}, nil
}

func (cmd selectVersionCommand) rebindTextAsset(rebind textAssetRebind) command {
	if cmd.nodeID != rebind.nodeID ||
		cmd.restore.ExpectedAssetID != rebind.oldAssetID ||
		cmd.restore.ExpectedSelectedVersionID != "" {
		return cmd
	}
	cmd.restore.ExpectedAssetID = rebind.newAssetID
	return cmd
}

type renameNodeCommand struct {
	nodeID         string
	targetName     string
	targetNameAuto bool
}

func (renameNodeCommand) kind() string { return KindRenameNode }
func (cmd renameNodeCommand) apply(ctx context.Context, service *Service) (applyOutcome, error) {
	_, before, err := service.nodes.RestoreNodeName(ctx, cmd.nodeID, cmd.targetName, cmd.targetNameAuto)
	if err != nil {
		return applyOutcome{}, err
	}
	return applyOutcome{
		applied:      true,
		targetNodeID: cmd.nodeID,
		inverse: renameNodeCommand{
			nodeID:         cmd.nodeID,
			targetName:     before.Name,
			targetNameAuto: before.NameIsAuto,
		},
	}, nil
}

type changeNodeTypeCommand struct {
	nodeID           string
	targetType       string
	targetName       string
	targetNameIsAuto bool
	expectedType     string
	configPatch      *node.NodeConfigPatch
}

func (changeNodeTypeCommand) kind() string { return KindChangeNodeType }
func (cmd changeNodeTypeCommand) apply(ctx context.Context, service *Service) (applyOutcome, error) {
	updated, before, transition, err := service.nodes.RestoreNodeTypeChecked(ctx, cmd.nodeID, node.RestoreNodeTypeRequest{
		Type:         cmd.targetType,
		Name:         cmd.targetName,
		NameIsAuto:   cmd.targetNameIsAuto,
		Config:       cmd.configPatch,
		ExpectedType: cmd.expectedType,
	})
	if errors.Is(err, node.ErrUndoTargetChanged) {
		return applyOutcome{
			applied: false, noticeCode: NoticeNodeTypeChangedSkipped,
			targetNodeID: cmd.nodeID, opensConfig: true,
		}, nil
	}
	if isNodeTypeLockedError(err) {
		return applyOutcome{
			applied: false, noticeCode: NoticeNodeTypeLockedSkipped,
			targetNodeID: cmd.nodeID, opensConfig: true,
		}, nil
	}
	if err != nil {
		return applyOutcome{}, err
	}
	var inverseConfig *node.NodeConfigPatch
	if transition != nil {
		if patch, changed := buildConfigInversePatch(transition.NodeType, transition.Before, transition.After); changed {
			inverseConfig = &patch
		}
	}
	return applyOutcome{
		applied:      true,
		targetNodeID: cmd.nodeID,
		opensConfig:  true,
		inverse: changeNodeTypeCommand{
			nodeID:           cmd.nodeID,
			targetType:       before.NodeType,
			targetName:       before.Name,
			targetNameIsAuto: before.NameIsAuto,
			expectedType:     updated.Type,
			configPatch:      inverseConfig,
		},
	}, nil
}

func isNodeTypeLockedError(err error) bool {
	appErr, ok := platform.AsAppError(err)
	return ok && appErr.Code == "node_type_locked"
}

func (service *Service) UpdateNodePositions(ctx context.Context, projectID string, positions []project.Position) error {
	var runErr error
	service.runProjectUndoable(projectID, func(stack *projectStack, epoch uint64) bool {
		before, after, err := service.projects.UpdateNodePositionsCaptured(ctx, projectID, positions)
		if err != nil {
			runErr = err
			return false
		}
		if len(before) == 0 || len(after) == 0 {
			return false
		}
		_, pushed := service.pushOnStack(projectID, stack, epoch, moveNodesCommand{projectID: projectID, positions: before})
		return pushed
	})
	return runErr
}

func (service *Service) UpdateNodeLayout(ctx context.Context, projectID string, layout project.NodeLayoutUpdate) error {
	var runErr error
	service.runProjectUndoable(projectID, func(stack *projectStack, epoch uint64) bool {
		before, _, changed, err := service.projects.UpdateNodeLayoutCaptured(ctx, projectID, layout)
		if err != nil {
			runErr = err
			return false
		}
		if !changed {
			return false
		}
		_, pushed := service.pushOnStack(projectID, stack, epoch, resizeNodeCommand{projectID: projectID, layout: before})
		return pushed
	})
	return runErr
}

func (service *Service) createCanvasNode(projectID string, create func() (project.CanvasNode, error)) (project.CanvasNode, error) {
	var (
		created project.CanvasNode
		runErr  error
	)
	service.runProjectUndoable(projectID, func(stack *projectStack, epoch uint64) bool {
		created, runErr = create()
		if runErr != nil {
			return false
		}
		_, pushed := service.pushOnStack(projectID, stack, epoch, createNodeCommand{projectID: projectID, nodeID: created.Node.ID})
		return pushed
	})
	if runErr != nil {
		return project.CanvasNode{}, runErr
	}
	return created, nil
}

func (service *Service) CreateCanvasNode(ctx context.Context, projectID, kind string, positionX, positionY float64) (project.CanvasNode, error) {
	return service.createCanvasNode(projectID, func() (project.CanvasNode, error) {
		return service.projects.CreateCanvasNode(ctx, projectID, kind, positionX, positionY)
	})
}

func (service *Service) CreateCanvasNodeFromAsset(ctx context.Context, projectID, assetID string, positionX, positionY float64) (project.CanvasNode, error) {
	return service.createCanvasNode(projectID, func() (project.CanvasNode, error) {
		return service.projects.CreateCanvasNodeFromAsset(ctx, projectID, assetID, positionX, positionY)
	})
}

func (service *Service) CreateCanvasNodeFromLibraryItem(ctx context.Context, projectID, itemID string, positionX, positionY float64) (project.CanvasNode, error) {
	return service.createCanvasNode(projectID, func() (project.CanvasNode, error) {
		return service.projects.CreateCanvasNodeFromLibraryItem(ctx, projectID, itemID, positionX, positionY)
	})
}

func (service *Service) CreateCanvasNodeFromLibraryTextItem(ctx context.Context, projectID, itemID string, positionX, positionY float64) (project.CanvasNode, error) {
	return service.createCanvasNode(projectID, func() (project.CanvasNode, error) {
		return service.projects.CreateCanvasNodeFromLibraryTextItem(ctx, projectID, itemID, positionX, positionY)
	})
}

func (service *Service) CreateCanvasNodeFromSavedPrompt(ctx context.Context, projectID, savedPromptID string, positionX, positionY float64) (project.CanvasNode, error) {
	return service.createCanvasNode(projectID, func() (project.CanvasNode, error) {
		return service.projects.CreateCanvasNodeFromSavedPrompt(ctx, projectID, savedPromptID, positionX, positionY)
	})
}

func (service *Service) CreateCanvasNodeFromVersion(
	ctx context.Context, projectID, sourceNodeID, versionID string, positionX, positionY float64,
) (project.CreateCanvasNodeFromVersionResult, error) {
	var (
		result project.CreateCanvasNodeFromVersionResult
		runErr error
	)
	service.runProjectUndoable(projectID, func(stack *projectStack, epoch uint64) bool {
		result, runErr = service.projects.CreateCanvasNodeFromVersion(
			ctx, projectID, sourceNodeID, versionID, positionX, positionY,
		)
		if runErr != nil {
			return false
		}
		_, pushed := service.pushOnStack(projectID, stack, epoch, createNodeCommand{
			projectID: projectID, nodeID: result.Node.Node.ID,
		})
		return pushed
	})
	if runErr != nil {
		return project.CreateCanvasNodeFromVersionResult{}, runErr
	}
	return result, nil
}

func (service *Service) CreateCanvasNodeWithReferences(
	ctx context.Context, projectID, kind string, positionX, positionY float64, sourceNodeIDs []string,
) (project.CreateCanvasNodeWithReferencesResult, error) {
	var (
		result project.CreateCanvasNodeWithReferencesResult
		runErr error
	)
	service.runProjectUndoable(projectID, func(stack *projectStack, epoch uint64) bool {
		result, runErr = service.projects.CreateCanvasNodeWithReferences(
			ctx, projectID, kind, positionX, positionY, sourceNodeIDs,
		)
		if runErr != nil {
			return false
		}
		_, pushed := service.pushOnStack(projectID, stack, epoch, createNodeCommand{
			projectID: projectID, nodeID: result.Node.Node.ID,
		})
		return pushed
	})
	if runErr != nil {
		return project.CreateCanvasNodeWithReferencesResult{}, runErr
	}
	return result, nil
}

func (service *Service) CreateDerivedImageNodeFromReader(
	ctx context.Context,
	projectID, sourceNodeID, sourceAssetID, operation, paramsJSON, fileName, declaredMIME string,
	source io.Reader,
	positionX, positionY float64,
) (project.CreateDerivedImageNodeResult, error) {
	var (
		result project.CreateDerivedImageNodeResult
		runErr error
	)
	service.runProjectUndoable(projectID, func(stack *projectStack, epoch uint64) bool {
		result, runErr = service.projects.CreateDerivedImageNodeFromReader(
			ctx, projectID, sourceNodeID, sourceAssetID, operation, paramsJSON, fileName, declaredMIME,
			source, positionX, positionY,
		)
		if runErr != nil {
			return false
		}
		_, pushed := service.pushOnStack(projectID, stack, epoch, createNodeCommand{
			projectID: projectID, nodeID: result.Node.Node.ID,
		})
		return pushed
	})
	if runErr != nil {
		return project.CreateDerivedImageNodeResult{}, runErr
	}
	return result, nil
}

func (service *Service) ExtractVideoFrameNode(
	ctx context.Context,
	req project.ExtractVideoFrameNodeRequest,
) (project.CreateDerivedImageNodeResult, error) {
	var (
		result project.CreateDerivedImageNodeResult
		runErr error
	)
	service.runProjectUndoable(req.ProjectID, func(stack *projectStack, epoch uint64) bool {
		result, runErr = service.projects.ExtractVideoFrameNode(ctx, req)
		if runErr != nil {
			return false
		}
		_, pushed := service.pushOnStack(req.ProjectID, stack, epoch, createNodeCommand{
			projectID: req.ProjectID, nodeID: result.Node.Node.ID,
		})
		return pushed
	})
	if runErr != nil {
		return project.CreateDerivedImageNodeResult{}, runErr
	}
	return result, nil
}

func (service *Service) CreateCanvasNodeWithText(ctx context.Context, projectID, textBody string, positionX, positionY float64) (project.CanvasNode, error) {
	return service.createCanvasNode(projectID, func() (project.CanvasNode, error) {
		return service.projects.CreateCanvasNodeWithText(ctx, projectID, textBody, positionX, positionY)
	})
}

func (service *Service) CreateCanvasNodeFromMediaFile(ctx context.Context, projectID, sourcePath string, positionX, positionY float64) (project.CanvasNode, error) {
	return service.createCanvasNode(projectID, func() (project.CanvasNode, error) {
		return service.projects.CreateCanvasNodeFromMediaFile(ctx, projectID, sourcePath, positionX, positionY)
	})
}

func (service *Service) CreateCanvasNodeFromMediaReader(
	ctx context.Context, projectID, fileName, declaredMIME string, source io.Reader, positionX, positionY float64,
) (project.CanvasNode, error) {
	return service.createCanvasNode(projectID, func() (project.CanvasNode, error) {
		return service.projects.CreateCanvasNodeFromMediaReader(
			ctx, projectID, fileName, declaredMIME, source, positionX, positionY,
		)
	})
}

func (service *Service) pasteCanvasNodes(projectID string, paste func() (project.PasteCanvasResult, error)) (project.PasteCanvasResult, error) {
	var (
		result project.PasteCanvasResult
		runErr error
	)
	service.runProjectUndoable(projectID, func(stack *projectStack, epoch uint64) bool {
		result, runErr = paste()
		if runErr != nil || len(result.Nodes) == 0 {
			return false
		}
		nodeIDs := make([]string, len(result.Nodes))
		for index, item := range result.Nodes {
			nodeIDs[index] = item.Node.ID
		}
		_, pushed := service.pushOnStack(projectID, stack, epoch, pasteNodesCommand{
			projectID: projectID, nodeIDs: nodeIDs,
		})
		return pushed
	})
	if runErr != nil {
		return project.PasteCanvasResult{}, runErr
	}
	return result, nil
}

func (service *Service) PasteCanvasClipboard(
	ctx context.Context,
	projectID, token, copySuffix string,
	placement project.CanvasPastePlacement,
) (project.PasteCanvasResult, error) {
	return service.pasteCanvasNodes(projectID, func() (project.PasteCanvasResult, error) {
		return service.projects.PasteCanvasClipboard(ctx, projectID, token, copySuffix, placement)
	})
}

func (service *Service) DuplicateCanvasSelection(
	ctx context.Context,
	projectID string,
	nodeIDs []string,
	copySuffix string,
	offsetX, offsetY float64,
) (project.PasteCanvasResult, error) {
	return service.pasteCanvasNodes(projectID, func() (project.PasteCanvasResult, error) {
		return service.projects.DuplicateCanvasSelection(ctx, projectID, nodeIDs, copySuffix, offsetX, offsetY)
	})
}

func (service *Service) DeleteCanvasSelection(ctx context.Context, projectID string, ids []string, edges []node.DeletedReferenceSnapshot) (project.RestoreCanvasSnapshot, error) {
	var (
		snapshot project.RestoreCanvasSnapshot
		runErr   error
	)
	service.runProjectUndoable(projectID, func(stack *projectStack, epoch uint64) bool {
		snapshot, runErr = service.projects.DeleteCanvasSelection(ctx, projectID, ids, edges)
		if runErr != nil {
			return false
		}
		if len(snapshot.Nodes) == 0 && len(snapshot.References) == 0 {
			return false
		}
		_, pushed := service.pushOnStack(projectID, stack, epoch, deleteSelectionCommand{projectID: projectID, snapshot: snapshot})
		return pushed
	})
	if runErr != nil {
		return project.RestoreCanvasSnapshot{}, runErr
	}
	return snapshot, nil
}

func (service *Service) DeleteCanvasNodes(ctx context.Context, projectID string, ids []string) error {
	_, err := service.DeleteCanvasSelection(ctx, projectID, ids, nil)
	return err
}

func (service *Service) AddNodeReference(ctx context.Context, sourceID, targetID string) error {
	var (
		added  bool
		runErr error
	)
	if err := service.runNodeUndoable(ctx, targetID, func(projectID string, stack *projectStack, epoch uint64) bool {
		_, added, runErr = service.nodes.AddNodeReferenceCaptured(ctx, sourceID, targetID)
		if runErr != nil || !added {
			return false
		}
		_, pushed := service.pushOnStack(projectID, stack, epoch, addReferenceCommand{sourceID: sourceID, targetID: targetID})
		return pushed
	}); err != nil {
		return err
	}
	return runErr
}

func (service *Service) AddPickerNodeReference(ctx context.Context, sourceID, targetID string) (node.AddPickerNodeReferenceResult, error) {
	var (
		result node.AddPickerNodeReferenceResult
		added  bool
		runErr error
	)
	if err := service.runNodeUndoable(ctx, targetID, func(projectID string, stack *projectStack, epoch uint64) bool {
		_, result, added, runErr = service.nodes.AddPickerNodeReferenceCaptured(ctx, sourceID, targetID)
		if runErr != nil || !added {
			return false
		}
		_, pushed := service.pushOnStack(projectID, stack, epoch, addReferenceCommand{sourceID: sourceID, targetID: targetID})
		return pushed
	}); err != nil {
		return node.AddPickerNodeReferenceResult{}, err
	}
	if runErr != nil {
		return node.AddPickerNodeReferenceResult{}, runErr
	}
	return result, nil
}

func (service *Service) AddNodeReferences(ctx context.Context, sourceIDs []string, targetID string) error {
	var (
		added  []string
		runErr error
	)
	if err := service.runNodeUndoable(ctx, targetID, func(projectID string, stack *projectStack, epoch uint64) bool {
		_, added, runErr = service.nodes.AddNodeReferencesCaptured(ctx, sourceIDs, targetID)
		if runErr != nil || len(added) == 0 {
			return false
		}
		_, pushed := service.pushOnStack(projectID, stack, epoch, addReferencesCommand{sourceIDs: added, targetID: targetID})
		return pushed
	}); err != nil {
		return err
	}
	return runErr
}

func (service *Service) RemoveNodeReference(ctx context.Context, sourceID, targetID string) error {
	var (
		removedRef node.DeletedReferenceSnapshot
		removed    bool
		runErr     error
	)
	if err := service.runNodeUndoable(ctx, targetID, func(projectID string, stack *projectStack, epoch uint64) bool {
		_, removedRef, removed, runErr = service.nodes.RemoveNodeReferenceCaptured(ctx, sourceID, targetID)
		if runErr != nil || !removed {
			return false
		}
		_, pushed := service.pushOnStack(projectID, stack, epoch, restoreReferenceCommand{opKind: KindRemoveReference, ref: removedRef})
		return pushed
	}); err != nil {
		return err
	}
	return runErr
}

func (service *Service) RewireNodeReferences(ctx context.Context, fromSourceID, toSourceID string) (node.RewireNodeReferencesResult, error) {
	var (
		result  node.RewireNodeReferencesResult
		records []node.RewiredReferenceRecord
		runErr  error
	)
	if err := service.runNodeUndoable(ctx, fromSourceID, func(projectID string, stack *projectStack, epoch uint64) bool {
		_, result, records, runErr = service.nodes.RewireNodeReferencesCaptured(ctx, fromSourceID, toSourceID)
		if runErr != nil || len(result.RewiredTargetIDs) == 0 {
			return false
		}
		_, pushed := service.pushOnStack(projectID, stack, epoch, rewireReferencesCommand{
			currentSourceID: toSourceID,
			restoreSourceID: fromSourceID,
			records:         records,
		})
		return pushed
	}); err != nil {
		return node.RewireNodeReferencesResult{}, err
	}
	if runErr != nil {
		return node.RewireNodeReferencesResult{}, runErr
	}
	return result, nil
}

func (service *Service) FillEmptyNodeFromAsset(ctx context.Context, nodeID, assetID string) (node.Node, error) {
	var (
		after  node.Node
		runErr error
	)
	if err := service.runNodeUndoable(ctx, nodeID, func(projectID string, stack *projectStack, epoch uint64) bool {
		var before node.NodeContentSnapshot
		after, before, runErr = service.nodes.FillEmptyNodeFromAssetCaptured(ctx, nodeID, assetID)
		if runErr != nil {
			return false
		}
		return service.recordContentChange(projectID, before, after, stack, epoch)
	}); err != nil {
		return node.Node{}, err
	}
	if runErr != nil {
		return node.Node{}, runErr
	}
	return after, nil
}

func (service *Service) FillEmptyNodeFromLibraryItem(ctx context.Context, nodeID, itemID string) (node.Node, error) {
	var (
		after  node.Node
		runErr error
	)
	if err := service.runNodeUndoable(ctx, nodeID, func(projectID string, stack *projectStack, epoch uint64) bool {
		var before node.NodeContentSnapshot
		after, before, runErr = service.nodes.FillEmptyNodeFromLibraryItemCaptured(ctx, nodeID, itemID)
		if runErr != nil {
			return false
		}
		return service.recordContentChange(projectID, before, after, stack, epoch)
	}); err != nil {
		return node.Node{}, err
	}
	if runErr != nil {
		return node.Node{}, runErr
	}
	return after, nil
}

func (service *Service) FillEmptyNodeFromMediaFile(ctx context.Context, nodeID, sourcePath string) (node.Node, error) {
	var (
		after  node.Node
		runErr error
	)
	if err := service.runNodeUndoable(ctx, nodeID, func(projectID string, stack *projectStack, epoch uint64) bool {
		var before node.NodeContentSnapshot
		after, before, runErr = service.nodes.FillEmptyNodeFromMediaFileCaptured(ctx, nodeID, sourcePath)
		if runErr != nil {
			return false
		}
		return service.recordContentChange(projectID, before, after, stack, epoch)
	}); err != nil {
		return node.Node{}, err
	}
	if runErr != nil {
		return node.Node{}, runErr
	}
	return after, nil
}

func (service *Service) FillEmptyNodeFromMediaReader(
	ctx context.Context, nodeID, fileName, declaredMIME string, source io.Reader,
) (node.Node, error) {
	var (
		after  node.Node
		runErr error
	)
	if err := service.runNodeUndoable(ctx, nodeID, func(projectID string, stack *projectStack, epoch uint64) bool {
		var before node.NodeContentSnapshot
		after, before, runErr = service.nodes.FillEmptyNodeFromMediaReaderCaptured(ctx, nodeID, fileName, declaredMIME, source)
		if runErr != nil {
			return false
		}
		return service.recordContentChange(projectID, before, after, stack, epoch)
	}); err != nil {
		return node.Node{}, err
	}
	if runErr != nil {
		return node.Node{}, runErr
	}
	return after, nil
}

func (service *Service) SetNodeContent(ctx context.Context, id, assetID string) (node.Node, error) {
	var (
		after  node.Node
		runErr error
	)
	if err := service.runNodeUndoable(ctx, id, func(projectID string, stack *projectStack, epoch uint64) bool {
		var before node.NodeContentSnapshot
		after, before, runErr = service.nodes.SetNodeContentCaptured(ctx, id, assetID)
		if runErr != nil {
			return false
		}
		return service.recordContentChange(projectID, before, after, stack, epoch)
	}); err != nil {
		return node.Node{}, err
	}
	if runErr != nil {
		return node.Node{}, runErr
	}
	return after, nil
}

func (service *Service) SetNodeMediaFromFile(ctx context.Context, nodeID, sourcePath string) (node.ImportNodeMediaResult, error) {
	var (
		result node.ImportNodeMediaResult
		runErr error
	)
	if err := service.runNodeUndoable(ctx, nodeID, func(projectID string, stack *projectStack, epoch uint64) bool {
		var before node.NodeContentSnapshot
		result, before, runErr = service.nodes.SetNodeMediaFromFileCaptured(ctx, nodeID, sourcePath)
		if runErr != nil {
			return false
		}
		return service.recordContentChange(projectID, before, result.Node, stack, epoch)
	}); err != nil {
		return node.ImportNodeMediaResult{}, err
	}
	if runErr != nil {
		return node.ImportNodeMediaResult{}, runErr
	}
	return result, nil
}

func (service *Service) SetNodeMediaFromReader(
	ctx context.Context, nodeID, fileName, declaredMIME string, source io.Reader,
) (node.ImportNodeMediaResult, error) {
	var (
		result node.ImportNodeMediaResult
		runErr error
	)
	if err := service.runNodeUndoable(ctx, nodeID, func(projectID string, stack *projectStack, epoch uint64) bool {
		var before node.NodeContentSnapshot
		result, before, runErr = service.nodes.SetNodeMediaFromReaderCaptured(ctx, nodeID, fileName, declaredMIME, source)
		if runErr != nil {
			return false
		}
		return service.recordContentChange(projectID, before, result.Node, stack, epoch)
	}); err != nil {
		return node.ImportNodeMediaResult{}, err
	}
	if runErr != nil {
		return node.ImportNodeMediaResult{}, runErr
	}
	return result, nil
}

func (service *Service) FillEmptyTextNode(ctx context.Context, nodeID, body string) (node.Node, error) {
	var (
		after  node.Node
		runErr error
	)
	if err := service.runNodeUndoable(ctx, nodeID, func(projectID string, stack *projectStack, epoch uint64) bool {
		var before node.NodeContentSnapshot
		after, before, runErr = service.nodes.FillEmptyTextNodeCaptured(ctx, nodeID, body)
		if runErr != nil {
			return false
		}
		_, pushed := service.pushOnStack(projectID, stack, epoch, textBodyCommand{
			nodeID:  nodeID,
			restore: textBodyRestoreFromSnapshots(before, after),
		})
		return pushed
	}); err != nil {
		return node.Node{}, err
	}
	if runErr != nil {
		return node.Node{}, runErr
	}
	return after, nil
}

func (service *Service) FillEmptyTextNodeFromLibraryItem(ctx context.Context, nodeID, itemID string) (node.Node, error) {
	var (
		after  node.Node
		runErr error
	)
	if err := service.runNodeUndoable(ctx, nodeID, func(projectID string, stack *projectStack, epoch uint64) bool {
		var before node.NodeContentSnapshot
		after, before, runErr = service.nodes.FillEmptyTextNodeFromLibraryItemCaptured(ctx, nodeID, itemID)
		if runErr != nil {
			return false
		}
		return service.recordContentChange(projectID, before, after, stack, epoch)
	}); err != nil {
		return node.Node{}, err
	}
	if runErr != nil {
		return node.Node{}, runErr
	}
	return after, nil
}

func (service *Service) recordContentChange(
	projectID string,
	before node.NodeContentSnapshot,
	after node.Node,
	stack *projectStack,
	epoch uint64,
) bool {
	nameChanged := before.Name != after.Name || before.NameIsAuto != after.NameIsAuto
	if before.AssetID == after.CurrentAssetID &&
		before.SelectedVersionID == after.SelectedVersionID &&
		before.TypeLocked == after.TypeLocked &&
		!nameChanged {
		return false
	}
	_, pushed := service.pushOnStack(projectID, stack, epoch, nodeContentCommand{
		nodeID:  before.NodeID,
		restore: nodeContentRestoreFromSnapshots(before, after),
	})
	return pushed
}

func nodeContentRestoreFromSnapshots(before node.NodeContentSnapshot, after node.Node) node.NodeContentRestore {
	restore := node.NodeContentRestore{
		AssetID:                   before.AssetID,
		SelectedVersionID:         before.SelectedVersionID,
		TypeLocked:                before.TypeLocked,
		RestoreName:               before.Name != after.Name || before.NameIsAuto != after.NameIsAuto,
		Name:                      before.Name,
		NameIsAuto:                before.NameIsAuto,
		CheckExpectedCurrent:      true,
		ExpectedAssetID:           after.CurrentAssetID,
		ExpectedSelectedVersionID: after.SelectedVersionID,
	}
	if after.Type == "text" {
		restore.CheckExpectedTextBody = true
		restore.ExpectedTextBody = after.TextBody
	}
	return restore
}

func textBodyRestoreFromSnapshots(before node.NodeContentSnapshot, after node.Node) node.TextBodyRestore {
	return node.TextBodyRestore{
		PrevAssetID:               before.AssetID,
		PrevSelectedVersionID:     before.SelectedVersionID,
		PrevTypeLocked:            before.TypeLocked,
		PrevTextBody:              before.TextBody,
		CheckExpectedCurrent:      true,
		ExpectedAssetID:           after.CurrentAssetID,
		ExpectedSelectedVersionID: after.SelectedVersionID,
		ExpectedTextBody:          after.TextBody,
	}
}

// WithProjectExecLock 在 Level 0 项目串行锁内执行 commit；成功时在释放锁前仅对实际覆盖既有非空正文的生成登记一次 TextBodyRestore
func (service *Service) WithProjectExecLock(
	projectID string,
	fn func(record func(generation.TextOverwriteSnapshot)) error,
) error {
	if projectID == "" {
		return platform.NewAppError("project_id_required", nil)
	}
	if fn == nil {
		return nil
	}
	stack, epoch, unlock := service.acquireProjectLock(projectID, true)
	var pending *generation.TextOverwriteSnapshot
	record := func(snapshot generation.TextOverwriteSnapshot) {
		if pending != nil {
			return
		}
		copied := snapshot
		pending = &copied
	}
	pushed := false
	err := func() error {
		defer unlock()
		runErr := fn(record)
		if runErr == nil && pending != nil && pending.HadPrevNonEmptyBody && pending.PrevTextBody != pending.NextTextBody {
			_, pushed = service.pushOnStack(projectID, stack, epoch, textBodyCommand{
				nodeID: pending.NodeID,
				restore: node.TextBodyRestore{
					PrevAssetID:               pending.PrevAssetID,
					PrevSelectedVersionID:     pending.PrevSelectedVersionID,
					PrevTypeLocked:            pending.PrevTypeLocked,
					PrevTextBody:              pending.PrevTextBody,
					CheckExpectedCurrent:      true,
					ExpectedAssetID:           pending.NextAssetID,
					ExpectedSelectedVersionID: pending.NextSelectedVersionID,
					ExpectedTextBody:          pending.NextTextBody,
				},
			})
		}
		return runErr
	}()
	if err == nil && pushed {
		service.publishUndoChanged(projectID)
	}
	return err
}

func (service *Service) UpdateTextNodeBody(ctx context.Context, id, body string) (node.Node, error) {
	var (
		after  node.Node
		runErr error
	)
	if err := service.runNodeUndoable(ctx, id, func(projectID string, stack *projectStack, epoch uint64) bool {
		var before node.NodeContentSnapshot
		after, before, runErr = service.nodes.UpdateTextNodeBodyCaptured(ctx, id, body)
		if runErr != nil {
			return false
		}
		if before.AssetID != "" && before.TextBody == after.TextBody && before.SelectedVersionID == after.SelectedVersionID {
			return false
		}
		_, pushed := service.pushOnStack(projectID, stack, epoch, textBodyCommand{
			nodeID:  id,
			restore: textBodyRestoreFromSnapshots(before, after),
		})
		return pushed
	}); err != nil {
		return node.Node{}, err
	}
	if runErr != nil {
		return node.Node{}, runErr
	}
	return after, nil
}

func (service *Service) RenameNode(ctx context.Context, nodeID, name string) (node.Node, error) {
	var (
		after  node.Node
		runErr error
	)
	if err := service.runNodeUndoable(ctx, nodeID, func(projectID string, stack *projectStack, epoch uint64) bool {
		var before node.NodeContentSnapshot
		after, before, runErr = service.nodes.RenameNodeCaptured(ctx, nodeID, name)
		if runErr != nil {
			return false
		}
		if before.Name == after.Name && before.NameIsAuto == after.NameIsAuto {
			return false
		}
		_, pushed := service.pushOnStack(projectID, stack, epoch, renameNodeCommand{
			nodeID:         nodeID,
			targetName:     before.Name,
			targetNameAuto: before.NameIsAuto,
		})
		return pushed
	}); err != nil {
		return node.Node{}, err
	}
	if runErr != nil {
		return node.Node{}, runErr
	}
	return after, nil
}

func (service *Service) ChangeNodeType(ctx context.Context, id, kind string) (node.Node, error) {
	var (
		after  node.Node
		runErr error
	)
	if err := service.runNodeUndoable(ctx, id, func(projectID string, stack *projectStack, epoch uint64) bool {
		var (
			before     node.NodeContentSnapshot
			transition *node.NodeConfigTransition
		)
		after, before, transition, runErr = service.nodes.ChangeNodeTypeCaptured(ctx, id, kind)
		if runErr != nil || before.NodeType == after.Type {
			return false
		}
		var inverseConfig *node.NodeConfigPatch
		if transition != nil {
			if patch, changed := buildConfigInversePatch(transition.NodeType, transition.Before, transition.After); changed {
				inverseConfig = &patch
			}
		}
		_, pushed := service.pushOnStack(projectID, stack, epoch, changeNodeTypeCommand{
			nodeID:           id,
			targetType:       before.NodeType,
			targetName:       before.Name,
			targetNameIsAuto: before.NameIsAuto,
			expectedType:     after.Type,
			configPatch:      inverseConfig,
		})
		return pushed
	}); err != nil {
		return node.Node{}, err
	}
	if runErr != nil {
		return node.Node{}, runErr
	}
	return after, nil
}

func isPromptOnlyConfigPatch(patch node.NodeConfigPatch) bool {
	return patch.Prompt != nil &&
		patch.ProviderID == nil &&
		patch.ModelID == nil &&
		patch.InputMode == nil &&
		patch.CandidateCount == nil &&
		len(patch.Params) == 0 &&
		len(patch.DeleteParamKeys) == 0 &&
		patch.References == nil
}

func (service *Service) UpdateNodeConfig(ctx context.Context, nodeID string, patch node.NodeConfigPatch) (node.NodeConfig, error) {
	// 纯提示词键入由前端 PromptEditor 独立文本历史管理，不污染项目撤销时间线
	if isPromptOnlyConfigPatch(patch) {
		return service.nodes.UpdateNodeConfig(ctx, nodeID, patch)
	}
	var (
		afterConfig node.NodeConfig
		runErr      error
	)
	if err := service.runNodeUndoable(ctx, nodeID, func(projectID string, stack *projectStack, epoch uint64) bool {
		var transition node.NodeConfigTransition
		afterConfig, transition, runErr = service.nodes.UpdateNodeConfigWithTransition(ctx, nodeID, patch)
		if runErr != nil {
			return false
		}
		_, pushed := service.recordNodeConfigTransition(projectID, nodeID, stack, epoch, transition)
		return pushed
	}); err != nil {
		return node.NodeConfig{}, err
	}
	if runErr != nil {
		return node.NodeConfig{}, runErr
	}
	return afterConfig, nil
}

// CommitPromptEdit 将已落盘的提示词编辑会话结算为单条项目撤销步骤；基线等于最终值时不入栈
func (service *Service) CommitPromptEdit(
	ctx context.Context,
	nodeID string,
	expectedRevision int,
	baselinePrompt, finalPrompt []generation.PromptToken,
) (node.NodeConfig, error) {
	var (
		saved  node.NodeConfig
		runErr error
	)
	if err := service.runNodeUndoable(ctx, nodeID, func(projectID string, stack *projectStack, epoch uint64) bool {
		var transition node.NodeConfigTransition
		saved, transition, runErr = service.nodes.CommitPromptEditWithTransition(
			ctx, nodeID, expectedRevision, baselinePrompt, finalPrompt,
		)
		if runErr != nil {
			return false
		}
		if generation.PromptTokensEqual(transition.Before.Prompt, transition.After.Prompt) {
			return false
		}
		baseline := generation.ClonePromptTokens(transition.Before.Prompt)
		final := generation.ClonePromptTokens(transition.After.Prompt)
		_, pushed := service.pushOnStack(projectID, stack, epoch, editConfigCommand{
			nodeID: nodeID,
			patch: node.NodeConfigPatch{
				ExpectedNodeType:          transition.NodeType,
				Prompt:                    &baseline,
				ExpectedPrompt:            &final,
				ExpectedPromptSlotSources: node.ExtractPromptSlotSources(baseline, transition.Before.References),
			},
		})
		return pushed
	}); err != nil {
		return node.NodeConfig{}, err
	}
	if runErr != nil {
		return node.NodeConfig{}, runErr
	}
	return saved, nil
}

func (service *Service) SaveNodeConfig(ctx context.Context, nodeID string, config node.NodeConfig) (node.NodeConfig, error) {
	var (
		afterConfig node.NodeConfig
		runErr      error
	)
	if err := service.runNodeUndoable(ctx, nodeID, func(projectID string, stack *projectStack, epoch uint64) bool {
		var transition node.NodeConfigTransition
		afterConfig, transition, runErr = service.nodes.SaveNodeConfigWithTransition(ctx, nodeID, config)
		if runErr != nil {
			return false
		}
		_, pushed := service.recordNodeConfigTransition(projectID, nodeID, stack, epoch, transition)
		return pushed
	}); err != nil {
		return node.NodeConfig{}, err
	}
	if runErr != nil {
		return node.NodeConfig{}, runErr
	}
	return afterConfig, nil
}

func (service *Service) ApplySavedPrompt(ctx context.Context, nodeID string, expectedRevision int64, expectedWireSignature string, savedPromptID string) (node.NodeConfig, error) {
	var (
		afterConfig node.NodeConfig
		runErr      error
	)
	if err := service.runNodeUndoable(ctx, nodeID, func(projectID string, stack *projectStack, epoch uint64) bool {
		var transition node.NodeConfigTransition
		afterConfig, transition, runErr = service.nodes.ApplySavedPromptWithTransition(ctx, nodeID, expectedRevision, expectedWireSignature, savedPromptID)
		if runErr != nil {
			return false
		}
		cmdID, pushed := service.recordNodeConfigTransition(projectID, nodeID, stack, epoch, transition)
		if cmdID != "" {
			afterConfig.UndoCommandID = cmdID
		}
		return pushed
	}); err != nil {
		return node.NodeConfig{}, err
	}
	if runErr != nil {
		return node.NodeConfig{}, runErr
	}
	return afterConfig, nil
}

func (service *Service) AddConfigLibraryReference(ctx context.Context, nodeID string, expectedRevision int, itemID, role string) (node.NodeConfig, error) {
	var (
		afterConfig node.NodeConfig
		runErr      error
	)
	if err := service.runNodeUndoable(ctx, nodeID, func(projectID string, stack *projectStack, epoch uint64) bool {
		var transition node.NodeConfigTransition
		afterConfig, transition, runErr = service.nodes.AddConfigLibraryReferenceWithTransition(ctx, nodeID, expectedRevision, itemID, role)
		if runErr != nil {
			return false
		}
		_, pushed := service.recordNodeConfigTransition(projectID, nodeID, stack, epoch, transition)
		return pushed
	}); err != nil {
		return node.NodeConfig{}, err
	}
	if runErr != nil {
		return node.NodeConfig{}, runErr
	}
	return afterConfig, nil
}

func (service *Service) AddConfigDesignSheetReference(ctx context.Context, nodeID, designSheetID string, expectedRevision int) (node.AddConfigDesignSheetReferenceResult, error) {
	var (
		result node.AddConfigDesignSheetReferenceResult
		runErr error
	)
	if err := service.runNodeUndoable(ctx, nodeID, func(projectID string, stack *projectStack, epoch uint64) bool {
		var transition node.NodeConfigTransition
		result, transition, runErr = service.nodes.AddConfigDesignSheetReferenceWithTransition(ctx, nodeID, designSheetID, expectedRevision)
		if runErr != nil {
			return false
		}
		_, pushed := service.recordNodeConfigTransition(projectID, nodeID, stack, epoch, transition)
		return pushed
	}); err != nil {
		return node.AddConfigDesignSheetReferenceResult{}, err
	}
	if runErr != nil {
		return node.AddConfigDesignSheetReferenceResult{}, runErr
	}
	return result, nil
}

func (service *Service) ApplyVersionConfig(ctx context.Context, nodeID, versionID string, expectedRevision int64, expectedWireSignature string, expectedSelectedVersionID string) (node.ApplyVersionConfigResult, error) {
	var (
		result node.ApplyVersionConfigResult
		runErr error
	)
	if err := service.runNodeUndoable(ctx, nodeID, func(projectID string, stack *projectStack, epoch uint64) bool {
		var transition node.NodeConfigTransition
		result, transition, runErr = service.nodes.ApplyVersionConfigWithTransition(ctx, nodeID, versionID, expectedRevision, expectedWireSignature, expectedSelectedVersionID)
		if runErr != nil {
			return false
		}
		cmdID, pushed := service.recordNodeConfigTransition(projectID, nodeID, stack, epoch, transition)
		if cmdID != "" {
			result.UndoCommandID = cmdID
		}
		return pushed
	}); err != nil {
		return node.ApplyVersionConfigResult{}, err
	}
	if runErr != nil {
		return node.ApplyVersionConfigResult{}, runErr
	}
	return result, nil
}

func (service *Service) SetConfigAsset(ctx context.Context, nodeID, slot, assetID string) error {
	var runErr error
	if err := service.runNodeUndoable(ctx, nodeID, func(projectID string, stack *projectStack, epoch uint64) bool {
		var transition node.NodeConfigTransition
		transition, runErr = service.nodes.SetConfigAssetWithTransition(ctx, nodeID, slot, assetID)
		if runErr != nil {
			return false
		}
		_, pushed := service.recordNodeConfigTransition(projectID, nodeID, stack, epoch, transition)
		return pushed
	}); err != nil {
		return err
	}
	return runErr
}

func (service *Service) SelectNodeVersion(ctx context.Context, nodeID, versionID string) (node.Node, error) {
	var (
		after  node.Node
		runErr error
	)
	if err := service.runNodeUndoable(ctx, nodeID, func(projectID string, stack *projectStack, epoch uint64) bool {
		var before node.NodeContentSnapshot
		after, before, runErr = service.nodes.SelectNodeVersionCaptured(ctx, nodeID, versionID)
		if runErr != nil {
			return false
		}
		if before.AssetID == after.CurrentAssetID && before.SelectedVersionID == after.SelectedVersionID {
			return false
		}
		_, pushed := service.pushOnStack(projectID, stack, epoch, selectVersionCommand{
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
		return pushed
	}); err != nil {
		return node.Node{}, err
	}
	if runErr != nil {
		return node.Node{}, runErr
	}
	return after, nil
}

func (service *Service) SelectNodeVersionWithConfig(ctx context.Context, nodeID, versionID string, applyConfig bool, expectedConfigRevision int64, expectedWireSignature string) (node.SelectVersionResult, error) {
	var (
		result node.SelectVersionResult
		runErr error
	)
	if err := service.runNodeUndoable(ctx, nodeID, func(projectID string, stack *projectStack, epoch uint64) bool {
		var (
			before     node.NodeContentSnapshot
			transition *node.NodeConfigTransition
		)
		result, before, transition, runErr = service.nodes.SelectNodeVersionWithConfigCaptured(ctx, nodeID, versionID, applyConfig, expectedConfigRevision, expectedWireSignature)
		if runErr != nil {
			return false
		}
		var (
			inverseConfig       *node.NodeConfigPatch
			expectedAfterConfig *node.NodeConfig
		)
		if applyConfig && transition != nil {
			if patch, changed := buildConfigInversePatch(transition.NodeType, transition.Before, transition.After); changed {
				inverseConfig = &patch
			}
			afterCopy := transition.After
			expectedAfterConfig = &afterCopy
		}
		contentChanged := before.AssetID != result.Node.CurrentAssetID || before.SelectedVersionID != result.Node.SelectedVersionID
		if !contentChanged && inverseConfig == nil {
			return false
		}
		cmdID, pushed := service.pushOnStack(projectID, stack, epoch, selectVersionCommand{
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
			withConfig:          applyConfig,
		})
		if pushed {
			result.UndoCommandID = cmdID
		}
		return pushed
	}); err != nil {
		return node.SelectVersionResult{}, err
	}
	if runErr != nil {
		return node.SelectVersionResult{}, runErr
	}
	return result, nil
}

func (service *Service) recordNodeConfigTransition(projectID, nodeID string, stack *projectStack, epoch uint64, transition node.NodeConfigTransition) (string, bool) {
	if transition.ProjectID == "" {
		return "", false
	}
	if inverse, changed := buildConfigInversePatch(transition.NodeType, transition.Before, transition.After); changed {
		return service.pushOnStack(projectID, stack, epoch, editConfigCommand{
			nodeID: nodeID,
			patch:  inverse,
		})
	}
	return "", false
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
	if before.CandidateCount != after.CandidateCount {
		value := before.CandidateCount
		patch.CandidateCount = &value
		changed = true
	}
	if !generation.PromptTokensEqual(before.Prompt, after.Prompt) {
		prevValue := generation.ClonePromptTokens(before.Prompt)
		afterValue := generation.ClonePromptTokens(after.Prompt)
		patch.Prompt = &prevValue
		patch.ExpectedPrompt = &afterValue
		patch.ExpectedPromptSlotSources = node.ExtractPromptSlotSources(prevValue, before.References)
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

	beforeRefs := node.SanitizeReferenceSlots(before.References)
	afterRefs := node.SanitizeReferenceSlots(after.References)
	if !slices.EqualFunc(beforeRefs, afterRefs, node.ReferenceSlotEqual) {
		patch.ReferenceRestore = &node.ReferenceRestorePatch{
			Before: beforeRefs,
			After:  afterRefs,
		}
		changed = true
	}

	return patch, changed
}
