package node_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

type loopbackMediaDriver struct {
	server        *httptest.Server
	client        *http.Client
	output        []byte
	submitCount   atomic.Int64
	statusCount   atomic.Int64
	downloadCount atomic.Int64
	keysMu        sync.Mutex
	submitKeys    []string
	statusKeys    []string
	downloadKeys  []string
	baseURLs      []string
}

func (driver *loopbackMediaDriver) Submit(ctx context.Context, connection generation.Connection, _ generation.ExecutionRequest) (generation.SubmitResult, error) {
	driver.submitCount.Add(1)
	driver.recordKey(&driver.submitKeys, connection.APIKey)
	driver.recordBaseURL(connection.BaseURL)
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, driver.server.URL+"/submit", nil)
	if err != nil {
		return generation.SubmitResult{}, err
	}
	request.Header.Set("X-API-Key", connection.APIKey)
	client := driver.client
	if client == nil {
		client = connection.Client
	}
	response, err := client.Do(request)
	if err != nil {
		return generation.SubmitResult{}, err
	}
	defer response.Body.Close()
	var payload struct {
		ID     string `json:"id"`
		Status string `json:"status"`
	}
	if err := json.NewDecoder(response.Body).Decode(&payload); err != nil {
		return generation.SubmitResult{}, err
	}
	return generation.SubmitResult{
		Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: payload.ID,
		Status: generation.RemoteStatus(payload.Status),
	}, nil
}

func (driver *loopbackMediaDriver) GetTask(ctx context.Context, connection generation.Connection, remoteID string) (generation.RemoteTask, error) {
	driver.statusCount.Add(1)
	driver.recordKey(&driver.statusKeys, connection.APIKey)
	driver.recordBaseURL(connection.BaseURL)
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, driver.server.URL+"/status?id="+remoteID, nil)
	if err != nil {
		return generation.RemoteTask{}, err
	}
	request.Header.Set("X-API-Key", connection.APIKey)
	client := driver.client
	if client == nil {
		client = connection.Client
	}
	response, err := client.Do(request)
	if err != nil {
		return generation.RemoteTask{}, err
	}
	defer response.Body.Close()
	var payload struct {
		Status string `json:"status"`
	}
	if err := json.NewDecoder(response.Body).Decode(&payload); err != nil {
		return generation.RemoteTask{}, err
	}
	return generation.RemoteTask{
		RemoteTaskID: remoteID, Status: generation.RemoteStatus(payload.Status),
		Output: &generation.RemoteOutput{ID: "loopback-artifact"},
	}, nil
}

func (driver *loopbackMediaDriver) Download(ctx context.Context, connection generation.Connection, _ string, _ *generation.RemoteOutput) (*generation.MediaOutput, error) {
	driver.downloadCount.Add(1)
	driver.recordKey(&driver.downloadKeys, connection.APIKey)
	driver.recordBaseURL(connection.BaseURL)
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, driver.server.URL+"/download", nil)
	if err != nil {
		return nil, err
	}
	request.Header.Set("X-API-Key", connection.APIKey)
	client := driver.client
	if client == nil {
		client = connection.Client
	}
	response, err := client.Do(request)
	if err != nil {
		return nil, err
	}
	if response.StatusCode != http.StatusOK {
		response.Body.Close()
		return nil, &generation.TaskError{Code: "download", Message: "loopback download failed"}
	}
	return &generation.MediaOutput{
		Body: response.Body, Name: "loopback.png", MIMEType: "image/png",
		Release: func() {},
	}, nil
}

func (driver *loopbackMediaDriver) recordKey(target *[]string, key string) {
	driver.keysMu.Lock()
	*target = append(*target, key)
	driver.keysMu.Unlock()
}

func (driver *loopbackMediaDriver) recordBaseURL(baseURL string) {
	driver.keysMu.Lock()
	driver.baseURLs = append(driver.baseURLs, baseURL)
	driver.keysMu.Unlock()
}

func (driver *loopbackMediaDriver) Cancel(context.Context, generation.Connection, string) (generation.CancelResult, error) {
	return generation.CancelResult{}, nil
}

func (driver *loopbackMediaDriver) StreamText(context.Context, generation.Connection, generation.ExecutionRequest, func(string) error) error {
	return nil
}

func TestLoopbackFakeProviderDrivesTask(test *testing.T) {
	driver := &loopbackMediaDriver{output: testPNG(test, 5, 5)}
	driver.server = httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/submit":
			_ = json.NewEncoder(response).Encode(map[string]string{"id": "loopback-remote", "status": "queued"})
		case "/status":
			_ = json.NewEncoder(response).Encode(map[string]string{"status": "completed"})
		case "/download":
			response.Header().Set("Content-Type", "image/png")
			_, _ = io.Copy(response, bytes.NewReader(driver.output))
		default:
			http.NotFound(response, request)
		}
	}))
	test.Cleanup(driver.server.Close)
	driver.client = platform.NewLoopbackHTTPClient(time.Second)
	fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	created, err := fixture.nodes.CreateNode(fixture.ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "回环账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	model, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, created.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "image-01", InputMode: "text-to-image",
		Prompt: "回环生成", Params: generation.DefaultParams(model, "text-to-image"),
	}); err != nil {
		test.Fatal(err)
	}
	task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, created.ID)
	if err != nil {
		test.Fatal(err)
	}
	finished := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	if finished.OutputAssetID == "" || driver.submitCount.Load() != 1 ||
		driver.statusCount.Load() == 0 || driver.downloadCount.Load() != 1 {
		test.Fatalf("loopback task = %#v counts=%d/%d/%d", finished,
			driver.submitCount.Load(), driver.statusCount.Load(), driver.downloadCount.Load())
	}
}

func TestConfirmedCredentialRotationAppliesToLaterRemoteCalls(test *testing.T) {
	driver := &loopbackMediaDriver{output: testPNG(test, 5, 4)}
	submitEntered := make(chan struct{}, 1)
	releaseSubmit := make(chan struct{})
	var submitKey atomic.Value
	var laterKeysMu sync.Mutex
	laterKeys := []string{}
	driver.server = httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/submit":
			submitKey.Store(request.Header.Get("X-API-Key"))
			select {
			case submitEntered <- struct{}{}:
			default:
			}
			select {
			case <-releaseSubmit:
			case <-request.Context().Done():
				return
			}
			_ = json.NewEncoder(response).Encode(map[string]string{"id": "rotated-key-task", "status": "queued"})
		case "/status":
			laterKeysMu.Lock()
			laterKeys = append(laterKeys, request.Header.Get("X-API-Key"))
			laterKeysMu.Unlock()
			_ = json.NewEncoder(response).Encode(map[string]string{"status": "completed"})
		case "/download":
			laterKeysMu.Lock()
			laterKeys = append(laterKeys, request.Header.Get("X-API-Key"))
			laterKeysMu.Unlock()
			response.Header().Set("Content-Type", "image/png")
			_, _ = io.Copy(response, bytes.NewReader(driver.output))
		default:
			http.NotFound(response, request)
		}
	}))
	test.Cleanup(driver.server.Close)
	driver.client = platform.NewLoopbackHTTPClient(time.Second)
	fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	releaseSubmitGate := gateReleaser(test, releaseSubmit)
	created, err := fixture.nodes.CreateNode(fixture.ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "轮换账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
		APIKey: "old-rotation-key",
	})
	if err != nil {
		test.Fatal(err)
	}
	model, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, created.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "image-01", InputMode: "text-to-image",
		Prompt: "密钥轮换", Params: generation.DefaultParams(model, "text-to-image"),
	}); err != nil {
		test.Fatal(err)
	}
	task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, created.ID)
	if err != nil {
		test.Fatal(err)
	}
	select {
	case <-submitEntered:
	case <-waitDeadline(test):
		test.Fatal("timed out waiting for the submit request")
	}
	if _, err := fixture.catalog.UpdateProvider(fixture.ctx, generation.UpdateProviderInput{
		ID: provider.ID, Name: provider.Name, Track: generation.TrackMedia,
		PresetID: provider.PresetID, SiteID: provider.SiteID,
		APIKey: "new-rotation-key", ConfirmSameAccount: true,
	}); err != nil {
		test.Fatal(err)
	}
	releaseSubmitGate()
	waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	if got := submitKey.Load(); got != "old-rotation-key" {
		test.Fatalf("in-flight submit key = %v", got)
	}
	laterKeysMu.Lock()
	keys := append([]string(nil), laterKeys...)
	laterKeysMu.Unlock()
	if len(keys) < 2 {
		test.Fatalf("later remote keys = %#v", keys)
	}
	for _, key := range keys {
		if key != "new-rotation-key" {
			test.Fatalf("later remote key = %q, all = %#v", key, keys)
		}
	}
	driver.keysMu.Lock()
	baseURLs := append([]string(nil), driver.baseURLs...)
	driver.keysMu.Unlock()
	for _, baseURL := range baseURLs {
		if baseURL != provider.EffectiveBaseURL {
			test.Fatalf("base URL = %q, want %q", baseURL, provider.EffectiveBaseURL)
		}
	}
}
