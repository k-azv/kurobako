package node_test

import (
	"context"
	"errors"
	"testing"

	"github.com/k-azv/kurobako/internal/node"
)

func TestRestoreNodeContentCapturedTextBodyBaseline(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, assets, _, nodes, _ := newTestNodeStore(t)
	assets.RegisterUsageChecker(nodes)

	target, err := nodes.CreateNode(ctx, "project", "text")
	if err != nil {
		t.Fatal(err)
	}
	emptyAsset, err := assets.CreateText(ctx, "project", "")
	if err != nil {
		t.Fatal(err)
	}
	replacement, err := assets.CreateText(ctx, "project", "替换正文")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := nodes.SetNodeContent(ctx, target.ID, emptyAsset.ID); err != nil {
		t.Fatal(err)
	}

	after, before, err := nodes.RestoreNodeContentCaptured(ctx, target.ID, node.NodeContentRestore{
		AssetID:                   replacement.ID,
		TypeLocked:                true,
		CheckExpectedCurrent:      true,
		ExpectedAssetID:           emptyAsset.ID,
		ExpectedSelectedVersionID: "",
		CheckExpectedTextBody:     true,
		ExpectedTextBody:          "",
	})
	if err != nil {
		t.Fatal(err)
	}
	if before.AssetID != emptyAsset.ID || before.TextBody != "" ||
		after.CurrentAssetID != replacement.ID || after.TextBody != "替换正文" {
		t.Fatalf("captured restore after=%#v before=%#v", after, before)
	}

	updated, err := nodes.UpdateTextNodeBody(ctx, target.ID, "异步生成正文")
	if err != nil {
		t.Fatal(err)
	}
	if updated.CurrentAssetID != replacement.ID || updated.TextBody != "异步生成正文" {
		t.Fatalf("in-place update = %#v", updated)
	}
	if _, _, err := nodes.RestoreNodeContentCaptured(ctx, target.ID, node.NodeContentRestore{
		AssetID:                   emptyAsset.ID,
		TypeLocked:                true,
		CheckExpectedCurrent:      true,
		ExpectedAssetID:           replacement.ID,
		ExpectedSelectedVersionID: "",
		CheckExpectedTextBody:     true,
		ExpectedTextBody:          "替换正文",
	}); !errors.Is(err, node.ErrUndoTargetChanged) {
		t.Fatalf("stale text body guard err = %v, want ErrUndoTargetChanged", err)
	}
	current, err := nodes.GetNode(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if current.CurrentAssetID != replacement.ID || current.TextBody != "异步生成正文" {
		t.Fatalf("guarded node = %#v", current)
	}
}

func TestRestoreTextNodeBodyCapturedGuardsAndCoWFork(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("in_place_copy_on_write_forks_exclusive_asset", func(t *testing.T) {
		t.Parallel()
		_, assets, _, nodes, _ := newTestNodeStore(t)
		assets.RegisterUsageChecker(nodes)

		target, err := nodes.CreateNode(ctx, "project", "text")
		if err != nil {
			t.Fatal(err)
		}
		holder, err := nodes.CreateNode(ctx, "project", "text")
		if err != nil {
			t.Fatal(err)
		}
		updated, err := nodes.UpdateTextNodeBody(ctx, target.ID, "改后")
		if err != nil {
			t.Fatal(err)
		}
		sharedAssetID := updated.CurrentAssetID
		if _, err := nodes.SetNodeContent(ctx, holder.ID, sharedAssetID); err != nil {
			t.Fatal(err)
		}

		after, before, cowForked, err := nodes.RestoreTextNodeBodyCaptured(ctx, target.ID, node.TextBodyRestore{
			PrevAssetID:               sharedAssetID,
			PrevSelectedVersionID:     "",
			PrevTypeLocked:            true,
			PrevTextBody:              "改前",
			CheckExpectedCurrent:      true,
			ExpectedAssetID:           sharedAssetID,
			ExpectedSelectedVersionID: "",
			ExpectedTextBody:          "改后",
		})
		if err != nil {
			t.Fatal(err)
		}
		if !cowForked || before.AssetID != sharedAssetID || before.TextBody != "改后" ||
			after.CurrentAssetID == sharedAssetID || after.TextBody != "改前" {
			t.Fatalf("cow restore cowForked=%v after=%#v before=%#v", cowForked, after, before)
		}
		sharedAsset, err := assets.GetAsset(ctx, sharedAssetID)
		if err != nil {
			t.Fatal(err)
		}
		held, err := nodes.GetNode(ctx, holder.ID)
		if err != nil {
			t.Fatal(err)
		}
		if sharedAsset.TextBody != "改后" || held.CurrentAssetID != sharedAssetID || held.TextBody != "改后" {
			t.Fatalf("shared asset mutated: asset=%#v holder=%#v", sharedAsset, held)
		}
	})

	t.Run("pointer_switch_requires_target_asset_body", func(t *testing.T) {
		t.Parallel()
		_, assets, _, nodes, _ := newTestNodeStore(t)
		assets.RegisterUsageChecker(nodes)

		target, err := nodes.CreateNode(ctx, "project", "text")
		if err != nil {
			t.Fatal(err)
		}
		oldAsset, err := assets.CreateText(ctx, "project", "旧稿")
		if err != nil {
			t.Fatal(err)
		}
		currentAsset, err := assets.CreateText(ctx, "project", "当前稿")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := nodes.SetNodeContent(ctx, target.ID, currentAsset.ID); err != nil {
			t.Fatal(err)
		}

		if _, _, _, err := nodes.RestoreTextNodeBodyCaptured(ctx, target.ID, node.TextBodyRestore{
			PrevAssetID:               oldAsset.ID,
			PrevSelectedVersionID:     "",
			PrevTypeLocked:            true,
			PrevTextBody:              "期望旧稿",
			CheckExpectedCurrent:      true,
			ExpectedAssetID:           currentAsset.ID,
			ExpectedSelectedVersionID: "",
			ExpectedTextBody:          "当前稿",
		}); !errors.Is(err, node.ErrUndoTargetChanged) {
			t.Fatalf("target asset body guard err = %v, want ErrUndoTargetChanged", err)
		}
		guarded, err := nodes.GetNode(ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		if guarded.CurrentAssetID != currentAsset.ID || guarded.TextBody != "当前稿" {
			t.Fatalf("guarded node = %#v", guarded)
		}

		after, before, cowForked, err := nodes.RestoreTextNodeBodyCaptured(ctx, target.ID, node.TextBodyRestore{
			PrevAssetID:               oldAsset.ID,
			PrevSelectedVersionID:     "",
			PrevTypeLocked:            true,
			PrevTextBody:              "旧稿",
			CheckExpectedCurrent:      true,
			ExpectedAssetID:           currentAsset.ID,
			ExpectedSelectedVersionID: "",
			ExpectedTextBody:          "当前稿",
		})
		if err != nil {
			t.Fatal(err)
		}
		if cowForked || before.AssetID != currentAsset.ID || before.TextBody != "当前稿" ||
			after.CurrentAssetID != oldAsset.ID || after.TextBody != "旧稿" || !after.TypeLocked {
			t.Fatalf("pointer restore cowForked=%v after=%#v before=%#v", cowForked, after, before)
		}
	})
}
