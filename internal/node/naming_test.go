package node_test

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"sync"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/node"
)

func TestNodeNamesUseKindDefaultsAndRespectManualEdits(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, _, _, nodes, _ := newTestNodeStore(t)

	txt, _ := nodes.CreateNodeForTest(ctx, "naming", "text")
	img1, _ := nodes.CreateNodeForTest(ctx, "naming", "image")
	img2, _ := nodes.CreateNodeForTest(ctx, "naming", "image")
	if txt.Name != "Text 1" || !txt.NameIsAuto || img1.Name != "Image 1" || img2.Name != "Image 2" {
		t.Fatalf("defaults: txt=%#v img1=%q img2=%q", txt, img1.Name, img2.Name)
	}
	renamed, _ := nodes.RenameNode(ctx, img2.ID, "  雨夜街道  ")
	renamed, _ = nodes.ChangeNodeType(ctx, img2.ID, "video")
	if renamed.Name != "雨夜街道" || renamed.NameIsAuto {
		t.Fatalf("manual name lost = %#v", renamed)
	}
	autoVid, _ := nodes.CreateNodeForTest(ctx, "naming", "image")
	autoVid, _ = nodes.ChangeNodeType(ctx, autoVid.ID, "video")
	fallback, _ := nodes.RenameNode(ctx, autoVid.ID, "   ")
	if autoVid.Name != "Video 1" || !autoVid.NameIsAuto || fallback.Name != "Video 1" || !fallback.NameIsAuto {
		t.Fatalf("auto/fallback = %#v / %#v", autoVid, fallback)
	}
	if _, err := nodes.RenameNode(ctx, "missing-node", "不存在"); err == nil {
		t.Fatal("renamed missing node")
	}
}

func TestRenameNodeIgnoresTaskLockAndConcurrentCreationIsUnique(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store, _, _, nodes, _ := newTestNodeStore(t)
	created, _ := nodes.CreateNodeForTest(ctx, "naming", "image")
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL:  `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES(?,?,?,?,'running','provider','model','mode',1,1)`,
		Args: []any{"task-naming", "naming", created.ID, created.Type},
	}}); err != nil {
		t.Fatal(err)
	}
	if renamed, err := nodes.RenameNode(ctx, created.ID, "生成中的镜头"); err != nil || renamed.Name != "生成中的镜头" || renamed.NameIsAuto {
		t.Fatalf("locked rename = %#v, err=%v", renamed, err)
	}

	const count = 24
	names := make(chan string, count)
	errs := make(chan error, count)
	var wg sync.WaitGroup
	for range count {
		wg.Add(1)
		go func() {
			defer wg.Done()
			c, err := nodes.CreateNodeForTest(ctx, "naming-concurrent", "image")
			if err != nil {
				errs <- err
				return
			}
			names <- c.Name
		}()
	}
	wg.Wait()
	close(names)
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
	got := make([]string, 0, count)
	for n := range names {
		got = append(got, n)
	}
	sort.Strings(got)
	set := map[string]bool{}
	for _, n := range got {
		set[n] = true
	}
	for i := 1; i <= count; i++ {
		if !set[fmt.Sprintf("Image %d", i)] {
			t.Fatalf("missing Image %d in %v", i, got)
		}
	}
}

func TestEmptyNodeFillUsesAssetAndLibraryNamingRules(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, assets, _, nodes, _ := newTestNodeStore(t)

	local := importTestImage(t, assets, "naming", "雨夜街道.png", 4, 3)
	n1, _ := nodes.CreateNodeForTest(ctx, "naming", "image")
	n1, _ = nodes.FillEmptyNodeFromAsset(ctx, n1.ID, local.ID)
	n2, _ := nodes.CreateNodeForTest(ctx, "naming", "image")
	n2, _ = nodes.FillEmptyNodeFromAsset(ctx, n2.ID, local.ID)
	if n1.Name != "雨夜街道" || !n1.NameIsAuto || n2.Name != "雨夜街道 2" {
		t.Fatalf("local fill names = %q, %q", n1.Name, n2.Name)
	}

	gen := importTestImage(t, assets, "naming", "provider-random-name.png", 4, 3)
	_ = assets.RecordAssetMetadata(ctx, asset.AssetMetadata{AssetID: gen.ID, ProjectID: "naming", ModelID: "image-model", InputMode: "text-to-image", Inputs: []asset.AssetMetadataInput{}})
	genNode, _ := nodes.CreateNodeForTest(ctx, "naming", "image")
	genNode, _ = nodes.FillEmptyNodeFromAsset(ctx, genNode.ID, gen.ID)
	clip := importTestImage(t, assets, "naming", "kurobako-clipboard-123.png", 4, 3)
	clipNode, _ := nodes.CreateNodeForTest(ctx, "naming", "image")
	clipNode, _ = nodes.FillEmptyNodeFromAsset(ctx, clipNode.ID, clip.ID)
	if genNode.Name != "Image 1" || clipNode.Name != "Image 2" {
		t.Fatalf("generated=%q clip=%q", genNode.Name, clipNode.Name)
	}

	manual, _ := nodes.CreateNodeForTest(ctx, "naming", "image")
	manual, _ = nodes.RenameNode(ctx, manual.ID, "手工镜头")
	manual, _ = nodes.FillEmptyNodeFromAsset(ctx, manual.ID, local.ID)
	if manual.Name != "手工镜头" || manual.NameIsAuto {
		t.Fatalf("manual name changed = %#v", manual)
	}
	if _, err := nodes.FillEmptyNodeFromAsset(ctx, manual.ID, local.ID); !errors.Is(err, node.ErrNodeNotEmpty) {
		t.Fatalf("second fill = %v", err)
	}

	src := importTestImage(t, assets, "source-project", "shared.png", 4, 3)
	attachTestLibraryItems(nodes, map[string]node.LibraryItemMedia{
		"character": {ID: "character", Scope: "global", Kind: "image", Name: "女主立绘.png", BlobID: src.BlobID},
		"scene":     {ID: "scene", Scope: "global", Kind: "image", Name: "雨夜街道.png", BlobID: src.BlobID},
	}, errors.New("scope mismatch"))
	attachTestLibraryTextItems(nodes, map[string]node.LibraryTextItem{
		"script": {ID: "script", Scope: "global", Kind: "text", Name: "第一场对白.txt", TextBody: "雨落在远处的灯上"},
	}, errors.New("scope mismatch"))
	charN, _, _, _, _ := nodes.PrepareNodeFromLibraryItemStatements(ctx, "target-project", "character")
	sceneN, _, _, _, _ := nodes.PrepareNodeFromLibraryItemStatements(ctx, "target-project", "scene")
	emptyImg, _ := nodes.CreateNodeForTest(ctx, "target-project", "image")
	filledImg, _ := nodes.FillEmptyNodeFromLibraryItem(ctx, emptyImg.ID, "scene")
	txtN, _ := nodes.CreateNodeForTest(ctx, "target-project", "text")
	txtN, _ = nodes.FillEmptyTextNodeFromLibraryItem(ctx, txtN.ID, "script")
	prepTxt, _, _, _ := nodes.PrepareNodeFromLibraryTextItemStatements(ctx, "target-project", "script")
	if charN.Name != "女主立绘" || sceneN.Name != "雨夜街道" || filledImg.Name != "雨夜街道" ||
		txtN.Name != "第一场对白" || txtN.TextBody != "雨落在远处的灯上" || txtN.CurrentAssetID == "" ||
		prepTxt.Name != "第一场对白 2" || prepTxt.TextBody != "雨落在远处的灯上" {
		t.Fatalf("library names char=%q scene=%q filled=%q txt=%#v prep=%#v", charN.Name, sceneN.Name, filledImg.Name, txtN, prepTxt)
	}
}

func TestNamingPreservedAcrossTextFillRestoreAndVersionSwitch(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStore(t)

	t1, _ := nodes.CreateNodeForTest(ctx, "project", "text")
	t2, _ := nodes.CreateNodeForTest(ctx, "project", "text")
	_, _ = nodes.RenameNode(ctx, t1.ID, "场景提纲")
	if filled, _ := nodes.UpdateTextNodeBody(ctx, t2.ID, "第一场正文"); filled.Name != "Text 2" || !filled.NameIsAuto {
		t.Fatalf("fill empty text kept wrong name = %#v", filled)
	}

	vNode, _ := nodes.CreateNodeForTest(ctx, "naming", "video")
	renamed, _ := nodes.RenameNode(ctx, vNode.ID, "主镜头")
	del, _ := nodes.DeleteSelectionStatements(ctx, []string{vNode.ID}, nil)
	if _, err := store.Transaction(ctx, del.Statements); err != nil {
		t.Fatal(err)
	}
	restoreStmts, _, err := nodes.RestoreNodesStatements(ctx, "naming", []node.DeletedNodeSnapshot{{Node: renamed}}, nil, node.RestoreNodesOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Transaction(ctx, restoreStmts); err != nil {
		t.Fatal(err)
	}
	if restored, _ := nodes.GetNode(ctx, vNode.ID); restored.Name != "主镜头" || restored.NameIsAuto {
		t.Fatalf("restored name = %#v", restored)
	}

	a1 := importTestImage(t, assets, "naming", "first.png", 4, 3)
	imgN, _ := nodes.CreateNodeForTest(ctx, "naming", "image")
	imgN, _ = nodes.FillEmptyNodeFromAsset(ctx, imgN.ID, a1.ID)
	imgN, _ = nodes.RenameNode(ctx, imgN.ID, "主镜头")
	imgN = replaceTestNodeImage(t, nodes, imgN.ID, "second.png", 5, 3).Node
	if imgN.Name != "主镜头" || imgN.NameIsAuto {
		t.Fatalf("replacement changed name = %#v", imgN)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL:  `INSERT INTO generation_versions(id,project_id,node_id,version_number,output_asset_id,created_at) VALUES('version-main','naming',?,1,?,1)`,
		Args: []any{imgN.ID, a1.ID},
	}}); err != nil {
		t.Fatal(err)
	}
	if switched, err := nodes.SelectNodeVersion(ctx, imgN.ID, "version-main"); err != nil ||
		switched.Name != "主镜头" || switched.NameIsAuto || switched.SelectedVersionID != "version-main" {
		t.Fatalf("version switch = %#v, err=%v", switched, err)
	}
}

func TestAssetNotReadyReturnsDedicatedError(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, assets, _, nodes, _ := newTestNodeStore(t)

	pending, err := assets.BeginPendingUpload(ctx, "naming", "image", "uploading.png")
	if err != nil {
		t.Fatal(err)
	}
	failed, err := assets.BeginPendingUpload(ctx, "naming", "image", "broken.png")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := assets.FailPendingUpload(ctx, failed.ID); err != nil {
		t.Fatal(err)
	}

	for _, assetID := range []string{pending.ID, failed.ID} {
		if _, _, err := nodes.PrepareNodeFromAssetStatements(ctx, "naming", assetID); !errors.Is(err, node.ErrAssetNotReady) {
			t.Fatalf("PrepareNodeFromAssetStatements(%s) err = %v, want ErrAssetNotReady", assetID, err)
		}
		emptyNode, err := nodes.CreateNodeForTest(ctx, "naming", "image")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := nodes.FillEmptyNodeFromAsset(ctx, emptyNode.ID, assetID); !errors.Is(err, node.ErrAssetNotReady) {
			t.Fatalf("FillEmptyNodeFromAsset(%s) err = %v, want ErrAssetNotReady", assetID, err)
		}
	}

	// 与类型/项目不兼容错误保持区分
	textAsset, err := assets.CreateText(ctx, "naming", "纯文本")
	if err != nil {
		t.Fatal(err)
	}
	emptyImg, err := nodes.CreateNodeForTest(ctx, "naming", "image")
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := nodes.PrepareNodeFromAssetStatements(ctx, "naming", textAsset.ID); err == nil || errors.Is(err, node.ErrAssetNotReady) {
		t.Fatalf("PrepareNodeFromAssetStatements(text) err = %v, want incompatible error", err)
	}
	if _, err := nodes.FillEmptyNodeFromAsset(ctx, emptyImg.ID, textAsset.ID); err == nil || errors.Is(err, node.ErrAssetNotReady) {
		t.Fatalf("FillEmptyNodeFromAsset(text) err = %v, want incompatible error", err)
	}
}
