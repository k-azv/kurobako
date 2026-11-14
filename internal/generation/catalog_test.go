package generation_test

import (
	"context"
	"github.com/k-azv/kurobako/internal/generation"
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
