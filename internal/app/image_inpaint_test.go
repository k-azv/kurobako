package app

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
)

func postInpaintGenerate(
	t *testing.T,
	ctx context.Context,
	services *Services,
	origin string,
	badToken bool,
	method string,
	fields map[string]string,
	files map[string][]byte,
) (int, http.Header, []byte) {
	t.Helper()
	var buf bytes.Buffer
	writer := multipart.NewWriter(&buf)
	for key, val := range fields {
		mustOK(t, writer.WriteField(key, val))
	}
	for field, data := range files {
		part, err := writer.CreateFormFile(field, field+".png")
		mustOK(t, err)
		_, err = part.Write(data)
		mustOK(t, err)
	}
	mustOK(t, writer.Close())

	// 注册合法 origin，单独设置请求头 Origin 以便测试非法 origin 被 403 拒绝
	endpoint := uploadEndpoint(t, services, "/upload/image-inpaint-generate", "http://localhost:5173", nil)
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
	if err != nil {
		return 0, nil, []byte(err.Error())
	}
	defer resp.Body.Close()
	payload, err := io.ReadAll(resp.Body)
	if err != nil {
		return resp.StatusCode, resp.Header, []byte(err.Error())
	}
	return resp.StatusCode, resp.Header, payload
}

func postInpaintGenerateOversized(
	t *testing.T,
	ctx context.Context,
	services *Services,
	origin string,
	fields map[string]string,
	originalSize int64,
	guide []byte,
) (int, []byte) {
	t.Helper()
	endpoint := uploadEndpoint(t, services, "/upload/image-inpaint-generate", origin, nil)
	pr, pw := io.Pipe()
	writer := multipart.NewWriter(pw)
	writeDone := make(chan struct{})
	go func() {
		defer close(writeDone)
		for key, val := range fields {
			if err := writer.WriteField(key, val); err != nil {
				_ = pw.CloseWithError(err)
				return
			}
		}
		part, err := writer.CreateFormFile("original", "original.png")
		if err != nil {
			_ = pw.CloseWithError(err)
			return
		}
		header := testkit.PNG(1, 1)
		if _, err := part.Write(header); err != nil {
			_ = pw.CloseWithError(err)
			return
		}
		chunk := make([]byte, 64<<10)
		remaining := originalSize - int64(len(header))
		for remaining > 0 {
			n := int64(len(chunk))
			if n > remaining {
				n = remaining
			}
			if _, err := part.Write(chunk[:n]); err != nil {
				_ = pw.CloseWithError(err)
				return
			}
			remaining -= n
		}
		guidePart, err := writer.CreateFormFile("guide", "guide.png")
		if err != nil {
			_ = pw.CloseWithError(err)
			return
		}
		if _, err := guidePart.Write(guide); err != nil {
			_ = pw.CloseWithError(err)
			return
		}
		_ = pw.CloseWithError(writer.Close())
	}()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, pr)
	mustOK(t, err)
	req.Header.Set("Origin", origin)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		_ = pr.Close()
		<-writeDone
		return 0, []byte(err.Error())
	}
	payload, readErr := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	_ = pr.Close()
	<-writeDone
	if readErr != nil {
		return resp.StatusCode, []byte(readErr.Error())
	}
	return resp.StatusCode, payload
}

func appEncodeJPEGWithEXIFOrientation(t *testing.T, w, h int, orientation uint16) []byte {
	t.Helper()
	raw := jpegBytes(t, w, h)
	payload := make([]byte, 6+8+2+12+4)
	copy(payload[0:6], "Exif\x00\x00")
	copy(payload[6:8], "II")
	binary.LittleEndian.PutUint16(payload[8:10], 0x002A)
	binary.LittleEndian.PutUint32(payload[10:14], 8)
	binary.LittleEndian.PutUint16(payload[14:16], 1)
	binary.LittleEndian.PutUint16(payload[16:18], 0x0112)
	binary.LittleEndian.PutUint16(payload[18:20], 3)
	binary.LittleEndian.PutUint32(payload[20:24], 1)
	binary.LittleEndian.PutUint16(payload[24:26], orientation)
	var out bytes.Buffer
	out.Write(raw[:2])
	out.Write([]byte{0xFF, 0xE1})
	var lenBuf [2]byte
	binary.BigEndian.PutUint16(lenBuf[:], uint16(len(payload)+2))
	out.Write(lenBuf[:])
	out.Write(payload)
	out.Write(raw[2:])
	return out.Bytes()
}

func TestImageInpaintGenerateEndpointEndToEnd(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	origin := "http://localhost:5173"
	fake := testkit.NewMiniMaxFakeServer(t)
	resultPNG := testkit.PNGShade(10, 8, 180)
	fake.SetMediaBytes(resultPNG, nil, nil)
	provider := createMediaProviderAtURL(t, services, "MiniMax Inpaint", fake.URL())

	proj := must(services.Projects.CreateProject(ctx, "局部重绘生成"))(t)
	projOther := must(services.Projects.CreateProject(ctx, "跨项目"))(t)
	srcAsset := mustImportPNG(t, services, proj.ID, "src.png", 10, 8, 50)
	histAsset := mustImportPNG(t, services, proj.ID, "hist.png", 10, 8, 90)
	otherAsset := mustImportPNG(t, services, projOther.ID, "other.png", 10, 8, 70)
	pendingAsset := must(services.Assets.BeginPendingUpload(ctx, proj.ID, "image", "pending.png"))(t)
	wavPrepared := must(services.Assets.PrepareMedia(ctx, proj.ID, "a.wav", "audio/wav", bytes.NewReader(testkit.MinimalWAV()), "audio"))(t)
	defer wavPrepared.Release()
	mustExec(t, services.Store, wavPrepared.Statements...)
	wavPrepared.Commit()

	srcCanvas := must(services.Undo.CreateCanvasNodeFromAsset(ctx, proj.ID, srcAsset.ID, 10, 20))(t)
	otherCanvas := must(services.Undo.CreateCanvasNodeFromAsset(ctx, projOther.ID, otherAsset.ID, 10, 20))(t)
	textCanvas := must(services.Undo.CreateCanvasNode(ctx, proj.ID, "text", 10, 200))(t)

	// 添加历史版本并锁定源节点，验证 taskLocked 与历史非选用版本均可发起局部重绘
	insertImageVersion(t, services.Store, proj.ID, srcCanvas.Node.ID, "ver-hist", "task-hist", histAsset.ID, 1)
	insertTaskRow(t, services.Store, proj.ID, srcCanvas.Node.ID, "image", "task-active-lock", "running")
	if err := generation.EnsureNodeWritable(ctx, services.Store, srcCanvas.Node.ID); !errors.Is(err, generation.ErrNodeLocked) {
		t.Fatalf("expected source node locked, got %v", err)
	}
	srcBefore := must(services.Nodes.GetNode(ctx, srcCanvas.Node.ID))(t)
	taskCountBefore := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM generation_tasks")

	origPNG := testkit.PNGShade(10, 8, 30)
	guidePNG := testkit.PNGShade(10, 8, 220)
	baseFields := func(overrides map[string]string) map[string]string {
		out := map[string]string{
			"project_id":      proj.ID,
			"source_node_id":  srcCanvas.Node.ID,
			"source_asset_id": histAsset.ID,
			"provider_id":     provider.ID,
			"model_id":        "MiniMax-H3-Image",
			"prompt":          "replace cup with flowers",
			"resolution":      "1K",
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

	// 1. 分别验证 1K / 2K / 4K 准确透传至上游 /v1/images/edits 的 area 字段，且 b64_json 返回原始字节流
	for _, res := range []string{"1K", "2K", "4K"} {
		fake.ResetRequests()
		status, header, body := postInpaintGenerate(t, ctx, services, origin, false, http.MethodPost,
			baseFields(map[string]string{"resolution": res}),
			map[string][]byte{"original": origPNG, "guide": guidePNG},
		)
		if status != http.StatusOK {
			t.Fatalf("resolution %s status = %d, body = %s", res, status, body)
		}
		if header.Get("Content-Type") != "image/png" || header.Get("Cache-Control") != "no-store" || !bytes.Equal(body, resultPNG) {
			t.Fatalf("resolution %s response mismatch: ct=%q cc=%q len=%d", res, header.Get("Content-Type"), header.Get("Cache-Control"), len(body))
		}
		reqs := fake.Requests("/v1/images/edits")
		if len(reqs) != 1 {
			t.Fatalf("resolution %s expected 1 /v1/images/edits call, got %d", res, len(reqs))
		}
		payload := reqs[0].JSON
		images, _ := payload["images"].([]any)
		promptStr, _ := payload["prompt"].(string)
		if payload["model"] != "MiniMax-H3-Image" || payload["aspect_ratio"] != "auto" ||
			payload["area"] != res || payload["n"] != float64(1) || len(images) != 2 ||
			!strings.Contains(promptStr, "replace cup with flowers") || !strings.Contains(promptStr, "Image 1") ||
			!strings.Contains(promptStr, "Image 2") {
			t.Fatalf("resolution %s unexpected upstream payload: %#v", res, payload)
		}
	}

	// 2. 验证 url 响应经凭据隔离 HTTP 客户端下载（第三方域名剥离 Authorization）
	var thirdPartyAuth string
	cdn := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		thirdPartyAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(resultPNG)
	}))
	defer cdn.Close()
	urlServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"data":[{"url":"`+cdn.URL+`/edited.png"}]}`)
	}))
	defer urlServer.Close()
	urlProvider := createMediaProviderAtURL(t, services, "MiniMax URL", urlServer.URL)
	status, header, body := postInpaintGenerate(t, ctx, services, origin, false, http.MethodPost,
		baseFields(map[string]string{"provider_id": urlProvider.ID, "resolution": "2K"}),
		map[string][]byte{"original": origPNG, "guide": guidePNG},
	)
	if status != http.StatusOK || header.Get("Content-Type") != "image/png" || !bytes.Equal(body, resultPNG) {
		t.Fatalf("url download status=%d ct=%q len=%d body=%s", status, header.Get("Content-Type"), len(body), body)
	}
	if thirdPartyAuth != "" {
		t.Fatalf("third-party download leaked Authorization header: %q", thirdPartyAuth)
	}

	// 3. 供应商 401 / 429 / 配额不足错误码完整透传（非 internal_error）
	for _, tc := range []struct {
		name     string
		fault    testkit.MiniMaxFault
		wantCode string
	}{
		{"401 auth_failed", testkit.MiniMaxFault{Status: http.StatusUnauthorized, Body: `{"base_resp":{"status_code":1004,"status_msg":"invalid api key"}}`}, "auth_failed"},
		{"429 rate_limited", testkit.MiniMaxFault{Status: http.StatusTooManyRequests, Body: `{"base_resp":{"status_code":1002,"status_msg":"rate limit"}}`}, "rate_limited"},
		{"quota insufficient_balance", testkit.MiniMaxFault{Status: http.StatusOK, Body: `{"base_resp":{"status_code":1008,"status_msg":"insufficient balance"}}`}, "insufficient_balance"},
	} {
		fake.SetFault("/v1/images/edits", tc.fault)
		status, _, body := postInpaintGenerate(t, ctx, services, origin, false, http.MethodPost,
			baseFields(nil), map[string][]byte{"original": origPNG, "guide": guidePNG},
		)
		fake.ClearFault("/v1/images/edits")
		if status != http.StatusBadRequest {
			t.Fatalf("%s: status = %d, want 400, body = %s", tc.name, status, body)
		}
		assertErrorCodePayload(t, tc.name, body, tc.wantCode)
	}

	// 4. 所有前置非法请求在调用供应商前即拒绝（假服务调用次数为 0）
	fake.ResetRequests()
	for _, tc := range []struct {
		name     string
		method   string
		origin   string
		badToken bool
		fields   map[string]string
		files    map[string][]byte
		status   int
		wantCode string
	}{
		{"bad token", http.MethodPost, origin, true, baseFields(nil), map[string][]byte{"original": origPNG, "guide": guidePNG}, http.StatusUnauthorized, ""},
		{"bad origin", http.MethodPost, "https://evil.example", false, baseFields(nil), map[string][]byte{"original": origPNG, "guide": guidePNG}, http.StatusForbidden, ""},
		{"get method", http.MethodGet, origin, false, nil, nil, http.StatusMethodNotAllowed, ""},
		{"prompt 4001 runes", http.MethodPost, origin, false, baseFields(map[string]string{"prompt": strings.Repeat("字", 4001)}), map[string][]byte{"original": origPNG, "guide": guidePNG}, http.StatusBadRequest, "inpaint_prompt_too_long"},
		{"blank prompt", http.MethodPost, origin, false, baseFields(map[string]string{"prompt": "   "}), map[string][]byte{"original": origPNG, "guide": guidePNG}, http.StatusBadRequest, "image_prompt_missing"},
		{"invalid resolution", http.MethodPost, origin, false, baseFields(map[string]string{"resolution": "8K"}), map[string][]byte{"original": origPNG, "guide": guidePNG}, http.StatusBadRequest, "inpaint_invalid_resolution"},
		{"v1 model unsupported", http.MethodPost, origin, false, baseFields(map[string]string{"model_id": "image-01"}), map[string][]byte{"original": origPNG, "guide": guidePNG}, http.StatusBadRequest, "inpaint_model_unsupported"},
		{"missing project", http.MethodPost, origin, false, baseFields(map[string]string{"project_id": ""}), map[string][]byte{"original": origPNG, "guide": guidePNG}, http.StatusBadRequest, "project_id_required"},
		{"cross project node", http.MethodPost, origin, false, baseFields(map[string]string{"source_node_id": otherCanvas.Node.ID}), map[string][]byte{"original": origPNG, "guide": guidePNG}, http.StatusBadRequest, "node_wrong_project"},
		{"text node", http.MethodPost, origin, false, baseFields(map[string]string{"source_node_id": textCanvas.Node.ID}), map[string][]byte{"original": origPNG, "guide": guidePNG}, http.StatusBadRequest, "source_node_kind_mismatch"},
		{"cross project asset", http.MethodPost, origin, false, baseFields(map[string]string{"source_asset_id": otherAsset.ID}), map[string][]byte{"original": origPNG, "guide": guidePNG}, http.StatusBadRequest, "node_asset_kind_incompatible"},
		{"unready asset", http.MethodPost, origin, false, baseFields(map[string]string{"source_asset_id": pendingAsset.ID}), map[string][]byte{"original": origPNG, "guide": guidePNG}, http.StatusBadRequest, "asset_not_ready"},
		{"audio asset", http.MethodPost, origin, false, baseFields(map[string]string{"source_asset_id": wavPrepared.Asset.ID}), map[string][]byte{"original": origPNG, "guide": guidePNG}, http.StatusBadRequest, "node_asset_kind_incompatible"},
		{"missing guide file", http.MethodPost, origin, false, baseFields(nil), map[string][]byte{"original": origPNG}, http.StatusBadRequest, "input_empty"},
		{"corrupt original bytes", http.MethodPost, origin, false, baseFields(nil), map[string][]byte{"original": []byte("broken"), "guide": guidePNG}, http.StatusBadRequest, "input_format_unsupported"},
	} {
		status, _, body := postInpaintGenerate(t, ctx, services, tc.origin, tc.badToken, tc.method, tc.fields, tc.files)
		if status != tc.status {
			t.Fatalf("%s: status = %d, want %d, body = %s", tc.name, status, tc.status, body)
		}
		if tc.wantCode != "" {
			assertErrorCodePayload(t, tc.name, body, tc.wantCode)
		}
	}
	oversizedStatus, oversizedBody := postInpaintGenerateOversized(
		t, ctx, services, origin, baseFields(nil), generation.ImageInpaintMaxImageBytes+1, guidePNG,
	)
	if oversizedStatus != http.StatusBadRequest {
		t.Fatalf("oversized original: status = %d, want 400, body = %s", oversizedStatus, oversizedBody)
	}
	assertErrorCodePayload(t, "oversized original", oversizedBody, "input_too_large")
	if !strings.Contains(string(oversizedBody), `"maxMiB":"64"`) {
		t.Fatalf("oversized original missing maxMiB=64 param: %s", oversizedBody)
	}
	if calls := fake.Count("/v1/images/edits"); calls != 0 {
		t.Fatalf("rejected requests invoked fake server %d times, want 0", calls)
	}

	// 5. 客户端取消传播至上游请求上下文
	upstreamStarted := make(chan struct{})
	var upstreamCancelled atomic.Bool
	slowServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		close(upstreamStarted)
		select {
		case <-r.Context().Done():
			upstreamCancelled.Store(true)
		case <-time.After(3 * time.Second):
		}
	}))
	defer slowServer.Close()
	slowProvider := createMediaProviderAtURL(t, services, "MiniMax Slow", slowServer.URL)
	reqCtx, cancel := context.WithCancel(ctx)
	done := make(chan int, 1)
	go func() {
		status, _, _ := postInpaintGenerate(t, reqCtx, services, origin, false, http.MethodPost,
			baseFields(map[string]string{"provider_id": slowProvider.ID}),
			map[string][]byte{"original": origPNG, "guide": guidePNG},
		)
		done <- status
	}()
	select {
	case <-upstreamStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("slow upstream did not receive request")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("client request did not return after cancel")
	}
	testkit.Eventually(t, 2*time.Second, "upstream context cancelled", upstreamCancelled.Load)

	// 6. 全程零创建 generation_tasks、源节点零变动、零临时文件残留
	if after := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM generation_tasks"); after != taskCountBefore {
		t.Fatalf("inpaint generate created generation_tasks: before=%d after=%d", taskCountBefore, after)
	}
	srcAfter := must(services.Nodes.GetNode(ctx, srcCanvas.Node.ID))(t)
	if !reflect.DeepEqual(srcBefore, srcAfter) {
		t.Fatalf("source node mutated by inpaint generate")
	}
	_ = managedFiles(t, services.Media.Root())
}

func TestDerivedImageNodeInpaintFullLifecycle(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	origin := "http://localhost:5173"
	createMediaProvider(t, services, "MiniMax")

	proj := must(services.Projects.CreateProject(ctx, "局部重绘衍生"))(t)
	jpgPrepared := must(services.Assets.PrepareMedia(ctx, proj.ID, "photo.jpg", "image/jpeg", bytes.NewReader(jpegBytes(t, 10, 8)), "image"))(t)
	defer jpgPrepared.Release()
	mustExec(t, services.Store, jpgPrepared.Statements...)
	jpgPrepared.Commit()

	pngPrepared := must(services.Assets.PrepareMedia(ctx, proj.ID, "source.png", "image/png", bytes.NewReader(testkit.PNG(10, 8)), "image"))(t)
	defer pngPrepared.Release()
	mustExec(t, services.Store, pngPrepared.Statements...)
	pngPrepared.Commit()

	gifPrepared := must(services.Assets.PrepareMedia(ctx, proj.ID, "anim.gif", "image/gif", bytes.NewReader(gifBytes(t, 10, 8)), "image"))(t)
	defer gifPrepared.Release()
	mustExec(t, services.Store, gifPrepared.Statements...)
	gifPrepared.Commit()

	rot6Prepared := must(services.Assets.PrepareMedia(ctx, proj.ID, "portrait.jpg", "image/jpeg", bytes.NewReader(appEncodeJPEGWithEXIFOrientation(t, 40, 20, 6)), "image"))(t)
	defer rot6Prepared.Release()
	mustExec(t, services.Store, rot6Prepared.Statements...)
	rot6Prepared.Commit()

	srcCanvas := must(services.Undo.CreateCanvasNodeFromAsset(ctx, proj.ID, jpgPrepared.Asset.ID, 10, 20))(t)
	srcBefore := must(services.Nodes.GetNode(ctx, srcCanvas.Node.ID))(t)
	downstream := must(services.Undo.CreateCanvasNode(ctx, proj.ID, "image", 600, 20))(t)
	mustOK(t, services.Undo.AddNodeReference(ctx, srcCanvas.Node.ID, downstream.Node.ID))
	downstreamBefore := must(services.Nodes.GetNode(ctx, downstream.Node.ID))(t)

	inpaintParams := `{"prompt":"change hat color","provider_id":"prov-1","provider_name":"MiniMax","model_id":"MiniMax-H3-Image","model_display_name":"MiniMax H3 Image","resolution":"2K","source_width":10,"source_height":8,"mask_bounds":{"x":2,"y":1,"width":4,"height":3},"mask_coverage":0.15}`
	recorder := testkit.NewChangeRecorder(t, services.Changes)

	// 1. 合法 JPEG -> 无损 PNG 衍生节点落盘与命名
	status, body := uploadDerived(t, services, origin, "image/png", map[string]string{
		"project_id":      proj.ID,
		"source_node_id":  srcCanvas.Node.ID,
		"source_asset_id": jpgPrepared.Asset.ID,
		"operation":       node.DerivationOpImageInpaint,
		"x":               "270",
		"y":               "20",
		"name":            "inpaint.png",
		"params":          inpaintParams,
	}, alphaPNGBytes(t, 10, 8))
	if status != http.StatusOK {
		t.Fatalf("inpaint upload status = %d, body = %s", status, body)
	}
	var result project.CreateDerivedImageNodeResult
	mustOK(t, json.Unmarshal(body, &result))
	created := result.Node
	if result.SourceNodeID != srcCanvas.Node.ID || created.Node.Type != "image" ||
		!created.Node.TypeLocked || !created.Node.NameIsAuto ||
		created.Node.Name != "photo Inpaint" ||
		created.Node.Media == nil || created.Node.Media.MIMEType != "image/png" ||
		!strings.HasSuffix(created.Node.Media.Name, "-inpaint.png") ||
		!created.Node.Media.HasDerivation || created.Node.Media.HasMetadata {
		t.Fatalf("unexpected inpaint derived node: %#v", result)
	}
	if created.Node.Config == nil || len(created.Node.Config.References) != 1 ||
		created.Node.Config.References[0].Kind != "node_reference" ||
		created.Node.Config.References[0].SourceNodeID != srcCanvas.Node.ID {
		t.Fatalf("unexpected inpaint config: %#v", created.Node.Config)
	}
	storedAsset := must(services.Assets.GetAsset(ctx, created.Node.CurrentAssetID))(t)
	if storedAsset.HasMetadata || !storedAsset.HasDerivation {
		t.Fatalf("stored asset flags = meta:%v deriv:%v", storedAsset.HasMetadata, storedAsset.HasDerivation)
	}
	if _, err := services.Libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: proj.ID,
		SourceNodeID: created.Node.ID, SourceAssetID: storedAsset.ID,
		Name: "blocked", NodeKind: "image",
	}); !errors.Is(err, library.ErrNoAssetMetadata) {
		t.Fatalf("SavePromptFromAsset err = %v, want ErrNoAssetMetadata", err)
	}

	// 源节点零事件、零改动，已有下游边零改动
	for _, ev := range recorder.Snapshot() {
		if ev.Resource == platform.NodeResource && ev.ID == srcCanvas.Node.ID {
			t.Fatalf("source node received unexpected event: %#v", ev)
		}
	}
	if !reflect.DeepEqual(srcBefore, must(services.Nodes.GetNode(ctx, srcCanvas.Node.ID))(t)) ||
		!reflect.DeepEqual(downstreamBefore, must(services.Nodes.GetNode(ctx, downstream.Node.ID))(t)) {
		t.Fatal("source node or existing downstream edge mutated")
	}

	// 2. 拒绝有损 JPEG / GIF 输出（覆盖 JPEG/PNG/GIF 三种源图）、缺字段、未知字段、空提示词、越界 mask_bounds、越界 mask_coverage、非法分辨率、超长提示词及 EXIF Orientation=6 未旋转尺寸，并断言数据库与磁盘零残留
	nodeCountBeforeReject := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM nodes")
	assetCountBeforeReject := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM project_assets")
	derivCountBeforeReject := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM asset_derivations")
	derivInputCountBeforeReject := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM asset_derivation_inputs")
	filesBeforeReject := managedFiles(t, services.Media.Root())

	for _, tc := range []struct {
		name     string
		srcID    string
		mime     string
		body     []byte
		params   string
		wantCode string
	}{
		{"jpeg src jpeg output rejected", jpgPrepared.Asset.ID, "image/jpeg", jpegBytes(t, 10, 8), inpaintParams, "derivation_output_format_mismatch"},
		{"jpeg src gif output rejected", jpgPrepared.Asset.ID, "image/gif", gifBytes(t, 10, 8), inpaintParams, "derivation_output_format_mismatch"},
		{"png src jpeg output rejected", pngPrepared.Asset.ID, "image/jpeg", jpegBytes(t, 10, 8), inpaintParams, "derivation_output_format_mismatch"},
		{"png src gif output rejected", pngPrepared.Asset.ID, "image/gif", gifBytes(t, 10, 8), inpaintParams, "derivation_output_format_mismatch"},
		{"gif src jpeg output rejected", gifPrepared.Asset.ID, "image/jpeg", jpegBytes(t, 10, 8), inpaintParams, "derivation_output_format_mismatch"},
		{"gif src gif output rejected", gifPrepared.Asset.ID, "image/gif", gifBytes(t, 10, 8), inpaintParams, "derivation_output_format_mismatch"},
		{"missing model_display_name", jpgPrepared.Asset.ID, "image/png", testkit.PNG(10, 8), `{"prompt":"ok","provider_id":"p","provider_name":"P","model_id":"m","resolution":"1K","source_width":10,"source_height":8,"mask_bounds":{"x":0,"y":0,"width":2,"height":2},"mask_coverage":0.1}`, "invalid_derivation_params"},
		{"unknown field rejected", jpgPrepared.Asset.ID, "image/png", testkit.PNG(10, 8), `{"prompt":"ok","provider_id":"p","provider_name":"P","model_id":"m","model_display_name":"M","resolution":"1K","source_width":10,"source_height":8,"mask_bounds":{"x":0,"y":0,"width":2,"height":2},"mask_coverage":0.1,"extra":true}`, "invalid_derivation_params"},
		{"empty prompt rejected", jpgPrepared.Asset.ID, "image/png", testkit.PNG(10, 8), `{"prompt":"","provider_id":"p","provider_name":"P","model_id":"m","model_display_name":"M","resolution":"1K","source_width":10,"source_height":8,"mask_bounds":{"x":0,"y":0,"width":2,"height":2},"mask_coverage":0.1}`, "invalid_derivation_params"},
		{"whitespace-only prompt rejected", jpgPrepared.Asset.ID, "image/png", testkit.PNG(10, 8), `{"prompt":"   ","provider_id":"p","provider_name":"P","model_id":"m","model_display_name":"M","resolution":"1K","source_width":10,"source_height":8,"mask_bounds":{"x":0,"y":0,"width":2,"height":2},"mask_coverage":0.1}`, "invalid_derivation_params"},
		{"out of bounds mask_bounds", jpgPrepared.Asset.ID, "image/png", testkit.PNG(10, 8), `{"prompt":"ok","provider_id":"p","provider_name":"P","model_id":"m","model_display_name":"M","resolution":"1K","source_width":10,"source_height":8,"mask_bounds":{"x":8,"y":0,"width":4,"height":2},"mask_coverage":0.1}`, "invalid_derivation_params"},
		{"zero mask_coverage rejected", jpgPrepared.Asset.ID, "image/png", testkit.PNG(10, 8), `{"prompt":"ok","provider_id":"p","provider_name":"P","model_id":"m","model_display_name":"M","resolution":"1K","source_width":10,"source_height":8,"mask_bounds":{"x":0,"y":0,"width":2,"height":2},"mask_coverage":0}`, "invalid_derivation_params"},
		{"mask_coverage over 1 rejected", jpgPrepared.Asset.ID, "image/png", testkit.PNG(10, 8), `{"prompt":"ok","provider_id":"p","provider_name":"P","model_id":"m","model_display_name":"M","resolution":"1K","source_width":10,"source_height":8,"mask_bounds":{"x":0,"y":0,"width":2,"height":2},"mask_coverage":1.5}`, "invalid_derivation_params"},
		{"invalid resolution", jpgPrepared.Asset.ID, "image/png", testkit.PNG(10, 8), `{"prompt":"ok","provider_id":"p","provider_name":"P","model_id":"m","model_display_name":"M","resolution":"8K","source_width":10,"source_height":8,"mask_bounds":{"x":0,"y":0,"width":2,"height":2},"mask_coverage":0.1}`, "invalid_derivation_params"},
		{"prompt over 4000 runes", jpgPrepared.Asset.ID, "image/png", testkit.PNG(10, 8), `{"prompt":"` + strings.Repeat("字", 4001) + `","provider_id":"p","provider_name":"P","model_id":"m","model_display_name":"M","resolution":"1K","source_width":10,"source_height":8,"mask_bounds":{"x":0,"y":0,"width":2,"height":2},"mask_coverage":0.1}`, "invalid_derivation_params"},
		{"EXIF 6 unrotated rejected", rot6Prepared.Asset.ID, "image/png", testkit.PNG(40, 20), `{"prompt":"ok","provider_id":"p","provider_name":"P","model_id":"m","model_display_name":"M","resolution":"1K","source_width":40,"source_height":20,"mask_bounds":{"x":0,"y":0,"width":10,"height":10},"mask_coverage":0.125}`, "invalid_derivation_params"},
	} {
		status, payload := uploadDerived(t, services, origin, tc.mime, map[string]string{
			"project_id": proj.ID, "source_node_id": srcCanvas.Node.ID, "source_asset_id": tc.srcID,
			"operation": node.DerivationOpImageInpaint, "x": "270", "y": "20", "name": "bad.png", "params": tc.params,
		}, tc.body)
		if status != http.StatusBadRequest {
			t.Fatalf("%s: status = %d, want 400, body = %s", tc.name, status, payload)
		}
		assertErrorCodePayload(t, tc.name, payload, tc.wantCode)
	}
	if got := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM nodes"); got != nodeCountBeforeReject {
		t.Fatalf("rejected uploads changed node count: before=%d after=%d", nodeCountBeforeReject, got)
	}
	if got := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM project_assets"); got != assetCountBeforeReject {
		t.Fatalf("rejected uploads changed asset count: before=%d after=%d", assetCountBeforeReject, got)
	}
	if got := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM asset_derivations"); got != derivCountBeforeReject {
		t.Fatalf("rejected uploads changed derivation count: before=%d after=%d", derivCountBeforeReject, got)
	}
	if got := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM asset_derivation_inputs"); got != derivInputCountBeforeReject {
		t.Fatalf("rejected uploads changed derivation input count: before=%d after=%d", derivInputCountBeforeReject, got)
	}
	if filesAfterReject := managedFiles(t, services.Media.Root()); !reflect.DeepEqual(filesBeforeReject, filesAfterReject) {
		t.Fatalf("rejected uploads left managed files behind: before=%v after=%v", filesBeforeReject, filesAfterReject)
	}
	rotStatus, rotBody := uploadDerived(t, services, origin, "image/png", map[string]string{
		"project_id": proj.ID, "source_node_id": srcCanvas.Node.ID, "source_asset_id": rot6Prepared.Asset.ID,
		"operation": node.DerivationOpImageInpaint, "x": "270", "y": "220", "name": "rot.png",
		"params": `{"prompt":"ok","provider_id":"p","provider_name":"MiniMax","model_id":"MiniMax-H3-Image","model_display_name":"MiniMax H3 Image","resolution":"1K","source_width":20,"source_height":40,"mask_bounds":{"x":0,"y":0,"width":10,"height":10},"mask_coverage":0.125}`,
	}, testkit.PNG(20, 40))
	if rotStatus != http.StatusOK {
		t.Fatalf("EXIF 6 rotated upload failed: status=%d body=%s", rotStatus, rotBody)
	}
	var rotResult project.CreateDerivedImageNodeResult
	mustOK(t, json.Unmarshal(rotBody, &rotResult))
	if rotResult.Node.Node.Name != "photo Inpaint 2" {
		t.Fatalf("second inpaint auto name = %q, want %q", rotResult.Node.Node.Name, "photo Inpaint 2")
	}

	// 3. 项目克隆完整复制 image_inpaint 衍生记录与参数快照
	dupProj := must(services.Projects.DuplicateProject(ctx, proj.ID, "Copy"))(t)
	dupCanvas := must(services.Projects.GetCanvas(ctx, dupProj.ID))(t)
	var clonedInpaintFound bool
	for _, cn := range dupCanvas.Nodes {
		if cn.Node.Media != nil && cn.Node.Media.HasDerivation {
			deriv := must(services.Assets.GetAssetDerivation(ctx, cn.Node.CurrentAssetID))(t)
			if deriv != nil && deriv.Operation == node.DerivationOpImageInpaint && strings.Contains(deriv.ParamsJSON, "MiniMax H3 Image") {
				clonedInpaintFound = true
			}
		}
	}
	if !clonedInpaintFound {
		t.Fatal("duplicated project missing cloned image_inpaint derivation record")
	}

	// 4. Undo / Redo 对称闭环
	origSlotID := created.Node.Config.References[0].ID
	must(services.Undo.Undo(ctx, proj.ID))(t) // undo rotResult
	undone := must(services.Undo.Undo(ctx, proj.ID))(t)
	if !undone.Applied || undone.Kind != undo.KindCreateNode {
		t.Fatalf("undo inpaint = %#v", undone)
	}
	if _, err := services.Nodes.GetNode(ctx, created.Node.ID); err == nil {
		t.Fatal("inpaint node survived undo")
	}
	redone := must(services.Undo.Redo(ctx, proj.ID))(t)
	if !redone.Applied || redone.TargetNodeID != created.Node.ID || redone.NoticeCode != "" {
		t.Fatalf("redo inpaint = %#v", redone)
	}
	restored := must(services.Nodes.GetNode(ctx, created.Node.ID))(t)
	if restored.Name != created.Node.Name || restored.CurrentAssetID != storedAsset.ID ||
		restored.Config == nil || len(restored.Config.References) != 1 || restored.Config.References[0].ID != origSlotID {
		t.Fatalf("restored inpaint node mismatch: %#v", restored)
	}

	// 5. Tier 2 软删保护与断链删除（解除源节点内容引用后再删源素材）
	mustOK(t, services.Projects.DeleteCanvasNodes(ctx, proj.ID, []string{srcCanvas.Node.ID}))
	blocked := must(services.Assets.DeleteProjectAsset(ctx, jpgPrepared.Asset.ID, nil, false))(t)
	if blocked.Deleted || blocked.BlockedTier != 2 || len(blocked.Usages) != 1 ||
		blocked.Usages[0].Kind != "derivation_input" || blocked.Usages[0].OutputAssetID != storedAsset.ID {
		t.Fatalf("expected Tier 2 derivation_input block, got %#v", blocked)
	}
	detached := must(services.Assets.DeleteProjectAsset(ctx, jpgPrepared.Asset.ID, []string{storedAsset.ID}, true))(t)
	if !detached.Deleted {
		t.Fatalf("confirmed Tier 2 detach delete failed: %#v", detached)
	}
	afterDetach := must(services.Assets.GetAssetDerivation(ctx, storedAsset.ID))(t)
	if afterDetach == nil || len(afterDetach.Inputs) != 1 || !afterDetach.Inputs[0].Removed {
		t.Fatalf("expected detached derivation input marked removed, got %#v", afterDetach)
	}

	// 6. PNG 与 GIF 源图均支持无损 PNG 局部重绘衍生落盘
	pngCanvas := must(services.Undo.CreateCanvasNodeFromAsset(ctx, proj.ID, pngPrepared.Asset.ID, 10, 420))(t)
	gifCanvas := must(services.Undo.CreateCanvasNodeFromAsset(ctx, proj.ID, gifPrepared.Asset.ID, 10, 620))(t)
	for _, tc := range []struct {
		name      string
		srcNodeID string
		srcAsset  string
		wantName  string
	}{
		{"png source to lossless png", pngCanvas.Node.ID, pngPrepared.Asset.ID, "source Inpaint"},
		{"gif source to lossless png", gifCanvas.Node.ID, gifPrepared.Asset.ID, "anim Inpaint"},
	} {
		okStatus, okBody := uploadDerived(t, services, origin, "image/png", map[string]string{
			"project_id":      proj.ID,
			"source_node_id":  tc.srcNodeID,
			"source_asset_id": tc.srcAsset,
			"operation":       node.DerivationOpImageInpaint,
			"x":               "270",
			"y":               "420",
			"name":            "lossless.png",
			"params":          inpaintParams,
		}, alphaPNGBytes(t, 10, 8))
		if okStatus != http.StatusOK {
			t.Fatalf("%s: status = %d, body = %s", tc.name, okStatus, okBody)
		}
		var okResult project.CreateDerivedImageNodeResult
		mustOK(t, json.Unmarshal(okBody, &okResult))
		if okResult.Node.Node.Name != tc.wantName ||
			okResult.Node.Node.Media == nil ||
			okResult.Node.Node.Media.MIMEType != "image/png" ||
			!strings.HasSuffix(okResult.Node.Node.Media.Name, "-inpaint.png") ||
			!okResult.Node.Node.Media.HasDerivation ||
			okResult.Node.Node.Media.HasMetadata {
			t.Fatalf("%s: unexpected derived node: %#v", tc.name, okResult.Node.Node)
		}
	}
}
