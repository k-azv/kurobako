package node_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"slices"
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

func TestAsyncTaskFreezesOrderedInputsIntoMetadata(t *testing.T) {
	t.Parallel()
	d := &asyncMediaDriver{status: generation.RemoteStatusQueued, output: testkit.PNG(7, 7), downloadReady: make(chan struct{}, 1)}
	f := newTaskEngineFixtureBase(t, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "MiniMax-H3-Image", d) })
	in1 := importTestImage(t, f.assets, "project", "first.png", 3, 2)
	in2 := importTestImage(t, f.assets, "project", "second.png", 2, 3)
	p, _ := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{Name: "参考图", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels()})
	c, _ := f.nodes.CreateNode(f.ctx, "project", "image")
	m := f.catalog.ResolveModelForNode(f.ctx, p.ID, "MiniMax-H3-Image", generation.NodeKindImage)
	params := generation.DefaultParamValues(m.Capabilities, "reference")
	params["resolution"] = "2K"
	if _, err := f.nodes.SaveNodeConfig(f.ctx, c.ID, node.NodeConfig{
		ProviderID: p.ID, ModelID: "MiniMax-H3-Image", InputMode: "reference", Prompt: promptTokens("两张参考图"), Params: params,
		References: []node.ReferenceSlot{{Kind: "independent_asset", AssetID: in1.ID, Role: "reference"}, {Kind: "independent_asset", AssetID: in2.ID, Role: "reference"}},
	}); err != nil {
		t.Fatal(err)
	}
	task, _ := f.nodes.SubmitNodeTask(f.ctx, c.ID)
	waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusQueued })
	d.setStatus(generation.RemoteStatusCompleted)
	fin := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
	d.mu.Lock()
	req := d.request
	d.mu.Unlock()
	meta, _ := f.assets.GetAssetMetadata(f.ctx, fin.OutputAssetID)
	if len(req.Inputs) != 2 || req.Inputs[0].AssetID != in1.ID || req.Inputs[1].AssetID != in2.ID || req.Params["resolution"] != "2K" ||
		meta == nil || len(meta.Inputs) != 2 || meta.Inputs[0].InputBlobID != in1.BlobID || meta.Inputs[1].InputBlobID != in2.BlobID ||
		countRows(t, f, "generation_task_inputs") != 0 {
		t.Fatalf("req=%#v meta=%#v", req, meta)
	}
}

func TestAsyncSubmitFirstPacketAndStatusPaths(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name, wantRemoteID, wantCode          string
		wantParams                            map[string]string
		result                                generation.SubmitResult
		wantStatus                            generation.TaskStatus
		wantGet, wantDL                       int64
		waitDL, pollCheck, releaseUnusedMedia bool
	}{
		{"completed", "direct-complete", "", nil, generation.SubmitResult{Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: "direct-complete", Status: generation.RemoteStatusCompleted}, generation.TaskStatusSucceeded, 0, 1, true, false, false},
		{"failed", "direct-failed", "provider_rejected", map[string]string{"reason": "unsupported"}, generation.SubmitResult{Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: "direct-failed", Status: generation.RemoteStatusFailed, Error: &generation.TaskError{Code: "provider_rejected", Params: map[string]string{"reason": "unsupported"}}}, generation.TaskStatusFailed, 0, 0, false, false, false},
		{"cancelled", "direct-cancelled", "", nil, generation.SubmitResult{Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: "direct-cancelled", Status: generation.RemoteStatusCancelled}, generation.TaskStatusCancelled, 0, 0, false, false, false},
		{"empty_status_permanent", "empty-failed", "provider_rejected_empty", nil, generation.SubmitResult{Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: "empty-failed", Error: &generation.TaskError{Code: "provider_rejected_empty"}}, generation.TaskStatusFailed, 0, 0, false, false, false},
		{"unknown_status_permanent", "unknown-failed", "provider_rejected_unknown", nil, generation.SubmitResult{Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: "unknown-failed", Status: generation.RemoteStatusUnknown, Error: &generation.TaskError{Code: "provider_rejected_unknown"}}, generation.TaskStatusFailed, 0, 0, false, false, false},
		{"arbitrary_status_releases_unused_media", "unknown-rejected", "provider_rejected_arbitrary", nil, generation.SubmitResult{Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: "unknown-rejected", Status: generation.RemoteStatus("provider-specific-failure"), Error: &generation.TaskError{Code: "provider_rejected_arbitrary"}}, generation.TaskStatusFailed, 0, 0, false, false, true},
		{"empty_status_retryable_continues_polling", "empty-status-id", "", nil, generation.SubmitResult{Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: "empty-status-id", Error: &generation.TaskError{Code: "retry", Retryable: true}}, generation.TaskStatusSucceeded, 1, 1, false, true, false},
	} {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var unusedBody *trackedBody
			res := tc.result
			if tc.releaseUnusedMedia {
				unusedBody = &trackedBody{}
				res.Output = &generation.MediaOutput{Body: unusedBody, Name: "unused.png", MIMEType: "image/png"}
			}
			d := &asyncMediaDriver{status: generation.RemoteStatusCompleted, output: testkit.PNG(5, 4), submitResult: &res}
			var releaseDL func()
			if tc.waitDL {
				d.downloadReady, d.downloadGate = make(chan struct{}, 1), make(chan struct{})
			}
			f := newTaskEngineFixtureBase(t, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "image-01", d) })
			if tc.waitDL {
				releaseDL = gateReleaser(t, d.downloadGate)
			}
			task := submitImageTask(t, f, "", "首包")
			if tc.waitDL {
				<-d.downloadReady
				if dl := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusDownloadingArchiving }); dl.RemoteTaskID != "direct-complete" {
					t.Fatalf("dl = %#v", dl)
				}
				releaseDL()
			}
			fin := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == tc.wantStatus })
			if fin.ErrorCode != tc.wantCode || !maps.Equal(fin.ErrorParams, tc.wantParams) || fin.RemoteTaskID != tc.wantRemoteID ||
				d.downloadCount.Load() != tc.wantDL || (!tc.pollCheck && d.getTaskCount.Load() != tc.wantGet) ||
				(tc.pollCheck && d.getTaskCount.Load() == 0) {
				t.Fatalf("fin=%#v get=%d dl=%d", fin, d.getTaskCount.Load(), d.downloadCount.Load())
			}
			if tc.releaseUnusedMedia {
				if unusedBody.reads.Load() != 0 || unusedBody.closes.Load() != 1 || countRows(t, f, "generation_task_inputs") != 0 {
					t.Fatalf("unused media reads=%d closes=%d", unusedBody.reads.Load(), unusedBody.closes.Load())
				}
				config, _ := f.nodes.GetNodeConfig(f.ctx, task.NodeID)
				if _, err := f.nodes.SaveNodeConfig(f.ctx, task.NodeID, config); err != nil {
					t.Fatalf("node locked after failed submit: %v", err)
				}
			}
		})
	}
}

func TestRepeatedRemoteStatusDoesNotNotifyOrAdvanceUpdatedAt(t *testing.T) {
	t.Parallel()
	gate := make(chan struct{}, 2)
	gate <- struct{}{}
	gate <- struct{}{}
	d := &asyncMediaDriver{status: generation.RemoteStatusQueued, output: testkit.PNG(3, 3), getTaskReady: make(chan struct{}, 8), getTaskGate: gate}
	f := newTaskEngineFixtureOptions(t, generation.TaskEngineOptions{
		MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 20 * time.Millisecond,
		RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
	}, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "image-01", d) })
	rel := gateReleaser(t, gate)
	var mu sync.Mutex
	var observed []generation.TaskSummary
	notify := make(chan struct{}, 16)
	unsub := f.changes.Subscribe(func(c platform.Change) {
		if c.Resource != platform.TaskResource || c.Kind != "updated" {
			return
		}
		if task, err := f.catalog.GetTask(context.Background(), c.ID); err == nil {
			mu.Lock()
			observed = append(observed, task)
			mu.Unlock()
			select {
			case notify <- struct{}{}:
			default:
			}
		}
	})
	defer unsub()

	task := submitImageTask(t, f, "", "状态去重")
	first := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusQueued && s.RemoteTaskID != ""
	})
	for range 3 {
		<-d.getTaskReady
	}
	mu.Lock()
	baseLen := len(observed)
	mu.Unlock()
	rep, _ := f.catalog.GetTask(f.ctx, task.ID)
	if baseLen != 2 || rep.UpdatedAt != first.UpdatedAt || rep.FinishedAt != 0 {
		t.Fatalf("duplicate status baseLen=%d rep=%#v first=%#v", baseLen, rep, first)
	}
	d.setStatus(generation.RemoteStatusRunning)
	rel()
	for {
		mu.Lock()
		n := len(observed)
		var latest generation.TaskSummary
		if n > 0 {
			latest = observed[n-1]
		}
		mu.Unlock()
		if n == baseLen+1 {
			if latest.Status != generation.TaskStatusRunning || latest.UpdatedAt <= first.UpdatedAt || latest.FinishedAt != 0 {
				t.Fatalf("update = %#v", latest)
			}
			break
		}
		select {
		case <-notify:
		case <-waitDeadline(t):
			t.Fatalf("update count = %d", n)
		}
	}
	awaitEngineClose(t, f.catalog, rel)
	mu.Lock()
	afterClose := len(observed)
	mu.Unlock()
	if afterClose != baseLen+1 {
		t.Fatalf("notifications after close = %d, want %d", afterClose, baseLen+1)
	}
}

func TestAsyncTaskPollsDownloadsAndProducesVersions(t *testing.T) {
	t.Parallel()
	outV1, outV2 := testkit.PNG(8, 6), testkit.PNG(10, 6)
	var mu sync.Mutex
	calls := map[string]int{}
	dl2Gate, dl2Ready := make(chan struct{}), make(chan struct{}, 1)
	var d *httpMediaDriver
	d = newHTTPMediaDriver(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/submit":
			_ = json.NewEncoder(w).Encode(map[string]string{"id": fmt.Sprintf("remote-v%d", d.submitCount.Load()), "status": "queued"})
		case "/status":
			id := r.URL.Query().Get("id")
			mu.Lock()
			calls[id]++
			c := calls[id]
			mu.Unlock()
			st := "queued"
			if c == 2 {
				st = "running"
			} else if c >= 3 {
				st = "completed"
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"id": id, "status": st})
		case "/download":
			out := outV1
			if r.URL.Query().Get("id") == "remote-v2" {
				out = outV2
				select {
				case dl2Ready <- struct{}{}:
				default:
				}
				select {
				case <-dl2Gate:
				case <-r.Context().Done():
					return
				}
			}
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(out)
		}
	})
	f := newTaskEngineFixtureBase(t, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "image-01", d) })
	rel2 := gateReleaser(t, dl2Gate)
	p, _ := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{Name: "版本回环", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels()})
	rec, _ := f.nodes.CreateNode(f.ctx, "project", "image")
	m := f.catalog.ResolveModelForNode(f.ctx, p.ID, "image-01", generation.NodeKindImage)
	wantParams := generation.DefaultParamValues(m.Capabilities, "text-to-image")
	if _, err := f.nodes.SaveNodeConfig(f.ctx, rec.ID, node.NodeConfig{ProviderID: p.ID, ModelID: "image-01", InputMode: "text-to-image", Prompt: promptTokens("两个版本"), Params: wantParams}); err != nil {
		t.Fatal(err)
	}

	s1, _ := f.nodes.SubmitNodeTask(f.ctx, rec.ID)
	waitForTask(t, f.catalog, s1.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusQueued })
	waitForTask(t, f.catalog, s1.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusRunning })
	d1 := waitForTask(t, f.catalog, s1.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })

	s2, _ := f.nodes.SubmitNodeTask(f.ctx, rec.ID)
	<-dl2Ready
	waitForTask(t, f.catalog, s2.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusDownloadingArchiving })
	if during, _ := f.nodes.GetNode(f.ctx, rec.ID); during.CurrentAssetID != d1.OutputAssetID || countRows(t, f, "generation_versions") != 1 {
		t.Fatalf("node changed before V2 archive: %#v", during)
	}
	rel2()
	d2 := waitForTask(t, f.catalog, s2.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
	detail, _ := f.nodes.GetNode(f.ctx, rec.ID)
	if d2.OutputAssetID == d1.OutputAssetID || detail.NextVersionNumber != 3 || detail.CurrentAssetID != d2.OutputAssetID || countRows(t, f, "generation_versions") != 2 {
		t.Fatalf("V2 detail=%#v d1=%#v d2=%#v", detail, d1, d2)
	}
	for i, w := range []struct {
		id string
		b  []byte
	}{{d1.OutputAssetID, outV1}, {d2.OutputAssetID, outV2}} {
		a, _ := f.assets.GetAsset(f.ctx, w.id)
		data, err := os.ReadFile(filepath.Join(f.media.Root(), filepath.FromSlash(a.RelativePath)))
		meta, _ := f.assets.GetAssetMetadata(f.ctx, w.id)
		gotP := map[string]string{}
		_ = json.Unmarshal([]byte(meta.ParamsJSON), &gotP)
		if err != nil || !bytes.Equal(data, w.b) || !asset.ArchivedPromptTokensEqual(meta.Prompt, asset.ArchivedPromptTokensFromText("两个版本")) || !reflect.DeepEqual(gotP, wantParams) {
			t.Fatalf("version %d mismatch", i+1)
		}
	}
	rep := importTestImage(t, f.assets, "project", "replacement.png", 4, 4)
	if _, err := f.nodes.SetNodeContent(f.ctx, rec.ID, rep.ID); err != nil {
		t.Fatal(err)
	}
	if after, _ := f.nodes.GetNode(f.ctx, rec.ID); after.SelectedVersionID != "" || after.CurrentAssetID != rep.ID ||
		countRows(t, f, "generation_versions") != 2 || len(d.submittedIDs()) != 2 {
		t.Fatalf("after replacement = %#v ids=%v", after, d.submittedIDs())
	}
}

func TestConfirmedCredentialRotationAppliesToLaterRemoteCalls(t *testing.T) {
	t.Parallel()
	output := testkit.PNG(5, 4)
	subEntered, relSub := make(chan struct{}, 1), make(chan struct{})
	var subKey atomic.Value
	var mu sync.Mutex
	var laterKeys []string
	d := newHTTPMediaDriver(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/submit":
			subKey.Store(r.Header.Get("X-API-Key"))
			select {
			case subEntered <- struct{}{}:
			default:
			}
			select {
			case <-relSub:
			case <-r.Context().Done():
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"id": "rotated-key-task", "status": "queued"})
		case "/status":
			mu.Lock()
			laterKeys = append(laterKeys, r.Header.Get("X-API-Key"))
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]string{"id": "rotated-key-task", "status": "completed"})
		case "/download":
			mu.Lock()
			laterKeys = append(laterKeys, r.Header.Get("X-API-Key"))
			mu.Unlock()
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(output)
		}
	})
	f := newTaskEngineFixtureBase(t, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "image-01", d) })
	rel := gateReleaser(t, relSub)
	p, _ := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{Name: "轮换", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels(), APIKey: "old-rotation-key"})
	task := submitImageTask(t, f, p.ID, "密钥轮换")
	<-subEntered
	_, err := f.catalog.UpdateProvider(f.ctx, generation.UpdateProviderInput{ID: p.ID, Name: p.Name, SiteID: p.SiteID, APIKeyMode: generation.UpdateAPIKeyModeReplace, APIKey: "rotated-test-key-9999", Models: allMiniMaxTestModels()})
	if err != nil {
		t.Fatal(err)
	}
	rel()
	waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
	mu.Lock()
	keys := append([]string(nil), laterKeys...)
	mu.Unlock()
	if subKey.Load() != "old-rotation-key" || len(keys) < 2 {
		t.Fatalf("subKey=%v keys=%v", subKey.Load(), keys)
	}
	for _, k := range keys {
		if k != "rotated-test-key-9999" {
			t.Fatalf("stale key %q in %v", k, keys)
		}
	}
	d.mu.Lock()
	urls := append([]string(nil), d.baseURLs...)
	d.mu.Unlock()
	for _, u := range urls {
		if u != p.EffectiveBaseURL {
			t.Fatalf("baseURL %q != %q", u, p.EffectiveBaseURL)
		}
	}
}

func TestArchiveFailureRollsBackAndRefreshReusesRemoteTask(t *testing.T) {
	t.Parallel()
	var st atomic.Value
	st.Store(generation.RemoteStatusQueued)
	d := newHTTPMediaDriver(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/submit":
			_ = json.NewEncoder(w).Encode(map[string]string{"id": "loopback-archive", "status": "queued"})
		case "/status":
			_ = json.NewEncoder(w).Encode(map[string]string{"id": "loopback-archive", "status": string(st.Load().(generation.RemoteStatus))})
		case "/download":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(testkit.PNG(9, 5))
		}
	})
	f := newTaskEngineFixtureBase(t, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "image-01", d) })
	p, input, model := setupReferenceFixture(t, f)
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{SQL: `CREATE TEMP TRIGGER reject_success BEFORE UPDATE OF status ON generation_tasks WHEN NEW.status='succeeded' BEGIN SELECT RAISE(ABORT,'reject'); END`}}); err != nil {
		t.Fatal(err)
	}
	rec := testkit.NewChangeRecorder(t, f.changes)
	task := submitReferenceTask(t, f, p.ID, model, input.ID, "归档失败")
	bNode, bFiles, bRows := rawNodeSnapshot(t, f, task.NodeID), mediaFileNames(t, f), rawBusinessRows(t, f)
	waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusQueued })
	st.Store(generation.RemoteStatusCompleted)
	u := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusUncertain })
	if u.RemoteTaskID != "loopback-archive" || rawNodeSnapshot(t, f, task.NodeID) != bNode ||
		mediaFileNames(t, f) != bFiles || rawBusinessRows(t, f) != bRows || countRows(t, f, "generation_task_inputs") != 1 {
		t.Fatalf("archive rollback failed: %#v", u)
	}
	if _, err := f.nodes.SetNodeContent(f.ctx, task.NodeID, input.ID); err == nil {
		t.Fatal("uncertain task unlocked node")
	}
	for _, ev := range rec.Snapshot() {
		if ev.Resource == platform.AssetResource && ev.Kind == "created" {
			t.Fatalf("failed archive published asset: %#v", ev)
		}
	}
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{SQL: "DROP TRIGGER reject_success"}}); err != nil {
		t.Fatal(err)
	}
	_, _ = f.catalog.RefreshTask(f.ctx, task.ID)
	fin := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
	meta, _ := f.assets.GetAssetMetadata(f.ctx, fin.OutputAssetID)
	config, _ := f.nodes.GetNodeConfig(f.ctx, task.NodeID)
	if fin.OutputAssetID == "" || d.submitCount.Load() != 1 || countRows(t, f, "generation_versions") != 1 ||
		countRows(t, f, "generation_task_inputs") != 0 || meta == nil || len(meta.Inputs) != 1 || meta.Inputs[0].InputAssetID != input.ID {
		t.Fatalf("refresh archive = %#v meta=%#v", fin, meta)
	}
	if _, err := f.nodes.SaveNodeConfig(f.ctx, task.NodeID, config); err != nil {
		t.Fatalf("node remained locked: %v", err)
	}
}

func TestWithdrawAndLimitsLifecycle(t *testing.T) {
	t.Parallel()
	t.Run("withdraw_before_dispatch_skips_provider", func(t *testing.T) {
		t.Parallel()
		var st atomic.Value
		st.Store(generation.RemoteStatusQueued)
		var mu sync.Mutex
		var taskIDs []string
		d := newHTTPMediaDriver(t, func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/submit":
				mu.Lock()
				taskIDs = append(taskIDs, r.Header.Get("X-Task-ID"))
				rid := fmt.Sprintf("w-%d", len(taskIDs))
				mu.Unlock()
				_ = json.NewEncoder(w).Encode(map[string]string{"id": rid, "status": "queued"})
			case "/status":
				_ = json.NewEncoder(w).Encode(map[string]string{"id": r.URL.Query().Get("id"), "status": string(st.Load().(generation.RemoteStatus))})
			case "/download":
				w.Header().Set("Content-Type", "image/png")
				_, _ = w.Write(testkit.PNG(7, 5))
			}
		})
		f := newTaskEngineFixtureOptions(t, generation.TaskEngineOptions{
			MaxProviderTasks: 1, MaxGlobalTasks: 2, PollInterval: 20 * time.Millisecond,
			RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
		}, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "image-01", d) })
		p, input, model := setupReferenceFixture(t, f)
		first := submitReferenceTask(t, f, p.ID, model, input.ID, "占槽")
		waitForTask(t, f.catalog, first.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusQueued })
		second := submitReferenceTask(t, f, p.ID, model, input.ID, "撤回")
		rec := testkit.NewChangeRecorder(t, f.changes)
		w, err := f.catalog.WithdrawTask(f.ctx, second.ID)
		if err != nil || w.Status != generation.TaskStatusCancelled || w.FinishedAt == 0 {
			t.Fatalf("withdraw = %#v, %v", w, err)
		}
		if _, err := f.catalog.WithdrawTask(f.ctx, first.ID); !errors.Is(err, generation.ErrTaskStateConflict) {
			t.Fatalf("withdraw after dispatch = %v", err)
		}
		third := submitReferenceTask(t, f, p.ID, model, input.ID, "队列")
		st.Store(generation.RemoteStatusCompleted)
		waitForTask(t, f.catalog, first.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
		waitForTask(t, f.catalog, third.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
		mu.Lock()
		sub := append([]string(nil), taskIDs...)
		mu.Unlock()
		if slices.Contains(sub, second.ID) || !slices.Contains(sub, third.ID) || countRows(t, f, "generation_task_inputs") != 0 {
			t.Fatalf("submitted = %v", sub)
		}
		updatedSecond := 0
		for _, ev := range rec.Snapshot() {
			if ev.Resource == platform.TaskResource && ev.ID == second.ID && ev.Kind == "updated" {
				updatedSecond++
			}
		}
		config, _ := f.nodes.GetNodeConfig(f.ctx, second.NodeID)
		if _, err := f.nodes.SaveNodeConfig(f.ctx, second.NodeID, config); updatedSecond != 1 || err != nil {
			t.Fatalf("events=%d saveErr=%v", updatedSecond, err)
		}
	})

	t.Run("withdraw_after_dispatch_conflicts_and_archives_once", func(t *testing.T) {
		t.Parallel()
		entered, gate := make(chan string, 1), make(chan struct{})
		d := newHTTPMediaDriver(t, func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/submit":
				entered <- r.Header.Get("X-Task-ID")
				<-gate
				_ = json.NewEncoder(w).Encode(map[string]string{"id": "disp-1", "status": "queued"})
			case "/status":
				_ = json.NewEncoder(w).Encode(map[string]string{"id": r.URL.Query().Get("id"), "status": "completed"})
			case "/download":
				w.Header().Set("Content-Type", "image/png")
				_, _ = w.Write(testkit.PNG(7, 5))
			}
		})
		f := newTaskEngineFixtureOptions(t, generation.TaskEngineOptions{
			MaxProviderTasks: 1, MaxGlobalTasks: 1, PollInterval: 20 * time.Millisecond,
			RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
		}, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "image-01", d) })
		rel := gateReleaser(t, gate)
		p, input, model := setupReferenceFixture(t, f)
		rec := testkit.NewChangeRecorder(t, f.changes)
		task := submitReferenceTask(t, f, p.ID, model, input.ID, "已派发")
		<-entered
		if _, err := f.catalog.WithdrawTask(f.ctx, task.ID); !errors.Is(err, generation.ErrTaskStateConflict) {
			t.Fatalf("withdraw after dispatch = %v", err)
		}
		if _, err := f.nodes.SetNodeContent(f.ctx, task.NodeID, input.ID); err == nil || countRows(t, f, "generation_task_inputs") != 1 {
			t.Fatal("conflicting withdraw released node/inputs")
		}
		rel()
		rec.WaitFor(t, 3*time.Second, "task succeeded", func(c platform.Change) bool {
			if c.Resource != platform.TaskResource || c.ID != task.ID {
				return false
			}
			cur, err := f.catalog.GetTask(context.Background(), task.ID)
			return err == nil && cur.Status == generation.TaskStatusSucceeded
		})
		awaitEngineClose(t, f.catalog, rel)
		if countRows(t, f, "generation_versions") != 1 {
			t.Fatal("expected single archived version")
		}
	})

	t.Run("provider_and_global_limits", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name         string
			maxP, maxG   int
			distinctProv bool
		}{{"global_limit", 1, 2, true}, {"provider_limit", 2, 3, false}} {
			tc := tc
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				d := &asyncMediaDriver{status: generation.RemoteStatusQueued, output: testkit.PNG(2, 2)}
				f := newTaskEngineFixtureOptions(t, generation.TaskEngineOptions{
					MaxProviderTasks: tc.maxP, MaxGlobalTasks: tc.maxG, PollInterval: 10 * time.Millisecond,
					RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
				}, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "image-01", d) })
				pids := make([]string, 3)
				for i := range pids {
					if i == 0 || tc.distinctProv {
						p, _ := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{Name: fmt.Sprintf("限-%d", i), PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels()})
						pids[i] = p.ID
					} else {
						pids[i] = pids[0]
					}
				}
				tasks := []generation.TaskSummary{submitImageTask(t, f, pids[0], "1"), submitImageTask(t, f, pids[1], "2"), submitImageTask(t, f, pids[2], "3")}
				testkit.Eventually(t, 3*time.Second, "two submitted", func() bool { return d.submitCount.Load() == 2 })
				if cur, _ := f.catalog.GetTask(f.ctx, tasks[2].ID); cur.Status != generation.TaskStatusLocalQueued || d.submitCount.Load() != 2 {
					t.Fatalf("third task bypassed limit: %#v count=%d", cur, d.submitCount.Load())
				}
				d.setStatus(generation.RemoteStatusCompleted)
				for _, task := range tasks {
					waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
				}
			})
		}
	})
}

// serial: tool_failure 子测试修改全局 PATH 环境变量，父测试与该子测试禁止并行运行
func TestArchiveFailureClassificationWithFrozenInput(t *testing.T) {
	t.Run("invalid_media_fails_and_releases", func(t *testing.T) {
		d := &asyncMediaDriver{status: generation.RemoteStatusQueued, output: []byte("not a png"), outputName: "broken.png", outputMIME: "image/png"}
		f := newTaskEngineFixtureBase(t, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "image-01", d) })
		p, in, model := setupReferenceFixture(t, f)
		task := submitReferenceTask(t, f, p.ID, model, in.ID, "无效图片")
		waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusQueued })
		d.setStatus(generation.RemoteStatusCompleted)
		failed := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusFailed })
		entries, _ := os.ReadDir(f.media.Root())
		config, _ := f.nodes.GetNodeConfig(f.ctx, task.NodeID)
		if failed.RemoteTaskID == "" || failed.OutputAssetID != "" || failed.ErrorCode != "invalid_output_media" ||
			countRows(t, f, "generation_task_inputs") != 0 || countRows(t, f, "generation_versions") != 0 || len(entries) != 1 {
			t.Fatalf("invalid archive = %#v entries=%d", failed, len(entries))
		}
		if _, err := f.nodes.SaveNodeConfig(f.ctx, task.NodeID, config); err != nil {
			t.Fatalf("node locked: %v", err)
		}
	})

	t.Run("tool_failure_stays_uncertain_and_refreshes", func(t *testing.T) {
		d := &asyncMediaDriver{status: generation.RemoteStatusQueued, output: cachedTestMP4(t), outputName: "broken.mp4", outputMIME: "video/mp4"}
		f := newTaskEngineFixtureBase(t, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "MiniMax-H3", d) })
		in := importTestImage(t, f.assets, "project", "archive-video-input.png", 2, 2)
		p, _ := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{Name: "视频归档", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels()})
		task := submitVideoTask(t, f, p.ID, "MiniMax-H3")
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
			SQL:  `INSERT INTO generation_task_inputs(task_id,slot_index,role,kind,name,input_asset_id,input_blob_id) VALUES(?,0,'reference','image','archive-video-input.png',?,?)`,
			Args: []any{task.ID, in.ID, in.BlobID},
		}}); err != nil {
			t.Fatal(err)
		}
		waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusQueued })
		origPath, toolDir := os.Getenv("PATH"), t.TempDir()
		_ = os.WriteFile(filepath.Join(toolDir, "ffprobe"), []byte("#!/bin/sh\necho 'permission denied' >&2\nexit 1\n"), 0o700)
		t.Setenv("PATH", toolDir)
		d.setStatus(generation.RemoteStatusCompleted)
		u := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusUncertain })
		if u.RemoteTaskID == "" || countRows(t, f, "generation_task_inputs") != 1 || d.submitCount.Load() != 1 {
			t.Fatalf("tool failure = %#v", u)
		}
		if _, err := f.nodes.SetNodeContent(f.ctx, task.NodeID, in.ID); err == nil {
			t.Fatal("tool failure released node")
		}
		t.Setenv("PATH", origPath)
		d.setStatus(generation.RemoteStatusCompleted)
		if ref, err := f.catalog.RefreshTask(f.ctx, task.ID); err != nil || ref.RemoteTaskID != u.RemoteTaskID {
			t.Fatalf("refresh = %#v, %v", ref, err)
		}
		if fin := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded }); fin.OutputAssetID == "" ||
			d.submitCount.Load() != 1 || countRows(t, f, "generation_versions") != 1 || countRows(t, f, "generation_task_inputs") != 0 {
			t.Fatalf("recovery = %#v", fin)
		}
	})
}
