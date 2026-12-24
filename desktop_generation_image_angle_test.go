package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
)

func TestGenerationAPIListImageEditModelsExposesReadyModelsAndProtectedMode(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	services := openDesktopServices(t)
	provider := must(services.Catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "角度列表绑定", PresetID: "minimax", BaseURL: "http://127.0.0.1:1", APIKey: "key",
		Models: []generation.ProviderModelInput{
			{ModelID: "image-01", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceBuiltin, Enabled: true},
			{ModelID: "MiniMax-H3-Image", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceBuiltin, Enabled: true},
		},
	}))(t)
	api := generationAPI{service: services.Catalog}
	result, err := api.ListImageEditModels(ctx)
	mustOK(t, err)
	if result.ProtectedMode || len(result.Models) != 1 ||
		result.Models[0].ProviderID != provider.ID || result.Models[0].ModelID != "MiniMax-H3-Image" {
		t.Fatalf("generationAPI.ListImageEditModels = %#v", result)
	}

	protectedDir := t.TempDir()
	mustOK(t, os.WriteFile(filepath.Join(protectedDir, "providers.json"), []byte("{broken"), 0o600))
	mustOK(t, os.WriteFile(filepath.Join(protectedDir, "providers.json.bak"), []byte("not-json"), 0o600))
	protected := openDesktopServicesAt(t, protectedDir, filepath.Join(protectedDir, "kurobako.db"))
	protectedResult, err := generationAPI{service: protected.Catalog}.ListImageEditModels(ctx)
	mustOK(t, err)
	if !protectedResult.ProtectedMode || protectedResult.Models == nil || len(protectedResult.Models) != 0 {
		t.Fatalf("protected generationAPI.ListImageEditModels = %#v", protectedResult)
	}
}
