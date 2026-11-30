package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

func setAssembledTextLoopbackGuard(test *testing.T) {
	test.Helper()
	original := platform.LoopbackGuardEnabled()
	platform.SetLoopbackGuard(true)
	test.Cleanup(func() { platform.SetLoopbackGuard(original) })
}

func newAssembledTextServices(
	test *testing.T,
	ctx context.Context,
	dataDir, dbPath string,
) *appServices {
	test.Helper()
	services, err := assembleAppServices(ctx, appServiceOptions{
		DataDir: dataDir,
		DBPath:  dbPath,
		Engine: generation.TaskEngineOptions{
			PollInterval:   10 * time.Millisecond,
			RequestTimeout: 5 * time.Second,
			CancelTimeout:  time.Second,
		},
		RegisterDrivers: generation.RegisterTextDrivers,
	})
	if err != nil {
		test.Fatal(err)
	}
	return services
}

func createAssembledTextProvider(
	test *testing.T,
	ctx context.Context,
	services *appServices,
	name, baseURL string,
) (generation.ProviderSummary, string) {
	test.Helper()
	const modelID = "assembly-text"
	provider, err := services.catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: name, Track: generation.TrackText,
		Protocol: generation.ProtocolOpenAIChat,
		BaseURL:  baseURL, APIKey: "assembly-text-key",
		ManualModels: []string{modelID},
	})
	if err != nil {
		test.Fatal(err)
	}
	return provider, modelID
}

func saveAssembledTextDraft(
	test *testing.T,
	ctx context.Context,
	services *appServices,
	nodeID, providerID, modelID, prompt string,
) {
	test.Helper()
	model, err := services.catalog.ResolveProviderModel(
		ctx, providerID, modelID, generation.NodeKindText)
	if err != nil {
		test.Fatal(err)
	}
	params := generation.DefaultParams(model, "script")
	if _, err := services.nodes.SaveNodeDraft(ctx, nodeID, node.NodeDraft{
		ProviderID: providerID, ModelID: modelID, InputMode: "script",
		Prompt: prompt, Params: params,
	}); err != nil {
		test.Fatal(err)
	}
}

func waitAssembledTextTask(
	test *testing.T,
	catalog *generation.Service,
	taskID string,
	predicate func(generation.TaskSummary) bool,
) generation.TaskSummary {
	test.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		task, err := catalog.GetTask(context.Background(), taskID)
		if err != nil {
			test.Fatal(err)
		}
		if predicate(task) {
			return task
		}
		if time.Now().After(deadline) {
			test.Fatalf("timed out waiting for text assembly task: %#v", task)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func assembledTextRowCount(test *testing.T, store *platform.Store, table string) int64 {
	test.Helper()
	rows, err := store.Query(context.Background(), "SELECT COUNT(*) FROM "+table)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
		test.Fatalf("%s count = %#v", table, rows.Values)
	}
	count, ok := rows.Values[0][0].(int64)
	if !ok {
		test.Fatalf("%s count has type %T", table, rows.Values[0][0])
	}
	return count
}

func assertAssembledTextForeignKeys(test *testing.T, store *platform.Store) {
	test.Helper()
	rows, err := store.Query(context.Background(), "PRAGMA foreign_key_check")
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 0 {
		test.Fatalf("foreign key violations = %#v", rows.Values)
	}
}

func waitAssembledTextStoredStatus(
	test *testing.T,
	store *platform.Store,
	taskID string,
	want generation.TaskStatus,
) {
	test.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		rows, err := store.Query(context.Background(),
			"SELECT status FROM generation_tasks WHERE id=?", taskID)
		if err != nil {
			test.Fatal(err)
		}
		if len(rows.Values) == 1 {
			status, ok := rows.Values[0][0].(string)
			if !ok {
				test.Fatalf("stored task status has type %T", rows.Values[0][0])
			}
			if status == string(want) {
				return
			}
		}
		if time.Now().After(deadline) {
			test.Fatalf("stored task status = %#v, want %s", rows.Values, want)
		}
		time.Sleep(2 * time.Millisecond)
	}
}

func assembledTextTaskInputCount(
	test *testing.T,
	store *platform.Store,
	taskID string,
) int64 {
	test.Helper()
	rows, err := store.Query(context.Background(),
		"SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", taskID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
		test.Fatalf("frozen input count = %#v", rows.Values)
	}
	count, ok := rows.Values[0][0].(int64)
	if !ok {
		test.Fatalf("frozen input count has type %T", rows.Values[0][0])
	}
	return count
}

func writeAssembledChatStream(response http.ResponseWriter, body string) {
	response.Header().Set("Content-Type", "text/event-stream")
	flusher, _ := response.(http.Flusher)
	delta, _ := json.Marshal(map[string]any{
		"choices": []any{map[string]any{
			"delta": map[string]string{"content": body},
		}},
	})
	_, _ = fmt.Fprintf(response, "data: %s\n\n", delta)
	if flusher != nil {
		flusher.Flush()
	}
	_, _ = fmt.Fprint(response,
		"data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n")
	if flusher != nil {
		flusher.Flush()
	}
}

func TestAssembledTextStreamOutlastsMediaRequestTimeout(t *testing.T) {
	setAssembledTextLoopbackGuard(t)
	const mediaTimeout = 100 * time.Millisecond
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		response.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(response, ": keep-alive\n\n")
		response.(http.Flusher).Flush()
		timer := time.NewTimer(2 * mediaTimeout)
		defer timer.Stop()
		select {
		case <-request.Context().Done():
			return
		case <-timer.C:
		}
		writeAssembledChatStream(response, "流式生成完成")
	}))
	t.Cleanup(server.Close)

	ctx := context.Background()
	dataDir := t.TempDir()
	services, err := assembleAppServices(ctx, appServiceOptions{
		DataDir:         dataDir,
		DBPath:          filepath.Join(dataDir, "kurobako.db"),
		Engine:          generation.TaskEngineOptions{RequestTimeout: mediaTimeout},
		RegisterDrivers: generation.RegisterTextDrivers,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = closeAssembledServices(services) })
	project, err := services.projects.CreateProject(ctx, "文本流超时")
	if err != nil {
		t.Fatal(err)
	}
	canvas, err := services.projects.CreateCanvasNodeWithText(ctx, project.ID, "原正文", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	provider, model := createAssembledTextProvider(t, ctx, services, "流式服务商", server.URL)
	saveAssembledTextDraft(t, ctx, services, canvas.Node.ID, provider.ID, model, "生成正文")
	task, err := services.nodes.SubmitNodeTask(ctx, canvas.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	task = waitAssembledTextTask(t, services.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded || current.Status == generation.TaskStatusFailed
	})
	if task.Status != generation.TaskStatusSucceeded {
		t.Fatalf("text stream task = %s: %s", task.Status, task.ErrorMessage)
	}
	node, err := services.nodes.GetNode(ctx, canvas.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if node.TextBody != "流式生成完成" {
		t.Fatalf("node body = %q", node.TextBody)
	}
}

func TestAssembledTextRevisionPersistsAndDownstreamFollowsAcrossReopen(t *testing.T) {
	setAssembledTextLoopbackGuard(t)
	ctx := context.Background()
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodPost || request.URL.Path != "/chat/completions" {
			http.Error(response, "unexpected request", http.StatusBadRequest)
			return
		}
		writeAssembledChatStream(response, "修订后正文")
	}))
	t.Cleanup(server.Close)

	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "kurobako.db")
	var services *appServices
	t.Cleanup(func() {
		if services != nil {
			_ = closeAssembledServices(services)
		}
	})
	services = newAssembledTextServices(t, ctx, dataDir, dbPath)

	created, err := services.projects.CreateProject(ctx, "装配文本重开")
	if err != nil {
		t.Fatal(err)
	}
	textCanvas, err := services.projects.CreateCanvasNodeWithText(
		ctx, created.ID, "修订前正文", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	downstreamCanvas, err := services.projects.CreateCanvasNode(
		ctx, created.ID, "image", 240, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := services.nodes.AddNodeReference(
		ctx, textCanvas.Node.ID, downstreamCanvas.Node.ID); err != nil {
		t.Fatal(err)
	}
	provider, modelID := createAssembledTextProvider(
		t, ctx, services, "装配文本重开账号", server.URL)
	saveAssembledTextDraft(t, ctx, services, textCanvas.Node.ID,
		provider.ID, modelID, "生成装配正文")

	oldAssetID := textCanvas.Node.CurrentAssetID
	if oldAssetID == "" {
		t.Fatal("initial text node has no current asset")
	}
	holder, err := services.assets.CreateText(ctx, created.ID, "归档正文")
	if err != nil {
		t.Fatal(err)
	}
	if err := services.assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID: holder.ID, ProjectID: created.ID,
		ProviderID: provider.ID, ModelID: modelID, InputMode: "script",
		Prompt: "归档", ParamsJSON: "{}",
		Inputs: []asset.AssetMetadataInput{{
			SlotIndex: 0, Role: "reference", Kind: "text",
			Name: "修订前正文", InputAssetID: oldAssetID,
		}},
	}); err != nil {
		t.Fatal(err)
	}

	task, err := services.nodes.SubmitNodeTask(ctx, textCanvas.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	task = waitAssembledTextTask(t, services.catalog, task.ID,
		func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusSucceeded
		})
	newAssetID := task.OutputAssetID
	if newAssetID == "" || newAssetID == oldAssetID {
		t.Fatalf("revised text asset = %q, initial = %q", newAssetID, oldAssetID)
	}
	revision, err := services.nodes.GetNode(ctx, textCanvas.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if revision.TextBody != "修订后正文" || revision.CurrentAssetID != newAssetID {
		t.Fatalf("revised text node = %#v", revision)
	}
	downstreamDraft, err := services.nodes.GetNodeDraft(ctx, downstreamCanvas.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(downstreamDraft.References) != 1 ||
		downstreamDraft.References[0].SourceNodeID != textCanvas.Node.ID ||
		downstreamDraft.References[0].AssetID != newAssetID {
		t.Fatalf("downstream references before reopen = %#v", downstreamDraft.References)
	}
	oldAsset, err := services.assets.GetAsset(ctx, oldAssetID)
	if err != nil {
		t.Fatal(err)
	}
	if oldAsset.TextBody != "修订前正文" {
		t.Fatalf("revision polluted the original body: %#v", oldAsset)
	}
	versionsBefore := assembledTextRowCount(t, services.store, "generation_versions")
	metadataBefore := assembledTextRowCount(t, services.store, "asset_metadata")
	metadataInputsBefore := assembledTextRowCount(t, services.store, "asset_metadata_inputs")
	if versionsBefore != 0 || metadataBefore != 1 || metadataInputsBefore != 1 {
		t.Fatalf("pre-restart rows = versions %d, metadata %d, metadata inputs %d",
			versionsBefore, metadataBefore, metadataInputsBefore)
	}

	if err := closeAssembledServices(services); err != nil {
		t.Fatal(err)
	}
	services = nil
	if err := platform.RebuildDatabaseOnSchemaMismatch(ctx, dbPath, appMigrations()); err != nil {
		t.Fatal(err)
	}
	services = newAssembledTextServices(t, ctx, dataDir, dbPath)

	restored, err := services.nodes.GetNode(ctx, textCanvas.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if restored.TextBody != "修订后正文" || restored.CurrentAssetID != newAssetID {
		t.Fatalf("reopened text node = %#v", restored)
	}
	downstream, err := services.nodes.GetNode(ctx, downstreamCanvas.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(downstream.NodeReferences) != 1 ||
		downstream.NodeReferences[0].SourceNodeID != textCanvas.Node.ID ||
		downstream.NodeReferences[0].CurrentAssetID != newAssetID {
		t.Fatalf("reopened downstream references = %#v", downstream.NodeReferences)
	}
	downstreamDraft, err = services.nodes.GetNodeDraft(ctx, downstreamCanvas.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(downstreamDraft.References) != 1 ||
		downstreamDraft.References[0].SourceNodeID != textCanvas.Node.ID ||
		downstreamDraft.References[0].AssetID != newAssetID {
		t.Fatalf("reopened downstream draft = %#v", downstreamDraft.References)
	}
	restoredOld, err := services.assets.GetAsset(ctx, oldAssetID)
	if err != nil {
		t.Fatal(err)
	}
	if restoredOld.TextBody != "修订前正文" {
		t.Fatalf("reopened original body = %#v", restoredOld)
	}
	restoredTask, err := services.catalog.GetTask(ctx, task.ID)
	if err != nil || restoredTask.Status != generation.TaskStatusSucceeded {
		t.Fatalf("reopened task = %#v, %v", restoredTask, err)
	}
	if assembledTextRowCount(t, services.store, "generation_versions") != versionsBefore ||
		assembledTextRowCount(t, services.store, "asset_metadata") != metadataBefore ||
		assembledTextRowCount(t, services.store, "asset_metadata_inputs") != metadataInputsBefore {
		t.Fatal("text revision added generation versions or asset metadata")
	}
	assertAssembledTextForeignKeys(t, services.store)
}

func TestAssembledTextRestartConvergesUncommittedStreamToFailed(t *testing.T) {
	setAssembledTextLoopbackGuard(t)
	ctx := context.Background()
	requestStarted := make(chan struct{})
	var startedOnce sync.Once
	gate := make(chan struct{})
	var gateOnce sync.Once
	releaseGate := func() { gateOnce.Do(func() { close(gate) }) }
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodPost || request.URL.Path != "/chat/completions" {
			http.Error(response, "unexpected request", http.StatusBadRequest)
			return
		}
		response.Header().Set("Content-Type", "text/event-stream")
		flusher, _ := response.(http.Flusher)
		delta, _ := json.Marshal(map[string]any{
			"choices": []any{map[string]any{
				"delta": map[string]string{"content": "不应落盘的一半正文"},
			}},
		})
		_, _ = fmt.Fprintf(response, "data: %s\n\n", delta)
		if flusher != nil {
			flusher.Flush()
		}
		startedOnce.Do(func() { close(requestStarted) })
		select {
		case <-request.Context().Done():
		case <-gate:
		}
	}))
	t.Cleanup(server.Close)
	t.Cleanup(releaseGate)

	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "kurobako.db")
	var services *appServices
	t.Cleanup(func() {
		if services != nil {
			_ = closeAssembledServices(services)
		}
	})
	services = newAssembledTextServices(t, ctx, dataDir, dbPath)

	created, err := services.projects.CreateProject(ctx, "装配文本收敛")
	if err != nil {
		t.Fatal(err)
	}
	textCanvas, err := services.projects.CreateCanvasNodeWithText(
		ctx, created.ID, "重启前原正文", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	downstreamCanvas, err := services.projects.CreateCanvasNode(
		ctx, created.ID, "image", 240, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := services.nodes.AddNodeReference(
		ctx, textCanvas.Node.ID, downstreamCanvas.Node.ID); err != nil {
		t.Fatal(err)
	}
	upstreamCanvas, err := services.projects.CreateCanvasNodeWithText(
		ctx, created.ID, "上游参考正文", 0, 240)
	if err != nil {
		t.Fatal(err)
	}
	provider, modelID := createAssembledTextProvider(
		t, ctx, services, "装配文本收敛账号", server.URL)
	saveAssembledTextDraft(t, ctx, services, textCanvas.Node.ID,
		provider.ID, modelID, "生成装配正文")
	if err := services.nodes.AddNodeReference(
		ctx, upstreamCanvas.Node.ID, textCanvas.Node.ID); err != nil {
		t.Fatal(err)
	}
	oldAssetID := textCanvas.Node.CurrentAssetID
	if oldAssetID == "" {
		t.Fatal("initial text node has no current asset")
	}

	task, err := services.nodes.SubmitNodeTask(ctx, textCanvas.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-requestStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("text stream did not reach the loopback server")
	}
	waitAssembledTextStoredStatus(
		t, services.store, task.ID, generation.TaskStatusRunning)
	if assembledTextTaskInputCount(t, services.store, task.ID) != 1 {
		t.Fatal("running text task has no frozen input")
	}

	if err := closeAssembledServices(services); err != nil {
		t.Fatal(err)
	}
	services = nil

	closedStore, err := platform.OpenStore(ctx, dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = closedStore.Close() }()
	waitAssembledTextStoredStatus(
		t, closedStore, task.ID, generation.TaskStatusRunning)
	rows, err := closedStore.Query(ctx,
		"SELECT COALESCE(current_asset_id,'') FROM nodes WHERE id=?", textCanvas.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 || rows.Values[0][0] != oldAssetID {
		t.Fatalf("closed text node = %#v", rows.Values)
	}
	rows, err = closedStore.Query(ctx,
		"SELECT text_body FROM project_assets WHERE id=?", oldAssetID)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 || rows.Values[0][0] != "重启前原正文" {
		t.Fatalf("closed text body = %#v", rows.Values)
	}
	if assembledTextRowCount(t, closedStore, "generation_versions") != 0 {
		t.Fatal("interrupted text stream created a generation version")
	}
	if err := closedStore.Close(); err != nil {
		t.Fatal(err)
	}

	services = newAssembledTextServices(t, ctx, dataDir, dbPath)
	failed, err := services.catalog.GetTask(ctx, task.ID)
	if err != nil {
		t.Fatal(err)
	}
	if failed.Status != generation.TaskStatusFailed {
		t.Fatalf("reconciled text task = %#v", failed)
	}
	if assembledTextTaskInputCount(t, services.store, task.ID) != 0 {
		t.Fatal("reconciled text task retained frozen inputs")
	}
	restored, err := services.nodes.GetNode(ctx, textCanvas.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if restored.TextBody != "重启前原正文" || restored.CurrentAssetID != oldAssetID {
		t.Fatalf("reopened text node = %#v", restored)
	}
	downstream, err := services.nodes.GetNode(ctx, downstreamCanvas.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(downstream.NodeReferences) != 1 ||
		downstream.NodeReferences[0].SourceNodeID != textCanvas.Node.ID ||
		downstream.NodeReferences[0].CurrentAssetID != oldAssetID {
		t.Fatalf("reopened downstream references = %#v", downstream.NodeReferences)
	}
	downstreamDraft, err := services.nodes.GetNodeDraft(ctx, downstreamCanvas.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(downstreamDraft.References) != 1 ||
		downstreamDraft.References[0].SourceNodeID != textCanvas.Node.ID ||
		downstreamDraft.References[0].AssetID != oldAssetID {
		t.Fatalf("reopened downstream draft = %#v", downstreamDraft.References)
	}
	if assembledTextRowCount(t, services.store, "generation_versions") != 0 ||
		assembledTextRowCount(t, services.store, "asset_metadata") != 0 {
		t.Fatal("reconciled text task created a version or asset metadata")
	}
	assertAssembledTextForeignKeys(t, services.store)

	unlocked, err := services.nodes.UpdateTextNodeBody(
		ctx, textCanvas.Node.ID, "重启后解锁正文")
	if err != nil {
		t.Fatalf("reconciled text node stayed locked: %v", err)
	}
	if unlocked.TextBody != "重启后解锁正文" {
		t.Fatalf("unlocked text node = %#v", unlocked)
	}
}
