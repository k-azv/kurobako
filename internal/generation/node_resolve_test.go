package generation_test

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
)

func TestResolveModelForNodeTriStateAndProtectedMode(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := filepath.Join(t.TempDir(), "data")
	service := newTestService(t, nil, dataDir)
	summary := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "状态投影账号", PresetID: "minimax", SiteID: "cn",
		Models: []generation.ProviderModelInput{
			{ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceBuiltin, Enabled: true},
			{ModelID: "image-01", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceBuiltin, Enabled: false},
			{ModelID: "MiniMax-M3", NodeKind: generation.NodeKindText, Source: generation.ModelSourceBuiltin, Enabled: true},
		},
	})

	available := service.ResolveModelForNode(ctx, summary.ID, "MiniMax-H3", generation.NodeKindVideo)
	if available.Status != generation.ResolvedModelStatusAvailable || !available.ProviderExists ||
		available.ProviderName != "状态投影账号" || available.ModelDisplayName != "MiniMax-H3" ||
		available.NodeKind != generation.NodeKindVideo || available.NodeKindMismatch ||
		len(available.Capabilities.Modes) == 0 || available.ProtectedMode {
		t.Fatalf("available model = %#v", available)
	}
	mismatch := service.ResolveModelForNode(ctx, summary.ID, "MiniMax-H3", generation.NodeKindImage)
	if !mismatch.NodeKindMismatch {
		t.Fatalf("node kind mismatch not reported: %#v", mismatch)
	}

	disabled := service.ResolveModelForNode(ctx, summary.ID, "image-01", generation.NodeKindImage)
	if disabled.Status != generation.ResolvedModelStatusDisabled || !disabled.ProviderExists ||
		disabled.ModelDisplayName == "" || disabled.NodeKind != generation.NodeKindImage {
		t.Fatalf("disabled model = %#v", disabled)
	}

	missingModel := service.ResolveModelForNode(ctx, summary.ID, "missing-model", generation.NodeKindImage)
	if missingModel.Status != generation.ResolvedModelStatusUnavailable || !missingModel.ProviderExists ||
		missingModel.ModelDisplayName != "missing-model" || missingModel.ProviderName != "状态投影账号" {
		t.Fatalf("missing model = %#v", missingModel)
	}
	missingProvider := service.ResolveModelForNode(ctx, "missing-provider", "image-01", generation.NodeKindImage)
	if missingProvider.Status != generation.ResolvedModelStatusUnavailable || missingProvider.ProviderExists ||
		missingProvider.ModelDisplayName != "image-01" {
		t.Fatalf("missing provider = %#v", missingProvider)
	}

	text := service.ResolveModelForNode(ctx, summary.ID, "MiniMax-M3", generation.NodeKindText)
	if text.Status != generation.ResolvedModelStatusAvailable || len(text.Capabilities.Modes) != 1 ||
		text.Capabilities.Modes[0].ID != "script" {
		t.Fatalf("text model = %#v", text)
	}
	for _, parameter := range text.Capabilities.Parameters {
		if parameter.Key == generation.ParamKeyReasoningEffort {
			if parameter.Placement != generation.ParamPlacementPrimary || parameter.Default != "off" {
				t.Fatalf("reasoning parameter = %#v", parameter)
			}
		}
		if parameter.Key == "temperature" || parameter.Key == "top_p" || parameter.Key == "max_tokens" {
			t.Fatalf("unexpected text parameter = %#v", parameter)
		}
	}

	defaultModel, ok := service.DefaultModelForKind(ctx, generation.NodeKindVideo)
	if !ok || defaultModel.Status != generation.ResolvedModelStatusAvailable || defaultModel.ModelID != "MiniMax-H3" {
		t.Fatalf("default video model = %#v, ok=%v", defaultModel, ok)
	}
	if _, ok := service.DefaultModelForKind(ctx, generation.NodeKindAudio); ok {
		t.Fatal("disabled audio models must not resolve as default")
	}

	if err := os.WriteFile(filepath.Join(dataDir, "providers.json"), []byte("{broken"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "providers.json.bak"), []byte("{broken"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := service.ReloadProviders(ctx); err != nil {
		t.Fatal(err)
	}
	if service.StoreStatus() != generation.ProviderStoreStatusReadOnlyProtected {
		t.Fatalf("status = %s", service.StoreStatus())
	}
	protected := service.ResolveModelForNode(ctx, summary.ID, "MiniMax-H3", generation.NodeKindVideo)
	if !protected.ProtectedMode || protected.Status != generation.ResolvedModelStatusUnavailable ||
		protected.ModelDisplayName != "MiniMax-H3" {
		t.Fatalf("protected model = %#v", protected)
	}
	if _, ok := service.DefaultModelForKind(ctx, generation.NodeKindVideo); ok {
		t.Fatal("protected mode must not resolve default model")
	}
}
