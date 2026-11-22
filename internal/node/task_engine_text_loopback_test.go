package node_test

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

type loopbackTextRequest struct {
	Method string
	Path   string
	Alt    string
	Header http.Header
	Body   []byte
}

type loopbackTextServer struct {
	*httptest.Server
	requests chan loopbackTextRequest
	count    atomic.Int64
}

func newLoopbackTextServer(test *testing.T, protocol string, bodies ...string) *loopbackTextServer {
	test.Helper()
	server := &loopbackTextServer{requests: make(chan loopbackTextRequest, 8)}
	server.Server = httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		body, _ := io.ReadAll(request.Body)
		index := int(server.count.Add(1)) - 1
		if index >= len(bodies) {
			index = len(bodies) - 1
		}
		server.requests <- loopbackTextRequest{
			Method: request.Method,
			Path:   request.URL.Path,
			Alt:    request.URL.Query().Get("alt"),
			Header: request.Header.Clone(),
			Body:   body,
		}
		response.Header().Set("Content-Type", "text/event-stream")
		writeLoopbackProtocolSSE(response, protocol, bodies[index])
	}))
	test.Cleanup(server.Server.Close)
	return server
}

func (server *loopbackTextServer) nextRequest(test *testing.T) loopbackTextRequest {
	test.Helper()
	select {
	case request := <-server.requests:
		return request
	case <-waitDeadline(test):
		test.Fatal("text server received no request")
		return loopbackTextRequest{}
	}
}

func writeLoopbackProtocolSSE(response http.ResponseWriter, protocol, body string) {
	flusher, _ := response.(http.Flusher)
	writeEvent := func(event string, payload any) {
		if event != "" {
			_, _ = fmt.Fprintf(response, "event: %s\n", event)
		}
		encoded, _ := json.Marshal(payload)
		_, _ = fmt.Fprintf(response, "data: %s\n\n", encoded)
		if flusher != nil {
			flusher.Flush()
		}
	}
	for _, chunk := range splitLoopbackChunks(body) {
		switch protocol {
		case generation.ProtocolOpenAIChat:
			writeEvent("", map[string]any{
				"choices": []any{map[string]any{"delta": map[string]any{"content": chunk}}},
			})
		case generation.ProtocolOpenAIResponses:
			writeEvent("response.output_text.delta", map[string]any{
				"type": "response.output_text.delta", "delta": chunk,
			})
		case generation.ProtocolAnthropicMessages:
			writeEvent("content_block_delta", map[string]any{
				"type":  "content_block_delta",
				"delta": map[string]string{"type": "text_delta", "text": chunk},
			})
		case generation.ProtocolGoogleGemini:
			writeEvent("", map[string]any{
				"candidates": []any{map[string]any{
					"content": map[string]any{
						"parts": []any{map[string]string{"text": chunk}},
					},
				}},
			})
		}
	}
	switch protocol {
	case generation.ProtocolOpenAIChat:
		writeEvent("", map[string]any{
			"choices": []any{map[string]any{
				"delta": map[string]string{}, "finish_reason": "stop",
			}},
		})
	case generation.ProtocolOpenAIResponses:
		writeEvent("response.completed", map[string]string{"type": "response.completed"})
	case generation.ProtocolAnthropicMessages:
		writeEvent("message_stop", map[string]string{"type": "message_stop"})
	case generation.ProtocolGoogleGemini:
		writeEvent("", map[string]any{
			"candidates": []any{map[string]any{
				"content":      map[string]any{"parts": []any{}},
				"finishReason": "STOP",
			}},
		})
	}
}

func splitLoopbackChunks(body string) []string {
	runes := []rune(body)
	if len(runes) < 2 {
		return []string{body}
	}
	middle := len(runes) / 2
	return []string{string(runes[:middle]), string(runes[middle:])}
}

func createLoopbackCustomTextProvider(
	test *testing.T,
	fixture *taskEngineFixture,
	name, protocol, baseURL, modelID string,
) generation.ProviderSummary {
	test.Helper()
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: name, Track: generation.TrackText, Protocol: protocol,
		BaseURL: baseURL, APIKey: "loopback-key", ManualModels: []string{modelID},
	})
	if err != nil {
		test.Fatal(err)
	}
	return provider
}

func createLoopbackMiniMaxTextProvider(
	test *testing.T,
	fixture *taskEngineFixture,
	name, baseURL string,
) generation.ProviderSummary {
	test.Helper()
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: name, Track: generation.TrackText, PresetID: "minimax", SiteID: "cn",
		Protocol: generation.ProtocolOpenAIChat, BaseURL: baseURL,
		APIKey: "minimax-loopback-key",
	})
	if err != nil {
		test.Fatal(err)
	}
	return provider
}

func saveLoopbackTextDraft(
	test *testing.T,
	fixture *taskEngineFixture,
	nodeID, providerID, modelID, prompt string,
) {
	test.Helper()
	model, err := fixture.catalog.ResolveProviderModel(
		fixture.ctx, providerID, modelID, generation.NodeKindText)
	if err != nil {
		test.Fatal(err)
	}
	params := generation.DefaultParams(model, "script")
	params["temperature"] = "0.3"
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, nodeID, node.NodeDraft{
		ProviderID: providerID, ModelID: modelID, InputMode: "script",
		Prompt: prompt, Params: params,
	}); err != nil {
		test.Fatal(err)
	}
}

func addLoopbackTextReferences(
	test *testing.T,
	fixture *taskEngineFixture,
	targetID string,
) []byte {
	test.Helper()
	upstream, err := fixture.nodes.CreateNode(fixture.ctx, "project", "text")
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.UpdateTextNodeBody(fixture.ctx, upstream.ID, "上游正文"); err != nil {
		test.Fatal(err)
	}
	if err := fixture.nodes.AddNodeReference(fixture.ctx, upstream.ID, targetID); err != nil {
		test.Fatal(err)
	}

	imageBytes := testPNG(test, 3, 2)
	imagePath := filepath.Join(test.TempDir(), "reference.png")
	if err := os.WriteFile(imagePath, imageBytes, 0o600); err != nil {
		test.Fatal(err)
	}
	imageAsset, err := fixture.assets.ImportImageFile(fixture.ctx, "project", imagePath)
	if err != nil {
		test.Fatal(err)
	}
	imageNode, err := fixture.nodes.CreateNode(fixture.ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.SetNodeContent(fixture.ctx, imageNode.ID, imageAsset.ID); err != nil {
		test.Fatal(err)
	}
	if err := fixture.nodes.AddNodeReference(fixture.ctx, imageNode.ID, targetID); err != nil {
		test.Fatal(err)
	}
	return imageBytes
}

func assertLoopbackTextPayload(
	test *testing.T,
	protocol string,
	request loopbackTextRequest,
	apiKey, wantPath, wantModel, wantText string,
	imageBase64 string,
) {
	test.Helper()
	if request.Method != http.MethodPost || request.Path != wantPath {
		test.Fatalf("request = %s %s, want POST %s", request.Method, request.Path, wantPath)
	}
	switch protocol {
	case generation.ProtocolOpenAIChat, generation.ProtocolOpenAIResponses:
		if request.Header.Get("Authorization") != "Bearer "+apiKey {
			test.Fatalf("authorization = %q", request.Header.Get("Authorization"))
		}
	case generation.ProtocolAnthropicMessages:
		if request.Header.Get("x-api-key") != apiKey ||
			request.Header.Get("anthropic-version") != "2023-06-01" {
			test.Fatalf("anthropic headers = %#v", request.Header)
		}
	case generation.ProtocolGoogleGemini:
		if request.Header.Get("x-goog-api-key") != apiKey {
			test.Fatalf("gemini headers = %#v", request.Header)
		}
	}

	switch protocol {
	case generation.ProtocolOpenAIChat:
		var payload struct {
			Model       string  `json:"model"`
			Stream      bool    `json:"stream"`
			Temperature float64 `json:"temperature"`
			Messages    []struct {
				Role    string          `json:"role"`
				Content json.RawMessage `json:"content"`
			} `json:"messages"`
		}
		if err := json.Unmarshal(request.Body, &payload); err != nil {
			test.Fatal(err)
		}
		if payload.Model != wantModel || !payload.Stream ||
			payload.Temperature != 0.3 || len(payload.Messages) != 1 ||
			payload.Messages[0].Role != "user" {
			test.Fatalf("openai chat payload = %#v, body = %s", payload, request.Body)
		}
		var content []struct {
			Type     string `json:"type"`
			Text     string `json:"text"`
			ImageURL struct {
				URL string `json:"url"`
			} `json:"image_url"`
		}
		if err := json.Unmarshal(payload.Messages[0].Content, &content); err != nil {
			test.Fatal(err)
		}
		if len(content) != 2 || content[0].Type != "text" ||
			content[0].Text != wantText || content[1].Type != "image_url" ||
			content[1].ImageURL.URL != "data:image/png;base64,"+imageBase64 {
			test.Fatalf("openai chat content = %#v", content)
		}
	case generation.ProtocolOpenAIResponses:
		var payload struct {
			Model       string  `json:"model"`
			Stream      bool    `json:"stream"`
			Temperature float64 `json:"temperature"`
			Input       []struct {
				Role    string `json:"role"`
				Content []struct {
					Type     string `json:"type"`
					Text     string `json:"text"`
					ImageURL string `json:"image_url"`
				} `json:"content"`
			} `json:"input"`
		}
		if err := json.Unmarshal(request.Body, &payload); err != nil {
			test.Fatal(err)
		}
		if payload.Model != wantModel || !payload.Stream ||
			payload.Temperature != 0.3 || len(payload.Input) != 1 ||
			payload.Input[0].Role != "user" || len(payload.Input[0].Content) != 2 {
			test.Fatalf("responses payload = %#v, body = %s", payload, request.Body)
		}
		content := payload.Input[0].Content
		if content[0].Type != "input_text" || content[0].Text != wantText ||
			content[1].Type != "input_image" ||
			content[1].ImageURL != "data:image/png;base64,"+imageBase64 {
			test.Fatalf("responses content = %#v", content)
		}
	case generation.ProtocolAnthropicMessages:
		var payload struct {
			Model       string  `json:"model"`
			Stream      bool    `json:"stream"`
			Temperature float64 `json:"temperature"`
			Messages    []struct {
				Role    string `json:"role"`
				Content []struct {
					Type   string `json:"type"`
					Text   string `json:"text"`
					Source struct {
						Type      string `json:"type"`
						MediaType string `json:"media_type"`
						Data      string `json:"data"`
					} `json:"source"`
				} `json:"content"`
			} `json:"messages"`
		}
		if err := json.Unmarshal(request.Body, &payload); err != nil {
			test.Fatal(err)
		}
		if payload.Model != wantModel || !payload.Stream ||
			payload.Temperature != 0.3 || len(payload.Messages) != 1 ||
			payload.Messages[0].Role != "user" || len(payload.Messages[0].Content) != 2 {
			test.Fatalf("anthropic payload = %#v, body = %s", payload, request.Body)
		}
		content := payload.Messages[0].Content
		if content[0].Type != "text" || content[0].Text != wantText ||
			content[1].Type != "image" || content[1].Source.Type != "base64" ||
			content[1].Source.MediaType != "image/png" ||
			content[1].Source.Data != imageBase64 {
			test.Fatalf("anthropic content = %#v", content)
		}
	case generation.ProtocolGoogleGemini:
		if request.Alt != "sse" {
			test.Fatalf("gemini alt = %q", request.Alt)
		}
		var payload struct {
			Contents []struct {
				Role  string `json:"role"`
				Parts []struct {
					Text       string `json:"text"`
					InlineData struct {
						MIMEType string `json:"mimeType"`
						Data     string `json:"data"`
					} `json:"inlineData"`
				} `json:"parts"`
			} `json:"contents"`
			GenerationConfig struct {
				Temperature float64 `json:"temperature"`
			} `json:"generationConfig"`
		}
		if err := json.Unmarshal(request.Body, &payload); err != nil {
			test.Fatal(err)
		}
		if len(payload.Contents) != 1 || payload.Contents[0].Role != "user" ||
			len(payload.Contents[0].Parts) != 2 ||
			payload.GenerationConfig.Temperature != 0.3 {
			test.Fatalf("gemini payload = %#v, body = %s", payload, request.Body)
		}
		parts := payload.Contents[0].Parts
		if parts[0].Text != wantText ||
			parts[1].InlineData.MIMEType != "image/png" ||
			parts[1].InlineData.Data != imageBase64 {
			test.Fatalf("gemini parts = %#v", parts)
		}
	}
}

func TestTextLoopbackFourProtocolsReviseBodyInPlace(test *testing.T) {
	cases := []struct {
		name     string
		protocol string
		modelID  string
		preset   bool
		apiKey   string
		path     string
	}{
		{
			name: "openai_chat_custom", protocol: generation.ProtocolOpenAIChat,
			modelID: "custom-chat", apiKey: "loopback-key", path: "/chat/completions",
		},
		{
			name: "openai_chat_minimax_m3_1_flash", protocol: generation.ProtocolOpenAIChat,
			modelID: "MiniMax-M3.1-Flash", preset: true,
			apiKey: "minimax-loopback-key", path: "/v1/chat/completions",
		},
		{
			name: "openai_chat_minimax_m3", protocol: generation.ProtocolOpenAIChat,
			modelID: "MiniMax-M3", preset: true,
			apiKey: "minimax-loopback-key", path: "/v1/chat/completions",
		},
		{
			name: "openai_responses_custom", protocol: generation.ProtocolOpenAIResponses,
			modelID: "responses-loopback", apiKey: "loopback-key", path: "/responses",
		},
		{
			name: "anthropic_messages_custom", protocol: generation.ProtocolAnthropicMessages,
			modelID: "claude-loopback", apiKey: "loopback-key", path: "/v1/messages",
		},
		{
			name: "google_gemini_custom", protocol: generation.ProtocolGoogleGemini,
			modelID: "gemini-loopback", apiKey: "loopback-key",
			path: "/v1beta/models/gemini-loopback:streamGenerateContent",
		},
	}
	for _, current := range cases {
		current := current
		test.Run(current.name, func(test *testing.T) {
			server := newLoopbackTextServer(test, current.protocol,
				"第一版正文", "第二版正文")
			fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
				return generation.RegisterTextDrivers(catalog)
			})
			var provider generation.ProviderSummary
			if current.preset {
				provider = createLoopbackMiniMaxTextProvider(
					test, fixture, current.name, server.URL)
			} else {
				provider = createLoopbackCustomTextProvider(
					test, fixture, current.name, current.protocol, server.URL, current.modelID)
			}
			target, err := fixture.nodes.CreateNode(fixture.ctx, "project", "text")
			if err != nil {
				test.Fatal(err)
			}
			saveLoopbackTextDraft(
				test, fixture, target.ID, provider.ID, current.modelID, "生成旁白")
			imageBytes := addLoopbackTextReferences(test, fixture, target.ID)
			wantText := "上游正文\n\n生成旁白"
			imageBase64 := base64.StdEncoding.EncodeToString(imageBytes)

			first, err := fixture.nodes.SubmitNodeTask(fixture.ctx, target.ID)
			if err != nil {
				test.Fatal(err)
			}
			first = waitForTask(test, fixture.catalog, first.ID, func(current generation.TaskSummary) bool {
				return current.Status == generation.TaskStatusSucceeded
			})
			assertLoopbackTextPayload(test, current.protocol, server.nextRequest(test),
				current.apiKey, current.path, current.modelID, wantText, imageBase64)
			firstDetail, err := fixture.nodes.GetNode(fixture.ctx, target.ID)
			if err != nil {
				test.Fatal(err)
			}
			if firstDetail.TextBody != "第一版正文" ||
				firstDetail.CurrentAssetID != first.OutputAssetID ||
				firstDetail.CurrentAssetID == "" || !firstDetail.TypeLocked ||
				firstDetail.SelectedVersionID != "" {
				test.Fatalf("empty text revision = %#v", firstDetail)
			}
			if countRows(test, fixture, "generation_versions") != 0 ||
				countRows(test, fixture, "asset_metadata") != 0 {
				test.Fatal("text revision created a generation version or asset metadata")
			}
			oldAssetID := firstDetail.CurrentAssetID

			second, err := fixture.nodes.SubmitNodeTask(fixture.ctx, target.ID)
			if err != nil {
				test.Fatal(err)
			}
			second = waitForTask(test, fixture.catalog, second.ID, func(current generation.TaskSummary) bool {
				return current.Status == generation.TaskStatusSucceeded
			})
			assertLoopbackTextPayload(test, current.protocol, server.nextRequest(test),
				current.apiKey, current.path, current.modelID, wantText, imageBase64)
			secondDetail, err := fixture.nodes.GetNode(fixture.ctx, target.ID)
			if err != nil {
				test.Fatal(err)
			}
			if secondDetail.TextBody != "第二版正文" ||
				secondDetail.CurrentAssetID != oldAssetID ||
				secondDetail.CurrentAssetID != second.OutputAssetID ||
				secondDetail.SelectedVersionID != "" || !secondDetail.TypeLocked {
				test.Fatalf("exclusive text revision = %#v", secondDetail)
			}
			if countRows(test, fixture, "generation_versions") != 0 ||
				countRows(test, fixture, "asset_metadata") != 0 {
				test.Fatal("exclusive text revision created a generation version or asset metadata")
			}
		})
	}
}

type loopbackAssetUsageChecker struct {
	assetID string
	kind    string
}

func (checker loopbackAssetUsageChecker) AssetUsages(
	_ context.Context,
	assetID string,
) ([]asset.AssetUsage, error) {
	if assetID != checker.assetID {
		return nil, nil
	}
	return []asset.AssetUsage{{
		Tier: asset.UsageTierBlocking, Kind: checker.kind,
		Location: "loopback_library_item",
	}}, nil
}

func holdLoopbackFrozenInput(
	test *testing.T,
	fixture *taskEngineFixture,
	holderNodeID, assetID string,
) {
	test.Helper()
	if _, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{
		{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
			created_at,updated_at
		) VALUES('loopback-hold',?,?,'text','queued','provider','text','script',1,1)`,
			Args: []any{"project", holderNodeID}},
		{SQL: `INSERT INTO generation_task_inputs(
			task_id,slot_index,role,kind,name,input_asset_id,input_blob_id
		) VALUES('loopback-hold',0,'reference','text','冻结正文',?,NULL)`,
			Args: []any{assetID}},
	}); err != nil {
		test.Fatal(err)
	}
}

func TestTextLoopbackCopyOnWritePreservesHeldAssets(test *testing.T) {
	cases := []struct {
		name             string
		hold             func(*testing.T, *taskEngineFixture, string, string)
		wantMetadataRows int64
	}{
		{
			name: "frozen_generation_input",
			hold: func(test *testing.T, fixture *taskEngineFixture, holderNodeID, assetID string) {
				holdLoopbackFrozenInput(test, fixture, holderNodeID, assetID)
			},
		},
		{
			name:             "asset_metadata_input",
			wantMetadataRows: 1,
			hold: func(test *testing.T, fixture *taskEngineFixture, _ string, assetID string) {
				output, err := fixture.assets.CreateText(fixture.ctx, "project", "已有成果正文")
				if err != nil {
					test.Fatal(err)
				}
				if err := fixture.assets.RecordAssetMetadata(fixture.ctx, asset.AssetMetadata{
					AssetID: output.ID, ProjectID: "project",
					ProviderID: "provider", ModelID: "text", InputMode: "script",
					Prompt: "已有成果", ParamsJSON: "{}",
					Inputs: []asset.AssetMetadataInput{{
						SlotIndex: 0, Role: "reference", Kind: "text",
						Name: "共享原正文", InputAssetID: assetID,
					}},
				}); err != nil {
					test.Fatal(err)
				}
			},
		},
		{
			name: "library_usage_checker",
			hold: func(test *testing.T, fixture *taskEngineFixture, _ string, assetID string) {
				fixture.assets.RegisterUsageChecker(loopbackAssetUsageChecker{
					assetID: assetID, kind: "library_text_item",
				})
			},
		},
	}
	for _, current := range cases {
		current := current
		test.Run(current.name, func(test *testing.T) {
			server := newLoopbackTextServer(test, generation.ProtocolOpenAIChat, "分离后的正文")
			fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
				return generation.RegisterTextDrivers(catalog)
			})
			provider := createLoopbackCustomTextProvider(
				test, fixture, current.name, generation.ProtocolOpenAIChat,
				server.URL, "copy-on-write")
			target, err := fixture.nodes.CreateNode(fixture.ctx, "project", "text")
			if err != nil {
				test.Fatal(err)
			}
			updated, err := fixture.nodes.UpdateTextNodeBody(fixture.ctx, target.ID, "共享原正文")
			if err != nil {
				test.Fatal(err)
			}
			oldAssetID := updated.CurrentAssetID
			holder, err := fixture.nodes.CreateNode(fixture.ctx, "project", "text")
			if err != nil {
				test.Fatal(err)
			}
			current.hold(test, fixture, holder.ID, oldAssetID)
			saveLoopbackTextDraft(
				test, fixture, target.ID, provider.ID, "copy-on-write", "生成旁白")

			task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, target.ID)
			if err != nil {
				test.Fatal(err)
			}
			task = waitForTask(test, fixture.catalog, task.ID, func(summary generation.TaskSummary) bool {
				return summary.Status == generation.TaskStatusSucceeded
			})
			detail, err := fixture.nodes.GetNode(fixture.ctx, target.ID)
			if err != nil {
				test.Fatal(err)
			}
			if detail.TextBody != "分离后的正文" ||
				detail.CurrentAssetID == oldAssetID ||
				detail.CurrentAssetID != task.OutputAssetID {
				test.Fatalf("copy-on-write target = %#v", detail)
			}
			oldAsset, err := fixture.assets.GetAsset(fixture.ctx, oldAssetID)
			if err != nil {
				test.Fatal(err)
			}
			if oldAsset.TextBody != "共享原正文" {
				test.Fatalf("held text asset = %#v", oldAsset)
			}
			if countRows(test, fixture, "generation_versions") != 0 {
				test.Fatal("text copy-on-write created a generation version")
			}
			if got := countRows(test, fixture, "asset_metadata"); got != current.wantMetadataRows {
				test.Fatalf("asset_metadata rows = %d, want %d", got, current.wantMetadataRows)
			}
		})
	}
}

type loopbackChangeRecorder struct {
	mu     sync.Mutex
	values []platform.Change
}

func (recorder *loopbackChangeRecorder) record(change platform.Change) {
	recorder.mu.Lock()
	recorder.values = append(recorder.values, change)
	recorder.mu.Unlock()
}

func (recorder *loopbackChangeRecorder) reset() {
	recorder.mu.Lock()
	recorder.values = nil
	recorder.mu.Unlock()
}

func (recorder *loopbackChangeRecorder) has(resource, id string) bool {
	recorder.mu.Lock()
	defer recorder.mu.Unlock()
	for _, change := range recorder.values {
		if change.Resource == resource && change.ID == id {
			return true
		}
	}
	return false
}

func waitForLoopbackChange(
	test *testing.T,
	recorder *loopbackChangeRecorder,
	resource, id string,
) {
	test.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		if recorder.has(resource, id) {
			return
		}
		if time.Now().After(deadline) {
			test.Fatalf("timed out waiting for %s change %s", resource, id)
		}
		time.Sleep(2 * time.Millisecond)
	}
}

func assertLoopbackDownstream(
	test *testing.T,
	fixture *taskEngineFixture,
	sourceNodeID, downstreamNodeID, wantAssetID string,
) {
	test.Helper()
	downstream, err := fixture.nodes.GetNode(fixture.ctx, downstreamNodeID)
	if err != nil {
		test.Fatal(err)
	}
	if len(downstream.NodeReferences) != 1 ||
		downstream.NodeReferences[0].SourceNodeID != sourceNodeID ||
		downstream.NodeReferences[0].CurrentAssetID != wantAssetID {
		test.Fatalf("downstream references = %#v", downstream.NodeReferences)
	}
	draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, downstreamNodeID)
	if err != nil {
		test.Fatal(err)
	}
	if len(draft.References) != 1 ||
		draft.References[0].SourceNodeID != sourceNodeID ||
		draft.References[0].AssetID != wantAssetID {
		test.Fatalf("downstream draft references = %#v", draft.References)
	}
}

func TestTextLoopbackDownstreamDraftFollowsRevisions(test *testing.T) {
	server := newLoopbackTextServer(test, generation.ProtocolOpenAIChat,
		"空节点正文", "分离后的正文")
	fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
		return generation.RegisterTextDrivers(catalog)
	})
	provider := createLoopbackCustomTextProvider(
		test, fixture, "downstream-follow", generation.ProtocolOpenAIChat,
		server.URL, "downstream-follow")
	upstream, err := fixture.nodes.CreateNode(fixture.ctx, "project", "text")
	if err != nil {
		test.Fatal(err)
	}
	downstream, err := fixture.nodes.CreateNode(fixture.ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	if err := fixture.nodes.AddNodeReference(fixture.ctx, upstream.ID, downstream.ID); err != nil {
		test.Fatal(err)
	}
	saveLoopbackTextDraft(
		test, fixture, upstream.ID, provider.ID, "downstream-follow", "生成旁白")

	recorder := &loopbackChangeRecorder{}
	unsubscribe := fixture.changes.Subscribe(recorder.record)
	defer unsubscribe()

	first, err := fixture.nodes.SubmitNodeTask(fixture.ctx, upstream.ID)
	if err != nil {
		test.Fatal(err)
	}
	first = waitForTask(test, fixture.catalog, first.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded
	})
	waitForLoopbackChange(test, recorder, platform.NodeResource, upstream.ID)
	firstDetail, err := fixture.nodes.GetNode(fixture.ctx, upstream.ID)
	if err != nil {
		test.Fatal(err)
	}
	if firstDetail.TextBody != "空节点正文" ||
		firstDetail.CurrentAssetID != first.OutputAssetID {
		test.Fatalf("first upstream revision = %#v", firstDetail)
	}
	assertLoopbackDownstream(test, fixture, upstream.ID, downstream.ID, first.OutputAssetID)

	recorder.reset()
	holder, err := fixture.nodes.CreateNode(fixture.ctx, "project", "text")
	if err != nil {
		test.Fatal(err)
	}
	holdLoopbackFrozenInput(test, fixture, holder.ID, first.OutputAssetID)

	second, err := fixture.nodes.SubmitNodeTask(fixture.ctx, upstream.ID)
	if err != nil {
		test.Fatal(err)
	}
	second = waitForTask(test, fixture.catalog, second.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded
	})
	waitForLoopbackChange(test, recorder, platform.NodeResource, upstream.ID)
	secondDetail, err := fixture.nodes.GetNode(fixture.ctx, upstream.ID)
	if err != nil {
		test.Fatal(err)
	}
	if secondDetail.TextBody != "分离后的正文" ||
		secondDetail.CurrentAssetID == first.OutputAssetID ||
		secondDetail.CurrentAssetID != second.OutputAssetID {
		test.Fatalf("second upstream revision = %#v", secondDetail)
	}
	assertLoopbackDownstream(test, fixture, upstream.ID, downstream.ID, second.OutputAssetID)
	oldAsset, err := fixture.assets.GetAsset(fixture.ctx, first.OutputAssetID)
	if err != nil {
		test.Fatal(err)
	}
	if oldAsset.TextBody != "空节点正文" {
		test.Fatalf("historical downstream body = %#v", oldAsset)
	}
}

func loopbackTruncatedStream(response http.ResponseWriter, _ *http.Request) {
	response.Header().Set("Content-Type", "text/event-stream")
	encoded, _ := json.Marshal(map[string]any{
		"choices": []any{map[string]any{
			"delta": map[string]string{"content": "不应提交"},
		}},
	})
	_, _ = fmt.Fprintf(response, "data: %s\n\n", encoded)
	if flusher, ok := response.(http.Flusher); ok {
		flusher.Flush()
	}
}

func TestTextLoopbackStreamFailuresPreserveBody(test *testing.T) {
	cases := []struct {
		name        string
		handler     http.HandlerFunc
		wantMessage string
	}{
		{
			name:        "truncated_stream",
			handler:     loopbackTruncatedStream,
			wantMessage: "文本流在完成信号前中断",
		},
		{
			name: "http_400",
			handler: func(response http.ResponseWriter, _ *http.Request) {
				response.Header().Set("Content-Type", "application/json")
				response.WriteHeader(http.StatusBadRequest)
				_, _ = io.WriteString(response, `{"error":{"message":"服务端拒绝"}}`)
			},
			wantMessage: "HTTP 400",
		},
		{
			name: "http_500",
			handler: func(response http.ResponseWriter, _ *http.Request) {
				response.Header().Set("Content-Type", "application/json")
				response.WriteHeader(http.StatusInternalServerError)
				_, _ = io.WriteString(response, `{"error":{"message":"服务端故障"}}`)
			},
			wantMessage: "HTTP 500",
		},
		{
			name: "stream_error_event",
			handler: func(response http.ResponseWriter, _ *http.Request) {
				response.Header().Set("Content-Type", "text/event-stream")
				_, _ = io.WriteString(response,
					"event: error\ndata: {\"error\":{\"message\":\"模型侧失败\"}}\n\n")
			},
			wantMessage: "模型侧失败",
		},
		{
			name: "blank_output",
			handler: func(response http.ResponseWriter, _ *http.Request) {
				response.Header().Set("Content-Type", "text/event-stream")
				writeLoopbackProtocolSSE(response, generation.ProtocolOpenAIChat, "  \n\t ")
			},
			wantMessage: "服务商未返回文本内容",
		},
	}
	for _, current := range cases {
		current := current
		test.Run(current.name, func(test *testing.T) {
			server := httptest.NewServer(current.handler)
			test.Cleanup(server.Close)
			fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
				return generation.RegisterTextDrivers(catalog)
			})
			provider := createLoopbackCustomTextProvider(
				test, fixture, current.name, generation.ProtocolOpenAIChat,
				server.URL, "failure")
			target, err := fixture.nodes.CreateNode(fixture.ctx, "project", "text")
			if err != nil {
				test.Fatal(err)
			}
			updated, err := fixture.nodes.UpdateTextNodeBody(fixture.ctx, target.ID, "保留正文")
			if err != nil {
				test.Fatal(err)
			}
			oldAssetID := updated.CurrentAssetID
			saveLoopbackTextDraft(
				test, fixture, target.ID, provider.ID, "failure", "生成旁白")

			task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, target.ID)
			if err != nil {
				test.Fatal(err)
			}
			task = waitForTask(test, fixture.catalog, task.ID, func(summary generation.TaskSummary) bool {
				return summary.Status == generation.TaskStatusFailed
			})
			if !strings.Contains(task.ErrorMessage, current.wantMessage) {
				test.Fatalf("task error = %q, want %q", task.ErrorMessage, current.wantMessage)
			}
			detail, err := fixture.nodes.GetNode(fixture.ctx, target.ID)
			if err != nil {
				test.Fatal(err)
			}
			if detail.TextBody != "保留正文" || detail.CurrentAssetID != oldAssetID {
				test.Fatalf("failed text revision = %#v", detail)
			}
			if countRows(test, fixture, "generation_versions") != 0 ||
				countRows(test, fixture, "asset_metadata") != 0 {
				test.Fatal("failed text revision created a generation version or asset metadata")
			}
			if _, err := fixture.nodes.UpdateTextNodeBody(
				fixture.ctx, target.ID, "锁已释放"); err != nil {
				test.Fatalf("failed task retained the text node lock: %v", err)
			}
		})
	}
}

func TestTextLoopbackAbandonPreservesBodyAndUnlocks(test *testing.T) {
	entered := make(chan struct{})
	finished := make(chan struct{})
	gate := make(chan struct{})
	var enteredOnce sync.Once
	var finishedOnce sync.Once
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, _ *http.Request) {
		response.Header().Set("Content-Type", "text/event-stream")
		encoded, _ := json.Marshal(map[string]any{
			"choices": []any{map[string]any{
				"delta": map[string]string{"content": "迟到正文"},
			}},
		})
		_, _ = fmt.Fprintf(response, "data: %s\n\n", encoded)
		if flusher, ok := response.(http.Flusher); ok {
			flusher.Flush()
		}
		enteredOnce.Do(func() { close(entered) })
		<-gate
		_, _ = io.WriteString(response,
			"data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n")
		if flusher, ok := response.(http.Flusher); ok {
			flusher.Flush()
		}
		finishedOnce.Do(func() { close(finished) })
	}))
	test.Cleanup(server.Close)
	release := gateReleaser(test, gate)
	fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
		return generation.RegisterTextDrivers(catalog)
	})
	provider := createLoopbackCustomTextProvider(
		test, fixture, "abandon-follow", generation.ProtocolOpenAIChat,
		server.URL, "abandon-follow")
	target, err := fixture.nodes.CreateNode(fixture.ctx, "project", "text")
	if err != nil {
		test.Fatal(err)
	}
	updated, err := fixture.nodes.UpdateTextNodeBody(fixture.ctx, target.ID, "保留正文")
	if err != nil {
		test.Fatal(err)
	}
	oldAssetID := updated.CurrentAssetID
	saveLoopbackTextDraft(
		test, fixture, target.ID, provider.ID, "abandon-follow", "生成旁白")

	task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	select {
	case <-entered:
	case <-waitDeadline(test):
		test.Fatal("text stream did not start")
	}
	abandoned, err := fixture.catalog.AbandonTask(fixture.ctx, task.ID)
	if err != nil {
		test.Fatal(err)
	}
	if abandoned.Status != generation.TaskStatusAbandoned {
		test.Fatalf("abandoned task = %#v", abandoned)
	}
	release()
	select {
	case <-finished:
	case <-waitDeadline(test):
		test.Fatal("text server did not finish the late stream")
	}
	time.Sleep(100 * time.Millisecond)

	detail, err := fixture.nodes.GetNode(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if detail.TextBody != "保留正文" || detail.CurrentAssetID != oldAssetID {
		test.Fatalf("abandoned text revision = %#v", detail)
	}
	if countRows(test, fixture, "generation_versions") != 0 ||
		countRows(test, fixture, "asset_metadata") != 0 {
		test.Fatal("abandoned text revision created a generation version or asset metadata")
	}
	if _, err := fixture.nodes.UpdateTextNodeBody(
		fixture.ctx, target.ID, "放弃后修改"); err != nil {
		test.Fatalf("abandon did not release the text node lock: %v", err)
	}
}

func TestTextLoopbackGuardRejectsNonLoopbackProvider(test *testing.T) {
	originalGuard := platform.LoopbackGuardEnabled()
	platform.SetLoopbackGuard(true)
	test.Cleanup(func() { platform.SetLoopbackGuard(originalGuard) })

	fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
		return generation.RegisterTextDrivers(catalog)
	})
	provider := createLoopbackCustomTextProvider(
		test, fixture, "guard-follow", generation.ProtocolOpenAIChat,
		"https://loopback-guard.invalid", "guard-follow")
	if _, err := fixture.catalog.PingProvider(fixture.ctx, provider.ID); !errors.Is(err, platform.ErrLoopbackOnly) {
		test.Fatalf("guarded provider request error = %v", err)
	}

	target, err := fixture.nodes.CreateNode(fixture.ctx, "project", "text")
	if err != nil {
		test.Fatal(err)
	}
	updated, err := fixture.nodes.UpdateTextNodeBody(fixture.ctx, target.ID, "保留正文")
	if err != nil {
		test.Fatal(err)
	}
	oldAssetID := updated.CurrentAssetID
	saveLoopbackTextDraft(
		test, fixture, target.ID, provider.ID, "guard-follow", "生成旁白")
	task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	waitForTask(test, fixture.catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusFailed
	})
	detail, err := fixture.nodes.GetNode(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if detail.TextBody != "保留正文" || detail.CurrentAssetID != oldAssetID {
		test.Fatalf("guarded text revision = %#v", detail)
	}
	if countRows(test, fixture, "generation_versions") != 0 ||
		countRows(test, fixture, "asset_metadata") != 0 {
		test.Fatal("guarded text revision created a generation version or asset metadata")
	}
	if _, err := fixture.nodes.UpdateTextNodeBody(
		fixture.ctx, target.ID, "守卫后修改"); err != nil {
		test.Fatalf("guarded text task retained the node lock: %v", err)
	}
}
