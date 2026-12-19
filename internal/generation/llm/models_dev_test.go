package llm_test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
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
				CanonicalID:      "deepseek-v4.1-flash",
				DisplayName:      "DeepSeek V4.1 Flash",
				Vision:           true,
				Reasoning:        true,
				SupportedEfforts: deepseekEfforts,
				MaxOutputTokens:  384000,
				DefaultProtocol:  generation.BindingLLMOpenAIChat,
			},
		},
		{
			name:    "deepseek v4.1 flash gateway prefix",
			modelID: "opencode-go/deepseek-v4.1-flash",
			want: generation.TextModelMetadata{
				CanonicalID:      "deepseek-v4.1-flash",
				DisplayName:      "DeepSeek V4.1 Flash",
				Vision:           true,
				Reasoning:        true,
				SupportedEfforts: deepseekEfforts,
				MaxOutputTokens:  384000,
				DefaultProtocol:  generation.BindingLLMOpenAIChat,
			},
		},
		{
			name:    "deepseek flash first party",
			modelID: "deepseek-flash",
			want: generation.TextModelMetadata{
				CanonicalID:      "deepseek-flash",
				DisplayName:      "DeepSeek V4.1 Flash 1214",
				Vision:           true,
				Reasoning:        true,
				SupportedEfforts: deepseekEfforts,
				MaxOutputTokens:  393216,
				DefaultProtocol:  generation.BindingLLMOpenAIChat,
			},
		},
		{
			name:    "gpt-6.2-sol mandatory thinking",
			modelID: "gpt-6.2-sol",
			want: generation.TextModelMetadata{
				CanonicalID:      "gpt-6.2-sol",
				DisplayName:      "GPT-6.2 Sol",
				Vision:           true,
				Reasoning:        true,
				SupportedEfforts: mandatoryFive,
				MaxOutputTokens:  128000,
				DefaultProtocol:  generation.BindingLLMOpenAIResponses,
			},
		},
		{
			name:    "gpt-6.3-astra mandatory thinking",
			modelID: "gpt-6.3-astra",
			want: generation.TextModelMetadata{
				CanonicalID:      "gpt-6.3-astra",
				DisplayName:      "GPT-6.3 Astra",
				Vision:           true,
				Reasoning:        true,
				SupportedEfforts: mandatoryFive,
				MaxOutputTokens:  128000,
				DefaultProtocol:  generation.BindingLLMOpenAIResponses,
			},
		},
		{
			name:    "minimax m3.1 flash mandatory thinking",
			modelID: "MiniMax-M3.1-Flash",
			want: generation.TextModelMetadata{
				CanonicalID:      "MiniMax-M3.1-Flash",
				DisplayName:      "MiniMax-M3.1-Flash",
				Vision:           true,
				Reasoning:        true,
				SupportedEfforts: mandatoryFive,
				MaxOutputTokens:  524288,
				DefaultProtocol:  generation.BindingLLMAnthropicMessages,
			},
		},
		{
			name:    "minimax m4 mandatory thinking",
			modelID: "MiniMax-M4",
			want: generation.TextModelMetadata{
				CanonicalID:      "MiniMax-M4",
				DisplayName:      "MiniMax-M4",
				Vision:           true,
				Reasoning:        true,
				SupportedEfforts: mandatoryFive,
				MaxOutputTokens:  262144,
				DefaultProtocol:  generation.BindingLLMAnthropicMessages,
			},
		},
		{
			name:    "claude opus 5.5 mandatory thinking",
			modelID: "claude-opus-5-5",
			want: generation.TextModelMetadata{
				CanonicalID:      "claude-opus-5-5",
				DisplayName:      "Claude Opus 5.5",
				Vision:           true,
				Reasoning:        true,
				SupportedEfforts: mandatoryFive,
				MaxOutputTokens:  128000,
				DefaultProtocol:  generation.BindingLLMAnthropicMessages,
			},
		},
		{
			name:    "claude haiku 5.5 toggle plus effort",
			modelID: "claude-haiku-5-5",
			want: generation.TextModelMetadata{
				CanonicalID: "claude-haiku-5-5",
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
				DefaultProtocol: generation.BindingLLMAnthropicMessages,
			},
		},
		{
			name:    "gemini 4 neon mandatory thinking",
			modelID: "gemini-4-neon",
			want: generation.TextModelMetadata{
				CanonicalID: "gemini-4-neon",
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
				DefaultProtocol: generation.BindingLLMGoogleGemini,
			},
		},
		{
			name:    "glm 5.4 mandatory thinking",
			modelID: "glm-5.4",
			want: generation.TextModelMetadata{
				CanonicalID: "glm-5.4",
				DisplayName: "GLM-5.4",
				Vision:      true,
				Reasoning:   true,
				SupportedEfforts: []generation.ReasoningEffort{
					generation.ReasoningEffortLow,
					generation.ReasoningEffortHigh,
					generation.ReasoningEffortMax,
				},
				MaxOutputTokens: 131072,
				DefaultProtocol: generation.BindingLLMOpenAIChat,
			},
		},
		{
			name:    "provider prefix bare non-reasoning",
			modelID: "openai/gpt-4o",
			want: generation.TextModelMetadata{
				CanonicalID:     "gpt-4o",
				DisplayName:     "GPT-4o",
				Vision:          true,
				Reasoning:       false,
				MaxOutputTokens: 16384,
				DefaultProtocol: generation.BindingLLMOpenAIResponses,
			},
		},
		{
			name:    "models prefix bare",
			modelID: "models/gemini-4-neon",
			want: generation.TextModelMetadata{
				CanonicalID: "gemini-4-neon",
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
				DefaultProtocol: generation.BindingLLMGoogleGemini,
			},
		},
		{
			name:    "normalized dot to hyphen",
			modelID: "claude-opus-5.5",
			want: generation.TextModelMetadata{
				CanonicalID:      "claude-opus-5.5",
				DisplayName:      "Claude Opus 5.5",
				Vision:           true,
				Reasoning:        true,
				SupportedEfforts: mandatoryFive,
				MaxOutputTokens:  128000,
				DefaultProtocol:  generation.BindingLLMAnthropicMessages,
			},
		},
		{
			name:    "normalized date suffix",
			modelID: "claude-opus-5-5-20261201",
			want: generation.TextModelMetadata{
				CanonicalID:      "claude-opus-5-5",
				DisplayName:      "Claude Opus 5.5",
				Vision:           true,
				Reasoning:        true,
				SupportedEfforts: mandatoryFive,
				MaxOutputTokens:  128000,
				DefaultProtocol:  generation.BindingLLMAnthropicMessages,
			},
		},
		{
			name:    "normalized tag suffix",
			modelID: "deepseek-flash:thinking",
			want: generation.TextModelMetadata{
				CanonicalID:      "deepseek-flash",
				DisplayName:      "DeepSeek V4.1 Flash 1214",
				Vision:           true,
				Reasoning:        true,
				SupportedEfforts: deepseekEfforts,
				MaxOutputTokens:  393216,
				DefaultProtocol:  generation.BindingLLMOpenAIChat,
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

func TestModelsDevExactLookupAgainstFuzzyMatching(t *testing.T) {
	t.Parallel()
	catalog := llm.NewModelsDevCatalog("")
	cases := []struct {
		name        string
		query       string
		canonicalID string
		protocol    string
	}{
		{name: "prefix bare", query: "opencode-go/deepseek-v4.1-flash", canonicalID: "deepseek-v4.1-flash", protocol: generation.BindingLLMOpenAIChat},
		{name: "models prefix", query: "models/gemini-4-neon", canonicalID: "gemini-4-neon", protocol: generation.BindingLLMGoogleGemini},
		{name: "dot normalized", query: "agnes-2-0-flash", canonicalID: "agnes-2.0-flash", protocol: generation.BindingLLMOpenAIChat},
		{name: "date normalized", query: "claude-opus-5-5-20261201", canonicalID: "claude-opus-5-5", protocol: generation.BindingLLMAnthropicMessages},
		{name: "tag normalized", query: "deepseek-flash:thinking", canonicalID: "deepseek-flash", protocol: generation.BindingLLMOpenAIChat},
		{name: "case folded canonical", query: "GPT-4o", canonicalID: "gpt-4o", protocol: generation.BindingLLMOpenAIResponses},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			metadata, found := catalog.LookupTextModel(tc.query)
			if !found || metadata.CanonicalID != tc.canonicalID || metadata.DefaultProtocol != tc.protocol {
				t.Fatalf("LookupTextModel(%q) = %+v found=%v, want canonical %q protocol %q", tc.query, metadata, found, tc.canonicalID, tc.protocol)
			}
			exact, source, exactFound := catalog.LookupExactTextModel(tc.canonicalID)
			if !exactFound || source != generation.TextCatalogSourceEmbedded || !reflect.DeepEqual(exact, metadata) {
				t.Fatalf("LookupExactTextModel(%q) = %+v source=%q found=%v, want %+v embedded", tc.canonicalID, exact, source, exactFound, metadata)
			}
			if tc.query == tc.canonicalID || strings.EqualFold(tc.query, tc.canonicalID) {
				if _, _, found := catalog.LookupExactTextModel(" " + tc.query + " "); !found {
					t.Fatalf("LookupExactTextModel(trimmed %q) missed", tc.query)
				}
				return
			}
			if _, _, found := catalog.LookupExactTextModel(tc.query); found {
				t.Fatalf("LookupExactTextModel(%q) matched non-canonical query %q", tc.canonicalID, tc.query)
			}
		})
	}
	if _, _, found := catalog.LookupExactTextModel(""); found {
		t.Fatal("LookupExactTextModel(empty) found")
	}
	if _, _, found := catalog.LookupExactTextModel("unknown-model-xyz"); found {
		t.Fatal("LookupExactTextModel(unknown) found")
	}
}

func TestModelsDevReferencesSortedAndDefensivelyCopied(t *testing.T) {
	t.Parallel()
	catalog := llm.NewModelsDevCatalog("")
	references := catalog.ListTextModelReferences()
	if len(references) < 1000 {
		t.Fatalf("references = %d, want embedded catalog entries", len(references))
	}
	for index, reference := range references {
		if strings.TrimSpace(reference.ID) == "" || strings.TrimSpace(reference.Name) == "" {
			t.Fatalf("reference[%d] = %+v", index, reference)
		}
		if index == 0 {
			continue
		}
		if strings.ToLower(references[index-1].ID) > strings.ToLower(reference.ID) {
			t.Fatalf("references not sorted by lowercase ID at %d: %q > %q", index, references[index-1].ID, reference.ID)
		}
	}
	original := references[0]
	references[0] = generation.TextModelReference{ID: "mutated", Name: "Mutated"}
	again := catalog.ListTextModelReferences()
	if len(again) != len(references) || again[0] != original {
		t.Fatalf("ListTextModelReferences defensive copy broken: %+v", again[0])
	}
}

func TestModelsDevCatalogSourceEmbeddedAndDiskCache(t *testing.T) {
	t.Parallel()
	embedded := llm.NewModelsDevCatalog("")
	if _, source, found := embedded.LookupExactTextModel("gpt-4o"); !found || source != generation.TextCatalogSourceEmbedded {
		t.Fatalf("embedded gpt-4o found=%v source=%q", found, source)
	}

	dataDir := t.TempDir()
	content := `{
		"schema_version":1,
		"fetched_at":"2026-12-17T12:00:00Z",
		"models":{
			"cached-model":{"id":"cached-model","name":"Cached Model","max_output_tokens":512,"default_protocol":"llm/anthropic_messages"},
			"key-only":{"name":"Key Only","max_output_tokens":256}
		}
	}`
	if err := os.WriteFile(filepath.Join(dataDir, "models_dev_cache.json"), []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	disk := llm.NewModelsDevCatalog(dataDir)
	cached, source, found := disk.LookupExactTextModel("cached-model")
	if !found || source != generation.TextCatalogSourceOnline || cached.CanonicalID != "cached-model" ||
		cached.DisplayName != "Cached Model" || cached.DefaultProtocol != generation.BindingLLMAnthropicMessages {
		t.Fatalf("disk cached-model = %+v source=%q found=%v", cached, source, found)
	}
	keyOnly, source, found := disk.LookupExactTextModel("key-only")
	if !found || source != generation.TextCatalogSourceOnline || keyOnly.CanonicalID != "key-only" {
		t.Fatalf("disk key-only = %+v source=%q found=%v", keyOnly, source, found)
	}
	if references := disk.ListTextModelReferences(); len(references) != 2 {
		t.Fatalf("disk references = %+v", references)
	}
	if _, _, found := disk.LookupExactTextModel("gpt-4o"); found {
		t.Fatal("valid disk cache must replace embedded snapshot")
	}
}

func TestModelsDevEmbeddedSnapshotIntegrity(t *testing.T) {
	t.Parallel()
	validProtocols := map[string]bool{
		"":                                     true,
		generation.BindingLLMOpenAIChat:        true,
		generation.BindingLLMOpenAIResponses:   true,
		generation.BindingLLMAnthropicMessages: true,
		generation.BindingLLMGoogleGemini:      true,
	}
	catalog := llm.NewModelsDevCatalog("")
	references := catalog.ListTextModelReferences()
	seen := make(map[string]string, len(references))
	for _, reference := range references {
		lowerID := strings.ToLower(reference.ID)
		if lowerID == "" || reference.Name == "" {
			t.Fatalf("invalid reference %+v", reference)
		}
		if previous, exists := seen[lowerID]; exists {
			t.Fatalf("duplicate canonical ID %q vs %q", reference.ID, previous)
		}
		seen[lowerID] = reference.ID
		metadata, source, found := catalog.LookupExactTextModel(reference.ID)
		if !found || source != generation.TextCatalogSourceEmbedded {
			t.Fatalf("LookupExactTextModel(%q) found=%v source=%q", reference.ID, found, source)
		}
		if metadata.CanonicalID != reference.ID || metadata.DisplayName != reference.Name ||
			metadata.MaxOutputTokens < 0 || !validProtocols[metadata.DefaultProtocol] {
			t.Fatalf("metadata %+v does not match reference %+v", metadata, reference)
		}
	}
	anchors := map[string]string{
		"deepseek-flash":      generation.BindingLLMOpenAIChat,
		"deepseek-v4.1-flash": generation.BindingLLMOpenAIChat,
		"gpt-4o":              generation.BindingLLMOpenAIResponses,
		"claude-opus-5-5":     generation.BindingLLMAnthropicMessages,
		"gemini-4-neon":       generation.BindingLLMGoogleGemini,
	}
	for id, wantProtocol := range anchors {
		metadata, _, found := catalog.LookupExactTextModel(id)
		if !found || metadata.DefaultProtocol != wantProtocol {
			t.Fatalf("anchor %q = %+v found=%v, want protocol %q", id, metadata, found, wantProtocol)
		}
	}
}

func TestCompactModelsDevRawJSONProtocolMapping(t *testing.T) {
	t.Parallel()
	raw := []byte(`{
		"p-openai": {
			"npm": "@ai-sdk/openai",
			"models": {
				"inherit-openai": {"id":"inherit-openai","name":"Inherit OpenAI"},
				"override-anthropic": {"id":"override-anthropic","name":"Override Anthropic","provider":{"npm":"@ai-sdk/anthropic"}},
				"override-unknown": {"id":"override-unknown","name":"Override Unknown","provider":{"npm":"@acme/provider"}},
				"provider-empty": {"id":"provider-empty","name":"Provider Empty","provider":{"npm":""}}
			}
		},
		"p-anthropic": {
			"npm": "@ai-sdk/anthropic",
			"models": {
				"inherit-anthropic": {"id":"inherit-anthropic","name":"Inherit Anthropic"},
				"override-google": {"id":"override-google","name":"Override Google","provider":{"npm":"@ai-sdk/google"}}
			}
		},
		"p-google": {
			"npm": "@ai-sdk/google",
			"models": {
				"inherit-google": {"id":"inherit-google","name":"Inherit Google"}
			}
		},
		"p-xai": {
			"npm": "@ai-sdk/xai",
			"models": {
				"inherit-xai": {"id":"inherit-xai","name":"Inherit xAI"}
			}
		},
		"p-mistral": {
			"npm": "@ai-sdk/mistral",
			"models": {
				"inherit-mistral": {"id":"inherit-mistral","name":"Inherit Mistral"}
			}
		},
		"p-compatible": {
			"npm": "@ai-sdk/openai-compatible",
			"models": {
				"inherit-compatible": {"id":"inherit-compatible","name":"Inherit Compatible"},
				"override-openai": {"id":"override-openai","name":"Override OpenAI","provider":{"npm":"@ai-sdk/openai"}}
			}
		},
		"p-unknown": {
			"npm": "@acme/provider",
			"models": {
				"inherit-unknown": {"id":"inherit-unknown","name":"Inherit Unknown"}
			}
		},
		"p-missing": {
			"models": {
				"missing-npm": {"id":"missing-npm","name":"Missing NPM"}
			}
		}
	}`)
	compacted, err := llm.CompactModelsDevRawJSON(raw)
	if err != nil {
		t.Fatalf("CompactModelsDevRawJSON: %v", err)
	}
	var file struct {
		SchemaVersion int `json:"schema_version"`
		Models        map[string]struct {
			DefaultProtocol string `json:"default_protocol"`
		} `json:"models"`
	}
	if err := json.Unmarshal(compacted, &file); err != nil {
		t.Fatalf("decode compacted JSON: %v", err)
	}
	if file.SchemaVersion != 1 {
		t.Fatalf("compacted schema_version = %d, want 1", file.SchemaVersion)
	}
	want := map[string]string{
		"inherit-openai":     generation.BindingLLMOpenAIResponses,
		"override-anthropic": generation.BindingLLMAnthropicMessages,
		"override-unknown":   "",
		"provider-empty":     generation.BindingLLMOpenAIResponses,
		"inherit-anthropic":  generation.BindingLLMAnthropicMessages,
		"override-google":    generation.BindingLLMGoogleGemini,
		"inherit-google":     generation.BindingLLMGoogleGemini,
		"inherit-xai":        generation.BindingLLMOpenAIChat,
		"inherit-mistral":    generation.BindingLLMOpenAIChat,
		"inherit-compatible": generation.BindingLLMOpenAIChat,
		"override-openai":    generation.BindingLLMOpenAIResponses,
		"inherit-unknown":    "",
		"missing-npm":        "",
	}
	if len(file.Models) != len(want) {
		t.Fatalf("compacted models = %d, want %d", len(file.Models), len(want))
	}
	for modelID, wantProtocol := range want {
		got, exists := file.Models[modelID]
		if !exists || got.DefaultProtocol != wantProtocol {
			t.Fatalf("model %q = %+v found=%v, want protocol %q", modelID, got, exists, wantProtocol)
		}
	}
	if _, err := llm.CompactModelsDevRawJSON([]byte("{broken")); err == nil {
		t.Fatal("invalid raw JSON must fail")
	}
	if _, err := llm.CompactModelsDevRawJSON([]byte(`{"p":{"models":{"image":{"id":"image","name":"Image","modalities":{"input":["text"],"output":["image"]}}}}}`)); err == nil {
		t.Fatal("raw catalog without text models must fail")
	}
}
