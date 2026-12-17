package node_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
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

func TestSubmitSyncImageArchivesVersionAndTaskAtomically(t *testing.T) {
	t.Parallel()
	output := testkit.PNG(9, 6)
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetMediaBytes(output, nil, nil)
	gate := newNodeClaimGate()
	t.Cleanup(gate.releaseAll)
	f := newMiniMaxEnv(t, hookOptions(gate))
	provider := createMiniMaxProvider(t, f, "同步归档账号", fake.URL(), "sync-archive-key")

	summary := submitImageTask(t, f, provider.ID, "薄雾中的灯塔")
	waitNodeClaim(t, gate, summary.ID)
	cur, err := f.catalog.GetTask(f.ctx, summary.ID)
	if err != nil {
		t.Fatal(err)
	}
	if cur.Status != generation.TaskStatusSubmitting || cur.SubmitEvidence != generation.SubmitEvidenceNotSent ||
		cur.RemoteTaskID != "" || cur.NodeID != summary.NodeID || cur.ModelID != "image-01" {
		t.Fatalf("submitting = %#v", cur)
	}
	gate.release(summary.ID)

	finished := waitForTask(t, f.catalog, summary.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded
	})
	detail, err := f.nodes.GetNode(f.ctx, summary.NodeID)
	if err != nil {
		t.Fatal(err)
	}
	outAsset, err := f.assets.GetAsset(f.ctx, finished.OutputAssetID)
	if err != nil {
		t.Fatal(err)
	}
	archived, err := f.assets.OpenBlob(f.ctx, outAsset.BlobID)
	if err != nil {
		t.Fatal(err)
	}
	data, readErr := io.ReadAll(archived)
	_ = archived.Close()
	if readErr != nil {
		t.Fatal(readErr)
	}
	versionRows, err := f.store.Query(f.ctx, "SELECT version_number,output_asset_id FROM generation_versions WHERE task_id=?", summary.ID)
	if err != nil {
		t.Fatal(err)
	}
	taskRows, err := f.store.Query(f.ctx, "SELECT output_asset_id,submit_evidence FROM generation_tasks WHERE id=?", summary.ID)
	if err != nil {
		t.Fatal(err)
	}
	if finished.OutputAssetID == "" || finished.FinishedAt == 0 || finished.UpdatedAt != finished.FinishedAt ||
		finished.Progress != 1 || finished.SubmitEvidence != generation.SubmitEvidenceAccepted ||
		detail.CurrentAssetID != finished.OutputAssetID || detail.SelectedVersionID == "" || detail.NextVersionNumber != 2 || !detail.TypeLocked ||
		!bytes.Equal(data, output) || len(versionRows.Values) != 1 || versionRows.Values[0][1] != finished.OutputAssetID ||
		len(taskRows.Values) != 1 || taskRows.Values[0][0] != finished.OutputAssetID || taskRows.Values[0][1] != string(generation.SubmitEvidenceAccepted) ||
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID) != 0 {
		t.Fatalf("sync archive invariant broken: fin=%#v detail=%#v versions=%#v taskRows=%#v", finished, detail, versionRows.Values, taskRows.Values)
	}
	if fake.Count("/v1/image_generation") != 1 {
		t.Fatalf("submit requests = %d", fake.Count("/v1/image_generation"))
	}
	if len(fake.Requests("/v1/image_generation")) != 1 || fake.Requests("/v1/image_generation")[0].Auth != "Bearer sync-archive-key" {
		t.Fatalf("submit request auth = %#v", fake.Requests("/v1/image_generation"))
	}
}

func TestLoopbackSyncImageDeliversResponseBodyDirectly(t *testing.T) {
	t.Parallel()
	output := testkit.PNG(11, 7)
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetMediaBytes(output, nil, nil)
	f := newMiniMaxEnv(t, defaultEngineOptions())
	provider := createMiniMaxProvider(t, f, "同步回环", fake.URL(), "loopback-sync-key")

	task := submitImageTask(t, f, provider.ID, "同步回环")
	finished := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded
	})
	outAsset, err := f.assets.GetAsset(f.ctx, finished.OutputAssetID)
	if err != nil {
		t.Fatal(err)
	}
	blob, err := f.assets.OpenBlob(f.ctx, outAsset.BlobID)
	if err != nil {
		t.Fatal(err)
	}
	data, readErr := io.ReadAll(blob)
	_ = blob.Close()
	if readErr != nil {
		t.Fatal(readErr)
	}
	detail, err := f.nodes.GetNode(f.ctx, task.NodeID)
	if err != nil {
		t.Fatal(err)
	}
	meta, err := f.assets.GetAssetMetadata(f.ctx, finished.OutputAssetID)
	if err != nil || meta == nil {
		t.Fatalf("metadata = %#v err=%v", meta, err)
	}
	model := f.catalog.ResolveModelForNode(f.ctx, provider.ID, "image-01", generation.NodeKindImage)
	wantParams := generation.DefaultParamValues(model.Capabilities, "text-to-image")
	gotParams := map[string]string{}
	if err := json.Unmarshal([]byte(meta.ParamsJSON), &gotParams); err != nil {
		t.Fatal(err)
	}
	rows, err := f.store.Query(f.ctx, `SELECT provider_id,model_id,input_mode,prompt FROM generation_tasks WHERE id=?`, task.ID)
	if err != nil {
		t.Fatal(err)
	}
	storedTaskPrompt, decodeErr := asset.DecodeArchivedPromptTokens(rows.Values[0][3].(string))
	wantPrompt := asset.ArchivedPromptTokensFromText("同步回环")
	if decodeErr != nil || fake.Count("/v1/image_generation") != 1 || fake.Count("/v1/query/video_generation") != 0 ||
		fake.Count("/media/out.png") != 0 || !bytes.Equal(data, output) || detail.SelectedVersionID == "" ||
		!asset.ArchivedPromptTokensEqual(meta.Prompt, wantPrompt) || len(gotParams) != len(wantParams) ||
		len(rows.Values) != 1 || rows.Values[0][0] != provider.ID || rows.Values[0][1] != "image-01" ||
		rows.Values[0][2] != "text-to-image" || !asset.ArchivedPromptTokensEqual(storedTaskPrompt, wantPrompt) {
		t.Fatalf("loopback sync mismatch: fin=%#v meta=%#v decodeErr=%v reqs=%d", finished, meta, decodeErr, fake.Count("/v1/image_generation"))
	}
	for k, v := range wantParams {
		if gotParams[k] != v {
			t.Fatalf("param %s = %q, want %q", k, gotParams[k], v)
		}
	}
	if len(meta.Inputs) != 0 {
		t.Fatalf("unexpected inputs: %#v", meta.Inputs)
	}
}

func TestSubmitRejectionsAndWarnings(t *testing.T) {
	t.Parallel()
	t.Run("empty_linked_reference_rejected", func(t *testing.T) {
		t.Parallel()
		fake := testkit.NewMiniMaxFakeServer(t)
		f := newMiniMaxEnv(t, defaultEngineOptions())
		provider := createMiniMaxProvider(t, f, "空参考", fake.URL(), "empty-ref-key")
		src, err := f.nodes.CreateNode(f.ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		dst, err := f.nodes.CreateNode(f.ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		if err := f.nodes.AddNodeReference(f.ctx, src.ID, dst.ID); err != nil {
			t.Fatal(err)
		}
		model := f.catalog.ResolveModelForNode(f.ctx, provider.ID, "image-01", generation.NodeKindImage)
		config, err := f.nodes.GetNodeConfig(f.ctx, dst.ID)
		if err != nil {
			t.Fatal(err)
		}
		config.ProviderID, config.ModelID, config.InputMode = provider.ID, "image-01", "reference"
		config.Prompt = promptTokens("使用空参考")
		config.Params = generation.DefaultParamValues(model.Capabilities, "reference")
		config.References = []node.ReferenceSlot{{Kind: "node_reference", SourceNodeID: src.ID, Role: "reference"}}
		if _, err := f.nodes.SaveNodeConfig(f.ctx, dst.ID, config); err != nil {
			t.Fatal(err)
		}
		if _, err := f.nodes.SubmitNodeTask(f.ctx, dst.ID); err == nil {
			t.Fatal("empty reference submit unexpectedly succeeded")
		} else {
			appErr := appErrorCode(t, err)
			if appErr.Code != "config_validation_failed" ||
				!hasAppErrorIssueWith(appErr, "role_required", map[string]string{"min": "1", "role": "reference"}) {
				t.Fatalf("empty ref err = %v", err)
			}
		}
		if fake.Count("/v1/image_generation") != 0 || countRows(t, f, "generation_tasks") != 0 || countRows(t, f, "generation_task_inputs") != 0 {
			t.Fatal("rejected submit mutated state")
		}
	})

	t.Run("video_submits_with_explicit_params", func(t *testing.T) {
		t.Parallel()
		fake := testkit.NewMiniMaxFakeServer(t)
		fake.SetInitialV2Status("succeeded")
		fake.SetMediaBytes(nil, nil, cachedTestMP4(t))
		f := newMiniMaxEnv(t, defaultEngineOptions())
		provider := createMiniMaxProvider(t, f, "视频参数校验", fake.URL(), "video-param-key")
		savedNodeID, done := submitConfigAndWait(t, f, "project", "video", provider.ID, "MiniMax-H3", "text-to-video", "镜头推进",
			paramsWith(t, f, provider.ID, "MiniMax-H3", "video", "text-to-video", "resolution", "1080P", "duration", "8"), nil)
		if done.Status != generation.TaskStatusSucceeded || done.OutputAssetID == "" {
			t.Fatalf("video task = %#v", done)
		}
		config, err := f.nodes.GetNodeConfig(f.ctx, savedNodeID)
		if err != nil || config.Params["resolution"] != "1080P" || config.Params["duration"] != "8" {
			t.Fatalf("saved config = %#v err=%v", config, err)
		}
	})
}

const submitCallbackChildEnv = "KUROBAKO_SUBMIT_CALLBACK_CHILD"

// serial: 子进程重入读取环境变量分支，禁止并行执行
func TestSubmitCallbackRunsOutsideWriteScope(t *testing.T) {
	if os.Getenv(submitCallbackChildEnv) != "1" {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestSubmitCallbackRunsOutsideWriteScope$")
		cmd.Env = append(os.Environ(), submitCallbackChildEnv+"=1")
		if out, err := cmd.CombinedOutput(); ctx.Err() != nil || err != nil {
			t.Fatalf("child failed: ctx=%v err=%v\n%s", ctx.Err(), err, out)
		}
		return
	}
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetMediaBytes(testkit.PNG(3, 3), nil, nil)
	f := newMiniMaxEnv(t, defaultEngineOptions())
	proj, err := f.projects.CreateProject(f.ctx, "回调项目")
	if err != nil {
		t.Fatal(err)
	}
	target, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	in := importTestImage(t, f.assets, proj.ID, "input.png", 2, 2)
	provider := createMiniMaxProvider(t, f, "回调", fake.URL(), "callback-key")
	model := f.catalog.ResolveModelForNode(f.ctx, provider.ID, "image-01", generation.NodeKindImage)
	if _, err := f.nodes.SaveNodeConfig(f.ctx, target.Node.ID, node.NodeConfig{
		ProviderID: provider.ID, ModelID: "image-01", InputMode: "reference", Prompt: promptTokens("回调顺序"),
		Params:     generation.DefaultParamValues(model.Capabilities, "reference"),
		References: []node.ReferenceSlot{{Kind: "independent_asset", AssetID: in.ID, Role: "reference"}},
	}); err != nil {
		t.Fatal(err)
	}
	events := make(chan platform.Change, 8)
	var cbMu sync.Mutex
	var cbErr error
	var reads atomic.Int64
	setErr := func(err error) {
		cbMu.Lock()
		if cbErr == nil {
			cbErr = err
		}
		cbMu.Unlock()
	}
	unsub := f.changes.Subscribe(func(c platform.Change) {
		if (c.Resource == platform.TaskResource && c.Kind == "created") ||
			(c.Resource == platform.ProviderResource && c.Kind == "tasks_changed") {
			select {
			case events <- c:
			default:
			}
		}
		if c.Resource != platform.TaskResource || c.Kind != "created" {
			return
		}
		cur, err := f.catalog.GetTask(context.Background(), c.ID)
		if err != nil {
			setErr(err)
		} else if cur.Status != generation.TaskStatusPending {
			setErr(fmt.Errorf("task started before commit callback returned: %s", cur.Status))
		} else if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", c.ID) != 1 {
			setErr(fmt.Errorf("frozen inputs unreadable in created callback"))
		} else if _, err := f.projects.CreateProject(context.Background(), "通知内写入"); err != nil {
			setErr(err)
		} else {
			reads.Add(1)
		}
	})
	defer unsub()

	summary, err := f.nodes.SubmitNodeTask(f.ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	recorded := make([]platform.Change, 0, 2)
	deadline := time.NewTimer(3 * time.Second)
	defer deadline.Stop()
	for len(recorded) < 2 {
		select {
		case c := <-events:
			recorded = append(recorded, c)
		case <-deadline.C:
			t.Fatalf("notifications = %#v", recorded)
		}
	}
	cbMu.Lock()
	defer cbMu.Unlock()
	if cbErr != nil || reads.Load() != 1 ||
		recorded[0].Resource != platform.TaskResource || recorded[0].Kind != "created" || recorded[0].ID != summary.ID ||
		recorded[1].Resource != platform.ProviderResource || recorded[1].Kind != "tasks_changed" || recorded[1].ID != provider.ID {
		t.Fatalf("cbErr=%v reads=%d order=%#v", cbErr, reads.Load(), recorded)
	}
}

func TestSubmitFailureDoesNotNotifyOrDispatch(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetMediaBytes(testkit.PNG(3, 3), nil, nil)
	gate := newNodeClaimGate()
	t.Cleanup(gate.releaseAll)
	f := newTaskEngineFixtureOptions(t, hookOptions(gate), nil)
	proj, err := f.projects.CreateProject(f.ctx, "失败提交")
	if err != nil {
		t.Fatal(err)
	}
	target, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	sentinel, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 240, 0)
	if err != nil {
		t.Fatal(err)
	}
	provider := createMiniMaxProvider(t, f, "失败", fake.URL(), "submit-failure-key")
	model := f.catalog.ResolveModelForNode(f.ctx, provider.ID, "image-01", generation.NodeKindImage)
	for _, it := range []struct{ id, prompt string }{{target.Node.ID, "失败"}, {sentinel.Node.ID, "哨兵"}} {
		if _, err := f.nodes.SaveNodeConfig(f.ctx, it.id, node.NodeConfig{
			ProviderID: provider.ID, ModelID: "image-01", InputMode: "text-to-image", Prompt: promptTokens(it.prompt),
			Params: generation.DefaultParamValues(model.Capabilities, "text-to-image"),
		}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: fmt.Sprintf(`CREATE TRIGGER reject_task BEFORE INSERT ON generation_tasks WHEN NEW.node_id='%s' BEGIN SELECT RAISE(ABORT,'reject task'); END`, target.Node.ID),
	}}); err != nil {
		t.Fatal(err)
	}
	rec := testkit.NewChangeRecorder(t, f.changes)
	if _, err := f.nodes.SubmitNodeTask(f.ctx, target.Node.ID); err == nil {
		t.Fatal("submit succeeded despite trigger")
	}
	sentinelTask, err := f.nodes.SubmitNodeTask(f.ctx, sentinel.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	waitNodeClaim(t, gate, sentinelTask.ID)
	if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM generation_tasks WHERE node_id=?", target.Node.ID) != 0 {
		t.Fatalf("failed insert left rows for target node")
	}
	for _, ev := range rec.Snapshot() {
		if ev.Resource == platform.TaskResource && ev.ID != sentinelTask.ID {
			t.Fatalf("failed submit published event: %#v", ev)
		}
	}
	gate.release(sentinelTask.ID)
	waitForTask(t, f.catalog, sentinelTask.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded
	})
	if fake.Count("/v1/image_generation") != 1 {
		t.Fatalf("provider submit count = %d, want 1", fake.Count("/v1/image_generation"))
	}
}
