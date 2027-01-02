package control

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/controlwire"
	"github.com/k-azv/kurobako/internal/platform"
)

func registerAssetOps(s *Server) {
	registerOp(s, controlwire.OpAssetList, s.handleAssetList)
	registerOp(s, controlwire.OpAssetGet, s.handleAssetGet)
	registerOp(s, controlwire.OpAssetImport, s.handleAssetImport)
	registerOp(s, controlwire.OpAssetExport, s.handleAssetExport)
	registerOp(s, controlwire.OpAssetDelete, s.handleAssetDelete)
}

func (s *Server) handleAssetList(ctx context.Context, req controlwire.AssetListRequest) (controlwire.AssetListResult, error) {
	if s.opts.Services == nil || s.opts.Services.Assets == nil {
		return controlwire.AssetListResult{}, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	projectID := strings.TrimSpace(req.ProjectID)
	if projectID == "" {
		return controlwire.AssetListResult{}, platform.NewAppError(controlwire.CodeProjectIDRequired, nil)
	}
	kindFilter := strings.TrimSpace(req.Kind)
	switch kindFilter {
	case "", "image", "video", "audio":
	default:
		return controlwire.AssetListResult{}, platform.NewAppError(controlwire.CodeInvalidMediaKind, nil)
	}
	limit, offset, ok := controlwire.NormalizePagination(req.Limit, req.Offset)
	if !ok {
		return controlwire.AssetListResult{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"field": "limit/offset"})
	}
	if err := s.opts.Services.Assets.EnsureProjectExists(ctx, projectID); err != nil {
		return controlwire.AssetListResult{}, err
	}
	records, err := s.opts.Services.Assets.ListProjectAssets(ctx, projectID)
	if err != nil {
		return controlwire.AssetListResult{}, err
	}
	search := strings.ToLower(strings.TrimSpace(req.Search))
	filtered := make([]controlwire.AssetSummaryItem, 0, len(records))
	for _, rec := range records {
		if kindFilter != "" && rec.Kind != kindFilter {
			continue
		}
		if search != "" && !strings.Contains(strings.ToLower(rec.Name), search) && !strings.Contains(strings.ToLower(rec.ID), search) {
			continue
		}
		filtered = append(filtered, controlwire.AssetSummaryItem{
			ID:            rec.ID,
			ProjectID:     rec.ProjectID,
			Kind:          rec.Kind,
			Name:          rec.Name,
			Status:        rec.Status,
			BlobID:        rec.BlobID,
			Media:         assetMediaSpec(rec),
			HasMetadata:   rec.HasMetadata,
			HasDerivation: rec.HasDerivation,
		})
	}
	page, hasMore := controlwire.SlicePage(filtered, limit, offset)
	return controlwire.AssetListResult{
		Items:   page,
		Total:   len(filtered),
		Limit:   limit,
		Offset:  offset,
		HasMore: hasMore,
	}, nil
}

func (s *Server) handleAssetGet(ctx context.Context, req controlwire.AssetGetRequest) (controlwire.AssetDetail, error) {
	if s.opts.Services == nil || s.opts.Services.Assets == nil {
		return controlwire.AssetDetail{}, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	assetID := strings.TrimSpace(req.AssetID)
	if assetID == "" {
		return controlwire.AssetDetail{}, platform.NewAppError(controlwire.CodeAssetIDRequired, nil)
	}
	svc := s.opts.Services.Assets
	rec, err := svc.GetAsset(ctx, assetID)
	if err != nil {
		return controlwire.AssetDetail{}, err
	}
	usages, err := svc.AssetUsages(ctx, assetID)
	if err != nil {
		return controlwire.AssetDetail{}, err
	}
	detail := controlwire.AssetDetail{
		ID:            rec.ID,
		ProjectID:     rec.ProjectID,
		Kind:          rec.Kind,
		Name:          rec.Name,
		Status:        rec.Status,
		Visibility:    rec.Visibility,
		BlobID:        rec.BlobID,
		Media:         assetMediaSpec(rec),
		Usages:        projectAssetUsages(usages),
		HasMetadata:   rec.HasMetadata,
		HasDerivation: rec.HasDerivation,
	}
	if rec.Kind == "text" {
		body := rec.TextBody
		detail.TextBody = &body
	} else if rec.BlobID != "" && (rec.Status == "" || rec.Status == asset.StatusReady) {
		filePath, err := resolveAbsBlobPath(ctx, svc, rec.BlobID)
		if err != nil {
			return controlwire.AssetDetail{}, err
		}
		detail.FilePath = filePath
		detail.ReadOnly = true
	}
	if rec.HasMetadata {
		meta, err := svc.GetAssetMetadata(ctx, assetID)
		if err != nil {
			return controlwire.AssetDetail{}, err
		}
		if meta != nil {
			inputs := make([]controlwire.AssetProvenanceInput, len(meta.Inputs))
			for i, in := range meta.Inputs {
				inputs[i] = controlwire.AssetProvenanceInput{
					SlotIndex:    in.SlotIndex,
					Role:         in.Role,
					Kind:         in.Kind,
					Name:         in.Name,
					InputAssetID: in.InputAssetID,
					InputBlobID:  in.InputBlobID,
					Removed:      in.Removed,
				}
			}
			detail.Metadata = &controlwire.AssetMetadataSummary{
				ProviderID: meta.ProviderID,
				ModelID:    meta.ModelID,
				InputMode:  meta.InputMode,
				Prompt:     formatArchivedPromptSummary(meta.Prompt),
				ParamsJSON: meta.ParamsJSON,
				InputCount: len(inputs),
				Inputs:     inputs,
				CreatedAt:  meta.CreatedAt,
			}
		}
	}
	if rec.HasDerivation {
		deriv, err := svc.GetAssetDerivation(ctx, assetID)
		if err != nil {
			return controlwire.AssetDetail{}, err
		}
		if deriv != nil {
			inputs := make([]controlwire.AssetProvenanceInput, len(deriv.Inputs))
			for i, in := range deriv.Inputs {
				inputs[i] = controlwire.AssetProvenanceInput{
					SlotIndex:    in.SlotIndex,
					Role:         in.Role,
					Kind:         in.Kind,
					Name:         in.Name,
					InputAssetID: in.InputAssetID,
					InputBlobID:  in.InputBlobID,
					Removed:      in.Removed,
				}
			}
			detail.Derivation = &controlwire.AssetDerivationSummary{
				Operation:  deriv.Operation,
				ParamsJSON: deriv.ParamsJSON,
				InputCount: len(inputs),
				Inputs:     inputs,
				CreatedAt:  deriv.CreatedAt,
			}
		}
	}
	return detail, nil
}

func (s *Server) handleAssetImport(ctx context.Context, req controlwire.AssetImportRequest) (controlwire.AssetImportResult, error) {
	if s.opts.Services == nil || s.opts.Services.Assets == nil {
		return controlwire.AssetImportResult{}, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	projectID := strings.TrimSpace(req.ProjectID)
	if projectID == "" {
		return controlwire.AssetImportResult{}, platform.NewAppError(controlwire.CodeProjectIDRequired, nil)
	}
	if err := validateLocalRegularFile(req.FilePath); err != nil {
		return controlwire.AssetImportResult{}, err
	}
	svc := s.opts.Services.Assets
	rec, err := svc.ImportMediaFile(ctx, projectID, req.FilePath)
	if err != nil {
		return controlwire.AssetImportResult{}, err
	}
	filePath, err := resolveAbsBlobPath(ctx, svc, rec.BlobID)
	if err != nil {
		return controlwire.AssetImportResult{}, err
	}
	return controlwire.AssetImportResult{
		ID:        rec.ID,
		ProjectID: rec.ProjectID,
		Kind:      rec.Kind,
		Name:      rec.Name,
		BlobID:    rec.BlobID,
		FilePath:  filePath,
		ReadOnly:  true,
		Media:     assetMediaSpec(rec),
	}, nil
}

func (s *Server) handleAssetExport(ctx context.Context, req controlwire.AssetExportRequest) (controlwire.AssetExportResult, error) {
	if s.opts.Services == nil || s.opts.Services.Assets == nil {
		return controlwire.AssetExportResult{}, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	assetID := strings.TrimSpace(req.AssetID)
	if assetID == "" {
		return controlwire.AssetExportResult{}, platform.NewAppError(controlwire.CodeAssetIDRequired, nil)
	}
	targetPath := strings.TrimSpace(req.TargetPath)
	if targetPath == "" {
		return controlwire.AssetExportResult{}, platform.NewAppError(controlwire.CodeExportPathRequired, nil)
	}
	targetPath, err := filepath.Abs(targetPath)
	if err != nil {
		return controlwire.AssetExportResult{}, platform.WrapAppError(controlwire.CodeExportTargetInvalid, nil, err)
	}
	svc := s.opts.Services.Assets
	rec, err := svc.GetAsset(ctx, assetID)
	if err != nil {
		return controlwire.AssetExportResult{}, err
	}
	if err := svc.ExportAssetToFile(ctx, assetID, targetPath); err != nil {
		return controlwire.AssetExportResult{}, err
	}
	return controlwire.AssetExportResult{
		AssetID:   rec.ID,
		FilePath:  targetPath,
		SizeBytes: rec.SizeBytes,
		MIMEType:  rec.MIMEType,
	}, nil
}

func (s *Server) handleAssetDelete(ctx context.Context, req controlwire.AssetDeleteRequest) (controlwire.AssetDeleteResult, error) {
	if s.opts.Services == nil || s.opts.Services.Assets == nil {
		return controlwire.AssetDeleteResult{}, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	assetID := strings.TrimSpace(req.AssetID)
	if assetID == "" {
		return controlwire.AssetDeleteResult{}, platform.NewAppError(controlwire.CodeAssetIDRequired, nil)
	}
	detachOutputs := dedupeTrimmedIDs(req.DetachOutputs)
	svc := s.opts.Services.Assets

	if !req.Apply {
		if _, err := svc.GetAsset(ctx, assetID); err != nil {
			return controlwire.AssetDeleteResult{}, err
		}
		// 预演直接读取 AssetUsages，确保同时列出 Tier 1 活跃占用与 Tier 2 受影响历史来源成品
		usages, err := svc.AssetUsages(ctx, assetID)
		if err != nil {
			return controlwire.AssetDeleteResult{}, err
		}
		hasTier1 := false
		affectedSet := make(map[string]struct{})
		for _, u := range usages {
			if u.Tier == asset.UsageTierBlocking {
				hasTier1 = true
			} else if u.Tier == asset.UsageTierDetachable && u.OutputAssetID != "" {
				affectedSet[u.OutputAssetID] = struct{}{}
			}
		}
		affected := sortedKeys(affectedSet)
		blockedTier := 0
		if hasTier1 {
			blockedTier = asset.UsageTierBlocking
		} else if len(affected) > 0 || len(usages) > 0 {
			blockedTier = asset.UsageTierDetachable
		}
		canDelete := blockedTier == 0 || (!hasTier1 && allIDsCovered(affected, detachOutputs))
		return controlwire.AssetDeleteResult{
			AssetID:           assetID,
			DryRun:            true,
			Deleted:           false,
			BlockedTier:       blockedTier,
			CanDelete:         canDelete,
			Usages:            projectAssetUsages(usages),
			AffectedOutputIDs: affected,
		}, nil
	}

	res, err := svc.DeleteProjectAsset(ctx, assetID, detachOutputs, true)
	if err != nil {
		return controlwire.AssetDeleteResult{}, err
	}
	if res.Deleted {
		return controlwire.AssetDeleteResult{
			AssetID:           assetID,
			DryRun:            false,
			Deleted:           true,
			BlockedTier:       0,
			CanDelete:         true,
			Usages:            []controlwire.AssetUsageDTO{},
			AffectedOutputIDs: []string{},
		}, nil
	}
	if res.BlockedTier == asset.UsageTierBlocking {
		issues := make([]platform.ErrorIssue, 0, len(res.Usages))
		for _, u := range res.Usages {
			issues = append(issues, platform.ErrorIssue{
				Code:  u.Kind,
				Field: u.NodeID,
				Params: map[string]string{
					"tier":      strconv.Itoa(u.Tier),
					"node_id":   u.NodeID,
					"node_name": u.NodeName,
					"location":  u.Location,
				},
			})
		}
		return controlwire.AssetDeleteResult{}, &platform.AppError{
			Code: controlwire.CodeAssetInUse,
			Params: map[string]string{
				"asset_id":     assetID,
				"blocked_tier": strconv.Itoa(asset.UsageTierBlocking),
				"usage_count":  strconv.Itoa(len(res.Usages)),
			},
			Issues: issues,
		}
	}
	outputNames := make(map[string]string)
	affectedSet := make(map[string]struct{})
	for _, u := range res.Usages {
		if u.Tier == asset.UsageTierDetachable && u.OutputAssetID != "" {
			affectedSet[u.OutputAssetID] = struct{}{}
			if u.OutputName != "" {
				outputNames[u.OutputAssetID] = u.OutputName
			}
		}
	}
	affected := sortedKeys(affectedSet)
	confirmedSet := make(map[string]struct{}, len(detachOutputs))
	for _, id := range detachOutputs {
		confirmedSet[id] = struct{}{}
	}
	unconfirmed := make([]string, 0, len(affected))
	issues := make([]platform.ErrorIssue, 0, len(affected))
	for _, id := range affected {
		if _, ok := confirmedSet[id]; ok {
			continue
		}
		unconfirmed = append(unconfirmed, id)
		issues = append(issues, platform.ErrorIssue{
			Code:  "unconfirmed_output",
			Field: "detach_outputs",
			Params: map[string]string{
				"output_asset_id": id,
				"output_name":     outputNames[id],
			},
		})
	}
	errCode := controlwire.CodeAssetDetachScopeExpanded
	if len(detachOutputs) == 0 {
		errCode = controlwire.CodeAssetDetachOutputsRequired
	}
	return controlwire.AssetDeleteResult{}, &platform.AppError{
		Code: errCode,
		Params: map[string]string{
			"asset_id":               assetID,
			"blocked_tier":           strconv.Itoa(asset.UsageTierDetachable),
			"affected_output_ids":    strings.Join(affected, ","),
			"unconfirmed_output_ids": strings.Join(unconfirmed, ","),
		},
		Issues: issues,
	}
}

func dedupeTrimmedIDs(values []string) []string {
	if len(values) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(values))
	out := make([]string, 0, len(values))
	for _, v := range values {
		id := strings.TrimSpace(v)
		if id == "" {
			continue
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	return out
}

func sortedKeys(set map[string]struct{}) []string {
	if len(set) == 0 {
		return []string{}
	}
	keys := make([]string, 0, len(set))
	for k := range set {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func allIDsCovered(required, confirmed []string) bool {
	if len(required) == 0 {
		return true
	}
	set := make(map[string]struct{}, len(confirmed))
	for _, id := range confirmed {
		set[id] = struct{}{}
	}
	for _, id := range required {
		if _, ok := set[id]; !ok {
			return false
		}
	}
	return true
}

func resolveAbsBlobPath(ctx context.Context, svc *asset.Service, blobID string) (string, error) {
	p, err := svc.ResolveBlobPath(ctx, blobID)
	if err != nil {
		return "", err
	}
	return filepath.Abs(p)
}

func validateLocalRegularFile(path string) error {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" {
		return platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"flag": "file"})
	}
	info, err := os.Stat(trimmed)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return platform.NewAppError(controlwire.CodeSourceFileNotFound, map[string]string{"path": trimmed})
		}
		return platform.WrapAppError(controlwire.CodeSourceFileInvalid, map[string]string{"path": trimmed}, err)
	}
	if !info.Mode().IsRegular() {
		return platform.NewAppError(controlwire.CodeSourceFileInvalid, map[string]string{"path": trimmed})
	}
	return nil
}

func assetMediaSpec(rec asset.Asset) *controlwire.AssetMediaSpec {
	if rec.Kind == "text" || rec.BlobID == "" {
		return nil
	}
	return &controlwire.AssetMediaSpec{
		MIMEType:        rec.MIMEType,
		Width:           rec.Width,
		Height:          rec.Height,
		DurationMS:      rec.DurationMS,
		VideoDurationMS: rec.VideoDurationMS,
		FPS:             rec.FPS,
		SizeBytes:       rec.SizeBytes,
	}
}

func previewMediaSpec(preview *asset.MediaPreview) *controlwire.AssetMediaSpec {
	if preview == nil {
		return nil
	}
	return &controlwire.AssetMediaSpec{
		MIMEType:        preview.MIMEType,
		Width:           preview.Width,
		Height:          preview.Height,
		DurationMS:      preview.DurationMS,
		VideoDurationMS: preview.VideoDurationMS,
		FPS:             preview.FPS,
		SizeBytes:       preview.SizeBytes,
	}
}

func projectAssetUsages(usages []asset.AssetUsage) []controlwire.AssetUsageDTO {
	out := make([]controlwire.AssetUsageDTO, len(usages))
	for i, u := range usages {
		out[i] = controlwire.AssetUsageDTO{
			Tier:          u.Tier,
			Kind:          u.Kind,
			NodeID:        u.NodeID,
			NodeName:      u.NodeName,
			Location:      u.Location,
			OutputAssetID: u.OutputAssetID,
			OutputName:    u.OutputName,
		}
	}
	return out
}

func formatArchivedPromptSummary(tokens []asset.ArchivedPromptToken) string {
	var b strings.Builder
	for _, tok := range tokens {
		switch tok.Type {
		case asset.ArchivedPromptTokenTypeText:
			b.WriteString(tok.Text)
		case asset.ArchivedPromptTokenTypeRef:
			if tok.SlotIndex != nil && *tok.SlotIndex >= 0 {
				fmt.Fprintf(&b, "@{slot:%d}", *tok.SlotIndex)
			} else if tok.FallbackLabel != "" {
				fmt.Fprintf(&b, "@{%s}", tok.FallbackLabel)
			} else {
				b.WriteString("@{detached}")
			}
		}
	}
	return b.String()
}
