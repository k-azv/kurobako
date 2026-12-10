package node_test

import (
	"context"
	"errors"
	"reflect"
	"sync"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestTextBodyWritersKeepDistinctErrorPriorityAndResult(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStore(t)
	insertTask := func(taskID, nodeID, kind string) {
		t.Helper()
		if _, err := store.Transaction(ctx, []sqlite.Statement{{
			SQL:  `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES(?,?,?,?,'queued','provider','model','mode',1,1)`,
			Args: []any{taskID, "project", nodeID, kind},
		}}); err != nil {
			t.Fatal(err)
		}
	}
	assertZero := func(label string, v node.Node) {
		t.Helper()
		if !reflect.DeepEqual(v, node.Node{}) {
			t.Fatalf("%s returned %#v", label, v)
		}
	}

	lockedText, _ := nodes.CreateNode(ctx, "project", "text")
	insertTask("locked-text-task", lockedText.ID, "text")
	got, err := nodes.UpdateTextNodeBody(ctx, lockedText.ID, "不应写入")
	if !errors.Is(err, generation.ErrNodeLocked) {
		t.Fatalf("locked text update = %v", err)
	}
	assertZero("locked text update", got)

	img := importTestImage(t, assets, "project", "content.png", 2, 2)
	imgNode, _ := nodes.CreateNode(ctx, "project", "image")
	if _, err := nodes.SetNodeContent(ctx, imgNode.ID, img.ID); err != nil {
		t.Fatal(err)
	}
	view, err := nodes.UpdateTextNodeBody(ctx, imgNode.ID, "正文")
	if err == nil || err.Error() != "node: expected text" || view.ID != imgNode.ID || view.CurrentAssetID != img.ID {
		t.Fatalf("non-text update view=%#v err=%v", view, err)
	}

	lockedImg, _ := nodes.CreateNode(ctx, "project", "image")
	insertTask("locked-image-task", lockedImg.ID, "image")
	filled, err := nodes.FillEmptyTextNode(ctx, lockedImg.ID, "正文")
	if !errors.Is(err, generation.ErrNodeLocked) {
		t.Fatalf("locked image fill = %v", err)
	}
	assertZero("locked image fill", filled)

	filled, err = nodes.FillEmptyTextNode(ctx, imgNode.ID, "正文")
	if err == nil || err.Error() != "node: 只能填充文本节点" {
		t.Fatalf("non-text fill = %v", err)
	}
	assertZero("non-text fill", filled)

	textNode, _ := nodes.CreateNode(ctx, "project", "text")
	_, _ = nodes.FillEmptyTextNode(ctx, textNode.ID, "既有正文")
	filled, err = nodes.FillEmptyTextNode(ctx, textNode.ID, "不应覆盖")
	if !errors.Is(err, node.ErrNodeNotEmpty) {
		t.Fatalf("non-empty fill = %v", err)
	}
	assertZero("non-empty fill", filled)
}

func TestFillEmptyNodeFromLibraryItemReusesBlobAndRejectsNonEmpty(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStore(t)
	source := importTestImage(t, assets, "source-project", "source.png", 7, 5)
	target, _ := nodes.CreateNode(ctx, "target-project", "image")

	if _, err := nodes.FillEmptyNodeFromLibraryItem(ctx, target.ID, "item-global"); err == nil {
		t.Fatal("succeeded without LibraryItemReader")
	}
	if _, _, _, _, err := nodes.PrepareNodeFromLibraryItemStatements(ctx, "target-project", "item-global"); err == nil {
		t.Fatal("prepare succeeded without LibraryItemReader")
	}

	errScopeMismatch := errors.New("library: scope mismatch")
	attachTestLibraryItems(nodes, map[string]node.LibraryItemMedia{
		"item-global":        {ID: "item-global", Scope: "global", Kind: "image", Name: "复用图片", BlobID: source.BlobID},
		"item-other-project": {ID: "item-other-project", Scope: "project", ProjectID: "other-project", Kind: "image", Name: "跨项目", BlobID: source.BlobID},
		"item-text":          {ID: "item-text", Scope: "global", Kind: "text", Name: "文本条目"},
	}, errScopeMismatch)

	if _, err := nodes.FillEmptyNodeFromLibraryItem(ctx, target.ID, "item-other-project"); !errors.Is(err, errScopeMismatch) {
		t.Fatalf("scope mismatch = %v", err)
	}
	if _, err := nodes.FillEmptyNodeFromLibraryItem(ctx, target.ID, "missing"); err == nil {
		t.Fatal("missing item succeeded")
	}
	if _, err := nodes.FillEmptyNodeFromLibraryItem(ctx, target.ID, "item-text"); err == nil {
		t.Fatal("text item succeeded on media fill")
	}
	if _, _, _, _, err := nodes.PrepareNodeFromLibraryItemStatements(ctx, "target-project", "item-other-project"); !errors.Is(err, errScopeMismatch) {
		t.Fatalf("prepare scope mismatch = %v", err)
	}
	if _, _, _, _, err := nodes.PrepareNodeFromLibraryItemStatements(ctx, "target-project", "item-text"); err == nil {
		t.Fatal("text item succeeded on prepare")
	}

	filled, err := nodes.FillEmptyNodeFromLibraryItem(ctx, target.ID, "item-global")
	if err != nil || filled.CurrentAssetID == "" || filled.Media == nil || filled.Media.Width != 7 || filled.Media.Height != 5 {
		t.Fatalf("filled = %#v, err=%v", filled, err)
	}
	reused, _ := assets.GetAsset(ctx, filled.CurrentAssetID)
	if reused.ProjectID != "target-project" || reused.BlobID != source.BlobID || reused.RelativePath != source.RelativePath ||
		testkit.RowCount(t, store, "SELECT COUNT(*) FROM blobs") != 1 {
		t.Fatalf("reused = %#v", reused)
	}
	if _, err := nodes.FillEmptyNodeFromLibraryItem(ctx, target.ID, "item-global"); !errors.Is(err, node.ErrNodeNotEmpty) {
		t.Fatalf("non-empty fill = %v", err)
	}
	if cur, _ := nodes.GetNode(ctx, target.ID); cur.CurrentAssetID != filled.CurrentAssetID {
		t.Fatalf("non-empty node mutated to %q", cur.CurrentAssetID)
	}
}

func TestConcurrentLibraryPlacementAllowsOneWriter(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, assets, _, nodes, _ := newTestNodeStore(t)
	items := map[string]node.LibraryItemMedia{}
	ids := []string{"concurrent-a", "concurrent-b"}
	for i, id := range ids {
		rec := importTestImage(t, assets, "source-project", id+".png", 4+i, 3)
		items[id] = node.LibraryItemMedia{ID: id, Scope: "global", Kind: "image", Name: "并发投放", BlobID: rec.BlobID}
	}
	attachTestLibraryItems(nodes, items, errors.New("scope mismatch"))
	target, _ := nodes.CreateNode(ctx, "target-project", "image")

	start := make(chan struct{})
	results := make(chan error, len(ids))
	var wg sync.WaitGroup
	for _, id := range ids {
		wg.Add(1)
		go func(id string) {
			defer wg.Done()
			<-start
			_, err := nodes.FillEmptyNodeFromLibraryItem(ctx, target.ID, id)
			results <- err
		}(id)
	}
	close(start)
	wg.Wait()
	close(results)

	successes, conflicts := 0, 0
	for err := range results {
		switch {
		case err == nil:
			successes++
		case errors.Is(err, node.ErrNodeNotEmpty):
			conflicts++
		default:
			t.Fatalf("concurrent placement = %v", err)
		}
	}
	if successes != 1 || conflicts != 1 {
		t.Fatalf("concurrent placements = %d/%d", successes, conflicts)
	}
}

func TestFillEmptyTextNodeRejectsExistingContent(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, assets, _, nodes, _ := newTestNodeStore(t)
	target, _ := nodes.CreateNode(ctx, "text-project", "text")
	filled, err := nodes.FillEmptyTextNode(ctx, target.ID, "第一版正文")
	if err != nil || filled.TextBody != "第一版正文" || filled.CurrentAssetID == "" || !filled.TypeLocked {
		t.Fatalf("filled text = %#v, err=%v", filled, err)
	}
	a, _ := assets.GetAsset(ctx, filled.CurrentAssetID)
	if a.Kind != "text" || a.ProjectID != "text-project" || a.TextBody != "第一版正文" {
		t.Fatalf("text asset = %#v", a)
	}
	if _, err := nodes.FillEmptyTextNode(ctx, target.ID, "不应覆盖"); !errors.Is(err, node.ErrNodeNotEmpty) {
		t.Fatalf("non-empty fill = %v", err)
	}
	if cur, _ := nodes.GetNode(ctx, target.ID); cur.TextBody != "第一版正文" || cur.CurrentAssetID != filled.CurrentAssetID {
		t.Fatalf("non-empty node mutated = %#v", cur)
	}
	mediaNode, _ := nodes.CreateNode(ctx, "text-project", "image")
	if _, err := nodes.FillEmptyTextNode(ctx, mediaNode.ID, "错误类型"); err == nil {
		t.Fatal("text fill accepted media node")
	}
}

func TestAddDraftLibraryReferenceAuthorizesAndValidatesStaleAndQuotas(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStore(t)
	firstSrc := importTestImage(t, assets, "source-project", "first.png", 9, 6)
	secondSrc := importTestImage(t, assets, "source-project", "second.png", 3, 3)
	target, _ := nodes.CreateNode(ctx, "target-project", "video")

	if _, err := nodes.AddDraftLibraryReference(ctx, target.ID, 0, "item-first", "first_frame"); err == nil {
		t.Fatal("succeeded without LibraryItemReader")
	}
	errScopeMismatch := errors.New("library: scope mismatch")
	attachTestLibraryItems(nodes, map[string]node.LibraryItemMedia{
		"item-first":         {ID: "item-first", Scope: "global", Kind: "image", Name: "参考图", BlobID: firstSrc.BlobID},
		"item-second":        {ID: "item-second", Scope: "global", Kind: "image", Name: "第二张", BlobID: secondSrc.BlobID},
		"item-other-project": {ID: "item-other-project", Scope: "project", ProjectID: "other-project", Kind: "image", Name: "跨项目", BlobID: secondSrc.BlobID},
		"item-video":         {ID: "item-video", Scope: "global", Kind: "video", Name: "视频条目", BlobID: secondSrc.BlobID},
		"item-text":          {ID: "item-text", Scope: "global", Kind: "text", Name: "文本条目"},
	}, errScopeMismatch)
	assertBlobCount := func(blobID string, want int64) {
		t.Helper()
		if got := testkit.RowCount(t, store, "SELECT COUNT(*) FROM project_assets WHERE project_id='target-project' AND blob_id=?", blobID); got != want {
			t.Fatalf("project_assets count(%s)=%d want %d", blobID, got, want)
		}
	}

	if _, err := nodes.AddDraftLibraryReference(ctx, target.ID, 0, "item-other-project", "reference"); !errors.Is(err, errScopeMismatch) {
		t.Fatalf("scope mismatch = %v", err)
	}
	if _, err := nodes.AddDraftLibraryReference(ctx, target.ID, 0, "item-text", "reference"); err == nil {
		t.Fatal("text item accepted")
	}
	assertBlobCount(secondSrc.BlobID, 0)
	draft, _ := nodes.GetNodeDraft(ctx, target.ID)
	draft.InputMode = "text-to-video"
	draft, _ = nodes.SaveNodeDraft(ctx, target.ID, draft)
	if _, err := nodes.AddDraftLibraryReference(ctx, target.ID, draft.Revision, "item-first", "reference"); err == nil {
		t.Fatal("image accepted in text-to-video")
	}
	assertBlobCount(firstSrc.BlobID, 0)

	draft.InputMode = "first-last-frame"
	draft, _ = nodes.SaveNodeDraft(ctx, target.ID, draft)
	for _, bad := range []struct{ item, role string }{{"item-video", "first_frame"}, {"item-second", "reference"}} {
		if _, err := nodes.AddDraftLibraryReference(ctx, target.ID, draft.Revision, bad.item, bad.role); err == nil {
			t.Fatalf("invalid (%s, %s) accepted", bad.item, bad.role)
		}
	}
	assertBlobCount(secondSrc.BlobID, 0)

	added, err := nodes.AddDraftLibraryReference(ctx, target.ID, draft.Revision, "item-first", "first_frame")
	if err != nil || added.Revision != draft.Revision+1 || len(added.References) != 1 ||
		added.References[0].Role != "first_frame" || added.References[0].Media.Width != 9 ||
		added.ReferenceAdmission == nil || !added.ReferenceAdmission.Ready ||
		added.ReferenceAdmission.Kinds["image"].Used != 1 || added.ReferenceAdmission.Kinds["image"].DefaultRole != "last_frame" {
		t.Fatalf("added = %#v, err=%v", added, err)
	}
	if usages, _ := nodes.AssetUsages(ctx, added.References[0].AssetID); len(usages) != 1 || usages[0].Kind != "node_draft" {
		t.Fatalf("usages = %#v", usages)
	}
	if _, err := nodes.AddDraftLibraryReference(ctx, target.ID, added.Revision, "item-second", "first_frame"); err == nil {
		t.Fatal("second first_frame exceeded RoleRules.Max")
	}
	reused, err := nodes.AddDraftLibraryReference(ctx, target.ID, added.Revision, "item-first", "last_frame")
	if err != nil || reused.References[1].AssetID != added.References[0].AssetID ||
		reused.ReferenceAdmission.Kinds["image"].Used != 2 || reused.ReferenceAdmission.Kinds["image"].RoleAvailable {
		t.Fatalf("reused = %#v, err=%v", reused, err)
	}
	assertBlobCount(firstSrc.BlobID, 1)
	if _, err := nodes.AddDraftLibraryReference(ctx, target.ID, 0, "item-second", "last_frame"); !errors.Is(err, node.ErrDraftRevisionConflict) {
		t.Fatalf("stale ref err = %v", err)
	}
	assertBlobCount(secondSrc.BlobID, 0)

	wireSrc, _ := nodes.CreateNode(ctx, "target-project", "image")
	imgTarget, _ := nodes.CreateNode(ctx, "target-project", "image")
	idraft, _ := nodes.GetNodeDraft(ctx, imgTarget.ID)
	idraft.ModelID, idraft.InputMode = "image-01", "reference"
	idraft, _ = nodes.SaveNodeDraft(ctx, imgTarget.ID, idraft)
	_ = nodes.AddNodeReference(ctx, wireSrc.ID, imgTarget.ID)
	idraft, _ = nodes.GetNodeDraft(ctx, imgTarget.ID)
	if idraft.ReferenceAdmission == nil || idraft.ReferenceAdmission.Kinds["image"].Used != 0 {
		t.Fatalf("empty wire should not consume image quota: %#v", idraft.ReferenceAdmission)
	}
	wireAsset := importTestImage(t, assets, "target-project", "wire-filled.png", 6, 4)
	if _, err := nodes.SetNodeContent(ctx, wireSrc.ID, wireAsset.ID); err != nil {
		t.Fatal(err)
	}
	idraft, _ = nodes.GetNodeDraft(ctx, imgTarget.ID)
	if _, err := nodes.AddDraftLibraryReference(ctx, imgTarget.ID, idraft.Revision, "item-second", "reference"); err == nil {
		t.Fatal("image-01 Limits[image]=1 exceeded with filled wire")
	}
	assertBlobCount(secondSrc.BlobID, 0)
}
