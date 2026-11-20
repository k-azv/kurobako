package node_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/k-azv/kurobako/internal/node"
)

func TestSetNodeContentFromBlobReusesBlobAcrossProjectsAndRejectsNonEmpty(test *testing.T) {
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStore(test)
	sourcePath := filepath.Join(test.TempDir(), "source.png")
	if err := os.WriteFile(sourcePath, testPNG(test, 7, 5), 0o600); err != nil {
		test.Fatal(err)
	}
	source, err := assets.ImportImageFile(ctx, "source-project", sourcePath)
	if err != nil {
		test.Fatal(err)
	}
	target, err := nodes.CreateNode(ctx, "target-project", "image")
	if err != nil {
		test.Fatal(err)
	}
	filled, err := nodes.SetNodeContentFromBlob(ctx, target.ID, source.BlobID, "复用图片", true)
	if err != nil {
		test.Fatal(err)
	}
	if filled.CurrentAssetID == "" || filled.Media == nil || filled.Media.Width != 7 || filled.Media.Height != 5 {
		test.Fatalf("filled node = %#v", filled)
	}
	reused, err := assets.GetAsset(ctx, filled.CurrentAssetID)
	if err != nil {
		test.Fatal(err)
	}
	if reused.ProjectID != "target-project" || reused.BlobID != source.BlobID || reused.RelativePath != source.RelativePath {
		test.Fatalf("reused asset = %#v, source = %#v", reused, source)
	}
	rows, err := store.Query(ctx, "SELECT COUNT(*) FROM blobs")
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0].(int64) != 1 {
		test.Fatalf("blob rows = %#v", rows.Values)
	}
	if _, err := nodes.SetNodeContentFromBlob(ctx, target.ID, source.BlobID, "覆盖", true); !errors.Is(err, node.ErrNodeNotEmpty) {
		test.Fatalf("non-empty replacement = %v", err)
	}
	current, err := nodes.GetNode(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if current.CurrentAssetID != filled.CurrentAssetID {
		test.Fatalf("non-empty node changed to %q", current.CurrentAssetID)
	}
}

func TestConcurrentBlobPlacementAllowsOneWriter(test *testing.T) {
	ctx := context.Background()
	_, assets, _, nodes, _ := newTestNodeStore(test)
	blobIDs := make([]string, 2)
	for index := range blobIDs {
		path := filepath.Join(test.TempDir(), "concurrent-"+string(rune('a'+index))+".png")
		if err := os.WriteFile(path, testPNG(test, 4+index, 3), 0o600); err != nil {
			test.Fatal(err)
		}
		record, err := assets.ImportImageFile(ctx, "source-project", path)
		if err != nil {
			test.Fatal(err)
		}
		blobIDs[index] = record.BlobID
	}
	target, err := nodes.CreateNode(ctx, "target-project", "image")
	if err != nil {
		test.Fatal(err)
	}
	start := make(chan struct{})
	results := make(chan error, len(blobIDs))
	var wait sync.WaitGroup
	for _, blobID := range blobIDs {
		wait.Add(1)
		go func(blobID string) {
			defer wait.Done()
			<-start
			_, err := nodes.SetNodeContentFromBlob(ctx, target.ID, blobID, "并发投放", true)
			results <- err
		}(blobID)
	}
	close(start)
	wait.Wait()
	close(results)
	successes := 0
	conflicts := 0
	for err := range results {
		switch {
		case err == nil:
			successes++
		case errors.Is(err, node.ErrNodeNotEmpty):
			conflicts++
		default:
			test.Fatalf("concurrent placement = %v", err)
		}
	}
	if successes != 1 || conflicts != 1 {
		test.Fatalf("concurrent placements = %d successes, %d conflicts", successes, conflicts)
	}
}

func TestFillEmptyTextNodeRejectsExistingContent(test *testing.T) {
	ctx := context.Background()
	_, assets, _, nodes, _ := newTestNodeStore(test)
	target, err := nodes.CreateNode(ctx, "text-project", "text")
	if err != nil {
		test.Fatal(err)
	}
	filled, err := nodes.FillEmptyTextNode(ctx, target.ID, "第一版正文")
	if err != nil {
		test.Fatal(err)
	}
	if filled.TextBody != "第一版正文" || filled.CurrentAssetID == "" || !filled.TypeLocked {
		test.Fatalf("filled text node = %#v", filled)
	}
	assetRecord, err := assets.GetAsset(ctx, filled.CurrentAssetID)
	if err != nil {
		test.Fatal(err)
	}
	if assetRecord.Kind != "text" || assetRecord.ProjectID != "text-project" || assetRecord.TextBody != "第一版正文" {
		test.Fatalf("text asset = %#v", assetRecord)
	}
	if _, err := nodes.FillEmptyTextNode(ctx, target.ID, "不应覆盖"); !errors.Is(err, node.ErrNodeNotEmpty) {
		test.Fatalf("non-empty text fill = %v", err)
	}
	current, err := nodes.GetNode(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if current.TextBody != "第一版正文" || current.CurrentAssetID != filled.CurrentAssetID {
		test.Fatalf("non-empty text node changed to %#v", current)
	}
	mediaNode, err := nodes.CreateNode(ctx, "text-project", "image")
	if err != nil {
		test.Fatal(err)
	}
	if _, err := nodes.FillEmptyTextNode(ctx, mediaNode.ID, "错误类型"); err == nil {
		test.Fatal("text fill accepted a media node")
	}
}

func TestAddDraftBlobReferenceStoresMediaAndRejectsStaleRevision(test *testing.T) {
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStore(test)
	sourcePath := filepath.Join(test.TempDir(), "draft-source.png")
	if err := os.WriteFile(sourcePath, testPNG(test, 9, 6), 0o600); err != nil {
		test.Fatal(err)
	}
	source, err := assets.ImportImageFile(ctx, "source-project", sourcePath)
	if err != nil {
		test.Fatal(err)
	}
	target, err := nodes.CreateNode(ctx, "target-project", "video")
	if err != nil {
		test.Fatal(err)
	}
	added, err := nodes.AddDraftBlobReference(ctx, target.ID, 0, source.BlobID, "参考图", "")
	if err != nil {
		test.Fatal(err)
	}
	if added.Revision != 1 || len(added.References) != 1 {
		test.Fatalf("added draft = %#v", added)
	}
	slot := added.References[0]
	if slot.Kind != "independent_asset" || slot.Role != "reference" || slot.AssetID == "" ||
		slot.Media == nil || slot.Media.Width != 9 || slot.Media.Height != 6 {
		test.Fatalf("added reference = %#v", slot)
	}
	assetRecord, err := assets.GetAsset(ctx, slot.AssetID)
	if err != nil {
		test.Fatal(err)
	}
	if assetRecord.ProjectID != "target-project" || assetRecord.BlobID != source.BlobID {
		test.Fatalf("draft asset = %#v", assetRecord)
	}
	usages, err := nodes.AssetUsages(ctx, slot.AssetID)
	if err != nil {
		test.Fatal(err)
	}
	if len(usages) != 1 || usages[0].NodeID != target.ID || usages[0].Kind != "node_draft" {
		test.Fatalf("draft asset usages = %#v", usages)
	}
	reused, err := nodes.AddDraftBlobReference(ctx, target.ID, 1, source.BlobID, "同一图片", "last_frame")
	if err != nil {
		test.Fatal(err)
	}
	if reused.Revision != 2 || len(reused.References) != 2 || reused.References[1].AssetID != slot.AssetID {
		test.Fatalf("reused draft reference = %#v", reused)
	}
	rows, err := store.Query(ctx, "SELECT COUNT(*) FROM project_assets WHERE project_id='target-project' AND blob_id=?", source.BlobID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0].(int64) != 1 {
		test.Fatalf("reused blob registered duplicate assets = %#v", rows.Values)
	}

	secondPath := filepath.Join(test.TempDir(), "stale.png")
	if err := os.WriteFile(secondPath, testPNG(test, 3, 3), 0o600); err != nil {
		test.Fatal(err)
	}
	second, err := assets.ImportImageFile(ctx, "source-project", secondPath)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := nodes.AddDraftBlobReference(ctx, target.ID, 0, second.BlobID, "过期", "reference"); !errors.Is(err, node.ErrDraftRevisionConflict) {
		test.Fatalf("stale draft reference = %v", err)
	}
	rows, err = store.Query(ctx, "SELECT COUNT(*) FROM project_assets WHERE project_id='target-project' AND blob_id=?", second.BlobID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0].(int64) != 0 {
		test.Fatalf("stale write left an asset = %#v", rows.Values)
	}
	current, err := nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if current.Revision != 2 || len(current.References) != 2 || current.References[0].AssetID != slot.AssetID {
		test.Fatalf("draft after stale write = %#v", current)
	}
}
