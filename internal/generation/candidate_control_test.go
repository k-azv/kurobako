package generation_test

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestWithdrawTaskAndBatchCoalescingGuard(t *testing.T) {
	t.Parallel()
	t.Run("non_coalescing_withdraws_single_pending_and_releases_inputs_when_last_unfinished", func(t *testing.T) {
		t.Parallel()
		fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
			f.protocol.spec.MaxNativeBatch = 0
		})
		input := fixture.importImageInput(0)
		if err := fixture.service.PauseForQuit(fixture.ctx, time.Second); err != nil {
			t.Fatal(err)
		}
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,
				execution_snapshot_json,submit_evidence,created_at,updated_at
			) VALUES
				('wd-0','project','node-wd','image','wd-batch',0,'running',?,'model-1','reference','{}','accepted',1,1),
				('wd-1','project','node-wd','image','wd-batch',1,'pending',?,'model-1','reference','{}','not_sent',1,1)`,
				Args: []any{fixture.provider.ID, fixture.provider.ID}},
			sqlite.Statement{SQL: `INSERT INTO generation_task_inputs(task_id,slot_index,role,kind,name,input_asset_id,input_blob_id)
				VALUES('wd-1',0,'reference','image',?,?,?)`, Args: []any{input.Name, input.AssetID, input.BlobID}},
		)

		after, err := fixture.service.WithdrawTask(fixture.ctx, "wd-1")
		noErr(t, err)
		if after.Status != generation.TaskStatusCancelled || len(after.AllowedActions) != 0 {
			t.Fatalf("after WithdrawTask(wd-1) = %#v", after)
		}
		if got := fixture.rowsCount(`SELECT COUNT(*) FROM generation_task_inputs WHERE task_id='wd-1'`); got != 0 {
			t.Fatalf("withdrawn task retained frozen inputs: %d", got)
		}
		sibling, err := fixture.service.GetTask(fixture.ctx, "wd-0")
		noErr(t, err)
		if sibling.Status != generation.TaskStatusRunning {
			t.Fatalf("sibling mutated: %#v", sibling)
		}
	})

	t.Run("coalescing_batch_rejects_single_pending_withdraw_and_allows_withdraw_batch", func(t *testing.T) {
		t.Parallel()
		fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
			f.protocol.spec.MaxNativeBatch = 4
		})
		if err := fixture.service.PauseForQuit(fixture.ctx, time.Second); err != nil {
			t.Fatal(err)
		}
		snap := `{"version":1,"provider_id":"` + fixture.provider.ID + `","model_id":"` + fixture.modelID + `","binding":"` + generation.ModelBinding("mock", fixture.modelID).String() + `","node_kind":"image","input_mode":"text-to-image"}`
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,
				execution_snapshot_json,submit_evidence,created_at,updated_at
			) VALUES
				('wn-0','project','node-wn','image','wn-batch',0,'pending',?,?,'text-to-image',?,'not_sent',1,1),
				('wn-1','project','node-wn','image','wn-batch',1,'pending',?,?,'text-to-image',?,'not_sent',1,1)`,
				Args: []any{fixture.provider.ID, fixture.modelID, snap, fixture.provider.ID, fixture.modelID, snap}},
		)
		loaded, err := fixture.service.GetTask(fixture.ctx, "wn-0")
		noErr(t, err)
		if len(loaded.AllowedActions) != 0 {
			t.Fatalf("coalesced pending task allowed_actions = %#v, want []", loaded.AllowedActions)
		}
		if _, err := fixture.service.WithdrawTask(fixture.ctx, "wn-0"); !errors.Is(err, generation.ErrTaskStateConflict) {
			t.Fatalf("WithdrawTask on coalescing batch err = %v, want ErrTaskStateConflict", err)
		}
		res, err := fixture.service.WithdrawBatch(fixture.ctx, "wn-batch")
		noErr(t, err)
		if len(res.Tasks) != 2 || res.Tasks[0].Status != generation.TaskStatusCancelled || res.Tasks[1].Status != generation.TaskStatusCancelled {
			t.Fatalf("WithdrawBatch = %#v", res)
		}
	})
}

func TestCancelTaskOutcomesSiblingIsolationAndRemoteIDGuard(t *testing.T) {
	t.Parallel()

	t.Run("outcomes_cancel_only_target_sibling", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name        string
			response    generation.CancelResponse
			wantOutcome generation.CancelOutcome
			wantStatus  generation.TaskStatus
			wantErrCode string
		}{
			{
				name:        "cancelled",
				response:    generation.CancelResponse{Outcome: generation.CancelOutcomeCancelled, RemoteStatus: generation.RemoteStatusCancelled},
				wantOutcome: generation.CancelOutcomeCancelled,
				wantStatus:  generation.TaskStatusCancelled,
			},
			{
				name:        "already_completed",
				response:    generation.CancelResponse{Outcome: generation.CancelOutcomeAlreadyCompleted, RemoteStatus: generation.RemoteStatusCompleted, Progress: 1},
				wantOutcome: generation.CancelOutcomeAlreadyCompleted,
				wantStatus:  generation.TaskStatusArchiving,
			},
			{
				name:        "unsupported_in_state",
				response:    generation.CancelResponse{Outcome: generation.CancelOutcomeUnsupportedInState, RemoteStatus: generation.RemoteStatusRunning, Progress: 0.6},
				wantOutcome: generation.CancelOutcomeUnsupportedInState,
				wantStatus:  generation.TaskStatusRunning,
			},
			{
				name:        "accepted_timeout_settles_only_target_uncertain",
				response:    generation.CancelResponse{Outcome: generation.CancelOutcomeAccepted, RemoteStatus: generation.RemoteStatusRunning},
				wantOutcome: generation.CancelOutcomeAccepted,
				wantStatus:  generation.TaskStatusUncertain,
				wantErrCode: "cancel_timeout",
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				f := newFanoutTestFixture(t, generation.NodeKindVideo, func(mf *mediaTestFixture) {
					mf.options.CancelVerifyWindow = 10 * time.Millisecond
					mf.protocol.setCancel(func(_ context.Context, _ generation.Connection, handle generation.RemoteHandle) (generation.CancelResponse, error) {
						if handle.ID != "rem-0" {
							return generation.CancelResponse{}, errors.New("unexpected sibling cancel: " + handle.ID)
						}
						return tc.response, nil
					})
					mf.protocol.setPoll(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.PollResult, error) {
						return generation.PollResult{Status: generation.RemoteStatusRunning}, nil
					})
					mf.protocol.setDownload(func(context.Context, generation.Connection, generation.RemoteHandle) (*generation.ArtifactStream, error) {
						return nil, errors.New("block download")
					})
				})
				snapshot := `{"version":1,"provider_id":"` + f.provider.ID + `","model_id":"` + f.modelID + `","binding":"` + generation.ModelBinding("mock", f.modelID).String() + `","node_kind":"video","input_mode":"text-to-video","cancel_capability":"active"}`
				f.protocol.setCancelCapability(generation.CancelCapabilityActive)
				mustExec(t, f.store,
					sqlite.Statement{SQL: `INSERT INTO generation_tasks(
						id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,
						execution_snapshot_json,cancel_capability,submit_evidence,remote_task_id,remote_meta_json,next_poll_at,created_at,updated_at
					) VALUES
						('cc-0','project','node-cc','video','cc-batch',0,'running',?,?,'text-to-video',?,'active','accepted','rem-0','{}',9999999999999,1,1),
						('cc-1','project','node-cc','video','cc-batch',1,'running',?,?,'text-to-video',?,'active','accepted','rem-1','{}',9999999999999,1,1)`,
						Args: []any{f.provider.ID, f.modelID, snapshot, f.provider.ID, f.modelID, snapshot}},
				)
				if tc.wantOutcome == generation.CancelOutcomeAccepted {
					go func() {
						time.Sleep(15 * time.Millisecond)
						f.clock.Advance(20 * time.Millisecond)
					}()
				}
				res, err := f.service.CancelTask(f.ctx, "cc-0")
				noErr(t, err)
				if res.Outcome != tc.wantOutcome {
					t.Fatalf("outcome = %s, want %s", res.Outcome, tc.wantOutcome)
				}
				if res.Task.Status != tc.wantStatus || res.Task.ErrorCode != tc.wantErrCode {
					t.Fatalf("target task = %#v, want status=%s err=%s", res.Task, tc.wantStatus, tc.wantErrCode)
				}
				sibling, err := f.service.GetTask(f.ctx, "cc-1")
				noErr(t, err)
				if sibling.Status != generation.TaskStatusRunning || sibling.ErrorCode != "" {
					t.Fatalf("sibling task mutated: %#v", sibling)
				}
				if f.protocol.cancelCount() != 1 {
					t.Fatalf("cancel calls = %d, want 1", f.protocol.cancelCount())
				}
			})
		}
	})

	t.Run("verify_exits_when_remote_task_id_changes_mid_flight", func(t *testing.T) {
		t.Parallel()
		pollEntered := make(chan struct{})
		pollRelease := make(chan struct{})
		var polledNew atomic.Bool
		var pollOnce sync.Once

		fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
			f.options.CancelVerifyWindow = 5 * time.Second
			f.protocol.setCancel(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.CancelResponse, error) {
				return generation.CancelResponse{Outcome: generation.CancelOutcomeAccepted, RemoteStatus: generation.RemoteStatusRunning}, nil
			})
			f.protocol.setPoll(func(ctx context.Context, _ generation.Connection, handle generation.RemoteHandle) (generation.PollResult, error) {
				if handle.ID == "rem-new" {
					polledNew.Store(true)
					return generation.PollResult{Status: generation.RemoteStatusCancelled}, nil
				}
				pollOnce.Do(func() {
					close(pollEntered)
					select {
					case <-pollRelease:
					case <-ctx.Done():
					}
				})
				return generation.PollResult{Status: generation.RemoteStatusCancelled}, nil
			})
		})
		fixture.protocol.setCancelCapability(generation.CancelCapabilityActive)
		snapshot := `{"version":1,"provider_id":"` + fixture.provider.ID + `","effective_base_url":"` + fixture.baseURL + `","model_id":"` + fixture.modelID + `","binding":"` + generation.ModelBinding("mock", fixture.modelID).String() + `","node_kind":"video","input_mode":"text-to-video","cancel_capability":"active"}`
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,
				execution_snapshot_json,cancel_capability,submit_evidence,remote_task_id,remote_meta_json,next_poll_at,created_at,updated_at
			) VALUES('cc-guard-0','project','node-cc-guard','video','cc-guard-b',0,'running',?,?,'text-to-video',?,'active','accepted','rem-0','{}',9999999999999,1,1)`,
				Args: []any{fixture.provider.ID, fixture.modelID, snapshot}},
		)

		done := make(chan testCancelResult, 1)
		go func() {
			res, err := fixture.service.CancelTask(fixture.ctx, "cc-guard-0")
			done <- testCancelResult{result: res, err: err}
		}()

		waitChannel(t, pollEntered, "verify poll entered")
		mustExec(t, fixture.store, sqlite.Statement{
			SQL: `UPDATE generation_tasks SET remote_task_id='rem-new', status='running' WHERE id='cc-guard-0'`,
		})
		close(pollRelease)

		out := <-done
		noErr(t, out.err)
		if polledNew.Load() {
			t.Fatal("verifyCancelledTask polled the new remote_task_id")
		}
		latest, err := fixture.service.GetTask(fixture.ctx, "cc-guard-0")
		noErr(t, err)
		if latest.Status != generation.TaskStatusRunning {
			t.Fatalf("stale cancel verification mutated retried task: %#v", latest)
		}
	})
}

func TestRefreshTaskRemoteAndDirectURLIsolation(t *testing.T) {
	t.Parallel()
	var polledIDs []string
	var polledMu sync.Mutex
	var hitC1 atomic.Bool
	png := testkit.PNG(6, 4)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/direct-1.png" {
			hitC1.Store(true)
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(png)
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(srv.Close)

	f := newFanoutTestFixture(t, generation.NodeKindVideo, func(mf *mediaTestFixture) {
		mf.baseURL = srv.URL
		mf.protocol.setPoll(func(_ context.Context, _ generation.Connection, handle generation.RemoteHandle) (generation.PollResult, error) {
			polledMu.Lock()
			polledIDs = append(polledIDs, handle.ID)
			polledMu.Unlock()
			return generation.PollResult{Status: generation.RemoteStatusRunning, Progress: 0.72}, nil
		})
	})
	snapshot := `{"version":1,"provider_id":"` + f.provider.ID + `","effective_base_url":"` + srv.URL + `","model_id":"` + f.modelID + `","binding":"` + generation.ModelBinding("mock", f.modelID).String() + `","node_kind":"video","input_mode":"text-to-video","cancel_capability":"none"}`
	directMeta := `{"direct_output":{"url":"` + srv.URL + `/direct-1.png","mime_type":"image/png"}}`
	mustExec(t, f.store,
		sqlite.Statement{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,
			execution_snapshot_json,submit_evidence,remote_task_id,remote_meta_json,created_at,updated_at
		) VALUES
			('rc-0','project','node-rc','video','rc-batch',0,'uncertain',?,?,'text-to-video',?,'accepted','rem-rc-0','{}',1,1),
			('rc-1','project','node-rc','video','rc-batch',1,'uncertain',?,?,'text-to-video',?,'accepted','',?,1,1)`,
			Args: []any{f.provider.ID, f.modelID, snapshot, f.provider.ID, f.modelID, snapshot, directMeta}},
	)

	after0, err := f.service.RefreshTask(f.ctx, "rc-0")
	noErr(t, err)
	if after0.Status != generation.TaskStatusRunning || after0.Progress != 0.72 {
		t.Fatalf("task 0 after refresh = %#v", after0)
	}
	sib1, err := f.service.GetTask(f.ctx, "rc-1")
	noErr(t, err)
	if sib1.Status != generation.TaskStatusUncertain || hitC1.Load() {
		t.Fatalf("task 1 disturbed by refreshing rc-0: %#v hit=%v", sib1, hitC1.Load())
	}
	polledMu.Lock()
	gotPolls := slices.Clone(polledIDs)
	polledMu.Unlock()
	if !slices.Equal(gotPolls, []string{"rem-rc-0"}) {
		t.Fatalf("polled IDs = %v, want [rem-rc-0]", gotPolls)
	}

	mustExec(t, f.store, sqlite.Statement{
		SQL: `UPDATE generation_tasks SET status='uncertain', next_poll_at=0 WHERE id='rc-0'`,
	})
	after1, err := f.service.RefreshTask(f.ctx, "rc-1")
	noErr(t, err)
	if after1.Status != generation.TaskStatusArchiving {
		t.Fatalf("task 1 after direct refresh = %#v, want archiving", after1)
	}
	testkit.Eventually(t, 3*time.Second, "direct URL download invoked", func() bool {
		return hitC1.Load()
	})
	polledMu.Lock()
	gotPolls = slices.Clone(polledIDs)
	polledMu.Unlock()
	if !slices.Equal(gotPolls, []string{"rem-rc-0"}) {
		t.Fatalf("rc-0 polled unexpectedly when refreshing rc-1: %v", gotPolls)
	}
}

func TestAbandonTaskCancelsOnlyTargetDownloadAndEnforcesGuards(t *testing.T) {
	t.Parallel()
	dl0Entered, dl0Canceled := make(chan struct{}), make(chan struct{})
	dl1Entered, dl1Release := make(chan struct{}), make(chan struct{})
	png1 := testkit.PNG(6, 4)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/dl-0.png":
			close(dl0Entered)
			<-r.Context().Done()
			close(dl0Canceled)
		case "/dl-1.png":
			close(dl1Entered)
			<-dl1Release
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(png1)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	fixture := newMediaTestFixture(t, func(mf *mediaTestFixture) {
		mf.baseURL = srv.URL
	})
	input := fixture.importImageInput(0)
	snapshot := `{"version":1,"provider_id":"` + fixture.provider.ID + `","effective_base_url":"` + srv.URL + `","model_id":"` + fixture.modelID + `","binding":"` + generation.ModelBinding("mock", fixture.modelID).String() + `","node_kind":"image","input_mode":"text-to-image"}`
	mustExec(t, fixture.store,
		sqlite.Statement{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,
			execution_snapshot_json,submit_evidence,remote_meta_json,created_at,updated_at
		) VALUES
			('ab-dl-0','project','node-ab-dl','image','ab-dl-b',0,'uncertain',?,?,'text-to-image',?,'accepted',?,1,1),
			('ab-dl-1','project','node-ab-dl','image','ab-dl-b',1,'uncertain',?,?,'text-to-image',?,'accepted',?,1,1)`,
			Args: []any{
				fixture.provider.ID, fixture.modelID, snapshot,
				`{"direct_output":{"url":"` + srv.URL + `/dl-0.png","mime_type":"image/png"}}`,
				fixture.provider.ID, fixture.modelID, snapshot,
				`{"direct_output":{"url":"` + srv.URL + `/dl-1.png","mime_type":"image/png"}}`,
			}},
		sqlite.Statement{SQL: `INSERT INTO generation_task_inputs(task_id,slot_index,role,kind,name,input_asset_id,input_blob_id)
			VALUES('ab-dl-0',0,'reference','image',?,?,?),('ab-dl-1',0,'reference','image',?,?,?)`,
			Args: []any{input.Name, input.AssetID, input.BlobID, input.Name, input.AssetID, input.BlobID}},
	)
	_, err := fixture.service.RefreshTask(fixture.ctx, "ab-dl-0")
	noErr(t, err)
	_, err = fixture.service.RefreshTask(fixture.ctx, "ab-dl-1")
	noErr(t, err)
	waitChannel(t, dl0Entered, "download 0 started")
	waitChannel(t, dl1Entered, "download 1 started")

	abandoned, err := fixture.service.AbandonTask(fixture.ctx, "ab-dl-0")
	noErr(t, err)
	if abandoned.Status != generation.TaskStatusAbandoned {
		t.Fatalf("after abandoning ab-dl-0 = %#v", abandoned)
	}
	waitChannel(t, dl0Canceled, "download 0 canceled")
	if got := fixture.rowsCount(`SELECT COUNT(*) FROM generation_task_inputs WHERE task_id='ab-dl-0'`); got != 0 {
		t.Fatalf("abandoned task retained frozen inputs: %d", got)
	}
	if got := fixture.rowsCount(`SELECT COUNT(*) FROM generation_task_inputs WHERE task_id='ab-dl-1'`); got != 1 {
		t.Fatalf("sibling frozen inputs deleted while archiving: %d", got)
	}
	close(dl1Release)
	final := fixture.waitTaskStatus("ab-dl-1", func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSucceeded
	})
	if final.Status != generation.TaskStatusSucceeded {
		t.Fatalf("sibling did not archive cleanly: %#v", final)
	}
	if got := fixture.rowsCount(`SELECT COUNT(*) FROM generation_task_inputs WHERE task_id='ab-dl-1'`); got != 0 {
		t.Fatalf("sibling frozen inputs retained after terminal: %d", got)
	}

	mustExec(t, fixture.store,
		sqlite.Statement{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,
			submit_evidence,remote_task_id,remote_meta_json,created_at,updated_at
		) VALUES
			('ag-0','project','node-ab-guard','image','ag-b',0,'submitting',?,'model-1','text-to-image','not_sent','','{}',1,1),
			('ag-1','project','node-ab-guard','image','ag-b',1,'archiving',?,'model-1','text-to-image','accepted','','{}',1,1)`,
			Args: []any{fixture.provider.ID, fixture.provider.ID}},
	)
	for _, id := range []string{"ag-0", "ag-1"} {
		if _, err := fixture.service.AbandonTask(fixture.ctx, id); !errors.Is(err, generation.ErrTaskStateConflict) {
			t.Fatalf("AbandonTask guard id=%s err=%v, want ErrTaskStateConflict", id, err)
		}
	}
}
