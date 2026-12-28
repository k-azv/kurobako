package app

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"slices"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/mediajob"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/rs/zerolog/log"
)

type LocalMediaOptions struct {
	FFmpegPath       string
	FFprobePath      string
	ProgressThrottle time.Duration
	TermGrace        time.Duration
}

type SubmitVideoTrimRequest struct {
	ProjectID     string                `json:"project_id"`
	SourceNodeID  string                `json:"source_node_id"`
	SourceAssetID string                `json:"source_asset_id"`
	StartMS       int64                 `json:"start_ms"`
	EndMS         int64                 `json:"end_ms"`
	SourceBounds  mediajob.SourceBounds `json:"source_bounds"`
}

type SubmitAudioFadeRequest struct {
	ProjectID     string                `json:"project_id"`
	SourceNodeID  string                `json:"source_node_id"`
	SourceAssetID string                `json:"source_asset_id"`
	FadeInMS      int64                 `json:"fade_in_ms"`
	FadeOutMS     int64                 `json:"fade_out_ms"`
	SourceBounds  mediajob.SourceBounds `json:"source_bounds"`
}

type SubmitVideoSpeedRequest struct {
	ProjectID     string                `json:"project_id"`
	SourceNodeID  string                `json:"source_node_id"`
	SourceAssetID string                `json:"source_asset_id"`
	Mode          string                `json:"mode"`
	SpeedPercent  int                   `json:"speed_percent"`
	AudioMode     string                `json:"audio_mode"`
	SourceBounds  mediajob.SourceBounds `json:"source_bounds"`
}

type VideoAudioProbeResult struct {
	HasAudio      bool `json:"has_audio"`
	DisplayWidth  int  `json:"display_width,omitempty"`
	DisplayHeight int  `json:"display_height,omitempty"`
}

type SubmitVideoMuxAudioRequest struct {
	ProjectID          string                          `json:"project_id"`
	SourceNodeID       string                          `json:"source_node_id"`
	SourceAssetID      string                          `json:"source_asset_id"`
	AudioAssetID       string                          `json:"audio_asset_id,omitempty"`
	AudioLibraryItemID string                          `json:"audio_library_item_id,omitempty"`
	Mode               mediajob.VideoMuxAudioMode      `json:"mode"`
	OriginalVolumePct  int                             `json:"original_volume_pct"`
	AudioVolumePct     int                             `json:"audio_volume_pct"`
	AudioOffsetMS      int64                           `json:"audio_offset_ms"`
	DurationPolicy     mediajob.VideoMuxDurationPolicy `json:"duration_policy"`
	SourceBounds       mediajob.SourceBounds           `json:"source_bounds"`
}

type SubmitVideoOverlayTextRequest struct {
	ProjectID     string                          `json:"project_id"`
	SourceNodeID  string                          `json:"source_node_id"`
	SourceAssetID string                          `json:"source_asset_id"`
	Items         []mediajob.VideoOverlayTextItem `json:"items"`
	SourceBounds  mediajob.SourceBounds           `json:"source_bounds"`
}

type SubmitVideoOverlayWatermarkRequest struct {
	ProjectID              string                `json:"project_id"`
	SourceNodeID           string                `json:"source_node_id"`
	SourceAssetID          string                `json:"source_asset_id"`
	WatermarkAssetID       string                `json:"watermark_asset_id,omitempty"`
	WatermarkLibraryItemID string                `json:"watermark_library_item_id,omitempty"`
	ScalePct               int                   `json:"scale_pct"`
	OpacityPct             int                   `json:"opacity_pct"`
	PositionXPermille      int                   `json:"position_x_permille"`
	PositionYPermille      int                   `json:"position_y_permille"`
	SourceBounds           mediajob.SourceBounds `json:"source_bounds"`
}

type mediaJobLocalRunner struct {
	executor    mediajob.Executor
	assets      *asset.Service
	ffmpegPath  string
	ffprobePath string
	throttle    time.Duration
	termGrace   time.Duration
}

func (runner mediaJobLocalRunner) Operation() string {
	return runner.executor.ID
}

func (runner mediaJobLocalRunner) Run(ctx context.Context, req generation.LocalRunRequest) (generation.LocalRunOutput, error) {
	frozen := make([]mediajob.FrozenInput, len(req.Inputs))
	for i, input := range req.Inputs {
		frozen[i] = mediajob.FrozenInput{
			SlotIndex: input.SlotIndex,
			Role:      input.Role,
			Kind:      input.Kind,
			AssetID:   input.AssetID,
			BlobID:    input.BlobID,
			Name:      input.Name,
			Path:      input.Path,
		}
	}
	plan, stderr, err := runner.executor.Execute(ctx, mediajob.ExecuteRequest{
		Inputs:           frozen,
		ParamsJSON:       req.ParamsJSON,
		WorkDir:          req.WorkDir,
		FFmpegPath:       runner.ffmpegPath,
		FFprobePath:      runner.ffprobePath,
		ProgressThrottle: runner.throttle,
		TermGrace:        runner.termGrace,
		OnProgress: func(ratio float64) {
			if req.OnProgress != nil {
				req.OnProgress(string(generation.TaskStatusRunning), ratio*100)
			}
		},
	})
	if err != nil {
		if stderr != "" {
			log.Error().Str("task_id", req.TaskID).Str("operation", req.Operation).Str("stderr", stderr).Err(err).Msg("local runner: transcode failed")
		} else {
			log.Error().Str("task_id", req.TaskID).Str("operation", req.Operation).Err(err).Msg("local runner: execution failed")
		}
		return generation.LocalRunOutput{}, err
	}
	prepared, err := runner.assets.PrepareMediaFromFile(ctx, req.ProjectID, plan.OutputPath)
	if err != nil {
		return generation.LocalRunOutput{}, err
	}
	outKind := req.OutputKind
	if outKind == "" {
		outKind = prepared.Blob.Kind
	}
	outParams := req.ParamsJSON
	outSuffix := req.ArchiveSuffix
	if runner.executor.Finalize != nil {
		spec, err := runner.executor.Finalize(ctx, runner.ffprobePath, plan, prepared)
		if err != nil {
			prepared.Release()
			return generation.LocalRunOutput{}, err
		}
		if spec.OutputKind != "" {
			outKind = spec.OutputKind
		}
		if spec.ParamsJSON != "" {
			outParams = spec.ParamsJSON
		}
		if spec.ArchiveSuffix != "" {
			outSuffix = spec.ArchiveSuffix
		}
	}
	return generation.LocalRunOutput{
		PreparedMedia: prepared,
		OutputKind:    outKind,
		ParamsJSON:    outParams,
		ArchiveSuffix: outSuffix,
	}, nil
}

func registerBuiltinLocalRunners(catalog *generation.Service, assets *asset.Service, opts LocalMediaOptions) error {
	ffmpegPath := strings.TrimSpace(opts.FFmpegPath)
	if ffmpegPath == "" {
		ffmpegPath = "ffmpeg"
	}
	ffprobePath := strings.TrimSpace(opts.FFprobePath)
	if ffprobePath == "" {
		ffprobePath = "ffprobe"
	}
	for _, executor := range mediajob.BuiltinExecutors() {
		if err := catalog.RegisterLocalRunner(mediaJobLocalRunner{
			executor:    executor,
			assets:      assets,
			ffmpegPath:  ffmpegPath,
			ffprobePath: ffprobePath,
			throttle:    opts.ProgressThrottle,
			termGrace:   opts.TermGrace,
		}); err != nil {
			return err
		}
	}
	return nil
}

func isValidSourceBounds(bounds mediajob.SourceBounds) bool {
	if !bounds.Valid {
		return true
	}
	return !math.IsNaN(bounds.X) && !math.IsInf(bounds.X, 0) &&
		!math.IsNaN(bounds.Y) && !math.IsInf(bounds.Y, 0) &&
		!math.IsNaN(bounds.Width) && !math.IsInf(bounds.Width, 0) &&
		!math.IsNaN(bounds.Height) && !math.IsInf(bounds.Height, 0) &&
		bounds.Width > 0 && bounds.Height >= 0
}

func (s *Services) resolveDerivedSourceBounds(
	ctx context.Context,
	projectID, sourceNodeID string,
	bounds mediajob.SourceBounds,
) (generation.LocalSourceBounds, error) {
	if bounds.Valid {
		return generation.LocalSourceBounds{
			X: bounds.X, Y: bounds.Y, Width: bounds.Width, Height: bounds.Height, Valid: true,
		}, nil
	}
	resolved, found, err := s.Projects.ResolveDerivedSourceBounds(ctx, projectID, sourceNodeID)
	if err != nil {
		return generation.LocalSourceBounds{}, err
	}
	candidate := mediajob.SourceBounds{
		X: resolved.X, Y: resolved.Y, Width: resolved.Width, Height: resolved.Height, Valid: resolved.Valid,
	}
	if !found || !candidate.Valid || !isValidSourceBounds(candidate) {
		return generation.LocalSourceBounds{}, platform.NewAppError("invalid_canvas_position", nil)
	}
	return generation.LocalSourceBounds{
		X: candidate.X, Y: candidate.Y, Width: candidate.Width, Height: candidate.Height, Valid: true,
	}, nil
}

type preparedLocalInputs struct {
	inputs         []mediajob.InputRef
	params         any
	preStatements  []sqlite.Statement
	pendingAssets  map[string]asset.AssetRecord
	createdAssetID string
}

type localMediaSubmitSpec struct {
	projectID      string
	operation      string
	sourceNodeID   string
	sourceAssetID  string
	sourceNodeKind string
	sourceBounds   mediajob.SourceBounds
	prepareInputs  func(ctx context.Context, verified node.VerifiedDerivedSource) (preparedLocalInputs, error)
}

func (s *Services) verifyDerivedSource(
	ctx context.Context,
	projectID, sourceNodeID, sourceAssetID, sourceNodeKind string,
) (node.VerifiedDerivedSource, error) {
	switch sourceNodeKind {
	case "video":
		return s.Nodes.VerifyDerivedVideoSource(ctx, projectID, sourceNodeID, sourceAssetID)
	case "audio":
		return s.Nodes.VerifyDerivedAudioSource(ctx, projectID, sourceNodeID, sourceAssetID)
	default:
		return node.VerifiedDerivedSource{}, platform.NewAppError("invalid_media_kind", nil)
	}
}

func (s *Services) submitLocalMediaTask(ctx context.Context, spec localMediaSubmitSpec) (generation.TaskSummary, error) {
	if s == nil || s.Store == nil || s.Projects == nil || s.Nodes == nil || s.Catalog == nil {
		return generation.TaskSummary{}, platform.NewAppError(mediajob.CodeLocalTranscodeFailed, nil)
	}
	projectID := strings.TrimSpace(spec.projectID)
	if projectID == "" {
		return generation.TaskSummary{}, platform.NewAppError("project_id_required", nil)
	}
	if !isValidSourceBounds(spec.sourceBounds) {
		return generation.TaskSummary{}, platform.NewAppError("invalid_canvas_position", nil)
	}
	executor, ok := mediajob.LookupExecutor(spec.operation)
	if !ok {
		return generation.TaskSummary{}, platform.NewAppError(mediajob.CodeLocalTranscodeFailed, nil)
	}

	var (
		summary        generation.TaskSummary
		commit         func()
		createdAssetID string
	)
	err := s.Store.WithWrite(ctx, func(writeCtx context.Context) error {
		exists, err := s.Projects.ProjectExists(writeCtx, projectID)
		if err != nil {
			return err
		}
		if !exists {
			return fmt.Errorf("%w: %s", project.ErrProjectNotFound, projectID)
		}
		verified, err := s.verifyDerivedSource(writeCtx, projectID, spec.sourceNodeID, spec.sourceAssetID, spec.sourceNodeKind)
		if err != nil {
			return err
		}
		bounds, err := s.resolveDerivedSourceBounds(writeCtx, projectID, spec.sourceNodeID, spec.sourceBounds)
		if err != nil {
			return err
		}
		prepared, err := spec.prepareInputs(writeCtx, verified)
		if err != nil {
			return err
		}
		plan, err := executor.Validate(prepared.inputs, prepared.params)
		if err != nil {
			return err
		}
		frozenInputs := make([]generation.FrozenInput, len(prepared.inputs))
		for i, input := range prepared.inputs {
			frozenInputs[i] = generation.FrozenInput{
				SlotIndex: input.SlotIndex,
				Role:      input.Role,
				Kind:      input.Kind,
				Name:      input.Name,
				AssetID:   input.AssetID,
				BlobID:    input.BlobID,
			}
		}
		outKind := plan.OutputKind
		if outKind == "" {
			outKind = executor.OutputKind
		}
		derivedParams := strings.TrimSpace(plan.ParamsJSON)
		if derivedParams == "" {
			encoded, err := json.Marshal(prepared.params)
			if err != nil {
				return err
			}
			derivedParams = string(encoded)
		}
		summary, commit, err = s.Catalog.SubmitLocalTask(writeCtx, generation.LocalTaskSubmission{
			ProjectID:         projectID,
			Operation:         spec.operation,
			OutputKind:        outKind,
			SourceNodeID:      spec.sourceNodeID,
			SourceNodeName:    verified.SourceName,
			SourceNodeKind:    spec.sourceNodeKind,
			SourceBounds:      bounds,
			DerivedParamsJSON: derivedParams,
			ArchiveSuffix:     plan.ArchiveSuffix,
			Inputs:            frozenInputs,
			PreStatements:     prepared.preStatements,
			PendingAssets:     prepared.pendingAssets,
		})
		if err != nil {
			return err
		}
		createdAssetID = prepared.createdAssetID
		return nil
	})
	if err != nil {
		return generation.TaskSummary{}, err
	}
	commit()
	if createdAssetID != "" && s.Changes != nil {
		s.Changes.Publish(platform.Change{
			Resource: platform.AssetResource, ID: createdAssetID, Kind: "created",
		})
	}
	return summary, nil
}

func (s *Services) resolveSecondaryMediaInput(
	ctx context.Context,
	projectID, assetID, libraryItemID, expectedKind string,
) (resolved asset.Asset, preStatements []sqlite.Statement, pendingAssets map[string]asset.AssetRecord, createdAssetID string, err error) {
	if assetID != "" {
		resolved, err = s.Assets.GetAsset(ctx, assetID)
		if err != nil {
			return asset.Asset{}, nil, nil, "", err
		}
		if resolved.ProjectID != projectID {
			return asset.Asset{}, nil, nil, "", asset.ErrAssetNotFound
		}
		if resolved.Status != asset.StatusReady {
			return asset.Asset{}, nil, nil, "", platform.NewAppError("asset_not_ready", nil)
		}
		if resolved.Kind != expectedKind {
			return asset.Asset{}, nil, nil, "", platform.NewAppError("invalid_media_kind", nil)
		}
		if strings.TrimSpace(resolved.BlobID) == "" {
			return asset.Asset{}, nil, nil, "", asset.ErrBlobNotFound
		}
		return resolved, nil, nil, "", nil
	}
	item, err := s.Libraries.GetAuthorizedMediaItem(ctx, libraryItemID, projectID)
	if err != nil {
		return asset.Asset{}, nil, nil, "", err
	}
	if item.Kind != expectedKind {
		return asset.Asset{}, nil, nil, "", platform.NewAppError("invalid_media_kind", nil)
	}
	reused, reuseStatements, created, err := s.Assets.ReuseBlobInProjectStatements(ctx, projectID, item.BlobID, item.Name)
	if err != nil {
		return asset.Asset{}, nil, nil, "", err
	}
	if created && len(reuseStatements) > 0 {
		preStatements = append(slices.Clone(reuseStatements), platform.TouchProjectStatement(projectID, time.Now().UnixMilli()))
		pendingAssets = map[string]asset.AssetRecord{
			reused.ID: {
				ID:        reused.ID,
				ProjectID: reused.ProjectID,
				Kind:      reused.Kind,
				Status:    reused.Status,
				BlobID:    reused.BlobID,
			},
		}
		createdAssetID = reused.ID
	}
	return reused, preStatements, pendingAssets, createdAssetID, nil
}

func singleSourceInputRef(verified node.VerifiedDerivedSource, kind string) []mediajob.InputRef {
	return []mediajob.InputRef{{
		SlotIndex: 0,
		Role:      "source",
		Kind:      kind,
		AssetID:   verified.SourceAsset.ID,
		BlobID:    verified.SourceAsset.BlobID,
		Name:      verified.SourceAsset.Name,
	}}
}

func (s *Services) SubmitVideoTrim(ctx context.Context, req SubmitVideoTrimRequest) (generation.TaskSummary, error) {
	return s.submitLocalMediaTask(ctx, localMediaSubmitSpec{
		projectID:      req.ProjectID,
		operation:      mediajob.OperationVideoTrim,
		sourceNodeID:   req.SourceNodeID,
		sourceAssetID:  req.SourceAssetID,
		sourceNodeKind: "video",
		sourceBounds:   req.SourceBounds,
		prepareInputs: func(_ context.Context, verified node.VerifiedDerivedSource) (preparedLocalInputs, error) {
			return preparedLocalInputs{
				inputs: singleSourceInputRef(verified, "video"),
				params: mediajob.VideoTrimParams{
					StartMS:          req.StartMS,
					EndMS:            req.EndMS,
					SourceDurationMS: verified.SourceAsset.DurationMS,
				},
			}, nil
		},
	})
}

func (s *Services) SubmitAudioFade(ctx context.Context, req SubmitAudioFadeRequest) (generation.TaskSummary, error) {
	return s.submitLocalMediaTask(ctx, localMediaSubmitSpec{
		projectID:      req.ProjectID,
		operation:      mediajob.OperationAudioFade,
		sourceNodeID:   req.SourceNodeID,
		sourceAssetID:  req.SourceAssetID,
		sourceNodeKind: "audio",
		sourceBounds:   req.SourceBounds,
		prepareInputs: func(_ context.Context, verified node.VerifiedDerivedSource) (preparedLocalInputs, error) {
			return preparedLocalInputs{
				inputs: singleSourceInputRef(verified, "audio"),
				params: mediajob.AudioFadeParams{
					FadeInMS:         req.FadeInMS,
					FadeOutMS:        req.FadeOutMS,
					SourceDurationMS: verified.SourceAsset.DurationMS,
				},
			}, nil
		},
	})
}

func (s *Services) SubmitVideoSpeed(ctx context.Context, req SubmitVideoSpeedRequest) (generation.TaskSummary, error) {
	return s.submitLocalMediaTask(ctx, localMediaSubmitSpec{
		projectID:      req.ProjectID,
		operation:      mediajob.OperationVideoSpeed,
		sourceNodeID:   req.SourceNodeID,
		sourceAssetID:  req.SourceAssetID,
		sourceNodeKind: "video",
		sourceBounds:   req.SourceBounds,
		prepareInputs: func(_ context.Context, verified node.VerifiedDerivedSource) (preparedLocalInputs, error) {
			return preparedLocalInputs{
				inputs: singleSourceInputRef(verified, "video"),
				params: mediajob.VideoSpeedParams{
					Mode:             req.Mode,
					SpeedPercent:     req.SpeedPercent,
					AudioMode:        req.AudioMode,
					SourceDurationMS: verified.SourceAsset.EffectiveVideoDurationMS(),
				},
			}, nil
		},
	})
}

func (s *Services) ProbeVideoAudio(ctx context.Context, projectID, assetID string) (VideoAudioProbeResult, error) {
	if s == nil || s.Store == nil || s.Projects == nil || s.Assets == nil {
		return VideoAudioProbeResult{}, platform.NewAppError(mediajob.CodeLocalTranscodeFailed, nil)
	}
	projectID = strings.TrimSpace(projectID)
	assetID = strings.TrimSpace(assetID)
	if projectID == "" {
		return VideoAudioProbeResult{}, platform.NewAppError("project_id_required", nil)
	}
	if assetID == "" {
		return VideoAudioProbeResult{}, platform.NewAppError("asset_id_required", nil)
	}
	var blobID string
	err := s.Store.WithRead(ctx, func(readCtx context.Context) error {
		exists, err := s.Projects.ProjectExists(readCtx, projectID)
		if err != nil {
			return err
		}
		if !exists {
			return fmt.Errorf("%w: %s", project.ErrProjectNotFound, projectID)
		}
		record, err := s.Assets.GetAsset(readCtx, assetID)
		if err != nil {
			return err
		}
		if record.ProjectID != projectID {
			return asset.ErrAssetNotFound
		}
		if record.Status != asset.StatusReady {
			return platform.NewAppError("asset_not_ready", nil)
		}
		if record.Kind != "video" {
			return platform.NewAppError("invalid_media_kind", nil)
		}
		if strings.TrimSpace(record.BlobID) == "" {
			return asset.ErrBlobNotFound
		}
		blobID = record.BlobID
		return nil
	})
	if err != nil {
		return VideoAudioProbeResult{}, err
	}
	managedPath, err := s.Assets.ResolveBlobPath(ctx, blobID)
	if err != nil {
		return VideoAudioProbeResult{}, err
	}
	ffprobePath := strings.TrimSpace(s.ffprobePath)
	if ffprobePath == "" {
		ffprobePath = "ffprobe"
	}
	probe, err := mediajob.ProbeVideoAudio(ctx, ffprobePath, managedPath)
	if err != nil {
		return VideoAudioProbeResult{}, err
	}
	if !probe.HasVideo {
		return VideoAudioProbeResult{}, platform.NewAppError(mediajob.CodeLocalTranscodeFailed, nil)
	}
	return VideoAudioProbeResult{
		HasAudio:      probe.HasAudio,
		DisplayWidth:  probe.DisplayWidth,
		DisplayHeight: probe.DisplayHeight,
	}, nil
}

func (s *Services) SubmitVideoMuxAudio(ctx context.Context, req SubmitVideoMuxAudioRequest) (generation.TaskSummary, error) {
	if s == nil || s.Assets == nil || s.Libraries == nil {
		return generation.TaskSummary{}, platform.NewAppError(mediajob.CodeLocalTranscodeFailed, nil)
	}
	req.ProjectID = strings.TrimSpace(req.ProjectID)
	req.AudioAssetID = strings.TrimSpace(req.AudioAssetID)
	req.AudioLibraryItemID = strings.TrimSpace(req.AudioLibraryItemID)
	if req.ProjectID == "" {
		return generation.TaskSummary{}, platform.NewAppError("project_id_required", nil)
	}
	if (req.AudioAssetID == "") == (req.AudioLibraryItemID == "") {
		return generation.TaskSummary{}, platform.NewAppError(mediajob.CodeVideoMuxInvalidParams, nil)
	}
	return s.submitLocalMediaTask(ctx, localMediaSubmitSpec{
		projectID:      req.ProjectID,
		operation:      mediajob.OperationVideoMuxAudio,
		sourceNodeID:   req.SourceNodeID,
		sourceAssetID:  req.SourceAssetID,
		sourceNodeKind: "video",
		sourceBounds:   req.SourceBounds,
		prepareInputs: func(writeCtx context.Context, verified node.VerifiedDerivedSource) (preparedLocalInputs, error) {
			audioAsset, preStatements, pendingAssets, createdID, err := s.resolveSecondaryMediaInput(
				writeCtx, req.ProjectID, req.AudioAssetID, req.AudioLibraryItemID, "audio",
			)
			if err != nil {
				return preparedLocalInputs{}, err
			}
			inputs := append(singleSourceInputRef(verified, "video"), mediajob.InputRef{
				SlotIndex: 1, Role: "audio", Kind: "audio",
				AssetID: audioAsset.ID, BlobID: audioAsset.BlobID, Name: audioAsset.Name,
			})
			params := mediajob.VideoMuxAudioParams{
				Mode:              req.Mode,
				OriginalVolumePct: req.OriginalVolumePct,
				AudioVolumePct:    req.AudioVolumePct,
				AudioOffsetMS:     req.AudioOffsetMS,
				DurationPolicy:    req.DurationPolicy,
				VideoDurationMS:   verified.SourceAsset.DurationMS,
				AudioDurationMS:   audioAsset.DurationMS,
				SourceVideoMIME:   verified.SourceAsset.MIMEType,
			}
			return preparedLocalInputs{
				inputs:         inputs,
				params:         params,
				preStatements:  preStatements,
				pendingAssets:  pendingAssets,
				createdAssetID: createdID,
			}, nil
		},
	})
}

func (s *Services) ListOverlayFonts(ctx context.Context) (mediajob.OverlayFontCatalog, error) {
	catalog, err := mediajob.ListOverlayFonts(ctx)
	if err != nil {
		return mediajob.OverlayFontCatalog{}, err
	}
	if catalog.Fonts == nil {
		catalog.Fonts = []mediajob.OverlayFontOption{}
	}
	return catalog, nil
}

func (s *Services) SubmitVideoOverlayText(ctx context.Context, req SubmitVideoOverlayTextRequest) (generation.TaskSummary, error) {
	return s.submitLocalMediaTask(ctx, localMediaSubmitSpec{
		projectID:      req.ProjectID,
		operation:      mediajob.OperationVideoOverlayText,
		sourceNodeID:   req.SourceNodeID,
		sourceAssetID:  req.SourceAssetID,
		sourceNodeKind: "video",
		sourceBounds:   req.SourceBounds,
		prepareInputs: func(_ context.Context, verified node.VerifiedDerivedSource) (preparedLocalInputs, error) {
			return preparedLocalInputs{
				inputs: singleSourceInputRef(verified, "video"),
				params: mediajob.VideoOverlayTextParams{
					Items:            req.Items,
					SourceDurationMS: verified.SourceAsset.DurationMS,
					SourceVideoMIME:  verified.SourceAsset.MIMEType,
				},
			}, nil
		},
	})
}

func (s *Services) SubmitVideoOverlayWatermark(ctx context.Context, req SubmitVideoOverlayWatermarkRequest) (generation.TaskSummary, error) {
	if s == nil || s.Assets == nil || s.Libraries == nil {
		return generation.TaskSummary{}, platform.NewAppError(mediajob.CodeLocalTranscodeFailed, nil)
	}
	req.ProjectID = strings.TrimSpace(req.ProjectID)
	req.WatermarkAssetID = strings.TrimSpace(req.WatermarkAssetID)
	req.WatermarkLibraryItemID = strings.TrimSpace(req.WatermarkLibraryItemID)
	if req.ProjectID == "" {
		return generation.TaskSummary{}, platform.NewAppError("project_id_required", nil)
	}
	if (req.WatermarkAssetID == "") == (req.WatermarkLibraryItemID == "") {
		return generation.TaskSummary{}, platform.NewAppError(mediajob.CodeVideoWatermarkInvalidParams, nil)
	}
	return s.submitLocalMediaTask(ctx, localMediaSubmitSpec{
		projectID:      req.ProjectID,
		operation:      mediajob.OperationVideoOverlayWatermark,
		sourceNodeID:   req.SourceNodeID,
		sourceAssetID:  req.SourceAssetID,
		sourceNodeKind: "video",
		sourceBounds:   req.SourceBounds,
		prepareInputs: func(writeCtx context.Context, verified node.VerifiedDerivedSource) (preparedLocalInputs, error) {
			watermarkAsset, preStatements, pendingAssets, createdID, err := s.resolveSecondaryMediaInput(
				writeCtx, req.ProjectID, req.WatermarkAssetID, req.WatermarkLibraryItemID, "image",
			)
			if err != nil {
				return preparedLocalInputs{}, err
			}
			inputs := append(singleSourceInputRef(verified, "video"), mediajob.InputRef{
				SlotIndex: 1, Role: "watermark", Kind: "image",
				AssetID: watermarkAsset.ID, BlobID: watermarkAsset.BlobID, Name: watermarkAsset.Name,
			})
			params := mediajob.VideoWatermarkParams{
				ScalePct:          req.ScalePct,
				OpacityPct:        req.OpacityPct,
				PositionXPermille: req.PositionXPermille,
				PositionYPermille: req.PositionYPermille,
				SourceDurationMS:  verified.SourceAsset.DurationMS,
				SourceVideoMIME:   verified.SourceAsset.MIMEType,
				WatermarkWidth:    watermarkAsset.Width,
				WatermarkHeight:   watermarkAsset.Height,
				WatermarkMIME:     watermarkAsset.MIMEType,
			}
			return preparedLocalInputs{
				inputs:         inputs,
				params:         params,
				preStatements:  preStatements,
				pendingAssets:  pendingAssets,
				createdAssetID: createdID,
			}, nil
		},
	})
}
