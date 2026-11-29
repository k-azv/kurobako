package asset_test

import (
	"context"
	"fmt"
	"path/filepath"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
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

func TestGetAssetSummariesBatchesLargeIDSet(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "summaries.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	if err := store.Migrate(ctx, asset.Migrations()...); err != nil {
		test.Fatal(err)
	}
	count := platform.IDBatchSize + 1
	statements := make([]sqlite.Statement, 0, count)
	ids := make([]string, 0, count)
	for index := 0; index < count; index++ {
		id := fmt.Sprintf("asset-%03d", index)
		ids = append(ids, id)
		statements = append(statements, sqlite.Statement{
			SQL: `INSERT INTO project_assets(
				id,project_id,kind,text_body,name,created_at
			) VALUES(?,?,'text','',?,1)`,
			Args: []any{id, "project", id},
		})
	}
	if _, err := store.Transaction(ctx, statements); err != nil {
		test.Fatal(err)
	}
	summaries, err := asset.New(store, nil, nil).GetAssetSummaries(ctx, ids)
	if err != nil {
		test.Fatal(err)
	}
	if len(summaries) != count {
		test.Fatalf("summary count = %d, want %d", len(summaries), count)
	}
	for _, id := range ids {
		summary, ok := summaries[id]
		if !ok || summary.ProjectID != "project" || summary.Kind != "text" {
			test.Fatalf("summary %s = %#v", id, summary)
		}
	}
}
