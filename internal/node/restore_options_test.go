package node_test

import (
	"context"
	"errors"
	"testing"

	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

func deleteSelectionPlanForTest(t *testing.T, ctx context.Context, store *platform.Store, nodes *node.Service, ids ...string) node.DeleteNodesResult {
	t.Helper()
	plan, err := nodes.DeleteSelectionStatements(ctx, ids, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Transaction(ctx, plan.Statements); err != nil {
		t.Fatal(err)
	}
	return plan
}

func TestRestoreNodesStatementsRequirePrimaryAsset(t *testing.T) {
	t.Parallel()

	t.Run("rejects_deleted_text_primary_asset", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		store, assets, _, nodes, _ := newTestNodeStore(t)
		created, err := nodes.CreateNodeForTest(ctx, "project", "text")
		if err != nil {
			t.Fatal(err)
		}
		updated, err := nodes.UpdateTextNodeBody(ctx, created.ID, "剧本文本")
		if err != nil {
			t.Fatal(err)
		}
		plan := deleteSelectionPlanForTest(t, ctx, store, nodes, created.ID)
		if result, err := assets.DeleteProjectAsset(ctx, updated.CurrentAssetID, nil, false); err != nil || !result.Deleted {
			t.Fatalf("delete text asset = %#v, err=%v", result, err)
		}

		statements, result, err := nodes.RestoreNodesStatements(
			ctx, "project", plan.DeletedNodes, nil, node.RestoreNodesOptions{RequirePrimaryAsset: true},
		)
		if !errors.Is(err, node.ErrRestoreMediaDeleted) {
			t.Fatalf("restore deleted text primary = %v, want ErrRestoreMediaDeleted", err)
		}
		if len(statements) != 0 || len(result.RestoredNodeIDs) != 0 {
			t.Fatalf("restore returned statements=%d nodes=%v", len(statements), result.RestoredNodeIDs)
		}
		if _, err := nodes.GetNode(ctx, created.ID); err == nil {
			t.Fatal("node existed after rejected restore")
		}
	})

	t.Run("rejects_deleted_media_primary_asset", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		store, assets, _, nodes, _ := newTestNodeStore(t)
		created, err := nodes.CreateNodeForTest(ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		primary := importTestImage(t, assets, "project", "primary.png", 4, 3)
		if _, err := nodes.FillEmptyNodeFromAsset(ctx, created.ID, primary.ID); err != nil {
			t.Fatal(err)
		}
		plan := deleteSelectionPlanForTest(t, ctx, store, nodes, created.ID)
		if result, err := assets.DeleteProjectAsset(ctx, primary.ID, nil, false); err != nil || !result.Deleted {
			t.Fatalf("delete primary asset = %#v, err=%v", result, err)
		}

		statements, result, err := nodes.RestoreNodesStatements(
			ctx, "project", plan.DeletedNodes, nil, node.RestoreNodesOptions{RequirePrimaryAsset: true},
		)
		if !errors.Is(err, node.ErrRestoreMediaDeleted) {
			t.Fatalf("restore deleted media primary = %v, want ErrRestoreMediaDeleted", err)
		}
		if len(statements) != 0 || len(result.RestoredNodeIDs) != 0 {
			t.Fatalf("restore returned statements=%d nodes=%v", len(statements), result.RestoredNodeIDs)
		}
	})

	t.Run("restores_empty_primary_when_secondary_asset_missing", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		store, assets, _, nodes, _ := newTestNodeStore(t)
		created, err := nodes.CreateNodeForTest(ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		secondary := importTestImage(t, assets, "project", "secondary.png", 4, 3)
		if err := nodes.SetConfigAsset(ctx, created.ID, "reference", secondary.ID); err != nil {
			t.Fatal(err)
		}
		plan := deleteSelectionPlanForTest(t, ctx, store, nodes, created.ID)
		if result, err := assets.DeleteProjectAsset(ctx, secondary.ID, nil, false); err != nil || !result.Deleted {
			t.Fatalf("delete secondary asset = %#v, err=%v", result, err)
		}

		statements, result, err := nodes.RestoreNodesStatements(
			ctx, "project", plan.DeletedNodes, nil, node.RestoreNodesOptions{RequirePrimaryAsset: true},
		)
		if err != nil {
			t.Fatal(err)
		}
		if len(result.RestoredNodeIDs) != 1 || result.RestoredNodeIDs[0] != created.ID || result.SkippedAssetCount != 1 {
			t.Fatalf("restore result = %#v", result)
		}
		if _, err := store.Transaction(ctx, statements); err != nil {
			t.Fatal(err)
		}
		restored, err := nodes.GetNodeConfig(ctx, created.ID)
		if err != nil {
			t.Fatal(err)
		}
		if len(restored.References) != 0 {
			t.Fatalf("restored references = %#v", restored.References)
		}
	})
}
