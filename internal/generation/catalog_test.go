package generation_test

import (
	"context"
	"encoding/json"
	"github.com/k-azv/kurobako/internal/generation"
	"maps"
	"slices"
	"strings"
	"testing"
)

func TestCatalogCompatibility(test *testing.T) {
	catalog := generation.New()
	models, err := catalog.ListModels(context.Background(), "video")
	if err != nil || len(models) < 2 {
		test.Fatal(models, err)
	}
	warnings, err := catalog.CheckCompatibility(context.Background(), "demo-video", "text-to-video", []generation.Input{{Kind: "image", Role: "first_frame"}}, map[string]string{"duration": "999"})
	if err != nil || len(warnings) != 2 {
		test.Fatal(warnings, err)
	}
}

func TestCatalogProvidesTextModels(test *testing.T) {
	catalog := generation.New()
	models, err := catalog.ListModels(context.Background(), "text")
	if err != nil || len(models) != 1 {
		test.Fatal(models, err)
	}
	model := models[0]
	if model.ID != "demo-text" || model.Label != "演示文本配置" || len(model.Modes) != 1 {
		test.Fatalf("text model = %#v", model)
	}
	mode := model.Modes[0]
	if mode.ID != "script" || mode.Label != "剧本生成" {
		test.Fatalf("text mode = %#v", mode)
	}
	roles := mode.Roles["reference"]
	if len(roles) != 2 || roles[0] != "text" || roles[1] != "image" {
		test.Fatalf("text reference roles = %#v", roles)
	}
}

func TestCatalogDeclaresInputModeLimits(test *testing.T) {
	catalog := generation.New()
	expected := []struct {
		modelID string
		modeID  string
		limits  map[string]int
	}{
		{"demo-text", "script", map[string]int{"image": 5}},
		{"demo-video", "text-to-video", map[string]int{}},
		{"demo-video", "first-frame", map[string]int{"image": 1}},
		{"demo-video", "first-last-frame", map[string]int{"image": 2}},
		{"demo-video", "omni-reference", map[string]int{"image": 10, "video": 5, "audio": 5}},
		{"demo-video-text", "text-to-video", map[string]int{}},
		{"demo-audio", "tts", map[string]int{}},
		{"demo-image", "reference", map[string]int{"image": 10}},
	}
	for _, want := range expected {
		model, err := catalog.GetModelCapabilities(context.Background(), want.modelID)
		if err != nil {
			test.Fatal(err)
		}
		mode, ok := findMode(model, want.modeID)
		if !ok {
			test.Fatalf("%s missing mode %s", want.modelID, want.modeID)
		}
		if mode.Limits == nil || !maps.Equal(mode.Limits, want.limits) {
			test.Fatalf("%s/%s limits = %#v, want %#v", want.modelID, want.modeID, mode.Limits, want.limits)
		}
	}

	for _, kind := range []string{"text", "image", "video", "audio"} {
		models, err := catalog.ListModels(context.Background(), kind)
		if err != nil {
			test.Fatal(err)
		}
		encoded, err := json.Marshal(models)
		if err != nil {
			test.Fatal(err)
		}
		if strings.Contains(string(encoded), `"limits":null`) {
			test.Fatalf("%s models marshal null limits: %s", kind, encoded)
		}
	}
}

func TestCatalogProvidesOmniReferenceMode(test *testing.T) {
	model, err := generation.New().GetModelCapabilities(context.Background(), "demo-video")
	if err != nil {
		test.Fatal(err)
	}
	if len(model.Modes) == 0 || model.Modes[0].ID != "text-to-video" {
		test.Fatalf("default video mode = %#v", model.Modes)
	}
	mode, ok := findMode(model, "omni-reference")
	if !ok {
		test.Fatal("demo-video missing omni-reference mode")
	}
	if mode.Label != "全能参考" {
		test.Fatalf("omni-reference label = %q", mode.Label)
	}
	if roles := mode.Roles["reference"]; !slices.Equal(roles, []string{"text", "image", "video", "audio"}) {
		test.Fatalf("omni-reference roles = %#v", mode.Roles)
	}
	if !maps.Equal(mode.Limits, map[string]int{"image": 10, "video": 5, "audio": 5}) {
		test.Fatalf("omni-reference limits = %#v", mode.Limits)
	}
}

func findMode(model generation.ModelCapabilities, modeID string) (generation.InputMode, bool) {
	for _, mode := range model.Modes {
		if mode.ID == modeID {
			return mode, true
		}
	}
	return generation.InputMode{}, false
}
