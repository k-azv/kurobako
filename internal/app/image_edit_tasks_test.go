package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func postInpaintTask(
	t *testing.T,
	ctx context.Context,
	services *Services,
	origin string,
	badToken bool,
	method string,
	fields map[string]string,
	guideName string,
	guideBytes []byte,
) (int, []byte) {
	t.Helper()
	var buf bytes.Buffer
	writer := multipart.NewWriter(&buf)
	for key, val := range fields {
		mustOK(t, writer.WriteField(key, val))
	}
	if guideBytes != nil {
		part, err := writer.CreateFormFile("guide", guideName)
		mustOK(t, err)
		_, err = part.Write(guideBytes)
		mustOK(t, err)
	}
	mustOK(t, writer.Close())

	endpoint := uploadEndpoint(t, services, "/upload/image-inpaint-task", "http://localhost:5173", nil)
	if badToken {
		endpoint = strings.Replace(endpoint, "token=", "token=invalid", 1)
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, &buf)
	mustOK(t, err)
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	if method == http.MethodPost {
		req.Header.Set("Content-Type", writer.FormDataContentType())
	}
	resp, err := http.DefaultClient.Do(req)
	mustOK(t, err)
	defer resp.Body.Close()
	payload, err := io.ReadAll(resp.Body)
	mustOK(t, err)
	return resp.StatusCode, payload
}

func waitForTaskTerminal(t *testing.T, services *Services, taskID string) generation.TaskSummary {
	t.Helper()
	var summary generation.TaskSummary
	testkit.Eventually(t, 5*time.Second, "task terminal "+taskID, func() bool {
		got, err := services.Catalog.GetTask(context.Background(), taskID)
		if err != nil {
			return false
		}
		switch got.Status {
		case generation.TaskStatusSucceeded, generation.TaskStatusFailed, generation.TaskStatusCancelled, generation.TaskStatusAbandoned:
			summary = got
			return true
		default:
			return false
		}
	})
	return summary
}

func TestImageInpaintTaskCurrentEdgeInternalGuideAndMetadataLifecycle(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	origin := "http://localhost:5173"
	fake := testkit.NewMiniMaxFakeServer(t)
	outputPNG := testkit.PNGShade(12, 8, 175)
	fake.SetMediaBytes(outputPNG, nil, nil)
	fake.SetUseDownloadURL(false)
	provider := createMediaProviderAtURL(t, services, "MiniMax Inpaint", fake.URL())

	proj := must(services.Projects.CreateProject(ctx, "节点化局部重绘"))(t)
	srcAsset := mustImportPNG(t, services, proj.ID, "scene.png", 12, 8, 40)
	srcCanvas := must(services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, srcAsset.ID, 10, 20))(t)
	// Source node locked by an active task must still accept image edit submission.
	insertTaskRow(t, services.Store, proj.ID, srcCanvas.Node.ID, "image", "source-lock", "running")
	guidePNG := testkit.PNGShade(12, 8, 210)

	status, payload := postInpaintTask(t, ctx, services, origin, false, http.MethodPost, map[string]string{
		"project_id":      proj.ID,
		"source_node_id":  srcCanvas.Node.ID,
		"source_asset_id": srcAsset.ID,
		"provider_id":     provider.ID,
		"model_id":        "MiniMax-H3-Image",
		"prompt":          "replace cup with flowers",
	}, "guide.png", guidePNG)
	if status != http.StatusOK {
		t.Fatalf("inpaint task status = %d, body = %s", status, payload)
	}
	var res SubmitImageEditTaskResult
	mustOK(t, json.Unmarshal(payload, &res))
	if !res.LinkedEdge || res.SourceNodeID != srcCanvas.Node.ID || res.Node.Node.Type != "image" {
		t.Fatalf("unexpected inpaint task result: %#v", res)
	}
	// Missing source_bounds resolved from source node layout on backend (10 + 224 + 36 = 270).
	if res.Node.X != 270 || res.Node.Y != 20 {
		t.Fatalf("placed position = (%v, %v), want (270, 20)", res.Node.X, res.Node.Y)
	}
	// Must not push onto Project Undo History.
	if st := must(services.Undo.State(ctx, proj.ID))(t); st.CanUndo || st.CanRedo {
		t.Fatalf("inpaint task touched undo history: %#v", st)
	}
	// Verify edge A -> B and slot 0 = node_reference, slot 1 = internal independent guide.
	if testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM node_references WHERE source_node_id=? AND target_node_id=?", srcCanvas.Node.ID, res.Node.Node.ID) != 1 {
		t.Fatal("expected A -> B node_references edge")
	}
	cfg := must(services.Nodes.GetNodeConfig(ctx, res.Node.Node.ID))(t)
	if len(cfg.References) != 2 || cfg.References[0].Kind != "node_reference" || cfg.References[0].SourceNodeID != srcCanvas.Node.ID ||
		cfg.References[1].Kind != "independent_asset" {
		t.Fatalf("unexpected created node config references: %#v", cfg.References)
	}
	guideID := cfg.References[1].AssetID
	guideAsset := must(services.Assets.GetAsset(ctx, guideID))(t)
	if guideAsset.Visibility != asset.VisibilityInternal {
		t.Fatalf("guide visibility = %q, want %q", guideAsset.Visibility, asset.VisibilityInternal)
	}
	// Internal guide must be excluded from visible Project Assets list.
	for _, item := range must(services.Assets.ListProjectAssets(ctx, proj.ID))(t) {
		if item.ID == guideID {
			t.Fatalf("internal guide leaked into ListProjectAssets: %#v", item)
		}
	}
	// Verify pending guide blob MIME was propagated into execution_snapshot_json.
	rows, err := services.Store.Query(ctx, `SELECT execution_snapshot_json FROM generation_tasks WHERE id=?`, res.Task.ID)
	mustOK(t, err)
	var snap generation.ExecutionSnapshot
	mustOK(t, json.Unmarshal([]byte(rows.Values[0][0].(string)), &snap))
	if len(snap.Inputs) != 2 || snap.Inputs[1].AssetID != guideID || snap.Inputs[1].MIMEType != "image/png" {
		t.Fatalf("snapshot inputs missing guide MIME: %#v", snap.Inputs)
	}

	settled := waitForTaskTerminal(t, services, res.Task.ID)
	if settled.Status != generation.TaskStatusSucceeded {
		t.Fatalf("inpaint task settled %s (%s), want succeeded", settled.Status, settled.ErrorCode)
	}
	completedNode := must(services.Nodes.GetNode(ctx, res.Node.Node.ID))(t)
	if completedNode.CurrentAssetID == "" || completedNode.Media == nil ||
		!completedNode.Media.HasMetadata || completedNode.Media.HasDerivation {
		t.Fatalf("completed inpaint node media flags = %#v", completedNode.Media)
	}
	if _, err := services.Libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: proj.ID,
		SourceNodeID: completedNode.ID, SourceAssetID: completedNode.CurrentAssetID,
		Name: "inpaint-recipe", NodeKind: "image",
	}); err != nil {
		t.Fatalf("SavePromptFromAsset failed on completed inpaint node: %v", err)
	}
	// Outbound request sent both images and compiled prompt to /v1/images/edits.
	reqs := fake.Requests("/v1/images/edits")
	if len(reqs) != 1 {
		t.Fatalf("expected 1 /v1/images/edits request, got %d", len(reqs))
	}
	if images, _ := reqs[0].JSON["images"].([]any); len(images) != 2 {
		t.Fatalf("expected 2 images in edit request, got %#v", reqs[0].JSON["images"])
	}
	if reqs[0].JSON["aspect_ratio"] != "auto" || reqs[0].JSON["area"] != "1K" {
		t.Fatalf("unexpected derived params in edit request: %#v", reqs[0].JSON)
	}
}

func TestImageEditHistoricalVersionUsesFixedIndependentAssetWithoutEdgeAndFailureKeepsNode(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetFault("/v1/image_generation", testkit.MiniMaxFault{
		Status: http.StatusUnprocessableEntity,
		Body:   `{"error":{"message":"blocked"}}`,
	})
	provider := createMediaProviderAtURL(t, services, "MiniMax Angle", fake.URL())

	proj := must(services.Projects.CreateProject(ctx, "历史版本视角与失败保留"))(t)
	currentAsset := mustImportPNG(t, services, proj.ID, "current.png", 2000, 1000, 40)
	histAsset := mustImportPNG(t, services, proj.ID, "hist.png", 10, 8, 90)
	srcCanvas := must(services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, currentAsset.ID, 50, 60))(t)
	insertImageVersion(t, services.Store, proj.ID, srcCanvas.Node.ID, "ver-hist", "task-hist", histAsset.ID, 1)

	// Target historical asset (differs from srcCanvas.CurrentAssetID) with image-01 (limit=1, no "auto", no resolution).
	res, err := services.SubmitImageAngleTask(ctx, SubmitImageAngleTaskRequest{
		ProjectID:     proj.ID,
		SourceNodeID:  srcCanvas.Node.ID,
		SourceAssetID: histAsset.ID,
		ProviderID:    provider.ID,
		ModelID:       "image-01",
		Azimuth:       45,
		Elevation:     10,
		Distance:      "medium_close",
		ExtraPrompt:   "keep lighting",
	})
	if err != nil {
		t.Fatalf("SubmitImageAngleTask(image-01) failed: %v", err)
	}
	if res.LinkedEdge {
		t.Fatal("historical preview version unexpectedly linked node_reference edge")
	}
	if testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM node_references WHERE target_node_id=?", res.Node.Node.ID) != 0 {
		t.Fatal("expected zero node_references rows for historical version")
	}
	cfg := must(services.Nodes.GetNodeConfig(ctx, res.Node.Node.ID))(t)
	if len(cfg.References) != 1 || cfg.References[0].Kind != "independent_asset" || cfg.References[0].AssetID != histAsset.ID {
		t.Fatalf("expected fixed independent_asset slot 0, got %#v", cfg.References)
	}
	// image-01 does not declare "auto" aspect_ratio or "resolution"; defaults must be preserved.
	if cfg.Params[generation.ParamKeyAspectRatio] != "16:9" {
		t.Fatalf("expected image-01 default aspect_ratio=16:9, got %v", cfg.Params)
	}
	if _, hasRes := cfg.Params[generation.ParamKeyResolution]; hasRes {
		t.Fatalf("unexpected unsupported resolution param injected into image-01 config: %v", cfg.Params)
	}
	if st := must(services.Undo.State(ctx, proj.ID))(t); st.CanUndo || st.CanRedo {
		t.Fatalf("angle task touched undo history: %#v", st)
	}

	settled := waitForTaskTerminal(t, services, res.Task.ID)
	if settled.Status != generation.TaskStatusFailed {
		t.Fatalf("expected failed status, got %s", settled.Status)
	}
	// Post-admission failure retains configured right-side node unlocked and ready for panel retry.
	retainedNode := must(services.Nodes.GetNode(ctx, res.Node.Node.ID))(t)
	if retainedNode.TypeLocked || retainedNode.CurrentAssetID != "" {
		t.Fatalf("failed node should remain unlocked and empty: %#v", retainedNode)
	}
	if err := generation.EnsureNodeWritable(ctx, services.Store, res.Node.Node.ID); err != nil {
		t.Fatalf("failed node should be writable: %v", err)
	}
}

func TestImageEditPreflightRejectionsAndLegacyEndpointsRemoved(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	origin := "http://localhost:5173"
	fake := testkit.NewMiniMaxFakeServer(t)
	provider := createMediaProviderAtURL(t, services, "MiniMax Guard", fake.URL())

	proj := must(services.Projects.CreateProject(ctx, "前置校验零残留"))(t)
	srcAsset := mustImportPNG(t, services, proj.ID, "src.png", 10, 8, 30)
	srcCanvas := must(services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, srcAsset.ID, 10, 20))(t)
	guidePNG := testkit.PNGShade(10, 8, 220)

	dbBefore := snapshotDB(t, services.Store)
	filesBefore := managedFiles(t, services.Media.Root())

	// Legacy synchronous endpoints are gone (404).
	for _, legacyPath := range []string{"/upload/image-inpaint-generate", "/upload/image-angle-node"} {
		endpoint := uploadEndpoint(t, services, legacyPath, origin, nil)
		status, _, _ := doMediaUpload(t, http.MethodPost, endpoint, origin, "application/json", []byte(`{}`))
		if status != http.StatusNotFound {
			t.Fatalf("%s status = %d, want 404", legacyPath, status)
		}
	}
	// /upload/derived-image-node rejects image_inpaint and image_angle.
	for _, op := range []string{"image_inpaint", "image_angle"} {
		status, payload := uploadDerived(t, services, origin, "image/png", map[string]string{
			"project_id": proj.ID, "source_node_id": srcCanvas.Node.ID, "source_asset_id": srcAsset.ID,
			"operation": op, "x": "270", "y": "20", "name": "x.png", "params": `{}`,
		}, testkit.PNG(10, 8))
		if status != http.StatusBadRequest {
			t.Fatalf("derived %s status = %d, body = %s", op, status, payload)
		}
		assertErrorCodePayload(t, "derived "+op, payload, "unsupported_derivation_operation")
	}

	// Preflight rejections on /upload/image-inpaint-task.
	for _, tc := range []struct {
		name     string
		badToken bool
		origin   string
		method   string
		fields   map[string]string
		guide    []byte
		wantHTTP int
		wantCode string
	}{
		{"bad token", true, origin, http.MethodPost, nil, guidePNG, http.StatusUnauthorized, ""},
		{"bad origin", false, "https://evil.example", http.MethodPost, nil, guidePNG, http.StatusForbidden, ""},
		{"get method", false, origin, http.MethodGet, nil, nil, http.StatusMethodNotAllowed, ""},
		{"prompt 4001 runes", false, origin, http.MethodPost, map[string]string{
			"project_id": proj.ID, "source_node_id": srcCanvas.Node.ID, "source_asset_id": srcAsset.ID,
			"provider_id": provider.ID, "model_id": "MiniMax-H3-Image", "prompt": strings.Repeat("字", 4001),
		}, guidePNG, http.StatusBadRequest, "inpaint_prompt_too_long"},
		{"image-01 lacks 2-image ref cap", false, origin, http.MethodPost, map[string]string{
			"project_id": proj.ID, "source_node_id": srcCanvas.Node.ID, "source_asset_id": srcAsset.ID,
			"provider_id": provider.ID, "model_id": "image-01", "prompt": "replace",
		}, guidePNG, http.StatusBadRequest, "unsupported_image_edit_model"},
		{"missing guide", false, origin, http.MethodPost, map[string]string{
			"project_id": proj.ID, "source_node_id": srcCanvas.Node.ID, "source_asset_id": srcAsset.ID,
			"provider_id": provider.ID, "model_id": "MiniMax-H3-Image", "prompt": "replace",
		}, nil, http.StatusBadRequest, "input_empty"},
		{"corrupt guide bytes", false, origin, http.MethodPost, map[string]string{
			"project_id": proj.ID, "source_node_id": srcCanvas.Node.ID, "source_asset_id": srcAsset.ID,
			"provider_id": provider.ID, "model_id": "MiniMax-H3-Image", "prompt": "replace",
		}, []byte("not-an-image"), http.StatusBadRequest, ""},
	} {
		status, body := postInpaintTask(t, ctx, services, tc.origin, tc.badToken, tc.method, tc.fields, "guide.png", tc.guide)
		if status != tc.wantHTTP {
			t.Fatalf("%s: status = %d, want %d, body = %s", tc.name, status, tc.wantHTTP, body)
		}
		if tc.wantCode != "" {
			assertErrorCodePayload(t, tc.name, body, tc.wantCode)
		}
	}

	// Preflight rejections on SubmitImageAngleTask.
	if _, err := services.SubmitImageAngleTask(ctx, SubmitImageAngleTaskRequest{
		ProjectID: proj.ID, SourceNodeID: srcCanvas.Node.ID, SourceAssetID: srcAsset.ID,
		ProviderID: provider.ID, ModelID: "MiniMax-H3-Image",
		Azimuth: 0, Elevation: 0, Distance: "original", ExtraPrompt: "",
	}); err == nil {
		t.Fatal("unchanged angle request should be rejected")
	}
	if _, err := services.SubmitImageAngleTask(ctx, SubmitImageAngleTaskRequest{
		ProjectID: proj.ID, SourceNodeID: srcCanvas.Node.ID, SourceAssetID: srcAsset.ID,
		ProviderID: provider.ID, ModelID: "MiniMax-H3-Image",
		Azimuth: 10, Elevation: 0, Distance: "original", ExtraPrompt: strings.Repeat("角", 4001),
	}); err == nil {
		t.Fatal("4001-rune angle extra prompt should be rejected")
	}

	// Zero DB, disk, undo, and remote residue after all preflight rejections.
	if !reflect.DeepEqual(dbBefore, snapshotDB(t, services.Store)) {
		t.Fatal("preflight rejections modified DB")
	}
	if !reflect.DeepEqual(filesBefore, managedFiles(t, services.Media.Root())) {
		t.Fatal("preflight rejections left files on disk")
	}
	if fake.Count("/v1/images/edits") != 0 || fake.Count("/v1/image_generation") != 0 {
		t.Fatal("preflight rejections invoked remote provider")
	}
	if st := must(services.Undo.State(ctx, proj.ID))(t); st.CanUndo || st.CanRedo {
		t.Fatalf("preflight rejections mutated undo stack: %#v", st)
	}
	// Verify errors returned by SubmitImageAngleTask wrap *platform.AppError cleanly.
	_, err := services.SubmitImageAngleTask(ctx, SubmitImageAngleTaskRequest{
		ProjectID: proj.ID, SourceNodeID: "missing", SourceAssetID: srcAsset.ID,
		ProviderID: provider.ID, ModelID: "MiniMax-H3-Image",
		Azimuth: 10, Elevation: 0, Distance: "original",
	})
	var appErr *platform.AppError
	if !errors.As(err, &appErr) || appErr.Code != "source_node_not_found" {
		t.Fatalf("missing source node err = %v, want source_node_not_found", err)
	}

	// Verify PrepareMedia cleanup when SubmitTask fails inside WithWrite (engine paused after guide prep).
	services.Catalog.PauseForQuit(ctx, 500*time.Millisecond)
	_, err = services.SubmitImageInpaintTask(ctx, SubmitImageInpaintTaskRequest{
		ProjectID: proj.ID, SourceNodeID: srcCanvas.Node.ID, SourceAssetID: srcAsset.ID,
		ProviderID: provider.ID, ModelID: "MiniMax-H3-Image",
		Prompt: "replace", GuideFileName: "guide.png", GuideMIME: "image/png", GuideData: guidePNG,
	})
	services.Catalog.ResumeFromQuit()
	if !errors.Is(err, generation.ErrTaskEnginePaused) {
		t.Fatalf("paused SubmitImageInpaintTask err = %v, want ErrTaskEnginePaused", err)
	}
	if !reflect.DeepEqual(dbBefore, snapshotDB(t, services.Store)) {
		t.Fatal("paused SubmitImageInpaintTask left DB residue")
	}
	if !reflect.DeepEqual(filesBefore, managedFiles(t, services.Media.Root())) {
		t.Fatal("paused SubmitImageInpaintTask left guide blob file on disk")
	}
}
