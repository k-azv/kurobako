package generation

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/platform"
)

func TestMiniMaxVideoAll20PresetModelsRegistered(test *testing.T) {
	service := New(nil, nil, "")
	if err := RegisterMiniMaxMediaDrivers(service); err != nil {
		test.Fatalf("RegisterMiniMaxMediaDrivers: %v", err)
	}
	wantModels := []string{
		"MiniMax-H3", "MiniMax-H3-Max", "MiniMax-H3-Lite", "MiniMax-H3-Highspeed",
		"MiniMax-Hailuo-02", "MiniMax-Hailuo-2.3", "MiniMax-Hailuo-2.3-Fast",
		"MiniMax-H3-Image", "image-01", "image-01-live",
		"speech-2.8-turbo", "speech-2.8-hd", "speech-2.6-turbo", "speech-2.6-hd", "speech-02-turbo", "speech-02-hd",
		"music-3.0", "music-2.6", "music-2.5", "music-2.0",
	}
	provider := Provider{ID: "p1", Track: TrackMedia, PresetID: PresetMiniMax, SiteID: "cn"}
	for _, modelID := range wantModels {
		if _, ok := service.tasks.driverFor(provider, NodeKindVideo, modelID); !ok {
			if _, okImage := service.tasks.driverFor(provider, NodeKindImage, modelID); !okImage {
				if _, okAudio := service.tasks.driverFor(provider, NodeKindAudio, modelID); !okAudio {
					test.Fatalf("model %q not registered", modelID)
				}
			}
		}
	}
	if got := len(service.tasks.mediaDrivers); got != 20 {
		test.Fatalf("registered media drivers = %d, want 20", got)
	}
}

func TestRegisterMiniMaxMediaDriversStopsAtFirstConflictAndKeepsPrefix(test *testing.T) {
	service := New(nil, nil, "")
	conflicts := []string{"speech-2.8-turbo", "music-3.0"}
	for _, modelID := range conflicts {
		if err := service.RegisterMediaDriver(PresetMiniMax, modelID, miniMaxTTSDriver{}); err != nil {
			test.Fatal(err)
		}
	}

	err := RegisterMiniMaxMediaDrivers(service)
	if !errors.Is(err, ErrDriverConflict) {
		test.Fatalf("registration error = %v, want ErrDriverConflict", err)
	}
	if !strings.Contains(err.Error(), conflicts[0]) || strings.Contains(err.Error(), conflicts[1]) {
		test.Fatalf("first conflict error = %q, want only %q", err, conflicts[0])
	}

	provider := Provider{ID: "p1", Track: TrackMedia, PresetID: PresetMiniMax, SiteID: "cn"}
	for _, modelID := range []string{"image-01", "image-01-live", "MiniMax-H3-Image"} {
		if _, ok := service.tasks.driverFor(provider, NodeKindImage, modelID); !ok {
			test.Fatalf("registered prefix model %q was not preserved", modelID)
		}
	}
	if _, ok := service.tasks.driverFor(provider, NodeKindAudio, "speech-2.8-hd"); ok {
		test.Fatal("registration continued past the first conflict")
	}
}

func TestMiniMaxV1AndV2VideoDownloadRecoveryWithNilOutput(test *testing.T) {
	var v1State atomic.Value
	v1State.Store("completed")
	var v2State atomic.Value
	v2State.Store("completed")

	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/v1/query/video_generation":
			writer.Header().Set("Content-Type", "application/json")
			switch v1State.Load().(string) {
			case "completed":
				_, _ = io.WriteString(writer, `{"task_id":"v1-task","status":"Success","file_id":9007199254740993888,"base_resp":{"status_code":0,"status_msg":"success"}}`)
			case "expired":
				writer.WriteHeader(http.StatusNotFound)
				_, _ = io.WriteString(writer, `{"base_resp":{"status_code":2013,"status_msg":"invalid task_id"}}`)
			case "pending":
				_, _ = io.WriteString(writer, `{"task_id":"v1-task","status":"Processing","base_resp":{"status_code":0,"status_msg":"success"}}`)
			case "transient":
				writer.WriteHeader(http.StatusServiceUnavailable)
				_, _ = io.WriteString(writer, `service unavailable`)
			}
		case "/v1/files/retrieve":
			if request.URL.Query().Get("file_id") != "9007199254740993888" {
				writer.WriteHeader(http.StatusBadRequest)
				return
			}
			writer.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(writer).Encode(map[string]any{
				"file":      map[string]any{"download_url": server.URL + "/media/v1.mp4"},
				"base_resp": map[string]any{"status_code": 0, "status_msg": "success"},
			})
		case "/v2/query/video_generation/v2-task":
			writer.Header().Set("Content-Type", "application/json")
			switch v2State.Load().(string) {
			case "completed":
				_ = json.NewEncoder(writer).Encode(map[string]any{
					"task": map[string]any{
						"task_id": "v2-task",
						"status":  "succeeded",
						"content": map[string]any{"url": server.URL + "/media/v2.mp4"},
					},
				})
			case "expired":
				_, _ = io.WriteString(writer, `{"error":{"message":"invalid task_id","code":"invalid_task_id"}}`)
			case "cancelled":
				_, _ = io.WriteString(writer, `{"task_id":"v2-task","status":"cancelled"}`)
			case "running":
				_, _ = io.WriteString(writer, `{"task_id":"v2-task","status":"running"}`)
			}
		case "/media/v1.mp4", "/media/v2.mp4":
			writer.Header().Set("Content-Type", "video/mp4")
			_, _ = io.WriteString(writer, "MP4BYTES")
		default:
			http.NotFound(writer, request)
		}
	}))
	defer server.Close()

	conn := Connection{
		BaseURL: server.URL,
		APIKey:  "recovery-key",
		Client:  platform.NewLoopbackHTTPClient(5 * time.Second),
	}
	ctx := context.Background()

	// V1 recovery with nil output -> refreshes file_id and streams MP4
	v1Driver := miniMaxV1VideoDriver{}
	out1, err := v1Driver.Download(ctx, conn, "v1-task", nil)
	if err != nil {
		test.Fatalf("v1 nil output download failed: %v", err)
	}
	data1, _ := io.ReadAll(out1.Body)
	_ = out1.Body.Close()
	if string(data1) != "MP4BYTES" {
		test.Fatalf("v1 body = %q", string(data1))
	}

	// V1 recovery when pending or 503 -> retryable TaskError
	for _, state := range []string{"pending", "transient"} {
		v1State.Store(state)
		out, err := v1Driver.Download(ctx, conn, "v1-task", nil)
		if err == nil {
			closeMediaOutput(out)
			test.Fatalf("v1 state %s expected error", state)
		}
		var taskErr *TaskError
		if !errors.As(err, &taskErr) || !taskErr.Retryable {
			test.Fatalf("v1 state %s err = %#v, want retryable TaskError", state, err)
		}
	}

	// V1 recovery when expired -> non-retryable TaskError
	v1State.Store("expired")
	if out, err := v1Driver.Download(ctx, conn, "v1-task", nil); err == nil {
		closeMediaOutput(out)
		test.Fatal("v1 expired expected error")
	} else {
		var taskErr *TaskError
		if !errors.As(err, &taskErr) || taskErr.Retryable || !strings.Contains(taskErr.Message, "7 天") {
			test.Fatalf("v1 expired err = %#v", err)
		}
	}

	// V2 recovery with nil output -> refreshes content.url and streams MP4
	v2Driver := miniMaxH3VideoDriver{}
	out2, err := v2Driver.Download(ctx, conn, "v2-task", nil)
	if err != nil {
		test.Fatalf("v2 nil output download failed: %v", err)
	}
	data2, _ := io.ReadAll(out2.Body)
	_ = out2.Body.Close()
	if string(data2) != "MP4BYTES" {
		test.Fatalf("v2 body = %q", string(data2))
	}

	// V2 recovery when running -> retryable TaskError
	v2State.Store("running")
	if out, err := v2Driver.Download(ctx, conn, "v2-task", nil); err == nil {
		closeMediaOutput(out)
		test.Fatal("v2 running expected error")
	} else {
		var taskErr *TaskError
		if !errors.As(err, &taskErr) || !taskErr.Retryable {
			test.Fatalf("v2 running err = %#v", err)
		}
	}

	// V2 recovery when expired or cancelled -> non-retryable TaskError
	for _, state := range []string{"expired", "cancelled"} {
		v2State.Store(state)
		if out, err := v2Driver.Download(ctx, conn, "v2-task", nil); err == nil {
			closeMediaOutput(out)
			test.Fatalf("v2 %s expected error", state)
		} else {
			var taskErr *TaskError
			if !errors.As(err, &taskErr) || taskErr.Retryable {
				test.Fatalf("v2 %s err = %#v, want non-retryable TaskError", state, err)
			}
		}
	}
}

func TestMiniMaxV2CancelDeletedAndConflictBranches(test *testing.T) {
	var deleteMode atomic.Value
	deleteMode.Store("deleted")
	var queryStatus atomic.Value
	queryStatus.Store("queued")
	var deleteCalls atomic.Int64

	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "application/json")
		switch {
		case request.Method == http.MethodGet && request.URL.Path == "/v2/query/video_generation/t-cancel":
			_ = json.NewEncoder(writer).Encode(map[string]any{
				"task_id": "t-cancel",
				"status":  queryStatus.Load().(string),
			})
		case request.Method == http.MethodDelete && request.URL.Path == "/v2/video_generation/t-cancel":
			deleteCalls.Add(1)
			switch deleteMode.Load().(string) {
			case "deleted":
				_, _ = io.WriteString(writer, `{"task_id":"t-cancel","status":"deleted","action":"deleted"}`)
			case "conflict_running":
				queryStatus.Store("running")
				writer.WriteHeader(http.StatusConflict)
				_, _ = io.WriteString(writer, `{"error":{"message":"cannot cancel running task"}}`)
			case "server_503":
				writer.WriteHeader(http.StatusServiceUnavailable)
				_, _ = io.WriteString(writer, `unavailable`)
			}
		default:
			http.NotFound(writer, request)
		}
	}))
	defer server.Close()

	conn := Connection{
		BaseURL: server.URL,
		APIKey:  "cancel-key",
		Client:  platform.NewLoopbackHTTPClient(5 * time.Second),
	}
	driver := miniMaxH3VideoDriver{}
	ctx := context.Background()

	// 1. HTTP 200 action=deleted -> Accepted: false, RemoteStatusNotFound
	resDeleted, err := driver.Cancel(ctx, conn, "t-cancel")
	if err != nil || resDeleted.Accepted || resDeleted.Status != RemoteStatusNotFound || resDeleted.Error == nil || resDeleted.Error.Retryable {
		test.Fatalf("deleted cancel = %#v, err=%v", resDeleted, err)
	}

	// 2. HTTP 409 -> re-queries GetTask and returns latest running status
	deleteMode.Store("conflict_running")
	resConflict, err := driver.Cancel(ctx, conn, "t-cancel")
	if err != nil || resConflict.Accepted || resConflict.Status != RemoteStatusRunning {
		test.Fatalf("conflict cancel = %#v, err=%v", resConflict, err)
	}

	// 3. HTTP 503 -> returns error so engine lands uncertain
	queryStatus.Store("queued")
	deleteMode.Store("server_503")
	if _, err := driver.Cancel(ctx, conn, "t-cancel"); err == nil {
		test.Fatal("expected 503 cancel to return error")
	}

	if deleteCalls.Load() != 3 {
		test.Fatalf("deleteCalls = %d, want 3", deleteCalls.Load())
	}
}

func TestMiniMaxV2SubmitPreUploadLimits(test *testing.T) {
	var uploadHits atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		uploadHits.Add(1)
		http.NotFound(writer, request)
	}))
	defer server.Close()

	conn := Connection{
		BaseURL: server.URL,
		APIKey:  "limit-key",
		ModelID: "MiniMax-H3",
		Client:  platform.NewLoopbackHTTPClient(5 * time.Second),
	}
	driver := miniMaxH3VideoDriver{}

	makeInput := func(kind string) ExecutionInput {
		return ExecutionInput{
			Kind: kind,
			Role: "reference",
			Name: "sample",
			Open: func(context.Context) (io.ReadCloser, error) {
				return io.NopCloser(bytes.NewReader([]byte("dummy"))), nil
			},
		}
	}

	// 10 images (> 9)
	var tenImages []ExecutionInput
	for range 10 {
		tenImages = append(tenImages, makeInput(NodeKindImage))
	}
	if _, err := driver.Submit(context.Background(), conn, ExecutionRequest{
		ModelID: "MiniMax-H3", InputMode: "omni-reference", Prompt: "test",
		Params: map[string]string{"duration": "5", "resolution": "768P", "aspect_ratio": "16:9"},
		Inputs: tenImages,
	}); err == nil {
		test.Fatal("expected >9 images rejection")
	}

	// 8 images + 3 videos + 2 audio = 13 total (> 12)
	var mixed []ExecutionInput
	for range 8 {
		mixed = append(mixed, makeInput(NodeKindImage))
	}
	for range 3 {
		mixed = append(mixed, makeInput(NodeKindVideo))
	}
	for range 2 {
		mixed = append(mixed, makeInput(NodeKindAudio))
	}
	if _, err := driver.Submit(context.Background(), conn, ExecutionRequest{
		ModelID: "MiniMax-H3", InputMode: "omni-reference", Prompt: "test",
		Params: map[string]string{"duration": "5", "resolution": "768P", "aspect_ratio": "16:9"},
		Inputs: mixed,
	}); err == nil {
		test.Fatal("expected >12 mixed media rejection")
	}

	// omni-reference with only text and adaptive ratio -> rejected before upload
	if _, err := driver.Submit(context.Background(), conn, ExecutionRequest{
		ModelID: "MiniMax-H3", InputMode: "omni-reference", Prompt: "test",
		Params: map[string]string{"duration": "5", "resolution": "768P", "aspect_ratio": "adaptive"},
		Inputs: []ExecutionInput{{Kind: NodeKindText, Role: "reference", Text: "extra"}},
	}); err == nil {
		test.Fatal("expected text-only omni-reference with adaptive ratio rejection")
	}

	if uploadHits.Load() != 0 {
		test.Fatalf("pre-upload validation hit server %d times", uploadHits.Load())
	}
}
