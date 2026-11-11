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
