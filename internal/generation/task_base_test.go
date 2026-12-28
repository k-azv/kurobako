package generation_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

type claimGateEntry struct {
	once sync.Once
	ch   chan struct{}
}

type claimGate struct {
	mu      sync.Mutex
	claimed chan string
	gates   map[string]*claimGateEntry
}

func newClaimGate() *claimGate {
	return &claimGate{claimed: make(chan string, 32), gates: map[string]*claimGateEntry{}}
}

func (gate *claimGate) hook(ctx context.Context, taskID, providerID string) {
	entry := &claimGateEntry{ch: make(chan struct{})}
	gate.mu.Lock()
	gate.gates[taskID] = entry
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

func (gate *claimGate) release(taskID string) {
	gate.mu.Lock()
	entry := gate.gates[taskID]
	gate.mu.Unlock()
	if entry != nil {
		entry.once.Do(func() { close(entry.ch) })
	}
}

func (gate *claimGate) releaseAll() {
	gate.mu.Lock()
	defer gate.mu.Unlock()
	for _, entry := range gate.gates {
		entry.once.Do(func() { close(entry.ch) })
	}
}

func waitClaimed(t *testing.T, gate *claimGate, want string) {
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
			t.Fatalf("timed out waiting for task %s to claim a slot", want)
		}
	}
}

func waitTaskStatus(t *testing.T, service *generation.Service, taskID string, pred func(generation.TaskSummary) bool) generation.TaskSummary {
	t.Helper()
	var result generation.TaskSummary
	testkit.Eventually(t, 5*time.Second, "task "+taskID, func() bool {
		current, err := service.GetTask(context.Background(), taskID)
		if err != nil {
			t.Fatal(err)
		}
		if pred(current) {
			result = current
			return true
		}
		return false
	})
	return result
}

func createTaskTestProvider(t *testing.T, service *generation.Service, name string) generation.ProviderSummary {
	t.Helper()
	fake := testkit.NewMiniMaxFakeServer(t)
	provider, err := service.CreateProvider(context.Background(), generation.CreateProviderInput{
		Name: name, PresetID: "minimax", BaseURL: fake.URL(), APIKey: "no-hol-secret-" + name,
		Models: []generation.ProviderModelInput{{
			ModelID: "image-01", NodeKind: generation.NodeKindImage,
			Source: generation.ModelSourceBuiltin, Enabled: true,
		}},
	})
	noErr(t, err)
	return provider
}

func submitTestTask(t *testing.T, service *generation.Service, nodeID, providerID string, inputs []generation.FrozenInput) generation.TaskSummary {
	t.Helper()
	summary, commit, err := service.SubmitTask(context.Background(), generation.TaskSubmission{
		ProjectID: "project", NodeID: nodeID, NodeKind: generation.NodeKindImage,
		ProviderID: providerID, ModelID: "image-01", InputMode: "text-to-image",
		Prompt: asset.ArchivedPromptTokensFromText("任务基座"), Inputs: inputs,
	})
	noErr(t, err)
	commit()
	return summary
}

func TestDispatchNoHoLBlockingAndFullSlotsWithdraw(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store := newTaskStore(t)
	changes := testkit.NewChanges(t)
	assets := asset.New(store, changes, testkit.NewMediaServer(t))
	service := newRegisteredService(t, store, changes, t.TempDir())
	service.AttachAssets(assets)
	gate := newClaimGate()
	t.Cleanup(gate.releaseAll)
	noErr(t, service.Start(ctx, generation.EngineOptions{
		GlobalSlotLimit: 2, PerProviderSlotLimit: 1,
		Hooks: &generation.EngineTestHooks{OnTaskClaimed: gate.hook},
	}))
	t.Cleanup(func() { _ = service.Close() })

	providerA := createTaskTestProvider(t, service, "A")
	providerB := createTaskTestProvider(t, service, "B")
	providerC := createTaskTestProvider(t, service, "C")

	seedBlobAndMediaAsset(t, store, "a2-input", "project", generation.NodeKindImage, "a2-blob", asset.StatusReady)

	a1 := submitTestTask(t, service, "node-a1", providerA.ID, nil)
	waitClaimed(t, gate, a1.ID)

	a2 := submitTestTask(t, service, "node-a2", providerA.ID, []generation.FrozenInput{{
		SlotIndex: 0, Role: "reference", Kind: generation.NodeKindImage,
		Name: "a2-input", AssetID: "a2-input", BlobID: "a2-blob",
	}})
	if count := testkit.RowCount(t, store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", a2.ID); count != 1 {
		t.Fatalf("a2 frozen inputs = %d", count)
	}
	// A 槽位已满，A2 必须保持 pending；随后提交的 B1 不得被 A2 队头阻塞
	b1 := submitTestTask(t, service, "node-b1", providerB.ID, nil)
	waitClaimed(t, gate, b1.ID)

	pendingA2, err := service.GetTask(ctx, a2.ID)
	noErr(t, err)
	if pendingA2.Status != generation.TaskStatusPending || pendingA2.SubmitEvidence != generation.SubmitEvidenceNotSent ||
		!slices.Equal(pendingA2.AllowedActions, []generation.TaskAllowedAction{generation.TaskActionWithdraw}) {
		t.Fatalf("a2 while provider slot full = %#v", pendingA2)
	}
	if count, err := service.ActiveLocalTaskCount(ctx); err != nil || count != 3 {
		t.Fatalf("ActiveLocalTaskCount = %d, %v, want 3", count, err)
	}
	blockedA1, err := service.GetTask(ctx, a1.ID)
	noErr(t, err)
	if blockedA1.Status != generation.TaskStatusSubmitting {
		t.Fatalf("a1 status = %s", blockedA1.Status)
	}

	withdrawn, err := service.WithdrawTask(ctx, a2.ID)
	noErr(t, err)
	if withdrawn.Status != generation.TaskStatusCancelled || withdrawn.SubmitEvidence != generation.SubmitEvidenceNotSent ||
		withdrawn.FinishedAt == 0 || len(withdrawn.AllowedActions) != 0 {
		t.Fatalf("withdrawn = %#v", withdrawn)
	}
	if count := testkit.RowCount(t, store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", a2.ID); count != 0 {
		t.Fatalf("withdrawn task retained %d frozen inputs", count)
	}
	if err := generation.EnsureNodeWritable(ctx, store, "node-a2"); err != nil {
		t.Fatalf("withdrawn task did not release node lock: %v", err)
	}
	if count, err := service.ActiveLocalTaskCount(ctx); err != nil || count != 2 {
		t.Fatalf("ActiveLocalTaskCount after withdraw = %d, %v, want 2", count, err)
	}
	for _, id := range []string{a1.ID, b1.ID} {
		cur, err := service.GetTask(ctx, id)
		noErr(t, err)
		if cur.Status != generation.TaskStatusSubmitting {
			t.Fatalf("withdraw disturbed active task %s: %s", id, cur.Status)
		}
	}
	if _, err := service.WithdrawTask(ctx, a2.ID); !errors.Is(err, generation.ErrTaskStateConflict) {
		t.Fatalf("second withdraw err = %v", err)
	}

	// 全局槽位满时，C1 保持 pending 且可无损撤回
	c1 := submitTestTask(t, service, "node-c1", providerC.ID, nil)
	pendingC1, err := service.GetTask(ctx, c1.ID)
	noErr(t, err)
	if pendingC1.Status != generation.TaskStatusPending {
		t.Fatalf("c1 with full global slots = %s", pendingC1.Status)
	}
	withdrawnC1, err := service.WithdrawTask(ctx, c1.ID)
	noErr(t, err)
	if withdrawnC1.Status != generation.TaskStatusCancelled {
		t.Fatalf("withdrawn c1 = %s", withdrawnC1.Status)
	}

	gate.release(a1.ID)
	gate.release(b1.ID)
	for _, taskID := range []string{a1.ID, b1.ID} {
		finished := waitTaskStatus(t, service, taskID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusFailed || task.Status == generation.TaskStatusSucceeded
		})
		if finished.SubmitEvidence != generation.SubmitEvidenceAccepted || finished.FinishedAt == 0 ||
			finished.ErrorCode == generation.CodeExecutionDriverUnavailable {
			t.Fatalf("terminal task = %#v", finished)
		}
	}
	if count, err := service.ActiveLocalTaskCount(ctx); err != nil || count != 0 {
		t.Fatalf("ActiveLocalTaskCount after failures = %d, %v", count, err)
	}

	// 槽位必须全部归还：同供应商与全局仍可同时派发新任务
	a3 := submitTestTask(t, service, "node-a3", providerA.ID, nil)
	waitClaimed(t, gate, a3.ID)
	b3 := submitTestTask(t, service, "node-b3", providerB.ID, nil)
	waitClaimed(t, gate, b3.ID)
	gate.release(a3.ID)
	gate.release(b3.ID)
	for _, taskID := range []string{a3.ID, b3.ID} {
		waitTaskStatus(t, service, taskID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusFailed || task.Status == generation.TaskStatusSucceeded
		})
	}
	if rows := mustQuery(t, store, "SELECT COUNT(*) FROM generation_task_inputs"); rows.Values[0][0] != int64(0) {
		t.Fatalf("frozen inputs leaked: %#v", rows.Values)
	}
}

func TestSubmitAndUnwiredEventsPublishProviderTasksChangedInBatch(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store := newTaskStore(t)
	changes := testkit.NewChanges(t)
	service := newRegisteredService(t, store, changes, t.TempDir())
	gate := newClaimGate()
	t.Cleanup(gate.releaseAll)
	noErr(t, service.Start(ctx, generation.EngineOptions{
		GlobalSlotLimit: 1, PerProviderSlotLimit: 1,
		Hooks: &generation.EngineTestHooks{OnTaskClaimed: gate.hook},
	}))
	t.Cleanup(func() { _ = service.Close() })
	provider := createTaskTestProvider(t, service, "事件")

	events := make(chan platform.Change, 16)
	unsub := changes.Subscribe(func(change platform.Change) { events <- change })
	defer unsub()
	receive := func() platform.Change {
		t.Helper()
		select {
		case change := <-events:
			return change
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for change event")
			return platform.Change{}
		}
	}

	task := submitTestTask(t, service, "node-event", provider.ID, nil)
	created := receive()
	providerCreated := receive()
	if created.Resource != platform.TaskResource || created.ID != task.ID || created.Kind != "created" ||
		providerCreated.Resource != platform.ProviderResource || providerCreated.ID != provider.ID ||
		providerCreated.Kind != "tasks_changed" || providerCreated.Revision != created.Revision+1 {
		t.Fatalf("creation batch = %#v / %#v", created, providerCreated)
	}
	waitClaimed(t, gate, task.ID)
	gate.release(task.ID)
	archiving := receive()
	updated := receive()
	providerTerminal := receive()
	if archiving.Resource != platform.TaskResource || archiving.ID != task.ID || archiving.Kind != "updated" ||
		updated.Resource != platform.TaskResource || updated.ID != task.ID || updated.Kind != "updated" ||
		providerTerminal.Resource != platform.ProviderResource || providerTerminal.ID != provider.ID ||
		providerTerminal.Kind != "tasks_changed" || providerTerminal.Revision != updated.Revision+1 {
		t.Fatalf("terminal batch = %#v / %#v / %#v", archiving, updated, providerTerminal)
	}
}

func taskRecordForProjection(status generation.TaskStatus, kind string, capability generation.CancelCapability, locator bool, errorCode string) generation.TaskRecord {
	record := generation.TaskRecord{TaskSummary: generation.TaskSummary{
		Status: status, NodeKind: kind, TargetKind: generation.TaskTargetNode, DriverKind: generation.TaskDriverCloud,
		CancelCapability: capability, ErrorCode: errorCode,
	}}
	if locator {
		record.RemoteTaskID = "remote-1"
	}
	return record
}

func TestAllowedActionsProjectionMatrixAndAuthGuard(t *testing.T) {
	t.Parallel()
	actions := func(values ...generation.TaskAllowedAction) []generation.TaskAllowedAction { return values }
	withdraw := actions(generation.TaskActionWithdraw)
	openWithdraw := actions(generation.TaskActionOpenSettings, generation.TaskActionWithdraw)
	openOnly := actions(generation.TaskActionOpenSettings)
	none := actions()
	openAbandon := actions(generation.TaskActionOpenSettings, generation.TaskActionAbandon)
	cancelRefreshAbandon := actions(generation.TaskActionCancel, generation.TaskActionRefresh, generation.TaskActionAbandon)
	refreshAbandon := actions(generation.TaskActionRefresh, generation.TaskActionAbandon)
	abandonOnly := actions(generation.TaskActionAbandon)
	stopOnly := actions(generation.TaskActionStop)
	retryOnly := actions(generation.TaskActionRetry)

	type projectionMode struct {
		name      string
		protected bool
		errorCode string
	}
	modes := []projectionMode{
		{name: "normal"},
		{name: "protected", protected: true},
		{name: "provider_missing", errorCode: generation.CodeProviderMissing},
	}
	capabilities := []generation.CancelCapability{
		generation.CancelCapabilityNone, generation.CancelCapabilityQueuedOnly, generation.CancelCapabilityActive,
	}
	expected := func(status generation.TaskStatus, kind string, capability generation.CancelCapability, locator bool, mode projectionMode, textStop bool) []generation.TaskAllowedAction {
		if kind == generation.NodeKindText {
			switch status {
			case generation.TaskStatusPending:
				if mode.protected {
					return openWithdraw
				}
				return withdraw
			case generation.TaskStatusRunning:
				if textStop {
					return stopOnly
				}
				return none
			case generation.TaskStatusFailed:
				if mode.protected || mode.errorCode == generation.CodeProviderMissing {
					return none
				}
				return retryOnly
			default:
				return none
			}
		}
		suspended := mode.protected || mode.errorCode == generation.CodeProviderMissing
		switch status {
		case generation.TaskStatusPending:
			if mode.protected {
				return openWithdraw
			}
			return withdraw
		case generation.TaskStatusSubmitting:
			if suspended {
				return openOnly
			}
			return none
		case generation.TaskStatusQueued:
			if suspended {
				return openAbandon
			}
			if !locator {
				return abandonOnly
			}
			if capability == generation.CancelCapabilityQueuedOnly || capability == generation.CancelCapabilityActive {
				return cancelRefreshAbandon
			}
			return refreshAbandon
		case generation.TaskStatusRunning:
			if suspended {
				return openAbandon
			}
			if !locator {
				return abandonOnly
			}
			if capability == generation.CancelCapabilityActive {
				return cancelRefreshAbandon
			}
			return refreshAbandon
		case generation.TaskStatusArchiving:
			if !locator {
				if suspended {
					return openOnly
				}
				return none
			}
			if suspended {
				return openAbandon
			}
			return abandonOnly
		case generation.TaskStatusUncertain:
			if suspended {
				return openAbandon
			}
			if locator {
				return refreshAbandon
			}
			return abandonOnly
		case generation.TaskStatusFailed:
			if suspended {
				return none
			}
			return retryOnly
		default:
			return none
		}
	}
	statuses := []generation.TaskStatus{
		generation.TaskStatusPending, generation.TaskStatusSubmitting, generation.TaskStatusQueued,
		generation.TaskStatusRunning, generation.TaskStatusArchiving, generation.TaskStatusUncertain,
		generation.TaskStatusSucceeded, generation.TaskStatusFailed,
		generation.TaskStatusCancelled, generation.TaskStatusAbandoned,
	}
	kinds := []string{generation.NodeKindImage, generation.NodeKindText}
	for _, status := range statuses {
		for _, kind := range kinds {
			for _, capability := range capabilities {
				for _, locator := range []bool{false, true} {
					for _, mode := range modes {
						record := taskRecordForProjection(status, kind, capability, locator, mode.errorCode)
						pctx := generation.ActionProjectionContext{
							ProtectedMode:  mode.protected,
							ProviderExists: mode.errorCode != generation.CodeProviderMissing,
						}
						got := generation.ProjectAllowedActions(record, pctx)
						want := expected(status, kind, capability, locator, mode, false)
						if got == nil || !slices.Equal(got, want) {
							t.Fatalf("ProjectAllowedActions(%s/%s/%s/locator=%v/%s) = %#v, want %#v",
								status, kind, capability, locator, mode.name, got, want)
						}
					}
				}
			}
		}
	}
	textRunning := taskRecordForProjection(generation.TaskStatusRunning, generation.NodeKindText, generation.CancelCapabilityActive, true, "")
	if got := generation.ProjectAllowedActions(textRunning, generation.ActionProjectionContext{ProtectedMode: true, TextStopEnabled: true, ProviderExists: true}); !slices.Equal(got, stopOnly) {
		t.Fatalf("text stop enabled = %#v", got)
	}
	if record := taskRecordForProjection(generation.TaskStatusUncertain, generation.NodeKindImage, generation.CancelCapabilityNone, false, ""); record.HasRemoteLocator() {
		t.Fatal("locator-less record reports remote locator")
	}
	directURL := generation.TaskRecord{
		TaskSummary: generation.TaskSummary{
			Status: generation.TaskStatusUncertain, NodeKind: generation.NodeKindVideo,
			TargetKind: generation.TaskTargetNode, DriverKind: generation.TaskDriverCloud,
		},
		RemoteMeta: generation.PersistedRemoteMeta{DirectOutput: &generation.PersistedDirectOutput{URL: "https://cdn.example/video.mp4"}},
	}
	normalCtx := generation.ActionProjectionContext{ProviderExists: true}
	protectedCtx := generation.ActionProjectionContext{ProtectedMode: true, ProviderExists: true}
	if !directURL.HasRemoteLocator() || !slices.Equal(generation.ProjectAllowedActions(directURL, normalCtx), refreshAbandon) {
		t.Fatalf("direct url locator projection = %#v", generation.ProjectAllowedActions(directURL, normalCtx))
	}
	// PendingBatchCoalesced suppresses single-row withdraw when a coalescing batch still has >= 2 pending siblings.
	pendingBatched := generation.TaskRecord{
		TaskSummary: generation.TaskSummary{
			ID: "p0", BatchID: "b1", BatchIndex: 0, Status: generation.TaskStatusPending,
			NodeKind: generation.NodeKindImage, TargetKind: generation.TaskTargetNode, DriverKind: generation.TaskDriverCloud,
		},
	}
	coalescedCtx := generation.ActionProjectionContext{ProviderExists: true, PendingBatchCoalesced: true}
	coalescedProtectedCtx := generation.ActionProjectionContext{ProtectedMode: true, ProviderExists: true, PendingBatchCoalesced: true}
	if got := generation.ProjectAllowedActions(pendingBatched, coalescedCtx); !slices.Equal(got, none) {
		t.Fatalf("coalesced pending task = %#v, want %#v", got, none)
	}
	if got := generation.ProjectAllowedActions(pendingBatched, coalescedProtectedCtx); !slices.Equal(got, openOnly) {
		t.Fatalf("protected coalesced pending task = %#v, want %#v", got, openOnly)
	}
	if got := generation.ProjectAllowedActions(pendingBatched, normalCtx); !slices.Equal(got, withdraw) {
		t.Fatalf("non-coalesced pending task = %#v, want %#v", got, withdraw)
	}
	if got := generation.ProjectAllowedActions(pendingBatched, protectedCtx); !slices.Equal(got, openWithdraw) {
		t.Fatalf("protected non-coalesced pending task = %#v, want %#v", got, openWithdraw)
	}
	// Local driver failed task suppresses retry until Ticket 06 attaches LocalRunner.
	localFailed := generation.TaskRecord{
		TaskSummary: generation.TaskSummary{
			ID: "l0", Status: generation.TaskStatusFailed, NodeKind: generation.NodeKindImage,
			TargetKind: generation.TaskTargetDerived, DriverKind: generation.TaskDriverLocal,
		},
	}
	if got := generation.ProjectAllowedActions(localFailed, normalCtx); !slices.Equal(got, none) {
		t.Fatalf("local failed task = %#v, want none", got)
	}

	// 控制动作后端权威门禁：越权一律返回 task_state_conflict
	ctx := context.Background()
	store := newTaskStore(t)
	changes := testkit.NewChanges(t)
	dataDir := t.TempDir()
	service := newRegisteredService(t, store, changes, dataDir)
	seed := func(id, nodeID, kind, status, capability, remoteID, remoteMeta, errorCode string) {
		t.Helper()
		mustExec(t, store, sqliteStatement(
			`INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,cancel_capability,remote_task_id,remote_meta_json,error_code,created_at,updated_at)
			VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1,1)`,
			id, "project", nodeID, kind, status, "provider", "model-1", "reference", capability, remoteID, remoteMeta, errorCode,
		))
	}
	seed("pending", "n-pending", "image", "pending", "none", "", "{}", "")
	seed("submitting", "n-submitting", "image", "submitting", "none", "", "{}", "")
	seed("queued-none", "n-queued-none", "image", "queued", "none", "remote-q", "{}", "")
	seed("queued-active", "n-queued-active", "image", "queued", "active", "remote-qa", "{}", "")
	seed("queued-protected", "n-queued-protected", "image", "queued", "active", "remote-qp", "{}", "")
	seed("running-none", "n-running-none", "image", "running", "none", "remote-r", "{}", "")
	seed("running-active", "n-running-active", "image", "running", "active", "remote-ra", "{}", "")
	seed("running-text", "n-running-text", "text", "running", "none", "", "{}", "")
	seed("archiving-body", "n-arch-body", "image", "archiving", "none", "", "{}", "")
	seed("archiving-url", "n-arch-url", "image", "archiving", "none", "", `{"direct_output":{"url":"https://cdn.example/out.png"}}`, "")
	seed("uncertain-nolocator", "n-unc-none", "image", "uncertain", "none", "", "{}", "")
	seed("uncertain-url", "n-unc-url", "image", "uncertain", "none", "", `{"direct_output":{"url":"https://cdn.example/out.png"}}`, "")
	seed("uncertain-missing", "n-unc-missing", "image", "uncertain", "none", "remote-m", "{}", "provider_missing")
	seed("succeeded", "n-succeeded", "image", "succeeded", "none", "remote-s", "{}", "")
	seed("failed", "n-failed", "image", "failed", "none", "", "{}", "request_failed")
	seed("cancelled", "n-cancelled", "image", "cancelled", "none", "", "{}", "")
	seed("abandoned", "n-abandoned", "image", "abandoned", "none", "", "{}", "")

	conflict := func(name string, err error) {
		t.Helper()
		if !errors.Is(err, generation.ErrTaskStateConflict) {
			t.Fatalf("%s err = %v, want task_state_conflict", name, err)
		}
		appErr, ok := platform.AsAppError(err)
		if !ok || appErr.Code != "task_state_conflict" {
			t.Fatalf("%s app err = %v", name, err)
		}
	}
	for _, id := range []string{"submitting", "queued-none", "running-none", "uncertain-nolocator", "failed", "cancelled", "abandoned"} {
		_, err := service.WithdrawTask(ctx, id)
		conflict("withdraw "+id, err)
	}
	for _, id := range []string{"pending", "submitting", "running-text", "archiving-body", "failed", "cancelled", "abandoned"} {
		_, err := service.AbandonTask(ctx, id)
		conflict("abandon "+id, err)
	}
	for _, id := range []string{"pending", "submitting", "queued-none", "running-none", "running-text", "archiving-url", "uncertain-url", "succeeded"} {
		_, err := service.CancelTask(ctx, id)
		conflict("cancel "+id, err)
	}
	for _, id := range []string{"pending", "submitting", "archiving-url", "uncertain-nolocator", "uncertain-missing", "running-text", "failed"} {
		_, err := service.RefreshTask(ctx, id)
		conflict("refresh "+id, err)
	}

	// 合法 Abandon 原子落盘并清理冻结输入与节点锁
	mustExec(t, store, sqliteStatement(
		`INSERT INTO project_assets(id,project_id,kind,text_body,created_at) VALUES('text-asset','project','text','正文',1)`,
	))
	mustExec(t, store, sqliteStatement(
		`INSERT INTO generation_task_inputs(task_id,slot_index,role,kind,name,input_asset_id,input_blob_id)
		VALUES('queued-active',0,'reference','text','冻结文本','text-asset',NULL)`,
	))
	abandoned, err := service.AbandonTask(ctx, "queued-active")
	noErr(t, err)
	if abandoned.Status != generation.TaskStatusAbandoned || abandoned.FinishedAt == 0 || len(abandoned.AllowedActions) != 0 {
		t.Fatalf("abandoned summary = %#v", abandoned)
	}
	if count := testkit.RowCount(t, store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id='queued-active'"); count != 0 {
		t.Fatalf("abandoned task retained %d frozen inputs", count)
	}
	allowed, err := service.AbandonTask(ctx, "uncertain-url")
	noErr(t, err)
	if allowed.Status != generation.TaskStatusAbandoned {
		t.Fatalf("uncertain abandon = %#v", allowed)
	}

	// GetProjectTasksSnapshot 返回权威 allowed_actions 与非 nil 字段
	snap, err := service.GetProjectTasksSnapshot(ctx, "project", 10)
	noErr(t, err)
	var missingItem *generation.TaskSummary
	for index := range snap.ListTasks {
		if snap.ListTasks[index].ID == "uncertain-missing" {
			missingItem = &snap.ListTasks[index]
		}
		if snap.ListTasks[index].AllowedActions == nil || snap.ListTasks[index].ErrorParams == nil {
			t.Fatalf("listed task %s has nil allowed_actions/error_params", snap.ListTasks[index].ID)
		}
	}
	if missingItem == nil || !slices.Equal(missingItem.AllowedActions, openAbandon) {
		t.Fatalf("provider_missing allowed_actions = %#v", missingItem)
	}

	// 双损坏只读保护态投影与写控制门禁
	corrupt := []byte(`{"schema_version":1,"providers":[`)
	noErr(t, os.WriteFile(filepath.Join(dataDir, "providers.json"), corrupt, 0o600))
	noErr(t, os.WriteFile(filepath.Join(dataDir, "providers.json.bak"), corrupt, 0o600))
	reloaded, err := service.ReloadProviders(ctx)
	noErr(t, err)
	if reloaded.Status != generation.ProviderStoreStatusReadOnlyProtected {
		t.Fatalf("reloaded status = %s", reloaded.Status)
	}
	protected, err := service.GetTask(ctx, "queued-protected")
	noErr(t, err)
	if !protected.ProtectedMode || !slices.Equal(protected.AllowedActions, openAbandon) {
		t.Fatalf("protected projection = %#v", protected)
	}
	_, err = service.CancelTask(ctx, "queued-protected")
	conflict("protected cancel", err)
	_, err = service.RefreshTask(ctx, "queued-protected")
	conflict("protected refresh", err)
	withdrawnPending, err := service.WithdrawTask(ctx, "pending")
	noErr(t, err)
	if withdrawnPending.Status != generation.TaskStatusCancelled {
		t.Fatalf("protected pending withdraw = %#v", withdrawnPending)
	}
}

func sqliteStatement(sql string, args ...any) sqlite.Statement {
	return sqlite.Statement{SQL: sql, Args: args}
}

func TestProjectBatchAllowedActionsMatrix(t *testing.T) {
	t.Parallel()
	mk := func(id string, status generation.TaskStatus, evidence generation.SubmitEvidence, cap generation.CancelCapability, remoteID string) generation.TaskRecord {
		return generation.TaskRecord{TaskSummary: generation.TaskSummary{
			ID: id, BatchID: "b1", Status: status, NodeKind: generation.NodeKindImage,
			TargetKind: generation.TaskTargetNode, DriverKind: generation.TaskDriverCloud,
			SubmitEvidence: evidence, CancelCapability: cap, RemoteTaskID: remoteID,
		}}
	}
	normal := generation.ActionProjectionContext{ProviderExists: true}
	coalesced := generation.ActionProjectionContext{ProviderExists: true, PendingBatchCoalesced: true}
	protected := generation.ActionProjectionContext{ProtectedMode: true, ProviderExists: true}
	locked := generation.ActionProjectionContext{ProviderExists: true, NodeLocked: true}
	missing := generation.ActionProjectionContext{ProviderExists: false}

	cases := []struct {
		name    string
		members []generation.TaskRecord
		pctxs   []generation.ActionProjectionContext
		want    []generation.TaskAllowedAction
	}{
		{
			name:    "coalesced pending keeps batch withdraw",
			members: []generation.TaskRecord{mk("p0", generation.TaskStatusPending, generation.SubmitEvidenceNotSent, generation.CancelCapabilityNone, ""), mk("p1", generation.TaskStatusPending, generation.SubmitEvidenceNotSent, generation.CancelCapabilityNone, "")},
			pctxs:   []generation.ActionProjectionContext{coalesced, coalesced},
			want:    []generation.TaskAllowedAction{generation.TaskActionWithdraw},
		},
		{
			name:    "submitting not_sent plus pending allows cancel but blocks abandon",
			members: []generation.TaskRecord{mk("s0", generation.TaskStatusSubmitting, generation.SubmitEvidenceNotSent, generation.CancelCapabilityNone, ""), mk("p1", generation.TaskStatusPending, generation.SubmitEvidenceNotSent, generation.CancelCapabilityNone, "")},
			pctxs:   []generation.ActionProjectionContext{normal, normal},
			want:    []generation.TaskAllowedAction{generation.TaskActionCancel},
		},
		{
			name:    "remote queued plus body archiving blocks abandon",
			members: []generation.TaskRecord{mk("q0", generation.TaskStatusQueued, generation.SubmitEvidenceAccepted, generation.CancelCapabilityActive, "r0"), mk("a1", generation.TaskStatusArchiving, generation.SubmitEvidenceAccepted, generation.CancelCapabilityNone, "")},
			pctxs:   []generation.ActionProjectionContext{normal, normal},
			want:    []generation.TaskAllowedAction{generation.TaskActionCancel, generation.TaskActionRefresh},
		},
		{
			name:    "protected remote uncertain exposes open_settings and abandon only",
			members: []generation.TaskRecord{mk("u0", generation.TaskStatusUncertain, generation.SubmitEvidenceAccepted, generation.CancelCapabilityActive, "r0"), mk("ok1", generation.TaskStatusSucceeded, generation.SubmitEvidenceAccepted, generation.CancelCapabilityNone, "r1")},
			pctxs:   []generation.ActionProjectionContext{protected, protected},
			want:    []generation.TaskAllowedAction{generation.TaskActionOpenSettings, generation.TaskActionAbandon},
		},
		{
			name:    "settled partial failure projects retry_failed",
			members: []generation.TaskRecord{mk("ok0", generation.TaskStatusSucceeded, generation.SubmitEvidenceAccepted, generation.CancelCapabilityNone, ""), mk("f1", generation.TaskStatusFailed, generation.SubmitEvidenceAccepted, generation.CancelCapabilityNone, "")},
			pctxs:   []generation.ActionProjectionContext{normal, normal},
			want:    []generation.TaskAllowedAction{generation.TaskActionRetryFailed},
		},
		{
			name:    "settled failure under protected missing or locked node suppresses retry_failed",
			members: []generation.TaskRecord{mk("f0", generation.TaskStatusFailed, generation.SubmitEvidenceAccepted, generation.CancelCapabilityNone, "")},
			pctxs:   []generation.ActionProjectionContext{locked},
			want:    []generation.TaskAllowedAction{},
		},
		{
			name:    "settled failure with missing provider suppresses retry_failed",
			members: []generation.TaskRecord{mk("f0", generation.TaskStatusFailed, generation.SubmitEvidenceAccepted, generation.CancelCapabilityNone, "")},
			pctxs:   []generation.ActionProjectionContext{missing},
			want:    []generation.TaskAllowedAction{},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := generation.ProjectBatchAllowedActions(tc.members, tc.pctxs)
			if !slices.Equal(got, tc.want) {
				t.Fatalf("ProjectBatchAllowedActions = %v, want %v", got, tc.want)
			}
		})
	}
}
