package generation_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

type mediaTestManualTimer struct {
	at       time.Time
	duration time.Duration
	ch       chan time.Time
}

type mediaTestAfterCall struct {
	seq      int
	duration time.Duration
}

type mediaTestManualClock struct {
	mu          sync.Mutex
	now         time.Time
	timers      []mediaTestManualTimer
	afterCalls  []mediaTestAfterCall
	afterSeq    int
	afterNotify chan struct{}
}

func newTestManualClock() *mediaTestManualClock {
	return &mediaTestManualClock{
		now:         time.UnixMilli(1_700_000_000_000),
		afterNotify: make(chan struct{}, 1),
	}
}

func (clock *mediaTestManualClock) Now() time.Time {
	clock.mu.Lock()
	defer clock.mu.Unlock()
	return clock.now
}

func (clock *mediaTestManualClock) After(duration time.Duration) <-chan time.Time {
	ch := make(chan time.Time, 1)
	clock.mu.Lock()
	if duration <= 0 {
		now := clock.now
		clock.mu.Unlock()
		ch <- now
		return ch
	}
	clock.afterSeq++
	clock.afterCalls = append(clock.afterCalls, mediaTestAfterCall{seq: clock.afterSeq, duration: duration})
	clock.timers = append(clock.timers, mediaTestManualTimer{
		at: clock.now.Add(duration), duration: duration, ch: ch,
	})
	select {
	case clock.afterNotify <- struct{}{}:
	default:
	}
	clock.mu.Unlock()
	return ch
}

func (clock *mediaTestManualClock) Advance(duration time.Duration) {
	clock.mu.Lock()
	clock.now = clock.now.Add(duration)
	now := clock.now
	kept := clock.timers[:0]
	for _, timer := range clock.timers {
		if !timer.at.After(now) {
			select {
			case timer.ch <- now:
			default:
			}
			continue
		}
		kept = append(kept, timer)
	}
	clock.timers = kept
	clock.mu.Unlock()
}

func (clock *mediaTestManualClock) NowMs() int64 {
	return clock.Now().UnixMilli()
}

func (clock *mediaTestManualClock) AfterSeq() int {
	clock.mu.Lock()
	defer clock.mu.Unlock()
	return clock.afterSeq
}

func (clock *mediaTestManualClock) WaitAfter(t *testing.T, want time.Duration) {
	t.Helper()
	clock.WaitAfterSince(t, 0, want)
}

func (clock *mediaTestManualClock) WaitAfterSince(t *testing.T, minSeq int, want time.Duration) int {
	t.Helper()
	deadline := time.NewTimer(3 * time.Second)
	defer deadline.Stop()
	for {
		clock.mu.Lock()
		for _, call := range clock.afterCalls {
			if call.seq > minSeq && call.duration == want {
				clock.mu.Unlock()
				return call.seq
			}
		}
		clock.mu.Unlock()
		select {
		case <-clock.afterNotify:
		case <-deadline.C:
			t.Fatalf("timed out waiting for after(%s) after seq %d", want, minSeq)
		}
	}
}

func (clock *mediaTestManualClock) pendingTimerDeadlines() []time.Time {
	clock.mu.Lock()
	defer clock.mu.Unlock()
	deadlines := make([]time.Time, 0, len(clock.timers))
	for _, timer := range clock.timers {
		deadlines = append(deadlines, timer.at)
	}
	return deadlines
}

func (clock *mediaTestManualClock) WaitPendingTimerAt(t *testing.T, deadlineAt time.Time) {
	t.Helper()
	timeout := time.NewTimer(3 * time.Second)
	defer timeout.Stop()
	for {
		clock.mu.Lock()
		for _, timer := range clock.timers {
			if !timer.at.After(deadlineAt) {
				clock.mu.Unlock()
				return
			}
		}
		clock.mu.Unlock()
		select {
		case <-clock.afterNotify:
		case <-timeout.C:
			t.Fatalf("timed out waiting for pending timer at <= %s (now=%s, pending=%v)",
				deadlineAt, clock.Now(), clock.pendingTimerDeadlines())
		}
	}
}

type trackedTestBody struct {
	data   []byte
	mu     sync.Mutex
	reads  int
	closes int
}

func newTrackedTestBody(data []byte) *trackedTestBody {
	return &trackedTestBody{data: append([]byte(nil), data...)}
}

func (body *trackedTestBody) Read(target []byte) (int, error) {
	body.mu.Lock()
	defer body.mu.Unlock()
	if body.reads >= len(body.data) {
		return 0, io.EOF
	}
	n := copy(target, body.data[body.reads:])
	body.reads += n
	if body.reads >= len(body.data) {
		return n, io.EOF
	}
	return n, nil
}

func (body *trackedTestBody) Close() error {
	body.mu.Lock()
	defer body.mu.Unlock()
	body.closes++
	return nil
}

func (body *trackedTestBody) snapshot() (reads, closes int) {
	body.mu.Lock()
	defer body.mu.Unlock()
	return body.reads, body.closes
}

type mediaTestProtocol struct {
	spec generation.MediaProtocolSpec

	mu               sync.Mutex
	cancelCapability generation.CancelCapability
	submitFn         func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error)
	pollFn           func(context.Context, generation.Connection, generation.RemoteHandle) (generation.PollResult, error)
	downloadFn       func(context.Context, generation.Connection, generation.RemoteHandle) (*generation.ArtifactStream, error)
	cancelFn         func(context.Context, generation.Connection, generation.RemoteHandle) (generation.CancelResponse, error)
	submitCalls      []generation.SubmitRequest
	submitConns      []generation.Connection
	pollCalls        []generation.RemoteHandle
	pollConns        []generation.Connection
	downloads        []generation.RemoteHandle
	downloadConns    []generation.Connection
	cancelCalls      []generation.RemoteHandle
	cancelConns      []generation.Connection
}

func defaultMockMediaSpec() generation.MediaProtocolSpec {
	return generation.MediaProtocolSpec{
		Namespace: "mock", NamespaceName: "Mock", ProtocolID: "main", DisplayName: "Mock Media",
		NodeKind: generation.NodeKindImage,
		CommonCapabilities: generation.Capabilities{
			Modes: []generation.ModeSpec{
				{ID: "text-to-image", Roles: map[string][]string{"reference": {generation.NodeKindText}}},
				{ID: "reference", Roles: map[string][]string{"reference": {generation.NodeKindImage, generation.NodeKindText, generation.NodeKindVideo, generation.NodeKindAudio}}},
			},
		},
		UploadSupport: []generation.UploadRequirement{{
			InputKinds: []string{generation.NodeKindImage, generation.NodeKindVideo, generation.NodeKindAudio},
			Purpose:    "test_input",
			MaxBytes: map[string]int64{
				generation.NodeKindImage: 1 << 20,
				generation.NodeKindVideo: 1 << 20,
				generation.NodeKindAudio: 1 << 20,
			},
		}},
	}
}

func (protocol *mediaTestProtocol) Spec() generation.MediaProtocolSpec {
	return protocol.spec
}

func (protocol *mediaTestProtocol) setSubmit(fn func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error)) {
	protocol.mu.Lock()
	protocol.submitFn = fn
	protocol.mu.Unlock()
}

func (protocol *mediaTestProtocol) setPoll(fn func(context.Context, generation.Connection, generation.RemoteHandle) (generation.PollResult, error)) {
	protocol.mu.Lock()
	protocol.pollFn = fn
	protocol.mu.Unlock()
}

func (protocol *mediaTestProtocol) setDownload(fn func(context.Context, generation.Connection, generation.RemoteHandle) (*generation.ArtifactStream, error)) {
	protocol.mu.Lock()
	protocol.downloadFn = fn
	protocol.mu.Unlock()
}

func (protocol *mediaTestProtocol) setCancelCapability(capability generation.CancelCapability) {
	protocol.mu.Lock()
	protocol.cancelCapability = capability
	protocol.mu.Unlock()
}

func (protocol *mediaTestProtocol) setCancel(fn func(context.Context, generation.Connection, generation.RemoteHandle) (generation.CancelResponse, error)) {
	protocol.mu.Lock()
	protocol.cancelFn = fn
	protocol.mu.Unlock()
}

func (protocol *mediaTestProtocol) CancelCapability() generation.CancelCapability {
	protocol.mu.Lock()
	defer protocol.mu.Unlock()
	if protocol.cancelCapability == "" {
		return generation.CancelCapabilityNone
	}
	return protocol.cancelCapability
}

func (protocol *mediaTestProtocol) Cancel(ctx context.Context, conn generation.Connection, handle generation.RemoteHandle) (generation.CancelResponse, error) {
	protocol.mu.Lock()
	protocol.cancelCalls = append(protocol.cancelCalls, handle)
	protocol.cancelConns = append(protocol.cancelConns, conn)
	fn := protocol.cancelFn
	protocol.mu.Unlock()
	if fn == nil {
		return generation.CancelResponse{}, errors.New("unconfigured cancel")
	}
	return fn(ctx, conn, handle)
}

func (protocol *mediaTestProtocol) Submit(ctx context.Context, conn generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
	protocol.mu.Lock()
	protocol.submitCalls = append(protocol.submitCalls, req)
	protocol.submitConns = append(protocol.submitConns, conn)
	fn := protocol.submitFn
	protocol.mu.Unlock()
	if fn == nil {
		return generation.SubmitOutcome{}, &generation.TaskError{Code: "unconfigured_submit", Disposition: generation.FailureNotSent}
	}
	return fn(ctx, conn, req)
}

func (protocol *mediaTestProtocol) Poll(ctx context.Context, conn generation.Connection, handle generation.RemoteHandle) (generation.PollResult, error) {
	protocol.mu.Lock()
	protocol.pollCalls = append(protocol.pollCalls, handle)
	protocol.pollConns = append(protocol.pollConns, conn)
	fn := protocol.pollFn
	protocol.mu.Unlock()
	if fn == nil {
		return generation.PollResult{}, errors.New("unconfigured poll")
	}
	return fn(ctx, conn, handle)
}

func (protocol *mediaTestProtocol) Download(ctx context.Context, conn generation.Connection, handle generation.RemoteHandle) (*generation.ArtifactStream, error) {
	protocol.mu.Lock()
	protocol.downloads = append(protocol.downloads, handle)
	protocol.downloadConns = append(protocol.downloadConns, conn)
	fn := protocol.downloadFn
	protocol.mu.Unlock()
	if fn == nil {
		return nil, errors.New("unconfigured download")
	}
	return fn(ctx, conn, handle)
}

func (protocol *mediaTestProtocol) submitCount() int {
	protocol.mu.Lock()
	defer protocol.mu.Unlock()
	return len(protocol.submitCalls)
}

func (protocol *mediaTestProtocol) pollCount() int {
	protocol.mu.Lock()
	defer protocol.mu.Unlock()
	return len(protocol.pollCalls)
}

func (protocol *mediaTestProtocol) downloadCount() int {
	protocol.mu.Lock()
	defer protocol.mu.Unlock()
	return len(protocol.downloads)
}

func (protocol *mediaTestProtocol) cancelCount() int {
	protocol.mu.Lock()
	defer protocol.mu.Unlock()
	return len(protocol.cancelCalls)
}

func (protocol *mediaTestProtocol) lastCancelConn() generation.Connection {
	protocol.mu.Lock()
	defer protocol.mu.Unlock()
	if len(protocol.cancelConns) == 0 {
		return generation.Connection{}
	}
	return protocol.cancelConns[len(protocol.cancelConns)-1]
}

func (protocol *mediaTestProtocol) lastSubmitConn() generation.Connection {
	protocol.mu.Lock()
	defer protocol.mu.Unlock()
	if len(protocol.submitConns) == 0 {
		return generation.Connection{}
	}
	return protocol.submitConns[len(protocol.submitConns)-1]
}

type mediaTestUploadCall struct {
	Conn  generation.Connection
	Input generation.FileUploadInput
}

type mediaTestInvalidateCall struct {
	Conn        generation.Connection
	BlobID      string
	Purpose     string
	ExpectedRef string
}

type mediaTestUploader struct {
	mu           sync.Mutex
	uploadFn     func(context.Context, generation.Connection, generation.FileUploadInput) (string, error)
	invalidateFn func(context.Context, generation.Connection, string, string, string) error
	uploads      []mediaTestUploadCall
	invalidates  []mediaTestInvalidateCall
	seq          int
}

func (uploader *mediaTestUploader) SupportsPurpose(purpose string) bool {
	return purpose == "test_input"
}

func (uploader *mediaTestUploader) Upload(ctx context.Context, conn generation.Connection, input generation.FileUploadInput) (string, error) {
	uploader.mu.Lock()
	uploader.seq++
	seq := uploader.seq
	uploader.uploads = append(uploader.uploads, mediaTestUploadCall{Conn: conn, Input: input})
	fn := uploader.uploadFn
	uploader.mu.Unlock()
	if fn != nil {
		return fn(ctx, conn, input)
	}
	return fmt.Sprintf("ref-%d-%s", seq, input.BlobID), nil
}

func (uploader *mediaTestUploader) Invalidate(ctx context.Context, conn generation.Connection, blobID, purpose, expectedRef string) error {
	uploader.mu.Lock()
	uploader.invalidates = append(uploader.invalidates, mediaTestInvalidateCall{
		Conn: conn, BlobID: blobID, Purpose: purpose, ExpectedRef: expectedRef,
	})
	fn := uploader.invalidateFn
	uploader.mu.Unlock()
	if fn != nil {
		return fn(ctx, conn, blobID, purpose, expectedRef)
	}
	return nil
}

func (uploader *mediaTestUploader) setUploadFn(fn func(context.Context, generation.Connection, generation.FileUploadInput) (string, error)) {
	uploader.mu.Lock()
	uploader.uploadFn = fn
	uploader.mu.Unlock()
}

func (uploader *mediaTestUploader) setInvalidateFn(fn func(context.Context, generation.Connection, string, string, string) error) {
	uploader.mu.Lock()
	uploader.invalidateFn = fn
	uploader.mu.Unlock()
}

func (uploader *mediaTestUploader) uploadCount() int {
	uploader.mu.Lock()
	defer uploader.mu.Unlock()
	return len(uploader.uploads)
}

func (uploader *mediaTestUploader) invalidationCalls() []mediaTestInvalidateCall {
	uploader.mu.Lock()
	defer uploader.mu.Unlock()
	return append([]mediaTestInvalidateCall(nil), uploader.invalidates...)
}

func (uploader *mediaTestUploader) uploadCalls() []mediaTestUploadCall {
	uploader.mu.Lock()
	defer uploader.mu.Unlock()
	return append([]mediaTestUploadCall(nil), uploader.uploads...)
}

type mediaTestOutcomeBuilder struct {
	mu       sync.Mutex
	versions map[string]int
	calls    int
	adopts   []bool
}

func (builder *mediaTestOutcomeBuilder) VerifyRetryTargetNode(_ context.Context, _, _, _ string) error {
	return nil
}

func (builder *mediaTestOutcomeBuilder) BuildMediaOutcomeStatements(_ context.Context, outcome generation.MediaOutcome) (generation.MediaOutcomePlan, error) {
	builder.mu.Lock()
	defer builder.mu.Unlock()
	builder.calls++
	builder.adopts = append(builder.adopts, outcome.AdoptAsCurrent)
	if builder.versions == nil {
		builder.versions = map[string]int{}
	}
	builder.versions[outcome.NodeID]++
	version := builder.versions[outcome.NodeID]
	return generation.MediaOutcomePlan{
		ArchiveBaseName: "asset",
		VersionNumber:   version,
		Changes:         []platform.Change{{Resource: platform.NodeResource, ID: outcome.NodeID, Kind: "updated"}},
	}, nil
}

func (builder *mediaTestOutcomeBuilder) adoptFlags() []bool {
	builder.mu.Lock()
	defer builder.mu.Unlock()
	return append([]bool(nil), builder.adopts...)
}

func (builder *mediaTestOutcomeBuilder) count() int {
	builder.mu.Lock()
	defer builder.mu.Unlock()
	return builder.calls
}

func (builder *mediaTestOutcomeBuilder) BuildTextOutcomeStatements(context.Context, generation.TextOutcome) (generation.TextOutcomePlan, error) {
	return generation.TextOutcomePlan{}, errors.New("text outcome unused in media tests")
}

type mediaTestFixture struct {
	t        *testing.T
	ctx      context.Context
	store    *platform.Store
	changes  *platform.Changes
	media    *platform.MediaServer
	assets   *asset.Service
	service  *generation.Service
	protocol *mediaTestProtocol
	uploader *mediaTestUploader
	builder  *mediaTestOutcomeBuilder
	clock    *mediaTestManualClock
	provider generation.ProviderSummary

	dataDir        string
	options        generation.EngineOptions
	baseURL        string
	withUploader   bool
	modelID        string
	extraProviders []generation.ProviderSummary
}

func newMediaTestFixture(t *testing.T, configure func(*mediaTestFixture)) *mediaTestFixture {
	t.Helper()
	fixture := prepareMediaTestFixture(t, configure)
	if err := fixture.service.Start(fixture.ctx, fixture.options); err != nil {
		t.Fatal(err)
	}
	return fixture
}

func prepareMediaTestFixture(t *testing.T, configure func(*mediaTestFixture)) *mediaTestFixture {
	t.Helper()
	store := newTaskStore(t)
	changes := testkit.NewChanges(t)
	media := testkit.NewMediaServer(t)
	assets := asset.New(store, changes, media)
	dataDir := t.TempDir()
	service := generation.New(store, changes, dataDir)
	clock := newTestManualClock()
	fixture := &mediaTestFixture{
		t: t, ctx: context.Background(), store: store, changes: changes, media: media,
		assets: assets, service: service, dataDir: dataDir,
		protocol: &mediaTestProtocol{spec: defaultMockMediaSpec()},
		uploader: &mediaTestUploader{},
		builder:  &mediaTestOutcomeBuilder{},
		clock:    clock,
		options: generation.EngineOptions{
			Now: clock.Now, After: clock.After,
		},
		baseURL: "https://mock.example.test", withUploader: true, modelID: "mock-image",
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
	capabilities := fixture.protocol.spec.CommonCapabilities
	if err := registry.RegisterBuiltinMediaModel(generation.BuiltinMediaModel{
		Namespace: "mock", NamespaceName: "Mock", ModelID: fixture.modelID, DisplayName: fixture.modelID,
		NodeKind: generation.NodeKindImage, ProtocolBinding: protocolBinding, Capabilities: capabilities,
	}); err != nil {
		t.Fatal(err)
	}
	preset := generation.Preset{
		ID: "mockpreset", Name: "Mock Preset", DefaultBaseURL: fixture.baseURL,
		SupportedNodeKinds: []string{generation.NodeKindVideo, generation.NodeKindImage, generation.NodeKindAudio, generation.NodeKindText},
		BuiltinModels: []generation.PresetBuiltinModel{{
			ModelID: fixture.modelID, NodeKind: generation.NodeKindImage, Binding: modelBinding,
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
			ModelID: fixture.modelID, NodeKind: generation.NodeKindImage,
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
	return fixture
}

func (fixture *mediaTestFixture) createProvider(name, baseURL string) generation.ProviderSummary {
	fixture.t.Helper()
	provider, err := fixture.service.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: name, PresetID: "mockpreset", BaseURL: baseURL, APIKey: "mock-key-" + name,
		Models: []generation.ProviderModelInput{{
			ModelID: fixture.modelID, NodeKind: generation.NodeKindImage,
			Source: generation.ModelSourceBuiltin, Enabled: true,
		}},
	})
	if err != nil {
		fixture.t.Fatal(err)
	}
	fixture.extraProviders = append(fixture.extraProviders, provider)
	return provider
}

func (fixture *mediaTestFixture) importImageInput(slot int) generation.FrozenInput {
	fixture.t.Helper()
	path := testkit.WritePNG(fixture.t, "", fmt.Sprintf("input-%d.png", slot), 3, 2)
	record, err := fixture.assets.ImportImageFile(fixture.ctx, "project", path)
	if err != nil {
		fixture.t.Fatal(err)
	}
	return generation.FrozenInput{
		SlotIndex: slot, Role: "reference", Kind: generation.NodeKindImage,
		Name: record.Name, AssetID: record.ID, BlobID: record.BlobID,
	}
}

func (fixture *mediaTestFixture) submit(
	nodeID, prompt string,
	inputs []generation.FrozenInput,
) generation.TaskSummary {
	fixture.t.Helper()
	return fixture.submitForProvider(nodeID, prompt, fixture.provider.ID, "reference", inputs)
}

func (fixture *mediaTestFixture) submitTextOnly(nodeID, prompt string) generation.TaskSummary {
	fixture.t.Helper()
	return fixture.submitForProvider(nodeID, prompt, fixture.provider.ID, "text-to-image", nil)
}

func (fixture *mediaTestFixture) submitForProvider(
	nodeID, prompt, providerID, mode string,
	inputs []generation.FrozenInput,
) generation.TaskSummary {
	fixture.t.Helper()
	summary, commit, err := fixture.service.SubmitTask(fixture.ctx, generation.TaskSubmission{
		ProjectID: "project", NodeID: nodeID, NodeKind: generation.NodeKindImage,
		ProviderID: providerID, ModelID: fixture.modelID, InputMode: mode,
		Prompt: asset.ArchivedPromptTokensFromText(prompt), Inputs: inputs,
	})
	if err != nil {
		fixture.t.Fatal(err)
	}
	commit()
	return summary
}

func (fixture *mediaTestFixture) taskRecord(taskID string) generation.TaskRecord {
	fixture.t.Helper()
	rows, err := fixture.store.Query(fixture.ctx, `SELECT `+generationTaskTestColumns+` FROM generation_tasks WHERE id=?`, taskID)
	if err != nil {
		fixture.t.Fatal(err)
	}
	if len(rows.Values) != 1 {
		fixture.t.Fatalf("task %s rows = %d", taskID, len(rows.Values))
	}
	row := rows.Values[0]
	record := generation.TaskRecord{}
	var rawMeta, rawSnapshot, rawPrompt string
	get := func(index int, target *string) {
		value, ok := row[index].(string)
		if !ok {
			fixture.t.Fatalf("column %d type %T", index, row[index])
		}
		*target = value
	}
	get(0, &record.ID)
	get(1, &record.ProjectID)
	get(2, &record.NodeID)
	get(3, &record.NodeKind)
	var status, providerID, modelID, inputMode, evidence string
	get(4, &status)
	get(5, &providerID)
	get(6, &modelID)
	get(7, &inputMode)
	get(8, &rawPrompt)
	get(9, &record.ParamsJSON)
	get(10, &rawSnapshot)
	get(11, &evidence)
	var remoteTaskID string
	get(13, &remoteTaskID)
	get(14, &rawMeta)
	record.Status = generation.TaskStatus(status)
	record.ProviderID = providerID
	record.ModelID = modelID
	record.InputMode = inputMode
	record.SubmitEvidence = generation.SubmitEvidence(evidence)
	record.RemoteTaskID = remoteTaskID
	if record.Prompt, err = asset.DecodeArchivedPromptTokens(rawPrompt); err != nil {
		fixture.t.Fatal(err)
	}
	if record.RemoteMeta, err = decodeTestRemoteMeta(rawMeta); err != nil {
		fixture.t.Fatal(err)
	}
	if record.NextPollAt, err = rowInt64(row, 15); err != nil {
		fixture.t.Fatal(err)
	}
	count, err := rowInt64(row, 16)
	if err != nil {
		fixture.t.Fatal(err)
	}
	record.PollFailCount = int(count)
	if record.Progress, err = rowFloat64(row, 17); err != nil {
		fixture.t.Fatal(err)
	}
	get(19, &record.ErrorCode)
	get(21, &record.OutputAssetID)
	if record.CreatedAt, err = rowInt64(row, 22); err != nil {
		fixture.t.Fatal(err)
	}
	if record.UpdatedAt, err = rowInt64(row, 23); err != nil {
		fixture.t.Fatal(err)
	}
	if record.FinishedAt, err = rowInt64(row, 24); err != nil {
		fixture.t.Fatal(err)
	}
	return record
}

const generationTaskTestColumns = `id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,prompt,params_json,execution_snapshot_json,submit_evidence,cancel_capability,remote_task_id,remote_meta_json,next_poll_at,poll_fail_count,progress,finish_reason,error_code,error_params,COALESCE(output_asset_id,''),created_at,updated_at,finished_at`

func decodeTestRemoteMeta(raw string) (generation.PersistedRemoteMeta, error) {
	var meta generation.PersistedRemoteMeta
	if len(raw) == 0 || raw == "{}" {
		return meta, nil
	}
	err := json.Unmarshal([]byte(raw), &meta)
	return meta, err
}

func rowInt64(row []any, index int) (int64, error) {
	value, ok := row[index].(int64)
	if !ok {
		return 0, fmt.Errorf("column %d has type %T", index, row[index])
	}
	return value, nil
}

func rowFloat64(row []any, index int) (float64, error) {
	switch value := row[index].(type) {
	case float64:
		return value, nil
	case int64:
		return float64(value), nil
	default:
		return 0, fmt.Errorf("column %d has type %T", index, row[index])
	}
}

func (fixture *mediaTestFixture) waitTaskStatus(
	taskID string,
	predicate func(generation.TaskSummary) bool,
) generation.TaskSummary {
	fixture.t.Helper()
	events := make(chan struct{}, 32)
	unsub := fixture.changes.Subscribe(func(change platform.Change) {
		if change.Resource == platform.TaskResource && change.ID == taskID {
			select {
			case events <- struct{}{}:
			default:
			}
		}
	})
	defer unsub()
	check := func() (generation.TaskSummary, bool) {
		summary, err := fixture.service.GetTask(fixture.ctx, taskID)
		if err != nil {
			return generation.TaskSummary{}, false
		}
		return summary, predicate(summary)
	}
	if summary, ok := check(); ok {
		return summary
	}
	deadline := time.NewTimer(3 * time.Second)
	defer deadline.Stop()
	for {
		select {
		case <-events:
			if summary, ok := check(); ok {
				return summary
			}
		case <-deadline.C:
			summary, err := fixture.service.GetTask(fixture.ctx, taskID)
			fixture.t.Fatalf("timed out waiting task %s; last=%#v err=%v record=%#v polls=%d now=%d timers=%v", taskID, summary, err, fixture.taskRecord(taskID), fixture.protocol.pollCount(), fixture.clock.NowMs(), fixture.clock.pendingTimerDeadlines())
		}
	}
}

func (fixture *mediaTestFixture) mediaFiles() []string {
	fixture.t.Helper()
	entries, err := os.ReadDir(fixture.media.Root())
	if err != nil {
		fixture.t.Fatal(err)
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	return names
}

func (fixture *mediaTestFixture) rowsCount(query string, args ...any) int64 {
	fixture.t.Helper()
	return testkit.RowCount(fixture.t, fixture.store, query, args...)
}

func (fixture *mediaTestFixture) exec(statements ...sqlite.Statement) {
	fixture.t.Helper()
	if _, err := fixture.store.Transaction(fixture.ctx, statements); err != nil {
		fixture.t.Fatal(err)
	}
}

type mediaTestHTTPRecorder struct {
	mu       sync.Mutex
	requests []*http.Request
}

func (recorder *mediaTestHTTPRecorder) record(request *http.Request) {
	recorder.mu.Lock()
	recorder.requests = append(recorder.requests, request.Clone(context.Background()))
	recorder.mu.Unlock()
}

func (recorder *mediaTestHTTPRecorder) count() int {
	recorder.mu.Lock()
	defer recorder.mu.Unlock()
	return len(recorder.requests)
}

func newPNGArtifactStream(t *testing.T, data []byte) *generation.ArtifactStream {
	t.Helper()
	return &generation.ArtifactStream{Body: io.NopCloser(bytes.NewReader(data)), Name: "out.png", MIMEType: "image/png"}
}
