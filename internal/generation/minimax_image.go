package generation

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
)

type syncMediaOnlyDriver struct{}

func (syncMediaOnlyDriver) GetTask(context.Context, Connection, string) (RemoteTask, error) {
	return RemoteTask{}, &TaskError{Code: "unsupported", Message: "同步生成模型不支持远端状态查询", Retryable: false}
}

func (syncMediaOnlyDriver) Download(context.Context, Connection, string, *RemoteOutput) (*MediaOutput, error) {
	return nil, &TaskError{Code: "unsupported", Message: "同步生成模型不支持独立下载阶段", Retryable: false}
}

func (syncMediaOnlyDriver) Cancel(context.Context, Connection, string) (CancelResult, error) {
	return CancelResult{Accepted: false}, ErrTaskCannotCancel
}

func (syncMediaOnlyDriver) StreamText(context.Context, Connection, ExecutionRequest, func(string) error) error {
	return &TaskError{Code: "unsupported", Message: "媒体驱动不支持文本流式输出", Retryable: false}
}

type miniMaxV1ImageDriver struct {
	syncMediaOnlyDriver
}

type miniMaxV1SubjectRef struct {
	Type      string `json:"type"`
	ImageFile string `json:"image_file"`
}

type miniMaxV1ImageRequest struct {
	Model            string                `json:"model"`
	Prompt           string                `json:"prompt"`
	AspectRatio      string                `json:"aspect_ratio,omitempty"`
	PromptOptimizer  bool                  `json:"prompt_optimizer"`
	AIGCWatermark    bool                  `json:"aigc_watermark"`
	N                int                   `json:"n"`
	ResponseFormat   string                `json:"response_format"`
	SubjectReference []miniMaxV1SubjectRef `json:"subject_reference,omitempty"`
}

func (miniMaxV1ImageDriver) Submit(ctx context.Context, conn Connection, request ExecutionRequest) (SubmitResult, error) {
	v1 := miniMaxV1Base(conn.BaseURL)
	if v1 == "" {
		return SubmitResult{}, &TaskError{Code: "invalid_config", Message: "未配置 MiniMax 服务地址", Retryable: false}
	}
	prompt, err := compileMiniMaxPrompt(request, true)
	if err != nil {
		return SubmitResult{}, err
	}
	if prompt == "" {
		return SubmitResult{}, &TaskError{Code: "invalid_request", Message: "缺少图片生成提示词", Retryable: false}
	}
	var images []ExecutionInput
	for _, input := range request.Inputs {
		if input.Kind == NodeKindImage {
			images = append(images, input)
		}
	}
	if len(images) > 1 {
		return SubmitResult{}, &TaskError{Code: "invalid_request", Message: "当前型号最多支持 1 张参考图片", Retryable: false}
	}
	payload := miniMaxV1ImageRequest{
		Model:           conn.ModelID,
		Prompt:          prompt,
		AspectRatio:     strings.TrimSpace(request.Params["aspect_ratio"]),
		PromptOptimizer: request.Params["prompt_optimizer"] == "true",
		AIGCWatermark:   request.Params["aigc_watermark"] == "true",
		N:               1,
		ResponseFormat:  "url",
	}
	if len(images) == 1 {
		dataURI, err := encodeInputDataURI(ctx, images[0], maxMiniMaxV1ImageBytes)
		if err != nil {
			return SubmitResult{}, err
		}
		payload.SubjectReference = []miniMaxV1SubjectRef{{
			Type:      "character",
			ImageFile: dataURI,
		}}
	}

	var parsed struct {
		Data *struct {
			ImageBase64 []string `json:"image_base64"`
			ImageURLs   []string `json:"image_urls"`
		} `json:"data"`
	}
	if err := doMiniMaxJSONRequestWithLimit(ctx, conn, miniMaxStageSubmit, http.MethodPost, v1+"/image_generation", payload, miniMaxScopeDefault, miniMaxInlineMediaResponseLimit, &parsed); err != nil {
		return SubmitResult{}, err
	}
	if parsed.Data == nil {
		return SubmitResult{}, &TaskError{Code: "empty_output", Message: "服务商未返回图片结果", Retryable: false}
	}
	if len(parsed.Data.ImageBase64) > 0 && strings.TrimSpace(parsed.Data.ImageBase64[0]) != "" {
		decoded, err := decodeBase64Media(parsed.Data.ImageBase64[0])
		if err != nil {
			return SubmitResult{}, err
		}
		return SubmitResult{
			Mode: SubmitModeSyncMedia,
			Output: &MediaOutput{
				Body:    io.NopCloser(bytes.NewReader(decoded)),
				Name:    "image.png",
				Release: func() {},
			},
		}, nil
	}
	if len(parsed.Data.ImageURLs) > 0 && strings.TrimSpace(parsed.Data.ImageURLs[0]) != "" {
		output, err := downloadMediaURL(ctx, conn, parsed.Data.ImageURLs[0], "image.png", true)
		if err != nil {
			return SubmitResult{}, err
		}
		return SubmitResult{Mode: SubmitModeSyncMedia, Output: output}, nil
	}
	return SubmitResult{}, &TaskError{Code: "empty_output", Message: "服务商未返回图片结果", Retryable: false}
}

type miniMaxH3ImageDriver struct {
	syncMediaOnlyDriver
}

type miniMaxH3ImageInput struct {
	ImageURL string `json:"image_url"`
}

type miniMaxH3ImageRequest struct {
	Model                 string                `json:"model"`
	Prompt                string                `json:"prompt"`
	Area                  string                `json:"area,omitempty"`
	AspectRatio           string                `json:"aspect_ratio,omitempty"`
	N                     int                   `json:"n"`
	ResponseFormat        string                `json:"response_format"`
	DisablePromptEnhanced *bool                 `json:"disable_prompt_enhanced,omitempty"`
	Images                []miniMaxH3ImageInput `json:"images,omitempty"`
}

func (miniMaxH3ImageDriver) Submit(ctx context.Context, conn Connection, request ExecutionRequest) (SubmitResult, error) {
	v1 := miniMaxV1Base(conn.BaseURL)
	if v1 == "" {
		return SubmitResult{}, &TaskError{Code: "invalid_config", Message: "未配置 MiniMax 服务地址", Retryable: false}
	}
	prompt, err := compileMiniMaxPrompt(request, true)
	if err != nil {
		return SubmitResult{}, err
	}
	if prompt == "" {
		return SubmitResult{}, &TaskError{Code: "invalid_request", Message: "缺少图片生成提示词", Retryable: false}
	}
	var images []ExecutionInput
	for _, input := range request.Inputs {
		if input.Kind == NodeKindImage {
			images = append(images, input)
		}
	}
	if len(images) > 16 {
		return SubmitResult{}, &TaskError{Code: "invalid_request", Message: "当前型号最多支持 16 张参考图片", Retryable: false}
	}

	aspectRatio := strings.TrimSpace(request.Params["aspect_ratio"])
	payload := miniMaxH3ImageRequest{
		Model:          conn.ModelID,
		Prompt:         prompt,
		Area:           strings.TrimSpace(request.Params["resolution"]),
		AspectRatio:    aspectRatio,
		N:              1,
		ResponseFormat: "url",
	}
	endpoint := v1 + "/images/generations"
	if len(images) == 0 {
		if request.Params["prompt_optimizer"] == "false" {
			if aspectRatio == "" || aspectRatio == "auto" {
				return SubmitResult{}, &TaskError{
					Code:      "invalid_request",
					Message:   "关闭提示词优化时需选择具体宽高比，不能使用自动比例",
					Retryable: false,
				}
			}
			disabled := true
			payload.DisablePromptEnhanced = &disabled
		}
	} else {
		endpoint = v1 + "/images/edits"
		encodedImages := make([]miniMaxH3ImageInput, 0, len(images))
		for _, input := range images {
			dataURI, err := encodeInputDataURI(ctx, input, maxMiniMaxH3ImageBytes)
			if err != nil {
				return SubmitResult{}, err
			}
			encodedImages = append(encodedImages, miniMaxH3ImageInput{ImageURL: dataURI})
		}
		payload.Images = encodedImages
	}

	var parsed struct {
		Data []struct {
			URL     string          `json:"url"`
			B64JSON string          `json:"b64_json"`
			Error   json.RawMessage `json:"error"`
		} `json:"data"`
	}
	if err := doMiniMaxJSONRequestWithLimit(ctx, conn, miniMaxStageSubmit, http.MethodPost, endpoint, payload, miniMaxScopeDefault, miniMaxInlineMediaResponseLimit, &parsed); err != nil {
		return SubmitResult{}, err
	}
	if len(parsed.Data) == 0 {
		return SubmitResult{}, &TaskError{Code: "empty_output", Message: "服务商未返回图片结果", Retryable: false}
	}
	item := parsed.Data[0]
	rawItemErr := bytes.TrimSpace(item.Error)
	if len(rawItemErr) > 0 && !bytes.Equal(rawItemErr, []byte("null")) {
		wrapped, _ := json.Marshal(struct {
			Error json.RawMessage `json:"error"`
		}{Error: rawItemErr})
		if err := checkMiniMaxErrorPayload(miniMaxStageSubmit, http.StatusBadRequest, wrapped, conn.APIKey, miniMaxScopeDefault); err != nil {
			return SubmitResult{}, err
		}
	}
	if strings.TrimSpace(item.B64JSON) != "" {
		decoded, err := decodeBase64Media(item.B64JSON)
		if err != nil {
			return SubmitResult{}, err
		}
		return SubmitResult{
			Mode: SubmitModeSyncMedia,
			Output: &MediaOutput{
				Body:    io.NopCloser(bytes.NewReader(decoded)),
				Name:    "image.png",
				Release: func() {},
			},
		}, nil
	}
	if strings.TrimSpace(item.URL) != "" {
		output, err := downloadMediaURL(ctx, conn, item.URL, "image.png", true)
		if err != nil {
			return SubmitResult{}, err
		}
		return SubmitResult{Mode: SubmitModeSyncMedia, Output: output}, nil
	}
	return SubmitResult{}, &TaskError{Code: "empty_output", Message: "服务商未返回图片结果", Retryable: false}
}
