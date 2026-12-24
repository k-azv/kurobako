package generation_test

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestCandidateSchemaConstraintsAndPartialSucceededIsolation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store := newTaskStore(t)

	mustExec(t, store,
		sqlite.Statement{SQL: "INSERT INTO projects(id,name,viewport_x,viewport_y,viewport_zoom,created_at,updated_at) VALUES('p','P',0,0,1,1,1)"},
		sqlite.Statement{SQL: `INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,created_at) VALUES('b0','image','image/png','b0.png',1,1),('b1','image','image/png','b1.png',1,2)`},
		sqlite.Statement{SQL: `INSERT INTO project_assets(id,project_id,kind,blob_id,text_body,name,created_at) VALUES('a0','p','image','b0','','img0',1),('a1','p','image','b1','','img1',2)`},
		sqlite.Statement{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
			requested_count,execution_mode,succeeded_count,failed_count,cancelled_count,uncertain_count,
			adopted_version_id,created_at,updated_at
		) VALUES('t1','p','n1','image','partial_succeeded','provider','model','text-to-image',2,'native_batch',1,1,0,0,'v-missing',1,1)`},
		sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
			id,task_id,candidate_index,status,submit_evidence,output_asset_id,created_at,updated_at
		) VALUES('c0','t1',0,'succeeded','accepted','a0',1,1),('c1','t1',1,'failed','accepted',NULL,1,1)`},
		sqlite.Statement{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,candidate_index,version_number,output_asset_id,created_at)
			VALUES('v0','p','n1','t1',0,1,'a0',1),('v1','p','n1','t1',1,2,'a1',2)`},
	)

	// partial_succeeded 仅允许出现在父任务，候选表必须拒绝
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_task_candidates(id,task_id,candidate_index,status,created_at,updated_at)
			VALUES('c-bad','t1',2,'partial_succeeded',1,1)`,
	}}); err == nil {
		t.Fatal("candidate table accepted partial_succeeded status")
	}

	// 同任务同 candidate_index 必须唯一
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_task_candidates(id,task_id,candidate_index,status,created_at,updated_at)
			VALUES('c-dup','t1',0,'pending',1,1)`,
	}}); err == nil {
		t.Fatal("duplicate (task_id, candidate_index) accepted in candidates table")
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,candidate_index,version_number,output_asset_id,created_at)
			VALUES('v-dup','p','n1','t1',0,3,'a0',3)`,
	}}); err == nil {
		t.Fatal("duplicate (task_id, candidate_index) accepted in versions table")
	}

	// partial_succeeded 为终态，不持节点锁也不持项目锁
	locked, err := generation.HasNonTerminalProjectTasks(ctx, store, "p")
	noErr(t, err)
	if locked {
		t.Fatal("partial_succeeded unexpectedly holds project lock")
	}

	// 删除首采版本与无引用素材不受 adopted_version_id 门闩阻断，且候选/任务 output_asset_id 自动置 NULL
	mustExec(t, store,
		sqlite.Statement{SQL: `UPDATE generation_tasks SET output_asset_id='a0', adopted_version_id='v0' WHERE id='t1'`},
		sqlite.Statement{SQL: `DELETE FROM generation_versions WHERE id='v0'`},
		sqlite.Statement{SQL: `DELETE FROM project_assets WHERE id='a0'`},
	)
	taskAsset := mustQuery(t, store, `SELECT COALESCE(output_asset_id,''), adopted_version_id FROM generation_tasks WHERE id='t1'`).Values
	if taskAsset[0][0] != "" || taskAsset[0][1] != "v0" {
		t.Fatalf("task output_asset_id / adopted_version_id = %#v", taskAsset)
	}
	candAsset := mustQuery(t, store, `SELECT COALESCE(output_asset_id,'') FROM generation_task_candidates WHERE id='c0'`).Values
	if candAsset[0][0] != "" {
		t.Fatalf("candidate output_asset_id = %#v, want empty", candAsset)
	}

	// 删除任务时级联清理候选行
	mustExec(t, store, generation.DeleteProjectStatements("p")...)
	if count := testkit.RowCount(t, store, `SELECT COUNT(*) FROM generation_task_candidates`); count != 0 {
		t.Fatalf("candidates after project delete = %d, want 0", count)
	}
}

func TestNativeBatchImagePersistsAllURLsBeforeDownloadAndArchivesIndependently(t *testing.T) {
	t.Parallel()
	png0 := testkit.PNG(6, 4)
	png1 := testkit.PNG(8, 5)
	png2 := testkit.PNG(10, 6)
	var downloadGate = make(chan struct{})
	var firstDownloadHit = make(chan struct{}, 1)
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/img-0.png":
			select {
			case firstDownloadHit <- struct{}{}:
			default:
			}
			<-downloadGate
			writer.Header().Set("Content-Type", "image/png")
			_, _ = writer.Write(png0)
		case "/img-1.png":
			writer.Header().Set("Content-Type", "image/png")
			_, _ = writer.Write(png1)
		case "/img-2.png":
			writer.Header().Set("Content-Type", "image/png")
			_, _ = writer.Write(png2)
		default:
			http.NotFound(writer, request)
		}
	}))
	t.Cleanup(server.Close)

	var seenCount atomic.Int64
	var evidenceBeforeHTTP []string
	var evidenceMu sync.Mutex
	var fixture *mediaTestFixture
	fixture = newMediaTestFixture(t, func(f *mediaTestFixture) {
		f.baseURL = server.URL
		f.protocol.spec.MaxNativeBatch = 9
		f.options.GlobalSlotLimit = 4
		f.options.PerProviderSlotLimit = 4
		f.options.Hooks = &generation.EngineTestHooks{
			OnBeforeSubmitHTTP: func(_ context.Context, _ string) {
				rows := mustQuery(t, f.store, `SELECT submit_evidence FROM generation_task_candidates ORDER BY candidate_index ASC`).Values
				evidenceMu.Lock()
				for _, row := range rows {
					evidenceBeforeHTTP = append(evidenceBeforeHTTP, row[0].(string))
				}
				evidenceMu.Unlock()
			},
		}
		f.protocol.setSubmit(func(_ context.Context, _ generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
			seenCount.Store(int64(req.Count))
			return generation.SubmitOutcome{
				DirectItems: []generation.DirectOutputItem{
					{Index: 0, Direct: &generation.DirectOutput{URL: server.URL + "/img-0.png", Name: "0.png", MIMEType: "image/png"}},
					{Index: 1, Direct: &generation.DirectOutput{URL: server.URL + "/img-1.png", Name: "1.png", MIMEType: "image/png"}},
					{Index: 2, Direct: &generation.DirectOutput{URL: server.URL + "/img-2.png", Name: "2.png", MIMEType: "image/png"}},
				},
			}, nil
		})
	})

	input := fixture.importImageInput(0)
	summary, commit, err := fixture.service.SubmitTask(fixture.ctx, generation.TaskSubmission{
		ProjectID: "project", NodeID: "node-native-3", NodeKind: generation.NodeKindImage,
		ProviderID: fixture.provider.ID, ModelID: fixture.modelID, InputMode: "reference",
		Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("batch draw")},
		Params: map[string]string{}, Inputs: []generation.FrozenInput{input}, CandidateCount: 3,
	})
	noErr(t, err)
	if summary.RequestedCount != 3 || summary.ExecutionMode != generation.ExecutionModeNativeBatch || len(summary.Candidates) != 3 {
		t.Fatalf("submit summary = %#v", summary)
	}
	commit()

	// 在 #0 下载阻塞期间，#0/#1/#2 全部直出 URL 必须已落盘，且 #1 与 #2 独立并发归档成功、冻结输入仍保持 pinned
	<-firstDownloadHit
	rawMetas := mustQuery(t, fixture.store, `SELECT candidate_index, remote_meta_json FROM generation_task_candidates WHERE task_id=? ORDER BY candidate_index`, summary.ID).Values
	if len(rawMetas) != 3 {
		t.Fatalf("candidate rows = %d, want 3", len(rawMetas))
	}
	for i, row := range rawMetas {
		if !strings.Contains(row[1].(string), "/img-") {
			t.Fatalf("candidate %d url not persisted before download: %s", i, row[1])
		}
	}

	mid := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.SucceededCount == 2
	})
	if mid.Status != generation.TaskStatusArchiving {
		t.Fatalf("mid status = %s, want archiving", mid.Status)
	}
	if mid.AdoptedVersionID == "" {
		t.Fatal("first succeeded candidate did not set adopted_version_id")
	}
	if count := fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID); count != 1 {
		t.Fatalf("frozen inputs dropped before parent terminal: count=%d", count)
	}

	// 放行 #0 后全部收敛为 succeeded，释放冻结输入，且只有首个成功候选 AdoptAsCurrent=true
	close(downloadGate)
	final := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSucceeded
	})
	if seenCount.Load() != 3 || final.SucceededCount != 3 || final.FailedCount != 0 ||
		final.CancelledCount != 0 || final.UncertainCount != 0 || final.AdoptedVersionID != mid.AdoptedVersionID {
		t.Fatalf("final = %#v, seenCount=%d", final, seenCount.Load())
	}
	evidenceMu.Lock()
	gotEvidence := slices.Clone(evidenceBeforeHTTP)
	evidenceMu.Unlock()
	if !slices.Equal(gotEvidence, []string{"ambiguous", "ambiguous", "ambiguous"}) {
		t.Fatalf("evidence before HTTP = %v, want all ambiguous", gotEvidence)
	}
	if count := fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID); count != 0 {
		t.Fatalf("frozen inputs retained after terminal: count=%d", count)
	}
	if fixture.protocol.submitCount() != 1 {
		t.Fatalf("submit count = %d, want 1", fixture.protocol.submitCount())
	}
	versions, err := generation.ListNodeVersionRows(fixture.ctx, fixture.store, "node-native-3")
	noErr(t, err)
	if len(versions) != 3 {
		t.Fatalf("versions = %#v, want 3", versions)
	}
	indices := []int{versions[0].CandidateIndex, versions[1].CandidateIndex, versions[2].CandidateIndex}
	slices.Sort(indices)
	if !slices.Equal(indices, []int{0, 1, 2}) {
		t.Fatalf("version candidate indices = %v, want [0 1 2]", indices)
	}
	adoptions := fixture.builder.adoptFlags()
	if len(adoptions) != 3 || !adoptions[0] || adoptions[1] || adoptions[2] {
		t.Fatalf("adopt flags = %v, want [true false false]", adoptions)
	}
	versionByCand := map[int]int{}
	for _, v := range versions {
		versionByCand[v.CandidateIndex] = v.VersionNumber
	}
	for _, cand := range final.Candidates {
		if cand.VersionNumber != versionByCand[cand.CandidateIndex] || cand.VersionNumber <= 0 {
			t.Fatalf("candidate %d version_number = %d, want %d", cand.CandidateIndex, cand.VersionNumber, versionByCand[cand.CandidateIndex])
		}
		if cand.AllowedActions == nil || len(cand.AllowedActions) != 0 {
			t.Fatalf("terminal candidate %d allowed_actions = %#v, want []", cand.CandidateIndex, cand.AllowedActions)
		}
	}
}

func TestNativeBatchMixedFailuresRefreshAndAbandon(t *testing.T) {
	t.Parallel()
	png0 := testkit.PNG(4, 4)
	var transientFails atomic.Int64
	var failTransient atomic.Bool
	failTransient.Store(true)
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/ok.png":
			writer.Header().Set("Content-Type", "image/png")
			_, _ = writer.Write(png0)
		case "/expired.png":
			http.Error(writer, "gone", http.StatusNotFound)
		case "/flaky.png":
			if failTransient.Load() {
				transientFails.Add(1)
				http.Error(writer, "busy", http.StatusInternalServerError)
				return
			}
			writer.Header().Set("Content-Type", "image/png")
			_, _ = writer.Write(png0)
		default:
			http.NotFound(writer, request)
		}
	}))
	t.Cleanup(server.Close)

	fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
		f.baseURL = server.URL
		f.protocol.spec.MaxNativeBatch = 9
		f.options.GlobalSlotLimit = 4
		f.options.PerProviderSlotLimit = 4
		f.protocol.setSubmit(func(_ context.Context, _ generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
			return generation.SubmitOutcome{
				DirectItems: []generation.DirectOutputItem{
					{Index: 0, Direct: &generation.DirectOutput{URL: server.URL + "/ok.png", Name: "0.png", MIMEType: "image/png"}},
					{Index: 1, Direct: &generation.DirectOutput{URL: server.URL + "/expired.png", Name: "1.png", MIMEType: "image/png"}},
					{Index: 2, Direct: &generation.DirectOutput{URL: server.URL + "/flaky.png", Name: "2.png", MIMEType: "image/png"}},
					{Index: 3, Error: &generation.TaskError{Code: "content_blocked", Disposition: generation.FailureRejected}},
				},
			}, nil
		})
	})

	input := fixture.importImageInput(0)
	summary, commit, err := fixture.service.SubmitTask(fixture.ctx, generation.TaskSubmission{
		ProjectID: "project", NodeID: "node-mixed", NodeKind: generation.NodeKindImage,
		ProviderID: fixture.provider.ID, ModelID: fixture.modelID, InputMode: "reference",
		Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("mixed")},
		Params: map[string]string{}, Inputs: []generation.FrozenInput{input}, CandidateCount: 4,
	})
	noErr(t, err)
	commit()

	// 推进退避定时器让候选 #2 的 500 重试耗尽转 uncertain
	for step := 0; step < 3; step++ {
		fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
			return task.SucceededCount == 1 && task.FailedCount == 2
		})
		want := []time.Duration{time.Second, 2 * time.Second, 4 * time.Second}[step]
		fixture.clock.WaitAfter(t, want)
		fixture.clock.Advance(want)
	}
	uncertain := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusUncertain
	})
	if uncertain.SucceededCount != 1 || uncertain.FailedCount != 2 || uncertain.UncertainCount != 1 {
		t.Fatalf("uncertain counts = %#v", uncertain)
	}
	if !slices.Contains(uncertain.AllowedActions, generation.TaskActionRefresh) ||
		!slices.Contains(uncertain.AllowedActions, generation.TaskActionAbandon) {
		t.Fatalf("allowed actions = %#v, want refresh + abandon", uncertain.AllowedActions)
	}
	if count := fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID); count != 1 {
		t.Fatalf("frozen inputs released while candidate uncertain: count=%d", count)
	}

	// 人工刷新仅重新下载候选 #2，最终收敛为 partial_succeeded（2 成功 + 2 失败）并释放冻结输入
	failTransient.Store(false)
	refreshed, err := fixture.service.RefreshTask(fixture.ctx, summary.ID)
	noErr(t, err)
	if refreshed.Status != generation.TaskStatusArchiving {
		t.Fatalf("refreshed status = %s, want archiving", refreshed.Status)
	}
	final := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusPartialSucceeded
	})
	if final.SucceededCount != 2 || final.FailedCount != 2 || final.UncertainCount != 0 || final.Candidates[2].VersionID == "" {
		t.Fatalf("final = %#v", final)
	}
	if fixture.protocol.submitCount() != 1 {
		t.Fatalf("submit count = %d, want 1", fixture.protocol.submitCount())
	}
	if count := fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID); count != 0 {
		t.Fatalf("frozen inputs retained after partial_succeeded: count=%d", count)
	}
}

func TestNativeBatchRestartRecoveryResumesRemainingDownloadsWithoutResubmit(t *testing.T) {
	t.Parallel()
	png0 := testkit.PNG(5, 5)
	png1 := testkit.PNG(6, 6)
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "image/png")
		if request.URL.Path == "/0.png" {
			_, _ = writer.Write(png0)
			return
		}
		_, _ = writer.Write(png1)
	}))
	t.Cleanup(server.Close)

	fixture := prepareMediaTestFixture(t, func(f *mediaTestFixture) {
		f.baseURL = server.URL
		f.protocol.spec.MaxNativeBatch = 9
		f.options.GlobalSlotLimit = 4
		f.options.PerProviderSlotLimit = 4
	})

	// 模拟下载 #0 已完成，#1 仍在 archiving 且直出 URL 已落盘的崩溃后重启现场
	mustExec(t, fixture.store,
		sqlite.Statement{SQL: `INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,created_at) VALUES('blob-done-0','image','image/png','done0.png',1,1)`},
		sqlite.Statement{SQL: `INSERT INTO project_assets(id,project_id,kind,blob_id,text_body,name,created_at) VALUES('done-0','project','image','blob-done-0','','done-0',1)`},
		sqlite.Statement{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
			execution_snapshot_json,submit_evidence,requested_count,execution_mode,
			succeeded_count,adopted_version_id,output_asset_id,created_at,updated_at
		) VALUES('crash-batch','project','node-crash','image','archiving',?,?, 'text-to-image',
			?,'accepted',2,'native_batch',1,'ver-0','done-0',1,1)`,
			Args: []any{fixture.provider.ID, fixture.modelID, mockRecoverySnapshot(t, fixture.provider.ID, server.URL)},
		},
		sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
			id,task_id,candidate_index,status,submit_evidence,remote_meta_json,output_asset_id,progress,created_at,updated_at,finished_at
		) VALUES
			('crash-c0','crash-batch',0,'succeeded','accepted','{}','done-0',1,1,1,1),
			('crash-c1','crash-batch',1,'archiving','accepted',?,NULL,0,1,1,0)`,
			Args: []any{`{"direct_output":{"url":"` + server.URL + `/1.png","name":"1.png","mime_type":"image/png"}}`},
		},
		sqlite.Statement{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,candidate_index,version_number,output_asset_id,created_at)
			VALUES('ver-0','project','node-crash','crash-batch',0,99,'done-0',1)`},
	)

	noErr(t, fixture.service.Start(fixture.ctx, fixture.options))
	final := fixture.waitTaskStatus("crash-batch", func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSucceeded
	})
	if final.SucceededCount != 2 || final.Candidates[0].VersionID != "ver-0" || final.Candidates[1].VersionID == "" {
		t.Fatalf("recovered batch = %#v", final)
	}
	if fixture.protocol.submitCount() != 0 {
		t.Fatalf("restart recovery re-submitted paid request: count=%d", fixture.protocol.submitCount())
	}
}

func TestNativeBatchAbandonPreservesSucceededCandidates(t *testing.T) {
	t.Parallel()
	png0 := testkit.PNG(5, 5)
	allowSecond := make(chan struct{})
	enteredCommit := make(chan struct{}, 1)
	releaseCommit := make(chan struct{})
	var hookSeq atomic.Int64
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/1.png" {
			<-allowSecond
		}
		writer.Header().Set("Content-Type", "image/png")
		_, _ = writer.Write(png0)
	}))
	t.Cleanup(server.Close)

	var fixture *mediaTestFixture
	var once sync.Once
	fixture = newMediaTestFixture(t, func(f *mediaTestFixture) {
		f.baseURL = server.URL
		f.protocol.spec.MaxNativeBatch = 9
		f.options.GlobalSlotLimit = 4
		f.options.PerProviderSlotLimit = 4
		f.options.Hooks = &generation.EngineTestHooks{
			OnBeforeArchiveCommit: func(_ context.Context, _ string) {
				if hookSeq.Add(1) == 2 {
					once.Do(func() {
						enteredCommit <- struct{}{}
						<-releaseCommit
					})
				}
			},
		}
		f.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
			return generation.SubmitOutcome{
				DirectItems: []generation.DirectOutputItem{
					{Index: 0, Direct: &generation.DirectOutput{URL: server.URL + "/0.png", Name: "0.png", MIMEType: "image/png"}},
					{Index: 1, Direct: &generation.DirectOutput{URL: server.URL + "/1.png", Name: "1.png", MIMEType: "image/png"}},
				},
			}, nil
		})
	})
	var closeAllow, closeRelease sync.Once
	t.Cleanup(func() {
		closeAllow.Do(func() { close(allowSecond) })
		closeRelease.Do(func() { close(releaseCommit) })
	})

	input := fixture.importImageInput(0)
	summary, commit, err := fixture.service.SubmitTask(fixture.ctx, generation.TaskSubmission{
		ProjectID: "project", NodeID: "node-abandon", NodeKind: generation.NodeKindImage,
		ProviderID: fixture.provider.ID, ModelID: fixture.modelID, InputMode: "reference",
		Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("abandon race")},
		Params: map[string]string{}, Inputs: []generation.FrozenInput{input}, CandidateCount: 2,
	})
	noErr(t, err)
	commit()

	fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.SucceededCount == 1
	})
	closeAllow.Do(func() { close(allowSecond) })
	<-enteredCommit
	abandoned, err := fixture.service.AbandonTask(fixture.ctx, summary.ID)
	closeRelease.Do(func() { close(releaseCommit) })
	noErr(t, err)
	if abandoned.Status != generation.TaskStatusPartialSucceeded || abandoned.SucceededCount != 1 || abandoned.FailedCount != 0 {
		t.Fatalf("abandoned = %#v", abandoned)
	}
	if count := fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID); count != 0 {
		t.Fatalf("frozen inputs after abandon = %d, want 0", count)
	}
	if count := fixture.rowsCount("SELECT COUNT(*) FROM generation_versions WHERE task_id=?", summary.ID); count != 1 {
		t.Fatalf("versions after abandon race = %d, want 1", count)
	}
	if err := generation.EnsureNodeWritable(fixture.ctx, fixture.store, "node-abandon"); err != nil {
		t.Fatalf("node still locked after abandon: %v", err)
	}
}

func TestRestoreAndClonePreserveCandidateIndexIsolation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store := testkit.OpenStore(t, append(asset.Migrations(), generation.Migrations()...)...)
	mustExec(t, store,
		sqlite.Statement{SQL: `INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,created_at) VALUES('b0','image','image/png','b0.png',1,1),('b2','image','image/png','b2.png',1,2),('b3','image','image/png','b3.png',1,3)`},
		sqlite.Statement{SQL: `INSERT INTO project_assets(id,project_id,kind,blob_id,text_body,created_at) VALUES('a0','p1','image','b0','',1),('a2','p1','image','b2','',2),('a3','p1','image','b3','',3),('dst-a0','p2','image','b0','',1),('dst-a2','p2','image','b2','',2),('dst-a3','p2','image','b3','',3)`},
		sqlite.Statement{SQL: `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,requested_count,execution_mode,succeeded_count,failed_count,created_at,updated_at)
			VALUES('batch-sparse','p1','n1','image','partial_succeeded','provider','model','text-to-image',4,'native_batch',3,1,1,1)`},
		sqlite.Statement{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,candidate_index,version_number,output_asset_id,created_at)
			VALUES('v0','p1','n1','batch-sparse',0,1,'a0',1),('v2','p1','n1','batch-sparse',2,2,'a2',2),('v3','p1','n1','batch-sparse',3,3,'a3',3)`},
	)
	// 先克隆验证 task_id 置 NULL 且 candidate_index 归 0
	cloneStmts, _, err := generation.CloneProjectVersionStatements(ctx, store, "p1", "p2",
		map[string]string{"n1": "dst-n1"},
		map[string]string{"a0": "dst-a0", "a2": "dst-a2", "a3": "dst-a3"},
	)
	noErr(t, err)
	mustExec(t, store, cloneStmts...)
	clonedRows := mustQuery(t, store, `SELECT COALESCE(task_id,''), candidate_index FROM generation_versions WHERE project_id='p2' ORDER BY version_number`).Values
	if len(clonedRows) != 3 {
		t.Fatalf("cloned rows = %#v", clonedRows)
	}
	for _, row := range clonedRows {
		if row[0] != "" || row[1] != int64(0) {
			t.Fatalf("cloned version not isolated: %#v", row)
		}
	}

	// 删除并按 (task_id, candidate_index) 恢复稀疏批次版本（重复占位的同 index 版本置 NULL）
	saved, err := generation.ListNodeVersionRows(ctx, store, "n1")
	noErr(t, err)
	mustExec(t, store, sqlite.Statement{SQL: `DELETE FROM generation_versions WHERE project_id='p1'`})
	saved = append(saved, generation.VersionRow{
		ID: "v2-dup", ProjectID: "p1", NodeID: "n1", TaskID: "batch-sparse",
		CandidateIndex: 2, VersionNumber: 4, OutputAssetID: "a2", CreatedAt: 4,
	})
	restoreStmts, err := generation.RestoreVersionStatements(ctx, store, saved)
	noErr(t, err)
	mustExec(t, store, restoreStmts...)
	restoredRows := mustQuery(t, store, `SELECT id, COALESCE(task_id,''), candidate_index FROM generation_versions WHERE project_id='p1' ORDER BY version_number`).Values
	want := []struct {
		id     string
		taskID string
		index  int64
	}{
		{"v0", "batch-sparse", 0},
		{"v2", "batch-sparse", 2},
		{"v3", "batch-sparse", 3},
		{"v2-dup", "", 2},
	}
	if len(restoredRows) != len(want) {
		t.Fatalf("restored rows = %#v", restoredRows)
	}
	for i, w := range want {
		if restoredRows[i][0] != w.id || restoredRows[i][1] != w.taskID || restoredRows[i][2] != w.index {
			t.Fatalf("restored[%d] = %#v, want %+v", i, restoredRows[i], w)
		}
	}
	_ = bytes.Equal
	_ = io.EOF
}
