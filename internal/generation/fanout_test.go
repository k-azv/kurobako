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
		options: generation.EngineOptions{
			Now: clock.Now, After: clock.After,
		},
		baseURL: "https://mock.example.test", withUploader: true, modelID: modelID,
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

func (f *fanoutTestFixture) candidateRows(taskID string) []struct {
	index    int64
	status   string
	evidence string
	remoteID string
	errCode  string
	assetID  string
} {
	f.t.Helper()
	rows := mustQuery(f.t, f.store, `SELECT candidate_index, status, submit_evidence, remote_task_id, error_code, COALESCE(output_asset_id,'')
		FROM generation_task_candidates WHERE task_id=? ORDER BY candidate_index ASC`, taskID).Values
	out := make([]struct {
		index    int64
		status   string
		evidence string
		remoteID string
		errCode  string
		assetID  string
	}, len(rows))
	for i, row := range rows {
		out[i].index = row[0].(int64)
		out[i].status = row[1].(string)
		out[i].evidence = row[2].(string)
		out[i].remoteID = row[3].(string)
		out[i].errCode = row[4].(string)
		out[i].assetID = row[5].(string)
	}
	return out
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
		downloadStarted = make(chan string, 4)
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
			downloadStarted <- handle.ID
			if dlSeq.Add(1) == 1 {
				<-releaseDL0
			}
			return &generation.ArtifactStream{
				Body:     io.NopCloser(bytes.NewReader(mp4)),
				Name:     handle.ID + ".mp4",
				MIMEType: "video/mp4",
			}, nil
		})
	})
	t.Cleanup(func() {
		unlockW1()
		unlockW2()
		unlockDL0()
	})

	summary := fixture.submitFanout("node-video-4", "两波视频", 4, nil)
	if summary.ExecutionMode != generation.ExecutionModeFanout || summary.RequestedCount != 4 || len(summary.Candidates) != 4 {
		t.Fatalf("submit summary = %#v", summary)
	}

	// 第 1 波必须严格受 PerProviderSlotLimit=2 限制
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

	// 放行第 1 波进入 queued，立即释放槽位触发第 2 波
	unlockW1()
	waitChannel(t, wave2Entered, "wave2 #1")
	waitChannel(t, wave2Entered, "wave2 #2")
	unlockW2()

	queued := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		for _, c := range task.Candidates {
			if c.Status != generation.TaskStatusQueued {
				return false
			}
		}
		return true
	})
	if queued.Status != generation.TaskStatusQueued {
		t.Fatalf("queued summary = %#v", queued)
	}
	if maxSubmits.Load() > 2 {
		t.Fatalf("exceeded per-provider slot limit 2: max=%d", maxSubmits.Load())
	}
	countsMu.Lock()
	gotCounts := slices.Clone(seenCounts)
	countsMu.Unlock()
	if !slices.Equal(gotCounts, []int{1, 1, 1, 1}) {
		t.Fatalf("fanout submit counts = %v, want [1 1 1 1]", gotCounts)
	}

	// 触发全部候选轮询：#4 失败，#1/#2/#3 进入归档；阻塞首个下载时其余已成功归档且不互阻
	_, err := fixture.service.RefreshTask(fixture.ctx, summary.ID)
	noErr(t, err)
	partialMid := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.SucceededCount == 1 && task.FailedCount == 1
	})
	if partialMid.Status != generation.TaskStatusArchiving || partialMid.AdoptedVersionID == "" {
		t.Fatalf("partial mid = %#v", partialMid)
	}
	unlockDL0()

	final := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusPartialSucceeded
	})
	if final.SucceededCount != 3 || final.FailedCount != 1 || final.AdoptedVersionID != partialMid.AdoptedVersionID {
		t.Fatalf("final = %#v", final)
	}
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
	t.Cleanup(func() {
		closeUpload1()
		closeSubmits()
	})
	png := testkit.PNG(4, 4)
	fixture := newFanoutTestFixture(t, generation.NodeKindAudio, func(f *mediaTestFixture) {
		f.options.GlobalSlotLimit = 4
		f.options.PerProviderSlotLimit = 2
		f.uploader.setUploadFn(func(ctx context.Context, _ generation.Connection, input generation.FileUploadInput) (string, error) {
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
					Code:        "uploaded_file_expired",
					Params:      map[string]string{"uploaded_ref": "ref-v1"},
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
			return &generation.ArtifactStream{
				Body: io.NopCloser(bytes.NewReader(png)), Name: "out.png", MIMEType: "image/png",
			}, nil
		})
	})

	input := fixture.importImageInput(0)
	summary := fixture.submitFanout("node-audio-barrier", "冷缓存共享预上传", 4, []generation.FrozenInput{input})

	// 第 1 波两个候选并发进入预上传时只触发 1 次 Upload
	waitChannel(t, uploadStarted, "cold-cache upload #1")
	time.Sleep(60 * time.Millisecond)
	if got := uploadCalls.Load(); got != 1 {
		t.Fatalf("cold-cache concurrent upload calls = %d, want 1", got)
	}
	closeUpload1()

	// 等待第 1 波两个候选都拿着 ref-v1 进入 Submit 后同时返回 FileExpired
	testkit.Eventually(t, 3*time.Second, "wave1 submits on ref-v1", func() bool {
		return submitsOnRef1.Load() == 2
	})
	closeSubmits()

	// 4 个候选最终全部进入 queued（第 2 波直接复用 ref-v2），且只发生 1 次失效与 1 次重传
	queued := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		for _, c := range task.Candidates {
			if c.Status != generation.TaskStatusQueued {
				return false
			}
		}
		return true
	})
	if queued.Status != generation.TaskStatusQueued {
		t.Fatalf("queued = %#v", queued)
	}
	if got := invalidateCalls.Load(); got != 1 {
		t.Fatalf("shared invalidate calls = %d, want 1", got)
	}
	if got := uploadCalls.Load(); got != 2 {
		t.Fatalf("total upload calls (cold + shared refresh) = %d, want 2", got)
	}
	// 确认至少有 2 个第 2 波候选直接拿到 ref-v2（总共 4 次成功提交，全部使用 ref-v2）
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

func TestFanoutCancelAbortsPreUploadAndAggregatesOutcomes(t *testing.T) {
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
			f.uploader.setUploadFn(func(ctx context.Context, _ generation.Connection, input generation.FileUploadInput) (string, error) {
				if uploadSeq.Add(1) == 1 {
					return "ref-ok", nil
				}
				close(upload2Entered)
				<-ctx.Done()
				close(upload2Cancel)
				<-upload2Release
				return "", ctx.Err()
			})
			f.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
				return generation.SubmitOutcome{
					Remote:        &generation.RemoteHandle{ID: "vid-0"},
					InitialStatus: generation.RemoteStatusQueued,
					NextPollAfter: time.Hour,
				}, nil
			})
			f.protocol.setCancel(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.CancelResponse, error) {
				return generation.CancelResponse{
					Outcome: generation.CancelOutcomeCancelled, RemoteStatus: generation.RemoteStatusCancelled,
				}, nil
			})
		})
		t.Cleanup(func() { closeU2.Do(func() { close(upload2Release) }) })

		// 制造 c0 成功后被 invalidate，以触发 c1 阻塞在 preUpload（或者用两个不同 slot? 不，preUploadState 已缓存！）
		// 改用 Slot=1、submit #0 返 FileExpired 并阻塞在 refresh? 更直接：c0 使用 text-to-video 无 preUpload？
		// 既然 c0 与 c1 共享 taskPreUploadState，让第 1 次 Upload 阻塞时 c0 就在 preUpload(not_sent)，c1/c2 在 pending！
		// 为了同时覆盖 queued + preUpload(not_sent) + pending，直接通过 seed 创建 c0=queued(vid-0), c1=pending, c2=pending，
		// 然后触发 c1 领单进入冷缓存 preUpload（c2 仍在 pending）！
		input := fixture.importImageInput(0)
		// 使用 PauseForQuit 暂停并手动 seed 混合态（c0=queued, c1=pending, c2=pending），恢复后 c1 立即进入 preUpload
		noErr(t, fixture.service.PauseForQuit(fixture.ctx, time.Second))
		snapshot := mockRecoverySnapshot(t, fixture.provider.ID, fixture.baseURL)
		// 替换 snapshot 里的 model / nodeKind / uploadPurposes / cancelCapability
		snapshot = fmt.Sprintf(`{"version":1,"provider_id":%q,"provider_kind":"preset","preset_id":"mockpreset","effective_base_url":%q,"model_id":%q,"binding":%q,"node_kind":"video","input_mode":"reference","params":{},"inputs":[{"slot_index":0,"role":"reference","kind":"image","name":%q,"asset_id":%q,"blob_id":%q}],"cancel_capability":"active","requested_count":3,"execution_mode":"fanout","upload_purposes":["test_input"]}`,
			fixture.provider.ID, fixture.baseURL, fixture.modelID,
			generation.ModelBinding("mock", fixture.modelID).String(),
			input.Name, input.AssetID, input.BlobID,
		)
		uploadSeq.Store(1) // 让下一次 Upload 进入阻塞分支
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
				execution_snapshot_json,submit_evidence,cancel_capability,requested_count,execution_mode,
				created_at,updated_at
			) VALUES('fanout-cancel-race','project','node-cancel-race','video','queued',?,?,'reference',
				?,'accepted','active',3,'fanout',1,1)`,
				Args: []any{fixture.provider.ID, fixture.modelID, snapshot},
			},
			sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
				id,task_id,candidate_index,status,submit_evidence,remote_task_id,next_poll_at,created_at,updated_at
			) VALUES
				('fcr-0','fanout-cancel-race',0,'queued','accepted','vid-0',9999999999999,1,1),
				('fcr-1','fanout-cancel-race',1,'pending','not_sent','',0,1,1),
				('fcr-2','fanout-cancel-race',2,'pending','not_sent','',0,1,1)`,
			},
			sqlite.Statement{SQL: `INSERT INTO generation_task_inputs(task_id,slot_index,role,kind,name,input_asset_id,input_blob_id)
				VALUES('fanout-cancel-race',0,'reference','image',?,?,?)`,
				Args: []any{input.Name, input.AssetID, input.BlobID},
			},
		)
		fixture.service.ResumeFromQuit()
		waitChannel(t, upload2Entered, "c1 blocked in pre-upload")

		res, err := fixture.service.CancelTask(fixture.ctx, "fanout-cancel-race")
		noErr(t, err)
		waitChannel(t, upload2Cancel, "c1 pre-upload canceled by CancelTask")
		closeU2.Do(func() { close(upload2Release) })

		if res.Outcome != generation.CancelOutcomeCancelled || res.Task.Status != generation.TaskStatusCancelled ||
			res.Task.CancelledCount != 3 || res.Task.SucceededCount != 0 {
			t.Fatalf("cancel result = %#v", res)
		}
		if fixture.protocol.submitCount() != 0 {
			t.Fatalf("canceled pre-upload crossed billing boundary: submitCount=%d", fixture.protocol.submitCount())
		}
		if fixture.protocol.cancelCount() != 1 || fixture.protocol.cancelCalls[0].ID != "vid-0" {
			t.Fatalf("cancel calls = %#v", fixture.protocol.cancelCalls)
		}
		cands := fixture.candidateRows("fanout-cancel-race")
		if cands[1].status != "cancelled" || cands[1].evidence != "not_sent" ||
			cands[2].status != "cancelled" || cands[2].evidence != "not_sent" {
			t.Fatalf("candidates = %+v", cands)
		}
		if count := fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id='fanout-cancel-race'"); count != 0 {
			t.Fatalf("frozen inputs retained: %d", count)
		}
		noErr(t, generation.EnsureNodeWritable(fixture.ctx, fixture.store, "node-cancel-race"))
	})

	t.Run("cancel_wins_billing_boundary_cas_blocks_submit", func(t *testing.T) {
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
					if taskID == "cas-race" {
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
				t.Error("submit must not fire after Cancel won not_sent -> cancelled CAS")
				return generation.SubmitOutcome{}, errors.New("must not submit")
			})
		})
		t.Cleanup(unlockHook)

		snap := fmt.Sprintf(`{"version":1,"provider_id":%q,"provider_kind":"preset","preset_id":"mockpreset","effective_base_url":%q,"model_id":%q,"binding":%q,"node_kind":"video","input_mode":"text-to-video","params":{},"cancel_capability":"active","requested_count":2,"execution_mode":"fanout"}`,
			fixture.provider.ID, fixture.baseURL, fixture.modelID, generation.ModelBinding("mock", fixture.modelID).String(),
		)
		noErr(t, fixture.service.PauseForQuit(fixture.ctx, time.Second))
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
				execution_snapshot_json,submit_evidence,cancel_capability,requested_count,execution_mode,
				created_at,updated_at
			) VALUES('cas-race','project','node-cas-race','video','queued',?,?,'text-to-video',
				?,'accepted','active',2,'fanout',1,1)`,
				Args: []any{fixture.provider.ID, fixture.modelID, snap},
			},
			sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
				id,task_id,candidate_index,status,submit_evidence,remote_task_id,next_poll_at,created_at,updated_at
			) VALUES
				('cr-0','cas-race',0,'queued','accepted','r-cr-0',9999999999999,1,1),
				('cr-1','cas-race',1,'pending','not_sent','',0,1,1)`},
		)
		fixture.service.ResumeFromQuit()
		waitChannel(t, beforeWriteEntered, "cr-1 reached before ambiguous write hook")

		res, err := fixture.service.CancelTask(fixture.ctx, "cas-race")
		noErr(t, err)
		unlockHook()
		final := fixture.waitTaskStatus("cas-race", func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusCancelled
		})
		if res.Outcome != generation.CancelOutcomeCancelled || final.CancelledCount != 2 ||
			final.Candidates[1].SubmitEvidence != generation.SubmitEvidenceNotSent ||
			fixture.protocol.submitCount() != 0 {
			t.Fatalf("cas-race res=%#v final=%#v submits=%d", res, final, fixture.protocol.submitCount())
		}
	})

	t.Run("mixed_outcomes_and_nonblocking_verify", func(t *testing.T) {
		t.Parallel()
		mp4 := sampleMP4Bytes(t)
		verifyPollEntered := make(chan struct{})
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
				return &generation.ArtifactStream{
					Body: io.NopCloser(bytes.NewReader(mp4)), Name: handle.ID + ".mp4", MIMEType: "video/mp4",
				}, nil
			})
		})
		t.Cleanup(unlockVerify)

		snap := fmt.Sprintf(`{"version":1,"provider_id":%q,"provider_kind":"preset","preset_id":"mockpreset","effective_base_url":%q,"model_id":%q,"binding":%q,"node_kind":"video","input_mode":"text-to-video","params":{},"cancel_capability":"active","requested_count":3,"execution_mode":"fanout"}`,
			fixture.provider.ID, fixture.baseURL, fixture.modelID, generation.ModelBinding("mock", fixture.modelID).String(),
		)
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,created_at) VALUES('b-kept','video','video/mp4','kept.mp4',1,1)`},
			sqlite.Statement{SQL: `INSERT INTO project_assets(id,project_id,kind,blob_id,text_body,name,created_at) VALUES('a-kept','project','video','b-kept','','kept',1)`},
			// 任务 1：1 succeeded + 1 cancelled + 1 already_completed -> unsupported_in_state
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
				execution_snapshot_json,submit_evidence,cancel_capability,requested_count,execution_mode,
				succeeded_count,adopted_version_id,output_asset_id,created_at,updated_at
			) VALUES('mix-1','project','node-mix-1','video','queued',?,?,'text-to-video',
				?,'accepted','active',3,'fanout',1,'v-kept','a-kept',1,1)`,
				Args: []any{fixture.provider.ID, fixture.modelID, snap},
			},
			sqlite.Statement{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,candidate_index,version_number,output_asset_id,created_at)
				VALUES('v-kept','project','node-mix-1','mix-1',0,99,'a-kept',1)`},
			sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
				id,task_id,candidate_index,status,submit_evidence,remote_task_id,output_asset_id,next_poll_at,created_at,updated_at,finished_at
			) VALUES
				('m1-0','mix-1',0,'succeeded','accepted','','a-kept',0,1,1,1),
				('m1-1','mix-1',1,'queued','accepted','m-cancel',NULL,9999999999999,1,1,0),
				('m1-2','mix-1',2,'queued','accepted','m-done',NULL,9999999999999,1,1,0)`},
		)

		res1, err := fixture.service.CancelTask(fixture.ctx, "mix-1")
		noErr(t, err)
		if res1.Outcome != generation.CancelOutcomeUnsupportedInState {
			t.Fatalf("mix-1 cancel outcome = %s, want unsupported_in_state", res1.Outcome)
		}
		final1 := fixture.waitTaskStatus("mix-1", func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusPartialSucceeded
		})
		if final1.SucceededCount != 2 || final1.CancelledCount != 1 {
			t.Fatalf("mix-1 final = %#v", final1)
		}

		// 任务 2：1 already_completed -> already_completed
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
				execution_snapshot_json,submit_evidence,cancel_capability,requested_count,execution_mode,
				created_at,updated_at
			) VALUES('mix-2','project','node-mix-2','video','queued',?,?,'text-to-video',
				?,'accepted','active',2,'fanout',1,1)`,
				Args: []any{fixture.provider.ID, fixture.modelID, snap},
			},
			sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
				id,task_id,candidate_index,status,submit_evidence,remote_task_id,next_poll_at,created_at,updated_at
			) VALUES
				('m2-0','mix-2',0,'queued','accepted','m-only-done',9999999999999,1,1),
				('m2-1','mix-2',1,'queued','accepted','m-done',9999999999999,1,1)`},
		)
		res2, err := fixture.service.CancelTask(fixture.ctx, "mix-2")
		noErr(t, err)
		if res2.Outcome != generation.CancelOutcomeAlreadyCompleted {
			t.Fatalf("mix-2 cancel outcome = %s, want already_completed", res2.Outcome)
		}

		// 任务 3：1 accepted 超时转 uncertain + 1 cancelled -> accepted，且核验等待不阻塞同任务 c2 归档提交
		noErr(t, fixture.service.PauseForQuit(fixture.ctx, time.Second))
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
				execution_snapshot_json,submit_evidence,cancel_capability,requested_count,execution_mode,
				created_at,updated_at
			) VALUES('mix-3','project','node-mix-3','video','queued',?,?,'text-to-video',
				?,'accepted','active',3,'fanout',1,1)`,
				Args: []any{fixture.provider.ID, fixture.modelID, snap},
			},
			sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
				id,task_id,candidate_index,status,submit_evidence,remote_task_id,next_poll_at,created_at,updated_at
			) VALUES
				('m3-0','mix-3',0,'queued','accepted','m-accepted-timeout',9999999999999,1,1),
				('m3-1','mix-3',1,'queued','accepted','m-accepted-cancel',9999999999999,1,1),
				('m3-2','mix-3',2,'archiving','accepted','m-archive-concurrent',0,1,1)`},
		)
		cancelDone := make(chan testCancelResult, 1)
		go func() {
			r, e := fixture.service.CancelTask(fixture.ctx, "mix-3")
			cancelDone <- testCancelResult{result: r, err: e}
		}()
		waitChannel(t, verifyPollEntered, "mix-3 verify poll entered")
		// 在 c0 阻塞于 verify poll 期间，唤醒归档并确认 c2 正常拿到 lockTask 并完成归档（证明 verify 不持 lockTask！）
		fixture.service.ResumeFromQuit()
		fixture.waitTaskStatus("mix-3", func(task generation.TaskSummary) bool {
			return task.Candidates[2].Status == generation.TaskStatusSucceeded
		})
		unlockVerify()
		fixture.clock.WaitAfter(t, time.Second)
		fixture.clock.Advance(2 * time.Second)
		got3 := waitCancelCall(t, cancelDone, "mix-3 cancel done")
		if got3.err != nil || got3.result.Outcome != generation.CancelOutcomeAccepted {
			t.Fatalf("mix-3 cancel = %#v err=%v", got3.result, got3.err)
		}
		if got3.result.Task.Status != generation.TaskStatusUncertain ||
			got3.result.Task.SucceededCount != 1 || got3.result.Task.CancelledCount != 1 ||
			got3.result.Task.UncertainCount != 1 {
			t.Fatalf("mix-3 summary = %#v", got3.result.Task)
		}
	})
}

func TestFanoutAbandonAndProtectedModeActions(t *testing.T) {
	t.Parallel()
	fixture := newFanoutTestFixture(t, generation.NodeKindVideo, func(f *mediaTestFixture) {
		f.options.GlobalSlotLimit = 1
		f.options.PerProviderSlotLimit = 1
		f.withUploader = false
		f.protocol.setCancelCapability(generation.CancelCapabilityActive)
	})
	seedRecoveryAsset(t, fixture.mediaTestFixture, "asset-ab-in", "input")

	// 1. 混合态 c0=succeeded, c1=queued, c2=pending：Abandon 同时放弃 c1 和 c2，保留 c0，释放输入并解锁
	mustExec(t, fixture.store,
		sqlite.Statement{SQL: `INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,created_at) VALUES('b-ab','video','video/mp4','ab.mp4',1,1)`},
		sqlite.Statement{SQL: `INSERT INTO project_assets(id,project_id,kind,blob_id,text_body,name,created_at) VALUES('a-ab','project','video','b-ab','','ab',1)`},
		sqlite.Statement{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
			execution_snapshot_json,submit_evidence,cancel_capability,requested_count,execution_mode,
			succeeded_count,adopted_version_id,output_asset_id,created_at,updated_at
		) VALUES('ab-mixed','project','node-ab-mixed','video','queued',?,?,'text-to-video',
			'{}','accepted','active',3,'fanout',1,'v-ab','a-ab',1,1)`,
			Args: []any{fixture.provider.ID, fixture.modelID},
		},
		sqlite.Statement{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,candidate_index,version_number,output_asset_id,created_at)
			VALUES('v-ab','project','node-ab-mixed','ab-mixed',0,1,'a-ab',1)`},
		sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
			id,task_id,candidate_index,status,submit_evidence,remote_task_id,output_asset_id,next_poll_at,created_at,updated_at,finished_at
		) VALUES
			('ab-0','ab-mixed',0,'succeeded','accepted','','a-ab',0,1,1,1),
			('ab-1','ab-mixed',1,'queued','accepted','r-ab-1',NULL,9999999999999,1,1,0),
			('ab-2','ab-mixed',2,'pending','not_sent','',NULL,0,1,1,0)`},
		sqlite.Statement{SQL: `INSERT INTO generation_task_inputs(task_id,slot_index,role,kind,name,input_asset_id,input_blob_id)
			VALUES('ab-mixed',0,'reference','text','输入','asset-ab-in',NULL)`},
	)
	abandoned, err := fixture.service.AbandonTask(fixture.ctx, "ab-mixed")
	noErr(t, err)
	if abandoned.Status != generation.TaskStatusPartialSucceeded || abandoned.SucceededCount != 1 {
		t.Fatalf("ab-mixed = %#v", abandoned)
	}
	if fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id='ab-mixed'") != 0 {
		t.Fatal("ab-mixed retained frozen inputs")
	}
	cands := fixture.candidateRows("ab-mixed")
	if cands[0].status != "succeeded" || cands[1].status != "abandoned" || cands[2].status != "abandoned" {
		t.Fatalf("ab-mixed cands = %+v", cands)
	}
	noErr(t, generation.EnsureNodeWritable(fixture.ctx, fixture.store, "node-ab-mixed"))
	if fixture.protocol.submitCount() != 0 {
		t.Fatalf("abandoned pending candidate submitted: %d", fixture.protocol.submitCount())
	}

	// 2. 存在 submitting 或无定位符 archiving 时禁止 Abandon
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
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
				execution_snapshot_json,submit_evidence,cancel_capability,requested_count,execution_mode,
				created_at,updated_at
			) VALUES(?,?,?,'video',?,?,?,'text-to-video','{}',?,'active',2,'fanout',1,1)`,
				Args: []any{tc.id, "project", "node-" + tc.id, tc.status, fixture.provider.ID, fixture.modelID, tc.ev},
			},
			sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
				id,task_id,candidate_index,status,submit_evidence,remote_task_id,created_at,updated_at
			) VALUES
				(?,?,0,'queued','accepted','r-ok',1,1),
				(?,?,1,?,?,'',1,1)`,
				Args: []any{tc.id + "-0", tc.id, tc.id + "-1", tc.id, tc.status, tc.ev},
			},
		)
		task, err := fixture.service.GetTask(fixture.ctx, tc.id)
		noErr(t, err)
		if slices.Contains(task.AllowedActions, generation.TaskActionAbandon) {
			t.Fatalf("%s unexpectedly exposed abandon: %v", tc.id, task.AllowedActions)
		}
		if _, err := fixture.service.AbandonTask(fixture.ctx, tc.id); !errors.Is(err, generation.ErrTaskStateConflict) {
			t.Fatalf("%s abandon err = %v, want ErrTaskStateConflict", tc.id, err)
		}
	}

	// 3. provider_missing 压制 cancel/refresh，仅暴露 open_settings + 合条件 abandon
	mustExec(t, fixture.store,
		sqlite.Statement{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
			execution_snapshot_json,submit_evidence,cancel_capability,requested_count,execution_mode,
			error_code,created_at,updated_at
		) VALUES('pm-task','project','node-pm','video','uncertain',?,?, 'text-to-video',
			'{}','accepted','active',2,'fanout','provider_missing',1,1)`,
			Args: []any{fixture.provider.ID, fixture.modelID},
		},
		sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
			id,task_id,candidate_index,status,submit_evidence,remote_task_id,error_code,next_poll_at,created_at,updated_at
		) VALUES
			('pm-0','pm-task',0,'queued','accepted','r-pm-0','',9999999999999,1,1),
			('pm-1','pm-task',1,'uncertain','accepted','r-pm-1','provider_missing',0,1,1)`},
	)
	pm, err := fixture.service.GetTask(fixture.ctx, "pm-task")
	noErr(t, err)
	if !slices.Equal(pm.AllowedActions, []generation.TaskAllowedAction{generation.TaskActionOpenSettings, generation.TaskActionAbandon}) {
		t.Fatalf("pm allowed actions = %v", pm.AllowedActions)
	}
	if _, err := fixture.service.CancelTask(fixture.ctx, "pm-task"); !errors.Is(err, generation.ErrTaskStateConflict) {
		t.Fatalf("pm cancel err = %v", err)
	}
	if _, err := fixture.service.RefreshTask(fixture.ctx, "pm-task"); !errors.Is(err, generation.ErrTaskStateConflict) {
		t.Fatalf("pm refresh err = %v", err)
	}
	_ = fixture.service.PauseForQuit(fixture.ctx, time.Second)
	// 4. 全部 pending 暴露 withdraw 并可整体撤回
	mustExec(t, fixture.store,
		sqlite.Statement{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
			execution_snapshot_json,submit_evidence,cancel_capability,requested_count,execution_mode,
			created_at,updated_at
		) VALUES('wd-task','project','node-wd','video','pending',?,?,'text-to-video',
			'{}','not_sent','active',2,'fanout',1,1)`,
			Args: []any{fixture.provider.ID, fixture.modelID},
		},
		sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
			id,task_id,candidate_index,status,submit_evidence,created_at,updated_at
		) VALUES
			('wd-0','wd-task',0,'pending','not_sent',1,1),
			('wd-1','wd-task',1,'pending','not_sent',1,1)`},
	)
	wd, err := fixture.service.GetTask(fixture.ctx, "wd-task")
	noErr(t, err)
	if !slices.Equal(wd.AllowedActions, []generation.TaskAllowedAction{generation.TaskActionWithdraw}) {
		t.Fatalf("wd allowed actions = %v", wd.AllowedActions)
	}
	wdDone, err := fixture.service.WithdrawTask(fixture.ctx, "wd-task")
	noErr(t, err)
	if wdDone.Status != generation.TaskStatusCancelled || wdDone.CancelledCount != 2 {
		t.Fatalf("wdDone = %#v", wdDone)
	}
}
