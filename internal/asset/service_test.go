package asset_test

import (
	"context"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
	"path/filepath"
	"testing"
)

func TestTextAssets(test *testing.T) {
	ctx := context.Background()
	store, operationErr := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "test.db"))
	if operationErr != nil {
		test.Fatal(operationErr)
	}
	defer store.Close()
	if operationErr = store.Migrate(ctx, asset.Migrations()...); operationErr != nil {
		test.Fatal(operationErr)
	}
	media, operationErr := platform.NewMediaServer(test.TempDir())
	if operationErr != nil {
		test.Fatal(operationErr)
	}
	defer media.Close()
	assetRecord := asset.New(store, platform.NewChanges(), media)
	value, operationErr := assetRecord.CreateText(ctx, "p", "正文")
	if operationErr != nil {
		test.Fatal(operationErr)
	}
	got, operationErr := assetRecord.GetAsset(ctx, value.ID)
	if operationErr != nil || got.TextBody != "正文" {
		test.Fatal(got, operationErr)
	}
	list, operationErr := assetRecord.ListProjectAssets(ctx, "p")
	if operationErr != nil || len(list) != 0 {
		test.Fatal(list, operationErr)
	}
	if operationErr = assetRecord.DeleteAsset(ctx, value.ID); operationErr != nil {
		test.Fatal(operationErr)
	}
}
