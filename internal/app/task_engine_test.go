package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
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
)

func TestAssembledServicesSubmitTaskAndArchive(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t, withFastEngine)
	proj := must(s.Projects.CreateProject(ctx, "装配任务"))(t)
	nodeView := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
	provider := createMediaProvider(t, s, "装配账号")
	saveConfig(t, s, nodeView.Node.ID, provider.ID, "image-01", generation.NodeKindImage, "text-to-image", "装配提交", nil)

	rec := testkit.NewChangeRecorder(t, s.Changes)
	task := must(s.Nodes.SubmitNodeTask(ctx, nodeView.Node.ID))(t)
	if task.Status != generation.TaskStatusPending || task.SubmitEvidence != generation.SubmitEvidenceNotSent ||
		task.CancelCapability != generation.CancelCapabilityNone || task.ProtectedMode ||
		!slices.Equal(task.AllowedActions, []generation.TaskAllowedAction{generation.TaskActionWithdraw}) {
		t.Fatalf("submitted task = %#v", task)
	}
	finished := waitTask(t, s.Catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded
	})
	if finished.SubmitEvidence != generation.SubmitEvidenceAccepted || finished.OutputAssetID == "" ||
		finished.FinishedAt == 0 || len(finished.AllowedActions) != 0 || len(finished.ErrorParams) != 0 {
		t.Fatalf("completed task = %#v", finished)
	}
	got, err := s.Catalog.GetTask(ctx, task.ID)
	if err != nil || got.Status != generation.TaskStatusSucceeded || got.OutputAssetID != finished.OutputAssetID {
		t.Fatalf("Catalog.GetTask = %#v, %v", got, err)
	}
	snap, err := s.Catalog.GetProjectTasksSnapshot(ctx, proj.ID, 10)
	if err != nil || len(snap.ListTasks) != 1 || snap.ListTasks[0].ID != task.ID ||
		snap.ListTasks[0].AllowedActions == nil || snap.ListTasks[0].ErrorParams == nil {
		t.Fatalf("GetProjectTasksSnapshot = %#v, %v", snap, err)
	}
	rows := must(s.Store.Query(ctx, "SELECT execution_snapshot_json FROM generation_tasks WHERE id=?", task.ID))(t)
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
	if testkit.RowCount(t, s.Store, "SELECT COUNT(*) FROM generation_versions WHERE task_id=?", task.ID) != 1 ||
		testkit.RowCount(t, s.Store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", task.ID) != 0 {
		t.Fatal("assembled archive did not persist version or clean frozen inputs")
	}
	if nodeDetail := must(s.Nodes.GetNode(ctx, nodeView.Node.ID))(t); nodeDetail.CurrentAssetID != finished.OutputAssetID || nodeDetail.SelectedVersionID == "" {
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
	proj := must(s.Projects.CreateProject(ctx, "装配校验"))(t)
	nodeView := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
	provider := createMediaProvider(t, s, "装配校验账号")
	saveConfig(t, s, nodeView.Node.ID, provider.ID, "image-01", generation.NodeKindImage, "text-to-image", "", nil)
	rec := testkit.NewChangeRecorder(t, s.Changes)
	if _, err := s.Nodes.SubmitNodeTask(ctx, nodeView.Node.ID); err == nil {
		t.Fatal("blank prompt submit unexpectedly succeeded")
	} else {
		appErr, ok := platform.AsAppError(err)
		if !ok || appErr.Code != "config_validation_failed" || len(appErr.Issues) == 0 ||
			appErr.Issues[0].Code != "prompt_required" {
			t.Fatalf("blank prompt err = %v", err)
		}
	}
	if testkit.RowCount(t, s.Store, "SELECT COUNT(*) FROM generation_tasks") != 0 {
		t.Fatal("rejected submit created task rows")
	}
	if events := rec.Snapshot(); len(events) != 0 {
		t.Fatalf("rejected submit published events: %#v", events)
	}
	saveConfig(t, s, nodeView.Node.ID, provider.ID, "image-01", generation.NodeKindImage, "text-to-image", "修正提示词", nil)
	task, err := s.Nodes.SubmitNodeTask(ctx, nodeView.Node.ID)
	if err != nil {
		t.Fatalf("submit after fix: %v", err)
	}
	finished := waitTask(t, s.Catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded
	})
	if finished.OutputAssetID == "" || testkit.RowCount(t, s.Store, "SELECT COUNT(*) FROM generation_versions WHERE task_id=?", task.ID) != 1 {
		t.Fatalf("submit after fix = %#v", finished)
	}
}

func TestAssembledServicesEnforceTaskAndLockWiring(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetInitialV2Status("queued")
	s := openAppServices(t, withFastEngine)
	proj := must(s.Projects.CreateProject(ctx, "装配锁项目"))(t)
	source := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
	target := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "video", 240, 0))(t)
	in := mustImportPNG(t, s, proj.ID, "locked.png", 6, 4, 1)
	must(s.Nodes.FillEmptyNodeFromAsset(ctx, source.Node.ID, in.ID))(t)
	mustOK(t, s.Nodes.AddNodeReference(ctx, source.Node.ID, target.Node.ID))

	prov := createMediaProviderAtURL(t, s, "装配锁账号", fake.URL())
	model := s.Catalog.ResolveModelForNode(ctx, prov.ID, "MiniMax-H3", generation.NodeKindVideo)
	config := must(s.Nodes.GetNodeConfig(ctx, target.Node.ID))(t)
	config.ProviderID, config.ModelID, config.InputMode = prov.ID, "MiniMax-H3", "first-frame"
	config.Prompt = generation.PromptTokensFromText("装配锁")
	config.Params = generation.DefaultParamValues(model.Capabilities, "first-frame")
	config.References = []node.ReferenceSlot{{Kind: "node_reference", SourceNodeID: source.Node.ID, Role: "first_frame"}}
	savedConfig := must(s.Nodes.SaveNodeConfig(ctx, target.Node.ID, config))(t)
	task := must(s.Nodes.SubmitNodeTask(ctx, target.Node.ID))(t)
	waitTask(t, s.Catalog, task.ID, func(st generation.TaskSummary) bool {
		return st.Status == generation.TaskStatusQueued && st.RemoteTaskID != ""
	})

	if err := s.Projects.DeleteProject(ctx, proj.ID); !errors.Is(err, project.ErrProjectHasActiveTasks) {
		t.Fatalf("project deletion during task = %v", err)
	}
	if err := s.Catalog.DeleteProvider(ctx, prov.ID); !errors.Is(err, generation.ErrProviderLocked) {
		t.Fatalf("provider deletion during task = %v", err)
	}
	if _, err := s.Catalog.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: prov.ID, Name: prov.Name, SiteID: "", BaseURL: "https://example.com",
		APIKeyMode: generation.UpdateAPIKeyModeKeep, Models: allMiniMaxAssemblyModels(),
	}); !errors.Is(err, generation.ErrProviderLocked) {
		t.Fatalf("endpoint change during task = %v", err)
	}
	if _, err := s.Nodes.SaveNodeConfig(ctx, target.Node.ID, savedConfig); !errors.Is(err, generation.ErrNodeLocked) {
		t.Fatalf("config save during task = %v", err)
	}
	if res := must(s.Assets.DeleteProjectAsset(ctx, in.ID, nil, false))(t); res.Deleted || res.BlockedTier != asset.UsageTierBlocking || res.Usages[0].Kind != "generation_task_input" {
		t.Fatalf("frozen asset delete = %#v", res)
	}
	mustOK(t, s.Nodes.RemoveNodeReference(ctx, source.Node.ID, target.Node.ID))
	must(s.Nodes.SetNodeMediaFromFile(ctx, source.Node.ID, testkit.WritePNG(t, "", "rep.png", 6, 4)))(t)
	if del := must(s.Assets.DeleteProjectAsset(ctx, in.ID, nil, false))(t); del.Deleted || del.BlockedTier != asset.UsageTierBlocking || del.Usages[0].Kind != "generation_task_input" {
		t.Fatalf("frozen asset delete after wire removal = %#v", del)
	}
	if testkit.RowCount(t, s.Store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", task.ID) != 1 {
		t.Fatal("wire removal mutated frozen task inputs")
	}
	abandoned := must(s.Catalog.AbandonTask(ctx, task.ID))(t)
	if abandoned.Status != generation.TaskStatusAbandoned {
		t.Fatalf("abandon = %#v", abandoned)
	}
	if testkit.RowCount(t, s.Store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", task.ID) != 0 {
		t.Fatal("abandon retained frozen inputs")
	}
	saveConfig(t, s, target.Node.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "解锁", []node.ReferenceSlot{})
	mustOK(t, s.Assets.DeleteAsset(ctx, in.ID))
	mustOK(t, s.Catalog.DeleteProvider(ctx, prov.ID))
	mustOK(t, s.Projects.DeleteProject(ctx, proj.ID))
	testkit.AssertForeignKeys(t, s.Store)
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
		proj := must(s.Projects.CreateProject(ctx, "媒体归档失败"))(t)
		nodeView := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "video", 0, 0))(t)
		prov := createMediaProviderAtURL(t, s, "媒体归档账号", fake.URL())
		saveConfig(t, s, nodeView.Node.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "归档", nil)
		rec := testkit.NewChangeRecorder(t, s.Changes)
		mustExec(t, s.Store, sqlite.Statement{
			SQL: `CREATE TRIGGER reject_media_archive BEFORE UPDATE OF status ON generation_tasks WHEN NEW.status='succeeded' BEGIN SELECT RAISE(ABORT,'reject media archive'); END`,
		})
		task := must(s.Nodes.SubmitNodeTask(ctx, nodeView.Node.ID))(t)
		uncertain := waitTask(t, s.Catalog, task.ID, func(summary generation.TaskSummary) bool {
			return summary.Status == generation.TaskStatusUncertain
		})
		if uncertain.RemoteTaskID == "" || uncertain.ErrorCode == "" ||
			testkit.RowCount(t, s.Store, "SELECT COUNT(*) FROM generation_versions") != 0 ||
			len(managedFiles(t, s.Media.Root())) != 0 || fake.Count("/v2/video_generation") != 1 {
			t.Fatalf("failed media archive = %#v files=%v submits=%d", uncertain, managedFiles(t, s.Media.Root()), fake.Count("/v2/video_generation"))
		}
		for _, ch := range rec.Snapshot() {
			if ch.Resource == platform.AssetResource {
				t.Fatalf("failed media archive published asset change: %#v", ch)
			}
		}
		mustExec(t, s.Store, sqlite.Statement{SQL: "DROP TRIGGER reject_media_archive"})
	})

	t.Run("refresh_recovery", func(t *testing.T) {
		t.Parallel()
		fake := testkit.NewMiniMaxFakeServer(t)
		fake.SetInitialV2Status("succeeded")
		fake.SetMediaBytes(nil, nil, cachedAssemblyMP4(t))
		s := openAppServices(t, withFastEngine)
		proj := must(s.Projects.CreateProject(ctx, "媒体刷新恢复"))(t)
		nodeView := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "video", 0, 0))(t)
		prov := createMediaProviderAtURL(t, s, "媒体刷新账号", fake.URL())
		saveConfig(t, s, nodeView.Node.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "刷新", nil)
		mustExec(t, s.Store, sqlite.Statement{
			SQL: `CREATE TEMP TRIGGER reject_refresh_success BEFORE UPDATE OF status ON generation_tasks WHEN NEW.status='succeeded' BEGIN SELECT RAISE(ABORT,'reject refresh'); END`,
		})
		task := must(s.Nodes.SubmitNodeTask(ctx, nodeView.Node.ID))(t)
		uncertain := waitTask(t, s.Catalog, task.ID, func(summary generation.TaskSummary) bool {
			return summary.Status == generation.TaskStatusUncertain
		})
		if uncertain.RemoteTaskID == "" || fake.Count("/v2/video_generation") != 1 ||
			testkit.RowCount(t, s.Store, "SELECT COUNT(*) FROM generation_versions") != 0 ||
			len(managedFiles(t, s.Media.Root())) != 0 {
			t.Fatalf("failed initial archive = %#v files=%v submits=%d",
				uncertain, managedFiles(t, s.Media.Root()), fake.Count("/v2/video_generation"))
		}
		mustExec(t, s.Store, sqlite.Statement{SQL: "DROP TRIGGER reject_refresh_success"})
		refreshed, err := s.Catalog.RefreshTask(ctx, task.ID)
		if err != nil || refreshed.Status != generation.TaskStatusArchiving || refreshed.ErrorCode != "" ||
			refreshed.RemoteTaskID != uncertain.RemoteTaskID {
			t.Fatalf("refresh = %#v err=%v", refreshed, err)
		}
		finished := waitTask(t, s.Catalog, task.ID, func(summary generation.TaskSummary) bool {
			return summary.Status == generation.TaskStatusSucceeded
		})
		if finished.OutputAssetID == "" || finished.RemoteTaskID != uncertain.RemoteTaskID ||
			testkit.RowCount(t, s.Store, "SELECT COUNT(*) FROM generation_versions WHERE task_id=?", task.ID) != 1 ||
			testkit.RowCount(t, s.Store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", task.ID) != 0 ||
			fake.Count("/v2/video_generation") != 1 || fake.Count("/v2/query/video_generation/") == 0 ||
			len(managedFiles(t, s.Media.Root())) != 1 {
			t.Fatalf("recovered = %#v submits=%d queries=%d versions=%d files=%v",
				finished, fake.Count("/v2/video_generation"), fake.Count("/v2/query/video_generation/"),
				testkit.RowCount(t, s.Store, "SELECT COUNT(*) FROM generation_versions"), managedFiles(t, s.Media.Root()))
		}
		detail := must(s.Nodes.GetNode(ctx, nodeView.Node.ID))(t)
		if detail.CurrentAssetID != finished.OutputAssetID || detail.SelectedVersionID == "" {
			t.Fatalf("node detail = %#v", detail)
		}
	})
}

func TestDeletedFailedNodeExcludedFromTaskSnapshot(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	failServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"base_resp":{"status_code":2013,"status_msg":"bad prompt"}}`))
	}))
	t.Cleanup(failServer.Close)

	s := openAppServices(t, withFastEngine)
	proj := must(s.Projects.CreateProject(ctx, "删除失败节点"))(t)
	liveNode := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
	deletedNode := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 240, 0))(t)
	prov := createMediaProviderAtURL(t, s, "失败账号", failServer.URL)
	saveConfig(t, s, liveNode.Node.ID, prov.ID, "image-01", generation.NodeKindImage, "text-to-image", "保留节点", nil)
	saveConfig(t, s, deletedNode.Node.ID, prov.ID, "image-01", generation.NodeKindImage, "text-to-image", "待删节点", nil)

	liveTask := must(s.Nodes.SubmitNodeTask(ctx, liveNode.Node.ID))(t)
	deletedTask := must(s.Nodes.SubmitNodeTask(ctx, deletedNode.Node.ID))(t)
	waitTask(t, s.Catalog, liveTask.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusFailed
	})
	waitTask(t, s.Catalog, deletedTask.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusFailed
	})

	before, err := s.Catalog.GetProjectTasksSnapshot(ctx, proj.ID, 10)
	if err != nil {
		t.Fatal(err)
	}
	hasTask := func(items []generation.TaskSummary, id string) bool {
		for _, item := range items {
			if item.ID == id {
				return true
			}
		}
		return false
	}
	if !hasTask(before.NodeLatestTasks, liveTask.ID) || !hasTask(before.NodeLatestTasks, deletedTask.ID) ||
		!hasTask(before.ListTasks, liveTask.ID) || !hasTask(before.ListTasks, deletedTask.ID) {
		t.Fatalf("before delete snapshot missing failed tasks: latest=%d list=%d", len(before.NodeLatestTasks), len(before.ListTasks))
	}

	if _, err := s.Projects.DeleteCanvasSelection(ctx, proj.ID, []string{deletedNode.Node.ID}, nil); err != nil {
		t.Fatal(err)
	}

	after, err := s.Catalog.GetProjectTasksSnapshot(ctx, proj.ID, 10)
	if err != nil {
		t.Fatal(err)
	}
	if hasTask(after.NodeLatestTasks, deletedTask.ID) || hasTask(after.ListTasks, deletedTask.ID) {
		t.Fatalf("deleted node failed task leaked into snapshot: latest=%#v list=%#v", after.NodeLatestTasks, after.ListTasks)
	}
	if !hasTask(after.NodeLatestTasks, liveTask.ID) || !hasTask(after.ListTasks, liveTask.ID) {
		t.Fatalf("live node failed task missing after deleting sibling: latest=%#v list=%#v", after.NodeLatestTasks, after.ListTasks)
	}
	// Historical SQLite row remains intact after canvas node deletion.
	if got := testkit.RowCount(t, s.Store, "SELECT COUNT(*) FROM generation_tasks WHERE id=?", deletedTask.ID); got != 1 {
		t.Fatalf("generation_tasks row count for deleted node = %d, want 1", got)
	}
}

func TestSnapshotAtomicUnderConcurrentNodeTaskCreation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		<-release
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"base_resp":{"status_code":2013,"status_msg":"done"}}`))
	}))
	t.Cleanup(srv.Close)

	s := openAppServices(t, withFastEngine)
	proj := must(s.Projects.CreateProject(ctx, "并发节点快照"))(t)
	srcAsset := mustImportPNG(t, s, proj.ID, "scene.png", 12, 8, 40)
	srcCanvas := must(s.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, srcAsset.ID, 10, 20))(t)
	prov := createMediaProviderAtURL(t, s, "并发账号", srv.URL)

	const workers = 4
	const perWorker = 8
	var wg sync.WaitGroup
	errCh := make(chan error, workers*perWorker)
	doneWriters := make(chan struct{})
	for w := range workers {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for i := range perWorker {
				_, err := s.SubmitImageAngleTask(ctx, SubmitImageAngleTaskRequest{
					ProjectID:     proj.ID,
					SourceNodeID:  srcCanvas.Node.ID,
					SourceAssetID: srcAsset.ID,
					ProviderID:    prov.ID,
					ModelID:       "image-01",
					Azimuth:       (worker*10 + i*5) % 90,
					Elevation:     10,
					Distance:      "medium_close",
					ExtraPrompt:   "keep lighting",
				})
				if err != nil {
					errCh <- err
					return
				}
			}
		}(w)
	}
	go func() {
		wg.Wait()
		close(doneWriters)
	}()

	isActive := func(st generation.TaskStatus) bool {
		switch st {
		case generation.TaskStatusPending, generation.TaskStatusSubmitting,
			generation.TaskStatusQueued, generation.TaskStatusRunning,
			generation.TaskStatusArchiving, generation.TaskStatusUncertain:
			return true
		default:
			return false
		}
	}
	reads := 0
	for {
		snap, err := s.Catalog.GetProjectTasksSnapshot(ctx, proj.ID, 10)
		if err != nil {
			close(release)
			<-doneWriters
			t.Fatalf("GetProjectTasksSnapshot: %v", err)
		}
		latestNodes := make(map[string]bool, len(snap.NodeLatestTasks))
		for _, item := range snap.NodeLatestTasks {
			latestNodes[item.NodeID] = true
		}
		for _, item := range snap.ListTasks {
			if item.TargetKind == generation.TaskTargetNode && isActive(item.Status) && !latestNodes[item.NodeID] {
				close(release)
				<-doneWriters
				t.Fatalf("torn snapshot on read %d: active node task %s (node=%s status=%s) missing from node_latest_tasks (%d entries)",
					reads, item.ID, item.NodeID, item.Status, len(snap.NodeLatestTasks))
			}
		}
		reads++
		select {
		case <-doneWriters:
			goto finished
		default:
		}
	}
finished:
	close(release)
	close(errCh)
	for err := range errCh {
		t.Fatalf("concurrent SubmitImageAngleTask failed: %v", err)
	}
	if reads == 0 {
		t.Fatal("expected at least one snapshot read")
	}
}
