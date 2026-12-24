package generation_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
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
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestRetryAllowedActionsProjectionAndPartialWithdraw(t *testing.T) {
	t.Parallel()
	retryFailed := []generation.TaskAllowedAction{generation.TaskActionRetryFailed}
	retryOne := []generation.TaskAllowedAction{generation.TaskActionRetry}
	withdrawOnly := []generation.TaskAllowedAction{generation.TaskActionWithdraw}
	openWithdraw := []generation.TaskAllowedAction{generation.TaskActionOpenSettings, generation.TaskActionWithdraw}
	none := []generation.TaskAllowedAction{}

	cand := func(idx int, status generation.TaskStatus) generation.CandidateRecord {
		return generation.CandidateRecord{
			CandidateSummary: generation.CandidateSummary{
				ID:             "c" + string(rune('0'+idx)),
				CandidateIndex: idx,
				Status:         status,
			},
		}
	}
	batch := func(status generation.TaskStatus, mode generation.ExecutionMode, count int, cands ...generation.CandidateRecord) generation.TaskRecord {
		return generation.TaskRecord{
			TaskSummary: generation.TaskSummary{
				ID:             "batch",
				NodeKind:       generation.NodeKindImage,
				Status:         status,
				RequestedCount: count,
				ExecutionMode:  mode,
			},
			Candidates: cands,
		}
	}

	normalCtx := generation.ActionProjectionContext{ProviderExists: true}
	protectedCtx := generation.ActionProjectionContext{ProtectedMode: true, ProviderExists: true}
	missingProviderCtx := generation.ActionProjectionContext{ProviderExists: false}
	lockedCtx := generation.ActionProjectionContext{ProviderExists: true, NodeLocked: true}

	t.Run("retry_projection_eligibility_and_suppressions", func(t *testing.T) {
		t.Parallel()
		partial := batch(
			generation.TaskStatusPartialSucceeded, generation.ExecutionModeNativeBatch, 3,
			cand(0, generation.TaskStatusSucceeded),
			cand(1, generation.TaskStatusFailed),
			cand(2, generation.TaskStatusCancelled),
		)
		if got := generation.ProjectAllowedActions(partial, normalCtx); !slices.Equal(got, retryFailed) {
			t.Fatalf("partial task allowed = %v, want %v", got, retryFailed)
		}
		if got := generation.ProjectCandidateAllowedActions(partial, partial.Candidates[0], normalCtx); !slices.Equal(got, none) {
			t.Fatalf("succeeded candidate = %v, want none", got)
		}
		if got := generation.ProjectCandidateAllowedActions(partial, partial.Candidates[1], normalCtx); !slices.Equal(got, retryOne) {
			t.Fatalf("failed candidate = %v, want %v", got, retryOne)
		}
		if got := generation.ProjectCandidateAllowedActions(partial, partial.Candidates[2], normalCtx); !slices.Equal(got, none) {
			t.Fatalf("cancelled candidate = %v, want none", got)
		}
		for name, pctx := range map[string]generation.ActionProjectionContext{
			"protected":        protectedCtx,
			"missing_provider": missingProviderCtx,
			"node_locked":      lockedCtx,
		} {
			if got := generation.ProjectAllowedActions(partial, pctx); !slices.Equal(got, none) {
				t.Fatalf("%s task allowed = %v, want none", name, got)
			}
			if got := generation.ProjectCandidateAllowedActions(partial, partial.Candidates[1], pctx); !slices.Equal(got, none) {
				t.Fatalf("%s failed candidate = %v, want none", name, got)
			}
		}

		allFailed := batch(
			generation.TaskStatusFailed, generation.ExecutionModeFanout, 2,
			cand(0, generation.TaskStatusFailed),
			cand(1, generation.TaskStatusAbandoned),
		)
		if got := generation.ProjectAllowedActions(allFailed, normalCtx); !slices.Equal(got, retryFailed) {
			t.Fatalf("allFailed task allowed = %v, want %v", got, retryFailed)
		}
		if got := generation.ProjectCandidateAllowedActions(allFailed, allFailed.Candidates[0], normalCtx); !slices.Equal(got, retryOne) {
			t.Fatalf("allFailed #0 = %v, want %v", got, retryOne)
		}
		if got := generation.ProjectCandidateAllowedActions(allFailed, allFailed.Candidates[1], normalCtx); !slices.Equal(got, none) {
			t.Fatalf("abandoned #1 = %v, want none", got)
		}

		for name, rec := range map[string]generation.TaskRecord{
			"single_candidate": batch(generation.TaskStatusFailed, generation.ExecutionModeSingle, 1, cand(0, generation.TaskStatusFailed)),
			"cancelled_task":   batch(generation.TaskStatusCancelled, generation.ExecutionModeFanout, 2, cand(0, generation.TaskStatusCancelled), cand(1, generation.TaskStatusCancelled)),
			"abandoned_task":   batch(generation.TaskStatusAbandoned, generation.ExecutionModeFanout, 2, cand(0, generation.TaskStatusAbandoned), cand(1, generation.TaskStatusFailed)),
			"uncertain_task":   batch(generation.TaskStatusUncertain, generation.ExecutionModeFanout, 2, cand(0, generation.TaskStatusUncertain), cand(1, generation.TaskStatusFailed)),
			"no_failed_slot":   batch(generation.TaskStatusPartialSucceeded, generation.ExecutionModeFanout, 2, cand(0, generation.TaskStatusSucceeded), cand(1, generation.TaskStatusCancelled)),
			"non_term_sibling": batch(generation.TaskStatusFailed, generation.ExecutionModeFanout, 2, cand(0, generation.TaskStatusFailed), cand(1, generation.TaskStatusPending)),
		} {
			if got := generation.ProjectAllowedActions(rec, normalCtx); slices.Contains(got, generation.TaskActionRetryFailed) {
				t.Fatalf("%s unexpectedly projected retry_failed: %v", name, got)
			}
			for _, c := range rec.Candidates {
				if got := generation.ProjectCandidateAllowedActions(rec, c, normalCtx); slices.Contains(got, generation.TaskActionRetry) {
					t.Fatalf("%s candidate %d unexpectedly projected retry: %v", name, c.CandidateIndex, got)
				}
			}
		}

		reopenedMixed := batch(
			generation.TaskStatusPending, generation.ExecutionModeFanout, 3,
			cand(0, generation.TaskStatusSucceeded),
			cand(1, generation.TaskStatusPending),
			cand(2, generation.TaskStatusFailed),
		)
		if got := generation.ProjectAllowedActions(reopenedMixed, normalCtx); !slices.Equal(got, withdrawOnly) {
			t.Fatalf("reopened mixed task allowed = %v, want %v", got, withdrawOnly)
		}
		if got := generation.ProjectAllowedActions(reopenedMixed, protectedCtx); !slices.Equal(got, openWithdraw) {
			t.Fatalf("protected reopened mixed task allowed = %v, want %v", got, openWithdraw)
		}
		if got := generation.ProjectCandidateAllowedActions(reopenedMixed, reopenedMixed.Candidates[2], normalCtx); slices.Contains(got, generation.TaskActionRetry) {
			t.Fatalf("failed sibling during active retry unexpectedly projected retry: %v", got)
		}
	})

	t.Run("withdraw_partial_retry_preserves_terminal_siblings_and_retryability", func(t *testing.T) {
		t.Parallel()
		fixture := newMediaTestFixture(t, nil)
		input := fixture.importImageInput(0)
		if err := fixture.service.PauseForQuit(fixture.ctx, time.Second); err != nil {
			t.Fatal(err)
		}

		// [succeeded, pending, failed] -> 撤回仅置 #1 为 cancelled，父态回落 partial_succeeded，释放输入，#2 仍可重试
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
				execution_snapshot_json,requested_count,execution_mode,succeeded_count,
				failed_count,cancelled_count,uncertain_count,created_at,updated_at,finished_at
			) VALUES('wd-reopen-partial','project','node-wd-p','image','pending',?,'model-1','reference',
				'{}',3,'fanout',1,1,0,0,1,1,0)`, Args: []any{fixture.provider.ID}},
			sqlite.Statement{SQL: `INSERT INTO generation_task_inputs(task_id,slot_index,role,kind,name,input_asset_id,input_blob_id)
				VALUES('wd-reopen-partial',0,'reference','image',?,?,?)`, Args: []any{input.Name, input.AssetID, input.BlobID}},
			sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
				id,task_id,candidate_index,status,submit_evidence,created_at,updated_at,finished_at
			) VALUES('wrp-0','wd-reopen-partial',0,'succeeded','accepted',1,1,2),
			        ('wrp-1','wd-reopen-partial',1,'pending','not_sent',1,2,0),
			        ('wrp-2','wd-reopen-partial',2,'failed','rejected',1,1,2)`},
		)
		afterPartial, err := fixture.service.WithdrawTask(fixture.ctx, "wd-reopen-partial")
		noErr(t, err)
		if afterPartial.Status != generation.TaskStatusPartialSucceeded ||
			afterPartial.SucceededCount != 1 || afterPartial.CancelledCount != 1 || afterPartial.FailedCount != 1 {
			t.Fatalf("after partial withdraw = %#v", afterPartial)
		}
		if afterPartial.Candidates[0].Status != generation.TaskStatusSucceeded ||
			afterPartial.Candidates[1].Status != generation.TaskStatusCancelled ||
			afterPartial.Candidates[2].Status != generation.TaskStatusFailed {
			t.Fatalf("candidates = %#v", afterPartial.Candidates)
		}
		if !slices.Equal(afterPartial.AllowedActions, retryFailed) ||
			!slices.Equal(afterPartial.Candidates[2].AllowedActions, retryOne) {
			t.Fatalf("remaining failed sibling lost retry eligibility: task=%v c2=%v",
				afterPartial.AllowedActions, afterPartial.Candidates[2].AllowedActions)
		}
		if got := fixture.rowsCount(`SELECT COUNT(*) FROM generation_task_inputs WHERE task_id='wd-reopen-partial'`); got != 0 {
			t.Fatalf("frozen inputs retained: %d", got)
		}

		// 全失败批次仅重开 #1 后撤回：父态回落 failed，#0 仍可重试
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
				execution_snapshot_json,requested_count,execution_mode,succeeded_count,
				failed_count,cancelled_count,uncertain_count,created_at,updated_at,finished_at
			) VALUES('wd-reopen-failed','project','node-wd-f','image','pending',?,'model-1','reference',
				'{}',2,'fanout',0,1,0,0,1,1,0)`, Args: []any{fixture.provider.ID}},
			sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
				id,task_id,candidate_index,status,submit_evidence,created_at,updated_at,finished_at
			) VALUES('wrf-0','wd-reopen-failed',0,'failed','rejected',1,1,2),
			        ('wrf-1','wd-reopen-failed',1,'pending','not_sent',1,2,0)`},
		)
		afterFailed, err := fixture.service.WithdrawTask(fixture.ctx, "wd-reopen-failed")
		noErr(t, err)
		if afterFailed.Status != generation.TaskStatusFailed ||
			afterFailed.FailedCount != 1 || afterFailed.CancelledCount != 1 {
			t.Fatalf("after failed-batch withdraw = %#v", afterFailed)
		}
		if !slices.Equal(afterFailed.AllowedActions, retryFailed) ||
			!slices.Equal(afterFailed.Candidates[0].AllowedActions, retryOne) {
			t.Fatalf("remaining failed sibling lost retry eligibility: task=%v c0=%v",
				afterFailed.AllowedActions, afterFailed.Candidates[0].AllowedActions)
		}
	})

	t.Run("node_locked_suppression_in_list_and_single_task_read", func(t *testing.T) {
		t.Parallel()
		fixture := newMediaTestFixture(t, nil)
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
				requested_count,execution_mode,succeeded_count,failed_count,created_at,updated_at,finished_at
			) VALUES('hist-partial','project','node-lock','image','partial_succeeded',?,'model-1','text-to-image',
				2,'fanout',1,1,1,1,2)`, Args: []any{fixture.provider.ID}},
			sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
				id,task_id,candidate_index,status,submit_evidence,created_at,updated_at,finished_at
			) VALUES('hp-0','hist-partial',0,'succeeded','accepted',1,1,2),
			        ('hp-1','hist-partial',1,'failed','rejected',1,1,2)`},
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
				requested_count,execution_mode,created_at,updated_at
			) VALUES('active-lock','project','node-lock','image','uncertain',?,'model-1','text-to-image',
				1,'single',2,2)`, Args: []any{fixture.provider.ID}},
			sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
				id,task_id,candidate_index,status,submit_evidence,created_at,updated_at
			) VALUES('al-0','active-lock',0,'uncertain','ambiguous',2,2)`},
		)

		listed, err := fixture.service.ListProjectTasks(fixture.ctx, "project")
		noErr(t, err)
		var found *generation.TaskSummary
		for i := range listed {
			if listed[i].ID == "hist-partial" {
				found = &listed[i]
			}
		}
		if found == nil || len(found.AllowedActions) != 0 || len(found.Candidates[1].AllowedActions) != 0 {
			t.Fatalf("locked ListProjectTasks historical = %#v", found)
		}
		single, err := fixture.service.GetTask(fixture.ctx, "hist-partial")
		noErr(t, err)
		if len(single.AllowedActions) != 0 || len(single.Candidates[1].AllowedActions) != 0 {
			t.Fatalf("locked GetTask historical = %#v", single)
		}

		// 解锁后任务列表与单任务查询均恢复投影 retry_failed / retry
		mustExec(t, fixture.store, sqlite.Statement{SQL: `DELETE FROM generation_tasks WHERE id='active-lock'`})
		unlocked, err := fixture.service.GetTask(fixture.ctx, "hist-partial")
		noErr(t, err)
		if !slices.Equal(unlocked.AllowedActions, retryFailed) || !slices.Equal(unlocked.Candidates[1].AllowedActions, retryOne) {
			t.Fatalf("unlocked GetTask historical = %#v", unlocked)
		}
		listedUnlocked, err := fixture.service.ListProjectTasks(fixture.ctx, "project")
		noErr(t, err)
		if len(listedUnlocked) != 1 || !slices.Equal(listedUnlocked[0].AllowedActions, retryFailed) || !slices.Equal(listedUnlocked[0].Candidates[1].AllowedActions, retryOne) {
			t.Fatalf("unlocked ListProjectTasks historical = %#v", listedUnlocked)
		}
	})
}

func TestRetryNativeBatchSubsetMappingSingleFanoutAndFallback(t *testing.T) {
	t.Parallel()

	t.Run("native_batch_retries_subset_1_and_3_with_count_2_and_positional_mapping", func(t *testing.T) {
		t.Parallel()
		var submitCounts []int
		var mu sync.Mutex
		var initialPrompt []asset.ArchivedPromptToken
		var initialAspectRatio string
		var initialInputMode string
		var initialBlobID string
		retrySubmitEntered := make(chan struct{})
		retrySubmitRelease := make(chan struct{})
		var retryEnteredOnce sync.Once

		mediaHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "image/png")
			switch r.URL.Path {
			case "/ok-1.png":
				_, _ = w.Write(testkit.PNGShade(6, 4, 11))
			case "/ok-3.png":
				_, _ = w.Write(testkit.PNGShade(6, 4, 33))
			default:
				http.NotFound(w, r)
			}
		})
		imgSrv := httptest.NewServer(mediaHandler)
		t.Cleanup(imgSrv.Close)
		refreshedSrv := httptest.NewServer(mediaHandler)
		t.Cleanup(refreshedSrv.Close)

		fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
			f.baseURL = imgSrv.URL
			f.protocol.spec.MaxNativeBatch = 4
			f.protocol.spec.CommonCapabilities.Parameters = []generation.ParamSpec{{
				Key:           "aspect_ratio",
				Kind:          generation.ParamKindSelect,
				FallbackLabel: "Aspect Ratio",
				Default:       "1:1",
				Options: []generation.ParamOption{
					{Value: "1:1"},
					{Value: "16:9"},
				},
			}}
			f.protocol.setCancelCapability(generation.CancelCapabilityActive)
			f.protocol.setSubmit(func(ctx context.Context, conn generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
				aspectRatio, err := req.Params.String("aspect_ratio")
				if err != nil {
					return generation.SubmitOutcome{}, err
				}
				mu.Lock()
				submitCounts = append(submitCounts, req.Count)
				call := len(submitCounts)
				if call == 1 {
					initialPrompt = slices.Clone(req.Prompt)
					initialAspectRatio = aspectRatio
					initialInputMode = req.InputMode
					if len(req.Inputs) == 1 {
						initialBlobID = req.Inputs[0].BlobID
					}
				}
				mu.Unlock()
				if call == 1 {
					if conn.BaseURL != imgSrv.URL {
						return generation.SubmitOutcome{}, errors.New("expected initial base URL")
					}
					return generation.SubmitOutcome{
						DirectItems: []generation.DirectOutputItem{
							{Index: 0, Direct: &generation.DirectOutput{URL: imgSrv.URL + "/ok-1.png", MIMEType: "image/png"}},
							{Index: 1, Error: &generation.TaskError{Code: "content_safety_rejected"}},
							{Index: 2, Direct: &generation.DirectOutput{URL: imgSrv.URL + "/ok-3.png", MIMEType: "image/png"}},
							{Index: 3, Error: &generation.TaskError{Code: "request_timeout"}},
						},
					}, nil
				}
				if conn.BaseURL != refreshedSrv.URL {
					return generation.SubmitOutcome{}, errors.New("expected refreshed live base URL")
				}
				if req.InputMode != initialInputMode ||
					!reflect.DeepEqual(req.Prompt, initialPrompt) ||
					aspectRatio != initialAspectRatio ||
					len(req.Inputs) != 1 || req.Inputs[0].BlobID != initialBlobID {
					return generation.SubmitOutcome{}, errors.New("retry did not preserve frozen submit request fields")
				}
				if req.Count != 2 {
					return generation.SubmitOutcome{}, &generation.TaskError{Code: "bad_subset_count", Disposition: generation.FailureRejected}
				}
				retryEnteredOnce.Do(func() { close(retrySubmitEntered) })
				select {
				case <-retrySubmitRelease:
				case <-ctx.Done():
					return generation.SubmitOutcome{}, ctx.Err()
				}
				// 槽位 0 映射到候选 #1；槽位 1 故意缺项验证 shortfall 只落到候选 #3
				return generation.SubmitOutcome{
					DirectItems: []generation.DirectOutputItem{
						{Index: 0, Direct: &generation.DirectOutput{URL: refreshedSrv.URL + "/ok-1.png", MIMEType: "image/png"}},
					},
				}, nil
			})
		})
		input := fixture.importImageInput(0)
		submitted, commit, err := fixture.service.SubmitTask(fixture.ctx, generation.TaskSubmission{
			ProjectID: "project", NodeID: "node-nb-retry", NodeKind: generation.NodeKindImage,
			ProviderID: fixture.provider.ID, ModelID: fixture.modelID, InputMode: "reference",
			Params: map[string]string{"aspect_ratio": "16:9"},
			Prompt: asset.ArchivedPromptTokensFromText("冻结提示词"),
			Inputs: []generation.FrozenInput{input}, CandidateCount: 4,
		})
		noErr(t, err)
		commit()
		partial := fixture.waitTaskStatus(submitted.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusPartialSucceeded
		})
		if partial.SucceededCount != 2 || partial.FailedCount != 2 || partial.AdoptedVersionID == "" {
			t.Fatalf("initial partial = %#v", partial)
		}
		if gotInputsBefore := fixture.rowsCount(`SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?`, submitted.ID); gotInputsBefore != 0 {
			t.Fatalf("expected terminal task to clear frozen inputs, got %d", gotInputsBefore)
		}
		origAdopted := partial.AdoptedVersionID
		origCreatedAt := partial.CreatedAt
		origC0Asset := partial.Candidates[0].OutputAssetID
		origC2Asset := partial.Candidates[2].OutputAssetID

		// 首轮结束后修改供应商 BaseURL，验证重试刷新连接且保留冻结 prompt/params/input_mode/inputs
		_, err = fixture.service.UpdateProvider(fixture.ctx, generation.UpdateProviderInput{
			ID: fixture.provider.ID, Name: "Mock Provider", PresetID: "mockpreset",
			BaseURL: refreshedSrv.URL, APIKeyMode: generation.UpdateAPIKeyModeKeep,
			Models: []generation.ProviderModelInput{{
				ModelID: fixture.modelID, NodeKind: generation.NodeKindImage,
				Source: generation.ModelSourceBuiltin, Enabled: true,
			}},
		})
		noErr(t, err)

		events := make(chan platform.Change, 16)
		unsub := fixture.changes.Subscribe(func(change platform.Change) { events <- change })
		defer unsub()

		reopened, err := fixture.service.RetryFailedCandidates(fixture.ctx, submitted.ID)
		noErr(t, err)
		if reopened.ExecutionMode != generation.ExecutionModeNativeBatch {
			t.Fatalf("reopened execution_mode = %s, want native_batch", reopened.ExecutionMode)
		}
		if reopened.AdoptedVersionID != origAdopted || reopened.CreatedAt != origCreatedAt {
			t.Fatalf("retry changed adopted/createdAt: got (%s,%d) want (%s,%d)",
				reopened.AdoptedVersionID, reopened.CreatedAt, origAdopted, origCreatedAt)
		}
		waitChannel(t, retrySubmitEntered, "retry native_batch submit entered")
		if gotInputs := fixture.rowsCount(`SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?`, submitted.ID); gotInputs != 1 {
			t.Fatalf("frozen input rows during active retry = %d, want 1", gotInputs)
		}
		close(retrySubmitRelease)
		// 确认重开批次同时发布 provider/tasks_changed 恢复供应商锁
		sawProviderChange := false
		deadline := time.After(2 * time.Second)
	waitEvent:
		for !sawProviderChange {
			select {
			case ch := <-events:
				if ch.Resource == platform.ProviderResource && ch.ID == fixture.provider.ID && ch.Kind == "tasks_changed" {
					sawProviderChange = true
				}
			case <-deadline:
				break waitEvent
			}
		}
		if !sawProviderChange {
			t.Fatal("retry reopen did not publish provider/tasks_changed")
		}

		afterRetry := fixture.waitTaskStatus(submitted.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusPartialSucceeded && task.SucceededCount == 3 && task.FailedCount == 1
		})
		if afterRetry.AdoptedVersionID != origAdopted {
			t.Fatalf("retry hijacked adopted_version_id: got %s want %s", afterRetry.AdoptedVersionID, origAdopted)
		}
		if afterRetry.Candidates[0].OutputAssetID != origC0Asset || afterRetry.Candidates[2].OutputAssetID != origC2Asset {
			t.Fatalf("succeeded siblings mutated: %#v", afterRetry.Candidates)
		}
		if afterRetry.Candidates[1].Status != generation.TaskStatusSucceeded ||
			afterRetry.Candidates[3].Status != generation.TaskStatusFailed ||
			afterRetry.Candidates[3].ErrorCode != generation.CodeBatchOutputShortfall {
			t.Fatalf("positional outcome mapping wrong: c1=%#v c3=%#v", afterRetry.Candidates[1], afterRetry.Candidates[3])
		}
		mu.Lock()
		gotCounts := slices.Clone(submitCounts)
		mu.Unlock()
		if !slices.Equal(gotCounts, []int{4, 2}) {
			t.Fatalf("submit counts = %v, want [4 2]", gotCounts)
		}
	})

	t.Run("single_candidate_retry_and_ceiling_exceeded_fall_back_to_fanout", func(t *testing.T) {
		t.Parallel()
		var counts []int
		var mu sync.Mutex
		fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
			f.protocol.spec.MaxNativeBatch = 2
			f.protocol.setSubmit(func(_ context.Context, _ generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
				mu.Lock()
				counts = append(counts, req.Count)
				mu.Unlock()
				return generation.SubmitOutcome{
					Direct: &generation.DirectOutput{Body: newTrackedTestBody(testkit.PNG(4, 4)), Name: "ok.png", MIMEType: "image/png"},
				}, nil
			})
		})
		// 1) 失败 3 个而 MaxNativeBatch=2 -> RetryFailedCandidates 回退 fanout
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
				execution_snapshot_json,requested_count,execution_mode,succeeded_count,failed_count,created_at,updated_at,finished_at
			) VALUES('nb-cap','project','node-cap','image','partial_succeeded',?,?,'text-to-image',?,4,'native_batch',1,3,1,1,2)`,
				Args: []any{fixture.provider.ID, fixture.modelID,
					`{"version":1,"provider_id":"` + fixture.provider.ID + `","effective_base_url":"` + fixture.baseURL + `","model_id":"` + fixture.modelID + `","binding":"` + generation.ModelBinding("mock", fixture.modelID).String() + `","node_kind":"image","input_mode":"text-to-image","requested_count":4,"execution_mode":"native_batch"}`}},
			sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
				id,task_id,candidate_index,status,submit_evidence,created_at,updated_at,finished_at
			) VALUES('nc-0','nb-cap',0,'succeeded','accepted',1,1,2),
			        ('nc-1','nb-cap',1,'failed','rejected',1,1,2),
			        ('nc-2','nb-cap',2,'failed','rejected',1,1,2),
			        ('nc-3','nb-cap',3,'failed','rejected',1,1,2)`},
		)
		reopened, err := fixture.service.RetryFailedCandidates(fixture.ctx, "nb-cap")
		noErr(t, err)
		if reopened.ExecutionMode != generation.ExecutionModeFanout {
			t.Fatalf("exceeded ceiling execution_mode = %s, want fanout", reopened.ExecutionMode)
		}
		done := fixture.waitTaskStatus("nb-cap", func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusSucceeded
		})
		if done.SucceededCount != 4 {
			t.Fatalf("done = %#v", done)
		}
		mu.Lock()
		got := slices.Clone(counts)
		mu.Unlock()
		if !slices.Equal(got, []int{1, 1, 1}) {
			t.Fatalf("fanout fallback submit counts = %v, want [1 1 1]", got)
		}

		// 2) 单候选重试同样走 fanout (Count=1)，且不触碰未选中的失败兄弟 #2
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
				execution_snapshot_json,requested_count,execution_mode,succeeded_count,failed_count,created_at,updated_at,finished_at
			) VALUES('nb-single','project','node-single','image','failed',?,?,'text-to-image',?,2,'native_batch',0,2,1,1,2)`,
				Args: []any{fixture.provider.ID, fixture.modelID,
					`{"version":1,"provider_id":"` + fixture.provider.ID + `","effective_base_url":"` + fixture.baseURL + `","model_id":"` + fixture.modelID + `","binding":"` + generation.ModelBinding("mock", fixture.modelID).String() + `","node_kind":"image","input_mode":"text-to-image","requested_count":2,"execution_mode":"native_batch"}`}},
			sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
				id,task_id,candidate_index,status,submit_evidence,created_at,updated_at,finished_at
			) VALUES('ns-0','nb-single',0,'failed','rejected',1,1,2),
			        ('ns-1','nb-single',1,'failed','rejected',1,1,2)`},
		)
		singleReopen, err := fixture.service.RetryCandidate(fixture.ctx, "nb-single", 0)
		noErr(t, err)
		if singleReopen.ExecutionMode != generation.ExecutionModeFanout ||
			singleReopen.Candidates[0].Status != generation.TaskStatusPending ||
			singleReopen.Candidates[1].Status != generation.TaskStatusFailed {
			t.Fatalf("single retry reopen = %#v", singleReopen)
		}
		singleDone := fixture.waitTaskStatus("nb-single", func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusPartialSucceeded
		})
		if singleDone.Candidates[0].Status != generation.TaskStatusSucceeded ||
			singleDone.Candidates[1].Status != generation.TaskStatusFailed {
			t.Fatalf("single retry final = %#v", singleDone)
		}
	})
}

func TestRetryPreFlightRejectionsAndSnapshotIsolation(t *testing.T) {
	t.Parallel()
	fixture := newMediaTestFixture(t, nil)
	input := fixture.importImageInput(0)
	var submits atomic.Int64
	fixture.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
		submits.Add(1)
		return generation.SubmitOutcome{}, errors.New("must not submit")
	})

	seedBatch := func(id, nodeID, status, binding, inputAssetID, inputBlobID string) {
		t.Helper()
		snap := generation.ExecutionSnapshot{
			Version:          1,
			ProviderID:       fixture.provider.ID,
			EffectiveBaseURL: fixture.baseURL,
			ModelID:          fixture.modelID,
			Binding:          binding,
			NodeKind:         generation.NodeKindImage,
			InputMode:        "reference",
			Params:           map[string]string{"aspect_ratio": "16:9"},
			Prompt:           asset.ArchivedPromptTokensFromText("原始提示词"),
			RequestedCount:   2,
			ExecutionMode:    generation.ExecutionModeFanout,
		}
		if inputAssetID != "" {
			snap.Inputs = []generation.FrozenInputDescriptor{{
				SlotIndex: 0, Role: "reference", Kind: generation.NodeKindImage,
				Name: input.Name, AssetID: inputAssetID, BlobID: inputBlobID,
			}}
		}
		raw, err := json.Marshal(snap)
		noErr(t, err)
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
				execution_snapshot_json,requested_count,execution_mode,succeeded_count,failed_count,created_at,updated_at,finished_at
			) VALUES(?,'project',?,'image',?,?,?,'reference',?,2,'fanout',1,1,1,1,2)`,
				Args: []any{id, nodeID, status, fixture.provider.ID, fixture.modelID, string(raw)}},
			sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
				id,task_id,candidate_index,status,submit_evidence,created_at,updated_at,finished_at
			) VALUES(?,?,0,'succeeded','accepted',1,1,2),
			        (?,?,1,'failed','rejected',1,1,2)`, Args: []any{id + "-0", id, id + "-1", id}},
		)
	}

	diskMissingInput := fixture.importImageInput(1)
	diskBlob, err := fixture.assets.GetBlob(fixture.ctx, diskMissingInput.BlobID)
	noErr(t, err)
	noErr(t, os.Remove(filepath.Join(fixture.media.Root(), filepath.FromSlash(diskBlob.RelativePath))))

	binding := generation.ModelBinding("mock", fixture.modelID).String()
	seedBatch("missing-asset", "n-miss-a", "partial_succeeded", binding, "deleted-asset-id", input.BlobID)
	seedBatch("missing-blob", "n-miss-b", "partial_succeeded", binding, input.AssetID, "deleted-blob-id")
	seedBatch("missing-blob-file", "n-miss-bf", "partial_succeeded", binding, diskMissingInput.AssetID, diskMissingInput.BlobID)
	seedBatch("rebound", "n-rebind", "partial_succeeded", generation.ModelBinding("other", fixture.modelID).String(), "", "")
	seedBatch("ok-to-disable", "n-disable", "partial_succeeded", binding, "", "")

	// 缺失素材 / Blob 记录或物理文件均拒绝且不改状态
	for _, tc := range []struct {
		id       string
		wantCode string
	}{
		{"missing-asset", "asset_not_found"},
		{"missing-blob", "blob_not_found"},
		{"missing-blob-file", "blob_not_found"},
		{"rebound", "retry_model_binding_changed"},
	} {
		_, err := fixture.service.RetryFailedCandidates(fixture.ctx, tc.id)
		appErr, ok := platform.AsAppError(err)
		if !ok || appErr.Code != tc.wantCode {
			t.Fatalf("%s err = %v, want code %s", tc.id, err, tc.wantCode)
		}
		got, err := fixture.service.GetTask(fixture.ctx, tc.id)
		noErr(t, err)
		if got.Status != generation.TaskStatusPartialSucceeded || got.Candidates[1].Status != generation.TaskStatusFailed {
			t.Fatalf("%s mutated after rejected retry: %#v", tc.id, got)
		}
	}

	// 禁用模型拒绝
	_, err = fixture.service.UpdateProvider(fixture.ctx, generation.UpdateProviderInput{
		ID: fixture.provider.ID, Name: "Mock Provider", PresetID: "mockpreset",
		BaseURL: fixture.baseURL, APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: []generation.ProviderModelInput{{
			ModelID: fixture.modelID, NodeKind: generation.NodeKindImage,
			Source: generation.ModelSourceBuiltin, Enabled: false,
		}},
	})
	noErr(t, err)
	if _, err := fixture.service.RetryFailedCandidates(fixture.ctx, "ok-to-disable"); !errors.Is(err, generation.ErrModelDisabled) {
		t.Fatalf("disabled model err = %v, want ErrModelDisabled", err)
	}
	if submits.Load() != 0 {
		t.Fatalf("rejected retries issued %d remote submits", submits.Load())
	}
}

func TestStaleAttemptAPollWorkerDoesNotOverwriteRetriedAttemptB(t *testing.T) {
	t.Parallel()
	pollEntered := make(chan struct{})
	pollRelease := make(chan struct{})
	var firstOnce sync.Once

	f := newFanoutTestFixture(t, generation.NodeKindVideo, func(mf *mediaTestFixture) {
		mf.protocol.setPoll(func(ctx context.Context, _ generation.Connection, handle generation.RemoteHandle) (generation.PollResult, error) {
			if handle.ID == "rem-attempt-A" {
				firstOnce.Do(func() {
					close(pollEntered)
					select {
					case <-pollRelease:
					case <-ctx.Done():
					}
				})
				return generation.PollResult{
					Status: generation.RemoteStatusFailed,
					Error:  &generation.TaskError{Code: "stale_attempt_failed"},
				}, nil
			}
			return generation.PollResult{Status: generation.RemoteStatusRunning, Progress: 0.45}, nil
		})
	})
	snapshot := `{"version":1,"provider_id":"` + f.provider.ID + `","effective_base_url":"` + f.baseURL + `","model_id":"` + f.modelID + `","binding":"` + generation.ModelBinding("mock", f.modelID).String() + `","node_kind":"video","input_mode":"text-to-video","cancel_capability":"active"}`
	mustExec(t, f.store,
		sqlite.Statement{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
			execution_snapshot_json,requested_count,execution_mode,created_at,updated_at
		) VALUES('stale-poll','project','node-sp','video','running',?,?,'text-to-video',?,2,'fanout',1,1)`,
			Args: []any{f.provider.ID, f.modelID, snapshot}},
		sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
			id,task_id,candidate_index,status,submit_evidence,remote_task_id,remote_meta_json,next_poll_at,created_at,updated_at
		) VALUES('sp-0','stale-poll',0,'succeeded','accepted','','{}',0,1,1),
		        ('sp-1','stale-poll',1,'running','accepted','rem-attempt-A','{}',1,1,1)`},
	)
	f.clock.Advance(2 * time.Second)
	waitChannel(t, pollEntered, "attempt A poll worker entered")

	// 模拟 attempt A 已失败后原地重试，候选 #1 换发 rem-attempt-B
	mustExec(t, f.store, sqlite.Statement{
		SQL: `UPDATE generation_task_candidates SET remote_task_id='rem-attempt-B', status='running', error_code='', next_poll_at=9999999999999 WHERE id='sp-1'`,
	})
	close(pollRelease)
	// 等待后台轮询 worker 退出后再复核状态未被 stale attempt A 覆写
	time.Sleep(80 * time.Millisecond)
	latest, err := f.service.GetTask(f.ctx, "stale-poll")
	noErr(t, err)
	if latest.Candidates[1].Status != generation.TaskStatusRunning || latest.Candidates[1].ErrorCode != "" {
		t.Fatalf("stale poll worker clobbered retried attempt B: %#v", latest.Candidates[1])
	}
}

func TestRetryMidFlightStartupRecoveryPreservesSucceededAndNeverResubmitsAmbiguous(t *testing.T) {
	t.Parallel()
	dbPath := t.TempDir() + "/retry-recovery.db"
	dataDir := t.TempDir()
	migrations := append(asset.Migrations(), generation.Migrations()...)
	store := testkit.OpenStoreAt(t, dbPath, migrations...)
	changes := testkit.NewChanges(t)
	service1 := newRegisteredService(t, store, changes, dataDir)
	provider := createTaskTestProvider(t, service1, "恢复账号")
	noErr(t, service1.Close())

	seedBlobAndMediaAsset(t, store, "asset-orig", "project", generation.NodeKindImage, "blob-orig", asset.StatusReady)
	// 模拟原地重试中途崩溃：[0: succeeded, 1: submitting(ambiguous), 2: submitting(not_sent)]
	mustExec(t, store,
		sqlite.Statement{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
			requested_count,execution_mode,succeeded_count,adopted_version_id,created_at,updated_at
		) VALUES('mid-retry','project','node-mr','image','submitting',?,'image-01','text-to-image',
			3,'native_batch',1,'ver-orig',1,2)`, Args: []any{provider.ID}},
		sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
			id,task_id,candidate_index,status,submit_evidence,output_asset_id,created_at,updated_at,finished_at
		) VALUES('mr-0','mid-retry',0,'succeeded','accepted','asset-orig',1,1,2),
		        ('mr-1','mid-retry',1,'submitting','ambiguous',NULL,1,2,0),
		        ('mr-2','mid-retry',2,'submitting','not_sent',NULL,1,2,0)`},
	)

	store2 := testkit.OpenStoreAt(t, dbPath, migrations...)
	service2 := newRegisteredService(t, store2, testkit.NewChanges(t), dataDir)
	noErr(t, service2.Start(context.Background(), generation.EngineOptions{GlobalSlotLimit: 2, PerProviderSlotLimit: 1}))
	t.Cleanup(func() { _ = service2.Close() })

	recovered, err := service2.GetTask(context.Background(), "mid-retry")
	noErr(t, err)
	if recovered.Status != generation.TaskStatusUncertain || recovered.AdoptedVersionID != "ver-orig" {
		t.Fatalf("recovered parent = %#v", recovered)
	}
	if recovered.Candidates[0].Status != generation.TaskStatusSucceeded ||
		recovered.Candidates[0].OutputAssetID != "asset-orig" {
		t.Fatalf("succeeded sibling mutated during recovery: %#v", recovered.Candidates[0])
	}
	if recovered.Candidates[1].Status != generation.TaskStatusUncertain ||
		recovered.Candidates[1].SubmitEvidence != generation.SubmitEvidenceAmbiguous ||
		recovered.Candidates[1].ErrorCode != generation.CodeSubmitInterruptedUncertain {
		t.Fatalf("ambiguous candidate not settled uncertain: %#v", recovered.Candidates[1])
	}
	if recovered.Candidates[2].Status != generation.TaskStatusFailed ||
		recovered.Candidates[2].ErrorCode != generation.CodeLocalQueuedInterrupted {
		t.Fatalf("not_sent candidate not settled failed: %#v", recovered.Candidates[2])
	}
}

func TestRetryNativeBatchPreUploadQuitAndStaleRefreshIsolation(t *testing.T) {
	t.Parallel()

	t.Run("pause_for_quit_during_native_batch_retry_preupload_settles_only_not_sent_subset", func(t *testing.T) {
		t.Parallel()
		uploadEntered := make(chan struct{})
		uploadRelease := make(chan struct{})
		var once sync.Once
		fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
			f.protocol.spec.MaxNativeBatch = 4
			f.protocol.spec.UploadSupport = []generation.UploadRequirement{{
				Purpose: "test_input", InputKinds: []string{generation.NodeKindImage},
			}}
			uploader := &mediaTestUploader{}
			uploader.setUploadFn(func(ctx context.Context, _ generation.Connection, _ generation.FileUploadInput) (string, error) {
				once.Do(func() { close(uploadEntered) })
				select {
				case <-uploadRelease:
					return "ref://1", nil
				case <-ctx.Done():
					return "", ctx.Err()
				}
			})
			f.uploader = uploader
		})
		input := fixture.importImageInput(0)
		snap := generation.ExecutionSnapshot{
			Version:          1,
			ProviderID:       fixture.provider.ID,
			EffectiveBaseURL: fixture.baseURL,
			ModelID:          fixture.modelID,
			Binding:          generation.ModelBinding("mock", fixture.modelID).String(),
			NodeKind:         generation.NodeKindImage,
			InputMode:        "reference",
			Params:           map[string]string{},
			Prompt:           asset.ArchivedPromptTokensFromText("重试预上传"),
			Inputs: []generation.FrozenInputDescriptor{{
				SlotIndex: 0, Role: "reference", Kind: generation.NodeKindImage,
				Name: input.Name, AssetID: input.AssetID, BlobID: input.BlobID,
			}},
			RequestedCount: 3,
			ExecutionMode:  generation.ExecutionModeNativeBatch,
			UploadPurposes: []string{"test_input"},
		}
		rawSnap, err := json.Marshal(snap)
		noErr(t, err)
		outputAsset := fixture.importImageInput(1)
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
				execution_snapshot_json,submit_evidence,requested_count,execution_mode,
				succeeded_count,failed_count,created_at,updated_at,finished_at
			) VALUES('nb-pq','project','node-nb-pq','image','partial_succeeded',?,?,'reference',
				?,'accepted',3,'native_batch',1,2,1,1,2)`,
				Args: []any{fixture.provider.ID, fixture.modelID, string(rawSnap)}},
			sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
				id,task_id,candidate_index,status,submit_evidence,output_asset_id,created_at,updated_at,finished_at
			) VALUES('npq-0','nb-pq',0,'succeeded','accepted',?,1,1,2),
			        ('npq-1','nb-pq',1,'failed','rejected',NULL,1,1,2),
			        ('npq-2','nb-pq',2,'failed','rejected',NULL,1,1,2)`,
				Args: []any{outputAsset.AssetID}},
		)
		_, err = fixture.service.RetryFailedCandidates(fixture.ctx, "nb-pq")
		noErr(t, err)
		waitChannel(t, uploadEntered, "native_batch retry pre-upload entered")
		noErr(t, fixture.service.PauseForQuit(fixture.ctx, time.Second))
		close(uploadRelease)

		got, err := fixture.service.GetTask(fixture.ctx, "nb-pq")
		noErr(t, err)
		if got.Status != generation.TaskStatusPartialSucceeded || got.SucceededCount != 1 || got.FailedCount != 2 {
			t.Fatalf("after quit pause = %#v", got)
		}
		if got.Candidates[0].Status != generation.TaskStatusSucceeded ||
			got.Candidates[0].OutputAssetID != outputAsset.AssetID ||
			got.Candidates[1].ErrorCode != generation.CodeLocalQueuedInterrupted ||
			got.Candidates[2].ErrorCode != generation.CodeLocalQueuedInterrupted {
			t.Fatalf("candidates after quit pause = %#v", got.Candidates)
		}
		fixture.service.ResumeFromQuit()
	})

	t.Run("stale_refresh_from_attempt_A_does_not_clobber_retried_attempt_B", func(t *testing.T) {
		t.Parallel()
		refreshEntered := make(chan struct{})
		refreshRelease := make(chan struct{})
		var once sync.Once
		f := newFanoutTestFixture(t, generation.NodeKindVideo, func(mf *mediaTestFixture) {
			mf.protocol.setPoll(func(ctx context.Context, _ generation.Connection, handle generation.RemoteHandle) (generation.PollResult, error) {
				if handle.ID == "rem-ref-A" {
					once.Do(func() {
						close(refreshEntered)
						select {
						case <-refreshRelease:
						case <-ctx.Done():
						}
					})
					return generation.PollResult{
						Status: generation.RemoteStatusFailed,
						Error:  &generation.TaskError{Code: "stale_refresh_fail"},
					}, nil
				}
				return generation.PollResult{Status: generation.RemoteStatusRunning}, nil
			})
		})
		snapshot := `{"version":1,"provider_id":"` + f.provider.ID + `","effective_base_url":"` + f.baseURL + `","model_id":"` + f.modelID + `","binding":"` + generation.ModelBinding("mock", f.modelID).String() + `","node_kind":"video","input_mode":"text-to-video","cancel_capability":"active"}`
		mustExec(t, f.store,
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
				execution_snapshot_json,requested_count,execution_mode,created_at,updated_at
			) VALUES('stale-ref','project','node-sr','video','uncertain',?,?,'text-to-video',?,2,'fanout',1,1)`,
				Args: []any{f.provider.ID, f.modelID, snapshot}},
			sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
				id,task_id,candidate_index,status,submit_evidence,remote_task_id,remote_meta_json,created_at,updated_at
			) VALUES('sr-0','stale-ref',0,'succeeded','accepted','','{}',1,1),
			        ('sr-1','stale-ref',1,'uncertain','accepted','rem-ref-A','{}',1,1)`},
		)
		done := make(chan error, 1)
		go func() {
			_, err := f.service.RefreshCandidate(f.ctx, "stale-ref", 1)
			done <- err
		}()
		waitChannel(t, refreshEntered, "attempt A refresh entered")
		mustExec(t, f.store, sqlite.Statement{
			SQL: `UPDATE generation_task_candidates SET remote_task_id='rem-ref-B', status='running', error_code='', next_poll_at=9999999999999 WHERE id='sr-1'`,
		})
		close(refreshRelease)
		noErr(t, <-done)
		latest, err := f.service.GetTask(f.ctx, "stale-ref")
		noErr(t, err)
		if latest.Candidates[1].Status != generation.TaskStatusRunning || latest.Candidates[1].ErrorCode != "" {
			t.Fatalf("stale refresh clobbered retried attempt B: %#v", latest.Candidates[1])
		}
	})
}
