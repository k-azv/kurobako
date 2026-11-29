package library_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/platform"
)

func TestLibraryBlobHoldersAndProjectDeletion(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "library.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	if err := store.Migrate(ctx, append(asset.Migrations(), library.Migrations()...)...); err != nil {
		test.Fatal(err)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{
		{SQL: "INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,created_at) VALUES('blob','image','image/png','blob.png',1,1)"},
		{SQL: "INSERT INTO library_asset_items(id,scope,project_id,kind,name,blob_id,created_at,updated_at) VALUES('item','project','p','image','项目素材','blob',1,1)"},
		{SQL: "INSERT INTO saved_prompts(id,scope,project_id,name,node_kind,created_at,updated_at) VALUES('prompt','project','p','提示词','image',1,1)"},
		{SQL: "INSERT INTO saved_prompt_attachments(id,saved_prompt_id,slot_index,role,kind,name,blob_id) VALUES('attachment','prompt',0,'reference','image','参考','blob')"},
		{SQL: "INSERT INTO library_folders(id,scope,project_id,name,created_at,updated_at) VALUES('folder','project','p','项目目录',1,1)"},
		{SQL: "INSERT INTO library_folders(id,scope,name,created_at,updated_at) VALUES('global','global','全局目录',1,1)"},
	}); err != nil {
		test.Fatal(err)
	}
	service := library.New(store, nil, nil)
	holders, err := service.BlobHolders(ctx, "blob")
	if err != nil {
		test.Fatal(err)
	}
	if len(holders) != 2 {
		test.Fatalf("holders = %#v, want two", holders)
	}
	statements, blobIDs, err := service.DeleteProjectStatements(ctx, "p")
	if err != nil {
		test.Fatal(err)
	}
	if len(blobIDs) != 1 || blobIDs[0] != "blob" || len(statements) != 4 {
		test.Fatalf("cleanup = %#v %#v", statements, blobIDs)
	}
	if _, err := store.Transaction(ctx, statements); err != nil {
		test.Fatal(err)
	}
	rows, err := store.Query(ctx, "SELECT id,scope FROM library_folders ORDER BY id")
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0] != "global" || rows.Values[0][1] != "global" {
		test.Fatalf("global folder was not preserved: %#v", rows.Values)
	}
}

func TestLibraryBlobHoldersPreserveScopeOrderAndGlobalProject(test *testing.T) {
	fixture := openLibraryFixture(test)
	ctx := fixture.ctx
	if _, err := fixture.store.Transaction(ctx, []sqlite.Statement{
		{SQL: "INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,created_at) VALUES('shared','image','image/png','shared.png',1,1)"},
		{SQL: `INSERT INTO library_asset_items(
			id,scope,project_id,kind,name,blob_id,created_at,updated_at
		) VALUES('asset-z','project','project','image','项目素材','shared',1,1)`},
		{SQL: `INSERT INTO library_asset_items(
			id,scope,project_id,kind,name,blob_id,created_at,updated_at
		) VALUES('asset-a','project','project','image','项目素材','shared',1,1)`},
		{SQL: `INSERT INTO saved_prompts(
			id,scope,project_id,name,node_kind,created_at,updated_at
		) VALUES('prompt-global','global',NULL,'全局提示词','image',1,1)`},
		{SQL: `INSERT INTO saved_prompts(
			id,scope,project_id,name,node_kind,created_at,updated_at
		) VALUES('prompt-project','project','project','项目提示词','image',1,1)`},
		{SQL: `INSERT INTO saved_prompt_attachments(
			id,saved_prompt_id,slot_index,role,kind,name,blob_id
		) VALUES('attach-z','prompt-project',0,'reference','image','项目参考','shared')`},
		{SQL: `INSERT INTO saved_prompt_attachments(
			id,saved_prompt_id,slot_index,role,kind,name,blob_id
		) VALUES('attach-a','prompt-global',0,'reference','image','全局参考','shared')`},
	}); err != nil {
		test.Fatal(err)
	}
	holders, err := library.New(fixture.store, nil, nil).BlobHolders(ctx, "shared")
	if err != nil {
		test.Fatal(err)
	}
	want := []asset.BlobHolder{
		{Scope: "library_asset_item", HolderID: "asset-a", ProjectID: "project"},
		{Scope: "library_asset_item", HolderID: "asset-z", ProjectID: "project"},
		{Scope: "saved_prompt_attachment", HolderID: "attach-a"},
		{Scope: "saved_prompt_attachment", HolderID: "attach-z", ProjectID: "project"},
	}
	if !slices.Equal(holders, want) {
		test.Fatalf("holders = %#v, want %#v", holders, want)
	}
}

type projectCheckerFunc func(context.Context, string) (bool, error)

func (checker projectCheckerFunc) ProjectExists(ctx context.Context, projectID string) (bool, error) {
	return checker(ctx, projectID)
}

type nodeContentCheckerFunc func(ctx context.Context, nodeID, assetID, nodeKind string) error

func (checker nodeContentCheckerFunc) VerifyCurrentNodeContent(ctx context.Context, nodeID, assetID, nodeKind string) error {
	return checker(ctx, nodeID, assetID, nodeKind)
}

func (fixture *libraryFixture) attachNodeContents(current map[string]string) {
	fixture.service.AttachNodeContent(nodeContentCheckerFunc(func(_ context.Context, nodeID, assetID, _ string) error {
		if current[nodeID] != assetID {
			return errors.New("stale node content")
		}
		return nil
	}))
}

type libraryFixture struct {
	ctx     context.Context
	store   *platform.Store
	media   *platform.MediaServer
	changes *platform.Changes
	assets  *asset.Service
	service *library.Service
}

func openLibraryFixture(test *testing.T) *libraryFixture {
	test.Helper()
	ctx := context.Background()
	root := test.TempDir()
	store, err := platform.OpenStore(ctx, filepath.Join(root, "library.db"))
	if err != nil {
		test.Fatal(err)
	}
	if err := store.Migrate(ctx, append(asset.Migrations(), library.Migrations()...)...); err != nil {
		_ = store.Close()
		test.Fatal(err)
	}
	media, err := platform.NewMediaServer(filepath.Join(root, "media"))
	if err != nil {
		_ = store.Close()
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, media)
	assets.RegisterProjectChecker(projectCheckerFunc(func(_ context.Context, projectID string) (bool, error) {
		return projectID == "project" || projectID == "other-project", nil
	}))
	service := library.New(store, assets, changes)
	assets.RegisterBlobHolderChecker(service)
	fixture := &libraryFixture{
		ctx: ctx, store: store, media: media, changes: changes,
		assets: assets, service: service,
	}
	test.Cleanup(func() {
		_ = store.Close()
		_ = media.Close()
	})
	return fixture
}

func pngBytes(test *testing.T, width, height int) []byte {
	test.Helper()
	var buffer bytes.Buffer
	if err := png.Encode(&buffer, image.NewRGBA(image.Rect(0, 0, width, height))); err != nil {
		test.Fatal(err)
	}
	return buffer.Bytes()
}

func writePNGFile(test *testing.T, name string, width, height int) string {
	test.Helper()
	target := filepath.Join(test.TempDir(), name)
	if err := os.WriteFile(target, pngBytes(test, width, height), 0o600); err != nil {
		test.Fatal(err)
	}
	return target
}

func (fixture *libraryFixture) projectImage(test *testing.T, projectID, name string) asset.Asset {
	test.Helper()
	record, err := fixture.assets.ImportImageFile(fixture.ctx, projectID, writePNGFile(test, name, 4, 3))
	if err != nil {
		test.Fatal(err)
	}
	return record
}

func (fixture *libraryFixture) recordMetadata(test *testing.T, output asset.Asset, inputs []asset.AssetMetadataInput) {
	test.Helper()
	if err := fixture.assets.RecordAssetMetadata(fixture.ctx, asset.AssetMetadata{
		AssetID: output.ID, ProjectID: output.ProjectID, ProviderID: "provider",
		ModelID: "model", InputMode: "reference", Prompt: "生成提示词",
		ParamsJSON: `{"duration":"5"}`, Inputs: inputs,
	}); err != nil {
		test.Fatal(err)
	}
}

func TestFolderTreeCRUDAndCycleRejection(test *testing.T) {
	fixture := openLibraryFixture(test)
	ctx := fixture.ctx
	parent, err := fixture.service.CreateFolder(ctx, library.CreateFolderInput{
		Scope: library.ScopeProject, ProjectID: "project", Name: "父目录",
	})
	if err != nil {
		test.Fatal(err)
	}
	child, err := fixture.service.CreateFolder(ctx, library.CreateFolderInput{
		Scope: library.ScopeProject, ProjectID: "project", ParentID: parent.ID, Name: "子目录",
	})
	if err != nil {
		test.Fatal(err)
	}
	if child.ParentID != parent.ID {
		test.Fatalf("child = %#v", child)
	}
	renamed, err := fixture.service.RenameFolder(ctx, parent.ID, "  重命名目录  ")
	if err != nil {
		test.Fatal(err)
	}
	if renamed.Name != "重命名目录" {
		test.Fatalf("renamed folder = %#v", renamed)
	}
	if _, err := fixture.service.RenameFolder(ctx, parent.ID, "   "); err == nil {
		test.Fatal("empty folder name was accepted")
	}
	if _, err := fixture.service.RenameFolder(ctx, "missing", "名称"); !errors.Is(err, library.ErrFolderNotFound) {
		test.Fatalf("rename missing folder = %v", err)
	}

	global, err := fixture.service.CreateFolder(ctx, library.CreateFolderInput{
		Scope: library.ScopeGlobal, Name: "全局目录",
	})
	if err != nil {
		test.Fatal(err)
	}
	other, err := fixture.service.CreateFolder(ctx, library.CreateFolderInput{
		Scope: library.ScopeProject, ProjectID: "other-project", Name: "其他项目目录",
	})
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.service.MoveFolder(ctx, child.ID, child.ID); !errors.Is(err, library.ErrFolderCycle) {
		test.Fatalf("self move = %v", err)
	}
	if _, err := fixture.service.MoveFolder(ctx, parent.ID, child.ID); !errors.Is(err, library.ErrFolderCycle) {
		test.Fatalf("ancestor move = %v", err)
	}
	if _, err := fixture.service.MoveFolder(ctx, child.ID, global.ID); !errors.Is(err, library.ErrScopeMismatch) {
		test.Fatalf("cross-scope move = %v", err)
	}
	if _, err := fixture.service.MoveFolder(ctx, child.ID, other.ID); !errors.Is(err, library.ErrScopeMismatch) {
		test.Fatalf("cross-project move = %v", err)
	}
	moved, err := fixture.service.MoveFolder(ctx, child.ID, "")
	if err != nil || moved.ParentID != "" {
		test.Fatalf("move to root = %#v, %v", moved, err)
	}
	moved, err = fixture.service.MoveFolder(ctx, child.ID, parent.ID)
	if err != nil || moved.ParentID != parent.ID {
		test.Fatalf("move under parent = %#v, %v", moved, err)
	}

	if _, err := fixture.service.CreateFolder(ctx, library.CreateFolderInput{
		Scope: library.ScopeProject, ProjectID: "missing", Name: "无效",
	}); err == nil {
		test.Fatal("missing project was accepted")
	}
	if _, err := fixture.service.CreateFolder(ctx, library.CreateFolderInput{
		Scope: library.ScopeProject, ProjectID: "project", ParentID: global.ID, Name: "跨范围",
	}); !errors.Is(err, library.ErrScopeMismatch) {
		test.Fatalf("cross-scope parent = %v", err)
	}
	if _, err := fixture.service.CreateFolder(ctx, library.CreateFolderInput{
		Scope: library.ScopeProject, ProjectID: "project", ParentID: "missing", Name: "缺失父目录",
	}); !errors.Is(err, library.ErrFolderNotFound) {
		test.Fatalf("missing parent = %v", err)
	}
	if _, err := fixture.service.CreateFolder(ctx, library.CreateFolderInput{
		Scope: library.ScopeGlobal, ProjectID: "project", Name: "带项目全局",
	}); !errors.Is(err, library.ErrScopeMismatch) {
		test.Fatalf("global folder with project = %v", err)
	}
	snapshot, err := fixture.service.ListLibrary(ctx, library.ScopeProject, "project")
	if err != nil {
		test.Fatal(err)
	}
	if len(snapshot.Folders) != 2 {
		test.Fatalf("project folders = %#v", snapshot.Folders)
	}
}

func TestDeleteFolderRejectsChildrenItemsAndPrompts(test *testing.T) {
	test.Run("child folder", func(test *testing.T) {
		fixture := openLibraryFixture(test)
		root, err := fixture.service.CreateFolder(fixture.ctx, library.CreateFolderInput{
			Scope: library.ScopeProject, ProjectID: "project", Name: "根目录",
		})
		if err != nil {
			test.Fatal(err)
		}
		child, err := fixture.service.CreateFolder(fixture.ctx, library.CreateFolderInput{
			Scope: library.ScopeProject, ProjectID: "project", ParentID: root.ID, Name: "子目录",
		})
		if err != nil {
			test.Fatal(err)
		}
		if err := fixture.service.DeleteFolder(fixture.ctx, root.ID); !errors.Is(err, library.ErrFolderNotEmpty) {
			test.Fatalf("delete non-empty folder = %v", err)
		}
		if err := fixture.service.DeleteFolder(fixture.ctx, child.ID); err != nil {
			test.Fatal(err)
		}
		if err := fixture.service.DeleteFolder(fixture.ctx, root.ID); err != nil {
			test.Fatal(err)
		}
		snapshot, err := fixture.service.ListLibrary(fixture.ctx, library.ScopeProject, "project")
		if err != nil || len(snapshot.Folders) != 0 {
			test.Fatalf("folders after deletion = %#v, %v", snapshot.Folders, err)
		}
	})

	test.Run("asset item", func(test *testing.T) {
		fixture := openLibraryFixture(test)
		folder, err := fixture.service.CreateFolder(fixture.ctx, library.CreateFolderInput{
			Scope: library.ScopeProject, ProjectID: "project", Name: "素材目录",
		})
		if err != nil {
			test.Fatal(err)
		}
		item, err := fixture.service.ImportMediaFile(fixture.ctx, library.ImportLibraryMediaInput{
			Scope: library.ScopeProject, ProjectID: "project", FolderID: folder.ID,
			SourcePath: writePNGFile(test, "folder-item.png", 3, 2), Name: "素材",
		})
		if err != nil {
			test.Fatal(err)
		}
		if err := fixture.service.DeleteFolder(fixture.ctx, folder.ID); !errors.Is(err, library.ErrFolderNotEmpty) {
			test.Fatalf("delete folder with item = %v", err)
		}
		if err := fixture.service.DeleteAssetItem(fixture.ctx, item.ID); err != nil {
			test.Fatal(err)
		}
		if err := fixture.service.DeleteFolder(fixture.ctx, folder.ID); err != nil {
			test.Fatal(err)
		}
	})

	test.Run("saved prompt", func(test *testing.T) {
		fixture := openLibraryFixture(test)
		folder, err := fixture.service.CreateFolder(fixture.ctx, library.CreateFolderInput{
			Scope: library.ScopeProject, ProjectID: "project", Name: "提示词目录",
		})
		if err != nil {
			test.Fatal(err)
		}
		output := fixture.projectImage(test, "project", "prompt-output.png")
		input := fixture.projectImage(test, "project", "prompt-input.png")
		fixture.recordMetadata(test, output, []asset.AssetMetadataInput{{
			SlotIndex: 0, Role: "reference", Kind: "image", Name: "prompt-input.png",
			InputAssetID: input.ID, InputBlobID: input.BlobID,
		}})
		fixture.attachNodeContents(map[string]string{"node-folder-prompt": output.ID})
		prompt, err := fixture.service.SavePromptFromAsset(fixture.ctx, library.SavePromptFromAssetInput{
			Scope: library.ScopeProject, ProjectID: "project", FolderID: folder.ID,
			SourceNodeID: "node-folder-prompt", SourceAssetID: output.ID, Name: "提示词", SelectedSlotIndices: []int{0},
		})
		if err != nil {
			test.Fatal(err)
		}
		if err := fixture.service.DeleteFolder(fixture.ctx, folder.ID); !errors.Is(err, library.ErrFolderNotEmpty) {
			test.Fatalf("delete folder with prompt = %v", err)
		}
		if err := fixture.service.DeleteSavedPrompt(fixture.ctx, prompt.ID); err != nil {
			test.Fatal(err)
		}
		if err := fixture.service.DeleteFolder(fixture.ctx, folder.ID); err != nil {
			test.Fatal(err)
		}
	})
}

func TestImportMediaFileRejectsInvalidTargetWithoutOrphans(test *testing.T) {
	fixture := openLibraryFixture(test)
	source := writePNGFile(test, "orphan.png", 3, 2)
	cases := []struct {
		name  string
		input library.ImportLibraryMediaInput
	}{
		{"missing folder", library.ImportLibraryMediaInput{
			Scope: library.ScopeProject, ProjectID: "project", FolderID: "missing", SourcePath: source,
		}},
		{"missing project", library.ImportLibraryMediaInput{
			Scope: library.ScopeProject, ProjectID: "missing", SourcePath: source,
		}},
		{"global with project", library.ImportLibraryMediaInput{
			Scope: library.ScopeGlobal, ProjectID: "project", SourcePath: source,
		}},
	}
	for _, testCase := range cases {
		test.Run(testCase.name, func(test *testing.T) {
			if _, err := fixture.service.ImportMediaFile(fixture.ctx, testCase.input); err == nil {
				test.Fatal("invalid import succeeded")
			}
			rows, err := fixture.store.Query(fixture.ctx, "SELECT COUNT(*) FROM blobs")
			if err != nil {
				test.Fatal(err)
			}
			if len(rows.Values) != 1 || rows.Values[0][0].(int64) != 0 {
				test.Fatalf("blob rows = %#v", rows.Values)
			}
			rows, err = fixture.store.Query(fixture.ctx, "SELECT COUNT(*) FROM library_asset_items")
			if err != nil {
				test.Fatal(err)
			}
			if len(rows.Values) != 1 || rows.Values[0][0].(int64) != 0 {
				test.Fatalf("library item rows = %#v", rows.Values)
			}
			entries, err := os.ReadDir(fixture.media.Root())
			if err != nil {
				test.Fatal(err)
			}
			if len(entries) != 0 {
				test.Fatalf("managed media entries = %d", len(entries))
			}
		})
	}
}

func TestImportMediaFileCreatesMediaItem(test *testing.T) {
	fixture := openLibraryFixture(test)
	item, err := fixture.service.ImportMediaFile(fixture.ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeProject, ProjectID: "project",
		SourcePath: writePNGFile(test, "imported.png", 5, 4), Name: "导入素材",
	})
	if err != nil {
		test.Fatal(err)
	}
	if item.Kind != "image" || item.BlobID == "" || item.Media == nil ||
		item.Media.Width != 5 || item.Media.Height != 4 || item.Media.MediaURL == "" {
		test.Fatalf("imported item = %#v", item)
	}
	holders, err := fixture.service.BlobHolders(fixture.ctx, item.BlobID)
	if err != nil {
		test.Fatal(err)
	}
	if len(holders) != 1 || holders[0].Scope != "library_asset_item" || holders[0].ProjectID != "project" {
		test.Fatalf("holders = %#v", holders)
	}
	renamed, err := fixture.service.RenameAssetItem(fixture.ctx, item.ID, " 重命名素材 ")
	if err != nil {
		test.Fatal(err)
	}
	if renamed.Media == nil || renamed.Media.Name != "重命名素材" {
		test.Fatalf("renamed media = %#v", renamed.Media)
	}
}

func TestSaveAssetsAndListLibrary(test *testing.T) {
	fixture := openLibraryFixture(test)
	ctx := fixture.ctx
	projectFolder, err := fixture.service.CreateFolder(ctx, library.CreateFolderInput{
		Scope: library.ScopeProject, ProjectID: "project", Name: "项目目录",
	})
	if err != nil {
		test.Fatal(err)
	}
	globalFolder, err := fixture.service.CreateFolder(ctx, library.CreateFolderInput{
		Scope: library.ScopeGlobal, Name: "全局目录",
	})
	if err != nil {
		test.Fatal(err)
	}

	textAsset, err := fixture.assets.CreateText(ctx, "project", "剧本正文")
	if err != nil {
		test.Fatal(err)
	}
	textItem, err := fixture.service.SaveProjectAssetToLibrary(ctx, library.SaveAssetToLibraryInput{
		Scope: library.ScopeProject, ProjectID: "project", FolderID: projectFolder.ID,
		AssetID: textAsset.ID, Name: "剧本",
	})
	if err != nil {
		test.Fatal(err)
	}
	if textItem.Kind != "text" || textItem.TextBody != "剧本正文" || textItem.BlobID != "" || textItem.Media != nil {
		test.Fatalf("text item = %#v", textItem)
	}

	projectMedia := fixture.projectImage(test, "project", "project-media.png")
	projectItem, err := fixture.service.SaveProjectAssetToLibrary(ctx, library.SaveAssetToLibraryInput{
		Scope: library.ScopeProject, ProjectID: "project", FolderID: projectFolder.ID,
		AssetID: projectMedia.ID, Name: "项目图片",
	})
	if err != nil {
		test.Fatal(err)
	}
	if projectItem.Kind != "image" || projectItem.BlobID != projectMedia.BlobID ||
		projectItem.TextBody != "" || projectItem.Media == nil ||
		projectItem.Media.Width != 4 || projectItem.Media.Height != 3 {
		test.Fatalf("project media item = %#v", projectItem)
	}

	otherMedia := fixture.projectImage(test, "other-project", "global-media.png")
	globalItem, err := fixture.service.SaveProjectAssetToLibrary(ctx, library.SaveAssetToLibraryInput{
		Scope: library.ScopeGlobal, FolderID: globalFolder.ID,
		AssetID: otherMedia.ID, Name: "全局图片",
	})
	if err != nil {
		test.Fatal(err)
	}
	if globalItem.Scope != library.ScopeGlobal || globalItem.ProjectID != "" || globalItem.Media == nil {
		test.Fatalf("global media item = %#v", globalItem)
	}

	globalText, err := fixture.service.SaveTextToLibrary(ctx, library.SaveTextToLibraryInput{
		Scope: library.ScopeGlobal, FolderID: globalFolder.ID,
		Name: "全局剧本", TextBody: "全局正文",
	})
	if err != nil {
		test.Fatal(err)
	}
	if globalText.Kind != "text" || globalText.TextBody != "全局正文" || globalText.BlobID != "" {
		test.Fatalf("global text item = %#v", globalText)
	}

	holders, err := fixture.service.BlobHolders(ctx, projectMedia.BlobID)
	if err != nil {
		test.Fatal(err)
	}
	if len(holders) != 1 || holders[0].Scope != "library_asset_item" {
		test.Fatalf("shared blob holders = %#v", holders)
	}

	snapshot, err := fixture.service.ListLibrary(ctx, library.ScopeProject, "project")
	if err != nil {
		test.Fatal(err)
	}
	if len(snapshot.Folders) != 1 || len(snapshot.AssetItems) != 2 || len(snapshot.Prompts) != 0 {
		test.Fatalf("project snapshot = %#v", snapshot)
	}
	for _, item := range snapshot.AssetItems {
		switch item.ID {
		case textItem.ID:
			if item.Media != nil || item.TextBody != "剧本正文" {
				test.Fatalf("hydrated text item = %#v", item)
			}
		case projectItem.ID:
			if item.Media == nil || item.Media.Name != "项目图片" || item.Media.MIMEType != "image/png" ||
				item.Media.MediaURL == "" || item.Media.SizeBytes == 0 {
				test.Fatalf("hydrated media item = %#v", item)
			}
		default:
			test.Fatalf("unexpected project item %#v", item)
		}
	}
	globalSnapshot, err := fixture.service.ListLibrary(ctx, library.ScopeGlobal, "")
	if err != nil {
		test.Fatal(err)
	}
	if len(globalSnapshot.Folders) != 1 || len(globalSnapshot.AssetItems) != 2 {
		test.Fatalf("global snapshot = %#v", globalSnapshot)
	}
	mediaItems, err := fixture.service.ListMediaItems(ctx, "project")
	if err != nil {
		test.Fatal(err)
	}
	if len(mediaItems) != 2 {
		test.Fatalf("media items = %#v", mediaItems)
	}
	seen := map[string]bool{}
	for _, item := range mediaItems {
		if item.Kind == "text" || item.Media == nil {
			test.Fatalf("media item = %#v", item)
		}
		seen[item.ID] = true
	}
	if !seen[projectItem.ID] || !seen[globalItem.ID] {
		test.Fatalf("media item ids = %#v", seen)
	}
}

func TestSaveAssetsRejectsInvalidTargets(test *testing.T) {
	fixture := openLibraryFixture(test)
	ctx := fixture.ctx
	projectFolder, err := fixture.service.CreateFolder(ctx, library.CreateFolderInput{
		Scope: library.ScopeProject, ProjectID: "project", Name: "项目目录",
	})
	if err != nil {
		test.Fatal(err)
	}
	globalFolder, err := fixture.service.CreateFolder(ctx, library.CreateFolderInput{
		Scope: library.ScopeGlobal, Name: "全局目录",
	})
	if err != nil {
		test.Fatal(err)
	}
	textAsset, err := fixture.assets.CreateText(ctx, "project", "正文")
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.service.SaveProjectAssetToLibrary(ctx, library.SaveAssetToLibraryInput{
		Scope: library.ScopeProject, ProjectID: "project", FolderID: globalFolder.ID, AssetID: textAsset.ID,
	}); !errors.Is(err, library.ErrScopeMismatch) {
		test.Fatalf("cross-scope folder = %v", err)
	}
	if _, err := fixture.service.SaveProjectAssetToLibrary(ctx, library.SaveAssetToLibraryInput{
		Scope: library.ScopeProject, ProjectID: "project", FolderID: "missing", AssetID: textAsset.ID,
	}); !errors.Is(err, library.ErrFolderNotFound) {
		test.Fatalf("missing folder = %v", err)
	}
	if _, err := fixture.service.SaveTextToLibrary(ctx, library.SaveTextToLibraryInput{
		Scope: library.ScopeProject, ProjectID: "missing", FolderID: projectFolder.ID, Name: "无效", TextBody: "正文",
	}); err == nil {
		test.Fatal("missing project accepted")
	}
	if _, err := fixture.service.SaveTextToLibrary(ctx, library.SaveTextToLibraryInput{
		Scope: library.ScopeGlobal, Name: "   ", TextBody: "无名称正文",
	}); err == nil {
		test.Fatal("empty text item name accepted")
	}
	if _, err := fixture.service.ListLibrary(ctx, library.ScopeProject, ""); err == nil {
		test.Fatal("project scope without project id accepted")
	}
	if _, err := fixture.service.ListLibrary(ctx, library.ScopeGlobal, "project"); !errors.Is(err, library.ErrScopeMismatch) {
		test.Fatalf("global scope with project = %v", err)
	}
	if _, err := fixture.service.ListMediaItems(ctx, "missing"); err == nil {
		test.Fatal("missing project media list accepted")
	}

	item, err := fixture.service.SaveProjectAssetToLibrary(ctx, library.SaveAssetToLibraryInput{
		Scope: library.ScopeProject, ProjectID: "project", FolderID: projectFolder.ID,
		AssetID: textAsset.ID, Name: "剧本",
	})
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.service.RenameAssetItem(ctx, item.ID, "   "); err == nil {
		test.Fatal("empty item name accepted")
	}
	if _, err := fixture.service.MoveAssetItem(ctx, item.ID, globalFolder.ID); !errors.Is(err, library.ErrScopeMismatch) {
		test.Fatalf("cross-scope item move = %v", err)
	}
	renamed, err := fixture.service.RenameAssetItem(ctx, item.ID, "重命名剧本")
	if err != nil || renamed.Name != "重命名剧本" {
		test.Fatalf("renamed item = %#v, %v", renamed, err)
	}
	moved, err := fixture.service.MoveAssetItem(ctx, item.ID, "")
	if err != nil || moved.FolderID != "" {
		test.Fatalf("moved item = %#v, %v", moved, err)
	}
}

func TestSavePromptFromAssetValidation(test *testing.T) {
	fixture := openLibraryFixture(test)
	ctx := fixture.ctx
	plain := fixture.projectImage(test, "project", "plain.png")
	output := fixture.projectImage(test, "project", "output.png")
	live := fixture.projectImage(test, "project", "live.png")
	removed := fixture.projectImage(test, "project", "removed.png")
	deletedOutput := fixture.projectImage(test, "project", "deleted-output.png")
	deletedInput := fixture.projectImage(test, "project", "deleted-input.png")
	fixture.attachNodeContents(map[string]string{
		"node-plain":   plain.ID,
		"node-output":  output.ID,
		"node-deleted": deletedOutput.ID,
	})
	if _, err := fixture.service.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "node-plain",
		SourceAssetID: plain.ID, Name: "无元数据",
	}); !errors.Is(err, library.ErrNoAssetMetadata) {
		test.Fatalf("missing metadata = %v", err)
	}

	fixture.recordMetadata(test, output, []asset.AssetMetadataInput{
		{
			SlotIndex: 0, Role: "reference", Kind: "image", Name: "live.png",
			InputAssetID: live.ID, InputBlobID: live.BlobID,
		},
		{
			SlotIndex: 1, Role: "reference", Kind: "image", Name: "removed.png",
			InputAssetID: removed.ID, InputBlobID: removed.BlobID, Removed: true,
		},
	})
	prompt, err := fixture.service.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "node-output",
		SourceAssetID: output.ID, Name: "提示词", SelectedSlotIndices: []int{0, 0},
	})
	if err != nil {
		test.Fatal(err)
	}
	if prompt.NodeKind != output.Kind || prompt.ProviderID != "provider" || prompt.ModelID != "model" ||
		prompt.InputMode != "reference" || prompt.Prompt != "生成提示词" ||
		prompt.ParamsJSON != `{"duration":"5"}` {
		test.Fatalf("prompt fields = %#v", prompt)
	}
	if len(prompt.Attachments) != 1 {
		test.Fatalf("attachments = %#v", prompt.Attachments)
	}
	attachment := prompt.Attachments[0]
	if attachment.SlotIndex != 0 || attachment.BlobID != live.BlobID || attachment.Media == nil ||
		attachment.Media.MediaURL == "" || attachment.Name != "live.png" {
		test.Fatalf("attachment = %#v", attachment)
	}
	if _, err := fixture.service.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "node-output",
		SourceAssetID: output.ID, Name: "选中已移除", SelectedSlotIndices: []int{1},
	}); !errors.Is(err, library.ErrAttachmentRemoved) {
		test.Fatalf("removed attachment = %v", err)
	}
	if _, err := fixture.service.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "node-output",
		SourceAssetID: output.ID, Name: "不存在的槽位", SelectedSlotIndices: []int{99},
	}); !errors.Is(err, library.ErrAttachmentRemoved) {
		test.Fatalf("missing slot = %v", err)
	}
	if _, err := fixture.service.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "node-output",
		SourceAssetID: output.ID, Name: "类型不匹配", NodeKind: "text", SelectedSlotIndices: []int{0},
	}); err == nil {
		test.Fatal("node kind mismatch accepted")
	}
	if _, err := fixture.service.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "node-output",
		SourceAssetID: output.ID, Name: "  ", SelectedSlotIndices: []int{0},
	}); err == nil {
		test.Fatal("empty prompt name accepted")
	}
	if _, err := fixture.store.Transaction(ctx, []sqlite.Statement{{
		SQL: "UPDATE project_assets SET name=X'00' WHERE id=?", Args: []any{live.ID},
	}}); err != nil {
		test.Fatal(err)
	}
	_, lookupErr := fixture.assets.GetAsset(ctx, live.ID)
	if lookupErr == nil {
		test.Fatal("malformed asset row was accepted")
	}
	if _, err := fixture.service.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "node-output",
		SourceAssetID: output.ID, Name: "读取异常", SelectedSlotIndices: []int{0},
	}); err == nil || err.Error() != lookupErr.Error() {
		test.Fatalf("attachment lookup error = %v, want %v", err, lookupErr)
	}
	if _, err := fixture.store.Transaction(ctx, []sqlite.Statement{{
		SQL: "UPDATE asset_metadata SET params_json='[]' WHERE asset_id=?", Args: []any{output.ID},
	}}); err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.service.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "node-output",
		SourceAssetID: output.ID, Name: "非法参数", SelectedSlotIndices: []int{0},
	}); err == nil {
		test.Fatal("non-object params accepted")
	}

	fixture.recordMetadata(test, deletedOutput, []asset.AssetMetadataInput{{
		SlotIndex: 0, Role: "reference", Kind: "image", Name: "deleted-input.png",
		InputAssetID: deletedInput.ID, InputBlobID: deletedInput.BlobID,
	}})
	result, err := fixture.assets.DeleteProjectAsset(ctx, deletedInput.ID, nil, true)
	if err != nil || !result.ScopeExpanded {
		test.Fatalf("first detach = %#v, %v", result, err)
	}
	result, err = fixture.assets.DeleteProjectAsset(ctx, deletedInput.ID, []string{deletedOutput.ID}, true)
	if err != nil || !result.Deleted {
		test.Fatalf("confirmed detach = %#v, %v", result, err)
	}
	if _, err := fixture.service.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "node-deleted",
		SourceAssetID: deletedOutput.ID, Name: "已删除参考图", SelectedSlotIndices: []int{0},
	}); !errors.Is(err, library.ErrAttachmentRemoved) {
		test.Fatalf("deleted input = %v", err)
	}
}

func TestSavePromptFromAssetRequiresCurrentNodeContent(test *testing.T) {
	test.Run("fails closed without node content verifier", func(test *testing.T) {
		fixture := openLibraryFixture(test)
		ctx := fixture.ctx
		output := fixture.projectImage(test, "project", "unverified-output.png")
		fixture.recordMetadata(test, output, nil)

		if _, err := fixture.service.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
			Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "node-1",
			SourceAssetID: output.ID, Name: "未挂载校验器",
		}); err == nil {
			test.Fatal("SavePromptFromAsset succeeded without AttachNodeContent")
		}
		snapshot, err := fixture.service.ListLibrary(ctx, library.ScopeProject, "project")
		if err != nil {
			test.Fatal(err)
		}
		if len(snapshot.Prompts) != 0 {
			test.Fatalf("unexpected saved prompts = %#v", snapshot.Prompts)
		}
	})

	test.Run("rejects empty source node id and non-current node content", func(test *testing.T) {
		fixture := openLibraryFixture(test)
		ctx := fixture.ctx
		current := fixture.projectImage(test, "project", "current-output.png")
		stale := fixture.projectImage(test, "project", "stale-output.png")
		fixture.recordMetadata(test, current, nil)
		fixture.recordMetadata(test, stale, nil)
		fixture.attachNodeContents(map[string]string{"node-current": current.ID})

		for _, sourceNodeID := range []string{"", "   "} {
			if _, err := fixture.service.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
				Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: sourceNodeID,
				SourceAssetID: current.ID, Name: "空节点ID",
			}); err == nil {
				test.Fatalf("empty source node id %q accepted", sourceNodeID)
			}
		}
		if _, err := fixture.service.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
			Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "node-current",
			SourceAssetID: stale.ID, Name: "过期内容",
		}); err == nil {
			test.Fatal("non-current asset on node accepted")
		}
		if _, err := fixture.service.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
			Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "node-missing",
			SourceAssetID: current.ID, Name: "未知节点",
		}); err == nil {
			test.Fatal("unknown node content accepted")
		}
		prompt, err := fixture.service.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
			Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "node-current",
			SourceAssetID: current.ID, Name: "当前内容",
		})
		if err != nil {
			test.Fatalf("current node content failed: %v", err)
		}
		if prompt.Name != "当前内容" {
			test.Fatalf("saved prompt = %#v", prompt)
		}
	})
}

func TestGetAssetItem(test *testing.T) {
	fixture := openLibraryFixture(test)
	ctx := fixture.ctx

	mediaItem, err := fixture.service.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeProject, ProjectID: "project",
		SourcePath: writePNGFile(test, "get-item.png", 6, 4), Name: "图片素材",
	})
	if err != nil {
		test.Fatal(err)
	}
	gotMedia, err := fixture.service.GetAssetItem(ctx, mediaItem.ID)
	if err != nil {
		test.Fatal(err)
	}
	if gotMedia.ID != mediaItem.ID || gotMedia.Kind != "image" || gotMedia.BlobID != mediaItem.BlobID ||
		gotMedia.Name != "图片素材" || gotMedia.Media == nil ||
		gotMedia.Media.Name != "图片素材" || gotMedia.Media.MIMEType != "image/png" ||
		gotMedia.Media.Width != 6 || gotMedia.Media.Height != 4 ||
		gotMedia.Media.SizeBytes == 0 || gotMedia.Media.MediaURL == "" {
		test.Fatalf("got media item = %#v", gotMedia)
	}

	textItem, err := fixture.service.SaveTextToLibrary(ctx, library.SaveTextToLibraryInput{
		Scope: library.ScopeGlobal, Name: "文本素材", TextBody: "剧本内容",
	})
	if err != nil {
		test.Fatal(err)
	}
	gotText, err := fixture.service.GetAssetItem(ctx, textItem.ID)
	if err != nil {
		test.Fatal(err)
	}
	if gotText.ID != textItem.ID || gotText.Kind != "text" || gotText.Name != "文本素材" ||
		gotText.TextBody != "剧本内容" || gotText.BlobID != "" || gotText.Media != nil {
		test.Fatalf("got text item = %#v", gotText)
	}

	if _, err := fixture.service.GetAssetItem(ctx, "missing"); !errors.Is(err, library.ErrItemNotFound) {
		test.Fatalf("missing asset item = %v", err)
	}
}

func TestSavedPromptCRUDAndBlobLifecycle(test *testing.T) {
	fixture := openLibraryFixture(test)
	ctx := fixture.ctx
	folder, err := fixture.service.CreateFolder(ctx, library.CreateFolderInput{
		Scope: library.ScopeProject, ProjectID: "project", Name: "提示词目录",
	})
	if err != nil {
		test.Fatal(err)
	}
	output := fixture.projectImage(test, "project", "output.png")
	input := fixture.projectImage(test, "project", "input.png")
	fixture.recordMetadata(test, output, []asset.AssetMetadataInput{{
		SlotIndex: 0, Role: "reference", Kind: "image", Name: "input.png",
		InputAssetID: input.ID, InputBlobID: input.BlobID,
	}})
	fixture.attachNodeContents(map[string]string{"node-crud": output.ID})
	prompt, err := fixture.service.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "node-crud",
		SourceAssetID: output.ID, Name: "提示词", SelectedSlotIndices: []int{0},
	})
	if err != nil {
		test.Fatal(err)
	}
	renamed, err := fixture.service.RenameSavedPrompt(ctx, prompt.ID, "  新名称  ")
	if err != nil || renamed.Name != "新名称" {
		test.Fatalf("renamed prompt = %#v, %v", renamed, err)
	}
	if _, err := fixture.service.RenameSavedPrompt(ctx, prompt.ID, "   "); err == nil {
		test.Fatal("empty prompt name accepted")
	}
	moved, err := fixture.service.MoveSavedPrompt(ctx, prompt.ID, folder.ID)
	if err != nil || moved.FolderID != folder.ID {
		test.Fatalf("moved prompt = %#v, %v", moved, err)
	}
	globalFolder, err := fixture.service.CreateFolder(ctx, library.CreateFolderInput{
		Scope: library.ScopeGlobal, Name: "全局目录",
	})
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.service.MoveSavedPrompt(ctx, prompt.ID, globalFolder.ID); !errors.Is(err, library.ErrScopeMismatch) {
		test.Fatalf("cross-scope prompt move = %v", err)
	}
	if _, err := fixture.service.MoveSavedPrompt(ctx, prompt.ID, "missing"); !errors.Is(err, library.ErrFolderNotFound) {
		test.Fatalf("missing prompt folder = %v", err)
	}
	got, err := fixture.service.GetSavedPrompt(ctx, prompt.ID)
	if err != nil || len(got.Attachments) != 1 || got.Attachments[0].Media == nil {
		test.Fatalf("got prompt = %#v, %v", got, err)
	}
	snapshot, err := fixture.service.ListLibrary(ctx, library.ScopeProject, "project")
	if err != nil {
		test.Fatal(err)
	}
	if len(snapshot.Prompts) != 1 || len(snapshot.Prompts[0].Attachments) != 1 ||
		snapshot.Prompts[0].Attachments[0].Media == nil ||
		snapshot.Prompts[0].Attachments[0].Media.MediaURL == "" {
		test.Fatalf("prompt snapshot = %#v", snapshot.Prompts)
	}
	if _, err := fixture.service.RenameSavedPrompt(ctx, "missing", "名称"); !errors.Is(err, library.ErrPromptNotFound) {
		test.Fatalf("rename missing prompt = %v", err)
	}

	result, err := fixture.assets.DeleteProjectAsset(ctx, input.ID, nil, true)
	if err != nil || !result.ScopeExpanded {
		test.Fatalf("first prompt detach = %#v, %v", result, err)
	}
	result, err = fixture.assets.DeleteProjectAsset(ctx, input.ID, []string{output.ID}, true)
	if err != nil || !result.Deleted {
		test.Fatalf("confirmed prompt detach = %#v, %v", result, err)
	}
	if _, err := fixture.assets.GetBlob(ctx, input.BlobID); err != nil {
		test.Fatalf("deleting the source asset removed the prompt attachment: %v", err)
	}
	managedPath := filepath.Join(fixture.media.Root(), filepath.FromSlash(input.RelativePath))
	if err := fixture.service.DeleteSavedPrompt(ctx, prompt.ID); err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.assets.GetBlob(ctx, input.BlobID); err == nil {
		test.Fatal("prompt blob remains after its last holder was deleted")
	}
	if _, err := os.Stat(managedPath); !os.IsNotExist(err) {
		test.Fatalf("prompt blob file remains: %v", err)
	}
	if _, err := fixture.service.GetSavedPrompt(ctx, prompt.ID); !errors.Is(err, library.ErrPromptNotFound) {
		test.Fatalf("deleted prompt lookup = %v", err)
	}
	if err := fixture.service.DeleteSavedPrompt(ctx, prompt.ID); !errors.Is(err, library.ErrPromptNotFound) {
		test.Fatalf("second prompt deletion = %v", err)
	}
}

func TestDeleteAssetItemBlobLifecycle(test *testing.T) {
	fixture := openLibraryFixture(test)
	ctx := fixture.ctx
	item, err := fixture.service.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeGlobal, SourcePath: writePNGFile(test, "shared.png", 3, 2), Name: "共享素材",
	})
	if err != nil {
		test.Fatal(err)
	}
	shared, err := fixture.assets.ReuseBlobInProject(ctx, "project", item.BlobID, "shared-project.png")
	if err != nil {
		test.Fatal(err)
	}
	blob, err := fixture.assets.GetBlob(ctx, item.BlobID)
	if err != nil {
		test.Fatal(err)
	}
	managedPath := filepath.Join(fixture.media.Root(), filepath.FromSlash(blob.RelativePath))
	if err := fixture.service.DeleteAssetItem(ctx, item.ID); err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.assets.GetBlob(ctx, item.BlobID); err != nil {
		test.Fatalf("shared project asset lost its blob: %v", err)
	}
	if _, err := os.Stat(managedPath); err != nil {
		test.Fatalf("shared blob file was removed: %v", err)
	}
	if err := fixture.assets.DeleteAsset(ctx, shared.ID); err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.assets.GetBlob(ctx, item.BlobID); err == nil {
		test.Fatal("blob remains after its last holder was deleted")
	}
	if _, err := os.Stat(managedPath); !os.IsNotExist(err) {
		test.Fatalf("shared blob file remains: %v", err)
	}

	sole, err := fixture.service.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeGlobal, SourcePath: writePNGFile(test, "sole.png", 2, 2), Name: "独占素材",
	})
	if err != nil {
		test.Fatal(err)
	}
	soleBlob, err := fixture.assets.GetBlob(ctx, sole.BlobID)
	if err != nil {
		test.Fatal(err)
	}
	solePath := filepath.Join(fixture.media.Root(), filepath.FromSlash(soleBlob.RelativePath))
	if err := fixture.service.DeleteAssetItem(ctx, sole.ID); err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.assets.GetBlob(ctx, sole.BlobID); err == nil {
		test.Fatal("sole-holder blob row remains")
	}
	if _, err := os.Stat(solePath); !os.IsNotExist(err) {
		test.Fatalf("sole-holder blob file remains: %v", err)
	}
	if err := fixture.service.DeleteAssetItem(ctx, sole.ID); !errors.Is(err, library.ErrItemNotFound) {
		test.Fatalf("second item deletion = %v", err)
	}
}

func TestLibraryMutationsPublishChanges(test *testing.T) {
	fixture := openLibraryFixture(test)
	ctx := fixture.ctx
	changes := []platform.Change{}
	unsubscribe := fixture.changes.Subscribe(func(change platform.Change) {
		if change.Resource == platform.LibraryResource {
			changes = append(changes, change)
		}
	})
	defer unsubscribe()

	folder, err := fixture.service.CreateFolder(ctx, library.CreateFolderInput{
		Scope: library.ScopeProject, ProjectID: "project", Name: "目录",
	})
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.service.RenameFolder(ctx, folder.ID, "新目录"); err != nil {
		test.Fatal(err)
	}
	item, err := fixture.service.SaveTextToLibrary(ctx, library.SaveTextToLibraryInput{
		Scope: library.ScopeProject, ProjectID: "project", FolderID: folder.ID, Name: "剧本", TextBody: "正文",
	})
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.service.RenameAssetItem(ctx, item.ID, "新剧本"); err != nil {
		test.Fatal(err)
	}
	if err := fixture.service.DeleteAssetItem(ctx, item.ID); err != nil {
		test.Fatal(err)
	}
	if err := fixture.service.DeleteFolder(ctx, folder.ID); err != nil {
		test.Fatal(err)
	}

	output := fixture.projectImage(test, "project", "change-output.png")
	input := fixture.projectImage(test, "project", "change-input.png")
	fixture.recordMetadata(test, output, []asset.AssetMetadataInput{{
		SlotIndex: 0, Role: "reference", Kind: "image", Name: "change-input.png",
		InputAssetID: input.ID, InputBlobID: input.BlobID,
	}})
	fixture.attachNodeContents(map[string]string{"node-change": output.ID})
	prompt, err := fixture.service.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "node-change",
		SourceAssetID: output.ID, Name: "提示词", SelectedSlotIndices: []int{0},
	})
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.service.RenameSavedPrompt(ctx, prompt.ID, "新提示词"); err != nil {
		test.Fatal(err)
	}
	if err := fixture.service.DeleteSavedPrompt(ctx, prompt.ID); err != nil {
		test.Fatal(err)
	}

	wantKinds := []string{
		"created", "updated", "created", "updated", "deleted", "deleted",
		"created", "updated", "deleted",
	}
	if len(changes) != len(wantKinds) {
		test.Fatalf("changes = %#v", changes)
	}
	for index, kind := range wantKinds {
		if changes[index].Kind != kind || changes[index].ID == "" {
			test.Fatalf("change %d = %#v, want %q", index, changes[index], kind)
		}
	}
}

func TestNilAssetAndChangeServicesAreNonPanicking(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "nil-deps.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	if err := store.Migrate(ctx, append(asset.Migrations(), library.Migrations()...)...); err != nil {
		test.Fatal(err)
	}
	service := library.New(store, nil, nil)
	folder, err := service.CreateFolder(ctx, library.CreateFolderInput{
		Scope: library.ScopeGlobal, Name: "全局目录",
	})
	if err != nil {
		test.Fatal(err)
	}
	if _, err := service.ListLibrary(ctx, library.ScopeGlobal, ""); err == nil {
		test.Fatal("ListLibrary succeeded without an asset service")
	}
	if _, err := service.SaveTextToLibrary(ctx, library.SaveTextToLibraryInput{
		Scope: library.ScopeProject, ProjectID: "project", Name: "项目文本", TextBody: "正文",
	}); err == nil {
		test.Fatal("project text save succeeded without an asset service")
	}
	if _, err := service.SaveTextToLibrary(ctx, library.SaveTextToLibraryInput{
		Scope: library.ScopeGlobal, Name: "全局文本", TextBody: "正文",
	}); err != nil {
		test.Fatal(err)
	}
	if err := service.DeleteFolder(ctx, folder.ID); err != nil {
		test.Fatal(err)
	}
}

type authorizedPromptAttachment struct {
	slot   int
	role   string
	blobID string
}

func insertAuthorizedPrompt(
	test *testing.T,
	fixture *libraryFixture,
	id, scope, projectID, prompt string,
	attachments []authorizedPromptAttachment,
) {
	test.Helper()
	var storedProjectID any
	if projectID != "" {
		storedProjectID = projectID
	}
	statements := []sqlite.Statement{{
		SQL: `INSERT INTO saved_prompts(
			id,scope,project_id,name,node_kind,provider_id,model_id,input_mode,
			prompt,params_json,created_at,updated_at
		) VALUES(?,?,?,?,'image','provider','model','reference',?,'{"seed":"1"}',1,1)`,
		Args: []any{id, scope, storedProjectID, id, prompt},
	}}
	for _, attachment := range attachments {
		statements = append(statements, sqlite.Statement{
			SQL: `INSERT INTO saved_prompt_attachments(
				id,saved_prompt_id,slot_index,role,kind,name,blob_id
			) VALUES(?,?,?,?,'image',?,?)`,
			Args: []any{
				fmt.Sprintf("%s-attachment-%d", id, attachment.slot),
				id, attachment.slot, attachment.role,
				attachment.role + " 参考图", attachment.blobID,
			},
		})
	}
	if _, err := fixture.store.Transaction(fixture.ctx, statements); err != nil {
		test.Fatal(err)
	}
}

func TestAuthorizedMediaItemReads(test *testing.T) {
	fixture := openLibraryFixture(test)
	ctx := fixture.ctx
	projectMedia := fixture.projectImage(test, "project", "authorized-project.png")
	globalMedia := fixture.projectImage(test, "other-project", "authorized-global.png")
	projectItem, err := fixture.service.SaveProjectAssetToLibrary(ctx, library.SaveAssetToLibraryInput{
		Scope: library.ScopeProject, ProjectID: "project", AssetID: projectMedia.ID, Name: "项目媒体",
	})
	if err != nil {
		test.Fatal(err)
	}
	globalItem, err := fixture.service.SaveProjectAssetToLibrary(ctx, library.SaveAssetToLibraryInput{
		Scope: library.ScopeGlobal, AssetID: globalMedia.ID, Name: "全局媒体",
	})
	if err != nil {
		test.Fatal(err)
	}
	projectText, err := fixture.service.SaveTextToLibrary(ctx, library.SaveTextToLibraryInput{
		Scope: library.ScopeProject, ProjectID: "project", Name: "项目文本", TextBody: "正文",
	})
	if err != nil {
		test.Fatal(err)
	}
	globalText, err := fixture.service.SaveTextToLibrary(ctx, library.SaveTextToLibraryInput{
		Scope: library.ScopeGlobal, Name: "全局文本", TextBody: "正文",
	})
	if err != nil {
		test.Fatal(err)
	}

	test.Run("same project and global scope allow", func(test *testing.T) {
		sameProject, err := fixture.service.GetAuthorizedMediaItem(ctx, projectItem.ID, "project")
		if err != nil {
			test.Fatal(err)
		}
		if sameProject.ID != projectItem.ID || sameProject.Media == nil ||
			sameProject.Media.Width != 4 || sameProject.Media.Height != 3 {
			test.Fatalf("same-project media = %#v", sameProject)
		}
		global, err := fixture.service.GetAuthorizedMediaItem(ctx, globalItem.ID, "project")
		if err != nil {
			test.Fatal(err)
		}
		if global.ID != globalItem.ID || global.Scope != library.ScopeGlobal || global.Media == nil {
			test.Fatalf("global media = %#v", global)
		}
		globalWithoutTarget, err := fixture.service.GetAuthorizedMediaItem(ctx, globalItem.ID, "")
		if err != nil {
			test.Fatal(err)
		}
		if globalWithoutTarget.ID != globalItem.ID {
			test.Fatalf("global media without target project = %#v", globalWithoutTarget)
		}
	})

	test.Run("cross-project scope mismatch", func(test *testing.T) {
		if _, err := fixture.service.GetAuthorizedMediaItem(ctx, projectItem.ID, "other-project"); !errors.Is(err, library.ErrScopeMismatch) {
			test.Fatalf("cross-project media = %v", err)
		}
		if _, err := fixture.service.GetAuthorizedMediaItem(ctx, projectItem.ID, ""); !errors.Is(err, library.ErrScopeMismatch) {
			test.Fatalf("media with empty target project = %v", err)
		}
	})

	test.Run("text items reject after scope", func(test *testing.T) {
		if _, err := fixture.service.GetAuthorizedMediaItem(ctx, projectText.ID, "project"); err == nil ||
			err.Error() != "library: 非媒体条目不能复用" {
			test.Fatalf("project text media = %v", err)
		}
		if _, err := fixture.service.GetAuthorizedMediaItem(ctx, globalText.ID, "other-project"); err == nil ||
			err.Error() != "library: 非媒体条目不能复用" {
			test.Fatalf("global text media = %v", err)
		}
		if _, err := fixture.service.GetAuthorizedMediaItem(ctx, projectText.ID, "other-project"); !errors.Is(err, library.ErrScopeMismatch) {
			test.Fatalf("cross-project text media = %v", err)
		}
		if _, err := fixture.service.GetAuthorizedMediaItem(ctx, projectText.ID, ""); !errors.Is(err, library.ErrScopeMismatch) {
			test.Fatalf("text media with empty target project = %v", err)
		}
	})

	test.Run("missing id uses item not found", func(test *testing.T) {
		if _, err := fixture.service.GetAuthorizedMediaItem(ctx, "missing-item", "project"); !errors.Is(err, library.ErrItemNotFound) {
			test.Fatalf("missing media = %v", err)
		}
	})

	test.Run("asset service and hydration errors pass through", func(test *testing.T) {
		withoutAssets := library.New(fixture.store, nil, fixture.changes)
		_, err := withoutAssets.GetAuthorizedMediaItem(ctx, projectItem.ID, "project")
		if err == nil || err.Error() != "library: asset service is unavailable" {
			test.Fatalf("media without assets = %v", err)
		}
		if _, err := fixture.store.Transaction(ctx, []sqlite.Statement{
			{SQL: `INSERT INTO blobs(
				id,kind,mime_type,relative_path,size_bytes,width,height,duration_ms,fps,created_at
			) VALUES('malformed-blob','image','image/png','malformed.png',1,'bad',1,0,0,1)`},
			{SQL: `INSERT INTO library_asset_items(
				id,scope,project_id,kind,name,blob_id,created_at,updated_at
			) VALUES('malformed-item','project','project','image','损坏素材','malformed-blob',1,1)`},
		}); err != nil {
			test.Fatal(err)
		}
		_, err = fixture.service.GetAuthorizedMediaItem(ctx, "malformed-item", "project")
		if err == nil || err.Error() != "asset: stored blob has unexpected column types" {
			test.Fatalf("malformed media hydration = %v", err)
		}
	})
}

func TestAuthorizedSavedPromptReads(test *testing.T) {
	fixture := openLibraryFixture(test)
	ctx := fixture.ctx
	first := fixture.projectImage(test, "project", "authorized-prompt-first.png")
	second := fixture.projectImage(test, "project", "authorized-prompt-second.png")
	insertAuthorizedPrompt(test, fixture, "project-prompt", library.ScopeProject, "project", "项目提示词",
		[]authorizedPromptAttachment{
			{slot: 1, role: "last_frame", blobID: second.BlobID},
			{slot: 0, role: "first_frame", blobID: first.BlobID},
		})
	insertAuthorizedPrompt(test, fixture, "global-prompt", library.ScopeGlobal, "", "全局提示词",
		[]authorizedPromptAttachment{{slot: 0, role: "reference", blobID: first.BlobID}})

	test.Run("same project and global scope allow", func(test *testing.T) {
		prompt, err := fixture.service.GetAuthorizedSavedPrompt(ctx, "project-prompt", "project")
		if err != nil {
			test.Fatal(err)
		}
		if prompt.ID != "project-prompt" || prompt.Prompt != "项目提示词" ||
			prompt.ProviderID != "provider" || prompt.ModelID != "model" ||
			prompt.InputMode != "reference" || prompt.ParamsJSON != `{"seed":"1"}` {
			test.Fatalf("same-project prompt = %#v", prompt)
		}
		if len(prompt.Attachments) != 2 {
			test.Fatalf("same-project attachments = %#v", prompt.Attachments)
		}
		if prompt.Attachments[0].SlotIndex != 0 || prompt.Attachments[0].Role != "first_frame" ||
			prompt.Attachments[1].SlotIndex != 1 || prompt.Attachments[1].Role != "last_frame" {
			test.Fatalf("attachment order = %#v", prompt.Attachments)
		}
		for _, attachment := range prompt.Attachments {
			if attachment.Media == nil || attachment.Media.Name != attachment.Name {
				test.Fatalf("unhydrated attachment = %#v", attachment)
			}
		}
		global, err := fixture.service.GetAuthorizedSavedPrompt(ctx, "global-prompt", "other-project")
		if err != nil {
			test.Fatal(err)
		}
		if global.ID != "global-prompt" || global.Scope != library.ScopeGlobal || len(global.Attachments) != 1 {
			test.Fatalf("global prompt = %#v", global)
		}
	})

	test.Run("cross-project scope mismatch", func(test *testing.T) {
		if _, err := fixture.service.GetAuthorizedSavedPrompt(ctx, "project-prompt", "other-project"); !errors.Is(err, library.ErrScopeMismatch) {
			test.Fatalf("cross-project prompt = %v", err)
		}
		if _, err := fixture.service.GetAuthorizedSavedPrompt(ctx, "project-prompt", ""); !errors.Is(err, library.ErrScopeMismatch) {
			test.Fatalf("prompt with empty target project = %v", err)
		}
	})

	test.Run("missing id uses prompt not found", func(test *testing.T) {
		if _, err := fixture.service.GetAuthorizedSavedPrompt(ctx, "missing-prompt", "project"); !errors.Is(err, library.ErrPromptNotFound) {
			test.Fatalf("missing prompt = %v", err)
		}
	})

	test.Run("asset service and attachment hydration errors pass through", func(test *testing.T) {
		withoutAssets := library.New(fixture.store, nil, fixture.changes)
		_, err := withoutAssets.GetAuthorizedSavedPrompt(ctx, "project-prompt", "project")
		if err == nil || err.Error() != "library: asset service is unavailable" {
			test.Fatalf("prompt without assets = %v", err)
		}
		if _, err := fixture.store.Transaction(ctx, []sqlite.Statement{
			{SQL: `INSERT INTO blobs(
				id,kind,mime_type,relative_path,size_bytes,width,height,duration_ms,fps,created_at
			) VALUES('malformed-prompt-blob','image','image/png','malformed-prompt.png',1,'bad',1,0,0,1)`},
			{SQL: `INSERT INTO saved_prompts(
				id,scope,project_id,name,node_kind,created_at,updated_at
			) VALUES('malformed-prompt','project','project','损坏提示词','image',1,1)`},
			{SQL: `INSERT INTO saved_prompt_attachments(
				id,saved_prompt_id,slot_index,role,kind,name,blob_id
			) VALUES('malformed-attachment','malformed-prompt',0,'reference','image','损坏参考','malformed-prompt-blob')`},
		}); err != nil {
			test.Fatal(err)
		}
		_, err = fixture.service.GetAuthorizedSavedPrompt(ctx, "malformed-prompt", "project")
		if err == nil || err.Error() != "asset: stored blob has unexpected column types" {
			test.Fatalf("malformed prompt hydration = %v", err)
		}
	})
}
