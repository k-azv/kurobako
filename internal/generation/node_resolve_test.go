package generation_test

import (
	"context"
	"os"
	"path/filepath"
	"slices"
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
			if parameter.Placement != generation.ParamPlacementPrimary || parameter.Default == "" {
				t.Fatalf("reasoning parameter = %#v", parameter)
			}
			if !slices.ContainsFunc(parameter.Options, func(option generation.ParamOption) bool {
				return option.Value == parameter.Default
			}) {
				t.Fatalf("reasoning default %q not in options %+v", parameter.Default, parameter.Options)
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

func TestTextReasoningEffortsDerivationOverridesAndNodeCapabilities(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	service := generation.New(nil, nil, dataDir)
	reg := service.Registry()
	noErr(t, reg.RegisterLLMProtocol(&registryFakeLLM{
		spec: generation.LLMProtocolSpec{ProtocolID: generation.ProtocolOpenAIChat, DisplayName: "OpenAI Chat"},
	}))
	noErr(t, reg.RegisterTextMetadataLookup(registryFakeLookup{
		"mandatory-sota": {
			CanonicalID: "mandatory-sota", DisplayName: "Mandatory SOTA", Vision: true, Reasoning: true,
			SupportedEfforts: []generation.ReasoningEffort{
				generation.ReasoningEffortMax, generation.ReasoningEffortLow,
				generation.ReasoningEffortHigh, generation.ReasoningEffortXHigh,
				generation.ReasoningEffortMedium, generation.ReasoningEffortHigh,
			},
			DefaultEffort:   generation.ReasoningEffortXHigh,
			MaxOutputTokens: 32768,
		},
		"narrow-sota": {
			CanonicalID: "narrow-sota", DisplayName: "Narrow SOTA", Reasoning: true,
			SupportedEfforts: []generation.ReasoningEffort{
				generation.ReasoningEffortLow, generation.ReasoningEffortHigh,
			},
		},
	}))
	noErr(t, reg.Freeze())
	noErr(t, service.LoadProviders())

	created := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "推理档位测试", BaseURL: "https://llm.example.com/v1", APIKey: "k",
		Models: []generation.ProviderModelInput{
			{
				ModelID: "mandatory-sota", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
				Enabled: true, Binding: generation.BindingLLMOpenAIChat,
			},
			{
				ModelID: "narrow-sota", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
				Enabled: true, Binding: generation.BindingLLMOpenAIChat,
				Text: &generation.TextModelInput{
					SameAs: "narrow-sota",
					Overrides: &generation.TextOverrides{DisabledEfforts: []generation.ReasoningEffort{
						generation.ReasoningEffortOff, generation.ReasoningEffortMinimal,
					}},
				},
			},
			{
				ModelID: "custom-unknown", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
				Enabled: true, Binding: generation.BindingLLMOpenAIChat,
				Text: &generation.TextModelInput{Overrides: &generation.TextOverrides{Reasoning: boolPtr(true)}},
			},
		},
	})

	allSeven := []string{"off", "minimal", "low", "medium", "high", "xhigh", "max"}
	mandatory, ok := findModelView(created, "mandatory-sota")
	if !ok || mandatory.Text == nil {
		t.Fatalf("mandatory view = %#v", mandatory)
	}
	wantMandatory := []string{"low", "medium", "high", "xhigh", "max"}
	if !slices.Equal(effortValues(mandatory.Text.Effective.AvailableEfforts), wantMandatory) ||
		!slices.Equal(effortValues(mandatory.Text.Effective.EnabledEfforts), wantMandatory) ||
		mandatory.Text.Effective.DefaultEffort != generation.ReasoningEffortXHigh ||
		mandatory.Text.SameAs != "mandatory-sota" || mandatory.Text.Baseline == nil {
		t.Fatalf("mandatory text caps = %#v", mandatory.Text)
	}
	resolvedMandatory := service.ResolveModelForNode(ctx, created.ID, "mandatory-sota", generation.NodeKindText)
	if len(resolvedMandatory.Capabilities.Parameters) != 1 ||
		resolvedMandatory.Capabilities.Parameters[0].Default != "xhigh" ||
		len(resolvedMandatory.Capabilities.Parameters[0].Options) != 5 {
		t.Fatalf("mandatory node caps = %#v", resolvedMandatory.Capabilities.Parameters)
	}

	// Disabled efforts disjoint from available baseline fall back to all available
	narrow, ok := findModelView(created, "narrow-sota")
	if !ok || narrow.Text == nil ||
		!slices.Equal(effortValues(narrow.Text.Effective.AvailableEfforts), []string{"low", "high"}) ||
		!slices.Equal(effortValues(narrow.Text.Effective.EnabledEfforts), []string{"low", "high"}) ||
		narrow.Text.Effective.DefaultEffort != generation.ReasoningEffortHigh ||
		!slices.Equal(narrow.Text.Overrides.DisabledEfforts, []generation.ReasoningEffort{
			generation.ReasoningEffortOff, generation.ReasoningEffortMinimal,
		}) {
		t.Fatalf("narrow disjoint text caps = %#v", narrow.Text)
	}

	unknown, ok := findModelView(created, "custom-unknown")
	if !ok || unknown.Text == nil ||
		!slices.Equal(effortValues(unknown.Text.Effective.AvailableEfforts), allSeven) ||
		!slices.Equal(effortValues(unknown.Text.Effective.EnabledEfforts), allSeven) ||
		unknown.Text.Effective.DefaultEffort != generation.ReasoningEffortHigh ||
		unknown.Text.SameAs != "" || unknown.Text.Baseline != nil {
		t.Fatalf("unknown text caps = %#v", unknown.Text)
	}

	// Deduplication, canonical ordering, and default fallback priority
	updated := mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: created.ID, Name: created.Name, BaseURL: "https://llm.example.com/v1",
		APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: []generation.ProviderModelInput{
			{
				ModelID: "mandatory-sota", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
				Enabled: true, Binding: generation.BindingLLMOpenAIChat,
				Text: &generation.TextModelInput{
					SameAs: "mandatory-sota",
					Overrides: &generation.TextOverrides{DisabledEfforts: []generation.ReasoningEffort{
						generation.ReasoningEffortMax, generation.ReasoningEffortMedium, generation.ReasoningEffortMedium,
					}},
				},
			},
			{
				ModelID: "narrow-sota", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
				Enabled: true, Binding: generation.BindingLLMOpenAIChat,
				Text: &generation.TextModelInput{
					SameAs: "narrow-sota",
					Overrides: &generation.TextOverrides{DisabledEfforts: []generation.ReasoningEffort{
						generation.ReasoningEffortMedium, generation.ReasoningEffortOff,
					}},
				},
			},
			{
				ModelID: "custom-unknown", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
				Enabled: true, Binding: generation.BindingLLMOpenAIChat,
				Text: &generation.TextModelInput{Overrides: &generation.TextOverrides{
					Reasoning: boolPtr(true),
					DisabledEfforts: []generation.ReasoningEffort{generation.ReasoningEffortMax, generation.ReasoningEffortMinimal,
						generation.ReasoningEffortLow, generation.ReasoningEffortMedium, generation.ReasoningEffortHigh, generation.ReasoningEffortXHigh},
				}},
			},
		},
	})
	mandatory, _ = findModelView(updated, "mandatory-sota")
	if !slices.Equal(mandatory.Text.Overrides.DisabledEfforts, []generation.ReasoningEffort{
		generation.ReasoningEffortMedium, generation.ReasoningEffortMax,
	}) ||
		!slices.Equal(effortValues(mandatory.Text.Effective.EnabledEfforts), []string{"low", "high", "xhigh"}) ||
		mandatory.Text.Effective.DefaultEffort != generation.ReasoningEffortXHigh {
		t.Fatalf("filtered mandatory caps = %#v", mandatory.Text)
	}
	resolvedMandatory = service.ResolveModelForNode(ctx, updated.ID, "mandatory-sota", generation.NodeKindText)
	gotValues := make([]string, 0, len(resolvedMandatory.Capabilities.Parameters[0].Options))
	for _, option := range resolvedMandatory.Capabilities.Parameters[0].Options {
		gotValues = append(gotValues, option.Value)
	}
	if !slices.Equal(gotValues, []string{"low", "high", "xhigh"}) || resolvedMandatory.Capabilities.Parameters[0].Default != "xhigh" {
		t.Fatalf("filtered node options = %v default=%q", gotValues, resolvedMandatory.Capabilities.Parameters[0].Default)
	}
	unknown, _ = findModelView(updated, "custom-unknown")
	if !slices.Equal(effortValues(unknown.Text.Effective.EnabledEfforts), []string{"off"}) ||
		unknown.Text.Effective.DefaultEffort != generation.ReasoningEffortOff {
		t.Fatalf("off-only unknown caps = %#v", unknown.Text)
	}

	// Medium fallback when high absent
	mediumModel := mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: created.ID, Name: created.Name, BaseURL: "https://llm.example.com/v1",
		APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: []generation.ProviderModelInput{{
			ModelID: "custom-unknown", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
			Enabled: true, Binding: generation.BindingLLMOpenAIChat,
			Text: &generation.TextModelInput{Overrides: &generation.TextOverrides{
				Reasoning: boolPtr(true),
				DisabledEfforts: []generation.ReasoningEffort{
					generation.ReasoningEffortOff, generation.ReasoningEffortMinimal,
					generation.ReasoningEffortLow, generation.ReasoningEffortHigh,
					generation.ReasoningEffortXHigh, generation.ReasoningEffortMax,
				},
			}},
		}},
	})
	unknown, _ = findModelView(mediumModel, "custom-unknown")
	if unknown.Text.Effective.DefaultEffort != generation.ReasoningEffortMedium {
		t.Fatalf("medium fallback default = %q, want medium", unknown.Text.Effective.DefaultEffort)
	}

	// Validation rejects unknown effort values
	for _, bad := range [][]generation.ReasoningEffort{{"turbo"}, {"high", "bogus"}} {
		_, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{
			ID: created.ID, Name: created.Name, BaseURL: "https://llm.example.com/v1",
			APIKeyMode: generation.UpdateAPIKeyModeKeep,
			Models: []generation.ProviderModelInput{{
				ModelID: "custom-unknown", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
				Enabled: true, Binding: generation.BindingLLMOpenAIChat,
				Text: &generation.TextModelInput{Overrides: &generation.TextOverrides{
					Reasoning: boolPtr(true), DisabledEfforts: bad,
				}},
			}},
		})
		if appErrorCode(t, err).Code != "provider_config_invalid" {
			t.Fatalf("bad disabled_efforts %v err = %v", bad, err)
		}
	}
}
