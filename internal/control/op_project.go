package control

import (
	"context"
	"crypto/rand"
	"errors"
	"strings"

	"github.com/k-azv/kurobako/internal/controlwire"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
)

func registerProjectOps(s *Server) {
	registerOp(s, controlwire.OpProjectList, s.handleProjectList)
	registerOp(s, controlwire.OpProjectGet, s.handleProjectGet)
	registerOp(s, controlwire.OpProjectCreate, s.handleProjectCreate)
	registerOp(s, controlwire.OpProjectUpdate, s.handleProjectUpdate)
	registerOp(s, controlwire.OpProjectDuplicate, s.handleProjectDuplicate)
	registerOp(s, controlwire.OpProjectExport, s.handleProjectExport)
	registerOp(s, controlwire.OpProjectDelete, s.handleProjectDelete)
}

func (s *Server) requireProjects() (*project.Service, error) {
	if s.opts.Services == nil || s.opts.Services.Projects == nil {
		return nil, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	return s.opts.Services.Projects, nil
}

func projectSummaryFromDomain(p project.Project) controlwire.ProjectSummary {
	return controlwire.ProjectSummary{
		ID:   p.ID,
		Name: p.Name,
		Viewport: controlwire.ProjectViewport{
			X:    p.Viewport.X,
			Y:    p.Viewport.Y,
			Zoom: p.Viewport.Zoom,
		},
		NodeCount:      p.NodeCount,
		AssetCount:     p.AssetCount,
		CreatedAt:      p.CreatedAt,
		UpdatedAt:      p.UpdatedAt,
		PinnedAt:       p.PinnedAt,
		CoverMediaKind: p.CoverMediaKind,
	}
}

func (s *Server) handleProjectList(ctx context.Context, req controlwire.ProjectListRequest) (controlwire.ProjectListResult, error) {
	projects, err := s.requireProjects()
	if err != nil {
		return controlwire.ProjectListResult{}, err
	}
	limit, offset, ok := controlwire.NormalizePagination(req.Limit, req.Offset)
	if !ok {
		return controlwire.ProjectListResult{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"field": "limit/offset"})
	}
	all, err := projects.ListProjects(ctx)
	if err != nil {
		return controlwire.ProjectListResult{}, err
	}
	page, hasMore := controlwire.SlicePage(all, limit, offset)
	items := make([]controlwire.ProjectSummary, 0, len(page))
	for _, p := range page {
		items = append(items, projectSummaryFromDomain(p))
	}
	return controlwire.ProjectListResult{
		Items:   items,
		Total:   len(all),
		Limit:   limit,
		Offset:  offset,
		HasMore: hasMore,
	}, nil
}

func (s *Server) handleProjectGet(ctx context.Context, req controlwire.ProjectGetRequest) (controlwire.ProjectSummary, error) {
	projects, err := s.requireProjects()
	if err != nil {
		return controlwire.ProjectSummary{}, err
	}
	id := strings.TrimSpace(req.ProjectID)
	if id == "" {
		return controlwire.ProjectSummary{}, platform.NewAppError(controlwire.CodeProjectIDRequired, nil)
	}
	p, err := projects.GetProject(ctx, id)
	if err != nil {
		return controlwire.ProjectSummary{}, err
	}
	return projectSummaryFromDomain(p), nil
}

func (s *Server) handleProjectCreate(ctx context.Context, req controlwire.ProjectCreateRequest) (controlwire.ProjectSummary, error) {
	projects, err := s.requireProjects()
	if err != nil {
		return controlwire.ProjectSummary{}, err
	}
	p, err := projects.CreateProject(ctx, req.Name)
	if err != nil {
		return controlwire.ProjectSummary{}, err
	}
	return projectSummaryFromDomain(p), nil
}

func (s *Server) handleProjectUpdate(ctx context.Context, req controlwire.ProjectUpdateRequest) (controlwire.ProjectSummary, error) {
	projects, err := s.requireProjects()
	if err != nil {
		return controlwire.ProjectSummary{}, err
	}
	id := strings.TrimSpace(req.ProjectID)
	if id == "" {
		return controlwire.ProjectSummary{}, platform.NewAppError(controlwire.CodeProjectIDRequired, nil)
	}
	p, err := projects.RenameProject(ctx, id, req.Name)
	if err != nil {
		return controlwire.ProjectSummary{}, err
	}
	return projectSummaryFromDomain(p), nil
}

func (s *Server) handleProjectDuplicate(ctx context.Context, req controlwire.ProjectDuplicateRequest) (controlwire.ProjectSummary, error) {
	projects, err := s.requireProjects()
	if err != nil {
		return controlwire.ProjectSummary{}, err
	}
	id := strings.TrimSpace(req.ProjectID)
	if id == "" {
		return controlwire.ProjectSummary{}, platform.NewAppError(controlwire.CodeProjectIDRequired, nil)
	}
	p, err := projects.DuplicateProject(ctx, id, "Copy")
	if err != nil {
		return controlwire.ProjectSummary{}, err
	}
	return projectSummaryFromDomain(p), nil
}

func (s *Server) handleProjectExport(ctx context.Context, req controlwire.ProjectExportRequest) (controlwire.ProjectExportResult, error) {
	projects, err := s.requireProjects()
	if err != nil {
		return controlwire.ProjectExportResult{}, err
	}
	projectID := strings.TrimSpace(req.ProjectID)
	if projectID == "" {
		return controlwire.ProjectExportResult{}, platform.NewAppError(controlwire.CodeProjectIDRequired, nil)
	}
	targetDir := strings.TrimSpace(req.TargetDir)
	if targetDir == "" {
		return controlwire.ProjectExportResult{}, platform.NewAppError(controlwire.CodeExportPathRequired, nil)
	}
	source := project.BatchExportSource(strings.TrimSpace(req.Source))
	if source == "" {
		source = project.BatchExportSourceCanvasNodes
	}
	if source != project.BatchExportSourceCanvasNodes && source != project.BatchExportSourceProjectAssets {
		return controlwire.ProjectExportResult{}, platform.NewAppError(controlwire.CodeExportInvalidSource, nil)
	}

	candidates, err := projects.GetBatchExportCandidates(ctx, projectID)
	if err != nil {
		return controlwire.ProjectExportResult{}, err
	}
	items := buildExportItems(source, candidates, req.IDs)
	jobID := "cli-" + rand.Text()
	if len(items) == 0 {
		if s.opts.Services.Assets == nil {
			return controlwire.ProjectExportResult{}, platform.NewAppError(controlwire.CodeExportFailed, nil)
		}
		cleanAbs, _, err := s.opts.Services.Assets.ValidateExportTargetDir(targetDir)
		if err != nil {
			return controlwire.ProjectExportResult{}, err
		}
		return controlwire.ProjectExportResult{
			JobID:     jobID,
			TargetDir: cleanAbs,
			Items:     []controlwire.ProjectExportItemResult{},
		}, nil
	}

	res, err := projects.ExportProjectBatch(ctx, project.BatchExportRequest{
		ProjectID: projectID,
		JobID:     jobID,
		Source:    source,
		TargetDir: targetDir,
		Items:     items,
	}, nil)
	if err != nil {
		return controlwire.ProjectExportResult{}, err
	}
	outItems := make([]controlwire.ProjectExportItemResult, len(res.Items))
	for i, item := range res.Items {
		outItems[i] = controlwire.ProjectExportItemResult{
			ID:          item.ID,
			DisplayName: item.DisplayName,
			Status:      string(item.Status),
			FileName:    item.FileName,
			FilePath:    item.FilePath,
			DedupOfID:   item.DedupOfID,
			ErrorCode:   item.ErrorCode,
			ErrorParams: item.ErrorParams,
		}
	}
	return controlwire.ProjectExportResult{
		JobID:          res.JobID,
		TargetDir:      res.TargetDir,
		TotalSelected:  res.TotalSelected,
		PlannedFiles:   res.PlannedFiles,
		ExportedCount:  res.ExportedCount,
		DedupedCount:   res.DedupedCount,
		FailedCount:    res.FailedCount,
		CancelledCount: res.CancelledCount,
		Items:          outItems,
	}, nil
}

func (s *Server) handleProjectDelete(ctx context.Context, req controlwire.ProjectDeleteRequest) (controlwire.ProjectDeleteResult, error) {
	projects, err := s.requireProjects()
	if err != nil {
		return controlwire.ProjectDeleteResult{}, err
	}
	id := strings.TrimSpace(req.ProjectID)
	if id == "" {
		return controlwire.ProjectDeleteResult{}, platform.NewAppError(controlwire.CodeProjectIDRequired, nil)
	}
	p, err := projects.GetProject(ctx, id)
	if err != nil {
		return controlwire.ProjectDeleteResult{}, err
	}
	if !req.Apply {
		hasActive, err := generation.HasNonTerminalProjectTasks(ctx, s.opts.Services.Store, id)
		if err != nil {
			return controlwire.ProjectDeleteResult{}, err
		}
		return controlwire.ProjectDeleteResult{
			DryRun:         true,
			Deleted:        false,
			ProjectID:      p.ID,
			Name:           p.Name,
			NodeCount:      p.NodeCount,
			AssetCount:     p.AssetCount,
			HasActiveTasks: hasActive,
			CanDelete:      !hasActive,
			UndoCleared:    false,
		}, nil
	}
	err = projects.DeleteProject(ctx, id)
	undoCleared := false
	if (err == nil || errors.Is(err, project.ErrProjectReclaimFailed)) && s.opts.Services.Undo != nil {
		if clearErr := s.opts.Services.Undo.ClearProject(ctx, id); clearErr == nil {
			undoCleared = true
		}
	}
	if err != nil {
		return controlwire.ProjectDeleteResult{}, err
	}
	return controlwire.ProjectDeleteResult{
		DryRun:         false,
		Deleted:        true,
		ProjectID:      p.ID,
		Name:           p.Name,
		NodeCount:      p.NodeCount,
		AssetCount:     p.AssetCount,
		HasActiveTasks: false,
		CanDelete:      true,
		UndoCleared:    undoCleared,
	}, nil
}

func buildExportItems(source project.BatchExportSource, candidates project.BatchExportCandidates, filterIDs []string) []project.BatchExportItemRequest {
	if source == project.BatchExportSourceProjectAssets {
		byID := make(map[string]project.BatchExportAssetCandidate, len(candidates.ProjectAssets))
		for _, c := range candidates.ProjectAssets {
			byID[c.AssetID] = c
		}
		if len(filterIDs) == 0 {
			items := make([]project.BatchExportItemRequest, 0, len(candidates.ProjectAssets))
			for _, c := range candidates.ProjectAssets {
				items = append(items, project.BatchExportItemRequest{ID: c.AssetID, DisplayName: c.Name})
			}
			return items
		}
		items := make([]project.BatchExportItemRequest, 0, len(filterIDs))
		for _, rawID := range filterIDs {
			id := strings.TrimSpace(rawID)
			if id == "" {
				continue
			}
			if c, ok := byID[id]; ok {
				items = append(items, project.BatchExportItemRequest{ID: c.AssetID, DisplayName: c.Name})
			} else {
				items = append(items, project.BatchExportItemRequest{ID: id})
			}
		}
		return items
	}

	byID := make(map[string]project.BatchExportCanvasNodeCandidate, len(candidates.CanvasNodes))
	for _, c := range candidates.CanvasNodes {
		byID[c.NodeID] = c
	}
	if len(filterIDs) == 0 {
		items := make([]project.BatchExportItemRequest, 0, len(candidates.CanvasNodes))
		for _, c := range candidates.CanvasNodes {
			items = append(items, project.BatchExportItemRequest{
				ID:               c.NodeID,
				DisplayName:      c.Name,
				ExpectedAssetID:  c.AssetID,
				ExpectedTextHash: c.TextHash,
			})
		}
		return items
	}
	items := make([]project.BatchExportItemRequest, 0, len(filterIDs))
	for _, rawID := range filterIDs {
		id := strings.TrimSpace(rawID)
		if id == "" {
			continue
		}
		if c, ok := byID[id]; ok {
			items = append(items, project.BatchExportItemRequest{
				ID:               c.NodeID,
				DisplayName:      c.Name,
				ExpectedAssetID:  c.AssetID,
				ExpectedTextHash: c.TextHash,
			})
		} else {
			items = append(items, project.BatchExportItemRequest{ID: id})
		}
	}
	return items
}
