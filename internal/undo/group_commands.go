package undo

import (
	"context"
	"errors"
	"slices"

	"github.com/k-azv/kurobako/internal/project"
)

type groupMembershipCommand struct {
	opKind                string
	projectID             string
	request               project.ApplyCanvasGroupMembershipRequest
	pickFirstAppliedGroup bool
}

func (cmd groupMembershipCommand) kind() string { return cmd.opKind }

func (cmd groupMembershipCommand) apply(ctx context.Context, service *Service) (applyOutcome, error) {
	result, err := service.projects.ApplyCanvasGroupMembership(ctx, cmd.projectID, cmd.request)
	if errors.Is(err, project.ErrCanvasGroupNotFound) {
		return applyOutcome{applied: false, noticeCode: NoticeTargetsUnavailableSkipped}, nil
	}
	if err != nil {
		return applyOutcome{}, err
	}
	if !result.Changed {
		return applyOutcome{applied: false, noticeCode: NoticeTargetsUnavailableSkipped}, nil
	}
	targetGroupID := result.TargetGroupID
	if targetGroupID == "" && cmd.pickFirstAppliedGroup {
		for _, change := range result.AppliedChanges {
			if change.GroupID != "" && !slices.Contains(result.DeletedGroupIDs, change.GroupID) {
				targetGroupID = change.GroupID
				break
			}
		}
	}
	inverseOnlyIf := make(map[string]string, len(result.AppliedChanges))
	for _, change := range result.AppliedChanges {
		inverseOnlyIf[change.NodeID] = change.GroupID
	}
	return applyOutcome{
		applied:       true,
		targetGroupID: targetGroupID,
		inverse: groupMembershipCommand{
			opKind:    cmd.opKind,
			projectID: cmd.projectID,
			request: project.ApplyCanvasGroupMembershipRequest{
				EnsureGroups:       result.AffectedGroups,
				Changes:            result.PreviousChanges,
				OnlyIfCurrentGroup: inverseOnlyIf,
				PruneGroupIDs:      result.CreatedGroupIDs,
			},
			pickFirstAppliedGroup: !cmd.pickFirstAppliedGroup,
		},
	}, nil
}

type renameGroupCommand struct {
	projectID        string
	groupID          string
	targetName       string
	targetNameIsAuto bool
}

func (renameGroupCommand) kind() string { return KindRenameGroup }

func (cmd renameGroupCommand) apply(ctx context.Context, service *Service) (applyOutcome, error) {
	_, before, changed, err := service.projects.RestoreCanvasGroupNameCaptured(
		ctx, cmd.projectID, cmd.groupID, cmd.targetName, cmd.targetNameIsAuto,
	)
	if errors.Is(err, project.ErrCanvasGroupNotFound) {
		return applyOutcome{applied: false, noticeCode: NoticeTargetsUnavailableSkipped}, nil
	}
	if err != nil {
		return applyOutcome{}, err
	}
	if !changed {
		return applyOutcome{applied: false, noticeCode: NoticeTargetsUnavailableSkipped}, nil
	}
	return applyOutcome{
		applied:       true,
		targetGroupID: cmd.groupID,
		inverse: renameGroupCommand{
			projectID:        cmd.projectID,
			groupID:          cmd.groupID,
			targetName:       before.Name,
			targetNameIsAuto: before.NameIsAuto,
		},
	}, nil
}

type recolorGroupCommand struct {
	projectID   string
	groupID     string
	targetColor string
}

func (recolorGroupCommand) kind() string { return KindRecolorGroup }

func (cmd recolorGroupCommand) apply(ctx context.Context, service *Service) (applyOutcome, error) {
	_, before, changed, err := service.projects.UpdateCanvasGroupColorCaptured(
		ctx, cmd.projectID, cmd.groupID, cmd.targetColor,
	)
	if errors.Is(err, project.ErrCanvasGroupNotFound) {
		return applyOutcome{applied: false, noticeCode: NoticeTargetsUnavailableSkipped}, nil
	}
	if err != nil {
		return applyOutcome{}, err
	}
	if !changed {
		return applyOutcome{applied: false, noticeCode: NoticeTargetsUnavailableSkipped}, nil
	}
	return applyOutcome{
		applied:       true,
		targetGroupID: cmd.groupID,
		inverse: recolorGroupCommand{
			projectID:   cmd.projectID,
			groupID:     cmd.groupID,
			targetColor: before.Color,
		},
	}, nil
}

func (service *Service) CreateCanvasGroup(
	ctx context.Context,
	projectID string,
	nodeIDs []string,
	defaultNamePrefix string,
) (project.CreateCanvasGroupResult, error) {
	var (
		result project.CreateCanvasGroupResult
		runErr error
	)
	service.runProjectUndoable(projectID, func(stack *projectStack, epoch uint64) bool {
		result, runErr = service.projects.CreateCanvasGroup(ctx, projectID, nodeIDs, defaultNamePrefix)
		if runErr != nil || !result.Changed {
			return false
		}
		previousChanges := make([]project.CanvasGroupMemberChange, 0, len(result.MemberNodeIDs))
		onlyIfCurrent := make(map[string]string, len(result.MemberNodeIDs))
		for _, nodeID := range result.MemberNodeIDs {
			previousChanges = append(previousChanges, project.CanvasGroupMemberChange{
				NodeID:  nodeID,
				GroupID: result.PreviousGroups[nodeID],
			})
			onlyIfCurrent[nodeID] = result.Group.ID
		}
		_, pushed := service.pushOnStack(projectID, stack, epoch, groupMembershipCommand{
			opKind:    KindCreateGroup,
			projectID: projectID,
			request: project.ApplyCanvasGroupMembershipRequest{
				EnsureGroups:       result.AffectedGroups,
				Changes:            previousChanges,
				OnlyIfCurrentGroup: onlyIfCurrent,
				PruneGroupIDs:      []string{result.Group.ID},
			},
			pickFirstAppliedGroup: true,
		})
		return pushed
	})
	if runErr != nil {
		return project.CreateCanvasGroupResult{}, runErr
	}
	return result, nil
}

func (service *Service) UngroupCanvasGroup(
	ctx context.Context,
	projectID, groupID string,
) (project.UngroupCanvasGroupResult, error) {
	var (
		result project.UngroupCanvasGroupResult
		runErr error
	)
	service.runProjectUndoable(projectID, func(stack *projectStack, epoch uint64) bool {
		result, runErr = service.projects.UngroupCanvasGroup(ctx, projectID, groupID)
		if runErr != nil || !result.Changed {
			return false
		}
		changes := make([]project.CanvasGroupMemberChange, 0, len(result.MemberNodeIDs))
		onlyIfCurrent := make(map[string]string, len(result.MemberNodeIDs))
		for _, nodeID := range result.MemberNodeIDs {
			changes = append(changes, project.CanvasGroupMemberChange{
				NodeID:  nodeID,
				GroupID: result.Group.ID,
			})
			onlyIfCurrent[nodeID] = ""
		}
		_, pushed := service.pushOnStack(projectID, stack, epoch, groupMembershipCommand{
			opKind:    KindUngroup,
			projectID: projectID,
			request: project.ApplyCanvasGroupMembershipRequest{
				EnsureGroups:       []project.CanvasGroup{result.Group},
				Changes:            changes,
				OnlyIfCurrentGroup: onlyIfCurrent,
			},
		})
		return pushed
	})
	if runErr != nil {
		return project.UngroupCanvasGroupResult{}, runErr
	}
	return result, nil
}

func (service *Service) RenameCanvasGroup(
	ctx context.Context,
	projectID, groupID, name, defaultNamePrefix string,
) (project.CanvasGroup, error) {
	var (
		after  project.CanvasGroup
		runErr error
	)
	service.runProjectUndoable(projectID, func(stack *projectStack, epoch uint64) bool {
		var (
			before  project.CanvasGroup
			changed bool
		)
		after, before, changed, runErr = service.projects.RenameCanvasGroupCaptured(
			ctx, projectID, groupID, name, defaultNamePrefix,
		)
		if runErr != nil || !changed {
			return false
		}
		_, pushed := service.pushOnStack(projectID, stack, epoch, renameGroupCommand{
			projectID:        projectID,
			groupID:          groupID,
			targetName:       before.Name,
			targetNameIsAuto: before.NameIsAuto,
		})
		return pushed
	})
	if runErr != nil {
		return project.CanvasGroup{}, runErr
	}
	return after, nil
}

func (service *Service) UpdateCanvasGroupColor(
	ctx context.Context,
	projectID, groupID, color string,
) (project.CanvasGroup, error) {
	var (
		after  project.CanvasGroup
		runErr error
	)
	service.runProjectUndoable(projectID, func(stack *projectStack, epoch uint64) bool {
		var (
			before  project.CanvasGroup
			changed bool
		)
		after, before, changed, runErr = service.projects.UpdateCanvasGroupColorCaptured(
			ctx, projectID, groupID, color,
		)
		if runErr != nil || !changed {
			return false
		}
		_, pushed := service.pushOnStack(projectID, stack, epoch, recolorGroupCommand{
			projectID:   projectID,
			groupID:     groupID,
			targetColor: before.Color,
		})
		return pushed
	})
	if runErr != nil {
		return project.CanvasGroup{}, runErr
	}
	return after, nil
}

func (service *Service) MoveCanvasGroup(
	ctx context.Context,
	projectID, groupID string,
	groupZIndex int,
	positions []project.Position,
) error {
	var runErr error
	service.runProjectUndoable(projectID, func(stack *projectStack, epoch uint64) bool {
		beforeGroupZ, groupZChanged, beforePositions, _, err := service.projects.MoveCanvasGroupCaptured(
			ctx, projectID, groupID, groupZIndex, positions,
		)
		if err != nil {
			runErr = err
			return false
		}
		if !groupZChanged && len(beforePositions) == 0 {
			return false
		}
		_, pushed := service.pushOnStack(projectID, stack, epoch, moveNodesCommand{
			projectID:   projectID,
			positions:   beforePositions,
			groupID:     groupID,
			groupZIndex: beforeGroupZ,
			hasGroup:    true,
		})
		return pushed
	})
	return runErr
}

func (service *Service) AddNodesToGroup(
	ctx context.Context,
	projectID, groupID string,
	positions []project.Position,
) (project.ApplyCanvasGroupMembershipResult, error) {
	var (
		result project.ApplyCanvasGroupMembershipResult
		runErr error
	)
	service.runProjectUndoable(projectID, func(stack *projectStack, epoch uint64) bool {
		result, runErr = service.projects.AddNodesToGroup(ctx, projectID, groupID, positions)
		if runErr != nil || !result.Changed {
			return false
		}
		onlyIfCurrent := make(map[string]string, len(result.AppliedChanges))
		for _, change := range result.AppliedChanges {
			onlyIfCurrent[change.NodeID] = change.GroupID
		}
		_, pushed := service.pushOnStack(projectID, stack, epoch, groupMembershipCommand{
			opKind:    KindUpdateGroupMembers,
			projectID: projectID,
			request: project.ApplyCanvasGroupMembershipRequest{
				Changes:            result.PreviousChanges,
				OnlyIfCurrentGroup: onlyIfCurrent,
			},
			pickFirstAppliedGroup: true,
		})
		return pushed
	})
	if runErr != nil {
		return project.ApplyCanvasGroupMembershipResult{}, runErr
	}
	return result, nil
}

func (service *Service) RemoveNodesFromGroup(
	ctx context.Context,
	projectID string,
	nodeIDs []string,
) (project.ApplyCanvasGroupMembershipResult, error) {
	var (
		result project.ApplyCanvasGroupMembershipResult
		runErr error
	)
	service.runProjectUndoable(projectID, func(stack *projectStack, epoch uint64) bool {
		result, runErr = service.projects.RemoveNodesFromGroup(ctx, projectID, nodeIDs)
		if runErr != nil || !result.Changed {
			return false
		}
		onlyIfCurrent := make(map[string]string, len(result.AppliedChanges))
		for _, change := range result.AppliedChanges {
			onlyIfCurrent[change.NodeID] = change.GroupID
		}
		_, pushed := service.pushOnStack(projectID, stack, epoch, groupMembershipCommand{
			opKind:    KindUpdateGroupMembers,
			projectID: projectID,
			request: project.ApplyCanvasGroupMembershipRequest{
				EnsureGroups:       result.AffectedGroups,
				Changes:            result.PreviousChanges,
				OnlyIfCurrentGroup: onlyIfCurrent,
			},
			pickFirstAppliedGroup: true,
		})
		return pushed
	})
	if runErr != nil {
		return project.ApplyCanvasGroupMembershipResult{}, runErr
	}
	return result, nil
}
