package generation_test

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

type stubImageProtocol struct {
	protocolID string
	nodeKind   string
	mu         sync.Mutex
	submitFn   func(ctx context.Context, conn generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error)
	calls      int
}

func (p *stubImageProtocol) Spec() generation.MediaProtocolSpec {
	kind := p.nodeKind
	if kind == "" {
		kind = generation.NodeKindImage
	}
	return generation.MediaProtocolSpec{
		Namespace:     "minimax",
		NamespaceName: "MiniMax",
		ProtocolID:    p.protocolID,
		DisplayName:   "Stub " + p.protocolID,
		EndpointPath:  "/v1/images/generations",
		NodeKind:      kind,
		CommonCapabilities: generation.Capabilities{
			Modes: []generation.ModeSpec{
				{
					ID:             "text-to-image",
					Roles:          map[string][]string{"reference": {"text"}},
					RoleRules:      map[string]generation.RoleRule{},
					RoleMeta:       map[string]generation.RoleMetadata{},
					Limits:         map[string]int{},
					ParamOverrides: map[string]generation.ParamOverride{},
				},
				{
					ID:    "reference",
					Roles: map[string][]string{"reference": {"text", "image"}},
					RoleRules: map[string]generation.RoleRule{
						"reference": {Kinds: []string{"text", "image"}, Min: 1},
					},
					RoleMeta: map[string]generation.RoleMetadata{},
					Limits:   map[string]int{"image": 16},
					ParamOverrides: map[string]generation.ParamOverride{
						"disable_prompt_enhanced": {Hidden: true},
					},
				},
			},
			Parameters: []generation.ParamSpec{
				{
					Key:       generation.ParamKeyAspectRatio,
					Kind:      generation.ParamKindSelect,
					Placement: generation.ParamPlacementPopover,
					Default:   "16:9",
					Options: []generation.ParamOption{
						{Value: "auto"}, {Value: "16:9"}, {Value: "1:1"},
					},
				},
				{
					Key:       generation.ParamKeyResolution,
					Kind:      generation.ParamKindSelect,
					Placement: generation.ParamPlacementPopover,
					Default:   "2K",
					Options: []generation.ParamOption{
						{Value: "1K"}, {Value: "2K"}, {Value: "4K"},
					},
				},
				{
					Key:       "disable_prompt_enhanced",
					Kind:      generation.ParamKindToggle,
					Placement: generation.ParamPlacementPopover,
					Default:   "false",
					Options: []generation.ParamOption{
						{Value: "true"}, {Value: "false"},
					},
				},
			},
			Constraints: []generation.ParamConstraint{},
		},
	}
}

func (p *stubImageProtocol) Submit(ctx context.Context, conn generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
	p.mu.Lock()
	p.calls++
	fn := p.submitFn
	p.mu.Unlock()
	if fn == nil {
		return generation.SubmitOutcome{}, errors.New("submitFn unset")
	}
	return fn(ctx, conn, req)
}

func (p *stubImageProtocol) callCount() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.calls
}

func newInpaintService(t *testing.T, dataDir string, h3Proto *stubImageProtocol) *generation.Service {
	t.Helper()
	if dataDir == "" {
		dataDir = t.TempDir()
	}
	service := generation.New(nil, nil, dataDir)
	reg := service.Registry()
	v1Proto := &stubImageProtocol{protocolID: "image-v1"}
	noErr(t, reg.RegisterMediaProtocol(h3Proto))
	noErr(t, reg.RegisterMediaProtocol(v1Proto))
	h3Caps := h3Proto.Spec().CommonCapabilities
	v1Caps := v1Proto.Spec().CommonCapabilities
	noErr(t, reg.RegisterBuiltinMediaModel(generation.BuiltinMediaModel{
		Namespace: "minimax", NamespaceName: "MiniMax", ModelID: "MiniMax-H3-Image", DisplayName: "MiniMax-H3-Image",
		NodeKind: generation.NodeKindImage, ProtocolBinding: "protocol/minimax/image", Capabilities: h3Caps,
	}))
	noErr(t, reg.RegisterBuiltinMediaModel(generation.BuiltinMediaModel{
		Namespace: "minimax", NamespaceName: "MiniMax", ModelID: "image-01", DisplayName: "image-01",
		NodeKind: generation.NodeKindImage, ProtocolBinding: "protocol/minimax/image-v1", Capabilities: v1Caps,
	}))
	noErr(t, reg.RegisterPreset(generation.Preset{
		ID: "minimax", Name: "MiniMax", DefaultBaseURL: "http://127.0.0.1:9/v1",
		SupportedNodeKinds: []string{generation.NodeKindImage},
		BuiltinModels: []generation.PresetBuiltinModel{
			{ModelID: "MiniMax-H3-Image", NodeKind: generation.NodeKindImage, Binding: "model/minimax/MiniMax-H3-Image"},
			{ModelID: "image-01", NodeKind: generation.NodeKindImage, Binding: "model/minimax/image-01"},
		},
	}))
	noErr(t, reg.Freeze())
	noErr(t, service.LoadProviders())
	return service
}

func TestListImageInpaintModelsFiltersSortsAndHandlesProtectedMode(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	service := newInpaintService(t, "", &stubImageProtocol{protocolID: "image"})

	// 自定义供应商放在前面，绑定 model/* 与 protocol/* 两种兼容入口及禁用/image-v1 干扰项
	custom, err := service.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "Custom Relay", BaseURL: "http://127.0.0.1:9/v1", APIKey: "custom-key",
		Models: []generation.ProviderModelInput{
			{ModelID: "custom-via-model", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceManual, Enabled: true, Binding: "model/minimax/MiniMax-H3-Image"},
			{ModelID: "custom-via-proto", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceManual, Enabled: true, Binding: "protocol/minimax/image"},
			{ModelID: "custom-disabled", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceManual, Enabled: false, Binding: "protocol/minimax/image"},
			{ModelID: "custom-v1", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceManual, Enabled: true, Binding: "protocol/minimax/image-v1"},
		},
	})
	noErr(t, err)
	official, err := service.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "Official", PresetID: "minimax", BaseURL: "http://127.0.0.1:9/v1", APIKey: "official-key",
		Models: []generation.ProviderModelInput{
			{ModelID: "MiniMax-H3-Image", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceBuiltin, Enabled: true},
			{ModelID: "image-01", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceBuiltin, Enabled: true},
		},
	})
	noErr(t, err)

	result, err := service.ListImageInpaintModels(ctx)
	noErr(t, err)
	if result.ProtectedMode {
		t.Fatalf("expected ProtectedMode=false, got %#v", result)
	}
	if len(result.Models) != 3 {
		t.Fatalf("models = %#v, want 3 models", result.Models)
	}
	if result.Models[0].ProviderID != official.ID || result.Models[0].ModelID != "MiniMax-H3-Image" ||
		result.Models[1].ProviderID != custom.ID || result.Models[1].ModelID != "custom-via-model" ||
		result.Models[2].ProviderID != custom.ID || result.Models[2].ModelID != "custom-via-proto" {
		t.Fatalf("unexpected model order/filtering: %#v", result.Models)
	}

	// 只读保护态返回 ProtectedMode=true 与空切片，不报错
	protectedDir := t.TempDir()
	noErr(t, os.WriteFile(filepath.Join(protectedDir, "providers.json"), []byte("{broken"), 0o600))
	noErr(t, os.WriteFile(filepath.Join(protectedDir, "providers.json.bak"), []byte("{broken"), 0o600))
	protectedService := newInpaintService(t, protectedDir, &stubImageProtocol{protocolID: "image"})
	protectedResult, err := protectedService.ListImageInpaintModels(ctx)
	noErr(t, err)
	if !protectedResult.ProtectedMode || protectedResult.Models == nil || len(protectedResult.Models) != 0 {
		t.Fatalf("protected result = %#v, want ProtectedMode=true and empty non-nil slice", protectedResult)
	}
}

func TestExecuteImageInpaintContractDualPathsAndErrors(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	h3Proto := &stubImageProtocol{protocolID: "image"}
	service := newInpaintService(t, "", h3Proto)

	provider, err := service.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "Inpaint Provider", PresetID: "minimax", BaseURL: "http://127.0.0.1:9/v1", APIKey: "secret-key",
		Models: []generation.ProviderModelInput{
			{ModelID: "MiniMax-H3-Image", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceBuiltin, Enabled: true},
			{ModelID: "image-01", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceBuiltin, Enabled: true},
			{ModelID: "alias-h3", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceManual, Enabled: true, Binding: "model/minimax/MiniMax-H3-Image"},
			{ModelID: "disabled-h3", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceManual, Enabled: false, Binding: "protocol/minimax/image"},
		},
	})
	noErr(t, err)

	origPNG := testkit.PNGShade(4, 4, 20)
	guidePNG := testkit.PNGShade(4, 4, 200)
	outPNG := testkit.PNGShade(4, 4, 120)

	// 1. Direct.Body 路径 + 自定义 Same As 模型 ID + 声明参数键 + 4000 个多字节 Unicode 字符刚好放行
	prompt4000 := strings.Repeat("画", 3999) + "🎨"
	h3Proto.submitFn = func(ctx context.Context, conn generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
		if req.ModelID != "alias-h3" || req.InputMode != "reference" || req.Count != 1 {
			t.Fatalf("unexpected submit request meta: model=%q mode=%q count=%d", req.ModelID, req.InputMode, req.Count)
		}
		aspect, err := req.Params.String(generation.ParamKeyAspectRatio)
		noErr(t, err)
		res, err := req.Params.String(generation.ParamKeyResolution)
		noErr(t, err)
		if aspect != "auto" || res != "2K" {
			t.Fatalf("params = (%q, %q), want (auto, 2K)", aspect, res)
		}
		if unread := req.Params.UnreadKeys(); len(unread) != 0 {
			t.Fatalf("unread declared param keys: %v", unread)
		}
		if undeclared := req.Params.UndeclaredReads(); len(undeclared) != 0 {
			t.Fatalf("undeclared param reads: %v", undeclared)
		}
		if len(req.Inputs) != 2 {
			t.Fatalf("inputs len = %d, want 2", len(req.Inputs))
		}
		got0, _, err := generation.ReadMediaInput(ctx, req.Inputs[0], 1<<20)
		noErr(t, err)
		got1, _, err := generation.ReadMediaInput(ctx, req.Inputs[1], 1<<20)
		noErr(t, err)
		if !bytes.Equal(got0, origPNG) || !bytes.Equal(got1, guidePNG) {
			t.Fatalf("submit image inputs mismatch")
		}
		compiled, err := generation.CompilePrompt(req.Prompt, req.Inputs)
		noErr(t, err)
		if !strings.Contains(compiled, "Image 1") || !strings.Contains(compiled, "Image 2") ||
			!strings.Contains(strings.ToLower(compiled), "red") || !strings.Contains(compiled, prompt4000) {
			t.Fatalf("compiled prompt missing guidance or user text: %q", compiled)
		}
		return generation.SubmitOutcome{
			Direct: &generation.DirectOutput{
				Body:     io.NopCloser(bytes.NewReader(outPNG)),
				Name:     "out.png",
				MIMEType: "image/png",
			},
		}, nil
	}
	bodyOut, err := service.ExecuteImageInpaint(ctx, generation.ImageInpaintRequest{
		ProviderID: provider.ID,
		ModelID:    "alias-h3",
		Prompt:     "  " + prompt4000 + "  ",
		Resolution: "2K",
		Original:   generation.ImageInpaintInputImage{Name: "orig.png", Data: origPNG},
		Guide:      generation.ImageInpaintInputImage{Name: "guide.png", Data: guidePNG},
	})
	noErr(t, err)
	if bodyOut.MIMEType != "image/png" || !bytes.Equal(bodyOut.Data, outPNG) {
		t.Fatalf("direct body output mismatch: mime=%q len=%d", bodyOut.MIMEType, len(bodyOut.Data))
	}

	// 2. Direct.URL 路径经凭据隔离客户端下载（第三方 CDN 首跳剥离 Authorization）
	var sawAuthHeader string
	cdn := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sawAuthHeader = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(outPNG)
	}))
	defer cdn.Close()
	h3Proto.submitFn = func(_ context.Context, _ generation.Connection, _ generation.SubmitRequest) (generation.SubmitOutcome, error) {
		return generation.SubmitOutcome{
			Direct: &generation.DirectOutput{
				URL:      cdn.URL + "/result.png",
				Name:     "result.png",
				MIMEType: "image/png",
			},
		}, nil
	}
	urlOut, err := service.ExecuteImageInpaint(ctx, generation.ImageInpaintRequest{
		ProviderID: provider.ID,
		ModelID:    "MiniMax-H3-Image",
		Prompt:     "replace cup with bouquet",
		Resolution: "4K",
		Original:   generation.ImageInpaintInputImage{Name: "orig.png", Data: origPNG},
		Guide:      generation.ImageInpaintInputImage{Name: "guide.png", Data: guidePNG},
	})
	noErr(t, err)
	if sawAuthHeader != "" {
		t.Fatalf("third-party download leaked Authorization header: %q", sawAuthHeader)
	}
	if urlOut.MIMEType != "image/png" || !bytes.Equal(urlOut.Data, outPNG) {
		t.Fatalf("direct URL output mismatch: mime=%q len=%d", urlOut.MIMEType, len(urlOut.Data))
	}

	// 3. *generation.TaskError 显式转换为保留 Code 与 Params 的 *platform.AppError
	h3Proto.submitFn = func(_ context.Context, _ generation.Connection, _ generation.SubmitRequest) (generation.SubmitOutcome, error) {
		return generation.SubmitOutcome{}, &generation.TaskError{
			Code:   "rate_limited",
			Params: map[string]string{"retry": "3"},
		}
	}
	_, err = service.ExecuteImageInpaint(ctx, generation.ImageInpaintRequest{
		ProviderID: provider.ID,
		ModelID:    "MiniMax-H3-Image",
		Prompt:     "add hat",
		Resolution: "1K",
		Original:   generation.ImageInpaintInputImage{Name: "orig.png", Data: origPNG},
		Guide:      generation.ImageInpaintInputImage{Name: "guide.png", Data: guidePNG},
	})
	appErr, ok := platform.AsAppError(err)
	if !ok || appErr.Code != "rate_limited" || appErr.Params["retry"] != "3" {
		t.Fatalf("expected AppError rate_limited with params, got ok=%v err=%v", ok, err)
	}

	// 4. 下载过期 404 转换为 direct_output_url_expired AppError
	expiredCDN := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.NotFound(w, nil)
	}))
	defer expiredCDN.Close()
	h3Proto.submitFn = func(_ context.Context, _ generation.Connection, _ generation.SubmitRequest) (generation.SubmitOutcome, error) {
		return generation.SubmitOutcome{
			Direct: &generation.DirectOutput{URL: expiredCDN.URL + "/gone.png", Name: "gone.png", MIMEType: "image/png"},
		}, nil
	}
	_, err = service.ExecuteImageInpaint(ctx, generation.ImageInpaintRequest{
		ProviderID: provider.ID,
		ModelID:    "MiniMax-H3-Image",
		Prompt:     "add hat",
		Resolution: "1K",
		Original:   generation.ImageInpaintInputImage{Name: "orig.png", Data: origPNG},
		Guide:      generation.ImageInpaintInputImage{Name: "guide.png", Data: guidePNG},
	})
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != generation.CodeDirectOutputURLExpired {
		t.Fatalf("expected %s, got ok=%v err=%v", generation.CodeDirectOutputURLExpired, ok, err)
	}

	// 5. 上游取消优先返回 canceled AppError 并保留 context.Canceled
	cancelledCtx, cancel := context.WithCancel(ctx)
	cancel()
	beforeCancelCalls := h3Proto.callCount()
	_, err = service.ExecuteImageInpaint(cancelledCtx, generation.ImageInpaintRequest{
		ProviderID: provider.ID,
		ModelID:    "MiniMax-H3-Image",
		Prompt:     "add hat",
		Resolution: "1K",
		Original:   generation.ImageInpaintInputImage{Name: "orig.png", Data: origPNG},
		Guide:      generation.ImageInpaintInputImage{Name: "guide.png", Data: guidePNG},
	})
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "canceled" || !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled err = %v, want canceled AppError wrapping context.Canceled", err)
	}
	if h3Proto.callCount() != beforeCancelCalls {
		t.Fatalf("cancelled context still called protocol.Submit")
	}

	// 6. 前置校验拒绝且零调用供应商
	beforeRejectCalls := h3Proto.callCount()
	oversized := make([]byte, (64<<20)+1)
	copy(oversized, origPNG)
	for _, tc := range []struct {
		name     string
		req      generation.ImageInpaintRequest
		wantCode string
	}{
		{
			name:     "missing provider",
			req:      generation.ImageInpaintRequest{ProviderID: "missing", ModelID: "MiniMax-H3-Image", Prompt: "ok", Resolution: "1K", Original: generation.ImageInpaintInputImage{Data: origPNG}, Guide: generation.ImageInpaintInputImage{Data: guidePNG}},
			wantCode: "provider_not_found",
		},
		{
			name:     "missing model",
			req:      generation.ImageInpaintRequest{ProviderID: provider.ID, ModelID: "missing", Prompt: "ok", Resolution: "1K", Original: generation.ImageInpaintInputImage{Data: origPNG}, Guide: generation.ImageInpaintInputImage{Data: guidePNG}},
			wantCode: "model_not_found",
		},
		{
			name:     "disabled model",
			req:      generation.ImageInpaintRequest{ProviderID: provider.ID, ModelID: "disabled-h3", Prompt: "ok", Resolution: "1K", Original: generation.ImageInpaintInputImage{Data: origPNG}, Guide: generation.ImageInpaintInputImage{Data: guidePNG}},
			wantCode: "model_disabled",
		},
		{
			name:     "unsupported v1 protocol",
			req:      generation.ImageInpaintRequest{ProviderID: provider.ID, ModelID: "image-01", Prompt: "ok", Resolution: "1K", Original: generation.ImageInpaintInputImage{Data: origPNG}, Guide: generation.ImageInpaintInputImage{Data: guidePNG}},
			wantCode: "inpaint_model_unsupported",
		},
		{
			name:     "blank prompt",
			req:      generation.ImageInpaintRequest{ProviderID: provider.ID, ModelID: "MiniMax-H3-Image", Prompt: "   \n\t ", Resolution: "1K", Original: generation.ImageInpaintInputImage{Data: origPNG}, Guide: generation.ImageInpaintInputImage{Data: guidePNG}},
			wantCode: "image_prompt_missing",
		},
		{
			name:     "prompt 4001 runes",
			req:      generation.ImageInpaintRequest{ProviderID: provider.ID, ModelID: "MiniMax-H3-Image", Prompt: strings.Repeat("字", 4001), Resolution: "1K", Original: generation.ImageInpaintInputImage{Data: origPNG}, Guide: generation.ImageInpaintInputImage{Data: guidePNG}},
			wantCode: "inpaint_prompt_too_long",
		},
		{
			name:     "invalid resolution",
			req:      generation.ImageInpaintRequest{ProviderID: provider.ID, ModelID: "MiniMax-H3-Image", Prompt: "ok", Resolution: "8K", Original: generation.ImageInpaintInputImage{Data: origPNG}, Guide: generation.ImageInpaintInputImage{Data: guidePNG}},
			wantCode: "inpaint_invalid_resolution",
		},
		{
			name:     "empty guide",
			req:      generation.ImageInpaintRequest{ProviderID: provider.ID, ModelID: "MiniMax-H3-Image", Prompt: "ok", Resolution: "1K", Original: generation.ImageInpaintInputImage{Data: origPNG}},
			wantCode: "input_empty",
		},
		{
			name:     "corrupt png bytes with png extension",
			req:      generation.ImageInpaintRequest{ProviderID: provider.ID, ModelID: "MiniMax-H3-Image", Prompt: "ok", Resolution: "1K", Original: generation.ImageInpaintInputImage{Name: "orig.png", Data: []byte("not-a-png")}, Guide: generation.ImageInpaintInputImage{Name: "guide.png", Data: guidePNG}},
			wantCode: "input_format_unsupported",
		},
		{
			name:     "oversized original",
			req:      generation.ImageInpaintRequest{ProviderID: provider.ID, ModelID: "MiniMax-H3-Image", Prompt: "ok", Resolution: "1K", Original: generation.ImageInpaintInputImage{Name: "big.png", Data: oversized}, Guide: generation.ImageInpaintInputImage{Name: "guide.png", Data: guidePNG}},
			wantCode: "input_too_large",
		},
	} {
		_, err := service.ExecuteImageInpaint(ctx, tc.req)
		appErr, ok := platform.AsAppError(err)
		if !ok || appErr.Code != tc.wantCode {
			t.Fatalf("%s: got ok=%v err=%v, want AppError %q", tc.name, ok, err, tc.wantCode)
		}
	}
	if h3Proto.callCount() != beforeRejectCalls {
		t.Fatalf("rejected requests invoked protocol.Submit: before=%d after=%d", beforeRejectCalls, h3Proto.callCount())
	}

	// 只读保护态拒绝执行
	protectedDir := t.TempDir()
	noErr(t, os.WriteFile(filepath.Join(protectedDir, "providers.json"), []byte("{broken"), 0o600))
	noErr(t, os.WriteFile(filepath.Join(protectedDir, "providers.json.bak"), []byte("{broken"), 0o600))
	protectedProto := &stubImageProtocol{protocolID: "image"}
	protectedService := newInpaintService(t, protectedDir, protectedProto)
	_, err = protectedService.ExecuteImageInpaint(ctx, generation.ImageInpaintRequest{
		ProviderID: provider.ID, ModelID: "MiniMax-H3-Image", Prompt: "ok", Resolution: "1K",
		Original: generation.ImageInpaintInputImage{Data: origPNG}, Guide: generation.ImageInpaintInputImage{Data: guidePNG},
	})
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "provider_store_protected" {
		t.Fatalf("protected execute err = %v, want provider_store_protected", err)
	}
	if protectedProto.callCount() != 0 {
		t.Fatalf("protected service called protocol.Submit")
	}
}
