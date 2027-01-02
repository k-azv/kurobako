package control

import (
	"context"
	"sort"
	"strings"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/controlwire"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
)

const textPreviewMaxRunes = 160

func registerCanvasOps(s *Server) {
	registerOp(s, controlwire.OpCanvasGet, s.handleCanvasGet)
	registerOp(s, controlwire.OpCanvasGroupCreate, s.handleCanvasGroupCreate)
	registerOp(s, controlwire.OpCanvasGroupUpdate, s.handleCanvasGroupUpdate)
	registerOp(s, controlwire.OpCanvasGroupUngroup, s.handleCanvasGroupUngroup)
}

func (s *Server) handleCanvasGet(ctx context.Context, req controlwire.CanvasGetRequest) (controlwire.CanvasGetResult, error) {
	projectID := strings.TrimSpace(req.ProjectID)
	if projectID == "" {
		return controlwire.CanvasGetResult{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"arg": "project_id"})
	}
	services := s.opts.Services
	if services == nil {
		return controlwire.CanvasGetResult{}, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	canvas, err := services.Projects.GetCanvas(ctx, projectID)
	if err != nil {
		return controlwire.CanvasGetResult{}, err
	}

	textAssetIDs := make([]string, 0)
	for _, entry := range canvas.Nodes {
		if entry.Node.Type == generation.NodeKindText && entry.Node.CurrentAssetID != "" {
			textAssetIDs = append(textAssetIDs, entry.Node.CurrentAssetID)
		}
	}
	textAssets := map[string]asset.Asset{}
	if len(textAssetIDs) > 0 {
		textAssets, err = services.Assets.GetAssets(ctx, textAssetIDs)
		if err != nil {
			return controlwire.CanvasGetResult{}, err
		}
	}

	latestByNode := map[string]*controlwire.CanvasLatestTaskSummary{}
	if services.Catalog != nil {
		snap, snapErr := services.Catalog.GetProjectTasksSnapshot(ctx, projectID, 1)
		if snapErr != nil {
			return controlwire.CanvasGetResult{}, snapErr
		}
		latestByNode = pickLatestTasksByNode(snap.NodeLatestTasks)
	}

	filterGroup := strings.TrimSpace(req.GroupID)
	filterType := strings.TrimSpace(req.Type)
	filterSearch := strings.ToLower(strings.TrimSpace(req.Search))
	hasFilter := filterGroup != "" || filterType != "" || filterSearch != ""

	nodesOut := make([]controlwire.CanvasNodeSummary, 0, len(canvas.Nodes))
	matchedNodeIDs := make(map[string]bool, len(canvas.Nodes))
	matchedMembersByGroup := map[string][]string{}
	allMembersByGroup := map[string][]string{}
	allEdges := make([]controlwire.CanvasEdgeSummary, 0)

	for _, entry := range canvas.Nodes {
		n := entry.Node
		if entry.GroupID != "" {
			allMembersByGroup[entry.GroupID] = append(allMembersByGroup[entry.GroupID], n.ID)
		}

		cfg, cfgErr := services.Nodes.GetNodeConfig(ctx, n.ID)
		if cfgErr != nil {
			return controlwire.CanvasGetResult{}, cfgErr
		}
		for _, slot := range cfg.References {
			if slot.Kind != "node_reference" || slot.SourceNodeID == "" {
				continue
			}
			allEdges = append(allEdges, controlwire.CanvasEdgeSummary{
				SourceNodeID: slot.SourceNodeID,
				TargetNodeID: n.ID,
				SlotID:       slot.ID,
				Role:         slot.Role,
			})
		}

		textBody := ""
		if n.Type == generation.NodeKindText && n.CurrentAssetID != "" {
			if rec, ok := textAssets[n.CurrentAssetID]; ok {
				textBody = rec.TextBody
			}
		}

		if filterGroup != "" && entry.GroupID != filterGroup {
			continue
		}
		if filterType != "" && n.Type != filterType {
			continue
		}
		if filterSearch != "" {
			if !strings.Contains(strings.ToLower(n.Name), filterSearch) &&
				!strings.Contains(strings.ToLower(n.ID), filterSearch) &&
				!strings.Contains(strings.ToLower(textBody), filterSearch) {
				continue
			}
		}

		summary := controlwire.CanvasNodeSummary{
			ID:                n.ID,
			Name:              n.Name,
			Type:              n.Type,
			TypeLocked:        n.TypeLocked,
			GroupID:           entry.GroupID,
			X:                 entry.X,
			Y:                 entry.Y,
			Width:             entry.Width,
			Height:            entry.Height,
			SelectedVersionID: n.SelectedVersionID,
			VersionCount:      n.VersionCount,
			ConfigSummary: &controlwire.CanvasConfigSummary{
				ProviderID:       cfg.ProviderID,
				ModelID:          cfg.ModelID,
				InputMode:        cfg.InputMode,
				Revision:         cfg.Revision,
				CanSubmit:        cfg.Evaluated.CanSubmit,
				SubmitErrorCount: len(cfg.Evaluated.SubmitErrors),
			},
			LatestTask: latestByNode[n.ID],
		}
		if n.Type == generation.NodeKindText {
			preview, truncated, length := truncatePreviewRunes(textBody, textPreviewMaxRunes)
			summary.TextPreview = &preview
			summary.TextTruncated = &truncated
			summary.TextLength = &length
		} else {
			summary.CurrentAssetID = n.CurrentAssetID
			if n.Media != nil {
				summary.Media = &controlwire.CanvasMediaSpec{
					MIMEType:   n.Media.MIMEType,
					Width:      n.Media.Width,
					Height:     n.Media.Height,
					DurationMS: n.Media.DurationMS,
					SizeBytes:  n.Media.SizeBytes,
				}
			}
		}
		nodesOut = append(nodesOut, summary)
		matchedNodeIDs[n.ID] = true
		if entry.GroupID != "" {
			matchedMembersByGroup[entry.GroupID] = append(matchedMembersByGroup[entry.GroupID], n.ID)
		}
	}

	groupsOut := make([]controlwire.CanvasGroupSummary, 0, len(canvas.Groups))
	for _, g := range canvas.Groups {
		if filterGroup != "" && g.ID != filterGroup {
			continue
		}
		members := allMembersByGroup[g.ID]
		if hasFilter {
			members = matchedMembersByGroup[g.ID]
			if filterGroup == "" && len(members) == 0 {
				continue
			}
		}
		if members == nil {
			members = []string{}
		}
		groupsOut = append(groupsOut, controlwire.CanvasGroupSummary{
			ID:            g.ID,
			Name:          g.Name,
			Color:         g.Color,
			MemberNodeIDs: members,
		})
	}

	edgesOut := make([]controlwire.CanvasEdgeSummary, 0, len(allEdges))
	for _, edge := range allEdges {
		if hasFilter && !matchedNodeIDs[edge.SourceNodeID] && !matchedNodeIDs[edge.TargetNodeID] {
			continue
		}
		edgesOut = append(edgesOut, edge)
	}
	sort.Slice(edgesOut, func(i, j int) bool {
		if edgesOut[i].TargetNodeID != edgesOut[j].TargetNodeID {
			return edgesOut[i].TargetNodeID < edgesOut[j].TargetNodeID
		}
		if edgesOut[i].SourceNodeID != edgesOut[j].SourceNodeID {
			return edgesOut[i].SourceNodeID < edgesOut[j].SourceNodeID
		}
		return edgesOut[i].SlotID < edgesOut[j].SlotID
	})

	return controlwire.CanvasGetResult{
		Project: controlwire.CanvasProjectSummary{
			ID:        canvas.Project.ID,
			Name:      canvas.Project.Name,
			UpdatedAt: canvas.Project.UpdatedAt,
		},
		Summary: controlwire.CanvasSummary{
			NodeCount:  len(nodesOut),
			GroupCount: len(groupsOut),
			EdgeCount:  len(edgesOut),
		},
		Groups: groupsOut,
		Nodes:  nodesOut,
		Edges:  edgesOut,
	}, nil
}

func truncatePreviewRunes(text string, limit int) (string, bool, int) {
	runes := []rune(text)
	total := len(runes)
	if limit <= 0 {
		return "", total > 0, total
	}
	if total <= limit {
		return text, false, total
	}
	return string(runes[:limit]), true, total
}

func pickLatestTasksByNode(tasks []generation.TaskSummary) map[string]*controlwire.CanvasLatestTaskSummary {
	chosen := map[string]generation.TaskSummary{}
	for _, task := range tasks {
		if task.NodeID == "" {
			continue
		}
		prev, exists := chosen[task.NodeID]
		if !exists || taskComesBefore(task, prev) {
			chosen[task.NodeID] = task
		}
	}
	out := make(map[string]*controlwire.CanvasLatestTaskSummary, len(chosen))
	for nodeID, task := range chosen {
		out[nodeID] = toLatestTaskSummary(task)
	}
	return out
}

func taskComesBefore(left, right generation.TaskSummary) bool {
	if left.CreatedAt != right.CreatedAt {
		return left.CreatedAt > right.CreatedAt
	}
	if left.ID != right.ID {
		return left.ID > right.ID
	}
	return left.BatchIndex < right.BatchIndex
}

func toLatestTaskSummary(task generation.TaskSummary) *controlwire.CanvasLatestTaskSummary {
	summary := &controlwire.CanvasLatestTaskSummary{
		ID:        task.ID,
		Status:    string(task.Status),
		ErrorCode: task.ErrorCode,
	}
	if task.Progress > 0 {
		progress := task.Progress
		summary.Progress = &progress
	}
	return summary
}

func (s *Server) handleCanvasGroupCreate(ctx context.Context, req controlwire.CanvasGroupCreateRequest) (controlwire.CanvasGroupResult, error) {
	services := s.opts.Services
	if services == nil {
		return controlwire.CanvasGroupResult{}, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	res, err := services.Projects.CreateCanvasGroupWithOptions(ctx, req.ProjectID, req.NodeIDs, req.Name, req.Color, "Group")
	if err != nil {
		return controlwire.CanvasGroupResult{}, err
	}
	members := res.MemberNodeIDs
	if members == nil {
		members = []string{}
	}
	return controlwire.CanvasGroupResult{
		ID:            res.Group.ID,
		ProjectID:     res.Group.ProjectID,
		Name:          res.Group.Name,
		Color:         res.Group.Color,
		MemberNodeIDs: members,
		Changed:       res.Changed,
	}, nil
}

func (s *Server) handleCanvasGroupUpdate(ctx context.Context, req controlwire.CanvasGroupUpdateRequest) (controlwire.CanvasGroupResult, error) {
	services := s.opts.Services
	if services == nil {
		return controlwire.CanvasGroupResult{}, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	res, err := services.Projects.UpdateCanvasGroup(ctx, project.UpdateCanvasGroupRequest{
		ProjectID:     req.ProjectID,
		GroupID:       req.GroupID,
		HasName:       req.HasName,
		Name:          req.Name,
		HasColor:      req.HasColor,
		Color:         req.Color,
		AddNodeIDs:    req.AddNodeIDs,
		RemoveNodeIDs: req.RemoveNodeIDs,
	})
	if err != nil {
		return controlwire.CanvasGroupResult{}, err
	}
	members := res.MemberNodeIDs
	if members == nil {
		members = []string{}
	}
	return controlwire.CanvasGroupResult{
		ID:            res.Group.ID,
		ProjectID:     res.Group.ProjectID,
		Name:          res.Group.Name,
		Color:         res.Group.Color,
		MemberNodeIDs: members,
		Changed:       res.Changed,
	}, nil
}

func (s *Server) handleCanvasGroupUngroup(ctx context.Context, req controlwire.CanvasGroupUngroupRequest) (controlwire.CanvasGroupUngroupResult, error) {
	services := s.opts.Services
	if services == nil {
		return controlwire.CanvasGroupUngroupResult{}, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	projectID := strings.TrimSpace(req.ProjectID)
	if projectID == "" {
		var err error
		projectID, err = services.Projects.ResolveCanvasGroupProjectID(ctx, req.GroupID)
		if err != nil {
			return controlwire.CanvasGroupUngroupResult{}, err
		}
	}
	res, err := services.Projects.UngroupCanvasGroup(ctx, projectID, req.GroupID)
	if err != nil {
		return controlwire.CanvasGroupUngroupResult{}, err
	}
	members := res.MemberNodeIDs
	if members == nil {
		members = []string{}
	}
	return controlwire.CanvasGroupUngroupResult{
		ID:            res.Group.ID,
		ProjectID:     res.Group.ProjectID,
		Name:          res.Group.Name,
		MemberNodeIDs: members,
		Ungrouped:     res.Changed,
	}, nil
}
