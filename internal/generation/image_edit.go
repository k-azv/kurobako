package generation

import (
	"context"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/k-azv/kurobako/internal/platform"
)

const (
	// ImageInpaintMaxPromptRunes caps the user edit prompt before template compilation.
	ImageInpaintMaxPromptRunes       = 4000
	ImageInpaintMaxImageBytes  int64 = 64 << 20
)

var ErrUnsupportedImageEditModel = platform.NewAppError("unsupported_image_edit_model", nil)

type ImageEditModelsResult struct {
	ProtectedMode bool           `json:"protected_mode"`
	Models        []ModelSummary `json:"models"`
}

func supportsReferenceImages(caps Capabilities, minImages int) bool {
	if minImages < 1 {
		minImages = 1
	}
	mode, ok := schemaMode(caps, "reference")
	if !ok {
		return false
	}
	if !slices.Contains(mode.Roles["reference"], NodeKindImage) {
		return false
	}
	if rule, hasRule := mode.RoleRules["reference"]; hasRule {
		if len(rule.Kinds) > 0 && !slices.Contains(rule.Kinds, NodeKindImage) {
			return false
		}
		if rule.Max > 0 && rule.Max < minImages {
			return false
		}
	}
	if limit, hasLimit := mode.Limits[NodeKindImage]; hasLimit && limit < minImages {
		return false
	}
	if mode.MaxTotalMedia > 0 && mode.MaxTotalMedia < minImages {
		return false
	}
	return true
}

func (service *Service) ListImageEditModels(_ context.Context, minReferenceImages int) (ImageEditModelsResult, error) {
	if minReferenceImages < 1 {
		minReferenceImages = 1
	}
	protected, models := service.collectEnabledModels(func(resolved resolvedProviderModel) bool {
		return resolved.view.NodeKind == NodeKindImage &&
			resolved.media != nil &&
			supportsReferenceImages(resolved.media.Capabilities, minReferenceImages)
	})
	if protected {
		return ImageEditModelsResult{ProtectedMode: true, Models: models}, nil
	}
	return ImageEditModelsResult{Models: models}, nil
}

func (service *Service) ResolveImageEditModel(providerID, modelID string, minReferenceImages int) (Provider, ResolvedNodeModel, error) {
	if service == nil {
		return Provider{}, ResolvedNodeModel{}, platform.NewAppError("generation_service_unavailable", nil)
	}
	if minReferenceImages < 1 {
		minReferenceImages = 1
	}
	service.mu.RLock()
	if service.isReadOnlyProtectedLocked() {
		service.mu.RUnlock()
		return Provider{}, ResolvedNodeModel{}, ErrProviderStoreProtected
	}
	providerRecord := service.findLocked(providerID)
	if providerRecord == nil {
		service.mu.RUnlock()
		return Provider{}, ResolvedNodeModel{}, platform.WrapAppError("provider_unavailable_reselect", nil, ErrProviderNotFound)
	}
	provider := cloneProvider(*providerRecord)
	service.mu.RUnlock()
	resolved, ok := findResolvedTaskModel(service.resolvedModels(provider), modelID)
	if !ok {
		return Provider{}, ResolvedNodeModel{}, platform.WrapAppError("model_unavailable_reselect", nil, ErrModelNotFound)
	}
	if !resolved.view.Enabled {
		return Provider{}, ResolvedNodeModel{}, ErrModelDisabled
	}
	if resolved.view.BindingStatus != BindingStatusResolved || resolved.media == nil || isNilValue(resolved.media.Protocol) {
		return Provider{}, ResolvedNodeModel{}, platform.WrapAppError("model_unavailable_reselect", nil, ErrModelNotFound)
	}
	if resolved.view.NodeKind != NodeKindImage {
		return Provider{}, ResolvedNodeModel{}, ErrModelNodeKind
	}
	if !supportsReferenceImages(resolved.media.Capabilities, minReferenceImages) {
		return Provider{}, ResolvedNodeModel{}, ErrUnsupportedImageEditModel
	}
	return provider, service.resolvedNodeModel(provider, resolved, NodeKindImage), nil
}

func DeriveImageEditParams(caps Capabilities, aspectRatio, resolution string) map[string]string {
	params := DefaultParamValues(caps, "reference")
	mode, hasMode := schemaMode(caps, "reference")
	if !hasMode {
		return params
	}
	applyIfAllowed := func(key, value string) {
		if value == "" {
			return
		}
		spec, exists := schemaParamByKey(caps, key)
		if !exists {
			return
		}
		override, hasOverride := mode.ParamOverrides[key]
		if hasOverride && (override.Hidden || override.Locked) {
			return
		}
		options := spec.Options
		if hasOverride && len(override.Options) > 0 {
			options = override.Options
		}
		if slices.ContainsFunc(options, func(opt ParamOption) bool { return opt.Value == value }) {
			params[key] = value
		}
	}
	applyIfAllowed(ParamKeyAspectRatio, aspectRatio)
	applyIfAllowed(ParamKeyResolution, resolution)
	return params
}

func ValidateAndBuildImageInpaintPrompt(userPrompt string) (string, error) {
	trimmed := strings.TrimSpace(userPrompt)
	if trimmed == "" {
		return "", platform.NewAppError("image_prompt_missing", nil)
	}
	if utf8.RuneCountInString(trimmed) > ImageInpaintMaxPromptRunes {
		return "", platform.NewAppError("inpaint_prompt_too_long", map[string]string{
			"max": strconv.Itoa(ImageInpaintMaxPromptRunes),
		})
	}
	return "You are given two aligned images. Image 1 is the complete original image. " +
		"Image 2 is the same image with a semi-transparent red painted mask marking the only region to edit. " +
		"Edit only the red-painted region in Image 2 according to the user's instruction, and keep every unpainted area identical to Image 1 in composition, subject, details, lighting, and color. " +
		"Do not keep any red mask overlay in the output.\n\n" +
		"User edit instruction:\n" + trimmed, nil
}
