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
		"speech-2.8-turbo", "speech-2.8-hd", "speech-2.6-turbo", "speech-2.6-hd", "speech-02-turbo", "speech-02-hd",
		"music-3.0", "music-2.6", "music-2.5", "music-2.0",
	}
	wantTextProtocolIDs = []string{"openai_chat", "openai_responses", "anthropic_messages", "google_gemini"}
)

func TestPresetCatalogExportsAndOrdering(t *testing.T) {
	t.Parallel()
	if !slices.Equal(MiniMaxMediaModelIDs(), wantMiniMaxMediaModelIDs) || !slices.Equal(TextProtocols(), wantTextProtocolIDs) {
		t.Fatalf("exports mismatch: media=%v protos=%v", MiniMaxMediaModelIDs(), TextProtocols())
	}
	// TextProtocols 必须返回拷贝，调用方修改不得污染内部切片
	mutated := TextProtocols()
	mutated[0] = "mutated"
	if TextProtocols()[0] != "openai_chat" {
		t.Fatalf("TextProtocols() retained caller mutation: %v", TextProtocols())
	}

	var mediaIDs, textIDs []string
	labelByMode := map[string]string{}
	for _, model := range minimaxPresetModels() {
		if model.Kind == NodeKindText {
			textIDs = append(textIDs, model.ID)
		} else {
			mediaIDs = append(mediaIDs, model.ID)
		}
		for _, mode := range model.Modes {
			labelByMode[mode.ID] = mode.Label
		}
	}
	wantSites := []presetSite{
		{ID: "cn", Label: "中国大陆", BaseURL: "https://api.minimaxi.com"},
		{ID: "intl", Label: "国际站", BaseURL: "https://api.minimax.io"},
	}
	if !slices.Equal(mediaIDs, wantMiniMaxMediaModelIDs) || !slices.Equal(textIDs, []string{"MiniMax-M3.1-Flash", "MiniMax-M3"}) || !slices.Equal(minimaxSites, wantSites) {
		t.Fatalf("models/sites mismatch: media=%v text=%v sites=%#v", mediaIDs, textIDs, minimaxSites)
	}
	for _, p := range wantTextProtocolIDs {
		if !validTextProtocol(p) {
			t.Fatalf("protocol %q invalid", p)
		}
	}
	if validTextProtocol("script") || labelByMode["reference"] != "参考生图" || labelByMode["script"] != "剧本生成" {
		t.Fatalf("unexpected protocol/labels: %#v", labelByMode)
	}
}

func TestValidatePresetCatalogAndManifest(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name   string
		mutate func(*presetCatalog)
	}{
		{"preset id", func(c *presetCatalog) { c.Preset.ID = "other" }},
		{"missing catalog label", func(c *presetCatalog) { delete(c.Preset.InputModes.CatalogLabels, "reference") }},
		{"extra catalog label", func(c *presetCatalog) { c.Preset.InputModes.CatalogLabels["unused"] = "未使用" }},
		{"library script label", func(c *presetCatalog) { c.Preset.InputModes.LibraryLabels["script"] = "剧本生成" }},
		{"protocol order", func(c *presetCatalog) {
			c.Preset.TextProtocols[0], c.Preset.TextProtocols[1] = c.Preset.TextProtocols[1], c.Preset.TextProtocols[0]
		}},
		{"duplicate site", func(c *presetCatalog) { c.Preset.Sites = append(c.Preset.Sites, c.Preset.Sites[0]) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			cat, err := parsePresetCatalog(presetCatalogData)
			mustOK(t, err)
			tc.mutate(&cat)
			if err := validatePresetCatalog(cat); err == nil {
				t.Fatal("invalid preset catalog was accepted")
			}
		})
	}

	drivers := miniMaxMediaDriverRegistrations()
	mustOK(t, validateMiniMaxMediaDriverRegistrations(drivers))
	for _, tc := range []struct {
		name    string
		list    []mediaDriverRegistration
		wantSub string
	}{
		{"missing", slices.Delete(slices.Clone(drivers), 0, 1), "missing=[image-01]"},
		{"extra", append(slices.Clone(drivers), mediaDriverRegistration{"extra-model", miniMaxTTSDriver{}}), "extra=[extra-model]"},
		{"duplicate", append(slices.Clone(drivers), drivers[0]), `duplicate MiniMax media driver "image-01"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if err := validateMiniMaxMediaDriverRegistrations(tc.list); err == nil || !strings.Contains(err.Error(), tc.wantSub) {
				t.Fatalf("manifest error = %v, want %q", err, tc.wantSub)
			}
		})
	}
}
