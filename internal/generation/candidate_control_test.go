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

func TestWithdrawCandidateFanoutAndNativeBatchGuard(t *testing.T) {
	t.Parallel()
	t.Run("fanout_withdraws_single_pending_and_releases_inputs_when_last_unfinished", func(t *testing.T) {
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
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
				execution_snapshot_json,requested_count,execution_mode,succeeded_count,
				failed_count,cancelled_count,uncertain_count,created_at,updated_at
			) VALUES('wd-cand','project','node-wd-cand','image','running',?,'model-1','reference',
				'{}',2,'fanout',0,0,0,0,1,1)`, Args: []any{fixture.provider.ID}},
			sqlite.Statement{SQL: `INSERT INTO generation_task_inputs(task_id,slot_index,role,kind,name,input_asset_id,input_blob_id)
				VALUES('wd-cand',0,'reference','image',?,?,?)`, Args: []any{input.Name, input.AssetID, input.BlobID}},
			sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
				id,task_id,candidate_index,status,submit_evidence,created_at,updated_at
			) VALUES('wd-c0','wd-cand',0,'running','accepted',1,1),
			        ('wd-c1','wd-cand',1,'pending','not_sent',1,1)`},
		)

		// 撤回 #1 不中断 #0，也不提前删除冻结输入
		afterFirst, err := fixture.service.WithdrawCandidate(fixture.ctx, "wd-cand", 1)
		noErr(t, err)
		if afterFirst.Status != generation.TaskStatusRunning || afterFirst.CancelledCount != 1 {
			t.Fatalf("after withdrawing #1 = %#v", afterFirst)
		}
		if afterFirst.Candidates[0].Status != generation.TaskStatusRunning ||
			afterFirst.Candidates[1].Status != generation.TaskStatusCancelled ||
			len(afterFirst.Candidates[1].AllowedActions) != 0 {
			t.Fatalf("candidates after #1 withdraw = %#v", afterFirst.Candidates)
		}
		if got := fixture.rowsCount(`SELECT COUNT(*) FROM generation_task_inputs WHERE task_id='wd-cand'`); got != 1 {
			t.Fatalf("frozen inputs deleted before terminal: %d", got)
		}

		// 若 #0 已成功且 #1 为最后未完成候选，撤回 #1 直接结算 partial_succeeded 并释放冻结输入
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `UPDATE generation_task_candidates SET status='succeeded', finished_at=2 WHERE id='wd-c0'`},
			sqlite.Statement{SQL: `UPDATE generation_task_candidates SET status='pending', finished_at=0 WHERE id='wd-c1'`},
			sqlite.Statement{SQL: `UPDATE generation_tasks SET status='pending', succeeded_count=1, cancelled_count=0, finished_at=0 WHERE id='wd-cand'`},
		)
		final, err := fixture.service.WithdrawCandidate(fixture.ctx, "wd-cand", 1)
		noErr(t, err)
		if final.Status != generation.TaskStatusPartialSucceeded || final.SucceededCount != 1 || final.CancelledCount != 1 {
			t.Fatalf("final partial_succeeded = %#v", final)
		}
		if got := fixture.rowsCount(`SELECT COUNT(*) FROM generation_task_inputs WHERE task_id='wd-cand'`); got != 0 {
			t.Fatalf("frozen inputs retained after partial_succeeded: %d", got)
		}
		locked, err := generation.HasNonTerminalProjectTasks(fixture.ctx, fixture.store, "project")
		noErr(t, err)
		if locked {
			t.Fatal("partial_succeeded still locks project/node")
		}
	})

	t.Run("native_batch_rejects_single_candidate_withdraw_when_multiple_pending", func(t *testing.T) {
		t.Parallel()
		fixture := newMediaTestFixture(t, nil)
		if err := fixture.service.PauseForQuit(fixture.ctx, time.Second); err != nil {
			t.Fatal(err)
		}
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
				execution_snapshot_json,requested_count,execution_mode,created_at,updated_at
			) VALUES('wd-native','project','node-wd-native','image','pending',?,'model-1','reference',
				'{}',2,'native_batch',1,1)`, Args: []any{fixture.provider.ID}},
			sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
				id,task_id,candidate_index,status,submit_evidence,created_at,updated_at
			) VALUES('wn-c0','wd-native',0,'pending','not_sent',1,1),
			        ('wn-c1','wd-native',1,'pending','not_sent',1,1)`},
		)
		loaded, err := fixture.service.GetTask(fixture.ctx, "wd-native")
		noErr(t, err)
		if !slices.Equal(loaded.AllowedActions, []generation.TaskAllowedAction{generation.TaskActionWithdraw}) {
			t.Fatalf("task allowed_actions = %#v (status=%s candidates=%#v), want [withdraw]", loaded.AllowedActions, loaded.Status, loaded.Candidates)
		}
		if len(loaded.Candidates[0].AllowedActions) != 0 || len(loaded.Candidates[1].AllowedActions) != 0 {
			t.Fatalf("native_batch pending candidate actions = %#v", loaded.Candidates)
		}
		if _, err := fixture.service.WithdrawCandidate(fixture.ctx, "wd-native", 0); !errors.Is(err, generation.ErrTaskStateConflict) {
			t.Fatalf("WithdrawCandidate on unsplit native_batch err = %v, want ErrTaskStateConflict", err)
		}
	})
}

func TestCancelCandidateOutcomesSiblingIsolationAndRemoteIDGuard(t *testing.T) {
	t.Parallel()

	seedTwoRemote := func(t *testing.T, fixture *mediaTestFixture, taskID string, capability generation.CancelCapability) {
		t.Helper()
		input := fixture.importImageInput(0)
		fixture.protocol.setCancelCapability(capability)
		snapshot := `{"version":1,"provider_id":"` + fixture.provider.ID + `","effective_base_url":"` + fixture.baseURL + `","model_id":"` + fixture.modelID + `","binding":"` + generation.ModelBinding("mock", fixture.modelID).String() + `","node_kind":"video","input_mode":"text-to-video","cancel_capability":"` + string(capability) + `"}`
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
				execution_snapshot_json,cancel_capability,requested_count,execution_mode,created_at,updated_at
			) VALUES(?,'project',?,'video','running',?,?,'text-to-video',?,?,2,'fanout',1,1)`,
				Args: []any{taskID, "node-" + taskID, fixture.provider.ID, fixture.modelID, snapshot, string(capability)}},
			sqlite.Statement{SQL: `INSERT INTO generation_task_inputs(task_id,slot_index,role,kind,name,input_asset_id,input_blob_id)
				VALUES(?,0,'reference','image',?,?,?)`, Args: []any{taskID, input.Name, input.AssetID, input.BlobID}},
			sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
				id,task_id,candidate_index,status,submit_evidence,remote_task_id,remote_meta_json,next_poll_at,created_at,updated_at
			) VALUES(?,?,0,'running','accepted','rem-0','{}',9999999999999,1,1),
			        (?,?,1,'running','accepted','rem-1','{}',9999999999999,1,1)`,
				Args: []any{taskID + "-c0", taskID, taskID + "-c1", taskID}},
		)
	}

	t.Run("outcomes_cancel_only_target_candidate", func(t *testing.T) {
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
						id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
						execution_snapshot_json,cancel_capability,requested_count,execution_mode,created_at,updated_at
					) VALUES('cc','project','node-cc','video','running',?,?,'text-to-video',?,'active',2,'fanout',1,1)`,
						Args: []any{f.provider.ID, f.modelID, snapshot}},
					sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
						id,task_id,candidate_index,status,submit_evidence,remote_task_id,remote_meta_json,next_poll_at,created_at,updated_at
					) VALUES('cc-0','cc',0,'running','accepted','rem-0','{}',9999999999999,1,1),
					        ('cc-1','cc',1,'running','accepted','rem-1','{}',9999999999999,1,1)`},
				)
				if tc.wantOutcome == generation.CancelOutcomeAccepted {
					go func() {
						time.Sleep(15 * time.Millisecond)
						f.clock.Advance(20 * time.Millisecond)
					}()
				}
				res, err := f.service.CancelCandidate(f.ctx, "cc", 0)
				noErr(t, err)
				if res.Outcome != tc.wantOutcome {
					t.Fatalf("outcome = %s, want %s", res.Outcome, tc.wantOutcome)
				}
				c0 := res.Task.Candidates[0]
				c1 := res.Task.Candidates[1]
				if c0.Status != tc.wantStatus || c0.ErrorCode != tc.wantErrCode {
					t.Fatalf("candidate 0 = %#v, want status=%s err=%s", c0, tc.wantStatus, tc.wantErrCode)
				}
				if c1.Status != generation.TaskStatusRunning || c1.ErrorCode != "" {
					t.Fatalf("sibling candidate 1 mutated: %#v", c1)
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
		seedTwoRemote(t, fixture, "cc-guard", generation.CancelCapabilityActive)

		done := make(chan struct {
			res generation.CancelTaskResult
			err error
		}, 1)
		go func() {
			res, err := fixture.service.CancelCandidate(fixture.ctx, "cc-guard", 0)
			done <- struct {
				res generation.CancelTaskResult
				err error
			}{res: res, err: err}
		}()

		waitChannel(t, pollEntered, "verify poll entered")
		// 模拟候选被原地重试后换发新 remote_task_id
		mustExec(t, fixture.store, sqlite.Statement{
			SQL: `UPDATE generation_task_candidates SET remote_task_id='rem-new', status='running' WHERE id='cc-guard-c0'`,
		})
		close(pollRelease)

		out := <-done
		noErr(t, out.err)
		if polledNew.Load() {
			t.Fatal("verifyCancelledCandidate polled the new remote_task_id")
		}
		latest, err := fixture.service.GetTask(fixture.ctx, "cc-guard")
		noErr(t, err)
		if latest.Candidates[0].Status != generation.TaskStatusRunning {
			t.Fatalf("stale cancel verification mutated retried candidate: %#v", latest.Candidates[0])
		}
	})
}

func TestRefreshCandidateRemoteAndDirectURLIsolation(t *testing.T) {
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
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
			execution_snapshot_json,requested_count,execution_mode,created_at,updated_at
		) VALUES('rc','project','node-rc','video','uncertain',?,?,'text-to-video',?,2,'fanout',1,1)`,
			Args: []any{f.provider.ID, f.modelID, snapshot}},
		sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
			id,task_id,candidate_index,status,submit_evidence,remote_task_id,remote_meta_json,created_at,updated_at
		) VALUES('rc-0','rc',0,'uncertain','accepted','rem-rc-0','{}',1,1),
		        ('rc-1','rc',1,'uncertain','accepted','',?,1,1)`, Args: []any{directMeta}},
	)

	// 仅刷新远端候选 #0，不触发 #1 下载
	after0, err := f.service.RefreshCandidate(f.ctx, "rc", 0)
	noErr(t, err)
	if after0.Candidates[0].Status != generation.TaskStatusRunning || after0.Candidates[0].Progress != 0.72 {
		t.Fatalf("candidate 0 after refresh = %#v", after0.Candidates[0])
	}
	if after0.Candidates[1].Status != generation.TaskStatusUncertain || hitC1.Load() {
		t.Fatalf("candidate 1 disturbed by refreshing #0: %#v hit=%v", after0.Candidates[1], hitC1.Load())
	}
	polledMu.Lock()
	gotPolls := slices.Clone(polledIDs)
	polledMu.Unlock()
	if !slices.Equal(gotPolls, []string{"rem-rc-0"}) {
		t.Fatalf("polled IDs = %v, want [rem-rc-0]", gotPolls)
	}

	// 再将 #0 恢复为 uncertain 并刷新直出 URL 候选 #1，#0 不被再次轮询
	mustExec(t, f.store, sqlite.Statement{
		SQL: `UPDATE generation_task_candidates SET status='uncertain', next_poll_at=0 WHERE id='rc-0'`,
	})
	after1, err := f.service.RefreshCandidate(f.ctx, "rc", 1)
	noErr(t, err)
	if after1.Candidates[1].Status != generation.TaskStatusArchiving {
		t.Fatalf("candidate 1 after direct refresh = %#v, want archiving", after1.Candidates[1])
	}
	if after1.Candidates[0].Status != generation.TaskStatusUncertain {
		t.Fatalf("candidate 0 mutated by refreshing #1: %#v", after1.Candidates[0])
	}
	testkit.Eventually(t, 3*time.Second, "direct URL download invoked", func() bool {
		return hitC1.Load()
	})
	polledMu.Lock()
	gotPolls = slices.Clone(polledIDs)
	polledMu.Unlock()
	if !slices.Equal(gotPolls, []string{"rem-rc-0"}) {
		t.Fatalf("candidate 0 polled unexpectedly when refreshing #1: %v", gotPolls)
	}
}

func TestAbandonCandidateCancelsOnlyTargetDownloadAndEnforcesGuards(t *testing.T) {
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
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
			execution_snapshot_json,requested_count,execution_mode,created_at,updated_at
		) VALUES('ab-dl','project','node-ab-dl','image','uncertain',?,?,'text-to-image',?,2,'native_batch',1,1)`,
			Args: []any{fixture.provider.ID, fixture.modelID, snapshot}},
		sqlite.Statement{SQL: `INSERT INTO generation_task_inputs(task_id,slot_index,role,kind,name,input_asset_id,input_blob_id)
			VALUES('ab-dl',0,'reference','image',?,?,?)`, Args: []any{input.Name, input.AssetID, input.BlobID}},
		sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
			id,task_id,candidate_index,status,submit_evidence,remote_meta_json,created_at,updated_at
		) VALUES('ab-dl-0','ab-dl',0,'uncertain','accepted',?,1,1),
		        ('ab-dl-1','ab-dl',1,'uncertain','accepted',?,1,1)`,
			Args: []any{
				`{"direct_output":{"url":"` + srv.URL + `/dl-0.png","mime_type":"image/png"}}`,
				`{"direct_output":{"url":"` + srv.URL + `/dl-1.png","mime_type":"image/png"}}`,
			}},
	)
	_, err := fixture.service.RefreshCandidate(fixture.ctx, "ab-dl", 0)
	noErr(t, err)
	_, err = fixture.service.RefreshCandidate(fixture.ctx, "ab-dl", 1)
	noErr(t, err)
	waitChannel(t, dl0Entered, "download 0 started")
	waitChannel(t, dl1Entered, "download 1 started")

	abandoned, err := fixture.service.AbandonCandidate(fixture.ctx, "ab-dl", 0)
	noErr(t, err)
	if abandoned.Candidates[0].Status != generation.TaskStatusAbandoned ||
		abandoned.Candidates[1].Status != generation.TaskStatusArchiving {
		t.Fatalf("after abandoning #0 = %#v", abandoned.Candidates)
	}
	waitChannel(t, dl0Canceled, "download 0 canceled")
	if got := fixture.rowsCount(`SELECT COUNT(*) FROM generation_task_inputs WHERE task_id='ab-dl'`); got != 1 {
		t.Fatalf("frozen inputs deleted while sibling archiving: %d", got)
	}
	close(dl1Release)
	final := fixture.waitTaskStatus("ab-dl", func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusPartialSucceeded
	})
	if final.SucceededCount != 1 || final.Candidates[1].Status != generation.TaskStatusSucceeded {
		t.Fatalf("sibling did not archive cleanly: %#v", final)
	}
	if got := fixture.rowsCount(`SELECT COUNT(*) FROM generation_task_inputs WHERE task_id='ab-dl'`); got != 0 {
		t.Fatalf("frozen inputs retained after terminal: %d", got)
	}

	// submitting 与无定位符 archiving 必须拒绝放弃
	mustExec(t, fixture.store,
		sqlite.Statement{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,requested_count,execution_mode,created_at,updated_at
		) VALUES('ab-guard','project','node-ab-guard','image','submitting',?,'model-1','text-to-image',2,'fanout',1,1)`,
			Args: []any{fixture.provider.ID}},
		sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
			id,task_id,candidate_index,status,submit_evidence,remote_task_id,remote_meta_json,created_at,updated_at
		) VALUES('ag-0','ab-guard',0,'submitting','not_sent','','{}',1,1),
		        ('ag-1','ab-guard',1,'archiving','accepted','','{}',1,1)`},
	)
	for _, idx := range []int{0, 1} {
		if _, err := fixture.service.AbandonCandidate(fixture.ctx, "ab-guard", idx); !errors.Is(err, generation.ErrTaskStateConflict) {
			t.Fatalf("AbandonCandidate guard idx=%d err=%v, want ErrTaskStateConflict", idx, err)
		}
	}
}
