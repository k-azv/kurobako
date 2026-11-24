package generation

import (
	"slices"
	"strings"
	"testing"
)

var (
	wantMiniMaxMediaModelIDs = []string{
		"MiniMax-H3", "MiniMax-H3-Max", "MiniMax-H3-Lite", "MiniMax-H3-Highspeed",
		"MiniMax-Hailuo-02", "MiniMax-Hailuo-2.3", "MiniMax-Hailuo-2.3-Fast",
		"MiniMax-H3-Image", "image-01", "image-01-live",
		"speech-2.8-turbo", "speech-2.8-hd", "speech-2.6-turbo", "speech-2.6-hd",
		"speech-02-turbo", "speech-02-hd",
		"music-3.0", "music-2.6", "music-2.5", "music-2.0",
	}
	wantMiniMaxTextModelIDs = []string{"MiniMax-M3.1-Flash", "MiniMax-M3"}
	wantTextProtocolIDs     = []string{
		ProtocolOpenAIChat,
		ProtocolOpenAIResponses,
		ProtocolAnthropicMessages,
		ProtocolGoogleGemini,
	}
)

func TestPresetCatalogExportsMatchIndependentModelAndProtocolLists(test *testing.T) {
	if got := MiniMaxMediaModelIDs(); !slices.Equal(got, wantMiniMaxMediaModelIDs) {
		test.Fatalf("MiniMaxMediaModelIDs() = %v, want %v", got, wantMiniMaxMediaModelIDs)
	}
	if got := TextProtocols(); !slices.Equal(got, wantTextProtocolIDs) {
		test.Fatalf("TextProtocols() = %v, want %v", got, wantTextProtocolIDs)
	}

	mediaIDs := []string{}
	textIDs := []string{}
	for _, model := range minimaxPresetModels() {
		if model.Kind == NodeKindText {
			textIDs = append(textIDs, model.ID)
			continue
		}
		mediaIDs = append(mediaIDs, model.ID)
	}
	if !slices.Equal(mediaIDs, wantMiniMaxMediaModelIDs) {
		test.Fatalf("preset media models = %v, want %v", mediaIDs, wantMiniMaxMediaModelIDs)
	}
	if !slices.Equal(textIDs, wantMiniMaxTextModelIDs) {
		test.Fatalf("preset text models = %v, want %v", textIDs, wantMiniMaxTextModelIDs)
	}
}

func TestPresetCatalogSiteAndProtocolOrder(test *testing.T) {
	gotSites := make([]presetSite, len(minimaxSites))
	copy(gotSites, minimaxSites)
	wantSites := []presetSite{
		{ID: "cn", Label: "中国大陆", BaseURL: "https://api.minimaxi.com"},
		{ID: "intl", Label: "国际站", BaseURL: "https://api.minimax.io"},
	}
	if !slices.Equal(gotSites, wantSites) {
		test.Fatalf("sites = %#v, want %#v", gotSites, wantSites)
	}
	if !slices.Equal(TextProtocols(), wantTextProtocolIDs) {
		test.Fatalf("protocol order = %v, want %v", TextProtocols(), wantTextProtocolIDs)
	}
	for _, protocol := range wantTextProtocolIDs {
		if !validTextProtocol(protocol) {
			test.Fatalf("protocol %q is not valid", protocol)
		}
	}
	if validTextProtocol("script") {
		test.Fatal("script must not be accepted as a text protocol")
	}

	labelByMode := map[string]string{}
	for _, model := range minimaxPresetModels() {
		for _, mode := range model.Modes {
			labelByMode[mode.ID] = mode.Label
		}
	}
	if got := labelByMode["reference"]; got != "参考生图" {
		test.Fatalf("catalog reference label = %q", got)
	}
	if got := labelByMode["script"]; got != "剧本生成" {
		test.Fatalf("catalog script label = %q", got)
	}
}

func TestTextProtocolsReturnsAClone(test *testing.T) {
	first := TextProtocols()
	first[0] = "mutated"
	if got := TextProtocols(); got[0] != ProtocolOpenAIChat {
		test.Fatalf("TextProtocols() retained caller mutation: %v", got)
	}
}

func TestValidatePresetCatalogRejectsInconsistentData(test *testing.T) {
	cases := []struct {
		name   string
		mutate func(*presetCatalog)
	}{
		{
			name: "preset id",
			mutate: func(catalog *presetCatalog) {
				catalog.Preset.ID = "other"
			},
		},
		{
			name: "missing catalog label",
			mutate: func(catalog *presetCatalog) {
				delete(catalog.Preset.InputModes.CatalogLabels, "reference")
			},
		},
		{
			name: "extra catalog label",
			mutate: func(catalog *presetCatalog) {
				catalog.Preset.InputModes.CatalogLabels["unused"] = "未使用"
			},
		},
		{
			name: "library script label",
			mutate: func(catalog *presetCatalog) {
				catalog.Preset.InputModes.LibraryLabels["script"] = "剧本生成"
			},
		},
		{
			name: "protocol order",
			mutate: func(catalog *presetCatalog) {
				catalog.Preset.TextProtocols[0], catalog.Preset.TextProtocols[1] =
					catalog.Preset.TextProtocols[1], catalog.Preset.TextProtocols[0]
			},
		},
		{
			name: "duplicate site",
			mutate: func(catalog *presetCatalog) {
				catalog.Preset.Sites = append(catalog.Preset.Sites, catalog.Preset.Sites[0])
			},
		},
	}
	for _, current := range cases {
		current := current
		test.Run(current.name, func(test *testing.T) {
			catalog, err := parsePresetCatalog(presetCatalogData)
			if err != nil {
				test.Fatal(err)
			}
			current.mutate(&catalog)
			if err := validatePresetCatalog(catalog); err == nil {
				test.Fatal("invalid preset catalog was accepted")
			}
		})
	}
}

func TestMiniMaxMediaDriverManifestRejectsMismatches(test *testing.T) {
	drivers := miniMaxMediaDriverRegistrations()
	if err := validateMiniMaxMediaDriverRegistrations(drivers); err != nil {
		test.Fatalf("valid manifest: %v", err)
	}

	missing := slices.Delete(slices.Clone(drivers), 0, 1)
	if err := validateMiniMaxMediaDriverRegistrations(missing); err == nil ||
		!strings.Contains(err.Error(), "missing=[image-01]") {
		test.Fatalf("missing manifest error = %v", err)
	}

	extra := append(slices.Clone(drivers), mediaDriverRegistration{"extra-model", miniMaxTTSDriver{}})
	if err := validateMiniMaxMediaDriverRegistrations(extra); err == nil ||
		!strings.Contains(err.Error(), "extra=[extra-model]") {
		test.Fatalf("extra manifest error = %v", err)
	}

	duplicate := append(slices.Clone(drivers), drivers[0])
	if err := validateMiniMaxMediaDriverRegistrations(duplicate); err == nil ||
		!strings.Contains(err.Error(), `duplicate MiniMax media driver "image-01"`) {
		test.Fatalf("duplicate manifest error = %v", err)
	}
}
