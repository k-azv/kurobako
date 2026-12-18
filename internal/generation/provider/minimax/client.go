package minimax

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"net/url"
	"path"
	"path/filepath"
	"strings"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

const (
	maxV1ImageBytes             = 10 << 20
	maxH3ImageBytes             = 64 << 20
	maxV2VideoImageBytes        = 30 << 20
	maxVideoInputBytes          = 50 << 20
	maxAudioInputBytes          = 15 << 20
	maxInlineMediaResponseBytes = 64 << 20
	maxV2RequestBytes           = 64 << 20
	maxResponseBytes            = 4 << 20
)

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

func versionedBase(base, version string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(base), "/")
	if trimmed == "" {
		return ""
	}
	suffix := "/" + version
	if parsed, err := url.Parse(trimmed); err == nil {
		if strings.HasSuffix(strings.TrimRight(parsed.Path, "/"), suffix) {
			return trimmed
		}
	} else if strings.HasSuffix(trimmed, suffix) {
		return trimmed
	}
	return trimmed + suffix
}

func v1Base(base string) string {
	return versionedBase(stripTrailingVersion(base, "v2"), "v1")
}

func v2Base(base string) string {
	return versionedBase(stripTrailingVersion(base, "v1"), "v2")
}

func connHTTPClient(conn generation.Connection) *http.Client {
	base := conn.Client
	if base == nil {
		base = platform.NewHTTPClient(0)
	}
	return platform.WrapCredentialScopedClient(base, platform.CredentialScope{BaseURL: conn.BaseURL})
}

func newRequest(ctx context.Context, conn generation.Connection, method, targetURL string, body io.Reader, contentType string) (*http.Request, error) {
	request, err := http.NewRequestWithContext(ctx, method, targetURL, body)
	if err != nil {
		return nil, &generation.TaskError{Code: "remote_request_build_failed", Retryable: false, Disposition: generation.FailureNotSent}
	}
	request.Header.Set("User-Agent", "Kurobako/0.1")
	if contentType != "" {
		request.Header.Set("Content-Type", contentType)
	}
	if conn.APIKey != "" {
		request.Header.Set("Authorization", "Bearer "+conn.APIKey)
	}
	return request, nil
}

func doRequest(ctx context.Context, conn generation.Connection, stage errorStage, method, targetURL string, body io.Reader, contentType string, acceptJSON bool, maxBytes int64) (int, http.Header, []byte, error) {
	request, err := newRequest(ctx, conn, method, targetURL, body, contentType)
	if err != nil {
		return 0, nil, nil, err
	}
	if acceptJSON {
		request.Header.Set("Accept", "application/json")
	}
	response, err := connHTTPClient(conn).Do(request)
	if err != nil {
		return 0, nil, nil, classifyTransportError(stage, err)
	}
	if maxBytes <= 0 {
		maxBytes = maxResponseBytes
	}
	responseHeader := response.Header.Clone()
	responseBody, readErr := io.ReadAll(io.LimitReader(response.Body, maxBytes+1))
	_ = response.Body.Close()
	if readErr != nil {
		return 0, responseHeader, nil, classifyTransportError(stage, readErr)
	}
	if int64(len(responseBody)) > maxBytes {
		return response.StatusCode, responseHeader, nil, &generation.TaskError{Code: "response_too_large", Retryable: false}
	}
	return response.StatusCode, responseHeader, responseBody, nil
}

func doRawRequest(ctx context.Context, conn generation.Connection, stage errorStage, method, targetURL string, payload any, maxBytes int64) (int, http.Header, []byte, error) {
	var bodyReader io.Reader
	contentType := ""
	if payload != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			return 0, nil, nil, &generation.TaskError{Code: "request_payload_encode_failed", Retryable: false, Disposition: generation.FailureNotSent}
		}
		bodyReader = bytes.NewReader(encoded)
		contentType = "application/json"
	}
	return doRequest(ctx, conn, stage, method, targetURL, bodyReader, contentType, true, maxBytes)
}

func doJSONRequest(ctx context.Context, conn generation.Connection, stage errorStage, method, targetURL string, payload any, maxBytes int64, out any, opts requestOptions) error {
	statusCode, header, body, err := doRawRequest(ctx, conn, stage, method, targetURL, payload, maxBytes)
	if err != nil {
		return err
	}
	if err := checkErrorPayload(stage, statusCode, header, body, conn.APIKey, opts); err != nil {
		return err
	}
	if out != nil && len(bytes.TrimSpace(body)) > 0 {
		if err := json.Unmarshal(body, out); err != nil {
			return &generation.TaskError{
				Code:      "invalid_response",
				Retryable: stage == stageSubmit || stage == stagePoll,
			}
		}
	}
	return nil
}

func encodeInputDataURI(ctx context.Context, input generation.MediaInput, maxBytes int64) (string, error) {
	data, mimeType, err := generation.ReadMediaInput(ctx, input, maxBytes)
	if err != nil {
		return "", err
	}
	return "data:" + mimeType + ";base64," + base64.StdEncoding.EncodeToString(data), nil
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

func decodeBase64Media(raw string) ([]byte, error) {
	trimmed := strings.TrimSpace(raw)
	if strings.HasPrefix(strings.ToLower(trimmed), "data:") {
		comma := strings.IndexByte(trimmed, ',')
		if comma < 0 {
			return nil, &generation.TaskError{Code: "invalid_response", Retryable: false}
		}
		trimmed = trimmed[comma+1:]
	}
	cleaned := stripASCIIWhitespace(trimmed)
	if cleaned == "" {
		return nil, &generation.TaskError{Code: "empty_media_output", Retryable: false}
	}
	decoded, err := base64.StdEncoding.DecodeString(cleaned)
	if err != nil && !strings.Contains(cleaned, "=") {
		decoded, err = base64.RawStdEncoding.DecodeString(cleaned)
	}
	if err != nil || len(decoded) == 0 {
		return nil, &generation.TaskError{Code: "invalid_response", Retryable: false}
	}
	return decoded, nil
}

func decodeHexMedia(raw string) ([]byte, error) {
	cleaned := stripASCIIWhitespace(raw)
	if strings.HasPrefix(cleaned, "0x") || strings.HasPrefix(cleaned, "0X") {
		cleaned = cleaned[2:]
	}
	if cleaned == "" {
		return nil, &generation.TaskError{Code: "empty_audio_output", Retryable: false}
	}
	decoded, err := hex.DecodeString(cleaned)
	if err != nil || len(decoded) == 0 {
		return nil, &generation.TaskError{Code: "invalid_response", Retryable: false}
	}
	return decoded, nil
}

func decodeJSONIdentifier(raw json.RawMessage) string {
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

func isHTTPURL(raw string) bool {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return false
	}
	return (parsed.Scheme == "http" || parsed.Scheme == "https") && parsed.Host != ""
}

func newDirectOutputURL(rawURL, name, mimeType string) (*generation.DirectOutput, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return nil, &generation.TaskError{Code: "download_url_empty", Retryable: false}
	}
	if !isHTTPURL(trimmed) {
		return nil, &generation.TaskError{Code: "invalid_response", Retryable: false}
	}
	return &generation.DirectOutput{URL: trimmed, Name: name, MIMEType: mimeType}, nil
}

func newDirectOutputBody(decoded []byte, name, fallbackMIME string) *generation.DirectOutput {
	mimeType := generation.SniffMediaMIME(decoded, name)
	if mimeType == "" {
		mimeType = fallbackMIME
	}
	return &generation.DirectOutput{
		Body: io.NopCloser(bytes.NewReader(decoded)), Name: name, MIMEType: mimeType,
	}
}

func audioMIMEType(format string) string {
	switch strings.ToLower(strings.TrimSpace(format)) {
	case "mp3":
		return "audio/mpeg"
	case "wav":
		return "audio/wav"
	case "flac":
		return "audio/flac"
	default:
		return ""
	}
}

func resolveAudioOutput(audio, fallbackName, format string) (*generation.DirectOutput, error) {
	trimmed := strings.TrimSpace(audio)
	if trimmed == "" {
		return nil, &generation.TaskError{Code: "empty_audio_output", Retryable: false}
	}
	mimeType := audioMIMEType(format)
	if isHTTPURL(trimmed) {
		return newDirectOutputURL(trimmed, fallbackName, mimeType)
	}
	decoded, err := decodeHexMedia(trimmed)
	if err != nil {
		return nil, err
	}
	return newDirectOutputBody(decoded, fallbackName, mimeType), nil
}

func downloadMediaURL(ctx context.Context, conn generation.Connection, targetURL, fallbackName string) (*generation.ArtifactStream, error) {
	targetURL = strings.TrimSpace(targetURL)
	if targetURL == "" {
		return nil, &generation.TaskError{Code: "download_url_empty", Retryable: false}
	}
	request, err := newRequest(ctx, conn, http.MethodGet, targetURL, nil, "")
	if err != nil {
		return nil, err
	}
	response, err := connHTTPClient(conn).Do(request)
	if err != nil {
		return nil, classifyTransportError(stageDownload, err)
	}
	mediaType, _, _ := mime.ParseMediaType(response.Header.Get("Content-Type"))
	mediaType = strings.ToLower(strings.TrimSpace(mediaType))
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(response.Body, maxResponseBytes))
		_ = response.Body.Close()
		return nil, classifyResponseError(stageDownload, response.StatusCode, response.Header, body, conn.APIKey, requestOptions{})
	}
	if mediaType == "application/json" || strings.HasSuffix(mediaType, "+json") {
		body, _ := io.ReadAll(io.LimitReader(response.Body, maxResponseBytes))
		_ = response.Body.Close()
		if err := checkErrorPayload(stageDownload, response.StatusCode, response.Header, body, conn.APIKey, requestOptions{}); err != nil {
			return nil, err
		}
		return nil, &generation.TaskError{Code: "download_json_error", Retryable: false}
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
	return &generation.ArtifactStream{Body: response.Body, Name: name, MIMEType: outputMIME}, nil
}
