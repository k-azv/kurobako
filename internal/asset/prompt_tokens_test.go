package asset_test

import (
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
)

func archivedSlotIndex(token asset.ArchivedPromptToken) (int, bool) {
	if token.SlotIndex == nil {
		return 0, false
	}
	return *token.SlotIndex, true
}

func TestArchivedPromptTokensRoundTrip(t *testing.T) {
	t.Parallel()
	tokens := []asset.ArchivedPromptToken{
		asset.NewArchivedTextToken("参考 "),
		asset.NewArchivedRefToken(0, "首帧"),
		asset.NewArchivedTextToken(" 与 "),
		asset.NewArchivedRefToken(-1, "已移除来源"),
	}
	if tokens[0].Type != "text" || tokens[0].Text != "参考 " || tokens[0].SlotIndex != nil {
		t.Fatalf("text token = %#v", tokens[0])
	}
	if tokens[1].Type != "ref" || tokens[1].FallbackLabel != "首帧" {
		t.Fatalf("ref token = %#v", tokens[1])
	}
	if index, ok := archivedSlotIndex(tokens[1]); !ok || index != 0 {
		t.Fatalf("ref slot index = %#v", tokens[1].SlotIndex)
	}
	if index, ok := archivedSlotIndex(tokens[3]); !ok || index != -1 {
		t.Fatalf("detached slot index = %#v", tokens[3].SlotIndex)
	}

	encoded, err := asset.EncodeArchivedPromptTokens(tokens)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := asset.DecodeArchivedPromptTokens(encoded)
	if err != nil {
		t.Fatal(err)
	}
	if !asset.ArchivedPromptTokensEqual(tokens, decoded) {
		t.Fatalf("round trip = %#v", decoded)
	}

	empty, err := asset.EncodeArchivedPromptTokens(nil)
	if err != nil || empty != "[]" {
		t.Fatalf("empty encode = %q, %v", empty, err)
	}
	decodedEmpty, err := asset.DecodeArchivedPromptTokens("")
	if err != nil || len(decodedEmpty) != 0 {
		t.Fatalf("empty decode = %#v, %v", decodedEmpty, err)
	}

	clone := asset.CloneArchivedPromptTokens(tokens)
	*clone[1].SlotIndex = 9
	clone[0].Text = "changed"
	if index, _ := archivedSlotIndex(tokens[1]); index != 0 {
		t.Fatalf("clone shared slot index pointer: %d", index)
	}
	if tokens[0].Text != "参考 " {
		t.Fatal("clone mutated text")
	}

	other := asset.CloneArchivedPromptTokens(tokens)
	other[2].Text = "与"
	if asset.ArchivedPromptTokensEqual(tokens, other) {
		t.Fatal("expected unequal archived prompts")
	}
	renumbered := asset.CloneArchivedPromptTokens(tokens)
	*renumbered[1].SlotIndex = 2
	if asset.ArchivedPromptTokensEqual(tokens, renumbered) {
		t.Fatal("slot index must participate in equality")
	}
}
