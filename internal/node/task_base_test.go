package node_test

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

type nodeClaimEntry struct {
	once sync.Once
	ch   chan struct{}
}

type nodeClaimGate struct {
	mu      sync.Mutex
	claimed chan string
	entries map[string]*nodeClaimEntry
}

func newNodeClaimGate() *nodeClaimGate {
	return &nodeClaimGate{claimed: make(chan string, 16), entries: map[string]*nodeClaimEntry{}}
}

func (gate *nodeClaimGate) hook(ctx context.Context, taskID, providerID string) {
	entry := &nodeClaimEntry{ch: make(chan struct{})}
	gate.mu.Lock()
	gate.entries[taskID] = entry
	gate.mu.Unlock()
	select {
	case gate.claimed <- taskID:
	case <-ctx.Done():
		return
	}
	select {
	case <-entry.ch:
	case <-ctx.Done():
	}
}

func (gate *nodeClaimGate) release(taskID string) {
	gate.mu.Lock()
	entry := gate.entries[taskID]
	gate.mu.Unlock()
	if entry != nil {
		entry.once.Do(func() { close(entry.ch) })
	}
}

func (gate *nodeClaimGate) releaseAll() {
	gate.mu.Lock()
	defer gate.mu.Unlock()
	for _, entry := range gate.entries {
		entry.once.Do(func() { close(entry.ch) })
	}
}

func waitNodeClaim(t *testing.T, gate *nodeClaimGate, want string) {
	t.Helper()
	deadline := time.NewTimer(5 * time.Second)
	defer deadline.Stop()
	for {
		select {
		case got := <-gate.claimed:
			if got != want {
				t.Fatalf("claimed %s, want %s", got, want)
			}
			return
		case <-deadline.C:
			t.Fatalf("timed out waiting for task %s claim", want)
		}
	}
}

func hookOptions(gate *nodeClaimGate) generation.EngineOptions {
	options := defaultEngineOptions()
	options.Hooks = &generation.EngineTestHooks{OnTaskClaimed: gate.hook}
	return options
}

func snapshotRow(t *testing.T, f *taskEngineFixture, taskID string) (generation.ExecutionSnapshot, string, string, string) {
	t.Helper()
	rows, err := f.store.Query(f.ctx, `SELECT status,submit_evidence,cancel_capability,execution_snapshot_json FROM generation_tasks WHERE id=?`, taskID)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 4 {
		t.Fatalf("snapshot row = %#v", rows.Values)
	}
	status, _ := rows.Values[0][0].(string)
	evidence, _ := rows.Values[0][1].(string)
	if _, ok := rows.Values[0][2].(string); !ok {
		t.Fatalf("snapshot cancel capability has type %T", rows.Values[0][2])
	}
	raw, _ := rows.Values[0][3].(string)
	var snapshot generation.ExecutionSnapshot
	if err := json.Unmarshal([]byte(raw), &snapshot); err != nil {
		t.Fatalf("snapshot json = %s: %v", raw, err)
	}
	return snapshot, raw, status, evidence
}

func findProviderModel(summary generation.ProviderSummary, modelID string) (generation.ProviderModelView, bool) {
	for _, model := range summary.Models {
		if model.ModelID == modelID {
			return model, true
		}
	}
	return generation.ProviderModelView{}, false
}

func saveImageConfig(t *testing.T, f *taskEngineFixture, nodeID, providerID, modelID, mode, prompt string, refs []node.ReferenceSlot) {
	t.Helper()
	model := f.catalog.ResolveModelForNode(f.ctx, providerID, modelID, "image")
	config, err := f.nodes.GetNodeConfig(f.ctx, nodeID)
	if err != nil {
		t.Fatal(err)
	}
	config.ProviderID, config.ModelID, config.InputMode = providerID, modelID, mode
	config.Prompt = promptTokens(prompt)
	config.Params = generation.DefaultParamValues(model.Capabilities, mode)
	config.References = refs
	if _, err := f.nodes.SaveNodeConfig(f.ctx, nodeID, config); err != nil {
		t.Fatal(err)
	}
}

func TestSubmitSnapshotFreezeAndModelMutationUnblocked(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	gate := newNodeClaimGate()
	t.Cleanup(gate.releaseAll)
	f := newTaskEngineFixtureOptions(t, hookOptions(gate), nil)
	fake := testkit.NewMiniMaxFakeServer(t)
	const apiKey = "snapshot-api-key-secret"
	provider, err := f.catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "快照账号", PresetID: "minimax", BaseURL: fake.URL(), APIKey: apiKey,
		Models: []generation.ProviderModelInput{{
			ModelID: "image-01", NodeKind: generation.NodeKindImage,
			Source: generation.ModelSourceBuiltin, Enabled: true,
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	target, err := f.nodes.CreateNodeForTest(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	saveImageConfig(t, f, target.ID, provider.ID, "image-01", "text-to-image", "快照冻结", nil)
	task, err := f.nodes.SubmitNodeTask(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if task.Status != generation.TaskStatusPending || task.SubmitEvidence != generation.SubmitEvidenceNotSent ||
		task.CancelCapability != generation.CancelCapabilityNone || task.ProtectedMode ||
		!slices.Equal(task.AllowedActions, []generation.TaskAllowedAction{generation.TaskActionWithdraw}) {
		t.Fatalf("submitted summary = %#v", task)
	}
	waitNodeClaim(t, gate, task.ID)

	snapshot, raw, status, evidence := snapshotRow(t, f, task.ID)
	if status != "submitting" || evidence != "not_sent" {
		t.Fatalf("in-flight row = status=%s evidence=%s", status, evidence)
	}
	model := f.catalog.ResolveModelForNode(ctx, provider.ID, "image-01", generation.NodeKindImage)
	if snapshot.Version != 1 || snapshot.ProviderID != provider.ID || snapshot.ProviderKind != "preset" ||
		snapshot.PresetID != "minimax" || snapshot.SiteID != "" ||
		snapshot.EffectiveBaseURL != fake.URL() || snapshot.ModelID != "image-01" ||
		snapshot.Binding != generation.ModelBinding("minimax", "image-01").String() ||
		snapshot.NodeKind != generation.NodeKindImage || snapshot.InputMode != "text-to-image" ||
		snapshot.CancelCapability != generation.CancelCapabilityNone || snapshot.LLMCapabilities != nil {
		t.Fatalf("execution snapshot = %#v", snapshot)
	}
	wantParams := generation.EffectiveParamValues(model.Capabilities, "text-to-image", nil)
	if !maps.Equal(snapshot.Params, wantParams) {
		t.Fatalf("frozen params = %v, want %v", snapshot.Params, wantParams)
	}
	if !reflect.DeepEqual(snapshot.Prompt, asset.ArchivedPromptTokensFromText("快照冻结")) {
		t.Fatalf("frozen prompt = %#v", snapshot.Prompt)
	}
	if strings.Contains(raw, apiKey) || strings.Contains(raw, "api_key") {
		t.Fatalf("snapshot leaked credentials: %s", raw)
	}

	disabled, err := f.catalog.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: provider.ID, Name: provider.Name, BaseURL: fake.URL(), APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: []generation.ProviderModelInput{{
			ModelID: "image-01", NodeKind: generation.NodeKindImage,
			Source: generation.ModelSourceBuiltin, Enabled: false,
		}},
	})
	if err != nil {
		t.Fatalf("disable model while task active = %v", err)
	}
	if view, ok := findProviderModel(disabled, "image-01"); !ok || view.Enabled {
		t.Fatalf("disabled model view = %#v", view)
	}
	reboundBinding := generation.ProtocolBinding("minimax", "image").String()
	rebound, err := f.catalog.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: provider.ID, Name: provider.Name, BaseURL: fake.URL(), APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: []generation.ProviderModelInput{{
			ModelID: "image-01", NodeKind: generation.NodeKindImage,
			Source: generation.ModelSourceManual, Enabled: true, Binding: reboundBinding,
		}},
	})
	if err != nil {
		t.Fatalf("rebind model while task active = %v", err)
	}
	if view, ok := findProviderModel(rebound, "image-01"); !ok || view.Binding != reboundBinding || !view.Enabled {
		t.Fatalf("rebound model view = %#v", view)
	}
	removed, err := f.catalog.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: provider.ID, Name: provider.Name, BaseURL: fake.URL(), APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: []generation.ProviderModelInput{},
	})
	if err != nil {
		t.Fatalf("delete model while task active = %v", err)
	}
	if view, ok := findProviderModel(removed, "image-01"); ok && view.Enabled {
		t.Fatalf("deleted model still enabled = %#v", view)
	}
	if err := f.catalog.DeleteProvider(ctx, provider.ID); !errors.Is(err, generation.ErrProviderLocked) {
		t.Fatalf("provider delete during active task = %v", err)
	}
	again, againRaw, againStatus, _ := snapshotRow(t, f, task.ID)
	if againStatus != "submitting" || againRaw != raw || !maps.Equal(again.Params, snapshot.Params) ||
		again.Binding != snapshot.Binding {
		t.Fatalf("frozen snapshot mutated: %s", againRaw)
	}

	gate.release(task.ID)
	finished := waitForTask(t, f.catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded || summary.Status == generation.TaskStatusFailed
	})
	if finished.Status != generation.TaskStatusSucceeded || finished.OutputAssetID == "" {
		t.Fatalf("media task = %#v", finished)
	}
	saveImageConfig(t, f, target.ID, provider.ID, "image-01", "text-to-image", "解锁后保存", nil)
}

func TestExecutionSnapshotFreezesTextCapabilitiesAndVideoCapability(t *testing.T) {
	t.Parallel()
	t.Run("text_llm_capabilities", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		gate := newNodeClaimGate()
		t.Cleanup(gate.releaseAll)
		f := newTaskEngineFixtureOptions(t, hookOptions(gate), nil)
		provider, err := f.catalog.CreateProvider(ctx, generation.CreateProviderInput{
			Name: "文本快照账号", PresetID: "minimax", SiteID: "cn", APIKey: "text-snapshot-secret",
			Models: []generation.ProviderModelInput{{
				ModelID: "MiniMax-M3", NodeKind: generation.NodeKindText,
				Source: generation.ModelSourceBuiltin, Enabled: true,
			}},
		})
		if err != nil {
			t.Fatal(err)
		}
		target, err := f.nodes.CreateNodeForTest(ctx, "project", "text")
		if err != nil {
			t.Fatal(err)
		}
		model := f.catalog.ResolveModelForNode(ctx, provider.ID, "MiniMax-M3", generation.NodeKindText)
		config, err := f.nodes.GetNodeConfig(ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		config.ProviderID, config.ModelID, config.InputMode = provider.ID, "MiniMax-M3", "script"
		config.Prompt = promptTokens("文本快照")
		config.Params = generation.DefaultParamValues(model.Capabilities, "script")
		if _, err := f.nodes.SaveNodeConfig(ctx, target.ID, config); err != nil {
			t.Fatal(err)
		}
		task, err := f.nodes.SubmitNodeTask(ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		waitNodeClaim(t, gate, task.ID)
		snapshot, raw, _, _ := snapshotRow(t, f, task.ID)
		meta, ok := f.catalog.Registry().LookupTextModel("MiniMax-M3")
		if !ok {
			t.Fatal("MiniMax-M3 metadata missing")
		}
		if snapshot.Binding != "llm/openai_chat" || snapshot.CancelCapability != generation.CancelCapabilityNone ||
			snapshot.LLMCapabilities == nil ||
			snapshot.LLMCapabilities.SupportsReasoning != meta.Reasoning ||
			snapshot.LLMCapabilities.SupportsImages != meta.Vision ||
			snapshot.LLMCapabilities.MaxOutputTokens != meta.MaxOutputTokens ||
			snapshot.NodeKind != generation.NodeKindText || snapshot.InputMode != "script" {
			t.Fatalf("text snapshot = %#v meta=%#v", snapshot, meta)
		}
		if strings.Contains(raw, "text-snapshot-secret") || strings.Contains(raw, "api_key") {
			t.Fatalf("text snapshot leaked credentials: %s", raw)
		}
		gate.release(task.ID)
		waitForTask(t, f.catalog, task.ID, func(summary generation.TaskSummary) bool {
			return summary.Status == generation.TaskStatusFailed
		})
	})

	t.Run("video_cancel_capability_and_upload_purpose", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		gate := newNodeClaimGate()
		t.Cleanup(gate.releaseAll)
		f := newTaskEngineFixtureOptions(t, hookOptions(gate), nil)
		provider, err := f.catalog.CreateProvider(ctx, generation.CreateProviderInput{
			Name: "视频快照账号", PresetID: "minimax", SiteID: "cn", APIKey: "video-snapshot-secret",
			Models: []generation.ProviderModelInput{{
				ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo,
				Source: generation.ModelSourceBuiltin, Enabled: true,
			}},
		})
		if err != nil {
			t.Fatal(err)
		}
		ref := importTestImage(t, f.assets, "project", "snapshot-ref.png", 4, 3)
		target, err := f.nodes.CreateNodeForTest(ctx, "project", "video")
		if err != nil {
			t.Fatal(err)
		}
		model := f.catalog.ResolveModelForNode(ctx, provider.ID, "MiniMax-H3", generation.NodeKindVideo)
		config, err := f.nodes.GetNodeConfig(ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		config.ProviderID, config.ModelID, config.InputMode = provider.ID, "MiniMax-H3", "omni-reference"
		config.Prompt = promptTokens("视频快照")
		config.Params = generation.DefaultParamValues(model.Capabilities, "omni-reference")
		config.References = []node.ReferenceSlot{{Kind: "independent_asset", AssetID: ref.ID, Role: "reference"}}
		if _, err := f.nodes.SaveNodeConfig(ctx, target.ID, config); err != nil {
			t.Fatal(err)
		}
		task, err := f.nodes.SubmitNodeTask(ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		waitNodeClaim(t, gate, task.ID)
		snapshot, _, _, _ := snapshotRow(t, f, task.ID)
		if snapshot.CancelCapability != generation.CancelCapabilityQueuedOnly ||
			snapshot.Binding != generation.ModelBinding("minimax", "MiniMax-H3").String() ||
			!slices.Contains(snapshot.UploadPurposes, "video_generation_input") ||
			len(snapshot.Inputs) != 1 || snapshot.Inputs[0].MIMEType != "image/png" {
			t.Fatalf("video snapshot = %#v", snapshot)
		}
		gate.release(task.ID)
		waitForTask(t, f.catalog, task.ID, func(summary generation.TaskSummary) bool {
			return summary.Status == generation.TaskStatusFailed
		})
	})
}

func TestSubmitNodeTaskPreflightErrors(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	f := newTaskEngineFixture(t)
	provider, err := f.catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "预检账号", PresetID: "minimax", SiteID: "cn",
		Models: []generation.ProviderModelInput{
			{ModelID: "image-01", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceBuiltin, Enabled: true},
			{ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceBuiltin, Enabled: true},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	target, err := f.nodes.CreateNodeForTest(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	saveImageConfig(t, f, target.ID, provider.ID, "image-01", "text-to-image", "预检", nil)
	addErrCode := func(t *testing.T, err error, code string) {
		t.Helper()
		appErr, ok := platform.AsAppError(err)
		if !ok || appErr.Code != code {
			t.Fatalf("err = %v, want code %s", err, code)
		}
	}
	if _, err := f.catalog.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: provider.ID, Name: provider.Name, SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: []generation.ProviderModelInput{
			{ModelID: "image-01", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceBuiltin, Enabled: false},
			{ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceBuiltin, Enabled: true},
		},
	}); err != nil {
		t.Fatal(err)
	}
	_, err = f.nodes.SubmitNodeTask(ctx, target.ID)
	addErrCode(t, err, "model_disabled")

	config, _ := f.nodes.GetNodeConfig(ctx, target.ID)
	config.ProviderID, config.ModelID = provider.ID, "missing-model"
	if _, err := f.nodes.SaveNodeConfig(ctx, target.ID, config); err != nil {
		t.Fatal(err)
	}
	_, err = f.nodes.SubmitNodeTask(ctx, target.ID)
	addErrCode(t, err, "model_unavailable_reselect")

	config, _ = f.nodes.GetNodeConfig(ctx, target.ID)
	config.ProviderID, config.ModelID = "missing-provider", "image-01"
	if _, err := f.nodes.SaveNodeConfig(ctx, target.ID, config); err != nil {
		t.Fatal(err)
	}
	_, err = f.nodes.SubmitNodeTask(ctx, target.ID)
	addErrCode(t, err, "provider_unavailable_reselect")

	// ExtraValidator 失败返回结构化 config_validation_failed
	video, err := f.nodes.CreateNodeForTest(ctx, "project", "video")
	if err != nil {
		t.Fatal(err)
	}
	videoModel := f.catalog.ResolveModelForNode(ctx, provider.ID, "MiniMax-H3", generation.NodeKindVideo)
	videoConfig, err := f.nodes.GetNodeConfig(ctx, video.ID)
	if err != nil {
		t.Fatal(err)
	}
	videoConfig.ProviderID, videoConfig.ModelID, videoConfig.InputMode = provider.ID, "MiniMax-H3", "omni-reference"
	videoConfig.Prompt = promptTokens("自适应比例")
	videoConfig.Params = generation.DefaultParamValues(videoModel.Capabilities, "omni-reference")
	videoConfig.Params["aspect_ratio"] = "adaptive"
	if _, err := f.nodes.SaveNodeConfig(ctx, video.ID, videoConfig); err != nil {
		t.Fatal(err)
	}
	_, err = f.nodes.SubmitNodeTask(ctx, video.ID)
	appErr, ok := platform.AsAppError(err)
	if !ok || appErr.Code != "config_validation_failed" {
		t.Fatalf("extra validator err = %v", err)
	}
	found := false
	for _, issue := range appErr.Issues {
		if issue.Code == "video_adaptive_ratio_requires_media" {
			found = true
		}
	}
	if !found {
		t.Fatalf("extra validator issues = %#v", appErr.Issues)
	}
	if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM generation_tasks") != 0 {
		t.Fatal("failed preflight created task rows")
	}
}

func TestProtectedModeSubmitReturnsProviderStoreProtected(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	f := newTaskEngineFixtureAt(t, "", "", dataDir, defaultEngineOptions(), nil)
	provider, err := f.catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "保护预检账号", PresetID: "minimax", SiteID: "cn",
		Models: []generation.ProviderModelInput{{
			ModelID: "image-01", NodeKind: generation.NodeKindImage,
			Source: generation.ModelSourceBuiltin, Enabled: true,
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	target, err := f.nodes.CreateNodeForTest(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	saveImageConfig(t, f, target.ID, provider.ID, "image-01", "text-to-image", "保护态提交", nil)
	corrupt := []byte(`{"schema_version":1,"providers":[`)
	if err := os.WriteFile(filepath.Join(dataDir, "providers.json"), corrupt, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "providers.json.bak"), corrupt, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := f.catalog.ReloadProviders(ctx); err != nil {
		t.Fatal(err)
	}
	_, err = f.nodes.SubmitNodeTask(ctx, target.ID)
	if !errors.Is(err, generation.ErrProviderStoreProtected) {
		t.Fatalf("protected submit err = %v", err)
	}
	appErr, ok := platform.AsAppError(err)
	if !ok || appErr.Code != "provider_store_protected" {
		t.Fatalf("protected app err = %v", err)
	}
	if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM generation_tasks") != 0 {
		t.Fatal("protected submit created task rows")
	}
}
