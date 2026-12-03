package node_test

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/node"
)

func importNamedImage(test *testing.T, assets *asset.Service, projectID, fileName string) asset.Asset {
	test.Helper()
	path := filepath.Join(test.TempDir(), fileName)
	if err := os.WriteFile(path, testPNG(test, 4, 3), 0o600); err != nil {
		test.Fatal(err)
	}
	record, err := assets.ImportImageFile(context.Background(), projectID, path)
	if err != nil {
		test.Fatal(err)
	}
	return record
}

func attachTestLibraryTextItems(
	nodes *node.Service,
	items map[string]node.LibraryTextItem,
	scopeErr error,
) {
	nodes.AttachLibraryTextItems(libraryTextItemReaderFunc(func(
		_ context.Context,
		id, targetProjectID string,
	) (node.LibraryTextItem, error) {
		item, ok := items[id]
		if !ok {
			return node.LibraryTextItem{}, errors.New("library text item not found")
		}
		if item.Scope == "project" && item.ProjectID != targetProjectID {
			return node.LibraryTextItem{}, scopeErr
		}
		return item, nil
	}))
}

type libraryTextItemReaderFunc func(
	context.Context,
	string,
	string,
) (node.LibraryTextItem, error)

func (read libraryTextItemReaderFunc) GetLibraryTextItem(
	ctx context.Context,
	id, targetProjectID string,
) (node.LibraryTextItem, error) {
	return read(ctx, id, targetProjectID)
}

func TestNodeNamesUseKindDefaultsAndRespectManualEdits(test *testing.T) {
	ctx := context.Background()
	_, _, _, nodes, _ := newTestNodeStore(test)

	text, err := nodes.CreateNode(ctx, "naming", "text")
	if err != nil {
		test.Fatal(err)
	}
	if text.Name != "文本 1" || !text.NameIsAuto {
		test.Fatalf("first text node name = %#v", text)
	}
	firstImage, err := nodes.CreateNode(ctx, "naming", "image")
	if err != nil {
		test.Fatal(err)
	}
	secondImage, err := nodes.CreateNode(ctx, "naming", "image")
	if err != nil {
		test.Fatal(err)
	}
	if firstImage.Name != "图片 1" || secondImage.Name != "图片 2" {
		test.Fatalf("image names = %q, %q", firstImage.Name, secondImage.Name)
	}

	renamed, err := nodes.RenameNode(ctx, secondImage.ID, "  雨夜街道  ")
	if err != nil {
		test.Fatal(err)
	}
	if renamed.Name != "雨夜街道" || renamed.NameIsAuto {
		test.Fatalf("manual rename = %#v", renamed)
	}
	renamed, err = nodes.ChangeNodeType(ctx, secondImage.ID, "video")
	if err != nil {
		test.Fatal(err)
	}
	if renamed.Name != "雨夜街道" || renamed.NameIsAuto {
		test.Fatalf("manual name changed with type = %#v", renamed)
	}

	autoVideo, err := nodes.CreateNode(ctx, "naming", "image")
	if err != nil {
		test.Fatal(err)
	}
	autoVideo, err = nodes.ChangeNodeType(ctx, autoVideo.ID, "video")
	if err != nil {
		test.Fatal(err)
	}
	if autoVideo.Name != "视频 1" || !autoVideo.NameIsAuto {
		test.Fatalf("automatic type rename = %#v", autoVideo)
	}

	fallback, err := nodes.RenameNode(ctx, autoVideo.ID, "   ")
	if err != nil {
		test.Fatal(err)
	}
	if fallback.Name != "视频 1" || !fallback.NameIsAuto {
		test.Fatalf("blank rename fallback = %#v", fallback)
	}

	if _, err := nodes.RenameNode(ctx, "missing-node", "不存在"); err == nil {
		test.Fatal("renamed a missing node")
	}
}

func TestRenameNodeIgnoresGenerationTaskLocks(test *testing.T) {
	ctx := context.Background()
	store, _, _, nodes, _ := newTestNodeStore(test)
	created, err := nodes.CreateNode(ctx, "naming", "image")
	if err != nil {
		test.Fatal(err)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
			created_at,updated_at
		) VALUES(?,?,?,?,'running','provider','model','mode',1,1)`,
		Args: []any{"task-naming", "naming", created.ID, created.Type},
	}}); err != nil {
		test.Fatal(err)
	}
	renamed, err := nodes.RenameNode(ctx, created.ID, "生成中的镜头")
	if err != nil {
		test.Fatal(err)
	}
	if renamed.Name != "生成中的镜头" || renamed.NameIsAuto {
		test.Fatalf("locked node rename = %#v", renamed)
	}
}

func TestConcurrentNodeCreationAllocatesUniqueNames(test *testing.T) {
	ctx := context.Background()
	_, _, _, nodes, _ := newTestNodeStore(test)
	const count = 24
	names := make(chan string, count)
	errs := make(chan error, count)
	var wait sync.WaitGroup
	for range count {
		wait.Add(1)
		go func() {
			defer wait.Done()
			created, err := nodes.CreateNode(ctx, "naming", "image")
			if err != nil {
				errs <- err
				return
			}
			names <- created.Name
		}()
	}
	wait.Wait()
	close(names)
	close(errs)
	for err := range errs {
		test.Fatal(err)
	}
	got := make([]string, 0, count)
	for name := range names {
		got = append(got, name)
	}
	if len(got) != count {
		test.Fatalf("names = %#v", got)
	}
	sort.Strings(got)
	gotSet := make(map[string]bool, count)
	for _, name := range got {
		gotSet[name] = true
	}
	for index := 1; index <= count; index++ {
		want := fmt.Sprintf("图片 %d", index)
		if !gotSet[want] {
			test.Fatalf("names = %#v, missing %s", got, want)
		}
	}
}

func TestEmptyNodeFillUsesAssetNamingRules(test *testing.T) {
	ctx := context.Background()
	_, assets, _, nodes, _ := newTestNodeStore(test)

	local := importNamedImage(test, assets, "naming", "雨夜街道.png")
	first, err := nodes.CreateNode(ctx, "naming", "image")
	if err != nil {
		test.Fatal(err)
	}
	first, err = nodes.FillEmptyNodeFromAsset(ctx, first.ID, local.ID)
	if err != nil {
		test.Fatal(err)
	}
	if first.Name != "雨夜街道" || !first.NameIsAuto {
		test.Fatalf("local asset fill name = %#v", first)
	}

	second, err := nodes.CreateNode(ctx, "naming", "image")
	if err != nil {
		test.Fatal(err)
	}
	second, err = nodes.FillEmptyNodeFromAsset(ctx, second.ID, local.ID)
	if err != nil {
		test.Fatal(err)
	}
	if second.Name != "雨夜街道 2" {
		test.Fatalf("duplicate local asset fill name = %#v", second)
	}

	generated := importNamedImage(test, assets, "naming", "provider-random-name.png")
	if err := assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID: generated.ID, ProjectID: "naming", ModelID: "image-model",
		InputMode: "text-to-image", Inputs: []asset.AssetMetadataInput{},
	}); err != nil {
		test.Fatal(err)
	}
	generatedNode, err := nodes.CreateNode(ctx, "naming", "image")
	if err != nil {
		test.Fatal(err)
	}
	generatedNode, err = nodes.FillEmptyNodeFromAsset(ctx, generatedNode.ID, generated.ID)
	if err != nil {
		test.Fatal(err)
	}
	if generatedNode.Name != "图片 1" {
		test.Fatalf("generated asset fill name = %#v", generatedNode)
	}

	clipboard := importNamedImage(test, assets, "naming", "kurobako-clipboard-123.png")
	clipboardNode, err := nodes.CreateNode(ctx, "naming", "image")
	if err != nil {
		test.Fatal(err)
	}
	clipboardNode, err = nodes.FillEmptyNodeFromAsset(ctx, clipboardNode.ID, clipboard.ID)
	if err != nil {
		test.Fatal(err)
	}
	if clipboardNode.Name != "图片 2" {
		test.Fatalf("clipboard asset fill name = %#v", clipboardNode)
	}

	manual, err := nodes.CreateNode(ctx, "naming", "image")
	if err != nil {
		test.Fatal(err)
	}
	manual, err = nodes.RenameNode(ctx, manual.ID, "手工镜头")
	if err != nil {
		test.Fatal(err)
	}
	manual, err = nodes.FillEmptyNodeFromAsset(ctx, manual.ID, local.ID)
	if err != nil {
		test.Fatal(err)
	}
	if manual.Name != "手工镜头" || manual.NameIsAuto {
		test.Fatalf("manual name changed on first fill = %#v", manual)
	}
	if _, err := nodes.FillEmptyNodeFromAsset(ctx, manual.ID, local.ID); !errors.Is(err, node.ErrNodeNotEmpty) {
		test.Fatalf("second fill = %v, want ErrNodeNotEmpty", err)
	}
}

func TestLibraryEntriesUseTheirOwnNamesAcrossSharedBlobsAndText(test *testing.T) {
	ctx := context.Background()
	_, assets, _, nodes, _ := newTestNodeStore(test)
	source := importNamedImage(test, assets, "source-project", "shared.png")
	attachTestLibraryItems(nodes, map[string]node.LibraryItemMedia{
		"character": {
			ID: "character", Scope: "global", Kind: "image",
			Name: "女主立绘.png", BlobID: source.BlobID,
		},
		"scene": {
			ID: "scene", Scope: "global", Kind: "image",
			Name: "雨夜街道.png", BlobID: source.BlobID,
		},
	}, errors.New("scope mismatch"))
	attachTestLibraryTextItems(nodes, map[string]node.LibraryTextItem{
		"script": {
			ID: "script", Scope: "global", Kind: "text",
			Name: "第一场对白.txt", TextBody: "雨落在远处的灯上",
		},
	}, errors.New("scope mismatch"))

	character, _, _, _, err := nodes.PrepareNodeFromLibraryItemStatements(ctx, "target-project", "character")
	if err != nil {
		test.Fatal(err)
	}
	scene, _, _, _, err := nodes.PrepareNodeFromLibraryItemStatements(ctx, "target-project", "scene")
	if err != nil {
		test.Fatal(err)
	}
	if character.Name != "女主立绘" || scene.Name != "雨夜街道" {
		test.Fatalf("shared blob item names = %q, %q", character.Name, scene.Name)
	}
	emptyImage, err := nodes.CreateNode(ctx, "target-project", "image")
	if err != nil {
		test.Fatal(err)
	}
	filledImage, err := nodes.FillEmptyNodeFromLibraryItem(ctx, emptyImage.ID, "scene")
	if err != nil || filledImage.Name != "雨夜街道" {
		test.Fatalf("filled library image node = %#v, %v", filledImage, err)
	}

	text, err := nodes.CreateNode(ctx, "target-project", "text")
	if err != nil {
		test.Fatal(err)
	}
	text, err = nodes.FillEmptyTextNodeFromLibraryItem(ctx, text.ID, "script")
	if err != nil {
		test.Fatal(err)
	}
	if text.Name != "第一场对白" || text.TextBody != "雨落在远处的灯上" || text.CurrentAssetID == "" {
		test.Fatalf("filled library text node = %#v", text)
	}
	preparedText, _, _, err := nodes.PrepareNodeFromLibraryTextItemStatements(ctx, "target-project", "script")
	if err != nil {
		test.Fatal(err)
	}
	if preparedText.Name != "第一场对白 2" || preparedText.TextBody != "雨落在远处的灯上" {
		test.Fatalf("prepared library text node = %#v", preparedText)
	}
}

func TestFillEmptyTextKeepsPreviouslyAllocatedName(test *testing.T) {
	ctx := context.Background()
	_, _, _, nodes, _ := newTestNodeStore(test)
	first, err := nodes.CreateNode(ctx, "project", "text")
	if err != nil {
		test.Fatal(err)
	}
	second, err := nodes.CreateNode(ctx, "project", "text")
	if err != nil {
		test.Fatal(err)
	}
	if _, err := nodes.RenameNode(ctx, first.ID, "场景提纲"); err != nil {
		test.Fatal(err)
	}
	filled, err := nodes.FillEmptyTextNode(ctx, second.ID, "第一场正文")
	if err != nil || filled.Name != "文本 2" || !filled.NameIsAuto {
		test.Fatalf("filled text node = %#v, %v", filled, err)
	}
}

func TestRestoreNodePreservesNameAndAutomaticMarker(test *testing.T) {
	ctx := context.Background()
	store, _, _, nodes, _ := newTestNodeStore(test)
	created, err := nodes.CreateNode(ctx, "naming", "video")
	if err != nil {
		test.Fatal(err)
	}
	renamed, err := nodes.RenameNode(ctx, created.ID, "主镜头")
	if err != nil {
		test.Fatal(err)
	}
	deletion, err := nodes.DeleteSelectionStatements(ctx, []string{created.ID}, nil)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := store.Transaction(ctx, deletion.Statements); err != nil {
		test.Fatal(err)
	}
	if err := nodes.RestoreNode(ctx, renamed); err != nil {
		test.Fatal(err)
	}
	restored, err := nodes.GetNode(ctx, created.ID)
	if err != nil {
		test.Fatal(err)
	}
	if restored.Name != "主镜头" || restored.NameIsAuto {
		test.Fatalf("restored name = %#v", restored)
	}
}

func TestContentReplacementAndVersionSwitchKeepManualName(test *testing.T) {
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStore(test)
	firstAsset := importNamedImage(test, assets, "naming", "first.png")
	secondAsset := importNamedImage(test, assets, "naming", "second.png")
	created, err := nodes.CreateNode(ctx, "naming", "image")
	if err != nil {
		test.Fatal(err)
	}
	created, err = nodes.FillEmptyNodeFromAsset(ctx, created.ID, firstAsset.ID)
	if err != nil {
		test.Fatal(err)
	}
	created, err = nodes.RenameNode(ctx, created.ID, "主镜头")
	if err != nil {
		test.Fatal(err)
	}
	created, err = nodes.SetNodeContent(ctx, created.ID, secondAsset.ID)
	if err != nil {
		test.Fatal(err)
	}
	if created.Name != "主镜头" || created.NameIsAuto {
		test.Fatalf("replacement changed name = %#v", created)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_versions(
			id,project_id,node_id,version_number,output_asset_id,created_at
		) VALUES('version-main','naming',?,1,?,1)`,
		Args: []any{created.ID, firstAsset.ID},
	}}); err != nil {
		test.Fatal(err)
	}
	created, err = nodes.SelectNodeVersion(ctx, created.ID, "version-main")
	if err != nil {
		test.Fatal(err)
	}
	if created.Name != "主镜头" || created.NameIsAuto || created.SelectedVersionID != "version-main" {
		test.Fatalf("version switch changed name = %#v", created)
	}
}
