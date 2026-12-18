package generation_test

import (
	"context"
	"encoding/json"
	"errors"
	"iter"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

func TestParseBindingValidAndConstructors(t *testing.T) {
	t.Parallel()
	cases := []struct {
		raw       string
		kind      generation.BindingKind
		namespace string
		target    string
	}{
		{"model/minimax/MiniMax-H3", generation.BindingKindModel, "minimax", "MiniMax-H3"},
		{"model/fal-ai/flux/schnell", generation.BindingKindModel, "fal-ai", "flux/schnell"},
		{"protocol/minimax/video-v2", generation.BindingKindProtocol, "minimax", "video-v2"},
		{"llm/openai_chat", generation.BindingKindLLM, "", "openai_chat"},
	}
	for _, tc := range cases {
		t.Run(tc.raw, func(t *testing.T) {
			t.Parallel()
			parsed, err := generation.ParseBinding(tc.raw)
			if err != nil {
				t.Fatalf("ParseBinding(%q): %v", tc.raw, err)
			}
			if parsed.Raw != tc.raw || parsed.Kind != tc.kind || parsed.Namespace != tc.namespace || parsed.Target != tc.target {
				t.Fatalf("ParseBinding(%q) = %+v", tc.raw, parsed)
			}
			if parsed.String() != tc.raw || parsed.IsZero() {
				t.Fatalf("String/IsZero = %q/%v", parsed.String(), parsed.IsZero())
			}
		})
	}
	if !(generation.Binding{}).IsZero() {
		t.Fatal("zero Binding must be zero")
	}
	if got := generation.ModelBinding("minimax", "MiniMax-H3"); got.String() != "model/minimax/MiniMax-H3" || got.Kind != generation.BindingKindModel || got.Namespace != "minimax" || got.Target != "MiniMax-H3" {
		t.Fatalf("ModelBinding = %+v", got)
	}
	if got := generation.ProtocolBinding("minimax", "video-v2"); got.String() != "protocol/minimax/video-v2" || got.Kind != generation.BindingKindProtocol || got.Namespace != "minimax" || got.Target != "video-v2" {
		t.Fatalf("ProtocolBinding = %+v", got)
	}
	if got := generation.LLMBinding("openai_chat"); got.String() != generation.BindingLLMOpenAIChat || got.Kind != generation.BindingKindLLM || got.Namespace != "" || got.Target != "openai_chat" {
		t.Fatalf("LLMBinding = %+v", got)
	}
	wantLLM := map[string]string{
		"llm/openai_chat":        generation.BindingLLMOpenAIChat,
		"llm/openai_responses":   generation.BindingLLMOpenAIResponses,
		"llm/anthropic_messages": generation.BindingLLMAnthropicMessages,
		"llm/google_gemini":      generation.BindingLLMGoogleGemini,
	}
	for binding, raw := range wantLLM {
		if binding != raw {
			t.Fatalf("LLM binding constant mismatch: %q vs %q", binding, raw)
		}
	}
	wantKinds := []string{generation.NodeKindVideo, generation.NodeKindImage, generation.NodeKindAudio, generation.NodeKindText}
	if len(generation.OrderedNodeKinds) != len(wantKinds) {
		t.Fatalf("OrderedNodeKinds = %v", generation.OrderedNodeKinds)
	}
	for index, kind := range wantKinds {
		if generation.OrderedNodeKinds[index] != kind {
			t.Fatalf("OrderedNodeKinds[%d] = %q, want %q", index, generation.OrderedNodeKinds[index], kind)
		}
	}
}

func TestParseBindingRejectsInvalidSyntax(t *testing.T) {
	t.Parallel()
	invalid := []string{
		"", " ", "model/minimax/MiniMax-H3 ", " model/minimax/MiniMax-H3",
		"model/minimax/foo\x00bar", "provider/minimax/x", "model/minimax",
		"model//x", "model/minimax/", "model/minimax//x", "model/minimax/a..b",
		"model/minimax/a/b/", "model/MiniMax/x", "model/minimax/ MiniMax",
		"model/minimax/MiniMax ", "protocol/minimax", "protocol/minimax/video/v2",
		"protocol/MiniMax/video-v2", "protocol/minimax/Video-V2", "protocol/minimax/",
		"llm/", "llm/openai_chat/extra", "llm/OpenAI", "llm/a/b", "llm/openai_chat ",
	}
	for _, raw := range invalid {
		raw := raw
		t.Run(raw, func(t *testing.T) {
			t.Parallel()
			_, err := generation.ParseBinding(raw)
			if err == nil {
				t.Fatalf("ParseBinding(%q) succeeded, want error", raw)
			}
			appErr, ok := platform.AsAppError(err)
			if !ok || appErr.Code != "provider_model_binding_invalid" {
				t.Fatalf("ParseBinding(%q) err = %v, want provider_model_binding_invalid", raw, err)
			}
		})
	}
}

func schemaTestCapabilities() generation.Capabilities {
	return generation.Capabilities{
		Modes: []generation.ModeSpec{
			{
				ID:            "basic",
				Roles:         map[string][]string{"reference": {"text", "image"}},
				RoleRules:     map[string]generation.RoleRule{"reference": {Kinds: []string{"text", "image"}, Min: 0, Max: 2}},
				Limits:        map[string]int{"image": 1},
				MaxTotalMedia: 1,
			},
			{
				ID:    "edit",
				Roles: map[string][]string{"reference": {"text", "image", "video", "audio"}, "first_frame": {"image"}, "last_frame": {"image"}},
				RoleRules: map[string]generation.RoleRule{
					"first_frame": {Kinds: []string{"image"}, Min: 1, Max: 1},
					"last_frame":  {Kinds: []string{"image"}, Min: 0, Max: 1},
					"reference":   {Kinds: []string{"text", "image", "video", "audio"}, Min: 0, Max: 1, ExclusiveWith: []string{"first_frame"}},
				},
				Limits:        map[string]int{"image": 2},
				MaxTotalMedia: 2,
				ParamOverrides: map[string]generation.ParamOverride{
					"private_mode": {Hidden: true},
					"locked_param": {Locked: true, Default: "locked"},
					"aspect_ratio": {
						Options: []generation.ParamOption{
							{Value: "16:9", FallbackLabel: "Widescreen"},
							{Value: "9:16", FallbackLabel: "Portrait"},
						},
						Default: "9:16",
					},
				},
			},
		},
		Parameters: []generation.ParamSpec{
			{Key: "aspect_ratio", Kind: generation.ParamKindSelect, Placement: generation.ParamPlacementPopover, Options: []generation.ParamOption{
				{Value: "16:9", FallbackLabel: "Widescreen"}, {Value: "9:16", FallbackLabel: "Portrait"}, {Value: "1:1", FallbackLabel: "Square"},
			}, Default: "16:9", Group: "output_spec"},
			{Key: "duration", Kind: generation.ParamKindSelect, Options: []generation.ParamOption{{Value: "5"}, {Value: "8"}, {Value: "10"}}, Default: "5"},
			{Key: "resolution", Kind: generation.ParamKindSelect, Options: []generation.ParamOption{{Value: "768P"}, {Value: "1080P"}, {Value: "2K"}}, Default: "768P"},
			{Key: "strict_toggle", Kind: generation.ParamKindToggle, Default: "false"},
			{Key: "voice_id", Kind: generation.ParamKindSearchableSelect, Placement: generation.ParamPlacementPrimary, Options: []generation.ParamOption{{Value: "default", Label: "Default"}}, Default: "default", DynamicOptions: true, AllowCustomValue: true},
			{Key: "private_mode", Kind: generation.ParamKindToggle, FallbackLabel: "Private Mode", Default: "false"},
			{Key: "locked_param", Kind: generation.ParamKindSelect, Options: []generation.ParamOption{{Value: "locked"}, {Value: "free"}}, Default: "free"},
			{Key: "private_ref", Kind: generation.ParamKindSelect, FallbackLabel: "Private Ref", Options: []generation.ParamOption{{Value: "a"}, {Value: "b"}}, Default: "a"},
		},
		Constraints: []generation.ParamConstraint{
			{WhenParam: "resolution", WhenValues: []string{"2K"}, TargetParam: "duration", AllowedValues: []string{"5", "8"}, Code: "duration_2k"},
			{WhenParam: "strict_toggle", WhenValues: []string{"true"}, TargetParam: "private_ref", Disabled: true, Code: "target_disabled"},
			{ModeIDs: []string{"edit"}, WhenParam: "resolution", WhenValues: []string{"1080P"}, TargetParam: "duration", AllowedValues: []string{"10"}, Code: "edit_duration_1080p", Severity: "warning"},
			{WhenParam: "locked_param", WhenValues: []string{"locked"}, TargetParam: "private_ref", AllowedValues: []string{"a"}, Code: "locked_trigger"},
		},
	}
}

func schemaIssue(issues []generation.ValidationIssue, code, field string) (generation.ValidationIssue, bool) {
	for _, issue := range issues {
		if issue.Code == code && (field == "" || issue.Field == field) {
			return issue, true
		}
	}
	return generation.ValidationIssue{}, false
}

func schemaTextPrompt() []generation.PromptToken {
	return []generation.PromptToken{{Type: generation.PromptTokenTypeText, Text: "hello"}}
}

func TestStandardParamKeys(t *testing.T) {
	t.Parallel()
	standard := []string{
		generation.ParamKeyAspectRatio, generation.ParamKeyResolution, generation.ParamKeyDuration,
		generation.ParamKeyVoiceID, generation.ParamKeySpeed, generation.ParamKeyVolume,
		generation.ParamKeyPitch, generation.ParamKeyAudioFormat, generation.ParamKeySampleRate,
		generation.ParamKeyBitrate, generation.ParamKeyReasoningEffort,
	}
	for _, key := range standard {
		if !generation.IsStandardParamKey(key) {
			t.Fatalf("IsStandardParamKey(%q) = false", key)
		}
	}
	for _, key := range []string{"", "private_key", "aspect-ratio", "temperature", "prompt_optimizer"} {
		if generation.IsStandardParamKey(key) {
			t.Fatalf("IsStandardParamKey(%q) = true", key)
		}
	}
}

func TestSchemaDefaultAndEffectiveParamValues(t *testing.T) {
	t.Parallel()
	caps := schemaTestCapabilities()
	editDefaults := generation.DefaultParamValues(caps, "edit")
	wantEdit := map[string]string{
		"aspect_ratio": "9:16", "duration": "5", "resolution": "768P",
		"strict_toggle": "false", "voice_id": "default", "locked_param": "locked", "private_ref": "a",
	}
	if len(editDefaults) != len(wantEdit) {
		t.Fatalf("edit defaults = %v, want %v", editDefaults, wantEdit)
	}
	for key, want := range wantEdit {
		if got := editDefaults[key]; got != want {
			t.Fatalf("edit default %s = %q, want %q", key, got, want)
		}
	}
	if _, exists := editDefaults["private_mode"]; exists {
		t.Fatal("hidden param must not appear in defaults")
	}

	basicDefaults := generation.DefaultParamValues(caps, "basic")
	if basicDefaults["aspect_ratio"] != "16:9" || basicDefaults["locked_param"] != "free" || basicDefaults["private_mode"] != "false" {
		t.Fatalf("basic defaults = %v", basicDefaults)
	}
	unknownDefaults := generation.DefaultParamValues(caps, "missing")
	if unknownDefaults["aspect_ratio"] != "16:9" || unknownDefaults["locked_param"] != "free" {
		t.Fatalf("unknown mode defaults = %v", unknownDefaults)
	}

	raw := map[string]string{
		"aspect_ratio": " 16:9 ", "duration": "10", "resolution": "1080P",
		"private_mode": "true", "locked_param": "free", "voice_id": "my-clone",
		"unknown": "x", "strict_toggle": "   ", "private_ref": "b",
	}
	effective := generation.EffectiveParamValues(caps, "edit", raw)
	wantEffective := map[string]string{
		"aspect_ratio": "16:9", "duration": "10", "resolution": "1080P",
		"strict_toggle": "false", "voice_id": "my-clone", "locked_param": "locked", "private_ref": "b",
	}
	if len(effective) != len(wantEffective) {
		t.Fatalf("effective = %v, want %v", effective, wantEffective)
	}
	for key, want := range wantEffective {
		if got := effective[key]; got != want {
			t.Fatalf("effective %s = %q, want %q", key, got, want)
		}
	}
	if raw["locked_param"] != "free" || raw["duration"] != "10" {
		t.Fatal("EffectiveParamValues mutated input map")
	}
}

func TestValidateSchemaInputsRules(t *testing.T) {
	t.Parallel()
	caps := schemaTestCapabilities()
	validate := func(mode string, prompt []generation.PromptToken, inputs []generation.Input, params map[string]string, forSubmit bool) []generation.ValidationIssue {
		return generation.ValidateSchemaInputs(caps, mode, prompt, inputs, params, forSubmit)
	}

	if issues := validate("edit", schemaTextPrompt(), []generation.Input{{Kind: generation.NodeKindImage, Role: "first_frame"}}, nil, true); len(issues) != 0 {
		t.Fatalf("valid edit issues = %+v", issues)
	}
	if issues := validate("edit", nil, []generation.Input{{Kind: generation.NodeKindImage, Role: "first_frame"}}, nil, false); len(issues) != 0 {
		t.Fatalf("draft without prompt issues = %+v", issues)
	}
	if _, ok := schemaIssue(validate("edit", nil, []generation.Input{{Kind: generation.NodeKindImage, Role: "first_frame"}}, nil, true), "prompt_required", "prompt"); !ok {
		t.Fatal("submit without prompt must report prompt_required")
	}
	if _, ok := schemaIssue(validate("missing", schemaTextPrompt(), nil, nil, true), "input_mode_invalid", "input_mode"); !ok {
		t.Fatal("missing mode must report input_mode_invalid")
	}
	if issue, ok := schemaIssue(validate("edit", schemaTextPrompt(), []generation.Input{{Kind: generation.NodeKindText, Role: "bogus"}}, nil, true), "input_role_invalid", "references"); !ok || issue.Params["slot"] != "1" {
		t.Fatalf("unknown role issue = %+v", issue)
	}
	if _, ok := schemaIssue(validate("edit", schemaTextPrompt(), []generation.Input{{Kind: generation.NodeKindText, Role: "first_frame"}}, nil, true), "input_kind_incompatible", "references"); !ok {
		t.Fatal("incompatible kind must report input_kind_incompatible")
	}
	if _, ok := schemaIssue(validate("edit", schemaTextPrompt(), nil, nil, true), "role_required", "references"); !ok {
		t.Fatal("missing required role must report role_required")
	}
	if _, ok := schemaIssue(validate("edit", schemaTextPrompt(), []generation.Input{
		{Kind: generation.NodeKindImage, Role: "first_frame"},
		{Kind: generation.NodeKindImage, Role: "reference"},
	}, nil, true), "role_exclusive", "references"); !ok {
		t.Fatal("exclusive roles must report role_exclusive")
	}
	if _, ok := schemaIssue(validate("basic", schemaTextPrompt(), []generation.Input{
		{Kind: generation.NodeKindImage, Role: "reference"},
		{Kind: generation.NodeKindImage, Role: "reference"},
		{Kind: generation.NodeKindImage, Role: "reference"},
	}, nil, true), "role_max_exceeded", "references"); !ok {
		t.Fatal("role max must report role_max_exceeded")
	}
	if _, ok := schemaIssue(validate("basic", schemaTextPrompt(), []generation.Input{
		{Kind: generation.NodeKindImage, Role: "reference"},
		{Kind: generation.NodeKindImage, Role: "reference"},
	}, nil, true), "limit_exceeded", "references"); !ok {
		t.Fatal("limit exceeded must report limit_exceeded")
	}

	refPrompt := []generation.PromptToken{{Type: generation.PromptTokenTypeRef, SlotID: "slot-1"}}
	if issue, ok := schemaIssue(validate("basic", refPrompt, nil, nil, true), "prompt_ref_invalid", "prompt"); !ok || issue.Params["reason"] != "missing_slot" {
		t.Fatalf("missing slot ref issue = %+v", issue)
	}
	if issue, ok := schemaIssue(validate("basic", refPrompt, []generation.Input{{Kind: generation.NodeKindImage, Role: "reference", SlotID: "slot-1", Empty: true}}, nil, true), "prompt_ref_invalid", "prompt"); !ok || issue.Params["reason"] != "empty" {
		t.Fatalf("empty slot ref issue = %+v", issue)
	}
	if issue, ok := schemaIssue(validate("basic", []generation.PromptToken{{Type: generation.PromptTokenTypeRef}}, nil, nil, true), "prompt_ref_invalid", "prompt"); !ok || issue.Params["reason"] != "missing_slot_id" {
		t.Fatalf("missing slot id ref issue = %+v", issue)
	}
	if _, ok := schemaIssue(validate("basic", []generation.PromptToken{
		{Type: generation.PromptTokenTypeText, Text: "see "}, {Type: generation.PromptTokenTypeRef, SlotID: "slot-1"},
	}, []generation.Input{{Kind: generation.NodeKindImage, Role: "reference", SlotID: "slot-1"}}, nil, true), "prompt_ref_invalid", "prompt"); ok {
		t.Fatal("valid ref with content must not report prompt_ref_invalid")
	}

	if _, ok := schemaIssue(validate("basic", schemaTextPrompt(), nil, map[string]string{"strict_toggle": "maybe"}, true), "parameter_value_invalid", "params.strict_toggle"); !ok {
		t.Fatal("invalid toggle value must fail")
	}
	if _, ok := schemaIssue(validate("edit", schemaTextPrompt(), []generation.Input{{Kind: generation.NodeKindImage, Role: "first_frame"}}, map[string]string{"aspect_ratio": "1:1"}, true), "parameter_value_invalid", "params.aspect_ratio"); !ok {
		t.Fatal("option outside mode override must fail")
	}
	if issues := validate("edit", schemaTextPrompt(), []generation.Input{{Kind: generation.NodeKindImage, Role: "first_frame"}}, map[string]string{"aspect_ratio": "16:9"}, true); len(issues) != 0 {
		t.Fatalf("option inside mode override issues = %+v", issues)
	}
	if issues := validate("basic", schemaTextPrompt(), []generation.Input{{Kind: generation.NodeKindImage, Role: "reference"}}, map[string]string{"voice_id": "custom-clone", "aspect_ratio": "1:1"}, true); len(issues) != 0 {
		t.Fatalf("custom value and base option issues = %+v", issues)
	}
	if _, ok := schemaIssue(validate("basic", schemaTextPrompt(), []generation.Input{{Kind: generation.NodeKindImage, Role: "reference"}}, map[string]string{"private_ref": "c"}, true), "parameter_value_invalid", "params.private_ref"); !ok {
		t.Fatal("non-custom select must reject unknown option")
	}
	if _, ok := schemaIssue(validate("basic", schemaTextPrompt(), nil, map[string]string{"mystery": "x"}, true), "parameter_unknown", "params.mystery"); !ok {
		t.Fatal("unknown parameter must report parameter_unknown")
	}
	if issues := validate("edit", schemaTextPrompt(), []generation.Input{{Kind: generation.NodeKindImage, Role: "first_frame"}}, map[string]string{
		"private_mode": "maybe", "locked_param": "nonsense",
	}, true); len(issues) != 0 {
		t.Fatalf("hidden and locked raw overrides issues = %+v", issues)
	}

	if issue, ok := schemaIssue(validate("basic", schemaTextPrompt(), nil, map[string]string{"resolution": "2K", "duration": "10"}, true), "duration_2k", "params.duration"); !ok || issue.Severity != "error" {
		t.Fatalf("constraint issue = %+v", issue)
	}
	if issues := validate("basic", schemaTextPrompt(), nil, map[string]string{"resolution": "2K", "duration": "8"}, true); len(issues) != 0 {
		t.Fatalf("allowed constraint value issues = %+v", issues)
	}
	if issues := validate("basic", schemaTextPrompt(), nil, map[string]string{"resolution": "2K"}, true); len(issues) != 0 {
		t.Fatalf("default duration must satisfy constraint: %+v", issues)
	}
	if _, ok := schemaIssue(validate("basic", schemaTextPrompt(), nil, map[string]string{"strict_toggle": "true"}, true), "target_disabled", "params.private_ref"); !ok {
		t.Fatal("disabled target constraint must trigger")
	}
	if issues := validate("basic", schemaTextPrompt(), nil, map[string]string{"resolution": "1080P", "duration": "5"}, true); len(issues) != 0 {
		t.Fatalf("mode scoped warning leaked outside mode: %+v", issues)
	}
	if issue, ok := schemaIssue(validate("edit", schemaTextPrompt(), []generation.Input{{Kind: generation.NodeKindImage, Role: "first_frame"}}, map[string]string{"resolution": "1080P", "duration": "5"}, true), "edit_duration_1080p", "params.duration"); !ok || issue.Severity != "warning" {
		t.Fatalf("mode scoped warning issue = %+v", issue)
	}
	if _, ok := schemaIssue(validate("edit", schemaTextPrompt(), []generation.Input{{Kind: generation.NodeKindImage, Role: "first_frame"}}, map[string]string{"private_ref": "b"}, true), "locked_trigger", "params.private_ref"); !ok {
		t.Fatal("locked effective value must participate in constraint")
	}
}

func paramReaderTestCapabilities() generation.Capabilities {
	return generation.Capabilities{
		Modes: []generation.ModeSpec{{
			ID:    "mode",
			Roles: map[string][]string{"reference": {"text"}},
			ParamOverrides: map[string]generation.ParamOverride{
				"hidden_param": {Hidden: true},
				"locked_param": {Locked: true, Default: "locked"},
			},
		}},
		Parameters: []generation.ParamSpec{
			{Key: "duration", Kind: generation.ParamKindSelect, Options: []generation.ParamOption{{Value: "5"}, {Value: "8"}}, Default: "5"},
			{Key: "strict_toggle", Kind: generation.ParamKindToggle, Default: "false"},
			{Key: "voice_id", Kind: generation.ParamKindSearchableSelect, Options: []generation.ParamOption{{Value: "v"}}, Default: "v"},
			{Key: "int_key", Kind: generation.ParamKindSelect, Options: []generation.ParamOption{{Value: "2"}}, Default: "2"},
			{Key: "float_key", Kind: generation.ParamKindSelect, Options: []generation.ParamOption{{Value: "1.5"}}, Default: "1.5"},
			{Key: "hidden_param", Kind: generation.ParamKindToggle, FallbackLabel: "Hidden", Default: "false"},
			{Key: "locked_param", Kind: generation.ParamKindSelect, Options: []generation.ParamOption{{Value: "locked"}, {Value: "free"}}, Default: "free"},
		},
	}
}

func assertParamFailureNotSent(t *testing.T, err error, label string) {
	t.Helper()
	if err == nil {
		t.Fatalf("%s: expected error", label)
	}
	var taskErr *generation.TaskError
	if !errors.As(err, &taskErr) {
		t.Fatalf("%s: err = %v, want *TaskError", label, err)
	}
	if taskErr.Disposition != generation.FailureNotSent || taskErr.Retryable {
		t.Fatalf("%s: disposition=%v retryable=%v, want FailureNotSent non-retryable", label, taskErr.Disposition, taskErr.Retryable)
	}
	if taskErr.Code == "" {
		t.Fatalf("%s: empty error code", label)
	}
}

func TestParamReaderNonTrackingReadsAndSnapshot(t *testing.T) {
	t.Parallel()
	caps := paramReaderTestCapabilities()
	raw := map[string]string{
		"duration": " 8 ", "hidden_param": "true", "locked_param": "free", "unknown": "x",
	}
	reader := generation.NewParamReader(caps, "mode", raw)
	if !reader.Declared("duration") || reader.Declared("hidden_param") || reader.Declared("locked_param") == false || reader.Declared("missing") {
		t.Fatal("Declared state mismatch")
	}
	if len(reader.ConsumedKeys()) != 0 || len(reader.UndeclaredReads()) != 0 {
		t.Fatal("Declared and non-tracking reads must not record audit state")
	}
	value, err := reader.String("duration")
	if err != nil || value != "8" {
		t.Fatalf("String(duration) = %q, %v", value, err)
	}
	boolValue, err := reader.Bool("strict_toggle")
	if err != nil || boolValue {
		t.Fatalf("Bool(strict_toggle) = %v, %v", boolValue, err)
	}
	intValue, err := reader.Int("int_key")
	if err != nil || intValue != 2 {
		t.Fatalf("Int(int_key) = %d, %v", intValue, err)
	}
	floatValue, err := reader.Float64("float_key")
	if err != nil || floatValue != 1.5 {
		t.Fatalf("Float64(float_key) = %v, %v", floatValue, err)
	}
	if locked, err := reader.String("locked_param"); err != nil || locked != "locked" {
		t.Fatalf("locked value = %q, %v, want locked", locked, err)
	}
	if _, err := reader.String("hidden_param"); err == nil {
		t.Fatal("hidden parameter must be undeclared")
	}
	if _, err := reader.String("unknown"); err == nil {
		t.Fatal("unknown parameter must be undeclared")
	}
	if len(reader.ConsumedKeys()) != 0 || len(reader.UndeclaredReads()) != 0 {
		t.Fatal("non-tracking reader must not record consumed or undeclared reads")
	}
	raw["duration"] = "10"
	if value, err := reader.String("duration"); err != nil || value != "8" {
		t.Fatalf("reader snapshot changed after input mutation: %q, %v", value, err)
	}
}

func TestParamReaderTrackingAuditAndTypeErrors(t *testing.T) {
	t.Parallel()
	caps := paramReaderTestCapabilities()
	tracked := generation.NewTrackedParamReader(caps, "mode", map[string]string{"duration": "8"})
	if tracked.Declared("hidden_param") || tracked.Declared("bogus") {
		t.Fatal("hidden or missing keys must not be declared")
	}
	if len(tracked.ConsumedKeys()) != 0 || len(tracked.UndeclaredReads()) != 0 {
		t.Fatal("Declared must not consume or record undeclared reads")
	}
	if _, err := tracked.String("duration"); err != nil {
		t.Fatal(err)
	}
	if _, err := tracked.Bool("strict_toggle"); err != nil {
		t.Fatal(err)
	}
	if got := tracked.ConsumedKeys(); !slices.Equal(got, []string{"duration", "strict_toggle"}) {
		t.Fatalf("ConsumedKeys = %v", got)
	}
	if got := tracked.UnreadKeys(); !slices.Equal(got, []string{"float_key", "int_key", "locked_param", "voice_id"}) {
		t.Fatalf("UnreadKeys = %v", got)
	}
	if got := tracked.UndeclaredReads(); len(got) != 0 {
		t.Fatalf("UndeclaredReads before reads = %v", got)
	}
	_, err := tracked.String("hidden_param")
	assertParamFailureNotSent(t, err, "hidden read")
	_, err = tracked.Int("bogus")
	assertParamFailureNotSent(t, err, "bogus read")
	if got := tracked.UndeclaredReads(); !slices.Equal(got, []string{"bogus", "hidden_param"}) {
		t.Fatalf("UndeclaredReads = %v", got)
	}
	if got := tracked.ConsumedKeys(); !slices.Equal(got, []string{"duration", "strict_toggle"}) {
		t.Fatalf("ConsumedKeys after undeclared reads = %v", got)
	}
	for _, read := range []func() error{
		func() error { _, err := tracked.Int("int_key"); return err },
		func() error { _, err := tracked.Float64("float_key"); return err },
		func() error { _, err := tracked.String("locked_param"); return err },
		func() error { _, err := tracked.String("voice_id"); return err },
	} {
		if err := read(); err != nil {
			t.Fatalf("remaining declared read: %v", err)
		}
	}
	if got := tracked.UnreadKeys(); len(got) != 0 {
		t.Fatalf("UnreadKeys after consuming all declared = %v", got)
	}

	bad := generation.NewTrackedParamReader(caps, "mode", map[string]string{
		"strict_toggle": "maybe", "int_key": "x", "float_key": "y", "duration": "z",
	})
	_, err = bad.Bool("strict_toggle")
	assertParamFailureNotSent(t, err, "invalid bool")
	_, err = bad.Int("int_key")
	assertParamFailureNotSent(t, err, "invalid int")
	_, err = bad.Float64("float_key")
	assertParamFailureNotSent(t, err, "invalid float")
	_, err = bad.Int("duration")
	assertParamFailureNotSent(t, err, "non-numeric int")
	if got := bad.ConsumedKeys(); !slices.Equal(got, []string{"duration", "float_key", "int_key", "strict_toggle"}) {
		t.Fatalf("bad reader ConsumedKeys = %v", got)
	}
}

func TestContractEnumAndStructShapes(t *testing.T) {
	t.Parallel()
	if generation.CancelCapabilityNone != "none" || generation.CancelCapabilityQueuedOnly != "queued_only" || generation.CancelCapabilityActive != "active" {
		t.Fatal("CancelCapability values drifted")
	}
	if generation.CancelOutcomeCancelled != "cancelled" || generation.CancelOutcomeAccepted != "accepted" ||
		generation.CancelOutcomeAlreadyCompleted != "already_completed" || generation.CancelOutcomeUnsupportedInState != "unsupported_in_state" {
		t.Fatal("CancelOutcome values drifted")
	}
	if generation.ProbeStatusPassed != "passed" || generation.ProbeStatusFailed != "failed" || generation.ProbeStatusUnsupported != "unsupported" {
		t.Fatal("ProbeStatus values drifted")
	}
	if generation.ReasoningEffortOff != "off" || generation.ReasoningEffortLow != "low" || generation.ReasoningEffortMedium != "medium" || generation.ReasoningEffortHigh != "high" {
		t.Fatal("ReasoningEffort values drifted")
	}
	for kind, want := range map[generation.StreamEventKind]string{
		generation.EventTextDelta: "text_delta", generation.EventReasoningDelta: "reasoning_delta",
		generation.EventKeepalive: "keepalive", generation.EventDone: "done",
	} {
		if string(kind) != want {
			t.Fatalf("StreamEventKind %q, want %q", kind, want)
		}
	}
	for reason, want := range map[generation.FinishReason]string{
		generation.FinishReasonStop: "stop", generation.FinishReasonLength: "length",
		generation.FinishReasonContentFilter: "content_filter", generation.FinishReasonToolCalls: "tool_calls",
		generation.FinishReasonOther: "other",
	} {
		if string(reason) != want {
			t.Fatalf("FinishReason %q, want %q", reason, want)
		}
	}
	handle := generation.RemoteHandle{ID: "remote-1", Meta: map[string]string{"url": "https://cdn"}}
	outcome := generation.SubmitOutcome{
		Remote: &handle, InitialStatus: generation.RemoteStatusQueued, NextPollAfter: 3 * time.Second,
		Direct: &generation.DirectOutput{URL: "https://api/download", AllowedAuthHosts: []string{"cdn.example.com"}},
	}
	if outcome.Remote.ID != "remote-1" || outcome.NextPollAfter != 3*time.Second {
		t.Fatalf("SubmitOutcome = %+v", outcome)
	}
	request := generation.SubmitRequest{
		ModelID: "model", InputMode: "mode", Params: generation.NewParamReader(paramReaderTestCapabilities(), "mode", nil),
		Inputs: []generation.MediaInput{{SlotIndex: 0, Role: "reference", Kind: generation.NodeKindImage, Name: "a.png", UploadedRef: "mm_file://1"}},
	}
	if request.Inputs[0].UploadedRef != "mm_file://1" {
		t.Fatalf("SubmitRequest = %+v", request)
	}
	extra := generation.ExtraValidationRequest{ForSubmit: true, HasFileUploader: func(purpose string) bool { return purpose == "purpose" }}
	if !extra.HasFileUploader("purpose") || !generation.IsStandardParamKey(generation.ParamKeyReasoningEffort) {
		t.Fatal("ExtraValidationRequest mismatch")
	}
	response := generation.CancelResponse{Outcome: generation.CancelOutcomeAccepted, RemoteStatus: generation.RemoteStatusRunning}
	result := generation.PollResult{Status: generation.RemoteStatusCompleted, Progress: 1, NextPollAfter: time.Second}
	stream := generation.ArtifactStream{Body: nil, Name: "out.png", MIMEType: "image/png"}
	if response.Outcome != generation.CancelOutcomeAccepted || result.Status != generation.RemoteStatusCompleted || stream.Name != "out.png" {
		t.Fatal("result struct mismatch")
	}
	probe := generation.Prober(nil)
	_ = probe
	discover := generation.DiscoverResult{Models: []generation.DiscoveredModel{{ModelID: "m", NodeKind: generation.NodeKindVideo, Binding: "protocol/minimax/video-v2"}}, Complete: true}
	if !discover.Complete || discover.Models[0].Binding == "" {
		t.Fatal("DiscoverResult mismatch")
	}
	upload := generation.FileUploadInput{BlobID: "b", Kind: "image", Name: "a.png", Purpose: "video_generation_input", MaxBytes: 1 << 20}
	if upload.Purpose != "video_generation_input" {
		t.Fatal("FileUploadInput mismatch")
	}
	llmReq := generation.LLMRequest{ModelID: "m", Messages: []generation.LLMMessage{{Role: "user", Text: "hi", Images: []generation.TextImageAttachment{{MIMEType: "image/png", Data: []byte{1}}}}}, ReasoningEnabled: true, ReasoningEffort: generation.ReasoningEffortOff, MaxOutputTokens: 0}
	if llmReq.Messages[0].Images[0].MIMEType != "image/png" {
		t.Fatal("LLMRequest mismatch")
	}
	done := generation.StreamEvent{Kind: generation.EventDone, FinishReason: generation.FinishReasonLength, Usage: &generation.TokenUsage{InputTokens: 1, OutputTokens: 2, ReasoningTokens: 3}}
	if done.FinishReason != generation.FinishReasonLength || done.Usage.OutputTokens != 2 {
		t.Fatal("StreamEvent mismatch")
	}
	spec := generation.LLMProtocolSpec{ProtocolID: "openai_chat", DisplayName: "OpenAI Chat"}
	if generation.TextCatalogSourceEmbedded != "embedded" || generation.TextCatalogSourceOnline != "online" {
		t.Fatal("TextCatalogSource values drifted")
	}
	reference := generation.TextModelReference{ID: "gpt-4o", Name: "GPT-4o"}
	encodedReference, err := json.Marshal(reference)
	if err != nil || string(encodedReference) != `{"id":"gpt-4o","name":"GPT-4o"}` {
		t.Fatalf("TextModelReference JSON = %s, %v", encodedReference, err)
	}
	meta := generation.TextModelMetadata{CanonicalID: "model", DisplayName: "Model", Vision: true, Reasoning: true, MaxOutputTokens: 8192, DefaultProtocol: generation.BindingLLMOpenAIResponses}
	if spec.ProtocolID == "" || meta.CanonicalID != "model" || meta.DefaultProtocol != generation.BindingLLMOpenAIResponses || meta.MaxOutputTokens != 8192 {
		t.Fatal("metadata mismatch")
	}
}

type registryFakeProtocol struct {
	spec generation.MediaProtocolSpec
}

func (p *registryFakeProtocol) Spec() generation.MediaProtocolSpec { return p.spec }

func (p *registryFakeProtocol) Submit(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
	return generation.SubmitOutcome{Remote: &generation.RemoteHandle{ID: "fake-remote"}}, nil
}

type registryFakeLLM struct {
	spec generation.LLMProtocolSpec
}

func (p *registryFakeLLM) Spec() generation.LLMProtocolSpec { return p.spec }

func (p *registryFakeLLM) Stream(context.Context, generation.Connection, generation.LLMRequest) iter.Seq2[generation.StreamEvent, error] {
	return func(func(generation.StreamEvent, error) bool) {}
}

type registryFakeProber struct {
	spec generation.ProbeSpec
}

func (p *registryFakeProber) ProbeSpec() generation.ProbeSpec { return p.spec }

func (p *registryFakeProber) Ping(context.Context, generation.Connection) generation.ProbeResult {
	return generation.ProbeResult{Status: generation.ProbeStatusPassed}
}

type registryFakeUploader struct{}

func (registryFakeUploader) SupportsPurpose(purpose string) bool {
	return purpose == "video_generation_input"
}

func (registryFakeUploader) Upload(context.Context, generation.Connection, generation.FileUploadInput) (string, error) {
	return "mm_file://uploaded", nil
}

func (registryFakeUploader) Invalidate(context.Context, generation.Connection, string, string, string) error {
	return nil
}

type registryFakeLookup map[string]generation.TextModelMetadata

func (lookup registryFakeLookup) LookupTextModel(modelID string) (generation.TextModelMetadata, bool) {
	metadata, ok := lookup[modelID]
	return metadata, ok
}

func (lookup registryFakeLookup) LookupExactTextModel(canonicalID string) (generation.TextModelMetadata, generation.TextCatalogSource, bool) {
	metadata, ok := lookup[canonicalID]
	return metadata, generation.TextCatalogSourceEmbedded, ok
}

func (lookup registryFakeLookup) ListTextModelReferences() []generation.TextModelReference {
	references := make([]generation.TextModelReference, 0, len(lookup))
	for id, metadata := range lookup {
		references = append(references, generation.TextModelReference{ID: id, Name: metadata.DisplayName})
	}
	slices.SortFunc(references, func(left, right generation.TextModelReference) int {
		return strings.Compare(left.ID, right.ID)
	})
	return references
}

func minimalMediaSpec(namespace, protocolID, nodeKind string) generation.MediaProtocolSpec {
	return generation.MediaProtocolSpec{
		Namespace: namespace, NamespaceName: "MiniMax", ProtocolID: protocolID, DisplayName: protocolID,
		NodeKind: nodeKind,
		CommonCapabilities: generation.Capabilities{
			Modes: []generation.ModeSpec{{ID: protocolID + "-mode", Roles: map[string][]string{"reference": {"text"}}}},
			Parameters: []generation.ParamSpec{
				{Key: "duration", Kind: generation.ParamKindSelect, Options: []generation.ParamOption{{Value: "5"}}, Default: "5"},
			},
		},
		UploadSupport:    []generation.UploadRequirement{{InputKinds: []string{"image"}, Purpose: "video_generation_input", MaxBytes: map[string]int64{"image": 1 << 20}}},
		AllowedAuthHosts: []string{"*.cdn.example.com"},
	}
}

func newRegistryFixture(t *testing.T) (*generation.Registry, *registryFakeProtocol, *generation.MediaProtocol, *registryFakeLLM, *registryFakeProber, registryFakeUploader, generation.BuiltinMediaModel) {
	t.Helper()
	reg := generation.NewRegistry()
	videoV2 := &registryFakeProtocol{spec: minimalMediaSpec("minimax", "video-v2", generation.NodeKindVideo)}
	videoV1 := &registryFakeProtocol{spec: minimalMediaSpec("minimax", "video-v1", generation.NodeKindVideo)}
	imageProto := &registryFakeProtocol{spec: minimalMediaSpec("minimax", "image", generation.NodeKindImage)}
	chat := &registryFakeLLM{spec: generation.LLMProtocolSpec{ProtocolID: generation.ProtocolOpenAIChat, DisplayName: "OpenAI Chat"}}
	prober := &registryFakeProber{spec: generation.ProbeSpec{ProbeKey: "minimax:account", Label: "MiniMax"}}
	uploader := registryFakeUploader{}
	h3 := generation.BuiltinMediaModel{
		Namespace: "minimax", NamespaceName: "MiniMax", ModelID: "MiniMax-H3", DisplayName: "MiniMax H3",
		NodeKind: generation.NodeKindVideo, ProtocolBinding: "protocol/minimax/video-v2", Capabilities: schemaTestCapabilities(),
	}
	hailuo := generation.BuiltinMediaModel{
		Namespace: "minimax", NamespaceName: "MiniMax", ModelID: "MiniMax-Hailuo-02", DisplayName: "MiniMax Hailuo 02",
		NodeKind: generation.NodeKindVideo, ProtocolBinding: "protocol/minimax/video-v1",
		Capabilities: generation.Capabilities{
			Modes:      []generation.ModeSpec{{ID: "first-frame", Roles: map[string][]string{"first_frame": {"image"}}}},
			Parameters: []generation.ParamSpec{{Key: generation.ParamKeyDuration, Kind: generation.ParamKindSelect, Options: []generation.ParamOption{{Value: "6"}}, Default: "6"}},
		},
	}
	for _, registration := range []error{
		reg.RegisterMediaProtocol(videoV2), reg.RegisterMediaProtocol(videoV1), reg.RegisterMediaProtocol(imageProto),
		reg.RegisterBuiltinMediaModel(h3), reg.RegisterBuiltinMediaModel(hailuo),
		reg.RegisterLLMProtocol(chat),
		reg.RegisterPreset(generation.Preset{
			ID: "minimax", Name: "MiniMax", DefaultSiteID: "cn",
			Sites: []generation.PresetSite{
				{ID: "cn", BaseURL: "https://api.minimaxi.com/v1"},
				{ID: "intl", BaseURL: "https://api.minimax.io/v1"},
			},
			SupportedNodeKinds: []string{generation.NodeKindVideo, generation.NodeKindImage, generation.NodeKindAudio, generation.NodeKindText},
			BuiltinModels: []generation.PresetBuiltinModel{
				{ModelID: "MiniMax-H3", DisplayName: "MiniMax H3", NodeKind: generation.NodeKindVideo, Binding: "model/minimax/MiniMax-H3"},
				{ModelID: "image-01", DisplayName: "image-01", NodeKind: generation.NodeKindImage, Binding: "protocol/minimax/image"},
				{ModelID: "MiniMax-M3", DisplayName: "MiniMax M3", NodeKind: generation.NodeKindText, Binding: generation.BindingLLMOpenAIChat},
			},
			Prober: prober, FileUploader: uploader,
		}),
		reg.RegisterPreset(generation.Preset{
			ID: "simple", Name: "Simple", DefaultBaseURL: "https://simple.example.com",
			SupportedNodeKinds: []string{generation.NodeKindVideo, generation.NodeKindText},
		}),
		reg.RegisterTextMetadataLookup(registryFakeLookup{"MiniMax-M3": {
			CanonicalID: "MiniMax-M3", DisplayName: "MiniMax M3", Vision: true, Reasoning: true,
			MaxOutputTokens: 8192, DefaultProtocol: generation.BindingLLMOpenAIChat,
		}}),
	} {
		if registration != nil {
			t.Fatalf("fixture register: %v", registration)
		}
	}
	var mediaInterface generation.MediaProtocol = videoV2
	return reg, videoV2, &mediaInterface, chat, prober, uploader, h3
}

func TestRegistryFreezeQueriesAndDefensiveCopies(t *testing.T) {
	t.Parallel()
	reg, videoV2, _, chat, prober, uploader, h3 := newRegistryFixture(t)

	if err := reg.Freeze(); err != nil {
		t.Fatalf("Freeze: %v", err)
	}
	if err := reg.Freeze(); err != nil {
		t.Fatalf("second Freeze: %v", err)
	}
	if err := reg.RegisterMediaProtocol(&registryFakeProtocol{spec: minimalMediaSpec("other", "other", generation.NodeKindVideo)}); err == nil {
		t.Fatal("registration after Freeze must fail")
	}
	if err := reg.RegisterBuiltinMediaModel(h3); err == nil {
		t.Fatal("RegisterBuiltinMediaModel after Freeze must fail")
	}
	if err := reg.RegisterLLMProtocol(chat); err == nil {
		t.Fatal("RegisterLLMProtocol after Freeze must fail")
	}
	if err := reg.RegisterPreset(generation.Preset{ID: "late", Name: "Late", DefaultBaseURL: "https://late.example.com"}); err == nil {
		t.Fatal("RegisterPreset after Freeze must fail")
	}
	if err := reg.RegisterTextMetadataLookup(registryFakeLookup{}); err == nil {
		t.Fatal("RegisterTextMetadataLookup after Freeze must fail")
	}

	preset, ok := reg.Preset("minimax")
	if !ok || preset.ID != "minimax" || len(preset.Sites) != 2 || len(preset.BuiltinModels) != 3 || preset.Prober != prober || preset.FileUploader != uploader {
		t.Fatalf("Preset(minimax) = %+v, %v", preset, ok)
	}
	presets := reg.Presets()
	if len(presets) != 2 || presets[0].ID != "minimax" || presets[1].ID != "simple" {
		t.Fatalf("Presets order = %+v", presets)
	}
	preset.Sites[0].BaseURL = "changed"
	preset.SupportedNodeKinds[0] = "changed"
	preset.BuiltinModels[0].Binding = "changed"
	presetAgain, ok := reg.Preset("minimax")
	if !ok || presetAgain.Sites[0].BaseURL != "https://api.minimaxi.com/v1" || presetAgain.SupportedNodeKinds[0] != generation.NodeKindVideo || presetAgain.BuiltinModels[0].Binding != "model/minimax/MiniMax-H3" {
		t.Fatalf("Preset defensive copy broken: %+v", presetAgain)
	}
	if _, ok := reg.Preset("missing"); ok {
		t.Fatal("unknown preset found")
	}

	model, ok := reg.BuiltinMediaModel("model/minimax/MiniMax-H3")
	if !ok || model.ModelID != "MiniMax-H3" || model.ProtocolBinding != "protocol/minimax/video-v2" {
		t.Fatalf("BuiltinMediaModel = %+v, %v", model, ok)
	}
	model.Capabilities.Modes[0].Roles["reference"][0] = "changed"
	model.Capabilities.Parameters[0].Options[0].Value = "changed"
	modelAgain, _ := reg.BuiltinMediaModel("model/minimax/MiniMax-H3")
	if modelAgain.Capabilities.Modes[0].Roles["reference"][0] != "text" || modelAgain.Capabilities.Parameters[0].Options[0].Value != "16:9" {
		t.Fatalf("BuiltinMediaModel defensive copy broken: %+v", modelAgain)
	}
	for _, invalid := range []string{"protocol/minimax/video-v2", "bad", "model/minimax/missing"} {
		if _, ok := reg.BuiltinMediaModel(invalid); ok {
			t.Fatalf("BuiltinMediaModel(%q) should miss", invalid)
		}
	}
	if models := reg.BuiltinMediaModels(); len(models) != 2 || models[0].ModelID != "MiniMax-H3" || models[1].ModelID != "MiniMax-Hailuo-02" {
		t.Fatalf("BuiltinMediaModels order = %+v", models)
	}

	protocol, ok := reg.MediaProtocol("protocol/minimax/video-v2")
	if !ok || protocol != videoV2 {
		t.Fatalf("MediaProtocol lookup = %v, %v", protocol, ok)
	}
	if protocols := reg.MediaProtocols(); len(protocols) != 3 || protocols[0] != generation.MediaProtocol(videoV2) {
		t.Fatalf("MediaProtocols order = %v", protocols)
	}
	for _, invalid := range []string{"model/minimax/MiniMax-H3", "bad", "protocol/minimax/missing"} {
		if _, ok := reg.MediaProtocol(invalid); ok {
			t.Fatalf("MediaProtocol(%q) should miss", invalid)
		}
	}
	llm, ok := reg.LLMProtocol(generation.BindingLLMOpenAIChat)
	if !ok || llm != generation.LLMProtocol(chat) {
		t.Fatalf("LLMProtocol lookup = %v, %v", llm, ok)
	}
	if protocols := reg.LLMProtocols(); len(protocols) != 1 || protocols[0] != generation.LLMProtocol(chat) {
		t.Fatalf("LLMProtocols = %v", protocols)
	}
	for _, invalid := range []string{"llm/missing", "model/minimax/MiniMax-H3", "bad"} {
		if _, ok := reg.LLMProtocol(invalid); ok {
			t.Fatalf("LLMProtocol(%q) should miss", invalid)
		}
	}

	resolvedModel, err := reg.ResolveMedia("model/minimax/MiniMax-H3")
	if err != nil {
		t.Fatalf("ResolveMedia model: %v", err)
	}
	if resolvedModel.Binding.Kind != generation.BindingKindModel || resolvedModel.Binding.Namespace != "minimax" ||
		resolvedModel.NodeKind != generation.NodeKindVideo || resolvedModel.DisplayName != "MiniMax H3" ||
		resolvedModel.Protocol != generation.MediaProtocol(videoV2) || resolvedModel.BuiltinModel == nil ||
		resolvedModel.BuiltinModel.ModelID != "MiniMax-H3" {
		t.Fatalf("ResolvedMediaBinding model = %+v", resolvedModel)
	}
	resolvedModel.Capabilities.Modes[0].Roles["reference"][0] = "changed"
	if again, _ := reg.ResolveMedia("model/minimax/MiniMax-H3"); again.Capabilities.Modes[0].Roles["reference"][0] != "text" {
		t.Fatal("ResolveMedia defensive copy broken")
	}
	resolvedProtocol, err := reg.ResolveMedia("protocol/minimax/video-v2")
	if err != nil {
		t.Fatalf("ResolveMedia protocol: %v", err)
	}
	if resolvedProtocol.Binding.Kind != generation.BindingKindProtocol || resolvedProtocol.NodeKind != generation.NodeKindVideo ||
		resolvedProtocol.Protocol != generation.MediaProtocol(videoV2) || resolvedProtocol.BuiltinModel != nil ||
		len(resolvedProtocol.Capabilities.Modes) != 1 || resolvedProtocol.Capabilities.Modes[0].ID != "video-v2-mode" {
		t.Fatalf("ResolvedMediaBinding protocol = %+v", resolvedProtocol)
	}
	for _, invalid := range []string{generation.BindingLLMOpenAIChat, "model/minimax/missing", "protocol/minimax/missing", "bad"} {
		if _, err := reg.ResolveMedia(invalid); err == nil {
			t.Fatalf("ResolveMedia(%q) must fail", invalid)
		}
	}

	resolvedLLM, err := reg.ResolveLLM(generation.BindingLLMOpenAIChat)
	if err != nil || resolvedLLM != generation.LLMProtocol(chat) {
		t.Fatalf("ResolveLLM = %v, %v", resolvedLLM, err)
	}
	for _, invalid := range []string{"llm/missing", "model/minimax/MiniMax-H3", "bad"} {
		if _, err := reg.ResolveLLM(invalid); err == nil {
			t.Fatalf("ResolveLLM(%q) must fail", invalid)
		}
	}
	if metadata, ok := reg.LookupTextModel("MiniMax-M3"); !ok ||
		metadata.CanonicalID != "MiniMax-M3" || metadata.MaxOutputTokens != 8192 || !metadata.Vision ||
		metadata.DefaultProtocol != generation.BindingLLMOpenAIChat {
		t.Fatalf("LookupTextModel = %+v, %v", metadata, ok)
	}
	if _, ok := reg.LookupTextModel("missing"); ok {
		t.Fatal("LookupTextModel missing found")
	}
	exact, source, ok := reg.LookupExactTextModel("MiniMax-M3")
	if !ok || source != generation.TextCatalogSourceEmbedded || exact.CanonicalID != "MiniMax-M3" || exact.MaxOutputTokens != 8192 {
		t.Fatalf("LookupExactTextModel = %+v, %q, %v", exact, source, ok)
	}
	if _, _, ok := reg.LookupExactTextModel("missing"); ok {
		t.Fatal("LookupExactTextModel missing found")
	}
	references := reg.ListTextModelReferences()
	if len(references) != 1 || references[0] != (generation.TextModelReference{ID: "MiniMax-M3", Name: "MiniMax M3"}) {
		t.Fatalf("ListTextModelReferences = %+v", references)
	}
	references[0] = generation.TextModelReference{ID: "mutated", Name: "Mutated"}
	referencesAgain := reg.ListTextModelReferences()
	if len(referencesAgain) != 1 || referencesAgain[0] != (generation.TextModelReference{ID: "MiniMax-M3", Name: "MiniMax M3"}) {
		t.Fatalf("ListTextModelReferences defensive copy broken: %+v", referencesAgain)
	}
}

func TestRegistryRejectsDuplicateAndInvalidRegistrations(t *testing.T) {
	t.Parallel()
	reg, videoV2, _, chat, _, _, h3 := newRegistryFixture(t)
	duplicates := []error{
		reg.RegisterMediaProtocol(videoV2),
		reg.RegisterBuiltinMediaModel(h3),
		reg.RegisterLLMProtocol(chat),
		reg.RegisterPreset(generation.Preset{ID: "minimax", Name: "Dup", DefaultBaseURL: "https://dup.example.com"}),
		reg.RegisterTextMetadataLookup(registryFakeLookup{}),
	}
	for index, err := range duplicates {
		if err == nil {
			t.Fatalf("duplicate registration %d succeeded", index)
		}
	}
	invalid := []error{
		reg.RegisterMediaProtocol(nil),
		reg.RegisterMediaProtocol(&registryFakeProtocol{spec: generation.MediaProtocolSpec{}}),
		reg.RegisterMediaProtocol(&registryFakeProtocol{spec: generation.MediaProtocolSpec{Namespace: "Bad", ProtocolID: "p", NodeKind: generation.NodeKindVideo}}),
		reg.RegisterMediaProtocol(&registryFakeProtocol{spec: generation.MediaProtocolSpec{Namespace: "v", ProtocolID: "p", NodeKind: generation.NodeKindText}}),
		reg.RegisterBuiltinMediaModel(generation.BuiltinMediaModel{}),
		reg.RegisterBuiltinMediaModel(generation.BuiltinMediaModel{Namespace: "v", NamespaceName: "V", ModelID: "m", NodeKind: generation.NodeKindVideo}),
		reg.RegisterBuiltinMediaModel(generation.BuiltinMediaModel{Namespace: "v", NamespaceName: "V", ModelID: "m", NodeKind: generation.NodeKindText, ProtocolBinding: "protocol/v/p"}),
		reg.RegisterLLMProtocol(nil),
		reg.RegisterLLMProtocol(&registryFakeLLM{spec: generation.LLMProtocolSpec{}}),
		reg.RegisterPreset(generation.Preset{}),
		reg.RegisterPreset(generation.Preset{ID: "no-name"}),
		reg.RegisterTextMetadataLookup(nil),
	}
	for index, err := range invalid {
		if err == nil {
			t.Fatalf("invalid registration %d succeeded", index)
		}
	}
	if err := reg.Freeze(); err != nil {
		t.Fatalf("registry after rejected writes must still freeze: %v", err)
	}
}

func TestRegistryFreezeCrossValidatesReferencesAndPresets(t *testing.T) {
	t.Parallel()
	baseSpec := minimalMediaSpec("v", "p", generation.NodeKindVideo)
	baseModel := generation.BuiltinMediaModel{
		Namespace: "v", NamespaceName: "V", ModelID: "m", NodeKind: generation.NodeKindVideo,
		ProtocolBinding: "protocol/v/p", Capabilities: minimalMediaSpec("v", "p", generation.NodeKindVideo).CommonCapabilities,
	}
	basePreset := generation.Preset{
		ID: "v", Name: "V", DefaultSiteID: "cn",
		Sites:              []generation.PresetSite{{ID: "cn", BaseURL: "https://api.v.example.com"}},
		SupportedNodeKinds: []string{generation.NodeKindVideo, generation.NodeKindText},
		BuiltinModels: []generation.PresetBuiltinModel{
			{ModelID: "m", NodeKind: generation.NodeKindVideo, Binding: "model/v/m"},
			{ModelID: "text", NodeKind: generation.NodeKindText, Binding: generation.BindingLLMOpenAIChat},
		},
	}
	build := func(t *testing.T, mutate func(*registryFakeProtocol, *registryFakeLLM, *generation.Preset)) *generation.Registry {
		t.Helper()
		reg := generation.NewRegistry()
		protocol := &registryFakeProtocol{spec: baseSpec}
		llm := &registryFakeLLM{spec: generation.LLMProtocolSpec{ProtocolID: generation.ProtocolOpenAIChat, DisplayName: "OpenAI Chat"}}
		preset := basePreset
		preset.Sites = slices.Clone(basePreset.Sites)
		preset.SupportedNodeKinds = slices.Clone(basePreset.SupportedNodeKinds)
		preset.BuiltinModels = slices.Clone(basePreset.BuiltinModels)
		if mutate != nil {
			mutate(protocol, llm, &preset)
		}
		for _, err := range []error{reg.RegisterMediaProtocol(protocol), reg.RegisterBuiltinMediaModel(baseModel), reg.RegisterLLMProtocol(llm), reg.RegisterPreset(preset)} {
			if err != nil {
				t.Fatalf("register valid fixture fields: %v", err)
			}
		}
		return reg
	}
	cases := []struct {
		name   string
		mutate func(*registryFakeProtocol, *registryFakeLLM, *generation.Preset)
	}{
		{"missing_protocol", func(p *registryFakeProtocol, _ *registryFakeLLM, _ *generation.Preset) {
			p.spec.ProtocolID = "other"
		}},
		{"preset_bad_binding", func(_ *registryFakeProtocol, _ *registryFakeLLM, preset *generation.Preset) {
			preset.BuiltinModels[0].Binding = "bad"
		}},
		{"preset_unknown_model", func(_ *registryFakeProtocol, _ *registryFakeLLM, preset *generation.Preset) {
			preset.BuiltinModels[0].Binding = "model/v/missing"
		}},
		{"preset_node_kind_mismatch", func(_ *registryFakeProtocol, _ *registryFakeLLM, preset *generation.Preset) {
			preset.BuiltinModels[0].NodeKind = generation.NodeKindImage
		}},
		{"preset_text_binding_kind", func(_ *registryFakeProtocol, _ *registryFakeLLM, preset *generation.Preset) {
			preset.BuiltinModels[1].Binding = "model/v/m"
		}},
		{"preset_unknown_llm", func(_ *registryFakeProtocol, _ *registryFakeLLM, preset *generation.Preset) {
			preset.BuiltinModels[1].Binding = "llm/anthropic_messages"
		}},
		{"duplicate_site", func(_ *registryFakeProtocol, _ *registryFakeLLM, preset *generation.Preset) {
			preset.Sites = append(preset.Sites, generation.PresetSite{ID: "cn", BaseURL: "https://dup.example.com"})
		}},
		{"invalid_site_url", func(_ *registryFakeProtocol, _ *registryFakeLLM, preset *generation.Preset) {
			preset.Sites[0].BaseURL = "not-a-url"
		}},
		{"invalid_default_site", func(_ *registryFakeProtocol, _ *registryFakeLLM, preset *generation.Preset) {
			preset.DefaultSiteID = "missing"
		}},
		{"empty_sites_without_base_url", func(_ *registryFakeProtocol, _ *registryFakeLLM, preset *generation.Preset) {
			preset.Sites = nil
			preset.DefaultSiteID = ""
			preset.DefaultBaseURL = ""
		}},
		{"sites_without_default_site", func(_ *registryFakeProtocol, _ *registryFakeLLM, preset *generation.Preset) {
			preset.DefaultSiteID = ""
		}},
		{"node_kinds_out_of_order", func(_ *registryFakeProtocol, _ *registryFakeLLM, preset *generation.Preset) {
			preset.SupportedNodeKinds = []string{generation.NodeKindImage, generation.NodeKindVideo}
		}},
		{"node_kinds_duplicate", func(_ *registryFakeProtocol, _ *registryFakeLLM, preset *generation.Preset) {
			preset.SupportedNodeKinds = []string{generation.NodeKindVideo, generation.NodeKindVideo}
		}},
		{"node_kinds_unknown", func(_ *registryFakeProtocol, _ *registryFakeLLM, preset *generation.Preset) {
			preset.SupportedNodeKinds = []string{generation.NodeKindVideo, "unknown"}
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			reg := build(t, tc.mutate)
			if err := reg.Freeze(); err == nil {
				t.Fatalf("Freeze succeeded for invalid fixture %s", tc.name)
			}
		})
	}
	if err := build(t, nil).Freeze(); err != nil {
		t.Fatalf("valid fixture Freeze: %v", err)
	}

	regMissing := generation.NewRegistry()
	missingModel := baseModel
	missingModel.ProtocolBinding = "protocol/v/missing"
	if err := regMissing.RegisterBuiltinMediaModel(missingModel); err != nil {
		t.Fatal(err)
	}
	if err := regMissing.Freeze(); err == nil {
		t.Fatal("missing protocol must fail Freeze")
	}

	regKind := generation.NewRegistry()
	imageProtocol := &registryFakeProtocol{spec: minimalMediaSpec("v", "image", generation.NodeKindImage)}
	mismatchModel := baseModel
	mismatchModel.NodeKind = generation.NodeKindVideo
	mismatchModel.ProtocolBinding = "protocol/v/image"
	for _, err := range []error{regKind.RegisterMediaProtocol(imageProtocol), regKind.RegisterBuiltinMediaModel(mismatchModel)} {
		if err != nil {
			t.Fatal(err)
		}
	}
	if err := regKind.Freeze(); err == nil {
		t.Fatal("node kind mismatch must fail Freeze")
	}
}
