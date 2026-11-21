package generation

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image"
	"image/png"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

type cancelLoopbackDriver struct {
	client        *http.Client
	server        *httptest.Server
	statusCount   atomic.Int64
	downloadCount atomic.Int64
	cancelCount   atomic.Int64
}

func (driver *cancelLoopbackDriver) Submit(ctx context.Context, _ Connection, _ ExecutionRequest) (SubmitResult, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, driver.server.URL+"/submit", nil)
	if err != nil {
		return SubmitResult{}, err
	}
	response, err := driver.client.Do(request)
	if err != nil {
		return SubmitResult{}, err
	}
	defer response.Body.Close()
	var payload struct {
		ID     string `json:"id"`
		Status string `json:"status"`
	}
	if err := json.NewDecoder(response.Body).Decode(&payload); err != nil {
		return SubmitResult{}, err
	}
	return SubmitResult{
		Mode: SubmitModeAsyncMedia, RemoteTaskID: payload.ID,
		Status: RemoteStatus(payload.Status),
	}, nil
}

func (driver *cancelLoopbackDriver) GetTask(ctx context.Context, _ Connection, remoteID string) (RemoteTask, error) {
	driver.statusCount.Add(1)
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, driver.server.URL+"/status", nil)
	if err != nil {
		return RemoteTask{}, err
	}
	response, err := driver.client.Do(request)
	if err != nil {
		return RemoteTask{}, err
	}
	defer response.Body.Close()
	var payload struct {
		ID     string `json:"id"`
		Status string `json:"status"`
	}
	if err := json.NewDecoder(response.Body).Decode(&payload); err != nil {
		return RemoteTask{}, err
	}
	return RemoteTask{
		RemoteTaskID: payload.ID, Status: RemoteStatus(payload.Status),
		Output: &RemoteOutput{ID: remoteID},
	}, nil
}

func (driver *cancelLoopbackDriver) Download(ctx context.Context, _ Connection, _ string, _ *RemoteOutput) (*MediaOutput, error) {
	driver.downloadCount.Add(1)
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, driver.server.URL+"/download", nil)
	if err != nil {
		return nil, err
	}
	response, err := driver.client.Do(request)
	if err != nil {
		return nil, err
	}
	return &MediaOutput{Body: response.Body, Name: "t6.png", MIMEType: "image/png"}, nil
}

func (driver *cancelLoopbackDriver) Cancel(ctx context.Context, _ Connection, _ string) (CancelResult, error) {
	driver.cancelCount.Add(1)
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, driver.server.URL+"/cancel", nil)
	if err != nil {
		return CancelResult{}, err
	}
	response, err := driver.client.Do(request)
	if err != nil {
		return CancelResult{}, err
	}
	defer response.Body.Close()
	var payload struct {
		Accepted bool   `json:"accepted"`
		Status   string `json:"status"`
	}
	if err := json.NewDecoder(response.Body).Decode(&payload); err != nil {
		return CancelResult{}, err
	}
	return CancelResult{Accepted: payload.Accepted, Status: RemoteStatus(payload.Status)}, nil
}

func (driver *cancelLoopbackDriver) StreamText(context.Context, Connection, ExecutionRequest, func(string) error) error {
	return errors.New("unexpected text stream")
}

type t6OutcomeBuilder struct {
	calls atomic.Int64
}

func (builder *t6OutcomeBuilder) BuildOutcomeStatements(_ context.Context, outcome Outcome) (OutcomePlan, error) {
	builder.calls.Add(1)
	if outcome.Media == nil {
		return OutcomePlan{}, errors.New("missing media outcome")
	}
	versionID := "t6-version"
	return OutcomePlan{
		Statements: GenerationVersionStatements(
			versionID, outcome.Task.ID, outcome.ProjectID, outcome.NodeID,
			outcome.Media.Asset.ID, 1, outcome.FinishedAt,
		),
		OutputAssetID: outcome.Media.Asset.ID,
	}, nil
}

func TestCancelDuringOrdinaryQueryReturnsRunningAndContinuesPolling(t *testing.T) {
	var output bytes.Buffer
	if err := png.Encode(&output, image.NewRGBA(image.Rect(0, 0, 6, 4))); err != nil {
		t.Fatal(err)
	}
	firstEntered := make(chan struct{}, 1)
	secondEntered := make(chan struct{}, 1)
	firstGate := make(chan struct{})
	secondGate := make(chan struct{})
	var cancelHTTP atomic.Int64
	var statusCalls atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/submit":
			_ = json.NewEncoder(response).Encode(map[string]string{
				"id": "t6-remote", "status": "queued",
			})
		case "/status":
			if statusCalls.Add(1) == 1 {
				select {
				case firstEntered <- struct{}{}:
				default:
				}
				select {
				case <-firstGate:
				case <-request.Context().Done():
					return
				}
				_ = json.NewEncoder(response).Encode(map[string]string{
					"id": "t6-remote", "status": "running",
				})
				return
			}
			select {
			case secondEntered <- struct{}{}:
			default:
			}
			select {
			case <-secondGate:
			case <-request.Context().Done():
				return
			}
			_ = json.NewEncoder(response).Encode(map[string]string{
				"id": "t6-remote", "status": "completed",
			})
		case "/download":
			response.Header().Set("Content-Type", "image/png")
			_, _ = response.Write(output.Bytes())
		case "/cancel":
			cancelHTTP.Add(1)
			_ = json.NewEncoder(response).Encode(map[string]any{
				"accepted": true, "status": "queued",
			})
		default:
			http.NotFound(response, request)
		}
	}))
	t.Cleanup(server.Close)

	ctx := context.Background()
	store, err := platform.OpenStore(ctx, ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	migrations := append(asset.Migrations(), Migrations()...)
	if err := store.Migrate(ctx, migrations...); err != nil {
		t.Fatal(err)
	}
	changes := platform.NewChanges()
	t.Cleanup(changes.Close)
	media, err := platform.NewMediaServer(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = media.Close() })
	assets := asset.New(store, changes, media)
	service := New(store, changes, "")
	service.AttachAssets(assets)
	builder := &t6OutcomeBuilder{}
	service.AttachOutcomeStatementBuilder(builder)
	driver := &cancelLoopbackDriver{
		client: platform.NewLoopbackHTTPClient(2 * time.Second),
		server: server,
	}
	if err := service.RegisterMediaDriver("minimax", "image-01", driver); err != nil {
		t.Fatal(err)
	}
	provider, err := service.CreateProvider(ctx, CreateProviderInput{
		Name: "T6 回环账号", Track: TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := service.Start(ctx, TaskEngineOptions{
		MaxProviderTasks: 1, MaxGlobalTasks: 1, PollInterval: 40 * time.Millisecond,
		RequestTimeout: 2 * time.Second, CancelTimeout: 2 * time.Second,
		DownloadTimeout: 2 * time.Second,
	}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = service.Close() })
	releaseFirst := releaseChannel(t, firstGate)
	releaseSecond := releaseChannel(t, secondGate)

	summary, commit, err := service.SubmitTask(ctx, TaskSubmission{
		ProjectID: "project", NodeID: "node", NodeKind: NodeKindImage,
		ProviderID: provider.ID, ModelID: "image-01", InputMode: "text-to-image",
		Prompt: "T6 取消交界", SupportsCancel: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	commit()
	select {
	case <-firstEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("first ordinary query did not start")
	}
	beforeCancel, err := service.GetTask(ctx, summary.ID)
	if err != nil || beforeCancel.Status != TaskStatusQueued {
		t.Fatalf("persisted task while the first query is blocked = %#v, %v", beforeCancel, err)
	}
	type cancelResult struct {
		summary TaskSummary
		err     error
	}
	finishedCancel := make(chan cancelResult, 1)
	go func() {
		current, err := service.CancelTask(ctx, summary.ID)
		finishedCancel <- cancelResult{summary: current, err: err}
	}()
	waitForQueuedCommand(t, service, summary.ID)
	releaseFirst()
	select {
	case result := <-finishedCancel:
		if !errors.Is(result.err, ErrTaskStateConflict) {
			t.Fatalf("cancel result error = %v", result.err)
		}
		if result.summary.Status != TaskStatusRunning || result.summary.ID != summary.ID {
			t.Fatalf("cancel result summary = %#v", result.summary)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("CancelTask did not receive the running reply")
	}
	current, err := service.GetTask(ctx, summary.ID)
	if err != nil || current.Status != TaskStatusRunning {
		t.Fatalf("persisted task after cancel = %#v, %v", current, err)
	}
	if driver.cancelCount.Load() != 0 || cancelHTTP.Load() != 0 {
		t.Fatalf("running cancel reached the provider: driver=%d http=%d",
			driver.cancelCount.Load(), cancelHTTP.Load())
	}
	select {
	case <-secondEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("ordinary polling did not continue after the running reply")
	}
	releaseSecond()
	waitForGenerationTask(t, service, summary.ID, TaskStatusSucceeded)
	if err := service.Close(); err != nil {
		t.Fatal(err)
	}
	finished, err := service.GetTask(ctx, summary.ID)
	if err != nil {
		t.Fatal(err)
	}
	rows, err := store.Query(ctx, "SELECT COUNT(*) FROM generation_versions WHERE task_id=?", summary.ID)
	if err != nil {
		t.Fatal(err)
	}
	if finished.OutputAssetID == "" || driver.downloadCount.Load() != 1 ||
		builder.calls.Load() != 1 || driver.statusCount.Load() < 2 ||
		len(rows.Values) != 1 || rows.Values[0][0].(int64) != 1 ||
		driver.cancelCount.Load() != 0 || cancelHTTP.Load() != 0 {
		t.Fatalf("completed task = %#v status=%d download=%d outcome=%d versions=%#v cancel=%d/%d",
			finished, driver.statusCount.Load(), driver.downloadCount.Load(),
			builder.calls.Load(), rows.Values, driver.cancelCount.Load(), cancelHTTP.Load())
	}
}

func releaseChannel(t *testing.T, gate chan struct{}) func() {
	t.Helper()
	var once sync.Once
	release := func() { once.Do(func() { close(gate) }) }
	t.Cleanup(release)
	return release
}

func waitForQueuedCommand(t *testing.T, service *Service, taskID string) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		service.tasks.mu.Lock()
		job := service.tasks.jobs[taskID]
		queued := job != nil && len(job.commands) > 0
		service.tasks.mu.Unlock()
		if queued {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("cancel command was not queued")
		}
		time.Sleep(time.Millisecond)
	}
}

func waitForGenerationTask(t *testing.T, service *Service, taskID string, status TaskStatus) TaskSummary {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		current, err := service.GetTask(context.Background(), taskID)
		if err != nil {
			t.Fatal(err)
		}
		if current.Status == status {
			return current
		}
		if time.Now().After(deadline) {
			t.Fatalf("task %s did not reach %s: %#v", taskID, status, current)
		}
		time.Sleep(5 * time.Millisecond)
	}
}
