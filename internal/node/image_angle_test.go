package node_test

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func imageAngleParamsJSON(t *testing.T, overrides map[string]any) string {
	t.Helper()
	params := map[string]any{
		"azimuth":            45,
		"elevation":          10,
		"distance":           "medium_close",
		"extra_prompt":       "保留发饰",
		"provider_id":        "provider-1",
		"provider_name":      "MiniMax 主账号",
		"model_id":           "MiniMax-H3-Image",
		"model_display_name": "MiniMax H3 Image",
		"resolution":         "2K",
		"source_width":       10,
		"source_height":      8,
	}
	for key, value := range overrides {
		if value == nil {
			delete(params, key)
			continue
		}
		params[key] = value
	}
	encoded, err := json.Marshal(params)
	if err != nil {
		t.Fatal(err)
	}
	return string(encoded)
}

func TestValidateImageAngleOperationParams(t *testing.T) {
	t.Parallel()
	if err := node.ValidateDerivedImageOperation(node.DerivationOpImageAngle, imageAngleParamsJSON(t, nil)); err != nil {
		t.Fatalf("valid image_angle params rejected: %v", err)
	}
	validNoExtraAngle := imageAngleParamsJSON(t, map[string]any{"azimuth": 0, "elevation": 0, "distance": "original", "extra_prompt": "补充"})
	if err := node.ValidateDerivedImageOperation(node.DerivationOpImageAngle, validNoExtraAngle); err != nil {
		t.Fatalf("original distance with extra prompt rejected: %v", err)
	}

	for _, tc := range []struct {
		name     string
		params   string
		wantCode string
	}{
		{"invalid json", "{", "invalid_params_json"},
		{"array json", "[]", "invalid_params_json"},
		{"null json", "null", "invalid_params_json"},
		{"trailing garbage", imageAngleParamsJSON(t, nil) + "{}", "invalid_params_json"},
		{"unknown field", imageAngleParamsJSON(t, map[string]any{"extra": true}), "invalid_derivation_params"},
		{"missing azimuth", imageAngleParamsJSON(t, map[string]any{"azimuth": nil}), "invalid_derivation_params"},
		{"missing elevation", imageAngleParamsJSON(t, map[string]any{"elevation": nil}), "invalid_derivation_params"},
		{"missing distance", imageAngleParamsJSON(t, map[string]any{"distance": nil}), "invalid_derivation_params"},
		{"missing extra prompt", imageAngleParamsJSON(t, map[string]any{"extra_prompt": nil}), "invalid_derivation_params"},
		{"missing provider id", imageAngleParamsJSON(t, map[string]any{"provider_id": nil}), "invalid_derivation_params"},
		{"missing provider name", imageAngleParamsJSON(t, map[string]any{"provider_name": nil}), "invalid_derivation_params"},
		{"missing model id", imageAngleParamsJSON(t, map[string]any{"model_id": nil}), "invalid_derivation_params"},
		{"missing model display name", imageAngleParamsJSON(t, map[string]any{"model_display_name": nil}), "invalid_derivation_params"},
		{"missing resolution", imageAngleParamsJSON(t, map[string]any{"resolution": nil}), "invalid_derivation_params"},
		{"missing source width", imageAngleParamsJSON(t, map[string]any{"source_width": nil}), "invalid_derivation_params"},
		{"missing source height", imageAngleParamsJSON(t, map[string]any{"source_height": nil}), "invalid_derivation_params"},
		{"float azimuth", imageAngleParamsJSON(t, map[string]any{"azimuth": 45.5}), "invalid_derivation_params"},
		{"decimal integer azimuth", `{"azimuth":45.0,"elevation":10,"distance":"medium_close","extra_prompt":"","provider_id":"p","provider_name":"P","model_id":"m","model_display_name":"M","resolution":"2K","source_width":10,"source_height":8}`, "invalid_derivation_params"},
		{"azimuth too low", imageAngleParamsJSON(t, map[string]any{"azimuth": -181}), "invalid_derivation_params"},
		{"azimuth too high", imageAngleParamsJSON(t, map[string]any{"azimuth": 181}), "invalid_derivation_params"},
		{"elevation too low", imageAngleParamsJSON(t, map[string]any{"elevation": -61}), "invalid_derivation_params"},
		{"elevation too high", imageAngleParamsJSON(t, map[string]any{"elevation": 61}), "invalid_derivation_params"},
		{"unknown distance", imageAngleParamsJSON(t, map[string]any{"distance": "panorama"}), "invalid_derivation_params"},
		{"unchanged guard", imageAngleParamsJSON(t, map[string]any{"azimuth": 0, "elevation": 0, "distance": "original", "extra_prompt": ""}), "invalid_derivation_params"},
		{"blank extra unchanged", imageAngleParamsJSON(t, map[string]any{"azimuth": 0, "elevation": 0, "distance": "original", "extra_prompt": "  \t "}), "invalid_derivation_params"},
		{"extra prompt too long", imageAngleParamsJSON(t, map[string]any{"extra_prompt": strings.Repeat("角", 4001)}), "invalid_derivation_params"},
		{"unknown resolution", imageAngleParamsJSON(t, map[string]any{"resolution": "1080P"}), "invalid_derivation_params"},
		{"blank provider id", imageAngleParamsJSON(t, map[string]any{"provider_id": "  "}), "invalid_derivation_params"},
		{"blank provider name", imageAngleParamsJSON(t, map[string]any{"provider_name": "  "}), "invalid_derivation_params"},
		{"blank model id", imageAngleParamsJSON(t, map[string]any{"model_id": ""}), "invalid_derivation_params"},
		{"blank model display name", imageAngleParamsJSON(t, map[string]any{"model_display_name": "\t"}), "invalid_derivation_params"},
		{"zero source width", imageAngleParamsJSON(t, map[string]any{"source_width": 0}), "invalid_derivation_params"},
		{"negative source height", imageAngleParamsJSON(t, map[string]any{"source_height": -8}), "invalid_derivation_params"},
	} {
		err := node.ValidateDerivedImageOperation(node.DerivationOpImageAngle, tc.params)
		if err == nil {
			t.Fatalf("%s: expected %s, got nil", tc.name, tc.wantCode)
		}
		appErr, ok := platform.AsAppError(err)
		if !ok || appErr.Code != tc.wantCode {
			t.Fatalf("%s: err = %v, want code %s", tc.name, err, tc.wantCode)
		}
	}
}

// serial: 依赖全局界面语言存储
func TestPrepareDerivedImageNodeImageAngleNamingFormatAndSourceValidation(t *testing.T) {
	previousLocale := testLocale.Load()
	testLocale.Store("en")
	t.Cleanup(func() { testLocale.Store(previousLocale) })

	f := newConfigPlanFixture(t)
	createNodeTestProject(t, f.store, "proj-a")
	srcAsset := importNodeTestImage(t, f, "proj-a", "origin.png", "image/png", testkit.PNG(10, 8))
	srcNode := node.NewNode("proj-a", "image")
	srcNode.Name = "主角/正面"
	srcNode.CurrentAssetID = srcAsset.ID
	srcNode.TypeLocked = true
	srcStmts, err := f.nodes.CreateNodeStatements(srcNode)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, srcStmts); err != nil {
		t.Fatal(err)
	}

	prepareAngle := func(sourceNode node.Node, params string, output []byte, fileName string) node.PreparedDerivedImageNode {
		t.Helper()
		prepared, err := f.nodes.PrepareImageMediaFromReader(f.ctx, "proj-a", fileName, "", bytes.NewReader(output))
		if err != nil {
			t.Fatal(err)
		}
		defer prepared.Release()
		var out node.PreparedDerivedImageNode
		err = f.store.WithWrite(f.ctx, func(ctx context.Context) error {
			var prepErr error
			out, prepErr = f.nodes.PrepareDerivedImageNodeStatements(
				ctx, "proj-a", sourceNode.ID, srcAsset.ID, prepared, node.DerivationOpImageAngle, params,
			)
			if prepErr != nil {
				return prepErr
			}
			_, prepErr = f.store.Transaction(ctx, out.Statements)
			if prepErr == nil {
				prepared.Commit()
			}
			return prepErr
		})
		if err != nil {
			t.Fatal(err)
		}
		return out
	}

	rawInput := imageAngleParamsJSON(t, map[string]any{"extra_prompt": "  保留 发饰  "})
	first := prepareAngle(srcNode, rawInput, encodeJPEGBytes(t, 6, 4), "angle.jpg")
	if first.Node.Name != "主角/正面 Angle" || !first.Node.NameIsAuto || !first.Node.TypeLocked ||
		first.Node.SelectedVersionID != "" || first.Node.NextVersionNumber != 1 || first.SourceNodeID != srcNode.ID {
		t.Fatalf("first angle node = %#v", first)
	}
	if first.Node.Media == nil || first.Node.Media.Name != "主角-正面-angle.jpg" ||
		first.Node.Media.MIMEType != "image/jpeg" || first.Node.Media.Width != 6 || first.Node.Media.Height != 4 ||
		!first.Node.Media.HasDerivation || first.Node.Media.HasMetadata {
		t.Fatalf("first angle media = %#v", first.Node.Media)
	}
	if first.Node.Config == nil || len(first.Node.Config.References) != 1 ||
		first.Node.Config.References[0].Kind != "node_reference" ||
		first.Node.Config.References[0].SourceNodeID != srcNode.ID {
		t.Fatalf("first angle config = %#v", first.Node.Config)
	}
	deriv, err := f.assets.GetAssetDerivation(f.ctx, first.Node.CurrentAssetID)
	if err != nil || deriv == nil {
		t.Fatalf("derivation = %#v, err=%v", deriv, err)
	}
	canonical, err := json.Marshal(node.ImageAngleParams{
		Azimuth: 45, Elevation: 10, Distance: "medium_close", ExtraPrompt: "保留 发饰",
		ProviderID: "provider-1", ProviderName: "MiniMax 主账号", ModelID: "MiniMax-H3-Image",
		ModelDisplayName: "MiniMax H3 Image", Resolution: "2K", SourceWidth: 10, SourceHeight: 8,
	})
	if err != nil {
		t.Fatal(err)
	}
	if deriv.Operation != node.DerivationOpImageAngle || deriv.ParamsJSON != string(canonical) ||
		len(deriv.Inputs) != 1 || deriv.Inputs[0].InputAssetID != srcAsset.ID || deriv.Inputs[0].Role != "source" {
		t.Fatalf("derivation = %#v, want params %s", deriv, canonical)
	}

	second := prepareAngle(srcNode, rawInput, encodeJPEGBytes(t, 6, 4), "angle.jpg")
	if second.Node.Name != "主角/正面 Angle 2" || !second.Node.NameIsAuto {
		t.Fatalf("second angle name = %q", second.Node.Name)
	}

	// 空白源节点名回退当前语言图片类型前缀
	emptyNameNode := node.NewNode("proj-a", "image")
	emptyNameNode.Name = "   "
	emptyNameNode.CurrentAssetID = srcAsset.ID
	emptyNameNode.TypeLocked = true
	emptyStmts, err := f.nodes.CreateNodeStatements(emptyNameNode)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, emptyStmts); err != nil {
		t.Fatal(err)
	}
	fallback := prepareAngle(emptyNameNode, imageAngleParamsJSON(t, nil), testkit.PNG(5, 4), "angle.png")
	if fallback.Node.Name != "Image Angle" || fallback.Node.Media == nil ||
		fallback.Node.Media.Name != "Image-angle.png" || fallback.Node.Media.MIMEType != "image/png" {
		t.Fatalf("empty-name angle node = %#v media=%#v", fallback.Node, fallback.Node.Media)
	}

	// 切换为 zh-Hans 后新建节点名称与归档名按提交瞬间语言冻结
	testLocale.Store("zh-Hans")
	zhNode := node.NewNode("proj-a", "image")
	zhNode.Name = "主角/正面"
	zhNode.CurrentAssetID = srcAsset.ID
	zhNode.TypeLocked = true
	zhStmts, err := f.nodes.CreateNodeStatements(zhNode)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, zhStmts); err != nil {
		t.Fatal(err)
	}
	zh := prepareAngle(zhNode, imageAngleParamsJSON(t, nil), encodeJPEGBytes(t, 6, 4), "angle.jpg")
	if zh.Node.Name != "主角/正面 换视角" || zh.Node.Media == nil || zh.Node.Media.Name != "主角-正面-angle.jpg" {
		t.Fatalf("zh angle node = %#v media=%#v", zh.Node, zh.Node.Media)
	}
	zhFallback := prepareAngle(emptyNameNode, imageAngleParamsJSON(t, nil), testkit.PNG(5, 4), "angle.png")
	if zhFallback.Node.Name != "图片 换视角" || zhFallback.Node.Media == nil || zhFallback.Node.Media.Name != "图片-angle.png" {
		t.Fatalf("zh fallback angle node = %#v media=%#v", zhFallback.Node, zhFallback.Node.Media)
	}

	// 源素材尺寸不匹配拒绝且不生成节点/素材
	for _, params := range []string{
		imageAngleParamsJSON(t, map[string]any{"source_width": 11}),
		imageAngleParamsJSON(t, map[string]any{"source_height": 7}),
	} {
		prepared, err := f.nodes.PrepareImageMediaFromReader(f.ctx, "proj-a", "bad.png", "", bytes.NewReader(testkit.PNG(4, 3)))
		if err != nil {
			t.Fatal(err)
		}
		err = f.store.WithWrite(f.ctx, func(ctx context.Context) error {
			_, prepErr := f.nodes.PrepareDerivedImageNodeStatements(
				ctx, "proj-a", srcNode.ID, srcAsset.ID, prepared, node.DerivationOpImageAngle, params,
			)
			return prepErr
		})
		prepared.Release()
		if err == nil {
			t.Fatal("expected source dimension mismatch rejection")
		}
		if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "invalid_derivation_params" {
			t.Fatalf("source mismatch err = %v", err)
		}
	}

	// VerifyDerivedImageSource 只读校验源节点与源素材
	validated, err := f.nodes.VerifyDerivedImageSource(f.ctx, "proj-a", srcNode.ID, srcAsset.ID)
	if err != nil || validated.SourceAsset.ID != srcAsset.ID {
		t.Fatalf("VerifyDerivedImageSource = %#v, %v", validated, err)
	}
	textNode := node.NewNode("proj-a", "text")
	textNode.Name = "文本"
	textStmts, err := f.nodes.CreateNodeStatements(textNode)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, textStmts); err != nil {
		t.Fatal(err)
	}
	pending, err := f.assets.BeginPendingUpload(f.ctx, "proj-a", "image", "pending.png")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, projectID, nodeID, assetID, wantCode string
	}{
		{"missing node", "proj-a", "missing", srcAsset.ID, "source_node_not_found"},
		{"wrong project", "proj-b", srcNode.ID, srcAsset.ID, "node_wrong_project"},
		{"text node", "proj-a", textNode.ID, srcAsset.ID, "source_node_kind_mismatch"},
		{"missing asset", "proj-a", srcNode.ID, "missing", "asset_not_found"},
		{"pending asset", "proj-a", srcNode.ID, pending.ID, "asset_not_ready"},
	} {
		_, err := f.nodes.VerifyDerivedImageSource(f.ctx, tc.projectID, tc.nodeID, tc.assetID)
		if err == nil {
			t.Fatalf("%s: expected %s", tc.name, tc.wantCode)
		}
		if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != tc.wantCode {
			t.Fatalf("%s: err = %v, want %s", tc.name, err, tc.wantCode)
		}
	}
}

// serial: 切换全局界面语言并比较真实出站载荷字节
func TestExecuteImageAngleOutboundPayloadLocaleIndependent(t *testing.T) {
	previousLocale := testLocale.Load()
	t.Cleanup(func() { testLocale.Store(previousLocale) })

	fake := testkit.NewMiniMaxFakeServer(t)
	output := encodeJPEGBytes(t, 7, 5)
	fake.SetMediaBytes(output, nil, nil)
	f := newMiniMaxEnv(t, defaultEngineOptions())
	proj, err := f.projects.CreateProject(f.ctx, "视角载荷")
	if err != nil {
		t.Fatal(err)
	}
	provider := createMiniMaxProvider(t, f, "MiniMax 视角", fake.URL(), "angle-key")
	srcAsset := importTestImage(t, f.assets, proj.ID, "source.png", 20, 10)

	request := generation.ImageAngleRequest{
		ProviderID: provider.ID, ModelID: "MiniMax-H3-Image",
		SourceBlobID: srcAsset.BlobID, SourceAssetName: srcAsset.Name,
		SourceWidth: srcAsset.Width, SourceHeight: srcAsset.Height,
		Azimuth: 45, Elevation: -20, Distance: "medium_close",
		ExtraPrompt: "  保持角色服饰与场景一致，背面补全合理  ",
	}
	var bodies [][]byte
	for _, locale := range []string{"en", "zh-Hans"} {
		testLocale.Store(locale)
		fake.ResetRequests()
		result, err := f.catalog.ExecuteImageAngle(f.ctx, request)
		if err != nil {
			t.Fatalf("%s ExecuteImageAngle err = %v", locale, err)
		}
		if !bytes.Equal(result.ImageBytes, output) || result.ProviderID != provider.ID ||
			result.ProviderName != "MiniMax 视角" || result.ModelID != "MiniMax-H3-Image" ||
			result.ModelDisplayName == "" || result.Resolution != "1K" {
			t.Fatalf("%s result = %#v", locale, result)
		}
		reqs := fake.Requests("/v1/images/edits")
		if len(reqs) != 1 {
			t.Fatalf("%s requests = %#v", locale, reqs)
		}
		bodies = append(bodies, reqs[0].Body)
		decoded := reqs[0].JSON
		if decoded["model"] != "MiniMax-H3-Image" || decoded["area"] != "1K" ||
			decoded["aspect_ratio"] != "auto" || decoded["n"] != float64(1) {
			t.Fatalf("%s payload = %#v", locale, decoded)
		}
		if _, has := decoded["disable_prompt_enhanced"]; has {
			t.Fatalf("%s leaked disable_prompt_enhanced: %#v", locale, decoded)
		}
		raw := string(reqs[0].Body)
		if strings.Contains(raw, "127.0.0.1") || strings.Contains(raw, "localhost") ||
			!strings.Contains(raw, "data:image/png;base64,") {
			t.Fatalf("%s payload leaked loopback or omitted data URI: %s", locale, raw)
		}
		prompt, _ := decoded["prompt"].(string)
		if !strings.Contains(prompt, generation.CompileImageAnglePrompt(45, -20, "medium_close", request.ExtraPrompt)) ||
			!strings.Contains(prompt, "保持角色服饰与场景一致，背面补全合理") {
			t.Fatalf("%s prompt = %q", locale, prompt)
		}
	}
	if !bytes.Equal(bodies[0], bodies[1]) {
		t.Fatalf("outbound payload differs across locales:\nen=%s\nzh=%s", bodies[0], bodies[1])
	}
	if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM generation_tasks") != 0 {
		t.Fatal("ExecuteImageAngle created generation_tasks rows")
	}
}

func TestExecuteImageAnglePreconditionErrors(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	f := newMiniMaxEnv(t, defaultEngineOptions())
	proj, err := f.projects.CreateProject(f.ctx, "视角拒绝")
	if err != nil {
		t.Fatal(err)
	}
	provider := createMiniMaxProvider(t, f, "MiniMax 拒绝", fake.URL(), "angle-reject-key")
	srcAsset := importTestImage(t, f.assets, proj.ID, "source.png", 20, 10)
	base := generation.ImageAngleRequest{
		ProviderID: provider.ID, ModelID: "MiniMax-H3-Image",
		SourceBlobID: srcAsset.BlobID, SourceAssetName: srcAsset.Name,
		SourceWidth: srcAsset.Width, SourceHeight: srcAsset.Height,
		Azimuth: 45, Elevation: 10, Distance: "original",
	}
	for _, tc := range []struct {
		name     string
		mutate   func(*generation.ImageAngleRequest)
		wantCode string
	}{
		{"missing provider", func(r *generation.ImageAngleRequest) { r.ProviderID = "missing" }, "provider_unavailable_reselect"},
		{"missing model", func(r *generation.ImageAngleRequest) { r.ModelID = "missing" }, "model_unavailable_reselect"},
		{"video model kind", func(r *generation.ImageAngleRequest) { r.ModelID = "MiniMax-H3" }, "model_node_kind_mismatch"},
		{"image v1 protocol", func(r *generation.ImageAngleRequest) { r.ModelID = "image-01" }, "unsupported_image_edit_model"},
		{"unchanged guard", func(r *generation.ImageAngleRequest) { r.Azimuth, r.Elevation, r.Distance = 0, 0, "original" }, "invalid_derivation_params"},
		{"azimuth range", func(r *generation.ImageAngleRequest) { r.Azimuth = 181 }, "invalid_derivation_params"},
		{"missing provider id", func(r *generation.ImageAngleRequest) { r.ProviderID = "" }, "provider_id_required"},
		{"missing model id", func(r *generation.ImageAngleRequest) { r.ModelID = "" }, "model_id_required"},
		{"missing blob", func(r *generation.ImageAngleRequest) { r.SourceBlobID = "" }, "invalid_derivation_params"},
	} {
		request := base
		tc.mutate(&request)
		_, err := f.catalog.ExecuteImageAngle(f.ctx, request)
		if err == nil {
			t.Fatalf("%s: expected error", tc.name)
		}
		appErr, ok := platform.AsAppError(err)
		if !ok || appErr.Code != tc.wantCode {
			t.Fatalf("%s: err = %v, want %s", tc.name, err, tc.wantCode)
		}
	}

	// 禁用模型拒绝且零远端调用
	disabledModels := allMiniMaxTestModels()
	for index := range disabledModels {
		if disabledModels[index].ModelID == "MiniMax-H3-Image" {
			disabledModels[index].Enabled = false
		}
	}
	providerSummary := mustProviderSummaryForNode(t, f, provider.ID)
	if _, err := f.catalog.UpdateProvider(f.ctx, generation.UpdateProviderInput{
		ID: provider.ID, Name: providerSummary.Name, SiteID: providerSummary.SiteID,
		BaseURL: providerSummary.BaseURL, APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: disabledModels,
	}); err != nil {
		t.Fatal(err)
	}
	_, err = f.catalog.ExecuteImageAngle(f.ctx, base)
	if err == nil {
		t.Fatal("expected disabled model rejection")
	}
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "model_disabled" {
		t.Fatalf("disabled model err = %v", err)
	}
	if fake.Count("/v1/images/edits") != 0 {
		t.Fatalf("precondition rejections hit remote %d times", fake.Count("/v1/images/edits"))
	}
	if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM generation_tasks") != 0 {
		t.Fatal("rejected ExecuteImageAngle created tasks")
	}
}

func mustProviderSummaryForNode(t *testing.T, f *taskEngineFixture, providerID string) generation.ProviderSummary {
	t.Helper()
	state, err := f.catalog.GetProvidersState(f.ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, provider := range state.Providers {
		if provider.ID == providerID {
			return provider
		}
	}
	t.Fatalf("provider %s missing from state", providerID)
	return generation.ProviderSummary{}
}
