package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/locales"
)

func TestQuitConfirmationStatesActiveCountAndConsequence(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		locale, title, message string
		buttons                []string
		count                  int
	}{
		{
			locale: "zh-Hans", title: "确认退出 Kurobako", count: 3,
			message: "当前仍有 3 个进行中的任务，退出后将中断本地未发出的排队任务，已发往远端的任务会在下次启动时继续接回",
			buttons: []string{"取消", "确认退出"},
		},
		{
			locale: "en", title: "Quit Kurobako?", count: 1,
			message: "There is 1 task still in progress. Quitting will interrupt unsent locally queued tasks, while tasks already sent remotely will resume on the next launch.",
			buttons: []string{"Cancel", "Quit"},
		},
		{
			locale: "en", title: "Quit Kurobako?", count: 3,
			message: "There are 3 tasks still in progress. Quitting will interrupt unsent locally queued tasks, while tasks already sent remotely will resume on the next launch.",
			buttons: []string{"Cancel", "Quit"},
		},
	} {
		spec := quitConfirmation(locales.In(tc.locale), tc.count)
		if spec.Title != tc.title || spec.Message != tc.message || !slices.Equal(spec.Buttons, tc.buttons) {
			t.Fatalf("quitConfirmation(%q, %d) = (%q, %q, %q), want (%q, %q, %q)", tc.locale, tc.count, spec.Title, spec.Message, spec.Buttons, tc.title, tc.message, tc.buttons)
		}
	}
}

func TestAssembledServicesSubmitTaskAndArchive(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t, withFastEngine)
	proj := must(s.projects.CreateProject(ctx, "装配任务"))(t)
	nodeView := must(s.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
	provider := createMediaProvider(t, s, "装配账号")
	saveConfig(t, s, nodeView.Node.ID, provider.ID, "image-01", generation.NodeKindImage, "text-to-image", "装配提交", nil)

	rec := testkit.NewChangeRecorder(t, s.changes)
	task := must(s.nodes.SubmitNodeTask(ctx, nodeView.Node.ID))(t)
	if task.Status != generation.TaskStatusPending || task.SubmitEvidence != generation.SubmitEvidenceNotSent ||
		task.CancelCapability != generation.CancelCapabilityNone || task.ProtectedMode ||
		!slices.Equal(task.AllowedActions, []generation.TaskAllowedAction{generation.TaskActionWithdraw}) {
		t.Fatalf("submitted task = %#v", task)
	}
	finished := waitTask(t, s.catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded
	})
	if finished.SubmitEvidence != generation.SubmitEvidenceAccepted || finished.OutputAssetID == "" ||
		finished.FinishedAt == 0 || len(finished.AllowedActions) != 0 || len(finished.ErrorParams) != 0 {
		t.Fatalf("completed task = %#v", finished)
	}
	got, err := (generationAPI{service: s.catalog}).GetTask(ctx, task.ID)
	if err != nil || got.Status != generation.TaskStatusSucceeded || got.OutputAssetID != finished.OutputAssetID {
		t.Fatalf("generationAPI.GetTask = %#v, %v", got, err)
	}
	listed, err := (generationAPI{service: s.catalog}).ListProjectTasks(ctx, proj.ID)
	if err != nil || len(listed) != 1 || listed[0].ID != task.ID || listed[0].AllowedActions == nil || listed[0].ErrorParams == nil {
		t.Fatalf("ListProjectTasks = %#v, %v", listed, err)
	}
	rows := must(s.store.Query(ctx, "SELECT execution_snapshot_json FROM generation_tasks WHERE id=?", task.ID))(t)
	if len(rows.Values) != 1 {
		t.Fatalf("snapshot rows = %d", len(rows.Values))
	}
	raw, _ := rows.Values[0][0].(string)
	var snapshot generation.ExecutionSnapshot
	if err := json.Unmarshal([]byte(raw), &snapshot); err != nil {
		t.Fatalf("snapshot json = %s: %v", raw, err)
	}
	if snapshot.Version != 1 || snapshot.Binding != generation.ModelBinding("minimax", "image-01").String() ||
		snapshot.EffectiveBaseURL != provider.EffectiveBaseURL || snapshot.ModelID != "image-01" ||
		snapshot.NodeKind != generation.NodeKindImage || snapshot.InputMode != "text-to-image" ||
		snapshot.CancelCapability != generation.CancelCapabilityNone {
		t.Fatalf("snapshot = %#v", snapshot)
	}
	if len(snapshot.Prompt) != 1 || snapshot.Params["aspect_ratio"] == "" {
		t.Fatalf("snapshot params/prompt = %#v / %#v", snapshot.Params, snapshot.Prompt)
	}
	if testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM generation_versions WHERE task_id=?", task.ID) != 1 ||
		testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", task.ID) != 0 {
		t.Fatal("assembled archive did not persist version or clean frozen inputs")
	}
	if nodeDetail := must(s.nodes.GetNode(ctx, nodeView.Node.ID))(t); nodeDetail.CurrentAssetID != finished.OutputAssetID || nodeDetail.SelectedVersionID == "" {
		t.Fatalf("archived node = %#v", nodeDetail)
	}
	rec.WaitFor(t, 2*time.Second, "task updated event", func(change platform.Change) bool {
		return change.Resource == platform.TaskResource && change.ID == task.ID && change.Kind == "updated"
	})
	rec.WaitFor(t, 2*time.Second, "provider tasks_changed event", func(change platform.Change) bool {
		return change.Resource == platform.ProviderResource && change.ID == provider.ID && change.Kind == "tasks_changed"
	})
}

func TestAssembledConfigValidationBlocksSubmitAndContinuesAfterFix(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t, withFastEngine)
	proj := must(s.projects.CreateProject(ctx, "装配校验"))(t)
	nodeView := must(s.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
	provider := createMediaProvider(t, s, "装配校验账号")
	saveConfig(t, s, nodeView.Node.ID, provider.ID, "image-01", generation.NodeKindImage, "text-to-image", "", nil)
	rec := testkit.NewChangeRecorder(t, s.changes)
	if _, err := s.nodes.SubmitNodeTask(ctx, nodeView.Node.ID); err == nil {
		t.Fatal("blank prompt submit unexpectedly succeeded")
	} else {
		appErr, ok := platform.AsAppError(err)
		if !ok || appErr.Code != "config_validation_failed" || len(appErr.Issues) == 0 ||
			appErr.Issues[0].Code != "prompt_required" {
			t.Fatalf("blank prompt err = %v", err)
		}
	}
	if testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM generation_tasks") != 0 {
		t.Fatal("rejected submit created task rows")
	}
	if events := rec.Snapshot(); len(events) != 0 {
		t.Fatalf("rejected submit published events: %#v", events)
	}
	saveConfig(t, s, nodeView.Node.ID, provider.ID, "image-01", generation.NodeKindImage, "text-to-image", "修正提示词", nil)
	task, err := s.nodes.SubmitNodeTask(ctx, nodeView.Node.ID)
	if err != nil {
		t.Fatalf("submit after fix: %v", err)
	}
	finished := waitTask(t, s.catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded
	})
	if finished.OutputAssetID == "" || testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM generation_versions WHERE task_id=?", task.ID) != 1 {
		t.Fatalf("submit after fix = %#v", finished)
	}
}

func TestAssembledServicesEnforceTaskAndLockWiring(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetInitialV2Status("queued")
	s := openAppServices(t, withFastEngine)
	proj := must(s.projects.CreateProject(ctx, "装配锁项目"))(t)
	source := must(s.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
	target := must(s.projects.CreateCanvasNode(ctx, proj.ID, "video", 240, 0))(t)
	in := mustImportPNG(t, s, proj.ID, "locked.png", 6, 4, 1)
	rep := mustImportPNG(t, s, proj.ID, "rep.png", 6, 4, 2)
	must(s.nodes.SetNodeContent(ctx, source.Node.ID, in.ID))(t)
	mustOK(t, s.nodes.AddNodeReference(ctx, source.Node.ID, target.Node.ID))

	prov := createMediaProviderAtURL(t, s, "装配锁账号", fake.URL())
	model := s.catalog.ResolveModelForNode(ctx, prov.ID, "MiniMax-H3", generation.NodeKindVideo)
	config := must(s.nodes.GetNodeConfig(ctx, target.Node.ID))(t)
	config.ProviderID, config.ModelID, config.InputMode = prov.ID, "MiniMax-H3", "first-frame"
	config.Prompt = generation.PromptTokensFromText("装配锁")
	config.Params = generation.DefaultParamValues(model.Capabilities, "first-frame")
	config.References = []node.ReferenceSlot{{Kind: "node_reference", SourceNodeID: source.Node.ID, Role: "first_frame"}}
	savedConfig := must(s.nodes.SaveNodeConfig(ctx, target.Node.ID, config))(t)
	task := must(s.nodes.SubmitNodeTask(ctx, target.Node.ID))(t)
	waitTask(t, s.catalog, task.ID, func(st generation.TaskSummary) bool {
		return st.Status == generation.TaskStatusQueued && st.RemoteTaskID != ""
	})

	if err := s.projects.DeleteProject(ctx, proj.ID); !errors.Is(err, project.ErrProjectHasActiveTasks) {
		t.Fatalf("project deletion during task = %v", err)
	}
	if err := s.catalog.DeleteProvider(ctx, prov.ID); !errors.Is(err, generation.ErrProviderLocked) {
		t.Fatalf("provider deletion during task = %v", err)
	}
	if _, err := s.catalog.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: prov.ID, Name: prov.Name, SiteID: "", BaseURL: "https://example.com",
		APIKeyMode: generation.UpdateAPIKeyModeKeep, Models: allMiniMaxAssemblyModels(),
	}); !errors.Is(err, generation.ErrProviderLocked) {
		t.Fatalf("endpoint change during task = %v", err)
	}
	if _, err := s.nodes.SaveNodeConfig(ctx, target.Node.ID, savedConfig); !errors.Is(err, generation.ErrNodeLocked) {
		t.Fatalf("config save during task = %v", err)
	}
	if res := must(s.assets.DeleteProjectAsset(ctx, in.ID, nil, false))(t); res.Deleted || res.BlockedTier != asset.UsageTierBlocking || res.Usages[0].Kind != "generation_task_input" {
		t.Fatalf("frozen asset delete = %#v", res)
	}
	mustOK(t, s.nodes.RemoveNodeReference(ctx, source.Node.ID, target.Node.ID))
	must(s.nodes.SetNodeContent(ctx, source.Node.ID, rep.ID))(t)
	if del := must(s.assets.DeleteProjectAsset(ctx, in.ID, nil, false))(t); del.Deleted || del.BlockedTier != asset.UsageTierBlocking || del.Usages[0].Kind != "generation_task_input" {
		t.Fatalf("frozen asset delete after wire removal = %#v", del)
	}
	if testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", task.ID) != 1 {
		t.Fatal("wire removal mutated frozen task inputs")
	}
	abandoned := must(s.catalog.AbandonTask(ctx, task.ID))(t)
	if abandoned.Status != generation.TaskStatusAbandoned {
		t.Fatalf("abandon = %#v", abandoned)
	}
	if testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", task.ID) != 0 {
		t.Fatal("abandon retained frozen inputs")
	}
	saveConfig(t, s, target.Node.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "解锁", []node.ReferenceSlot{})
	mustOK(t, s.assets.DeleteAsset(ctx, in.ID))
	mustOK(t, s.catalog.DeleteProvider(ctx, prov.ID))
	mustOK(t, s.projects.DeleteProject(ctx, proj.ID))
	testkit.AssertForeignKeys(t, s.store)
}

func TestAssemblyShutdownCancelsBlockedWorkerAndKeepsIntermediateState(t *testing.T) {
	t.Parallel()
	if runAssemblyChild(t, "TestAssemblyShutdownCancelsBlockedWorkerAndKeepsIntermediateState") {
		return
	}
	entered, canceled := make(chan struct{}, 1), make(chan struct{})
	emergency := make(chan struct{})
	var enterOnce, cancelOnce, emergentOnce sync.Once
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/image_generation" {
			http.NotFound(w, r)
			return
		}
		_, _ = io.Copy(io.Discard, r.Body)
		enterOnce.Do(func() {
			select {
			case entered <- struct{}{}:
			default:
			}
		})
		select {
		case <-r.Context().Done():
		case <-emergency:
		}
		cancelOnce.Do(func() { close(canceled) })
	}))
	t.Cleanup(func() {
		emergentOnce.Do(func() { close(emergency) })
		srv.Close()
	})
	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "kurobako.db")
	s := openAppServicesAt(t, dataDir, dbPath, withFastEngine)
	prov := createMediaProviderAtURL(t, s, "关闭账号", srv.URL)
	ctx := context.Background()
	proj := must(s.projects.CreateProject(ctx, "关闭项目"))(t)
	nodeView := must(s.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
	input := mustImportPNG(t, s, proj.ID, "shutdown-in.png", 6, 4, 10)
	saveConfig(t, s, nodeView.Node.ID, prov.ID, "image-01", generation.NodeKindImage, "reference", "关闭等待",
		[]node.ReferenceSlot{{Kind: "independent_asset", AssetID: input.ID, Role: "reference"}})
	app := &desktop{}
	app.configure(s)
	task, err := s.nodes.SubmitNodeTask(ctx, nodeView.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("worker did not reach blocked submit")
	}
	shutCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	if err := app.shutdown(shutCtx); err != nil {
		t.Fatal(err)
	}
	select {
	case <-canceled:
	case <-time.After(2 * time.Second):
		t.Fatal("worker did not observe shutdown cancellation")
	}

	reopened := testkit.OpenStoreAt(t, dbPath)
	rows, err := reopened.Query(ctx, "SELECT status,submit_evidence,remote_task_id FROM generation_tasks WHERE id=?", task.ID)
	if err != nil || len(rows.Values) != 1 || rows.Values[0][0] != "submitting" ||
		rows.Values[0][1] != string(generation.SubmitEvidenceAmbiguous) || rows.Values[0][2] != "" {
		t.Fatalf("persisted intermediate task = %#v, %v", rows.Values, err)
	}
	if testkit.RowCount(t, reopened, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", task.ID) != 1 ||
		testkit.RowCount(t, reopened, "SELECT COUNT(*) FROM generation_versions WHERE task_id=?", task.ID) != 0 {
		t.Fatal("unexpected frozen inputs or versions after shutdown")
	}
	if _, err := reopened.Query(ctx, "SELECT 1"); err != nil {
		t.Fatal(err)
	}
	testkit.AssertForeignKeys(t, reopened)
}

func TestAssembledArchiveFailureRollsBackAndResumes(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("media_archive_rollback_to_uncertain", func(t *testing.T) {
		t.Parallel()
		fake := testkit.NewMiniMaxFakeServer(t)
		fake.SetInitialV2Status("succeeded")
		fake.SetMediaBytes(nil, nil, cachedAssemblyMP4(t))
		s := openAppServices(t, withFastEngine)
		proj := must(s.projects.CreateProject(ctx, "媒体归档失败"))(t)
		nodeView := must(s.projects.CreateCanvasNode(ctx, proj.ID, "video", 0, 0))(t)
		prov := createMediaProviderAtURL(t, s, "媒体归档账号", fake.URL())
		saveConfig(t, s, nodeView.Node.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "归档", nil)
		rec := testkit.NewChangeRecorder(t, s.changes)
		mustExec(t, s.store, sqlite.Statement{
			SQL: `CREATE TRIGGER reject_media_archive BEFORE UPDATE OF status ON generation_tasks WHEN NEW.status='succeeded' BEGIN SELECT RAISE(ABORT,'reject media archive'); END`,
		})
		task := must(s.nodes.SubmitNodeTask(ctx, nodeView.Node.ID))(t)
		uncertain := waitTask(t, s.catalog, task.ID, func(summary generation.TaskSummary) bool {
			return summary.Status == generation.TaskStatusUncertain
		})
		if uncertain.RemoteTaskID == "" || uncertain.ErrorCode == "" ||
			testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM generation_versions") != 0 ||
			len(managedFiles(t, s.media.Root())) != 0 || fake.Count("/v2/video_generation") != 1 {
			t.Fatalf("failed media archive = %#v files=%v submits=%d", uncertain, managedFiles(t, s.media.Root()), fake.Count("/v2/video_generation"))
		}
		for _, ch := range rec.Snapshot() {
			if ch.Resource == platform.AssetResource {
				t.Fatalf("failed media archive published asset change: %#v", ch)
			}
		}
		mustExec(t, s.store, sqlite.Statement{SQL: "DROP TRIGGER reject_media_archive"})
	})

	t.Run("refresh_recovery", func(t *testing.T) {
		t.Parallel()
		fake := testkit.NewMiniMaxFakeServer(t)
		fake.SetInitialV2Status("succeeded")
		fake.SetMediaBytes(nil, nil, cachedAssemblyMP4(t))
		s := openAppServices(t, withFastEngine)
		proj := must(s.projects.CreateProject(ctx, "媒体刷新恢复"))(t)
		nodeView := must(s.projects.CreateCanvasNode(ctx, proj.ID, "video", 0, 0))(t)
		prov := createMediaProviderAtURL(t, s, "媒体刷新账号", fake.URL())
		saveConfig(t, s, nodeView.Node.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "刷新", nil)
		mustExec(t, s.store, sqlite.Statement{
			SQL: `CREATE TEMP TRIGGER reject_refresh_success BEFORE UPDATE OF status ON generation_tasks WHEN NEW.status='succeeded' BEGIN SELECT RAISE(ABORT,'reject refresh'); END`,
		})
		task := must(s.nodes.SubmitNodeTask(ctx, nodeView.Node.ID))(t)
		uncertain := waitTask(t, s.catalog, task.ID, func(summary generation.TaskSummary) bool {
			return summary.Status == generation.TaskStatusUncertain
		})
		if uncertain.RemoteTaskID == "" || fake.Count("/v2/video_generation") != 1 ||
			testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM generation_versions") != 0 ||
			len(managedFiles(t, s.media.Root())) != 0 {
			t.Fatalf("failed initial archive = %#v files=%v submits=%d",
				uncertain, managedFiles(t, s.media.Root()), fake.Count("/v2/video_generation"))
		}
		mustExec(t, s.store, sqlite.Statement{SQL: "DROP TRIGGER reject_refresh_success"})
		refreshed, err := s.catalog.RefreshTask(ctx, task.ID)
		if err != nil || refreshed.Status != generation.TaskStatusArchiving || refreshed.ErrorCode != "" ||
			refreshed.RemoteTaskID != uncertain.RemoteTaskID {
			t.Fatalf("refresh = %#v err=%v", refreshed, err)
		}
		finished := waitTask(t, s.catalog, task.ID, func(summary generation.TaskSummary) bool {
			return summary.Status == generation.TaskStatusSucceeded
		})
		if finished.OutputAssetID == "" || finished.RemoteTaskID != uncertain.RemoteTaskID ||
			testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM generation_versions WHERE task_id=?", task.ID) != 1 ||
			testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", task.ID) != 0 ||
			fake.Count("/v2/video_generation") != 1 || fake.Count("/v2/query/video_generation/") == 0 ||
			len(managedFiles(t, s.media.Root())) != 1 {
			t.Fatalf("recovered = %#v submits=%d queries=%d versions=%d files=%v",
				finished, fake.Count("/v2/video_generation"), fake.Count("/v2/query/video_generation/"),
				testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM generation_versions"), managedFiles(t, s.media.Root()))
		}
		detail := must(s.nodes.GetNode(ctx, nodeView.Node.ID))(t)
		if detail.CurrentAssetID != finished.OutputAssetID || detail.SelectedVersionID == "" {
			t.Fatalf("node detail = %#v", detail)
		}
	})
}

func TestAssembleAppServicesErrorPaths(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	if _, err := assembleAppServices(ctx, appServiceOptions{}); err == nil {
		t.Fatal("expected error for empty options")
	}
	dir := t.TempDir()
	wantErr := errors.New("register fail")
	if _, err := assembleAppServices(ctx, appServiceOptions{
		DataDir: dir, DBPath: filepath.Join(dir, "k.db"),
		RegisterRegistry: func(*generation.Registry) error { return wantErr },
	}); !errors.Is(err, wantErr) {
		t.Fatalf("RegisterRegistry error = %v, want %v", err, wantErr)
	}
}

var (
	assemblyMP4Once sync.Once
	assemblyMP4Data []byte
	assemblyMP4Err  error
)

func TestQuitCancelDoesNotPauseScheduler(t *testing.T) {
	t.Parallel()
	if runAssemblyChild(t, "TestQuitCancelDoesNotPauseScheduler") {
		return
	}
	ctx := context.Background()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetInitialV2Status("queued")
	s := openAppServices(t, withFastEngine)
	app := &desktop{}
	app.configure(s)
	t.Cleanup(func() { _ = app.shutdown(context.Background()) })

	proj := must(s.projects.CreateProject(ctx, "退出取消"))(t)
	prov := createMediaProviderAtURL(t, s, "退出取消账号", fake.URL())
	first := must(s.projects.CreateCanvasNode(ctx, proj.ID, "video", 0, 0))(t)
	saveConfig(t, s, first.Node.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "取消确认期间的任务", nil)
	t1 := must(s.nodes.SubmitNodeTask(ctx, first.Node.ID))(t)
	waitTask(t, s.catalog, t1.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusQueued && summary.RemoteTaskID != ""
	})

	confirmedCount := -1
	app.confirmQuit = func(active int) (bool, error) {
		confirmedCount = active
		return false, nil
	}
	if quitting, err := app.attemptQuit(ctx, false); quitting || err != nil || confirmedCount != 1 || app.quitPending || app.allowQuit {
		t.Fatalf("canceled quit = (%v, %v), count=%d pending=%v allow=%v", quitting, err, confirmedCount, app.quitPending, app.allowQuit)
	}
	second := must(s.projects.CreateCanvasNode(ctx, proj.ID, "video", 240, 0))(t)
	saveConfig(t, s, second.Node.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "取消确认后仍需派发", nil)
	t2 := must(s.nodes.SubmitNodeTask(ctx, second.Node.ID))(t)
	waitTask(t, s.catalog, t2.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusQueued && summary.RemoteTaskID != ""
	})
}

func TestQuitConfirmationDelayDoesNotConsumeFinalizeBudget(t *testing.T) {
	t.Parallel()
	if runAssemblyChild(t, "TestQuitConfirmationDelayDoesNotConsumeFinalizeBudget") {
		return
	}
	ctx := context.Background()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetInitialV2Status("queued")
	s := openAppServices(t, withFastEngine)
	app := &desktop{}
	app.configure(s)
	const budget = 250 * time.Millisecond
	app.quitFinalizeTimeout = budget
	proj := must(s.projects.CreateProject(ctx, "确认耗时"))(t)
	prov := createMediaProviderAtURL(t, s, "确认耗时账号", fake.URL())
	node := must(s.projects.CreateCanvasNode(ctx, proj.ID, "video", 0, 0))(t)
	saveConfig(t, s, node.Node.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "确认耗时任务", nil)
	task := must(s.nodes.SubmitNodeTask(ctx, node.Node.ID))(t)
	waitTask(t, s.catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusQueued && summary.RemoteTaskID != ""
	})

	var (
		saveCtxErr   error
		saveDeadline time.Duration
	)
	app.coordinator = platform.NewQuitCoordinator(s.store, s.changes, func(saveCtx context.Context) error {
		saveCtxErr = saveCtx.Err()
		if deadline, ok := saveCtx.Deadline(); ok {
			saveDeadline = time.Until(deadline)
		}
		return errors.New("probe save failed")
	}, s.catalog, s.media)
	app.confirmQuit = func(int) (bool, error) {
		timer := time.NewTimer(budget + 150*time.Millisecond)
		defer timer.Stop()
		<-timer.C
		return true, nil
	}
	quitting, err := app.attemptQuit(ctx, false)
	if quitting || !errors.Is(err, platform.ErrQuitSaveFailed) {
		t.Fatalf("probe quit = (%v, %v)", quitting, err)
	}
	if saveCtxErr != nil || saveDeadline < budget/2 {
		t.Fatalf("save context err=%v remaining=%v, want remaining > %v", saveCtxErr, saveDeadline, budget/2)
	}
	if app.quitPending || app.allowQuit {
		t.Fatalf("quit state after failed save = pending=%v allow=%v", app.quitPending, app.allowQuit)
	}
}

func TestQuitDoesNotConfirmForOnlyUncertainTasks(t *testing.T) {
	t.Parallel()
	if runAssemblyChild(t, "TestQuitDoesNotConfirmForOnlyUncertainTasks") {
		return
	}
	ctx := context.Background()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetFault("/v2/video_generation", testkit.MiniMaxFault{
		Status: http.StatusServiceUnavailable, Body: `{"error":{"message":"unavailable"}}`,
	})
	s := openAppServices(t, withFastEngine)
	app := &desktop{}
	app.configure(s)
	proj := must(s.projects.CreateProject(ctx, "待确认退出"))(t)
	prov := createMediaProviderAtURL(t, s, "待确认账号", fake.URL())
	node := must(s.projects.CreateCanvasNode(ctx, proj.ID, "video", 0, 0))(t)
	saveConfig(t, s, node.Node.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "待确认任务", nil)
	task := must(s.nodes.SubmitNodeTask(ctx, node.Node.ID))(t)
	uncertain := waitTask(t, s.catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusUncertain
	})
	if uncertain.RemoteTaskID != "" {
		t.Fatalf("uncertain task has remote id %q", uncertain.RemoteTaskID)
	}
	if count, err := s.catalog.ActiveLocalTaskCount(ctx); err != nil || count != 0 {
		t.Fatalf("ActiveLocalTaskCount = %d, %v", count, err)
	}
	confirmCalls := 0
	app.confirmQuit = func(int) (bool, error) {
		confirmCalls++
		return false, nil
	}
	if quitting, err := app.attemptQuit(ctx, false); err != nil || !quitting || confirmCalls != 0 || app.quitPending || !app.allowQuit {
		t.Fatalf("uncertain-only quit = (%v, %v), confirms=%d", quitting, err, confirmCalls)
	}
}

func TestQuitSaveFailureResumesSchedulerAndRestartRecoversRemoteTask(t *testing.T) {
	t.Parallel()
	if runAssemblyChild(t, "TestQuitSaveFailureResumesSchedulerAndRestartRecoversRemoteTask") {
		return
	}
	ctx := context.Background()
	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "kurobako.db")
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetInitialV2Status("queued")
	fake.SetMediaBytes(nil, nil, cachedAssemblyMP4(t))
	s := openAppServicesAt(t, dataDir, dbPath, withFastEngine)
	app := &desktop{}
	app.configure(s)

	proj := must(s.projects.CreateProject(ctx, "保存失败恢复"))(t)
	prov := createMediaProviderAtURL(t, s, "保存失败账号", fake.URL())
	first := must(s.projects.CreateCanvasNode(ctx, proj.ID, "video", 0, 0))(t)
	saveConfig(t, s, first.Node.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "退出恢复任务", nil)
	t1 := must(s.nodes.SubmitNodeTask(ctx, first.Node.ID))(t)
	waitTask(t, s.catalog, t1.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusQueued && summary.RemoteTaskID != ""
	})

	confirmCalls := 0
	pausedDuringSave := false
	app.confirmQuit = func(int) (bool, error) {
		confirmCalls++
		return true, nil
	}
	app.coordinator = platform.NewQuitCoordinator(s.store, s.changes, func(saveCtx context.Context) error {
		_, _, submitErr := s.catalog.SubmitTask(saveCtx, generation.TaskSubmission{
			ProjectID: proj.ID, NodeID: first.Node.ID, NodeKind: generation.NodeKindVideo,
			ProviderID: prov.ID, ModelID: "MiniMax-H3", InputMode: "text-to-video",
		})
		pausedDuringSave = errors.Is(submitErr, generation.ErrTaskEnginePaused)
		return errors.New("flush pending failed")
	}, s.catalog, s.media)
	if quitting, err := app.attemptQuit(ctx, false); quitting || !errors.Is(err, platform.ErrQuitSaveFailed) ||
		!pausedDuringSave || confirmCalls != 1 || app.quitPending || app.allowQuit {
		t.Fatalf("save failure quit = (%v, %v) paused=%v confirms=%d", quitting, err, pausedDuringSave, confirmCalls)
	}
	if _, err := s.projects.CreateProject(ctx, "恢复后写入"); err != nil {
		t.Fatalf("database not writable after save failure: %v", err)
	}
	second := must(s.projects.CreateCanvasNode(ctx, proj.ID, "video", 240, 0))(t)
	saveConfig(t, s, second.Node.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "恢复后继续派发", nil)
	t2 := must(s.nodes.SubmitNodeTask(ctx, second.Node.ID))(t)
	waitTask(t, s.catalog, t2.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusQueued && summary.RemoteTaskID != ""
	})

	submitsBeforeRestart := fake.Count("/v2/video_generation")
	if err := closeAssembledServices(s); err != nil {
		t.Fatal(err)
	}
	fake.CompleteQueued()
	restarted := openAppServicesAt(t, dataDir, dbPath, withFastEngine)
	r1 := waitTask(t, restarted.catalog, t1.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded
	})
	r2 := waitTask(t, restarted.catalog, t2.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded
	})
	if r1.OutputAssetID == "" || r2.OutputAssetID == "" ||
		r1.RemoteTaskID == "" || r2.RemoteTaskID == "" ||
		fake.Count("/v2/video_generation") != submitsBeforeRestart ||
		fake.Count("/v2/query/video_generation/") == 0 {
		t.Fatalf("recovered tasks = %#v / %#v submits=%d queries=%d",
			r1, r2, fake.Count("/v2/video_generation"), fake.Count("/v2/query/video_generation/"))
	}
	if detail := must(restarted.nodes.GetNode(ctx, first.Node.ID))(t); detail.CurrentAssetID != r1.OutputAssetID {
		t.Fatalf("recovered node = %#v", detail)
	}
	saveConfig(t, restarted, first.Node.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "恢复后已解锁", nil)
}

func cachedAssemblyMP4(t *testing.T) []byte {
	t.Helper()
	assemblyMP4Once.Do(func() {
		dir, err := os.MkdirTemp("", "kurobako-assembly-mp4-*")
		if err != nil {
			assemblyMP4Err = err
			return
		}
		defer os.RemoveAll(dir)
		path := filepath.Join(dir, "sample.mp4")
		if out, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=size=16x16:rate=10", "-t", "0.2", "-c:v", "mpeg4", path).CombinedOutput(); err != nil {
			assemblyMP4Err = fmt.Errorf("ffmpeg: %v %s", err, out)
			return
		}
		assemblyMP4Data, assemblyMP4Err = os.ReadFile(path)
	})
	if assemblyMP4Err != nil {
		t.Fatalf("cached assembly mp4: %v", assemblyMP4Err)
	}
	return assemblyMP4Data
}
