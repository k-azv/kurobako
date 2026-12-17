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
	if plain := generation.PromptTokensPlainText(tokens); plain != "参考  构图" {
		t.Fatalf("plain text = %q", plain)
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

func TestValidateConfigPromptRefs(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	service := newTestService(t, nil, t.TempDir())
	media := mediaProvider(t, service)
	h3, err := service.ResolveProviderModel(ctx, media.ID, "MiniMax-H3", generation.NodeKindVideo)
	noErr(t, err)

	ref := func(slotID string) generation.PromptToken {
		return generation.PromptToken{Type: generation.PromptTokenTypeRef, SlotID: slotID, FallbackLabel: "参考"}
	}
	req := func(mode string, prompt []generation.PromptToken, inputs []generation.Input) generation.ValidationRequest {
		return generation.ValidationRequest{
			ProviderID: media.ID, ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo,
			InputMode: mode, Prompt: prompt, Params: generation.DefaultParams(h3, mode),
			Inputs: inputs, ForSubmit: true,
		}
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
		res, err := service.ValidateConfig(ctx, req("omni-reference", []generation.PromptToken{ref("slot-1")}, []generation.Input{image("slot-1", false)}))
		if err != nil || !res.Valid {
			t.Fatalf("valid ref = %#v, %v", res, err)
		}
	})
	t.Run("missing slot id", func(t *testing.T) {
		res, err := service.ValidateConfig(ctx, req("omni-reference", []generation.PromptToken{ref("")}, []generation.Input{image("slot-1", false)}))
		if err != nil {
			t.Fatal(err)
		}
		requireInvalid(t, res, "missing_slot_id")
	})
	t.Run("unknown slot id", func(t *testing.T) {
		res, err := service.ValidateConfig(ctx, req("omni-reference", []generation.PromptToken{ref("gone")}, []generation.Input{image("slot-1", false)}))
		if err != nil {
			t.Fatal(err)
		}
		requireInvalid(t, res, "missing_slot")
	})
	t.Run("empty input", func(t *testing.T) {
		res, err := service.ValidateConfig(ctx, req("omni-reference", []generation.PromptToken{ref("slot-1")}, []generation.Input{image("slot-1", true)}))
		if err != nil {
			t.Fatal(err)
		}
		requireInvalid(t, res, "empty")
	})
	t.Run("mode incompatible role", func(t *testing.T) {
		res, err := service.ValidateConfig(ctx, req("first-frame", []generation.PromptToken{ref("slot-1")}, []generation.Input{image("slot-1", false)}))
		if err != nil {
			t.Fatal(err)
		}
		requireInvalid(t, res, "unavailable_in_mode")
	})
	t.Run("over kind limit", func(t *testing.T) {
		inputs := make([]generation.Input, 11)
		for index := range inputs {
			inputs[index] = image("slot-"+string(rune('a'+index)), false)
		}
		res, err := service.ValidateConfig(ctx, req("omni-reference", []generation.PromptToken{ref("slot-a")}, inputs))
		if err != nil {
			t.Fatal(err)
		}
		requireInvalid(t, res, "unavailable_in_mode")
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
		res, err := service.ValidateConfig(ctx, req("omni-reference", []generation.PromptToken{ref("slot-a")}, inputs))
		if err != nil {
			t.Fatal(err)
		}
		requireInvalid(t, res, "unavailable_in_mode")
	})
	t.Run("over role max", func(t *testing.T) {
		inputs := []generation.Input{
			{Kind: "image", Role: "first_frame", SlotID: "slot-1"},
			{Kind: "image", Role: "first_frame", SlotID: "slot-2"},
		}
		res, err := service.ValidateConfig(ctx, req("first-frame", []generation.PromptToken{ref("slot-1")}, inputs))
		if err != nil {
			t.Fatal(err)
		}
		requireInvalid(t, res, "unavailable_in_mode")
	})
	t.Run("valid ref satisfies prompt requirement", func(t *testing.T) {
		res, err := service.ValidateConfig(ctx, req("omni-reference", []generation.PromptToken{ref("slot-1")}, []generation.Input{image("slot-1", false)}))
		if err != nil || !res.Valid {
			t.Fatalf("valid ref alone = %#v, %v", res, err)
		}
		for _, issue := range res.Errors {
			if issue.Code == "prompt_required" {
				t.Fatalf("valid ref must satisfy prompt requirement: %#v", res.Errors)
			}
		}
	})
	t.Run("invalid ref still reports prompt_ref_invalid", func(t *testing.T) {
		res, err := service.ValidateConfig(ctx, req("omni-reference", []generation.PromptToken{ref("gone")}, nil))
		if err != nil {
			t.Fatal(err)
		}
		requireInvalid(t, res, "missing_slot")
	})
	t.Run("config mode also flags invalid refs", func(t *testing.T) {
		request := req("omni-reference", []generation.PromptToken{ref("gone")}, []generation.Input{image("slot-1", false)})
		request.ForSubmit = false
		res, err := service.ValidateConfig(ctx, request)
		if err != nil {
			t.Fatal(err)
		}
		requireInvalid(t, res, "missing_slot")
	})
}
