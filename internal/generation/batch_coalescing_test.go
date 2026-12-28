package generation_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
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

func TestBatchSubmitCoalescesAcrossBoundariesAndArchivesIndependently(t *testing.T) {
	t.Parallel()
	png0 := testkit.PNG(6, 4)
	png2 := testkit.PNG(8, 5)
	downloadGate := make(chan struct{})
	firstDownloadHit := make(chan struct{}, 1)
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/img-0.png":
			select {
			case firstDownloadHit <- struct{}{}:
			default:
			}
			<-downloadGate
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(png0)
		case "/img-2.png":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(png2)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)

	var (
		submitCalls atomic.Int32
		seenCount   atomic.Int32
		batchIDRef  atomic.Value
		ambEvBefore []generation.SubmitEvidence
		httpEvAfter []generation.SubmitEvidence
		mu          sync.Mutex
	)
	var fixture *mediaTestFixture
	fixture = newMediaTestFixture(t, func(f *mediaTestFixture) {
		f.baseURL = server.URL
		f.protocol.spec.MaxNativeBatch = 4
		f.options.GlobalSlotLimit = 4
		f.options.PerProviderSlotLimit = 4
		f.options.Hooks = &generation.EngineTestHooks{
			OnBeforeAmbiguousWrite: func(ctx context.Context, taskID string) {
				bid, _ := batchIDRef.Load().(string)
				if bid == "" {
					return
				}
				rows, _ := f.service.ListBatchTasks(ctx, bid)
				mu.Lock()
				for _, r := range rows {
					ambEvBefore = append(ambEvBefore, r.SubmitEvidence)
				}
				mu.Unlock()
			},
			OnBeforeSubmitHTTP: func(ctx context.Context, taskID string) {
				bid, _ := batchIDRef.Load().(string)
				if bid == "" {
					return
				}
				rows, _ := f.service.ListBatchTasks(ctx, bid)
				mu.Lock()
				for _, r := range rows {
					httpEvAfter = append(httpEvAfter, r.SubmitEvidence)
				}
				mu.Unlock()
			},
		}
		f.protocol.setSubmit(func(_ context.Context, _ generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
			submitCalls.Add(1)
			seenCount.Store(int32(req.Count))
			return generation.SubmitOutcome{
				DirectItems: []generation.DirectOutputItem{
					{Index: 0, Direct: &generation.DirectOutput{URL: server.URL + "/img-0.png", MIMEType: "image/png"}},
					{Index: 1, Error: &generation.TaskError{Code: "content_safety_rejected", Disposition: generation.FailureRejected}},
					{Index: 2, Direct: &generation.DirectOutput{URL: server.URL + "/img-2.png", MIMEType: "image/png"}},
					// Index 3 omitted intentionally to verify shortfall handling
				},
			}, nil
		})
	})

	input := fixture.importImageInput(0)
	primary, commit, err := fixture.service.SubmitTask(fixture.ctx, generation.TaskSubmission{
		ProjectID: "project", NodeID: "node-coalesce", NodeKind: generation.NodeKindImage,
		ProviderID: fixture.provider.ID, ModelID: fixture.modelID, InputMode: "reference",
		CandidateCount: 4, Inputs: []generation.FrozenInput{input},
	})
	noErr(t, err)
	if primary.BatchID == "" || primary.BatchIndex != 0 {
		t.Fatalf("primary = %#v, want non-empty batch_id and batch_index=0", primary)
	}
	batchIDRef.Store(primary.BatchID)

	// Concurrent submission against the same node must be rejected while siblings are non-terminal
	if _, _, lockErr := fixture.service.SubmitTask(fixture.ctx, generation.TaskSubmission{
		ProjectID: "project", NodeID: "node-coalesce", NodeKind: generation.NodeKindImage,
		ProviderID: fixture.provider.ID, ModelID: fixture.modelID, InputMode: "reference",
		CandidateCount: 1,
	}); !errors.Is(lockErr, generation.ErrNodeLocked) {
		t.Fatalf("concurrent submit err = %v, want ErrNodeLocked", lockErr)
	}

	commit()

	select {
	case <-firstDownloadHit:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for slot 0 download")
	}

	// Slot 2 must succeed independently while slot 0 download is still blocked
	testkit.Eventually(t, 5*time.Second, "independent batch sibling settlement", func() bool {
		rows, err := fixture.service.ListBatchTasks(fixture.ctx, primary.BatchID)
		if err != nil || len(rows) != 4 {
			return false
		}
		return rows[0].Status == generation.TaskStatusArchiving &&
			rows[1].Status == generation.TaskStatusFailed &&
			rows[2].Status == generation.TaskStatusSucceeded &&
			rows[3].Status == generation.TaskStatusFailed
	})
	close(downloadGate)

	testkit.Eventually(t, 5*time.Second, "batch full settlement", func() bool {
		rows, err := fixture.service.ListBatchTasks(fixture.ctx, primary.BatchID)
		return err == nil && len(rows) == 4 && rows[0].Status == generation.TaskStatusSucceeded
	})

	rows, err := fixture.service.ListBatchTasks(fixture.ctx, primary.BatchID)
	noErr(t, err)
	if submitCalls.Load() != 1 || seenCount.Load() != 4 {
		t.Fatalf("submitCalls=%d seenCount=%d, want 1/4", submitCalls.Load(), seenCount.Load())
	}
	if fixture.uploader.uploadCount() != 1 {
		t.Fatalf("uploadCount=%d, want 1 shared pre-upload", fixture.uploader.uploadCount())
	}
	if rows[1].ErrorCode != "content_safety_rejected" || rows[3].ErrorCode != generation.CodeBatchOutputShortfall {
		t.Fatalf("error codes = %q / %q", rows[1].ErrorCode, rows[3].ErrorCode)
	}
	mu.Lock()
	for _, ev := range ambEvBefore {
		if ev != generation.SubmitEvidenceNotSent {
			t.Fatalf("OnBeforeAmbiguousWrite saw %v, want all not_sent", ambEvBefore)
		}
	}
	if len(httpEvAfter) != 4 {
		t.Fatalf("OnBeforeSubmitHTTP saw %d rows, want 4", len(httpEvAfter))
	}
	for _, ev := range httpEvAfter {
		if ev != generation.SubmitEvidenceAmbiguous {
			t.Fatalf("OnBeforeSubmitHTTP saw %v, want all ambiguous", httpEvAfter)
		}
	}
	mu.Unlock()
	if err := generation.EnsureNodeWritable(fixture.ctx, fixture.store, "node-coalesce"); err != nil {
		t.Fatalf("node lock leaked after batch settled: %v", err)
	}
	adopts := fixture.builder.adoptFlags()
	if len(adopts) != 2 || !adopts[0] || adopts[1] {
		t.Fatalf("adoptFlags = %v, want [true false]", adopts)
	}
}

func TestBatchCoalescingCapsWaveSizeAtMaxNativeBatch(t *testing.T) {
	t.Parallel()
	var counts []int
	var mu sync.Mutex
	fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
		f.protocol.spec.MaxNativeBatch = 2
		f.options.GlobalSlotLimit = 4
		f.options.PerProviderSlotLimit = 4
		f.protocol.setSubmit(func(_ context.Context, _ generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
			mu.Lock()
			counts = append(counts, req.Count)
			mu.Unlock()
			items := make([]generation.DirectOutputItem, req.Count)
			for i := range req.Count {
				items[i] = generation.DirectOutputItem{
					Index: i,
					Direct: &generation.DirectOutput{
						Body: io.NopCloser(bytes.NewReader(testkit.PNG(4+i, 4))), Name: "out.png", MIMEType: "image/png",
					},
				}
			}
			return generation.SubmitOutcome{DirectItems: items}, nil
		})
	})

	primary, commit, err := fixture.service.SubmitTask(fixture.ctx, generation.TaskSubmission{
		ProjectID: "project", NodeID: "node-cap", NodeKind: generation.NodeKindImage,
		ProviderID: fixture.provider.ID, ModelID: fixture.modelID, InputMode: "text-to-image",
		CandidateCount: 4,
	})
	noErr(t, err)
	commit()

	testkit.Eventually(t, 5*time.Second, "capped batch settled", func() bool {
		rows, err := fixture.service.ListBatchTasks(fixture.ctx, primary.BatchID)
		if err != nil || len(rows) != 4 {
			return false
		}
		for _, r := range rows {
			if r.Status != generation.TaskStatusSucceeded {
				return false
			}
		}
		return true
	})
	mu.Lock()
	defer mu.Unlock()
	if len(counts) != 2 || counts[0] != 2 || counts[1] != 2 {
		t.Fatalf("wave submit counts = %v, want [2 2]", counts)
	}
}

func TestSharedPreUploadSurvivesSingleSiblingCompletion(t *testing.T) {
	t.Parallel()
	uploadStarted := make(chan struct{}, 4)
	releaseUpload := make(chan struct{})
	var submitCount atomic.Int32
	fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
		f.protocol.spec.MaxNativeBatch = 1
		f.options.GlobalSlotLimit = 4
		f.options.PerProviderSlotLimit = 4
		f.uploader.setUploadFn(func(ctx context.Context, _ generation.Connection, in generation.FileUploadInput) (string, error) {
			select {
			case uploadStarted <- struct{}{}:
			default:
			}
			select {
			case <-releaseUpload:
				return "shared-ref-1", nil
			case <-ctx.Done():
				return "", ctx.Err()
			}
		})
		f.protocol.setSubmit(func(_ context.Context, _ generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
			n := submitCount.Add(1)
			if len(req.Inputs) != 1 || req.Inputs[0].UploadedRef != "shared-ref-1" {
				return generation.SubmitOutcome{}, &generation.TaskError{Code: "missing_shared_ref", Disposition: generation.FailureRejected}
			}
			return generation.SubmitOutcome{
				Direct: &generation.DirectOutput{
					Body: io.NopCloser(bytes.NewReader(testkit.PNG(4+int(n), 4))), Name: "out.png", MIMEType: "image/png",
				},
			}, nil
		})
	})

	input := fixture.importImageInput(0)
	primary, commit, err := fixture.service.SubmitTask(fixture.ctx, generation.TaskSubmission{
		ProjectID: "project", NodeID: "node-fanout", NodeKind: generation.NodeKindImage,
		ProviderID: fixture.provider.ID, ModelID: fixture.modelID, InputMode: "reference",
		CandidateCount: 2, Inputs: []generation.FrozenInput{input},
	})
	noErr(t, err)
	commit()

	select {
	case <-uploadStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for shared pre-upload start")
	}
	// Withdraw sibling 0 while sibling 1 is still sharing the in-flight pre-upload
	rows, err := fixture.service.ListBatchTasks(fixture.ctx, primary.BatchID)
	noErr(t, err)
	testkit.Eventually(t, 5*time.Second, "both siblings claimed into submitting", func() bool {
		cur, err := fixture.service.ListBatchTasks(fixture.ctx, primary.BatchID)
		return err == nil && len(cur) == 2 &&
			cur[0].Status == generation.TaskStatusSubmitting &&
			cur[1].Status == generation.TaskStatusSubmitting
	})
	// Simulate sibling 0 terminating early via direct DB mark while upload is still in flight
	mustExec(t, fixture.store, sqlite.Statement{
		SQL:  `UPDATE generation_tasks SET status='failed', error_code='early', finished_at=2 WHERE id=?`,
		Args: []any{rows[0].ID},
	})
	close(releaseUpload)

	testkit.Eventually(t, 5*time.Second, "sibling 1 completes using shared upload", func() bool {
		cur, err := fixture.service.ListBatchTasks(fixture.ctx, primary.BatchID)
		return err == nil && len(cur) == 2 && cur[1].Status == generation.TaskStatusSucceeded
	})
	if fixture.uploader.uploadCount() != 1 {
		t.Fatalf("uploadCount = %d, want 1", fixture.uploader.uploadCount())
	}
}

func TestFirstAdoptionLatchSurvivesVersionSwitchAndDelete(t *testing.T) {
	t.Parallel()
	var fixture *mediaTestFixture
	fixture = newMediaTestFixture(t, func(f *mediaTestFixture) {
		f.protocol.spec.MaxNativeBatch = 4
		f.options.GlobalSlotLimit = 4
		f.options.PerProviderSlotLimit = 4
		f.protocol.setSubmit(func(_ context.Context, _ generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
			return generation.SubmitOutcome{
				DirectItems: []generation.DirectOutputItem{
					{Index: 0, Direct: &generation.DirectOutput{Body: io.NopCloser(bytes.NewReader(testkit.PNG(6, 4))), Name: "a.png", MIMEType: "image/png"}},
					{Index: 1, Direct: &generation.DirectOutput{Body: io.NopCloser(bytes.NewReader(testkit.PNG(7, 4))), Name: "b.png", MIMEType: "image/png"}},
					{Index: 2, Error: &generation.TaskError{Code: "transient_fail", Disposition: generation.FailureRejected}},
				},
			}, nil
		})
	})

	primary, commit, err := fixture.service.SubmitTask(fixture.ctx, generation.TaskSubmission{
		ProjectID: "project", NodeID: "node-latch", NodeKind: generation.NodeKindImage,
		ProviderID: fixture.provider.ID, ModelID: fixture.modelID, InputMode: "text-to-image",
		CandidateCount: 3,
	})
	noErr(t, err)
	commit()

	testkit.Eventually(t, 5*time.Second, "initial batch settled", func() bool {
		rows, err := fixture.service.ListBatchTasks(fixture.ctx, primary.BatchID)
		return err == nil && len(rows) == 3 &&
			rows[0].Status == generation.TaskStatusSucceeded &&
			rows[1].Status == generation.TaskStatusSucceeded &&
			rows[2].Status == generation.TaskStatusFailed
	})
	rows, err := fixture.service.ListBatchTasks(fixture.ctx, primary.BatchID)
	noErr(t, err)

	// Delete the first adopted version (row 0) completely; row 0 remains status='succeeded' in generation_tasks
	mustExec(t, fixture.store, sqlite.Statement{
		SQL: `DELETE FROM generation_versions WHERE id=?`, Args: []any{rows[0].VersionID},
	})
	// Re-run failed sibling row 2 through submission/archiving
	fixture.protocol.setSubmit(func(_ context.Context, _ generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
		if req.Count != 1 {
			return generation.SubmitOutcome{}, &generation.TaskError{Code: "unexpected_count", Disposition: generation.FailureRejected}
		}
		return generation.SubmitOutcome{
			Direct: &generation.DirectOutput{Body: io.NopCloser(bytes.NewReader(testkit.PNG(9, 4))), Name: "retry.png", MIMEType: "image/png"},
		}, nil
	})
	mustExec(t, fixture.store, sqlite.Statement{
		SQL:  `UPDATE generation_tasks SET status='pending', submit_evidence='not_sent', error_code='', finished_at=0 WHERE id=?`,
		Args: []any{rows[2].ID},
	})
	// Wake dispatcher indirectly by starting a no-op task on another node
	wakeTask, triggerCommit, err := fixture.service.SubmitTask(fixture.ctx, generation.TaskSubmission{
		ProjectID: "project", NodeID: "node-wake", NodeKind: generation.NodeKindImage,
		ProviderID: fixture.provider.ID, ModelID: fixture.modelID, InputMode: "text-to-image",
		CandidateCount: 1,
	})
	noErr(t, err)
	triggerCommit()

	testkit.Eventually(t, 5*time.Second, "retried sibling and wake task succeeded", func() bool {
		cur, err := fixture.service.GetTask(fixture.ctx, rows[2].ID)
		wake, wakeErr := fixture.service.GetTask(fixture.ctx, wakeTask.ID)
		return err == nil && cur.Status == generation.TaskStatusSucceeded &&
			wakeErr == nil && wake.Status == generation.TaskStatusSucceeded
	})
	adopts := fixture.builder.adoptFlags()
	// First 3 flags are for batch B (node-latch): true, false, then false on retry (plus 1 true for node-wake)
	if len(adopts) < 3 || !adopts[0] || adopts[1] {
		t.Fatalf("adoptFlags = %v", adopts)
	}
	// Count how many true flags occurred for node-latch: must be exactly 1
	latchTrue := 0
	for _, row := range mustQuery(t, fixture.store, `SELECT COUNT(*) FROM generation_versions WHERE node_id='node-latch'`).Values {
		if row[0].(int64) != 2 {
			t.Fatalf("node-latch version count after delete+retry = %v, want 2 (v2 + v3)", row[0])
		}
	}
	for _, flag := range adopts {
		if flag {
			latchTrue++
		}
	}
	// node-latch adopted once + node-wake adopted once = 2 total true
	if latchTrue != 2 {
		t.Fatalf("total adopt=true count = %d (adopts=%v), want 2 (one for node-latch, one for node-wake)", latchTrue, adopts)
	}
}

func TestSparseCoalescedRetryPreservesBatchIndexMapping(t *testing.T) {
	t.Parallel()
	var (
		countsMu   sync.Mutex
		seenCounts []int
	)
	fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
		f.protocol.spec.MaxNativeBatch = 4
		f.options.GlobalSlotLimit = 4
		f.options.PerProviderSlotLimit = 4
		f.protocol.setSubmit(func(_ context.Context, _ generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
			countsMu.Lock()
			seenCounts = append(seenCounts, req.Count)
			countsMu.Unlock()
			return generation.SubmitOutcome{
				DirectItems: []generation.DirectOutputItem{
					{Index: 0, Direct: &generation.DirectOutput{Body: io.NopCloser(bytes.NewReader(testkit.PNG(11, 4))), Name: "slot1.png", MIMEType: "image/png"}},
					{Index: 1, Error: &generation.TaskError{Code: "slot3_failed", Disposition: generation.FailureRejected}},
				},
			}, nil
		})
	})

	mustExec(t, fixture.store,
		sqlite.Statement{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,
			execution_snapshot_json,created_at,updated_at,finished_at
		) VALUES
			('s0','project','node-sparse','image','batch-sparse',0,'succeeded',?,?,'text-to-image',?,10,20,20),
			('s1','project','node-sparse','image','batch-sparse',1,'pending',?,?,'text-to-image',?,10,20,0),
			('s2','project','node-sparse','image','batch-sparse',2,'succeeded',?,?,'text-to-image',?,10,20,20),
			('s3','project','node-sparse','image','batch-sparse',3,'pending',?,?,'text-to-image',?,10,20,0)`,
			Args: []any{
				fixture.provider.ID, fixture.modelID, `{"version":1,"provider_id":"` + fixture.provider.ID + `","model_id":"` + fixture.modelID + `","binding":"model/mock/` + fixture.modelID + `","node_kind":"image","input_mode":"text-to-image","params":{}}`,
				fixture.provider.ID, fixture.modelID, `{"version":1,"provider_id":"` + fixture.provider.ID + `","model_id":"` + fixture.modelID + `","binding":"model/mock/` + fixture.modelID + `","node_kind":"image","input_mode":"text-to-image","params":{}}`,
				fixture.provider.ID, fixture.modelID, `{"version":1,"provider_id":"` + fixture.provider.ID + `","model_id":"` + fixture.modelID + `","binding":"model/mock/` + fixture.modelID + `","node_kind":"image","input_mode":"text-to-image","params":{}}`,
				fixture.provider.ID, fixture.modelID, `{"version":1,"provider_id":"` + fixture.provider.ID + `","model_id":"` + fixture.modelID + `","binding":"model/mock/` + fixture.modelID + `","node_kind":"image","input_mode":"text-to-image","params":{}}`,
			},
		},
	)
	// Wake dispatcher via a sibling submit on another node
	_, wake, err := fixture.service.SubmitTask(fixture.ctx, generation.TaskSubmission{
		ProjectID: "project", NodeID: "node-wake2", NodeKind: generation.NodeKindImage,
		ProviderID: fixture.provider.ID, ModelID: fixture.modelID, InputMode: "text-to-image",
	})
	noErr(t, err)
	wake()

	testkit.Eventually(t, 5*time.Second, "sparse retry wave settled", func() bool {
		rows, err := fixture.service.ListBatchTasks(fixture.ctx, "batch-sparse")
		return err == nil && len(rows) == 4 &&
			rows[1].Status == generation.TaskStatusSucceeded &&
			rows[3].Status == generation.TaskStatusFailed &&
			rows[3].ErrorCode == "slot3_failed"
	})
	rows, err := fixture.service.ListBatchTasks(fixture.ctx, "batch-sparse")
	noErr(t, err)
	testkit.Eventually(t, 5*time.Second, "wake task settled", func() bool {
		countsMu.Lock()
		defer countsMu.Unlock()
		return len(seenCounts) == 2
	})
	countsMu.Lock()
	gotCounts := slices.Clone(seenCounts)
	countsMu.Unlock()
	slices.Sort(gotCounts)
	if !slices.Equal(gotCounts, []int{1, 2}) || rows[0].Status != generation.TaskStatusSucceeded || rows[2].Status != generation.TaskStatusSucceeded ||
		rows[0].CreatedAt != 10 || rows[1].CreatedAt != 10 || rows[3].CreatedAt != 10 {
		t.Fatalf("sparse retry result: counts=%v rows=%#v", gotCounts, rows)
	}
}

func TestMixedURLAndBodyNativeBatchBothSucceed(t *testing.T) {
	t.Parallel()
	png0 := testkit.PNG(6, 4)
	png1 := testkit.PNG(8, 5)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/lead-url.png" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(png0)
	}))
	t.Cleanup(server.Close)

	for _, perProviderLimit := range []int{1, 2} {
		t.Run(fmt.Sprintf("provider_limit_%d", perProviderLimit), func(t *testing.T) {
			t.Parallel()
			fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
				f.baseURL = server.URL
				f.protocol.spec.MaxNativeBatch = 4
				f.options.GlobalSlotLimit = 2
				f.options.PerProviderSlotLimit = perProviderLimit
				f.protocol.setSubmit(func(_ context.Context, _ generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
					if req.Count != 2 {
						return generation.SubmitOutcome{}, &generation.TaskError{Code: "unexpected_count", Disposition: generation.FailureRejected}
					}
					return generation.SubmitOutcome{
						DirectItems: []generation.DirectOutputItem{
							{Index: 0, Direct: &generation.DirectOutput{URL: server.URL + "/lead-url.png", MIMEType: "image/png"}},
							{Index: 1, Direct: &generation.DirectOutput{Body: newTrackedTestBody(png1), Name: "body.png", MIMEType: "image/png"}},
						},
					}, nil
				})
			})

			primary, commit, err := fixture.service.SubmitTask(fixture.ctx, generation.TaskSubmission{
				ProjectID: "project", NodeID: "node-mixed", NodeKind: generation.NodeKindImage,
				ProviderID: fixture.provider.ID, ModelID: fixture.modelID, InputMode: "text-to-image",
				CandidateCount: 2,
			})
			noErr(t, err)
			commit()

			testkit.Eventually(t, 5*time.Second, "mixed URL+Body batch both succeed", func() bool {
				rows, err := fixture.service.ListBatchTasks(fixture.ctx, primary.BatchID)
				return err == nil && len(rows) == 2 &&
					rows[0].Status == generation.TaskStatusSucceeded &&
					rows[1].Status == generation.TaskStatusSucceeded
			})
		})
	}
}
