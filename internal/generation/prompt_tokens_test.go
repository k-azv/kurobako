package generation_test

import (
	"context"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
)

func TestPromptTokenHelpers(t *testing.T) {
	t.Parallel()
	text := generation.PromptTokensFromText("镜头推进")
	if len(text) != 1 || text[0].Type != generation.PromptTokenTypeText || text[0].Text != "镜头推进" {
		t.Fatalf("from text = %#v", text)
	}
	if empty := generation.PromptTokensFromText(""); len(empty) != 0 {
		t.Fatalf("empty text tokens = %#v", empty)
	}

	tokens := []generation.PromptToken{
		{Type: generation.PromptTokenTypeText, Text: "参考 "},
		{Type: generation.PromptTokenTypeRef, SlotID: "slot-1", FallbackLabel: "主角"},
		{Type: generation.PromptTokenTypeText, Text: " 构图"},
	}
	if !generation.PromptTokensHasText(tokens) {
		t.Fatal("tokens with text must report text")
	}
	if generation.PromptTokensHasText([]generation.PromptToken{{Type: generation.PromptTokenTypeText, Text: "  "}}) {
		t.Fatal("whitespace token must not report text")
	}
	if !generation.PromptTokensHaveContent(tokens, map[string]bool{"slot-1": true}) {
		t.Fatal("valid ref must count as content")
	}
	if generation.PromptTokensHaveContent([]generation.PromptToken{{Type: generation.PromptTokenTypeRef, SlotID: "slot-1"}}, map[string]bool{}) {
		t.Fatal("invalid ref alone must not count as content")
	}

	clone := generation.ClonePromptTokens(tokens)
	clone[0].Text = "changed"
	if tokens[0].Text != "参考 " {
		t.Fatal("clone mutated source")
	}
	if !generation.PromptTokensEqual(tokens, tokens) {
		t.Fatal("tokens must equal themselves")
	}
	if generation.PromptTokensEqual(tokens, []generation.PromptToken{{Type: generation.PromptTokenTypeText, Text: "参考 "}}) {
		t.Fatal("different token sequences must not be equal")
	}

	normalized := generation.NormalizePromptTokens([]generation.PromptToken{
		{Type: generation.PromptTokenTypeText, Text: ""},
		{Type: "mystery"},
		{Type: generation.PromptTokenTypeText, Text: "保留"},
	})
	if len(normalized) != 1 || normalized[0].Text != "保留" {
		t.Fatalf("normalized = %#v", normalized)
	}
}

func TestPromptTokenCodecRoundtripAndErrors(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name   string
		tokens []generation.PromptToken
		want   string
	}{
		{
			name:   "empty",
			tokens: nil,
			want:   "",
		},
		{
			name: "plain_and_windows_backslashes",
			tokens: []generation.PromptToken{
				{Type: generation.PromptTokenTypeText, Text: `C:\Users\demo\file.png`},
			},
			want: `C:\Users\demo\file.png`,
		},
		{
			name: "ref_and_text",
			tokens: []generation.PromptToken{
				{Type: generation.PromptTokenTypeText, Text: "参考 "},
				{Type: generation.PromptTokenTypeRef, SlotID: "slot_1"},
				{Type: generation.PromptTokenTypeText, Text: " 构图"},
			},
			want: "参考 @{slot_1} 构图",
		},
		{
			name: "literal_at_brace_escaped",
			tokens: []generation.PromptToken{
				{Type: generation.PromptTokenTypeText, Text: "literal @{not_a_ref} end"},
			},
			want: `literal \@{not_a_ref} end`,
		},
		{
			name: "literal_backslash_before_at_brace_escaped",
			tokens: []generation.PromptToken{
				{Type: generation.PromptTokenTypeText, Text: `keep \@{literal} here`},
			},
			want: `keep \\\@{literal} here`,
		},
		{
			name: "trailing_backslash_before_ref",
			tokens: []generation.PromptToken{
				{Type: generation.PromptTokenTypeText, Text: `dir\`},
				{Type: generation.PromptTokenTypeRef, SlotID: "slot_2"},
			},
			want: `dir\\@{slot_2}`,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			formatted := generation.FormatPromptTokens(tc.tokens)
			if formatted != tc.want {
				t.Fatalf("FormatPromptTokens() = %q, want %q", formatted, tc.want)
			}
			parsed, err := generation.ParsePromptTokens(formatted)
			if err != nil {
				t.Fatalf("ParsePromptTokens(%q) unexpected error: %v", formatted, err)
			}
			wantTokens := tc.tokens
			if wantTokens == nil {
				wantTokens = []generation.PromptToken{}
			}
			if !generation.PromptTokensEqual(parsed, wantTokens) {
				t.Fatalf("roundtrip = %#v, want %#v", parsed, wantTokens)
			}
		})
	}

	t.Run("adjacent_escaped_literals_merge", func(t *testing.T) {
		t.Parallel()
		parsed, err := generation.ParsePromptTokens(`a \@{x} b \@{y} c`)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		want := []generation.PromptToken{{Type: generation.PromptTokenTypeText, Text: "a @{x} b @{y} c"}}
		if !generation.PromptTokensEqual(parsed, want) {
			t.Fatalf("parsed = %#v, want %#v", parsed, want)
		}
	})

	for _, bad := range []string{"@{}", "abc @{unclosed", "bad @{slot id}", "bad @{slot\n1}"} {
		t.Run("invalid_"+bad, func(t *testing.T) {
			t.Parallel()
			if _, err := generation.ParsePromptTokens(bad); err == nil {
				t.Fatalf("ParsePromptTokens(%q) succeeded, want error", bad)
			}
		})
	}
}

func TestValidateConfigPromptRefs(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	service := newTestService(t, nil, t.TempDir())
	media := mediaProvider(t, service)
	h3 := service.ResolveModelForNode(ctx, media.ID, "MiniMax-H3", generation.NodeKindVideo)

	ref := func(slotID string) generation.PromptToken {
		return generation.PromptToken{Type: generation.PromptTokenTypeRef, SlotID: slotID, FallbackLabel: "参考"}
	}
	validate := func(mode string, prompt []generation.PromptToken, inputs []generation.Input, forSubmit bool) generation.ValidationResult {
		issues := generation.ValidateSchemaInputs(
			h3.Capabilities, mode, prompt, inputs, generation.DefaultParamValues(h3.Capabilities, mode), forSubmit,
		)
		errors := []generation.ValidationIssue{}
		for _, issue := range issues {
			if issue.Severity != "warning" {
				errors = append(errors, issue)
			}
		}
		return generation.ValidationResult{Valid: len(errors) == 0, Errors: errors}
	}
	image := func(slotID string, empty bool) generation.Input {
		return generation.Input{Kind: "image", Role: "reference", SlotID: slotID, Empty: empty}
	}
	requireInvalid := func(t *testing.T, res generation.ValidationResult, wantReason string) {
		t.Helper()
		if res.Valid {
			t.Fatalf("expected invalid result, got %#v", res)
		}
		found := false
		for _, issue := range res.Errors {
			if issue.Code != "prompt_ref_invalid" {
				continue
			}
			if issue.Field != "prompt" || issue.Severity != "error" || issue.Params["reason"] == "" {
				t.Fatalf("malformed prompt issue: %#v", issue)
			}
			if issue.Params["reason"] == wantReason {
				found = true
			}
		}
		if !found {
			t.Fatalf("expected prompt_ref_invalid reason %q, got %#v", wantReason, res.Errors)
		}
	}

	t.Run("valid ref", func(t *testing.T) {
		res := validate("omni-reference", []generation.PromptToken{ref("slot-1")}, []generation.Input{image("slot-1", false)}, true)
		if !res.Valid {
			t.Fatalf("valid ref = %#v", res)
		}
	})
	t.Run("missing slot id", func(t *testing.T) {
		requireInvalid(t, validate("omni-reference", []generation.PromptToken{ref("")}, []generation.Input{image("slot-1", false)}, true), "missing_slot_id")
	})
	t.Run("unknown slot id", func(t *testing.T) {
		requireInvalid(t, validate("omni-reference", []generation.PromptToken{ref("gone")}, []generation.Input{image("slot-1", false)}, true), "missing_slot")
	})
	t.Run("empty input", func(t *testing.T) {
		requireInvalid(t, validate("omni-reference", []generation.PromptToken{ref("slot-1")}, []generation.Input{image("slot-1", true)}, true), "empty")
	})
	t.Run("mode incompatible role", func(t *testing.T) {
		requireInvalid(t, validate("first-frame", []generation.PromptToken{ref("slot-1")}, []generation.Input{image("slot-1", false)}, true), "unavailable_in_mode")
	})
	t.Run("over kind limit", func(t *testing.T) {
		inputs := make([]generation.Input, 11)
		for index := range inputs {
			inputs[index] = image("slot-"+string(rune('a'+index)), false)
		}
		requireInvalid(t, validate("omni-reference", []generation.PromptToken{ref("slot-a")}, inputs, true), "unavailable_in_mode")
	})
	t.Run("over total media limit", func(t *testing.T) {
		inputs := make([]generation.Input, 0, 13)
		for index := 0; index < 9; index++ {
			inputs = append(inputs, generation.Input{Kind: "image", Role: "reference", SlotID: "slot-a"})
		}
		for index := 0; index < 3; index++ {
			inputs = append(inputs, generation.Input{Kind: "video", Role: "reference", SlotID: "slot-v"})
		}
		inputs = append(inputs, generation.Input{Kind: "audio", Role: "reference", SlotID: "slot-x"})
		requireInvalid(t, validate("omni-reference", []generation.PromptToken{ref("slot-a")}, inputs, true), "unavailable_in_mode")
	})
	t.Run("over role max", func(t *testing.T) {
		inputs := []generation.Input{
			{Kind: "image", Role: "first_frame", SlotID: "slot-1"},
			{Kind: "image", Role: "first_frame", SlotID: "slot-2"},
		}
		requireInvalid(t, validate("first-frame", []generation.PromptToken{ref("slot-1")}, inputs, true), "unavailable_in_mode")
	})
	t.Run("valid ref satisfies prompt requirement", func(t *testing.T) {
		res := validate("omni-reference", []generation.PromptToken{ref("slot-1")}, []generation.Input{image("slot-1", false)}, true)
		if !res.Valid {
			t.Fatalf("valid ref alone = %#v", res)
		}
		for _, issue := range res.Errors {
			if issue.Code == "prompt_required" {
				t.Fatalf("valid ref must satisfy prompt requirement: %#v", res.Errors)
			}
		}
	})
	t.Run("invalid ref still reports prompt_ref_invalid", func(t *testing.T) {
		requireInvalid(t, validate("omni-reference", []generation.PromptToken{ref("gone")}, nil, true), "missing_slot")
	})
	t.Run("config mode also flags invalid refs", func(t *testing.T) {
		requireInvalid(t, validate("omni-reference", []generation.PromptToken{ref("gone")}, []generation.Input{image("slot-1", false)}, false), "missing_slot")
	})
	t.Run("all-or-nothing slot rejection when any compatible item overflows", func(t *testing.T) {
		inputs := make([]generation.Input, 0, 11)
		for index := 0; index < 8; index++ {
			inputs = append(inputs, image("other-"+string(rune('0'+index)), false))
		}
		// Sheet slot expands to 2 images (pushes image count to 10 > 9) + 1 video (within video limit 3).
		inputs = append(inputs,
			generation.Input{Kind: "image", Role: "reference", SlotID: "sheet-1"},
			generation.Input{Kind: "image", Role: "reference", SlotID: "sheet-1"},
			generation.Input{Kind: "video", Role: "reference", SlotID: "sheet-1"},
		)
		mode, _ := generation.ModeSpec{}, false
		for _, candidate := range h3.Capabilities.Modes {
			if candidate.ID == "omni-reference" {
				mode = candidate
			}
		}
		issues := generation.PromptRefSlotIssues(inputs, mode)
		sheetIssue, ok := issues["sheet-1"]
		if !ok || sheetIssue.Code != "prompt_ref_invalid" || sheetIssue.Params["reason"] != "unavailable_in_mode" {
			t.Fatalf("sheet-1 issue = %#v (ok=%v), want unavailable_in_mode", sheetIssue, ok)
		}
		requireInvalid(t, validate("omni-reference", []generation.PromptToken{ref("sheet-1")}, inputs, true), "unavailable_in_mode")
	})
	t.Run("prompt context only skips kind quota and hasText while keeping slot identity", func(t *testing.T) {
		inputs := []generation.Input{
			{Role: "reference", SlotID: "ctx-sheet", PromptContextOnly: true},
		}
		res := validate("omni-reference", []generation.PromptToken{ref("ctx-sheet")}, inputs, true)
		for _, issue := range res.Errors {
			if issue.Code == "input_kind_incompatible" || issue.Code == "input_role_invalid" || issue.Code == "prompt_ref_invalid" {
				t.Fatalf("prompt context only should not fail role/kind/ref checks: %#v", res.Errors)
			}
		}
		mode := generation.ModeSpec{}
		for _, candidate := range h3.Capabilities.Modes {
			if candidate.ID == "omni-reference" {
				mode = candidate
			}
		}
		if issues := generation.PromptRefSlotIssues(inputs, mode); len(issues) != 0 {
			t.Fatalf("prompt context only slot issues = %#v, want none", issues)
		}
	})
	t.Run("prompt context only rejected when reference role does not accept text", func(t *testing.T) {
		imageOnlyMode := generation.ModeSpec{
			ID:    "img-only",
			Roles: map[string][]string{"reference": {"image"}},
		}
		inputs := []generation.Input{{Role: "reference", SlotID: "ctx-sheet", PromptContextOnly: true}}
		issues := generation.PromptRefSlotIssues(inputs, imageOnlyMode)
		if issue, ok := issues["ctx-sheet"]; !ok || issue.Params["reason"] != "unavailable_in_mode" {
			t.Fatalf("ctx-sheet issue = %#v, want unavailable_in_mode", issues)
		}
	})
}
