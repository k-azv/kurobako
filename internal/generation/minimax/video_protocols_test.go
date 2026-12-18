package minimax_test

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
)

func TestVideoV1SubmitPollAndStreamingDownload(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	reg := newMiniMaxRegistry(t, t.TempDir(), nil)
	resolved := resolveMedia(t, reg, "model/minimax/MiniMax-Hailuo-02")
	server, log := newRecordingServer(t, func(writer http.ResponseWriter, request *http.Request, _ []byte) {
		switch request.URL.Path {
		case "/v1/video_generation":
			writer.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(writer, `{"task_id":9007199254740993123}`)
		case "/v1/query/video_generation":
			writer.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(writer, `{"task_id":9007199254740993123,"status":"success","file_id":9007199254740993999}`)
		case "/v1/files/retrieve":
			writer.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(writer, `{"file":{"download_url":"http://`+request.Host+`/media/video.mp4"}}`)
		case "/media/video.mp4":
			writer.Header().Set("Content-Type", "video/mp4")
			_, _ = io.WriteString(writer, "VIDEO")
		default:
			writer.WriteHeader(http.StatusNotFound)
		}
	})
	conn := testConnection(server.URL, "video-key")

	prompt := []asset.ArchivedPromptToken{asset.NewArchivedTextToken("animate")}
	params := map[string]string{"duration": "10", "resolution": "768P", "prompt_optimizer": "true"}
	outcome, err := resolved.Protocol.Submit(ctx, conn, generation.SubmitRequest{
		ModelID: "MiniMax-Hailuo-02", InputMode: "first-last-frame", Prompt: prompt,
		Params: generation.NewParamReader(resolved.Capabilities, "first-last-frame", params),
		Inputs: []generation.MediaInput{imageMediaInput(0, "first_frame"), imageMediaInput(1, "last_frame")},
	})
	if err != nil || outcome.Remote == nil || outcome.Remote.ID != "9007199254740993123" {
		t.Fatalf("submit outcome=%+v err=%v", outcome, err)
	}
	submitRequest := log.snapshot()[0]
	if submitRequest.Method != http.MethodPost || submitRequest.Path != "/v1/video_generation" {
		t.Fatalf("submit request = %+v", submitRequest)
	}
	root := decodeJSONMap(t, submitRequest.Body)
	if root["model"] != "MiniMax-Hailuo-02" || root["prompt"] != "animate" || root["prompt_optimizer"] != true ||
		root["resolution"] != "768P" || !jsonNumberEquals(root["duration"], "10") {
		t.Fatalf("submit payload = %#v", root)
	}
	firstFrame, _ := root["first_frame_image"].(string)
	lastFrame, _ := root["last_frame_image"].(string)
	if !strings.HasPrefix(firstFrame, "data:image/png;base64,") || !strings.HasPrefix(lastFrame, "data:image/png;base64,") {
		t.Fatalf("frame payloads first=%q last=%q", firstFrame, lastFrame)
	}
	if jsonKeyExists(submitRequest.Body, "fast_pretreatment") {
		t.Fatalf("v1 payload must not contain fast_pretreatment: %s", submitRequest.Body)
	}

	beforeMissing := log.count()
	_, err = resolved.Protocol.Submit(ctx, conn, generation.SubmitRequest{
		ModelID: "MiniMax-Hailuo-02", InputMode: "first-frame", Prompt: prompt,
		Params: generation.NewParamReader(resolved.Capabilities, "first-frame", nil),
	})
	var taskErr *generation.TaskError
	if !errors.As(err, &taskErr) || taskErr.Code != "video_first_frame_missing" ||
		taskErr.Disposition != generation.FailureNotSent || log.count() != beforeMissing {
		t.Fatalf("missing first frame err=%#v count=%d", err, log.count())
	}

	poller := resolved.Protocol.(generation.AsyncPoller)
	pollResult, err := poller.Poll(ctx, conn, generation.RemoteHandle{ID: "9007199254740993123"})
	if err != nil || pollResult.Status != generation.RemoteStatusCompleted ||
		pollResult.UpdatedMeta["file_id"] != "9007199254740993999" {
		t.Fatalf("poll result=%+v err=%v", pollResult, err)
	}
	queryRequests := log.snapshot()
	queryRequest := queryRequests[len(queryRequests)-1]
	if !strings.Contains(queryRequest.URI, "task_id=9007199254740993123") {
		t.Fatalf("query URI = %q", queryRequest.URI)
	}

	stream, err := poller.Download(ctx, conn, generation.RemoteHandle{ID: "9007199254740993123"})
	if err != nil || stream == nil || stream.Name != "video.mp4" || stream.MIMEType != "video/mp4" {
		t.Fatalf("download stream=%+v err=%v", stream, err)
	}
	body, _ := io.ReadAll(stream.Body)
	_ = stream.Body.Close()
	if string(body) != "VIDEO" {
		t.Fatalf("downloaded body = %q", body)
	}
	retrieveRequests := log.snapshot()
	for _, request := range retrieveRequests {
		if request.Path == "/v1/files/retrieve" && !strings.Contains(request.URI, "file_id=9007199254740993999") {
			t.Fatalf("retrieve URI = %q", request.URI)
		}
	}

	t.Run("download polls when meta missing", func(t *testing.T) {
		server, localLog := newRecordingServer(t, func(writer http.ResponseWriter, request *http.Request, _ []byte) {
			switch request.URL.Path {
			case "/v1/query/video_generation":
				writer.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(writer, `{"status":"success","file_id":"f-1"}`)
			case "/v1/files/retrieve":
				writer.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(writer, `{"file":{"download_url":"http://`+request.Host+`/media/v.mp4"}}`)
			case "/media/v.mp4":
				writer.Header().Set("Content-Type", "video/mp4")
				_, _ = io.WriteString(writer, "V2")
			default:
				writer.WriteHeader(http.StatusNotFound)
			}
		})
		stream, err := poller.Download(ctx, testConnection(server.URL, "key"), generation.RemoteHandle{ID: "t-2"})
		if err != nil {
			t.Fatalf("download with poll: %v", err)
		}
		data, _ := io.ReadAll(stream.Body)
		_ = stream.Body.Close()
		if string(data) != "V2" || localLog.count() != 3 {
			t.Fatalf("data=%q requests=%d", data, localLog.count())
		}
	})

	t.Run("retrieve_content fallback streams binary", func(t *testing.T) {
		server, _ := newRecordingServer(t, func(writer http.ResponseWriter, request *http.Request, _ []byte) {
			switch request.URL.Path {
			case "/v1/files/retrieve":
				writer.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(writer, `{"file":{"download_url":""}}`)
			case "/v1/files/retrieve_content":
				writer.Header().Set("Content-Type", "video/mp4")
				_, _ = io.WriteString(writer, "BIN")
			default:
				writer.WriteHeader(http.StatusNotFound)
			}
		})
		stream, err := poller.Download(ctx, testConnection(server.URL, "key"), generation.RemoteHandle{ID: "t-3", Meta: map[string]string{"file_id": "f-2"}})
		if err != nil {
			t.Fatalf("fallback download: %v", err)
		}
		data, _ := io.ReadAll(stream.Body)
		_ = stream.Body.Close()
		if string(data) != "BIN" || stream.Name != "media" || stream.MIMEType != "video/mp4" {
			t.Fatalf("fallback stream name=%q mime=%q data=%q", stream.Name, stream.MIMEType, data)
		}
	})

	t.Run("download 410 marks direct url expired", func(t *testing.T) {
		server, _ := newRecordingServer(t, func(writer http.ResponseWriter, request *http.Request, _ []byte) {
			switch request.URL.Path {
			case "/v1/files/retrieve":
				writer.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(writer, `{"file":{"download_url":"http://`+request.Host+`/expired.mp4"}}`)
			default:
				writer.WriteHeader(http.StatusGone)
			}
		})
		_, err := poller.Download(ctx, testConnection(server.URL, "key"), generation.RemoteHandle{ID: "t-4", Meta: map[string]string{"file_id": "f-3"}})
		var taskErr *generation.TaskError
		if !errors.As(err, &taskErr) || taskErr.Code != "direct_output_url_expired" ||
			taskErr.Disposition != generation.FailureDirectURLExpired || taskErr.Retryable {
			t.Fatalf("expired download err=%#v", err)
		}
	})
}

func TestVideoV2SubmitPayloadsAndBase64Fallback(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	reg := newMiniMaxRegistry(t, t.TempDir(), nil)
	server, log := newRecordingServer(t, func(writer http.ResponseWriter, _ *http.Request, _ []byte) {
		writeJSON(writer, `{"task_id":"task-v2-1","base_resp":{"status_code":0,"status_msg":"success"}}`)
	})
	conn := testConnection(server.URL, "video-key")

	maxResolved := resolveMedia(t, reg, "model/minimax/MiniMax-H3-Max")
	expansionModes := []string{"disabled", "balanced", "quality"}
	for _, expansionMode := range expansionModes {
		outcome, err := maxResolved.Protocol.Submit(ctx, conn, generation.SubmitRequest{
			ModelID: "MiniMax-H3-Max", InputMode: "omni-reference",
			Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("describe "), asset.NewArchivedRefToken(0, "")},
			Params: generation.NewParamReader(maxResolved.Capabilities, "omni-reference", map[string]string{
				"prompt_expansion_mode": expansionMode, "duration": "10", "resolution": "1080P", "aspect_ratio": "adaptive",
			}),
			Inputs: []generation.MediaInput{{
				SlotIndex: 0, Role: "reference", Kind: generation.NodeKindImage, Name: "ref.png",
				UploadedRef: "mm_file://9007199254740993123",
			}},
		})
		if err != nil || outcome.Remote == nil || outcome.Remote.ID != "task-v2-1" {
			t.Fatalf("H3-Max submit outcome=%+v err=%v", outcome, err)
		}
		requests := log.snapshot()
		last := requests[len(requests)-1]
		if last.Path != "/v2/video_generation" {
			t.Fatalf("submit path = %q", last.Path)
		}
		root := decodeJSONMap(t, last.Body)
		if root["model"] != "MiniMax-H3-Max" || root["resolution"] != "1080P" || !jsonNumberEquals(root["duration"], "10") ||
			root["ratio"] != "adaptive" {
			t.Fatalf("H3-Max payload = %#v", root)
		}
		extra := nestedObject(t, root, "extra")
		if extra["prompt_expansion_mode"] != expansionMode {
			t.Fatalf("extra = %#v", extra)
		}
		if jsonKeyExists(last.Body, "prompt_optimizer") || jsonKeyExists(last.Body, "fast_pretreatment") {
			t.Fatalf("H3-Max payload must not contain legacy params: %s", last.Body)
		}
		content := nestedSlice(t, root, "content")
		if len(content) != 2 {
			t.Fatalf("content = %#v", content)
		}
		textItem, _ := content[0].(map[string]any)
		imageItem, _ := content[1].(map[string]any)
		imageRef, _ := imageItem["image_url"].(map[string]any)
		if textItem["type"] != "text" || textItem["text"] != "describe <Picture 1>" ||
			imageItem["type"] != "image_url" || imageItem["role"] != "reference_image" ||
			imageRef["url"] != "mm_file://9007199254740993123" {
			t.Fatalf("content = %#v", content)
		}
	}

	h3Resolved := resolveMedia(t, reg, "model/minimax/MiniMax-H3")
	outcome, err := h3Resolved.Protocol.Submit(ctx, conn, generation.SubmitRequest{
		ModelID: "MiniMax-H3", InputMode: "omni-reference",
		Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("fallback")},
		Params: generation.NewParamReader(h3Resolved.Capabilities, "omni-reference", nil),
		Inputs: []generation.MediaInput{imageMediaInput(0, "reference")},
	})
	if err != nil || outcome.Remote == nil {
		t.Fatalf("H3 base64 submit outcome=%+v err=%v", outcome, err)
	}
	fallbackBody := log.snapshot()[log.count()-1].Body
	fallbackRoot := decodeJSONMap(t, fallbackBody)
	fallbackContent := nestedSlice(t, fallbackRoot, "content")
	if len(fallbackContent) != 2 {
		t.Fatalf("fallback content = %#v", fallbackContent)
	}
	fallbackImage, _ := fallbackContent[1].(map[string]any)
	fallbackRef, _ := fallbackImage["image_url"].(map[string]any)
	fallbackURL, _ := fallbackRef["url"].(string)
	if !strings.HasPrefix(fallbackURL, "data:image/png;base64,") {
		t.Fatalf("fallback image url = %q", fallbackURL)
	}
	if jsonKeyExists(fallbackBody, "prompt_expansion_mode") || jsonKeyExists(fallbackBody, "extra") || jsonKeyExists(fallbackBody, "prompt_optimizer") {
		t.Fatalf("H3 payload must not contain expansion or legacy params: %s", fallbackBody)
	}
}

func TestVideoV2Base64PayloadLimitRejectsBeforeSending(t *testing.T) {
	t.Parallel()
	resolved := resolveMedia(t, newMiniMaxRegistry(t, t.TempDir(), nil), "model/minimax/MiniMax-H3")
	server, log := newRecordingServer(t, func(writer http.ResponseWriter, _ *http.Request, _ []byte) {
		writeJSON(writer, `{"task_id":"should-not-happen"}`)
	})
	large := make([]byte, 25<<20)
	copy(large, samplePNGBytes)
	inputs := []generation.MediaInput{
		{SlotIndex: 0, Role: "reference", Kind: generation.NodeKindImage, Name: "a.png", Open: func(context.Context) (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(large)), nil }},
		{SlotIndex: 1, Role: "reference", Kind: generation.NodeKindImage, Name: "b.png", Open: func(context.Context) (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(large)), nil }},
	}
	_, err := resolved.Protocol.Submit(context.Background(), testConnection(server.URL, "key"), generation.SubmitRequest{
		ModelID: "MiniMax-H3", InputMode: "omni-reference",
		Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("too big")},
		Params: generation.NewParamReader(resolved.Capabilities, "omni-reference", nil),
		Inputs: inputs,
	})
	var taskErr *generation.TaskError
	if !errors.As(err, &taskErr) || taskErr.Code != "payload_too_large" ||
		taskErr.Disposition != generation.FailureNotSent || log.count() != 0 {
		t.Fatalf("payload limit err=%#v requests=%d", err, log.count())
	}
}

func TestVideoV2PollDownloadAndCredentialScope(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	reg := newMiniMaxRegistry(t, t.TempDir(), nil)
	resolved := resolveMedia(t, reg, "model/minimax/MiniMax-H3")
	poller := resolved.Protocol.(generation.AsyncPoller)

	server, log := newRecordingServer(t, func(writer http.ResponseWriter, request *http.Request, _ []byte) {
		switch request.URL.Path {
		case "/v2/query/video_generation/task-1":
			writer.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(writer, `{"task": {"task_id":"task-1","status":"succeeded","progress":50,"content":{"url":"http://`+request.Host+`/media/out.mp4"}}}`)
		case "/media/out.mp4":
			writer.Header().Set("Content-Type", "video/mp4")
			_, _ = io.WriteString(writer, "VIDEODATA")
		case "/media/expired.mp4":
			writer.WriteHeader(http.StatusGone)
		default:
			writer.WriteHeader(http.StatusNotFound)
		}
	})
	conn := testConnection(server.URL, "poll-key")
	result, err := poller.Poll(ctx, conn, generation.RemoteHandle{ID: "task-1"})
	expectedURL := server.URL + "/media/out.mp4"
	if err != nil || result.Status != generation.RemoteStatusCompleted || result.Progress != 0.5 ||
		result.UpdatedMeta["url"] != expectedURL {
		t.Fatalf("poll result=%+v err=%v", result, err)
	}
	stream, err := poller.Download(ctx, conn, generation.RemoteHandle{ID: "task-1", Meta: result.UpdatedMeta})
	if err != nil || stream.Name != "out.mp4" || stream.MIMEType != "video/mp4" {
		t.Fatalf("download stream=%+v err=%v", stream, err)
	}
	body, _ := io.ReadAll(stream.Body)
	_ = stream.Body.Close()
	if string(body) != "VIDEODATA" {
		t.Fatalf("downloaded body = %q", body)
	}
	if log.count() != 2 {
		t.Fatalf("expected poll and direct media download without re-poll, requests=%d", log.count())
	}

	_, err = poller.Download(ctx, conn, generation.RemoteHandle{ID: "task-1", Meta: map[string]string{"url": server.URL + "/media/expired.mp4"}})
	var taskErr *generation.TaskError
	if !errors.As(err, &taskErr) || taskErr.Code != "direct_output_url_expired" ||
		taskErr.Disposition != generation.FailureDirectURLExpired {
		t.Fatalf("expired media download err=%#v", err)
	}

	crossOrigin, crossLog := newRecordingServer(t, func(writer http.ResponseWriter, _ *http.Request, _ []byte) {
		writer.Header().Set("Content-Type", "video/mp4")
		_, _ = io.WriteString(writer, "CDN")
	})
	cdnStream, err := poller.Download(ctx, conn, generation.RemoteHandle{ID: "task-1", Meta: map[string]string{"url": crossOrigin.URL + "/cdn.mp4"}})
	if err != nil {
		t.Fatalf("cross-origin download: %v", err)
	}
	cdnBody, _ := io.ReadAll(cdnStream.Body)
	_ = cdnStream.Body.Close()
	if string(cdnBody) != "CDN" {
		t.Fatalf("cdn body = %q", cdnBody)
	}
	for _, request := range crossLog.snapshot() {
		for _, name := range []string{"Authorization", "X-Api-Key", "X-Goog-Api-Key", "Cookie", "Proxy-Authorization"} {
			if request.Header.Get(name) != "" {
				t.Fatalf("cross-origin download leaked header %s: %q", name, request.Header.Get(name))
			}
		}
	}
}

func TestVideoV2CancelPrePollStates(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	reg := newMiniMaxRegistry(t, t.TempDir(), nil)
	protocol := resolveMedia(t, reg, "model/minimax/MiniMax-H3").Protocol
	canceller := protocol.(generation.TaskCanceller)
	if canceller.CancelCapability() != generation.CancelCapabilityQueuedOnly {
		t.Fatalf("cancel capability = %s", canceller.CancelCapability())
	}
	cases := []struct {
		name           string
		status         int
		body           string
		wantOutcome    generation.CancelOutcome
		wantStatus     generation.RemoteStatus
		wantErrorCode  string
		wantUpdatedURL bool
	}{
		{
			name: "completed", status: http.StatusOK,
			body:           `{"status":"succeeded","content":{"url":"https://cdn.example/v.mp4"}}`,
			wantOutcome:    generation.CancelOutcomeAlreadyCompleted,
			wantStatus:     generation.RemoteStatusCompleted,
			wantUpdatedURL: true,
		},
		{
			name: "cancelled", status: http.StatusOK, body: `{"status":"cancelled"}`,
			wantOutcome: generation.CancelOutcomeCancelled, wantStatus: generation.RemoteStatusCancelled,
		},
		{
			name: "running", status: http.StatusOK, body: `{"status":"running"}`,
			wantOutcome: generation.CancelOutcomeUnsupportedInState, wantStatus: generation.RemoteStatusRunning,
		},
		{
			name: "failed", status: http.StatusOK, body: `{"status":"failed","error":{"message":"boom"}}`,
			wantOutcome: generation.CancelOutcomeUnsupportedInState, wantStatus: generation.RemoteStatusFailed,
			wantErrorCode: "remote_business_error_detail",
		},
		{
			name: "not found", status: http.StatusNotFound, body: `not found`,
			wantOutcome: generation.CancelOutcomeUnsupportedInState, wantStatus: generation.RemoteStatusNotFound,
			wantErrorCode: "task_expired_or_not_found",
		},
	}
	for _, tc := range cases {
		server, log := newRecordingServer(t, func(writer http.ResponseWriter, _ *http.Request, _ []byte) {
			writer.Header().Set("Content-Type", "application/json")
			writer.WriteHeader(tc.status)
			_, _ = io.WriteString(writer, tc.body)
		})
		response, err := canceller.Cancel(ctx, testConnection(server.URL, "key"), generation.RemoteHandle{ID: "task-1"})
		if err != nil || response.Outcome != tc.wantOutcome || response.RemoteStatus != tc.wantStatus {
			t.Fatalf("%s: response=%+v err=%v", tc.name, response, err)
		}
		if tc.wantErrorCode != "" && (response.Error == nil || response.Error.Code != tc.wantErrorCode) {
			t.Fatalf("%s: error=%#v", tc.name, response.Error)
		}
		if tc.wantUpdatedURL && response.UpdatedMeta["url"] != "https://cdn.example/v.mp4" {
			t.Fatalf("%s: updated meta=%+v", tc.name, response.UpdatedMeta)
		}
		requests := log.snapshot()
		if len(requests) != 1 || requests[0].Method != http.MethodGet {
			t.Fatalf("%s: unexpected requests=%+v", tc.name, requests)
		}
	}
}

func TestVideoV2CancelDeleteResponses(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	reg := newMiniMaxRegistry(t, t.TempDir(), nil)
	canceller := resolveMedia(t, reg, "model/minimax/MiniMax-H3").Protocol.(generation.TaskCanceller)
	cases := []struct {
		name          string
		deleteStatus  int
		deleteBody    string
		repollStatus  string
		wantOutcome   generation.CancelOutcome
		wantStatus    generation.RemoteStatus
		wantErrorCode string
		wantRequests  int
	}{
		{
			name: "cancelled", deleteStatus: http.StatusOK, deleteBody: `{"status":"cancelled"}`,
			wantOutcome: generation.CancelOutcomeCancelled, wantStatus: generation.RemoteStatusCancelled, wantRequests: 2,
		},
		{
			name: "deleted", deleteStatus: http.StatusOK, deleteBody: `{"status":"deleted"}`,
			wantOutcome: generation.CancelOutcomeUnsupportedInState, wantStatus: generation.RemoteStatusNotFound,
			wantErrorCode: "remote_deleted", wantRequests: 2,
		},
		{
			name: "running", deleteStatus: http.StatusOK, deleteBody: `{"status":"running"}`,
			wantOutcome: generation.CancelOutcomeUnsupportedInState, wantStatus: generation.RemoteStatusRunning, wantRequests: 2,
		},
		{
			name: "succeeded", deleteStatus: http.StatusOK, deleteBody: `{"status":"succeeded"}`,
			wantOutcome: generation.CancelOutcomeAlreadyCompleted, wantStatus: generation.RemoteStatusCompleted, wantRequests: 2,
		},
		{
			name: "queued", deleteStatus: http.StatusOK, deleteBody: `{"status":"queued"}`,
			wantOutcome: generation.CancelOutcomeAccepted, wantStatus: generation.RemoteStatusQueued, wantRequests: 2,
		},
		{
			name: "empty body accepted", deleteStatus: http.StatusOK, deleteBody: ``,
			wantOutcome: generation.CancelOutcomeAccepted, wantStatus: generation.RemoteStatusQueued, wantRequests: 2,
		},
		{
			name: "conflict repolls to running", deleteStatus: http.StatusConflict, deleteBody: `conflict`,
			repollStatus: "running", wantOutcome: generation.CancelOutcomeUnsupportedInState,
			wantStatus: generation.RemoteStatusRunning, wantRequests: 3,
		},
		{
			name: "conflict repolls to queued is not accepted", deleteStatus: http.StatusConflict, deleteBody: `conflict`,
			repollStatus: "queued", wantOutcome: generation.CancelOutcomeUnsupportedInState,
			wantStatus: generation.RemoteStatusQueued, wantRequests: 3,
		},
		{
			name: "bad request repolls to cancelled", deleteStatus: http.StatusBadRequest, deleteBody: `invalid`,
			repollStatus: "cancelled", wantOutcome: generation.CancelOutcomeCancelled,
			wantStatus: generation.RemoteStatusCancelled, wantRequests: 3,
		},
		{
			name: "conflict repolls to completed", deleteStatus: http.StatusConflict, deleteBody: `conflict`,
			repollStatus: "succeeded", wantOutcome: generation.CancelOutcomeAlreadyCompleted,
			wantStatus: generation.RemoteStatusCompleted, wantRequests: 3,
		},
	}
	for _, tc := range cases {
		var pollCalls atomic.Int32
		server, log := newRecordingServer(t, func(writer http.ResponseWriter, request *http.Request, _ []byte) {
			writer.Header().Set("Content-Type", "application/json")
			if request.Method == http.MethodDelete {
				writer.WriteHeader(tc.deleteStatus)
				_, _ = io.WriteString(writer, tc.deleteBody)
				return
			}
			if pollCalls.Add(1) == 1 {
				_, _ = io.WriteString(writer, `{"status":"queued"}`)
				return
			}
			_, _ = io.WriteString(writer, `{"status":"`+tc.repollStatus+`"}`)
		})
		response, err := canceller.Cancel(ctx, testConnection(server.URL, "key"), generation.RemoteHandle{ID: "task-1"})
		if err != nil || response.Outcome != tc.wantOutcome || response.RemoteStatus != tc.wantStatus {
			t.Fatalf("%s: response=%+v err=%v", tc.name, response, err)
		}
		if tc.wantErrorCode != "" && (response.Error == nil || response.Error.Code != tc.wantErrorCode) {
			t.Fatalf("%s: error=%#v", tc.name, response.Error)
		}
		if tc.wantErrorCode == "remote_deleted" && (response.Error.Retryable || response.Error.Disposition == generation.FailureNotSent) {
			t.Fatalf("%s: deleted error=%#v", tc.name, response.Error)
		}
		requests := log.snapshot()
		if len(requests) != tc.wantRequests {
			t.Fatalf("%s: requests=%d", tc.name, len(requests))
		}
		methods := make([]string, 0, len(requests))
		deleteCalls := 0
		for _, request := range requests {
			methods = append(methods, request.Method)
			if request.Method == http.MethodDelete {
				deleteCalls++
			}
		}
		if deleteCalls != 1 {
			t.Fatalf("%s: deleteCalls=%d", tc.name, deleteCalls)
		}
		wantMethods := []string{http.MethodGet, http.MethodDelete}
		if tc.wantRequests == 3 {
			wantMethods = append(wantMethods, http.MethodGet)
		}
		if !slices.Equal(methods, wantMethods) {
			t.Fatalf("%s: methods=%v", tc.name, methods)
		}
	}

	t.Run("conflict repoll failure propagates error", func(t *testing.T) {
		t.Parallel()
		var pollCalls atomic.Int32
		server, log := newRecordingServer(t, func(writer http.ResponseWriter, request *http.Request, _ []byte) {
			writer.Header().Set("Content-Type", "application/json")
			if request.Method == http.MethodDelete {
				writer.WriteHeader(http.StatusConflict)
				_, _ = io.WriteString(writer, `conflict`)
				return
			}
			if pollCalls.Add(1) == 1 {
				_, _ = io.WriteString(writer, `{"status":"queued"}`)
				return
			}
			writer.WriteHeader(http.StatusServiceUnavailable)
			_, _ = io.WriteString(writer, `{"base_resp":{"status_code":1000,"status_msg":"busy"}}`)
		})
		response, err := canceller.Cancel(ctx, testConnection(server.URL, "key"), generation.RemoteHandle{ID: "task-1"})
		if err == nil || response.Outcome == generation.CancelOutcomeAccepted {
			t.Fatalf("conflict repoll failure response=%+v err=%v", response, err)
		}
		if requests := log.snapshot(); len(requests) != 3 {
			t.Fatalf("conflict repoll failure requests=%d", len(requests))
		}
	})
}
