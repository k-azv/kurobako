package minimax

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/k-azv/kurobako/internal/generation"
)

const maxNativeImageBatch = 9

func requestedBatchCount(count int) int {
	if count < 1 {
		return 1
	}
	return count
}

func asTaskError(err error) *generation.TaskError {
	var taskErr *generation.TaskError
	if errors.As(err, &taskErr) && taskErr != nil {
		return taskErr
	}
	return &generation.TaskError{Code: "request_failed", Retryable: false}
}

func appendShortfallItems(items []generation.DirectOutputItem, target int) []generation.DirectOutputItem {
	for i := len(items); i < target; i++ {
		items = append(items, generation.DirectOutputItem{
			Index: i,
			Error: &generation.TaskError{Code: generation.CodeBatchOutputShortfall, Retryable: false},
		})
	}
	return items
}

type imageProtocol struct{}

func (*imageProtocol) Spec() generation.MediaProtocolSpec {
	return generation.MediaProtocolSpec{
		Namespace: namespaceID, NamespaceName: namespaceName, ProtocolID: protocolImage,
		DisplayName: "MiniMax Image", EndpointPath: "/v1/images/generations", NodeKind: generation.NodeKindImage,
		MaxNativeBatch:     maxNativeImageBatch,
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
	prompt, err := generation.CompilePromptWithLabels(req.Prompt, req.Inputs, referenceLabel)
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
	count := requestedBatchCount(req.Count)
	payload := imageH3Request{
		Model: req.ModelID, Prompt: prompt, Area: strings.TrimSpace(resolution),
		AspectRatio: strings.TrimSpace(aspectRatio), N: count, ResponseFormat: "url",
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
		return generation.SubmitOutcome{}, &generation.TaskError{Code: "empty_image_output", Retryable: false, Disposition: generation.FailureRejected}
	}
	parseItem := func(item struct {
		URL     string          `json:"url"`
		B64JSON string          `json:"b64_json"`
		Error   json.RawMessage `json:"error"`
	}) (*generation.DirectOutput, error) {
		rawItemErr := bytes.TrimSpace(item.Error)
		if len(rawItemErr) > 0 && !bytes.Equal(rawItemErr, []byte("null")) {
			wrapped, _ := json.Marshal(struct {
				Error json.RawMessage `json:"error"`
			}{Error: rawItemErr})
			if err := checkErrorPayload(stageSubmit, http.StatusBadRequest, nil, wrapped, conn.APIKey, requestOptions{}); err != nil {
				return nil, err
			}
		}
		if strings.TrimSpace(item.B64JSON) != "" {
			decoded, err := decodeBase64Media(item.B64JSON)
			if err != nil {
				return nil, err
			}
			return newDirectOutputBody(decoded, "image.png", "image/png"), nil
		}
		if strings.TrimSpace(item.URL) != "" {
			return newDirectOutputURL(item.URL, "image.png", "image/png")
		}
		return nil, &generation.TaskError{Code: "empty_image_output", Retryable: false, Disposition: generation.FailureRejected}
	}
	if count == 1 && len(parsed.Data) == 1 {
		direct, err := parseItem(parsed.Data[0])
		if err != nil {
			return generation.SubmitOutcome{}, err
		}
		return generation.SubmitOutcome{Direct: direct}, nil
	}
	limit := min(len(parsed.Data), count)
	items := make([]generation.DirectOutputItem, 0, count)
	for i := range limit {
		direct, err := parseItem(parsed.Data[i])
		if err != nil {
			items = append(items, generation.DirectOutputItem{Index: i, Error: asTaskError(err)})
			continue
		}
		items = append(items, generation.DirectOutputItem{Index: i, Direct: direct})
	}
	return generation.SubmitOutcome{DirectItems: appendShortfallItems(items, count)}, nil
}

type imageV1Protocol struct{}

func (*imageV1Protocol) Spec() generation.MediaProtocolSpec {
	return generation.MediaProtocolSpec{
		Namespace: namespaceID, NamespaceName: namespaceName, ProtocolID: protocolImageV1,
		DisplayName: "MiniMax Image V1", EndpointPath: "/v1/image_generation", NodeKind: generation.NodeKindImage,
		MaxNativeBatch:     maxNativeImageBatch,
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
	prompt, err := generation.CompilePromptWithLabels(req.Prompt, req.Inputs, referenceLabel)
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
	count := requestedBatchCount(req.Count)
	payload := imageV1Request{
		Model: req.ModelID, Prompt: prompt, AspectRatio: strings.TrimSpace(aspectRatio),
		PromptOptimizer: promptOptimizer, N: count, ResponseFormat: "url",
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
		return generation.SubmitOutcome{}, &generation.TaskError{Code: "empty_image_output", Retryable: false, Disposition: generation.FailureRejected}
	}
	if len(parsed.Data.ImageBase64) > 0 {
		list := parsed.Data.ImageBase64
		if count == 1 && len(list) == 1 {
			if strings.TrimSpace(list[0]) == "" {
				return generation.SubmitOutcome{}, &generation.TaskError{Code: "empty_image_output", Retryable: false, Disposition: generation.FailureRejected}
			}
			decoded, err := decodeBase64Media(list[0])
			if err != nil {
				return generation.SubmitOutcome{}, err
			}
			return generation.SubmitOutcome{Direct: newDirectOutputBody(decoded, "image.png", "image/png")}, nil
		}
		limit := min(len(list), count)
		items := make([]generation.DirectOutputItem, 0, count)
		for i := range limit {
			if strings.TrimSpace(list[i]) == "" {
				items = append(items, generation.DirectOutputItem{Index: i, Error: &generation.TaskError{Code: "empty_image_output", Retryable: false, Disposition: generation.FailureRejected}})
				continue
			}
			decoded, err := decodeBase64Media(list[i])
			if err != nil {
				items = append(items, generation.DirectOutputItem{Index: i, Error: asTaskError(err)})
				continue
			}
			items = append(items, generation.DirectOutputItem{Index: i, Direct: newDirectOutputBody(decoded, "image.png", "image/png")})
		}
		return generation.SubmitOutcome{DirectItems: appendShortfallItems(items, count)}, nil
	}
	if len(parsed.Data.ImageURLs) > 0 {
		list := parsed.Data.ImageURLs
		if count == 1 && len(list) == 1 {
			if strings.TrimSpace(list[0]) == "" {
				return generation.SubmitOutcome{}, &generation.TaskError{Code: "empty_image_output", Retryable: false, Disposition: generation.FailureRejected}
			}
			direct, err := newDirectOutputURL(list[0], "image.png", "image/png")
			if err != nil {
				return generation.SubmitOutcome{}, err
			}
			return generation.SubmitOutcome{Direct: direct}, nil
		}
		limit := min(len(list), count)
		items := make([]generation.DirectOutputItem, 0, count)
		for i := range limit {
			if strings.TrimSpace(list[i]) == "" {
				items = append(items, generation.DirectOutputItem{Index: i, Error: &generation.TaskError{Code: "empty_image_output", Retryable: false, Disposition: generation.FailureRejected}})
				continue
			}
			direct, err := newDirectOutputURL(list[i], "image.png", "image/png")
			if err != nil {
				items = append(items, generation.DirectOutputItem{Index: i, Error: asTaskError(err)})
				continue
			}
			items = append(items, generation.DirectOutputItem{Index: i, Direct: direct})
		}
		return generation.SubmitOutcome{DirectItems: appendShortfallItems(items, count)}, nil
	}
	return generation.SubmitOutcome{}, &generation.TaskError{Code: "empty_image_output", Retryable: false, Disposition: generation.FailureRejected}
}
