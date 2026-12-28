package mediajob

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

type FrozenInput struct {
	SlotIndex int    `json:"slot_index"`
	Role      string `json:"role"`
	Kind      string `json:"kind"`
	AssetID   string `json:"asset_id"`
	BlobID    string `json:"blob_id"`
	Name      string `json:"name"`
	Path      string `json:"path"`
}

type PlanRequest struct {
	Inputs      []FrozenInput
	ParamsJSON  string
	WorkDir     string
	FFmpegPath  string
	FFprobePath string
}

type ExecuteRequest struct {
	Inputs           []FrozenInput
	ParamsJSON       string
	WorkDir          string
	FFmpegPath       string
	FFprobePath      string
	ProgressThrottle time.Duration
	TermGrace        time.Duration
	OnProgress       func(float64)
}

// Executor is a queue-independent local FFmpeg execution unit that validates
// inputs/params into canonical JSON, deterministically rebuilds its execution
// plan from persisted JSON plus frozen input paths, executes FFmpeg with
// cancellation and progress callbacks, and finalizes derivation metadata.
type Executor struct {
	ID         string
	OutputKind string
	Validate   func(inputs []InputRef, params any) (OperationPlan, error)
	BuildPlan  func(ctx context.Context, req PlanRequest) (ExecutionPlan, error)
	Finalize   func(ctx context.Context, ffprobePath string, plan ExecutionPlan, prepared *asset.PreparedMedia) (OutputSpec, error)
}

// Execute reconstructs the full execution plan from persisted ParamsJSON and
// frozen input paths, then invokes FFmpeg. Returned stderr is populated on
// FFmpeg execution failures for structured caller logging.
func (executor Executor) Execute(ctx context.Context, req ExecuteRequest) (ExecutionPlan, string, error) {
	if executor.BuildPlan == nil {
		return ExecutionPlan{}, "", platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	plan, err := executor.BuildPlan(ctx, PlanRequest{
		Inputs:      req.Inputs,
		ParamsJSON:  req.ParamsJSON,
		WorkDir:     req.WorkDir,
		FFmpegPath:  req.FFmpegPath,
		FFprobePath: req.FFprobePath,
	})
	if err != nil {
		return ExecutionPlan{}, "", err
	}
	if strings.TrimSpace(plan.OutputPath) == "" {
		return ExecutionPlan{}, "", platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	stderr, err := runFFmpeg(ctx, req.FFmpegPath, plan.Args, plan.ExpectedDurationUS, req.ProgressThrottle, req.TermGrace, req.OnProgress)
	return plan, stderr, err
}

func BuiltinExecutors() []Executor {
	return []Executor{
		VideoTrimExecutor(),
		AudioFadeExecutor(),
		VideoSpeedExecutor(),
		VideoMuxAudioExecutor(),
		VideoOverlayTextExecutor(),
		VideoOverlayWatermarkExecutor(),
	}
}

func LookupExecutor(operation string) (Executor, bool) {
	for _, executor := range BuiltinExecutors() {
		if executor.ID == operation {
			return executor, true
		}
	}
	return Executor{}, false
}

func frozenInputRefs(inputs []FrozenInput) ([]InputRef, error) {
	if len(inputs) == 0 {
		return nil, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	refs := make([]InputRef, len(inputs))
	for i, input := range inputs {
		if strings.TrimSpace(input.Path) == "" {
			return nil, platform.NewAppError(CodeLocalTranscodeFailed, nil)
		}
		refs[i] = InputRef{
			SlotIndex: input.SlotIndex,
			Role:      input.Role,
			Kind:      input.Kind,
			AssetID:   input.AssetID,
			BlobID:    input.BlobID,
			Name:      input.Name,
		}
	}
	return refs, nil
}

func decodeParams[T any](paramsJSON string) (T, error) {
	var params T
	if err := json.Unmarshal([]byte(paramsJSON), &params); err != nil {
		return params, platform.WrapAppError(CodeLocalTranscodeFailed, nil, err)
	}
	return params, nil
}

func marshalParamsJSON(op string, params any) (string, error) {
	encoded, err := json.Marshal(params)
	if err != nil {
		return "", fmt.Errorf("mediajob: marshal %s params: %w", op, err)
	}
	return string(encoded), nil
}
