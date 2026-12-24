package generation

import (
	"bytes"
	"context"
	"io"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

const (
	// ImageInpaintMaxPromptRunes 是局部重绘生成前校验与衍生落盘校验共用的 Unicode 字符上限
	ImageInpaintMaxPromptRunes = 4000
	// ImageInpaintMaxImageBytes 是局部重绘单张输入与输出图片的字节上限
	ImageInpaintMaxImageBytes    = int64(64 << 20)
	preferredImageInpaintModelID = "MiniMax-H3-Image"
)

var imageInpaintProtocolBinding = ProtocolBinding("minimax", "image").String()

type ImageInpaintModelsResult struct {
	ProtectedMode bool           `json:"protected_mode"`
	Models        []ModelSummary `json:"models"`
}

type ImageInpaintInputImage struct {
	Name string
	Data []byte
}

type ImageInpaintRequest struct {
	ProviderID string
	ModelID    string
	Prompt     string
	Resolution string
	Original   ImageInpaintInputImage
	Guide      ImageInpaintInputImage
}

type ImageInpaintOutput struct {
	Data     []byte
	MIMEType string
}

func IsValidImageInpaintResolution(resolution string) bool {
	switch resolution {
	case "1K", "2K", "4K":
		return true
	default:
		return false
	}
}

func isImageInpaintProtocol(resolved resolvedProviderModel) bool {
	if resolved.media == nil || isNilValue(resolved.media.Protocol) {
		return false
	}
	spec := resolved.media.Protocol.Spec()
	return ProtocolBinding(spec.Namespace, spec.ProtocolID).String() == imageInpaintProtocolBinding
}

func (service *Service) ListImageInpaintModels(_ context.Context) (ImageInpaintModelsResult, error) {
	protected, models := service.collectEnabledModels(func(resolved resolvedProviderModel) bool {
		return resolved.view.NodeKind == NodeKindImage && isImageInpaintProtocol(resolved)
	})
	if protected {
		return ImageInpaintModelsResult{ProtectedMode: true, Models: models}, nil
	}
	slices.SortStableFunc(models, func(a, b ModelSummary) int {
		aPreferred := a.ModelID == preferredImageInpaintModelID
		bPreferred := b.ModelID == preferredImageInpaintModelID
		switch {
		case aPreferred && !bPreferred:
			return -1
		case !aPreferred && bPreferred:
			return 1
		default:
			return 0
		}
	})
	return ImageInpaintModelsResult{Models: models}, nil
}

func validateInpaintImage(image ImageInpaintInputImage) error {
	if len(image.Data) == 0 {
		return platform.NewAppError("input_empty", nil)
	}
	if int64(len(image.Data)) > ImageInpaintMaxImageBytes {
		return platform.NewAppError("input_too_large", map[string]string{
			"maxMiB": strconv.FormatInt(ImageInpaintMaxImageBytes/(1<<20), 10),
		})
	}
	// 仅按文件魔数嗅探，防止伪造 .png 扩展名的损坏字节绕过前置拦截并消耗远端调用
	if mimeType := SniffMediaMIME(image.Data, ""); !strings.HasPrefix(mimeType, "image/") {
		return platform.NewAppError("input_format_unsupported", nil)
	}
	return nil
}

func buildImageInpaintPrompt(userPrompt string) string {
	return "You are given two aligned images. Image 1 is the complete original image. " +
		"Image 2 is the same image with a semi-transparent red painted mask marking the only region to edit. " +
		"Edit only the red-painted region in Image 2 according to the user's instruction, and keep every unpainted area identical to Image 1 in composition, subject, details, lighting, and color. " +
		"Do not keep any red mask overlay in the output.\n\n" +
		"User edit instruction:\n" + userPrompt
}

// ExecuteImageInpaint 同步直调 protocol/minimax/image 的 /v1/images/edits，不创建 generation_tasks、不锁定源节点且不写临时文件
func (service *Service) ExecuteImageInpaint(ctx context.Context, req ImageInpaintRequest) (ImageInpaintOutput, error) {
	if err := ctx.Err(); err != nil {
		return ImageInpaintOutput{}, inpaintAppError(err)
	}
	if service == nil {
		return ImageInpaintOutput{}, platform.NewAppError("generation_service_unavailable", nil)
	}
	userPrompt := strings.TrimSpace(req.Prompt)
	if userPrompt == "" {
		return ImageInpaintOutput{}, platform.NewAppError("image_prompt_missing", nil)
	}
	if utf8.RuneCountInString(userPrompt) > ImageInpaintMaxPromptRunes {
		return ImageInpaintOutput{}, platform.NewAppError("inpaint_prompt_too_long", map[string]string{
			"max": strconv.Itoa(ImageInpaintMaxPromptRunes),
		})
	}
	if !IsValidImageInpaintResolution(req.Resolution) {
		return ImageInpaintOutput{}, platform.NewAppError("inpaint_invalid_resolution", nil)
	}
	if err := validateInpaintImage(req.Original); err != nil {
		return ImageInpaintOutput{}, err
	}
	if err := validateInpaintImage(req.Guide); err != nil {
		return ImageInpaintOutput{}, err
	}

	service.mu.RLock()
	if service.isReadOnlyProtectedLocked() {
		service.mu.RUnlock()
		return ImageInpaintOutput{}, ErrProviderStoreProtected
	}
	provider := service.findLocked(req.ProviderID)
	if provider == nil {
		service.mu.RUnlock()
		return ImageInpaintOutput{}, ErrProviderNotFound
	}
	resolved, found := findResolvedTaskModel(service.resolvedModels(*provider), req.ModelID)
	if !found {
		service.mu.RUnlock()
		return ImageInpaintOutput{}, ErrModelNotFound
	}
	if !resolved.view.Enabled {
		service.mu.RUnlock()
		return ImageInpaintOutput{}, ErrModelDisabled
	}
	if resolved.view.BindingStatus != BindingStatusResolved {
		service.mu.RUnlock()
		return ImageInpaintOutput{}, ErrModelNotFound
	}
	if resolved.view.NodeKind != NodeKindImage {
		service.mu.RUnlock()
		return ImageInpaintOutput{}, ErrModelNodeKind
	}
	if !isImageInpaintProtocol(resolved) {
		service.mu.RUnlock()
		return ImageInpaintOutput{}, platform.NewAppError("inpaint_model_unsupported", nil)
	}
	providerCopy := cloneProvider(*provider)
	media := *resolved.media
	remoteModelID := resolved.view.ModelID
	service.mu.RUnlock()

	if err := ctx.Err(); err != nil {
		return ImageInpaintOutput{}, inpaintAppError(err)
	}

	conn := providerConnection(service, providerCopy, remoteModelID)
	submitReq := SubmitRequest{
		ModelID:   remoteModelID,
		InputMode: "reference",
		Prompt: []asset.ArchivedPromptToken{{
			Type: asset.ArchivedPromptTokenTypeText,
			Text: buildImageInpaintPrompt(userPrompt),
		}},
		Params: NewTrackedParamReader(media.Capabilities, "reference", map[string]string{
			ParamKeyAspectRatio: "auto",
			ParamKeyResolution:  req.Resolution,
		}),
		Inputs: []MediaInput{
			{
				SlotIndex: 0,
				Role:      "reference",
				Kind:      NodeKindImage,
				Name:      nonEmptyString(req.Original.Name, "original.png"),
				Open: func(context.Context) (io.ReadCloser, error) {
					return io.NopCloser(bytes.NewReader(req.Original.Data)), nil
				},
			},
			{
				SlotIndex: 1,
				Role:      "reference",
				Kind:      NodeKindImage,
				Name:      nonEmptyString(req.Guide.Name, "guide.png"),
				Open: func(context.Context) (io.ReadCloser, error) {
					return io.NopCloser(bytes.NewReader(req.Guide.Data)), nil
				},
			},
		},
		Count: 1,
	}

	outcome, err := media.Protocol.Submit(ctx, conn, submitReq)
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return ImageInpaintOutput{}, inpaintAppError(ctxErr)
		}
		return ImageInpaintOutput{}, inpaintAppError(err)
	}
	direct, err := firstInpaintDirectOutput(outcome)
	if err != nil {
		return ImageInpaintOutput{}, inpaintAppError(err)
	}
	defer func() {
		if direct.Body != nil {
			_ = direct.Body.Close()
		}
	}()

	var (
		body         io.ReadCloser
		fallbackMIME string
	)
	switch {
	case direct.Body != nil:
		body = direct.Body
		fallbackMIME = direct.MIMEType
	case strings.TrimSpace(direct.URL) != "":
		stream, fetchErr := fetchDirectURLStream(
			ctx,
			conn,
			directURLTarget{
				url:              direct.URL,
				fallbackName:     direct.Name,
				fallbackMIME:     direct.MIMEType,
				allowedAuthHosts: direct.AllowedAuthHosts,
			},
			time.Now().UnixMilli(),
		)
		if fetchErr != nil {
			if ctxErr := ctx.Err(); ctxErr != nil {
				return ImageInpaintOutput{}, inpaintAppError(ctxErr)
			}
			return ImageInpaintOutput{}, inpaintAppError(fetchErr)
		}
		if stream == nil || stream.Body == nil {
			return ImageInpaintOutput{}, platform.NewAppError("download_empty", nil)
		}
		body = stream.Body
		fallbackMIME = stream.MIMEType
		defer body.Close()
	default:
		return ImageInpaintOutput{}, platform.NewAppError("empty_image_output", nil)
	}

	data, readErr := io.ReadAll(io.LimitReader(body, ImageInpaintMaxImageBytes+1))
	if readErr != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return ImageInpaintOutput{}, inpaintAppError(ctxErr)
		}
		return ImageInpaintOutput{}, platform.NewAppError("transport_error", nil)
	}
	if int64(len(data)) > ImageInpaintMaxImageBytes {
		return ImageInpaintOutput{}, platform.NewAppError("response_too_large", nil)
	}
	if len(data) == 0 {
		return ImageInpaintOutput{}, platform.NewAppError("empty_image_output", nil)
	}
	mimeType := SniffMediaMIME(data, "")
	if mimeType == "" {
		mimeType = strings.ToLower(strings.TrimSpace(fallbackMIME))
	}
	if !strings.HasPrefix(mimeType, "image/") {
		return ImageInpaintOutput{}, platform.NewAppError(CodeInvalidOutputMedia, nil)
	}
	return ImageInpaintOutput{Data: data, MIMEType: mimeType}, nil
}

func firstInpaintDirectOutput(outcome SubmitOutcome) (*DirectOutput, error) {
	if outcome.Direct != nil {
		for _, item := range outcome.DirectItems {
			if item.Direct != nil && item.Direct.Body != nil {
				_ = item.Direct.Body.Close()
			}
		}
		return outcome.Direct, nil
	}
	if len(outcome.DirectItems) > 0 {
		first := outcome.DirectItems[0]
		for _, item := range outcome.DirectItems[1:] {
			if item.Direct != nil && item.Direct.Body != nil {
				_ = item.Direct.Body.Close()
			}
		}
		if first.Error != nil {
			return nil, first.Error
		}
		if first.Direct != nil {
			return first.Direct, nil
		}
	}
	return nil, platform.NewAppError("empty_image_output", nil)
}

func inpaintAppError(err error) error {
	if err == nil {
		return nil
	}
	appErr := toAppError(err)
	if appErr.Code == platform.CodeInternalError {
		return appErr
	}
	appErr.Err = err
	return appErr
}
