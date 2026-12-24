package app

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
)

type imageAngleUploadBody map[string]any

func validImageAngleUploadBody(projectID, sourceNodeID, sourceAssetID, providerID string) imageAngleUploadBody {
	return imageAngleUploadBody{
		"project_id":      projectID,
		"source_node_id":  sourceNodeID,
		"source_asset_id": sourceAssetID,
		"provider_id":     providerID,
		"model_id":        "MiniMax-H3-Image",
		"azimuth":         45,
		"elevation":       10,
		"distance":        "medium_close",
		"extra_prompt":    "保留发饰与光照",
		"x":               270.0,
		"y":               20.0,
	}
}

func encodeImageAngleUploadBody(t *testing.T, body imageAngleUploadBody) []byte {
	t.Helper()
	encoded, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	return encoded
}

func uploadImageAngleBody(t *testing.T, services *Services, origin string, body []byte) (int, []byte) {
	t.Helper()
	endpoint := uploadEndpoint(t, services, "/upload/image-angle-node", origin, nil)
	status, _, payload := doMediaUpload(t, http.MethodPost, endpoint, origin, "application/json", body)
	return status, payload
}

func decodeAppErrorPayload(t *testing.T, payload []byte) platform.AppErrorPayload {
	t.Helper()
	text := strings.TrimPrefix(string(payload), platform.AppErrorPrefix)
	if text == string(payload) {
		t.Fatalf("expected structured error payload, got %s", payload)
	}
	var decoded platform.AppErrorPayload
	mustOK(t, json.Unmarshal([]byte(text), &decoded))
	return decoded
}

func decodeDataURI(t *testing.T, value string) (string, []byte) {
	t.Helper()
	rest, found := strings.CutPrefix(value, "data:")
	if !found {
		t.Fatalf("not a data URI: %q", value)
	}
	header, encoded, found := strings.Cut(rest, ",")
	if !found || !strings.HasSuffix(header, ";base64") {
		t.Fatalf("invalid data URI header: %q", value)
	}
	decoded, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		t.Fatal(err)
	}
	return strings.TrimSuffix(header, ";base64"), decoded
}

func readAssetBytes(t *testing.T, services *Services, blobID string) []byte {
	t.Helper()
	reader, err := services.Assets.OpenBlob(context.Background(), blobID)
	mustOK(t, err)
	defer reader.Close()
	data, err := io.ReadAll(reader)
	mustOK(t, err)
	return data
}

func TestImageAngleUploadLifecyclePayloadUndoRedoEventsAndClone(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	origin := "http://localhost:5173"
	fake := testkit.NewMiniMaxFakeServer(t)
	output := testkit.PNG(16, 9)
	fake.SetMediaBytes(output, nil, nil)
	fake.SetUseDownloadURL(false)
	provider := createMediaProviderAtURL(t, services, "MiniMax 角度主账号", fake.URL())

	proj := must(services.Projects.CreateProject(ctx, "视角生成"))(t)
	srcAsset := mustImportPNG(t, services, proj.ID, "origin.png", 10, 8, 50)
	srcCanvas := must(services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, srcAsset.ID, 10, 20))(t)
	must(services.Nodes.RenameNode(ctx, srcCanvas.Node.ID, "主角正面"))(t)
	srcBefore := must(services.Nodes.GetNode(ctx, srcCanvas.Node.ID))(t)

	downstream := must(services.Projects.CreateCanvasNode(ctx, proj.ID, "image", 600, 20))(t)
	mustOK(t, services.Undo.AddNodeReference(ctx, srcCanvas.Node.ID, downstream.Node.ID))
	downstreamBefore := must(services.Nodes.GetNode(ctx, downstream.Node.ID))(t)

	body := validImageAngleUploadBody(proj.ID, srcCanvas.Node.ID, srcAsset.ID, provider.ID)
	recorder := testkit.NewChangeRecorder(t, services.Changes)
	status, payload := uploadImageAngleBody(t, services, origin, encodeImageAngleUploadBody(t, body))
	if status != http.StatusOK {
		t.Fatalf("image angle status = %d, body = %s", status, payload)
	}
	var result project.CreateDerivedImageNodeResult
	mustOK(t, json.Unmarshal(payload, &result))
	created := result.Node
	if result.SourceNodeID != srcCanvas.Node.ID ||
		created.X != 270 || created.Y != 20 || created.Width != 224 || created.Height != 126 ||
		created.ZIndex <= max(srcCanvas.ZIndex, downstream.ZIndex) ||
		created.Node.Type != "image" || !created.Node.TypeLocked || !created.Node.NameIsAuto ||
		created.Node.Name != "主角正面 Angle" || created.Node.SelectedVersionID != "" ||
		created.Node.NextVersionNumber != 1 || created.Node.Media == nil ||
		!created.Node.Media.HasDerivation || created.Node.Media.HasMetadata ||
		created.Node.Media.MIMEType != "image/png" || !strings.HasSuffix(created.Node.Media.Name, "-angle.png") {
		t.Fatalf("image angle result = %#v", result)
	}
	if created.Node.Media.Name != "主角正面-angle.png" {
		t.Fatalf("created media name = %q", created.Node.Media.Name)
	}
	if created.Node.Config == nil || len(created.Node.Config.References) != 1 ||
		created.Node.Config.References[0].Kind != "node_reference" ||
		created.Node.Config.References[0].SourceNodeID != srcCanvas.Node.ID {
		t.Fatalf("created config = %#v", created.Node.Config)
	}
	if testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM generation_tasks WHERE project_id=?", proj.ID) != 0 {
		t.Fatal("image angle created generation_tasks rows")
	}

	resp, err := http.Get(created.Node.Media.MediaURL)
	mustOK(t, err)
	fetched, err := io.ReadAll(resp.Body)
	resp.Body.Close()
	mustOK(t, err)
	if resp.StatusCode != http.StatusOK || !bytes.Equal(fetched, output) {
		t.Fatalf("created media fetch status=%d len=%d", resp.StatusCode, len(fetched))
	}

	storedAsset := must(services.Assets.GetAsset(ctx, created.Node.CurrentAssetID))(t)
	if storedAsset.HasMetadata || !storedAsset.HasDerivation || storedAsset.MIMEType != "image/png" ||
		storedAsset.Width != 16 || storedAsset.Height != 9 {
		t.Fatalf("stored asset = %#v", storedAsset)
	}
	if meta := must(services.Assets.GetAssetMetadata(ctx, storedAsset.ID))(t); meta != nil {
		t.Fatalf("angle asset unexpectedly has metadata: %#v", meta)
	}
	if _, err := services.Libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: proj.ID, SourceNodeID: created.Node.ID,
		SourceAssetID: storedAsset.ID, Name: "should fail", NodeKind: "image",
	}); !errors.Is(err, library.ErrNoAssetMetadata) {
		t.Fatalf("SavePromptFromAsset err = %v, want ErrNoAssetMetadata", err)
	}
	derivation := must(services.Assets.GetAssetDerivation(ctx, storedAsset.ID))(t)
	if derivation == nil || derivation.Operation != node.DerivationOpImageAngle ||
		len(derivation.Inputs) != 1 || derivation.Inputs[0].InputAssetID != srcAsset.ID ||
		derivation.Inputs[0].Role != "source" || derivation.Inputs[0].Removed {
		t.Fatalf("derivation = %#v", derivation)
	}
	resolvedModel := services.Catalog.ResolveModelForNode(ctx, provider.ID, "MiniMax-H3-Image", "image")
	expectedParams, err := json.Marshal(node.ImageAngleParams{
		Azimuth: 45, Elevation: 10, Distance: "medium_close", ExtraPrompt: "保留发饰与光照",
		ProviderID: provider.ID, ProviderName: "MiniMax 角度主账号",
		ModelID: "MiniMax-H3-Image", ModelDisplayName: resolvedModel.ModelDisplayName,
		Resolution: "1K", SourceWidth: 10, SourceHeight: 8,
	})
	mustOK(t, err)
	if derivation.ParamsJSON != string(expectedParams) {
		t.Fatalf("derivation params = %s, want %s", derivation.ParamsJSON, expectedParams)
	}

	reqs := fake.Requests("/v1/images/edits")
	if len(reqs) != 1 {
		t.Fatalf("fake /v1/images/edits requests = %d", len(reqs))
	}
	req := reqs[0]
	if req.Auth != "Bearer assembly-media-key" || req.JSON["model"] != "MiniMax-H3-Image" ||
		req.JSON["area"] != "1K" || req.JSON["aspect_ratio"] != "auto" || req.JSON["n"] != float64(1) {
		t.Fatalf("request json = %#v auth=%q", req.JSON, req.Auth)
	}
	wantPrompt := generation.CompileImageAnglePrompt(45, 10, "medium_close", "保留发饰与光照")
	if req.JSON["prompt"] != wantPrompt {
		t.Fatalf("request prompt = %q, want %q", req.JSON["prompt"], wantPrompt)
	}
	images, ok := req.JSON["images"].([]any)
	if !ok || len(images) != 1 {
		t.Fatalf("request images = %#v", req.JSON["images"])
	}
	imageURL, _ := images[0].(map[string]any)["image_url"].(string)
	mime, decoded := decodeDataURI(t, imageURL)
	if mime != "image/png" || !bytes.Equal(decoded, readAssetBytes(t, services, srcAsset.BlobID)) {
		t.Fatalf("request image data URI mismatch (mime=%s len=%d)", mime, len(decoded))
	}

	changes := recorder.Snapshot()
	var sawAsset, sawCanvas, sawNewNode, sawUndo bool
	for _, ev := range changes {
		if ev.Resource == platform.NodeResource && ev.ID == srcCanvas.Node.ID {
			t.Fatalf("source node received unexpected event: %#v", ev)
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
		t.Fatalf("missing events in %#v", changes)
	}
	if !reflect.DeepEqual(srcBefore, must(services.Nodes.GetNode(ctx, srcCanvas.Node.ID))(t)) ||
		!reflect.DeepEqual(downstreamBefore, must(services.Nodes.GetNode(ctx, downstream.Node.ID))(t)) {
		t.Fatal("source node or downstream edge mutated")
	}

	// 单步撤销/重做复用 create_node
	full := must(services.Nodes.GetNode(ctx, created.Node.ID))(t)
	origSlotID := full.Config.References[0].ID
	undone := must(services.Undo.Undo(ctx, proj.ID))(t)
	if !undone.Applied || undone.Kind != undo.KindCreateNode {
		t.Fatalf("undo = %#v", undone)
	}
	if _, err := services.Nodes.GetNode(ctx, created.Node.ID); err == nil {
		t.Fatal("angle node survived undo")
	}
	if testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM node_references WHERE target_node_id=?", created.Node.ID) != 0 {
		t.Fatal("angle reference edge survived undo")
	}
	if _, err := services.Assets.GetAsset(ctx, storedAsset.ID); err != nil {
		t.Fatalf("angle asset lost on undo: %v", err)
	}
	redone := must(services.Undo.Redo(ctx, proj.ID))(t)
	if !redone.Applied || redone.Kind != undo.KindCreateNode || redone.TargetNodeID != created.Node.ID || redone.NoticeCode != "" {
		t.Fatalf("redo = %#v", redone)
	}
	restored := must(services.Nodes.GetNode(ctx, created.Node.ID))(t)
	if restored.ID != full.ID || restored.Name != full.Name || restored.NameIsAuto != full.NameIsAuto ||
		restored.CurrentAssetID != full.CurrentAssetID || !restored.TypeLocked ||
		restored.Config == nil || len(restored.Config.References) != 1 ||
		restored.Config.References[0].ID != origSlotID ||
		restored.Config.References[0].SourceNodeID != srcCanvas.Node.ID {
		t.Fatalf("restored = %#v, want slot %s", restored, origSlotID)
	}

	// 项目克隆完整复制 image_angle 衍生来源并重映射输入素材
	clonedProj := must(services.Projects.DuplicateProject(ctx, proj.ID, "Copy"))(t)
	clonedCanvas := must(services.Projects.GetCanvas(ctx, clonedProj.ID))(t)
	var clonedAngleAssetID, clonedSrcAssetID string
	for _, item := range clonedCanvas.Nodes {
		switch item.Node.Name {
		case "主角正面 Angle":
			clonedAngleAssetID = item.Node.CurrentAssetID
		case "主角正面":
			clonedSrcAssetID = item.Node.CurrentAssetID
		}
	}
	if clonedAngleAssetID == "" || clonedSrcAssetID == "" || clonedSrcAssetID == srcAsset.ID {
		t.Fatalf("cloned assets missing or unremapped: angle=%q src=%q", clonedAngleAssetID, clonedSrcAssetID)
	}
	clonedAsset := must(services.Assets.GetAsset(ctx, clonedAngleAssetID))(t)
	clonedDeriv := must(services.Assets.GetAssetDerivation(ctx, clonedAngleAssetID))(t)
	if clonedAsset.HasMetadata || !clonedAsset.HasDerivation || clonedDeriv == nil ||
		clonedDeriv.Operation != node.DerivationOpImageAngle || clonedDeriv.ParamsJSON != string(expectedParams) ||
		len(clonedDeriv.Inputs) != 1 || clonedDeriv.Inputs[0].InputAssetID != clonedSrcAssetID || clonedDeriv.Inputs[0].Removed {
		t.Fatalf("cloned derivation = asset(%v,%v) deriv(%#v)", clonedAsset.HasMetadata, clonedAsset.HasDerivation, clonedDeriv)
	}
}

func fetchMediaBytes(t *testing.T, mediaURL string) []byte {
	t.Helper()
	response, err := http.Get(mediaURL)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	data, readErr := io.ReadAll(response.Body)
	if readErr != nil {
		t.Fatal(readErr)
	}
	if response.StatusCode != http.StatusOK {
		t.Fatalf("media GET %s status = %d", mediaURL, response.StatusCode)
	}
	return data
}

func TestDerivedImageUploadEndpointRejectsImageAngleOperation(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	origin := "http://localhost:5173"
	proj := must(services.Projects.CreateProject(ctx, "拒绝派生角度操作"))(t)
	srcAsset := mustImportPNG(t, services, proj.ID, "angle-op-source.png", 10, 8, 50)
	srcNode := must(services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, srcAsset.ID, 10, 20))(t)

	dbBefore := snapshotDB(t, services.Store)
	filesBefore := managedFiles(t, services.Media.Root())
	status, payload := uploadDerived(t, services, origin, "image/png", map[string]string{
		"project_id":      proj.ID,
		"source_node_id":  srcNode.Node.ID,
		"source_asset_id": srcAsset.ID,
		"operation":       node.DerivationOpImageAngle,
		"x":               "270",
		"y":               "20",
		"name":            "angle.png",
		"params":          `{}`,
	}, testkit.PNG(5, 4))
	if status != http.StatusBadRequest {
		t.Fatalf("image_angle via derived endpoint status = %d, body = %s", status, payload)
	}
	assertErrorCodePayload(t, "derived image angle operation", payload, "unsupported_derivation_operation")
	if !reflect.DeepEqual(dbBefore, snapshotDB(t, services.Store)) {
		t.Fatal("rejected derived image_angle operation changed DB")
	}
	if !reflect.DeepEqual(filesBefore, managedFiles(t, services.Media.Root())) {
		t.Fatal("rejected derived image_angle operation changed managed files")
	}
	if st := must(services.Undo.State(ctx, proj.ID))(t); st.CanUndo || st.CanRedo {
		t.Fatalf("rejected derived image_angle operation changed undo state: %#v", st)
	}
}

func TestImageAngleUploadResolutionMappingsURLAndBase64Outputs(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	origin := "http://localhost:5173"
	fake := testkit.NewMiniMaxFakeServer(t)
	provider := createMediaProviderAtURL(t, services, "MiniMax 角度分辨率", fake.URL())
	proj := must(services.Projects.CreateProject(ctx, "角度分辨率映射"))(t)

	directFirst := testkit.PNG(9, 7)
	directSecond := testkit.PNG(11, 5)
	directItemsBody, err := json.Marshal(map[string]any{
		"data": []map[string]any{
			{"b64_json": base64.StdEncoding.EncodeToString(directFirst)},
			{"b64_json": base64.StdEncoding.EncodeToString(directSecond)},
		},
	})
	mustOK(t, err)

	type scenario struct {
		name           string
		sourceWidth    int
		sourceHeight   int
		output         []byte
		wantArea       string
		wantExt        string
		wantMIME       string
		wantWidth      int
		wantHeight     int
		wantDownloads  int
		useDownloadURL bool
		faultBody      string
	}
	scenarios := []scenario{
		{
			name: "res-1k-boundary", sourceWidth: 1500, sourceHeight: 1000,
			output: testkit.PNG(16, 12), wantArea: "1K", wantExt: ".png", wantMIME: "image/png",
			wantWidth: 16, wantHeight: 12, wantDownloads: 1, useDownloadURL: true,
		},
		{
			name: "res-2k-url-jpeg-sniff",
			// 2000x1000=2MP -> 2K；fake /media 响应 Content-Type 为 image/png 但字节是 JPEG，须按真实解码识别
			sourceWidth: 2000, sourceHeight: 1000,
			output: jpegBytes(t, 12, 9), wantArea: "2K", wantExt: ".jpg", wantMIME: "image/jpeg",
			wantWidth: 12, wantHeight: 9, wantDownloads: 1, useDownloadURL: true,
		},
		{
			name: "res-4k-b64-gif", sourceWidth: 2300, sourceHeight: 2000,
			output: gifBytes(t, 8, 8), wantArea: "4K", wantExt: ".gif", wantMIME: "image/gif",
			wantWidth: 8, wantHeight: 8, wantDownloads: 0, useDownloadURL: false,
		},
		{
			name: "direct-items-first-success", sourceWidth: 10, sourceHeight: 8,
			output: directFirst, wantArea: "1K", wantExt: ".png", wantMIME: "image/png",
			wantWidth: 9, wantHeight: 7, wantDownloads: 0, useDownloadURL: false,
			faultBody: string(directItemsBody),
		},
	}
	for _, tc := range scenarios {
		fake.ClearFault("/v1/images/edits")
		fake.ClearFault("/media/out.png")
		fake.ResetRequests()
		fake.SetUseDownloadURL(tc.useDownloadURL)
		fake.SetMediaBytes(tc.output, nil, nil)
		if tc.faultBody != "" {
			fake.SetFault("/v1/images/edits", testkit.MiniMaxFault{
				Status: http.StatusOK, ContentType: "application/json", Body: tc.faultBody,
			})
		}
		srcAsset := mustImportPNG(t, services, proj.ID, tc.name+".png", tc.sourceWidth, tc.sourceHeight, 60)
		srcNode := must(services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, srcAsset.ID, 0, 0))(t)
		body := validImageAngleUploadBody(proj.ID, srcNode.Node.ID, srcAsset.ID, provider.ID)
		status, payload := uploadImageAngleBody(t, services, origin, encodeImageAngleUploadBody(t, body))
		if status != http.StatusOK {
			t.Fatalf("%s: status = %d, body = %s", tc.name, status, payload)
		}
		var result project.CreateDerivedImageNodeResult
		mustOK(t, json.Unmarshal(payload, &result))
		created := result.Node
		if created.Node.Name != srcNode.Node.Name+" Angle" || created.Node.Media == nil ||
			created.Node.Media.MIMEType != tc.wantMIME ||
			created.Node.Media.Width != tc.wantWidth || created.Node.Media.Height != tc.wantHeight ||
			created.Node.Media.Name != srcNode.Node.Name+"-angle"+tc.wantExt ||
			!created.Node.Media.HasDerivation || created.Node.Media.HasMetadata {
			t.Fatalf("%s: created node = %#v", tc.name, created)
		}
		if fetched := fetchMediaBytes(t, created.Node.Media.MediaURL); !bytes.Equal(fetched, tc.output) {
			t.Fatalf("%s: media bytes mismatch (got %d bytes, want %d)", tc.name, len(fetched), len(tc.output))
		}
		archived := must(services.Assets.GetAsset(ctx, created.Node.CurrentAssetID))(t)
		if archived.MIMEType != tc.wantMIME || archived.Width != tc.wantWidth || archived.Height != tc.wantHeight ||
			archived.HasMetadata || !archived.HasDerivation {
			t.Fatalf("%s: archived asset = %#v", tc.name, archived)
		}
		derivation := must(services.Assets.GetAssetDerivation(ctx, archived.ID))(t)
		if derivation == nil || derivation.Operation != node.DerivationOpImageAngle {
			t.Fatalf("%s: derivation = %#v", tc.name, derivation)
		}
		var params node.ImageAngleParams
		mustOK(t, json.Unmarshal([]byte(derivation.ParamsJSON), &params))
		if params.Resolution != tc.wantArea || params.SourceWidth != tc.sourceWidth || params.SourceHeight != tc.sourceHeight ||
			params.Azimuth != 45 || params.Elevation != 10 || params.Distance != "medium_close" ||
			params.ExtraPrompt != "保留发饰与光照" || params.ProviderID != provider.ID ||
			params.ProviderName != "MiniMax 角度分辨率" || params.ModelID != "MiniMax-H3-Image" {
			t.Fatalf("%s: derivation params = %#v", tc.name, params)
		}

		reqs := fake.Requests("/v1/images/edits")
		if len(reqs) != 1 {
			t.Fatalf("%s: /v1/images/edits count = %d", tc.name, len(reqs))
		}
		req := reqs[0]
		if req.JSON["model"] != "MiniMax-H3-Image" || req.JSON["area"] != tc.wantArea ||
			req.JSON["aspect_ratio"] != "auto" || req.JSON["n"] != float64(1) {
			t.Fatalf("%s: request json = %#v", tc.name, req.JSON)
		}
		images, ok := req.JSON["images"].([]any)
		if !ok || len(images) != 1 {
			t.Fatalf("%s: request images = %#v", tc.name, req.JSON["images"])
		}
		imageEntry, ok := images[0].(map[string]any)
		if !ok {
			t.Fatalf("%s: request image entry = %#v", tc.name, images[0])
		}
		imageURL, _ := imageEntry["image_url"].(string)
		dataMIME, decoded := decodeDataURI(t, imageURL)
		if dataMIME != "image/png" || !bytes.Equal(decoded, readAssetBytes(t, services, srcAsset.BlobID)) {
			t.Fatalf("%s: request data URI mismatch (mime=%s len=%d)", tc.name, dataMIME, len(decoded))
		}
		downloads := fake.Requests("/media/out.png")
		if len(downloads) != tc.wantDownloads {
			t.Fatalf("%s: media downloads = %d, want %d", tc.name, len(downloads), tc.wantDownloads)
		}
		if tc.wantDownloads > 0 && (downloads[0].Method != http.MethodGet || downloads[0].Auth != "Bearer assembly-media-key") {
			t.Fatalf("%s: download request = %#v", tc.name, downloads[0])
		}
	}
	if count := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM generation_tasks WHERE project_id=?", proj.ID); count != 0 {
		t.Fatalf("image angle uploads created %d generation_tasks rows", count)
	}
}

func TestImageAngleUploadRemoteErrorMappingLeavesZeroResidue(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	origin := "http://localhost:5173"
	fake := testkit.NewMiniMaxFakeServer(t)
	provider := createMediaProviderAtURL(t, services, "MiniMax 角度错误映射", fake.URL())
	proj := must(services.Projects.CreateProject(ctx, "角度错误映射"))(t)
	srcAsset := mustImportPNG(t, services, proj.ID, "err-src.png", 10, 8, 40)
	srcNode := must(services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, srcAsset.ID, 0, 0))(t)
	validBody := encodeImageAngleUploadBody(t, validImageAngleUploadBody(proj.ID, srcNode.Node.ID, srcAsset.ID, provider.ID))
	srcBefore := must(services.Nodes.GetNode(ctx, srcNode.Node.ID))(t)
	pngOne := base64.StdEncoding.EncodeToString(testkit.PNG(6, 6))

	type errorCase struct {
		name          string
		setup         func()
		wantCode      string
		wantParams    map[string]string
		wantDownloads int
	}
	cases := []errorCase{
		{
			name: "401 auth_failed",
			setup: func() {
				fake.SetUseDownloadURL(false)
				fake.SetFault("/v1/images/edits", testkit.MiniMaxFault{
					Status: http.StatusUnauthorized, Body: `{"error":{"message":"unauthorized"}}`,
				})
			},
			wantCode: "auth_failed",
		},
		{
			name: "429 rate_limited",
			setup: func() {
				fake.SetUseDownloadURL(false)
				fake.SetFault("/v1/images/edits", testkit.MiniMaxFault{
					Status: http.StatusTooManyRequests, Body: `{"error":{"message":"too many requests"}}`,
				})
			},
			wantCode: "rate_limited",
		},
		{
			name: "422 content_safety_rejected",
			setup: func() {
				fake.SetUseDownloadURL(false)
				fake.SetFault("/v1/images/edits", testkit.MiniMaxFault{
					Status: http.StatusUnprocessableEntity, Body: `{"error":{"message":"sensitive content"}}`,
				})
			},
			wantCode: "content_safety_rejected",
		},
		{
			name: "200 business 1008 insufficient_balance",
			setup: func() {
				fake.SetUseDownloadURL(false)
				fake.SetFault("/v1/images/edits", testkit.MiniMaxFault{
					Status: http.StatusOK, Body: `{"base_resp":{"status_code":1008,"status_msg":"insufficient balance"}}`,
				})
			},
			wantCode: "insufficient_balance",
		},
		{
			name: "200 business 1026 content_safety_rejected",
			setup: func() {
				fake.SetUseDownloadURL(false)
				fake.SetFault("/v1/images/edits", testkit.MiniMaxFault{
					Status: http.StatusOK, Body: `{"base_resp":{"status_code":1026,"status_msg":"content safety"}}`,
				})
			},
			wantCode: "content_safety_rejected",
		},
		{
			name: "200 empty data",
			setup: func() {
				fake.SetUseDownloadURL(false)
				fake.SetFault("/v1/images/edits", testkit.MiniMaxFault{
					Status: http.StatusOK, Body: `{"data":[]}`,
				})
			},
			wantCode: "empty_image_output",
		},
		{
			name: "400 remote detail preserved",
			setup: func() {
				fake.SetUseDownloadURL(false)
				fake.SetFault("/v1/images/edits", testkit.MiniMaxFault{
					Status: http.StatusBadRequest, Body: `{"error":{"message":"bad input"}}`,
				})
			},
			wantCode:   "remote_rejected_request_detail",
			wantParams: map[string]string{"detail": "bad input", "status": "400"},
		},
		{
			name: "503 remote_server_error",
			setup: func() {
				fake.SetUseDownloadURL(false)
				fake.SetFault("/v1/images/edits", testkit.MiniMaxFault{
					Status: http.StatusServiceUnavailable, Body: `{"error":{"message":"upstream unavailable"}}`,
				})
			},
			wantCode:   "remote_server_error",
			wantParams: map[string]string{"status": "503"},
		},
		{
			name: "direct items first error",
			setup: func() {
				fake.SetUseDownloadURL(false)
				body, err := json.Marshal(map[string]any{
					"data": []map[string]any{
						{"error": map[string]any{"message": "first angle failed"}},
						{"b64_json": pngOne},
					},
				})
				mustOK(t, err)
				fake.SetFault("/v1/images/edits", testkit.MiniMaxFault{
					Status: http.StatusOK, ContentType: "application/json", Body: string(body),
				})
			},
			wantCode:   "remote_rejected_request_detail",
			wantParams: map[string]string{"detail": "first angle failed", "status": "400"},
		},
		{
			name: "download 404 direct_output_url_expired",
			setup: func() {
				fake.SetUseDownloadURL(true)
				fake.SetMediaBytes(testkit.PNG(6, 6), nil, nil)
				fake.SetFault("/media/out.png", testkit.MiniMaxFault{
					Status: http.StatusNotFound, Body: "missing",
				})
			},
			wantCode:      "direct_output_url_expired",
			wantDownloads: 1,
		},
		{
			name: "download 503 remote_server_error",
			setup: func() {
				fake.SetUseDownloadURL(true)
				fake.SetMediaBytes(testkit.PNG(6, 6), nil, nil)
				fake.SetFault("/media/out.png", testkit.MiniMaxFault{
					Status: http.StatusServiceUnavailable, Body: "unavailable",
				})
			},
			wantCode:      "remote_server_error",
			wantParams:    map[string]string{"status": "503"},
			wantDownloads: 1,
		},
	}

	dbBefore := snapshotDB(t, services.Store)
	filesBefore := managedFiles(t, services.Media.Root())
	for _, tc := range cases {
		fake.ClearFault("/v1/images/edits")
		fake.ClearFault("/media/out.png")
		fake.SetUseDownloadURL(false)
		fake.SetMediaBytes(testkit.PNG(6, 6), nil, nil)
		fake.ResetRequests()
		tc.setup()
		status, payload := uploadImageAngleBody(t, services, origin, validBody)
		if status != http.StatusBadRequest {
			t.Fatalf("%s: status = %d, body = %s", tc.name, status, payload)
		}
		decoded := decodeAppErrorPayload(t, payload)
		if decoded.Code != tc.wantCode {
			t.Fatalf("%s: code = %q, want %q, payload = %s", tc.name, decoded.Code, tc.wantCode, payload)
		}
		for key, want := range tc.wantParams {
			if decoded.Params[key] != want {
				t.Fatalf("%s: params[%q] = %q, want %q (params=%v)", tc.name, key, decoded.Params[key], want, decoded.Params)
			}
		}
		if got := fake.Count("/v1/images/edits"); got != 1 {
			t.Fatalf("%s: /v1/images/edits count = %d, want 1", tc.name, got)
		}
		if got := fake.Count("/media/out.png"); got != tc.wantDownloads {
			t.Fatalf("%s: /media/out.png count = %d, want %d", tc.name, got, tc.wantDownloads)
		}
		if !reflect.DeepEqual(dbBefore, snapshotDB(t, services.Store)) {
			t.Fatalf("%s: DB changed after remote error", tc.name)
		}
		if !reflect.DeepEqual(filesBefore, managedFiles(t, services.Media.Root())) {
			t.Fatalf("%s: managed files changed after remote error", tc.name)
		}
		if st := must(services.Undo.State(ctx, proj.ID))(t); st.CanUndo || st.CanRedo {
			t.Fatalf("%s: undo state changed after remote error: %#v", tc.name, st)
		}
		if !reflect.DeepEqual(srcBefore, must(services.Nodes.GetNode(ctx, srcNode.Node.ID))(t)) {
			t.Fatalf("%s: source node mutated after remote error", tc.name)
		}
		if count := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM generation_tasks WHERE project_id=?", proj.ID); count != 0 {
			t.Fatalf("%s: created %d generation_tasks rows", tc.name, count)
		}
	}
	fake.ClearFault("/v1/images/edits")
	fake.ClearFault("/media/out.png")
}

func TestImageAngleUploadRejectionsLeaveZeroResidue(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	origin := "http://localhost:5173"
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetUseDownloadURL(false)
	fake.SetMediaBytes(testkit.PNG(6, 6), nil, nil)
	provider := createMediaProviderAtURL(t, services, "MiniMax 角度拒绝", fake.URL())

	projA := must(services.Projects.CreateProject(ctx, "角度拒绝A"))(t)
	projB := must(services.Projects.CreateProject(ctx, "角度拒绝B"))(t)
	srcAssetA := mustImportPNG(t, services, projA.ID, "reject-a.png", 10, 8, 40)
	srcAssetB := mustImportPNG(t, services, projB.ID, "reject-b.png", 10, 8, 80)
	srcNodeA := must(services.Projects.CreateCanvasNodeFromAsset(ctx, projA.ID, srcAssetA.ID, 0, 0))(t)
	srcNodeB := must(services.Projects.CreateCanvasNodeFromAsset(ctx, projB.ID, srcAssetB.ID, 0, 0))(t)
	textNodeA := must(services.Projects.CreateCanvasNode(ctx, projA.ID, "text", 0, 100))(t)
	pendingA := must(services.Assets.BeginPendingUpload(ctx, projA.ID, "image", "pending.png"))(t)
	wavPrepared := must(services.Assets.PrepareMedia(ctx, projA.ID, "audio.wav", "audio/wav", bytes.NewReader(testkit.MinimalWAV()), "audio"))(t)
	defer wavPrepared.Release()
	mustExec(t, services.Store, wavPrepared.Statements...)
	wavPrepared.Commit()

	disabledProvider := createMediaProviderAtURL(t, services, "MiniMax 禁用模型账号", fake.URL())
	disabledModels := allMiniMaxAssemblyModels()
	for index := range disabledModels {
		if disabledModels[index].ModelID == "MiniMax-H3-Image" {
			disabledModels[index].Enabled = false
		}
	}
	must(services.Catalog.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: disabledProvider.ID, Name: disabledProvider.Name, SiteID: disabledProvider.SiteID,
		BaseURL: disabledProvider.BaseURL, APIKeyMode: generation.UpdateAPIKeyModeKeep, Models: disabledModels,
	}))(t)

	baseBody := validImageAngleUploadBody(projA.ID, srcNodeA.Node.ID, srcAssetA.ID, provider.ID)
	validEncoded := encodeImageAngleUploadBody(t, baseBody)
	cloneBase := func() imageAngleUploadBody {
		cloned := make(imageAngleUploadBody, len(baseBody))
		for key, value := range baseBody {
			cloned[key] = value
		}
		return cloned
	}
	unknown := cloneBase()
	unknown["unexpected"] = true

	dbBefore := snapshotDB(t, services.Store)
	filesBefore := managedFiles(t, services.Media.Root())

	// 鉴权与路由边界
	endpoint := uploadEndpoint(t, services, "/upload/image-angle-node", origin, nil)
	if status, _, _ := doMediaUpload(t, http.MethodPost, strings.Replace(endpoint, "token=", "token=invalid", 1), origin, "application/json", validEncoded); status != http.StatusUnauthorized {
		t.Fatalf("bad token status = %d, want 401", status)
	}
	if status, _, _ := doMediaUpload(t, http.MethodPost, endpoint, "https://evil.example", "application/json", validEncoded); status != http.StatusForbidden {
		t.Fatalf("bad origin status = %d, want 403", status)
	}
	if status, _, _ := doMediaUpload(t, http.MethodGet, endpoint, origin, "application/json", nil); status != http.StatusMethodNotAllowed {
		t.Fatalf("GET image-angle-node status = %d, want 405", status)
	}

	oversized := append(bytes.Repeat([]byte(" "), 64<<10+1), validEncoded...)
	trailingObject := append(append([]byte(nil), validEncoded...), []byte("{}")...)
	trailingGarbage := append(append([]byte(nil), validEncoded...), []byte("x")...)
	xOverflow := bytes.Replace(validEncoded, []byte(`"x":270`), []byte(`"x":1e999`), 1)
	if bytes.Equal(xOverflow, validEncoded) {
		t.Fatal("test fixture x overflow replacement did not match")
	}

	rawCases := []struct {
		name     string
		body     []byte
		wantCode string
	}{
		{"empty body", nil, "invalid_request_body"},
		{"malformed json", []byte("{"), "invalid_request_body"},
		{"null body", []byte("null"), "invalid_request_body"},
		{"array body", []byte("[]"), "invalid_request_body"},
		{"string body", []byte(`"x"`), "invalid_request_body"},
		{"trailing object", trailingObject, "invalid_request_body"},
		{"trailing garbage", trailingGarbage, "invalid_request_body"},
		{"unknown field", encodeImageAngleUploadBody(t, unknown), "invalid_request_body"},
		{"oversized body", oversized, "invalid_request_body"},
		{"x overflow raw", xOverflow, "invalid_request_body"},
	}
	for _, tc := range rawCases {
		status, payload := uploadImageAngleBody(t, services, origin, tc.body)
		if status != http.StatusBadRequest {
			t.Fatalf("%s: status = %d, body = %s", tc.name, status, payload)
		}
		assertErrorCodePayload(t, tc.name, payload, tc.wantCode)
	}

	mutationCases := []struct {
		name     string
		mutate   func(imageAngleUploadBody)
		wantCode string
	}{
		{"missing project id", func(b imageAngleUploadBody) { delete(b, "project_id") }, "project_id_required"},
		{"blank project id", func(b imageAngleUploadBody) { b["project_id"] = "   " }, "project_id_required"},
		{"missing source node id", func(b imageAngleUploadBody) { delete(b, "source_node_id") }, "source_node_id_required"},
		{"missing source asset id", func(b imageAngleUploadBody) { delete(b, "source_asset_id") }, "asset_id_required"},
		{"missing provider id", func(b imageAngleUploadBody) { delete(b, "provider_id") }, "provider_id_required"},
		{"blank provider id", func(b imageAngleUploadBody) { b["provider_id"] = "  " }, "provider_id_required"},
		{"missing model id", func(b imageAngleUploadBody) { delete(b, "model_id") }, "model_id_required"},
		{"blank model id", func(b imageAngleUploadBody) { b["model_id"] = "  " }, "model_id_required"},
		{"missing azimuth", func(b imageAngleUploadBody) { delete(b, "azimuth") }, "invalid_derivation_params"},
		{"missing elevation", func(b imageAngleUploadBody) { delete(b, "elevation") }, "invalid_derivation_params"},
		{"missing distance", func(b imageAngleUploadBody) { delete(b, "distance") }, "invalid_derivation_params"},
		{"null azimuth", func(b imageAngleUploadBody) { b["azimuth"] = nil }, "invalid_derivation_params"},
		{"azimuth above max", func(b imageAngleUploadBody) { b["azimuth"] = 181 }, "invalid_derivation_params"},
		{"azimuth below min", func(b imageAngleUploadBody) { b["azimuth"] = -181 }, "invalid_derivation_params"},
		{"elevation above max", func(b imageAngleUploadBody) { b["elevation"] = 61 }, "invalid_derivation_params"},
		{"elevation below min", func(b imageAngleUploadBody) { b["elevation"] = -61 }, "invalid_derivation_params"},
		{"unknown distance", func(b imageAngleUploadBody) { b["distance"] = "zoom" }, "invalid_derivation_params"},
		{
			"unchanged guard", func(b imageAngleUploadBody) {
				b["azimuth"], b["elevation"], b["distance"] = 0, 0, "original"
				delete(b, "extra_prompt")
			}, "invalid_derivation_params",
		},
		{
			"blank extra prompt unchanged guard", func(b imageAngleUploadBody) {
				b["azimuth"], b["elevation"], b["distance"], b["extra_prompt"] = 0, 0, "original", " \t\n "
			}, "invalid_derivation_params",
		},
		{"extra prompt too long", func(b imageAngleUploadBody) { b["extra_prompt"] = strings.Repeat("角", 4001) }, "invalid_derivation_params"},
		{"missing x", func(b imageAngleUploadBody) { delete(b, "x") }, "invalid_canvas_position"},
		{"missing y", func(b imageAngleUploadBody) { delete(b, "y") }, "invalid_canvas_position"},
		{"null x", func(b imageAngleUploadBody) { b["x"] = nil }, "invalid_canvas_position"},
		{"null y", func(b imageAngleUploadBody) { b["y"] = nil }, "invalid_canvas_position"},
		{"wrong azimuth type", func(b imageAngleUploadBody) { b["azimuth"] = "45" }, "invalid_request_body"},
		{"wrong distance type", func(b imageAngleUploadBody) { b["distance"] = 3 }, "invalid_request_body"},
		{"wrong extra prompt type", func(b imageAngleUploadBody) { b["extra_prompt"] = 5 }, "invalid_request_body"},
		{"wrong x type", func(b imageAngleUploadBody) { b["x"] = "NaN" }, "invalid_request_body"},
		{"wrong y type", func(b imageAngleUploadBody) { b["y"] = "Inf" }, "invalid_request_body"},
		{"missing project", func(b imageAngleUploadBody) { b["project_id"] = "missing-project" }, "project_not_found"},
		{"cross project node", func(b imageAngleUploadBody) { b["source_node_id"] = srcNodeB.Node.ID }, "node_wrong_project"},
		{"missing source node", func(b imageAngleUploadBody) { b["source_node_id"] = "missing-node" }, "source_node_not_found"},
		{"text source node", func(b imageAngleUploadBody) { b["source_node_id"] = textNodeA.Node.ID }, "source_node_kind_mismatch"},
		{"cross project asset", func(b imageAngleUploadBody) { b["source_asset_id"] = srcAssetB.ID }, "node_asset_kind_incompatible"},
		{"missing asset", func(b imageAngleUploadBody) { b["source_asset_id"] = "missing-asset" }, "asset_not_found"},
		{"unready asset", func(b imageAngleUploadBody) { b["source_asset_id"] = pendingA.ID }, "asset_not_ready"},
		{"audio source asset", func(b imageAngleUploadBody) { b["source_asset_id"] = wavPrepared.Asset.ID }, "node_asset_kind_incompatible"},
		{"missing provider", func(b imageAngleUploadBody) { b["provider_id"] = "missing-provider" }, "provider_unavailable_reselect"},
		{"missing model", func(b imageAngleUploadBody) { b["model_id"] = "missing-model" }, "model_unavailable_reselect"},
		{"video model", func(b imageAngleUploadBody) { b["model_id"] = "MiniMax-H3" }, "model_node_kind_mismatch"},
		{"image v1 model", func(b imageAngleUploadBody) { b["model_id"] = "image-01" }, "unsupported_image_edit_model"},
		{"disabled model", func(b imageAngleUploadBody) { b["provider_id"] = disabledProvider.ID }, "model_disabled"},
	}
	for _, tc := range mutationCases {
		body := cloneBase()
		tc.mutate(body)
		status, payload := uploadImageAngleBody(t, services, origin, encodeImageAngleUploadBody(t, body))
		if status != http.StatusBadRequest {
			t.Fatalf("%s: status = %d, body = %s", tc.name, status, payload)
		}
		assertErrorCodePayload(t, tc.name, payload, tc.wantCode)
	}
	if got := fake.Count("/v1/images/edits"); got != 0 {
		t.Fatalf("rejected image angle requests hit remote %d times", got)
	}
	if !reflect.DeepEqual(dbBefore, snapshotDB(t, services.Store)) {
		t.Fatal("rejected image angle requests left DB residue")
	}
	if !reflect.DeepEqual(filesBefore, managedFiles(t, services.Media.Root())) {
		t.Fatal("rejected image angle requests left managed files")
	}
	if st := must(services.Undo.State(ctx, projA.ID))(t); st.CanUndo || st.CanRedo {
		t.Fatalf("rejected image angle requests touched undo state: %#v", st)
	}
}
