package mediajob

import (
	"context"
	"maps"
	"time"

	"github.com/k-azv/kurobako/internal/asset"
)

type JobStatus string

const (
	StatusQueued    JobStatus = "queued"
	StatusRunning   JobStatus = "running"
	StatusArchiving JobStatus = "archiving"
	StatusSucceeded JobStatus = "succeeded"
	StatusFailed    JobStatus = "failed"
	StatusCancelled JobStatus = "cancelled"
)

func (status JobStatus) IsActive() bool {
	switch status {
	case StatusQueued, StatusRunning, StatusArchiving:
		return true
	default:
		return false
	}
}

func (status JobStatus) IsTerminal() bool {
	switch status {
	case StatusSucceeded, StatusFailed, StatusCancelled:
		return true
	default:
		return false
	}
}

const (
	CodeFFmpegNotFound                    = "ffmpeg_not_found"
	CodeVideoTrimInvalidRange             = "video_trim_invalid_range"
	CodeVideoTrimTooShort                 = "video_trim_too_short"
	CodeVideoTrimFullRangeUnchanged       = "video_trim_full_range_unchanged"
	CodeAudioFadeInvalidParams            = "audio_fade_invalid_params"
	CodeAudioFadeSourceTooShort           = "audio_fade_source_too_short"
	CodeAudioFadeTooShort                 = "audio_fade_too_short"
	CodeAudioFadeOverlap                  = "audio_fade_overlap"
	CodeAudioFadeUnchanged                = "audio_fade_unchanged"
	CodeVideoSpeedInvalidParams           = "video_speed_invalid_params"
	CodeVideoSpeedUnchanged               = "video_speed_unchanged"
	CodeVideoSpeedReverseTooLong          = "video_speed_reverse_too_long"
	CodeVideoSpeedReverseMemoryLimit      = "video_speed_reverse_memory_limit"
	CodeVideoSpeedOutputTooShort          = "video_speed_output_too_short"
	CodeVideoMuxInvalidParams             = "video_mux_invalid_params"
	CodeVideoMuxInvalidOffset             = "video_mux_invalid_offset"
	CodeVideoMuxOutputTooShort            = "video_mux_output_too_short"
	CodeVideoMuxSourceNoAudio             = "video_mux_source_no_audio"
	CodeVideoMuxSilentOutput              = "video_mux_silent_output"
	CodeVideoOverlayTextInvalidParams     = "video_overlay_text_invalid_params"
	CodeVideoOverlayTextEmptyText         = "video_overlay_text_empty_text"
	CodeVideoOverlayTextInvalidRange      = "video_overlay_text_invalid_range"
	CodeVideoOverlayTextFontUnavailable   = "video_overlay_text_font_unavailable"
	CodeVideoOverlayTextFilterUnavailable = "video_overlay_text_filter_unavailable"
	CodeVideoWatermarkInvalidParams       = "video_watermark_invalid_params"
	CodeLocalTranscodeFailed              = "local_transcode_failed"
	CodeLocalTranscodeInterrupted         = "local_transcode_interrupted"
	CodeLocalJobNotFound                  = "local_job_not_found"
	CodeLocalJobStateConflict             = "local_job_state_conflict"

	UsageKindLocalMediaJobInput  = "local_media_job_input"
	DefaultMaxTerminalPerProject = 50
	defaultProgressThrottle      = 150 * time.Millisecond
	defaultTermGrace             = 300 * time.Millisecond
)

func DefaultMaxConcurrency(numCPU int) int {
	half := numCPU / 2
	if half < 1 {
		return 1
	}
	if half > 2 {
		return 2
	}
	return half
}

type InputRef struct {
	SlotIndex int    `json:"slot_index"`
	Role      string `json:"role"`
	Kind      string `json:"kind"`
	AssetID   string `json:"asset_id"`
	BlobID    string `json:"blob_id"`
	Name      string `json:"name"`
}

type SourceBounds struct {
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	Width  float64 `json:"width"`
	Height float64 `json:"height"`
	Valid  bool    `json:"valid"`
}

type VideoAudioProbe struct {
	HasVideo      bool `json:"has_video"`
	HasAudio      bool `json:"has_audio"`
	DisplayWidth  int  `json:"display_width,omitempty"`
	DisplayHeight int  `json:"display_height,omitempty"`
}

type JobSummary struct {
	ID             string            `json:"id"`
	ProjectID      string            `json:"project_id"`
	Operation      string            `json:"operation"`
	Status         JobStatus         `json:"status"`
	Progress       float64           `json:"progress"`
	SourceNodeID   string            `json:"source_node_id"`
	SourceNodeName string            `json:"source_node_name"`
	SourceNodeKind string            `json:"source_node_kind"`
	SourceAssetID  string            `json:"source_asset_id"`
	OutputNodeID   string            `json:"output_node_id,omitempty"`
	OutputNodeName string            `json:"output_node_name,omitempty"`
	OutputNodeKind string            `json:"output_node_kind,omitempty"`
	OutputAssetID  string            `json:"output_asset_id,omitempty"`
	ErrorCode      string            `json:"error_code,omitempty"`
	ErrorParams    map[string]string `json:"error_params,omitempty"`
	CreatedAt      int64             `json:"created_at"`
	UpdatedAt      int64             `json:"updated_at"`
	FinishedAt     int64             `json:"finished_at,omitempty"`
}

func (summary JobSummary) clone() JobSummary {
	summary.ErrorParams = maps.Clone(summary.ErrorParams)
	return summary
}

type CommitDerivedOutputRequest struct {
	ProjectID         string
	SourceNodeID      string
	SourceNodeName    string
	SourceBounds      SourceBounds
	OutputKind        string
	Operation         string
	ParamsJSON        string
	Inputs            []asset.AssetDerivationInput
	ArchiveSuffix     string
	PreparedMedia     *asset.PreparedMedia
	BeforeTransaction func() error
}

type CommittedDerivedOutput struct {
	OutputNodeID   string `json:"output_node_id"`
	OutputNodeName string `json:"output_node_name"`
	OutputNodeKind string `json:"output_node_kind"`
	OutputAssetID  string `json:"output_asset_id"`
}

type OutputCommitter interface {
	CommitDerivedOutput(ctx context.Context, req CommitDerivedOutputRequest) (CommittedDerivedOutput, error)
}

type EnqueueRequest struct {
	ProjectID      string
	Operation      string
	SourceNodeID   string
	SourceNodeName string
	SourceNodeKind string
	SourceBounds   SourceBounds
	Inputs         []InputRef
	Params         any
}

type JobSnapshot struct {
	ID             string
	ProjectID      string
	Operation      string
	SourceNodeID   string
	SourceNodeName string
	SourceNodeKind string
	Inputs         []InputRef
	OutputKind     string
	OutputFileName string
	ArchiveSuffix  string
	ParamsJSON     string
	State          any
}

type OperationPlan struct {
	ExpectedDurationUS int64
	OutputKind         string
	OutputFileName     string
	ArchiveSuffix      string
	ParamsJSON         string
	State              any
}

type ExecutionEnv struct {
	FFmpegPath  string
	FFprobePath string
	Assets      *asset.Service
}

type ExecutionPlan struct {
	Args               []string
	OutputPath         string
	ExpectedDurationUS int64
	State              any
}

type OutputSpec struct {
	OutputKind    string
	ArchiveSuffix string
	ParamsJSON    string
}

// OperationSpec 是转码侧唯一操作注册契约，Validate 必须在纯内存中完成以避免阻塞 Store.WithWrite
type OperationSpec struct {
	ID         string
	OutputKind string
	Validate   func(req EnqueueRequest) (OperationPlan, error)
	Prepare    func(ctx context.Context, env ExecutionEnv, job JobSnapshot, workDir string) (ExecutionPlan, error)
	Finalize   func(ctx context.Context, env ExecutionEnv, job JobSnapshot, plan ExecutionPlan, prepared *asset.PreparedMedia) (OutputSpec, error)
}

type Config struct {
	Assets                *asset.Service
	Committer             OutputCommitter
	TempRoot              string
	MaxConcurrency        int
	MaxTerminalPerProject int
	FFmpegPath            string
	FFprobePath           string
	ProgressThrottle      time.Duration
	TermGrace             time.Duration
	ExtraOperations       []OperationSpec
	OnEvent               func(JobSummary)
}
