package llm_test

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/generation/llm"
)

func TestModelsDevEmbeddedSnapshotLookup(t *testing.T) {
	t.Parallel()
	catalog := llm.NewModelsDevCatalog("")

	cases := []struct {
		name    string
		modelID string
		want    generation.TextModelMetadata
	}{
		{
			name:    "exact",
			modelID: "MiniMax-M3",
			want:    generation.TextModelMetadata{DisplayName: "MiniMax-M3", Vision: true, Reasoning: true, MaxOutputTokens: 524288},
		},
		{
			name:    "provider prefix bare",
			modelID: "openai/gpt-4o",
			want:    generation.TextModelMetadata{DisplayName: "GPT-4o", Vision: true, Reasoning: false, MaxOutputTokens: 16384},
		},
		{
			name:    "models prefix bare",
			modelID: "models/gemini-2.5-pro",
			want:    generation.TextModelMetadata{DisplayName: "Gemini 2.5 Pro", Vision: true, Reasoning: true, MaxOutputTokens: 65536},
		},
		{
			name:    "normalized dot to hyphen",
			modelID: "claude-sonnet-4.5",
			want:    generation.TextModelMetadata{DisplayName: "Claude Sonnet 4.5", Vision: true, Reasoning: true, MaxOutputTokens: 64000},
		},
		{
			name:    "normalized date suffix",
			modelID: "claude-sonnet-4-5-20250929",
			want:    generation.TextModelMetadata{DisplayName: "Claude Sonnet 4.5", Vision: true, Reasoning: true, MaxOutputTokens: 64000},
		},
		{
			name:    "normalized tag suffix",
			modelID: "deepseek-chat:thinking",
			want:    generation.TextModelMetadata{DisplayName: "DeepSeek Chat", Vision: false, Reasoning: true, MaxOutputTokens: 8192},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			metadata, found := catalog.LookupTextModel(tc.modelID)
			if !found {
				t.Fatalf("LookupTextModel(%q) not found", tc.modelID)
			}
			if metadata != tc.want {
				t.Fatalf("LookupTextModel(%q) = %+v, want %+v", tc.modelID, metadata, tc.want)
			}
		})
	}
	if _, found := catalog.LookupTextModel("unknown-model-xyz"); found {
		t.Fatal("LookupTextModel(unknown-model-xyz) found unexpectedly")
	}
}

func TestModelsDevCorruptCacheFallsBackToEmbeddedSnapshot(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	cachePath := filepath.Join(dataDir, "models_dev_cache.json")
	if err := os.WriteFile(cachePath, []byte("{corrupt"), 0o600); err != nil {
		t.Fatalf("write corrupt cache: %v", err)
	}
	catalog := llm.NewModelsDevCatalog(dataDir)
	metadata, found := catalog.LookupTextModel("gpt-4o")
	if !found {
		t.Fatal("LookupTextModel(gpt-4o) not found after corrupt cache")
	}
	if metadata.DisplayName != "GPT-4o" {
		t.Fatalf("metadata = %+v", metadata)
	}
}
