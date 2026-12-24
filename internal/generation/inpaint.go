package generation

import (
	"bytes"
	"context"
	"io"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

const (
	// ImageInpaintMaxPromptRunes 是局部重绘生成前校验与衍生落盘校验共用的 Unicode 字符上限
	ImageInpaintMaxPromptRunes = 4000
	// ImageInpaintMaxImageBytes 是局部重绘单张输入与输出图片的字节上限
	ImageInpaintMaxImageBytes    int64 = 64 << 20
	preferredMiniMaxImageModelID       = "MiniMax-H3-Image"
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
	return isValidImageResolution(resolution)
}

func isMiniMaxImageProtocol(resolved resolvedProviderModel) bool {
	if resolved.media == nil || isNilValue(resolved.media.Protocol) {
		return false
	}
	spec := resolved.media.Protocol.Spec()
	return ProtocolBinding(spec.Namespace, spec.ProtocolID).String() == imageInpaintProtocolBinding
}

func (service *Service) ListImageInpaintModels(_ context.Context) (ImageInpaintModelsResult, error) {
	protected, models := service.collectEnabledModels(func(resolved resolvedProviderModel) bool {
		return resolved.view.NodeKind == NodeKindImage && isMiniMaxImageProtocol(resolved)
	})
	if protected {
		return ImageInpaintModelsResult{ProtectedMode: true, Models: models}, nil
	}
	sortPreferredModelFirst(models, preferredMiniMaxImageModelID)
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
		return ImageInpaintOutput{}, imageEditErrorFor(err)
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
	if !isValidImageResolution(req.Resolution) {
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
	if !isMiniMaxImageProtocol(resolved) {
		service.mu.RUnlock()
		return ImageInpaintOutput{}, platform.NewAppError("inpaint_model_unsupported", nil)
	}
	providerCopy := cloneProvider(*provider)
	media := *resolved.media
	remoteModelID := resolved.view.ModelID
	service.mu.RUnlock()

	if err := ctx.Err(); err != nil {
		return ImageInpaintOutput{}, imageEditErrorFor(err)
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
		return ImageInpaintOutput{}, imageEditAppError(ctx, err)
	}
	direct, err := selectImageEditDirectOutput(outcome)
	if err != nil {
		return ImageInpaintOutput{}, imageEditAppError(ctx, err)
	}
	data, fallbackMIME, err := readImageEditDirectOutput(
		ctx,
		service.requestHTTPClient,
		conn,
		direct,
		ImageInpaintMaxImageBytes,
		service.imageEditDownloadTimeout(),
	)
	if err != nil {
		return ImageInpaintOutput{}, err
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
