package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

const (
	e2eProviderURLEnv = "KUROBAKO_E2E_PROVIDER_URL"
	e2eDriverEnv      = "KUROBAKO_E2E_DRIVER"
)

var e2eLoopbackMediaModels = []string{
	"MiniMax-H3", "MiniMax-H3-Max", "MiniMax-H3-Lite", "MiniMax-H3-Highspeed",
	"MiniMax-Hailuo-02", "MiniMax-Hailuo-2.3", "MiniMax-Hailuo-2.3-Fast",
	"image-01", "image-01-live", "MiniMax-H3-Image",
	"speech-2.8-turbo", "speech-2.8-hd", "speech-2.6-turbo", "speech-2.6-hd",
	"speech-02-turbo", "speech-02-hd",
	"music-2.0", "music-2.5", "music-2.6", "music-3.0",
}

var e2eLoopbackTextProtocols = []string{
	generation.ProtocolOpenAIChat,
	generation.ProtocolOpenAIResponses,
	generation.ProtocolAnthropicMessages,
	generation.ProtocolGoogleGemini,
}

func registerE2ELoopbackDrivers(catalog *generation.Service) error {
	driver := &e2eLoopbackDriver{}
	for _, modelID := range e2eLoopbackMediaModels {
		if err := catalog.RegisterMediaDriver("minimax", modelID, driver); err != nil {
			return err
		}
	}
	for _, protocol := range e2eLoopbackTextProtocols {
		if err := catalog.RegisterTextDriver(protocol, driver); err != nil {
			return err
		}
	}
	return nil
}

// e2eLoopbackDriver routes generation calls to the desktop E2E fake provider.
// It never trusts a provider base URL outside the loopback guard.
type e2eLoopbackDriver struct {
	mu      sync.Mutex
	clients map[*http.Client]*http.Client
}

type e2eLoopbackInput struct {
	SlotIndex int    `json:"slot_index"`
	Role      string `json:"role"`
	Kind      string `json:"kind"`
	Name      string `json:"name"`
	AssetID   string `json:"asset_id"`
	BlobID    string `json:"blob_id"`
	Text      string `json:"text"`
	SizeBytes int64  `json:"size_bytes"`
}

type e2eLoopbackSubmitRequest struct {
	TaskID     string             `json:"task_id"`
	ProjectID  string             `json:"project_id"`
	NodeID     string             `json:"node_id"`
	NodeKind   string             `json:"node_kind"`
	ProviderID string             `json:"provider_id"`
	ModelID    string             `json:"model_id"`
	InputMode  string             `json:"input_mode"`
	Prompt     string             `json:"prompt"`
	Params     map[string]string  `json:"params"`
	Inputs     []e2eLoopbackInput `json:"inputs"`
}

type e2eLoopbackSubmitResponse struct {
	Mode         generation.SubmitMode   `json:"mode"`
	RemoteTaskID string                  `json:"remote_task_id"`
	Status       generation.RemoteStatus `json:"status"`
	Progress     float64                 `json:"progress"`
	Error        *generation.TaskError   `json:"error"`
	MediaBase64  string                  `json:"media_base64"`
	MediaName    string                  `json:"media_name"`
	MediaMIME    string                  `json:"media_mime"`
}

type e2eLoopbackStatusResponse struct {
	RemoteTaskID string                   `json:"remote_task_id"`
	Status       generation.RemoteStatus  `json:"status"`
	Progress     float64                  `json:"progress"`
	Output       *generation.RemoteOutput `json:"output"`
	Error        *generation.TaskError    `json:"error"`
}

type e2eLoopbackCancelResponse struct {
	Accepted bool                    `json:"accepted"`
	Status   generation.RemoteStatus `json:"status"`
	Progress float64                 `json:"progress"`
	Error    *generation.TaskError   `json:"error"`
}

func (driver *e2eLoopbackDriver) Submit(ctx context.Context, connection generation.Connection, request generation.ExecutionRequest) (generation.SubmitResult, error) {
	payload, err := e2eLoopbackPayload(ctx, request)
	if err != nil {
		return generation.SubmitResult{}, err
	}
	response, err := driver.do(ctx, connection, http.MethodPost, "/e2e/submit", payload)
	if err != nil {
		return generation.SubmitResult{}, err
	}
	mediaType := e2eContentType(response)
	if e2eIsMediaType(mediaType) {
		if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
			response.Body.Close()
			return generation.SubmitResult{}, e2eHTTPError(response.StatusCode)
		}
		name := strings.TrimSpace(response.Header.Get("X-Media-Name"))
		if name == "" {
			name = "output" + e2eMIMEExtension(mediaType)
		}
		return generation.SubmitResult{
			Mode: generation.SubmitModeSyncMedia,
			Output: &generation.MediaOutput{
				Body: response.Body, Name: name, MIMEType: mediaType,
			},
		}, nil
	}
	defer response.Body.Close()
	var decoded e2eLoopbackSubmitResponse
	decodeErr := json.NewDecoder(response.Body).Decode(&decoded)
	if decodeErr != nil {
		if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
			return generation.SubmitResult{}, e2eHTTPError(response.StatusCode)
		}
		return generation.SubmitResult{}, fmt.Errorf("e2e loopback: decode submit response: %w", decodeErr)
	}
	result := generation.SubmitResult{
		Mode:         decoded.Mode,
		RemoteTaskID: decoded.RemoteTaskID,
		Status:       decoded.Status,
		Progress:     decoded.Progress,
		Error:        decoded.Error,
	}
	if decoded.Error != nil {
		return result, decoded.Error
	}
	if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
		return result, e2eHTTPError(response.StatusCode)
	}
	if decoded.MediaBase64 != "" {
		raw, err := base64.StdEncoding.DecodeString(decoded.MediaBase64)
		if err != nil {
			return result, fmt.Errorf("e2e loopback: decode media: %w", err)
		}
		name := decoded.MediaName
		if name == "" {
			name = "output" + e2eMIMEExtension(decoded.MediaMIME)
		}
		result.Output = &generation.MediaOutput{
			Body: io.NopCloser(bytes.NewReader(raw)), Name: name, MIMEType: decoded.MediaMIME,
		}
	}
	if result.Mode == "" {
		switch {
		case result.Output != nil:
			result.Mode = generation.SubmitModeSyncMedia
		case result.RemoteTaskID != "":
			result.Mode = generation.SubmitModeAsyncMedia
		}
	}
	return result, nil
}

func (driver *e2eLoopbackDriver) GetTask(ctx context.Context, connection generation.Connection, remoteID string) (generation.RemoteTask, error) {
	path := "/e2e/status?id=" + url.QueryEscape(remoteID)
	response, err := driver.do(ctx, connection, http.MethodGet, path, nil)
	if err != nil {
		return generation.RemoteTask{}, err
	}
	defer response.Body.Close()
	var decoded e2eLoopbackStatusResponse
	decodeErr := json.NewDecoder(response.Body).Decode(&decoded)
	if response.StatusCode == http.StatusNotFound || response.StatusCode == http.StatusGone {
		taskErr := decoded.Error
		if taskErr == nil {
			taskErr = &generation.TaskError{
				Code: "not_found", Message: "远端任务已过期或不存在", Retryable: false,
			}
		}
		taskID := decoded.RemoteTaskID
		if taskID == "" {
			taskID = remoteID
		}
		return generation.RemoteTask{
			RemoteTaskID: taskID, Status: generation.RemoteStatusNotFound, Error: taskErr,
		}, nil
	}
	if decodeErr != nil {
		return generation.RemoteTask{}, fmt.Errorf("e2e loopback: decode status response: %w", decodeErr)
	}
	if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
		if decoded.Error != nil {
			return generation.RemoteTask{}, decoded.Error
		}
		return generation.RemoteTask{}, e2eHTTPError(response.StatusCode)
	}
	return generation.RemoteTask{
		RemoteTaskID: decoded.RemoteTaskID,
		Status:       decoded.Status,
		Progress:     decoded.Progress,
		Output:       decoded.Output,
		Error:        decoded.Error,
	}, nil
}

func (driver *e2eLoopbackDriver) Download(ctx context.Context, connection generation.Connection, remoteID string, _ *generation.RemoteOutput) (*generation.MediaOutput, error) {
	path := "/e2e/download?id=" + url.QueryEscape(remoteID)
	response, err := driver.do(ctx, connection, http.MethodGet, path, nil)
	if err != nil {
		return nil, err
	}
	if response.StatusCode != http.StatusOK {
		defer response.Body.Close()
		if taskErr := e2eDecodeTaskError(response.Body); taskErr != nil {
			return nil, taskErr
		}
		return nil, e2eHTTPError(response.StatusCode)
	}
	mediaType := e2eContentType(response)
	name := strings.TrimSpace(response.Header.Get("X-Media-Name"))
	if name == "" {
		name = "output" + e2eMIMEExtension(mediaType)
	}
	if mediaType == "" {
		mediaType = "application/octet-stream"
	}
	return &generation.MediaOutput{Body: response.Body, Name: name, MIMEType: mediaType}, nil
}

func (driver *e2eLoopbackDriver) Cancel(ctx context.Context, connection generation.Connection, remoteID string) (generation.CancelResult, error) {
	path := "/e2e/cancel?id=" + url.QueryEscape(remoteID)
	response, err := driver.do(ctx, connection, http.MethodPost, path, nil)
	if err != nil {
		return generation.CancelResult{}, err
	}
	defer response.Body.Close()
	var decoded e2eLoopbackCancelResponse
	decodeErr := json.NewDecoder(response.Body).Decode(&decoded)
	if decodeErr != nil {
		if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
			return generation.CancelResult{}, e2eHTTPError(response.StatusCode)
		}
		return generation.CancelResult{}, fmt.Errorf("e2e loopback: decode cancel response: %w", decodeErr)
	}
	result := generation.CancelResult{
		Accepted: decoded.Accepted,
		Status:   decoded.Status,
		Progress: decoded.Progress,
		Error:    decoded.Error,
	}
	if decoded.Error != nil {
		return result, decoded.Error
	}
	if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
		return result, e2eHTTPError(response.StatusCode)
	}
	return result, nil
}

func (driver *e2eLoopbackDriver) StreamText(ctx context.Context, connection generation.Connection, request generation.ExecutionRequest, onDelta func(string) error) error {
	payload, err := e2eLoopbackPayload(ctx, request)
	if err != nil {
		return err
	}
	response, err := driver.do(ctx, connection, http.MethodPost, "/e2e/stream_text", payload)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
		if taskErr := e2eDecodeTaskError(response.Body); taskErr != nil {
			return taskErr
		}
		return e2eHTTPError(response.StatusCode)
	}
	buffer := make([]byte, 32*1024)
	for {
		read, readErr := response.Body.Read(buffer)
		if read > 0 {
			if err := onDelta(string(buffer[:read])); err != nil {
				return err
			}
		}
		if readErr == io.EOF {
			return nil
		}
		if readErr != nil {
			return readErr
		}
	}
}

func e2eLoopbackPayload(ctx context.Context, request generation.ExecutionRequest) (e2eLoopbackSubmitRequest, error) {
	params := request.Params
	if params == nil {
		params = map[string]string{}
	}
	payload := e2eLoopbackSubmitRequest{
		TaskID: request.TaskID, ProjectID: request.ProjectID, NodeID: request.NodeID,
		NodeKind: request.NodeKind, ProviderID: request.ProviderID, ModelID: request.ModelID,
		InputMode: request.InputMode, Prompt: request.Prompt, Params: params,
		Inputs: make([]e2eLoopbackInput, 0, len(request.Inputs)),
	}
	for _, input := range request.Inputs {
		item := e2eLoopbackInput{
			SlotIndex: input.SlotIndex, Role: input.Role, Kind: input.Kind,
			Name: input.Name, AssetID: input.AssetID, BlobID: input.BlobID, Text: input.Text,
		}
		if input.Kind == generation.NodeKindText {
			item.SizeBytes = int64(len(input.Text))
		} else if input.Open != nil {
			reader, err := input.Open(ctx)
			if err != nil {
				return e2eLoopbackSubmitRequest{}, fmt.Errorf(
					"e2e loopback: open frozen input %q: %w", input.Name, err)
			}
			size, readErr := io.Copy(io.Discard, reader)
			closeErr := reader.Close()
			if readErr != nil {
				return e2eLoopbackSubmitRequest{}, fmt.Errorf(
					"e2e loopback: read frozen input %q: %w", input.Name, readErr)
			}
			if closeErr != nil {
				return e2eLoopbackSubmitRequest{}, fmt.Errorf(
					"e2e loopback: close frozen input %q: %w", input.Name, closeErr)
			}
			item.SizeBytes = size
		}
		payload.Inputs = append(payload.Inputs, item)
	}
	return payload, nil
}

func (driver *e2eLoopbackDriver) endpoint(connection generation.Connection, path string) string {
	base := strings.TrimSpace(os.Getenv(e2eProviderURLEnv))
	if base == "" {
		base = connection.BaseURL
	}
	return strings.TrimRight(base, "/") + path
}

func (driver *e2eLoopbackDriver) do(ctx context.Context, connection generation.Connection, method, path string, payload any) (*http.Response, error) {
	var body io.Reader
	if payload != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			return nil, fmt.Errorf("e2e loopback: encode request: %w", err)
		}
		body = bytes.NewReader(encoded)
	}
	request, err := http.NewRequestWithContext(ctx, method, driver.endpoint(connection, path), body)
	if err != nil {
		return nil, err
	}
	request.Header.Set("Accept", "application/json, image/*, video/*, audio/*")
	if payload != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	return driver.httpClient(connection).Do(request)
}

func (driver *e2eLoopbackDriver) httpClient(connection generation.Connection) *http.Client {
	driver.mu.Lock()
	defer driver.mu.Unlock()
	if client, ok := driver.clients[connection.Client]; ok {
		return client
	}
	var client *http.Client
	if connection.Client == nil {
		client = platform.NewLoopbackHTTPClient(30 * time.Second)
	} else {
		timeout := connection.Client.Timeout
		if timeout <= 0 {
			timeout = 30 * time.Second
		}
		client = &http.Client{
			Transport: platform.WrapLoopbackTransport(connection.Client.Transport),
			Timeout:   timeout,
			CheckRedirect: func(request *http.Request, via []*http.Request) error {
				if len(via) >= 10 {
					return errors.New("e2e loopback: stopped after 10 redirects")
				}
				if !platform.IsLoopbackURL(request.URL.String()) {
					return platform.ErrLoopbackOnly
				}
				return nil
			},
		}
	}
	if driver.clients == nil {
		driver.clients = map[*http.Client]*http.Client{}
	}
	driver.clients[connection.Client] = client
	return client
}

func e2eContentType(response *http.Response) string {
	value := response.Header.Get("Content-Type")
	if parsed, _, err := mime.ParseMediaType(value); err == nil {
		return parsed
	}
	return strings.TrimSpace(strings.Split(value, ";")[0])
}

func e2eIsMediaType(mediaType string) bool {
	return strings.HasPrefix(mediaType, "image/") ||
		strings.HasPrefix(mediaType, "video/") ||
		strings.HasPrefix(mediaType, "audio/")
}

func e2eMIMEExtension(mediaType string) string {
	switch strings.ToLower(mediaType) {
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
	case "video/webm":
		return ".webm"
	case "audio/mpeg", "audio/mp3":
		return ".mp3"
	case "audio/wav", "audio/x-wav":
		return ".wav"
	case "audio/flac":
		return ".flac"
	}
	parsed, _, err := mime.ParseMediaType(mediaType)
	if err == nil && parsed != "" {
		subtype := parsed
		if index := strings.Index(subtype, "/"); index >= 0 {
			subtype = subtype[index+1:]
		}
		if index := strings.Index(subtype, "+"); index >= 0 {
			subtype = subtype[:index]
		}
		if subtype != "octet-stream" {
			return "." + subtype
		}
	}
	return ".bin"
}

func e2eDecodeTaskError(reader io.Reader) *generation.TaskError {
	raw, err := io.ReadAll(io.LimitReader(reader, 1<<20))
	if err != nil || len(raw) == 0 {
		return nil
	}
	var envelope struct {
		Error *generation.TaskError `json:"error"`
	}
	if err := json.Unmarshal(raw, &envelope); err == nil && envelope.Error != nil {
		return envelope.Error
	}
	var direct generation.TaskError
	if err := json.Unmarshal(raw, &direct); err == nil && (direct.Code != "" || direct.Message != "") {
		return &direct
	}
	return nil
}

func e2eHTTPError(status int) *generation.TaskError {
	return &generation.TaskError{
		Code:      fmt.Sprintf("http_%d", status),
		Message:   fmt.Sprintf("回环测试服务返回 HTTP %d", status),
		Retryable: status >= http.StatusInternalServerError || status == http.StatusTooManyRequests,
	}
}
