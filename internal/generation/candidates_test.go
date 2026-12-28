package generation_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestFlatTaskSchemaConstraintsAndVersionLinkage(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store := newTaskStore(t)

	mustExec(t, store,
		sqlite.Statement{SQL: "INSERT INTO projects(id,name,viewport_x,viewport_y,viewport_zoom,created_at,updated_at) VALUES('p','P',0,0,1,1,1)"},
		sqlite.Statement{SQL: `INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,created_at) VALUES('b0','image','image/png','b0.png',1,1),('b1','image','image/png','b1.png',1,2)`},
		sqlite.Statement{SQL: `INSERT INTO project_assets(id,project_id,kind,blob_id,text_body,name,created_at) VALUES('a0','p','image','b0','','img0',1),('a1','p','image','b1','','img1',2)`},
		sqlite.Statement{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,
			output_asset_id,created_at,updated_at
		) VALUES
			('t0','p','n1','image','b-1',0,'succeeded','provider','model','text-to-image','a0',1,1),
			('t1','p','n1','image','b-1',1,'failed','provider','model','text-to-image',NULL,1,1)`},
		sqlite.Statement{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at)
			VALUES('v0','p','n1','t0',1,'a0',1),('v1','p','n1','t1',2,'a1',2)`},
	)

	// Persisted CHECK rejects partial_succeeded.
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at)
			VALUES('t-bad','p','n2','image','partial_succeeded','provider','model','text-to-image',1,1)`,
	}}); err == nil {
		t.Fatal("generation_tasks accepted partial_succeeded status")
	}
	// Unique partial index rejects duplicate version linkage for one flat task.
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at)
			VALUES('v-dup','p','n1','t0',3,'a0',3)`,
	}}); err == nil {
		t.Fatal("duplicate task_id accepted in generation_versions")
	}

	// Terminal sibling rows never hold project or node lock.
	locked, err := generation.HasNonTerminalProjectTasks(ctx, store, "p")
	noErr(t, err)
	if locked {
		t.Fatal("terminal batch unexpectedly holds project lock")
	}

	// Deleting version and unreferenced asset clears output_asset_id via ON DELETE SET NULL.
	mustExec(t, store,
		sqlite.Statement{SQL: `DELETE FROM generation_versions WHERE id='v0'`},
		sqlite.Statement{SQL: `DELETE FROM project_assets WHERE id='a0'`},
	)
	taskAsset := mustQuery(t, store, `SELECT COALESCE(output_asset_id,'') FROM generation_tasks WHERE id='t0'`).Values
	if taskAsset[0][0] != "" {
		t.Fatalf("task output_asset_id = %#v, want empty", taskAsset)
	}

	// Deleting project removes all project task rows.
	mustExec(t, store, generation.DeleteProjectStatements("p")...)
	if count := testkit.RowCount(t, store, `SELECT COUNT(*) FROM generation_tasks`); count != 0 {
		t.Fatalf("tasks after project delete = %d, want 0", count)
	}
}

func TestNativeBatchMixedFailuresRefreshAndAbandon(t *testing.T) {
	t.Parallel()
	png0 := testkit.PNG(4, 4)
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
		f.protocol.setSubmit(func(_ context.Context, _ generation.Connection, _ generation.SubmitRequest) (generation.SubmitOutcome, error) {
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

	for step := range 3 {
		testkit.Eventually(t, 5*time.Second, "batch stable before backoff", func() bool {
			rows, err := fixture.service.ListBatchTasks(fixture.ctx, summary.BatchID)
			return err == nil && len(rows) == 4 &&
				rows[0].Status == generation.TaskStatusSucceeded &&
				rows[1].Status == generation.TaskStatusFailed &&
				rows[3].Status == generation.TaskStatusFailed
		})
		want := []time.Duration{time.Second, 2 * time.Second, 4 * time.Second}[step]
		fixture.clock.WaitAfter(t, want)
		fixture.clock.Advance(want)
	}
	testkit.Eventually(t, 5*time.Second, "flaky sibling reaches uncertain", func() bool {
		rows, err := fixture.service.ListBatchTasks(fixture.ctx, summary.BatchID)
		return err == nil && len(rows) == 4 && rows[2].Status == generation.TaskStatusUncertain
	})
	rows, err := fixture.service.ListBatchTasks(fixture.ctx, summary.BatchID)
	noErr(t, err)
	if !slices.Contains(rows[2].AllowedActions, generation.TaskActionRefresh) ||
		!slices.Contains(rows[2].AllowedActions, generation.TaskActionAbandon) {
		t.Fatalf("uncertain sibling allowed_actions = %#v", rows[2].AllowedActions)
	}

	failTransient.Store(false)
	refreshed, err := fixture.service.RefreshBatch(fixture.ctx, summary.BatchID)
	noErr(t, err)
	if refreshed.Tasks[2].Status != generation.TaskStatusArchiving {
		t.Fatalf("refreshed #2 status = %s, want archiving", refreshed.Tasks[2].Status)
	}
	testkit.Eventually(t, 5*time.Second, "refreshed #2 succeeds", func() bool {
		cur, err := fixture.service.ListBatchTasks(fixture.ctx, summary.BatchID)
		return err == nil && cur[2].Status == generation.TaskStatusSucceeded && cur[2].VersionID != ""
	})
	if fixture.protocol.submitCount() != 1 {
		t.Fatalf("submit count = %d, want 1", fixture.protocol.submitCount())
	}
}

func TestNativeBatchRestartRecoveryResumesRemainingDownloadsWithoutResubmit(t *testing.T) {
	t.Parallel()
	png1 := testkit.PNG(6, 6)
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.Header().Set("Content-Type", "image/png")
		_, _ = writer.Write(png1)
	}))
	t.Cleanup(server.Close)

	fixture := prepareMediaTestFixture(t, func(f *mediaTestFixture) {
		f.baseURL = server.URL
		f.protocol.spec.MaxNativeBatch = 9
		f.options.GlobalSlotLimit = 4
		f.options.PerProviderSlotLimit = 4
	})

	snap := mockRecoverySnapshot(t, fixture.provider.ID, server.URL)
	mustExec(t, fixture.store,
		sqlite.Statement{SQL: `INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,created_at) VALUES('blob-done-0','image','image/png','done0.png',1,1)`},
		sqlite.Statement{SQL: `INSERT INTO project_assets(id,project_id,kind,blob_id,text_body,name,created_at) VALUES('done-0','project','image','blob-done-0','','done-0',1)`},
		sqlite.Statement{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,
			execution_snapshot_json,submit_evidence,remote_meta_json,output_asset_id,progress,created_at,updated_at,finished_at
		) VALUES
			('crash-0','project','node-crash','image','crash-batch',0,'succeeded',?,?,'text-to-image',?,'accepted','{}','done-0',1,1,1,1),
			('crash-1','project','node-crash','image','crash-batch',1,'archiving',?,?,'text-to-image',?,'accepted',?,NULL,0,1,1,0)`,
			Args: []any{
				fixture.provider.ID, fixture.modelID, snap,
				fixture.provider.ID, fixture.modelID, snap,
				`{"direct_output":{"url":"` + server.URL + `/1.png","name":"1.png","mime_type":"image/png"}}`,
			},
		},
		sqlite.Statement{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at)
			VALUES('ver-0','project','node-crash','crash-0',99,'done-0',1)`},
	)

	noErr(t, fixture.service.Start(fixture.ctx, fixture.options))
	testkit.Eventually(t, 5*time.Second, "recovered batch finishes", func() bool {
		rows, err := fixture.service.ListBatchTasks(fixture.ctx, "crash-batch")
		return err == nil && len(rows) == 2 &&
			rows[0].Status == generation.TaskStatusSucceeded && rows[0].VersionID == "ver-0" &&
			rows[1].Status == generation.TaskStatusSucceeded && rows[1].VersionID != ""
	})
	if fixture.protocol.submitCount() != 0 {
		t.Fatalf("restart recovery re-submitted paid request: count=%d", fixture.protocol.submitCount())
	}
}

func TestNativeBatchAbandonPreservesSucceededSiblings(t *testing.T) {
	t.Parallel()
	png0 := testkit.PNG(5, 5)
	allowSecond := make(chan struct{})
	enteredCommit := make(chan struct{}, 1)
	releaseCommit := make(chan struct{})
	var hookSeq atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/1.png" {
			<-allowSecond
		}
		writer.Header().Set("Content-Type", "image/png")
		_, _ = writer.Write(png0)
	}))
	t.Cleanup(server.Close)

	var once sync.Once
	fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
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

	testkit.Eventually(t, 5*time.Second, "first sibling succeeded", func() bool {
		rows, err := fixture.service.ListBatchTasks(fixture.ctx, summary.BatchID)
		return err == nil && len(rows) == 2 && rows[0].Status == generation.TaskStatusSucceeded
	})
	closeAllow.Do(func() { close(allowSecond) })
	<-enteredCommit
	abandoned, err := fixture.service.AbandonBatch(fixture.ctx, summary.BatchID)
	closeRelease.Do(func() { close(releaseCommit) })
	noErr(t, err)
	if abandoned.Tasks[0].Status != generation.TaskStatusSucceeded || abandoned.Tasks[1].Status != generation.TaskStatusAbandoned {
		t.Fatalf("abandoned batch = %#v", abandoned.Tasks)
	}
	if count := fixture.rowsCount("SELECT COUNT(*) FROM generation_versions WHERE node_id='node-abandon'"); count != 1 {
		t.Fatalf("versions after abandon race = %d, want 1", count)
	}
	if err := generation.EnsureNodeWritable(fixture.ctx, fixture.store, "node-abandon"); err != nil {
		t.Fatalf("node still locked after abandon: %v", err)
	}
}

func TestRestoreAndClonePreserveBatchLinkageIsolation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store := testkit.OpenStore(t, append(asset.Migrations(), generation.Migrations()...)...)
	mustExec(t, store,
		sqlite.Statement{SQL: `INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,created_at) VALUES('b0','image','image/png','b0.png',1,1),('b2','image','image/png','b2.png',1,2),('b3','image','image/png','b3.png',1,3)`},
		sqlite.Statement{SQL: `INSERT INTO project_assets(id,project_id,kind,blob_id,text_body,created_at) VALUES('a0','p1','image','b0','',1),('a2','p1','image','b2','',2),('a3','p1','image','b3','',3),('dst-a0','p2','image','b0','',1),('dst-a2','p2','image','b2','',2),('dst-a3','p2','image','b3','',3)`},
		sqlite.Statement{SQL: `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,created_at,updated_at)
			VALUES
				('t0','p1','n1','image','batch-sparse',0,'succeeded','provider','model','text-to-image',1,1),
				('t2','p1','n1','image','batch-sparse',2,'succeeded','provider','model','text-to-image',1,1),
				('t3','p1','n1','image','batch-sparse',3,'succeeded','provider','model','text-to-image',1,1)`},
		sqlite.Statement{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at)
			VALUES('v0','p1','n1','t0',1,'a0',1),('v2','p1','n1','t2',2,'a2',2),('v3','p1','n1','t3',3,'a3',3)`},
	)
	cloneStmts, _, err := generation.CloneProjectVersionStatements(ctx, store, "p1", "p2",
		map[string]string{"n1": "dst-n1"},
		map[string]string{"a0": "dst-a0", "a2": "dst-a2", "a3": "dst-a3"},
	)
	noErr(t, err)
	mustExec(t, store, cloneStmts...)
	clonedRows, err := generation.ListNodeVersionRows(ctx, store, "dst-n1")
	noErr(t, err)
	if len(clonedRows) != 3 {
		t.Fatalf("cloned rows = %#v", clonedRows)
	}
	for _, row := range clonedRows {
		if row.TaskID != "" || row.BatchID != "" || row.BatchIndex != 0 {
			t.Fatalf("cloned version not isolated: %#v", row)
		}
	}

	saved, err := generation.ListNodeVersionRows(ctx, store, "n1")
	noErr(t, err)
	mustExec(t, store, sqlite.Statement{SQL: `DELETE FROM generation_versions WHERE project_id='p1'`})
	saved = append(saved, generation.VersionRow{
		ID: "v2-dup", ProjectID: "p1", NodeID: "n1", TaskID: "t2",
		VersionNumber: 4, OutputAssetID: "a2", CreatedAt: 4,
	})
	restoreStmts, err := generation.RestoreVersionStatements(ctx, store, saved)
	noErr(t, err)
	mustExec(t, store, restoreStmts...)
	restored, err := generation.ListNodeVersionRows(ctx, store, "n1")
	noErr(t, err)
	want := []struct {
		id         string
		taskID     string
		batchID    string
		batchIndex int
	}{
		{"v0", "t0", "batch-sparse", 0},
		{"v2", "t2", "batch-sparse", 2},
		{"v3", "t3", "batch-sparse", 3},
		{"v2-dup", "", "", 0},
	}
	if len(restored) != len(want) {
		t.Fatalf("restored rows = %#v", restored)
	}
	for i, w := range want {
		if restored[i].ID != w.id || restored[i].TaskID != w.taskID || restored[i].BatchID != w.batchID || restored[i].BatchIndex != w.batchIndex {
			t.Fatalf("restored[%d] = %#v, want %+v", i, restored[i], w)
		}
	}
}
