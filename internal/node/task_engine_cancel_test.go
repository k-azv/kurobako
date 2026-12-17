package node_test

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/testkit"
)

// noBackgroundPollOptions 保留默认虚拟时钟，但禁止控制循环自动触发轮询以隔离阶段边界断言
func noBackgroundPollOptions() generation.EngineOptions {
	options := defaultEngineOptions()
	options.After = func(time.Duration) <-chan time.Time { return make(chan time.Time) }
	return options
}

func nodeUnlockedAfterTask(t *testing.T, f *taskEngineFixture, nodeID string) {
	t.Helper()
	config, err := f.nodes.GetNodeConfig(f.ctx, nodeID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.SaveNodeConfig(f.ctx, nodeID, config); err != nil {
		t.Fatalf("node %s stayed locked: %v", nodeID, err)
	}
}

func nodeConfigLocked(t *testing.T, f *taskEngineFixture, nodeID string) {
	t.Helper()
	config, err := f.nodes.GetNodeConfig(f.ctx, nodeID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.SaveNodeConfig(f.ctx, nodeID, config); !errors.Is(err, generation.ErrNodeLocked) {
		t.Fatalf("node %s lock = %v, want ErrNodeLocked", nodeID, err)
	}
}

func TestCancelRejectsUnsupportedAndRunningTasksWithoutRemoteCall(t *testing.T) {
	t.Parallel()
	t.Run("unsupported_model", func(t *testing.T) {
		t.Parallel()
		fake := testkit.NewMiniMaxFakeServer(t)
		fake.SetInitialV1Status("Queueing")
		fake.SetMediaBytes(nil, nil, cachedTestMP4(t))
		f := newMiniMaxEnv(t, noBackgroundPollOptions())
		provider := createMiniMaxProvider(t, f, "禁取消模型", fake.URL(), "reject-model-key")
		task := createProviderAndSubmit(t, f, "project", "video", provider.ID, "MiniMax-Hailuo-02", "text-to-video", "禁取消", nil)
		queued := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
			return s.Status == generation.TaskStatusQueued && s.RemoteTaskID != ""
		})
		if _, err := f.catalog.CancelTask(f.ctx, task.ID); !errors.Is(err, generation.ErrTaskStateConflict) {
			t.Fatalf("cancel unsupported model = %v, want task_state_conflict", err)
		}
		if fake.Count("/v1/video_generation") != 1 || fake.Count("/v1/query/video_generation") != 0 ||
			fake.Count("/v2/video_generation/") != 0 {
			t.Fatalf("requests submits=%d queries=%d deletes=%d", fake.Count("/v1/video_generation"),
				fake.Count("/v1/query/video_generation"), fake.Count("/v2/video_generation/"))
		}
		cur, err := f.catalog.GetTask(f.ctx, task.ID)
		if err != nil || cur.Status != generation.TaskStatusQueued || cur.RemoteTaskID != queued.RemoteTaskID {
			t.Fatalf("task mutated after rejected cancel: %#v err=%v", cur, err)
		}
	})

	t.Run("running_status", func(t *testing.T) {
		t.Parallel()
		fake := testkit.NewMiniMaxFakeServer(t)
		fake.SetInitialV2Status("queued")
		fake.SetMediaBytes(nil, nil, cachedTestMP4(t))
		f := newMiniMaxEnv(t, noBackgroundPollOptions())
		provider := createMiniMaxProvider(t, f, "运行禁取消", fake.URL(), "reject-running-key")
		input := importTestImage(t, f.assets, "project", "running-input.png", 4, 4)
		task := createProviderAndSubmit(t, f, "project", "video", provider.ID, "MiniMax-H3", "first-frame", "运行禁取消",
			[]node.ReferenceSlot{{Kind: "independent_asset", AssetID: input.ID, Role: "first_frame"}})
		queued := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
			return s.Status == generation.TaskStatusQueued && s.RemoteTaskID != ""
		})
		fake.SetTaskStatus(queued.RemoteTaskID, "running")
		result, err := f.catalog.CancelTask(f.ctx, task.ID)
		if err != nil || result.Outcome != generation.CancelOutcomeUnsupportedInState ||
			result.Task.Status != generation.TaskStatusRunning || result.Task.RemoteTaskID != queued.RemoteTaskID ||
			result.Task.FinishedAt != 0 || fake.Count("/v2/video_generation/") != 0 ||
			countRows(t, f, "generation_task_inputs") != 1 {
			t.Fatalf("cancel running = %#v err=%v deletes=%d inputs=%d", result, err,
				fake.Count("/v2/video_generation/"), countRows(t, f, "generation_task_inputs"))
		}
		nodeConfigLocked(t, f, task.NodeID)
	})
}

func TestCancelStageBoundaries(t *testing.T) {
	t.Parallel()
	t.Run("cancelled", func(t *testing.T) {
		t.Parallel()
		fake := testkit.NewMiniMaxFakeServer(t)
		fake.SetInitialV2Status("queued")
		fake.SetMediaBytes(nil, nil, cachedTestMP4(t))
		f := newMiniMaxEnv(t, noBackgroundPollOptions())
		provider := createMiniMaxProvider(t, f, "确认取消", fake.URL(), "stage-cancelled-key")
		input := importTestImage(t, f.assets, "project", "cancelled-input.png", 4, 4)
		task := createProviderAndSubmit(t, f, "project", "video", provider.ID, "MiniMax-H3", "first-frame", "取消", []node.ReferenceSlot{
			{Kind: "independent_asset", AssetID: input.ID, Role: "first_frame"},
		})
		waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
			return s.Status == generation.TaskStatusQueued && s.RemoteTaskID != ""
		})
		result, err := f.catalog.CancelTask(f.ctx, task.ID)
		if err != nil || result.Outcome != generation.CancelOutcomeCancelled ||
			result.Task.Status != generation.TaskStatusCancelled || result.Task.FinishedAt == 0 ||
			result.Task.ErrorCode != "" || len(result.Task.AllowedActions) != 0 ||
			countRows(t, f, "generation_task_inputs") != 0 || countRows(t, f, "generation_versions") != 0 ||
			fake.Count("/v2/video_generation") != 1 || fake.Count("/v2/video_generation/") != 1 {
			t.Fatalf("cancelled = %#v err=%v deletes=%d submits=%d inputs=%d", result, err,
				fake.Count("/v2/video_generation/"), fake.Count("/v2/video_generation"), countRows(t, f, "generation_task_inputs"))
		}
		nodeUnlockedAfterTask(t, f, task.NodeID)
	})

	t.Run("already_completed", func(t *testing.T) {
		t.Parallel()
		fake := testkit.NewMiniMaxFakeServer(t)
		fake.SetInitialV2Status("queued")
		fake.SetMediaBytes(nil, nil, cachedTestMP4(t))
		f := newMiniMaxEnv(t, noBackgroundPollOptions())
		provider := createMiniMaxProvider(t, f, "已完成归档", fake.URL(), "stage-completed-key")
		input := importTestImage(t, f.assets, "project", "completed-input.png", 4, 4)
		task := createProviderAndSubmit(t, f, "project", "video", provider.ID, "MiniMax-H3", "first-frame", "已完成", []node.ReferenceSlot{
			{Kind: "independent_asset", AssetID: input.ID, Role: "first_frame"},
		})
		queued := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
			return s.Status == generation.TaskStatusQueued && s.RemoteTaskID != ""
		})
		fake.SetTaskStatus(queued.RemoteTaskID, "succeeded")
		result, err := f.catalog.CancelTask(f.ctx, task.ID)
		if err != nil || result.Outcome != generation.CancelOutcomeAlreadyCompleted ||
			result.Task.Status != generation.TaskStatusArchiving || result.Task.RemoteTaskID != queued.RemoteTaskID ||
			fake.Count("/v2/video_generation/") != 0 || fake.Count("/v2/video_generation") != 1 {
			t.Fatalf("already completed = %#v err=%v deletes=%d submits=%d", result, err,
				fake.Count("/v2/video_generation/"), fake.Count("/v2/video_generation"))
		}
		finished := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
			return s.Status == generation.TaskStatusSucceeded
		})
		if finished.OutputAssetID == "" || finished.RemoteTaskID != queued.RemoteTaskID ||
			countRows(t, f, "generation_versions") != 1 || countRows(t, f, "generation_task_inputs") != 0 ||
			countRows(t, f, "project_assets") != 2 || fake.Count("/v2/query/video_generation/") != 1 ||
			fake.Count("/v2/video_generation/") != 0 {
			t.Fatalf("finished = %#v deletes=%d queries=%d assets=%d", finished,
				fake.Count("/v2/video_generation/"), fake.Count("/v2/query/video_generation/"), countRows(t, f, "project_assets"))
		}
		detail, err := f.nodes.GetNode(f.ctx, task.NodeID)
		if err != nil || detail.CurrentAssetID != finished.OutputAssetID {
			t.Fatalf("node after archive = %#v err=%v", detail, err)
		}
	})

	t.Run("accepted_timeout", func(t *testing.T) {
		t.Parallel()
		fake := testkit.NewMiniMaxFakeServer(t)
		fake.SetInitialV2Status("queued")
		fake.SetMediaBytes(nil, nil, cachedTestMP4(t))
		options := defaultEngineOptions()
		options.CancelVerifyWindow = time.Second
		f := newMiniMaxEnv(t, options)
		provider := createMiniMaxProvider(t, f, "核验超时", fake.URL(), "stage-timeout-key")
		input := importTestImage(t, f.assets, "project", "timeout-input.png", 4, 4)
		task := createProviderAndSubmit(t, f, "project", "video", provider.ID, "MiniMax-H3", "first-frame", "核验超时", []node.ReferenceSlot{
			{Kind: "independent_asset", AssetID: input.ID, Role: "first_frame"},
		})
		queued := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
			return s.Status == generation.TaskStatusQueued && s.RemoteTaskID != ""
		})
		fake.SetFault("/v2/query/video_generation/", testkit.MiniMaxFault{
			Status: http.StatusOK, Body: `{"task_id":"queued","status":"queued"}`,
		})
		fake.SetFault("/v2/video_generation/", testkit.MiniMaxFault{
			Status: http.StatusOK, Body: `{"task_id":"queued","status":"queued"}`,
		})
		result, err := f.catalog.CancelTask(f.ctx, task.ID)
		if err != nil || result.Outcome != generation.CancelOutcomeAccepted ||
			result.Task.Status != generation.TaskStatusUncertain || result.Task.ErrorCode != "cancel_timeout" ||
			result.Task.RemoteTaskID != queued.RemoteTaskID || result.Task.FinishedAt != 0 ||
			countRows(t, f, "generation_task_inputs") != 1 || countRows(t, f, "generation_versions") != 0 ||
			fake.Count("/v2/video_generation/") != 1 {
			t.Fatalf("accepted timeout = %#v err=%v deletes=%d inputs=%d", result, err,
				fake.Count("/v2/video_generation/"), countRows(t, f, "generation_task_inputs"))
		}
		nodeConfigLocked(t, f, task.NodeID)
		abandoned, err := f.catalog.AbandonTask(f.ctx, task.ID)
		if err != nil || abandoned.Status != generation.TaskStatusAbandoned ||
			countRows(t, f, "generation_task_inputs") != 0 {
			t.Fatalf("abandon uncertain = %#v err=%v", abandoned, err)
		}
		nodeUnlockedAfterTask(t, f, task.NodeID)
	})
}

func TestCancelCallerCancellationLeavesTaskQueued(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetInitialV2Status("queued")
	fake.SetMediaBytes(nil, nil, cachedTestMP4(t))
	f := newMiniMaxEnv(t, noBackgroundPollOptions())
	provider := createMiniMaxProvider(t, f, "调用方取消", fake.URL(), "caller-cancel-key")
	input := importTestImage(t, f.assets, "project", "caller-input.png", 4, 4)
	task := createProviderAndSubmit(t, f, "project", "video", provider.ID, "MiniMax-H3", "first-frame", "调用方取消", []node.ReferenceSlot{
		{Kind: "independent_asset", AssetID: input.ID, Role: "first_frame"},
	})
	waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusQueued && s.RemoteTaskID != ""
	})
	fake.SetFault("/v2/video_generation/", testkit.MiniMaxFault{Delay: time.Second})
	callCtx, cancelCall := context.WithCancel(f.ctx)
	resultCh := make(chan struct {
		result generation.CancelTaskResult
		err    error
	}, 1)
	go func() {
		result, err := f.catalog.CancelTask(callCtx, task.ID)
		resultCh <- struct {
			result generation.CancelTaskResult
			err    error
		}{result: result, err: err}
	}()
	testkit.Eventually(t, 3*time.Second, "cancel delete reached server", func() bool {
		return fake.Count("/v2/video_generation/") > 0
	})
	cancelCall()
	select {
	case got := <-resultCh:
		if !errors.Is(got.err, context.Canceled) || got.result.Task.ID != "" {
			t.Fatalf("caller canceled cancel = %#v err=%v", got.result, got.err)
		}
	case <-waitDeadline(t):
		t.Fatal("cancel did not return after caller cancellation")
	}
	cur, err := f.catalog.GetTask(f.ctx, task.ID)
	if err != nil || cur.Status != generation.TaskStatusQueued || cur.ErrorCode != "" ||
		countRows(t, f, "generation_task_inputs") != 1 {
		t.Fatalf("task after caller cancellation = %#v err=%v inputs=%d", cur, err, countRows(t, f, "generation_task_inputs"))
	}
	fake.ClearFault("/v2/video_generation/")
	confirmed, err := f.catalog.CancelTask(f.ctx, task.ID)
	if err != nil || confirmed.Outcome != generation.CancelOutcomeCancelled ||
		confirmed.Task.Status != generation.TaskStatusCancelled ||
		countRows(t, f, "generation_task_inputs") != 0 ||
		fake.Count("/v2/video_generation/") != 2 {
		t.Fatalf("second cancel = %#v err=%v deletes=%d", confirmed, err, fake.Count("/v2/video_generation/"))
	}
	nodeUnlockedAfterTask(t, f, task.NodeID)
}

func TestUncertainSubmitWithoutRemoteIDConflictsRefreshAndAbandons(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetFault("/v2/video_generation", testkit.MiniMaxFault{
		Status: http.StatusServiceUnavailable, Body: `{"error":{"message":"unavailable"}}`,
	})
	f := newMiniMaxEnv(t, noBackgroundPollOptions())
	provider := createMiniMaxProvider(t, f, "不确定提交", fake.URL(), "uncertain-submit-key")
	input := importTestImage(t, f.assets, "project", "uncertain-input.png", 4, 4)
	task := createProviderAndSubmit(t, f, "project", "video", provider.ID, "MiniMax-H3", "first-frame", "不确定提交", []node.ReferenceSlot{
		{Kind: "independent_asset", AssetID: input.ID, Role: "first_frame"},
	})
	uncertain := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusUncertain
	})
	if uncertain.SubmitEvidence != generation.SubmitEvidenceAmbiguous || uncertain.RemoteTaskID != "" ||
		uncertain.ErrorCode == "" || uncertain.FinishedAt != 0 ||
		countRows(t, f, "generation_task_inputs") != 1 || countRows(t, f, "generation_versions") != 0 ||
		fake.Count("/v2/video_generation") != 1 {
		t.Fatalf("uncertain submit = %#v inputs=%d submits=%d", uncertain,
			countRows(t, f, "generation_task_inputs"), fake.Count("/v2/video_generation"))
	}
	if _, err := f.catalog.RefreshTask(f.ctx, task.ID); !errors.Is(err, generation.ErrTaskStateConflict) {
		t.Fatalf("refresh uncertain without locator = %v, want task_state_conflict", err)
	}
	nodeConfigLocked(t, f, task.NodeID)
	abandoned, err := f.catalog.AbandonTask(f.ctx, task.ID)
	if err != nil || abandoned.Status != generation.TaskStatusAbandoned ||
		countRows(t, f, "generation_task_inputs") != 0 || countRows(t, f, "generation_versions") != 0 {
		t.Fatalf("abandon ambiguous = %#v err=%v", abandoned, err)
	}
	nodeUnlockedAfterTask(t, f, task.NodeID)
}

func TestAbandonCancelsInFlightDownloadAndAllowsSameNodeResubmit(t *testing.T) {
	t.Parallel()
	output := cachedTestMP4(t)
	downloadEntered, downloadCanceled := make(chan struct{}), make(chan struct{})
	var downloadCalls, remoteSeq atomic.Int64
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v2/video_generation":
			id := fmt.Sprintf("resubmit-remote-%d", remoteSeq.Add(1))
			_, _ = fmt.Fprintf(w, `{"task_id":%q}`, id)
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v2/query/video_generation/"):
			id := strings.TrimPrefix(r.URL.Path, "/v2/query/video_generation/")
			_, _ = fmt.Fprintf(w, `{"task_id":%q,"status":"succeeded","content":{"url":%q}}`, id, srv.URL+"/media/"+id+".mp4")
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/media/"):
			if downloadCalls.Add(1) == 1 {
				close(downloadEntered)
				<-r.Context().Done()
				close(downloadCanceled)
				return
			}
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(output)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	f := newMiniMaxEnv(t, noBackgroundPollOptions())
	provider := createMiniMaxProvider(t, f, "放弃重提", srv.URL, "abandon-resubmit-key")
	task := createProviderAndSubmit(t, f, "project", "video", provider.ID, "MiniMax-H3", "text-to-video", "放弃重提", nil)
	waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusQueued && s.RemoteTaskID != ""
	})
	refreshed, err := f.catalog.RefreshTask(f.ctx, task.ID)
	if err != nil || refreshed.Status != generation.TaskStatusArchiving {
		t.Fatalf("first refresh = %#v err=%v", refreshed, err)
	}
	select {
	case <-downloadEntered:
	case <-waitDeadline(t):
		t.Fatal("first download did not start")
	}
	abandoned, err := f.catalog.AbandonTask(f.ctx, task.ID)
	if err != nil || abandoned.Status != generation.TaskStatusAbandoned || abandoned.FinishedAt == 0 {
		t.Fatalf("abandon = %#v err=%v", abandoned, err)
	}
	select {
	case <-downloadCanceled:
	case <-waitDeadline(t):
		t.Fatal("in-flight download did not observe abandon cancellation")
	}
	second, err := f.nodes.SubmitNodeTask(f.ctx, task.NodeID)
	if err != nil {
		t.Fatalf("resubmit same node after abandon = %v", err)
	}
	queuedSecond := waitForTask(t, f.catalog, second.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusQueued && s.RemoteTaskID != "" && s.ID != task.ID
	})
	refreshedSecond, err := f.catalog.RefreshTask(f.ctx, second.ID)
	if err != nil || refreshedSecond.Status != generation.TaskStatusArchiving {
		t.Fatalf("second refresh = %#v err=%v", refreshedSecond, err)
	}
	finished := waitForTask(t, f.catalog, second.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded
	})
	old, err := f.catalog.GetTask(f.ctx, task.ID)
	if err != nil || old.Status != generation.TaskStatusAbandoned || old.OutputAssetID != "" ||
		old.RemoteTaskID == "" || old.RemoteTaskID == finished.RemoteTaskID ||
		finished.OutputAssetID == "" || finished.RemoteTaskID != queuedSecond.RemoteTaskID ||
		countRows(t, f, "generation_versions") != 1 || countRows(t, f, "project_assets") != 1 ||
		countRows(t, f, "generation_task_inputs") != 0 {
		t.Fatalf("old=%#v finished=%#v versions=%d assets=%d inputs=%d", old, finished,
			countRows(t, f, "generation_versions"), countRows(t, f, "project_assets"), countRows(t, f, "generation_task_inputs"))
	}
	detail, err := f.nodes.GetNode(f.ctx, task.NodeID)
	if err != nil || detail.CurrentAssetID != finished.OutputAssetID {
		t.Fatalf("node detail = %#v err=%v", detail, err)
	}
}
