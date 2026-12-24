package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
)

func TestImageAngleUploadProtectedModeListsEmptyAndRejects(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	services := openAppServicesAt(t, dataDir, filepath.Join(dataDir, "kurobako.db"))
	ctx := context.Background()
	origin := "http://localhost:5173"
	fake := testkit.NewMiniMaxFakeServer(t)
	provider := createMediaProviderAtURL(t, services, "受保护角度账号", fake.URL())
	proj := must(services.Projects.CreateProject(ctx, "角度保护态"))(t)
	srcAsset := mustImportPNG(t, services, proj.ID, "protected-angle.png", 10, 8, 50)
	srcNode := must(services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, srcAsset.ID, 0, 0))(t)

	mustOK(t, os.WriteFile(filepath.Join(dataDir, "providers.json"), []byte("{broken"), 0o600))
	mustOK(t, os.WriteFile(filepath.Join(dataDir, "providers.json.bak"), []byte("not-json"), 0o600))
	state, err := services.Catalog.ReloadProviders(ctx)
	mustOK(t, err)
	if state.Status != generation.ProviderStoreStatusReadOnlyProtected {
		t.Fatalf("provider store status = %s, want protected", state.Status)
	}
	listed, err := services.Catalog.ListImageEditModels(ctx)
	mustOK(t, err)
	if !listed.ProtectedMode || listed.Models == nil || len(listed.Models) != 0 {
		t.Fatalf("protected ListImageEditModels = %#v", listed)
	}

	dbBefore := snapshotDB(t, services.Store)
	filesBefore := managedFiles(t, services.Media.Root())
	body := validImageAngleUploadBody(proj.ID, srcNode.Node.ID, srcAsset.ID, provider.ID)
	status, payload := uploadImageAngleBody(t, services, origin, encodeImageAngleUploadBody(t, body))
	if status != http.StatusBadRequest {
		t.Fatalf("protected upload status = %d, body = %s", status, payload)
	}
	assertErrorCodePayload(t, "protected image angle upload", payload, "provider_store_protected")
	if got := fake.Count("/v1/images/edits"); got != 0 {
		t.Fatalf("protected request hit remote %d times", got)
	}
	if !reflect.DeepEqual(dbBefore, snapshotDB(t, services.Store)) {
		t.Fatal("protected rejection left DB residue")
	}
	if !reflect.DeepEqual(filesBefore, managedFiles(t, services.Media.Root())) {
		t.Fatal("protected rejection left managed files")
	}
	if st := must(services.Undo.State(ctx, proj.ID))(t); st.CanUndo || st.CanRedo {
		t.Fatalf("protected rejection touched undo state: %#v", st)
	}
}

func TestImageAngleUploadAllowsLockedSourceHistoryAndTier2Detach(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	origin := "http://localhost:5173"
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetUseDownloadURL(false)
	fake.SetMediaBytes(testkit.PNG(9, 7), nil, nil)
	provider := createMediaProviderAtURL(t, services, "MiniMax 角度历史版本", fake.URL())
	proj := must(services.Projects.CreateProject(ctx, "角度历史与Tier2"))(t)

	importedA := mustImportPNG(t, services, proj.ID, "imported-a.png", 10, 8, 40)
	generatedB := mustImportPNG(t, services, proj.ID, "generated-b.png", 12, 10, 100)
	srcNode := must(services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, importedA.ID, 0, 0))(t)
	insertImageVersion(t, services.Store, proj.ID, srcNode.Node.ID, "ver-b", "task-b", generatedB.ID, 1)
	mustExec(t, services.Store, sqlite.Statement{
		SQL:  "UPDATE nodes SET current_asset_id=?,selected_version_id='ver-b',next_version_number=2 WHERE id=?",
		Args: []any{generatedB.ID, srcNode.Node.ID},
	})
	insertTaskRow(t, services.Store, proj.ID, srcNode.Node.ID, "image", "angle-lock-task", "running")
	if err := generation.EnsureNodeWritable(ctx, services.Store, srcNode.Node.ID); !errors.Is(err, generation.ErrNodeLocked) {
		t.Fatalf("expected source node locked, got %v", err)
	}
	srcBefore := must(services.Nodes.GetNode(ctx, srcNode.Node.ID))(t)
	tasksBefore := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM generation_tasks WHERE project_id=?", proj.ID)

	body := validImageAngleUploadBody(proj.ID, srcNode.Node.ID, importedA.ID, provider.ID)
	status, payload := uploadImageAngleBody(t, services, origin, encodeImageAngleUploadBody(t, body))
	if status != http.StatusOK {
		t.Fatalf("locked historical source angle status = %d, body = %s", status, payload)
	}
	var result project.CreateDerivedImageNodeResult
	mustOK(t, json.Unmarshal(payload, &result))
	created := result.Node
	angleAssetID := created.Node.CurrentAssetID
	if created.Node.Media == nil || !created.Node.Media.HasDerivation || created.Node.Media.HasMetadata ||
		!strings.HasSuffix(created.Node.Media.Name, "-angle.png") {
		t.Fatalf("created angle node = %#v", created)
	}
	derivation := must(services.Assets.GetAssetDerivation(ctx, angleAssetID))(t)
	if derivation == nil || derivation.Operation != node.DerivationOpImageAngle || len(derivation.Inputs) != 1 ||
		derivation.Inputs[0].InputAssetID != importedA.ID || derivation.Inputs[0].Role != "source" {
		t.Fatalf("angle derivation = %#v, want input %s", derivation, importedA.ID)
	}
	if !reflect.DeepEqual(srcBefore, must(services.Nodes.GetNode(ctx, srcNode.Node.ID))(t)) {
		t.Fatal("image angle upload mutated locked source node")
	}
	if after := must(services.Nodes.GetNode(ctx, srcNode.Node.ID))(t); after.CurrentAssetID != generatedB.ID || after.SelectedVersionID != "ver-b" {
		t.Fatalf("source node current/version changed: %#v", after)
	}
	if got := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM generation_tasks WHERE project_id=?", proj.ID); got != tasksBefore {
		t.Fatalf("generation_tasks count = %d, want %d (no new task)", got, tasksBefore)
	}

	// 解除节点锁并移除源节点后，历史源素材仅余衍生来源 Tier 2 引用
	mustExec(t, services.Store, sqlite.Statement{
		SQL:  "UPDATE generation_tasks SET status='succeeded',finished_at=1 WHERE id=?",
		Args: []any{"angle-lock-task"},
	})
	mustOK(t, services.Projects.DeleteCanvasNodes(ctx, proj.ID, []string{srcNode.Node.ID}))

	unconfirmed, err := services.Assets.DeleteProjectAsset(ctx, importedA.ID, nil, false)
	mustOK(t, err)
	if unconfirmed.Deleted || unconfirmed.BlockedTier != asset.UsageTierDetachable || len(unconfirmed.Usages) != 1 {
		t.Fatalf("unconfirmed delete = %#v", unconfirmed)
	}
	usage := unconfirmed.Usages[0]
	if usage.Kind != "derivation_input" || usage.OutputAssetID != angleAssetID ||
		usage.OutputName != created.Node.Media.Name || usage.Location != "derivation_input:0:source" {
		t.Fatalf("tier2 usage = %#v", usage)
	}
	confirmed, err := services.Assets.DeleteProjectAsset(ctx, importedA.ID, []string{angleAssetID}, true)
	mustOK(t, err)
	if !confirmed.Deleted {
		t.Fatalf("confirmed delete = %#v", confirmed)
	}
	detached := must(services.Assets.GetAssetDerivation(ctx, angleAssetID))(t)
	if detached == nil || len(detached.Inputs) != 1 || !detached.Inputs[0].Removed ||
		detached.Inputs[0].InputAssetID != "" || detached.Inputs[0].InputBlobID != "" ||
		detached.Inputs[0].Name != importedA.Name || detached.Inputs[0].Role != "source" ||
		detached.Inputs[0].Kind != "image" {
		t.Fatalf("detached derivation = %#v", detached)
	}
	if _, err := services.Assets.GetAsset(ctx, angleAssetID); err != nil {
		t.Fatalf("angle output asset lost after source deletion: %v", err)
	}
}

func TestImageAngleUploadConcurrentRequestsUndoRedo(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	origin := "http://localhost:5173"
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetUseDownloadURL(false)
	fake.SetMediaBytes(testkit.PNG(9, 7), nil, nil)
	provider := createMediaProviderAtURL(t, services, "MiniMax 并发角度", fake.URL())
	proj := must(services.Projects.CreateProject(ctx, "并发生成角度"))(t)
	srcAsset := mustImportPNG(t, services, proj.ID, "concurrent-angle-src.png", 10, 8, 70)
	srcNode := must(services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, srcAsset.ID, 0, 0))(t)
	must(services.Nodes.RenameNode(ctx, srcNode.Node.ID, "主角正面"))(t)

	const workers = 4
	endpoint := uploadEndpoint(t, services, "/upload/image-angle-node", origin, nil)
	var (
		wg      sync.WaitGroup
		mu      sync.Mutex
		names   = make(map[string]bool, workers)
		nodeIDs = make([]string, 0, workers)
	)
	for idx := range workers {
		wg.Add(1)
		go func(index int) {
			defer wg.Done()
			body := validImageAngleUploadBody(proj.ID, srcNode.Node.ID, srcAsset.ID, provider.ID)
			body["x"] = 240.0 + float64(index)*10
			encoded, err := json.Marshal(body)
			if err != nil {
				t.Errorf("worker %d marshal: %v", index, err)
				return
			}
			request, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(encoded))
			if err != nil {
				t.Errorf("worker %d new request: %v", index, err)
				return
			}
			request.Header.Set("Origin", origin)
			request.Header.Set("Content-Type", "application/json")
			response, err := http.DefaultClient.Do(request)
			if err != nil {
				t.Errorf("worker %d do request: %v", index, err)
				return
			}
			payload, readErr := io.ReadAll(response.Body)
			response.Body.Close()
			if readErr != nil {
				t.Errorf("worker %d read body: %v", index, readErr)
				return
			}
			if response.StatusCode != http.StatusOK {
				t.Errorf("worker %d status = %d, body = %s", index, response.StatusCode, payload)
				return
			}
			var result project.CreateDerivedImageNodeResult
			if err := json.Unmarshal(payload, &result); err != nil {
				t.Errorf("worker %d unmarshal: %v", index, err)
				return
			}
			mu.Lock()
			names[result.Node.Node.Name] = true
			nodeIDs = append(nodeIDs, result.Node.Node.ID)
			mu.Unlock()
		}(idx)
	}
	wg.Wait()
	if len(nodeIDs) != workers || len(names) != workers {
		t.Fatalf("concurrent angle uploads produced %d nodes and %d distinct names: %v", len(nodeIDs), len(names), names)
	}
	expectedNames := map[string]bool{
		"主角正面 Angle":   true,
		"主角正面 Angle 2": true,
		"主角正面 Angle 3": true,
		"主角正面 Angle 4": true,
	}
	if !reflect.DeepEqual(names, expectedNames) {
		t.Fatalf("concurrent angle names = %v, want %v", names, expectedNames)
	}
	if got := fake.Count("/v1/images/edits"); got != workers {
		t.Fatalf("concurrent /v1/images/edits count = %d, want %d", got, workers)
	}
	if got := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM node_references WHERE source_node_id=?", srcNode.Node.ID); got != workers {
		t.Fatalf("outgoing references = %d, want %d", got, workers)
	}
	if got := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM asset_derivations WHERE operation=?", node.DerivationOpImageAngle); got != workers {
		t.Fatalf("angle derivations = %d, want %d", got, workers)
	}
	if got := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM generation_tasks WHERE project_id=?", proj.ID); got != 0 {
		t.Fatalf("concurrent angle uploads created %d generation_tasks rows", got)
	}
	createdSet := make(map[string]bool, workers)
	for _, nodeID := range nodeIDs {
		createdSet[nodeID] = true
		nodeRecord := must(services.Nodes.GetNode(ctx, nodeID))(t)
		if nodeRecord.Media == nil || !nodeRecord.Media.HasDerivation || nodeRecord.Media.HasMetadata {
			t.Fatalf("node %s media flags invalid: %#v", nodeID, nodeRecord.Media)
		}
		derivation := must(services.Assets.GetAssetDerivation(ctx, nodeRecord.CurrentAssetID))(t)
		if derivation == nil || len(derivation.Inputs) != 1 || derivation.Inputs[0].InputAssetID != srcAsset.ID {
			t.Fatalf("node %s derivation = %#v", nodeID, derivation)
		}
	}

	undoIDs := make(map[string]bool, workers)
	for range workers {
		undone := must(services.Undo.Undo(ctx, proj.ID))(t)
		if !undone.Applied || undone.Kind != undo.KindCreateNode || undone.NoticeCode != "" {
			t.Fatalf("undo = %#v", undone)
		}
		state := must(services.Undo.State(ctx, proj.ID))(t)
		if state.Depth != workers-len(undoIDs)-1 {
			t.Fatalf("undo depth = %d after %d undos", state.Depth, len(undoIDs)+1)
		}
		// 按当前画布确定本步移除的节点，不依赖 UndoResult 的节点字段
		canvas := must(services.Projects.GetCanvas(ctx, proj.ID))(t)
		remaining := make(map[string]bool, len(canvas.Nodes))
		for _, item := range canvas.Nodes {
			remaining[item.Node.ID] = true
		}
		for nodeID := range createdSet {
			if !remaining[nodeID] && !undoIDs[nodeID] {
				undoIDs[nodeID] = true
				break
			}
		}
	}
	if !reflect.DeepEqual(undoIDs, createdSet) {
		t.Fatalf("undone ids = %v, want %v", undoIDs, createdSet)
	}
	canvas := must(services.Projects.GetCanvas(ctx, proj.ID))(t)
	if len(canvas.Nodes) != 1 || canvas.Nodes[0].Node.ID != srcNode.Node.ID {
		t.Fatalf("canvas after undo = %#v", canvas.Nodes)
	}
	if got := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM node_references WHERE source_node_id=?", srcNode.Node.ID); got != 0 {
		t.Fatalf("outgoing references after undo = %d", got)
	}
	if st := must(services.Undo.State(ctx, proj.ID))(t); st.CanUndo || !st.CanRedo {
		t.Fatalf("undo state after undoall = %#v", st)
	}

	for range workers {
		redone := must(services.Undo.Redo(ctx, proj.ID))(t)
		if !redone.Applied || redone.Kind != undo.KindCreateNode || redone.NoticeCode != "" {
			t.Fatalf("redo = %#v", redone)
		}
	}
	canvas = must(services.Projects.GetCanvas(ctx, proj.ID))(t)
	if len(canvas.Nodes) != 1+workers {
		t.Fatalf("canvas after redo has %d nodes, want %d", len(canvas.Nodes), 1+workers)
	}
	restoredIDs := make(map[string]bool, workers)
	restoredNames := make(map[string]bool, workers)
	for _, item := range canvas.Nodes {
		if item.Node.ID != srcNode.Node.ID {
			restoredIDs[item.Node.ID] = true
			restoredNames[item.Node.Name] = true
		}
	}
	if !reflect.DeepEqual(restoredIDs, createdSet) {
		t.Fatalf("restored ids = %v, want %v", restoredIDs, createdSet)
	}
	if !reflect.DeepEqual(restoredNames, expectedNames) {
		t.Fatalf("restored names = %v, want %v", restoredNames, expectedNames)
	}
	if got := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM node_references WHERE source_node_id=?", srcNode.Node.ID); got != workers {
		t.Fatalf("outgoing references after redo = %d, want %d", got, workers)
	}
	if st := must(services.Undo.State(ctx, proj.ID))(t); !st.CanUndo || st.CanRedo {
		t.Fatalf("undo state after redoall = %#v", st)
	}
}

type interruptedResponseWriter struct {
	header http.Header
	status int
	writes int
}

func (writer *interruptedResponseWriter) Header() http.Header { return writer.header }

func (writer *interruptedResponseWriter) WriteHeader(status int) { writer.status = status }

func (writer *interruptedResponseWriter) Write([]byte) (int, error) {
	writer.writes++
	return 0, errors.New("response stream interrupted")
}

func TestImageAngleUploadCancellationAndResponseInterruptionBoundaries(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	fake := testkit.NewMiniMaxFakeServer(t)
	provider := createMediaProviderAtURL(t, services, "MiniMax 取消边界", fake.URL())
	proj := must(services.Projects.CreateProject(ctx, "角度取消边界"))(t)
	srcAsset := mustImportPNG(t, services, proj.ID, "cancel-src.png", 10, 8, 50)
	srcNode := must(services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, srcAsset.ID, 0, 0))(t)
	must(services.Nodes.RenameNode(ctx, srcNode.Node.ID, "主角正面"))(t)
	srcBefore := must(services.Nodes.GetNode(ctx, srcNode.Node.ID))(t)
	output := testkit.PNG(8, 6)
	body := encodeImageAngleUploadBody(t, validImageAngleUploadBody(proj.ID, srcNode.Node.ID, srcAsset.ID, provider.ID))
	handler := newMediaUploadHandler(services.Assets, services.Nodes, services.Projects, services.Undo, services.Catalog)

	resetFake := func() {
		fake.ClearFault("/v1/images/edits")
		fake.ClearFault("/media/out.png")
		fake.SetUseDownloadURL(false)
		fake.SetMediaBytes(output, nil, nil)
		fake.ResetRequests()
	}
	newRequest := func(reqCtx context.Context) *http.Request {
		request := httptest.NewRequestWithContext(reqCtx, http.MethodPost, "/upload/image-angle-node", bytes.NewReader(body))
		request.Header.Set("Content-Type", "application/json")
		return request
	}
	assertClean := func(t *testing.T, dbBefore map[string]string, filesBefore []string, label string) {
		t.Helper()
		if after := snapshotDB(t, services.Store); !reflect.DeepEqual(dbBefore, after) {
			t.Fatalf("%s: DB changed", label)
		}
		if after := managedFiles(t, services.Media.Root()); !reflect.DeepEqual(filesBefore, after) {
			t.Fatalf("%s: managed files changed: before=%v after=%v", label, filesBefore, after)
		}
		if st := must(services.Undo.State(ctx, proj.ID))(t); st.CanUndo || st.CanRedo {
			t.Fatalf("%s: undo state changed: %#v", label, st)
		}
		if got := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM generation_tasks WHERE project_id=?", proj.ID); got != 0 {
			t.Fatalf("%s: created %d generation_tasks rows", label, got)
		}
	}

	// 1. 远端提交阻塞期间取消：上游请求随 ctx 取消，零落盘零撤销残留
	resetFake()
	fake.SetFault("/v1/images/edits", testkit.MiniMaxFault{
		Status: http.StatusOK, Body: `{"data":[]}`, Delay: 5 * time.Second,
	})
	dbBefore := snapshotDB(t, services.Store)
	filesBefore := managedFiles(t, services.Media.Root())
	cancelCtx, cancel := context.WithCancel(context.Background())
	recorder := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		handler.ServeHTTP(recorder, newRequest(cancelCtx))
		close(done)
	}()
	testkit.Eventually(t, 3*time.Second, "image angle submit reaches fake server", func() bool {
		return fake.Count("/v1/images/edits") >= 1
	})
	started := time.Now()
	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("handler did not return after canceling submit")
	}
	if elapsed := time.Since(started); elapsed > 2*time.Second {
		t.Fatalf("submit cancellation took %v, upstream request was not canceled", elapsed)
	}
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("submit canceled status = %d, body = %s", recorder.Code, recorder.Body.String())
	}
	if decoded := decodeAppErrorPayload(t, recorder.Body.Bytes()); decoded.Code != "canceled" {
		t.Fatalf("submit canceled code = %q", decoded.Code)
	}
	fake.ClearFault("/v1/images/edits")
	assertClean(t, dbBefore, filesBefore, "submit cancellation")

	// 2. URL 输出下载阻塞期间取消
	resetFake()
	fake.SetUseDownloadURL(true)
	fake.SetFault("/media/out.png", testkit.MiniMaxFault{
		Status: http.StatusOK, ContentType: "image/png", Body: string(output), Delay: 5 * time.Second,
	})
	dbBefore = snapshotDB(t, services.Store)
	filesBefore = managedFiles(t, services.Media.Root())
	cancelCtx, cancel = context.WithCancel(context.Background())
	recorder = httptest.NewRecorder()
	done = make(chan struct{})
	go func() {
		handler.ServeHTTP(recorder, newRequest(cancelCtx))
		close(done)
	}()
	testkit.Eventually(t, 3*time.Second, "image angle download reaches fake server", func() bool {
		return fake.Count("/media/out.png") >= 1
	})
	started = time.Now()
	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("handler did not return after canceling download")
	}
	if elapsed := time.Since(started); elapsed > 2*time.Second {
		t.Fatalf("download cancellation took %v, download request was not canceled", elapsed)
	}
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("download canceled status = %d, body = %s", recorder.Code, recorder.Body.String())
	}
	if decoded := decodeAppErrorPayload(t, recorder.Body.Bytes()); decoded.Code != "canceled" {
		t.Fatalf("download canceled code = %q", decoded.Code)
	}
	fake.ClearFault("/v1/images/edits")
	fake.ClearFault("/media/out.png")
	assertClean(t, dbBefore, filesBefore, "download cancellation")

	// 3. 请求截止时间到达映射 request_timeout
	resetFake()
	fake.SetFault("/v1/images/edits", testkit.MiniMaxFault{
		Status: http.StatusOK, Body: `{"data":[]}`, Delay: 2 * time.Second,
	})
	dbBefore = snapshotDB(t, services.Store)
	filesBefore = managedFiles(t, services.Media.Root())
	timeoutCtx, cancelTimeout := context.WithTimeout(context.Background(), 150*time.Millisecond)
	recorder = httptest.NewRecorder()
	started = time.Now()
	handler.ServeHTTP(recorder, newRequest(timeoutCtx))
	elapsed := time.Since(started)
	cancelTimeout()
	if elapsed > 1500*time.Millisecond {
		t.Fatalf("deadline timeout request took %v, context deadline not propagated", elapsed)
	}
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("deadline status = %d, body = %s", recorder.Code, recorder.Body.String())
	}
	if decoded := decodeAppErrorPayload(t, recorder.Body.Bytes()); decoded.Code != "request_timeout" {
		t.Fatalf("deadline code = %q, want request_timeout", decoded.Code)
	}
	fake.ClearFault("/v1/images/edits")
	assertClean(t, dbBefore, filesBefore, "deadline timeout")

	// 4. 事务提交后响应写出失败：已提交节点/连线/素材/撤销栈保持一致且可往返撤销重做
	resetFake()
	writer := &interruptedResponseWriter{header: http.Header{}}
	handler.ServeHTTP(writer, newRequest(context.Background()))
	if writer.writes == 0 {
		t.Fatal("response writer was never written; interruption not exercised")
	}
	if got := fake.Count("/v1/images/edits"); got != 1 {
		t.Fatalf("post-commit /v1/images/edits count = %d, want 1", got)
	}
	if got := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM generation_tasks WHERE project_id=?", proj.ID); got != 0 {
		t.Fatalf("post-commit upload created %d generation_tasks rows", got)
	}
	canvas := must(services.Projects.GetCanvas(ctx, proj.ID))(t)
	var created project.CanvasNode
	for _, item := range canvas.Nodes {
		if item.Node.Name == "主角正面 Angle" {
			created = item
		}
	}
	if created.Node.ID == "" {
		t.Fatalf("post-commit canvas node missing: %#v", canvas.Nodes)
	}
	full := must(services.Nodes.GetNode(ctx, created.Node.ID))(t)
	if full.Media == nil || full.Media.HasMetadata || !full.Media.HasDerivation ||
		full.Media.MIMEType != "image/png" || full.Media.Name != "主角正面-angle.png" ||
		full.Media.Width != 8 || full.Media.Height != 6 || full.Name != "主角正面 Angle" ||
		!full.NameIsAuto || full.Config == nil || len(full.Config.References) != 1 ||
		full.Config.References[0].SourceNodeID != srcNode.Node.ID {
		t.Fatalf("post-commit full node = %#v", full)
	}
	derivation := must(services.Assets.GetAssetDerivation(ctx, full.CurrentAssetID))(t)
	if derivation == nil || len(derivation.Inputs) != 1 || derivation.Inputs[0].InputAssetID != srcAsset.ID {
		t.Fatalf("post-commit derivation = %#v", derivation)
	}
	if !reflect.DeepEqual(srcBefore, must(services.Nodes.GetNode(ctx, srcNode.Node.ID))(t)) {
		t.Fatal("post-commit angle upload mutated source node")
	}
	if got := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM node_references WHERE target_node_id=?", full.ID); got != 1 {
		t.Fatalf("post-commit reference edges = %d, want 1", got)
	}
	if full.Media.MediaURL == "" {
		t.Fatal("post-commit media url missing")
	}
	if fetched := fetchMediaBytes(t, full.Media.MediaURL); !bytes.Equal(fetched, output) {
		t.Fatal("post-commit media bytes mismatch")
	}
	slotID := full.Config.References[0].ID
	if st := must(services.Undo.State(ctx, proj.ID))(t); !st.CanUndo || st.CanRedo {
		t.Fatalf("post-commit undo state = %#v", st)
	}
	undone := must(services.Undo.Undo(ctx, proj.ID))(t)
	if !undone.Applied || undone.Kind != undo.KindCreateNode || undone.NoticeCode != "" {
		t.Fatalf("post-commit undo = %#v", undone)
	}
	if _, err := services.Nodes.GetNode(ctx, full.ID); err == nil {
		t.Fatal("post-commit node survived undo")
	}
	if got := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM node_references WHERE target_node_id=?", full.ID); got != 0 {
		t.Fatalf("post-commit edge survived undo: %d", got)
	}
	redone := must(services.Undo.Redo(ctx, proj.ID))(t)
	if !redone.Applied || redone.Kind != undo.KindCreateNode || redone.TargetNodeID != full.ID || redone.NoticeCode != "" {
		t.Fatalf("post-commit redo = %#v", redone)
	}
	restored := must(services.Nodes.GetNode(ctx, full.ID))(t)
	if restored.Name != full.Name || restored.CurrentAssetID != full.CurrentAssetID ||
		restored.Config == nil || len(restored.Config.References) != 1 ||
		restored.Config.References[0].ID != slotID ||
		restored.Config.References[0].SourceNodeID != srcNode.Node.ID {
		t.Fatalf("post-commit restored node = %#v, want slot %s", restored, slotID)
	}
	if got := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM node_references WHERE target_node_id=?", full.ID); got != 1 {
		t.Fatalf("post-commit restored reference edges = %d, want 1", got)
	}
}
