package app

import (
	"context"
	"errors"
	"fmt"
	"math"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/mediajob"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/undo"
	"github.com/rs/zerolog/log"
)

type Options struct {
	DataDir          string
	DBPath           string
	MediaRoot        string
	Engine           generation.EngineOptions
	MediaJobs        mediajob.Config
	RegisterRegistry func(*generation.Registry) error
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

type Services struct {
	Store     *platform.Store
	Media     *platform.MediaServer
	Changes   *platform.Changes
	Assets    *asset.Service
	Catalog   *generation.Service
	MediaJobs *mediajob.Service
	Nodes     *node.Service
	Projects  *project.Service
	Libraries *library.Service
	Undo      *undo.Service

	closeOnce sync.Once
	closeErr  error
}

// 必须先停写并关闭本地转码、任务引擎与承载上传路由的回环媒体服务，最后关闭 SQLite，避免在途任务或 HTTP 上传访问已关闭句柄
func (s *Services) Close() error {
	if s == nil {
		return nil
	}
	s.closeOnce.Do(func() {
		var exportErr, mediaJobErr, catalogErr, mediaErr, storeErr error
		if s.Store != nil {
			s.Store.StopWrites()
		}
		if s.Changes != nil {
			s.Changes.Close()
		}
		if s.Projects != nil {
			exportErr = s.Projects.CloseBatchExports()
		}
		if s.MediaJobs != nil {
			mediaJobErr = s.MediaJobs.Close()
		}
		if s.Catalog != nil {
			catalogErr = s.Catalog.Close()
		}
		if s.Media != nil {
			mediaErr = s.Media.Close()
		}
		if s.Store != nil {
			storeErr = s.Store.Close()
		}
		s.closeErr = errors.Join(exportErr, mediaJobErr, catalogErr, mediaErr, storeErr)
	})
	return s.closeErr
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

// SubmitVideoTrim 在单一 Store.WithWrite 作用域内完成项目/源节点/就绪源素材校验与队列入队，
// 遵守 Store.WithWrite -> mediajob.mu 单向锁序，与 DeleteProject 和 DeleteProjectAsset 严格互斥
func (s *Services) SubmitVideoTrim(ctx context.Context, req SubmitVideoTrimRequest) (mediajob.JobSummary, error) {
	if s == nil || s.Store == nil || s.Projects == nil || s.Nodes == nil || s.MediaJobs == nil {
		return mediajob.JobSummary{}, platform.NewAppError(mediajob.CodeLocalTranscodeFailed, nil)
	}
	if strings.TrimSpace(req.ProjectID) == "" {
		return mediajob.JobSummary{}, platform.NewAppError("project_id_required", nil)
	}
	if !isValidSourceBounds(req.SourceBounds) {
		return mediajob.JobSummary{}, platform.NewAppError("invalid_canvas_position", nil)
	}
	var summary mediajob.JobSummary
	err := s.Store.WithWrite(ctx, func(ctx context.Context) error {
		exists, err := s.Projects.ProjectExists(ctx, req.ProjectID)
		if err != nil {
			return err
		}
		if !exists {
			return fmt.Errorf("%w: %s", project.ErrProjectNotFound, req.ProjectID)
		}
		verified, err := s.Nodes.VerifyDerivedVideoSource(ctx, req.ProjectID, req.SourceNodeID, req.SourceAssetID)
		if err != nil {
			return err
		}
		summary, err = s.MediaJobs.Enqueue(mediajob.EnqueueRequest{
			ProjectID:      req.ProjectID,
			Operation:      mediajob.OperationVideoTrim,
			SourceNodeID:   req.SourceNodeID,
			SourceNodeName: verified.SourceName,
			SourceNodeKind: "video",
			SourceBounds:   req.SourceBounds,
			Inputs: []mediajob.InputRef{{
				SlotIndex: 0,
				Role:      "source",
				Kind:      "video",
				AssetID:   verified.SourceAsset.ID,
				BlobID:    verified.SourceAsset.BlobID,
				Name:      verified.SourceAsset.Name,
			}},
			Params: mediajob.VideoTrimParams{
				StartMS:          req.StartMS,
				EndMS:            req.EndMS,
				SourceDurationMS: verified.SourceAsset.DurationMS,
			},
		})
		return err
	})
	return summary, err
}

// SubmitAudioFade 在单一 Store.WithWrite 作用域内完成项目/源节点/就绪源素材校验、缺失冻结边界补齐与队列入队，
// 遵守 Store.WithWrite -> mediajob.mu 单向锁序，与 DeleteProject 和 DeleteProjectAsset 严格互斥
func (s *Services) SubmitAudioFade(ctx context.Context, req SubmitAudioFadeRequest) (mediajob.JobSummary, error) {
	if s == nil || s.Store == nil || s.Projects == nil || s.Nodes == nil || s.MediaJobs == nil {
		return mediajob.JobSummary{}, platform.NewAppError(mediajob.CodeLocalTranscodeFailed, nil)
	}
	if strings.TrimSpace(req.ProjectID) == "" {
		return mediajob.JobSummary{}, platform.NewAppError("project_id_required", nil)
	}
	if !isValidSourceBounds(req.SourceBounds) {
		return mediajob.JobSummary{}, platform.NewAppError("invalid_canvas_position", nil)
	}
	var summary mediajob.JobSummary
	err := s.Store.WithWrite(ctx, func(ctx context.Context) error {
		exists, err := s.Projects.ProjectExists(ctx, req.ProjectID)
		if err != nil {
			return err
		}
		if !exists {
			return fmt.Errorf("%w: %s", project.ErrProjectNotFound, req.ProjectID)
		}
		verified, err := s.Nodes.VerifyDerivedAudioSource(ctx, req.ProjectID, req.SourceNodeID, req.SourceAssetID)
		if err != nil {
			return err
		}
		bounds := req.SourceBounds
		if !bounds.Valid {
			resolved, found, err := s.Projects.ResolveDerivedSourceBounds(ctx, req.ProjectID, req.SourceNodeID)
			if err != nil {
				return err
			}
			candidate := mediajob.SourceBounds{
				X: resolved.X, Y: resolved.Y, Width: resolved.Width, Height: resolved.Height, Valid: resolved.Valid,
			}
			if !found || !candidate.Valid || !isValidSourceBounds(candidate) {
				return platform.NewAppError("invalid_canvas_position", nil)
			}
			bounds = candidate
		}
		summary, err = s.MediaJobs.Enqueue(mediajob.EnqueueRequest{
			ProjectID:      req.ProjectID,
			Operation:      mediajob.OperationAudioFade,
			SourceNodeID:   req.SourceNodeID,
			SourceNodeName: verified.SourceName,
			SourceNodeKind: "audio",
			SourceBounds:   bounds,
			Inputs: []mediajob.InputRef{{
				SlotIndex: 0,
				Role:      "source",
				Kind:      "audio",
				AssetID:   verified.SourceAsset.ID,
				BlobID:    verified.SourceAsset.BlobID,
				Name:      verified.SourceAsset.Name,
			}},
			Params: mediajob.AudioFadeParams{
				FadeInMS:         req.FadeInMS,
				FadeOutMS:        req.FadeOutMS,
				SourceDurationMS: verified.SourceAsset.DurationMS,
			},
		})
		return err
	})
	return summary, err
}

// SubmitVideoSpeed 在单一 Store.WithWrite 作用域内完成项目/源节点/就绪源素材校验、缺失冻结边界补齐与队列入队，
// 遵守 Store.WithWrite -> mediajob.mu 单向锁序，与 DeleteProject 和 DeleteProjectAsset 严格互斥
func (s *Services) SubmitVideoSpeed(ctx context.Context, req SubmitVideoSpeedRequest) (mediajob.JobSummary, error) {
	if s == nil || s.Store == nil || s.Projects == nil || s.Nodes == nil || s.MediaJobs == nil {
		return mediajob.JobSummary{}, platform.NewAppError(mediajob.CodeLocalTranscodeFailed, nil)
	}
	if strings.TrimSpace(req.ProjectID) == "" {
		return mediajob.JobSummary{}, platform.NewAppError("project_id_required", nil)
	}
	if !isValidSourceBounds(req.SourceBounds) {
		return mediajob.JobSummary{}, platform.NewAppError("invalid_canvas_position", nil)
	}
	var summary mediajob.JobSummary
	err := s.Store.WithWrite(ctx, func(ctx context.Context) error {
		exists, err := s.Projects.ProjectExists(ctx, req.ProjectID)
		if err != nil {
			return err
		}
		if !exists {
			return fmt.Errorf("%w: %s", project.ErrProjectNotFound, req.ProjectID)
		}
		verified, err := s.Nodes.VerifyDerivedVideoSource(ctx, req.ProjectID, req.SourceNodeID, req.SourceAssetID)
		if err != nil {
			return err
		}
		bounds := req.SourceBounds
		if !bounds.Valid {
			resolved, found, err := s.Projects.ResolveDerivedSourceBounds(ctx, req.ProjectID, req.SourceNodeID)
			if err != nil {
				return err
			}
			candidate := mediajob.SourceBounds{
				X: resolved.X, Y: resolved.Y, Width: resolved.Width, Height: resolved.Height, Valid: resolved.Valid,
			}
			if !found || !candidate.Valid || !isValidSourceBounds(candidate) {
				return platform.NewAppError("invalid_canvas_position", nil)
			}
			bounds = candidate
		}
		summary, err = s.MediaJobs.Enqueue(mediajob.EnqueueRequest{
			ProjectID:      req.ProjectID,
			Operation:      mediajob.OperationVideoSpeed,
			SourceNodeID:   req.SourceNodeID,
			SourceNodeName: verified.SourceName,
			SourceNodeKind: "video",
			SourceBounds:   bounds,
			Inputs: []mediajob.InputRef{{
				SlotIndex: 0,
				Role:      "source",
				Kind:      "video",
				AssetID:   verified.SourceAsset.ID,
				BlobID:    verified.SourceAsset.BlobID,
				Name:      verified.SourceAsset.Name,
			}},
			Params: mediajob.VideoSpeedParams{
				Mode:             req.Mode,
				SpeedPercent:     req.SpeedPercent,
				AudioMode:        req.AudioMode,
				SourceDurationMS: verified.SourceAsset.EffectiveVideoDurationMS(),
			},
		})
		return err
	})
	return summary, err
}

// ProbeVideoAudio 在 SQLite 写锁外校验项目与就绪视频素材归属，再调用只读 ffprobe 探测音频流存在性与方形像素显示尺寸
func (s *Services) ProbeVideoAudio(ctx context.Context, projectID, assetID string) (VideoAudioProbeResult, error) {
	if s == nil || s.Store == nil || s.Projects == nil || s.Assets == nil || s.MediaJobs == nil {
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
	err := s.Store.WithRead(ctx, func(ctx context.Context) error {
		exists, err := s.Projects.ProjectExists(ctx, projectID)
		if err != nil {
			return err
		}
		if !exists {
			return fmt.Errorf("%w: %s", project.ErrProjectNotFound, projectID)
		}
		record, err := s.Assets.GetAsset(ctx, assetID)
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
	probe, err := s.MediaJobs.ProbeVideoAudio(ctx, managedPath)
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

// SubmitVideoMuxAudio 在单一 Store.WithWrite 内校验源视频与互斥音频来源，
// 经 EnqueueWithCommit 原子协调队列准入、资源库 Blob 复用写库（仅新增行时更新项目 updated_at）与任务注册，
// 遵守 Store.WithWrite -> mediajob.mu 单向锁序；仅当新增项目素材提交成功后发布 AssetResource created 事件
func (s *Services) SubmitVideoMuxAudio(ctx context.Context, req SubmitVideoMuxAudioRequest) (mediajob.JobSummary, error) {
	if s == nil || s.Store == nil || s.Projects == nil || s.Nodes == nil ||
		s.Assets == nil || s.Libraries == nil || s.MediaJobs == nil {
		return mediajob.JobSummary{}, platform.NewAppError(mediajob.CodeLocalTranscodeFailed, nil)
	}
	req.ProjectID = strings.TrimSpace(req.ProjectID)
	req.AudioAssetID = strings.TrimSpace(req.AudioAssetID)
	req.AudioLibraryItemID = strings.TrimSpace(req.AudioLibraryItemID)
	if req.ProjectID == "" {
		return mediajob.JobSummary{}, platform.NewAppError("project_id_required", nil)
	}
	if (req.AudioAssetID == "") == (req.AudioLibraryItemID == "") {
		return mediajob.JobSummary{}, platform.NewAppError(mediajob.CodeVideoMuxInvalidParams, nil)
	}
	if !isValidSourceBounds(req.SourceBounds) {
		return mediajob.JobSummary{}, platform.NewAppError("invalid_canvas_position", nil)
	}

	var (
		summary    mediajob.JobSummary
		audioAsset asset.Asset
		created    bool
	)
	err := s.Store.WithWrite(ctx, func(ctx context.Context) error {
		exists, err := s.Projects.ProjectExists(ctx, req.ProjectID)
		if err != nil {
			return err
		}
		if !exists {
			return fmt.Errorf("%w: %s", project.ErrProjectNotFound, req.ProjectID)
		}
		verified, err := s.Nodes.VerifyDerivedVideoSource(ctx, req.ProjectID, req.SourceNodeID, req.SourceAssetID)
		if err != nil {
			return err
		}
		var reuseStatements []sqlite.Statement
		if req.AudioAssetID != "" {
			audioAsset, err = s.Assets.GetAsset(ctx, req.AudioAssetID)
			if err != nil {
				return err
			}
			if audioAsset.ProjectID != req.ProjectID {
				return asset.ErrAssetNotFound
			}
			if audioAsset.Status != asset.StatusReady {
				return platform.NewAppError("asset_not_ready", nil)
			}
			if audioAsset.Kind != "audio" {
				return platform.NewAppError("invalid_media_kind", nil)
			}
			if strings.TrimSpace(audioAsset.BlobID) == "" {
				return asset.ErrBlobNotFound
			}
		} else {
			item, err := s.Libraries.GetAuthorizedMediaItem(ctx, req.AudioLibraryItemID, req.ProjectID)
			if err != nil {
				return err
			}
			if item.Kind != "audio" {
				return platform.NewAppError("invalid_media_kind", nil)
			}
			audioAsset, reuseStatements, created, err = s.Assets.ReuseBlobInProjectStatements(ctx, req.ProjectID, item.BlobID, item.Name)
			if err != nil {
				return err
			}
		}

		enqueueReq := mediajob.EnqueueRequest{
			ProjectID:      req.ProjectID,
			Operation:      mediajob.OperationVideoMuxAudio,
			SourceNodeID:   req.SourceNodeID,
			SourceNodeName: verified.SourceName,
			SourceNodeKind: "video",
			SourceBounds:   req.SourceBounds,
			Inputs: []mediajob.InputRef{
				{
					SlotIndex: 0,
					Role:      "source",
					Kind:      "video",
					AssetID:   verified.SourceAsset.ID,
					BlobID:    verified.SourceAsset.BlobID,
					Name:      verified.SourceAsset.Name,
				},
				{
					SlotIndex: 1,
					Role:      "audio",
					Kind:      "audio",
					AssetID:   audioAsset.ID,
					BlobID:    audioAsset.BlobID,
					Name:      audioAsset.Name,
				},
			},
			Params: mediajob.VideoMuxAudioParams{
				Mode:              req.Mode,
				OriginalVolumePct: req.OriginalVolumePct,
				AudioVolumePct:    req.AudioVolumePct,
				AudioOffsetMS:     req.AudioOffsetMS,
				DurationPolicy:    req.DurationPolicy,
				VideoDurationMS:   verified.SourceAsset.DurationMS,
				AudioDurationMS:   audioAsset.DurationMS,
				SourceVideoMIME:   verified.SourceAsset.MIMEType,
			},
		}
		var commitFn func() error
		if created && len(reuseStatements) > 0 {
			commitFn = func() error {
				statements := append(append([]sqlite.Statement(nil), reuseStatements...),
					platform.TouchProjectStatement(req.ProjectID, time.Now().UnixMilli()))
				_, txErr := s.Store.Transaction(ctx, statements)
				return txErr
			}
		}
		summary, err = s.MediaJobs.EnqueueWithCommit(enqueueReq, commitFn)
		return err
	})
	if err == nil && created && s.Changes != nil {
		s.Changes.Publish(platform.Change{
			Resource: platform.AssetResource, ID: audioAsset.ID, Kind: "created",
		})
	}
	return summary, err
}

// ListOverlayFonts 无锁只读代理至媒体任务服务字体发现，不持有 Store 或队列锁
func (s *Services) ListOverlayFonts(ctx context.Context) (mediajob.OverlayFontCatalog, error) {
	if s == nil || s.MediaJobs == nil {
		return mediajob.OverlayFontCatalog{}, platform.NewAppError(mediajob.CodeLocalTranscodeFailed, nil)
	}
	catalog, err := s.MediaJobs.ListOverlayFonts(ctx)
	if err != nil {
		return mediajob.OverlayFontCatalog{}, err
	}
	if catalog.Fonts == nil {
		catalog.Fonts = []mediajob.OverlayFontOption{}
	}
	return catalog, nil
}

// SubmitVideoOverlayText 在单一 Store.WithWrite 作用域内完成项目/源节点/就绪源视频校验、缺失冻结边界补齐与队列入队，
// 遵守 Store.WithWrite -> mediajob.mu 单向锁序，不调用 fc-match 或 ffprobe
func (s *Services) SubmitVideoOverlayText(ctx context.Context, req SubmitVideoOverlayTextRequest) (mediajob.JobSummary, error) {
	if s == nil || s.Store == nil || s.Projects == nil || s.Nodes == nil || s.MediaJobs == nil {
		return mediajob.JobSummary{}, platform.NewAppError(mediajob.CodeLocalTranscodeFailed, nil)
	}
	req.ProjectID = strings.TrimSpace(req.ProjectID)
	if req.ProjectID == "" {
		return mediajob.JobSummary{}, platform.NewAppError("project_id_required", nil)
	}
	if !isValidSourceBounds(req.SourceBounds) {
		return mediajob.JobSummary{}, platform.NewAppError("invalid_canvas_position", nil)
	}
	var summary mediajob.JobSummary
	err := s.Store.WithWrite(ctx, func(ctx context.Context) error {
		exists, err := s.Projects.ProjectExists(ctx, req.ProjectID)
		if err != nil {
			return err
		}
		if !exists {
			return fmt.Errorf("%w: %s", project.ErrProjectNotFound, req.ProjectID)
		}
		verified, err := s.Nodes.VerifyDerivedVideoSource(ctx, req.ProjectID, req.SourceNodeID, req.SourceAssetID)
		if err != nil {
			return err
		}
		bounds := req.SourceBounds
		if !bounds.Valid {
			resolved, found, err := s.Projects.ResolveDerivedSourceBounds(ctx, req.ProjectID, req.SourceNodeID)
			if err != nil {
				return err
			}
			candidate := mediajob.SourceBounds{
				X: resolved.X, Y: resolved.Y, Width: resolved.Width, Height: resolved.Height, Valid: resolved.Valid,
			}
			if !found || !candidate.Valid || !isValidSourceBounds(candidate) {
				return platform.NewAppError("invalid_canvas_position", nil)
			}
			bounds = candidate
		}
		summary, err = s.MediaJobs.Enqueue(mediajob.EnqueueRequest{
			ProjectID:      req.ProjectID,
			Operation:      mediajob.OperationVideoOverlayText,
			SourceNodeID:   req.SourceNodeID,
			SourceNodeName: verified.SourceName,
			SourceNodeKind: "video",
			SourceBounds:   bounds,
			Inputs: []mediajob.InputRef{{
				SlotIndex: 0,
				Role:      "source",
				Kind:      "video",
				AssetID:   verified.SourceAsset.ID,
				BlobID:    verified.SourceAsset.BlobID,
				Name:      verified.SourceAsset.Name,
			}},
			Params: mediajob.VideoOverlayTextParams{
				Items:            req.Items,
				SourceDurationMS: verified.SourceAsset.DurationMS,
				SourceVideoMIME:  verified.SourceAsset.MIMEType,
			},
		})
		return err
	})
	return summary, err
}

// SubmitVideoOverlayWatermark 在单一 Store.WithWrite 内校验源视频、补齐缺失冻结边界与互斥水印图片来源，
// 经 EnqueueWithCommit 原子协调队列准入、资源库 Blob 复用写库与任务注册，
// 遵守 Store.WithWrite -> mediajob.mu 单向锁序；仅当新增项目素材提交成功后发布 AssetResource created 事件
func (s *Services) SubmitVideoOverlayWatermark(ctx context.Context, req SubmitVideoOverlayWatermarkRequest) (mediajob.JobSummary, error) {
	if s == nil || s.Store == nil || s.Projects == nil || s.Nodes == nil ||
		s.Assets == nil || s.Libraries == nil || s.MediaJobs == nil {
		return mediajob.JobSummary{}, platform.NewAppError(mediajob.CodeLocalTranscodeFailed, nil)
	}
	req.ProjectID = strings.TrimSpace(req.ProjectID)
	req.WatermarkAssetID = strings.TrimSpace(req.WatermarkAssetID)
	req.WatermarkLibraryItemID = strings.TrimSpace(req.WatermarkLibraryItemID)
	if req.ProjectID == "" {
		return mediajob.JobSummary{}, platform.NewAppError("project_id_required", nil)
	}
	if (req.WatermarkAssetID == "") == (req.WatermarkLibraryItemID == "") {
		return mediajob.JobSummary{}, platform.NewAppError(mediajob.CodeVideoWatermarkInvalidParams, nil)
	}
	if !isValidSourceBounds(req.SourceBounds) {
		return mediajob.JobSummary{}, platform.NewAppError("invalid_canvas_position", nil)
	}

	var (
		summary        mediajob.JobSummary
		watermarkAsset asset.Asset
		created        bool
	)
	err := s.Store.WithWrite(ctx, func(ctx context.Context) error {
		exists, err := s.Projects.ProjectExists(ctx, req.ProjectID)
		if err != nil {
			return err
		}
		if !exists {
			return fmt.Errorf("%w: %s", project.ErrProjectNotFound, req.ProjectID)
		}
		verified, err := s.Nodes.VerifyDerivedVideoSource(ctx, req.ProjectID, req.SourceNodeID, req.SourceAssetID)
		if err != nil {
			return err
		}
		bounds := req.SourceBounds
		if !bounds.Valid {
			resolved, found, err := s.Projects.ResolveDerivedSourceBounds(ctx, req.ProjectID, req.SourceNodeID)
			if err != nil {
				return err
			}
			candidate := mediajob.SourceBounds{
				X: resolved.X, Y: resolved.Y, Width: resolved.Width, Height: resolved.Height, Valid: resolved.Valid,
			}
			if !found || !candidate.Valid || !isValidSourceBounds(candidate) {
				return platform.NewAppError("invalid_canvas_position", nil)
			}
			bounds = candidate
		}
		var reuseStatements []sqlite.Statement
		if req.WatermarkAssetID != "" {
			watermarkAsset, err = s.Assets.GetAsset(ctx, req.WatermarkAssetID)
			if err != nil {
				return err
			}
			if watermarkAsset.ProjectID != req.ProjectID {
				return asset.ErrAssetNotFound
			}
			if watermarkAsset.Status != asset.StatusReady {
				return platform.NewAppError("asset_not_ready", nil)
			}
			if watermarkAsset.Kind != "image" {
				return platform.NewAppError("invalid_media_kind", nil)
			}
			if strings.TrimSpace(watermarkAsset.BlobID) == "" {
				return asset.ErrBlobNotFound
			}
		} else {
			item, err := s.Libraries.GetAuthorizedMediaItem(ctx, req.WatermarkLibraryItemID, req.ProjectID)
			if err != nil {
				return err
			}
			if item.Kind != "image" {
				return platform.NewAppError("invalid_media_kind", nil)
			}
			watermarkAsset, reuseStatements, created, err = s.Assets.ReuseBlobInProjectStatements(ctx, req.ProjectID, item.BlobID, item.Name)
			if err != nil {
				return err
			}
		}

		enqueueReq := mediajob.EnqueueRequest{
			ProjectID:      req.ProjectID,
			Operation:      mediajob.OperationVideoOverlayWatermark,
			SourceNodeID:   req.SourceNodeID,
			SourceNodeName: verified.SourceName,
			SourceNodeKind: "video",
			SourceBounds:   bounds,
			Inputs: []mediajob.InputRef{
				{
					SlotIndex: 0,
					Role:      "source",
					Kind:      "video",
					AssetID:   verified.SourceAsset.ID,
					BlobID:    verified.SourceAsset.BlobID,
					Name:      verified.SourceAsset.Name,
				},
				{
					SlotIndex: 1,
					Role:      "watermark",
					Kind:      "image",
					AssetID:   watermarkAsset.ID,
					BlobID:    watermarkAsset.BlobID,
					Name:      watermarkAsset.Name,
				},
			},
			Params: mediajob.VideoWatermarkParams{
				ScalePct:          req.ScalePct,
				OpacityPct:        req.OpacityPct,
				PositionXPermille: req.PositionXPermille,
				PositionYPermille: req.PositionYPermille,
				SourceDurationMS:  verified.SourceAsset.DurationMS,
				SourceVideoMIME:   verified.SourceAsset.MIMEType,
				WatermarkWidth:    watermarkAsset.Width,
				WatermarkHeight:   watermarkAsset.Height,
				WatermarkMIME:     watermarkAsset.MIMEType,
			},
		}
		var commitFn func() error
		if created && len(reuseStatements) > 0 {
			commitFn = func() error {
				statements := append(append([]sqlite.Statement(nil), reuseStatements...),
					platform.TouchProjectStatement(req.ProjectID, time.Now().UnixMilli()))
				_, txErr := s.Store.Transaction(ctx, statements)
				return txErr
			}
		}
		summary, err = s.MediaJobs.EnqueueWithCommit(enqueueReq, commitFn)
		return err
	})
	if err == nil && created && s.Changes != nil {
		s.Changes.Publish(platform.Change{
			Resource: platform.AssetResource, ID: watermarkAsset.ID, Kind: "created",
		})
	}
	return summary, err
}

func Migrations() []platform.Migration {
	migrations := append(project.Migrations(), asset.Migrations()...)
	migrations = append(migrations, generation.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	migrations = append(migrations, library.Migrations()...)
	return append(migrations, project.CanvasMigrations()...)
}

type savedPromptAdapter struct {
	library *library.Service
}

func (adapter savedPromptAdapter) GetSavedPromptRecipe(ctx context.Context, id, targetProjectID string) (node.SavedPromptRecipe, error) {
	prompt, err := adapter.library.GetAuthorizedSavedPrompt(ctx, id, targetProjectID)
	if err != nil {
		return node.SavedPromptRecipe{}, err
	}
	recipe := node.SavedPromptRecipe{
		ID: prompt.ID, Name: prompt.Name, Scope: prompt.Scope, ProjectID: prompt.ProjectID,
		NodeKind: prompt.NodeKind, ProviderID: prompt.ProviderID,
		ModelID: prompt.ModelID, InputMode: prompt.InputMode,
		Prompt: prompt.Prompt, ParamsJSON: prompt.ParamsJSON,
		Attachments: make([]node.SavedPromptAttachmentRecipe, 0, len(prompt.Attachments)),
	}
	for _, attachment := range prompt.Attachments {
		recipe.Attachments = append(recipe.Attachments, node.SavedPromptAttachmentRecipe{
			ID: attachment.ID, SlotIndex: attachment.SlotIndex, Role: attachment.Role,
			Kind: attachment.Kind, Name: attachment.Name, BlobID: attachment.BlobID,
		})
	}
	return recipe, nil
}

type libraryItemAdapter struct {
	library *library.Service
}

func (adapter libraryItemAdapter) GetLibraryMediaItem(ctx context.Context, id, targetProjectID string) (node.LibraryItemMedia, error) {
	item, err := adapter.library.GetAuthorizedMediaItem(ctx, id, targetProjectID)
	if err != nil {
		return node.LibraryItemMedia{}, err
	}
	return node.LibraryItemMedia{
		ID:        item.ID,
		Scope:     item.Scope,
		ProjectID: item.ProjectID,
		Kind:      item.Kind,
		Name:      item.Name,
		BlobID:    item.BlobID,
	}, nil
}

func (adapter libraryItemAdapter) GetLibraryTextItem(ctx context.Context, id, targetProjectID string) (node.LibraryTextItem, error) {
	item, err := adapter.library.GetAuthorizedTextItem(ctx, id, targetProjectID)
	if err != nil {
		return node.LibraryTextItem{}, err
	}
	return node.LibraryTextItem{
		ID:        item.ID,
		Scope:     item.Scope,
		ProjectID: item.ProjectID,
		Kind:      item.Kind,
		Name:      item.Name,
		TextBody:  item.TextBody,
	}, nil
}

type designSheetAdapter struct {
	library *library.Service
}

func (adapter designSheetAdapter) GetAuthorizedDesignSheet(ctx context.Context, id, targetProjectID string) (node.DesignSheetData, error) {
	sheet, err := adapter.library.GetAuthorizedDesignSheet(ctx, id, targetProjectID)
	if err != nil {
		return node.DesignSheetData{}, err
	}
	return toNodeDesignSheet(sheet), nil
}

func (adapter designSheetAdapter) GetAuthorizedDesignSheets(ctx context.Context, ids []string, targetProjectID string) (map[string]node.DesignSheetData, error) {
	sheets, err := adapter.library.GetAuthorizedDesignSheets(ctx, ids, targetProjectID)
	if err != nil {
		return nil, err
	}
	out := make(map[string]node.DesignSheetData, len(sheets))
	for id, sheet := range sheets {
		out[id] = toNodeDesignSheet(sheet)
	}
	return out, nil
}

func toNodeDesignSheet(sheet library.DesignSheet) node.DesignSheetData {
	items := make([]node.DesignSheetMediaItem, len(sheet.Items))
	for index, item := range sheet.Items {
		items[index] = node.DesignSheetMediaItem{
			ID: item.ID, ItemIndex: item.ItemIndex, Kind: item.Kind,
			Name: item.Name, BlobID: item.BlobID, Media: item.Media,
		}
	}
	return node.DesignSheetData{
		ID: sheet.ID, Scope: sheet.Scope, ProjectID: sheet.ProjectID,
		Name: sheet.Name, Description: sheet.Description, Items: items,
	}
}

type mediaJobCommitterAdapter struct {
	projects *project.Service
}

func (adapter mediaJobCommitterAdapter) CommitDerivedOutput(
	ctx context.Context,
	req mediajob.CommitDerivedOutputRequest,
) (mediajob.CommittedDerivedOutput, error) {
	committed, err := adapter.projects.CommitDerivedMediaNode(ctx, project.CommitDerivedMediaNodeRequest{
		Node: node.DerivedMediaNodeRequest{
			ProjectID:      req.ProjectID,
			SourceNodeID:   req.SourceNodeID,
			SourceNodeName: req.SourceNodeName,
			OutputKind:     req.OutputKind,
			Operation:      req.Operation,
			ParamsJSON:     req.ParamsJSON,
			Inputs:         req.Inputs,
			ArchiveSuffix:  req.ArchiveSuffix,
			Prepared:       req.PreparedMedia,
		},
		SourceBounds: project.DerivedNodeBounds{
			X:      req.SourceBounds.X,
			Y:      req.SourceBounds.Y,
			Width:  req.SourceBounds.Width,
			Height: req.SourceBounds.Height,
			Valid:  req.SourceBounds.Valid,
		},
		BeforeTransaction: req.BeforeTransaction,
	})
	if err != nil {
		return mediajob.CommittedDerivedOutput{}, err
	}
	return mediajob.CommittedDerivedOutput{
		OutputNodeID:   committed.OutputNodeID,
		OutputNodeName: committed.OutputNodeName,
		OutputNodeKind: committed.OutputNodeKind,
		OutputAssetID:  committed.OutputAssetID,
	}, nil
}

type projectDeletion struct {
	store     *platform.Store
	libraries *library.Service
	assets    *asset.Service
	mediaJobs *mediajob.Service
}

func (deletion projectDeletion) HasNonTerminalTasks(ctx context.Context, projectID string) (bool, error) {
	active, err := generation.HasNonTerminalProjectTasks(ctx, deletion.store, projectID)
	if err != nil || active {
		return active, err
	}
	if deletion.mediaJobs != nil && deletion.mediaJobs.HasActiveProjectJobs(projectID) {
		return true, nil
	}
	return false, nil
}

func (deletion projectDeletion) PrepareCleanup(ctx context.Context, projectID string) (project.CleanupPlan, error) {
	libraryStatements, libraryBlobIDs, err := deletion.libraries.DeleteProjectStatements(ctx, projectID)
	if err != nil {
		return project.CleanupPlan{}, err
	}
	assetStatements, assetBlobIDs, err := deletion.assets.DeleteProjectStatements(ctx, projectID)
	if err != nil {
		return project.CleanupPlan{}, err
	}
	statements := generation.DeleteProjectStatements(projectID)
	statements = append(statements, libraryStatements...)
	statements = append(statements, assetStatements...)
	return project.CleanupPlan{
		Statements:          statements,
		LibraryBlobIDs:      libraryBlobIDs,
		ProjectAssetBlobIDs: assetBlobIDs,
	}, nil
}

func (deletion projectDeletion) ReclaimBlobs(ctx context.Context, projectID string, libraryBlobIDs, projectAssetBlobIDs []string) error {
	// 项目删除事务已提交，先注销该项目全部活跃 pending 上传占位与内存本地转码记录，保证回收失败路径同样完成内存清理
	deletion.assets.UnregisterProjectPending(projectID)
	if deletion.mediaJobs != nil {
		deletion.mediaJobs.ClearProject(projectID)
	}
	libraryErr := deletion.assets.ReclaimUnreferencedBlobs(ctx, libraryBlobIDs)
	assetErr := deletion.assets.ReclaimUnreferencedBlobs(ctx, projectAssetBlobIDs)
	return errors.Join(libraryErr, assetErr)
}

type projectDuplication struct {
	nodes     *node.Service
	assets    *asset.Service
	libraries *library.Service
}

func (duplication projectDuplication) PrepareClone(ctx context.Context, srcProjectID, dstProjectID string, nodeOrder []string, now int64) (project.ClonePlan, error) {
	assetStatements, assetIDMap, err := duplication.assets.CloneProjectStatements(ctx, srcProjectID, dstProjectID)
	if err != nil {
		return project.ClonePlan{}, err
	}
	libraryStatements, designSheetIDMap, err := duplication.libraries.CloneProjectStatements(ctx, srcProjectID, dstProjectID, now)
	if err != nil {
		return project.ClonePlan{}, err
	}
	nodeStatements, nodeIDMap, err := duplication.nodes.PrepareProjectClone(ctx, srcProjectID, dstProjectID, nodeOrder, assetIDMap, designSheetIDMap)
	if err != nil {
		return project.ClonePlan{}, err
	}
	statements := make([]sqlite.Statement, 0, len(assetStatements)+len(libraryStatements)+len(nodeStatements))
	statements = append(statements, assetStatements...)
	statements = append(statements, libraryStatements...)
	statements = append(statements, nodeStatements...)
	return project.ClonePlan{Statements: statements, NodeIDMap: nodeIDMap}, nil
}

func Assemble(ctx context.Context, options Options) (_ *Services, err error) {
	if options.DataDir == "" || options.DBPath == "" {
		return nil, fmt.Errorf("app: data directory and database path are required")
	}
	if options.MediaRoot == "" {
		options.MediaRoot = filepath.Join(options.DataDir, "media")
	}
	store, err := platform.OpenStore(ctx, options.DBPath)
	if err != nil {
		return nil, err
	}
	media, err := platform.NewMediaServer(options.MediaRoot)
	if err != nil {
		_ = store.Close()
		return nil, err
	}
	var mediaJobs *mediajob.Service
	cleanup := func() {
		if mediaJobs != nil {
			_ = mediaJobs.Close()
		}
		_ = media.Close()
		_ = store.Close()
	}
	if err := store.Migrate(ctx, Migrations()...); err != nil {
		cleanup()
		return nil, err
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, media)
	catalog := generation.New(store, changes, options.DataDir)
	if options.RegisterRegistry != nil {
		if err := options.RegisterRegistry(catalog.Registry()); err != nil {
			cleanup()
			return nil, err
		}
	}
	if err := catalog.Registry().Freeze(); err != nil {
		cleanup()
		return nil, err
	}
	if err := catalog.LoadProviders(); err != nil {
		cleanup()
		return nil, err
	}
	if err := catalog.SyncTextModelBaselines(); err != nil {
		log.Warn().Err(err).Msg("sync text model baselines")
	}
	nodes := node.New(store, assets, changes, catalog)
	if err := nodes.ReconcileConfigAssetIndex(ctx); err != nil {
		cleanup()
		return nil, err
	}
	libraries := library.New(store, assets, changes)
	deletion := &projectDeletion{store: store, libraries: libraries, assets: assets}
	projects := project.New(store, changes, project.Dependencies{
		Nodes:       nodes,
		Deletion:    deletion,
		Duplication: projectDuplication{nodes: nodes, assets: assets, libraries: libraries},
		BatchExport: assets,
	})
	mediaJobCfg := options.MediaJobs
	mediaJobCfg.Assets = assets
	mediaJobCfg.Committer = mediaJobCommitterAdapter{projects: projects}
	mediaJobCfg.TempRoot = filepath.Join(options.DataDir, "tmp", "media-jobs")
	mediaJobs, err = mediajob.New(mediaJobCfg)
	if err != nil {
		cleanup()
		return nil, err
	}
	deletion.mediaJobs = mediaJobs
	if err := mediaJobs.CleanupTempRoot(); err != nil {
		cleanup()
		return nil, err
	}
	nodes.AttachSavedPrompts(savedPromptAdapter{library: libraries})
	nodes.AttachLibraryItems(libraryItemAdapter{library: libraries})
	nodes.AttachLibraryTextItems(libraryItemAdapter{library: libraries})
	nodes.AttachDesignSheets(designSheetAdapter{library: libraries})
	libraries.AttachNodeContent(nodes)
	catalog.AttachAssets(assets)
	outcomeBuilder := node.NewOutcomeStatementBuilder(nodes)
	catalog.AttachOutcomeStatementBuilder(outcomeBuilder)
	catalog.AttachRetryNodeVerifier(outcomeBuilder)
	assets.RegisterUsageChecker(nodes)
	assets.RegisterUsageChecker(catalog)
	assets.RegisterUsageChecker(mediaJobs)
	assets.RegisterProjectChecker(projects)
	assets.RegisterBlobHolderChecker(libraries)
	if err := assets.CleanupIncompleteArchives(ctx); err != nil {
		cleanup()
		return nil, err
	}
	undoService := undo.New(projects, nodes, assets, catalog, changes)
	catalog.AttachTextOverwriteCoordinator(undoService)
	media.SetUploadHandler(newMediaUploadHandler(assets, nodes, projects, undoService, catalog))
	if err := catalog.Start(ctx, options.Engine); err != nil {
		cleanup()
		return nil, err
	}
	return &Services{
		Store: store, Media: media, Changes: changes, Assets: assets,
		Catalog: catalog, MediaJobs: mediaJobs, Nodes: nodes, Projects: projects, Libraries: libraries,
		Undo: undoService,
	}, nil
}
