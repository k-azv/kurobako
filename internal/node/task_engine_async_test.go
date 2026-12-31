package node_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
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

func submitNodeConfigTask(
	t *testing.T, f *taskEngineFixture, projectID, kind, providerID, modelID, mode, prompt string,
	params map[string]string, refs []node.ReferenceSlot,
) generation.TaskSummary {
	t.Helper()
	target, err := f.nodes.CreateNodeForTest(f.ctx, projectID, kind)
	if err != nil {
		t.Fatal(err)
	}
	config, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if params == nil {
		model := f.catalog.ResolveModelForNode(f.ctx, providerID, modelID, kind)
		params = generation.DefaultParamValues(model.Capabilities, mode)
	}
	config.ProviderID, config.ModelID, config.InputMode = providerID, modelID, mode
	config.Prompt = promptTokens(prompt)
	config.Params = params
	config.References = refs
	if _, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, config); err != nil {
		t.Fatal(err)
	}
	task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	return task
}

func submitReferenceForProvider(t *testing.T, f *taskEngineFixture, providerID, inputID, prompt string) generation.TaskSummary {
	t.Helper()
	return submitNodeConfigTask(t, f, "project", "image", providerID, "image-01", "reference", prompt, nil,
		[]node.ReferenceSlot{{Kind: "independent_asset", AssetID: inputID, Role: "reference"}})
}

func waitClaims(t *testing.T, gate *nodeClaimGate, count int) []string {
	t.Helper()
	ids := make([]string, 0, count)
	deadline := time.NewTimer(5 * time.Second)
	defer deadline.Stop()
	for len(ids) < count {
		select {
		case id := <-gate.claimed:
			ids = append(ids, id)
		case <-deadline.C:
			t.Fatalf("timed out waiting for %d claims, got %v", count, ids)
		}
	}
	return ids
}

func renderTestMP4(t *testing.T, color string) []byte {
	t.Helper()
	dir := t.TempDir()
	target := filepath.Join(dir, "variant.mp4")
	out, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=size=16x16:rate=10:color="+color, "-t", "0.2", "-c:v", "mpeg4", target).CombinedOutput()
	if err != nil {
		t.Fatalf("ffmpeg: %v %s", err, out)
	}
	data, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestAsyncTaskFreezesOrderedInputsIntoMetadata(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetMediaBytes(testkit.PNG(7, 7), nil, nil)
	f := newMiniMaxEnv(t, defaultEngineOptions())
	provider := createMiniMaxProvider(t, f, "参考图", fake.URL(), "ordered-input-key")
	in1 := importTestImage(t, f.assets, "project", "first.png", 3, 2)
	in2 := importTestImage(t, f.assets, "project", "second.png", 2, 3)
	params := paramsWith(t, f, provider.ID, "MiniMax-H3-Image", "image", "reference", "resolution", "2K")
	task := submitNodeConfigTask(t, f, "project", "image", provider.ID, "MiniMax-H3-Image", "reference", "两张参考图", params,
		[]node.ReferenceSlot{
			{Kind: "independent_asset", AssetID: in1.ID, Role: "reference"},
			{Kind: "independent_asset", AssetID: in2.ID, Role: "reference"},
		})
	finished := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded
	})
	meta, err := f.assets.GetAssetMetadata(f.ctx, finished.OutputAssetID)
	if err != nil || meta == nil || len(meta.Inputs) != 2 {
		t.Fatalf("metadata = %#v err=%v", meta, err)
	}
	if meta.Inputs[0].InputAssetID != in1.ID || meta.Inputs[1].InputAssetID != in2.ID ||
		meta.Inputs[0].InputBlobID != in1.BlobID || meta.Inputs[1].InputBlobID != in2.BlobID ||
		meta.Inputs[0].SlotIndex != 0 || meta.Inputs[1].SlotIndex != 1 ||
		meta.Inputs[0].Role != "reference" || meta.Inputs[1].Role != "reference" {
		t.Fatalf("ordered metadata inputs = %#v", meta.Inputs)
	}
	gotParams := map[string]string{}
	if err := json.Unmarshal([]byte(meta.ParamsJSON), &gotParams); err != nil {
		t.Fatal(err)
	}
	if gotParams["resolution"] != "2K" || countRows(t, f, "generation_task_inputs") != 0 {
		t.Fatalf("params = %v inputs=%d", gotParams, countRows(t, f, "generation_task_inputs"))
	}
	requests := fake.Requests("/v1/images/edits")
	if len(requests) != 1 {
		t.Fatalf("edit requests = %d", len(requests))
	}
	images, ok := requests[0].JSON["images"].([]any)
	if !ok || len(images) != 2 {
		t.Fatalf("request images = %#v", requests[0].JSON["images"])
	}
}

func TestAsyncSubmitFirstPacketAndStatusPaths(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name          string
		initialStatus string
		fault         *testkit.MiniMaxFault
		wantStatus    generation.TaskStatus
		wantEvidence  generation.SubmitEvidence
		wantCode      string
		wantQueries   bool
		wantDownloads int64
		wantRemote    bool
	}{
		{
			name: "completed", initialStatus: "succeeded", wantStatus: generation.TaskStatusSucceeded,
			wantEvidence: generation.SubmitEvidenceAccepted, wantQueries: true, wantDownloads: 1, wantRemote: true,
		},
		{
			name: "failed", initialStatus: "failed", wantStatus: generation.TaskStatusFailed,
			wantEvidence: generation.SubmitEvidenceAccepted, wantCode: "remote_task_failed", wantQueries: true, wantRemote: true,
		},
		{
			name: "cancelled", initialStatus: "cancelled", wantStatus: generation.TaskStatusCancelled,
			wantEvidence: generation.SubmitEvidenceAccepted, wantCode: "remote_cancelled", wantQueries: true, wantRemote: true,
		},
		{
			name: "not_found", initialStatus: "expired", wantStatus: generation.TaskStatusFailed,
			wantEvidence: generation.SubmitEvidenceAccepted, wantCode: "task_expired_or_not_found", wantQueries: true, wantRemote: true,
		},
		{
			name: "rejected_permission", fault: &testkit.MiniMaxFault{Status: http.StatusForbidden, Body: "forbidden"},
			wantStatus: generation.TaskStatusFailed, wantEvidence: generation.SubmitEvidenceRejected,
			wantCode: "permission_denied",
		},
	} {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			fake := testkit.NewMiniMaxFakeServer(t)
			fake.SetInitialV2Status(tc.initialStatus)
			fake.SetMediaBytes(nil, nil, cachedTestMP4(t))
			if tc.fault != nil {
				fake.SetFault("/v2/video_generation", *tc.fault)
			}
			f := newMiniMaxEnv(t, defaultEngineOptions())
			provider := createMiniMaxProvider(t, f, "首包状态-"+tc.name, fake.URL(), "first-packet-key")
			task := createProviderAndSubmit(t, f, "project", "video", provider.ID, "MiniMax-H3", "text-to-video", "首包状态", nil)
			finished := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
				return s.Status == tc.wantStatus
			})
			queryCount := fake.Count("/v2/query/video_generation/")
			mediaCount := int64(fake.Count("/media/v2.mp4"))
			if finished.SubmitEvidence != tc.wantEvidence || finished.ErrorCode != tc.wantCode ||
				(finished.RemoteTaskID != "") != tc.wantRemote || mediaCount != tc.wantDownloads ||
				(tc.wantQueries && queryCount == 0) || (!tc.wantQueries && queryCount != 0) ||
				testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", task.ID) != 0 {
				t.Fatalf("finished=%#v query=%d media=%d", finished, queryCount, mediaCount)
			}
			if tc.wantStatus == generation.TaskStatusSucceeded && finished.OutputAssetID == "" {
				t.Fatalf("succeeded without output asset: %#v", finished)
			}
			if tc.wantStatus != generation.TaskStatusSucceeded && finished.OutputAssetID != "" {
				t.Fatalf("failed/cancelled task has output asset: %#v", finished)
			}
		})
	}
}

func TestRepeatedRemoteStatusDoesNotNotifyOrAdvanceUpdatedAt(t *testing.T) {
	t.Parallel()
	queries := make(chan int, 16)
	allowRunning := make(chan struct{})
	releaseAllowRunning := gateReleaser(t, allowRunning)
	var queryCount atomic.Int64
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v2/video_generation":
			_, _ = io.WriteString(w, `{"task_id":"repeat-1"}`)
		case r.Method == http.MethodGet && r.URL.Path == "/v2/query/video_generation/repeat-1":
			n := int(queryCount.Add(1))
			queries <- n
			status := "queued"
			if n >= 3 {
				select {
				case <-allowRunning:
				case <-r.Context().Done():
					return
				}
				status = "running"
			}
			_, _ = fmt.Fprintf(w, `{"task_id":"repeat-1","status":%q}`, status)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	f := newMiniMaxEnv(t, defaultEngineOptions())
	provider := createMiniMaxProvider(t, f, "状态去重", srv.URL, "repeat-key")

	updated := make(chan generation.TaskSummary, 16)
	unsub := f.changes.Subscribe(func(c platform.Change) {
		if c.Resource != platform.TaskResource || c.Kind != "updated" {
			return
		}
		if task, err := f.catalog.GetTask(f.ctx, c.ID); err == nil {
			select {
			case updated <- task:
			default:
			}
		}
	})
	defer unsub()

	task := createProviderAndSubmit(t, f, "project", "video", provider.ID, "MiniMax-H3", "text-to-video", "状态去重", nil)
	var baseline generation.TaskSummary
	select {
	case baseline = <-updated:
	case <-waitDeadline(t):
		t.Fatal("missing queued update event")
	}
	if baseline.Status != generation.TaskStatusQueued || baseline.RemoteTaskID != "repeat-1" {
		t.Fatalf("baseline = %#v", baseline)
	}
	waitQueries := func(want int) {
		t.Helper()
		for {
			select {
			case n := <-queries:
				if n >= want {
					return
				}
			case <-waitDeadline(t):
				t.Fatalf("timed out waiting for query %d", want)
			}
		}
	}
	waitQueries(3)
	cur, err := f.catalog.GetTask(f.ctx, task.ID)
	if err != nil {
		t.Fatal(err)
	}
	if cur.Status != generation.TaskStatusQueued || cur.UpdatedAt != baseline.UpdatedAt || cur.FinishedAt != 0 {
		t.Fatalf("duplicate status mutated task: cur=%#v baseline=%#v", cur, baseline)
	}
	select {
	case extra := <-updated:
		t.Fatalf("unexpected task updated event for duplicate status: %#v", extra)
	default:
	}
	releaseAllowRunning()
	var running generation.TaskSummary
	select {
	case running = <-updated:
	case <-waitDeadline(t):
		t.Fatal("missing running update event")
	}
	if running.Status != generation.TaskStatusRunning || running.UpdatedAt <= baseline.UpdatedAt || running.FinishedAt != 0 {
		t.Fatalf("running update = %#v", running)
	}
	awaitEngineClose(t, f.catalog, nil)
	select {
	case extra := <-updated:
		t.Fatalf("task updated after close: %#v", extra)
	default:
	}
}

func TestAsyncTaskPollsDownloadsAndProducesVersions(t *testing.T) {
	t.Parallel()
	outV1, outV2 := renderTestMP4(t, "black"), renderTestMP4(t, "red")
	dl2Gate, dl2Ready := make(chan struct{}), make(chan struct{}, 1)
	releaseDL2 := gateReleaser(t, dl2Gate)
	var mu sync.Mutex
	calls := map[string]int{}
	var submits atomic.Int64
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v2/video_generation":
			id := fmt.Sprintf("remote-v%d", submits.Add(1))
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(w, `{"task_id":%q}`, id)
		case r.Method == http.MethodGet && len(r.URL.Path) > len("/v2/query/video_generation/") && r.URL.Path[:len("/v2/query/video_generation/")] == "/v2/query/video_generation/":
			id := r.URL.Path[len("/v2/query/video_generation/"):]
			mu.Lock()
			calls[id]++
			count := calls[id]
			mu.Unlock()
			status := "queued"
			if count == 2 {
				status = "running"
			} else if count >= 3 {
				status = "succeeded"
			}
			w.Header().Set("Content-Type", "application/json")
			if status == "succeeded" {
				_, _ = fmt.Fprintf(w, `{"task_id":%q,"status":%q,"content":{"url":%q}}`, id, status, srv.URL+"/media/"+id+".mp4")
				return
			}
			_, _ = fmt.Fprintf(w, `{"task_id":%q,"status":%q}`, id, status)
		case r.Method == http.MethodGet && r.URL.Path == "/media/remote-v1.mp4":
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(outV1)
		case r.Method == http.MethodGet && r.URL.Path == "/media/remote-v2.mp4":
			select {
			case dl2Ready <- struct{}{}:
			default:
			}
			select {
			case <-dl2Gate:
			case <-r.Context().Done():
				return
			}
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(outV2)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	f := newMiniMaxEnv(t, defaultEngineOptions())
	provider := createMiniMaxProvider(t, f, "版本回环", srv.URL, "version-loop-key")
	model := f.catalog.ResolveModelForNode(f.ctx, provider.ID, "MiniMax-H3", generation.NodeKindVideo)
	wantParams := generation.DefaultParamValues(model.Capabilities, "text-to-video")
	nodeTarget, err := f.nodes.CreateNodeForTest(f.ctx, "project", "video")
	if err != nil {
		t.Fatal(err)
	}
	config, err := f.nodes.GetNodeConfig(f.ctx, nodeTarget.ID)
	if err != nil {
		t.Fatal(err)
	}
	config.ProviderID, config.ModelID, config.InputMode = provider.ID, "MiniMax-H3", "text-to-video"
	config.Prompt = promptTokens("两个版本")
	config.Params = wantParams
	if _, err := f.nodes.SaveNodeConfig(f.ctx, nodeTarget.ID, config); err != nil {
		t.Fatal(err)
	}

	s1, err := f.nodes.SubmitNodeTask(f.ctx, nodeTarget.ID)
	if err != nil {
		t.Fatal(err)
	}
	waitForTask(t, f.catalog, s1.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusQueued })
	d1 := waitForTask(t, f.catalog, s1.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })

	s2, err := f.nodes.SubmitNodeTask(f.ctx, nodeTarget.ID)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-dl2Ready:
	case <-waitDeadline(t):
		t.Fatal("second download did not start")
	}
	waitForTask(t, f.catalog, s2.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusArchiving })
	if during, err := f.nodes.GetNode(f.ctx, nodeTarget.ID); err != nil || during.CurrentAssetID != d1.OutputAssetID || countRows(t, f, "generation_versions") != 1 {
		t.Fatalf("node changed before V2 archive: %#v err=%v", during, err)
	}
	releaseDL2()
	d2 := waitForTask(t, f.catalog, s2.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
	detail, err := f.nodes.GetNode(f.ctx, nodeTarget.ID)
	if err != nil {
		t.Fatal(err)
	}
	if d2.OutputAssetID == d1.OutputAssetID || detail.NextVersionNumber != 3 || detail.CurrentAssetID != d2.OutputAssetID || countRows(t, f, "generation_versions") != 2 {
		t.Fatalf("V2 detail=%#v d1=%#v d2=%#v", detail, d1, d2)
	}
	for i, want := range []struct {
		id string
		b  []byte
	}{{d1.OutputAssetID, outV1}, {d2.OutputAssetID, outV2}} {
		record, err := f.assets.GetAsset(f.ctx, want.id)
		if err != nil {
			t.Fatal(err)
		}
		blob, err := f.assets.OpenBlob(f.ctx, record.BlobID)
		if err != nil {
			t.Fatal(err)
		}
		data, readErr := io.ReadAll(blob)
		_ = blob.Close()
		meta, metaErr := f.assets.GetAssetMetadata(f.ctx, want.id)
		gotParams := map[string]string{}
		_ = json.Unmarshal([]byte(meta.ParamsJSON), &gotParams)
		if readErr != nil || metaErr != nil || meta == nil || !bytes.Equal(data, want.b) ||
			!reflect.DeepEqual(meta.Prompt, asset.ArchivedPromptTokensFromText("两个版本")) || !maps.Equal(gotParams, wantParams) {
			t.Fatalf("version %d mismatch: readErr=%v meta=%#v gotParams=%v", i+1, readErr, meta, gotParams)
		}
	}
	mu.Lock()
	firstCalls, secondCalls := calls["remote-v1"], calls["remote-v2"]
	mu.Unlock()
	if firstCalls < 3 || secondCalls < 3 || submits.Load() != 2 {
		t.Fatalf("calls=%v submits=%d", calls, submits.Load())
	}
	repRes, err := f.nodes.SetNodeMediaFromReader(f.ctx, nodeTarget.ID, "replacement.mp4", "video/mp4", bytes.NewReader(cachedTestMP4(t)))
	if err != nil {
		t.Fatal(err)
	}
	if after, err := f.nodes.GetNode(f.ctx, nodeTarget.ID); err != nil || after.SelectedVersionID != "" || after.CurrentAssetID != repRes.Node.CurrentAssetID ||
		countRows(t, f, "generation_versions") != 2 || submits.Load() != 2 {
		t.Fatalf("after replacement = %#v err=%v submits=%d", after, err, submits.Load())
	}
}

func TestConfirmedCredentialRotationAppliesToLaterRemoteCalls(t *testing.T) {
	t.Parallel()
	output := cachedTestMP4(t)
	subEntered, relSub := make(chan struct{}, 1), make(chan struct{})
	releaseSub := gateReleaser(t, relSub)
	var subAuth atomic.Value
	var mu sync.Mutex
	var laterAuth []string
	var origins []string
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := "http://" + r.Host
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v2/video_generation":
			subAuth.Store(r.Header.Get("Authorization"))
			mu.Lock()
			origins = append(origins, origin)
			mu.Unlock()
			select {
			case subEntered <- struct{}{}:
			default:
			}
			select {
			case <-relSub:
			case <-r.Context().Done():
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"task_id":"rotated-key-task"}`)
		case r.Method == http.MethodGet && r.URL.Path == "/v2/query/video_generation/rotated-key-task":
			mu.Lock()
			laterAuth = append(laterAuth, r.Header.Get("Authorization"))
			origins = append(origins, origin)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(w, `{"task_id":"rotated-key-task","status":"succeeded","content":{"url":%q}}`, origin+"/media/out.mp4")
		case r.Method == http.MethodGet && r.URL.Path == "/media/out.mp4":
			mu.Lock()
			laterAuth = append(laterAuth, r.Header.Get("Authorization"))
			origins = append(origins, origin)
			mu.Unlock()
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(output)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	f := newMiniMaxEnv(t, defaultEngineOptions())
	provider := createMiniMaxProvider(t, f, "轮换", srv.URL, "old-rotation-key")
	task := createProviderAndSubmit(t, f, "project", "video", provider.ID, "MiniMax-H3", "text-to-video", "密钥轮换", nil)
	select {
	case <-subEntered:
	case <-waitDeadline(t):
		t.Fatal("submit request did not start")
	}
	if _, err := f.catalog.UpdateProvider(f.ctx, generation.UpdateProviderInput{
		ID: provider.ID, Name: provider.Name, SiteID: "", BaseURL: srv.URL,
		APIKeyMode: generation.UpdateAPIKeyModeReplace, APIKey: "new-rotation-key", Models: allMiniMaxTestModels(),
	}); err != nil {
		t.Fatal(err)
	}
	releaseSub()
	waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
	mu.Lock()
	keys := append([]string(nil), laterAuth...)
	seenOrigins := append([]string(nil), origins...)
	mu.Unlock()
	if subAuth.Load() != "Bearer old-rotation-key" || len(keys) < 2 {
		t.Fatalf("subAuth=%v laterAuth=%v", subAuth.Load(), keys)
	}
	for _, key := range keys {
		if key != "Bearer new-rotation-key" {
			t.Fatalf("stale auth header %q in %v", key, keys)
		}
	}
	for _, origin := range seenOrigins {
		if origin != provider.EffectiveBaseURL {
			t.Fatalf("origin %q != %q", origin, provider.EffectiveBaseURL)
		}
	}
}

func TestArchiveFailureRollsBackAndRefreshReusesRemoteTask(t *testing.T) {
	t.Parallel()
	t.Run("archive_failure_rolls_back", func(t *testing.T) {
		t.Parallel()
		fake := testkit.NewMiniMaxFakeServer(t)
		fake.SetInitialV2Status("succeeded")
		fake.SetMediaBytes(nil, nil, cachedTestMP4(t))
		f := newMiniMaxEnv(t, defaultEngineOptions())
		provider := createMiniMaxProvider(t, f, "归档回滚", fake.URL(), "rollback-key")
		input := importTestImage(t, f.assets, "project", "rollback-input.png", 3, 3)
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
			SQL: `CREATE TEMP TRIGGER reject_success BEFORE UPDATE OF status ON generation_tasks WHEN NEW.status='succeeded' BEGIN SELECT RAISE(ABORT,'reject'); END`,
		}}); err != nil {
			t.Fatal(err)
		}
		rec := testkit.NewChangeRecorder(t, f.changes)
		task := submitNodeConfigTask(t, f, "project", "video", provider.ID, "MiniMax-H3", "first-frame", "归档失败", nil,
			[]node.ReferenceSlot{{Kind: "independent_asset", AssetID: input.ID, Role: "first_frame"}})
		nodeBefore, filesBefore, rowsBefore := rawNodeSnapshot(t, f, task.NodeID), mediaFileNames(t, f), rawBusinessRows(t, f)
		uncertain := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
			return s.Status == generation.TaskStatusUncertain
		})
		if uncertain.RemoteTaskID == "" || uncertain.ErrorCode == "" || uncertain.SubmitEvidence != generation.SubmitEvidenceAccepted ||
			uncertain.OutputAssetID != "" || rawNodeSnapshot(t, f, task.NodeID) != nodeBefore ||
			mediaFileNames(t, f) != filesBefore || rawBusinessRows(t, f) != rowsBefore ||
			countRows(t, f, "generation_task_inputs") != 1 || fake.Count("/v2/video_generation") != 1 {
			t.Fatalf("archive rollback failed: uncertain=%#v files=%q->%q", uncertain, filesBefore, mediaFileNames(t, f))
		}
		if _, err := f.nodes.FillEmptyNodeFromAsset(f.ctx, task.NodeID, input.ID); !errors.Is(err, generation.ErrNodeLocked) {
			t.Fatalf("uncertain task unlocked node: %v", err)
		}
		for _, ev := range rec.Snapshot() {
			if ev.Resource == platform.AssetResource && ev.Kind == "created" {
				t.Fatalf("failed archive published asset: %#v", ev)
			}
		}
	})

	t.Run("refresh_reuses_remote_task", func(t *testing.T) {
		t.Parallel()
		fake := testkit.NewMiniMaxFakeServer(t)
		fake.SetInitialV2Status("succeeded")
		fake.SetMediaBytes(nil, nil, cachedTestMP4(t))
		f := newMiniMaxEnv(t, defaultEngineOptions())
		provider := createMiniMaxProvider(t, f, "刷新复用", fake.URL(), "refresh-reuse-key")
		input := importTestImage(t, f.assets, "project", "refresh-input.png", 3, 3)
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
			SQL: `CREATE TEMP TRIGGER reject_success BEFORE UPDATE OF status ON generation_tasks WHEN NEW.status='succeeded' BEGIN SELECT RAISE(ABORT,'reject'); END`,
		}}); err != nil {
			t.Fatal(err)
		}
		task := submitNodeConfigTask(t, f, "project", "video", provider.ID, "MiniMax-H3", "first-frame", "刷新复用", nil,
			[]node.ReferenceSlot{{Kind: "independent_asset", AssetID: input.ID, Role: "first_frame"}})
		uncertain := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
			return s.Status == generation.TaskStatusUncertain
		})
		if uncertain.RemoteTaskID == "" || uncertain.SubmitEvidence != generation.SubmitEvidenceAccepted ||
			fake.Count("/v2/video_generation") != 1 || countRows(t, f, "generation_task_inputs") != 1 {
			t.Fatalf("uncertain = %#v submits=%d inputs=%d", uncertain, fake.Count("/v2/video_generation"), countRows(t, f, "generation_task_inputs"))
		}
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{SQL: "DROP TRIGGER reject_success"}}); err != nil {
			t.Fatal(err)
		}
		refreshed, err := f.catalog.RefreshTask(f.ctx, task.ID)
		if err != nil || refreshed.Status != generation.TaskStatusArchiving || refreshed.ErrorCode != "" ||
			refreshed.RemoteTaskID != uncertain.RemoteTaskID {
			t.Fatalf("refresh = %#v err=%v", refreshed, err)
		}
		finished := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
			return s.Status == generation.TaskStatusSucceeded
		})
		if finished.OutputAssetID == "" || finished.OutputAssetID == refreshed.OutputAssetID ||
			countRows(t, f, "generation_versions") != 1 || countRows(t, f, "generation_task_inputs") != 0 ||
			fake.Count("/v2/video_generation") != 1 || fake.Count("/v2/query/video_generation/") == 0 ||
			countRows(t, f, "project_assets") != 2 {
			t.Fatalf("finished=%#v submits=%d queries=%d assets=%d",
				finished, fake.Count("/v2/video_generation"), fake.Count("/v2/query/video_generation/"), countRows(t, f, "project_assets"))
		}
		nodeAfter, err := f.nodes.GetNode(f.ctx, task.NodeID)
		if err != nil || nodeAfter.CurrentAssetID != finished.OutputAssetID {
			t.Fatalf("node after refresh = %#v err=%v", nodeAfter, err)
		}
	})
}

func TestWithdrawAndLimitsLifecycle(t *testing.T) {
	t.Parallel()
	t.Run("withdraw_before_dispatch_skips_provider", func(t *testing.T) {
		t.Parallel()
		fake := testkit.NewMiniMaxFakeServer(t)
		fake.SetMediaBytes(testkit.PNG(5, 4), nil, nil)
		gate := newNodeClaimGate()
		t.Cleanup(gate.releaseAll)
		options := hookOptions(gate)
		options.GlobalSlotLimit, options.PerProviderSlotLimit = 1, 1
		f := newMiniMaxEnv(t, options)
		provider := createMiniMaxProvider(t, f, "撤回账号", fake.URL(), "withdraw-key")
		input := importTestImage(t, f.assets, "project", "withdraw-input.png", 2, 2)
		first := submitReferenceForProvider(t, f, provider.ID, input.ID, "占槽")
		waitNodeClaim(t, gate, first.ID)
		second := submitReferenceForProvider(t, f, provider.ID, input.ID, "撤回")
		rec := testkit.NewChangeRecorder(t, f.changes)
		withdrawn, err := f.catalog.WithdrawTask(f.ctx, second.ID)
		if err != nil || withdrawn.Status != generation.TaskStatusCancelled || withdrawn.FinishedAt == 0 {
			t.Fatalf("withdraw = %#v err=%v", withdrawn, err)
		}
		if _, err := f.catalog.WithdrawTask(f.ctx, first.ID); !errors.Is(err, generation.ErrTaskStateConflict) {
			t.Fatalf("withdraw after dispatch = %v", err)
		}
		third := submitReferenceForProvider(t, f, provider.ID, input.ID, "队列")
		gate.release(first.ID)
		waitForTask(t, f.catalog, first.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
		waitNodeClaim(t, gate, third.ID)
		gate.release(third.ID)
		waitForTask(t, f.catalog, third.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
		if fake.Count("/v1/image_generation") != 2 || countRows(t, f, "generation_task_inputs") != 0 {
			t.Fatalf("submits=%d inputs=%d", fake.Count("/v1/image_generation"), countRows(t, f, "generation_task_inputs"))
		}
		updatedSecond := 0
		for _, ev := range rec.Snapshot() {
			if ev.Resource == platform.TaskResource && ev.ID == second.ID && ev.Kind == "updated" {
				updatedSecond++
			}
		}
		config, err := f.nodes.GetNodeConfig(f.ctx, second.NodeID)
		if updatedSecond != 1 || err != nil {
			t.Fatalf("events=%d saveErr=%v", updatedSecond, err)
		}
		if _, err := f.nodes.SaveNodeConfig(f.ctx, second.NodeID, config); err != nil {
			t.Fatalf("withdrawn node remained locked: %v", err)
		}
	})

	t.Run("withdraw_after_dispatch_conflicts_and_archives_once", func(t *testing.T) {
		t.Parallel()
		fake := testkit.NewMiniMaxFakeServer(t)
		fake.SetMediaBytes(testkit.PNG(5, 4), nil, nil)
		gate := newNodeClaimGate()
		t.Cleanup(gate.releaseAll)
		options := hookOptions(gate)
		options.GlobalSlotLimit, options.PerProviderSlotLimit = 1, 1
		f := newMiniMaxEnv(t, options)
		provider := createMiniMaxProvider(t, f, "冲突撤回", fake.URL(), "withdraw-conflict-key")
		input := importTestImage(t, f.assets, "project", "withdraw-input.png", 2, 2)
		task := submitReferenceForProvider(t, f, provider.ID, input.ID, "已派发")
		waitNodeClaim(t, gate, task.ID)
		if _, err := f.catalog.WithdrawTask(f.ctx, task.ID); !errors.Is(err, generation.ErrTaskStateConflict) {
			t.Fatalf("withdraw after dispatch = %v", err)
		}
		if _, err := f.nodes.FillEmptyNodeFromAsset(f.ctx, task.NodeID, input.ID); !errors.Is(err, generation.ErrNodeLocked) ||
			countRows(t, f, "generation_task_inputs") != 1 {
			t.Fatalf("conflicting withdraw released node or inputs: %v", err)
		}
		gate.release(task.ID)
		finished := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
			return s.Status == generation.TaskStatusSucceeded
		})
		awaitEngineClose(t, f.catalog, nil)
		if finished.OutputAssetID == "" || countRows(t, f, "generation_versions") != 1 ||
			fake.Count("/v1/image_generation") != 1 {
			t.Fatalf("finished=%#v versions=%d submits=%d", finished, countRows(t, f, "generation_versions"), fake.Count("/v1/image_generation"))
		}
	})

	t.Run("provider_and_global_limits", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name         string
			globalLimit  int
			provLimit    int
			distinctProv bool
		}{
			{name: "global_limit", globalLimit: 2, provLimit: 1, distinctProv: true},
			{name: "provider_limit", globalLimit: 3, provLimit: 2, distinctProv: false},
		} {
			tc := tc
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				fake := testkit.NewMiniMaxFakeServer(t)
				fake.SetMediaBytes(testkit.PNG(2, 2), nil, nil)
				gate := newNodeClaimGate()
				t.Cleanup(gate.releaseAll)
				options := hookOptions(gate)
				options.GlobalSlotLimit, options.PerProviderSlotLimit = tc.globalLimit, tc.provLimit
				f := newMiniMaxEnv(t, options)
				pids := make([]string, 3)
				for i := range pids {
					if i == 0 || tc.distinctProv {
						provider := createMiniMaxProvider(t, f, fmt.Sprintf("限-%d", i), fake.URL(), fmt.Sprintf("limit-key-%d", i))
						pids[i] = provider.ID
					} else {
						pids[i] = pids[0]
					}
				}
				tasks := []generation.TaskSummary{
					submitImageTask(t, f, pids[0], "1"),
					submitImageTask(t, f, pids[1], "2"),
					submitImageTask(t, f, pids[2], "3"),
				}
				claimed := waitClaims(t, gate, 2)
				submitting, pending := 0, 0
				var pendingTask generation.TaskSummary
				for _, task := range tasks {
					cur, err := f.catalog.GetTask(f.ctx, task.ID)
					if err != nil {
						t.Fatal(err)
					}
					switch cur.Status {
					case generation.TaskStatusSubmitting:
						submitting++
					case generation.TaskStatusPending:
						pending++
						pendingTask = cur
					default:
						t.Fatalf("unexpected status under limit: %#v", cur)
					}
				}
				if submitting != 2 || pending != 1 || fake.Count("/v1/image_generation") != 0 {
					t.Fatalf("statuses submitting=%d pending=%d submits=%d", submitting, pending, fake.Count("/v1/image_generation"))
				}
				for _, id := range claimed {
					gate.release(id)
				}
				waitNodeClaim(t, gate, pendingTask.ID)
				gate.release(pendingTask.ID)
				for _, task := range tasks {
					waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
						return s.Status == generation.TaskStatusSucceeded
					})
				}
			})
		}
	})
}

// serial: tool_failure 子测试修改全局 PATH 环境变量，禁止并行执行
func TestArchiveFailureClassificationWithFrozenInput(t *testing.T) {
	t.Run("invalid_media_fails_and_releases", func(t *testing.T) {
		fake := testkit.NewMiniMaxFakeServer(t)
		fake.SetMediaBytes(nil, nil, []byte("not a valid video"))
		f := newMiniMaxEnv(t, defaultEngineOptions())
		provider := createMiniMaxProvider(t, f, "无效产出", fake.URL(), "invalid-media-key")
		input := importTestImage(t, f.assets, "project", "invalid-input.png", 3, 3)
		task := submitNodeConfigTask(t, f, "project", "video", provider.ID, "MiniMax-H3", "first-frame", "无效视频", nil,
			[]node.ReferenceSlot{{Kind: "independent_asset", AssetID: input.ID, Role: "first_frame"}})
		queued := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
			return s.Status == generation.TaskStatusQueued && s.RemoteTaskID != ""
		})
		fake.SetTaskStatus(queued.RemoteTaskID, "succeeded")
		failed := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
			return s.Status == generation.TaskStatusFailed
		})
		filesBefore := mediaFileNames(t, f)
		config, err := f.nodes.GetNodeConfig(f.ctx, task.NodeID)
		if err != nil {
			t.Fatal(err)
		}
		if failed.RemoteTaskID == "" || failed.OutputAssetID != "" || failed.ErrorCode != generation.CodeInvalidOutputMedia ||
			failed.SubmitEvidence != generation.SubmitEvidenceAccepted ||
			countRows(t, f, "generation_task_inputs") != 0 || countRows(t, f, "generation_versions") != 0 ||
			countRows(t, f, "project_assets") != 1 || filesBefore == "" {
			t.Fatalf("invalid archive = %#v files=%q assets=%d", failed, filesBefore, countRows(t, f, "project_assets"))
		}
		if _, err := f.nodes.SaveNodeConfig(f.ctx, task.NodeID, config); err != nil {
			t.Fatalf("node remained locked: %v", err)
		}
	})

	t.Run("tool_failure_stays_uncertain", func(t *testing.T) {
		fake := testkit.NewMiniMaxFakeServer(t)
		fake.SetMediaBytes(nil, nil, cachedTestMP4(t))
		f := newMiniMaxEnv(t, defaultEngineOptions())
		provider := createMiniMaxProvider(t, f, "工具故障", fake.URL(), "tool-failure-key")
		input := importTestImage(t, f.assets, "project", "tool-input.png", 2, 2)
		task := submitNodeConfigTask(t, f, "project", "video", provider.ID, "MiniMax-H3", "first-frame", "工具故障", nil,
			[]node.ReferenceSlot{{Kind: "independent_asset", AssetID: input.ID, Role: "first_frame"}})
		queued := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
			return s.Status == generation.TaskStatusQueued && s.RemoteTaskID != ""
		})
		oldPath := os.Getenv("PATH")
		toolDir := t.TempDir()
		testkit.WriteFakeCommand(t, toolDir, "ffprobe", testkit.FakeCommandSpec{
			PreStderr: "permission denied\n",
			ExitCode:  1,
		})
		t.Setenv("PATH", toolDir)
		fake.SetTaskStatus(queued.RemoteTaskID, "succeeded")
		uncertain := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
			return s.Status == generation.TaskStatusUncertain
		})
		if uncertain.RemoteTaskID == "" || uncertain.ErrorCode == "" || uncertain.SubmitEvidence != generation.SubmitEvidenceAccepted ||
			countRows(t, f, "generation_task_inputs") != 1 || countRows(t, f, "generation_versions") != 0 ||
			fake.Count("/v2/video_generation") != 1 {
			t.Fatalf("tool failure = %#v inputs=%d versions=%d", uncertain, countRows(t, f, "generation_task_inputs"), countRows(t, f, "generation_versions"))
		}
		if _, err := f.nodes.FillEmptyNodeFromAsset(f.ctx, task.NodeID, input.ID); !errors.Is(err, generation.ErrNodeLocked) {
			t.Fatalf("tool failure released node: %v", err)
		}
		t.Setenv("PATH", oldPath)
		refreshed, err := f.catalog.RefreshTask(f.ctx, task.ID)
		if err != nil || refreshed.Status != generation.TaskStatusArchiving || refreshed.RemoteTaskID != queued.RemoteTaskID {
			t.Fatalf("refresh after PATH repair = %#v err=%v", refreshed, err)
		}
		finished := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
			return s.Status == generation.TaskStatusSucceeded
		})
		if finished.OutputAssetID == "" || finished.RemoteTaskID != queued.RemoteTaskID ||
			countRows(t, f, "generation_task_inputs") != 0 || countRows(t, f, "generation_versions") != 1 ||
			countRows(t, f, "project_assets") != 2 || fake.Count("/v2/video_generation") != 1 ||
			fake.Count("/v2/query/video_generation/") < 2 {
			t.Fatalf("recovered=%#v submits=%d queries=%d assets=%d", finished,
				fake.Count("/v2/video_generation"), fake.Count("/v2/query/video_generation/"), countRows(t, f, "project_assets"))
		}
		config, err := f.nodes.GetNodeConfig(f.ctx, task.NodeID)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.nodes.SaveNodeConfig(f.ctx, task.NodeID, config); err != nil {
			t.Fatalf("recovered task kept node locked: %v", err)
		}
	})
}
