package project_test

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
)

type testGenerationHook struct{}

func (testGenerationHook) DeleteProjectStatements(_ context.Context, projectID string) (project.ProjectCleanup, error) {
	return project.ProjectCleanup{Statements: generation.DeleteProjectStatements(projectID)}, nil
}

type testLibraryHook struct {
	library *library.Service
	assets  *asset.Service
}

func (hook testLibraryHook) DeleteProjectStatements(ctx context.Context, projectID string) (project.ProjectCleanup, error) {
	statements, blobIDs, err := hook.library.DeleteProjectStatements(ctx, projectID)
	if err != nil {
		return project.ProjectCleanup{}, err
	}
	return project.ProjectCleanup{
		Statements: statements,
		PostCommit: func(ctx context.Context) error {
			return hook.assets.ReclaimUnreferencedBlobs(ctx, blobIDs)
		},
	}, nil
}

type testAssetHook struct {
	assets *asset.Service
}

func (hook testAssetHook) DeleteProjectStatements(ctx context.Context, projectID string) (project.ProjectCleanup, error) {
	statements, postCommit, err := hook.assets.DeleteProjectStatements(ctx, projectID)
	if err != nil {
		return project.ProjectCleanup{}, err
	}
	return project.ProjectCleanup{Statements: statements, PostCommit: postCommit}, nil
}

func TestFreshSliceTwoSchemaHasSeventeenBusinessTables(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "schema.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	if err := store.Migrate(ctx, allMigrations()...); err != nil {
		test.Fatal(err)
	}
	rows, err := store.Query(ctx, `SELECT name FROM sqlite_master
		WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'schema_migrations'
		ORDER BY name`)
	if err != nil {
		test.Fatal(err)
	}
	expected := map[string]bool{
		"asset_metadata": true, "asset_metadata_inputs": true,
		"blobs": true, "canvas_nodes": true, "generation_tasks": true,
		"generation_task_inputs": true,
		"generation_versions":    true, "library_asset_items": true,
		"library_folders": true, "node_config": true, "node_drafts": true,
		"node_references": true, "nodes": true, "project_assets": true,
		"projects": true, "saved_prompt_attachments": true, "saved_prompts": true,
	}
	if len(rows.Values) != len(expected) {
		test.Fatalf("business tables = %#v", rows.Values)
	}
	for _, row := range rows.Values {
		name, ok := row[0].(string)
		if !ok || !expected[name] {
			test.Fatalf("unexpected business table %#v", row)
		}
		delete(expected, name)
	}
	if len(expected) != 0 {
		test.Fatalf("missing business tables: %#v", expected)
	}
	foreignKeys, err := store.Query(ctx, "PRAGMA foreign_key_check")
	if err != nil {
		test.Fatal(err)
	}
	if len(foreignKeys.Values) != 0 {
		test.Fatalf("foreign key violations = %#v", foreignKeys.Values)
	}
}

func TestDeleteProjectBlocksTasksAndPreservesGlobalLibrary(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "delete-project.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	if err := store.Migrate(ctx, allMigrations()...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	media := testMediaServer(test)
	assets := asset.New(store, changes, media)
	nodes := node.New(store, assets, changes, generation.New(nil, nil, ""))
	projects := project.New(store, changes)
	projects.AttachNodes(nodes)
	libraries := library.New(store, assets, changes)
	assets.RegisterUsageChecker(nodes)
	assets.RegisterBlobHolderChecker(libraries)
	assets.RegisterProjectChecker(projects)
	projects.RegisterTaskChecker(generation.NewProjectTaskChecker(store))
	projects.RegisterCleanupHook(testGenerationHook{})
	projects.RegisterCleanupHook(testLibraryHook{library: libraries, assets: assets})
	projects.RegisterCleanupHook(testAssetHook{assets: assets})

	created, err := projects.CreateProject(ctx, "待删除项目")
	if err != nil {
		test.Fatal(err)
	}
	canvasNode, err := projects.CreateCanvasNode(ctx, created.ID, "image", 0, 0)
	if err != nil {
		test.Fatal(err)
	}
	imagePath := filepath.Join(test.TempDir(), "project.png")
	if err := os.WriteFile(imagePath, projectPNG(test, 4, 3), 0o600); err != nil {
		test.Fatal(err)
	}
	imageAsset, err := assets.ImportImageFile(ctx, created.ID, imagePath)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := nodes.SetNodeContent(ctx, canvasNode.Node.ID, imageAsset.ID); err != nil {
		test.Fatal(err)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at
		) VALUES('task',?,?,'image','uncertain','provider','model','reference',1,1)`,
		Args: []any{created.ID, canvasNode.Node.ID},
	}}); err != nil {
		test.Fatal(err)
	}
	if err := projects.DeleteProject(ctx, created.ID); !errors.Is(err, project.ErrProjectHasActiveTasks) {
		test.Fatalf("delete with uncertain task = %v", err)
	}
	if _, err := projects.GetProject(ctx, created.ID); err != nil {
		test.Fatalf("blocked deletion removed the project: %v", err)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL: "UPDATE generation_tasks SET status='succeeded' WHERE id='task'",
	}}); err != nil {
		test.Fatal(err)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{
		{SQL: "INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at) VALUES('version',?,?,'task',1,?,1)", Args: []any{created.ID, canvasNode.Node.ID, imageAsset.ID}},
		{SQL: "INSERT INTO library_folders(id,scope,project_id,name,created_at,updated_at) VALUES('project-folder','project',?,'项目',1,1)", Args: []any{created.ID}},
		{SQL: "INSERT INTO library_folders(id,scope,name,created_at,updated_at) VALUES('global-folder','global','全局',1,1)"},
		{SQL: "INSERT INTO library_asset_items(id,scope,project_id,folder_id,kind,name,blob_id,created_at,updated_at) VALUES('project-item','project',?,'project-folder','image','项目素材',?,1,1)", Args: []any{created.ID, imageAsset.BlobID}},
		{SQL: "INSERT INTO library_asset_items(id,scope,folder_id,kind,name,blob_id,created_at,updated_at) VALUES('global-item','global','global-folder','image','全局素材',?,1,1)", Args: []any{imageAsset.BlobID}},
		{SQL: "INSERT INTO saved_prompts(id,scope,project_id,folder_id,name,node_kind,created_at,updated_at) VALUES('project-prompt','project',?,'project-folder','项目提示词','image',1,1)", Args: []any{created.ID}},
		{SQL: "INSERT INTO saved_prompt_attachments(id,saved_prompt_id,slot_index,role,kind,name,blob_id) VALUES('project-attachment','project-prompt',0,'reference','image','参考',?)", Args: []any{imageAsset.BlobID}},
		{SQL: "INSERT INTO saved_prompts(id,scope,folder_id,name,node_kind,created_at,updated_at) VALUES('global-prompt','global','global-folder','全局提示词','image',1,1)"},
		{SQL: "INSERT INTO saved_prompt_attachments(id,saved_prompt_id,slot_index,role,kind,name,blob_id) VALUES('global-attachment','global-prompt',0,'reference','image','参考',?)", Args: []any{imageAsset.BlobID}},
	}); err != nil {
		test.Fatal(err)
	}
	if err := projects.DeleteProject(ctx, created.ID); err != nil {
		test.Fatal(err)
	}
	if _, err := projects.GetProject(ctx, created.ID); !errors.Is(err, project.ErrProjectNotFound) {
		test.Fatalf("deleted project lookup = %v", err)
	}
	for _, table := range []string{"canvas_nodes", "nodes", "generation_tasks", "generation_versions", "project_assets"} {
		rows, err := store.Query(ctx, "SELECT COUNT(*) FROM "+table+" WHERE project_id=?", created.ID)
		if err != nil {
			test.Fatal(err)
		}
		if len(rows.Values) != 1 || rows.Values[0][0].(int64) != 0 {
			test.Fatalf("%s rows remain: %#v", table, rows.Values)
		}
	}
	rows, err := store.Query(ctx, "SELECT id FROM library_folders ORDER BY id")
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0] != "global-folder" {
		test.Fatalf("library folders = %#v", rows.Values)
	}
	rows, err = store.Query(ctx, "SELECT id FROM saved_prompts ORDER BY id")
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0] != "global-prompt" {
		test.Fatalf("saved prompts = %#v", rows.Values)
	}
	if _, err := assets.GetBlob(ctx, imageAsset.BlobID); err != nil {
		test.Fatalf("global library lost its blob: %v", err)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{
		{SQL: "DELETE FROM library_asset_items WHERE id='global-item'"},
		{SQL: "DELETE FROM saved_prompts WHERE id='global-prompt'"},
	}); err != nil {
		test.Fatal(err)
	}
	if err := assets.ReclaimUnreferencedBlobs(ctx, []string{imageAsset.BlobID}); err != nil {
		test.Fatal(err)
	}
	managed := filepath.Join(media.Root(), filepath.FromSlash(imageAsset.RelativePath))
	if _, err := os.Stat(managed); !os.IsNotExist(err) {
		test.Fatalf("blob file remains after global holders are gone: %v", err)
	}

	projectOnly, err := projects.CreateProject(ctx, "仅项目持有")
	if err != nil {
		test.Fatal(err)
	}
	secondPath := filepath.Join(test.TempDir(), "project-only.png")
	if err := os.WriteFile(secondPath, projectPNG(test, 3, 2), 0o600); err != nil {
		test.Fatal(err)
	}
	secondAsset, err := assets.ImportImageFile(ctx, projectOnly.ID, secondPath)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL:  "INSERT INTO library_asset_items(id,scope,project_id,kind,name,blob_id,created_at,updated_at) VALUES('project-only-item','project',?,'image','项目素材',?,1,1)",
		Args: []any{projectOnly.ID, secondAsset.BlobID},
	}}); err != nil {
		test.Fatal(err)
	}
	if err := projects.DeleteProject(ctx, projectOnly.ID); err != nil {
		test.Fatal(err)
	}
	if _, err := assets.GetBlob(ctx, secondAsset.BlobID); err == nil {
		test.Fatal("project-only blob remains after project deletion")
	}
	secondManaged := filepath.Join(media.Root(), filepath.FromSlash(secondAsset.RelativePath))
	if _, err := os.Stat(secondManaged); !os.IsNotExist(err) {
		test.Fatalf("project-only blob file remains: %v", err)
	}
	if _, err := assets.ImportImageFile(ctx, projectOnly.ID, secondPath); err == nil {
		test.Fatal("ImportImageFile succeeded against deleted project")
	}
	if _, err := assets.ReuseBlobInProject(ctx, projectOnly.ID, secondAsset.BlobID, "stale.png"); err == nil {
		test.Fatal("ReuseBlobInProject succeeded against deleted project")
	}
	if _, err := assets.CreateText(ctx, projectOnly.ID, "stale"); err == nil {
		test.Fatal("CreateText succeeded against deleted project")
	}
	for _, table := range []string{"project_assets", "blobs"} {
		rows, err := store.Query(ctx, "SELECT COUNT(*) FROM "+table)
		if err != nil {
			test.Fatal(err)
		}
		if len(rows.Values) != 1 || rows.Values[0][0].(int64) != 0 {
			test.Fatalf("%s rows after rejected deleted-project writes = %#v", table, rows.Values)
		}
	}
	entries, err := os.ReadDir(media.Root())
	if err != nil {
		test.Fatal(err)
	}
	if len(entries) != 0 {
		test.Fatalf("managed media entries after rejected deleted-project writes = %d", len(entries))
	}
}

func TestDeleteProjectReclaimsLibraryBlobsThroughPublicOperations(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "delete-project-library.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	if err := store.Migrate(ctx, allMigrations()...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	media := testMediaServer(test)
	assets := asset.New(store, changes, media)
	nodes := node.New(store, assets, changes, generation.New(nil, nil, ""))
	projects := project.New(store, changes)
	projects.AttachNodes(nodes)
	libraries := library.New(store, assets, changes)
	libraries.AttachNodeContent(nodes)
	assets.RegisterUsageChecker(nodes)
	assets.RegisterProjectChecker(projects)
	assets.RegisterBlobHolderChecker(libraries)
	projects.RegisterCleanupHook(testLibraryHook{library: libraries, assets: assets})
	projects.RegisterCleanupHook(testAssetHook{assets: assets})

	sourceProject, err := projects.CreateProject(ctx, "源项目")
	if err != nil {
		test.Fatal(err)
	}
	sourcePath := filepath.Join(test.TempDir(), "shared.png")
	if err := os.WriteFile(sourcePath, projectPNG(test, 4, 3), 0o600); err != nil {
		test.Fatal(err)
	}
	sourceAsset, err := assets.ImportImageFile(ctx, sourceProject.ID, sourcePath)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := libraries.SaveProjectAssetToLibrary(ctx, library.SaveAssetToLibraryInput{
		Scope: library.ScopeProject, ProjectID: sourceProject.ID,
		AssetID: sourceAsset.ID, Name: "项目共享素材",
	}); err != nil {
		test.Fatal(err)
	}
	globalItem, err := libraries.SaveProjectAssetToLibrary(ctx, library.SaveAssetToLibraryInput{
		Scope: library.ScopeGlobal, AssetID: sourceAsset.ID, Name: "全局共享素材",
	})
	if err != nil {
		test.Fatal(err)
	}
	exclusivePath := filepath.Join(test.TempDir(), "exclusive.png")
	if err := os.WriteFile(exclusivePath, projectPNG(test, 3, 2), 0o600); err != nil {
		test.Fatal(err)
	}
	exclusiveItem, err := libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeProject, ProjectID: sourceProject.ID,
		SourcePath: exclusivePath, Name: "项目独占素材",
	})
	if err != nil {
		test.Fatal(err)
	}
	exclusiveBlob, err := assets.GetBlob(ctx, exclusiveItem.BlobID)
	if err != nil {
		test.Fatal(err)
	}

	outputPath := filepath.Join(test.TempDir(), "output.png")
	if err := os.WriteFile(outputPath, projectPNG(test, 5, 4), 0o600); err != nil {
		test.Fatal(err)
	}
	outputAsset, err := assets.ImportImageFile(ctx, sourceProject.ID, outputPath)
	if err != nil {
		test.Fatal(err)
	}
	inputPath := filepath.Join(test.TempDir(), "input.png")
	if err := os.WriteFile(inputPath, projectPNG(test, 4, 4), 0o600); err != nil {
		test.Fatal(err)
	}
	inputAsset, err := assets.ImportImageFile(ctx, sourceProject.ID, inputPath)
	if err != nil {
		test.Fatal(err)
	}
	if err := assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID: outputAsset.ID, ProjectID: sourceProject.ID,
		ProviderID: "provider", ModelID: "model", InputMode: "reference",
		Prompt: "提示词", ParamsJSON: `{"duration":"5"}`,
		Inputs: []asset.AssetMetadataInput{{
			SlotIndex: 0, Role: "reference", Kind: "image", Name: "input.png",
			InputAssetID: inputAsset.ID, InputBlobID: inputAsset.BlobID,
		}},
	}); err != nil {
		test.Fatal(err)
	}
	outputNode, err := projects.CreateCanvasNode(ctx, sourceProject.ID, "image", 0, 0)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := nodes.SetNodeContent(ctx, outputNode.Node.ID, outputAsset.ID); err != nil {
		test.Fatal(err)
	}
	prompt, err := libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: sourceProject.ID,
		SourceNodeID: outputNode.Node.ID, SourceAssetID: outputAsset.ID,
		Name: "项目提示词", SelectedSlotIndices: []int{0},
	})
	if err != nil {
		test.Fatal(err)
	}

	sourceManaged := filepath.Join(media.Root(), filepath.FromSlash(sourceAsset.RelativePath))
	exclusiveManaged := filepath.Join(media.Root(), filepath.FromSlash(exclusiveBlob.RelativePath))
	inputManaged := filepath.Join(media.Root(), filepath.FromSlash(inputAsset.RelativePath))
	if err := projects.DeleteProject(ctx, sourceProject.ID); err != nil {
		test.Fatal(err)
	}
	if _, err := projects.GetProject(ctx, sourceProject.ID); !errors.Is(err, project.ErrProjectNotFound) {
		test.Fatalf("deleted project lookup = %v", err)
	}
	for _, table := range []string{"library_folders", "library_asset_items", "saved_prompts"} {
		rows, err := store.Query(ctx, "SELECT COUNT(*) FROM "+table+" WHERE scope='project' AND project_id=?", sourceProject.ID)
		if err != nil {
			test.Fatal(err)
		}
		if len(rows.Values) != 1 || rows.Values[0][0].(int64) != 0 {
			test.Fatalf("%s project rows remain: %#v", table, rows.Values)
		}
	}
	if _, err := assets.GetBlob(ctx, sourceAsset.BlobID); err != nil {
		test.Fatalf("global library lost the shared blob: %v", err)
	}
	if _, err := os.Stat(sourceManaged); err != nil {
		test.Fatalf("global library lost the shared file: %v", err)
	}
	if _, err := assets.GetBlob(ctx, exclusiveItem.BlobID); err == nil {
		test.Fatal("project-only library blob remains after project deletion")
	}
	if _, err := os.Stat(exclusiveManaged); !os.IsNotExist(err) {
		test.Fatalf("project-only library file remains: %v", err)
	}
	if _, err := assets.GetBlob(ctx, inputAsset.BlobID); err == nil {
		test.Fatal("project prompt attachment blob remains after project deletion")
	}
	if _, err := os.Stat(inputManaged); !os.IsNotExist(err) {
		test.Fatalf("project prompt attachment file remains: %v", err)
	}
	if _, err := libraries.GetSavedPrompt(ctx, prompt.ID); !errors.Is(err, library.ErrPromptNotFound) {
		test.Fatalf("deleted project prompt lookup = %v", err)
	}
	global, err := libraries.ListLibrary(ctx, library.ScopeGlobal, "")
	if err != nil {
		test.Fatal(err)
	}
	if len(global.AssetItems) != 1 || global.AssetItems[0].ID != globalItem.ID ||
		global.AssetItems[0].Media == nil {
		test.Fatalf("global library after project deletion = %#v", global)
	}
	if err := libraries.DeleteAssetItem(ctx, globalItem.ID); err != nil {
		test.Fatal(err)
	}
	if _, err := assets.GetBlob(ctx, sourceAsset.BlobID); err == nil {
		test.Fatal("shared blob remains after the global holder is deleted")
	}
	if _, err := os.Stat(sourceManaged); !os.IsNotExist(err) {
		test.Fatalf("shared blob file remains after the global holder is deleted: %v", err)
	}
}

func projectPNG(test *testing.T, width, height int) []byte {
	test.Helper()
	var buffer bytes.Buffer
	if err := png.Encode(&buffer, image.NewRGBA(image.Rect(0, 0, width, height))); err != nil {
		test.Fatal(err)
	}
	return buffer.Bytes()
}
