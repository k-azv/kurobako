package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
)

func uploadEndpoint(t *testing.T, services *appServices, path, origin string, params map[string]string) string {
	t.Helper()
	parsed, err := url.Parse(services.media.UploadURL(origin))
	if err != nil {
		t.Fatal(err)
	}
	parsed.Path = path
	query := parsed.Query()
	for key, value := range params {
		query.Set(key, value)
	}
	parsed.RawQuery = query.Encode()
	return parsed.String()
}

func doMediaUpload(t *testing.T, method, endpoint, origin, contentType string, body []byte) (int, http.Header, []byte) {
	t.Helper()
	request, err := http.NewRequest(method, endpoint, bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	if origin != "" {
		request.Header.Set("Origin", origin)
	}
	if contentType != "" {
		request.Header.Set("Content-Type", contentType)
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	payload, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	return response.StatusCode, response.Header, payload
}

func TestMediaUploadHandlerCanvasNodeRoute(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	origin := "http://localhost:5173"
	projectRecord, err := services.projects.CreateProject(ctx, "上传画布")
	if err != nil {
		t.Fatal(err)
	}
	pngData := testkit.PNG(7, 3)
	endpoint := uploadEndpoint(t, services, "/upload/canvas-node", origin, map[string]string{
		"project_id": projectRecord.ID, "name": "上传照片.png", "x": "12.5", "y": "-3",
	})
	status, _, body := doMediaUpload(t, http.MethodPost, endpoint, origin, "image/png", pngData)
	if status != http.StatusOK {
		t.Fatalf("status = %d, body = %s", status, body)
	}
	var value project.CanvasNode
	if err := json.Unmarshal(body, &value); err != nil {
		t.Fatal(err)
	}
	if value.X != 12.5 || value.Y != -3 || value.ZIndex != 1 || value.Node.Type != "image" ||
		value.Node.Name != "上传照片" || value.Node.CurrentAssetID == "" ||
		value.Node.Media == nil || value.Node.Media.Width != 7 || value.Node.Media.Height != 3 {
		t.Fatalf("canvas node = %#v", value)
	}
	response, err := http.Get(value.Node.Media.MediaURL)
	if err != nil {
		t.Fatal(err)
	}
	fetched, err := io.ReadAll(response.Body)
	response.Body.Close()
	if err != nil || response.StatusCode != http.StatusOK || !bytes.Equal(fetched, pngData) {
		t.Fatalf("media fetch status=%d err=%v", response.StatusCode, err)
	}
	canvas, err := services.projects.GetCanvas(ctx, projectRecord.ID)
	if err != nil || len(canvas.Nodes) != 1 || canvas.Nodes[0].Node.ID != value.Node.ID ||
		canvas.Nodes[0].X != 12.5 || canvas.Nodes[0].Y != -3 || canvas.Nodes[0].ZIndex != 1 {
		t.Fatalf("canvas = %#v, err=%v", canvas, err)
	}
	if files := managedFiles(t, services.media.Root()); len(files) != 1 {
		t.Fatalf("managed files = %v", files)
	}
}

func TestMediaUploadHandlerNodeMediaRoutes(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	origin := "http://localhost:5173"
	projectRecord, err := services.projects.CreateProject(ctx, "上传节点")
	if err != nil {
		t.Fatal(err)
	}
	emptyNode, err := services.nodes.CreateNode(ctx, projectRecord.ID, "image")
	if err != nil {
		t.Fatal(err)
	}

	fillEndpoint := uploadEndpoint(t, services, "/upload/node-fill-empty", origin, map[string]string{
		"node_id": emptyNode.ID, "name": "填充.png",
	})
	status, _, body := doMediaUpload(t, http.MethodPost, fillEndpoint, origin, "image/png", testkit.PNG(5, 4))
	if status != http.StatusOK {
		t.Fatalf("fill status = %d, body = %s", status, body)
	}
	var filled node.Node
	if err := json.Unmarshal(body, &filled); err != nil {
		t.Fatal(err)
	}
	if filled.CurrentAssetID == "" || filled.Name != "填充" || !filled.TypeLocked ||
		filled.Media == nil || filled.Media.Width != 5 {
		t.Fatalf("filled node = %#v", filled)
	}

	replaceEndpoint := uploadEndpoint(t, services, "/upload/node-replace", origin, map[string]string{
		"node_id": emptyNode.ID, "name": "替换.png",
	})
	status, _, body = doMediaUpload(t, http.MethodPost, replaceEndpoint, origin, "image/png", testkit.PNG(3, 6))
	if status != http.StatusOK {
		t.Fatalf("replace status = %d, body = %s", status, body)
	}
	var replaced node.ImportNodeMediaResult
	if err := json.Unmarshal(body, &replaced); err != nil {
		t.Fatal(err)
	}
	if replaced.PreviousAssetID != filled.CurrentAssetID ||
		replaced.Node.CurrentAssetID == filled.CurrentAssetID ||
		replaced.Node.Media == nil || replaced.Node.Media.Width != 3 || replaced.Node.Name != "填充" {
		t.Fatalf("replaced = %#v", replaced)
	}

	legacyEndpoint := uploadEndpoint(t, services, "/upload", origin, map[string]string{
		"project_id": projectRecord.ID, "name": "旧入口.png",
	})
	status, _, body = doMediaUpload(t, http.MethodPost, legacyEndpoint, origin, "image/png", testkit.PNG(3, 3))
	if status != http.StatusOK {
		t.Fatalf("legacy status = %d, body = %s", status, body)
	}
	var imported asset.Asset
	if err := json.Unmarshal(body, &imported); err != nil {
		t.Fatal(err)
	}
	if imported.Kind != "image" || imported.Width != 3 || imported.ProjectID != projectRecord.ID {
		t.Fatalf("legacy import = %#v", imported)
	}
	if files := managedFiles(t, services.media.Root()); len(files) != 3 {
		t.Fatalf("managed files = %v", files)
	}
}

func TestMediaUploadHandlerRejectsUntrustedRequests(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	origin := "http://localhost:5173"
	projectRecord, err := services.projects.CreateProject(ctx, "拒绝上传")
	if err != nil {
		t.Fatal(err)
	}
	canvasParams := map[string]string{
		"project_id": projectRecord.ID, "name": "拒绝.png", "x": "0", "y": "0",
	}
	canvasEndpoint := uploadEndpoint(t, services, "/upload/canvas-node", origin, canvasParams)

	for _, tc := range []struct {
		name     string
		endpoint string
		method   string
		origin   string
		body     []byte
		status   int
	}{
		{"bad token", strings.Replace(canvasEndpoint, "token=", "token=invalid", 1),
			http.MethodPost, origin, testkit.PNG(2, 2), http.StatusUnauthorized},
		{"bad origin", canvasEndpoint, http.MethodPost, "https://example.com",
			testkit.PNG(2, 2), http.StatusForbidden},
		{"get method", canvasEndpoint, http.MethodGet, origin, nil, http.StatusMethodNotAllowed},
		{"unknown route", uploadEndpoint(t, services, "/upload/unknown", origin, nil),
			http.MethodPost, origin, testkit.PNG(2, 2), http.StatusNotFound},
		{"missing project", uploadEndpoint(t, services, "/upload/canvas-node", origin,
			map[string]string{"name": "无项目.png", "x": "0", "y": "0"}),
			http.MethodPost, origin, testkit.PNG(2, 2), http.StatusBadRequest},
		{"missing x", uploadEndpoint(t, services, "/upload/canvas-node", origin,
			map[string]string{"project_id": projectRecord.ID, "y": "0"}),
			http.MethodPost, origin, testkit.PNG(2, 2), http.StatusBadRequest},
		{"nan x", uploadEndpoint(t, services, "/upload/canvas-node", origin,
			map[string]string{"project_id": projectRecord.ID, "x": "NaN", "y": "0"}),
			http.MethodPost, origin, testkit.PNG(2, 2), http.StatusBadRequest},
		{"infinite y", uploadEndpoint(t, services, "/upload/canvas-node", origin,
			map[string]string{"project_id": projectRecord.ID, "x": "1", "y": "Inf"}),
			http.MethodPost, origin, testkit.PNG(2, 2), http.StatusBadRequest},
		{"corrupt media", canvasEndpoint, http.MethodPost, origin, []byte("not an image"), http.StatusBadRequest},
		{"missing fill node", uploadEndpoint(t, services, "/upload/node-fill-empty", origin, nil),
			http.MethodPost, origin, testkit.PNG(2, 2), http.StatusBadRequest},
		{"missing replace node", uploadEndpoint(t, services, "/upload/node-replace", origin, nil),
			http.MethodPost, origin, testkit.PNG(2, 2), http.StatusBadRequest},
	} {
		status, _, body := doMediaUpload(t, tc.method, tc.endpoint, tc.origin, "image/png", tc.body)
		if status != tc.status {
			t.Fatalf("%s status = %d, want %d, body = %s", tc.name, status, tc.status, body)
		}
	}
	if files := managedFiles(t, services.media.Root()); len(files) != 0 {
		t.Fatalf("rejected uploads left media files: %v", files)
	}
	if testkit.RowCount(t, services.store, "SELECT COUNT(*) FROM nodes") != 0 ||
		testkit.RowCount(t, services.store, "SELECT COUNT(*) FROM project_assets") != 0 ||
		testkit.RowCount(t, services.store, "SELECT COUNT(*) FROM blobs") != 0 {
		t.Fatal("rejected uploads left database residue")
	}
}

func TestMediaUploadHandlerNodeFillEmptyRecordsUndoAndRestoresEmpty(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	origin := "http://localhost:5173"
	projAPI := projectsAPI{service: services.projects, undo: services.undo}
	proj, err := projAPI.CreateProject(ctx, "上传首填撤销")
	if err != nil {
		t.Fatal(err)
	}
	created, err := projAPI.CreateCanvasNode(ctx, proj.ID, "image", 10, 20)
	if err != nil {
		t.Fatal(err)
	}
	endpoint := uploadEndpoint(t, services, "/upload/node-fill-empty", origin, map[string]string{
		"node_id": created.Node.ID, "name": "上传填充.png",
	})
	status, _, body := doMediaUpload(t, http.MethodPost, endpoint, origin, "image/png", testkit.PNG(5, 4))
	if status != http.StatusOK {
		t.Fatalf("fill status = %d, body = %s", status, body)
	}
	var filled node.Node
	if err := json.Unmarshal(body, &filled); err != nil {
		t.Fatal(err)
	}
	if filled.CurrentAssetID == "" || filled.Name != "上传填充" || !filled.TypeLocked || !filled.NameIsAuto {
		t.Fatalf("filled = %#v", filled)
	}
	st, err := services.undo.State(ctx, proj.ID)
	if err != nil || st.Depth != 2 || st.NextKind != undo.KindNodeContent {
		t.Fatalf("state after upload fill = %#v, err=%v", st, err)
	}
	res, err := services.undo.Undo(ctx, proj.ID)
	if err != nil || !res.Applied || res.Kind != undo.KindNodeContent ||
		res.TargetNodeID != created.Node.ID || res.OpensConfig {
		t.Fatalf("undo upload fill = %#v, err=%v", res, err)
	}
	restored, err := services.nodes.GetNode(ctx, created.Node.ID)
	if err != nil || restored.CurrentAssetID != "" || restored.TypeLocked ||
		restored.Name != created.Node.Name || !restored.NameIsAuto {
		t.Fatalf("restored after upload fill undo = %#v, err=%v", restored, err)
	}
	canvas, err := services.projects.GetCanvas(ctx, proj.ID)
	if err != nil || len(canvas.Nodes) != 1 || canvas.Nodes[0].Node.ID != created.Node.ID {
		t.Fatalf("canvas after first upload undo = %#v, err=%v", canvas, err)
	}
	deleteRes, err := services.undo.Undo(ctx, proj.ID)
	if err != nil || !deleteRes.Applied || deleteRes.Kind != undo.KindCreateNode {
		t.Fatalf("second undo = %#v, err=%v", deleteRes, err)
	}
	if canvas, err := services.projects.GetCanvas(ctx, proj.ID); err != nil || len(canvas.Nodes) != 0 {
		t.Fatalf("canvas after second upload undo = %#v, err=%v", canvas, err)
	}
}

func TestMediaUploadHandlerPendingRoute(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	origin := "http://localhost:5173"
	projectRecord, err := services.projects.CreateProject(ctx, "pending 上传")
	if err != nil {
		t.Fatal(err)
	}

	// 缺少 asset_id 返回 400
	missingEndpoint := uploadEndpoint(t, services, "/upload/pending", origin, nil)
	if status, _, _ := doMediaUpload(t, http.MethodPost, missingEndpoint, origin, "image/png", testkit.PNG(2, 2)); status != http.StatusBadRequest {
		t.Fatalf("missing asset_id status = %d, want 400", status)
	}

	// 正常完成 pending 上传
	pending, err := services.assets.BeginPendingUpload(ctx, projectRecord.ID, "image", "占位图.png")
	if err != nil {
		t.Fatal(err)
	}
	pngData := testkit.PNG(6, 4)
	completeEndpoint := uploadEndpoint(t, services, "/upload/pending", origin, map[string]string{
		"asset_id": pending.ID, "name": "完成图.png",
	})
	status, _, body := doMediaUpload(t, http.MethodPost, completeEndpoint, origin, "image/png", pngData)
	if status != http.StatusOK {
		t.Fatalf("pending complete status = %d, body = %s", status, body)
	}
	var ready asset.Asset
	if err := json.Unmarshal(body, &ready); err != nil {
		t.Fatal(err)
	}
	if ready.ID != pending.ID || ready.Status != asset.StatusReady || ready.BlobID == "" || ready.Width != 6 || ready.Height != 4 {
		t.Fatalf("ready asset = %#v", ready)
	}
	if files := managedFiles(t, services.media.Root()); len(files) != 1 {
		t.Fatalf("managed files = %v", files)
	}

	// 损坏载荷导致 pending 转为 failed 且不遗留受管文件
	broken, err := services.assets.BeginPendingUpload(ctx, projectRecord.ID, "image", "坏图.png")
	if err != nil {
		t.Fatal(err)
	}
	brokenEndpoint := uploadEndpoint(t, services, "/upload/pending", origin, map[string]string{
		"asset_id": broken.ID, "name": "坏图.png",
	})
	status, _, _ = doMediaUpload(t, http.MethodPost, brokenEndpoint, origin, "image/png", []byte("corrupt"))
	if status != http.StatusBadRequest {
		t.Fatalf("corrupt pending status = %d, want 400", status)
	}
	failed, err := services.assets.GetAsset(ctx, broken.ID)
	if err != nil || failed.Status != asset.StatusFailed || failed.BlobID != "" {
		t.Fatalf("failed asset = %#v, err=%v", failed, err)
	}
	if files := managedFiles(t, services.media.Root()); len(files) != 1 {
		t.Fatalf("managed files after corrupt pending = %v", files)
	}
}

type failingBlobHolderChecker struct {
	mu  sync.Mutex
	err error
}

func (c *failingBlobHolderChecker) BlobHolders(context.Context, string) ([]asset.BlobHolder, error) {
	c.mu.Lock()
	err := c.err
	c.mu.Unlock()
	return nil, err
}

func (c *failingBlobHolderChecker) clear() {
	c.mu.Lock()
	c.err = nil
	c.mu.Unlock()
}

func TestBindingsDeleteProjectClearsUndoEvenWhenReclaimFailsAndRoutesFirstFill(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	projAPI := projectsAPI{service: services.projects, undo: services.undo}
	nodeAPI := nodesAPI{service: services.nodes, undo: services.undo}

	// 1. 空节点首填经绑定路由进入撤销栈，压入 node_content 并可撤销恢复为空节点
	proj, err := projAPI.CreateProject(ctx, "统一首填与删项清栈")
	if err != nil {
		t.Fatal(err)
	}
	emptyNode, err := projAPI.CreateCanvasNode(ctx, proj.ID, "image", 10, 20)
	if err != nil {
		t.Fatal(err)
	}
	imgAsset, err := services.assets.ImportImageFile(ctx, proj.ID, testkit.WritePNG(t, "", "first.png", 4, 4))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := nodeAPI.FillEmptyNodeFromAsset(ctx, emptyNode.Node.ID, imgAsset.ID); err != nil {
		t.Fatal(err)
	}
	st, err := services.undo.State(ctx, proj.ID)
	if err != nil || st.Depth != 2 || st.NextKind != undo.KindNodeContent {
		t.Fatalf("FillEmptyNodeFromAsset state = %#v, err=%v", st, err)
	}
	undoRes, err := services.undo.Undo(ctx, proj.ID)
	if err != nil || !undoRes.Applied || undoRes.Kind != undo.KindNodeContent ||
		undoRes.State.Depth != 1 || undoRes.State.NextKind != undo.KindCreateNode {
		t.Fatalf("undo FillEmptyNodeFromAsset = %#v, err=%v", undoRes, err)
	}
	restored, err := nodeAPI.GetNode(ctx, emptyNode.Node.ID)
	if err != nil || restored.CurrentAssetID != "" || restored.TypeLocked || restored.Name != emptyNode.Node.Name {
		t.Fatalf("restored empty node = %#v, err=%v", restored, err)
	}

	// 2. DeleteProject 数据库事务提交后即便 Blob 回收失败，也必须清空项目撤销栈并注销活跃 pending
	pending, err := services.assets.BeginPendingUpload(ctx, proj.ID, "image", "orphan.png")
	if err != nil {
		t.Fatal(err)
	}
	sentinel := errors.New("reclaim failed sentinel")
	checker := &failingBlobHolderChecker{err: sentinel}
	services.assets.RegisterBlobHolderChecker(checker)
	delErr := projAPI.DeleteProject(ctx, proj.ID)
	if !errors.Is(delErr, sentinel) || !errors.Is(delErr, project.ErrProjectReclaimFailed) {
		t.Fatalf("DeleteProject err = %v, want wrapped sentinel + ErrProjectReclaimFailed", delErr)
	}
	afterClear, err := services.undo.State(ctx, proj.ID)
	if err != nil || afterClear.CanUndo || afterClear.Depth != 0 {
		t.Fatalf("undo stack leaked after committed DeleteProject: %#v, err=%v", afterClear, err)
	}
	checker.clear()
	if err := services.assets.CleanupIncompleteArchives(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := services.assets.GetAsset(ctx, pending.ID); !errors.Is(err, asset.ErrAssetNotFound) {
		t.Fatalf("pending upload survived DeleteProject: err=%v", err)
	}

	// 3. 并发重复 POST /upload/pending 仅一个成功（200），重复请求返回 409 Conflict
	proj2, err := projAPI.CreateProject(ctx, "并发 pending HTTP")
	if err != nil {
		t.Fatal(err)
	}
	pending2, err := services.assets.BeginPendingUpload(ctx, proj2.ID, "image", "http-race.png")
	if err != nil {
		t.Fatal(err)
	}
	origin := "http://localhost:5173"
	endpoint := uploadEndpoint(t, services, "/upload/pending", origin, map[string]string{
		"asset_id": pending2.ID, "name": "http-race.png",
	})
	pngData := testkit.PNG(6, 4)
	pr, pw := io.Pipe()
	started := make(chan struct{})
	var (
		firstStatus int
		wg          sync.WaitGroup
	)
	wg.Add(1)
	go func() {
		defer wg.Done()
		req, err := http.NewRequest(http.MethodPost, endpoint, pr)
		if err != nil {
			return
		}
		req.Header.Set("Origin", origin)
		req.Header.Set("Content-Type", "image/png")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			return
		}
		defer resp.Body.Close()
		_, _ = io.ReadAll(resp.Body)
		firstStatus = resp.StatusCode
	}()
	go func() {
		_, _ = pw.Write(pngData[:8])
		close(started)
	}()
	<-started
	// 等待服务端真正进入 CompletePendingUpload 并创建临时归档文件（此时已认领上传权）后再发重复 POST
	testkit.Eventually(t, 0, "first pending upload creates temp archive", func() bool {
		entries, err := os.ReadDir(services.media.Root())
		if err != nil {
			return false
		}
		for _, entry := range entries {
			if strings.HasPrefix(entry.Name(), "import-") && strings.HasSuffix(entry.Name(), ".tmp") {
				return true
			}
		}
		return false
	})
	secondStatus, _, secondBody := doMediaUpload(t, http.MethodPost, endpoint, origin, "image/png", []byte("corrupt"))
	_, _ = pw.Write(pngData[8:])
	_ = pw.Close()
	wg.Wait()
	if firstStatus != http.StatusOK || secondStatus != http.StatusConflict {
		t.Fatalf("concurrent /upload/pending statuses = (%d, %d), want (200, 409)", firstStatus, secondStatus)
	}
	if !strings.HasPrefix(string(secondBody), platform.AppErrorPrefix) ||
		!strings.Contains(string(secondBody), `"code":"upload_in_progress"`) {
		t.Fatalf("conflicting pending body = %s", secondBody)
	}
}

type failingProjectChecker struct{ err error }

func (checker failingProjectChecker) ProjectExists(context.Context, string) (bool, error) {
	return false, checker.err
}

func TestUploadHandlerStructuredErrorsAndBindingWireProtocol(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	origin := "http://localhost:5173"
	projectRecord, err := services.projects.CreateProject(ctx, "错误协议")
	if err != nil {
		t.Fatal(err)
	}
	pngData := testkit.PNG(3, 3)

	assertUploadError := func(name string, path string, params map[string]string, body []byte, wantStatus int) []byte {
		t.Helper()
		endpoint := uploadEndpoint(t, services, path, origin, params)
		status, _, payload := doMediaUpload(t, http.MethodPost, endpoint, origin, "image/png", body)
		if status != wantStatus {
			t.Fatalf("%s status = %d, want %d, body = %s", name, status, wantStatus, payload)
		}
		if !strings.HasPrefix(string(payload), platform.AppErrorPrefix) {
			t.Fatalf("%s body is not structured: %s", name, payload)
		}
		return payload
	}

	assertCode := func(name string, payload []byte, wantCode string) {
		t.Helper()
		var decoded struct {
			Code   string            `json:"code"`
			Params map[string]string `json:"params"`
		}
		if err := json.Unmarshal([]byte(strings.TrimPrefix(string(payload), platform.AppErrorPrefix)), &decoded); err != nil {
			t.Fatalf("%s decode error: %v", name, err)
		}
		if decoded.Code != wantCode {
			t.Fatalf("%s code = %q, want %q", name, decoded.Code, wantCode)
		}
	}

	payload := assertUploadError("missing project", "/upload/canvas-node",
		map[string]string{"name": "a.png", "x": "0", "y": "0"}, pngData, http.StatusBadRequest)
	assertCode("missing project", payload, "project_id_required")

	payload = assertUploadError("invalid coordinate", "/upload/canvas-node",
		map[string]string{"project_id": projectRecord.ID, "name": "a.png", "x": "NaN", "y": "0"}, pngData, http.StatusBadRequest)
	assertCode("invalid coordinate", payload, "invalid_canvas_position")

	payload = assertUploadError("missing pending asset", "/upload/pending", nil, pngData, http.StatusBadRequest)
	assertCode("missing pending asset", payload, "asset_id_required")

	payload = assertUploadError("missing fill node", "/upload/node-fill-empty", nil, pngData, http.StatusBadRequest)
	assertCode("missing fill node", payload, "node_id_required")

	payload = assertUploadError("missing replace node", "/upload/node-replace", nil, pngData, http.StatusBadRequest)
	assertCode("missing replace node", payload, "node_id_required")

	payload = assertUploadError("empty media", "/upload", map[string]string{"project_id": projectRecord.ID, "name": "empty.png"}, nil, http.StatusBadRequest)
	assertCode("empty media", payload, "media_empty")

	secret := errors.New("sqlite: disk I/O upload-secret")
	services.assets.RegisterProjectChecker(failingProjectChecker{err: secret})
	payload = assertUploadError("internal failure", "/upload", map[string]string{"project_id": projectRecord.ID, "name": "secret.png"}, pngData, http.StatusBadRequest)
	assertCode("internal failure", payload, "internal_error")
	if strings.Contains(string(payload), "upload-secret") || strings.Contains(string(payload), "sqlite") {
		t.Fatalf("internal failure leaked payload: %s", payload)
	}

	nodeAPI := nodesAPI{service: services.nodes, undo: services.undo}
	_, missingErr := nodeAPI.GetNode(ctx, "missing-node")
	if missingErr == nil || !strings.HasPrefix(missingErr.Error(), platform.AppErrorPrefix) {
		t.Fatalf("binding error = %v", missingErr)
	}
	if appErr, ok := platform.AsAppError(missingErr); !ok || appErr.Code != "node_not_found" {
		t.Fatalf("binding app error = %v", missingErr)
	}
	if !strings.Contains(missingErr.Error(), `"code":"node_not_found"`) {
		t.Fatalf("binding encoded error = %q", missingErr.Error())
	}
}
