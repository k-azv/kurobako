package llm_test

import (
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/generation/llm"
)

func TestModelsDevEmbeddedSnapshotLookup(t *testing.T) {
	t.Parallel()
	catalog := llm.NewModelsDevCatalog("")

	mandatoryFive := []generation.ReasoningEffort{
		generation.ReasoningEffortLow,
		generation.ReasoningEffortMedium,
		generation.ReasoningEffortHigh,
		generation.ReasoningEffortXHigh,
		generation.ReasoningEffortMax,
	}
	deepseekEfforts := []generation.ReasoningEffort{
		generation.ReasoningEffortOff,
		generation.ReasoningEffortLow,
		generation.ReasoningEffortHigh,
		generation.ReasoningEffortMax,
	}

	cases := []struct {
		name    string
		modelID string
		want    generation.TextModelMetadata
	}{
		{
			name:    "deepseek v4.1 flash bare",
			modelID: "deepseek-v4.1-flash",
			want: generation.TextModelMetadata{
				DisplayName:      "DeepSeek V4.1 Flash",
				Vision:           true,
				Reasoning:        true,
				SupportedEfforts: deepseekEfforts,
				MaxOutputTokens:  384000,
			},
		},
		{
			name:    "deepseek v4.1 flash gateway prefix",
			modelID: "opencode-go/deepseek-v4.1-flash",
			want: generation.TextModelMetadata{
				DisplayName:      "DeepSeek V4.1 Flash",
				Vision:           true,
				Reasoning:        true,
				SupportedEfforts: deepseekEfforts,
				MaxOutputTokens:  384000,
			},
		},
		{
			name:    "deepseek flash first party",
			modelID: "deepseek-flash",
			want: generation.TextModelMetadata{
				DisplayName:      "DeepSeek V4.1 Flash 1214",
				Vision:           true,
				Reasoning:        true,
				SupportedEfforts: deepseekEfforts,
				MaxOutputTokens:  393216,
			},
		},
		{
			name:    "gpt-6.2-sol mandatory thinking",
			modelID: "gpt-6.2-sol",
			want: generation.TextModelMetadata{
				DisplayName:      "GPT-6.2 Sol",
				Vision:           true,
				Reasoning:        true,
				SupportedEfforts: mandatoryFive,
				MaxOutputTokens:  128000,
			},
		},
		{
			name:    "gpt-6.3-astra mandatory thinking",
			modelID: "gpt-6.3-astra",
			want: generation.TextModelMetadata{
				DisplayName:      "GPT-6.3 Astra",
				Vision:           true,
				Reasoning:        true,
				SupportedEfforts: mandatoryFive,
				MaxOutputTokens:  128000,
			},
		},
		{
			name:    "minimax m3.1 flash mandatory thinking",
			modelID: "MiniMax-M3.1-Flash",
			want: generation.TextModelMetadata{
				DisplayName:      "MiniMax-M3.1-Flash",
				Vision:           true,
				Reasoning:        true,
				SupportedEfforts: mandatoryFive,
				MaxOutputTokens:  524288,
			},
		},
		{
			name:    "minimax m4 mandatory thinking",
			modelID: "MiniMax-M4",
			want: generation.TextModelMetadata{
				DisplayName:      "MiniMax-M4",
				Vision:           true,
				Reasoning:        true,
				SupportedEfforts: mandatoryFive,
				MaxOutputTokens:  262144,
			},
		},
		{
			name:    "claude opus 5.5 mandatory thinking",
			modelID: "claude-opus-5-5",
			want: generation.TextModelMetadata{
				DisplayName:      "Claude Opus 5.5",
				Vision:           true,
				Reasoning:        true,
				SupportedEfforts: mandatoryFive,
				MaxOutputTokens:  128000,
			},
		},
		{
			name:    "claude haiku 5.5 toggle plus effort",
			modelID: "claude-haiku-5-5",
			want: generation.TextModelMetadata{
				DisplayName: "Claude Haiku 5.5",
				Vision:      true,
				Reasoning:   true,
				SupportedEfforts: []generation.ReasoningEffort{
					generation.ReasoningEffortOff,
					generation.ReasoningEffortLow,
					generation.ReasoningEffortMedium,
					generation.ReasoningEffortHigh,
					generation.ReasoningEffortXHigh,
					generation.ReasoningEffortMax,
				},
				MaxOutputTokens: 128000,
			},
		},
		{
			name:    "gemini 4 neon mandatory thinking",
			modelID: "gemini-4-neon",
			want: generation.TextModelMetadata{
				DisplayName: "Gemini 4 Neon",
				Vision:      true,
				Reasoning:   true,
				SupportedEfforts: []generation.ReasoningEffort{
					generation.ReasoningEffortLow,
					generation.ReasoningEffortMedium,
					generation.ReasoningEffortHigh,
					generation.ReasoningEffortXHigh,
				},
				MaxOutputTokens: 65536,
			},
		},
		{
			name:    "glm 5.4 mandatory thinking",
			modelID: "glm-5.4",
			want: generation.TextModelMetadata{
				DisplayName: "GLM-5.4",
				Vision:      true,
				Reasoning:   true,
				SupportedEfforts: []generation.ReasoningEffort{
					generation.ReasoningEffortLow,
					generation.ReasoningEffortHigh,
					generation.ReasoningEffortMax,
				},
				MaxOutputTokens: 131072,
			},
		},
		{
			name:    "provider prefix bare non-reasoning",
			modelID: "openai/gpt-4o",
			want: generation.TextModelMetadata{
				DisplayName:     "GPT-4o",
				Vision:          true,
				Reasoning:       false,
				MaxOutputTokens: 16384,
			},
		},
		{
			name:    "models prefix bare",
			modelID: "models/gemini-4-neon",
			want: generation.TextModelMetadata{
				DisplayName: "Gemini 4 Neon",
				Vision:      true,
				Reasoning:   true,
				SupportedEfforts: []generation.ReasoningEffort{
					generation.ReasoningEffortLow,
					generation.ReasoningEffortMedium,
					generation.ReasoningEffortHigh,
					generation.ReasoningEffortXHigh,
				},
				MaxOutputTokens: 65536,
			},
		},
		{
			name:    "normalized dot to hyphen",
			modelID: "claude-opus-5.5",
			want: generation.TextModelMetadata{
				DisplayName:      "Claude Opus 5.5",
				Vision:           true,
				Reasoning:        true,
				SupportedEfforts: mandatoryFive,
				MaxOutputTokens:  128000,
			},
		},
		{
			name:    "normalized date suffix",
			modelID: "claude-opus-5-5-20261201",
			want: generation.TextModelMetadata{
				DisplayName:      "Claude Opus 5.5",
				Vision:           true,
				Reasoning:        true,
				SupportedEfforts: mandatoryFive,
				MaxOutputTokens:  128000,
			},
		},
		{
			name:    "normalized tag suffix",
			modelID: "deepseek-flash:thinking",
			want: generation.TextModelMetadata{
				DisplayName:      "DeepSeek V4.1 Flash 1214",
				Vision:           true,
				Reasoning:        true,
				SupportedEfforts: deepseekEfforts,
				MaxOutputTokens:  393216,
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			metadata, found := catalog.LookupTextModel(tc.modelID)
			if !found {
				t.Fatalf("LookupTextModel(%q) not found", tc.modelID)
			}
			if !reflect.DeepEqual(metadata, tc.want) {
				t.Fatalf("LookupTextModel(%q) = %+v, want %+v", tc.modelID, metadata, tc.want)
			}
		})
	}

	// 验证强制思考模型不含 off 且返回切片已克隆避免调用方污染目录
	astra, found := catalog.LookupTextModel("gpt-6.3-astra")
	if !found || slices.Contains(astra.SupportedEfforts, generation.ReasoningEffortOff) {
		t.Fatalf("gpt-6.3-astra must be mandatory thinking, got %+v", astra)
	}
	astra.SupportedEfforts[0] = generation.ReasoningEffortOff
	astraAgain, _ := catalog.LookupTextModel("gpt-6.3-astra")
	if slices.Contains(astraAgain.SupportedEfforts, generation.ReasoningEffortOff) {
		t.Fatalf("catalog SupportedEfforts was mutated by caller: %+v", astraAgain.SupportedEfforts)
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
