package minimax

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/k-azv/kurobako/internal/generation"
)

type imageProtocol struct{}

func (*imageProtocol) Spec() generation.MediaProtocolSpec {
	return generation.MediaProtocolSpec{
		Namespace: namespaceID, NamespaceName: namespaceName, ProtocolID: protocolImage,
		DisplayName: "MiniMax Image", EndpointPath: "/v1/images/generations", NodeKind: generation.NodeKindImage,
		CommonCapabilities: imageCommonCapabilities(),
	}
}

func (*imageProtocol) ValidateExtra(_ context.Context, req generation.ExtraValidationRequest) []generation.ValidationIssue {
	if req.InputMode != "text-to-image" || !req.Params.Declared(paramDisablePromptEnhanced) {
		return nil
	}
	disabled, err := req.Params.Bool(paramDisablePromptEnhanced)
	if err != nil || !disabled {
		return nil
	}
	ratio, err := req.Params.String(generation.ParamKeyAspectRatio)
	if err != nil {
		ratio = ""
	}
	ratio = strings.TrimSpace(ratio)
	if ratio == "" || ratio == "auto" {
		return []generation.ValidationIssue{{
			Severity: "error", Code: "image_aspect_ratio_required_without_prompt_enhanced", Field: "params.aspect_ratio",
		}}
	}
	return nil
}

type imageH3Input struct {
	ImageURL string `json:"image_url"`
}

type imageH3Request struct {
	Model                 string         `json:"model"`
	Prompt                string         `json:"prompt"`
	Area                  string         `json:"area,omitempty"`
	AspectRatio           string         `json:"aspect_ratio,omitempty"`
	N                     int            `json:"n"`
	ResponseFormat        string         `json:"response_format"`
	DisablePromptEnhanced *bool          `json:"disable_prompt_enhanced,omitempty"`
	Images                []imageH3Input `json:"images,omitempty"`
}

func (*imageProtocol) Submit(ctx context.Context, conn generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
	base := v1Base(conn.BaseURL)
	if base == "" {
		return generation.SubmitOutcome{}, localTaskError("minimax_base_url_missing", nil)
	}
	prompt, err := generation.CompilePrompt(req.Prompt, req.Inputs)
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	if strings.TrimSpace(prompt) == "" {
		return generation.SubmitOutcome{}, localTaskError("image_prompt_missing", nil)
	}
	aspectRatio, err := req.Params.String(generation.ParamKeyAspectRatio)
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	resolution, err := req.Params.String(generation.ParamKeyResolution)
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	payload := imageH3Request{
		Model: req.ModelID, Prompt: prompt, Area: strings.TrimSpace(resolution),
		AspectRatio: strings.TrimSpace(aspectRatio), N: 1, ResponseFormat: "url",
	}
	endpoint := base + "/images/generations"
	if req.InputMode == "reference" {
		images := make([]imageH3Input, 0, len(req.Inputs))
		for _, input := range req.Inputs {
			if input.Kind != generation.NodeKindImage {
				continue
			}
			if len(images) >= 16 {
				return generation.SubmitOutcome{}, localTaskError("model_max_reference_images", map[string]string{"max": "16"})
			}
			dataURI, err := encodeInputDataURI(ctx, input, maxH3ImageBytes)
			if err != nil {
				return generation.SubmitOutcome{}, err
			}
			images = append(images, imageH3Input{ImageURL: dataURI})
		}
		payload.Images = images
		endpoint = base + "/images/edits"
	} else {
		disabled, err := req.Params.Bool(paramDisablePromptEnhanced)
		if err != nil {
			return generation.SubmitOutcome{}, err
		}
		payload.DisablePromptEnhanced = &disabled
	}

	var parsed struct {
		Data []struct {
			URL     string          `json:"url"`
			B64JSON string          `json:"b64_json"`
			Error   json.RawMessage `json:"error"`
		} `json:"data"`
	}
	if err := doJSONRequest(ctx, conn, stageSubmit, http.MethodPost, endpoint, payload, maxInlineMediaResponseBytes, &parsed, requestOptions{}); err != nil {
		return generation.SubmitOutcome{}, err
	}
	if len(parsed.Data) == 0 {
		return generation.SubmitOutcome{}, &generation.TaskError{Code: "empty_image_output", Retryable: false}
	}
	item := parsed.Data[0]
	rawItemErr := bytes.TrimSpace(item.Error)
	if len(rawItemErr) > 0 && !bytes.Equal(rawItemErr, []byte("null")) {
		wrapped, _ := json.Marshal(struct {
			Error json.RawMessage `json:"error"`
		}{Error: rawItemErr})
		if err := checkErrorPayload(stageSubmit, http.StatusBadRequest, nil, wrapped, conn.APIKey, requestOptions{}); err != nil {
			return generation.SubmitOutcome{}, err
		}
	}
	if strings.TrimSpace(item.B64JSON) != "" {
		decoded, err := decodeBase64Media(item.B64JSON)
		if err != nil {
			return generation.SubmitOutcome{}, err
		}
		return generation.SubmitOutcome{Direct: newDirectOutputBody(decoded, "image.png", "image/png")}, nil
	}
	if strings.TrimSpace(item.URL) != "" {
		direct, err := newDirectOutputURL(item.URL, "image.png", "image/png")
		if err != nil {
			return generation.SubmitOutcome{}, err
		}
		return generation.SubmitOutcome{Direct: direct}, nil
	}
	return generation.SubmitOutcome{}, &generation.TaskError{Code: "empty_image_output", Retryable: false}
}

type imageV1Protocol struct{}

func (*imageV1Protocol) Spec() generation.MediaProtocolSpec {
	return generation.MediaProtocolSpec{
		Namespace: namespaceID, NamespaceName: namespaceName, ProtocolID: protocolImageV1,
		DisplayName: "MiniMax Image V1", EndpointPath: "/v1/image_generation", NodeKind: generation.NodeKindImage,
		CommonCapabilities: imageV1CommonCapabilities(),
	}
}

type imageV1SubjectRef struct {
	Type      string `json:"type"`
	ImageFile string `json:"image_file"`
}

type imageV1Request struct {
	Model            string              `json:"model"`
	Prompt           string              `json:"prompt"`
	AspectRatio      string              `json:"aspect_ratio,omitempty"`
	PromptOptimizer  bool                `json:"prompt_optimizer"`
	N                int                 `json:"n"`
	ResponseFormat   string              `json:"response_format"`
	SubjectReference []imageV1SubjectRef `json:"subject_reference,omitempty"`
}

func (*imageV1Protocol) Submit(ctx context.Context, conn generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
	base := v1Base(conn.BaseURL)
	if base == "" {
		return generation.SubmitOutcome{}, localTaskError("minimax_base_url_missing", nil)
	}
	prompt, err := generation.CompilePrompt(req.Prompt, req.Inputs)
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	if strings.TrimSpace(prompt) == "" {
		return generation.SubmitOutcome{}, localTaskError("image_prompt_missing", nil)
	}
	aspectRatio, err := req.Params.String(generation.ParamKeyAspectRatio)
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	promptOptimizer, err := req.Params.Bool(paramPromptOptimizer)
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	payload := imageV1Request{
		Model: req.ModelID, Prompt: prompt, AspectRatio: strings.TrimSpace(aspectRatio),
		PromptOptimizer: promptOptimizer, N: 1, ResponseFormat: "url",
	}
	referenceCount := 0
	for _, input := range req.Inputs {
		if input.Kind != generation.NodeKindImage {
			continue
		}
		referenceCount++
		if referenceCount > 1 {
			return generation.SubmitOutcome{}, localTaskError("model_max_reference_images", map[string]string{"max": "1"})
		}
		dataURI, err := encodeInputDataURI(ctx, input, maxV1ImageBytes)
		if err != nil {
			return generation.SubmitOutcome{}, err
		}
		payload.SubjectReference = []imageV1SubjectRef{{Type: "character", ImageFile: dataURI}}
	}

	var parsed struct {
		Data *struct {
			ImageBase64 []string `json:"image_base64"`
			ImageURLs   []string `json:"image_urls"`
		} `json:"data"`
	}
	if err := doJSONRequest(ctx, conn, stageSubmit, http.MethodPost, base+"/image_generation", payload, maxInlineMediaResponseBytes, &parsed, requestOptions{}); err != nil {
		return generation.SubmitOutcome{}, err
	}
	if parsed.Data == nil {
		return generation.SubmitOutcome{}, &generation.TaskError{Code: "empty_image_output", Retryable: false}
	}
	if len(parsed.Data.ImageBase64) > 0 && strings.TrimSpace(parsed.Data.ImageBase64[0]) != "" {
		decoded, err := decodeBase64Media(parsed.Data.ImageBase64[0])
		if err != nil {
			return generation.SubmitOutcome{}, err
		}
		return generation.SubmitOutcome{Direct: newDirectOutputBody(decoded, "image.png", "image/png")}, nil
	}
	if len(parsed.Data.ImageURLs) > 0 && strings.TrimSpace(parsed.Data.ImageURLs[0]) != "" {
		direct, err := newDirectOutputURL(parsed.Data.ImageURLs[0], "image.png", "image/png")
		if err != nil {
			return generation.SubmitOutcome{}, err
		}
		return generation.SubmitOutcome{Direct: direct}, nil
	}
	return generation.SubmitOutcome{}, &generation.TaskError{Code: "empty_image_output", Retryable: false}
}
