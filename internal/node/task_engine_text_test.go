package node_test

import (
	"context"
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

func writeSSEFrame(w io.Writer, fl http.Flusher, ev string, payload any) {
	if ev != "" {
		_, _ = fmt.Fprintf(w, "event: %s\n", ev)
	}
	encoded, _ := json.Marshal(payload)
	_, _ = fmt.Fprintf(w, "data: %s\n\n", encoded)
	if fl != nil {
		fl.Flush()
	}
}

func writeProtocolSSE(w http.ResponseWriter, protocol, body string) {
	fl, _ := w.(http.Flusher)
	runes := []rune(body)
	chunks := []string{body}
	if len(runes) >= 2 {
		mid := len(runes) / 2
		chunks = []string{string(runes[:mid]), string(runes[mid:])}
	}
	for _, chunk := range chunks {
		switch protocol {
		case generation.ProtocolOpenAIChat:
			writeSSEFrame(w, fl, "", map[string]any{"choices": []any{map[string]any{"delta": map[string]any{"content": chunk}}}})
		case generation.ProtocolOpenAIResponses:
			writeSSEFrame(w, fl, "response.output_text.delta", map[string]any{"type": "response.output_text.delta", "delta": chunk})
		case generation.ProtocolAnthropicMessages:
			writeSSEFrame(w, fl, "content_block_delta", map[string]any{"type": "content_block_delta", "delta": map[string]string{"type": "text_delta", "text": chunk}})
		case generation.ProtocolGoogleGemini:
			writeSSEFrame(w, fl, "", map[string]any{"candidates": []any{map[string]any{"content": map[string]any{"parts": []any{map[string]string{"text": chunk}}}}}})
		}
	}
	switch protocol {
	case generation.ProtocolOpenAIChat:
		writeSSEFrame(w, fl, "", map[string]any{"choices": []any{map[string]any{"delta": map[string]string{}, "finish_reason": "stop"}}})
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
		if fl != nil {
			fl.Flush()
		}
	case generation.ProtocolOpenAIResponses:
		writeSSEFrame(w, fl, "response.completed", map[string]any{"type": "response.completed"})
	case generation.ProtocolAnthropicMessages:
		writeSSEFrame(w, fl, "message_delta", map[string]any{"type": "message_delta", "delta": map[string]string{"stop_reason": "end_turn"}})
		writeSSEFrame(w, fl, "message_stop", map[string]any{"type": "message_stop"})
	case generation.ProtocolGoogleGemini:
		writeSSEFrame(w, fl, "", map[string]any{"candidates": []any{map[string]any{"content": map[string]any{"parts": []any{}}, "finishReason": "STOP"}}})
	}
}

func visionOverrides() *generation.TextOverrides {
	vision := true
	return &generation.TextOverrides{Vision: &vision}
}

func newTextFixture(t *testing.T, url, protocol, modelID string, preset bool) (*taskEngineFixture, generation.ProviderSummary) {
	t.Helper()
	return newTextFixtureWithOverrides(t, url, protocol, modelID, preset, visionOverrides())
}

func newTextFixtureWithOverrides(
	t *testing.T,
	url, protocol, modelID string,
	preset bool,
	overrides *generation.TextOverrides,
) (*taskEngineFixture, generation.ProviderSummary) {
	t.Helper()
	f := newTaskEngineFixtureBase(t, nil)
	in := generation.CreateProviderInput{
		Name: modelID, BaseURL: url, APIKey: "loopback-key",
	}
	if preset {
		in.PresetID, in.SiteID, in.APIKey = "minimax", "", "minimax-loopback-key"
		in.Models = []generation.ProviderModelInput{{
			ModelID: modelID, NodeKind: generation.NodeKindText,
			Source: generation.ModelSourceBuiltin, Enabled: true,
			Text: &generation.TextModelInput{Overrides: overrides},
		}}
	} else {
		in.Models = []generation.ProviderModelInput{{
			ModelID: modelID, NodeKind: generation.NodeKindText,
			Source: generation.ModelSourceManual, Enabled: true, Binding: "llm/" + protocol,
			Text: &generation.TextModelInput{Overrides: overrides},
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
	if _, err := f.nodes.SaveNodeConfig(f.ctx, nodeID, node.NodeConfig{
		ProviderID: providerID, ModelID: modelID, InputMode: "script",
		Prompt: promptTokens("生成旁白"), Params: params,
	}); err != nil {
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
	if err := json.Unmarshal(req.Body, &root); err != nil {
		t.Fatalf("payload json = %s: %v", req.Body, err)
	}
	if _, hasTemperature := root["temperature"]; hasTemperature {
		t.Fatalf("%s payload unexpectedly carried temperature: %s", protocol, req.Body)
	}
	if protocol == generation.ProtocolGoogleGemini {
		parts := root["contents"].([]any)[0].(map[string]any)["parts"].([]any)
		if parts[0].(map[string]any)["text"] != wantText {
			t.Fatalf("gemini text = %v", parts[0])
		}
		if imgB64 != "" {
			in := parts[1].(map[string]any)["inlineData"].(map[string]any)
			if in["mimeType"] != "image/png" || in["data"] != imgB64 {
				t.Fatalf("gemini image payload = %s", req.Body)
			}
		}
		return
	}
	if root["model"] != wantModel || root["stream"] != true {
		t.Fatalf("%s envelope = %s", protocol, req.Body)
	}
	if protocol == generation.ProtocolOpenAIChat && imgB64 == "" {
		if got := root["messages"].([]any)[0].(map[string]any)["content"]; got != wantText {
			t.Fatalf("openai chat text content = %v", got)
		}
		return
	}
	var parts []any
	if protocol == generation.ProtocolOpenAIResponses {
		parts = root["input"].([]any)[0].(map[string]any)["content"].([]any)
	} else {
		parts = root["messages"].([]any)[0].(map[string]any)["content"].([]any)
	}
	p0 := parts[0].(map[string]any)
	switch protocol {
	case generation.ProtocolOpenAIChat:
		if p0["type"] != "text" || p0["text"] != wantText {
			t.Fatalf("openai chat text part = %#v", p0)
		}
		if imgB64 != "" {
			p1 := parts[1].(map[string]any)
			if p1["image_url"].(map[string]any)["url"] != "data:image/png;base64,"+imgB64 {
				t.Fatalf("openai chat image part = %s", req.Body)
			}
		}
	case generation.ProtocolOpenAIResponses:
		if p0["type"] != "input_text" || p0["text"] != wantText {
			t.Fatalf("responses text part = %#v", p0)
		}
		if imgB64 != "" {
			p1 := parts[1].(map[string]any)
			if p1["type"] != "input_image" || p1["image_url"] != "data:image/png;base64,"+imgB64 {
				t.Fatalf("responses image part = %s", req.Body)
			}
		}
	case generation.ProtocolAnthropicMessages:
		if p0["type"] != "text" || p0["text"] != wantText {
			t.Fatalf("anthropic text part = %#v", p0)
		}
		if imgB64 != "" {
			p1 := parts[1].(map[string]any)
			src := p1["source"].(map[string]any)
			if p1["type"] != "image" || src["media_type"] != "image/png" || src["data"] != imgB64 {
				t.Fatalf("anthropic image part = %s", req.Body)
			}
		}
	}
}

func TestTextLoopbackFourProtocolsReviseBodyInPlace(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name, protocol, modelID, apiKey, path string
		preset                                bool
	}{
		{"openai_chat_custom", generation.ProtocolOpenAIChat, "custom-chat", "loopback-key", "/v1/chat/completions", false},
		{"openai_chat_minimax_m3_1_flash", generation.ProtocolOpenAIChat, "MiniMax-M3.1-Flash", "minimax-loopback-key", "/v1/chat/completions", true},
		{"openai_chat_minimax_m3", generation.ProtocolOpenAIChat, "MiniMax-M3", "minimax-loopback-key", "/v1/chat/completions", true},
		{"openai_responses_custom", generation.ProtocolOpenAIResponses, "responses-loopback", "loopback-key", "/v1/responses", false},
		{"anthropic_messages_custom", generation.ProtocolAnthropicMessages, "claude-loopback", "loopback-key", "/v1/messages", false},
		{"google_gemini_custom", generation.ProtocolGoogleGemini, "gemini-loopback", "loopback-key", "/v1beta/models/gemini-loopback:streamGenerateContent", false},
	} {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			srv, reqs := newLoopbackTextServer(t, tc.protocol, "第一版正文", "第二版正文")
			f, p := newTextFixture(t, srv.URL, tc.protocol, tc.modelID, tc.preset)
			target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
			saveTextConfigFor(t, f, target.ID, p.ID, tc.modelID)
			upstream, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
			_, _ = f.nodes.UpdateTextNodeBody(f.ctx, upstream.ID, "上游正文")
			_ = f.nodes.AddNodeReference(f.ctx, upstream.ID, target.ID)

			s1, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
			if err != nil {
				t.Fatalf("submit 1: %v", err)
			}
			s1 = waitForTask(t, f.catalog, s1.ID, func(s generation.TaskSummary) bool {
				return s.Status == generation.TaskStatusSucceeded || s.Status == generation.TaskStatusFailed
			})
			if s1.Status != generation.TaskStatusSucceeded {
				t.Fatalf("task 1 = %#v", s1)
			}
			req1 := <-reqs
			assertTextPayload(t, tc.protocol, req1, tc.apiKey, tc.path, tc.modelID, "上游正文\n\n生成旁白", "")
			d1, _ := f.nodes.GetNode(f.ctx, target.ID)
			if d1.TextBody != "第一版正文" || d1.CurrentAssetID != s1.OutputAssetID || !d1.TypeLocked ||
				countRows(t, f, "generation_versions") != 0 || countRows(t, f, "asset_metadata") != 0 {
				t.Fatalf("first revision = %#v", d1)
			}

			s2, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
			if err != nil {
				t.Fatalf("submit 2: %v", err)
			}
			s2 = waitForTask(t, f.catalog, s2.ID, func(s generation.TaskSummary) bool {
				return s.Status == generation.TaskStatusSucceeded || s.Status == generation.TaskStatusFailed
			})
			if s2.Status != generation.TaskStatusSucceeded {
				t.Fatalf("task 2 = %#v", s2)
			}
			req2 := <-reqs
			assertTextPayload(t, tc.protocol, req2, tc.apiKey, tc.path, tc.modelID, "上游正文\n\n生成旁白", "")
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
			target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
			upd, _ := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "共享原正文")
			holder, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
			tc.hold(t, f, holder.ID, upd.CurrentAssetID)
			saveTextConfigFor(t, f, target.ID, p.ID, "copy-on-write")
			task, _ := f.nodes.SubmitNodeTask(f.ctx, target.ID)
			task = waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
				return s.Status == generation.TaskStatusSucceeded || s.Status == generation.TaskStatusFailed
			})
			if task.Status != generation.TaskStatusSucceeded {
				t.Fatalf("task = %#v", task)
			}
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
		upstream, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
		downstream, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "image")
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
			s = waitForTask(t, f.catalog, s.ID, func(st generation.TaskSummary) bool {
				return st.Status == generation.TaskStatusSucceeded || st.Status == generation.TaskStatusFailed
			})
			if s.Status != generation.TaskStatusSucceeded {
				t.Fatalf("revision task = %#v", s)
			}
			rec.WaitFor(t, 3*time.Second, note, func(c platform.Change) bool { return c.Resource == platform.NodeResource && c.ID == upstream.ID })
			return s
		}
		s1 := runRev("upstream change")
		check(s1.OutputAssetID)
		holder, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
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
		{"truncated_stream", "stream_truncated", map[string]string{}, func(w http.ResponseWriter, _ *http.Request) {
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
			t.Parallel()
			srv := httptest.NewServer(tc.handler)
			t.Cleanup(srv.Close)
			f, p := newTextFixture(t, srv.URL, generation.ProtocolOpenAIChat, "failure", false)
			target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
			upd, _ := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "保留正文")
			saveTextConfigFor(t, f, target.ID, p.ID, "failure")
			task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
			if err != nil {
				t.Fatalf("submit: %v", err)
			}
			failed := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
				return s.Status == generation.TaskStatusFailed
			})
			detail, _ := f.nodes.GetNode(f.ctx, target.ID)
			wantParams := tc.wantParams
			if wantParams == nil {
				wantParams = map[string]string{}
			}
			if failed.ErrorCode != tc.wantCode || !maps.Equal(failed.ErrorParams, wantParams) || detail.TextBody != "保留正文" ||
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
		entered := make(chan struct{})
		gate := make(chan struct{})
		release := gateReleaser(t, gate)
		var once sync.Once
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			fl := w.(http.Flusher)
			writeSSEFrame(w, fl, "", map[string]any{"choices": []any{map[string]any{"delta": map[string]any{"content": "进行中"}}}})
			once.Do(func() { close(entered) })
			<-gate
			writeSSEFrame(w, fl, "", map[string]any{"choices": []any{map[string]any{"delta": map[string]string{}, "finish_reason": "stop"}}})
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
			fl.Flush()
		}))
		t.Cleanup(srv.Close)
		f, p := newTextFixture(t, srv.URL, generation.ProtocolOpenAIChat, "lock-follow", false)
		target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
		_, _ = f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "旧正文")
		saveTextConfigFor(t, f, target.ID, p.ID, "lock-follow")
		task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
		if err != nil {
			t.Fatalf("submit: %v", err)
		}
		select {
		case <-entered:
		case <-waitDeadline(t):
			t.Fatal("stream did not start")
		}
		if _, err := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "进行中修改"); !errors.Is(err, generation.ErrNodeLocked) {
			t.Fatalf("write during stream = %v", err)
		}
		release()
		done := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
			return s.Status == generation.TaskStatusSucceeded || s.Status == generation.TaskStatusFailed
		})
		if done.Status != generation.TaskStatusSucceeded || done.OutputAssetID == "" {
			t.Fatalf("task = %#v", done)
		}
		if _, err := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "完成后修改"); err != nil {
			t.Fatalf("stream completion did not unlock: %v", err)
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
	entered, gate := make(chan struct{}), make(chan struct{})
	release := gateReleaser(t, gate)
	var once sync.Once
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fl := w.(http.Flusher)
		writeSSEFrame(w, fl, "", map[string]any{"choices": []any{map[string]any{"delta": map[string]any{"content": "迟到正文"}}}})
		once.Do(func() { close(entered) })
		<-gate
		// 直接结束响应且不发送完成信号，模拟异常 EOF 与半截正文
	}))
	t.Cleanup(srv.Close)
	f, p := newTextFixture(t, srv.URL, generation.ProtocolOpenAIChat, "abandon-follow", false)
	target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
	upd, _ := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "保留正文")
	saveTextConfigFor(t, f, target.ID, p.ID, "abandon-follow")
	task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
	if err != nil {
		t.Fatalf("submit: %v", err)
	}
	select {
	case <-entered:
	case <-waitDeadline(t):
		t.Fatal("stream did not start")
	}
	if ab, err := f.catalog.AbandonTask(f.ctx, task.ID); !errors.Is(err, generation.ErrTaskStateConflict) {
		t.Fatalf("abandon text running = %#v, %v", ab, err)
	}
	release()
	failed := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusFailed
	})
	if failed.ErrorCode != "stream_truncated" {
		t.Fatalf("truncated task = %#v", failed)
	}
	assertTextPreservedAndUnlocked(t, f, target.ID, upd.CurrentAssetID)
}

// serial: 修改全局 platform.SetLoopbackGuard 状态，禁止并行运行
func TestTextLoopbackGuardRejectsNonLoopbackProvider(t *testing.T) {
	orig := platform.LoopbackGuardEnabled()
	platform.SetLoopbackGuard(true)
	t.Cleanup(func() { platform.SetLoopbackGuard(orig) })

	f, p := newTextFixture(t, "https://loopback-guard.invalid", generation.ProtocolOpenAIChat, "guard-follow", false)
	ping, err := f.catalog.PingProvider(f.ctx, generation.PingProviderInput{
		ProviderID: p.ID, PresetID: p.PresetID, SiteID: p.SiteID, BaseURL: p.BaseURL,
		APIKeyMode: generation.DraftAPIKeyModeStored,
		Models: []generation.DraftModelBindingInput{{
			ModelID: "guard-follow", NodeKind: generation.NodeKindText,
			Binding: "llm/openai_chat", Enabled: true,
		}},
	})
	if err != nil || ping.Status != generation.PingStatusFailed || len(ping.Items) != 1 ||
		ping.Items[0].Error == nil || ping.Items[0].Error.Code != platform.ErrLoopbackOnly.Code {
		t.Fatalf("guarded ping = %#v, %v", ping, err)
	}
	target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
	upd, _ := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "保留正文")
	saveTextConfigFor(t, f, target.ID, p.ID, "guard-follow")
	task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
	if err != nil {
		t.Fatalf("submit: %v", err)
	}
	failed := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusFailed
	})
	if failed.ErrorCode != "loopback_blocked" {
		t.Fatalf("guarded task = %#v", failed)
	}
	assertTextPreservedAndUnlocked(t, f, target.ID, upd.CurrentAssetID)
}

func TestTextReasoningOnlyFailsWithoutOverwriting(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fl := w.(http.Flusher)
		writeSSEFrame(w, fl, "", map[string]any{"choices": []any{map[string]any{"delta": map[string]any{"reasoning_content": "仅思考"}}}})
		writeSSEFrame(w, fl, "", map[string]any{"choices": []any{map[string]any{"delta": map[string]string{}, "finish_reason": "stop"}}})
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
		fl.Flush()
	}))
	t.Cleanup(srv.Close)
	reasoning := true
	f, p := newTextFixtureWithOverrides(t, srv.URL, generation.ProtocolOpenAIChat, "reasoning-only", false, &generation.TextOverrides{Vision: boolPtr(true), Reasoning: &reasoning})
	target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
	upd, _ := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "保留正文")
	saveTextConfigFor(t, f, target.ID, p.ID, "reasoning-only")
	task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
	if err != nil {
		t.Fatalf("submit: %v", err)
	}
	failed := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusFailed
	})
	if failed.ErrorCode != "empty_text_output" {
		t.Fatalf("reasoning-only task = %#v", failed)
	}
	detail, _ := f.nodes.GetNode(f.ctx, target.ID)
	if detail.TextBody != "保留正文" || detail.CurrentAssetID != upd.CurrentAssetID {
		t.Fatalf("reasoning-only mutated node: %#v", detail)
	}
}

type recordingOverwriteCoordinator struct {
	lockCalls   int
	recordCalls int
}

func (c *recordingOverwriteCoordinator) WithProjectExecLock(_ string, fn func(func(generation.TextOverwriteSnapshot)) error) error {
	c.lockCalls++
	return fn(func(generation.TextOverwriteSnapshot) {
		c.recordCalls++
	})
}

func TestSubmitNodeTasksSkipUndoSerializesWithoutRecordingOverwrite(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fl := w.(http.Flusher)
		writeSSEFrame(w, fl, "", map[string]any{"choices": []any{map[string]any{"delta": map[string]any{"content": "新正文"}}}})
		writeSSEFrame(w, fl, "", map[string]any{"choices": []any{map[string]any{"delta": map[string]string{}, "finish_reason": "stop"}}})
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
		fl.Flush()
	}))
	t.Cleanup(srv.Close)

	f, p := newTextFixture(t, srv.URL, generation.ProtocolOpenAIChat, "skip-undo", false)
	coord := &recordingOverwriteCoordinator{}
	f.catalog.AttachTextOverwriteCoordinator(coord)

	// 1. CLI-originated SkipUndo=true: still acquires WithProjectExecLock, never calls recordOverwrite.
	cliNode, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
	_, _ = f.nodes.UpdateTextNodeBody(f.ctx, cliNode.ID, "原正文")
	saveTextConfigFor(t, f, cliNode.ID, p.ID, "skip-undo")
	tasks, err := f.nodes.SubmitNodeTasks(f.ctx, cliNode.ID, node.SubmitNodeOptions{SkipUndo: true})
	if err != nil || len(tasks) != 1 {
		t.Fatalf("SubmitNodeTasks(SkipUndo) = (%#v, %v)", tasks, err)
	}
	waitForTask(t, f.catalog, tasks[0].ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded
	})
	if coord.lockCalls != 1 || coord.recordCalls != 0 {
		t.Fatalf("after SkipUndo task: lockCalls=%d recordCalls=%d, want (1, 0)", coord.lockCalls, coord.recordCalls)
	}

	// 2. Desktop SubmitNodeTask (SkipUndo=false): both locks and records overwrite undo.
	deskNode, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
	_, _ = f.nodes.UpdateTextNodeBody(f.ctx, deskNode.ID, "原正文")
	saveTextConfigFor(t, f, deskNode.ID, p.ID, "skip-undo")
	task, err := f.nodes.SubmitNodeTask(f.ctx, deskNode.ID)
	if err != nil {
		t.Fatalf("SubmitNodeTask: %v", err)
	}
	waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded
	})
	if coord.lockCalls != 2 || coord.recordCalls != 1 {
		t.Fatalf("after desktop task: lockCalls=%d recordCalls=%d, want (2, 1)", coord.lockCalls, coord.recordCalls)
	}
}

func boolPtr(value bool) *bool { return &value }
