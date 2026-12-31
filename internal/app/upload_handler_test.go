package app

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

func uploadEndpoint(t *testing.T, services *Services, path, origin string, params map[string]string) string {
	t.Helper()
	parsed, err := url.Parse(services.Media.UploadURL(origin))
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
	projectRecord := must(services.Projects.CreateProject(ctx, "上传画布"))(t)
	pngData := testkit.PNG(7, 3)
	endpoint := uploadEndpoint(t, services, "/upload/canvas-node", origin, map[string]string{
		"project_id": projectRecord.ID, "name": "上传照片.png", "x": "12.5", "y": "-3",
	})
	status, _, body := doMediaUpload(t, http.MethodPost, endpoint, origin, "image/png", pngData)
	if status != http.StatusOK {
		t.Fatalf("status = %d, body = %s", status, body)
	}
	var value project.CanvasNode
	mustOK(t, json.Unmarshal(body, &value))
	if value.X != 12.5 || value.Y != -3 || value.ZIndex != 1 || value.Node.Type != "image" ||
		value.Node.Name != "上传照片" || value.Node.CurrentAssetID == "" ||
		value.Node.Media == nil || value.Node.Media.Width != 7 || value.Node.Media.Height != 3 {
		t.Fatalf("canvas node = %#v", value)
	}
	response, err := http.Get(value.Node.Media.MediaURL)
	mustOK(t, err)
	fetched, err := io.ReadAll(response.Body)
	response.Body.Close()
	if err != nil || response.StatusCode != http.StatusOK || !bytes.Equal(fetched, pngData) {
		t.Fatalf("media fetch status=%d err=%v", response.StatusCode, err)
	}
	canvas := must(services.Projects.GetCanvas(ctx, projectRecord.ID))(t)
	if len(canvas.Nodes) != 1 || canvas.Nodes[0].Node.ID != value.Node.ID ||
		canvas.Nodes[0].X != 12.5 || canvas.Nodes[0].Y != -3 || canvas.Nodes[0].ZIndex != 1 {
		t.Fatalf("canvas = %#v", canvas)
	}
	if files := managedFiles(t, services.Media.Root()); len(files) != 1 {
		t.Fatalf("managed files = %v", files)
	}
}

func TestMediaUploadHandlerNodeMediaRoutes(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	origin := "http://localhost:5173"
	projectRecord := must(services.Projects.CreateProject(ctx, "上传节点"))(t)
	emptyNode := must(services.Projects.CreateCanvasNode(ctx, projectRecord.ID, "image", 0, 0))(t).Node

	fillEndpoint := uploadEndpoint(t, services, "/upload/node-fill-empty", origin, map[string]string{
		"node_id": emptyNode.ID, "name": "填充.png",
	})
	status, _, body := doMediaUpload(t, http.MethodPost, fillEndpoint, origin, "image/png", testkit.PNG(5, 4))
	if status != http.StatusOK {
		t.Fatalf("fill status = %d, body = %s", status, body)
	}
	var filled node.Node
	mustOK(t, json.Unmarshal(body, &filled))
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
	mustOK(t, json.Unmarshal(body, &replaced))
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
	mustOK(t, json.Unmarshal(body, &imported))
	if imported.Kind != "image" || imported.Width != 3 || imported.ProjectID != projectRecord.ID {
		t.Fatalf("legacy import = %#v", imported)
	}
	if files := managedFiles(t, services.Media.Root()); len(files) != 3 {
		t.Fatalf("managed files = %v", files)
	}
}

func TestMediaUploadHandlerRejectsUntrustedRequests(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	origin := "http://localhost:5173"
	projectRecord := must(services.Projects.CreateProject(ctx, "拒绝上传"))(t)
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
	if files := managedFiles(t, services.Media.Root()); len(files) != 0 {
		t.Fatalf("rejected uploads left media files: %v", files)
	}
	if testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM nodes") != 0 ||
		testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM project_assets") != 0 ||
		testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM blobs") != 0 {
		t.Fatal("rejected uploads left database residue")
	}
}

func TestMediaUploadHandlerNodeFillEmptyRecordsUndoAndRestoresEmpty(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	origin := "http://localhost:5173"
	proj := must(services.Projects.CreateProject(ctx, "上传首填撤销"))(t)
	created := must(services.Undo.CreateCanvasNode(ctx, proj.ID, "image", 10, 20))(t)
	endpoint := uploadEndpoint(t, services, "/upload/node-fill-empty", origin, map[string]string{
		"node_id": created.Node.ID, "name": "上传填充.png",
	})
	status, _, body := doMediaUpload(t, http.MethodPost, endpoint, origin, "image/png", testkit.PNG(5, 4))
	if status != http.StatusOK {
		t.Fatalf("fill status = %d, body = %s", status, body)
	}
	var filled node.Node
	mustOK(t, json.Unmarshal(body, &filled))
	if filled.CurrentAssetID == "" || filled.Name != "上传填充" || !filled.TypeLocked || !filled.NameIsAuto {
		t.Fatalf("filled = %#v", filled)
	}
	st := must(services.Undo.State(ctx, proj.ID))(t)
	if st.Depth != 2 || st.NextKind != undo.KindNodeContent {
		t.Fatalf("state after upload fill = %#v", st)
	}
	res := must(services.Undo.Undo(ctx, proj.ID))(t)
	if !res.Applied || res.Kind != undo.KindNodeContent ||
		res.TargetNodeID != created.Node.ID || res.OpensConfig {
		t.Fatalf("undo upload fill = %#v", res)
	}
	restored := must(services.Nodes.GetNode(ctx, created.Node.ID))(t)
	if restored.CurrentAssetID != "" || restored.TypeLocked ||
		restored.Name != created.Node.Name || !restored.NameIsAuto {
		t.Fatalf("restored after upload fill undo = %#v", restored)
	}
	canvas := must(services.Projects.GetCanvas(ctx, proj.ID))(t)
	if len(canvas.Nodes) != 1 || canvas.Nodes[0].Node.ID != created.Node.ID {
		t.Fatalf("canvas after first upload undo = %#v", canvas)
	}
	deleteRes := must(services.Undo.Undo(ctx, proj.ID))(t)
	if !deleteRes.Applied || deleteRes.Kind != undo.KindCreateNode {
		t.Fatalf("second undo = %#v", deleteRes)
	}
	if canvas := must(services.Projects.GetCanvas(ctx, proj.ID))(t); len(canvas.Nodes) != 0 {
		t.Fatalf("canvas after second upload undo = %#v", canvas)
	}
}

func TestMediaUploadHandlerPendingRouteAndConflict(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	origin := "http://localhost:5173"
	projectRecord := must(services.Projects.CreateProject(ctx, "pending 上传"))(t)

	missingEndpoint := uploadEndpoint(t, services, "/upload/pending", origin, nil)
	if status, _, _ := doMediaUpload(t, http.MethodPost, missingEndpoint, origin, "image/png", testkit.PNG(2, 2)); status != http.StatusBadRequest {
		t.Fatalf("missing asset_id status = %d, want 400", status)
	}

	pending := must(services.Assets.BeginPendingUpload(ctx, projectRecord.ID, "image", "占位图.png"))(t)
	pngData := testkit.PNG(6, 4)
	completeEndpoint := uploadEndpoint(t, services, "/upload/pending", origin, map[string]string{
		"asset_id": pending.ID, "name": "完成图.png",
	})
	status, _, body := doMediaUpload(t, http.MethodPost, completeEndpoint, origin, "image/png", pngData)
	if status != http.StatusOK {
		t.Fatalf("pending complete status = %d, body = %s", status, body)
	}
	var ready asset.Asset
	mustOK(t, json.Unmarshal(body, &ready))
	if ready.ID != pending.ID || ready.Status != asset.StatusReady || ready.BlobID == "" || ready.Width != 6 || ready.Height != 4 {
		t.Fatalf("ready asset = %#v", ready)
	}
	if files := managedFiles(t, services.Media.Root()); len(files) != 1 {
		t.Fatalf("managed files = %v", files)
	}

	broken := must(services.Assets.BeginPendingUpload(ctx, projectRecord.ID, "image", "坏图.png"))(t)
	brokenEndpoint := uploadEndpoint(t, services, "/upload/pending", origin, map[string]string{
		"asset_id": broken.ID, "name": "坏图.png",
	})
	status, _, _ = doMediaUpload(t, http.MethodPost, brokenEndpoint, origin, "image/png", []byte("corrupt"))
	if status != http.StatusBadRequest {
		t.Fatalf("corrupt pending status = %d, want 400", status)
	}
	failed := must(services.Assets.GetAsset(ctx, broken.ID))(t)
	if failed.Status != asset.StatusFailed || failed.BlobID != "" {
		t.Fatalf("failed asset = %#v", failed)
	}
	if files := managedFiles(t, services.Media.Root()); len(files) != 1 {
		t.Fatalf("managed files after corrupt pending = %v", files)
	}

	// 并发重复 POST /upload/pending 仅一个成功（200），重复请求返回 409 Conflict
	pendingRace := must(services.Assets.BeginPendingUpload(ctx, projectRecord.ID, "image", "http-race.png"))(t)
	raceEndpoint := uploadEndpoint(t, services, "/upload/pending", origin, map[string]string{
		"asset_id": pendingRace.ID, "name": "http-race.png",
	})
	pr, pw := io.Pipe()
	started := make(chan struct{})
	var (
		firstStatus int
		wg          sync.WaitGroup
	)
	wg.Add(1)
	go func() {
		defer wg.Done()
		req, err := http.NewRequest(http.MethodPost, raceEndpoint, pr)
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
	testkit.Eventually(t, 0, "first pending upload creates temp archive", func() bool {
		entries, err := os.ReadDir(services.Media.Root())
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
	secondStatus, _, secondBody := doMediaUpload(t, http.MethodPost, raceEndpoint, origin, "image/png", []byte("corrupt"))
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

func TestUploadHandlerStructuredErrors(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	origin := "http://localhost:5173"
	projectRecord := must(services.Projects.CreateProject(ctx, "错误协议"))(t)
	pngData := testkit.PNG(3, 3)

	assertUploadError := func(name, path string, params map[string]string, body []byte, wantStatus int) []byte {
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

	for _, tc := range []struct {
		name, path, wantCode string
		params               map[string]string
		body                 []byte
	}{
		{"missing project", "/upload/canvas-node", "project_id_required", map[string]string{"name": "a.png", "x": "0", "y": "0"}, pngData},
		{"invalid coordinate", "/upload/canvas-node", "invalid_canvas_position", map[string]string{"project_id": projectRecord.ID, "name": "a.png", "x": "NaN", "y": "0"}, pngData},
		{"missing pending asset", "/upload/pending", "asset_id_required", nil, pngData},
		{"missing fill node", "/upload/node-fill-empty", "node_id_required", nil, pngData},
		{"missing replace node", "/upload/node-replace", "node_id_required", nil, pngData},
		{"empty media", "/upload", "media_empty", map[string]string{"project_id": projectRecord.ID, "name": "empty.png"}, nil},
	} {
		payload := assertUploadError(tc.name, tc.path, tc.params, tc.body, http.StatusBadRequest)
		assertCode(tc.name, payload, tc.wantCode)
	}

	secret := errors.New("sqlite: disk I/O upload-secret")
	services.Assets.RegisterProjectChecker(failingProjectChecker{err: secret})
	payload := assertUploadError("internal failure", "/upload", map[string]string{"project_id": projectRecord.ID, "name": "secret.png"}, pngData, http.StatusBadRequest)
	assertCode("internal failure", payload, "internal_error")
	if strings.Contains(string(payload), "upload-secret") || strings.Contains(string(payload), "sqlite") {
		t.Fatalf("internal failure leaked payload: %s", payload)
	}
}
