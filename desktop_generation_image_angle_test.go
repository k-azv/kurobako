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
			{ModelID: "MiniMax-H3-Image", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceBuiltin, Enabled: true},
			{ModelID: "image-01", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceBuiltin, Enabled: true},
		},
	}))(t)
	api := generationAPI{service: services.Catalog}

	// >= 2 reference images (inpaint): only MiniMax-H3-Image qualifies.
	inpaintResult, err := api.ListImageEditModels(ctx, 2)
	mustOK(t, err)
	if inpaintResult.ProtectedMode || len(inpaintResult.Models) != 1 ||
		inpaintResult.Models[0].ProviderID != provider.ID || inpaintResult.Models[0].ModelID != "MiniMax-H3-Image" {
		t.Fatalf("generationAPI.ListImageEditModels(2) = %#v", inpaintResult)
	}

	// >= 1 reference image (angle): both MiniMax-H3-Image and image-01 qualify in catalog order.
	angleResult, err := api.ListImageEditModels(ctx, 1)
	mustOK(t, err)
	if angleResult.ProtectedMode || len(angleResult.Models) != 2 ||
		angleResult.Models[0].ModelID != "MiniMax-H3-Image" || angleResult.Models[1].ModelID != "image-01" {
		t.Fatalf("generationAPI.ListImageEditModels(1) = %#v", angleResult)
	}

	protectedDir := t.TempDir()
	mustOK(t, os.WriteFile(filepath.Join(protectedDir, "providers.json"), []byte("{broken"), 0o600))
	mustOK(t, os.WriteFile(filepath.Join(protectedDir, "providers.json.bak"), []byte("not-json"), 0o600))
	protected := openDesktopServicesAt(t, protectedDir, filepath.Join(protectedDir, "kurobako.db"))
	protectedResult, err := generationAPI{service: protected.Catalog}.ListImageEditModels(ctx, 2)
	mustOK(t, err)
	if !protectedResult.ProtectedMode || protectedResult.Models == nil || len(protectedResult.Models) != 0 {
		t.Fatalf("protected generationAPI.ListImageEditModels = %#v", protectedResult)
	}
}
