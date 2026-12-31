package node_test

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
)

func TestMissingTextSameAsReferenceStillResolvesEvaluatesAndSubmits(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	config := generation.ProviderConfigFile{
		SchemaVersion: generation.ProviderConfigSchemaVersion,
		Providers: []generation.Provider{{
			ID: "prov-ghost", Name: "失效引用账号", BaseURL: "http://127.0.0.1:1", APIKey: "ghost-key",
			CreatedAt: 1, UpdatedAt: 1,
			Models: []generation.ModelEntry{{
				ModelID: "vip-writer", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
				Enabled: true, Binding: generation.BindingLLMOpenAIChat,
				Text: &generation.TextModelConfig{
					SameAs: "ghost-model",
					Baseline: &generation.TextCapabilities{
						Vision: true, Reasoning: true,
						SupportedEfforts: []generation.ReasoningEffort{
							generation.ReasoningEffortLow, generation.ReasoningEffortHigh,
						},
						DefaultEffort:   generation.ReasoningEffortHigh,
						MaxOutputTokens: 4096,
					},
					Overrides: &generation.TextOverrides{
						DisabledEfforts: []generation.ReasoningEffort{generation.ReasoningEffortLow},
					},
				},
			}},
		}},
	}
	raw, err := json.MarshalIndent(config, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "providers.json"), append(raw, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}

	f := newTaskEngineFixtureAt(t, "", "", dataDir, defaultEngineOptions(), nil)
	resolved := f.catalog.ResolveModelForNode(ctx, "prov-ghost", "vip-writer", generation.NodeKindText)
	if resolved.Status != generation.ResolvedModelStatusAvailable || resolved.ModelDisplayName != "vip-writer" ||
		len(resolved.Capabilities.Modes) != 1 ||
		!slices.Equal(resolved.Capabilities.Modes[0].Roles["reference"], []string{"text", "image"}) {
		t.Fatalf("resolved missing-reference model = %#v", resolved)
	}
	if len(resolved.Capabilities.Parameters) != 1 {
		t.Fatalf("resolved missing-reference parameters = %#v", resolved.Capabilities.Parameters)
	}
	reasoning := resolved.Capabilities.Parameters[0]
	if reasoning.Key != generation.ParamKeyReasoningEffort || reasoning.Default != "high" ||
		len(reasoning.Options) != 1 || reasoning.Options[0].Value != "high" {
		t.Fatalf("resolved missing-reference reasoning = %#v", reasoning)
	}

	target, err := f.nodes.CreateNodeForTest(ctx, "project", "text")
	if err != nil {
		t.Fatal(err)
	}
	cfg, err := f.nodes.GetNodeConfig(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	cfg.ProviderID, cfg.ModelID, cfg.InputMode = "prov-ghost", "vip-writer", "script"
	cfg.Prompt = promptTokens("失效引用仍可提交")
	cfg.Params = generation.DefaultParamValues(resolved.Capabilities, "script")
	saved, err := f.nodes.SaveNodeConfig(ctx, target.ID, cfg)
	if err != nil {
		t.Fatal(err)
	}
	if saved.Evaluated.ModelStatus != node.ModelStatusAvailable || !saved.Evaluated.CanSubmit ||
		saved.Evaluated.ModelDisplayName != "vip-writer" || len(saved.Evaluated.SubmitErrors) != 0 ||
		!slices.Equal(optionValuesFromEvaluated(evaluatedParam(t, saved.Evaluated, generation.ParamKeyReasoningEffort)), []string{"high"}) {
		t.Fatalf("evaluated missing-reference config = %#v", saved.Evaluated)
	}
	task, err := f.nodes.SubmitNodeTask(ctx, target.ID)
	if err != nil {
		t.Fatalf("submit missing-reference task: %v", err)
	}
	if task.ID == "" || task.ModelID != "vip-writer" || task.ProviderID != "prov-ghost" {
		t.Fatalf("submitted missing-reference task = %#v", task)
	}
}
