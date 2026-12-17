package node_test

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

type textDriver struct {
	stubDriver
	mu           sync.Mutex
	chunks       []string
	err          error
	gate, ready  chan struct{}
	ignoreCancel bool
	streamCount  atomic.Int64
}

func (d *textDriver) Submit(context.Context, generation.Connection, generation.ExecutionRequest) (generation.SubmitResult, error) {
	return generation.SubmitResult{Mode: generation.SubmitModeText}, nil
}
func (d *textDriver) StreamText(ctx context.Context, _ generation.Connection, _ generation.ExecutionRequest, emit func(string) error) error {
	d.streamCount.Add(1)
	d.mu.Lock()
	chunks, gate, ignore := append([]string(nil), d.chunks...), d.gate, d.ignoreCancel
	d.mu.Unlock()
	for _, c := range chunks {
		if err := emit(c); err != nil {
			return err
		}
	}
	if d.ready != nil {
		select {
		case d.ready <- struct{}{}:
		default:
		}
	}
	if gate != nil {
		select {
		case <-gate:
		case <-ctx.Done():
			if ignore {
				<-gate
			} else {
				return ctx.Err()
			}
		}
	}
	return d.err
}

type loopbackTextRequest struct {
	Method, Path, Alt string
	Header            http.Header
	Body              []byte
}

func newLoopbackTextServer(t *testing.T, protocol string, bodies ...string) (*httptest.Server, chan loopbackTextRequest) {
	t.Helper()
	reqs := make(chan loopbackTextRequest, 8)
	var count atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		idx := min(int(count.Add(1))-1, len(bodies)-1)
		reqs <- loopbackTextRequest{Method: r.Method, Path: r.URL.Path, Alt: r.URL.Query().Get("alt"), Header: r.Header.Clone(), Body: body}
		w.Header().Set("Content-Type", "text/event-stream")
		writeProtocolSSE(w, protocol, bodies[idx])
	}))
	t.Cleanup(srv.Close)
	return srv, reqs
}

func writeProtocolSSE(w http.ResponseWriter, protocol, body string) {
	fl, _ := w.(http.Flusher)
	send := func(ev string, p any) {
		if ev != "" {
			_, _ = fmt.Fprintf(w, "event: %s\n", ev)
		}
		enc, _ := json.Marshal(p)
		_, _ = fmt.Fprintf(w, "data: %s\n\n", enc)
		if fl != nil {
			fl.Flush()
		}
	}
	runes := []rune(body)
	chunks := []string{body}
	if len(runes) >= 2 {
		mid := len(runes) / 2
		chunks = []string{string(runes[:mid]), string(runes[mid:])}
	}
	for _, c := range chunks {
		switch protocol {
		case generation.ProtocolOpenAIChat:
			send("", map[string]any{"choices": []any{map[string]any{"delta": map[string]any{"content": c}}}})
		case generation.ProtocolOpenAIResponses:
			send("response.output_text.delta", map[string]any{"type": "response.output_text.delta", "delta": c})
		case generation.ProtocolAnthropicMessages:
			send("content_block_delta", map[string]any{"type": "content_block_delta", "delta": map[string]string{"type": "text_delta", "text": c}})
		case generation.ProtocolGoogleGemini:
			send("", map[string]any{"candidates": []any{map[string]any{"content": map[string]any{"parts": []any{map[string]string{"text": c}}}}}})
		}
	}
	end := map[string]struct {
		ev string
		p  any
	}{
		generation.ProtocolOpenAIChat:        {"", map[string]any{"choices": []any{map[string]any{"delta": map[string]string{}, "finish_reason": "stop"}}}},
		generation.ProtocolOpenAIResponses:   {"response.completed", map[string]string{"type": "response.completed"}},
		generation.ProtocolAnthropicMessages: {"message_stop", map[string]string{"type": "message_stop"}},
		generation.ProtocolGoogleGemini:      {"", map[string]any{"candidates": []any{map[string]any{"content": map[string]any{"parts": []any{}}, "finishReason": "STOP"}}}},
	}[protocol]
	send(end.ev, end.p)
}

func newTextFixture(t *testing.T, url, protocol, modelID string, preset bool) (*taskEngineFixture, generation.ProviderSummary) {
	t.Helper()
	f := newTaskEngineFixtureBase(t, nil)
	in := generation.CreateProviderInput{
		Name: modelID, BaseURL: url, APIKey: "loopback-key",
		Models: []generation.ProviderModelInput{{
			ModelID: modelID, NodeKind: generation.NodeKindText,
			Source: generation.ModelSourceManual, Enabled: true, Binding: "llm/" + protocol,
		}},
	}
	if preset {
		in.PresetID, in.SiteID, in.APIKey = "minimax", "cn", "minimax-loopback-key"
		in.Models = []generation.ProviderModelInput{{
			ModelID: modelID, NodeKind: generation.NodeKindText,
			Source: generation.ModelSourceBuiltin, Enabled: true,
		}}
	}
	p, err := f.catalog.CreateProvider(f.ctx, in)
	if err != nil {
		t.Fatal(err)
	}
	return f, p
}

func saveTextConfigFor(t *testing.T, f *taskEngineFixture, nodeID, providerID, modelID string) {
	t.Helper()
	m := f.catalog.ResolveModelForNode(f.ctx, providerID, modelID, generation.NodeKindText)
	params := generation.DefaultParamValues(m.Capabilities, "script")
	params["temperature"] = "0.3"
	if _, err := f.nodes.SaveNodeConfig(f.ctx, nodeID, node.NodeConfig{ProviderID: providerID, ModelID: modelID, InputMode: "script", Prompt: promptTokens("生成旁白"), Params: params}); err != nil {
		t.Fatal(err)
	}
}

func assertTextPayload(t *testing.T, protocol string, req loopbackTextRequest, apiKey, wantPath, wantModel, wantText, imgB64 string) {
	t.Helper()
	if req.Method != http.MethodPost || req.Path != wantPath {
		t.Fatalf("req = %s %s, want POST %s", req.Method, req.Path, wantPath)
	}
	switch protocol {
	case generation.ProtocolOpenAIChat, generation.ProtocolOpenAIResponses:
		if req.Header.Get("Authorization") != "Bearer "+apiKey {
			t.Fatalf("auth = %q", req.Header.Get("Authorization"))
		}
	case generation.ProtocolAnthropicMessages:
		if req.Header.Get("x-api-key") != apiKey || req.Header.Get("anthropic-version") != "2023-06-01" {
			t.Fatalf("anthropic headers = %#v", req.Header)
		}
	case generation.ProtocolGoogleGemini:
		if req.Header.Get("x-goog-api-key") != apiKey || req.Alt != "sse" {
			t.Fatalf("gemini headers=%#v alt=%q", req.Header, req.Alt)
		}
	}
	var root map[string]any
	_ = json.Unmarshal(req.Body, &root)
	if protocol == generation.ProtocolGoogleGemini {
		parts := root["contents"].([]any)[0].(map[string]any)["parts"].([]any)
		in := parts[1].(map[string]any)["inlineData"].(map[string]any)
		if root["generationConfig"].(map[string]any)["temperature"] != 0.3 || parts[0].(map[string]any)["text"] != wantText ||
			in["mimeType"] != "image/png" || in["data"] != imgB64 {
			t.Fatalf("gemini payload = %s", req.Body)
		}
		return
	}
	if root["model"] != wantModel || root["stream"] != true || root["temperature"] != 0.3 {
		t.Fatalf("%s envelope = %s", protocol, req.Body)
	}
	var parts []any
	if protocol == generation.ProtocolOpenAIResponses {
		parts = root["input"].([]any)[0].(map[string]any)["content"].([]any)
	} else {
		parts = root["messages"].([]any)[0].(map[string]any)["content"].([]any)
	}
	p0, p1, wantURI := parts[0].(map[string]any), parts[1].(map[string]any), "data:image/png;base64,"+imgB64
	switch protocol {
	case generation.ProtocolOpenAIChat:
		if p0["type"] != "text" || p0["text"] != wantText || p1["image_url"].(map[string]any)["url"] != wantURI {
			t.Fatalf("openai chat content = %s", req.Body)
		}
	case generation.ProtocolOpenAIResponses:
		if p0["type"] != "input_text" || p0["text"] != wantText || p1["type"] != "input_image" || p1["image_url"] != wantURI {
			t.Fatalf("responses content = %s", req.Body)
		}
	case generation.ProtocolAnthropicMessages:
		src := p1["source"].(map[string]any)
		if p0["type"] != "text" || p0["text"] != wantText || p1["type"] != "image" || src["media_type"] != "image/png" || src["data"] != imgB64 {
			t.Fatalf("anthropic content = %s", req.Body)
		}
	}
}

func TestTextLoopbackFourProtocolsReviseBodyInPlace(t *testing.T) {
	t.Skip("TODO(issue-26): restore loopback text SSE tests on new LLMProtocol engine")
	t.Parallel()
	for _, tc := range []struct {
		name, protocol, modelID, apiKey, path string
		preset                                bool
	}{
		{"openai_chat_custom", generation.ProtocolOpenAIChat, "custom-chat", "loopback-key", "/chat/completions", false},
		{"openai_chat_minimax_m3_1_flash", generation.ProtocolOpenAIChat, "MiniMax-M3.1-Flash", "minimax-loopback-key", "/v1/chat/completions", true},
		{"openai_chat_minimax_m3", generation.ProtocolOpenAIChat, "MiniMax-M3", "minimax-loopback-key", "/v1/chat/completions", true},
		{"openai_responses_custom", generation.ProtocolOpenAIResponses, "responses-loopback", "loopback-key", "/responses", false},
		{"anthropic_messages_custom", generation.ProtocolAnthropicMessages, "claude-loopback", "loopback-key", "/v1/messages", false},
		{"google_gemini_custom", generation.ProtocolGoogleGemini, "gemini-loopback", "loopback-key", "/v1beta/models/gemini-loopback:streamGenerateContent", false},
	} {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			srv, reqs := newLoopbackTextServer(t, tc.protocol, "第一版正文", "第二版正文")
			f, p := newTextFixture(t, srv.URL, tc.protocol, tc.modelID, tc.preset)
			target, _ := f.nodes.CreateNode(f.ctx, "project", "text")
			saveTextConfigFor(t, f, target.ID, p.ID, tc.modelID)
			upstream, _ := f.nodes.CreateNode(f.ctx, "project", "text")
			_, _ = f.nodes.UpdateTextNodeBody(f.ctx, upstream.ID, "上游正文")
			_ = f.nodes.AddNodeReference(f.ctx, upstream.ID, target.ID)
			img := importTestImage(t, f.assets, "project", "reference.png", 3, 2)
			imgNode, _ := f.nodes.CreateNode(f.ctx, "project", "image")
			if _, err := f.nodes.SetNodeContent(f.ctx, imgNode.ID, img.ID); err != nil {
				t.Fatal(err)
			}
			_ = f.nodes.AddNodeReference(f.ctx, imgNode.ID, target.ID)
			imgB64 := base64.StdEncoding.EncodeToString(testkit.PNG(3, 2))

			s1, _ := f.nodes.SubmitNodeTask(f.ctx, target.ID)
			s1 = waitForTask(t, f.catalog, s1.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
			assertTextPayload(t, tc.protocol, <-reqs, tc.apiKey, tc.path, tc.modelID, "上游正文\n\n生成旁白", imgB64)
			d1, _ := f.nodes.GetNode(f.ctx, target.ID)
			if d1.TextBody != "第一版正文" || d1.CurrentAssetID != s1.OutputAssetID || !d1.TypeLocked ||
				countRows(t, f, "generation_versions") != 0 || countRows(t, f, "asset_metadata") != 0 {
				t.Fatalf("first revision = %#v", d1)
			}

			s2, _ := f.nodes.SubmitNodeTask(f.ctx, target.ID)
			s2 = waitForTask(t, f.catalog, s2.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
			assertTextPayload(t, tc.protocol, <-reqs, tc.apiKey, tc.path, tc.modelID, "上游正文\n\n生成旁白", imgB64)
			d2, _ := f.nodes.GetNode(f.ctx, target.ID)
			if d2.TextBody != "第二版正文" || d2.CurrentAssetID != d1.CurrentAssetID || d2.CurrentAssetID != s2.OutputAssetID ||
				countRows(t, f, "generation_versions") != 0 || countRows(t, f, "asset_metadata") != 0 {
				t.Fatalf("in-place revision = %#v", d2)
			}
		})
	}
}

type textAssetUsageChecker struct{ assetID, kind string }

func (c textAssetUsageChecker) AssetUsages(_ context.Context, id string) ([]asset.AssetUsage, error) {
	if id != c.assetID {
		return nil, nil
	}
	return []asset.AssetUsage{{Tier: asset.UsageTierBlocking, Kind: c.kind, Location: "loopback_library_item"}}, nil
}

func holdFrozenTextInput(t *testing.T, f *taskEngineFixture, holderID, assetID string) {
	t.Helper()
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{
		{SQL: `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES('loopback-hold',?,?,'text','queued','provider','text','script',1,1)`, Args: []any{"project", holderID}},
		{SQL: `INSERT INTO generation_task_inputs(task_id,slot_index,role,kind,name,input_asset_id,input_blob_id) VALUES('loopback-hold',0,'reference','text','冻结正文',?,NULL)`, Args: []any{assetID}},
	}); err != nil {
		t.Fatal(err)
	}
}

func TestTextCopyOnWriteAndDownstreamFollow(t *testing.T) {
	t.Skip("TODO(issue-26): restore loopback text SSE tests on new LLMProtocol engine")
	t.Parallel()
	for _, tc := range []struct {
		name         string
		wantMetaRows int64
		hold         func(*testing.T, *taskEngineFixture, string, string)
	}{
		{name: "frozen_generation_input", hold: holdFrozenTextInput},
		{name: "asset_metadata_input", wantMetaRows: 1, hold: func(_ *testing.T, f *taskEngineFixture, _ string, id string) {
			out, _ := f.assets.CreateText(f.ctx, "project", "已有成果正文")
			_ = f.assets.RecordAssetMetadata(f.ctx, asset.AssetMetadata{
				AssetID: out.ID, ProjectID: "project", ProviderID: "provider", ModelID: "text", InputMode: "script", Prompt: asset.ArchivedPromptTokensFromText("已有成果"), ParamsJSON: "{}",
				Inputs: []asset.AssetMetadataInput{{SlotIndex: 0, Role: "reference", Kind: "text", Name: "共享原正文", InputAssetID: id}},
			})
		}},
		{name: "library_usage_checker", hold: func(_ *testing.T, f *taskEngineFixture, _ string, id string) {
			f.assets.RegisterUsageChecker(textAssetUsageChecker{assetID: id, kind: "library_text_item"})
		}},
	} {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			srv, _ := newLoopbackTextServer(t, generation.ProtocolOpenAIChat, "分离后的正文")
			f, p := newTextFixture(t, srv.URL, generation.ProtocolOpenAIChat, "copy-on-write", false)
			target, _ := f.nodes.CreateNode(f.ctx, "project", "text")
			upd, _ := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "共享原正文")
			holder, _ := f.nodes.CreateNode(f.ctx, "project", "text")
			tc.hold(t, f, holder.ID, upd.CurrentAssetID)
			saveTextConfigFor(t, f, target.ID, p.ID, "copy-on-write")
			task, _ := f.nodes.SubmitNodeTask(f.ctx, target.ID)
			task = waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
			detail, _ := f.nodes.GetNode(f.ctx, target.ID)
			oldAsset, _ := f.assets.GetAsset(f.ctx, upd.CurrentAssetID)
			if detail.TextBody != "分离后的正文" || detail.CurrentAssetID == upd.CurrentAssetID ||
				detail.CurrentAssetID != task.OutputAssetID || oldAsset.TextBody != "共享原正文" ||
				countRows(t, f, "generation_versions") != 0 || countRows(t, f, "asset_metadata") != tc.wantMetaRows {
				t.Fatalf("cow detail=%#v old=%#v", detail, oldAsset)
			}
		})
	}

	t.Run("downstream_config_follows_revisions", func(t *testing.T) {
		t.Parallel()
		srv, _ := newLoopbackTextServer(t, generation.ProtocolOpenAIChat, "空节点正文", "分离后的正文")
		f, p := newTextFixture(t, srv.URL, generation.ProtocolOpenAIChat, "downstream-follow", false)
		upstream, _ := f.nodes.CreateNode(f.ctx, "project", "text")
		downstream, _ := f.nodes.CreateNode(f.ctx, "project", "image")
		_ = f.nodes.AddNodeReference(f.ctx, upstream.ID, downstream.ID)
		saveTextConfigFor(t, f, upstream.ID, p.ID, "downstream-follow")
		rec := testkit.NewChangeRecorder(t, f.changes)
		check := func(wantID string) {
			t.Helper()
			dn, _ := f.nodes.GetNode(f.ctx, downstream.ID)
			dd, _ := f.nodes.GetNodeConfig(f.ctx, downstream.ID)
			if dn.NodeReferences[0].CurrentAssetID != wantID || dd.References[0].AssetID != wantID {
				t.Fatalf("downstream refs=%#v config=%#v want=%s", dn.NodeReferences, dd.References, wantID)
			}
		}
		runRev := func(note string) generation.TaskSummary {
			rec.Reset()
			s, _ := f.nodes.SubmitNodeTask(f.ctx, upstream.ID)
			s = waitForTask(t, f.catalog, s.ID, func(st generation.TaskSummary) bool { return st.Status == generation.TaskStatusSucceeded })
			rec.WaitFor(t, 3*time.Second, note, func(c platform.Change) bool { return c.Resource == platform.NodeResource && c.ID == upstream.ID })
			return s
		}
		s1 := runRev("upstream change")
		check(s1.OutputAssetID)
		holder, _ := f.nodes.CreateNode(f.ctx, "project", "text")
		holdFrozenTextInput(t, f, holder.ID, s1.OutputAssetID)
		s2 := runRev("second upstream change")
		if s2.OutputAssetID == s1.OutputAssetID {
			t.Fatal("reused frozen asset")
		}
		check(s2.OutputAssetID)
		if old, _ := f.assets.GetAsset(f.ctx, s1.OutputAssetID); old.TextBody != "空节点正文" {
			t.Fatalf("historical body = %#v", old)
		}
	})
}

func TestTextStreamFailuresAndLocks(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name       string
		wantCode   string
		wantParams map[string]string
		handler    http.HandlerFunc
	}{
		{"truncated_stream", "stream_truncated", nil, func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"不应提交\"}}]}\n\n")
		}},
		{"http_400", "text_http_error_detail", map[string]string{"status": "400", "detail": "服务端拒绝"}, func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":{"message":"服务端拒绝"}}`)
		}},
		{"http_500", "remote_server_error", map[string]string{"status": "500"}, func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = io.WriteString(w, `{"error":{"message":"服务端故障"}}`)
		}},
		{"stream_error_event", "text_stream_error_detail", map[string]string{"detail": "模型侧失败"}, func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(w, "event: error\ndata: {\"error\":{\"message\":\"模型侧失败\"}}\n\n")
		}},
		{"blank_output", "empty_text_output", nil, func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			writeProtocolSSE(w, generation.ProtocolOpenAIChat, "  \n\t ")
		}},
	} {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Skip("TODO(issue-26): restore loopback text SSE tests on new LLMProtocol engine")
			t.Parallel()
			srv := httptest.NewServer(tc.handler)
			t.Cleanup(srv.Close)
			f, p := newTextFixture(t, srv.URL, generation.ProtocolOpenAIChat, "failure", false)
			target, _ := f.nodes.CreateNode(f.ctx, "project", "text")
			upd, _ := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "保留正文")
			saveTextConfigFor(t, f, target.ID, p.ID, "failure")
			task, _ := f.nodes.SubmitNodeTask(f.ctx, target.ID)
			failed := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusFailed })
			detail, _ := f.nodes.GetNode(f.ctx, target.ID)
			if failed.ErrorCode != tc.wantCode || !maps.Equal(failed.ErrorParams, tc.wantParams) || detail.TextBody != "保留正文" ||
				detail.CurrentAssetID != upd.CurrentAssetID || countRows(t, f, "generation_versions") != 0 || countRows(t, f, "asset_metadata") != 0 {
				t.Fatalf("failed=%#v detail=%#v", failed, detail)
			}
			if _, err := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "锁已释放"); err != nil {
				t.Fatalf("retained lock: %v", err)
			}
		})
	}

	t.Run("active_stream_write_lock", func(t *testing.T) {
		t.Parallel()
		d := &textDriver{chunks: []string{"进行中"}, gate: make(chan struct{}), ready: make(chan struct{}, 1)}
		f := newTaskEngineFixtureBase(t, func(c *generation.Service) error { return c.RegisterTextDriver(generation.ProtocolOpenAIChat, d) })
		release := gateReleaser(t, d.gate)
		p, _ := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{Name: "锁", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels()})
		target, _ := f.nodes.CreateNode(f.ctx, "project", "text")
		_, _ = f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "旧正文")
		saveTextConfigFor(t, f, target.ID, p.ID, "MiniMax-M3.1-Flash")
		task, _ := f.nodes.SubmitNodeTask(f.ctx, target.ID)
		<-d.ready
		if _, err := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "进行中修改"); !errors.Is(err, generation.ErrNodeLocked) {
			t.Fatalf("write during stream = %v", err)
		}
		_, _ = f.catalog.AbandonTask(f.ctx, task.ID)
		release()
		waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusAbandoned })
		if _, err := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "放弃后修改"); err != nil {
			t.Fatalf("abandon did not unlock: %v", err)
		}
	})
}

func assertTextPreservedAndUnlocked(t *testing.T, f *taskEngineFixture, nodeID, wantAssetID string) {
	t.Helper()
	detail, _ := f.nodes.GetNode(f.ctx, nodeID)
	if detail.TextBody != "保留正文" || detail.CurrentAssetID != wantAssetID ||
		countRows(t, f, "generation_versions") != 0 || countRows(t, f, "asset_metadata") != 0 {
		t.Fatalf("text node mutated: %#v", detail)
	}
	if _, err := f.nodes.UpdateTextNodeBody(f.ctx, nodeID, "解锁后修改"); err != nil {
		t.Fatalf("text node kept lock: %v", err)
	}
}

func TestTextAbandonPreservesBodyAndRejectsLateChunks(t *testing.T) {
	t.Parallel()
	t.Run("mock_late_chunks", func(t *testing.T) {
		t.Parallel()
		d := &textDriver{chunks: []string{"迟到正文"}, gate: make(chan struct{}), ignoreCancel: true, ready: make(chan struct{}, 1)}
		f := newTaskEngineFixtureBase(t, func(c *generation.Service) error { return c.RegisterTextDriver(generation.ProtocolOpenAIChat, d) })
		release := gateReleaser(t, d.gate)
		p, _ := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{Name: "放弃", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels()})
		target, _ := f.nodes.CreateNode(f.ctx, "project", "text")
		upd, _ := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "保留正文")
		saveTextConfigFor(t, f, target.ID, p.ID, "MiniMax-M3.1-Flash")
		task, _ := f.nodes.SubmitNodeTask(f.ctx, target.ID)
		<-d.ready
		_, _ = f.catalog.AbandonTask(f.ctx, task.ID)
		release()
		waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
			return s.Status == generation.TaskStatusAbandoned && d.streamCount.Load() == 1
		})
		assertTextPreservedAndUnlocked(t, f, target.ID, upd.CurrentAssetID)
	})

	t.Run("loopback_late_sse", func(t *testing.T) {
		t.Skip("TODO(issue-26): restore loopback text SSE tests on new LLMProtocol engine")
		t.Parallel()
		entered, finished, gate := make(chan struct{}), make(chan struct{}), make(chan struct{})
		var eOnce, fOnce sync.Once
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"迟到正文\"}}]}\n\n")
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			eOnce.Do(func() { close(entered) })
			<-gate
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n")
			fOnce.Do(func() { close(finished) })
		}))
		t.Cleanup(srv.Close)
		release := gateReleaser(t, gate)
		f, p := newTextFixture(t, srv.URL, generation.ProtocolOpenAIChat, "abandon-follow", false)
		target, _ := f.nodes.CreateNode(f.ctx, "project", "text")
		upd, _ := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "保留正文")
		saveTextConfigFor(t, f, target.ID, p.ID, "abandon-follow")
		task, _ := f.nodes.SubmitNodeTask(f.ctx, target.ID)
		<-entered
		if ab, err := f.catalog.AbandonTask(f.ctx, task.ID); err != nil || ab.Status != generation.TaskStatusAbandoned {
			t.Fatalf("abandon = %#v, %v", ab, err)
		}
		release()
		select {
		case <-finished:
		case <-waitDeadline(t):
			t.Fatal("server did not finish late stream")
		}
		assertTextPreservedAndUnlocked(t, f, target.ID, upd.CurrentAssetID)
	})
}

// serial: 修改全局 platform.SetLoopbackGuard 状态，禁止并行运行
func TestTextLoopbackGuardRejectsNonLoopbackProvider(t *testing.T) {
	t.Skip("TODO(issue-26): restore loopback text SSE tests on new LLMProtocol engine")
	orig := platform.LoopbackGuardEnabled()
	platform.SetLoopbackGuard(true)
	t.Cleanup(func() { platform.SetLoopbackGuard(orig) })

	f, p := newTextFixture(t, "https://loopback-guard.invalid", generation.ProtocolOpenAIChat, "guard-follow", false)
	if _, err := f.catalog.PingProvider(f.ctx, generation.PingProviderInput{
		ProviderID: p.ID, PresetID: p.PresetID, SiteID: p.SiteID, BaseURL: p.BaseURL,
		APIKeyMode: generation.DraftAPIKeyModeStored,
	}); !errors.Is(err, platform.ErrLoopbackOnly) {
		t.Fatalf("guarded ping error = %v", err)
	}
	target, _ := f.nodes.CreateNode(f.ctx, "project", "text")
	upd, _ := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "保留正文")
	saveTextConfigFor(t, f, target.ID, p.ID, "guard-follow")
	task, _ := f.nodes.SubmitNodeTask(f.ctx, target.ID)
	waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusFailed })
	assertTextPreservedAndUnlocked(t, f, target.ID, upd.CurrentAssetID)
}
