package node_test

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
)

func evaluatedParam(t *testing.T, evaluated node.EvaluatedNodeConfig, key string) node.EvaluatedParam {
	t.Helper()
	for _, parameter := range evaluated.Parameters {
		if parameter.Key == key {
			return parameter
		}
	}
	t.Fatalf("evaluated parameter %q missing in %#v", key, evaluated.Parameters)
	return node.EvaluatedParam{}
}

func hasSubmitError(evaluated node.EvaluatedNodeConfig, code, field string) bool {
	for _, issue := range evaluated.SubmitErrors {
		if issue.Code == code && (field == "" || issue.Field == field) {
			return true
		}
	}
	return false
}

func TestEvaluatedNodeConfigTriStateAndProtectedMode(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, _, _, nodes, catalog := newTestNodeStore(t)
	provider, err := catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "状态账号", PresetID: "minimax", SiteID: "cn",
		Models: []generation.ProviderModelInput{{
			ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceBuiltin, Enabled: true,
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	resolved := catalog.ResolveModelForNode(ctx, provider.ID, "MiniMax-H3", generation.NodeKindVideo)
	target, err := nodes.CreateNodeForTest(ctx, "project", "video")
	if err != nil {
		t.Fatal(err)
	}
	config, err := nodes.GetNodeConfig(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	config.ProviderID, config.ModelID, config.InputMode = provider.ID, "MiniMax-H3", "text-to-video"
	config.Prompt = promptTokens("镜头推进")
	config.Params = generation.DefaultParamValues(resolved.Capabilities, "text-to-video")
	saved, err := nodes.SaveNodeConfig(ctx, target.ID, config)
	if err != nil {
		t.Fatal(err)
	}
	available := saved.Evaluated
	if available.ModelStatus != node.ModelStatusAvailable || available.ProtectedMode ||
		available.ProviderName != "状态账号" || available.ModelDisplayName != "MiniMax-H3" ||
		!available.CanSubmit || len(available.Modes) == 0 || len(available.Parameters) == 0 ||
		len(available.SummaryItems) != 3 || len(available.SubmitErrors) != 0 {
		t.Fatalf("available evaluated = %#v", available)
	}

	_, err = catalog.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: provider.ID, Name: "状态账号", SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: []generation.ProviderModelInput{{
			ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceBuiltin, Enabled: false,
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	disabled, err := nodes.GetNodeConfig(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if disabled.Evaluated.ModelStatus != node.ModelStatusDisabled ||
		disabled.Evaluated.ProviderName != "状态账号" || disabled.Evaluated.ModelDisplayName != "MiniMax-H3" ||
		disabled.Evaluated.CanSubmit || !hasSubmitError(disabled.Evaluated, "model_disabled", "model_id") ||
		len(disabled.Evaluated.Modes) == 0 {
		t.Fatalf("disabled evaluated = %#v", disabled.Evaluated)
	}

	missingModel := disabled
	missingModel.ModelID = "missing-model"
	savedMissing, err := nodes.SaveNodeConfig(ctx, target.ID, missingModel)
	if err != nil {
		t.Fatal(err)
	}
	if savedMissing.Evaluated.ModelStatus != node.ModelStatusUnavailable ||
		!hasSubmitError(savedMissing.Evaluated, "model_unavailable", "model_id") || savedMissing.Evaluated.CanSubmit {
		t.Fatalf("missing model evaluated = %#v", savedMissing.Evaluated)
	}

	missingProvider := savedMissing
	missingProvider.ProviderID = "missing-provider"
	missingProvider.ModelID = "MiniMax-H3"
	missingProvider.Revision, missingProvider.ExpectedRevision = savedMissing.Revision, savedMissing.Revision
	savedMissingProvider, err := nodes.SaveNodeConfig(ctx, target.ID, missingProvider)
	if err != nil {
		t.Fatal(err)
	}
	if savedMissingProvider.Evaluated.ModelStatus != node.ModelStatusUnavailable ||
		!hasSubmitError(savedMissingProvider.Evaluated, "provider_unavailable", "provider_id") || savedMissingProvider.Evaluated.CanSubmit {
		t.Fatalf("missing provider evaluated = %#v", savedMissingProvider.Evaluated)
	}

	t.Run("protected_mode_never_errors", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		dataDir := t.TempDir()
		catalog := generation.New(nil, nil, dataDir)
		registerNodeTestRegistry(t, catalog, dataDir)
		provider, err := catalog.CreateProvider(ctx, generation.CreateProviderInput{
			Name: "保护态账号", PresetID: "minimax", SiteID: "cn",
			Models: []generation.ProviderModelInput{{
				ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceBuiltin, Enabled: true,
			}},
		})
		if err != nil {
			t.Fatal(err)
		}
		_, assets, _, nodes, _ := newTestNodeStoreWithCatalog(t, catalog)
		_ = assets
		target, err := nodes.CreateNodeForTest(ctx, "project", "video")
		if err != nil {
			t.Fatal(err)
		}
		config, err := nodes.GetNodeConfig(ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		config.ProviderID, config.ModelID, config.InputMode = provider.ID, "MiniMax-H3", "text-to-video"
		config.Prompt = promptTokens("保留提示词")
		if _, err := nodes.SaveNodeConfig(ctx, target.ID, config); err != nil {
			t.Fatal(err)
		}
		corrupt := []byte(`{"schema_version": 1, "providers": [`)
		if err := os.WriteFile(filepath.Join(dataDir, "providers.json"), corrupt, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dataDir, "providers.json.bak"), corrupt, 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := catalog.ReloadProviders(ctx); err != nil {
			t.Fatal(err)
		}
		view, err := nodes.GetNodeConfig(ctx, target.ID)
		if err != nil {
			t.Fatalf("protected GetNodeConfig errored: %v", err)
		}
		if !view.Evaluated.ProtectedMode || view.Evaluated.ModelStatus != node.ModelStatusUnavailable ||
			view.Evaluated.CanSubmit || !hasSubmitError(view.Evaluated, "provider_store_protected", "provider_id") ||
			len(view.Evaluated.Modes) != 0 || len(view.Evaluated.Parameters) != 0 ||
			promptText(view.Prompt) != "保留提示词" || view.ProviderID != provider.ID || view.ModelID != "MiniMax-H3" {
			t.Fatalf("protected evaluated = %#v", view)
		}
		models, err := catalog.ListModels(ctx, generation.NodeKindVideo)
		if err != nil || len(models) != 0 {
			t.Fatalf("protected ListModels = %#v, %v", models, err)
		}
	})
}

func TestEvaluatedNodeConfigTextReasoningAndVisionProjection(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, assets, _, nodes, catalog := newTestNodeStore(t)
	boolPointer := func(value bool) *bool { return &value }
	textModels := []generation.ProviderModelInput{
		{
			ModelID: "think-vision", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
			Enabled: true, Binding: generation.BindingLLMOpenAIChat,
			Text: &generation.TextModelInput{Overrides: &generation.TextOverrides{Vision: boolPointer(true), Reasoning: boolPointer(true)}},
		},
		{
			ModelID: "plain-text", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
			Enabled: true, Binding: generation.BindingLLMOpenAIChat,
			Text: &generation.TextModelInput{Overrides: &generation.TextOverrides{Vision: boolPointer(false), Reasoning: boolPointer(false)}},
		},
	}
	provider, err := catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "文本账号", BaseURL: "http://127.0.0.1:9/v1", APIKey: "text-key", Models: textModels,
	})
	if err != nil {
		t.Fatal(err)
	}
	target, err := nodes.CreateNodeForTest(ctx, "project", "text")
	if err != nil {
		t.Fatal(err)
	}
	config, err := nodes.GetNodeConfig(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	config.ProviderID, config.ModelID, config.InputMode = provider.ID, "think-vision", "script"
	config.Prompt = promptTokens("写一段开场")
	config.Params = map[string]string{"reasoning_effort": "high"}
	saved, err := nodes.SaveNodeConfig(ctx, target.ID, config)
	if err != nil {
		t.Fatal(err)
	}
	think := saved.Evaluated
	if think.ModelStatus != node.ModelStatusAvailable || !think.CanSubmit || len(think.Modes) != 1 ||
		!slices.Equal(think.Modes[0].Roles["reference"], []string{"text", "image"}) || think.Modes[0].Limits["image"] != 5 {
		t.Fatalf("think modes = %#v", think)
	}
	if len(think.Parameters) != 1 {
		t.Fatalf("think parameters = %#v", think.Parameters)
	}
	reasoning := think.Parameters[0]
	if reasoning.Key != generation.ParamKeyReasoningEffort || reasoning.Kind != generation.ParamKindSelect ||
		reasoning.Placement != generation.ParamPlacementPrimary || reasoning.DefaultValue != "high" ||
		reasoning.EffectiveValue != "high" || reasoning.Locked ||
		!slices.Equal(optionValuesFromEvaluated(reasoning), []string{"off", "minimal", "low", "medium", "high", "xhigh", "max"}) {
		t.Fatalf("reasoning parameter = %#v", reasoning)
	}
	if hasSubmitError(think, "parameter_unknown", "") {
		t.Fatalf("think submit errors = %#v", think.SubmitErrors)
	}

	plain := saved
	plain.ModelID = "plain-text"
	plain.Params = map[string]string{"reasoning_effort": "high"}
	savedPlain, err := nodes.SaveNodeConfig(ctx, target.ID, plain)
	if err != nil {
		t.Fatal(err)
	}
	if len(savedPlain.Evaluated.Parameters) != 0 || len(savedPlain.Evaluated.Modes) != 1 ||
		!slices.Equal(savedPlain.Evaluated.Modes[0].Roles["reference"], []string{"text"}) ||
		savedPlain.Evaluated.Modes[0].Limits["image"] != 0 || !savedPlain.Evaluated.CanSubmit ||
		hasSubmitError(savedPlain.Evaluated, "parameter_unknown", "") ||
		savedPlain.Params["reasoning_effort"] != "high" {
		t.Fatalf("plain text evaluated = %#v params=%#v", savedPlain.Evaluated, savedPlain.Params)
	}

	imageAsset := importTestImage(t, assets, "project", "text-image-ref.png", 3, 3)
	withImage := savedPlain
	withImage.References = []node.ReferenceSlot{{
		ID: "image-slot", Kind: "independent_asset", AssetID: imageAsset.ID, Role: "reference",
	}}
	savedWithImage, err := nodes.SaveNodeConfig(ctx, target.ID, withImage)
	if err != nil {
		t.Fatal(err)
	}
	if savedWithImage.Evaluated.CanSubmit || !hasSubmitError(savedWithImage.Evaluated, "input_kind_incompatible", "references") {
		t.Fatalf("vision-less image reference evaluated = %#v", savedWithImage.Evaluated)
	}

	updatedModels := []generation.ProviderModelInput{
		{
			ModelID: "think-vision", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
			Enabled: true, Binding: generation.BindingLLMOpenAIChat,
			Text: &generation.TextModelInput{Overrides: &generation.TextOverrides{Vision: boolPointer(true), Reasoning: boolPointer(false)}},
		},
		textModels[1],
	}
	if _, err := catalog.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: provider.ID, Name: "文本账号", BaseURL: "http://127.0.0.1:9/v1",
		APIKeyMode: generation.UpdateAPIKeyModeKeep, Models: updatedModels,
	}); err != nil {
		t.Fatal(err)
	}
	latest, err := nodes.GetNodeConfig(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	toggledInput := saved
	toggledInput.Revision, toggledInput.ExpectedRevision = latest.Revision, latest.Revision
	toggled, err := nodes.SaveNodeConfig(ctx, target.ID, toggledInput)
	if err != nil {
		t.Fatal(err)
	}
	if len(toggled.Evaluated.Parameters) != 0 || !toggled.Evaluated.CanSubmit ||
		hasSubmitError(toggled.Evaluated, "parameter_unknown", "") ||
		!slices.Equal(toggled.Evaluated.Modes[0].Roles["reference"], []string{"text", "image"}) ||
		toggled.Params["reasoning_effort"] != "high" {
		t.Fatalf("reasoning toggled off evaluated = %#v params=%#v", toggled.Evaluated, toggled.Params)
	}
}

func optionValuesFromEvaluated(parameter node.EvaluatedParam) []string {
	values := make([]string, 0, len(parameter.Options))
	for _, option := range parameter.Options {
		values = append(values, option.Value)
	}
	return values
}

type uploadTestProtocol struct{}

func uploadTestCapabilities() generation.Capabilities {
	return generation.Capabilities{
		Modes: []generation.ModeSpec{{
			ID: "generate", Roles: map[string][]string{"reference": {"image"}},
			RoleRules: map[string]generation.RoleRule{"reference": {Kinds: []string{"image"}, Min: 0}},
			RoleMeta:  map[string]generation.RoleMetadata{"reference": {Fixed: false}},
			Limits:    map[string]int{"image": 4}, ParamOverrides: map[string]generation.ParamOverride{},
		}},
		Parameters:  []generation.ParamSpec{},
		Constraints: []generation.ParamConstraint{},
	}
}

func (*uploadTestProtocol) Spec() generation.MediaProtocolSpec {
	return generation.MediaProtocolSpec{
		Namespace: "uploadprovider", NamespaceName: "Upload Provider", ProtocolID: "upload-image", DisplayName: "Upload Image",
		NodeKind: generation.NodeKindImage, CommonCapabilities: uploadTestCapabilities(),
		UploadSupport: []generation.UploadRequirement{{
			InputKinds: []string{generation.NodeKindImage}, Purpose: "test_upload", Required: true,
		}},
	}
}

func (*uploadTestProtocol) Submit(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
	return generation.SubmitOutcome{}, nil
}

type uploadTestUploader struct{}

func (uploadTestUploader) SupportsPurpose(purpose string) bool { return purpose == "test_upload" }
func (uploadTestUploader) Upload(context.Context, generation.Connection, generation.FileUploadInput) (string, error) {
	return "ref", nil
}
func (uploadTestUploader) Invalidate(context.Context, generation.Connection, string, string, string) error {
	return nil
}

func TestEvaluatedNodeConfigFileUploaderRequired(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	catalog := generation.New(nil, nil, dataDir)
	reg := catalog.Registry()
	if err := reg.RegisterMediaProtocol(&uploadTestProtocol{}); err != nil {
		t.Fatal(err)
	}
	if err := reg.RegisterBuiltinMediaModel(generation.BuiltinMediaModel{
		Namespace: "uploadprovider", NamespaceName: "Upload Provider", ModelID: "upload-model", DisplayName: "Upload Model",
		NodeKind: generation.NodeKindImage, ProtocolBinding: "protocol/uploadprovider/upload-image",
		Capabilities: uploadTestCapabilities(),
	}); err != nil {
		t.Fatal(err)
	}
	builtinModels := []generation.PresetBuiltinModel{{
		ModelID: "upload-model", NodeKind: generation.NodeKindImage, Binding: "model/uploadprovider/upload-model",
	}}
	if err := reg.RegisterPreset(generation.Preset{
		ID: "upload-required", Name: "Upload Required", DefaultBaseURL: "http://127.0.0.1:9/v1",
		SupportedNodeKinds: []string{generation.NodeKindImage}, BuiltinModels: builtinModels,
	}); err != nil {
		t.Fatal(err)
	}
	if err := reg.RegisterPreset(generation.Preset{
		ID: "upload-present", Name: "Upload Present", DefaultBaseURL: "http://127.0.0.1:9/v1",
		SupportedNodeKinds: []string{generation.NodeKindImage}, BuiltinModels: builtinModels,
		FileUploader: uploadTestUploader{},
	}); err != nil {
		t.Fatal(err)
	}
	if err := reg.Freeze(); err != nil {
		t.Fatal(err)
	}
	if err := catalog.LoadProviders(); err != nil {
		t.Fatal(err)
	}
	_, assets, _, nodes, _ := newTestNodeStoreWithCatalog(t, catalog)
	imageAsset := importTestImage(t, assets, "project", "upload-ref.png", 4, 3)
	providerFor := func(name, presetID string) generation.ProviderSummary {
		t.Helper()
		provider, err := catalog.CreateProvider(ctx, generation.CreateProviderInput{
			Name: name, PresetID: presetID, APIKey: "upload-key",
			Models: []generation.ProviderModelInput{{
				ModelID: "upload-model", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceBuiltin, Enabled: true,
			}},
		})
		if err != nil {
			t.Fatal(err)
		}
		return provider
	}
	saveFor := func(provider generation.ProviderSummary) (node.NodeConfig, string) {
		t.Helper()
		target, err := nodes.CreateNodeForTest(ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		config, err := nodes.GetNodeConfig(ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		config.ProviderID, config.ModelID, config.InputMode = provider.ID, "upload-model", "generate"
		config.Prompt = promptTokens("生成图片")
		config.References = []node.ReferenceSlot{{
			ID: "upload-slot", Kind: "independent_asset", AssetID: imageAsset.ID, Role: "reference",
		}}
		saved, err := nodes.SaveNodeConfig(ctx, target.ID, config)
		if err != nil {
			t.Fatal(err)
		}
		return saved, target.ID
	}
	missing, missingNodeID := saveFor(providerFor("缺上传账号", "upload-required"))
	if missing.Evaluated.CanSubmit || len(missing.Evaluated.InputPathIssues) != 1 {
		t.Fatalf("missing uploader evaluated = %#v", missing.Evaluated)
	}
	issue := missing.Evaluated.InputPathIssues[0]
	if issue.Severity != "error" || issue.Code != "provider_file_uploader_required" || issue.Field != "references" ||
		issue.Params["purpose"] != "test_upload" || issue.Params["kind"] != "image" ||
		!hasSubmitError(missing.Evaluated, "provider_file_uploader_required", "references") {
		t.Fatalf("input path issue = %#v errors=%#v", issue, missing.Evaluated.SubmitErrors)
	}
	if _, err := nodes.SubmitNodeTask(ctx, missingNodeID); err == nil {
		t.Fatal("missing uploader submit unexpectedly succeeded")
	} else {
		appErr := appErrorCode(t, err)
		if appErr.Code != "config_validation_failed" ||
			!hasAppErrorIssueWith(appErr, "provider_file_uploader_required", map[string]string{
				"purpose": "test_upload", "kind": "image",
			}) {
			t.Fatalf("missing uploader submit err = %v", err)
		}
	}
	present, _ := saveFor(providerFor("有上传账号", "upload-present"))
	if !present.Evaluated.CanSubmit || len(present.Evaluated.InputPathIssues) != 0 ||
		hasSubmitError(present.Evaluated, "provider_file_uploader_required", "") {
		t.Fatalf("present uploader evaluated = %#v", present.Evaluated)
	}
}

func TestUpdateNodeConfigAutoSnapInSingleTransaction(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, _, _, nodes, catalog := newTestNodeStore(t)
	provider, err := catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "吸附账号", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels(),
	})
	if err != nil {
		t.Fatal(err)
	}
	saveVideo := func(modelID, mode string, params map[string]string) (string, node.NodeConfig) {
		t.Helper()
		target, err := nodes.CreateNodeForTest(ctx, "project", "video")
		if err != nil {
			t.Fatal(err)
		}
		config, err := nodes.GetNodeConfig(ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		config.ProviderID, config.ModelID, config.InputMode = provider.ID, modelID, mode
		config.Prompt = promptTokens("镜头推进")
		config.Params = params
		saved, err := nodes.SaveNodeConfig(ctx, target.ID, config)
		if err != nil {
			t.Fatal(err)
		}
		return target.ID, saved
	}
	t.Run("h3_max_2k_snaps_duration_to_nearest_legal_value", func(t *testing.T) {
		nodeID, saved := saveVideo("MiniMax-H3-Max", "text-to-video", map[string]string{
			"duration": "15", "resolution": "768P", "aspect_ratio": "16:9",
		})
		updated, transition, err := nodes.UpdateNodeConfigWithTransition(ctx, nodeID, node.NodeConfigPatch{
			Params: map[string]string{"resolution": "2K"},
		})
		if err != nil {
			t.Fatal(err)
		}
		if updated.Revision != saved.Revision+1 || updated.Params["resolution"] != "2K" || updated.Params["duration"] != "10" {
			t.Fatalf("snapped config = %#v", updated)
		}
		if duration := evaluatedParam(t, updated.Evaluated, "duration"); duration.EffectiveValue != "10" {
			t.Fatalf("duration evaluated = %#v", duration)
		}
		if hasSubmitError(updated.Evaluated, "duration_2k", "") || !updated.Evaluated.CanSubmit {
			t.Fatalf("snapped submit errors = %#v", updated.Evaluated.SubmitErrors)
		}
		if transition.Before.Params["duration"] != "15" || transition.Before.Params["resolution"] != "768P" ||
			transition.After.Params["duration"] != "10" || transition.After.Params["resolution"] != "2K" {
			t.Fatalf("transition = before %#v after %#v", transition.Before.Params, transition.After.Params)
		}
	})
	t.Run("hailuo_1080p_snaps_duration_to_six", func(t *testing.T) {
		nodeID, _ := saveVideo("MiniMax-Hailuo-02", "text-to-video", map[string]string{
			"duration": "10", "resolution": "768P", "prompt_optimizer": "false",
		})
		updated, err := nodes.UpdateNodeConfig(ctx, nodeID, node.NodeConfigPatch{
			Params: map[string]string{"resolution": "1080P"},
		})
		if err != nil {
			t.Fatal(err)
		}
		if updated.Params["resolution"] != "1080P" || updated.Params["duration"] != "6" ||
			hasSubmitError(updated.Evaluated, "duration_1080p", "") {
			t.Fatalf("hailuo snapped = %#v", updated)
		}
	})
	t.Run("explicit_target_value_is_not_overwritten", func(t *testing.T) {
		nodeID, _ := saveVideo("MiniMax-H3-Max", "text-to-video", map[string]string{
			"duration": "15", "resolution": "768P", "aspect_ratio": "16:9",
		})
		updated, err := nodes.UpdateNodeConfig(ctx, nodeID, node.NodeConfigPatch{
			Params: map[string]string{"resolution": "2K", "duration": "15"},
		})
		if err != nil {
			t.Fatal(err)
		}
		if updated.Params["duration"] != "15" || !hasSubmitError(updated.Evaluated, "duration_2k", "params.duration") ||
			updated.Evaluated.CanSubmit {
			t.Fatalf("explicit target = %#v", updated)
		}
		if duration := evaluatedParam(t, updated.Evaluated, "duration"); duration.Severity != "invalid" {
			t.Fatalf("explicit duration evaluated = %#v", duration)
		}
	})
}
