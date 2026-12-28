package generation_test

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

type capabilityStubProtocol struct {
	namespace  string
	protocolID string
	nodeKind   string
	caps       generation.Capabilities
}

func (p *capabilityStubProtocol) Spec() generation.MediaProtocolSpec {
	kind := p.nodeKind
	if kind == "" {
		kind = generation.NodeKindImage
	}
	return generation.MediaProtocolSpec{
		Namespace:          p.namespace,
		NamespaceName:      p.namespace,
		ProtocolID:         p.protocolID,
		DisplayName:        p.protocolID,
		EndpointPath:       "/v1/test",
		NodeKind:           kind,
		CommonCapabilities: p.caps,
	}
}

func (p *capabilityStubProtocol) Submit(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
	return generation.SubmitOutcome{}, nil
}

func refCaps(limit int, roleMax int, maxTotal int, params []generation.ParamSpec, overrides map[string]generation.ParamOverride) generation.Capabilities {
	rule := generation.RoleRule{Kinds: []string{generation.NodeKindText, generation.NodeKindImage}, Min: 1}
	if roleMax > 0 {
		rule.Max = roleMax
	}
	limits := map[string]int{}
	if limit >= 0 {
		limits[generation.NodeKindImage] = limit
	}
	return generation.Capabilities{
		Modes: []generation.ModeSpec{
			{ID: "text-to-image", Roles: map[string][]string{"reference": {generation.NodeKindText}}},
			{
				ID:             "reference",
				Roles:          map[string][]string{"reference": {generation.NodeKindText, generation.NodeKindImage}},
				RoleRules:      map[string]generation.RoleRule{"reference": rule},
				Limits:         limits,
				MaxTotalMedia:  maxTotal,
				ParamOverrides: overrides,
			},
		},
		Parameters: params,
	}
}

func TestListImageEditModelsFiltersByReferenceCapabilityWithoutMiniMaxHardcoding(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()

	service := generation.New(nil, nil, dataDir)
	reg := service.Registry()

	multiCaps := refCaps(4, 0, 0, nil, nil)
	singleLimitCaps := refCaps(1, 0, 0, nil, nil)
	roleMaxOneCaps := refCaps(-1, 1, 0, nil, nil)
	totalMaxOneCaps := refCaps(-1, 0, 1, nil, nil)
	textOnlyCaps := generation.Capabilities{
		Modes: []generation.ModeSpec{{ID: "text-to-image", Roles: map[string][]string{"reference": {generation.NodeKindText}}}},
	}
	zeroLimitCaps := refCaps(0, 0, 0, nil, nil)

	for _, proto := range []*capabilityStubProtocol{
		{namespace: "acme", protocolID: "img-multi", caps: multiCaps},
		{namespace: "acme", protocolID: "img-single", caps: singleLimitCaps},
		{namespace: "acme", protocolID: "img-role-one", caps: roleMaxOneCaps},
		{namespace: "acme", protocolID: "img-total-one", caps: totalMaxOneCaps},
		{namespace: "acme", protocolID: "img-text-only", caps: textOnlyCaps},
		{namespace: "acme", protocolID: "img-zero", caps: zeroLimitCaps},
		{namespace: "minimax", protocolID: "image", caps: multiCaps},
		{namespace: "acme", protocolID: "vid", nodeKind: generation.NodeKindVideo, caps: multiCaps},
	} {
		noErr(t, reg.RegisterMediaProtocol(proto))
	}
	noErr(t, reg.RegisterBuiltinMediaModel(generation.BuiltinMediaModel{
		Namespace: "minimax", NamespaceName: "MiniMax", ModelID: "MiniMax-H3-Image", DisplayName: "MiniMax-H3-Image",
		NodeKind: generation.NodeKindImage, ProtocolBinding: "protocol/minimax/image", Capabilities: multiCaps,
	}))
	noErr(t, reg.RegisterPreset(generation.Preset{
		ID: "minimax", Name: "MiniMax", DefaultBaseURL: "http://127.0.0.1:9/v1",
		SupportedNodeKinds: []string{generation.NodeKindImage},
		BuiltinModels: []generation.PresetBuiltinModel{
			{ModelID: "MiniMax-H3-Image", NodeKind: generation.NodeKindImage, Binding: "model/minimax/MiniMax-H3-Image"},
		},
	}))
	noErr(t, reg.Freeze())
	noErr(t, service.LoadProviders())

	// Custom non-MiniMax provider placed BEFORE official MiniMax provider: catalog order must be preserved.
	custom, err := service.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "Acme", BaseURL: "http://127.0.0.1:9/v1", APIKey: "k1",
		Models: []generation.ProviderModelInput{
			{ModelID: "acme-multi", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceManual, Enabled: true, Binding: "protocol/acme/img-multi"},
			{ModelID: "acme-single", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceManual, Enabled: true, Binding: "protocol/acme/img-single"},
			{ModelID: "acme-role-one", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceManual, Enabled: true, Binding: "protocol/acme/img-role-one"},
			{ModelID: "acme-total-one", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceManual, Enabled: true, Binding: "protocol/acme/img-total-one"},
			{ModelID: "acme-text-only", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceManual, Enabled: true, Binding: "protocol/acme/img-text-only"},
			{ModelID: "acme-zero", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceManual, Enabled: true, Binding: "protocol/acme/img-zero"},
			{ModelID: "acme-disabled", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceManual, Enabled: false, Binding: "protocol/acme/img-multi"},
			{ModelID: "acme-video", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceManual, Enabled: true, Binding: "protocol/acme/vid"},
		},
	})
	noErr(t, err)
	official, err := service.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "MiniMax", PresetID: "minimax", BaseURL: "http://127.0.0.1:9/v1", APIKey: "k2",
		Models: []generation.ProviderModelInput{
			{ModelID: "MiniMax-H3-Image", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceBuiltin, Enabled: true},
		},
	})
	noErr(t, err)

	// Inpaint requires >= 2 reference images; acme-multi comes before MiniMax-H3-Image (no preferred sort).
	inpaintResult, err := service.ListImageEditModels(ctx, 2)
	noErr(t, err)
	if inpaintResult.ProtectedMode {
		t.Fatalf("unexpected protected mode: %#v", inpaintResult)
	}
	wantInpaint := []string{custom.ID + ":acme-multi", official.ID + ":MiniMax-H3-Image"}
	if got := modelPairs(inpaintResult.Models); !reflect.DeepEqual(got, wantInpaint) {
		t.Fatalf("inpaint models = %v, want %v", got, wantInpaint)
	}

	// Angle requires >= 1 reference image; includes single-limit/role-max-1/total-max-1 models too.
	angleResult, err := service.ListImageEditModels(ctx, 1)
	noErr(t, err)
	wantAngle := []string{
		custom.ID + ":acme-multi",
		custom.ID + ":acme-single",
		custom.ID + ":acme-role-one",
		custom.ID + ":acme-total-one",
		official.ID + ":MiniMax-H3-Image",
	}
	if got := modelPairs(angleResult.Models); !reflect.DeepEqual(got, wantAngle) {
		t.Fatalf("angle models = %v, want %v", got, wantAngle)
	}

	// Protected mode returns empty non-nil slice and ProtectedMode=true without error.
	protectedDir := t.TempDir()
	noErr(t, os.WriteFile(filepath.Join(protectedDir, "providers.json"), []byte("{broken"), 0o600))
	noErr(t, os.WriteFile(filepath.Join(protectedDir, "providers.json.bak"), []byte("{broken"), 0o600))
	protected := generation.New(nil, nil, protectedDir)
	noErr(t, protected.Registry().Freeze())
	noErr(t, protected.LoadProviders())
	protectedResult, err := protected.ListImageEditModels(ctx, 2)
	noErr(t, err)
	if !protectedResult.ProtectedMode || protectedResult.Models == nil || len(protectedResult.Models) != 0 {
		t.Fatalf("protected result = %#v", protectedResult)
	}
}

func modelPairs(models []generation.ModelSummary) []string {
	out := make([]string, len(models))
	for i, m := range models {
		out[i] = m.ProviderID + ":" + m.ModelID
	}
	return out
}

func TestDeriveImageEditParamsRespectsDeclaredReferenceModeCapabilities(t *testing.T) {
	t.Parallel()
	fullCaps := refCaps(4, 0, 0, []generation.ParamSpec{
		{
			Key: generation.ParamKeyAspectRatio, Kind: generation.ParamKindSelect, Default: "16:9",
			Options: []generation.ParamOption{{Value: "auto"}, {Value: "16:9"}},
		},
		{
			Key: generation.ParamKeyResolution, Kind: generation.ParamKindSelect, Default: "2K",
			Options: []generation.ParamOption{{Value: "1K"}, {Value: "2K"}, {Value: "4K"}},
		},
		{
			Key: "hidden_toggle", Kind: generation.ParamKindToggle, Default: "false",
			Options: []generation.ParamOption{{Value: "true"}, {Value: "false"}},
		},
	}, map[string]generation.ParamOverride{
		"hidden_toggle": {Hidden: true},
	})
	gotFull := generation.DeriveImageEditParams(fullCaps, "auto", "4K")
	wantFull := map[string]string{
		generation.ParamKeyAspectRatio: "auto",
		generation.ParamKeyResolution:  "4K",
	}
	if !reflect.DeepEqual(gotFull, wantFull) {
		t.Fatalf("full caps params = %v, want %v", gotFull, wantFull)
	}

	// Single-image model without "auto" aspect ratio or resolution keeps its defaults cleanly.
	limitedCaps := refCaps(1, 0, 0, []generation.ParamSpec{
		{
			Key: generation.ParamKeyAspectRatio, Kind: generation.ParamKindSelect, Default: "16:9",
			Options: []generation.ParamOption{{Value: "16:9"}, {Value: "1:1"}},
		},
		{
			Key: "prompt_optimizer", Kind: generation.ParamKindToggle, Default: "false",
			Options: []generation.ParamOption{{Value: "true"}, {Value: "false"}},
		},
	}, nil)
	gotLimited := generation.DeriveImageEditParams(limitedCaps, "auto", "2K")
	wantLimited := map[string]string{
		generation.ParamKeyAspectRatio: "16:9",
		"prompt_optimizer":             "false",
	}
	if !reflect.DeepEqual(gotLimited, wantLimited) {
		t.Fatalf("limited caps params = %v, want %v", gotLimited, wantLimited)
	}

	// Locked resolution must stay at the locked default even when caller requests 4K.
	lockedCaps := refCaps(2, 0, 0, []generation.ParamSpec{
		{
			Key: generation.ParamKeyResolution, Kind: generation.ParamKindSelect, Default: "2K",
			Options: []generation.ParamOption{{Value: "1K"}, {Value: "2K"}, {Value: "4K"}},
		},
	}, map[string]generation.ParamOverride{
		generation.ParamKeyResolution: {Locked: true, Default: "1K"},
	})
	gotLocked := generation.DeriveImageEditParams(lockedCaps, "auto", "4K")
	if !reflect.DeepEqual(gotLocked, map[string]string{generation.ParamKeyResolution: "1K"}) {
		t.Fatalf("locked caps params = %v, want resolution=1K", gotLocked)
	}
}

func TestValidateImageInpaintPromptCapBeforeTemplateCompilation(t *testing.T) {
	t.Parallel()
	if _, err := generation.ValidateAndBuildImageInpaintPrompt("   \n "); err == nil {
		t.Fatal("expected blank prompt error")
	}
	exact := strings.Repeat("画", generation.ImageInpaintMaxPromptRunes-1) + "🎨"
	compiled, err := generation.ValidateAndBuildImageInpaintPrompt("  " + exact + "  ")
	if err != nil {
		t.Fatalf("4000-rune prompt rejected: %v", err)
	}
	if !strings.Contains(compiled, "Image 1") || !strings.Contains(compiled, "Image 2") || !strings.Contains(compiled, exact) {
		t.Fatalf("unexpected compiled prompt: %q", compiled)
	}
	if _, err := generation.ValidateAndBuildImageInpaintPrompt(strings.Repeat("字", generation.ImageInpaintMaxPromptRunes+1)); err == nil {
		t.Fatal("expected 4001-rune prompt error")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "inpaint_prompt_too_long" {
		t.Fatalf("unexpected error for 4001-rune prompt: %v", err)
	}
}
