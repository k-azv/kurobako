package node_test

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
)

func TestLoopbackSixStatesHoldEveryNodeWriteBoundary(test *testing.T) {
	var modesMu sync.Mutex
	modes := map[string]string{}
	setMode := func(providerID, mode string) {
		modesMu.Lock()
		modes[providerID] = mode
		modesMu.Unlock()
	}
	modeFor := func(providerID string) string {
		modesMu.Lock()
		defer modesMu.Unlock()
		return modes[providerID]
	}
	submittingEntered := make(chan struct{}, 1)
	submittingGate := make(chan struct{})
	downloadEntered := make(chan struct{}, 1)
	downloadGate := make(chan struct{})
	output := testPNG(test, 6, 3)

	driver := newHTTPMediaDriver(test, func(response http.ResponseWriter, request *http.Request) {
		providerID := request.Header.Get("X-Provider-ID")
		mode := modeFor(providerID)
		switch request.URL.Path {
		case "/submit":
			if mode == "submitting" {
				select {
				case submittingEntered <- struct{}{}:
				default:
				}
				select {
				case <-submittingGate:
				case <-request.Context().Done():
					return
				}
			}
			_ = json.NewEncoder(response).Encode(map[string]string{
				"id": "remote-" + providerID, "status": "queued",
			})
		case "/status":
			status := "queued"
			switch mode {
			case "running":
				status = "running"
			case "completed":
				status = "completed"
			case "downloading_archiving":
				status = "completed"
			case "uncertain":
				http.Error(response, "temporary provider failure", http.StatusServiceUnavailable)
				return
			}
			_ = json.NewEncoder(response).Encode(map[string]string{
				"id": request.URL.Query().Get("id"), "status": status,
			})
		case "/download":
			if mode == "downloading_archiving" {
				select {
				case downloadEntered <- struct{}{}:
				default:
				}
				select {
				case <-downloadGate:
				case <-request.Context().Done():
					return
				}
			}
			response.Header().Set("Content-Type", "image/png")
			_, _ = response.Write(output)
		default:
			http.NotFound(response, request)
		}
	})
	fixture := newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
		MaxProviderTasks: 1, MaxGlobalTasks: 6, PollInterval: 10 * time.Millisecond,
		RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: 2 * time.Second,
	}, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	releaseSubmitting := gateReleaser(test, submittingGate)
	releaseDownload := gateReleaser(test, downloadGate)
	createProvider := func(name string) generation.ProviderSummary {
		test.Helper()
		provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
			Name: name, Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
		})
		if err != nil {
			test.Fatal(err)
		}
		return provider
	}
	fillProvider := createProvider("占槽账号")
	localProvider := createProvider("本地排队账号")
	submittingProvider := createProvider("提交中账号")
	queuedProvider := createProvider("排队账号")
	runningProvider := createProvider("执行中账号")
	downloadProvider := createProvider("下载账号")
	uncertainProvider := createProvider("未确认账号")
	for providerID, mode := range map[string]string{
		fillProvider.ID: "queued", localProvider.ID: "local",
		submittingProvider.ID: "submitting", queuedProvider.ID: "queued",
		runningProvider.ID: "running", downloadProvider.ID: "downloading_archiving",
		uncertainProvider.ID: "uncertain",
	} {
		setMode(providerID, mode)
	}

	inputPath := filepath.Join(test.TempDir(), "state-input.png")
	if err := os.WriteFile(inputPath, testPNG(test, 2, 2), 0o600); err != nil {
		test.Fatal(err)
	}
	input, err := fixture.assets.ImportImageFile(fixture.ctx, "project", inputPath)
	if err != nil {
		test.Fatal(err)
	}
	otherPath := filepath.Join(test.TempDir(), "state-other.png")
	if err := os.WriteFile(otherPath, testPNG(test, 3, 2), 0o600); err != nil {
		test.Fatal(err)
	}
	other, err := fixture.assets.ImportImageFile(fixture.ctx, "project", otherPath)
	if err != nil {
		test.Fatal(err)
	}
	model, err := fixture.catalog.ResolveProviderModel(fixture.ctx, localProvider.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		test.Fatal(err)
	}

	filler := submitImageTask(test, fixture, fillProvider.ID, "占满提供者槽位")
	waitForTask(test, fixture.catalog, filler.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusQueued
	})

	prepare := func(providerID, title string) (generation.TaskSummary, string) {
		test.Helper()
		created, err := fixture.nodes.CreateNode(fixture.ctx, "project", "image")
		if err != nil {
			test.Fatal(err)
		}
		if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, created.ID, node.NodeDraft{
			ProviderID: providerID, ModelID: "image-01", InputMode: "reference",
			Prompt: title, Params: generation.DefaultParams(model, "reference"),
			References: []node.ReferenceSlot{{Kind: "independent_asset", AssetID: input.ID, Role: "reference"}},
		}); err != nil {
			test.Fatal(err)
		}
		task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, created.ID)
		if err != nil {
			test.Fatal(err)
		}
		return task, created.ID
	}
	assertLocked := func(task generation.TaskSummary, nodeID string) {
		test.Helper()
		peer, err := fixture.nodes.CreateNode(fixture.ctx, "project", "image")
		if err != nil {
			test.Fatal(err)
		}
		draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, nodeID)
		if err != nil {
			test.Fatal(err)
		}
		before := rawNodeSnapshot(test, fixture, nodeID)
		operations := []struct {
			name string
			err  error
		}{
			{"save draft", func() error { _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, nodeID, draft); return err }()},
			{"set asset", fixture.nodes.SetDraftAsset(fixture.ctx, nodeID, "reference", other.ID)},
			{"change type", func() error { _, err := fixture.nodes.ChangeNodeType(fixture.ctx, nodeID, "video"); return err }()},
			{"set content", func() error { _, err := fixture.nodes.SetNodeContent(fixture.ctx, nodeID, input.ID); return err }()},
			{"submit again", func() error { _, err := fixture.nodes.SubmitNodeTask(fixture.ctx, nodeID); return err }()},
			{"delete node", fixture.nodes.DeleteNode(fixture.ctx, nodeID)},
			{"mixed batch delete", fixture.projects.DeleteCanvasNodes(fixture.ctx, "project", []string{peer.ID, nodeID})},
		}
		for _, operation := range operations {
			if !errors.Is(operation.err, generation.ErrNodeLocked) {
				test.Fatalf("%s: node write = %v, status %s", operation.name, operation.err, task.Status)
			}
		}
		if _, err := fixture.nodes.GetNode(fixture.ctx, nodeID); err != nil {
			test.Fatal(err)
		}
		if _, err := fixture.nodes.GetNode(fixture.ctx, peer.ID); err != nil {
			test.Fatal(err)
		}
		if after := rawNodeSnapshot(test, fixture, nodeID); after != before {
			test.Fatalf("locked node changed: before=%s after=%s", before, after)
		}
	}
	assertReleased := func(nodeID string) {
		test.Helper()
		draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, nodeID)
		if err != nil {
			test.Fatal(err)
		}
		if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, nodeID, draft); err != nil {
			test.Fatalf("node remained locked: %v", err)
		}
	}

	test.Run("local queued", func(test *testing.T) {
		task, nodeID := prepare(fillProvider.ID, "本地排队")
		current := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusLocalQueued
		})
		assertLocked(current, nodeID)
		if _, err := fixture.catalog.WithdrawTask(fixture.ctx, task.ID); err != nil {
			test.Fatal(err)
		}
		waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusCancelled
		})
		assertReleased(nodeID)
		setMode(fillProvider.ID, "completed")
		waitForTask(test, fixture.catalog, filler.ID, func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusSucceeded
		})
	})

	test.Run("submitting", func(test *testing.T) {
		task, nodeID := prepare(submittingProvider.ID, "提交中")
		current := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusSubmitting
		})
		select {
		case <-submittingEntered:
		case <-waitDeadline(test):
			test.Fatal("submit handler did not block")
		}
		assertLocked(current, nodeID)
		if _, err := fixture.catalog.AbandonTask(fixture.ctx, task.ID); err != nil {
			test.Fatal(err)
		}
		releaseSubmitting()
		waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusAbandoned
		})
		assertReleased(nodeID)
	})

	test.Run("queued", func(test *testing.T) {
		task, nodeID := prepare(queuedProvider.ID, "排队")
		current := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusQueued
		})
		assertLocked(current, nodeID)
		if _, err := fixture.catalog.AbandonTask(fixture.ctx, task.ID); err != nil {
			test.Fatal(err)
		}
		waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusAbandoned
		})
		assertReleased(nodeID)
	})

	test.Run("running", func(test *testing.T) {
		task, nodeID := prepare(runningProvider.ID, "执行中")
		current := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusRunning
		})
		assertLocked(current, nodeID)
		if _, err := fixture.catalog.AbandonTask(fixture.ctx, task.ID); err != nil {
			test.Fatal(err)
		}
		waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusAbandoned
		})
		assertReleased(nodeID)
	})

	test.Run("downloading archiving", func(test *testing.T) {
		task, nodeID := prepare(downloadProvider.ID, "下载中")
		select {
		case <-downloadEntered:
		case <-waitDeadline(test):
			test.Fatal("download handler did not block")
		}
		current := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusDownloadingArchiving
		})
		assertLocked(current, nodeID)
		if _, err := fixture.catalog.AbandonTask(fixture.ctx, task.ID); err != nil {
			test.Fatal(err)
		}
		releaseDownload()
		waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusAbandoned
		})
		if countRows(test, fixture, "generation_versions") != 1 {
			test.Fatal("abandoned download archived a version")
		}
		assertReleased(nodeID)
	})

	test.Run("uncertain", func(test *testing.T) {
		task, nodeID := prepare(uncertainProvider.ID, "未确认")
		current := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusUncertain
		})
		assertLocked(current, nodeID)
		if _, err := fixture.catalog.AbandonTask(fixture.ctx, task.ID); err != nil {
			test.Fatal(err)
		}
		waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusAbandoned
		})
		assertReleased(nodeID)
	})
}
