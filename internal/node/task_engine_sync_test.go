package node_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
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
	f := newTaskEngineFixture(t)
	releaseSubmit := gateReleaser(t, f.driver.release)
	f.driver.output = testkit.PNG(9, 6)
	f.driver.requestReady = make(chan struct{}, 1)

	summary := submitImageTask(t, f, "", "薄雾中的灯塔")
	if summary.Status != generation.TaskStatusLocalQueued {
		t.Fatalf("submitted status = %s", summary.Status)
	}
	<-f.driver.requestReady
	cur := waitForTask(t, f.catalog, summary.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSubmitting })
	if cur.RemoteTaskID != "" || cur.NodeID != summary.NodeID || cur.ModelID != "image-01" {
		t.Fatalf("submitting = %#v", cur)
	}

	releaseSubmit()
	fin := waitForTask(t, f.catalog, summary.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
	detail, _ := f.nodes.GetNode(f.ctx, summary.NodeID)
	outAsset, _ := f.assets.GetAsset(f.ctx, fin.OutputAssetID)
	archived, _ := f.assets.OpenBlob(f.ctx, outAsset.BlobID)
	data, _ := io.ReadAll(archived)
	_ = archived.Close()
	vRows, _ := f.store.Query(f.ctx, "SELECT version_number,output_asset_id FROM generation_versions WHERE task_id=?", summary.ID)
	tRows, _ := f.store.Query(f.ctx, "SELECT output_asset_id FROM generation_tasks WHERE id=?", summary.ID)
	if fin.OutputAssetID == "" || fin.FinishedAt == 0 || fin.UpdatedAt != fin.FinishedAt || fin.Progress != 1 ||
		detail.CurrentAssetID != fin.OutputAssetID || detail.SelectedVersionID == "" || detail.NextVersionNumber != 2 || !detail.TypeLocked ||
		!bytes.Equal(data, f.driver.output) || len(vRows.Values) != 1 || vRows.Values[0][1] != fin.OutputAssetID ||
		tRows.Values[0][0] != fin.OutputAssetID || testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID) != 0 {
		t.Fatalf("sync archive invariant broken: fin=%#v detail=%#v", fin, detail)
	}
}

func TestLoopbackSyncImageDeliversResponseBodyDirectly(t *testing.T) {
	t.Parallel()
	output := testkit.PNG(11, 7)
	d := newHTTPMediaDriver(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/submit" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(output)
	})
	f := newTaskEngineFixtureBase(t, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "image-01", d) })
	p, _ := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{Name: "同步回环", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels()})
	task := submitImageTask(t, f, p.ID, "同步回环")
	fin := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
	oa, _ := f.assets.GetAsset(f.ctx, fin.OutputAssetID)
	b, _ := f.assets.OpenBlob(f.ctx, oa.BlobID)
	data, _ := io.ReadAll(b)
	_ = b.Close()
	detail, _ := f.nodes.GetNode(f.ctx, task.NodeID)
	meta, _ := f.assets.GetAssetMetadata(f.ctx, fin.OutputAssetID)
	model := f.catalog.ResolveModelForNode(f.ctx, p.ID, "image-01", generation.NodeKindImage)
	wantParams, gotParams := generation.DefaultParamValues(model.Capabilities, "text-to-image"), map[string]string{}
	_ = json.Unmarshal([]byte(meta.ParamsJSON), &gotParams)
	rows, _ := f.store.Query(f.ctx, `SELECT provider_id,model_id,input_mode,prompt FROM generation_tasks WHERE id=?`, task.ID)
	storedTaskPrompt, decodeErr := asset.DecodeArchivedPromptTokens(rows.Values[0][3].(string))
	wantPrompt := asset.ArchivedPromptTokensFromText("同步回环")
	if decodeErr != nil || d.submitCount.Load() != 1 || d.statusCount.Load() != 0 || d.downloadCount.Load() != 0 ||
		!bytes.Equal(data, output) || detail.SelectedVersionID == "" || !asset.ArchivedPromptTokensEqual(meta.Prompt, wantPrompt) ||
		len(gotParams) != len(wantParams) || rows.Values[0][0] != p.ID || !asset.ArchivedPromptTokensEqual(storedTaskPrompt, wantPrompt) {
		t.Fatalf("loopback sync mismatch: fin=%#v meta=%#v", fin, meta)
	}
	for k, v := range wantParams {
		if gotParams[k] != v {
			t.Fatalf("param %s = %q, want %q", k, gotParams[k], v)
		}
	}
}

func TestSubmitRejectionsAndWarnings(t *testing.T) {
	t.Parallel()
	t.Run("empty_linked_reference_rejected", func(t *testing.T) {
		t.Parallel()
		f := newTaskEngineFixture(t)
		p, _ := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{Name: "空参考", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels()})
		src, _ := f.nodes.CreateNode(f.ctx, "project", "image")
		dst, _ := f.nodes.CreateNode(f.ctx, "project", "image")
		_ = f.nodes.AddNodeReference(f.ctx, src.ID, dst.ID)
		d, _ := f.nodes.GetNodeConfig(f.ctx, dst.ID)
		d.ProviderID, d.ModelID, d.InputMode = p.ID, "image-01", "reference"
		d.Prompt = promptTokens("使用空参考")
		if _, err := f.nodes.SaveNodeConfig(f.ctx, dst.ID, d); err != nil {
			t.Fatal(err)
		}
		if _, err := f.nodes.SubmitNodeTask(f.ctx, dst.ID); err == nil {
			t.Fatalf("empty ref err = %v", err)
		} else {
			appErr := appErrorCode(t, err)
			if appErr.Code != "config_validation_failed" ||
				!hasAppErrorIssueWith(appErr, "role_required", map[string]string{"min": "1", "role": "reference"}) {
				t.Fatalf("empty ref err = %v", err)
			}
		}
		if f.driver.submitCount.Load() != 0 || countRows(t, f, "generation_tasks") != 0 || countRows(t, f, "generation_task_inputs") != 0 {
			t.Fatal("rejected submit mutated state")
		}
	})

	t.Run("video_allows_capability_warning", func(t *testing.T) {
		t.Skip("TODO(issue-18): new MiniMax capability schema declares no warning constraints")
		t.Parallel()
		d := &syncMediaDriver{release: make(chan struct{}), output: cachedTestMP4(t), name: "generated.mp4", mimeType: "video/mp4"}
		f := newTaskEngineFixtureWith(t, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "MiniMax-H3", d) })
		rel := gateReleaser(t, d.release)
		c, _ := f.nodes.CreateNode(f.ctx, "project", "video")
		p, _ := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{Name: "警告", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels()})
		m := f.catalog.ResolveModelForNode(f.ctx, p.ID, "MiniMax-H3", generation.NodeKindVideo)
		params := generation.DefaultParamValues(m.Capabilities, "text-to-video")
		params["fast_pretreatment"], params["prompt_optimizer"] = "true", "false"
		saved, _ := f.nodes.SaveNodeConfig(f.ctx, c.ID, node.NodeConfig{ProviderID: p.ID, ModelID: "MiniMax-H3", InputMode: "text-to-video", Prompt: promptTokens("镜头推进"), Params: params})
		if !hasConfigIssueWithParams(saved.Evaluated.Warnings, generation.ConstraintCodeFastPretreatmentRequiresOptimizer, nil) {
			t.Fatalf("warnings = %#v", saved.Evaluated.Warnings)
		}
		s, _ := f.nodes.SubmitNodeTask(f.ctx, c.ID)
		rel()
		if fin := waitForTask(t, f.catalog, s.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded }); fin.OutputAssetID == "" {
			t.Fatalf("video task = %#v", fin)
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
	d := &asyncMediaDriver{status: generation.RemoteStatusQueued, output: testkit.PNG(3, 3)}
	f := newTaskEngineFixtureBase(t, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "image-01", d) })
	proj, _ := f.projects.CreateProject(f.ctx, "回调项目")
	target, _ := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	in := importTestImage(t, f.assets, proj.ID, "input.png", 2, 2)
	p, _ := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{Name: "回调", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels()})
	m := f.catalog.ResolveModelForNode(f.ctx, p.ID, "image-01", generation.NodeKindImage)
	if _, err := f.nodes.SaveNodeConfig(f.ctx, target.Node.ID, node.NodeConfig{
		ProviderID: p.ID, ModelID: "image-01", InputMode: "reference", Prompt: promptTokens("回调顺序"),
		Params: generation.DefaultParamValues(m.Capabilities, "reference"), References: []node.ReferenceSlot{{Kind: "independent_asset", AssetID: in.ID, Role: "reference"}},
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
		if c.Resource == platform.TaskResource || c.Resource == platform.NodeResource {
			events <- c
		}
		if c.Resource != platform.TaskResource || c.Kind != "created" {
			return
		}
		cur, err := f.catalog.GetTask(context.Background(), c.ID)
		if err != nil {
			setErr(err)
		} else if cur.Status != generation.TaskStatusLocalQueued {
			setErr(errors.New("task started before commit callback returned"))
		} else if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", c.ID) != 1 {
			setErr(errors.New("frozen inputs unreadable in created callback"))
		} else if _, err := f.projects.CreateProject(context.Background(), "通知内写入"); err != nil {
			setErr(err)
		} else {
			reads.Add(1)
		}
	})
	defer unsub()

	summary, _ := f.nodes.SubmitNodeTask(f.ctx, target.Node.ID)
	recorded := make([]platform.Change, 0, 2)
	for len(recorded) < 2 {
		select {
		case c := <-events:
			recorded = append(recorded, c)
		case <-waitDeadline(t):
			t.Fatalf("notifications = %#v", recorded)
		}
	}
	cbMu.Lock()
	defer cbMu.Unlock()
	if cbErr != nil || reads.Load() != 1 || recorded[0].Resource != platform.TaskResource ||
		recorded[0].Kind != "created" || recorded[0].ID != summary.ID || recorded[1].ID != target.Node.ID {
		t.Fatalf("cbErr=%v reads=%d order=%#v", cbErr, reads.Load(), recorded)
	}
}

func TestSubmitFailureDoesNotNotifyOrDispatch(t *testing.T) {
	t.Parallel()
	d := &syncMediaDriver{release: make(chan struct{}), requestReady: make(chan struct{}, 1), output: testkit.PNG(3, 3)}
	f := newTaskEngineFixtureOptions(t, generation.TaskEngineOptions{
		MaxProviderTasks: 1, MaxGlobalTasks: 1, PollInterval: 10 * time.Millisecond,
		RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
	}, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "image-01", d) })
	rel := gateReleaser(t, d.release)
	proj, _ := f.projects.CreateProject(f.ctx, "失败提交")
	target, _ := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	sentinel, _ := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 240, 0)
	p, _ := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{Name: "失败", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels()})
	m := f.catalog.ResolveModelForNode(f.ctx, p.ID, "image-01", generation.NodeKindImage)
	for _, it := range []struct{ id, prompt string }{{target.Node.ID, "失败"}, {sentinel.Node.ID, "哨兵"}} {
		if _, err := f.nodes.SaveNodeConfig(f.ctx, it.id, node.NodeConfig{ProviderID: p.ID, ModelID: "image-01", InputMode: "text-to-image", Prompt: promptTokens(it.prompt), Params: generation.DefaultParamValues(m.Capabilities, "text-to-image")}); err != nil {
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
	sentinelTask, _ := f.nodes.SubmitNodeTask(f.ctx, sentinel.Node.ID)
	<-d.requestReady
	if d.submitCount.Load() != 1 || d.request.TaskID != sentinelTask.ID ||
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM generation_tasks WHERE node_id=?", target.Node.ID) != 0 {
		t.Fatalf("unexpected dispatch req=%#v count=%d", d.request, d.submitCount.Load())
	}
	for _, ev := range rec.Snapshot() {
		if ev.Resource == platform.TaskResource && ev.ID != sentinelTask.ID {
			t.Fatalf("failed submit published event: %#v", ev)
		}
	}
	rel()
}
