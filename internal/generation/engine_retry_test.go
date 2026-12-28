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

func TestRetryTaskAndBatchInPlaceReopen(t *testing.T) {
	t.Parallel()
	var (
		submitCounts       []int
		mu                 sync.Mutex
		initialPrompt      []asset.ArchivedPromptToken
		initialAspectRatio string
		initialInputMode   string
		initialBlobID      string
		retrySubmitEntered = make(chan struct{})
		retrySubmitRelease = make(chan struct{})
		retryEnteredOnce   sync.Once
	)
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
			Key: "aspect_ratio", Kind: generation.ParamKindSelect, FallbackLabel: "Aspect Ratio", Default: "1:1",
			Options: []generation.ParamOption{{Value: "1:1"}, {Value: "16:9"}},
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
			if req.InputMode != initialInputMode || !reflect.DeepEqual(req.Prompt, initialPrompt) ||
				aspectRatio != initialAspectRatio || len(req.Inputs) != 1 || req.Inputs[0].BlobID != initialBlobID {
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
			return generation.SubmitOutcome{
				DirectItems: []generation.DirectOutputItem{
					{Index: 0, Direct: &generation.DirectOutput{URL: refreshedSrv.URL + "/ok-1.png", MIMEType: "image/png"}},
				},
			}, nil
		})
	})

	input := fixture.importImageInput(0)
	primary, commit, err := fixture.service.SubmitTask(fixture.ctx, generation.TaskSubmission{
		ProjectID: "project", NodeID: "node-nb-retry", NodeKind: generation.NodeKindImage,
		ProviderID: fixture.provider.ID, ModelID: fixture.modelID, InputMode: "reference",
		Params: map[string]string{"aspect_ratio": "16:9"},
		Prompt: asset.ArchivedPromptTokensFromText("冻结提示词"),
		Inputs: []generation.FrozenInput{input}, CandidateCount: 4,
	})
	noErr(t, err)
	commit()

	testkit.Eventually(t, 5*time.Second, "initial batch settles 2 succeeded / 2 failed", func() bool {
		rows, err := fixture.service.ListBatchTasks(fixture.ctx, primary.BatchID)
		return err == nil && len(rows) == 4 &&
			rows[0].Status == generation.TaskStatusSucceeded &&
			rows[1].Status == generation.TaskStatusFailed &&
			rows[2].Status == generation.TaskStatusSucceeded &&
			rows[3].Status == generation.TaskStatusFailed
	})
	initialRows, err := fixture.service.ListBatchTasks(fixture.ctx, primary.BatchID)
	noErr(t, err)
	origCreatedAt := initialRows[0].CreatedAt
	origAsset0 := initialRows[0].OutputAssetID
	origAsset2 := initialRows[2].OutputAssetID

	// Hide batch before retrying; RetryBatchFailed must reopen hidden_at=0 on all siblings.
	_, err = fixture.service.HideBatch(fixture.ctx, primary.BatchID)
	noErr(t, err)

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

	reopened, err := fixture.service.RetryBatchFailed(fixture.ctx, primary.BatchID)
	noErr(t, err)
	for _, row := range reopened.Tasks {
		if row.HiddenAt != 0 || row.CreatedAt != origCreatedAt {
			t.Fatalf("RetryBatchFailed did not clear hidden_at or shifted created_at: %#v", row)
		}
	}
	if reopened.Tasks[0].Status != generation.TaskStatusSucceeded || reopened.Tasks[2].Status != generation.TaskStatusSucceeded ||
		reopened.Tasks[1].Status != generation.TaskStatusPending || reopened.Tasks[3].Status != generation.TaskStatusPending {
		t.Fatalf("unexpected reopened statuses: %#v", reopened.Tasks)
	}
	waitChannel(t, retrySubmitEntered, "retry native_batch submit entered")
	close(retrySubmitRelease)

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
		t.Fatal("RetryBatchFailed did not publish provider/tasks_changed")
	}

	testkit.Eventually(t, 5*time.Second, "retry batch settles 3 succeeded / 1 shortfall failed", func() bool {
		rows, err := fixture.service.ListBatchTasks(fixture.ctx, primary.BatchID)
		return err == nil && len(rows) == 4 &&
			rows[1].Status == generation.TaskStatusSucceeded &&
			rows[3].Status == generation.TaskStatusFailed &&
			rows[3].ErrorCode == generation.CodeBatchOutputShortfall
	})
	afterRows, err := fixture.service.ListBatchTasks(fixture.ctx, primary.BatchID)
	noErr(t, err)
	if afterRows[0].OutputAssetID != origAsset0 || afterRows[2].OutputAssetID != origAsset2 {
		t.Fatalf("succeeded siblings mutated: %#v", afterRows)
	}
	mu.Lock()
	gotCounts := slices.Clone(submitCounts)
	mu.Unlock()
	if !slices.Equal(gotCounts, []int{4, 2}) {
		t.Fatalf("submit counts = %v, want [4 2]", gotCounts)
	}
	adopts := fixture.builder.adoptFlags()
	if len(adopts) != 3 || !adopts[0] || adopts[1] || adopts[2] {
		t.Fatalf("adoptFlags = %v, want [true false false]", adopts)
	}
}

func TestRetryPreFlightRejectionsAndLocalDriverGuard(t *testing.T) {
	t.Parallel()
	fixture := newMediaTestFixture(t, nil)
	input := fixture.importImageInput(0)
	var submits atomic.Int64
	fixture.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
		submits.Add(1)
		return generation.SubmitOutcome{}, errors.New("must not submit")
	})

	seedTask := func(id, nodeID, status, driver, binding, inputAssetID, inputBlobID string) {
		t.Helper()
		snap := generation.ExecutionSnapshot{
			Version: 1, ProviderID: fixture.provider.ID, EffectiveBaseURL: fixture.baseURL,
			ModelID: fixture.modelID, Binding: binding, NodeKind: generation.NodeKindImage,
			InputMode: "reference", Params: map[string]string{"aspect_ratio": "16:9"},
			Prompt: asset.ArchivedPromptTokensFromText("原始提示词"),
		}
		if inputAssetID != "" {
			snap.Inputs = []generation.FrozenInputDescriptor{{
				SlotIndex: 0, Role: "reference", Kind: generation.NodeKindImage,
				Name: input.Name, AssetID: inputAssetID, BlobID: inputBlobID,
			}}
		}
		raw, err := json.Marshal(snap)
		noErr(t, err)
		mustExec(t, fixture.store, sqlite.Statement{
			SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,driver_kind,status,provider_id,model_id,input_mode,
				execution_snapshot_json,submit_evidence,created_at,updated_at,finished_at
			) VALUES(?,'project',?,'image',?,?,?,?,'reference',?,'rejected',1,1,2)`,
			Args: []any{id, nodeID, driver, status, fixture.provider.ID, fixture.modelID, string(raw)},
		})
	}

	diskMissingInput := fixture.importImageInput(1)
	diskBlob, err := fixture.assets.GetBlob(fixture.ctx, diskMissingInput.BlobID)
	noErr(t, err)
	noErr(t, os.Remove(filepath.Join(fixture.media.Root(), filepath.FromSlash(diskBlob.RelativePath))))

	binding := generation.ModelBinding("mock", fixture.modelID).String()
	seedTask("missing-asset", "n-miss-a", "failed", "cloud", binding, "deleted-asset-id", input.BlobID)
	seedTask("missing-blob", "n-miss-b", "failed", "cloud", binding, input.AssetID, "deleted-blob-id")
	seedTask("missing-blob-file", "n-miss-bf", "failed", "cloud", binding, diskMissingInput.AssetID, diskMissingInput.BlobID)
	seedTask("rebound", "n-rebind", "failed", "cloud", generation.ModelBinding("other", fixture.modelID).String(), "", "")
	seedTask("cancelled-row", "n-cancelled", "cancelled", "cloud", binding, "", "")
	seedTask("abandoned-row", "n-abandoned", "abandoned", "cloud", binding, "", "")
	seedTask("local-row", "n-local", "failed", "local", binding, "", "")
	seedTask("ok-to-disable", "n-disable", "failed", "cloud", binding, "", "")

	for _, tc := range []struct {
		id       string
		wantCode string
	}{
		{"missing-asset", "asset_not_found"},
		{"missing-blob", "blob_not_found"},
		{"missing-blob-file", "blob_not_found"},
		{"rebound", "retry_model_binding_changed"},
	} {
		_, err := fixture.service.RetryTask(fixture.ctx, tc.id)
		appErr, ok := platform.AsAppError(err)
		if !ok || appErr.Code != tc.wantCode {
			t.Fatalf("%s err = %v, want code %s", tc.id, err, tc.wantCode)
		}
	}
	for _, id := range []string{"cancelled-row", "abandoned-row"} {
		if _, err := fixture.service.RetryTask(fixture.ctx, id); !errors.Is(err, generation.ErrTaskStateConflict) {
			t.Fatalf("%s err = %v, want ErrTaskStateConflict", id, err)
		}
	}
	if _, err := fixture.service.RetryTask(fixture.ctx, "local-row"); !errors.Is(err, generation.ErrExecutionDriverUnavailable) {
		t.Fatalf("local-row err = %v, want ErrExecutionDriverUnavailable", err)
	}
	_, err = fixture.service.UpdateProvider(fixture.ctx, generation.UpdateProviderInput{
		ID: fixture.provider.ID, Name: "Mock Provider", PresetID: "mockpreset",
		BaseURL: fixture.baseURL, APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: []generation.ProviderModelInput{{
			ModelID: fixture.modelID, NodeKind: generation.NodeKindImage,
			Source: generation.ModelSourceBuiltin, Enabled: false,
		}},
	})
	noErr(t, err)
	if _, err := fixture.service.RetryTask(fixture.ctx, "ok-to-disable"); !errors.Is(err, generation.ErrModelDisabled) {
		t.Fatalf("disabled model err = %v, want ErrModelDisabled", err)
	}
	if submits.Load() != 0 {
		t.Fatalf("rejected retries issued %d remote submits", submits.Load())
	}
}

func TestStaleAttemptAPollAndRefreshDoNotOverwriteAttemptB(t *testing.T) {
	t.Parallel()
	pollEntered := make(chan struct{})
	pollRelease := make(chan struct{})
	var firstOnce sync.Once

	f := prepareFanoutTestFixture(t, generation.NodeKindVideo, func(mf *mediaTestFixture) {
		mf.protocol.setPoll(func(ctx context.Context, _ generation.Connection, handle generation.RemoteHandle) (generation.PollResult, error) {
			if handle.ID == "rem-attempt-A" || handle.ID == "rem-ref-A" {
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
			execution_snapshot_json,submit_evidence,remote_task_id,remote_meta_json,next_poll_at,created_at,updated_at
		) VALUES('stale-poll','project','node-sp','video','running',?,?,'text-to-video',?,'accepted','rem-attempt-A','{}',1,1,1)`,
			Args: []any{f.provider.ID, f.modelID, snapshot}},
	)
	noErr(t, f.service.Start(f.ctx, f.options))
	f.clock.Advance(2 * time.Second)
	waitChannel(t, pollEntered, "attempt A poll worker entered")
	mustExec(t, f.store, sqlite.Statement{
		SQL: `UPDATE generation_tasks SET remote_task_id='rem-attempt-B', status='running', error_code='', next_poll_at=9999999999999 WHERE id='stale-poll'`,
	})
	close(pollRelease)
	time.Sleep(80 * time.Millisecond)
	latest, err := f.service.GetTask(f.ctx, "stale-poll")
	noErr(t, err)
	if latest.Status != generation.TaskStatusRunning || latest.ErrorCode != "" {
		t.Fatalf("stale poll worker clobbered retried attempt B: %#v", latest)
	}

	pollEntered = make(chan struct{})
	pollRelease = make(chan struct{})
	firstOnce = sync.Once{}
	mustExec(t, f.store, sqlite.Statement{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
			execution_snapshot_json,submit_evidence,remote_task_id,remote_meta_json,created_at,updated_at
		) VALUES('stale-ref','project','node-sr','video','uncertain',?,?,'text-to-video',?,'accepted','rem-ref-A','{}',1,1)`,
		Args: []any{f.provider.ID, f.modelID, snapshot}},
	)
	done := make(chan error, 1)
	go func() {
		_, err := f.service.RefreshTask(f.ctx, "stale-ref")
		done <- err
	}()
	waitChannel(t, pollEntered, "attempt A refresh entered")
	mustExec(t, f.store, sqlite.Statement{
		SQL: `UPDATE generation_tasks SET remote_task_id='rem-ref-B', status='running', error_code='', next_poll_at=9999999999999 WHERE id='stale-ref'`,
	})
	close(pollRelease)
	noErr(t, <-done)
	latestRef, err := f.service.GetTask(f.ctx, "stale-ref")
	noErr(t, err)
	if latestRef.Status != generation.TaskStatusRunning || latestRef.ErrorCode != "" {
		t.Fatalf("stale refresh clobbered retried attempt B: %#v", latestRef)
	}
}

func TestRetryMidFlightStartupRecoveryAndSingleTaskRetry(t *testing.T) {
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
	mustExec(t, store,
		sqlite.Statement{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,
			submit_evidence,output_asset_id,created_at,updated_at,finished_at
		) VALUES
			('mr-0','project','node-mr','image','mid-retry',0,'succeeded',?,'image-01','text-to-image','accepted','asset-orig',1,1,2),
			('mr-1','project','node-mr','image','mid-retry',1,'submitting',?,'image-01','text-to-image','ambiguous',NULL,1,2,0),
			('mr-2','project','node-mr','image','mid-retry',2,'submitting',?,'image-01','text-to-image','not_sent',NULL,1,2,0)`,
			Args: []any{provider.ID, provider.ID, provider.ID}},
	)

	store2 := testkit.OpenStoreAt(t, dbPath, migrations...)
	service2 := newRegisteredService(t, store2, testkit.NewChanges(t), dataDir)
	noErr(t, service2.Start(context.Background(), generation.EngineOptions{GlobalSlotLimit: 2, PerProviderSlotLimit: 1}))
	t.Cleanup(func() { _ = service2.Close() })

	rows, err := service2.ListBatchTasks(context.Background(), "mid-retry")
	noErr(t, err)
	if rows[0].Status != generation.TaskStatusSucceeded || rows[0].OutputAssetID != "asset-orig" ||
		rows[1].Status != generation.TaskStatusUncertain || rows[1].ErrorCode != generation.CodeSubmitInterruptedUncertain ||
		rows[2].Status != generation.TaskStatusFailed || rows[2].ErrorCode != generation.CodeLocalQueuedInterrupted {
		t.Fatalf("recovered rows = %#v", rows)
	}
}
