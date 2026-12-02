package node_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
)

func attachTestLibraryItems(nodes *node.Service, items map[string]node.LibraryItemMedia, scopeErr error) {
	nodes.AttachLibraryItems(libraryItemReaderFunc(func(_ context.Context, id, targetProjectID string) (node.LibraryItemMedia, error) {
		item, ok := items[id]
		if !ok {
			return node.LibraryItemMedia{}, errors.New("library item not found")
		}
		if item.Scope == "project" && item.ProjectID != targetProjectID {
			return node.LibraryItemMedia{}, scopeErr
		}
		return item, nil
	}))
}

func TestTextBodyWritersKeepDistinctErrorPriorityAndResult(test *testing.T) {
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStore(test)
	insertLockingTask := func(taskID, nodeID, kind string) {
		test.Helper()
		if _, err := store.Transaction(ctx, []sqlite.Statement{{
			SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
				created_at,updated_at
			) VALUES(?,?,?,?,'queued','provider','model','mode',1,1)`,
			Args: []any{taskID, "project", nodeID, kind},
		}}); err != nil {
			test.Fatal(err)
		}
	}
	assertZeroNode := func(label string, value node.Node) {
		test.Helper()
		if !reflect.DeepEqual(value, node.Node{}) {
			test.Fatalf("%s returned %#v", label, value)
		}
	}

	lockedText, err := nodes.CreateNode(ctx, "project", "text")
	if err != nil {
		test.Fatal(err)
	}
	insertLockingTask("locked-text-task", lockedText.ID, "text")
	rejected, err := nodes.UpdateTextNodeBody(ctx, lockedText.ID, "不应写入")
	if !errors.Is(err, generation.ErrNodeLocked) {
		test.Fatalf("locked text update = %v, want ErrNodeLocked", err)
	}
	assertZeroNode("locked text update", rejected)

	imagePath := filepath.Join(test.TempDir(), "content.png")
	if err := os.WriteFile(imagePath, testPNG(test, 2, 2), 0o600); err != nil {
		test.Fatal(err)
	}
	imageAsset, err := assets.ImportImageFile(ctx, "project", imagePath)
	if err != nil {
		test.Fatal(err)
	}
	imageNode, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	if _, err := nodes.SetNodeContent(ctx, imageNode.ID, imageAsset.ID); err != nil {
		test.Fatal(err)
	}
	view, err := nodes.UpdateTextNodeBody(ctx, imageNode.ID, "正文")
	if err == nil || err.Error() != "node: expected text" {
		test.Fatalf("non-text update = %v, want %q", err, "node: expected text")
	}
	if view.ID != imageNode.ID || view.ProjectID != "project" ||
		view.Type != "image" || view.CurrentAssetID != imageAsset.ID {
		test.Fatalf("non-text update view = %#v", view)
	}

	lockedImage, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	insertLockingTask("locked-image-task", lockedImage.ID, "image")
	filled, err := nodes.FillEmptyTextNode(ctx, lockedImage.ID, "正文")
	if !errors.Is(err, generation.ErrNodeLocked) {
		test.Fatalf("locked image fill = %v, want ErrNodeLocked", err)
	}
	assertZeroNode("locked image fill", filled)

	filled, err = nodes.FillEmptyTextNode(ctx, imageNode.ID, "正文")
	if err == nil || err.Error() != "node: 只能填充文本节点" {
		test.Fatalf("non-text fill = %v, want %q", err, "node: 只能填充文本节点")
	}
	assertZeroNode("non-text fill", filled)

	textNode, err := nodes.CreateNode(ctx, "project", "text")
	if err != nil {
		test.Fatal(err)
	}
	if _, err := nodes.FillEmptyTextNode(ctx, textNode.ID, "既有正文"); err != nil {
		test.Fatal(err)
	}
	filled, err = nodes.FillEmptyTextNode(ctx, textNode.ID, "不应覆盖")
	if !errors.Is(err, node.ErrNodeNotEmpty) {
		test.Fatalf("non-empty fill = %v, want ErrNodeNotEmpty", err)
	}
	assertZeroNode("non-empty fill", filled)
}

func TestFillEmptyNodeFromLibraryItemReusesBlobAndRejectsNonEmpty(test *testing.T) {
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

	// Fail-closed before LibraryItemReader is attached.
	if _, err := nodes.FillEmptyNodeFromLibraryItem(ctx, target.ID, "item-global"); err == nil {
		test.Fatal("FillEmptyNodeFromLibraryItem succeeded without LibraryItemReader")
	}
	if _, _, _, _, err := nodes.PrepareNodeFromLibraryItemStatements(ctx, "target-project", "item-global"); err == nil {
		test.Fatal("PrepareNodeFromLibraryItemStatements succeeded without LibraryItemReader")
	}

	errScopeMismatch := errors.New("library: scope mismatch")
	attachTestLibraryItems(nodes, map[string]node.LibraryItemMedia{
		"item-global": {
			ID: "item-global", Scope: "global", Kind: "image", Name: "复用图片", BlobID: source.BlobID,
		},
		"item-other-project": {
			ID: "item-other-project", Scope: "project", ProjectID: "other-project", Kind: "image", Name: "跨项目禁止", BlobID: source.BlobID,
		},
		"item-text": {
			ID: "item-text", Scope: "global", Kind: "text", Name: "文本条目",
		},
	}, errScopeMismatch)

	if _, err := nodes.FillEmptyNodeFromLibraryItem(ctx, target.ID, "item-other-project"); !errors.Is(err, errScopeMismatch) {
		test.Fatalf("scope mismatch fill = %v, want %v", err, errScopeMismatch)
	}
	if _, err := nodes.FillEmptyNodeFromLibraryItem(ctx, target.ID, "missing"); err == nil {
		test.Fatal("non-library item succeeded")
	}
	if _, err := nodes.FillEmptyNodeFromLibraryItem(ctx, target.ID, "item-text"); err == nil {
		test.Fatal("text library item succeeded on media fill")
	}
	if _, _, _, _, err := nodes.PrepareNodeFromLibraryItemStatements(ctx, "target-project", "item-other-project"); !errors.Is(err, errScopeMismatch) {
		test.Fatalf("scope mismatch prepare = %v, want %v", err, errScopeMismatch)
	}
	if _, _, _, _, err := nodes.PrepareNodeFromLibraryItemStatements(ctx, "target-project", "item-text"); err == nil {
		test.Fatal("text library item succeeded on prepare")
	}

	filled, err := nodes.FillEmptyNodeFromLibraryItem(ctx, target.ID, "item-global")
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
	if _, err := nodes.FillEmptyNodeFromLibraryItem(ctx, target.ID, "item-global"); !errors.Is(err, node.ErrNodeNotEmpty) {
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

func TestConcurrentLibraryPlacementAllowsOneWriter(test *testing.T) {
	ctx := context.Background()
	_, assets, _, nodes, _ := newTestNodeStore(test)
	items := map[string]node.LibraryItemMedia{}
	itemIDs := []string{"concurrent-a", "concurrent-b"}
	for index, itemID := range itemIDs {
		path := filepath.Join(test.TempDir(), itemID+".png")
		if err := os.WriteFile(path, testPNG(test, 4+index, 3), 0o600); err != nil {
			test.Fatal(err)
		}
		record, err := assets.ImportImageFile(ctx, "source-project", path)
		if err != nil {
			test.Fatal(err)
		}
		items[itemID] = node.LibraryItemMedia{
			ID: itemID, Scope: "global", Kind: "image", Name: "并发投放", BlobID: record.BlobID,
		}
	}
	attachTestLibraryItems(nodes, items, errors.New("scope mismatch"))
	target, err := nodes.CreateNode(ctx, "target-project", "image")
	if err != nil {
		test.Fatal(err)
	}
	start := make(chan struct{})
	results := make(chan error, len(itemIDs))
	var wait sync.WaitGroup
	for _, itemID := range itemIDs {
		wait.Add(1)
		go func(itemID string) {
			defer wait.Done()
			<-start
			_, err := nodes.FillEmptyNodeFromLibraryItem(ctx, target.ID, itemID)
			results <- err
		}(itemID)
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

func TestAddDraftLibraryReferenceAuthorizesAndValidatesStaleAndQuotas(test *testing.T) {
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStore(test)

	firstPath := filepath.Join(test.TempDir(), "first.png")
	if err := os.WriteFile(firstPath, testPNG(test, 9, 6), 0o600); err != nil {
		test.Fatal(err)
	}
	firstSource, err := assets.ImportImageFile(ctx, "source-project", firstPath)
	if err != nil {
		test.Fatal(err)
	}
	secondPath := filepath.Join(test.TempDir(), "second.png")
	if err := os.WriteFile(secondPath, testPNG(test, 3, 3), 0o600); err != nil {
		test.Fatal(err)
	}
	secondSource, err := assets.ImportImageFile(ctx, "source-project", secondPath)
	if err != nil {
		test.Fatal(err)
	}

	target, err := nodes.CreateNode(ctx, "target-project", "video")
	if err != nil {
		test.Fatal(err)
	}

	// Fail-closed before LibraryItemReader is attached.
	if _, err := nodes.AddDraftLibraryReference(ctx, target.ID, 0, "item-first", "first_frame"); err == nil {
		test.Fatal("AddDraftLibraryReference succeeded without LibraryItemReader")
	}

	errScopeMismatch := errors.New("library: scope mismatch")
	attachTestLibraryItems(nodes, map[string]node.LibraryItemMedia{
		"item-first": {
			ID: "item-first", Scope: "global", Kind: "image", Name: "参考图", BlobID: firstSource.BlobID,
		},
		"item-second": {
			ID: "item-second", Scope: "global", Kind: "image", Name: "第二张", BlobID: secondSource.BlobID,
		},
		"item-other-project": {
			ID: "item-other-project", Scope: "project", ProjectID: "other-project", Kind: "image", Name: "跨项目禁止", BlobID: secondSource.BlobID,
		},
		"item-video": {
			ID: "item-video", Scope: "global", Kind: "video", Name: "视频条目", BlobID: secondSource.BlobID,
		},
		"item-text": {
			ID: "item-text", Scope: "global", Kind: "text", Name: "文本条目",
		},
	}, errScopeMismatch)

	assertProjectBlobCount := func(blobID string, want int64) {
		test.Helper()
		rows, queryErr := store.Query(ctx, "SELECT COUNT(*) FROM project_assets WHERE project_id='target-project' AND blob_id=?", blobID)
		if queryErr != nil {
			test.Fatal(queryErr)
		}
		if len(rows.Values) != 1 || rows.Values[0][0].(int64) != want {
			test.Fatalf("project_assets count for blob %s = %#v, want %d", blobID, rows.Values, want)
		}
	}

	// Scope mismatch and text item are rejected without creating assets or bumping revision.
	if _, err := nodes.AddDraftLibraryReference(ctx, target.ID, 0, "item-other-project", "reference"); !errors.Is(err, errScopeMismatch) {
		test.Fatalf("scope mismatch reference = %v, want %v", err, errScopeMismatch)
	}
	if _, err := nodes.AddDraftLibraryReference(ctx, target.ID, 0, "item-text", "reference"); err == nil {
		test.Fatal("text item accepted in draft reference")
	}
	assertProjectBlobCount(secondSource.BlobID, 0)

	draft, err := nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if draft.Revision != 0 {
		test.Fatalf("revision changed after scope and kind checks = %d", draft.Revision)
	}
	draft.InputMode = "text-to-video"
	draft, err = nodes.SaveNodeDraft(ctx, target.ID, draft)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := nodes.AddDraftLibraryReference(ctx, target.ID, draft.Revision, "item-first", "reference"); err == nil {
		test.Fatal("image accepted in text-to-video mode")
	}
	assertProjectBlobCount(firstSource.BlobID, 0)

	// Switch to first-last-frame mode (first_frame max=1, last_frame max=1, image limit=2).
	draft.InputMode = "first-last-frame"
	draft, err = nodes.SaveNodeDraft(ctx, target.ID, draft)
	if err != nil {
		test.Fatal(err)
	}

	// Incompatible kind for first_frame (video rejected).
	if _, err := nodes.AddDraftLibraryReference(ctx, target.ID, draft.Revision, "item-video", "first_frame"); err == nil {
		test.Fatal("video accepted as first_frame")
	}
	// Unsupported role in first-last-frame mode.
	if _, err := nodes.AddDraftLibraryReference(ctx, target.ID, draft.Revision, "item-second", "reference"); err == nil {
		test.Fatal("unsupported role accepted in first-last-frame mode")
	}
	assertProjectBlobCount(secondSource.BlobID, 0)
	current, err := nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if current.Revision != draft.Revision {
		test.Fatalf("revision changed after invalid kind/role = %d, want %d", current.Revision, draft.Revision)
	}

	// Add valid first_frame.
	added, err := nodes.AddDraftLibraryReference(ctx, target.ID, draft.Revision, "item-first", "first_frame")
	if err != nil {
		test.Fatal(err)
	}
	if added.Revision != draft.Revision+1 || len(added.References) != 1 {
		test.Fatalf("added draft = %#v", added)
	}
	slot := added.References[0]
	if slot.Kind != "independent_asset" || slot.Role != "first_frame" || slot.AssetID == "" ||
		slot.Media == nil || slot.Media.Width != 9 || slot.Media.Height != 6 {
		test.Fatalf("added reference = %#v", slot)
	}
	if added.ReferenceAdmission == nil || !added.ReferenceAdmission.Ready {
		test.Fatalf("added reference admission = %#v", added.ReferenceAdmission)
	}
	addedImage := added.ReferenceAdmission.Kinds["image"]
	if !addedImage.Accepted || addedImage.Used != 1 || !addedImage.HasLimit ||
		addedImage.Limit != 2 || !addedImage.RoleAvailable || addedImage.DefaultRole != "last_frame" {
		test.Fatalf("added image admission = %#v", addedImage)
	}
	usages, err := nodes.AssetUsages(ctx, slot.AssetID)
	if err != nil {
		test.Fatal(err)
	}
	if len(usages) != 1 || usages[0].NodeID != target.ID || usages[0].Kind != "node_draft" {
		test.Fatalf("draft asset usages = %#v", usages)
	}

	// RoleRules.Max: adding a second first_frame must be rejected even though image limit is 2.
	if _, err := nodes.AddDraftLibraryReference(ctx, target.ID, added.Revision, "item-second", "first_frame"); err == nil {
		test.Fatal("second first_frame exceeded RoleRules.Max without error")
	}
	assertProjectBlobCount(secondSource.BlobID, 0)
	current, err = nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if current.Revision != added.Revision || len(current.References) != 1 {
		test.Fatalf("draft mutated on RoleRules.Max rejection = %#v", current)
	}

	// Reuse same blob as last_frame succeeds.
	reused, err := nodes.AddDraftLibraryReference(ctx, target.ID, added.Revision, "item-first", "last_frame")
	if err != nil {
		test.Fatal(err)
	}
	if reused.Revision != added.Revision+1 || len(reused.References) != 2 || reused.References[1].AssetID != slot.AssetID {
		test.Fatalf("reused draft reference = %#v", reused)
	}
	reusedImage := reused.ReferenceAdmission.Kinds["image"]
	if !reusedImage.Accepted || reusedImage.Used != 2 || !reusedImage.HasLimit ||
		reusedImage.Limit != 2 || reusedImage.RoleAvailable || reusedImage.DefaultRole != "" {
		test.Fatalf("reused image admission = %#v", reusedImage)
	}
	assertProjectBlobCount(firstSource.BlobID, 1)

	// Stale revision is rejected without creating an asset.
	if _, err := nodes.AddDraftLibraryReference(ctx, target.ID, 0, "item-second", "last_frame"); !errors.Is(err, node.ErrDraftRevisionConflict) {
		test.Fatalf("stale draft reference = %v", err)
	}
	assertProjectBlobCount(secondSource.BlobID, 0)

	// Limits check including existing node_reference wire on image-01 (image limit = 1).
	wireSource, err := nodes.CreateNode(ctx, "target-project", "image")
	if err != nil {
		test.Fatal(err)
	}
	imageTarget, err := nodes.CreateNode(ctx, "target-project", "image")
	if err != nil {
		test.Fatal(err)
	}
	imgDraft, err := nodes.GetNodeDraft(ctx, imageTarget.ID)
	if err != nil {
		test.Fatal(err)
	}
	imgDraft.ModelID = "image-01"
	imgDraft.InputMode = "reference"
	imgDraft, err = nodes.SaveNodeDraft(ctx, imageTarget.ID, imgDraft)
	if err != nil {
		test.Fatal(err)
	}
	if err := nodes.AddNodeReference(ctx, wireSource.ID, imageTarget.ID); err != nil {
		test.Fatal(err)
	}
	imgDraft, err = nodes.GetNodeDraft(ctx, imageTarget.ID)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := nodes.AddDraftLibraryReference(ctx, imageTarget.ID, imgDraft.Revision, "item-second", "reference"); err == nil {
		test.Fatal("image-01 Limits[image]=1 exceeded with existing node_reference")
	}
	assertProjectBlobCount(secondSource.BlobID, 0)
	afterLimit, err := nodes.GetNodeDraft(ctx, imageTarget.ID)
	if err != nil {
		test.Fatal(err)
	}
	if afterLimit.Revision != imgDraft.Revision || len(afterLimit.References) != 1 {
		test.Fatalf("image draft mutated on Limits rejection = %#v", afterLimit)
	}
}
