package generation

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/url"
	"path"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/k-azv/kurobako/internal/platform"
)

const (
	maxMiniMaxV1ImageBytes          = 10 << 20
	maxMiniMaxH3ImageBytes          = 64 << 20
	maxMiniMaxV2VideoImageBytes     = 30 << 20
	maxMiniMaxVideoBytes            = 50 << 20
	maxMiniMaxAudioBytes            = 15 << 20
	miniMaxInlineMediaResponseLimit = 64 << 20
	miniMaxMediaSniffBytes          = 512
)

func miniMaxHTTPClient(conn Connection) *http.Client {
	if conn.Client != nil {
		return conn.Client
	}
	return platform.NewHTTPClient(0)
}

func stripTrailingVersion(base, version string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(base), "/")
	if trimmed == "" {
		return ""
	}
	suffix := "/" + version
	if parsed, err := url.Parse(trimmed); err == nil {
		cleanPath := strings.TrimRight(parsed.Path, "/")
		if strings.HasSuffix(cleanPath, suffix) {
			parsed.Path = strings.TrimSuffix(cleanPath, suffix)
			return strings.TrimRight(parsed.String(), "/")
		}
		return trimmed
	}
	if strings.HasSuffix(trimmed, suffix) {
		return strings.TrimRight(strings.TrimSuffix(trimmed, suffix), "/")
	}
	return trimmed
}

func miniMaxV1Base(base string) string {
	return versionedBase(stripTrailingVersion(base, "v2"), "v1")
}

func miniMaxV2Base(base string) string {
	return versionedBase(stripTrailingVersion(base, "v1"), "v2")
}

func sameOriginURL(leftRaw, rightRaw string) bool {
	left, leftErr := url.Parse(strings.TrimSpace(leftRaw))
	right, rightErr := url.Parse(strings.TrimSpace(rightRaw))
	if leftErr != nil || rightErr != nil {
		return false
	}
	if left.Scheme == "" || right.Scheme == "" || left.Host == "" || right.Host == "" {
		return false
	}
	return strings.EqualFold(left.Scheme, right.Scheme) && strings.EqualFold(left.Host, right.Host)
}

func miniMaxRedactKey(message, apiKey string) string {
	if apiKey == "" || message == "" {
		return message
	}
	return strings.ReplaceAll(message, apiKey, "[REDACTED]")
}

func newMiniMaxRequest(ctx context.Context, conn Connection, method, targetURL string, body io.Reader, contentType string, sendAuth bool) (*http.Request, error) {
	request, err := http.NewRequestWithContext(ctx, method, targetURL, body)
	if err != nil {
		return nil, &TaskError{
			Code:      "invalid_request",
			Message:   "构造远端请求失败",
			Retryable: false,
		}
	}
	request.Header.Set("User-Agent", "Kurobako/0.1")
	if contentType != "" {
		request.Header.Set("Content-Type", contentType)
	}
	if sendAuth && conn.APIKey != "" {
		request.Header.Set("Authorization", "Bearer "+conn.APIKey)
	}
	return request, nil
}

func doMiniMaxRawRequest(ctx context.Context, conn Connection, stage miniMaxStage, method, targetURL string, payload any, maxBytes int64) (int, []byte, error) {
	if maxBytes <= 0 {
		maxBytes = maxResponseBytes
	}
	var bodyReader io.Reader
	contentType := ""
	if payload != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			return 0, nil, &TaskError{
				Code:      "invalid_request",
				Message:   "序列化请求参数失败",
				Retryable: false,
			}
		}
		bodyReader = bytes.NewReader(encoded)
		contentType = "application/json"
	}
	request, err := newMiniMaxRequest(ctx, conn, method, targetURL, bodyReader, contentType, true)
	if err != nil {
		return 0, nil, err
	}
	request.Header.Set("Accept", "application/json")
	response, err := miniMaxHTTPClient(conn).Do(request)
	if err != nil {
		return 0, nil, classifyMiniMaxTransportError(stage, err, conn.APIKey)
	}
	body, readErr := io.ReadAll(io.LimitReader(response.Body, maxBytes+1))
	_ = response.Body.Close()
	if readErr != nil {
		return 0, nil, classifyMiniMaxTransportError(stage, readErr, conn.APIKey)
	}
	if int64(len(body)) > maxBytes {
		return 0, nil, &TaskError{
			Code:      "response_too_large",
			Message:   "远端响应超出大小上限",
			Retryable: false,
		}
	}
	return response.StatusCode, body, nil
}

func doMiniMaxJSONRequest(ctx context.Context, conn Connection, stage miniMaxStage, method, targetURL string, payload any, scope miniMaxErrorScope, out any) error {
	return doMiniMaxJSONRequestWithLimit(ctx, conn, stage, method, targetURL, payload, scope, maxResponseBytes, out)
}

func doMiniMaxJSONRequestWithLimit(ctx context.Context, conn Connection, stage miniMaxStage, method, targetURL string, payload any, scope miniMaxErrorScope, maxBytes int64, out any) error {
	statusCode, body, err := doMiniMaxRawRequest(ctx, conn, stage, method, targetURL, payload, maxBytes)
	if err != nil {
		return err
	}
	if err := checkMiniMaxErrorPayload(stage, statusCode, body, conn.APIKey, scope); err != nil {
		return err
	}
	if out != nil && len(bytes.TrimSpace(body)) > 0 {
		if err := json.Unmarshal(body, out); err != nil {
			return &TaskError{
				Code:      "invalid_response",
				Message:   "解析远端响应失败",
				Retryable: stage == miniMaxStageSubmit || stage == miniMaxStageGetTask,
			}
		}
	}
	return nil
}

// miniMaxMediaRefLabels 按驱动实际上传顺序为每类媒体预编译引用词；固定首尾帧图片仍占用图片上传序
func miniMaxMediaRefLabels(inputs []ExecutionInput, imagesOnly bool) map[int]string {
	labels := make(map[int]string, len(inputs))
	counts := map[string]int{}
	for _, input := range inputs {
		switch input.Kind {
		case NodeKindImage:
		case NodeKindVideo, NodeKindAudio:
			if imagesOnly {
				continue
			}
		default:
			continue
		}
		counts[input.Kind]++
		switch input.Kind {
		case NodeKindImage:
			switch input.Role {
			case "first_frame":
				labels[input.SlotIndex] = "首帧"
				continue
			case "last_frame":
				labels[input.SlotIndex] = "尾帧"
				continue
			}
			labels[input.SlotIndex] = fmt.Sprintf("<Picture %d>", counts[NodeKindImage])
		case NodeKindVideo:
			labels[input.SlotIndex] = fmt.Sprintf("<Video %d>", counts[NodeKindVideo])
		case NodeKindAudio:
			labels[input.SlotIndex] = fmt.Sprintf("<Audio %d>", counts[NodeKindAudio])
		}
	}
	return labels
}

func miniMaxRefRenderer(labels map[int]string) func(ExecutionInput) (string, error) {
	return func(input ExecutionInput) (string, error) {
		label, ok := labels[input.SlotIndex]
		if !ok {
			return "", executionPromptRefError("提示词引用的参考类型不受当前模型支持")
		}
		return label, nil
	}
}

func compileMiniMaxPrompt(request ExecutionRequest, imagesOnly bool) (string, error) {
	labels := miniMaxMediaRefLabels(request.Inputs, imagesOnly)
	compiled, referenced, err := compileExecutionPrompt(request.Prompt, request.Inputs, miniMaxRefRenderer(labels))
	if err != nil {
		return "", err
	}
	return joinCompiledExecutionText(compiled, unreferencedExecutionText(request.Inputs, referenced)), nil
}

func compileTextOnlyPrompt(request ExecutionRequest) (string, map[int]bool, error) {
	return compileExecutionPrompt(request.Prompt, request.Inputs, func(ExecutionInput) (string, error) {
		return "", executionPromptRefError("提示词引用的参考类型不受当前模型支持")
	})
}

func readExecutionInputBytes(ctx context.Context, input ExecutionInput, maxBytes int64) ([]byte, string, error) {
	if input.Open == nil {
		return nil, "", &TaskError{
			Code:      "invalid_input",
			Message:   "参考媒体输入不可读取",
			Retryable: false,
		}
	}
	reader, err := input.Open(ctx)
	if err != nil {
		return nil, "", &TaskError{
			Code:      "invalid_input",
			Message:   "打开参考媒体失败",
			Retryable: false,
		}
	}
	defer reader.Close()
	data, err := io.ReadAll(io.LimitReader(reader, maxBytes+1))
	if err != nil {
		return nil, "", &TaskError{
			Code:      "invalid_input",
			Message:   "读取参考媒体失败",
			Retryable: false,
		}
	}
	if len(data) == 0 {
		return nil, "", &TaskError{
			Code:      "invalid_input",
			Message:   "参考媒体内容为空",
			Retryable: false,
		}
	}
	if int64(len(data)) > maxBytes {
		return nil, "", &TaskError{
			Code:      "input_too_large",
			Message:   fmt.Sprintf("参考媒体大小超过限制（上限 %d MiB）", maxBytes/(1<<20)),
			Retryable: false,
		}
	}
	mimeType := sniffMediaMIME(data, input.Name)
	if mimeType == "" || (input.Kind != "" && !strings.HasPrefix(mimeType, input.Kind+"/")) {
		return nil, "", &TaskError{
			Code:      "invalid_input",
			Message:   "参考媒体格式不受支持或与输入类型不匹配",
			Retryable: false,
		}
	}
	return data, mimeType, nil
}

func sniffMediaMIME(data []byte, name string) string {
	head := data
	if len(head) > miniMaxMediaSniffBytes {
		head = head[:miniMaxMediaSniffBytes]
	}
	switch {
	case bytes.HasPrefix(head, []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a}):
		return "image/png"
	case len(head) >= 3 && head[0] == 0xff && head[1] == 0xd8 && head[2] == 0xff:
		return "image/jpeg"
	case bytes.HasPrefix(head, []byte("GIF87a")) || bytes.HasPrefix(head, []byte("GIF89a")):
		return "image/gif"
	case len(head) >= 12 && bytes.Equal(head[0:4], []byte("RIFF")) && bytes.Equal(head[8:12], []byte("WEBP")):
		return "image/webp"
	case len(head) >= 12 && bytes.Equal(head[0:4], []byte("RIFF")) && bytes.Equal(head[8:12], []byte("WAVE")):
		return "audio/wav"
	case bytes.HasPrefix(head, []byte("fLaC")):
		return "audio/flac"
	case bytes.HasPrefix(head, []byte("OggS")):
		return "audio/ogg"
	case bytes.HasPrefix(head, []byte("ID3")) || (len(head) >= 2 && head[0] == 0xff && (head[1]&0xe0) == 0xe0 && (head[1]&0x06) != 0):
		return "audio/mpeg"
	case len(head) >= 12 && bytes.Equal(head[4:8], []byte("ftyp")):
		if bytes.Equal(head[8:12], []byte("qt  ")) {
			return "video/quicktime"
		}
		return "video/mp4"
	}
	switch strings.ToLower(filepath.Ext(strings.TrimSpace(name))) {
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".gif":
		return "image/gif"
	case ".webp":
		return "image/webp"
	case ".mp4":
		return "video/mp4"
	case ".mov":
		return "video/quicktime"
	case ".wav":
		return "audio/wav"
	case ".mp3":
		return "audio/mpeg"
	case ".flac":
		return "audio/flac"
	case ".ogg":
		return "audio/ogg"
	default:
		return ""
	}
}

func extensionForMIME(mimeType string) string {
	switch mimeType {
	case "image/png":
		return ".png"
	case "image/jpeg":
		return ".jpg"
	case "image/gif":
		return ".gif"
	case "image/webp":
		return ".webp"
	case "video/mp4":
		return ".mp4"
	case "video/quicktime":
		return ".mov"
	case "audio/wav":
		return ".wav"
	case "audio/mpeg":
		return ".mp3"
	case "audio/flac":
		return ".flac"
	case "audio/ogg":
		return ".ogg"
	default:
		return ".bin"
	}
}

func sanitizeUploadFilename(name, mimeType string) string {
	base := filepath.Base(strings.TrimSpace(name))
	if base == "" || base == "." || base == string(filepath.Separator) {
		return "input" + extensionForMIME(mimeType)
	}
	return base
}

func encodeInputDataURI(ctx context.Context, input ExecutionInput, maxBytes int64) (string, error) {
	data, mimeType, err := readExecutionInputBytes(ctx, input, maxBytes)
	if err != nil {
		return "", err
	}
	return "data:" + mimeType + ";base64," + base64.StdEncoding.EncodeToString(data), nil
}

func uploadMiniMaxFile(ctx context.Context, conn Connection, input ExecutionInput, purpose string, maxBytes int64) (string, error) {
	v1 := miniMaxV1Base(conn.BaseURL)
	if v1 == "" {
		return "", &TaskError{Code: "invalid_config", Message: "未配置 MiniMax 服务地址", Retryable: false}
	}
	data, mimeType, err := readExecutionInputBytes(ctx, input, maxBytes)
	if err != nil {
		return "", err
	}
	var bodyBuf bytes.Buffer
	writer := multipart.NewWriter(&bodyBuf)
	if err := writer.WriteField("purpose", purpose); err != nil {
		return "", &TaskError{Code: "upload_prepare_failed", Message: "构造上传表单失败", Retryable: false}
	}
	part, err := writer.CreateFormFile("file", sanitizeUploadFilename(input.Name, mimeType))
	if err != nil {
		return "", &TaskError{Code: "upload_prepare_failed", Message: "构造上传文件失败", Retryable: false}
	}
	if _, err := part.Write(data); err != nil {
		return "", &TaskError{Code: "upload_prepare_failed", Message: "写入上传数据失败", Retryable: false}
	}
	if err := writer.Close(); err != nil {
		return "", &TaskError{Code: "upload_prepare_failed", Message: "完成上传表单失败", Retryable: false}
	}

	request, err := newMiniMaxRequest(ctx, conn, http.MethodPost, v1+"/files/upload", &bodyBuf, writer.FormDataContentType(), true)
	if err != nil {
		return "", err
	}
	request.Header.Set("Accept", "application/json")
	response, err := miniMaxHTTPClient(conn).Do(request)
	if err != nil {
		return "", classifyMiniMaxTransportError(miniMaxStagePreSubmit, err, conn.APIKey)
	}
	respBody, readErr := io.ReadAll(io.LimitReader(response.Body, maxResponseBytes))
	_ = response.Body.Close()
	if readErr != nil {
		return "", classifyMiniMaxTransportError(miniMaxStagePreSubmit, readErr, conn.APIKey)
	}
	if err := checkMiniMaxErrorPayload(miniMaxStagePreSubmit, response.StatusCode, respBody, conn.APIKey, miniMaxScopeDefault); err != nil {
		return "", err
	}

	decoder := json.NewDecoder(bytes.NewReader(respBody))
	decoder.UseNumber()
	var parsed struct {
		File *struct {
			FileID any `json:"file_id"`
		} `json:"file"`
	}
	if err := decoder.Decode(&parsed); err != nil {
		return "", &TaskError{Code: "invalid_response", Message: "解析文件上传响应失败", Retryable: false}
	}
	if parsed.File == nil || parsed.File.FileID == nil {
		return "", &TaskError{Code: "invalid_response", Message: "文件上传响应缺少 file_id", Retryable: false}
	}
	var fileID string
	switch value := parsed.File.FileID.(type) {
	case json.Number:
		fileID = strings.TrimSpace(value.String())
	case string:
		fileID = strings.TrimSpace(value)
	default:
		fileID = strings.TrimSpace(fmt.Sprint(value))
	}
	if fileID == "" || fileID == "0" {
		return "", &TaskError{Code: "invalid_response", Message: "文件上传返回的 file_id 无效", Retryable: false}
	}
	return "mm_file://" + fileID, nil
}

func resolveFileDownloadURL(ctx context.Context, conn Connection, fileID string) (*MediaOutput, error) {
	v1 := miniMaxV1Base(conn.BaseURL)
	if v1 == "" {
		return nil, &TaskError{Code: "invalid_config", Message: "未配置 MiniMax 服务地址", Retryable: false}
	}
	target := v1 + "/files/retrieve?file_id=" + url.QueryEscape(strings.TrimSpace(fileID))
	var parsed struct {
		DownloadURL string `json:"download_url"`
		File        *struct {
			DownloadURL string `json:"download_url"`
		} `json:"file"`
	}
	if err := doMiniMaxJSONRequest(ctx, conn, miniMaxStageDownload, http.MethodGet, target, nil, miniMaxScopeDefault, &parsed); err != nil {
		return nil, err
	}
	downloadURL := strings.TrimSpace(parsed.DownloadURL)
	if parsed.File != nil && strings.TrimSpace(parsed.File.DownloadURL) != "" {
		downloadURL = strings.TrimSpace(parsed.File.DownloadURL)
	}
	if downloadURL == "" {
		return downloadMiniMaxFileContent(ctx, conn, fileID)
	}
	return downloadMediaURL(ctx, conn, downloadURL, "media", true)
}

func downloadMiniMaxFileContent(ctx context.Context, conn Connection, fileID string) (*MediaOutput, error) {
	v1 := miniMaxV1Base(conn.BaseURL)
	if v1 == "" {
		return nil, &TaskError{Code: "invalid_config", Message: "未配置 MiniMax 服务地址", Retryable: false}
	}
	target := v1 + "/files/retrieve_content?file_id=" + url.QueryEscape(strings.TrimSpace(fileID))
	return downloadMediaURL(ctx, conn, target, "media", true)
}

func downloadMediaURL(ctx context.Context, conn Connection, targetURL, fallbackName string, sendAuthIfSameOrigin bool) (*MediaOutput, error) {
	targetURL = strings.TrimSpace(targetURL)
	if targetURL == "" {
		return nil, &TaskError{Code: "download_empty", Message: "下载地址为空", Retryable: false}
	}
	sendAuth := sendAuthIfSameOrigin && sameOriginURL(conn.BaseURL, targetURL)
	request, err := newMiniMaxRequest(ctx, conn, http.MethodGet, targetURL, nil, "", sendAuth)
	if err != nil {
		return nil, err
	}
	response, err := miniMaxHTTPClient(conn).Do(request)
	if err != nil {
		return nil, classifyMiniMaxTransportError(miniMaxStageDownload, err, conn.APIKey)
	}

	mediaType, _, _ := mime.ParseMediaType(response.Header.Get("Content-Type"))
	mediaType = strings.ToLower(strings.TrimSpace(mediaType))

	if response.StatusCode < 200 || response.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(response.Body, maxResponseBytes))
		_ = response.Body.Close()
		return nil, classifyMiniMaxResponseError(miniMaxStageDownload, response.StatusCode, body, conn.APIKey, miniMaxScopeDefault)
	}
	if mediaType == "application/json" || strings.HasSuffix(mediaType, "+json") {
		body, _ := io.ReadAll(io.LimitReader(response.Body, maxResponseBytes))
		_ = response.Body.Close()
		if err := checkMiniMaxErrorPayload(miniMaxStageDownload, response.StatusCode, body, conn.APIKey, miniMaxScopeDefault); err != nil {
			return nil, err
		}
		return nil, &TaskError{
			Code:      "download_json_error",
			Message:   "下载接口返回 JSON 内容而非媒体文件",
			Retryable: false,
		}
	}

	outputMIME := mediaType
	if outputMIME == "application/octet-stream" || outputMIME == "binary/octet-stream" {
		outputMIME = ""
	}
	name := fallbackName
	if parsed, parseErr := url.Parse(targetURL); parseErr == nil {
		base := path.Base(strings.TrimSpace(parsed.Path))
		if base != "" && base != "." && base != "/" && strings.Contains(base, ".") {
			name = base
		}
	}
	if name == "" {
		name = "media"
	}
	return &MediaOutput{
		Body:     response.Body,
		Name:     name,
		MIMEType: outputMIME,
		Release:  func() {},
	}, nil
}

func decodeBase64Media(raw string) ([]byte, error) {
	trimmed := strings.TrimSpace(raw)
	if strings.HasPrefix(strings.ToLower(trimmed), "data:") {
		comma := strings.IndexByte(trimmed, ',')
		if comma < 0 {
			return nil, &TaskError{Code: "invalid_response", Message: "无效的 base64 Data URI", Retryable: false}
		}
		trimmed = trimmed[comma+1:]
	}
	cleaned := stripASCIIWhitespace(trimmed)
	if cleaned == "" {
		return nil, &TaskError{Code: "empty_output", Message: "服务商返回的 base64 媒体内容为空", Retryable: false}
	}
	decoded, err := base64.StdEncoding.DecodeString(cleaned)
	if err != nil && !strings.Contains(cleaned, "=") {
		decoded, err = base64.RawStdEncoding.DecodeString(cleaned)
	}
	if err != nil || len(decoded) == 0 {
		return nil, &TaskError{Code: "invalid_response", Message: "解码 base64 媒体内容失败", Retryable: false}
	}
	return decoded, nil
}

func decodeHexMedia(raw string) ([]byte, error) {
	cleaned := stripASCIIWhitespace(raw)
	if strings.HasPrefix(cleaned, "0x") || strings.HasPrefix(cleaned, "0X") {
		cleaned = cleaned[2:]
	}
	if cleaned == "" {
		return nil, &TaskError{Code: "empty_output", Message: "服务商返回的 hex 音频内容为空", Retryable: false}
	}
	decoded, err := hex.DecodeString(cleaned)
	if err != nil || len(decoded) == 0 {
		return nil, &TaskError{Code: "invalid_response", Message: "解码 hex 音频内容失败", Retryable: false}
	}
	return decoded, nil
}

func decodeMiniMaxJSONIdentifier(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	if trimmed[0] == '"' {
		var value string
		if err := json.Unmarshal(trimmed, &value); err == nil {
			return strings.TrimSpace(value)
		}
		return ""
	}
	decoder := json.NewDecoder(bytes.NewReader(trimmed))
	decoder.UseNumber()
	var number json.Number
	if err := decoder.Decode(&number); err == nil {
		value := strings.TrimSpace(number.String())
		if value == "0" {
			return ""
		}
		return value
	}
	return ""
}

func parseMiniMaxVideoDuration(raw string) (int, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0, nil
	}
	duration, err := strconv.Atoi(trimmed)
	if err != nil || duration <= 0 {
		return 0, &TaskError{Code: "invalid_request", Message: "视频时长参数无效", Retryable: false}
	}
	return duration, nil
}

func stripASCIIWhitespace(value string) string {
	return strings.Map(func(r rune) rune {
		switch r {
		case ' ', '\n', '\r', '\t':
			return -1
		default:
			return r
		}
	}, value)
}
