package generation_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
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

type fanoutTestFixture struct {
	*mediaTestFixture
	nodeKind string
}

func prepareFanoutTestFixture(t *testing.T, nodeKind string, configure func(*mediaTestFixture)) *fanoutTestFixture {
	t.Helper()
	store := newTaskStore(t)
	changes := testkit.NewChanges(t)
	media := testkit.NewMediaServer(t)
	assets := asset.New(store, changes, media)
	dataDir := t.TempDir()
	service := generation.New(store, changes, dataDir)
	clock := newTestManualClock()

	spec := defaultMockMediaSpec()
	spec.NodeKind = nodeKind
	spec.MaxNativeBatch = 0
	if nodeKind == generation.NodeKindVideo {
		spec.CommonCapabilities = generation.Capabilities{
			Modes: []generation.ModeSpec{
				{ID: "text-to-video", Roles: map[string][]string{"reference": {generation.NodeKindText}}},
				{ID: "reference", Roles: map[string][]string{"reference": {generation.NodeKindImage, generation.NodeKindText, generation.NodeKindVideo, generation.NodeKindAudio}}},
			},
		}
	} else {
		spec.CommonCapabilities = generation.Capabilities{
			Modes: []generation.ModeSpec{
				{ID: "text-to-audio", Roles: map[string][]string{"reference": {generation.NodeKindText}}},
				{ID: "reference", Roles: map[string][]string{"reference": {generation.NodeKindImage, generation.NodeKindText, generation.NodeKindVideo, generation.NodeKindAudio}}},
			},
		}
	}

	modelID := "mock-" + nodeKind
	fixture := &mediaTestFixture{
		t: t, ctx: context.Background(), store: store, changes: changes, media: media,
		assets: assets, service: service, dataDir: dataDir,
		protocol: &mediaTestProtocol{spec: spec},
		uploader: &mediaTestUploader{},
		builder:  &mediaTestOutcomeBuilder{},
		clock:    clock,
		options:  generation.EngineOptions{Now: clock.Now, After: clock.After},
		baseURL:  "https://mock.example.test", withUploader: true, modelID: modelID,
	}
	if configure != nil {
		configure(fixture)
	}
	if fixture.options.Now == nil {
		fixture.options.Now = clock.Now
	}
	if fixture.options.After == nil {
		fixture.options.After = clock.After
	}

	registry := service.Registry()
	if err := registry.RegisterMediaProtocol(fixture.protocol); err != nil {
		t.Fatal(err)
	}
	protocolBinding := generation.ProtocolBinding("mock", "main").String()
	modelBinding := generation.ModelBinding("mock", fixture.modelID).String()
	if err := registry.RegisterBuiltinMediaModel(generation.BuiltinMediaModel{
		Namespace: "mock", NamespaceName: "Mock", ModelID: fixture.modelID, DisplayName: fixture.modelID,
		NodeKind: nodeKind, ProtocolBinding: protocolBinding, Capabilities: fixture.protocol.spec.CommonCapabilities,
	}); err != nil {
		t.Fatal(err)
	}
	preset := generation.Preset{
		ID: "mockpreset", Name: "Mock Preset", DefaultBaseURL: fixture.baseURL,
		SupportedNodeKinds: []string{generation.NodeKindVideo, generation.NodeKindImage, generation.NodeKindAudio, generation.NodeKindText},
		BuiltinModels: []generation.PresetBuiltinModel{{
			ModelID: fixture.modelID, NodeKind: nodeKind, Binding: modelBinding,
		}},
	}
	if fixture.withUploader {
		preset.FileUploader = fixture.uploader
	}
	if err := registry.RegisterPreset(preset); err != nil {
		t.Fatal(err)
	}
	if err := registry.Freeze(); err != nil {
		t.Fatal(err)
	}
	if err := service.LoadProviders(); err != nil {
		t.Fatal(err)
	}
	provider, err := service.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "Mock Provider", PresetID: "mockpreset", BaseURL: fixture.baseURL, APIKey: "test-mock-key-1",
		Models: []generation.ProviderModelInput{{
			ModelID: fixture.modelID, NodeKind: nodeKind,
			Source: generation.ModelSourceBuiltin, Enabled: true,
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	fixture.provider = provider
	service.AttachAssets(assets)
	service.AttachOutcomeStatementBuilder(fixture.builder)
	service.AttachRetryNodeVerifier(fixture.builder)
	t.Cleanup(func() { _ = service.Close() })
	return &fanoutTestFixture{mediaTestFixture: fixture, nodeKind: nodeKind}
}

func newFanoutTestFixture(t *testing.T, nodeKind string, configure func(*mediaTestFixture)) *fanoutTestFixture {
	t.Helper()
	fixture := prepareFanoutTestFixture(t, nodeKind, configure)
	if err := fixture.service.Start(fixture.ctx, fixture.options); err != nil {
		t.Fatal(err)
	}
	return fixture
}

func (f *fanoutTestFixture) submitFanout(nodeID, prompt string, count int, inputs []generation.FrozenInput) generation.TaskSummary {
	f.t.Helper()
	mode := "text-to-" + f.nodeKind
	if len(inputs) > 0 {
		mode = "reference"
	}
	summary, commit, err := f.service.SubmitTask(f.ctx, generation.TaskSubmission{
		ProjectID: "project", NodeID: nodeID, NodeKind: f.nodeKind,
		ProviderID: f.provider.ID, ModelID: f.modelID, InputMode: mode,
		Prompt: asset.ArchivedPromptTokensFromText(prompt), Inputs: inputs,
		CandidateCount: count,
	})
	if err != nil {
		f.t.Fatal(err)
	}
	commit()
	return summary
}

func sampleMP4Bytes(t *testing.T) []byte {
	t.Helper()
	path := filepath.Join(t.TempDir(), "sample.mp4")
	out, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=size=64x64:rate=10", "-t", "0.2", "-c", "mpeg4", path).CombinedOutput()
	if err != nil {
		t.Fatalf("ffmpeg sample mp4: %v %s", err, out)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read sample mp4: %v", err)
	}
	return data
}

func TestFanoutVideoMultiWaveQuotaAndIndependentArchive(t *testing.T) {
	t.Parallel()
	var (
		inflightSubmits atomic.Int64
		maxSubmits      atomic.Int64
		submitSeq       atomic.Int64
		wave1Entered    = make(chan struct{}, 4)
		releaseWave1    = make(chan struct{})
		wave2Entered    = make(chan struct{}, 4)
		releaseWave2    = make(chan struct{})
		releaseDL0      = make(chan struct{})
		dlSeq           atomic.Int64
		seenCounts      []int
		countsMu        sync.Mutex
	)
	var closeW1, closeW2, closeDL0 sync.Once
	unlockW1 := func() { closeW1.Do(func() { close(releaseWave1) }) }
	unlockW2 := func() { closeW2.Do(func() { close(releaseWave2) }) }
	unlockDL0 := func() { closeDL0.Do(func() { close(releaseDL0) }) }

	mp4 := sampleMP4Bytes(t)
	fixture := newFanoutTestFixture(t, generation.NodeKindVideo, func(f *mediaTestFixture) {
		f.options.GlobalSlotLimit = 4
		f.options.PerProviderSlotLimit = 2
		f.withUploader = false
		f.protocol.setSubmit(func(ctx context.Context, _ generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
			countsMu.Lock()
			seenCounts = append(seenCounts, req.Count)
			countsMu.Unlock()
			cur := inflightSubmits.Add(1)
			for {
				prev := maxSubmits.Load()
				if cur <= prev || maxSubmits.CompareAndSwap(prev, cur) {
					break
				}
			}
			defer inflightSubmits.Add(-1)
			seq := submitSeq.Add(1)
			if seq <= 2 {
				wave1Entered <- struct{}{}
				<-releaseWave1
			} else {
				wave2Entered <- struct{}{}
				<-releaseWave2
			}
			return generation.SubmitOutcome{
				Remote:        &generation.RemoteHandle{ID: fmt.Sprintf("vid-%d", seq)},
				InitialStatus: generation.RemoteStatusQueued,
				NextPollAfter: time.Hour,
			}, nil
		})
		f.protocol.setPoll(func(_ context.Context, _ generation.Connection, handle generation.RemoteHandle) (generation.PollResult, error) {
			if handle.ID == "vid-4" {
				return generation.PollResult{
					Status: generation.RemoteStatusFailed,
					Error:  &generation.TaskError{Code: "content_blocked"},
				}, nil
			}
			return generation.PollResult{Status: generation.RemoteStatusCompleted}, nil
		})
		f.protocol.setDownload(func(_ context.Context, _ generation.Connection, handle generation.RemoteHandle) (*generation.ArtifactStream, error) {
			if dlSeq.Add(1) == 1 {
				<-releaseDL0
			}
			return &generation.ArtifactStream{
				Body: io.NopCloser(bytes.NewReader(mp4)), Name: handle.ID + ".mp4", MIMEType: "video/mp4",
			}, nil
		})
	})
	t.Cleanup(func() { unlockW1(); unlockW2(); unlockDL0() })

	summary := fixture.submitFanout("node-video-4", "两波视频", 4, nil)
	if summary.BatchID == "" || summary.BatchIndex != 0 {
		t.Fatalf("submit summary = %#v", summary)
	}
	waitChannel(t, wave1Entered, "wave1 #1")
	waitChannel(t, wave1Entered, "wave1 #2")
	select {
	case <-wave2Entered:
		t.Fatal("wave2 dispatched before wave1 released provider slots")
	case <-time.After(60 * time.Millisecond):
	}
	if got := maxSubmits.Load(); got != 2 {
		t.Fatalf("wave1 concurrent submits = %d, want 2", got)
	}

	unlockW1()
	waitChannel(t, wave2Entered, "wave2 #1")
	waitChannel(t, wave2Entered, "wave2 #2")
	unlockW2()

	testkit.Eventually(t, 5*time.Second, "all 4 siblings queued", func() bool {
		rows, err := fixture.service.ListBatchTasks(fixture.ctx, summary.BatchID)
		if err != nil || len(rows) != 4 {
			return false
		}
		for _, r := range rows {
			if r.Status != generation.TaskStatusQueued {
				return false
			}
		}
		return true
	})
	if maxSubmits.Load() > 2 {
		t.Fatalf("exceeded per-provider slot limit 2: max=%d", maxSubmits.Load())
	}
	countsMu.Lock()
	gotCounts := slices.Clone(seenCounts)
	countsMu.Unlock()
	if !slices.Equal(gotCounts, []int{1, 1, 1, 1}) {
		t.Fatalf("fanout submit counts = %v, want [1 1 1 1]", gotCounts)
	}

	_, err := fixture.service.RefreshBatch(fixture.ctx, summary.BatchID)
	noErr(t, err)
	testkit.Eventually(t, 5*time.Second, "one sibling succeeds and one fails while DL0 blocks", func() bool {
		rows, err := fixture.service.ListBatchTasks(fixture.ctx, summary.BatchID)
		if err != nil || len(rows) != 4 {
			return false
		}
		succ, fail := 0, 0
		for _, r := range rows {
			switch r.Status {
			case generation.TaskStatusSucceeded:
				succ++
			case generation.TaskStatusFailed:
				fail++
			}
		}
		return succ >= 1 && fail == 1
	})
	unlockDL0()
	testkit.Eventually(t, 5*time.Second, "batch finishes with 3 succeeded and 1 failed", func() bool {
		rows, err := fixture.service.ListBatchTasks(fixture.ctx, summary.BatchID)
		if err != nil || len(rows) != 4 {
			return false
		}
		succ, fail := 0, 0
		for _, r := range rows {
			switch r.Status {
			case generation.TaskStatusSucceeded:
				succ++
			case generation.TaskStatusFailed:
				fail++
			}
		}
		return succ == 3 && fail == 1
	})
	adoptions := fixture.builder.adoptFlags()
	if !slices.Equal(adoptions, []bool{true, false, false}) {
		t.Fatalf("adopt flags = %v, want [true false false]", adoptions)
	}
}

func TestFanoutColdCachePreUploadBarrierAndSharedRefresh(t *testing.T) {
	t.Parallel()
	var (
		uploadCalls     atomic.Int64
		invalidateCalls atomic.Int64
		uploadStarted   = make(chan struct{}, 4)
		releaseUpload1  = make(chan struct{})
		releaseSubmits  = make(chan struct{})
		submitsOnRef1   atomic.Int64
		mu              sync.Mutex
		submitRefs      []string
	)
	var closeUploadOnce, closeSubmitOnce sync.Once
	closeUpload1 := func() { closeUploadOnce.Do(func() { close(releaseUpload1) }) }
	closeSubmits := func() { closeSubmitOnce.Do(func() { close(releaseSubmits) }) }
	t.Cleanup(func() { closeUpload1(); closeSubmits() })
	png := testkit.PNG(4, 4)
	fixture := newFanoutTestFixture(t, generation.NodeKindAudio, func(f *mediaTestFixture) {
		f.options.GlobalSlotLimit = 4
		f.options.PerProviderSlotLimit = 2
		f.uploader.setUploadFn(func(context.Context, generation.Connection, generation.FileUploadInput) (string, error) {
			n := uploadCalls.Add(1)
			if n == 1 {
				uploadStarted <- struct{}{}
				<-releaseUpload1
				return "ref-v1", nil
			}
			return fmt.Sprintf("ref-v%d", n), nil
		})
		f.uploader.setInvalidateFn(func(_ context.Context, _ generation.Connection, _, _, expectedRef string) error {
			invalidateCalls.Add(1)
			if expectedRef != "ref-v1" {
				return fmt.Errorf("unexpected expectedRef %q", expectedRef)
			}
			return nil
		})
		f.protocol.setSubmit(func(_ context.Context, _ generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
			ref := ""
			if len(req.Inputs) > 0 {
				ref = req.Inputs[0].UploadedRef
			}
			mu.Lock()
			submitRefs = append(submitRefs, ref)
			seq := len(submitRefs)
			mu.Unlock()
			if ref == "ref-v1" {
				if submitsOnRef1.Add(1) <= 2 {
					<-releaseSubmits
				}
				return generation.SubmitOutcome{}, &generation.TaskError{
					Code: "uploaded_file_expired", Params: map[string]string{"uploaded_ref": "ref-v1"},
					Disposition: generation.FailureFileExpired,
				}
			}
			return generation.SubmitOutcome{
				Remote:        &generation.RemoteHandle{ID: fmt.Sprintf("aud-%s-%d", ref, seq)},
				InitialStatus: generation.RemoteStatusQueued,
				NextPollAfter: time.Hour,
			}, nil
		})
		f.protocol.setPoll(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.PollResult, error) {
			return generation.PollResult{Status: generation.RemoteStatusCompleted}, nil
		})
		f.protocol.setDownload(func(context.Context, generation.Connection, generation.RemoteHandle) (*generation.ArtifactStream, error) {
			return &generation.ArtifactStream{Body: io.NopCloser(bytes.NewReader(png)), Name: "out.png", MIMEType: "image/png"}, nil
		})
	})

	input := fixture.importImageInput(0)
	summary := fixture.submitFanout("node-audio-barrier", "冷缓存共享预上传", 4, []generation.FrozenInput{input})

	waitChannel(t, uploadStarted, "cold-cache upload #1")
	time.Sleep(60 * time.Millisecond)
	if got := uploadCalls.Load(); got != 1 {
		t.Fatalf("cold-cache concurrent upload calls = %d, want 1", got)
	}
	closeUpload1()

	testkit.Eventually(t, 3*time.Second, "wave1 submits on ref-v1", func() bool {
		return submitsOnRef1.Load() == 2
	})
	closeSubmits()

	testkit.Eventually(t, 5*time.Second, "all 4 siblings queued on ref-v2", func() bool {
		rows, err := fixture.service.ListBatchTasks(fixture.ctx, summary.BatchID)
		if err != nil || len(rows) != 4 {
			return false
		}
		for _, r := range rows {
			if r.Status != generation.TaskStatusQueued {
				return false
			}
		}
		return true
	})
	if got := invalidateCalls.Load(); got != 1 {
		t.Fatalf("shared invalidate calls = %d, want 1", got)
	}
	if got := uploadCalls.Load(); got != 2 {
		t.Fatalf("total upload calls (cold + shared refresh) = %d, want 2", got)
	}
	mu.Lock()
	refV2Count := 0
	for _, r := range submitRefs {
		if r == "ref-v2" {
			refV2Count++
		}
	}
	mu.Unlock()
	if refV2Count != 4 {
		t.Fatalf("submitRefs = %v, want 4 uses of ref-v2", submitRefs)
	}
}

func TestFanoutCancelBatchAbortsPreUploadAndAggregatesOutcomes(t *testing.T) {
	t.Parallel()

	t.Run("abort_preupload_and_pending_never_cross_billing_boundary", func(t *testing.T) {
		t.Parallel()
		var (
			uploadSeq      atomic.Int64
			upload2Entered = make(chan struct{})
			upload2Cancel  = make(chan struct{})
			upload2Release = make(chan struct{})
			closeU2        sync.Once
		)
		fixture := newFanoutTestFixture(t, generation.NodeKindVideo, func(f *mediaTestFixture) {
			f.options.GlobalSlotLimit = 1
			f.options.PerProviderSlotLimit = 1
			f.protocol.setCancelCapability(generation.CancelCapabilityActive)
			f.uploader.setUploadFn(func(ctx context.Context, _ generation.Connection, _ generation.FileUploadInput) (string, error) {
				if uploadSeq.Add(1) == 1 {
					return "ref-ok", nil
				}
				close(upload2Entered)
				<-ctx.Done()
				close(upload2Cancel)
				<-upload2Release
				return "", ctx.Err()
			})
			f.protocol.setCancel(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.CancelResponse, error) {
				return generation.CancelResponse{Outcome: generation.CancelOutcomeCancelled, RemoteStatus: generation.RemoteStatusCancelled}, nil
			})
		})
		t.Cleanup(func() { closeU2.Do(func() { close(upload2Release) }) })

		input := fixture.importImageInput(0)
		noErr(t, fixture.service.PauseForQuit(fixture.ctx, time.Second))
		snapshot := fmt.Sprintf(`{"version":1,"provider_id":%q,"provider_kind":"preset","preset_id":"mockpreset","effective_base_url":%q,"model_id":%q,"binding":%q,"node_kind":"video","input_mode":"reference","params":{},"inputs":[{"slot_index":0,"role":"reference","kind":"image","name":%q,"asset_id":%q,"blob_id":%q}],"cancel_capability":"active","upload_purposes":["test_input"]}`,
			fixture.provider.ID, fixture.baseURL, fixture.modelID,
			generation.ModelBinding("mock", fixture.modelID).String(),
			input.Name, input.AssetID, input.BlobID,
		)
		uploadSeq.Store(1)
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,
				execution_snapshot_json,submit_evidence,cancel_capability,remote_task_id,next_poll_at,created_at,updated_at
			) VALUES
				('fcr-0','project','node-cancel-race','video','fanout-cancel-race',0,'queued',?,?,'reference',?,'accepted','active','vid-0',9999999999999,1,1),
				('fcr-1','project','node-cancel-race','video','fanout-cancel-race',1,'pending',?,?,'reference',?,'not_sent','active','',0,1,1),
				('fcr-2','project','node-cancel-race','video','fanout-cancel-race',2,'pending',?,?,'reference',?,'not_sent','active','',0,1,1)`,
				Args: []any{
					fixture.provider.ID, fixture.modelID, snapshot,
					fixture.provider.ID, fixture.modelID, snapshot,
					fixture.provider.ID, fixture.modelID, snapshot,
				},
			},
			sqlite.Statement{SQL: `INSERT INTO generation_task_inputs(task_id,slot_index,role,kind,name,input_asset_id,input_blob_id)
				VALUES('fcr-1',0,'reference','image',?,?,?),('fcr-2',0,'reference','image',?,?,?)`,
				Args: []any{input.Name, input.AssetID, input.BlobID, input.Name, input.AssetID, input.BlobID},
			},
		)
		fixture.service.ResumeFromQuit()
		waitChannel(t, upload2Entered, "fcr-1 blocked in pre-upload")

		res, err := fixture.service.CancelBatch(fixture.ctx, "fanout-cancel-race")
		noErr(t, err)
		waitChannel(t, upload2Cancel, "fcr-1 pre-upload canceled by CancelBatch")
		closeU2.Do(func() { close(upload2Release) })

		if res.Outcome != generation.CancelOutcomeCancelled || len(res.Tasks) != 3 {
			t.Fatalf("cancel result = %#v", res)
		}
		for _, task := range res.Tasks {
			if task.Status != generation.TaskStatusCancelled {
				t.Fatalf("task not cancelled: %#v", task)
			}
		}
		if res.Tasks[1].SubmitEvidence != generation.SubmitEvidenceNotSent || res.Tasks[2].SubmitEvidence != generation.SubmitEvidenceNotSent {
			t.Fatalf("pre-upload evidence drifted: %#v", res.Tasks)
		}
		if fixture.protocol.submitCount() != 0 {
			t.Fatalf("canceled pre-upload crossed billing boundary: submitCount=%d", fixture.protocol.submitCount())
		}
		if fixture.protocol.cancelCount() != 1 || fixture.protocol.cancelCalls[0].ID != "vid-0" {
			t.Fatalf("cancel calls = %#v", fixture.protocol.cancelCalls)
		}
		noErr(t, generation.EnsureNodeWritable(fixture.ctx, fixture.store, "node-cancel-race"))
	})

	t.Run("cancel_batch_wins_billing_boundary_cas_blocks_submit", func(t *testing.T) {
		t.Parallel()
		beforeWriteEntered := make(chan struct{})
		releaseBeforeWrite := make(chan struct{})
		var onceHook, closeHook sync.Once
		unlockHook := func() { closeHook.Do(func() { close(releaseBeforeWrite) }) }

		fixture := newFanoutTestFixture(t, generation.NodeKindVideo, func(f *mediaTestFixture) {
			f.options.GlobalSlotLimit = 1
			f.options.PerProviderSlotLimit = 1
			f.withUploader = false
			f.protocol.setCancelCapability(generation.CancelCapabilityActive)
			f.options.Hooks = &generation.EngineTestHooks{
				OnBeforeAmbiguousWrite: func(_ context.Context, taskID string) {
					if taskID == "cr-1" {
						onceHook.Do(func() {
							close(beforeWriteEntered)
							<-releaseBeforeWrite
						})
					}
				},
			}
			f.protocol.setCancel(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.CancelResponse, error) {
				return generation.CancelResponse{Outcome: generation.CancelOutcomeCancelled, RemoteStatus: generation.RemoteStatusCancelled}, nil
			})
			f.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
				t.Error("submit must not fire after CancelBatch won not_sent -> cancelled CAS")
				return generation.SubmitOutcome{}, errors.New("must not submit")
			})
		})
		t.Cleanup(unlockHook)

		snap := fmt.Sprintf(`{"version":1,"provider_id":%q,"provider_kind":"preset","preset_id":"mockpreset","effective_base_url":%q,"model_id":%q,"binding":%q,"node_kind":"video","input_mode":"text-to-video","params":{},"cancel_capability":"active"}`,
			fixture.provider.ID, fixture.baseURL, fixture.modelID, generation.ModelBinding("mock", fixture.modelID).String(),
		)
		noErr(t, fixture.service.PauseForQuit(fixture.ctx, time.Second))
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,
				execution_snapshot_json,submit_evidence,cancel_capability,remote_task_id,next_poll_at,created_at,updated_at
			) VALUES
				('cr-0','project','node-cas-race','video','cas-race',0,'queued',?,?,'text-to-video',?,'accepted','active','r-cr-0',9999999999999,1,1),
				('cr-1','project','node-cas-race','video','cas-race',1,'pending',?,?,'text-to-video',?,'not_sent','active','',0,1,1)`,
				Args: []any{
					fixture.provider.ID, fixture.modelID, snap,
					fixture.provider.ID, fixture.modelID, snap,
				},
			},
		)
		fixture.service.ResumeFromQuit()
		waitChannel(t, beforeWriteEntered, "cr-1 reached before ambiguous write hook")

		res, err := fixture.service.CancelBatch(fixture.ctx, "cas-race")
		noErr(t, err)
		unlockHook()
		testkit.Eventually(t, 5*time.Second, "cas-race settled cancelled", func() bool {
			rows, err := fixture.service.ListBatchTasks(fixture.ctx, "cas-race")
			return err == nil && len(rows) == 2 &&
				rows[0].Status == generation.TaskStatusCancelled &&
				rows[1].Status == generation.TaskStatusCancelled
		})
		rows, err := fixture.service.ListBatchTasks(fixture.ctx, "cas-race")
		noErr(t, err)
		if res.Outcome != generation.CancelOutcomeCancelled || rows[1].SubmitEvidence != generation.SubmitEvidenceNotSent || fixture.protocol.submitCount() != 0 {
			t.Fatalf("cas-race res=%#v rows=%#v submits=%d", res, rows, fixture.protocol.submitCount())
		}
	})

	t.Run("mixed_outcomes_and_nonblocking_verify", func(t *testing.T) {
		t.Parallel()
		mp4 := sampleMP4Bytes(t)
		verifyPollEntered := make(chan struct{}, 1)
		releaseVerifyPoll := make(chan struct{})
		var closeVerify sync.Once
		unlockVerify := func() { closeVerify.Do(func() { close(releaseVerifyPoll) }) }

		fixture := newFanoutTestFixture(t, generation.NodeKindVideo, func(f *mediaTestFixture) {
			f.options.GlobalSlotLimit = 4
			f.options.PerProviderSlotLimit = 4
			f.options.CancelVerifyWindow = 2 * time.Second
			f.withUploader = false
			f.protocol.setCancelCapability(generation.CancelCapabilityActive)
			f.protocol.setCancel(func(_ context.Context, _ generation.Connection, handle generation.RemoteHandle) (generation.CancelResponse, error) {
				switch handle.ID {
				case "m-cancel", "m-accepted-cancel":
					return generation.CancelResponse{Outcome: generation.CancelOutcomeCancelled, RemoteStatus: generation.RemoteStatusCancelled}, nil
				case "m-done", "m-only-done":
					return generation.CancelResponse{Outcome: generation.CancelOutcomeAlreadyCompleted, RemoteStatus: generation.RemoteStatusCompleted}, nil
				case "m-accepted-timeout":
					return generation.CancelResponse{Outcome: generation.CancelOutcomeAccepted, RemoteStatus: generation.RemoteStatusRunning}, nil
				default:
					return generation.CancelResponse{Outcome: generation.CancelOutcomeUnsupportedInState, RemoteStatus: generation.RemoteStatusRunning}, nil
				}
			})
			f.protocol.setPoll(func(ctx context.Context, _ generation.Connection, handle generation.RemoteHandle) (generation.PollResult, error) {
				if handle.ID == "m-accepted-timeout" {
					select {
					case verifyPollEntered <- struct{}{}:
					default:
					}
					select {
					case <-releaseVerifyPoll:
					case <-ctx.Done():
					}
					return generation.PollResult{Status: generation.RemoteStatusRunning}, nil
				}
				return generation.PollResult{Status: generation.RemoteStatusCompleted}, nil
			})
			f.protocol.setDownload(func(_ context.Context, _ generation.Connection, handle generation.RemoteHandle) (*generation.ArtifactStream, error) {
				return &generation.ArtifactStream{Body: io.NopCloser(bytes.NewReader(mp4)), Name: handle.ID + ".mp4", MIMEType: "video/mp4"}, nil
			})
		})
		t.Cleanup(unlockVerify)

		snap := fmt.Sprintf(`{"version":1,"provider_id":%q,"provider_kind":"preset","preset_id":"mockpreset","effective_base_url":%q,"model_id":%q,"binding":%q,"node_kind":"video","input_mode":"text-to-video","params":{},"cancel_capability":"active"}`,
			fixture.provider.ID, fixture.baseURL, fixture.modelID, generation.ModelBinding("mock", fixture.modelID).String(),
		)
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,created_at) VALUES('b-kept','video','video/mp4','kept.mp4',1,1)`},
			sqlite.Statement{SQL: `INSERT INTO project_assets(id,project_id,kind,blob_id,text_body,name,created_at) VALUES('a-kept','project','video','b-kept','','kept',1)`},
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,
				execution_snapshot_json,submit_evidence,cancel_capability,remote_task_id,output_asset_id,next_poll_at,created_at,updated_at,finished_at
			) VALUES
				('m1-0','project','node-mix-1','video','mix-1',0,'succeeded',?,?,'text-to-video',?,'accepted','active','','a-kept',0,1,1,1),
				('m1-1','project','node-mix-1','video','mix-1',1,'queued',?,?,'text-to-video',?,'accepted','active','m-cancel',NULL,9999999999999,1,1,0),
				('m1-2','project','node-mix-1','video','mix-1',2,'queued',?,?,'text-to-video',?,'accepted','active','m-done',NULL,9999999999999,1,1,0)`,
				Args: []any{
					fixture.provider.ID, fixture.modelID, snap,
					fixture.provider.ID, fixture.modelID, snap,
					fixture.provider.ID, fixture.modelID, snap,
				},
			},
			sqlite.Statement{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at)
				VALUES('v-kept','project','node-mix-1','m1-0',99,'a-kept',1)`},
		)

		res1, err := fixture.service.CancelBatch(fixture.ctx, "mix-1")
		noErr(t, err)
		if res1.Outcome != generation.CancelOutcomeUnsupportedInState {
			t.Fatalf("mix-1 cancel outcome = %s, want unsupported_in_state", res1.Outcome)
		}
		testkit.Eventually(t, 5*time.Second, "mix-1 m1-2 finishes archiving", func() bool {
			rows, err := fixture.service.ListBatchTasks(fixture.ctx, "mix-1")
			return err == nil && len(rows) == 3 &&
				rows[0].Status == generation.TaskStatusSucceeded &&
				rows[1].Status == generation.TaskStatusCancelled &&
				rows[2].Status == generation.TaskStatusSucceeded
		})

		noErr(t, fixture.service.PauseForQuit(fixture.ctx, time.Second))
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,
				execution_snapshot_json,submit_evidence,cancel_capability,remote_task_id,next_poll_at,created_at,updated_at
			) VALUES
				('m3-0','project','node-mix-3','video','mix-3',0,'queued',?,?,'text-to-video',?,'accepted','active','m-accepted-timeout',9999999999999,1,1),
				('m3-1','project','node-mix-3','video','mix-3',1,'queued',?,?,'text-to-video',?,'accepted','active','m-accepted-cancel',9999999999999,1,1),
				('m3-2','project','node-mix-3','video','mix-3',2,'archiving',?,?,'text-to-video',?,'accepted','active','m-archive-concurrent',0,1,1)`,
				Args: []any{
					fixture.provider.ID, fixture.modelID, snap,
					fixture.provider.ID, fixture.modelID, snap,
					fixture.provider.ID, fixture.modelID, snap,
				},
			},
		)
		type cancelBatchRes struct {
			res generation.BatchCancelResult
			err error
		}
		cancelDone := make(chan cancelBatchRes, 1)
		go func() {
			r, e := fixture.service.CancelBatch(fixture.ctx, "mix-3")
			cancelDone <- cancelBatchRes{res: r, err: e}
		}()
		waitChannel(t, verifyPollEntered, "mix-3 verify poll entered")
		fixture.service.ResumeFromQuit()
		testkit.Eventually(t, 5*time.Second, "m3-2 completes concurrently", func() bool {
			row, err := fixture.service.GetTask(fixture.ctx, "m3-2")
			return err == nil && row.Status == generation.TaskStatusSucceeded
		})
		unlockVerify()
		fixture.clock.WaitAfter(t, time.Second)
		fixture.clock.Advance(2 * time.Second)
		select {
		case got3 := <-cancelDone:
			if got3.err != nil || got3.res.Outcome != generation.CancelOutcomeAccepted {
				t.Fatalf("mix-3 cancel = %#v err=%v", got3.res, got3.err)
			}
			if got3.res.Tasks[0].Status != generation.TaskStatusUncertain ||
				got3.res.Tasks[1].Status != generation.TaskStatusCancelled ||
				got3.res.Tasks[2].Status != generation.TaskStatusSucceeded {
				t.Fatalf("mix-3 tasks = %#v", got3.res.Tasks)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for mix-3 CancelBatch")
		}
	})
}

func TestFanoutAbandonBatchAndProtectedModeActions(t *testing.T) {
	t.Parallel()
	fixture := newFanoutTestFixture(t, generation.NodeKindVideo, func(f *mediaTestFixture) {
		f.options.GlobalSlotLimit = 1
		f.options.PerProviderSlotLimit = 1
		f.withUploader = false
		f.protocol.setCancelCapability(generation.CancelCapabilityActive)
	})
	seedRecoveryAsset(t, fixture.mediaTestFixture, "asset-ab-in", "input")

	mustExec(t, fixture.store,
		sqlite.Statement{SQL: `INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,created_at) VALUES('b-ab','video','video/mp4','ab.mp4',1,1)`},
		sqlite.Statement{SQL: `INSERT INTO project_assets(id,project_id,kind,blob_id,text_body,name,created_at) VALUES('a-ab','project','video','b-ab','','ab',1)`},
		sqlite.Statement{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,
			execution_snapshot_json,submit_evidence,cancel_capability,remote_task_id,output_asset_id,next_poll_at,created_at,updated_at,finished_at
		) VALUES
			('ab-0','project','node-ab-mixed','video','ab-mixed',0,'succeeded',?,?,'text-to-video','{}','accepted','active','','a-ab',0,1,1,1),
			('ab-1','project','node-ab-mixed','video','ab-mixed',1,'queued',?,?,'text-to-video','{}','accepted','active','r-ab-1',NULL,9999999999999,1,1,0),
			('ab-2','project','node-ab-mixed','video','ab-mixed',2,'pending',?,?,'text-to-video','{}','not_sent','active','',NULL,0,1,1,0)`,
			Args: []any{fixture.provider.ID, fixture.modelID, fixture.provider.ID, fixture.modelID, fixture.provider.ID, fixture.modelID},
		},
		sqlite.Statement{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at)
			VALUES('v-ab','project','node-ab-mixed','ab-0',1,'a-ab',1)`},
		sqlite.Statement{SQL: `INSERT INTO generation_task_inputs(task_id,slot_index,role,kind,name,input_asset_id,input_blob_id)
			VALUES('ab-1',0,'reference','text','输入','asset-ab-in',NULL),('ab-2',0,'reference','text','输入','asset-ab-in',NULL)`},
	)
	abandoned, err := fixture.service.AbandonBatch(fixture.ctx, "ab-mixed")
	noErr(t, err)
	if abandoned.Tasks[0].Status != generation.TaskStatusSucceeded ||
		abandoned.Tasks[1].Status != generation.TaskStatusAbandoned ||
		abandoned.Tasks[2].Status != generation.TaskStatusAbandoned {
		t.Fatalf("ab-mixed tasks = %#v", abandoned.Tasks)
	}
	if fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id IN ('ab-1','ab-2')") != 0 {
		t.Fatal("ab-mixed retained frozen inputs")
	}
	noErr(t, generation.EnsureNodeWritable(fixture.ctx, fixture.store, "node-ab-mixed"))

	for _, tc := range []struct {
		id     string
		status string
		ev     string
	}{
		{"ab-block-sub", "submitting", "ambiguous"},
		{"ab-block-arch", "archiving", "accepted"},
	} {
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,
				execution_snapshot_json,submit_evidence,cancel_capability,remote_task_id,created_at,updated_at
			) VALUES
				(?, 'project', ?, 'video', ?, 0, 'queued', ?, ?, 'text-to-video', '{}', 'accepted', 'active', 'r-ok', 1, 1),
				(?, 'project', ?, 'video', ?, 1, ?, ?, ?, 'text-to-video', '{}', ?, 'active', '', 1, 1)`,
				Args: []any{
					tc.id + "-0", "node-" + tc.id, tc.id, fixture.provider.ID, fixture.modelID,
					tc.id + "-1", "node-" + tc.id, tc.id, tc.status, fixture.provider.ID, fixture.modelID, tc.ev,
				},
			},
		)
		if _, err := fixture.service.AbandonBatch(fixture.ctx, tc.id); !errors.Is(err, generation.ErrTaskStateConflict) {
			t.Fatalf("%s AbandonBatch err = %v, want ErrTaskStateConflict", tc.id, err)
		}
	}

	mustExec(t, fixture.store,
		sqlite.Statement{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,
			execution_snapshot_json,submit_evidence,cancel_capability,remote_task_id,error_code,next_poll_at,created_at,updated_at
		) VALUES
			('pm-0','project','node-pm','video','pm-task',0,'queued',?,?,'text-to-video','{}','accepted','active','r-pm-0','',9999999999999,1,1),
			('pm-1','project','node-pm','video','pm-task',1,'uncertain',?,?,'text-to-video','{}','accepted','active','r-pm-1','provider_missing',0,1,1)`,
			Args: []any{fixture.provider.ID, fixture.modelID, fixture.provider.ID, fixture.modelID},
		},
	)
	pm1, err := fixture.service.GetTask(fixture.ctx, "pm-1")
	noErr(t, err)
	if !slices.Equal(pm1.AllowedActions, []generation.TaskAllowedAction{generation.TaskActionOpenSettings, generation.TaskActionAbandon}) {
		t.Fatalf("pm-1 allowed actions = %v", pm1.AllowedActions)
	}
	if _, err := fixture.service.CancelTask(fixture.ctx, "pm-1"); !errors.Is(err, generation.ErrTaskStateConflict) {
		t.Fatalf("pm-1 cancel err = %v", err)
	}
	if _, err := fixture.service.RefreshTask(fixture.ctx, "pm-1"); !errors.Is(err, generation.ErrTaskStateConflict) {
		t.Fatalf("pm-1 refresh err = %v", err)
	}

	_ = fixture.service.PauseForQuit(fixture.ctx, time.Second)
	mustExec(t, fixture.store,
		sqlite.Statement{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,
			execution_snapshot_json,submit_evidence,cancel_capability,created_at,updated_at
		) VALUES
			('wd-0','project','node-wd','video','wd-task',0,'pending',?,?,'text-to-video','{}','not_sent','active',1,1),
			('wd-1','project','node-wd','video','wd-task',1,'pending',?,?,'text-to-video','{}','not_sent','active',1,1)`,
			Args: []any{fixture.provider.ID, fixture.modelID, fixture.provider.ID, fixture.modelID},
		},
	)
	wdDone, err := fixture.service.WithdrawBatch(fixture.ctx, "wd-task")
	noErr(t, err)
	if wdDone.Tasks[0].Status != generation.TaskStatusCancelled || wdDone.Tasks[1].Status != generation.TaskStatusCancelled {
		t.Fatalf("wdDone = %#v", wdDone)
	}
}
