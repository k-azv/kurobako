package generation_test

import (
	"context"
	"fmt"
	"iter"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/testkit"
)

type stubLLMProtocol struct {
	spec     generation.LLMProtocolSpec
	streamFn func(context.Context, generation.Connection, generation.LLMRequest) iter.Seq2[generation.StreamEvent, error]
}

func (p *stubLLMProtocol) Spec() generation.LLMProtocolSpec { return p.spec }
func (p *stubLLMProtocol) Stream(
	ctx context.Context,
	conn generation.Connection,
	req generation.LLMRequest,
) iter.Seq2[generation.StreamEvent, error] {
	return p.streamFn(ctx, conn, req)
}

func TestSnapshotBoundsOrderingMixedUnitsAndHideCompleted(t *testing.T) {
	t.Parallel()
	fixture := newMediaTestFixture(t, nil)
	snap := `{"version":1,"provider_id":"` + fixture.provider.ID + `","effective_base_url":"` + fixture.baseURL + `","model_id":"` + fixture.modelID + `","binding":"` + generation.ModelBinding("mock", fixture.modelID).String() + `","node_kind":"image","input_mode":"text-to-image"}`
	insert := func(id, nodeID, targetKind, batchID string, batchIndex int, status string, createdAt, finishedAt, hiddenAt int64) {
		t.Helper()
		mustExec(t, fixture.store, sqlite.Statement{
			SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,target_kind,driver_kind,batch_id,batch_index,
				status,provider_id,model_id,input_mode,execution_snapshot_json,submit_evidence,
				created_at,updated_at,finished_at,hidden_at
			) VALUES(?,'project',?,'image',?,'cloud',?,?,?, ?,?,'text-to-image',?,'accepted',?,?,?,?)`,
			Args: []any{
				id, nodeID, targetKind, batchID, batchIndex, status,
				fixture.provider.ID, fixture.modelID, snap,
				createdAt, max(createdAt, finishedAt), finishedAt, hiddenAt,
			},
		})
	}

	// 1. Mixed zero-success batch (failed + cancelled) and (failed + abandoned): actionable failed units.
	insert("zfc-0", "node-zfc", "node", "batch-zfc", 0, "failed", 100, 110, 0)
	insert("zfc-1", "node-zfc", "node", "batch-zfc", 1, "cancelled", 100, 111, 0)
	insert("zfa-0", "node-zfa", "node", "batch-zfa", 0, "failed", 105, 115, 0)
	insert("zfa-1", "node-zfa", "node", "batch-zfa", 1, "abandoned", 105, 116, 0)

	// 2. Succeeded + cancelled batch: completed unit (no retry, clearable).
	insert("sc-0", "node-sc", "node", "batch-sc", 0, "succeeded", 120, 130, 0)
	insert("sc-1", "node-sc", "node", "batch-sc", 1, "cancelled", 120, 131, 0)

	// 3. Partially succeeded batch (succeeded + failed): completed unit at finished_at=500, clearable as a whole.
	insert("ps-0", "node-ps", "node", "batch-ps", 0, "succeeded", 150, 200, 0)
	insert("ps-1", "node-ps", "node", "batch-ps", 1, "failed", 150, 500, 0)

	// 4. Older completed batch of 3 rows sitting right at the recentLimit=2 boundary: must never be sliced!
	insert("old-0", "node-old", "node", "batch-old", 0, "succeeded", 10, 400, 0)
	insert("old-1", "node-old", "node", "batch-old", 1, "succeeded", 10, 401, 0)
	insert("old-2", "node-old", "node", "batch-old", 2, "succeeded", 10, 402, 0)

	// 5. Stale failed superseded by newer succeeded on same node: never resurrects even after clearing.
	insert("sup-old", "node-sup", "node", "", 0, "failed", 200, 210, 0)
	insert("sup-new", "node-sup", "node", "", 0, "succeeded", 300, 310, 0)

	// 6. Derived failed unit: always pinned in actionable failed list.
	insert("der-fail", "node-der", "derived", "", 0, "failed", 50, 60, 0)

	// 7. Reopened active batch whose original created_at is oldest must still appear in ListTasks.
	insert("reopen-0", "node-reopen", "node", "batch-reopen", 0, "succeeded", 1, 2, 0)
	insert("reopen-1", "node-reopen", "node", "batch-reopen", 1, "pending", 1, 0, 0)

	// 8. Hidden historical succeeded task must still show up in NodeLatestTasks (ignores hidden_at).
	insert("hid-latest", "node-hid", "node", "", 0, "succeeded", 900, 910, 920)

	snapshot, err := fixture.service.GetProjectTasksSnapshot(fixture.ctx, "project", 2)
	noErr(t, err)

	listIDs := map[string]generation.TaskSummary{}
	for _, item := range snapshot.ListTasks {
		listIDs[item.ID] = item
	}
	// Active reopened batch + actionable zero-success failed units + derived failed unit must all be present.
	for _, want := range []string{"reopen-0", "reopen-1", "zfc-0", "zfc-1", "zfa-0", "zfa-1", "der-fail"} {
		if _, ok := listIDs[want]; !ok {
			t.Fatalf("missing required ListTasks item %s (got %d items)", want, len(snapshot.ListTasks))
		}
	}
	// Recent completed limit=2 picks batch-ps (max finished_at=500) and batch-old (max finished_at=402) intact.
	for _, want := range []string{"ps-0", "ps-1", "old-0", "old-1", "old-2"} {
		if _, ok := listIDs[want]; !ok {
			t.Fatalf("missing complete recent batch member %s", want)
		}
	}
	// Superseded failure and older sc batch outside limit=2 must not appear in ListTasks.
	for _, unwanted := range []string{"sup-old", "sup-new", "sc-0", "sc-1", "hid-latest"} {
		if _, ok := listIDs[unwanted]; ok {
			t.Fatalf("unexpected ListTasks item %s", unwanted)
		}
	}
	// NodeLatestTasks ignores hidden_at and returns sup-new (not sup-old) and hid-latest.
	latestByNode := map[string]string{}
	for _, item := range snapshot.NodeLatestTasks {
		latestByNode[item.NodeID] = item.ID
	}
	if latestByNode["node-sup"] != "sup-new" || latestByNode["node-hid"] != "hid-latest" {
		t.Fatalf("NodeLatestTasks = %#v", latestByNode)
	}
	// On-demand historical batch lookup still returns batch-sc even outside snapshot limit.
	hist, err := fixture.service.ListBatchTasks(fixture.ctx, "batch-sc")
	noErr(t, err)
	if len(hist) != 2 || slices.Contains(hist[0].AllowedActions, generation.TaskActionRetry) ||
		slices.Contains(hist[1].AllowedActions, generation.TaskActionRetry) {
		t.Fatalf("batch-sc = %#v, want no retry", hist)
	}

	// HideCompletedTasks clears completed/partially-succeeded units whole, skips active and actionable failed units.
	hiddenCount, err := fixture.service.HideCompletedTasks(fixture.ctx, "project")
	noErr(t, err)
	if hiddenCount == 0 {
		t.Fatal("HideCompletedTasks hid 0 rows")
	}
	afterHide, err := fixture.service.GetProjectTasksSnapshot(fixture.ctx, "project", 10)
	noErr(t, err)
	afterIDs := map[string]bool{}
	for _, item := range afterHide.ListTasks {
		afterIDs[item.ID] = true
	}
	for _, kept := range []string{"reopen-0", "reopen-1", "zfc-0", "zfc-1", "zfa-0", "zfa-1", "der-fail"} {
		if !afterIDs[kept] {
			t.Fatalf("HideCompletedTasks erroneously hid %s", kept)
		}
	}
	for _, cleared := range []string{"ps-0", "ps-1", "old-0", "old-1", "old-2", "sc-0", "sc-1", "sup-new", "sup-old"} {
		if afterIDs[cleared] {
			t.Fatalf("HideCompletedTasks left %s visible", cleared)
		}
	}
	// node-sup still maps to sup-new (never resurrects sup-old!).
	afterLatest := map[string]string{}
	for _, item := range afterHide.NodeLatestTasks {
		afterLatest[item.NodeID] = item.ID
	}
	if afterLatest["node-sup"] != "sup-new" {
		t.Fatalf("after clear, node-sup resurrected stale task: %#v", afterLatest)
	}

	// RetryBatchFailed on zero-success mixed batch-zfc retries only zfc-0 (failed), leaves zfc-1 (cancelled).
	fixture.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
		return generation.SubmitOutcome{
			Direct: &generation.DirectOutput{Body: newTrackedTestBody(testkit.PNG(4, 4)), Name: "ok.png", MIMEType: "image/png"},
		}, nil
	})
	retried, err := fixture.service.RetryBatchFailed(fixture.ctx, "batch-zfc")
	noErr(t, err)
	if retried.Tasks[0].Status != generation.TaskStatusPending || retried.Tasks[1].Status != generation.TaskStatusCancelled {
		t.Fatalf("RetryBatchFailed(batch-zfc) = %#v", retried.Tasks)
	}
	testkit.Eventually(t, 5*time.Second, "retried zfc-0 succeeds", func() bool {
		rows, err := fixture.service.ListBatchTasks(fixture.ctx, "batch-zfc")
		return err == nil && rows[0].Status == generation.TaskStatusSucceeded && rows[1].Status == generation.TaskStatusCancelled
	})

	// Verify node_latest_tasks recursive skip-scan uses the covering index instead of full table scan.
	planRows := mustQuery(t, fixture.store, `EXPLAIN QUERY PLAN
		SELECT id FROM generation_tasks
		WHERE project_id = 'project' AND target_kind = 'node' AND node_id = 'node-old'
		ORDER BY created_at DESC, id DESC, batch_index ASC
		LIMIT 1`).Values
	planText := fmt.Sprint(planRows)
	if !strings.Contains(planText, "generation_tasks_project_node_created") {
		t.Fatalf("node_latest_tasks query plan did not use covering index: %s", planText)
	}
}

type stubTextOutcomeBuilder struct {
	mediaTestOutcomeBuilder
}

func (b *stubTextOutcomeBuilder) BuildTextOutcomeStatements(
	_ context.Context,
	outcome generation.TextOutcome,
) (generation.TextOutcomePlan, error) {
	assetID := "text-out-" + outcome.NodeID
	return generation.TextOutcomePlan{
		OutputAssetID: assetID,
		Statements: []sqlite.Statement{{
			SQL: `INSERT INTO project_assets(id,project_id,kind,blob_id,text_body,name,created_at)
				VALUES(?,?,'text',NULL,?,'text',1)`,
			Args: []any{assetID, outcome.ProjectID, outcome.Body},
		}},
	}, nil
}

func TestCloudTextRetryAndBatchPartialErrors(t *testing.T) {
	t.Parallel()
	t.Run("cloud_text_retry_reopens_in_place_and_clears_hidden_at", func(t *testing.T) {
		t.Parallel()
		var calls atomic.Int32
		llm := &stubLLMProtocol{
			spec: generation.LLMProtocolSpec{
				ProtocolID: "openai_chat", DisplayName: "Mock Chat",
			},
			streamFn: func(_ context.Context, _ generation.Connection, _ generation.LLMRequest) iter.Seq2[generation.StreamEvent, error] {
				attempt := calls.Add(1)
				return func(yield func(generation.StreamEvent, error) bool) {
					if attempt == 1 {
						yield(generation.StreamEvent{}, &generation.TaskError{Code: "upstream_boom", Disposition: generation.FailureRejected})
						return
					}
					if !yield(generation.StreamEvent{Kind: generation.EventTextDelta, Text: "retried output"}, nil) {
						return
					}
					yield(generation.StreamEvent{Kind: generation.EventDone, FinishReason: generation.FinishReasonStop}, nil)
				}
			},
		}
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(srv.Close)

		store := newTaskStore(t)
		changes := testkit.NewChanges(t)
		media := testkit.NewMediaServer(t)
		assets := asset.New(store, changes, media)
		dataDir := t.TempDir()
		svc := generation.New(store, changes, dataDir)
		reg := svc.Registry()
		noErr(t, reg.RegisterLLMProtocol(llm))
		noErr(t, reg.RegisterPreset(generation.Preset{
			ID: "llmpreset", Name: "LLM Preset", DefaultBaseURL: srv.URL,
			SupportedNodeKinds: []string{generation.NodeKindText},
			BuiltinModels: []generation.PresetBuiltinModel{{
				ModelID: "mock-text", NodeKind: generation.NodeKindText,
				Binding: generation.BindingLLMOpenAIChat,
			}},
		}))
		noErr(t, reg.Freeze())
		noErr(t, svc.LoadProviders())
		ctx := context.Background()
		provider, err := svc.CreateProvider(ctx, generation.CreateProviderInput{
			Name: "Text Prov", PresetID: "llmpreset", BaseURL: srv.URL, APIKey: "sk-test",
			Models: []generation.ProviderModelInput{{
				ModelID: "mock-text", NodeKind: generation.NodeKindText,
				Source: generation.ModelSourceBuiltin, Enabled: true,
			}},
		})
		noErr(t, err)
		builder := &stubTextOutcomeBuilder{}
		svc.AttachAssets(assets)
		svc.AttachOutcomeStatementBuilder(builder)
		svc.AttachRetryNodeVerifier(builder)
		noErr(t, svc.Start(ctx, generation.EngineOptions{GlobalSlotLimit: 2, PerProviderSlotLimit: 2}))
		t.Cleanup(func() { _ = svc.Close() })

		submitted, commit, err := svc.SubmitTask(ctx, generation.TaskSubmission{
			ProjectID: "project", NodeID: "node-text", NodeKind: generation.NodeKindText,
			ProviderID: provider.ID, ModelID: "mock-text", InputMode: "script",
			Prompt: asset.ArchivedPromptTokensFromText("hello"),
		})
		noErr(t, err)
		commit()
		testkit.Eventually(t, 5*time.Second, "text task fails", func() bool {
			got, err := svc.GetTask(ctx, submitted.ID)
			return err == nil && got.Status == generation.TaskStatusFailed
		})
		failed, err := svc.GetTask(ctx, submitted.ID)
		noErr(t, err)
		if !slices.Equal(failed.AllowedActions, []generation.TaskAllowedAction{generation.TaskActionRetry}) {
			t.Fatalf("failed text allowed_actions = %#v, want [retry]", failed.AllowedActions)
		}
		_, err = svc.HideTask(ctx, submitted.ID)
		noErr(t, err)
		retried, err := svc.RetryTask(ctx, submitted.ID)
		noErr(t, err)
		if retried.HiddenAt != 0 || retried.CreatedAt != failed.CreatedAt || retried.ID != failed.ID {
			t.Fatalf("retried text = %#v", retried)
		}
		testkit.Eventually(t, 5*time.Second, "retried text succeeds", func() bool {
			got, err := svc.GetTask(ctx, submitted.ID)
			if err != nil {
				return false
			}
			if got.Status == generation.TaskStatusFailed {
				t.Fatalf("retried text failed unexpectedly: %#v", got)
			}
			return got.Status == generation.TaskStatusSucceeded
		})
	})

	t.Run("refresh_and_cancel_batch_preserve_partial_member_errors", func(t *testing.T) {
		t.Parallel()
		f := newFanoutTestFixture(t, generation.NodeKindVideo, func(mf *mediaTestFixture) {
			mf.protocol.setCancelCapability(generation.CancelCapabilityActive)
			mf.protocol.setPoll(func(_ context.Context, _ generation.Connection, h generation.RemoteHandle) (generation.PollResult, error) {
				if h.ID == "rem-err" {
					return generation.PollResult{}, &generation.TaskError{Code: "remote_status_unconfirmed"}
				}
				return generation.PollResult{Status: generation.RemoteStatusRunning, Progress: 0.5}, nil
			})
			mf.protocol.setCancel(func(_ context.Context, _ generation.Connection, h generation.RemoteHandle) (generation.CancelResponse, error) {
				if h.ID == "rem-err" {
					return generation.CancelResponse{}, &generation.TaskError{Code: "cancel_failed"}
				}
				return generation.CancelResponse{Outcome: generation.CancelOutcomeCancelled, RemoteStatus: generation.RemoteStatusCancelled}, nil
			})
		})
		snap := `{"version":1,"provider_id":"` + f.provider.ID + `","effective_base_url":"` + f.baseURL + `","model_id":"` + f.modelID + `","binding":"` + generation.ModelBinding("mock", f.modelID).String() + `","node_kind":"video","input_mode":"text-to-video","cancel_capability":"active"}`
		mustExec(t, f.store, sqlite.Statement{
			SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,
				execution_snapshot_json,cancel_capability,submit_evidence,remote_task_id,remote_meta_json,next_poll_at,created_at,updated_at
			) VALUES
				('pe-0','project','node-pe','video','pe-batch',0,'uncertain',?,?,'text-to-video',?,'active','accepted','rem-ok','{}',9999999999999,1,1),
				('pe-1','project','node-pe','video','pe-batch',1,'uncertain',?,?,'text-to-video',?,'active','accepted','rem-err','{}',9999999999999,1,1)`,
			Args: []any{f.provider.ID, f.modelID, snap, f.provider.ID, f.modelID, snap},
		})
		refRes, err := f.service.RefreshBatch(f.ctx, "pe-batch")
		noErr(t, err)
		if refRes.Tasks[0].Status != generation.TaskStatusRunning || len(refRes.Errors) != 1 || refRes.Errors[0].TaskID != "pe-1" {
			t.Fatalf("RefreshBatch partial result = %#v", refRes)
		}
		mustExec(t, f.store, sqlite.Statement{
			SQL: `UPDATE generation_tasks SET status='running', next_poll_at=9999999999999 WHERE id='pe-1'`,
		})
		canRes, err := f.service.CancelBatch(f.ctx, "pe-batch")
		noErr(t, err)
		if canRes.Tasks[0].Status != generation.TaskStatusCancelled || len(canRes.Errors) != 1 || canRes.Errors[0].TaskID != "pe-1" {
			t.Fatalf("CancelBatch partial result = %#v", canRes)
		}
	})
}

func TestBatchQueriesAndSnapshotPlansAvoidFullTableScan(t *testing.T) {
	t.Parallel()
	fixture := newMediaTestFixture(t, nil)
	snap := `{"version":1,"provider_id":"` + fixture.provider.ID + `","effective_base_url":"` + fixture.baseURL + `","model_id":"` + fixture.modelID + `","binding":"` + generation.ModelBinding("mock", fixture.modelID).String() + `","node_kind":"image","input_mode":"text-to-image"}`

	mustExec(t, fixture.store,
		sqlite.Statement{SQL: `CREATE TABLE nodes(id TEXT PRIMARY KEY, project_id TEXT NOT NULL, UNIQUE(project_id, id))`},
		sqlite.Statement{SQL: `CREATE INDEX nodes_project ON nodes(project_id)`},
	)
	const nodeCount = 40
	nodeStmts := make([]sqlite.Statement, 0, nodeCount)
	for i := range nodeCount {
		nodeStmts = append(nodeStmts, sqlite.Statement{
			SQL:  `INSERT INTO nodes(id, project_id) VALUES(?, 'project')`,
			Args: []any{fmt.Sprintf("node-%03d", i)},
		})
	}
	mustExec(t, fixture.store, nodeStmts...)

	const totalHist = 2200
	const standaloneFailedHead = 500
	stmts := make([]sqlite.Statement, 0, totalHist+standaloneFailedHead+8)
	for i := range totalHist {
		id := fmt.Sprintf("hist-%04d", i)
		nodeID := fmt.Sprintf("node-%03d", i%nodeCount)
		batchID := ""
		batchIndex := 0
		if i%4 < 2 {
			batchID = fmt.Sprintf("batch-%04d", i/4)
			batchIndex = i % 2
		}
		status := "succeeded"
		if i%10 == 9 {
			status = "failed"
		}
		stmts = append(stmts, sqlite.Statement{
			SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,target_kind,driver_kind,batch_id,batch_index,
				status,provider_id,model_id,input_mode,execution_snapshot_json,submit_evidence,
				created_at,updated_at,finished_at,hidden_at
			) VALUES(?,'project',?,'image','node','cloud',?,?,?, ?,?,'text-to-image',?,'accepted',?,?,?,0)`,
			Args: []any{
				id, nodeID, batchID, batchIndex, status,
				fixture.provider.ID, fixture.modelID, snap,
				int64(i + 1), int64(i + 100), int64(i + 100),
			},
		})
	}
	// Tie-broken latest partially-succeeded batch + actionable failed/cancelled batches + active + derived failed.
	stmts = append(stmts,
		sqlite.Statement{
			SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,target_kind,driver_kind,batch_id,batch_index,
				status,provider_id,model_id,input_mode,execution_snapshot_json,submit_evidence,
				created_at,updated_at,finished_at,hidden_at
			) VALUES
				('tie-0','project','node-000','image','node','cloud','batch-tie',0,'succeeded',?,?,'text-to-image',?,'accepted',5000,9000,9000,0),
				('tie-1','project','node-000','image','node','cloud','batch-tie',1,'failed',?,?,'text-to-image',?,'accepted',5000,9000,9000,0),
				('fc-0','project','node-001','image','node','cloud','batch-fc',0,'failed',?,?,'text-to-image',?,'accepted',5100,9100,9100,0),
				('fc-1','project','node-001','image','node','cloud','batch-fc',1,'cancelled',?,?,'text-to-image',?,'accepted',5100,9100,9100,0),
				('act-0','project','node-002','image','node','cloud','',0,'pending',?,?,'text-to-image',?,'not_sent',5200,5200,0,0),
				('der-0','project','node-003','image','derived','local','',0,'failed',?,?,'',?,'not_sent',5300,9200,9200,0)`,
			Args: []any{
				fixture.provider.ID, fixture.modelID, snap,
				fixture.provider.ID, fixture.modelID, snap,
				fixture.provider.ID, fixture.modelID, snap,
				fixture.provider.ID, fixture.modelID, snap,
				fixture.provider.ID, fixture.modelID, snap,
				fixture.provider.ID, fixture.modelID, snap,
			},
		},
	)
	// Consecutive unhidden standalone failed rows newer than all completed units
	// (older created_at so they are superseded on node-000, not actionable failed):
	// completed_cursor must skip them via the partial index.
	for i := range standaloneFailedHead {
		ts := int64(10000 + i)
		stmts = append(stmts, sqlite.Statement{
			SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,target_kind,driver_kind,batch_id,batch_index,
				status,provider_id,model_id,input_mode,execution_snapshot_json,submit_evidence,
				created_at,updated_at,finished_at,hidden_at
			) VALUES(?,'project','node-000','image','node','cloud','',0,'failed',?,?,'text-to-image',?,'accepted',1,?,?,0)`,
			Args: []any{
				fmt.Sprintf("sf-%04d", i),
				fixture.provider.ID, fixture.modelID, snap,
				ts, ts,
			},
		})
	}
	mustExec(t, fixture.store, stmts...)

	// 1. Verify ListBatchTasks query plan uses generation_tasks_batch partial index.
	listBatchPlan := fmt.Sprint(mustQuery(t, fixture.store, `EXPLAIN QUERY PLAN
		SELECT t.id FROM generation_tasks t
		WHERE t.batch_id != '' AND t.batch_id=?
		ORDER BY t.batch_index ASC, t.id ASC`, "batch-0001").Values)
	if !strings.Contains(listBatchPlan, "generation_tasks_batch") || strings.Contains(listBatchPlan, "SCAN t") {
		t.Fatalf("ListBatchTasks query plan did not use generation_tasks_batch: %s", listBatchPlan)
	}

	// 2. Verify FULL production snapshot CTE query plans (without and with nodes subquery).
	assertSnapshotPlan := func(label, liveSubquery string, args []any) {
		t.Helper()
		fullQuery := generation.BuildProjectTasksSnapshotQueryForTest(liveSubquery)
		rows := mustQuery(t, fixture.store, "EXPLAIN QUERY PLAN "+fullQuery, args...).Values
		var lines []string
		for _, row := range rows {
			line := fmt.Sprintf("id=%v parent=%v detail=%v", row[0], row[1], row[3])
			lines = append(lines, line)
			t.Logf("[%s] %s", label, line)
		}
		planText := strings.Join(lines, "\n")
		for _, forbidden := range []string{
			"SCAN generation_tasks",
			"SCAN n",
			"SCAN m",
			"SCAN newer",
			"SCAN t",
			"sqlite_autoindex_generation_tasks_2",
		} {
			if strings.Contains(planText, forbidden) {
				t.Fatalf("[%s] unexpected scan %q in full snapshot query plan:\n%s", label, forbidden, planText)
			}
		}
		if got := strings.Count(planText, "USING INDEX generation_tasks_project_finished"); got != 2 {
			t.Fatalf("[%s] expected both completed_cursor queries to use index generation_tasks_project_finished (got %d):\n%s", label, got, planText)
		}
		for _, required := range []string{
			"generation_tasks_project_active",
			"generation_tasks_project_derived_failed",
			"generation_tasks_project_finished",
			"generation_tasks_project_node_created",
			"generation_tasks_batch",
		} {
			if !strings.Contains(planText, required) {
				t.Fatalf("[%s] missing index %q in full snapshot query plan:\n%s", label, required, planText)
			}
		}
	}
	assertSnapshotPlan("skip-scan", "", []any{
		"project", "project", "project",
		"project", "project", 5,
		"project", "project",
	})
	assertSnapshotPlan("live-nodes", "SELECT id FROM nodes WHERE project_id = ?", []any{
		"project", "project",
		"project", "project", 5,
		"project", "project",
	})

	// 3. Verify bounded snapshot read over 2,200+ historical rows returns exact recentLimit units intact and fast.
	start := time.Now()
	got, err := fixture.service.GetProjectTasksSnapshot(fixture.ctx, "project", 5)
	noErr(t, err)
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("bounded snapshot over %d rows took too long: %s", totalHist, elapsed)
	}
	if len(got.NodeLatestTasks) == 0 || len(got.ListTasks) == 0 {
		t.Fatalf("snapshot unexpectedly empty: latest=%d list=%d", len(got.NodeLatestTasks), len(got.ListTasks))
	}
	listIDs := map[string]bool{}
	listByBatch := map[string]int{}
	for _, item := range got.ListTasks {
		if strings.HasPrefix(item.ID, "sf-") {
			t.Fatalf("unexpected standalone failed head row in ListTasks: %s", item.ID)
		}
		listIDs[item.ID] = true
		if item.BatchID != "" {
			listByBatch[item.BatchID]++
		}
	}
	for _, want := range []string{"tie-0", "tie-1", "fc-0", "fc-1", "act-0", "der-0", "hist-2198", "hist-2197", "hist-2196", "hist-2195", "hist-2194"} {
		if !listIDs[want] {
			t.Fatalf("missing required ListTasks item %s", want)
		}
	}
	for batchID, count := range listByBatch {
		if count != 2 {
			t.Fatalf("snapshot sliced batch %s to %d members, want 2", batchID, count)
		}
	}
	// 5 completed units (batch-tie + 4 recent historical units) + batch-fc (2) + act-0 (1) + der-0 (1) <= 14 rows.
	if len(got.ListTasks) > 14 {
		t.Fatalf("snapshot was not bounded: got %d list items for recentLimit=5 over %d rows", len(got.ListTasks), totalHist)
	}
}

func TestSnapshotConsistentAndDoesNotBlockWrites(t *testing.T) {
	t.Parallel()
	fixture := newMediaTestFixture(t, nil)
	snap := `{"version":1,"provider_id":"` + fixture.provider.ID + `","effective_base_url":"` + fixture.baseURL + `","model_id":"` + fixture.modelID + `","binding":"` + generation.ModelBinding("mock", fixture.modelID).String() + `","node_kind":"image","input_mode":"text-to-image"}`
	mustExec(t, fixture.store, sqlite.Statement{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,target_kind,driver_kind,batch_id,batch_index,
			status,provider_id,model_id,input_mode,execution_snapshot_json,submit_evidence,
			created_at,updated_at,finished_at,hidden_at
		) VALUES('race-1','project','node-race','image','node','cloud','',0,'pending',?,?,'text-to-image',?,'not_sent',100,100,0,0)`,
		Args: []any{fixture.provider.ID, fixture.modelID, snap},
	})

	stop := make(chan struct{})
	writerErr := make(chan error, 1)
	go func() {
		statuses := []string{"pending", "failed"}
		for i := 0; ; i++ {
			select {
			case <-stop:
				writerErr <- nil
				return
			default:
			}
			st := statuses[i%2]
			var fin int64
			if st == "failed" {
				fin = int64(200 + i)
			}
			_, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{{
				SQL:  `UPDATE generation_tasks SET status=?, finished_at=?, updated_at=? WHERE id='race-1'`,
				Args: []any{st, fin, int64(200 + i)},
			}})
			if err != nil {
				writerErr <- err
				return
			}
		}
	}()

	for range 200 {
		s, err := fixture.service.GetProjectTasksSnapshot(fixture.ctx, "project", 5)
		if err != nil {
			close(stop)
			t.Fatal(err)
		}
		var latestStatus, listStatus generation.TaskStatus
		for _, item := range s.NodeLatestTasks {
			if item.ID == "race-1" {
				latestStatus = item.Status
			}
		}
		for _, item := range s.ListTasks {
			if item.ID == "race-1" {
				listStatus = item.Status
			}
		}
		if latestStatus == "" || listStatus == "" || latestStatus != listStatus {
			close(stop)
			t.Fatalf("torn snapshot: latest=%q list=%q", latestStatus, listStatus)
		}
	}
	close(stop)
	noErr(t, <-writerErr)
}

func TestListTasksPaginationFiltersAndQueryPlan(t *testing.T) {
	t.Parallel()
	fixture := newMediaTestFixture(t, nil)
	snap := `{"version":1,"provider_id":"` + fixture.provider.ID + `","effective_base_url":"` + fixture.baseURL + `","model_id":"` + fixture.modelID + `","binding":"` + generation.ModelBinding("mock", fixture.modelID).String() + `","node_kind":"image","input_mode":"text-to-image"}`
	insert := func(id, projectID, nodeID, batchID string, batchIndex int, status string, createdAt, hiddenAt int64) {
		t.Helper()
		mustExec(t, fixture.store, sqlite.Statement{
			SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,target_kind,driver_kind,batch_id,batch_index,
				status,provider_id,model_id,input_mode,execution_snapshot_json,submit_evidence,
				created_at,updated_at,finished_at,hidden_at
			) VALUES(?,?,?,'image','node','cloud',?,?,?,?,?, 'text-to-image', ?, 'accepted', ?, ?, ?, ?)`,
			Args: []any{
				id, projectID, nodeID, batchID, batchIndex, status, fixture.provider.ID, fixture.modelID, snap,
				createdAt, createdAt, createdAt, hiddenAt,
			},
		})
	}
	insert("t-1", "p1", "n1", "b1", 0, "succeeded", 100, 999)
	insert("t-2", "p1", "n1", "b1", 1, "failed", 100, 999)
	insert("t-3", "p1", "n2", "", 0, "queued", 200, 0)
	insert("t-4", "p2", "n3", "", 0, "succeeded", 300, 888)

	// 1. Unfiltered flat pagination ordered by created_at DESC, id DESC, unaffected by hidden_at.
	page1, err := fixture.service.ListTasks(fixture.ctx, generation.TaskListFilter{Limit: 2, Offset: 0})
	noErr(t, err)
	if page1.Total != 4 || page1.Limit != 2 || page1.Offset != 0 || !page1.HasMore {
		t.Fatalf("page1 meta = %+v", page1)
	}
	if len(page1.Items) != 2 || page1.Items[0].ID != "t-4" || page1.Items[1].ID != "t-3" {
		t.Fatalf("page1 items = %+v, want [t-4, t-3]", page1.Items)
	}
	page2, err := fixture.service.ListTasks(fixture.ctx, generation.TaskListFilter{Limit: 2, Offset: 2})
	noErr(t, err)
	if page2.Total != 4 || page2.HasMore || len(page2.Items) != 2 || page2.Items[0].ID != "t-2" || page2.Items[1].ID != "t-1" {
		t.Fatalf("page2 = %+v, want [t-2, t-1]", page2)
	}

	// 2. Project, node, and status filters compute true filtered total.
	byProj, err := fixture.service.ListTasks(fixture.ctx, generation.TaskListFilter{ProjectID: "p1", Limit: 1, Offset: 0})
	noErr(t, err)
	if byProj.Total != 3 || !byProj.HasMore || len(byProj.Items) != 1 || byProj.Items[0].ID != "t-3" {
		t.Fatalf("byProj = %+v", byProj)
	}
	byNode, err := fixture.service.ListTasks(fixture.ctx, generation.TaskListFilter{NodeID: "n1", Status: "failed", Limit: 10})
	noErr(t, err)
	if byNode.Total != 1 || byNode.HasMore || len(byNode.Items) != 1 || byNode.Items[0].ID != "t-2" {
		t.Fatalf("byNode = %+v", byNode)
	}

	// 3. GetTaskStates returns NextPollAt for stall detection.
	states, err := fixture.service.GetTaskStates(fixture.ctx, []string{"t-3", "t-1"})
	noErr(t, err)
	if len(states) != 2 || states[0].ID != "t-3" || states[1].ID != "t-1" {
		t.Fatalf("GetTaskStates = %+v", states)
	}

	// 4. EXPLAIN QUERY PLAN verifies index usage (zero full-table SCAN) for ListTasks and COUNT(*) queries.
	for _, tc := range []struct {
		name      string
		filter    generation.TaskListFilter
		wantIndex string
	}{
		{"unfiltered", generation.TaskListFilter{Limit: 20}, "generation_tasks_created"},
		{"project", generation.TaskListFilter{ProjectID: "p1", Limit: 20}, "generation_tasks_project_created"},
		{"node", generation.TaskListFilter{NodeID: "n1", Limit: 20}, "generation_tasks_node_created"},
		{"status", generation.TaskListFilter{Status: "succeeded", Limit: 20}, "generation_tasks_status_created"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			query, args := generation.BuildListTasksQueryForTest(tc.filter)
			rows := mustQuery(t, fixture.store, "EXPLAIN QUERY PLAN "+query, args...).Values
			var lines []string
			for _, row := range rows {
				lines = append(lines, fmt.Sprint(row[3]))
			}
			plan := strings.Join(lines, "\n")
			for _, line := range lines {
				if (strings.Contains(line, "SCAN t") || strings.Contains(line, "SCAN generation_tasks")) && !strings.Contains(line, "USING INDEX "+tc.wantIndex) {
					t.Fatalf("[%s] unexpected full table scan:\n%s", tc.name, plan)
				}
				if strings.Contains(line, "USE TEMP B-TREE") {
					t.Fatalf("[%s] unexpected temp B-tree sort:\n%s", tc.name, plan)
				}
			}
			if !strings.Contains(plan, tc.wantIndex) {
				t.Fatalf("[%s] expected index %s in plan:\n%s", tc.name, tc.wantIndex, plan)
			}

			countQuery, countArgs := generation.BuildListTasksCountQueryForTest(tc.filter)
			countRows := mustQuery(t, fixture.store, "EXPLAIN QUERY PLAN "+countQuery, countArgs...).Values
			var countLines []string
			for _, row := range countRows {
				countLines = append(countLines, fmt.Sprint(row[3]))
			}
			countPlan := strings.Join(countLines, "\n")
			for _, line := range countLines {
				if (strings.Contains(line, "SCAN t") || strings.Contains(line, "SCAN generation_tasks")) && !strings.Contains(line, "USING COVERING INDEX ") && !strings.Contains(line, "USING INDEX ") {
					t.Fatalf("[%s] COUNT(*) unexpected full table scan:\n%s", tc.name, countPlan)
				}
			}
			if tc.filter.ProjectID != "" || tc.filter.NodeID != "" || tc.filter.Status != "" {
				if !strings.Contains(countPlan, "USING COVERING INDEX ") && !strings.Contains(countPlan, "USING INDEX ") {
					t.Fatalf("[%s] COUNT(*) did not use an index:\n%s", tc.name, countPlan)
				}
			} else if !strings.Contains(countPlan, "USING COVERING INDEX ") {
				t.Fatalf("[%s] unfiltered COUNT(*) did not use a covering index:\n%s", tc.name, countPlan)
			}
		})
	}
}
