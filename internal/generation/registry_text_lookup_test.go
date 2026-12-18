package generation_test

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
)

func TestTextCatalogContractShapes(t *testing.T) {
	t.Parallel()
	if generation.TextCatalogSourceEmbedded != "embedded" || generation.TextCatalogSourceOnline != "online" {
		t.Fatal("TextCatalogSource values drifted")
	}
	reference := generation.TextModelReference{ID: "gpt-4o", Name: "GPT-4o"}
	encodedReference, err := json.Marshal(reference)
	if err != nil || string(encodedReference) != `{"id":"gpt-4o","name":"GPT-4o"}` {
		t.Fatalf("TextModelReference JSON = %s, %v", encodedReference, err)
	}
	meta := generation.TextModelMetadata{
		CanonicalID: "model", DisplayName: "Model", Vision: true, Reasoning: true,
		MaxOutputTokens: 8192, DefaultProtocol: generation.BindingLLMOpenAIResponses,
	}
	if meta.CanonicalID != "model" || meta.DefaultProtocol != generation.BindingLLMOpenAIResponses || meta.MaxOutputTokens != 8192 {
		t.Fatal("metadata mismatch")
	}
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

func TestRegistryDelegatesTextMetadataQueries(t *testing.T) {
	t.Parallel()
	empty := generation.NewRegistry()
	if _, ok := empty.LookupTextModel("MiniMax-M3"); ok {
		t.Fatal("empty registry LookupTextModel found")
	}
	if _, source, ok := empty.LookupExactTextModel("MiniMax-M3"); ok || source != "" {
		t.Fatalf("empty registry LookupExactTextModel = source %q found %v", source, ok)
	}
	if references := empty.ListTextModelReferences(); len(references) != 0 {
		t.Fatalf("empty registry ListTextModelReferences = %+v", references)
	}

	reg := generation.NewRegistry()
	if err := reg.RegisterTextMetadataLookup(registryFakeLookup{"MiniMax-M3": {
		CanonicalID: "MiniMax-M3", DisplayName: "MiniMax M3", Vision: true, Reasoning: true,
		MaxOutputTokens: 8192, DefaultProtocol: generation.BindingLLMOpenAIChat,
	}}); err != nil {
		t.Fatalf("register lookup: %v", err)
	}
	if err := reg.Freeze(); err != nil {
		t.Fatalf("freeze: %v", err)
	}
	metadata, ok := reg.LookupTextModel("MiniMax-M3")
	if !ok || metadata.CanonicalID != "MiniMax-M3" || metadata.DefaultProtocol != generation.BindingLLMOpenAIChat ||
		metadata.MaxOutputTokens != 8192 || !metadata.Vision {
		t.Fatalf("LookupTextModel = %+v, %v", metadata, ok)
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
