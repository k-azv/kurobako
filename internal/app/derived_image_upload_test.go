package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"net/http"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
)

func alphaPNGBytes(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := range h {
		for x := range w {
			alpha := uint8(0)
			if x >= w/2 {
				alpha = 128
			}
			img.SetNRGBA(x, y, color.NRGBA{R: 20, G: 180, B: 240, A: alpha})
		}
	}
	var buf bytes.Buffer
	mustOK(t, png.Encode(&buf, img))
	return buf.Bytes()
}

func jpegBytes(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := range h {
		for x := range w {
			img.SetRGBA(x, y, color.RGBA{R: 120, G: 80, B: 40, A: 255})
		}
	}
	var buf bytes.Buffer
	mustOK(t, jpeg.Encode(&buf, img, &jpeg.Options{Quality: 92}))
	return buf.Bytes()
}

func gifBytes(t *testing.T, w, h int) []byte {
	t.Helper()
	var buf bytes.Buffer
	mustOK(t, gif.Encode(&buf, image.NewRGBA(image.Rect(0, 0, w, h)), nil))
	return buf.Bytes()
}

func insertTaskRow(t *testing.T, store *platform.Store, projectID, nodeID, nodeKind, taskID, status string) {
	t.Helper()
	mustExec(t, store, sqlite.Statement{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,provider_id,model_id,input_mode,
			prompt,params_json,status,created_at,updated_at,finished_at
		) VALUES(?,?,?,?,'provider','model','mode','','{}',?,1,1,?)`,
		Args: []any{taskID, projectID, nodeID, nodeKind, status, func() int64 {
			if status == "succeeded" {
				return 1
			}
			return 0
		}()},
	})
}

func insertImageVersion(t *testing.T, store *platform.Store, projectID, nodeID, versionID, taskID, outputAssetID string, num int) {
	t.Helper()
	insertTaskRow(t, store, projectID, nodeID, "image", taskID, "succeeded")
	mustExec(t, store, sqlite.Statement{
		SQL: `INSERT INTO generation_versions(
			id,project_id,node_id,version_number,task_id,output_asset_id,created_at
		) VALUES(?,?,?,?,?,?,1)`,
		Args: []any{versionID, projectID, nodeID, num, taskID, outputAssetID},
	})
}

func uploadDerived(
	t *testing.T,
	services *Services,
	origin, contentType string,
	params map[string]string,
	body []byte,
) (int, []byte) {
	t.Helper()
	endpoint := uploadEndpoint(t, services, "/upload/derived-image-node", origin, params)
	status, _, payload := doMediaUpload(t, http.MethodPost, endpoint, origin, contentType, body)
	return status, payload
}

func assertErrorCodePayload(t *testing.T, name string, payload []byte, wantCode string) {
	t.Helper()
	if !strings.HasPrefix(string(payload), platform.AppErrorPrefix) {
		t.Fatalf("%s: expected structured error prefix, got %s", name, payload)
	}
	var decoded struct {
		Code string `json:"code"`
	}
	mustOK(t, json.Unmarshal([]byte(strings.TrimPrefix(string(payload), platform.AppErrorPrefix)), &decoded))
	if decoded.Code != wantCode {
		t.Fatalf("%s: code = %q, want %q", name, decoded.Code, wantCode)
	}
}

func TestDerivedImageNodeUploadPNGAlphaJPEGAndEvents(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	origin := "http://localhost:5173"
	createMediaProvider(t, services, "MiniMax")

	proj := must(services.Projects.CreateProject(ctx, "裁剪上传"))(t)
	srcAsset := must(services.Assets.ImportImageFile(ctx, proj.ID, testkit.WritePNG(t, "", "source.png", 10, 8)))(t)
	srcCanvas := must(services.Undo.CreateCanvasNodeFromAsset(ctx, proj.ID, srcAsset.ID, 10, 20))(t)
	srcBefore := must(services.Nodes.GetNode(ctx, srcCanvas.Node.ID))(t)

	// 记录原节点既有的下游连线，验证裁剪不修改原节点及既有边
	downstream := must(services.Undo.CreateCanvasNode(ctx, proj.ID, "image", 600, 20))(t)
	mustOK(t, services.Undo.AddNodeReference(ctx, srcCanvas.Node.ID, downstream.Node.ID))
	downstreamBefore := must(services.Nodes.GetNode(ctx, downstream.Node.ID))(t)

	cropPNG := alphaPNGBytes(t, 4, 3)
	cropParams := `{"x":2,"y":1,"width":4,"height":3,"source_width":10,"source_height":8,"aspect_ratio":"4:3"}`
	recorder := testkit.NewChangeRecorder(t, services.Changes)
	status, body := uploadDerived(t, services, origin, "image/png", map[string]string{
		"project_id":      proj.ID,
		"source_node_id":  srcCanvas.Node.ID,
		"source_asset_id": srcAsset.ID,
		"operation":       node.DerivationOpImageCrop,
		"x":               "270",
		"y":               "20",
		"name":            "crop.png",
		"params":          cropParams,
	}, cropPNG)
	if status != http.StatusOK {
		t.Fatalf("png crop status = %d, body = %s", status, body)
	}
	var result project.CreateDerivedImageNodeResult
	mustOK(t, json.Unmarshal(body, &result))
	created := result.Node
	if result.SourceNodeID != srcCanvas.Node.ID ||
		created.X != 270 || created.Y != 20 || created.Width != 224 || created.Height != 126 ||
		created.ZIndex <= max(srcCanvas.ZIndex, downstream.ZIndex) ||
		created.Node.Type != "image" || !created.Node.TypeLocked || !created.Node.NameIsAuto ||
		created.Node.SelectedVersionID != "" || created.Node.NextVersionNumber != 1 ||
		created.Node.Media == nil || !created.Node.Media.HasDerivation || created.Node.Media.HasMetadata ||
		!strings.HasSuffix(created.Node.Media.Name, "-crop.png") {
		t.Fatalf("png crop result = %#v", result)
	}
	if created.Node.Config == nil || len(created.Node.Config.References) != 1 ||
		created.Node.Config.References[0].Kind != "node_reference" ||
		created.Node.Config.References[0].SourceNodeID != srcCanvas.Node.ID {
		t.Fatalf("png crop config = %#v", created.Node.Config)
	}

	// 确认透明通道像素原样保留
	resp, err := http.Get(created.Node.Media.MediaURL)
	mustOK(t, err)
	decoded, err := png.Decode(resp.Body)
	resp.Body.Close()
	mustOK(t, err)
	if _, _, _, a0 := decoded.At(0, 0).RGBA(); a0 != 0 {
		t.Fatalf("alpha at (0,0) = %d, want 0", a0)
	}
	if _, _, _, a3 := decoded.At(3, 0).RGBA(); a3 == 0 || a3 == 0xffff {
		t.Fatalf("alpha at (3,0) = %d, want semi-transparent", a3)
	}

	// 验证资产元数据隔离：HasMetadata=false，SavePromptFromAsset 拒绝
	storedAsset := must(services.Assets.GetAsset(ctx, created.Node.CurrentAssetID))(t)
	if storedAsset.HasMetadata || !storedAsset.HasDerivation {
		t.Fatalf("stored asset flags = meta:%v deriv:%v", storedAsset.HasMetadata, storedAsset.HasDerivation)
	}
	if meta := must(services.Assets.GetAssetMetadata(ctx, storedAsset.ID))(t); meta != nil {
		t.Fatalf("cropped asset unexpectedly has AI metadata: %#v", meta)
	}
	if _, err := services.Libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope:         library.ScopeProject,
		ProjectID:     proj.ID,
		SourceNodeID:  created.Node.ID,
		SourceAssetID: storedAsset.ID,
		Name:          "should fail",
		NodeKind:      "image",
	}); !errors.Is(err, library.ErrNoAssetMetadata) {
		t.Fatalf("SavePromptFromAsset err = %v, want ErrNoAssetMetadata", err)
	}
	deriv := must(services.Assets.GetAssetDerivation(ctx, storedAsset.ID))(t)
	if deriv == nil || deriv.Operation != node.DerivationOpImageCrop || len(deriv.Inputs) != 1 ||
		deriv.Inputs[0].InputAssetID != srcAsset.ID || deriv.Inputs[0].Role != "source" || deriv.Inputs[0].Removed {
		t.Fatalf("derivation = %#v", deriv)
	}

	// 验证事件发布：仅新资产/画布/新节点与撤销栈变更，绝不发送源节点更新事件
	changes := recorder.Snapshot()
	var sawAsset, sawCanvas, sawNewNode, sawUndo bool
	for _, ev := range changes {
		if ev.Resource == platform.NodeResource && ev.ID == srcCanvas.Node.ID {
			t.Fatalf("source node received unexpected change event: %#v", ev)
		}
		if ev.Resource == platform.AssetResource && ev.ID == storedAsset.ID && ev.Kind == "created" {
			sawAsset = true
		}
		if ev.Resource == platform.ProjectResource && ev.ID == proj.ID && ev.Kind == "canvas-updated" {
			sawCanvas = true
		}
		if ev.Resource == platform.NodeResource && ev.ID == created.Node.ID && ev.Kind == "created" {
			sawNewNode = true
		}
		if ev.Resource == platform.UndoResource && ev.ID == proj.ID && ev.Kind == "updated" {
			sawUndo = true
		}
	}
	if !sawAsset || !sawCanvas || !sawNewNode || !sawUndo {
		t.Fatalf("missing events in %#v (asset=%v canvas=%v node=%v undo=%v)", changes, sawAsset, sawCanvas, sawNewNode, sawUndo)
	}

	// 原节点与已有下游连线零改动
	srcAfter := must(services.Nodes.GetNode(ctx, srcCanvas.Node.ID))(t)
	downstreamAfter := must(services.Nodes.GetNode(ctx, downstream.Node.ID))(t)
	if !reflect.DeepEqual(srcBefore, srcAfter) || !reflect.DeepEqual(downstreamBefore, downstreamAfter) {
		t.Fatalf("source or existing edge mutated")
	}

	// JPEG 原图 -> JPEG 裁剪图
	jpgPrepared := must(services.Assets.PrepareMedia(ctx, proj.ID, "photo.jpg", "image/jpeg", bytes.NewReader(jpegBytes(t, 12, 10)), "image"))(t)
	defer jpgPrepared.Release()
	mustExec(t, services.Store, jpgPrepared.Statements...)
	jpgPrepared.Commit()
	jpgNode := must(services.Undo.CreateCanvasNodeFromAsset(ctx, proj.ID, jpgPrepared.Asset.ID, 10, 220))(t)
	jpgStatus, jpgBody := uploadDerived(t, services, origin, "image/jpeg", map[string]string{
		"project_id":      proj.ID,
		"source_node_id":  jpgNode.Node.ID,
		"source_asset_id": jpgPrepared.Asset.ID,
		"operation":       node.DerivationOpImageCrop,
		"x":               "270",
		"y":               "220",
		"name":            "crop.jpg",
		"params":          `{"x":0,"y":0,"width":6,"height":5,"source_width":12,"source_height":10,"aspect_ratio":"original"}`,
	}, jpegBytes(t, 6, 5))
	if jpgStatus != http.StatusOK {
		t.Fatalf("jpeg crop status = %d, body = %s", jpgStatus, jpgBody)
	}
	var jpgRes project.CreateDerivedImageNodeResult
	mustOK(t, json.Unmarshal(jpgBody, &jpgRes))
	if jpgRes.Node.Node.Media == nil || jpgRes.Node.Node.Media.MIMEType != "image/jpeg" ||
		!strings.HasSuffix(jpgRes.Node.Node.Media.Name, "-crop.jpg") {
		t.Fatalf("jpeg crop media = %#v", jpgRes.Node.Node.Media)
	}

	// GIF 原图 -> PNG 裁剪图
	gifPrepared := must(services.Assets.PrepareMedia(ctx, proj.ID, "anim.gif", "image/gif", bytes.NewReader(gifBytes(t, 8, 8)), "image"))(t)
	defer gifPrepared.Release()
	mustExec(t, services.Store, gifPrepared.Statements...)
	gifPrepared.Commit()
	gifNode := must(services.Undo.CreateCanvasNodeFromAsset(ctx, proj.ID, gifPrepared.Asset.ID, 10, 420))(t)
	gifStatus, gifBody := uploadDerived(t, services, origin, "image/png", map[string]string{
		"project_id":      proj.ID,
		"source_node_id":  gifNode.Node.ID,
		"source_asset_id": gifPrepared.Asset.ID,
		"operation":       node.DerivationOpImageCrop,
		"x":               "270",
		"y":               "420",
		"name":            "crop.png",
		"params":          `{"x":1,"y":1,"width":4,"height":4,"source_width":8,"source_height":8,"aspect_ratio":"1:1"}`,
	}, testkit.PNG(4, 4))
	if gifStatus != http.StatusOK {
		t.Fatalf("gif->png crop status = %d, body = %s", gifStatus, gifBody)
	}
}

func TestDerivedImageNodeAllowsLockedHistoryAndOverwrittenAsset(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	origin := "http://localhost:5173"
	proj := must(services.Projects.CreateProject(ctx, "并发与历史版本裁剪"))(t)

	importedA := mustImportPNG(t, services, proj.ID, "import-a.png", 10, 10, 40)
	generatedB := mustImportPNG(t, services, proj.ID, "gen-b.png", 12, 12, 90)
	srcCanvas := must(services.Undo.CreateCanvasNodeFromAsset(ctx, proj.ID, importedA.ID, 0, 0))(t)

	// 场景 1：源节点打开导入图 A 编辑期间，后台生成 B 完成并覆盖 current_asset_id，同时另有活跃任务锁定源节点
	insertImageVersion(t, services.Store, proj.ID, srcCanvas.Node.ID, "ver-b", "task-b", generatedB.ID, 1)
	mustExec(t, services.Store, sqlite.Statement{
		SQL:  "UPDATE nodes SET current_asset_id=?,selected_version_id='ver-b',next_version_number=2 WHERE id=?",
		Args: []any{generatedB.ID, srcCanvas.Node.ID},
	})
	insertTaskRow(t, services.Store, proj.ID, srcCanvas.Node.ID, "image", "active-lock-task", "running")
	if err := generation.EnsureNodeWritable(ctx, services.Store, srcCanvas.Node.ID); !errors.Is(err, generation.ErrNodeLocked) {
		t.Fatalf("expected source node locked, got %v", err)
	}

	// 提交针对旧导入图 A 的裁剪：应成功并忠实记录 A 为来源，源节点仍保持 B 与 ver-b
	status, body := uploadDerived(t, services, origin, "image/png", map[string]string{
		"project_id":      proj.ID,
		"source_node_id":  srcCanvas.Node.ID,
		"source_asset_id": importedA.ID,
		"operation":       node.DerivationOpImageCrop,
		"x":               "260",
		"y":               "0",
		"name":            "crop-a.png",
		"params":          `{"x":0,"y":0,"width":5,"height":5,"source_width":10,"source_height":10,"aspect_ratio":"1:1"}`,
	}, testkit.PNG(5, 5))
	if status != http.StatusOK {
		t.Fatalf("crop overwritten A status = %d, body = %s", status, body)
	}
	var cropARes project.CreateDerivedImageNodeResult
	mustOK(t, json.Unmarshal(body, &cropARes))
	derivA := must(services.Assets.GetAssetDerivation(ctx, cropARes.Node.Node.CurrentAssetID))(t)
	if derivA == nil || len(derivA.Inputs) != 1 || derivA.Inputs[0].InputAssetID != importedA.ID {
		t.Fatalf("derivA = %#v, want input %s", derivA, importedA.ID)
	}
	srcAfterA := must(services.Nodes.GetNode(ctx, srcCanvas.Node.ID))(t)
	if srcAfterA.CurrentAssetID != generatedB.ID || srcAfterA.SelectedVersionID != "ver-b" {
		t.Fatalf("source node mutated by crop of A: %#v", srcAfterA)
	}

	// 场景 2：再生成版本 V2 设为当前选用，然后裁剪历史非选用版本 V1 (generatedB)
	generatedC := mustImportPNG(t, services, proj.ID, "gen-c.png", 14, 14, 130)
	insertImageVersion(t, services.Store, proj.ID, srcCanvas.Node.ID, "ver-c", "task-c", generatedC.ID, 2)
	mustExec(t, services.Store, sqlite.Statement{
		SQL:  "UPDATE nodes SET current_asset_id=?,selected_version_id='ver-c',next_version_number=3 WHERE id=?",
		Args: []any{generatedC.ID, srcCanvas.Node.ID},
	})
	status, body = uploadDerived(t, services, origin, "image/png", map[string]string{
		"project_id":      proj.ID,
		"source_node_id":  srcCanvas.Node.ID,
		"source_asset_id": generatedB.ID,
		"operation":       node.DerivationOpImageCrop,
		"x":               "260",
		"y":               "160",
		"name":            "crop-v1.png",
		"params":          `{"x":2,"y":2,"width":6,"height":6,"source_width":12,"source_height":12,"aspect_ratio":"1:1"}`,
	}, testkit.PNG(6, 6))
	if status != http.StatusOK {
		t.Fatalf("crop historical version status = %d, body = %s", status, body)
	}
	var cropV1Res project.CreateDerivedImageNodeResult
	mustOK(t, json.Unmarshal(body, &cropV1Res))
	derivV1 := must(services.Assets.GetAssetDerivation(ctx, cropV1Res.Node.Node.CurrentAssetID))(t)
	if derivV1 == nil || len(derivV1.Inputs) != 1 || derivV1.Inputs[0].InputAssetID != generatedB.ID {
		t.Fatalf("derivV1 = %#v, want input %s", derivV1, generatedB.ID)
	}
	srcAfterV1 := must(services.Nodes.GetNode(ctx, srcCanvas.Node.ID))(t)
	if srcAfterV1.CurrentAssetID != generatedC.ID || srcAfterV1.SelectedVersionID != "ver-c" {
		t.Fatalf("source node mutated by crop of historical V1: %#v", srcAfterV1)
	}
}

func TestDerivedImageNodeRejectionsLeaveZeroResidue(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	origin := "http://localhost:5173"

	projA := must(services.Projects.CreateProject(ctx, "项目A"))(t)
	projB := must(services.Projects.CreateProject(ctx, "项目B"))(t)
	pngA := mustImportPNG(t, services, projA.ID, "a.png", 10, 8, 40)
	pngB := mustImportPNG(t, services, projB.ID, "b.png", 10, 8, 80)
	pendingA := must(services.Assets.BeginPendingUpload(ctx, projA.ID, "image", "pending.png"))(t)
	wavPrepared := must(services.Assets.PrepareMedia(ctx, projA.ID, "audio.wav", "audio/wav", bytes.NewReader(testkit.MinimalWAV()), "audio"))(t)
	defer wavPrepared.Release()
	mustExec(t, services.Store, wavPrepared.Statements...)
	wavPrepared.Commit()

	srcNodeA := must(services.Projects.CreateCanvasNodeFromAsset(ctx, projA.ID, pngA.ID, 0, 0))(t)
	srcNodeB := must(services.Projects.CreateCanvasNodeFromAsset(ctx, projB.ID, pngB.ID, 0, 0))(t)
	textNodeA := must(services.Projects.CreateCanvasNode(ctx, projA.ID, "text", 0, 200))(t)
	jpgPrepared := must(services.Assets.PrepareMedia(ctx, projA.ID, "src.jpg", "image/jpeg", bytes.NewReader(jpegBytes(t, 10, 8)), "image"))(t)
	defer jpgPrepared.Release()
	mustExec(t, services.Store, jpgPrepared.Statements...)
	jpgPrepared.Commit()

	validParams := `{"x":0,"y":0,"width":4,"height":3,"source_width":10,"source_height":8,"aspect_ratio":"4:3"}`
	baseParams := func(overrides map[string]string) map[string]string {
		out := map[string]string{
			"project_id":      projA.ID,
			"source_node_id":  srcNodeA.Node.ID,
			"source_asset_id": pngA.ID,
			"operation":       node.DerivationOpImageCrop,
			"x":               "20",
			"y":               "30",
			"name":            "bad.png",
			"params":          validParams,
		}
		for k, v := range overrides {
			if v == "" {
				delete(out, k)
			} else {
				out[k] = v
			}
		}
		return out
	}

	dbBefore := snapshotDB(t, services.Store)
	filesBefore := managedFiles(t, services.Media.Root())

	for _, tc := range []struct {
		name     string
		method   string
		origin   string
		badToken bool
		params   map[string]string
		mime     string
		body     []byte
		status   int
		wantCode string
	}{
		{"bad token", http.MethodPost, origin, true, baseParams(nil), "image/png", testkit.PNG(4, 3), http.StatusUnauthorized, ""},
		{"bad origin", http.MethodPost, "https://evil.example", false, baseParams(nil), "image/png", testkit.PNG(4, 3), http.StatusForbidden, ""},
		{"get method", http.MethodGet, origin, false, baseParams(nil), "image/png", nil, http.StatusMethodNotAllowed, ""},
		{"missing project", http.MethodPost, origin, false, baseParams(map[string]string{"project_id": ""}), "image/png", testkit.PNG(4, 3), http.StatusBadRequest, "project_id_required"},
		{"missing source node", http.MethodPost, origin, false, baseParams(map[string]string{"source_node_id": ""}), "image/png", testkit.PNG(4, 3), http.StatusBadRequest, "source_node_id_required"},
		{"missing source asset", http.MethodPost, origin, false, baseParams(map[string]string{"source_asset_id": ""}), "image/png", testkit.PNG(4, 3), http.StatusBadRequest, "asset_id_required"},
		{"nan x", http.MethodPost, origin, false, baseParams(map[string]string{"x": "NaN"}), "image/png", testkit.PNG(4, 3), http.StatusBadRequest, "invalid_canvas_position"},
		{"inf y", http.MethodPost, origin, false, baseParams(map[string]string{"y": "Inf"}), "image/png", testkit.PNG(4, 3), http.StatusBadRequest, "invalid_canvas_position"},
		{"unsupported op", http.MethodPost, origin, false, baseParams(map[string]string{"operation": "blur"}), "image/png", testkit.PNG(4, 3), http.StatusBadRequest, "unsupported_derivation_operation"},
		{"cross project node", http.MethodPost, origin, false, baseParams(map[string]string{"source_node_id": srcNodeB.Node.ID}), "image/png", testkit.PNG(4, 3), http.StatusBadRequest, "node_wrong_project"},
		{"missing node", http.MethodPost, origin, false, baseParams(map[string]string{"source_node_id": "missing"}), "image/png", testkit.PNG(4, 3), http.StatusBadRequest, "source_node_not_found"},
		{"text source node", http.MethodPost, origin, false, baseParams(map[string]string{"source_node_id": textNodeA.Node.ID}), "image/png", testkit.PNG(4, 3), http.StatusBadRequest, "source_node_kind_mismatch"},
		{"cross project asset", http.MethodPost, origin, false, baseParams(map[string]string{"source_asset_id": pngB.ID}), "image/png", testkit.PNG(4, 3), http.StatusBadRequest, "node_asset_kind_incompatible"},
		{"missing asset", http.MethodPost, origin, false, baseParams(map[string]string{"source_asset_id": "missing"}), "image/png", testkit.PNG(4, 3), http.StatusBadRequest, "asset_not_found"},
		{"unready asset", http.MethodPost, origin, false, baseParams(map[string]string{"source_asset_id": pendingA.ID}), "image/png", testkit.PNG(4, 3), http.StatusBadRequest, "asset_not_ready"},
		{"audio source asset", http.MethodPost, origin, false, baseParams(map[string]string{"source_asset_id": wavPrepared.Asset.ID}), "image/png", testkit.PNG(4, 3), http.StatusBadRequest, "node_asset_kind_incompatible"},
		{"out of bounds", http.MethodPost, origin, false, baseParams(map[string]string{"params": `{"x":8,"y":0,"width":4,"height":3,"source_width":10,"source_height":8,"aspect_ratio":"4:3"}`}), "image/png", testkit.PNG(4, 3), http.StatusBadRequest, "invalid_derivation_params"},
		{"output size mismatch", http.MethodPost, origin, false, baseParams(nil), "image/png", testkit.PNG(5, 3), http.StatusBadRequest, "invalid_derivation_params"},
		{"bad aspect ratio", http.MethodPost, origin, false, baseParams(map[string]string{"params": `{"x":0,"y":0,"width":4,"height":3,"source_width":10,"source_height":8,"aspect_ratio":"7:5"}`}), "image/png", testkit.PNG(4, 3), http.StatusBadRequest, "invalid_derivation_params"},
		{"gif output rejected", http.MethodPost, origin, false, baseParams(nil), "image/gif", gifBytes(t, 4, 3), http.StatusBadRequest, "derivation_output_format_mismatch"},
		{"jpeg src png out", http.MethodPost, origin, false, baseParams(map[string]string{"source_asset_id": jpgPrepared.Asset.ID}), "image/png", testkit.PNG(4, 3), http.StatusBadRequest, "derivation_output_format_mismatch"},
		{"empty body", http.MethodPost, origin, false, baseParams(nil), "image/png", nil, http.StatusBadRequest, "media_empty"},
		{"corrupt bytes", http.MethodPost, origin, false, baseParams(nil), "image/png", []byte("not-an-image"), http.StatusBadRequest, "media_decode_failed"},
	} {
		endpoint := uploadEndpoint(t, services, "/upload/derived-image-node", origin, tc.params)
		if tc.badToken {
			endpoint = strings.Replace(endpoint, "token=", "token=invalid", 1)
		}
		status, _, payload := doMediaUpload(t, tc.method, endpoint, tc.origin, tc.mime, tc.body)
		if status != tc.status {
			t.Fatalf("%s: status = %d, want %d, body = %s", tc.name, status, tc.status, payload)
		}
		if tc.wantCode != "" {
			assertErrorCodePayload(t, tc.name, payload, tc.wantCode)
		}
	}

	if dbAfter := snapshotDB(t, services.Store); !reflect.DeepEqual(dbBefore, dbAfter) {
		t.Fatalf("rejected requests left DB residue")
	}
	if filesAfter := managedFiles(t, services.Media.Root()); !reflect.DeepEqual(filesBefore, filesAfter) {
		t.Fatalf("rejected requests left managed files: before=%v after=%v", filesBefore, filesAfter)
	}
	if st := must(services.Undo.State(ctx, projA.ID))(t); st.CanUndo || st.CanRedo {
		t.Fatalf("rejected requests touched undo state: %#v", st)
	}
}

func TestDerivedImageNodeUndoRedoAndGuards(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	origin := "http://localhost:5173"
	createMediaProvider(t, services, "MiniMax")

	proj := must(services.Projects.CreateProject(ctx, "裁剪撤销重做"))(t)
	srcAsset := mustImportPNG(t, services, proj.ID, "source.png", 10, 8, 50)
	srcNode := must(services.Undo.CreateCanvasNodeFromAsset(ctx, proj.ID, srcAsset.ID, 10, 20))(t)

	status, body := uploadDerived(t, services, origin, "image/png", map[string]string{
		"project_id":      proj.ID,
		"source_node_id":  srcNode.Node.ID,
		"source_asset_id": srcAsset.ID,
		"operation":       node.DerivationOpImageCrop,
		"x":               "270",
		"y":               "20",
		"name":            "crop.png",
		"params":          `{"x":0,"y":0,"width":5,"height":4,"source_width":10,"source_height":8,"aspect_ratio":"free"}`,
	}, testkit.PNG(5, 4))
	if status != http.StatusOK {
		t.Fatalf("crop status = %d, body = %s", status, body)
	}
	var res project.CreateDerivedImageNodeResult
	mustOK(t, json.Unmarshal(body, &res))
	createdID := res.Node.Node.ID
	full := must(services.Nodes.GetNode(ctx, createdID))(t)
	origSlotID := full.Config.References[0].ID

	// 1. 单步撤销：级联删除新节点与自动连线，源节点与裁剪素材保留
	undone := must(services.Undo.Undo(ctx, proj.ID))(t)
	if !undone.Applied || undone.Kind != undo.KindCreateNode {
		t.Fatalf("undo = %#v", undone)
	}
	if _, err := services.Nodes.GetNode(ctx, createdID); err == nil {
		t.Fatal("derived node survived undo")
	}
	if testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM node_references WHERE target_node_id=?", createdID) != 0 {
		t.Fatal("auto reference edge survived undo")
	}
	if _, err := services.Nodes.GetNode(ctx, srcNode.Node.ID); err != nil {
		t.Fatalf("source node lost: %v", err)
	}
	if _, err := services.Assets.GetAsset(ctx, full.CurrentAssetID); err != nil {
		t.Fatalf("cropped asset lost on undo: %v", err)
	}

	// 2. 单步重做：原 ID、坐标、名称、内容、配置与原 SlotID 精确复活
	redone := must(services.Undo.Redo(ctx, proj.ID))(t)
	if !redone.Applied || redone.Kind != undo.KindCreateNode || redone.TargetNodeID != createdID || redone.NoticeCode != "" {
		t.Fatalf("redo = %#v", redone)
	}
	restored := must(services.Nodes.GetNode(ctx, createdID))(t)
	if restored.ID != full.ID || restored.Name != full.Name || restored.NameIsAuto != full.NameIsAuto ||
		restored.CurrentAssetID != full.CurrentAssetID || !restored.TypeLocked ||
		restored.Config == nil || len(restored.Config.References) != 1 ||
		restored.Config.References[0].ID != origSlotID ||
		restored.Config.References[0].SourceNodeID != srcNode.Node.ID {
		t.Fatalf("restored = %#v, want slot %s", restored, origSlotID)
	}
	canvas := must(services.Projects.GetCanvas(ctx, proj.ID))(t)
	found := false
	for _, item := range canvas.Nodes {
		if item.Node.ID == createdID {
			found = true
			if item.X != res.Node.X || item.Y != res.Node.Y || item.Width != res.Node.Width ||
				item.Height != res.Node.Height || item.ZIndex != res.Node.ZIndex {
				t.Fatalf("restored layout = %#v, want %#v", item, res.Node)
			}
		}
	}
	if !found {
		t.Fatalf("restored node missing from canvas")
	}

	// 3. 正常经 undo 删除源节点：按 ADR 0015 清空重做栈
	must(services.Undo.Undo(ctx, proj.ID))(t)
	if st := must(services.Undo.State(ctx, proj.ID))(t); !st.CanRedo {
		t.Fatalf("expected redo available before source delete: %#v", st)
	}
	must(services.Undo.DeleteCanvasSelection(ctx, proj.ID, []string{srcNode.Node.ID}, nil))(t)
	if st := must(services.Undo.State(ctx, proj.ID))(t); st.CanRedo {
		t.Fatalf("normal undo-tracked source delete should clear redo stack: %#v", st)
	}

	// 4. 历史栈外删除源节点后重做：恢复裁剪节点主体并跳过失效入边（restored_with_skipped）
	src2 := must(services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, srcAsset.ID, 10, 220))(t)
	status, body = uploadDerived(t, services, origin, "image/png", map[string]string{
		"project_id":      proj.ID,
		"source_node_id":  src2.Node.ID,
		"source_asset_id": srcAsset.ID,
		"operation":       node.DerivationOpImageCrop,
		"x":               "270",
		"y":               "220",
		"name":            "crop-oob.png",
		"params":          `{"x":0,"y":0,"width":5,"height":4,"source_width":10,"source_height":8,"aspect_ratio":"free"}`,
	}, testkit.PNG(5, 4))
	if status != http.StatusOK {
		t.Fatalf("crop2 status = %d, body = %s", status, body)
	}
	var res2 project.CreateDerivedImageNodeResult
	mustOK(t, json.Unmarshal(body, &res2))
	must(services.Undo.Undo(ctx, proj.ID))(t)
	must(services.Projects.DeleteCanvasSelection(ctx, proj.ID, []string{src2.Node.ID}, nil))(t)
	partialRedo := must(services.Undo.Redo(ctx, proj.ID))(t)
	if !partialRedo.Applied || partialRedo.NoticeCode != undo.NoticeRestoredWithSkipped ||
		partialRedo.NoticeParams == nil || partialRedo.NoticeParams.SkippedEdges != 1 {
		t.Fatalf("out-of-band source delete redo = %#v", partialRedo)
	}
	restored2 := must(services.Nodes.GetNode(ctx, res2.Node.Node.ID))(t)
	if len(restored2.NodeReferences) != 0 || (restored2.Config != nil && len(restored2.Config.References) != 0) {
		t.Fatalf("dangling edge survived partial redo: %#v", restored2)
	}

	// 5. 撤销后永久删除裁剪图素材再重做：返回 ErrRestoreMediaDeleted
	must(services.Undo.Undo(ctx, proj.ID))(t)
	delRes := must(services.Assets.DeleteProjectAsset(ctx, res2.Node.Node.CurrentAssetID, nil, false))(t)
	if !delRes.Deleted {
		t.Fatalf("expected cropped asset deleted, got %#v", delRes)
	}
	if _, err := services.Undo.Redo(ctx, proj.ID); !errors.Is(err, node.ErrRestoreMediaDeleted) {
		t.Fatalf("redo after deleted cropped asset err = %v, want ErrRestoreMediaDeleted", err)
	}

	// 6. 新建裁剪节点已有生成成果时撤销：受守卫保护跳过（create_skipped_has_outputs）
	src3 := must(services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, srcAsset.ID, 10, 420))(t)
	status, body = uploadDerived(t, services, origin, "image/png", map[string]string{
		"project_id":      proj.ID,
		"source_node_id":  src3.Node.ID,
		"source_asset_id": srcAsset.ID,
		"operation":       node.DerivationOpImageCrop,
		"x":               "270",
		"y":               "420",
		"name":            "crop-guarded.png",
		"params":          `{"x":0,"y":0,"width":5,"height":4,"source_width":10,"source_height":8,"aspect_ratio":"free"}`,
	}, testkit.PNG(5, 4))
	if status != http.StatusOK {
		t.Fatalf("crop3 status = %d, body = %s", status, body)
	}
	var res3 project.CreateDerivedImageNodeResult
	mustOK(t, json.Unmarshal(body, &res3))
	insertTaskRow(t, services.Store, proj.ID, res3.Node.Node.ID, "image", "crop3-output", "succeeded")
	guarded := must(services.Undo.Undo(ctx, proj.ID))(t)
	if guarded.Applied || guarded.Kind != undo.KindCreateNode || guarded.NoticeCode != undo.NoticeCreateSkippedHasOutputs {
		t.Fatalf("guarded undo = %#v", guarded)
	}
	if _, err := services.Nodes.GetNode(ctx, res3.Node.Node.ID); err != nil {
		t.Fatalf("node deleted despite output guard: %v", err)
	}
}

func TestDerivedImageNodeConcurrentUploads(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	origin := "http://localhost:5173"
	proj := must(services.Projects.CreateProject(ctx, "并发裁剪"))(t)
	srcAsset := mustImportPNG(t, services, proj.ID, "concurrent-src.png", 10, 10, 60)
	srcNode := must(services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, srcAsset.ID, 0, 0))(t)

	const workers = 4
	endpoint := uploadEndpoint(t, services, "/upload/derived-image-node", origin, map[string]string{
		"project_id":      proj.ID,
		"source_node_id":  srcNode.Node.ID,
		"source_asset_id": srcAsset.ID,
		"operation":       node.DerivationOpImageCrop,
		"x":               "260",
		"y":               "0",
		"name":            "concurrent.png",
		"params":          `{"x":0,"y":0,"width":5,"height":5,"source_width":10,"source_height":10,"aspect_ratio":"1:1"}`,
	})
	pngBody := testkit.PNG(5, 5)
	var (
		wg      sync.WaitGroup
		mu      sync.Mutex
		names   = make(map[string]bool, workers)
		nodeIDs = make([]string, 0, workers)
	)
	for i := range workers {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			request, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(pngBody))
			if err != nil {
				t.Errorf("worker %d new request: %v", idx, err)
				return
			}
			request.Header.Set("Origin", origin)
			request.Header.Set("Content-Type", "image/png")
			response, err := http.DefaultClient.Do(request)
			if err != nil {
				t.Errorf("worker %d do request: %v", idx, err)
				return
			}
			body, readErr := io.ReadAll(response.Body)
			response.Body.Close()
			if readErr != nil {
				t.Errorf("worker %d read body: %v", idx, readErr)
				return
			}
			if response.StatusCode != http.StatusOK {
				t.Errorf("worker %d status = %d, body = %s", idx, response.StatusCode, body)
				return
			}
			var res project.CreateDerivedImageNodeResult
			if err := json.Unmarshal(body, &res); err != nil {
				t.Errorf("worker %d unmarshal: %v", idx, err)
				return
			}
			mu.Lock()
			names[res.Node.Node.Name] = true
			nodeIDs = append(nodeIDs, res.Node.Node.ID)
			mu.Unlock()
		}(i)
	}
	wg.Wait()
	if len(nodeIDs) != workers || len(names) != workers {
		t.Fatalf("concurrent crops produced %d nodes and %d distinct names: %v", len(nodeIDs), len(names), names)
	}
	if testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM node_references WHERE source_node_id=?", srcNode.Node.ID) != workers {
		t.Fatalf("expected %d outgoing reference edges", workers)
	}
}
