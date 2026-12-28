package mediajob

import (
	"time"
)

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

	defaultProgressThrottle = 150 * time.Millisecond
	defaultTermGrace        = 300 * time.Millisecond
)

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

type OperationPlan struct {
	ExpectedDurationUS int64
	OutputKind         string
	OutputFileName     string
	ArchiveSuffix      string
	ParamsJSON         string
	State              any
}

type ExecutionPlan struct {
	Args               []string
	OutputPath         string
	ExpectedDurationUS int64
	OutputKind         string
	ArchiveSuffix      string
	State              any
}

type OutputSpec struct {
	OutputKind    string
	ArchiveSuffix string
	ParamsJSON    string
}
