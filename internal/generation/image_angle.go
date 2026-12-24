package generation

import (
	"context"
	"fmt"
	"io"
	"strings"
	"unicode/utf8"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

const (
	ImageAngleMinAzimuth                = -180
	ImageAngleMaxAzimuth                = 180
	ImageAngleMinElevation              = -60
	ImageAngleMaxElevation              = 60
	ImageAngleExtraPromptMaxRunes       = 4000
	imageAngleMaxImageBytes       int64 = 64 << 20
)

type ImageAngleDistance string

const (
	ImageAngleDistanceCloseUp     ImageAngleDistance = "close_up"
	ImageAngleDistanceMediumClose ImageAngleDistance = "medium_close"
	ImageAngleDistanceOriginal    ImageAngleDistance = "original"
	ImageAngleDistanceWide        ImageAngleDistance = "wide"
	ImageAngleDistanceExtremeWide ImageAngleDistance = "extreme_wide"
)

var ErrUnsupportedImageEditModel = platform.NewAppError("unsupported_image_edit_model", nil)

func validImageAngleDistance(distance string) bool {
	switch ImageAngleDistance(distance) {
	case ImageAngleDistanceCloseUp, ImageAngleDistanceMediumClose, ImageAngleDistanceOriginal,
		ImageAngleDistanceWide, ImageAngleDistanceExtremeWide:
		return true
	default:
		return false
	}
}

func NormalizeImageAngleExtraPrompt(extraPrompt string) string {
	return strings.TrimSpace(extraPrompt)
}

func IsValidImageAngleResolution(resolution string) bool {
	return isValidImageResolution(resolution)
}

// ValidateImageAngleParams 是视角参数范围、枚举、补充说明上限与非空改动守卫的唯一权威校验
func ValidateImageAngleParams(azimuth, elevation int, distance, extraPrompt string) error {
	trimmedExtra := NormalizeImageAngleExtraPrompt(extraPrompt)
	if azimuth < ImageAngleMinAzimuth || azimuth > ImageAngleMaxAzimuth ||
		elevation < ImageAngleMinElevation || elevation > ImageAngleMaxElevation ||
		!validImageAngleDistance(distance) ||
		utf8.RuneCountInString(trimmedExtra) > ImageAngleExtraPromptMaxRunes {
		return platform.NewAppError("invalid_derivation_params", nil)
	}
	if azimuth == 0 && elevation == 0 && distance == string(ImageAngleDistanceOriginal) && trimmedExtra == "" {
		return platform.NewAppError("invalid_derivation_params", nil)
	}
	return nil
}

func ImageAngleResolutionForSize(width, height int) string {
	area := int64(width) * int64(height)
	switch {
	case area <= 1_500_000:
		return "1K"
	case area <= 4_500_000:
		return "2K"
	default:
		return "4K"
	}
}

func imageAngleAzimuthView(azimuth int) (motion, view string) {
	switch {
	case azimuth == 0:
		return "holding the camera directly in front", "a straight-on front view"
	case azimuth == 180 || azimuth == -180:
		return "orbiting a full half-turn to behind the subject", "a full back view (180 degrees behind the subject)"
	}
	side := "right"
	abs := azimuth
	if azimuth < 0 {
		side = "left"
		abs = -azimuth
	}
	switch {
	case abs <= 22:
		return "orbiting to the " + side + " of the subject", "a slight " + side + "-front view"
	case abs <= 67:
		return "orbiting to the " + side + " of the subject", "a " + side + " front three-quarter view"
	case abs <= 112:
		return "orbiting to the " + side + " of the subject", "a " + side + " side profile view"
	case abs <= 157:
		return "orbiting to the " + side + " of the subject", "a " + side + " rear three-quarter view"
	default:
		return "orbiting to the " + side + " of the subject", "a " + side + " near-back view"
	}
}

func imageAngleElevationView(elevation int) (motion, view string) {
	switch {
	case elevation == 0:
		return "keeping the camera at the subject's eye level", "an eye-level view"
	case elevation > 0:
		switch {
		case elevation <= 15:
			return "raising the camera slightly above eye level and looking down", "a slight high-angle view"
		case elevation <= 40:
			return "raising the camera above the subject and looking down", "a high-angle view looking down at the subject"
		default:
			return "raising the camera high above and looking steeply down", "a bird's-eye view looking steeply down"
		}
	default:
		switch {
		case elevation >= -15:
			return "lowering the camera slightly below eye level and looking up", "a slight low-angle view"
		case elevation >= -40:
			return "lowering the camera below the subject and looking up", "a low-angle view looking up at the subject"
		default:
			return "lowering the camera far below and looking steeply up", "a strong low-angle worm's-eye view looking up"
		}
	}
}

func imageAngleShotDistanceText(distance string) string {
	switch ImageAngleDistance(distance) {
	case ImageAngleDistanceCloseUp:
		return "Change to an extreme close-up / close-up shot, filling the frame with the subject's key details while keeping the subject recognizable."
	case ImageAngleDistanceMediumClose:
		return "Change to a medium close-up shot, framing the subject closer than the original while keeping the upper body readable."
	case ImageAngleDistanceWide:
		return "Change to a wide full-body / environmental shot, showing the subject's full body together with more of the surrounding environment."
	case ImageAngleDistanceExtremeWide:
		return "Change to an extreme wide establishing shot, placing the subject within a broad view of the surrounding environment."
	default:
		return "Keep the original shot scale, framing distance, and composition scale unchanged; do not zoom in or out."
	}
}

// CompileImageAnglePrompt 确定性编译与界面语言无关的英文结构化机位编辑骨架，原样追加裁剪空白后的补充说明
func CompileImageAnglePrompt(azimuth, elevation int, distance, extraPrompt string) string {
	azimuthMotion, azimuthView := imageAngleAzimuthView(azimuth)
	elevationMotion, elevationView := imageAngleElevationView(elevation)
	var builder strings.Builder
	builder.WriteString("[Camera Angle Edit]\n")
	builder.WriteString("Re-render the scene from a new camera viewpoint while keeping the subject from the source image consistent: preserve the subject's identity, appearance, facial features, body proportions, hairstyle, clothing, accessories, materials, props, background, composition elements, environment, lighting, and visual art style.\n\n")
	builder.WriteString("[Camera Azimuth]\n")
	fmt.Fprintf(&builder,
		"Orbit the camera around the subject by %d degrees horizontally, %s (0 degrees is a straight-on front view; positive values orbit to the right, negative values orbit to the left). The resulting view is %s.\n\n",
		azimuth, azimuthMotion, azimuthView)
	builder.WriteString("[Camera Elevation]\n")
	fmt.Fprintf(&builder,
		"Set the camera elevation to %d degrees, %s (0 degrees is eye level; positive values look down from above, negative values look up from below). The resulting view is %s.\n\n",
		elevation, elevationMotion, elevationView)
	builder.WriteString("[Shot Distance]\n")
	builder.WriteString(imageAngleShotDistanceText(distance))
	builder.WriteString("\n\n[Newly Visible Surfaces]\n")
	builder.WriteString("Physically and plausibly reconstruct every surface newly revealed by the changed camera angle, including exposed sides, back, top, bottom, and previously occluded areas, matching the subject's anatomy, geometry, materials, lighting, shadows, and perspective; do not leave holes, duplicated features, or inconsistent details.")
	if extra := NormalizeImageAngleExtraPrompt(extraPrompt); extra != "" {
		builder.WriteString("\n\n[Additional User Instructions]\n")
		builder.WriteString(extra)
	}
	return builder.String()
}

// ImageEditModelsResult 是视角编辑可用模型只读视图；只读保护态返回空列表且不抛错
type ImageEditModelsResult struct {
	ProtectedMode bool           `json:"protected_mode"`
	Models        []ModelSummary `json:"models"`
}

func (service *Service) ListImageEditModels(_ context.Context) (ImageEditModelsResult, error) {
	protected, models := service.collectEnabledModels(func(resolved resolvedProviderModel) bool {
		return resolved.view.NodeKind == NodeKindImage && isMiniMaxImageProtocol(resolved)
	})
	if protected {
		return ImageEditModelsResult{ProtectedMode: true, Models: models}, nil
	}
	sortPreferredModelFirst(models, preferredMiniMaxImageModelID)
	return ImageEditModelsResult{Models: models}, nil
}

type ImageAngleRequest struct {
	ProviderID      string `json:"provider_id"`
	ModelID         string `json:"model_id"`
	SourceBlobID    string `json:"source_blob_id"`
	SourceAssetName string `json:"source_asset_name"`
	SourceWidth     int    `json:"source_width"`
	SourceHeight    int    `json:"source_height"`
	Azimuth         int    `json:"azimuth"`
	Elevation       int    `json:"elevation"`
	Distance        string `json:"distance"`
	ExtraPrompt     string `json:"extra_prompt,omitempty"`
}

type ImageAngleOutput struct {
	ImageBytes       []byte `json:"-"`
	ProviderID       string `json:"provider_id"`
	ProviderName     string `json:"provider_name"`
	ModelID          string `json:"model_id"`
	ModelDisplayName string `json:"model_display_name"`
	Resolution       string `json:"resolution"`
}

func (service *Service) resolveImageAngleModel(providerID, modelID string) (Provider, resolvedProviderModel, error) {
	service.mu.RLock()
	if service.isReadOnlyProtectedLocked() {
		service.mu.RUnlock()
		return Provider{}, resolvedProviderModel{}, ErrProviderStoreProtected
	}
	providerRecord := service.findLocked(providerID)
	if providerRecord == nil {
		service.mu.RUnlock()
		return Provider{}, resolvedProviderModel{}, platform.WrapAppError("provider_unavailable_reselect", nil, ErrProviderNotFound)
	}
	provider := cloneProvider(*providerRecord)
	service.mu.RUnlock()
	resolved, ok := findResolvedTaskModel(service.resolvedModels(provider), modelID)
	if !ok {
		return Provider{}, resolvedProviderModel{}, platform.WrapAppError("model_unavailable_reselect", nil, ErrModelNotFound)
	}
	if !resolved.view.Enabled {
		return Provider{}, resolvedProviderModel{}, ErrModelDisabled
	}
	if resolved.view.BindingStatus != BindingStatusResolved || resolved.media == nil || isNilValue(resolved.media.Protocol) {
		return Provider{}, resolvedProviderModel{}, platform.WrapAppError("model_unavailable_reselect", nil, ErrModelNotFound)
	}
	if resolved.view.NodeKind != NodeKindImage {
		return Provider{}, resolvedProviderModel{}, ErrModelNodeKind
	}
	if !isMiniMaxImageProtocol(resolved) {
		return Provider{}, resolvedProviderModel{}, ErrUnsupportedImageEditModel
	}
	return provider, resolved, nil
}

// ExecuteImageAngle 同步直调 protocol/minimax/image（/v1/images/edits），不创建 generation_tasks、不获取节点任务锁
func (service *Service) ExecuteImageAngle(ctx context.Context, request ImageAngleRequest) (ImageAngleOutput, error) {
	if service == nil {
		return ImageAngleOutput{}, platform.NewAppError("generation_service_unavailable", nil)
	}
	if strings.TrimSpace(request.ProviderID) == "" {
		return ImageAngleOutput{}, platform.NewAppError("provider_id_required", nil)
	}
	if strings.TrimSpace(request.ModelID) == "" {
		return ImageAngleOutput{}, platform.NewAppError("model_id_required", nil)
	}
	if strings.TrimSpace(request.SourceBlobID) == "" || request.SourceWidth <= 0 || request.SourceHeight <= 0 {
		return ImageAngleOutput{}, platform.NewAppError("invalid_derivation_params", nil)
	}
	if err := ValidateImageAngleParams(request.Azimuth, request.Elevation, request.Distance, request.ExtraPrompt); err != nil {
		return ImageAngleOutput{}, err
	}
	if err := ctx.Err(); err != nil {
		return ImageAngleOutput{}, toAppError(err)
	}
	provider, resolved, err := service.resolveImageAngleModel(request.ProviderID, request.ModelID)
	if err != nil {
		return ImageAngleOutput{}, err
	}
	assets := service.assets
	if assets == nil {
		return ImageAngleOutput{}, platform.NewAppError("asset_service_unavailable", nil)
	}

	prompt := CompileImageAnglePrompt(request.Azimuth, request.Elevation, request.Distance, request.ExtraPrompt)
	resolution := ImageAngleResolutionForSize(request.SourceWidth, request.SourceHeight)
	conn := providerConnection(service, provider, resolved.view.ModelID)
	blobID := request.SourceBlobID
	submitRequest := SubmitRequest{
		ModelID:   resolved.view.ModelID,
		InputMode: "reference",
		Prompt:    asset.ArchivedPromptTokensFromText(prompt),
		Params: NewTrackedParamReader(resolved.media.Capabilities, "reference", map[string]string{
			ParamKeyAspectRatio: "auto",
			ParamKeyResolution:  resolution,
		}),
		Inputs: []MediaInput{{
			SlotIndex: 0,
			Role:      "reference",
			Kind:      NodeKindImage,
			Name:      request.SourceAssetName,
			BlobID:    blobID,
			Open: func(openCtx context.Context) (io.ReadCloser, error) {
				return assets.OpenBlob(openCtx, blobID)
			},
		}},
		Count: 1,
	}
	protocol := resolved.media.Protocol
	submitCtx, cancelSubmit := context.WithTimeout(ctx, submitRequestTimeout)
	outcome, submitErr := protocol.Submit(submitCtx, conn, submitRequest)
	cancelSubmit()
	if submitErr != nil {
		return ImageAngleOutput{}, imageEditAppError(ctx, submitErr)
	}
	direct, extractErr := selectImageEditDirectOutput(outcome)
	if extractErr != nil {
		return ImageAngleOutput{}, imageEditAppError(ctx, extractErr)
	}
	imageBytes, _, readErr := readImageEditDirectOutput(
		ctx,
		service.requestHTTPClient,
		conn,
		direct,
		imageAngleMaxImageBytes,
		service.imageEditDownloadTimeout(),
	)
	if readErr != nil {
		return ImageAngleOutput{}, readErr
	}
	displayName := resolved.view.DisplayName
	if displayName == "" {
		displayName = resolved.view.ModelID
	}
	return ImageAngleOutput{
		ImageBytes:       imageBytes,
		ProviderID:       provider.ID,
		ProviderName:     provider.Name,
		ModelID:          resolved.view.ModelID,
		ModelDisplayName: displayName,
		Resolution:       resolution,
	}, nil
}
