package control

import (
	"context"
	"sort"
	"strings"

	"github.com/k-azv/kurobako/internal/controlwire"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/platform"
)

func registerLibraryOps(s *Server) {
	registerOp(s, controlwire.OpLibraryList, s.handleLibraryList)
	registerOp(s, controlwire.OpLibrarySave, s.handleLibrarySave)
	registerOp(s, controlwire.OpLibraryDesignSheetList, s.handleDesignSheetList)
	registerOp(s, controlwire.OpLibraryDesignSheetGet, s.handleDesignSheetGet)
	registerOp(s, controlwire.OpLibraryDesignSheetCreate, s.handleDesignSheetCreate)
	registerOp(s, controlwire.OpLibraryDesignSheetUpdate, s.handleDesignSheetUpdate)
	registerOp(s, controlwire.OpLibraryDesignSheetDelete, s.handleDesignSheetDelete)
}

func resolveLibraryScope(rawScope, rawProjectID string) (string, string, error) {
	scope := strings.TrimSpace(rawScope)
	projectID := strings.TrimSpace(rawProjectID)
	switch scope {
	case "":
		if projectID != "" {
			return library.ScopeProject, projectID, nil
		}
		return library.ScopeGlobal, "", nil
	case library.ScopeGlobal:
		if projectID != "" {
			return "", "", platform.NewAppError(controlwire.CodeLibraryScopeMismatch, nil)
		}
		return library.ScopeGlobal, "", nil
	case library.ScopeProject:
		if projectID == "" {
			return "", "", platform.NewAppError(controlwire.CodeProjectIDRequired, nil)
		}
		return library.ScopeProject, projectID, nil
	default:
		return "", "", platform.NewAppError(controlwire.CodeInvalidLibraryScope, nil)
	}
}

func (s *Server) handleLibraryList(ctx context.Context, req controlwire.LibraryListRequest) (controlwire.LibraryListResult, error) {
	if s.opts.Services == nil || s.opts.Services.Libraries == nil {
		return controlwire.LibraryListResult{}, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	scope, projectID, err := resolveLibraryScope(req.Scope, req.ProjectID)
	if err != nil {
		return controlwire.LibraryListResult{}, err
	}
	kindFilter := strings.TrimSpace(req.Kind)
	switch kindFilter {
	case "", "asset", "saved_prompt", "design_sheet":
	default:
		return controlwire.LibraryListResult{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"flag": "kind"})
	}
	limit, offset, ok := controlwire.NormalizePagination(req.Limit, req.Offset)
	if !ok {
		return controlwire.LibraryListResult{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"field": "limit/offset"})
	}
	snap, err := s.opts.Services.Libraries.ListLibrary(ctx, scope, projectID)
	if err != nil {
		return controlwire.LibraryListResult{}, err
	}
	search := strings.ToLower(strings.TrimSpace(req.Search))
	matches := func(name, id, extra string) bool {
		if search == "" {
			return true
		}
		return strings.Contains(strings.ToLower(name), search) ||
			strings.Contains(strings.ToLower(id), search) ||
			strings.Contains(strings.ToLower(extra), search)
	}
	items := make([]controlwire.LibraryListItem, 0, len(snap.AssetItems)+len(snap.Prompts)+len(snap.DesignSheets))
	if kindFilter == "" || kindFilter == "asset" {
		for _, it := range snap.AssetItems {
			if !matches(it.Name, it.ID, it.TextBody) {
				continue
			}
			textPreview, _, _ := truncatePreviewRunes(it.TextBody, textPreviewMaxRunes)
			items = append(items, controlwire.LibraryListItem{
				EntryType:   "asset",
				ID:          it.ID,
				Scope:       it.Scope,
				ProjectID:   it.ProjectID,
				FolderID:    it.FolderID,
				Kind:        it.Kind,
				Name:        it.Name,
				BlobID:      it.BlobID,
				Media:       previewMediaSpec(it.Media),
				TextPreview: textPreview,
				CreatedAt:   it.CreatedAt,
				UpdatedAt:   it.UpdatedAt,
			})
		}
	}
	if kindFilter == "" || kindFilter == "saved_prompt" {
		for _, p := range snap.Prompts {
			promptText := formatArchivedPromptSummary(p.Prompt)
			if !matches(p.Name, p.ID, promptText) {
				continue
			}
			promptPreview, _, _ := truncatePreviewRunes(promptText, textPreviewMaxRunes)
			items = append(items, controlwire.LibraryListItem{
				EntryType:       "saved_prompt",
				ID:              p.ID,
				Scope:           p.Scope,
				ProjectID:       p.ProjectID,
				FolderID:        p.FolderID,
				Kind:            p.NodeKind,
				Name:            p.Name,
				ProviderID:      p.ProviderID,
				ModelID:         p.ModelID,
				InputMode:       p.InputMode,
				PromptPreview:   promptPreview,
				AttachmentCount: len(p.Attachments),
				CreatedAt:       p.CreatedAt,
				UpdatedAt:       p.UpdatedAt,
			})
		}
	}
	if kindFilter == "" || kindFilter == "design_sheet" {
		for _, ds := range snap.DesignSheets {
			if !matches(ds.Name, ds.ID, ds.Description) {
				continue
			}
			descPreview, _, _ := truncatePreviewRunes(ds.Description, textPreviewMaxRunes)
			items = append(items, controlwire.LibraryListItem{
				EntryType:          "design_sheet",
				ID:                 ds.ID,
				Scope:              ds.Scope,
				ProjectID:          ds.ProjectID,
				FolderID:           ds.FolderID,
				Kind:               "design_sheet",
				Name:               ds.Name,
				DescriptionPreview: descPreview,
				ItemCount:          len(ds.Items),
				CreatedAt:          ds.CreatedAt,
				UpdatedAt:          ds.UpdatedAt,
			})
		}
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].CreatedAt != items[j].CreatedAt {
			return items[i].CreatedAt < items[j].CreatedAt
		}
		if items[i].EntryType != items[j].EntryType {
			return items[i].EntryType < items[j].EntryType
		}
		return items[i].ID < items[j].ID
	})
	page, hasMore := controlwire.SlicePage(items, limit, offset)
	return controlwire.LibraryListResult{
		Items:   page,
		Total:   len(items),
		Limit:   limit,
		Offset:  offset,
		HasMore: hasMore,
	}, nil
}

func (s *Server) handleLibrarySave(ctx context.Context, req controlwire.LibrarySaveRequest) (controlwire.LibraryAssetItemResult, error) {
	if s.opts.Services == nil || s.opts.Services.Libraries == nil {
		return controlwire.LibraryAssetItemResult{}, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	assetID := strings.TrimSpace(req.AssetID)
	if assetID == "" {
		return controlwire.LibraryAssetItemResult{}, platform.NewAppError(controlwire.CodeAssetIDRequired, nil)
	}
	scope, projectID, err := resolveLibraryScope(req.Scope, req.ProjectID)
	if err != nil {
		return controlwire.LibraryAssetItemResult{}, err
	}
	item, err := s.opts.Services.Libraries.SaveProjectAssetToLibrary(ctx, library.SaveAssetToLibraryInput{
		Scope:     scope,
		ProjectID: projectID,
		FolderID:  strings.TrimSpace(req.FolderID),
		AssetID:   assetID,
		Name:      strings.TrimSpace(req.Name),
	})
	if err != nil {
		return controlwire.LibraryAssetItemResult{}, err
	}
	res := controlwire.LibraryAssetItemResult{
		ID:        item.ID,
		Scope:     item.Scope,
		ProjectID: item.ProjectID,
		FolderID:  item.FolderID,
		Kind:      item.Kind,
		Name:      item.Name,
		BlobID:    item.BlobID,
		Media:     previewMediaSpec(item.Media),
		CreatedAt: item.CreatedAt,
		UpdatedAt: item.UpdatedAt,
	}
	if item.Kind == "text" {
		body := item.TextBody
		res.TextBody = &body
	}
	return res, nil
}

func (s *Server) handleDesignSheetList(ctx context.Context, req controlwire.DesignSheetListRequest) (controlwire.DesignSheetListResult, error) {
	if s.opts.Services == nil || s.opts.Services.Libraries == nil {
		return controlwire.DesignSheetListResult{}, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	limit, offset, ok := controlwire.NormalizePagination(req.Limit, req.Offset)
	if !ok {
		return controlwire.DesignSheetListResult{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"field": "limit/offset"})
	}
	rawScope := strings.TrimSpace(req.Scope)
	projectID := strings.TrimSpace(req.ProjectID)
	var (
		sheets []library.DesignSheet
		err    error
	)
	switch {
	case rawScope == "" && projectID != "":
		sheets, err = s.opts.Services.Libraries.ListDesignSheets(ctx, projectID)
	default:
		scope, scopedProjectID, scopeErr := resolveLibraryScope(rawScope, projectID)
		if scopeErr != nil {
			return controlwire.DesignSheetListResult{}, scopeErr
		}
		var snap library.LibrarySnapshot
		snap, err = s.opts.Services.Libraries.ListLibrary(ctx, scope, scopedProjectID)
		if err == nil {
			sheets = snap.DesignSheets
		}
	}
	if err != nil {
		return controlwire.DesignSheetListResult{}, err
	}
	search := strings.ToLower(strings.TrimSpace(req.Search))
	filtered := make([]controlwire.DesignSheetSummary, 0, len(sheets))
	for _, ds := range sheets {
		if search != "" &&
			!strings.Contains(strings.ToLower(ds.Name), search) &&
			!strings.Contains(strings.ToLower(ds.ID), search) &&
			!strings.Contains(strings.ToLower(ds.Description), search) {
			continue
		}
		filtered = append(filtered, controlwire.DesignSheetSummary{
			ID:          ds.ID,
			Scope:       ds.Scope,
			ProjectID:   ds.ProjectID,
			FolderID:    ds.FolderID,
			Name:        ds.Name,
			Description: ds.Description,
			ItemCount:   len(ds.Items),
			CreatedAt:   ds.CreatedAt,
			UpdatedAt:   ds.UpdatedAt,
		})
	}
	page, hasMore := controlwire.SlicePage(filtered, limit, offset)
	return controlwire.DesignSheetListResult{
		Items:   page,
		Total:   len(filtered),
		Limit:   limit,
		Offset:  offset,
		HasMore: hasMore,
	}, nil
}

func (s *Server) handleDesignSheetGet(ctx context.Context, req controlwire.DesignSheetGetRequest) (controlwire.DesignSheetDetail, error) {
	if s.opts.Services == nil || s.opts.Services.Libraries == nil || s.opts.Services.Assets == nil {
		return controlwire.DesignSheetDetail{}, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	sheetID := strings.TrimSpace(req.DesignSheetID)
	if sheetID == "" {
		return controlwire.DesignSheetDetail{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"arg": "design_sheet_id"})
	}
	sheet, err := s.opts.Services.Libraries.GetDesignSheet(ctx, sheetID)
	if err != nil {
		return controlwire.DesignSheetDetail{}, err
	}
	return s.projectDesignSheetDetail(ctx, sheet)
}

func (s *Server) handleDesignSheetCreate(ctx context.Context, req controlwire.DesignSheetCreateRequest) (controlwire.DesignSheetDetail, error) {
	if s.opts.Services == nil || s.opts.Services.Libraries == nil || s.opts.Services.Assets == nil {
		return controlwire.DesignSheetDetail{}, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	scope, projectID, err := resolveLibraryScope(req.Scope, req.ProjectID)
	if err != nil {
		return controlwire.DesignSheetDetail{}, err
	}
	items, err := toLibraryDesignSheetItemInputs(req.Items)
	if err != nil {
		return controlwire.DesignSheetDetail{}, err
	}
	sheet, err := s.opts.Services.Libraries.CreateDesignSheet(ctx, library.CreateDesignSheetInput{
		Scope:       scope,
		ProjectID:   projectID,
		FolderID:    strings.TrimSpace(req.FolderID),
		Name:        req.Name,
		Description: req.Description,
		Items:       items,
	})
	if err != nil {
		return controlwire.DesignSheetDetail{}, err
	}
	return s.projectDesignSheetDetail(ctx, sheet)
}

func (s *Server) handleDesignSheetUpdate(ctx context.Context, req controlwire.DesignSheetUpdateRequest) (controlwire.DesignSheetDetail, error) {
	if s.opts.Services == nil || s.opts.Services.Libraries == nil || s.opts.Services.Assets == nil {
		return controlwire.DesignSheetDetail{}, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	sheetID := strings.TrimSpace(req.DesignSheetID)
	if sheetID == "" {
		return controlwire.DesignSheetDetail{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"arg": "design_sheet_id"})
	}
	if req.ClearItems && len(req.Items) > 0 {
		return controlwire.DesignSheetDetail{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"flag": "clear-items"})
	}
	current, err := s.opts.Services.Libraries.GetDesignSheet(ctx, sheetID)
	if err != nil {
		return controlwire.DesignSheetDetail{}, err
	}
	name := current.Name
	if req.Name != nil {
		name = *req.Name
	}
	description := current.Description
	if req.Description != nil {
		description = *req.Description
	}
	var items []library.DesignSheetItemInput
	switch {
	case req.ClearItems:
		items = []library.DesignSheetItemInput{}
	case req.ReplaceItems || len(req.Items) > 0:
		items, err = toLibraryDesignSheetItemInputs(req.Items)
		if err != nil {
			return controlwire.DesignSheetDetail{}, err
		}
	default:
		items = make([]library.DesignSheetItemInput, len(current.Items))
		for i, it := range current.Items {
			items[i] = library.DesignSheetItemInput{
				BlobID: it.BlobID,
				Kind:   it.Kind,
				Name:   it.Name,
			}
		}
	}
	updated, err := s.opts.Services.Libraries.UpdateDesignSheet(ctx, library.UpdateDesignSheetInput{
		ID:          sheetID,
		Name:        name,
		Description: description,
		Items:       items,
	})
	if err != nil {
		return controlwire.DesignSheetDetail{}, err
	}
	return s.projectDesignSheetDetail(ctx, updated)
}

func (s *Server) handleDesignSheetDelete(ctx context.Context, req controlwire.DesignSheetDeleteRequest) (controlwire.DesignSheetDeleteResult, error) {
	if s.opts.Services == nil || s.opts.Services.Libraries == nil {
		return controlwire.DesignSheetDeleteResult{}, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	sheetID := strings.TrimSpace(req.DesignSheetID)
	if sheetID == "" {
		return controlwire.DesignSheetDeleteResult{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"arg": "design_sheet_id"})
	}
	sheet, err := s.opts.Services.Libraries.GetDesignSheet(ctx, sheetID)
	if err != nil {
		return controlwire.DesignSheetDeleteResult{}, err
	}
	res := controlwire.DesignSheetDeleteResult{
		DesignSheetID: sheet.ID,
		Name:          sheet.Name,
		Scope:         sheet.Scope,
		ProjectID:     sheet.ProjectID,
		ItemCount:     len(sheet.Items),
		DryRun:        !req.Apply,
		Deleted:       false,
	}
	if !req.Apply {
		return res, nil
	}
	if err := s.opts.Services.Libraries.DeleteDesignSheet(ctx, sheetID); err != nil {
		return controlwire.DesignSheetDeleteResult{}, err
	}
	res.Deleted = true
	return res, nil
}

func toLibraryDesignSheetItemInputs(inputs []controlwire.DesignSheetItemInputDTO) ([]library.DesignSheetItemInput, error) {
	out := make([]library.DesignSheetItemInput, 0, len(inputs))
	for _, in := range inputs {
		filePath := strings.TrimSpace(in.FilePath)
		if filePath != "" {
			if err := validateLocalRegularFile(filePath); err != nil {
				return nil, err
			}
		}
		out = append(out, library.DesignSheetItemInput{
			ProjectAssetID: strings.TrimSpace(in.ProjectAssetID),
			LibraryItemID:  strings.TrimSpace(in.LibraryItemID),
			BlobID:         strings.TrimSpace(in.BlobID),
			SourcePath:     filePath,
			Name:           strings.TrimSpace(in.Name),
		})
	}
	return out, nil
}

func (s *Server) projectDesignSheetDetail(ctx context.Context, sheet library.DesignSheet) (controlwire.DesignSheetDetail, error) {
	items := make([]controlwire.DesignSheetItemDetail, len(sheet.Items))
	for i, it := range sheet.Items {
		filePath, err := resolveAbsBlobPath(ctx, s.opts.Services.Assets, it.BlobID)
		if err != nil {
			return controlwire.DesignSheetDetail{}, err
		}
		items[i] = controlwire.DesignSheetItemDetail{
			ID:        it.ID,
			ItemIndex: it.ItemIndex,
			Kind:      it.Kind,
			Name:      it.Name,
			BlobID:    it.BlobID,
			FilePath:  filePath,
			ReadOnly:  true,
			Media:     previewMediaSpec(it.Media),
		}
	}
	return controlwire.DesignSheetDetail{
		ID:          sheet.ID,
		Scope:       sheet.Scope,
		ProjectID:   sheet.ProjectID,
		FolderID:    sheet.FolderID,
		Name:        sheet.Name,
		Description: sheet.Description,
		Items:       items,
		CreatedAt:   sheet.CreatedAt,
		UpdatedAt:   sheet.UpdatedAt,
	}, nil
}
