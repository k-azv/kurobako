package library_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

type projectCheckerFunc func(context.Context, string) (bool, error)

func (fn projectCheckerFunc) ProjectExists(ctx context.Context, id string) (bool, error) {
	return fn(ctx, id)
}

type nodeContentCheckerFunc func(ctx context.Context, nodeID, assetID, nodeKind string) error

func (fn nodeContentCheckerFunc) VerifyCurrentNodeContent(ctx context.Context, n, a, k string) error {
	return fn(ctx, n, a, k)
}

type libraryFixture struct {
	ctx     context.Context
	store   *platform.Store
	media   *platform.MediaServer
	changes *platform.Changes
	assets  *asset.Service
	service *library.Service
}

func openLibraryFixture(t *testing.T) *libraryFixture {
	t.Helper()
	store := testkit.OpenStore(t, append(append(project.Migrations(), asset.Migrations()...), library.Migrations()...)...)
	media := testkit.NewMediaServer(t)
	changes := testkit.NewChanges(t)
	assets := asset.New(store, changes, media)
	assets.RegisterProjectChecker(projectCheckerFunc(func(_ context.Context, projectID string) (bool, error) {
		return projectID == "project" || projectID == "other-project", nil
	}))
	service := library.New(store, assets, changes)
	assets.RegisterBlobHolderChecker(service)
	return &libraryFixture{
		ctx: context.Background(), store: store, media: media,
		changes: changes, assets: assets, service: service,
	}
}

func (f *libraryFixture) attachNodeContents(current map[string]string) {
	f.service.AttachNodeContent(nodeContentCheckerFunc(func(_ context.Context, nodeID, assetID, _ string) error {
		if current[nodeID] != assetID {
			return errors.New("stale node content")
		}
		return nil
	}))
}

func (f *libraryFixture) projectImage(t *testing.T, projectID, name string) asset.Asset {
	t.Helper()
	record, err := f.assets.ImportImageFile(f.ctx, projectID, testkit.WritePNG(t, "", name, 4, 3))
	if err != nil {
		t.Fatal(err)
	}
	return record
}

func (f *libraryFixture) recordMetadata(t *testing.T, output asset.Asset, inputs []asset.AssetMetadataInput) {
	t.Helper()
	if err := f.assets.RecordAssetMetadata(f.ctx, asset.AssetMetadata{
		AssetID: output.ID, ProjectID: output.ProjectID, ProviderID: "provider",
		ModelID: "model", InputMode: "reference", Prompt: asset.ArchivedPromptTokensFromText("生成提示词"),
		ParamsJSON: `{"duration":"5"}`, Inputs: inputs,
	}); err != nil {
		t.Fatal(err)
	}
}

func TestLibraryBlobHoldersAndProjectDeletion(t *testing.T) {
	t.Parallel()
	f := openLibraryFixture(t)
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{
		{SQL: "INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,created_at) VALUES('shared','image','image/png','shared.png',1,1)"},
		{SQL: "INSERT INTO library_asset_items(id,scope,project_id,kind,name,blob_id,created_at,updated_at) VALUES('asset-z','project','project','image','Z','shared',1,1),('asset-a','project','project','image','A','shared',1,1)"},
		{SQL: "INSERT INTO saved_prompts(id,scope,project_id,name,node_kind,created_at,updated_at) VALUES('prompt-global','global',NULL,'全局','image',1,1),('prompt-project','project','project','项目','image',1,1)"},
		{SQL: "INSERT INTO saved_prompt_attachments(id,saved_prompt_id,slot_index,role,kind,name,blob_id) VALUES('attach-z','prompt-project',0,'reference','image','项目参考','shared'),('attach-a','prompt-global',0,'reference','image','全局参考','shared')"},
		{SQL: "INSERT INTO library_folders(id,scope,project_id,name,created_at,updated_at) VALUES('folder','project','project','项目目录',1,1),('global','global',NULL,'全局目录',1,1)"},
	}); err != nil {
		t.Fatal(err)
	}
	svc := library.New(f.store, nil, nil)
	holders, err := svc.BlobHolders(f.ctx, "shared")
	if err != nil {
		t.Fatal(err)
	}
	want := []asset.BlobHolder{
		{Scope: "library_asset_item", HolderID: "asset-a", ProjectID: "project"},
		{Scope: "library_asset_item", HolderID: "asset-z", ProjectID: "project"},
		{Scope: "saved_prompt_attachment", HolderID: "attach-a"},
		{Scope: "saved_prompt_attachment", HolderID: "attach-z", ProjectID: "project"},
	}
	if !slices.Equal(holders, want) {
		t.Fatalf("holders = %#v, want %#v", holders, want)
	}
	stmts, blobIDs, err := svc.DeleteProjectStatements(f.ctx, "project")
	if err != nil || len(blobIDs) != 1 || blobIDs[0] != "shared" || len(stmts) != 5 {
		t.Fatalf("DeleteProjectStatements = %d stmts, blobs=%v, err=%v", len(stmts), blobIDs, err)
	}
	if _, err := f.store.Transaction(f.ctx, stmts); err != nil {
		t.Fatal(err)
	}
	rows, err := f.store.Query(f.ctx, "SELECT id,scope FROM library_folders ORDER BY id")
	if err != nil || len(rows.Values) != 1 || rows.Values[0][0] != "global" || rows.Values[0][1] != "global" {
		t.Fatalf("global folder = %#v, err=%v", rows.Values, err)
	}
}

func TestFolderTreeCRUDAndDeleteGuards(t *testing.T) {
	t.Parallel()
	f := openLibraryFixture(t)
	parent, err := f.service.CreateFolder(f.ctx, library.CreateFolderInput{
		Scope: library.ScopeProject, ProjectID: "project", Name: "父目录",
	})
	if err != nil {
		t.Fatal(err)
	}
	child, err := f.service.CreateFolder(f.ctx, library.CreateFolderInput{
		Scope: library.ScopeProject, ProjectID: "project", ParentID: parent.ID, Name: "子目录",
	})
	if err != nil || child.ParentID != parent.ID {
		t.Fatalf("child = %#v, err=%v", child, err)
	}
	if renamed, err := f.service.RenameFolder(f.ctx, parent.ID, "  重命名目录  "); err != nil || renamed.Name != "重命名目录" {
		t.Fatalf("renamed = %#v, err=%v", renamed, err)
	}
	if _, err := f.service.RenameFolder(f.ctx, parent.ID, "   "); err == nil {
		t.Fatal("empty folder name accepted")
	}
	if _, err := f.service.RenameFolder(f.ctx, "missing", "名称"); !errors.Is(err, library.ErrFolderNotFound) {
		t.Fatalf("rename missing = %v", err)
	}

	global, _ := f.service.CreateFolder(f.ctx, library.CreateFolderInput{Scope: library.ScopeGlobal, Name: "全局目录"})
	other, _ := f.service.CreateFolder(f.ctx, library.CreateFolderInput{Scope: library.ScopeProject, ProjectID: "other-project", Name: "其他"})

	for _, tc := range []struct {
		name      string
		id, dstID string
		wantErr   error
	}{
		{"self_move", child.ID, child.ID, library.ErrFolderCycle},
		{"ancestor_move", parent.ID, child.ID, library.ErrFolderCycle},
		{"cross_scope", child.ID, global.ID, library.ErrScopeMismatch},
		{"cross_project", child.ID, other.ID, library.ErrScopeMismatch},
	} {
		if _, err := f.service.MoveFolder(f.ctx, tc.id, tc.dstID); !errors.Is(err, tc.wantErr) {
			t.Errorf("%s: err = %v, want %v", tc.name, err, tc.wantErr)
		}
	}
	if moved, err := f.service.MoveFolder(f.ctx, child.ID, ""); err != nil || moved.ParentID != "" {
		t.Fatalf("move to root = %#v, %v", moved, err)
	}
	if moved, err := f.service.MoveFolder(f.ctx, child.ID, parent.ID); err != nil || moved.ParentID != parent.ID {
		t.Fatalf("move under parent = %#v, %v", moved, err)
	}

	if _, err := f.service.CreateFolder(f.ctx, library.CreateFolderInput{Scope: library.ScopeProject, ProjectID: "missing", Name: "无效"}); err == nil {
		t.Fatal("missing project accepted")
	}
	for _, tc := range []struct {
		in      library.CreateFolderInput
		wantErr error
	}{
		{library.CreateFolderInput{Scope: library.ScopeProject, ProjectID: "project", ParentID: global.ID, Name: "跨范围"}, library.ErrScopeMismatch},
		{library.CreateFolderInput{Scope: library.ScopeProject, ProjectID: "project", ParentID: "missing", Name: "缺失"}, library.ErrFolderNotFound},
		{library.CreateFolderInput{Scope: library.ScopeGlobal, ProjectID: "project", Name: "带项目全局"}, library.ErrScopeMismatch},
	} {
		if _, err := f.service.CreateFolder(f.ctx, tc.in); !errors.Is(err, tc.wantErr) {
			t.Errorf("CreateFolder(%+v) = %v, want %v", tc.in, err, tc.wantErr)
		}
	}
	if err := f.service.DeleteFolder(f.ctx, parent.ID); !errors.Is(err, library.ErrFolderNotEmpty) {
		t.Fatalf("delete folder with child = %v", err)
	}
	if err := f.service.DeleteFolder(f.ctx, child.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.service.DeleteFolder(f.ctx, parent.ID); err != nil {
		t.Fatal(err)
	}

	t.Run("delete_rejects_item_and_prompt", func(t *testing.T) {
		t.Parallel()
		fx := openLibraryFixture(t)
		folder, _ := fx.service.CreateFolder(fx.ctx, library.CreateFolderInput{Scope: library.ScopeProject, ProjectID: "project", Name: "目录"})
		item, err := fx.service.ImportMediaFile(fx.ctx, library.ImportLibraryMediaInput{
			Scope: library.ScopeProject, ProjectID: "project", FolderID: folder.ID,
			SourcePath: testkit.WritePNG(t, "", "f.png", 3, 2), Name: "素材",
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := fx.service.DeleteFolder(fx.ctx, folder.ID); !errors.Is(err, library.ErrFolderNotEmpty) {
			t.Fatalf("delete with item = %v", err)
		}
		_ = fx.service.DeleteAssetItem(fx.ctx, item.ID)

		out := fx.projectImage(t, "project", "po.png")
		in := fx.projectImage(t, "project", "pi.png")
		fx.recordMetadata(t, out, []asset.AssetMetadataInput{{SlotIndex: 0, Role: "reference", Kind: "image", Name: "pi.png", InputAssetID: in.ID, InputBlobID: in.BlobID}})
		fx.attachNodeContents(map[string]string{"n1": out.ID})
		prompt, err := fx.service.SavePromptFromAsset(fx.ctx, library.SavePromptFromAssetInput{
			Scope: library.ScopeProject, ProjectID: "project", FolderID: folder.ID,
			SourceNodeID: "n1", SourceAssetID: out.ID, Name: "提示词", SelectedSlotIndices: []int{0},
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := fx.service.DeleteFolder(fx.ctx, folder.ID); !errors.Is(err, library.ErrFolderNotEmpty) {
			t.Fatalf("delete with prompt = %v", err)
		}
		_ = fx.service.DeleteSavedPrompt(fx.ctx, prompt.ID)
		if err := fx.service.DeleteFolder(fx.ctx, folder.ID); err != nil {
			t.Fatal(err)
		}
	})
}

func TestImportAndSaveAssetsAndListLibrary(t *testing.T) {
	t.Parallel()
	t.Run("rejects_invalid_target_without_orphans", func(t *testing.T) {
		t.Parallel()
		f := openLibraryFixture(t)
		src := testkit.WritePNG(t, "", "orphan.png", 3, 2)
		for _, in := range []library.ImportLibraryMediaInput{
			{Scope: library.ScopeProject, ProjectID: "project", FolderID: "missing", SourcePath: src},
			{Scope: library.ScopeProject, ProjectID: "missing", SourcePath: src},
			{Scope: library.ScopeGlobal, ProjectID: "project", SourcePath: src},
		} {
			if _, err := f.service.ImportMediaFile(f.ctx, in); err == nil {
				t.Fatalf("invalid import %+v succeeded", in)
			}
			if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM blobs") != 0 ||
				testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM library_asset_items") != 0 {
				t.Fatal("orphan DB rows created on failed import")
			}
			if entries, _ := os.ReadDir(f.media.Root()); len(entries) != 0 {
				t.Fatalf("orphan files created: %d", len(entries))
			}
		}
	})

	t.Run("crud_save_list_and_blob_lifecycle", func(t *testing.T) {
		t.Parallel()
		f := openLibraryFixture(t)
		projFolder, _ := f.service.CreateFolder(f.ctx, library.CreateFolderInput{Scope: library.ScopeProject, ProjectID: "project", Name: "项目"})
		globFolder, _ := f.service.CreateFolder(f.ctx, library.CreateFolderInput{Scope: library.ScopeGlobal, Name: "全局"})

		imported, err := f.service.ImportMediaFile(f.ctx, library.ImportLibraryMediaInput{
			Scope: library.ScopeProject, ProjectID: "project",
			SourcePath: testkit.WritePNG(t, "", "imp.png", 5, 4), Name: "导入素材",
		})
		if err != nil || imported.Media == nil || imported.Media.Width != 5 || imported.Media.MediaURL == "" {
			t.Fatalf("imported = %#v, err=%v", imported, err)
		}
		if got, err := f.service.GetAssetItem(f.ctx, imported.ID); err != nil || got.Media == nil || got.Media.Name != "导入素材" {
			t.Fatalf("GetAssetItem = %#v, err=%v", got, err)
		}
		if _, err := f.service.GetAssetItem(f.ctx, "missing"); !errors.Is(err, library.ErrItemNotFound) {
			t.Fatalf("missing item = %v", err)
		}
		if renamed, err := f.service.RenameAssetItem(f.ctx, imported.ID, " 重命名 "); err != nil || renamed.Media.Name != "重命名" {
			t.Fatalf("RenameAssetItem = %#v, err=%v", renamed, err)
		}

		textAsset, _ := f.assets.CreateText(f.ctx, "project", "剧本正文")
		textItem, err := f.service.SaveProjectAssetToLibrary(f.ctx, library.SaveAssetToLibraryInput{
			Scope: library.ScopeProject, ProjectID: "project", FolderID: projFolder.ID, AssetID: textAsset.ID, Name: "剧本",
		})
		if err != nil || textItem.Kind != "text" || textItem.TextBody != "剧本正文" {
			t.Fatalf("textItem = %#v, err=%v", textItem, err)
		}
		otherMedia := f.projectImage(t, "other-project", "global.png")
		globalItem, err := f.service.SaveProjectAssetToLibrary(f.ctx, library.SaveAssetToLibraryInput{
			Scope: library.ScopeGlobal, FolderID: globFolder.ID, AssetID: otherMedia.ID, Name: "全局图",
		})
		if err != nil || globalItem.Scope != library.ScopeGlobal || globalItem.ProjectID != "" {
			t.Fatalf("globalItem = %#v, err=%v", globalItem, err)
		}
		if textItem, err := f.service.SaveTextToLibrary(f.ctx, library.SaveTextToLibraryInput{
			Scope: library.ScopeGlobal, FolderID: globFolder.ID, Name: "全局文本", TextBody: "全局正文",
		}); err != nil {
			t.Fatal(err)
		} else if got, err := f.service.GetAssetItem(f.ctx, textItem.ID); err != nil || got.TextBody != "全局正文" || got.Media != nil {
			t.Fatalf("GetAssetItem(text) = %#v, err=%v", got, err)
		}

		if mediaItems, err := f.service.ListMediaItems(f.ctx, "project"); err != nil || len(mediaItems) != 2 {
			t.Fatalf("ListMediaItems = %#v, err=%v", mediaItems, err)
		}
		if snap, err := f.service.ListLibrary(f.ctx, library.ScopeProject, "project"); err != nil || len(snap.AssetItems) != 2 {
			t.Fatalf("ListLibrary project = %#v, err=%v", snap, err)
		}
		if snap, err := f.service.ListLibrary(f.ctx, library.ScopeGlobal, ""); err != nil || len(snap.AssetItems) != 2 {
			t.Fatalf("ListLibrary global = %#v, err=%v", snap, err)
		}

		// Invalid saves/moves/renames and move-to-root.
		if _, err := f.service.SaveProjectAssetToLibrary(f.ctx, library.SaveAssetToLibraryInput{Scope: library.ScopeProject, ProjectID: "project", FolderID: globFolder.ID, AssetID: textAsset.ID}); !errors.Is(err, library.ErrScopeMismatch) {
			t.Fatalf("cross-scope folder = %v", err)
		}
		if _, err := f.service.SaveProjectAssetToLibrary(f.ctx, library.SaveAssetToLibraryInput{Scope: library.ScopeProject, ProjectID: "project", FolderID: "missing", AssetID: textAsset.ID}); !errors.Is(err, library.ErrFolderNotFound) {
			t.Fatalf("missing folder = %v", err)
		}
		if _, err := f.service.SaveTextToLibrary(f.ctx, library.SaveTextToLibraryInput{Scope: library.ScopeProject, ProjectID: "missing", FolderID: projFolder.ID, Name: "无效", TextBody: "正文"}); err == nil {
			t.Fatal("missing project accepted")
		}
		if _, err := f.service.SaveTextToLibrary(f.ctx, library.SaveTextToLibraryInput{Scope: library.ScopeGlobal, Name: "   ", TextBody: "无名称"}); err == nil {
			t.Fatal("empty text item name accepted")
		}
		if _, err := f.service.ListLibrary(f.ctx, library.ScopeProject, ""); err == nil {
			t.Fatal("project scope without project id accepted")
		}
		if _, err := f.service.ListMediaItems(f.ctx, "missing"); err == nil {
			t.Fatal("missing project media list accepted")
		}
		if _, err := f.service.MoveAssetItem(f.ctx, textItem.ID, globFolder.ID); !errors.Is(err, library.ErrScopeMismatch) {
			t.Fatalf("cross-scope move = %v", err)
		}
		if moved, err := f.service.MoveAssetItem(f.ctx, textItem.ID, ""); err != nil || moved.FolderID != "" {
			t.Fatalf("move to root = %#v, err=%v", moved, err)
		}
		if _, err := f.service.RenameAssetItem(f.ctx, textItem.ID, "   "); err == nil {
			t.Fatal("empty item name accepted")
		}
		if _, err := f.service.ListLibrary(f.ctx, library.ScopeGlobal, "project"); !errors.Is(err, library.ErrScopeMismatch) {
			t.Fatalf("global list with project = %v", err)
		}

		// Sole-holder & shared blob cleanup only deletes when last holder is gone.
		sole, err := f.service.ImportMediaFile(f.ctx, library.ImportLibraryMediaInput{
			Scope: library.ScopeGlobal, SourcePath: testkit.WritePNG(t, "", "sole.png", 2, 2), Name: "独占素材",
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := f.service.DeleteAssetItem(f.ctx, sole.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := f.assets.GetBlob(f.ctx, sole.BlobID); err == nil {
			t.Fatal("sole-holder blob remained")
		}

		// Shared blob cleanup only deletes when last holder is gone.
		libOnly, err := f.service.ImportMediaFile(f.ctx, library.ImportLibraryMediaInput{
			Scope: library.ScopeGlobal, SourcePath: testkit.WritePNG(t, "", "lib-shared.png", 6, 5), Name: "共享素材",
		})
		if err != nil {
			t.Fatal(err)
		}
		shared, _ := f.assets.ReuseBlobInProject(f.ctx, "project", libOnly.BlobID, "shared.png")
		blob, _ := f.assets.GetBlob(f.ctx, libOnly.BlobID)
		managedPath := filepath.Join(f.media.Root(), filepath.FromSlash(blob.RelativePath))
		if err := f.service.DeleteAssetItem(f.ctx, libOnly.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(managedPath); err != nil {
			t.Fatalf("shared blob deleted prematurely: %v", err)
		}
		if err := f.assets.DeleteAsset(f.ctx, shared.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(managedPath); !os.IsNotExist(err) {
			t.Fatalf("shared blob survived after last holder: %v", err)
		}
		if err := f.service.DeleteAssetItem(f.ctx, libOnly.ID); !errors.Is(err, library.ErrItemNotFound) {
			t.Fatalf("second delete = %v", err)
		}
	})
}

func TestLibraryMutationsChangesAndNilDeps(t *testing.T) {
	t.Parallel()
	f := openLibraryFixture(t)
	rec := testkit.NewChangeRecorder(t, f.changes)

	folder, _ := f.service.CreateFolder(f.ctx, library.CreateFolderInput{Scope: library.ScopeProject, ProjectID: "project", Name: "目录"})
	_, _ = f.service.RenameFolder(f.ctx, folder.ID, "新目录")
	item, _ := f.service.SaveTextToLibrary(f.ctx, library.SaveTextToLibraryInput{Scope: library.ScopeProject, ProjectID: "project", FolderID: folder.ID, Name: "剧本", TextBody: "正文"})
	_, _ = f.service.RenameAssetItem(f.ctx, item.ID, "新剧本")
	_ = f.service.DeleteAssetItem(f.ctx, item.ID)
	_ = f.service.DeleteFolder(f.ctx, folder.ID)

	out := f.projectImage(t, "project", "co.png")
	in := f.projectImage(t, "project", "ci.png")
	f.recordMetadata(t, out, []asset.AssetMetadataInput{{SlotIndex: 0, Role: "reference", Kind: "image", Name: "ci.png", InputAssetID: in.ID, InputBlobID: in.BlobID}})
	f.attachNodeContents(map[string]string{"nc": out.ID})
	prompt, _ := f.service.SavePromptFromAsset(f.ctx, library.SavePromptFromAssetInput{Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "nc", SourceAssetID: out.ID, Name: "提示词", SelectedSlotIndices: []int{0}})
	_, _ = f.service.RenameSavedPrompt(f.ctx, prompt.ID, "新提示词")
	_ = f.service.DeleteSavedPrompt(f.ctx, prompt.ID)

	var libKinds []string
	for _, ev := range rec.Snapshot() {
		if ev.Resource == platform.LibraryResource {
			libKinds = append(libKinds, ev.Kind)
		}
	}
	want := []string{"created", "updated", "created", "updated", "deleted", "deleted", "created", "updated", "deleted"}
	if !slices.Equal(libKinds, want) {
		t.Fatalf("library change kinds = %v, want %v", libKinds, want)
	}

	nilSvc := library.New(testkit.OpenStore(t, append(append(project.Migrations(), asset.Migrations()...), library.Migrations()...)...), nil, nil)
	gf, err := nilSvc.CreateFolder(f.ctx, library.CreateFolderInput{Scope: library.ScopeGlobal, Name: "全局"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := nilSvc.ListLibrary(f.ctx, library.ScopeGlobal, ""); err == nil {
		t.Fatal("ListLibrary succeeded without asset service")
	}
	if _, err := nilSvc.SaveTextToLibrary(f.ctx, library.SaveTextToLibraryInput{Scope: library.ScopeProject, ProjectID: "project", Name: "p", TextBody: "b"}); err == nil {
		t.Fatal("project save succeeded without asset service")
	}
	if _, err := nilSvc.SaveTextToLibrary(f.ctx, library.SaveTextToLibraryInput{Scope: library.ScopeGlobal, Name: "g", TextBody: "b"}); err != nil {
		t.Fatal(err)
	}
	if err := nilSvc.DeleteFolder(f.ctx, gf.ID); err != nil {
		t.Fatal(err)
	}
}

func TestAuthorizedMediaItemReads(t *testing.T) {
	t.Parallel()
	f := openLibraryFixture(t)
	projMedia := f.projectImage(t, "project", "ap.png")
	globMedia := f.projectImage(t, "other-project", "ag.png")
	projItem, _ := f.service.SaveProjectAssetToLibrary(f.ctx, library.SaveAssetToLibraryInput{Scope: library.ScopeProject, ProjectID: "project", AssetID: projMedia.ID, Name: "项目媒体"})
	globItem, _ := f.service.SaveProjectAssetToLibrary(f.ctx, library.SaveAssetToLibraryInput{Scope: library.ScopeGlobal, AssetID: globMedia.ID, Name: "全局媒体"})
	projText, _ := f.service.SaveTextToLibrary(f.ctx, library.SaveTextToLibraryInput{Scope: library.ScopeProject, ProjectID: "project", Name: "项目文本", TextBody: "正文"})
	globText, _ := f.service.SaveTextToLibrary(f.ctx, library.SaveTextToLibraryInput{Scope: library.ScopeGlobal, Name: "全局文本", TextBody: "正文"})

	for _, tc := range []struct {
		name, itemID, projectID, wantScope string
		wantErr                            error
		wantCode                           string
	}{
		{"same_project", projItem.ID, "project", library.ScopeProject, nil, ""},
		{"global_from_project", globItem.ID, "project", library.ScopeGlobal, nil, ""},
		{"global_empty_project", globItem.ID, "", library.ScopeGlobal, nil, ""},
		{"cross_project_media", projItem.ID, "other-project", "", library.ErrScopeMismatch, ""},
		{"empty_project_media", projItem.ID, "", "", library.ErrScopeMismatch, ""},
		{"cross_project_text", projText.ID, "other-project", "", library.ErrScopeMismatch, ""},
		{"empty_project_text", projText.ID, "", "", library.ErrScopeMismatch, ""},
		{"same_project_text_rejected", projText.ID, "project", "", nil, "library_non_media_item"},
		{"global_text_rejected", globText.ID, "other-project", "", nil, "library_non_media_item"},
		{"missing_item", "missing-item", "project", "", library.ErrItemNotFound, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := f.service.GetAuthorizedMediaItem(f.ctx, tc.itemID, tc.projectID)
			switch {
			case tc.wantErr != nil:
				if !errors.Is(err, tc.wantErr) {
					t.Fatalf("err = %v, want %v", err, tc.wantErr)
				}
			case tc.wantCode != "":
				if appErr, ok := platform.AsAppError(err); err == nil || !ok || appErr.Code != tc.wantCode {
					t.Fatalf("err = %v, want code %q", err, tc.wantCode)
				}
			default:
				if err != nil || got.Scope != tc.wantScope || got.Media == nil || got.Media.Width != 4 {
					t.Fatalf("got = %#v, err = %v", got, err)
				}
			}
		})
	}

	if _, err := library.New(f.store, nil, f.changes).GetAuthorizedMediaItem(f.ctx, projItem.ID, "project"); err == nil {
		t.Fatal("without assets unexpectedly succeeded")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "asset_service_unavailable" {
		t.Fatalf("without assets = %v", err)
	}
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{
		{SQL: "INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,width,height,duration_ms,fps,created_at) VALUES('bad-blob','image','image/png','bad.png',1,'bad',1,0,0,1)"},
		{SQL: "INSERT INTO library_asset_items(id,scope,project_id,kind,name,blob_id,created_at,updated_at) VALUES('bad-item','project','project','image','损坏','bad-blob',1,1)"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.GetAuthorizedMediaItem(f.ctx, "bad-item", "project"); err == nil || err.Error() != "asset: stored blob has unexpected column types" {
		t.Fatalf("malformed hydration = %v", err)
	}
}
