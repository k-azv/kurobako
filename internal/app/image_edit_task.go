package app

import (
	"bytes"
	"context"
	"fmt"
	"math"
	"path/filepath"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
)

type SubmitImageEditTaskResult struct {
	Node         project.CanvasNode     `json:"node"`
	Task         generation.TaskSummary `json:"task"`
	SourceNodeID string                 `json:"source_node_id"`
	LinkedEdge   bool                   `json:"linked_edge"`
}

type SubmitImageInpaintTaskRequest struct {
	ProjectID     string
	SourceNodeID  string
	SourceAssetID string
	ProviderID    string
	ModelID       string
	Prompt        string
	GuideFileName string
	GuideMIME     string
	GuideData     []byte
	SourceBounds  project.DerivedNodeBounds
}

type SubmitImageAngleTaskRequest struct {
	ProjectID     string                    `json:"project_id"`
	SourceNodeID  string                    `json:"source_node_id"`
	SourceAssetID string                    `json:"source_asset_id"`
	ProviderID    string                    `json:"provider_id"`
	ModelID       string                    `json:"model_id"`
	Azimuth       int                       `json:"azimuth"`
	Elevation     int                       `json:"elevation"`
	Distance      string                    `json:"distance"`
	ExtraPrompt   string                    `json:"extra_prompt,omitempty"`
	SourceBounds  project.DerivedNodeBounds `json:"source_bounds"`
}

type imageEditSubmissionSpec struct {
	operation          string
	projectID          string
	sourceNodeID       string
	sourceAssetID      string
	providerID         string
	modelID            string
	minReferenceImages int
	compiledPrompt     string
	sourceBounds       project.DerivedNodeBounds
	guide              *asset.PreparedMedia
}

func isValidDerivedNodeBounds(bounds project.DerivedNodeBounds) bool {
	if !bounds.Valid {
		return true
	}
	return !math.IsNaN(bounds.X) && !math.IsInf(bounds.X, 0) &&
		!math.IsNaN(bounds.Y) && !math.IsInf(bounds.Y, 0) &&
		!math.IsNaN(bounds.Width) && !math.IsInf(bounds.Width, 0) &&
		!math.IsNaN(bounds.Height) && !math.IsInf(bounds.Height, 0) &&
		bounds.Width > 0 && bounds.Height >= 0
}

func validateImageEditTaskCommon(projectID, sourceNodeID, sourceAssetID, providerID, modelID string, bounds project.DerivedNodeBounds) error {
	switch {
	case strings.TrimSpace(projectID) == "":
		return platform.NewAppError("project_id_required", nil)
	case strings.TrimSpace(sourceNodeID) == "":
		return platform.NewAppError("source_node_id_required", nil)
	case strings.TrimSpace(sourceAssetID) == "":
		return platform.NewAppError("asset_id_required", nil)
	case strings.TrimSpace(providerID) == "":
		return platform.NewAppError("provider_id_required", nil)
	case strings.TrimSpace(modelID) == "":
		return platform.NewAppError("model_id_required", nil)
	case !isValidDerivedNodeBounds(bounds):
		return platform.NewAppError("invalid_canvas_position", nil)
	default:
		return nil
	}
}

func cleanGuideAssetName(sourceNodeName, sourceAssetName, relativePath string) string {
	base := strings.TrimSpace(sourceNodeName)
	if base == "" {
		base = strings.TrimSpace(strings.TrimSuffix(filepath.Base(sourceAssetName), filepath.Ext(sourceAssetName)))
	}
	if base == "" {
		base = "image"
	}
	base = strings.Map(func(r rune) rune {
		switch r {
		case '/', '\\', ':', '*', '?', '"', '<', '>', '|':
			return '-'
		default:
			if r < 0x20 {
				return '-'
			}
			return r
		}
	}, base)
	return base + "-inpaint-guide" + filepath.Ext(relativePath)
}

func (s *Services) SubmitImageInpaintTask(ctx context.Context, req SubmitImageInpaintTaskRequest) (SubmitImageEditTaskResult, error) {
	if s == nil || s.Store == nil || s.Projects == nil || s.Nodes == nil || s.Assets == nil || s.Catalog == nil {
		return SubmitImageEditTaskResult{}, platform.NewAppError("generation_service_unavailable", nil)
	}
	if err := validateImageEditTaskCommon(req.ProjectID, req.SourceNodeID, req.SourceAssetID, req.ProviderID, req.ModelID, req.SourceBounds); err != nil {
		return SubmitImageEditTaskResult{}, err
	}
	compiledPrompt, err := generation.ValidateAndBuildImageInpaintPrompt(req.Prompt)
	if err != nil {
		return SubmitImageEditTaskResult{}, err
	}
	if len(req.GuideData) == 0 {
		return SubmitImageEditTaskResult{}, platform.NewAppError("input_empty", nil)
	}
	if int64(len(req.GuideData)) > generation.ImageInpaintMaxImageBytes {
		return SubmitImageEditTaskResult{}, platform.NewAppError("input_too_large", map[string]string{
			"maxMiB": fmt.Sprintf("%d", generation.ImageInpaintMaxImageBytes/(1<<20)),
		})
	}
	if _, _, err := s.Catalog.ResolveImageEditModel(req.ProviderID, req.ModelID, 2); err != nil {
		return SubmitImageEditTaskResult{}, err
	}
	exists, err := s.Projects.ProjectExists(ctx, req.ProjectID)
	if err != nil {
		return SubmitImageEditTaskResult{}, err
	}
	if !exists {
		return SubmitImageEditTaskResult{}, project.ErrProjectNotFound
	}
	if _, err := s.Nodes.VerifyDerivedImageSource(ctx, req.ProjectID, req.SourceNodeID, req.SourceAssetID); err != nil {
		return SubmitImageEditTaskResult{}, err
	}

	guideFileName := strings.TrimSpace(req.GuideFileName)
	if guideFileName == "" {
		guideFileName = "inpaint-guide.png"
	}
	preparedGuide, err := s.Assets.PrepareMedia(ctx, req.ProjectID, guideFileName, req.GuideMIME, bytes.NewReader(req.GuideData), "image")
	if err != nil {
		return SubmitImageEditTaskResult{}, err
	}
	defer preparedGuide.Release()
	if err := preparedGuide.SetVisibility(asset.VisibilityInternal); err != nil {
		return SubmitImageEditTaskResult{}, err
	}

	return s.submitImageEditTask(ctx, imageEditSubmissionSpec{
		operation:          node.ImageEditOpInpaint,
		projectID:          req.ProjectID,
		sourceNodeID:       req.SourceNodeID,
		sourceAssetID:      req.SourceAssetID,
		providerID:         req.ProviderID,
		modelID:            req.ModelID,
		minReferenceImages: 2,
		compiledPrompt:     compiledPrompt,
		sourceBounds:       req.SourceBounds,
		guide:              preparedGuide,
	})
}

func (s *Services) SubmitImageAngleTask(ctx context.Context, req SubmitImageAngleTaskRequest) (SubmitImageEditTaskResult, error) {
	if s == nil || s.Store == nil || s.Projects == nil || s.Nodes == nil || s.Assets == nil || s.Catalog == nil {
		return SubmitImageEditTaskResult{}, platform.NewAppError("generation_service_unavailable", nil)
	}
	if err := validateImageEditTaskCommon(req.ProjectID, req.SourceNodeID, req.SourceAssetID, req.ProviderID, req.ModelID, req.SourceBounds); err != nil {
		return SubmitImageEditTaskResult{}, err
	}
	if err := generation.ValidateImageAngleParams(req.Azimuth, req.Elevation, req.Distance, req.ExtraPrompt); err != nil {
		return SubmitImageEditTaskResult{}, err
	}
	if _, _, err := s.Catalog.ResolveImageEditModel(req.ProviderID, req.ModelID, 1); err != nil {
		return SubmitImageEditTaskResult{}, err
	}
	compiledPrompt := generation.CompileImageAnglePrompt(req.Azimuth, req.Elevation, req.Distance, req.ExtraPrompt)
	return s.submitImageEditTask(ctx, imageEditSubmissionSpec{
		operation:          node.ImageEditOpAngle,
		projectID:          req.ProjectID,
		sourceNodeID:       req.SourceNodeID,
		sourceAssetID:      req.SourceAssetID,
		providerID:         req.ProviderID,
		modelID:            req.ModelID,
		minReferenceImages: 1,
		compiledPrompt:     compiledPrompt,
		sourceBounds:       req.SourceBounds,
	})
}

func (s *Services) submitImageEditTask(ctx context.Context, spec imageEditSubmissionSpec) (SubmitImageEditTaskResult, error) {
	var (
		result      SubmitImageEditTaskResult
		afterCommit func()
	)
	err := s.Store.WithWrite(ctx, func(writeCtx context.Context) error {
		exists, err := s.Projects.ProjectExists(writeCtx, spec.projectID)
		if err != nil {
			return err
		}
		if !exists {
			return project.ErrProjectNotFound
		}
		verified, err := s.Nodes.VerifyDerivedImageSource(writeCtx, spec.projectID, spec.sourceNodeID, spec.sourceAssetID)
		if err != nil {
			return err
		}
		provider, resolvedModel, err := s.Catalog.ResolveImageEditModel(spec.providerID, spec.modelID, spec.minReferenceImages)
		if err != nil {
			return err
		}
		resolution := generation.ImageAngleResolutionForSize(verified.SourceAsset.Width, verified.SourceAsset.Height)
		params := generation.DeriveImageEditParams(resolvedModel.Capabilities, "auto", resolution)
		linkSourceEdge := verified.SourceCurrentAssetID != "" && verified.SourceCurrentAssetID == verified.SourceAsset.ID

		var guideAsset *asset.Asset
		if spec.guide != nil {
			spec.guide.SetAssetName(cleanGuideAssetName(verified.SourceName, verified.SourceAsset.Name, spec.guide.Blob.RelativePath))
			copied := spec.guide.Asset
			guideAsset = &copied
		}

		preparedNode, err := s.Nodes.PrepareImageEditNodeStatements(writeCtx, node.ImageEditNodeRequest{
			ProjectID:      spec.projectID,
			Operation:      spec.operation,
			SourceNodeID:   spec.sourceNodeID,
			SourceNodeName: verified.SourceName,
			SourceAsset:    verified.SourceAsset,
			LinkSourceEdge: linkSourceEdge,
			GuideAsset:     guideAsset,
			ProviderID:     provider.ID,
			ProviderName:   provider.Name,
			ModelID:        resolvedModel.ModelID,
			Params:         params,
			CompiledPrompt: spec.compiledPrompt,
		})
		if err != nil {
			return err
		}
		canvasNode, layoutStmt, err := s.Projects.ResolveImageEditCanvasLayout(
			writeCtx, spec.projectID, spec.sourceNodeID, preparedNode.Node,
			verified.SourceAsset.Width, verified.SourceAsset.Height, spec.sourceBounds,
		)
		if err != nil {
			return err
		}

		preStatements := make([]sqlite.Statement, 0, len(preparedNode.Statements)+4)
		var (
			pendingAssets map[string]asset.AssetRecord
			pendingBlobs  map[string]asset.Blob
		)
		if spec.guide != nil {
			preStatements = append(preStatements, spec.guide.Statements...)
			pendingAssets = map[string]asset.AssetRecord{
				spec.guide.Asset.ID: {
					ID:        spec.guide.Asset.ID,
					ProjectID: spec.projectID,
					Kind:      spec.guide.Asset.Kind,
					Status:    asset.StatusReady,
					BlobID:    spec.guide.Blob.ID,
				},
			}
			pendingBlobs = map[string]asset.Blob{
				spec.guide.Blob.ID: spec.guide.Blob,
			}
		}
		preStatements = append(preStatements, preparedNode.Statements...)
		preStatements = append(preStatements, layoutStmt, platform.TouchProjectStatement(spec.projectID, time.Now().UnixMilli()))

		summary, commit, err := s.Catalog.SubmitTask(writeCtx, generation.TaskSubmission{
			ProjectID:      spec.projectID,
			NodeID:         preparedNode.Node.ID,
			NodeKind:       generation.NodeKindImage,
			ProviderID:     provider.ID,
			ModelID:        resolvedModel.ModelID,
			InputMode:      "reference",
			Prompt:         asset.ArchivedPromptTokensFromText(spec.compiledPrompt),
			Params:         params,
			Inputs:         preparedNode.FrozenInputs,
			CandidateCount: 1,
			PreStatements:  preStatements,
			PendingAssets:  pendingAssets,
			PendingBlobs:   pendingBlobs,
		})
		if err != nil {
			return err
		}
		if spec.guide != nil {
			spec.guide.Commit()
		}
		afterCommit = commit
		result = SubmitImageEditTaskResult{
			Node:         canvasNode,
			Task:         summary,
			SourceNodeID: spec.sourceNodeID,
			LinkedEdge:   linkSourceEdge,
		}
		return nil
	})
	if err != nil {
		return SubmitImageEditTaskResult{}, err
	}
	if s.Changes != nil {
		s.Changes.PublishBatch(
			platform.Change{Resource: platform.ProjectResource, ID: spec.projectID, Kind: "canvas-updated"},
			platform.Change{Resource: platform.NodeResource, ID: result.Node.Node.ID, Kind: "created"},
		)
	}
	if afterCommit != nil {
		afterCommit()
	}
	return result, nil
}
