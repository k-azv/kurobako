package node_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

type httpMediaDriver struct {
	server        *httptest.Server
	client        *http.Client
	submitCount   atomic.Int64
	statusCount   atomic.Int64
	downloadCount atomic.Int64
	cancelCount   atomic.Int64
	mu            sync.Mutex
	submitIDs     []string
	statusIDs     []string
	downloadIDs   []string
	cancelIDs     []string
}

func newHTTPMediaDriver(test *testing.T, handler http.HandlerFunc) *httpMediaDriver {
	test.Helper()
	driver := &httpMediaDriver{client: platform.NewLoopbackHTTPClient(time.Second)}
	driver.server = httptest.NewServer(handler)
	test.Cleanup(driver.server.Close)
	return driver
}

func (driver *httpMediaDriver) Submit(ctx context.Context, connection generation.Connection, requestRecord generation.ExecutionRequest) (generation.SubmitResult, error) {
	driver.submitCount.Add(1)
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, driver.server.URL+"/submit", nil)
	if err != nil {
		return generation.SubmitResult{}, err
	}
	request.Header.Set("X-Task-ID", requestRecord.TaskID)
	request.Header.Set("X-Provider-ID", connection.ProviderID)
	client := driver.client
	if client == nil {
		client = connection.Client
	}
	response, err := client.Do(request)
	if err != nil {
		return generation.SubmitResult{}, err
	}
	mediaType, _, _ := mime.ParseMediaType(response.Header.Get("Content-Type"))
	if strings.HasPrefix(mediaType, "image/") {
		return generation.SubmitResult{
			Mode: generation.SubmitModeSyncMedia,
			Output: &generation.MediaOutput{
				Body: response.Body, Name: "loopback.png", MIMEType: mediaType,
				Release: func() {},
			},
		}, nil
	}
	defer response.Body.Close()
	var payload struct {
		ID       string  `json:"id"`
		Status   string  `json:"status"`
		Progress float64 `json:"progress"`
	}
	if err := json.NewDecoder(response.Body).Decode(&payload); err != nil {
		return generation.SubmitResult{}, err
	}
	driver.mu.Lock()
	driver.submitIDs = append(driver.submitIDs, payload.ID)
	driver.mu.Unlock()
	return generation.SubmitResult{
		Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: payload.ID,
		Status: generation.RemoteStatus(payload.Status), Progress: payload.Progress,
	}, nil
}

func (driver *httpMediaDriver) GetTask(ctx context.Context, connection generation.Connection, remoteID string) (generation.RemoteTask, error) {
	driver.statusCount.Add(1)
	driver.mu.Lock()
	driver.statusIDs = append(driver.statusIDs, remoteID)
	driver.mu.Unlock()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet,
		driver.server.URL+"/status?id="+remoteID, nil)
	if err != nil {
		return generation.RemoteTask{}, err
	}
	request.Header.Set("X-Provider-ID", connection.ProviderID)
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
		ID       string  `json:"id"`
		Status   string  `json:"status"`
		Progress float64 `json:"progress"`
	}
	if err := json.NewDecoder(response.Body).Decode(&payload); err != nil {
		return generation.RemoteTask{}, err
	}
	return generation.RemoteTask{
		RemoteTaskID: payload.ID, Status: generation.RemoteStatus(payload.Status),
		Progress: payload.Progress,
		Output:   &generation.RemoteOutput{ID: remoteID},
	}, nil
}

func (driver *httpMediaDriver) Download(ctx context.Context, connection generation.Connection, remoteID string, _ *generation.RemoteOutput) (*generation.MediaOutput, error) {
	driver.downloadCount.Add(1)
	driver.mu.Lock()
	driver.downloadIDs = append(driver.downloadIDs, remoteID)
	driver.mu.Unlock()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet,
		driver.server.URL+"/download?id="+remoteID, nil)
	if err != nil {
		return nil, err
	}
	request.Header.Set("X-Provider-ID", connection.ProviderID)
	client := driver.client
	if client == nil {
		client = connection.Client
	}
	response, err := client.Do(request)
	if err != nil {
		return nil, err
	}
	mediaType, _, _ := mime.ParseMediaType(response.Header.Get("Content-Type"))
	if response.StatusCode != http.StatusOK {
		response.Body.Close()
		return nil, fmt.Errorf("download status %d", response.StatusCode)
	}
	return &generation.MediaOutput{
		Body: response.Body, Name: "loopback.png", MIMEType: mediaType,
		Release: func() {},
	}, nil
}

func (driver *httpMediaDriver) Cancel(ctx context.Context, connection generation.Connection, remoteID string) (generation.CancelResult, error) {
	driver.cancelCount.Add(1)
	driver.mu.Lock()
	driver.cancelIDs = append(driver.cancelIDs, remoteID)
	driver.mu.Unlock()
	request, err := http.NewRequestWithContext(ctx, http.MethodPost,
		driver.server.URL+"/cancel?id="+remoteID, nil)
	if err != nil {
		return generation.CancelResult{}, err
	}
	request.Header.Set("X-Provider-ID", connection.ProviderID)
	client := driver.client
	if client == nil {
		client = connection.Client
	}
	response, err := client.Do(request)
	if err != nil {
		return generation.CancelResult{}, err
	}
	defer response.Body.Close()
	var payload struct {
		Accepted bool    `json:"accepted"`
		Status   string  `json:"status"`
		Progress float64 `json:"progress"`
	}
	if err := json.NewDecoder(response.Body).Decode(&payload); err != nil {
		return generation.CancelResult{}, err
	}
	return generation.CancelResult{
		Accepted: payload.Accepted, Status: generation.RemoteStatus(payload.Status),
		Progress: payload.Progress,
	}, nil
}

func (driver *httpMediaDriver) StreamText(context.Context, generation.Connection, generation.ExecutionRequest, func(string) error) error {
	return nil
}

func (driver *httpMediaDriver) submittedIDs() []string {
	driver.mu.Lock()
	defer driver.mu.Unlock()
	return append([]string(nil), driver.submitIDs...)
}

func TestLoopbackSyncImageDeliversResponseBodyDirectly(test *testing.T) {
	output := testPNG(test, 11, 7)
	driver := newHTTPMediaDriver(test, func(response http.ResponseWriter, request *http.Request) {
		if request.URL.Path != "/submit" {
			http.NotFound(response, request)
			return
		}
		response.Header().Set("Content-Type", "image/png")
		_, _ = response.Write(output)
	})
	fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "同步回环账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	task, nodeID := submitLoopbackImageTask(test, fixture, provider.ID, "同步回环")
	finished := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	if driver.submitCount.Load() != 1 || driver.statusCount.Load() != 0 ||
		driver.downloadCount.Load() != 0 {
		test.Fatalf("remote calls submit=%d status=%d download=%d",
			driver.submitCount.Load(), driver.statusCount.Load(), driver.downloadCount.Load())
	}
	outputAsset, err := fixture.assets.GetAsset(fixture.ctx, finished.OutputAssetID)
	if err != nil {
		test.Fatal(err)
	}
	body, err := fixture.assets.OpenBlob(fixture.ctx, outputAsset.BlobID)
	if err != nil {
		test.Fatal(err)
	}
	data, err := io.ReadAll(body)
	_ = body.Close()
	if err != nil || !bytes.Equal(data, output) {
		test.Fatal("sync response bytes were not archived")
	}
	detail, err := fixture.nodes.GetNode(fixture.ctx, nodeID)
	if err != nil {
		test.Fatal(err)
	}
	if detail.CurrentAssetID != finished.OutputAssetID || detail.SelectedVersionID == "" {
		test.Fatalf("node after sync archive = %#v", detail)
	}
	metadata, err := fixture.assets.GetAssetMetadata(fixture.ctx, finished.OutputAssetID)
	if err != nil {
		test.Fatal(err)
	}
	model, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		test.Fatal(err)
	}
	wantParams := generation.DefaultParams(model, "text-to-image")
	storedParams := map[string]string{}
	if err := json.Unmarshal([]byte(metadata.ParamsJSON), &storedParams); err != nil {
		test.Fatal(err)
	}
	if metadata.ProviderID != provider.ID || metadata.ModelID != "image-01" ||
		metadata.InputMode != "text-to-image" || metadata.Prompt != "同步回环" ||
		len(storedParams) != len(wantParams) {
		test.Fatalf("sync metadata = %#v", metadata)
	}
	for key, value := range wantParams {
		if storedParams[key] != value {
			test.Fatalf("sync metadata param %s = %q, want %q", key, storedParams[key], value)
		}
	}
	rows, err := fixture.store.Query(fixture.ctx, `SELECT provider_id,model_id,input_mode,prompt
		FROM generation_tasks WHERE id=?`, task.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0] != provider.ID ||
		rows.Values[0][1] != "image-01" || rows.Values[0][2] != "text-to-image" ||
		rows.Values[0][3] != "同步回环" {
		test.Fatalf("persisted sync submission = %#v", rows.Values)
	}
}

func TestLoopbackAsyncVersionsRemainSelectedAndReadable(test *testing.T) {
	driver := &httpMediaDriver{client: platform.NewLoopbackHTTPClient(5 * time.Second)}
	outputV1 := testPNG(test, 8, 6)
	outputV2 := testPNG(test, 10, 6)
	statusCalls := map[string]int{}
	var statusMu sync.Mutex
	secondDownload := make(chan struct{})
	secondDownloadReady := make(chan struct{}, 1)
	driver.server = httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/submit":
			id := fmt.Sprintf("remote-v%d", driver.submitCount.Load())
			_ = json.NewEncoder(response).Encode(map[string]string{"id": id, "status": "queued"})
		case "/status":
			id := request.URL.Query().Get("id")
			statusMu.Lock()
			statusCalls[id]++
			call := statusCalls[id]
			statusMu.Unlock()
			status := "queued"
			if call >= 2 {
				status = "running"
			}
			if call >= 3 {
				status = "completed"
			}
			_ = json.NewEncoder(response).Encode(map[string]string{"id": id, "status": status})
		case "/download":
			id := request.URL.Query().Get("id")
			if id == "remote-v2" {
				select {
				case secondDownloadReady <- struct{}{}:
				default:
				}
				select {
				case <-secondDownload:
				case <-request.Context().Done():
					return
				}
			}
			output := outputV1
			if id == "remote-v2" {
				output = outputV2
			}
			response.Header().Set("Content-Type", "image/png")
			_, _ = response.Write(output)
		default:
			http.NotFound(response, request)
		}
	}))
	test.Cleanup(driver.server.Close)
	fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	releaseSecondDownload := gateReleaser(test, secondDownload)
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "版本回环账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	nodeRecord, err := fixture.nodes.CreateNode(fixture.ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	model, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, nodeRecord.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "image-01", InputMode: "text-to-image",
		Prompt: "两个版本", Params: generation.DefaultParams(model, "text-to-image"),
	}); err != nil {
		test.Fatal(err)
	}

	first, err := fixture.nodes.SubmitNodeTask(fixture.ctx, nodeRecord.ID)
	if err != nil {
		test.Fatal(err)
	}
	waitForTask(test, fixture.catalog, first.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusQueued
	})
	waitForTask(test, fixture.catalog, first.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusRunning
	})
	firstDone := waitForTask(test, fixture.catalog, first.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	firstVersion := readGenerationVersion(test, fixture, first.ID)
	if firstVersion.VersionNumber != 1 || firstVersion.NodeID != nodeRecord.ID ||
		firstVersion.OutputAssetID != firstDone.OutputAssetID {
		test.Fatalf("V1 version row = %#v", firstVersion)
	}

	second, err := fixture.nodes.SubmitNodeTask(fixture.ctx, nodeRecord.ID)
	if err != nil {
		test.Fatal(err)
	}
	waitForTask(test, fixture.catalog, second.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusQueued
	})
	waitForTask(test, fixture.catalog, second.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusRunning
	})
	select {
	case <-secondDownloadReady:
	case <-waitDeadline(test):
		test.Fatal("second download did not start")
	}
	downloading := waitForTask(test, fixture.catalog, second.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusDownloadingArchiving
	})
	if downloading.RemoteTaskID != "remote-v2" {
		test.Fatalf("downloading summary = %#v", downloading)
	}
	during, err := fixture.nodes.GetNode(fixture.ctx, nodeRecord.ID)
	if err != nil {
		test.Fatal(err)
	}
	if during.SelectedVersionID == "" || during.CurrentAssetID != firstDone.OutputAssetID ||
		during.SelectedVersionID != firstVersion.ID ||
		countRows(test, fixture, "generation_versions") != 1 {
		test.Fatalf("node changed before second archive committed: %#v", during)
	}
	releaseSecondDownload()
	secondDone := waitForTask(test, fixture.catalog, second.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	if firstDone.OutputAssetID == secondDone.OutputAssetID {
		test.Fatal("second task reused the first asset")
	}
	detail, err := fixture.nodes.GetNode(fixture.ctx, nodeRecord.ID)
	if err != nil {
		test.Fatal(err)
	}
	if detail.SelectedVersionID == "" || detail.CurrentAssetID != secondDone.OutputAssetID ||
		detail.NextVersionNumber != 3 || countRows(test, fixture, "generation_versions") != 2 {
		test.Fatalf("node after V2 = %#v", detail)
	}
	secondVersion := readGenerationVersion(test, fixture, second.ID)
	if secondVersion.VersionNumber != 2 || secondVersion.NodeID != nodeRecord.ID ||
		secondVersion.OutputAssetID != secondDone.OutputAssetID ||
		detail.SelectedVersionID != secondVersion.ID {
		test.Fatalf("V2 version row = %#v selected=%s", secondVersion, detail.SelectedVersionID)
	}
	wantParams := generation.DefaultParams(model, "text-to-image")
	for index, version := range []struct {
		Output string
		Prompt string
		Bytes  []byte
	}{
		{Output: firstDone.OutputAssetID, Prompt: "两个版本", Bytes: outputV1},
		{Output: secondDone.OutputAssetID, Prompt: "两个版本", Bytes: outputV2},
	} {
		assetRecord, err := fixture.assets.GetAsset(fixture.ctx, version.Output)
		if err != nil {
			test.Fatal(err)
		}
		path := filepath.Join(fixture.media.Root(), filepath.FromSlash(assetRecord.RelativePath))
		data, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(data, version.Bytes) {
			test.Fatalf("version %d file bytes: %v", index+1, err)
		}
		metadata, err := fixture.assets.GetAssetMetadata(fixture.ctx, version.Output)
		if err != nil || metadata == nil {
			test.Fatalf("version %d metadata = %#v, %v", index+1, metadata, err)
		}
		storedParams := map[string]string{}
		if err := json.Unmarshal([]byte(metadata.ParamsJSON), &storedParams); err != nil {
			test.Fatalf("version %d params: %v", index+1, err)
		}
		if metadata.AssetID != version.Output || metadata.ProjectID != "project" ||
			metadata.ProviderID != provider.ID || metadata.ModelID != "image-01" ||
			metadata.InputMode != "text-to-image" || metadata.Prompt != version.Prompt ||
			metadata.CreatedAt <= 0 || len(metadata.Inputs) != 0 ||
			!reflect.DeepEqual(storedParams, wantParams) {
			test.Fatalf("version %d metadata = %#v", index+1, metadata)
		}
	}
	replacementPath := filepath.Join(test.TempDir(), "external.png")
	if err := os.WriteFile(replacementPath, testPNG(test, 4, 4), 0o600); err != nil {
		test.Fatal(err)
	}
	replacement, err := fixture.assets.ImportImageFile(fixture.ctx, "project", replacementPath)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.SetNodeContent(fixture.ctx, nodeRecord.ID, replacement.ID); err != nil {
		test.Fatal(err)
	}
	detail, err = fixture.nodes.GetNode(fixture.ctx, nodeRecord.ID)
	if err != nil {
		test.Fatal(err)
	}
	if detail.SelectedVersionID != "" || detail.CurrentAssetID != replacement.ID ||
		countRows(test, fixture, "generation_versions") != 2 {
		test.Fatalf("external replacement = %#v", detail)
	}
	for _, assetID := range []string{firstDone.OutputAssetID, secondDone.OutputAssetID} {
		assetRecord, err := fixture.assets.GetAsset(fixture.ctx, assetID)
		if err != nil {
			test.Fatal(err)
		}
		body, err := fixture.assets.OpenBlob(fixture.ctx, assetRecord.BlobID)
		if err != nil {
			test.Fatal(err)
		}
		_, readErr := io.ReadAll(body)
		_ = body.Close()
		if readErr != nil {
			test.Fatalf("historical version %s is unreadable: %v", assetID, readErr)
		}
	}
	if ids := driver.submittedIDs(); len(ids) != 2 || ids[0] != "remote-v1" || ids[1] != "remote-v2" {
		test.Fatalf("submitted ids = %v", ids)
	}
}

type generationVersionRow struct {
	ID            string
	VersionNumber int64
	NodeID        string
	OutputAssetID string
}

func readGenerationVersion(test *testing.T, fixture *taskEngineFixture, taskID string) generationVersionRow {
	test.Helper()
	rows, err := fixture.store.Query(fixture.ctx, `SELECT id,version_number,node_id,output_asset_id
		FROM generation_versions WHERE task_id=?`, taskID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 4 {
		test.Fatalf("version rows for %s = %#v", taskID, rows.Values)
	}
	version, ok := rows.Values[0][1].(int64)
	if !ok {
		test.Fatalf("version number has type %T", rows.Values[0][1])
	}
	id, idOK := rows.Values[0][0].(string)
	nodeID, nodeOK := rows.Values[0][2].(string)
	outputID, outputOK := rows.Values[0][3].(string)
	if !idOK || !nodeOK || !outputOK {
		test.Fatalf("version row types = %#v", rows.Values[0])
	}
	return generationVersionRow{
		ID: id, VersionNumber: version, NodeID: nodeID, OutputAssetID: outputID,
	}
}

func TestLoopbackArchiveFailureRollsBackAndRefreshReusesRemoteTask(test *testing.T) {
	output := testPNG(test, 9, 5)
	var status atomic.Value
	status.Store(generation.RemoteStatusQueued)
	driver := newHTTPMediaDriver(test, func(response http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/submit":
			_ = json.NewEncoder(response).Encode(map[string]string{
				"id": "loopback-archive", "status": "queued",
			})
		case "/status":
			_ = json.NewEncoder(response).Encode(map[string]string{
				"id": "loopback-archive", "status": string(status.Load().(generation.RemoteStatus)),
			})
		case "/download":
			response.Header().Set("Content-Type", "image/png")
			_, _ = response.Write(output)
		default:
			http.NotFound(response, request)
		}
	})
	fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	inputPath := filepath.Join(test.TempDir(), "input.png")
	if err := os.WriteFile(inputPath, testPNG(test, 3, 2), 0o600); err != nil {
		test.Fatal(err)
	}
	input, err := fixture.assets.ImportImageFile(fixture.ctx, "project", inputPath)
	if err != nil {
		test.Fatal(err)
	}
	created, err := fixture.nodes.CreateNode(fixture.ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "归档回环账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	model, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, created.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "image-01", InputMode: "reference",
		Prompt: "归档失败", Params: generation.DefaultParams(model, "reference"),
		References: []node.ReferenceSlot{{Kind: "independent_asset", AssetID: input.ID, Role: "reference"}},
	}); err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{{
		SQL: `CREATE TEMP TRIGGER reject_loopback_success BEFORE UPDATE OF status ON generation_tasks
			WHEN NEW.status='succeeded' BEGIN SELECT RAISE(ABORT,'reject success'); END`,
	}}); err != nil {
		test.Fatal(err)
	}
	beforeNode := rawNodeSnapshot(test, fixture, created.ID)
	beforeFiles := mediaFileNames(test, fixture)
	beforeRows := rawBusinessRows(test, fixture)
	var eventsMu sync.Mutex
	events := []platform.Change{}
	unsubscribe := fixture.changes.Subscribe(func(change platform.Change) {
		eventsMu.Lock()
		events = append(events, change)
		eventsMu.Unlock()
	})
	defer unsubscribe()
	task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, created.ID)
	if err != nil {
		test.Fatal(err)
	}
	waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusQueued
	})
	status.Store(generation.RemoteStatusCompleted)
	uncertain := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusUncertain
	})
	if uncertain.RemoteTaskID != "loopback-archive" {
		test.Fatalf("uncertain task = %#v", uncertain)
	}
	if afterNode := rawNodeSnapshot(test, fixture, created.ID); afterNode != beforeNode {
		test.Fatalf("failed archive changed node: before=%s after=%s", beforeNode, afterNode)
	}
	if afterFiles := mediaFileNames(test, fixture); afterFiles != beforeFiles {
		test.Fatalf("failed archive changed files: before=%s after=%s", beforeFiles, afterFiles)
	}
	if afterRows := rawBusinessRows(test, fixture); afterRows != beforeRows {
		test.Fatalf("failed archive changed business rows: before=%s after=%s", beforeRows, afterRows)
	}
	if countRows(test, fixture, "generation_task_inputs") != 1 {
		test.Fatal("uncertain archive released frozen input")
	}
	if _, err := fixture.nodes.SetNodeContent(fixture.ctx, created.ID, input.ID); err == nil {
		test.Fatal("uncertain archive released the node")
	}
	eventsMu.Lock()
	recordedEvents := append([]platform.Change(nil), events...)
	eventsMu.Unlock()
	for _, event := range recordedEvents {
		if event.Resource == platform.AssetResource && event.Kind == "created" {
			test.Fatalf("failed archive announced an asset: %#v", recordedEvents)
		}
	}
	if _, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{{
		SQL: "DROP TRIGGER reject_loopback_success",
	}}); err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.catalog.RefreshTask(fixture.ctx, task.ID); err != nil {
		test.Fatal(err)
	}
	finished := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	if finished.OutputAssetID == "" || driver.submitCount.Load() != 1 ||
		countRows(test, fixture, "generation_versions") != 1 ||
		countRows(test, fixture, "generation_task_inputs") != 0 {
		test.Fatalf("refreshed archive = %#v submit=%d versions=%d inputs=%d",
			finished, driver.submitCount.Load(),
			countRows(test, fixture, "generation_versions"),
			countRows(test, fixture, "generation_task_inputs"))
	}
	outputAsset, err := fixture.assets.GetAsset(fixture.ctx, finished.OutputAssetID)
	if err != nil {
		test.Fatal(err)
	}
	body, err := fixture.assets.OpenBlob(fixture.ctx, outputAsset.BlobID)
	if err != nil {
		test.Fatal(err)
	}
	data, err := io.ReadAll(body)
	_ = body.Close()
	if err != nil || !bytes.Equal(data, output) {
		test.Fatal("refreshed archive did not store the HTTP body")
	}
	metadata, err := fixture.assets.GetAssetMetadata(fixture.ctx, finished.OutputAssetID)
	if err != nil || metadata == nil || len(metadata.Inputs) != 1 ||
		metadata.Inputs[0].InputAssetID != input.ID {
		test.Fatalf("refreshed metadata = %#v, %v", metadata, err)
	}
	draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, created.ID)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, created.ID, draft); err != nil {
		test.Fatalf("successful archive kept the node locked: %v", err)
	}
}

type withdrawLoopback struct {
	driver     *httpMediaDriver
	status     atomic.Value
	gateSubmit bool
	entered    chan string
	gate       chan struct{}
	mu         sync.Mutex
	taskIDs    []string
}

func newWithdrawLoopback(test *testing.T, gateSubmit bool) *withdrawLoopback {
	test.Helper()
	harness := &withdrawLoopback{gateSubmit: gateSubmit}
	harness.status.Store(generation.RemoteStatusQueued)
	if gateSubmit {
		harness.entered = make(chan string, 1)
		harness.gate = make(chan struct{})
	}
	harness.driver = &httpMediaDriver{client: platform.NewLoopbackHTTPClient(2 * time.Second)}
	output := testPNG(test, 7, 5)
	harness.driver.server = httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/submit":
			taskID := request.Header.Get("X-Task-ID")
			harness.mu.Lock()
			harness.taskIDs = append(harness.taskIDs, taskID)
			remoteID := fmt.Sprintf("withdraw-%d", len(harness.taskIDs))
			harness.mu.Unlock()
			if harness.gateSubmit {
				select {
				case harness.entered <- taskID:
				default:
				}
				select {
				case <-harness.gate:
				case <-request.Context().Done():
					return
				}
			}
			_ = json.NewEncoder(response).Encode(map[string]string{
				"id": remoteID, "status": "queued",
			})
		case "/status":
			_ = json.NewEncoder(response).Encode(map[string]string{
				"id":     request.URL.Query().Get("id"),
				"status": string(harness.status.Load().(generation.RemoteStatus)),
			})
		case "/download":
			response.Header().Set("Content-Type", "image/png")
			_, _ = response.Write(output)
		default:
			http.NotFound(response, request)
		}
	}))
	test.Cleanup(harness.driver.server.Close)
	return harness
}

func (harness *withdrawLoopback) submittedTaskIDs() []string {
	harness.mu.Lock()
	defer harness.mu.Unlock()
	return append([]string(nil), harness.taskIDs...)
}

func TestLoopbackWithdrawNotifiesAndPreventsDispatch(test *testing.T) {
	harness := newWithdrawLoopback(test, false)
	fixture := newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
		MaxProviderTasks: 1, MaxGlobalTasks: 2, PollInterval: 20 * time.Millisecond,
		RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
	}, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", harness.driver)
	})
	provider, input, model := withdrawFixtureParts(test, fixture)
	first := submitReferenceTask(test, fixture, provider.ID, model, input.ID, "先占槽位")
	waitForTask(test, fixture.catalog, first.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusQueued
	})
	second := submitReferenceTask(test, fixture, provider.ID, model, input.ID, "撤回任务")
	if second.Status != generation.TaskStatusLocalQueued {
		test.Fatalf("second status = %s", second.Status)
	}
	var eventsMu sync.Mutex
	events := []generation.TaskSummary{}
	unsubscribe := fixture.changes.Subscribe(func(change platform.Change) {
		if change.Resource != platform.TaskResource || change.ID != second.ID ||
			change.Kind != "updated" {
			return
		}
		current, err := fixture.catalog.GetTask(context.Background(), second.ID)
		if err != nil {
			return
		}
		eventsMu.Lock()
		events = append(events, current)
		eventsMu.Unlock()
	})
	defer unsubscribe()
	withdrawn, err := fixture.catalog.WithdrawTask(fixture.ctx, second.ID)
	if err != nil || withdrawn.Status != generation.TaskStatusCancelled {
		test.Fatalf("withdraw = %#v, %v", withdrawn, err)
	}
	third := submitReferenceTask(test, fixture, provider.ID, model, input.ID, "撤回后的排队任务")
	if third.Status != generation.TaskStatusLocalQueued {
		test.Fatalf("third status = %s", third.Status)
	}
	harness.status.Store(generation.RemoteStatusCompleted)
	waitForTask(test, fixture.catalog, first.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	waitForTask(test, fixture.catalog, third.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	for _, taskID := range harness.submittedTaskIDs() {
		if taskID == second.ID {
			test.Fatal("withdrawn task reached the loopback provider")
		}
	}
	foundThird := false
	for _, taskID := range harness.submittedTaskIDs() {
		foundThird = foundThird || taskID == third.ID
	}
	if !foundThird {
		test.Fatal("queued task was not dispatched after the provider slot released")
	}
	if countRows(test, fixture, "generation_task_inputs") != 0 {
		test.Fatal("withdrawn task retained frozen inputs")
	}
	eventsMu.Lock()
	recorded := append([]generation.TaskSummary(nil), events...)
	eventsMu.Unlock()
	if len(recorded) != 1 || recorded[0].Status != generation.TaskStatusCancelled {
		test.Fatalf("withdraw notifications = %#v", recorded)
	}
	draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, second.NodeID)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, second.NodeID, draft); err != nil {
		test.Fatalf("withdraw did not release the node: %v", err)
	}
}

func TestLoopbackWithdrawAfterDispatchConflictsAndArchivesOnce(test *testing.T) {
	harness := newWithdrawLoopback(test, true)
	fixture := newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
		MaxProviderTasks: 1, MaxGlobalTasks: 1, PollInterval: 20 * time.Millisecond,
		RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
	}, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", harness.driver)
	})
	releaseSubmit := gateReleaser(test, harness.gate)
	provider, input, model := withdrawFixtureParts(test, fixture)
	var eventsMu sync.Mutex
	events := []generation.TaskSummary{}
	taskID := ""
	var succeededOnce sync.Once
	succeededSignal := make(chan struct{})
	unsubscribe := fixture.changes.Subscribe(func(change platform.Change) {
		if change.Resource != platform.TaskResource || change.Kind != "updated" {
			return
		}
		eventsMu.Lock()
		targetID := taskID
		eventsMu.Unlock()
		if targetID == "" || change.ID != targetID {
			return
		}
		current, err := fixture.catalog.GetTask(context.Background(), change.ID)
		if err != nil {
			return
		}
		eventsMu.Lock()
		events = append(events, current)
		eventsMu.Unlock()
		if current.Status == generation.TaskStatusSucceeded {
			succeededOnce.Do(func() { close(succeededSignal) })
		}
	})
	defer unsubscribe()
	task := submitReferenceTask(test, fixture, provider.ID, model, input.ID, "已派发")
	eventsMu.Lock()
	taskID = task.ID
	eventsMu.Unlock()
	select {
	case taskID := <-harness.entered:
		if taskID != task.ID {
			test.Fatalf("submit handler task = %s, want %s", taskID, task.ID)
		}
	case <-waitDeadline(test):
		test.Fatal("submit handler did not receive the dispatched task")
	}
	if _, err := fixture.catalog.WithdrawTask(fixture.ctx, task.ID); !errors.Is(err, generation.ErrTaskStateConflict) {
		test.Fatalf("withdraw after dispatch = %v", err)
	}
	if countRows(test, fixture, "generation_task_inputs") != 1 {
		test.Fatal("conflicting withdraw released frozen inputs")
	}
	if _, err := fixture.nodes.SetNodeContent(fixture.ctx, task.NodeID, input.ID); err == nil {
		test.Fatal("conflicting withdraw released the node")
	}
	harness.status.Store(generation.RemoteStatusCompleted)
	releaseSubmit()
	select {
	case <-succeededSignal:
	case <-waitDeadline(test):
		test.Fatal("dispatched task did not publish succeeded")
	}
	closeResult := make(chan error, 1)
	closeDone := make(chan struct{})
	go func() {
		defer close(closeDone)
		closeResult <- fixture.catalog.Close()
	}()
	test.Cleanup(func() {
		releaseSubmit()
		select {
		case <-closeDone:
		case <-time.After(3 * time.Second):
			test.Errorf("background task engine close did not finish")
		}
	})
	select {
	case <-closeDone:
		if err := <-closeResult; err != nil {
			test.Fatal(err)
		}
	case <-waitDeadline(test):
		test.Fatal("task engine close did not finish")
	}
	finished, err := fixture.catalog.GetTask(fixture.ctx, task.ID)
	if err != nil {
		test.Fatal(err)
	}
	if finished.OutputAssetID == "" || countRows(test, fixture, "generation_versions") != 1 {
		test.Fatalf("completed dispatched task = %#v", finished)
	}
	eventsMu.Lock()
	recorded := append([]generation.TaskSummary(nil), events...)
	eventsMu.Unlock()
	cancelled := 0
	succeeded := 0
	for _, event := range recorded {
		switch event.Status {
		case generation.TaskStatusCancelled:
			cancelled++
		case generation.TaskStatusSucceeded:
			succeeded++
		}
	}
	if cancelled != 0 || succeeded != 1 {
		test.Fatalf("dispatch notifications = %#v", recorded)
	}
}

type cancelLoopbackMode int

const (
	cancelModeCancelled cancelLoopbackMode = iota
	cancelModeCompleted
	cancelModeQueued
	cancelModeRunning
)

func TestLoopbackCancelStagesAndBoundaries(test *testing.T) {
	for _, mode := range []cancelLoopbackMode{
		cancelModeCancelled, cancelModeCompleted, cancelModeQueued, cancelModeRunning,
	} {
		mode := mode
		test.Run(fmt.Sprint(mode), func(test *testing.T) {
			runLoopbackCancelMode(test, mode)
		})
	}
}

func runLoopbackCancelMode(test *testing.T, mode cancelLoopbackMode) {
	test.Helper()
	output := testMP4(test)
	var cancelIssued atomic.Bool
	var statusAfterCancel atomic.Int64
	driver := newHTTPMediaDriver(test, func(response http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/submit":
			_ = json.NewEncoder(response).Encode(map[string]string{
				"id": "cancel-loopback", "status": "queued",
			})
		case "/status":
			status := generation.RemoteStatusQueued
			switch mode {
			case cancelModeRunning:
				status = generation.RemoteStatusRunning
			case cancelModeQueued:
				if cancelIssued.Load() {
					status = generation.RemoteStatusQueued
				}
			case cancelModeCompleted:
				if cancelIssued.Load() {
					status = generation.RemoteStatusCompleted
				}
			case cancelModeCancelled:
				if cancelIssued.Load() && statusAfterCancel.Add(1) >= 2 {
					status = generation.RemoteStatusCancelled
				}
			}
			_ = json.NewEncoder(response).Encode(map[string]string{
				"id": "cancel-loopback", "status": string(status),
			})
		case "/download":
			response.Header().Set("Content-Type", "video/mp4")
			_, _ = response.Write(output)
		case "/cancel":
			cancelIssued.Store(true)
			_ = json.NewEncoder(response).Encode(map[string]any{
				"accepted": true, "status": "queued",
			})
		default:
			http.NotFound(response, request)
		}
	})
	options := generation.TaskEngineOptions{
		MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 20 * time.Millisecond,
		RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
	}
	if mode == cancelModeQueued {
		options.CancelTimeout = 80 * time.Millisecond
	}
	fixture := newTaskEngineFixtureOptions(test, options, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "MiniMax-H3", driver)
	})
	provider, input := cancelFixtureParts(test, fixture)
	task := submitLoopbackVideoTask(test, fixture, provider.ID)
	waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		if mode == cancelModeRunning {
			return current.Status == generation.TaskStatusRunning
		}
		return current.Status == generation.TaskStatusQueued
	})
	if mode != cancelModeRunning {
		if _, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{{
			SQL: `INSERT INTO generation_task_inputs(
				task_id,slot_index,role,kind,name,input_asset_id,input_blob_id
			) VALUES(?,0,'reference','image','cancel-input.png',?,?)`,
			Args: []any{task.ID, input.ID, input.BlobID},
		}}); err != nil {
			test.Fatal(err)
		}
	}
	if mode == cancelModeRunning {
		if _, err := fixture.catalog.CancelTask(fixture.ctx, task.ID); !errors.Is(err, generation.ErrTaskCannotCancel) {
			test.Fatalf("running cancel = %v", err)
		}
		if driver.cancelCount.Load() != 0 {
			test.Fatalf("running task issued %d cancels", driver.cancelCount.Load())
		}
		return
	}
	summary, err := fixture.catalog.CancelTask(fixture.ctx, task.ID)
	switch mode {
	case cancelModeCancelled:
		if err != nil || summary.Status != generation.TaskStatusCancelled {
			test.Fatalf("cancelled summary = %#v, %v", summary, err)
		}
		if driver.cancelCount.Load() != 1 || countRows(test, fixture, "generation_task_inputs") != 0 {
			test.Fatalf("cancel calls = %d inputs = %d",
				driver.cancelCount.Load(), countRows(test, fixture, "generation_task_inputs"))
		}
	case cancelModeCompleted:
		if err != nil && !errors.Is(err, context.DeadlineExceeded) {
			test.Fatal(err)
		}
		finished := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusSucceeded
		})
		if finished.OutputAssetID == "" || driver.cancelCount.Load() != 1 ||
			driver.downloadCount.Load() != 1 ||
			countRows(test, fixture, "generation_versions") != 1 {
			test.Fatalf("completed boundary = %#v cancel=%d download=%d",
				finished, driver.cancelCount.Load(), driver.downloadCount.Load())
		}
	case cancelModeQueued:
		if err != nil && !errors.Is(err, context.DeadlineExceeded) {
			test.Fatalf("queued cancel = %#v, %v", summary, err)
		}
		if err == nil && (summary.Status != generation.TaskStatusUncertain || summary.RemoteTaskID == "") {
			test.Fatalf("buffered timeout summary = %#v", summary)
		}
		uncertain := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusUncertain
		})
		if uncertain.RemoteTaskID != "cancel-loopback" ||
			uncertain.ErrorMessage != "等待远端取消确认超时" ||
			driver.cancelCount.Load() != 1 ||
			countRows(test, fixture, "generation_task_inputs") != 1 {
			test.Fatalf("timeout state = %#v cancel=%d inputs=%d",
				uncertain, driver.cancelCount.Load(),
				countRows(test, fixture, "generation_task_inputs"))
		}
		if _, err := fixture.nodes.SetNodeContent(fixture.ctx, task.NodeID, input.ID); err == nil {
			test.Fatal("timed-out cancel released the node")
		}
		if _, err := fixture.catalog.AbandonTask(fixture.ctx, task.ID); err != nil {
			test.Fatal(err)
		}
	}
}

func TestLoopbackOrdinaryQueryCrossesCancelDeadline(test *testing.T) {
	output := testMP4(test)
	firstEntered := make(chan struct{}, 1)
	firstGate := make(chan struct{})
	secondEntered := make(chan struct{}, 1)
	secondGate := make(chan struct{})
	var statusCalls atomic.Int64
	driver := newHTTPMediaDriver(test, func(response http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/submit":
			_ = json.NewEncoder(response).Encode(map[string]string{
				"id": "cross-deadline", "status": "queued",
			})
		case "/status":
			call := statusCalls.Add(1)
			if call == 1 {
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
					"id": "cross-deadline", "status": "queued",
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
				"id": "cross-deadline", "status": "completed",
			})
		case "/download":
			response.Header().Set("Content-Type", "video/mp4")
			_, _ = response.Write(output)
		case "/cancel":
			http.Error(response, "expired cancel reached the provider", http.StatusInternalServerError)
		default:
			http.NotFound(response, request)
		}
	})
	fixture := newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
		MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 10 * time.Millisecond,
		RequestTimeout: time.Second, CancelTimeout: 80 * time.Millisecond,
		DownloadTimeout: time.Second,
	}, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "MiniMax-H3", driver)
	})
	releaseFirstQuery := gateReleaser(test, firstGate)
	releaseSecondQuery := gateReleaser(test, secondGate)
	provider, _ := cancelFixtureParts(test, fixture)
	task := submitLoopbackVideoTask(test, fixture, provider.ID)
	select {
	case <-firstEntered:
	case <-waitDeadline(test):
		test.Fatal("first ordinary query did not start")
	}
	if _, err := fixture.catalog.CancelTask(fixture.ctx, task.ID); !errors.Is(err, context.DeadlineExceeded) {
		test.Fatalf("cancel across query = %v", err)
	}
	if driver.cancelCount.Load() != 0 {
		test.Fatal("expired cancel reached HTTP before the first query returned")
	}
	releaseFirstQuery()
	select {
	case <-secondEntered:
	case <-waitDeadline(test):
		test.Fatal("ordinary polling did not continue after the expired command")
	}
	current, err := fixture.catalog.GetTask(fixture.ctx, task.ID)
	if err != nil {
		test.Fatal(err)
	}
	if current.Status != generation.TaskStatusQueued || driver.cancelCount.Load() != 0 {
		test.Fatalf("state before second query returned = %#v cancel=%d",
			current, driver.cancelCount.Load())
	}
	releaseSecondQuery()
	finished := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	if finished.OutputAssetID == "" || driver.cancelCount.Load() != 0 ||
		countRows(test, fixture, "generation_versions") != 1 {
		test.Fatalf("task after crossing cancel deadline = %#v cancel=%d",
			finished, driver.cancelCount.Load())
	}
}

func TestLoopbackDownloadBodyTimeoutKeepsRemoteIDAndRecovers(test *testing.T) {
	output := testPNG(test, 6, 4)
	var blockBody atomic.Bool
	blockBody.Store(true)
	var cancelOnce sync.Once
	requestCanceled := make(chan struct{})
	driver := newHTTPMediaDriver(test, func(response http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/submit":
			_ = json.NewEncoder(response).Encode(map[string]string{
				"id": "body-timeout", "status": "queued",
			})
		case "/status":
			_ = json.NewEncoder(response).Encode(map[string]string{
				"id": "body-timeout", "status": "completed",
			})
		case "/download":
			response.Header().Set("Content-Type", "image/png")
			response.WriteHeader(http.StatusOK)
			response.(http.Flusher).Flush()
			if blockBody.Load() {
				<-request.Context().Done()
				cancelOnce.Do(func() { close(requestCanceled) })
				return
			}
			_, _ = response.Write(output)
		default:
			http.NotFound(response, request)
		}
	})
	fixture := newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
		MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 10 * time.Millisecond,
		RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: 80 * time.Millisecond,
	}, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	provider, input, model := withdrawFixtureParts(test, fixture)
	task := submitReferenceTask(test, fixture, provider.ID, model, input.ID, "响应体超时")
	uncertain := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusUncertain
	})
	if uncertain.RemoteTaskID != "body-timeout" || uncertain.OutputAssetID != "" ||
		countRows(test, fixture, "generation_task_inputs") != 1 ||
		countRows(test, fixture, "generation_versions") != 0 {
		test.Fatalf("body timeout = %#v", uncertain)
	}
	select {
	case <-requestCanceled:
	case <-waitDeadline(test):
		test.Fatal("server did not observe the download cancellation")
	}
	if _, err := fixture.nodes.SetNodeContent(fixture.ctx, task.NodeID, input.ID); err == nil {
		test.Fatal("body timeout released the node")
	}
	blockBody.Store(false)
	if _, err := fixture.catalog.RefreshTask(fixture.ctx, task.ID); err != nil {
		test.Fatal(err)
	}
	finished := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	if finished.OutputAssetID == "" || driver.submitCount.Load() != 1 ||
		driver.downloadCount.Load() != 2 ||
		countRows(test, fixture, "generation_versions") != 1 {
		test.Fatalf("recovered body timeout = %#v", finished)
	}
}

func TestLoopbackAbandonCancelsInFlightQueryAndDownload(test *testing.T) {
	for _, phase := range []string{"query", "download"} {
		phase := phase
		test.Run(phase, func(test *testing.T) {
			var cancelOnce sync.Once
			requestCanceled := make(chan struct{})
			ready := make(chan struct{}, 1)
			driver := newHTTPMediaDriver(test, func(response http.ResponseWriter, request *http.Request) {
				switch request.URL.Path {
				case "/submit":
					_ = json.NewEncoder(response).Encode(map[string]string{
						"id": "abandon-" + phase, "status": "queued",
					})
				case "/status":
					if phase == "download" {
						_ = json.NewEncoder(response).Encode(map[string]string{
							"id": "abandon-" + phase, "status": "completed",
						})
						return
					}
					select {
					case ready <- struct{}{}:
					default:
					}
					<-request.Context().Done()
					cancelOnce.Do(func() { close(requestCanceled) })
				case "/download":
					select {
					case ready <- struct{}{}:
					default:
					}
					<-request.Context().Done()
					cancelOnce.Do(func() { close(requestCanceled) })
				default:
					http.NotFound(response, request)
				}
			})
			fixture := newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
				MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 10 * time.Millisecond,
				RequestTimeout: 3 * time.Second, CancelTimeout: time.Second, DownloadTimeout: 3 * time.Second,
			}, func(catalog *generation.Service) error {
				return catalog.RegisterMediaDriver("minimax", "image-01", driver)
			})
			provider, input, model := withdrawFixtureParts(test, fixture)
			task := submitReferenceTask(test, fixture, provider.ID, model, input.ID, "放弃"+phase)
			select {
			case <-ready:
			case <-waitDeadline(test):
				test.Fatalf("%s request did not start", phase)
			}
			abandoned, err := fixture.catalog.AbandonTask(fixture.ctx, task.ID)
			if err != nil || abandoned.Status != generation.TaskStatusAbandoned {
				test.Fatalf("abandon = %#v, %v", abandoned, err)
			}
			select {
			case <-requestCanceled:
			case <-waitDeadline(test):
				test.Fatalf("%s request was not canceled", phase)
			}
			current, err := fixture.catalog.GetTask(fixture.ctx, task.ID)
			if err != nil || current.Status != generation.TaskStatusAbandoned ||
				countRows(test, fixture, "generation_task_inputs") != 0 ||
				countRows(test, fixture, "generation_versions") != 0 {
				test.Fatalf("abandoned %s task = %#v, %v", phase, current, err)
			}
			draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, task.NodeID)
			if err != nil {
				test.Fatal(err)
			}
			if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, task.NodeID, draft); err != nil {
				test.Fatalf("abandon did not release the node: %v", err)
			}
		})
	}
}

func TestLoopbackRefreshBusyAndRemoteExpiry(test *testing.T) {
	output := testPNG(test, 5, 3)
	targetID := atomic.Value{}
	targetID.Store("")
	otherID := atomic.Value{}
	otherID.Store("")
	otherCompleted := atomic.Bool{}
	targetExpired := atomic.Bool{}
	otherStatusReady := make(chan struct{}, 1)
	var countsMu sync.Mutex
	statusByID := map[string]int{}
	downloadByID := map[string]int{}
	driver := newHTTPMediaDriver(test, func(response http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/submit":
			taskID := request.Header.Get("X-Task-ID")
			remoteID := "target-remote"
			if targetID.Load().(string) == "" {
				targetID.Store(remoteID)
			} else {
				remoteID = "other-remote"
				otherID.Store(remoteID)
			}
			_ = json.NewEncoder(response).Encode(map[string]string{
				"id": remoteID, "status": "queued",
			})
			_ = taskID
		case "/status":
			id := request.URL.Query().Get("id")
			countsMu.Lock()
			statusByID[id]++
			countsMu.Unlock()
			if id == "target-remote" {
				if targetExpired.Load() {
					_ = json.NewEncoder(response).Encode(map[string]string{
						"id": id, "status": "not_found",
					})
					return
				}
				http.Error(response, "temporary failure", http.StatusServiceUnavailable)
				return
			}
			status := "queued"
			if otherCompleted.Load() {
				status = "completed"
			}
			select {
			case otherStatusReady <- struct{}{}:
			default:
			}
			_ = json.NewEncoder(response).Encode(map[string]string{"id": id, "status": status})
		case "/download":
			id := request.URL.Query().Get("id")
			countsMu.Lock()
			downloadByID[id]++
			countsMu.Unlock()
			response.Header().Set("Content-Type", "image/png")
			_, _ = response.Write(output)
		default:
			http.NotFound(response, request)
		}
	})
	fixture := newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
		MaxProviderTasks: 1, MaxGlobalTasks: 1, PollInterval: 10 * time.Millisecond,
		RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
	}, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	targetProvider, input, model := withdrawFixtureParts(test, fixture)
	target := submitReferenceTask(test, fixture, targetProvider.ID, model, input.ID, "远端过期")
	uncertain := waitForTask(test, fixture.catalog, target.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusUncertain
	})
	if uncertain.RemoteTaskID != "target-remote" ||
		countRows(test, fixture, "generation_task_inputs") != 1 {
		test.Fatalf("target uncertain = %#v", uncertain)
	}
	otherProvider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "占槽回环账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	other := submitReferenceTask(test, fixture, otherProvider.ID, model, input.ID, "占用全局槽位")
	waitForTask(test, fixture.catalog, other.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusQueued
	})
	select {
	case <-otherStatusReady:
	case <-waitDeadline(test):
		test.Fatal("occupying task did not start polling")
	}
	draftBefore, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.NodeID)
	if err != nil {
		test.Fatal(err)
	}
	countsMu.Lock()
	targetStatusBefore := statusByID["target-remote"]
	targetDownloadBefore := downloadByID["target-remote"]
	countsMu.Unlock()
	if _, err := fixture.catalog.RefreshTask(fixture.ctx, target.ID); !errors.Is(err, generation.ErrTaskBusy) {
		test.Fatalf("refresh while another provider occupies the slot = %v", err)
	}
	countsMu.Lock()
	if statusByID["target-remote"] != targetStatusBefore ||
		downloadByID["target-remote"] != targetDownloadBefore {
		countsMu.Unlock()
		test.Fatal("busy refresh still reached the remote provider")
	}
	countsMu.Unlock()
	otherCompleted.Store(true)
	waitForTask(test, fixture.catalog, other.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	targetExpired.Store(true)
	deadline := time.Now().Add(2 * time.Second)
	var refreshed generation.TaskSummary
	for {
		refreshed, err = fixture.catalog.RefreshTask(fixture.ctx, target.ID)
		if err == nil {
			break
		}
		if !errors.Is(err, generation.ErrTaskBusy) {
			test.Fatalf("refresh after slot release = %v", err)
		}
		if time.Now().After(deadline) {
			test.Fatal("refresh kept reporting ErrTaskBusy after the occupying worker succeeded")
		}
		time.Sleep(time.Millisecond)
	}
	countsMu.Lock()
	targetStatusAfter := statusByID["target-remote"]
	targetDownloadAfter := downloadByID["target-remote"]
	countsMu.Unlock()
	if targetStatusAfter != targetStatusBefore+1 {
		test.Fatalf("target status calls = %d, want %d", targetStatusAfter, targetStatusBefore+1)
	}
	if targetDownloadAfter != targetDownloadBefore {
		test.Fatalf("target download calls = %d, want %d", targetDownloadAfter, targetDownloadBefore)
	}
	if refreshed.Status != generation.TaskStatusFailed || refreshed.RemoteTaskID != "target-remote" {
		test.Fatalf("refreshed expired task = %#v", refreshed)
	}
	failed := waitForTask(test, fixture.catalog, target.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusFailed
	})
	if failed.RemoteTaskID != "target-remote" || failed.OutputAssetID != "" ||
		countRows(test, fixture, "generation_task_inputs") != 0 ||
		driver.submitCount.Load() != 2 {
		test.Fatalf("expired remote task = %#v submit=%d", failed, driver.submitCount.Load())
	}
	draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.NodeID)
	if err != nil {
		test.Fatal(err)
	}
	if !reflect.DeepEqual(draft, draftBefore) {
		test.Fatalf("expired remote task changed the draft: before=%#v after=%#v", draftBefore, draft)
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, target.NodeID, draft); err != nil {
		test.Fatalf("expired remote task kept the node locked: %v", err)
	}
}

func TestLoopbackSubmitTimeoutWithoutRemoteIDCanBeAbandoned(test *testing.T) {
	var cancelOnce sync.Once
	requestCanceled := make(chan struct{})
	driver := newHTTPMediaDriver(test, func(response http.ResponseWriter, request *http.Request) {
		if request.URL.Path != "/submit" {
			http.NotFound(response, request)
			return
		}
		response.Header().Set("Content-Type", "application/json")
		response.WriteHeader(http.StatusOK)
		response.(http.Flusher).Flush()
		<-request.Context().Done()
		cancelOnce.Do(func() { close(requestCanceled) })
	})
	fixture := newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
		MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 10 * time.Millisecond,
		RequestTimeout: 60 * time.Millisecond, CancelTimeout: time.Second, DownloadTimeout: time.Second,
	}, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	provider, input, model := withdrawFixtureParts(test, fixture)
	task := submitReferenceTask(test, fixture, provider.ID, model, input.ID, "提交无标识")
	uncertain := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusUncertain
	})
	if uncertain.RemoteTaskID != "" || countRows(test, fixture, "generation_task_inputs") != 1 {
		test.Fatalf("submit timeout = %#v", uncertain)
	}
	select {
	case <-requestCanceled:
	case <-waitDeadline(test):
		test.Fatal("server did not observe submit cancellation")
	}
	if _, err := fixture.catalog.RefreshTask(fixture.ctx, task.ID); !errors.Is(err, generation.ErrTaskStateConflict) {
		test.Fatalf("refresh without id = %v", err)
	}
	if _, err := fixture.catalog.AbandonTask(fixture.ctx, task.ID); err != nil {
		test.Fatal(err)
	}
}

type partialSubmitLoopbackDriver struct {
	*httpMediaDriver
	attempts atomic.Int64
}

func (driver *partialSubmitLoopbackDriver) Submit(ctx context.Context, connection generation.Connection, _ generation.ExecutionRequest) (generation.SubmitResult, error) {
	driver.attempts.Add(1)
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, driver.server.URL+"/submit", nil)
	if err != nil {
		return generation.SubmitResult{}, err
	}
	response, err := driver.client.Do(request)
	if err != nil {
		return generation.SubmitResult{}, err
	}
	defer response.Body.Close()
	line, err := bufio.NewReader(response.Body).ReadString('\n')
	if err != nil {
		return generation.SubmitResult{}, err
	}
	var payload struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal([]byte(line), &payload); err != nil {
		return generation.SubmitResult{}, err
	}
	<-ctx.Done()
	return generation.SubmitResult{
		Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: payload.ID,
	}, ctx.Err()
}

func TestLoopbackSubmitTimeoutWithParsedRemoteIDRefreshes(test *testing.T) {
	output := testPNG(test, 8, 4)
	base := &httpMediaDriver{client: platform.NewLoopbackHTTPClient(2 * time.Second)}
	driver := &partialSubmitLoopbackDriver{httpMediaDriver: base}
	var cancelOnce sync.Once
	requestCanceled := make(chan struct{})
	driver.server = httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/submit":
			response.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(response, "{\"id\":\"partial-loopback\"}\n")
			response.(http.Flusher).Flush()
			<-request.Context().Done()
			cancelOnce.Do(func() { close(requestCanceled) })
		case "/status":
			_ = json.NewEncoder(response).Encode(map[string]string{
				"id": "partial-loopback", "status": "completed",
			})
		case "/download":
			response.Header().Set("Content-Type", "image/png")
			_, _ = response.Write(output)
		default:
			http.NotFound(response, request)
		}
	}))
	test.Cleanup(driver.server.Close)
	fixture := newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
		MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 10 * time.Millisecond,
		RequestTimeout: 60 * time.Millisecond, CancelTimeout: time.Second, DownloadTimeout: time.Second,
	}, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	provider, input, model := withdrawFixtureParts(test, fixture)
	task := submitReferenceTask(test, fixture, provider.ID, model, input.ID, "提交部分标识")
	uncertain := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusUncertain
	})
	if uncertain.RemoteTaskID != "partial-loopback" ||
		countRows(test, fixture, "generation_task_inputs") != 1 {
		test.Fatalf("partial submit timeout = %#v", uncertain)
	}
	select {
	case <-requestCanceled:
	case <-waitDeadline(test):
		test.Fatal("server did not observe partial submit cancellation")
	}
	if _, err := fixture.catalog.RefreshTask(fixture.ctx, task.ID); err != nil {
		test.Fatal(err)
	}
	finished := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	if finished.OutputAssetID == "" || driver.attempts.Load() != 1 ||
		driver.downloadCount.Load() != 1 ||
		countRows(test, fixture, "generation_versions") != 1 {
		test.Fatalf("partial id recovery = %#v submit=%d", finished, driver.attempts.Load())
	}
}

func cancelFixtureParts(test *testing.T, fixture *taskEngineFixture) (generation.ProviderSummary, asset.Asset) {
	test.Helper()
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "取消回环账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	inputPath := filepath.Join(test.TempDir(), "cancel-input.png")
	if err := os.WriteFile(inputPath, testPNG(test, 2, 2), 0o600); err != nil {
		test.Fatal(err)
	}
	input, err := fixture.assets.ImportImageFile(fixture.ctx, "project", inputPath)
	if err != nil {
		test.Fatal(err)
	}
	return provider, input
}

func submitLoopbackVideoTask(test *testing.T, fixture *taskEngineFixture, providerID string) generation.TaskSummary {
	test.Helper()
	created, err := fixture.nodes.CreateNode(fixture.ctx, "project", "video")
	if err != nil {
		test.Fatal(err)
	}
	model, err := fixture.catalog.ResolveProviderModel(fixture.ctx, providerID, "MiniMax-H3", generation.NodeKindVideo)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, created.ID, node.NodeDraft{
		ProviderID: providerID, ModelID: "MiniMax-H3", InputMode: "text-to-video",
		Prompt: "取消回环", Params: generation.DefaultParams(model, "text-to-video"),
	}); err != nil {
		test.Fatal(err)
	}
	task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, created.ID)
	if err != nil {
		test.Fatal(err)
	}
	return task
}

func withdrawFixtureParts(test *testing.T, fixture *taskEngineFixture) (generation.ProviderSummary, asset.Asset, generation.ModelCapabilities) {
	test.Helper()
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "撤回回环账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	inputPath := filepath.Join(test.TempDir(), "withdraw-input.png")
	if err := os.WriteFile(inputPath, testPNG(test, 2, 2), 0o600); err != nil {
		test.Fatal(err)
	}
	input, err := fixture.assets.ImportImageFile(fixture.ctx, "project", inputPath)
	if err != nil {
		test.Fatal(err)
	}
	model, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		test.Fatal(err)
	}
	return provider, input, model
}

func submitReferenceTask(test *testing.T, fixture *taskEngineFixture, providerID string, model generation.ModelCapabilities, inputID, prompt string) generation.TaskSummary {
	test.Helper()
	created, err := fixture.nodes.CreateNode(fixture.ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, created.ID, node.NodeDraft{
		ProviderID: providerID, ModelID: "image-01", InputMode: "reference",
		Prompt: prompt, Params: generation.DefaultParams(model, "reference"),
		References: []node.ReferenceSlot{{Kind: "independent_asset", AssetID: inputID, Role: "reference"}},
	}); err != nil {
		test.Fatal(err)
	}
	task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, created.ID)
	if err != nil {
		test.Fatal(err)
	}
	return task
}

func rawNodeSnapshot(test *testing.T, fixture *taskEngineFixture, nodeID string) string {
	test.Helper()
	rows, err := fixture.store.Query(fixture.ctx, `SELECT COALESCE(current_asset_id,''),
		COALESCE(selected_version_id,''),type_locked,next_version_number FROM nodes WHERE id=?`, nodeID)
	if err != nil {
		test.Fatal(err)
	}
	return fmt.Sprint(rows.Values)
}

func rawBusinessRows(test *testing.T, fixture *taskEngineFixture) string {
	test.Helper()
	queries := []string{
		"SELECT id,kind,mime_type,relative_path,size_bytes FROM blobs ORDER BY id",
		"SELECT id,project_id,kind,COALESCE(blob_id,''),name FROM project_assets ORDER BY id",
		"SELECT asset_id,project_id,provider_id,model_id,input_mode,prompt,params_json FROM asset_metadata ORDER BY asset_id",
		"SELECT id,output_asset_id,project_id,slot_index,role,kind,name,COALESCE(input_asset_id,''),COALESCE(input_blob_id,'') FROM asset_metadata_inputs ORDER BY id",
		"SELECT id,project_id,node_id,COALESCE(task_id,''),version_number,output_asset_id FROM generation_versions ORDER BY id",
	}
	parts := make([]string, 0, len(queries))
	for _, query := range queries {
		rows, err := fixture.store.Query(fixture.ctx, query)
		if err != nil {
			test.Fatal(err)
		}
		parts = append(parts, fmt.Sprint(rows.Values))
	}
	return strings.Join(parts, "\n")
}

func mediaFileNames(test *testing.T, fixture *taskEngineFixture) string {
	test.Helper()
	entries, err := os.ReadDir(fixture.media.Root())
	if err != nil {
		test.Fatal(err)
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	return strings.Join(names, ",")
}

func submitLoopbackImageTask(test *testing.T, fixture *taskEngineFixture, providerID, prompt string) (generation.TaskSummary, string) {
	test.Helper()
	created, err := fixture.nodes.CreateNode(fixture.ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	model, err := fixture.catalog.ResolveProviderModel(fixture.ctx, providerID, "image-01", generation.NodeKindImage)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, created.ID, node.NodeDraft{
		ProviderID: providerID, ModelID: "image-01", InputMode: "text-to-image",
		Prompt: prompt, Params: generation.DefaultParams(model, "text-to-image"),
	}); err != nil {
		test.Fatal(err)
	}
	task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, created.ID)
	if err != nil {
		test.Fatal(err)
	}
	return task, created.ID
}
