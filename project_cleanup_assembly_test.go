package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/png"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
)

var errLibPostCommit = errors.New("project cleanup: library post-commit sentinel")
var errAssetPostCommit = errors.New("project cleanup: asset post-commit sentinel")

type projectCleanupChangeRecorder struct {
	mu     sync.Mutex
	events []platform.Change
}

func (recorder *projectCleanupChangeRecorder) record(change platform.Change) {
	recorder.mu.Lock()
	defer recorder.mu.Unlock()
	recorder.events = append(recorder.events, change)
}

func (recorder *projectCleanupChangeRecorder) snapshot() []platform.Change {
	recorder.mu.Lock()
	defer recorder.mu.Unlock()
	return append([]platform.Change(nil), recorder.events...)
}

func recordProjectCleanupChanges(services *appServices) (*projectCleanupChangeRecorder, func()) {
	recorder := &projectCleanupChangeRecorder{}
	unsubscribe := services.changes.Subscribe(recorder.record)
	return recorder, unsubscribe
}

type projectCleanupHolderChecker struct {
	mu       sync.Mutex
	failures map[string]error
	queried  []string
}

func (checker *projectCleanupHolderChecker) BlobHolders(_ context.Context, blobID string) ([]asset.BlobHolder, error) {
	checker.mu.Lock()
	defer checker.mu.Unlock()
	checker.queried = append(checker.queried, blobID)
	return nil, checker.failures[blobID]
}

func (checker *projectCleanupHolderChecker) blobIDs() []string {
	checker.mu.Lock()
	defer checker.mu.Unlock()
	return append([]string(nil), checker.queried...)
}

type projectCleanupPromptSeed struct {
	input  asset.Asset
	output asset.Asset
	nodeID string
	prompt library.SavedPrompt
}

type projectCleanupDeletionSeed struct {
	projectID    string
	firstNodeID  string
	secondNodeID string
	asset        asset.Asset
	taskID       string
}

func assembleProjectCleanupServices(t *testing.T, dataDir, dbPath string) *appServices {
	t.Helper()
	services, err := assembleAppServices(context.Background(), appServiceOptions{
		DataDir: dataDir,
		DBPath:  dbPath,
	})
	if err != nil {
		t.Fatal(err)
	}
	return services
}

func writeProjectCleanupPNG(t *testing.T, dir, name string, width, height int) string {
	t.Helper()
	var buffer bytes.Buffer
	if err := png.Encode(&buffer, image.NewRGBA(image.Rect(0, 0, width, height))); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, buffer.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func seedProjectCleanupPrompt(
	t *testing.T,
	services *appServices,
	projectID, scope, folderID, inputPath, outputPath, name, promptText string,
) projectCleanupPromptSeed {
	t.Helper()
	ctx := context.Background()
	input, err := services.assets.ImportImageFile(ctx, projectID, inputPath)
	if err != nil {
		t.Fatal(err)
	}
	output, err := services.assets.ImportImageFile(ctx, projectID, outputPath)
	if err != nil {
		t.Fatal(err)
	}
	canvasNode, err := services.projects.CreateCanvasNode(ctx, projectID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := services.nodes.SetNodeContent(ctx, canvasNode.Node.ID, output.ID); err != nil {
		t.Fatal(err)
	}
	if err := services.assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID: output.ID, ProjectID: projectID,
		ProviderID: "cleanup-provider", ModelID: "cleanup-model",
		InputMode: "reference", Prompt: promptText, ParamsJSON: `{"seed":"42"}`,
		Inputs: []asset.AssetMetadataInput{{
			SlotIndex: 0, Role: "reference", Kind: "image",
			Name: filepath.Base(inputPath), InputAssetID: input.ID, InputBlobID: input.BlobID,
		}},
	}); err != nil {
		t.Fatal(err)
	}
	libraryProjectID := ""
	if scope == library.ScopeProject {
		libraryProjectID = projectID
	}
	saved, err := services.libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: scope, ProjectID: libraryProjectID, FolderID: folderID,
		SourceNodeID: canvasNode.Node.ID, SourceAssetID: output.ID,
		Name: name, NodeKind: "image", SelectedSlotIndices: []int{0},
	})
	if err != nil {
		t.Fatal(err)
	}
	return projectCleanupPromptSeed{
		input: input, output: output, nodeID: canvasNode.Node.ID, prompt: saved,
	}
}

func seedProjectCleanupDeletion(t *testing.T, services *appServices, name string) projectCleanupDeletionSeed {
	t.Helper()
	ctx := context.Background()
	created, err := services.projects.CreateProject(ctx, name)
	if err != nil {
		t.Fatal(err)
	}
	first, err := services.projects.CreateCanvasNode(ctx, created.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	second, err := services.projects.CreateCanvasNode(ctx, created.ID, "image", 240, 0)
	if err != nil {
		t.Fatal(err)
	}
	sourcePath := writeProjectCleanupPNG(t, t.TempDir(), "seed.png", 5, 4)
	imported, err := services.assets.ImportImageFile(ctx, created.ID, sourcePath)
	if err != nil {
		t.Fatal(err)
	}
	parent, err := services.libraries.CreateFolder(ctx, library.CreateFolderInput{
		Scope: library.ScopeProject, ProjectID: created.ID, Name: "素材",
	})
	if err != nil {
		t.Fatal(err)
	}
	child, err := services.libraries.CreateFolder(ctx, library.CreateFolderInput{
		Scope: library.ScopeProject, ProjectID: created.ID, ParentID: parent.ID, Name: "来源",
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = services.store.Transaction(ctx, []sqlite.Statement{
		{
			SQL:  "INSERT INTO node_config(node_id,config,revision) VALUES(?,?,1)",
			Args: []any{first.Node.ID, `{"provider_id":"","model_id":"","input_mode":"","prompt":"","params":{},"param_stash":{},"references":[]}`},
		},
		{
			SQL:  "INSERT INTO node_drafts(node_id,slot,asset_id) VALUES(?,?,?)",
			Args: []any{second.Node.ID, "reference:0:reference", imported.ID},
		},
		{
			SQL:  "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?)",
			Args: []any{first.Node.ID, second.Node.ID},
		},
		{
			SQL: `INSERT INTO library_asset_items(
				id,scope,project_id,folder_id,kind,name,blob_id,text_body,created_at,updated_at
			) VALUES('seed-item','project',?,?,'image','项目素材',?,'',1,1)`,
			Args: []any{created.ID, child.ID, imported.BlobID},
		},
		{
			SQL: `INSERT INTO saved_prompts(
				id,scope,project_id,folder_id,name,node_kind,provider_id,model_id,
				input_mode,prompt,params_json,created_at,updated_at
			) VALUES('seed-prompt','project',?,?,'项目提示词','image','','','','','{}',1,1)`,
			Args: []any{created.ID, child.ID},
		},
		{
			SQL: `INSERT INTO saved_prompt_attachments(
				id,saved_prompt_id,slot_index,role,kind,name,blob_id
			) VALUES('seed-attachment','seed-prompt',0,'reference','image','参考',?)`,
			Args: []any{imported.BlobID},
		},
		{
			SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,
				input_mode,prompt,params_json,created_at,updated_at
			) VALUES('seed-task',?,?,'image','succeeded','provider','model','reference','','{}',1,1)`,
			Args: []any{created.ID, first.Node.ID},
		},
		{
			SQL: `INSERT INTO generation_task_inputs(
				task_id,slot_index,role,kind,name,input_asset_id,input_blob_id
			) VALUES('seed-task',0,'reference','image','参考',?,?)`,
			Args: []any{imported.ID, imported.BlobID},
		},
		{
			SQL: `INSERT INTO generation_versions(
				id,project_id,node_id,task_id,version_number,output_asset_id,created_at
			) VALUES('seed-version',?,?,'seed-task',1,?,1)`,
			Args: []any{created.ID, first.Node.ID, imported.ID},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	return projectCleanupDeletionSeed{
		projectID: created.ID, firstNodeID: first.Node.ID,
		secondNodeID: second.Node.ID, asset: imported, taskID: "seed-task",
	}
}

func projectCleanupCount(t *testing.T, services *appServices, query string, args ...any) int64 {
	t.Helper()
	rows, err := services.store.Query(context.Background(), query, args...)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
		t.Fatalf("count rows = %#v", rows.Values)
	}
	count, ok := rows.Values[0][0].(int64)
	if !ok {
		t.Fatalf("count value has type %T", rows.Values[0][0])
	}
	return count
}

type projectCleanupHolderCounts struct {
	projectAssets     int64
	libraryItems      int64
	promptAttachments int64
}

func projectCleanupBlobHolders(t *testing.T, services *appServices, blobID string) projectCleanupHolderCounts {
	t.Helper()
	return projectCleanupHolderCounts{
		projectAssets: projectCleanupCount(t, services,
			"SELECT COUNT(*) FROM project_assets WHERE blob_id=?", blobID),
		libraryItems: projectCleanupCount(t, services,
			"SELECT COUNT(*) FROM library_asset_items WHERE blob_id=?", blobID),
		promptAttachments: projectCleanupCount(t, services,
			"SELECT COUNT(*) FROM saved_prompt_attachments WHERE blob_id=?", blobID),
	}
}

func assertProjectCleanupBlobHolders(
	t *testing.T,
	services *appServices,
	blobID string,
	want projectCleanupHolderCounts,
) {
	t.Helper()
	if got := projectCleanupBlobHolders(t, services, blobID); got != want {
		t.Fatalf("blob %s holders = %#v, want %#v", blobID, got, want)
	}
}

func projectCleanupManagedPath(services *appServices, relativePath string) string {
	return filepath.Join(services.media.Root(), filepath.FromSlash(relativePath))
}

func assertProjectCleanupFileExists(t *testing.T, path string, want bool) {
	t.Helper()
	_, err := os.Stat(path)
	exists := err == nil
	if !exists && !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
	if exists != want {
		t.Fatalf("file %s exists = %v, want %v", path, exists, want)
	}
}

func mustProjectCleanupBlob(t *testing.T, services *appServices, blobID string) asset.Blob {
	t.Helper()
	blob, err := services.assets.GetBlob(context.Background(), blobID)
	if err != nil {
		t.Fatal(err)
	}
	return blob
}

func assertProjectCleanupBlobMissing(t *testing.T, services *appServices, blobID string) {
	t.Helper()
	if _, err := services.assets.GetBlob(context.Background(), blobID); !errors.Is(err, asset.ErrBlobNotFound) {
		t.Fatalf("blob %s lookup = %v", blobID, err)
	}
}

func projectCleanupManagedFiles(t *testing.T, root string) map[string]string {
	t.Helper()
	files := map[string]string{}
	err := filepath.WalkDir(root, func(path string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() {
			return nil
		}
		relativePath, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		files[filepath.ToSlash(relativePath)] = string(data)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return files
}

var projectCleanupBusinessTables = []string{
	"asset_metadata",
	"asset_metadata_inputs",
	"blobs",
	"canvas_nodes",
	"generation_tasks",
	"generation_task_inputs",
	"generation_versions",
	"library_asset_items",
	"library_folders",
	"node_config",
	"node_drafts",
	"node_references",
	"nodes",
	"project_assets",
	"projects",
	"saved_prompt_attachments",
	"saved_prompts",
}

func projectCleanupBusinessRows(t *testing.T, services *appServices) map[string]string {
	t.Helper()
	snapshot := make(map[string]string, len(projectCleanupBusinessTables))
	for _, table := range projectCleanupBusinessTables {
		rows, err := services.store.Query(context.Background(),
			"SELECT * FROM "+table+" ORDER BY rowid")
		if err != nil {
			t.Fatal(err)
		}
		snapshot[table] = fmt.Sprintf("%#v", rows.Values)
	}
	return snapshot
}

func assertProjectCleanupForeignKeyCheck(t *testing.T, services *appServices) {
	t.Helper()
	rows, err := services.store.Query(context.Background(), "PRAGMA foreign_key_check")
	if err != nil {
		t.Fatal(err)
	}
	if len(rows.Values) != 0 {
		t.Fatalf("foreign key violations = %#v", rows.Values)
	}
}

func assertProjectCleanupProjectRowsGone(
	t *testing.T,
	services *appServices,
	projectID string,
	nodeIDs, taskIDs []string,
) {
	t.Helper()
	checks := []struct {
		table string
		query string
		args  []any
	}{
		{"canvas_nodes", "SELECT COUNT(*) FROM canvas_nodes WHERE project_id=?", []any{projectID}},
		{"nodes", "SELECT COUNT(*) FROM nodes WHERE project_id=?", []any{projectID}},
		{"generation_versions", "SELECT COUNT(*) FROM generation_versions WHERE project_id=?", []any{projectID}},
		{"generation_tasks", "SELECT COUNT(*) FROM generation_tasks WHERE project_id=?", []any{projectID}},
		{"project_assets", "SELECT COUNT(*) FROM project_assets WHERE project_id=?", []any{projectID}},
		{"asset_metadata", "SELECT COUNT(*) FROM asset_metadata WHERE project_id=?", []any{projectID}},
		{"asset_metadata_inputs", "SELECT COUNT(*) FROM asset_metadata_inputs WHERE project_id=?", []any{projectID}},
		{"library_asset_items", "SELECT COUNT(*) FROM library_asset_items WHERE scope='project' AND project_id=?", []any{projectID}},
		{"saved_prompts", "SELECT COUNT(*) FROM saved_prompts WHERE scope='project' AND project_id=?", []any{projectID}},
		{"saved_prompt_attachments", `SELECT COUNT(*) FROM saved_prompt_attachments attachments
			WHERE EXISTS(
				SELECT 1 FROM saved_prompts prompts
				WHERE prompts.id=attachments.saved_prompt_id
					AND prompts.scope='project' AND prompts.project_id=?
			)`, []any{projectID}},
		{"library_folders", "SELECT COUNT(*) FROM library_folders WHERE scope='project' AND project_id=?", []any{projectID}},
		{"projects", "SELECT COUNT(*) FROM projects WHERE id=?", []any{projectID}},
	}
	for _, nodeID := range nodeIDs {
		checks = append(checks,
			struct {
				table string
				query string
				args  []any
			}{"node_config", "SELECT COUNT(*) FROM node_config WHERE node_id=?", []any{nodeID}},
			struct {
				table string
				query string
				args  []any
			}{"node_drafts", "SELECT COUNT(*) FROM node_drafts WHERE node_id=?", []any{nodeID}},
			struct {
				table string
				query string
				args  []any
			}{"node_references", "SELECT COUNT(*) FROM node_references WHERE source_node_id=? OR target_node_id=?", []any{nodeID, nodeID}},
		)
	}
	for _, taskID := range taskIDs {
		checks = append(checks, struct {
			table string
			query string
			args  []any
		}{"generation_task_inputs", "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", []any{taskID}})
	}
	for _, check := range checks {
		if count := projectCleanupCount(t, services, check.query, check.args...); count != 0 {
			t.Fatalf("%s project rows = %d", check.table, count)
		}
	}
}

func TestAssembledProjectDeletionLifecycle(test *testing.T) {
	ctx := context.Background()
	dataDir := test.TempDir()
	services := assembleProjectCleanupServices(test, dataDir, filepath.Join(dataDir, "kurobako.db"))
	test.Cleanup(func() { _ = closeAssembledServices(services) })

	sourceProject, err := services.projects.CreateProject(ctx, "来源项目")
	if err != nil {
		test.Fatal(err)
	}
	targetProject, err := services.projects.CreateProject(ctx, "目标项目")
	if err != nil {
		test.Fatal(err)
	}
	parentFolder, err := services.libraries.CreateFolder(ctx, library.CreateFolderInput{
		Scope: library.ScopeProject, ProjectID: sourceProject.ID, Name: "来源素材",
	})
	if err != nil {
		test.Fatal(err)
	}
	childFolder, err := services.libraries.CreateFolder(ctx, library.CreateFolderInput{
		Scope: library.ScopeProject, ProjectID: sourceProject.ID,
		ParentID: parentFolder.ID, Name: "来源子目录",
	})
	if err != nil {
		test.Fatal(err)
	}

	globalItem, err := services.libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeGlobal, Name: "全局独占素材",
		SourcePath: writeProjectCleanupPNG(test, dataDir, "global-item.png", 10, 7),
	})
	if err != nil {
		test.Fatal(err)
	}
	projectItem, err := services.libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeProject, ProjectID: sourceProject.ID, FolderID: childFolder.ID,
		Name:       "项目独占素材",
		SourcePath: writeProjectCleanupPNG(test, dataDir, "project-item.png", 9, 6),
	})
	if err != nil {
		test.Fatal(err)
	}
	projectOnlyAsset, err := services.assets.ImportImageFile(ctx, sourceProject.ID,
		writeProjectCleanupPNG(test, dataDir, "project-only.png", 4, 3))
	if err != nil {
		test.Fatal(err)
	}
	projectPrompt := seedProjectCleanupPrompt(
		test, services, sourceProject.ID, library.ScopeProject, childFolder.ID,
		writeProjectCleanupPNG(test, dataDir, "project-prompt-input.png", 7, 5),
		writeProjectCleanupPNG(test, dataDir, "project-prompt-output.png", 6, 6),
		"项目提示词", "项目提示词配方",
	)
	projectPromptInputResult, err := services.assets.DeleteProjectAsset(
		ctx, projectPrompt.input.ID, []string{projectPrompt.output.ID}, true,
	)
	if err != nil || !projectPromptInputResult.Deleted {
		test.Fatalf("detach project prompt input = %#v, %v", projectPromptInputResult, err)
	}
	globalPrompt := seedProjectCleanupPrompt(
		test, services, sourceProject.ID, library.ScopeGlobal, "",
		writeProjectCleanupPNG(test, dataDir, "global-prompt-input.png", 8, 5),
		writeProjectCleanupPNG(test, dataDir, "global-prompt-output.png", 7, 7),
		"全局提示词", "全局提示词配方",
	)
	globalSharedItem, err := services.libraries.SaveProjectAssetToLibrary(ctx, library.SaveAssetToLibraryInput{
		Scope: library.ScopeGlobal, AssetID: globalPrompt.input.ID, Name: "共享全局素材",
	})
	if err != nil {
		test.Fatal(err)
	}
	if globalSharedItem.BlobID != globalPrompt.input.BlobID {
		test.Fatalf("shared global item blob = %q, want %q", globalSharedItem.BlobID, globalPrompt.input.BlobID)
	}

	assertProjectCleanupBlobHolders(test, services, projectOnlyAsset.BlobID, projectCleanupHolderCounts{
		projectAssets: 1,
	})
	assertProjectCleanupBlobHolders(test, services, projectItem.BlobID, projectCleanupHolderCounts{
		libraryItems: 1,
	})
	assertProjectCleanupBlobHolders(test, services, projectPrompt.input.BlobID, projectCleanupHolderCounts{
		promptAttachments: 1,
	})
	assertProjectCleanupBlobHolders(test, services, globalItem.BlobID, projectCleanupHolderCounts{
		libraryItems: 1,
	})
	assertProjectCleanupBlobHolders(test, services, globalPrompt.input.BlobID, projectCleanupHolderCounts{
		projectAssets:     1,
		libraryItems:      1,
		promptAttachments: 1,
	})

	targetNode, err := services.projects.CreateCanvasNode(ctx, targetProject.ID, "image", 200, 100)
	if err != nil {
		test.Fatal(err)
	}
	applied, err := services.nodes.ApplySavedPrompt(ctx, targetNode.Node.ID, 0, globalPrompt.prompt.ID)
	if err != nil {
		test.Fatal(err)
	}
	if applied.Prompt != "全局提示词配方" || len(applied.References) != 1 ||
		applied.References[0].Media == nil ||
		applied.References[0].Media.Width != 8 || applied.References[0].Media.Height != 5 {
		test.Fatalf("target draft from global prompt = %#v", applied)
	}
	targetPromptAsset, err := services.assets.GetAsset(ctx, applied.References[0].AssetID)
	if err != nil {
		test.Fatal(err)
	}
	if targetPromptAsset.ProjectID != targetProject.ID ||
		targetPromptAsset.BlobID != globalPrompt.input.BlobID {
		test.Fatalf("target global prompt asset = %#v", targetPromptAsset)
	}

	remainingNode, err := services.projects.CreateCanvasNode(ctx, sourceProject.ID, "image", 400, 0)
	if err != nil {
		test.Fatal(err)
	}
	taskInput, err := services.assets.ImportImageFile(ctx, sourceProject.ID,
		writeProjectCleanupPNG(test, dataDir, "task-input.png", 3, 2))
	if err != nil {
		test.Fatal(err)
	}
	_, err = services.store.Transaction(ctx, []sqlite.Statement{
		{
			SQL:  "INSERT INTO node_config(node_id,config,revision) VALUES(?,?,1)",
			Args: []any{projectPrompt.nodeID, `{"provider_id":"","model_id":"","input_mode":"","prompt":"","params":{},"param_stash":{},"references":[]}`},
		},
		{
			SQL:  "INSERT INTO node_drafts(node_id,slot,asset_id) VALUES(?,?,?)",
			Args: []any{projectPrompt.nodeID, "reference:0:reference", taskInput.ID},
		},
		{
			SQL:  "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?)",
			Args: []any{remainingNode.Node.ID, projectPrompt.nodeID},
		},
		{
			SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,
				input_mode,prompt,params_json,created_at,updated_at
			) VALUES('cleanup-task',?,?,'image','uncertain','provider','model','reference','清理任务','{}',1,1)`,
			Args: []any{sourceProject.ID, projectPrompt.nodeID},
		},
		{
			SQL: `INSERT INTO generation_task_inputs(
				task_id,slot_index,role,kind,name,input_asset_id,input_blob_id
			) VALUES('cleanup-task',0,'reference','image','任务输入',?,?)`,
			Args: []any{taskInput.ID, taskInput.BlobID},
		},
		{
			SQL: `INSERT INTO generation_versions(
				id,project_id,node_id,task_id,version_number,output_asset_id,created_at
			) VALUES('cleanup-version',?,?,'cleanup-task',1,?,1)`,
			Args: []any{sourceProject.ID, projectPrompt.nodeID, projectPrompt.output.ID},
		},
	})
	if err != nil {
		test.Fatal(err)
	}

	blockedChanges, unsubscribeBlocked := recordProjectCleanupChanges(services)
	beforeRows := projectCleanupBusinessRows(test, services)
	beforeFiles := projectCleanupManagedFiles(test, services.media.Root())
	err = services.projects.DeleteProject(ctx, sourceProject.ID)
	if !errors.Is(err, project.ErrProjectHasActiveTasks) {
		unsubscribeBlocked()
		test.Fatalf("project deletion with active task = %v", err)
	}
	unsubscribeBlocked()
	if events := blockedChanges.snapshot(); len(events) != 0 {
		test.Fatalf("blocked project deletion notifications = %#v", events)
	}
	if afterRows := projectCleanupBusinessRows(test, services); !maps.Equal(beforeRows, afterRows) {
		test.Fatal("blocked project deletion changed database rows")
	}
	if afterFiles := projectCleanupManagedFiles(test, services.media.Root()); !maps.Equal(beforeFiles, afterFiles) {
		test.Fatal("blocked project deletion changed managed files")
	}
	if _, err := services.projects.GetProject(ctx, sourceProject.ID); err != nil {
		test.Fatalf("blocked deletion removed the project: %v", err)
	}
	if _, err := services.assets.GetBlob(ctx, projectOnlyAsset.BlobID); err != nil {
		test.Fatalf("blocked deletion removed an exclusive asset blob: %v", err)
	}
	if _, err := services.libraries.GetAssetItem(ctx, projectItem.ID); err != nil {
		test.Fatalf("blocked deletion removed a project library item: %v", err)
	}
	if _, err := services.libraries.GetSavedPrompt(ctx, projectPrompt.prompt.ID); err != nil {
		test.Fatalf("blocked deletion removed a project saved prompt: %v", err)
	}

	if _, err := services.store.Transaction(ctx, []sqlite.Statement{{
		SQL:  "UPDATE generation_tasks SET status='succeeded',updated_at=2 WHERE id='cleanup-task'",
		Args: []any{},
	}}); err != nil {
		test.Fatal(err)
	}

	if err := services.projects.DeleteCanvasNodes(ctx, sourceProject.ID, []string{globalPrompt.nodeID}); err != nil {
		test.Fatal(err)
	}
	globalPromptInputResult, err := services.assets.DeleteProjectAsset(
		ctx, globalPrompt.input.ID, []string{globalPrompt.output.ID}, true,
	)
	if err != nil || !globalPromptInputResult.Deleted {
		test.Fatalf("detach global prompt source input = %#v, %v", globalPromptInputResult, err)
	}
	globalPromptOutputResult, err := services.assets.DeleteProjectAsset(
		ctx, globalPrompt.output.ID, nil, true,
	)
	if err != nil || !globalPromptOutputResult.Deleted {
		test.Fatalf("delete global prompt source output = %#v, %v", globalPromptOutputResult, err)
	}

	beforeProjectDeleteDraft, err := services.nodes.GetNodeDraft(ctx, targetNode.Node.ID)
	if err != nil {
		test.Fatal(err)
	}
	projectItemBlob := mustProjectCleanupBlob(test, services, projectItem.BlobID)
	projectItemPath := projectCleanupManagedPath(services, projectItemBlob.RelativePath)
	projectAssetPath := projectCleanupManagedPath(services, projectOnlyAsset.RelativePath)
	projectPromptPath := projectCleanupManagedPath(services, projectPrompt.input.RelativePath)
	if err := services.projects.DeleteProject(ctx, sourceProject.ID); err != nil {
		test.Fatal(err)
	}
	if _, err := services.projects.GetProject(ctx, sourceProject.ID); !errors.Is(err, project.ErrProjectNotFound) {
		test.Fatalf("deleted project lookup = %v", err)
	}
	assertProjectCleanupProjectRowsGone(test, services, sourceProject.ID,
		[]string{projectPrompt.nodeID, globalPrompt.nodeID, remainingNode.Node.ID},
		[]string{"cleanup-task"})
	assertProjectCleanupForeignKeyCheck(test, services)

	for _, removed := range []struct {
		blobID string
		path   string
	}{
		{projectOnlyAsset.BlobID, projectAssetPath},
		{projectItem.BlobID, projectItemPath},
		{projectPrompt.input.BlobID, projectPromptPath},
	} {
		assertProjectCleanupBlobMissing(test, services, removed.blobID)
		assertProjectCleanupFileExists(test, removed.path, false)
	}
	if _, err := services.assets.GetAsset(ctx, projectOnlyAsset.ID); !errors.Is(err, asset.ErrAssetNotFound) {
		test.Fatalf("project-only asset lookup = %v", err)
	}
	if _, err := services.libraries.GetAssetItem(ctx, projectItem.ID); !errors.Is(err, library.ErrItemNotFound) {
		test.Fatalf("project-only library item lookup = %v", err)
	}
	if _, err := services.libraries.GetSavedPrompt(ctx, projectPrompt.prompt.ID); !errors.Is(err, library.ErrPromptNotFound) {
		test.Fatalf("project-only prompt lookup = %v", err)
	}
	if count := projectCleanupCount(test, services,
		"SELECT COUNT(*) FROM project_assets WHERE blob_id=? AND project_id=?",
		globalPrompt.input.BlobID, sourceProject.ID); count != 0 {
		test.Fatalf("source project assets for the global prompt blob = %d", count)
	}

	globalItemBlob := mustProjectCleanupBlob(test, services, globalItem.BlobID)
	globalPromptBlob := mustProjectCleanupBlob(test, services, globalPrompt.input.BlobID)
	globalPromptPath := projectCleanupManagedPath(services, globalPromptBlob.RelativePath)
	globalPromptBytes, err := os.ReadFile(globalPromptPath)
	if err != nil {
		test.Fatal(err)
	}
	assertProjectCleanupFileExists(test,
		projectCleanupManagedPath(services, globalItemBlob.RelativePath), true)
	assertProjectCleanupFileExists(test, globalPromptPath, true)
	assertProjectCleanupBlobHolders(test, services, globalItem.BlobID, projectCleanupHolderCounts{
		libraryItems: 1,
	})
	globalLibrary, err := services.libraries.ListLibrary(ctx, library.ScopeGlobal, "")
	if err != nil {
		test.Fatal(err)
	}
	globalItemsByID := make(map[string]library.AssetItem, len(globalLibrary.AssetItems))
	for _, item := range globalLibrary.AssetItems {
		globalItemsByID[item.ID] = item
	}
	if len(globalItemsByID) != 2 || globalItemsByID[globalItem.ID].Media == nil ||
		globalItemsByID[globalSharedItem.ID].Media == nil {
		test.Fatalf("global library after source deletion = %#v", globalLibrary)
	}
	restoredPrompt, err := services.libraries.GetSavedPrompt(ctx, globalPrompt.prompt.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(restoredPrompt.Attachments) != 1 || restoredPrompt.Attachments[0].Media == nil {
		test.Fatalf("global prompt after source deletion = %#v", restoredPrompt)
	}
	afterProjectDeleteDraft, err := services.nodes.GetNodeDraft(ctx, targetNode.Node.ID)
	if err != nil {
		test.Fatal(err)
	}
	if afterProjectDeleteDraft.Revision != beforeProjectDeleteDraft.Revision ||
		afterProjectDeleteDraft.Prompt != "全局提示词配方" ||
		len(afterProjectDeleteDraft.References) != 1 ||
		afterProjectDeleteDraft.References[0].AssetID != applied.References[0].AssetID {
		test.Fatalf("target draft after source deletion = %#v", afterProjectDeleteDraft)
	}

	beforeRejectedWrites := projectCleanupManagedFiles(test, services.media.Root())
	rejectionPath := writeProjectCleanupPNG(test, dataDir, "rejected-project.png", 2, 2)
	if _, err := services.assets.ImportImageFile(ctx, sourceProject.ID, rejectionPath); err == nil ||
		!strings.Contains(err.Error(), "project not found") {
		test.Fatalf("deleted project image import = %v", err)
	}
	if _, err := services.assets.ReuseBlobInProject(ctx, sourceProject.ID, globalItem.BlobID, "stale.png"); err == nil ||
		!strings.Contains(err.Error(), "project not found") {
		test.Fatalf("deleted project blob reuse = %v", err)
	}
	if _, err := services.assets.CreateText(ctx, sourceProject.ID, "不应写入"); err == nil ||
		!strings.Contains(err.Error(), "project not found") {
		test.Fatalf("deleted project text creation = %v", err)
	}
	if count := projectCleanupCount(test, services,
		"SELECT COUNT(*) FROM project_assets WHERE project_id=?", sourceProject.ID); count != 0 {
		test.Fatalf("rejected writes created project assets = %d", count)
	}
	if after := projectCleanupManagedFiles(test, services.media.Root()); !maps.Equal(beforeRejectedWrites, after) {
		test.Fatal("rejected writes changed managed files")
	}

	placedNode, err := services.projects.CreateCanvasNodeFromLibraryItem(
		ctx, targetProject.ID, globalItem.ID, 300, 100,
	)
	if err != nil {
		test.Fatal(err)
	}
	if placedNode.Node.CurrentAssetID == "" || placedNode.Node.Media == nil ||
		placedNode.Node.Media.Width != 10 || placedNode.Node.Media.Height != 7 {
		test.Fatalf("post-deletion placed library node = %#v", placedNode)
	}
	placedAsset, err := services.assets.GetAsset(ctx, placedNode.Node.CurrentAssetID)
	if err != nil {
		test.Fatal(err)
	}
	if placedAsset.ProjectID != targetProject.ID || placedAsset.BlobID != globalItem.BlobID {
		test.Fatalf("post-deletion placed asset = %#v", placedAsset)
	}
	emptyNode, err := services.projects.CreateCanvasNode(ctx, targetProject.ID, "image", 400, 100)
	if err != nil {
		test.Fatal(err)
	}
	filledNode, err := services.nodes.FillEmptyNodeFromLibraryItem(ctx, emptyNode.Node.ID, globalItem.ID)
	if err != nil {
		test.Fatal(err)
	}
	if filledNode.CurrentAssetID == "" || filledNode.Media == nil ||
		filledNode.Media.Width != 10 || filledNode.Media.Height != 7 {
		test.Fatalf("post-deletion filled node = %#v", filledNode)
	}
	filledAsset, err := services.assets.GetAsset(ctx, filledNode.CurrentAssetID)
	if err != nil {
		test.Fatal(err)
	}
	if filledAsset.ProjectID != targetProject.ID || filledAsset.BlobID != globalItem.BlobID {
		test.Fatalf("post-deletion filled asset = %#v", filledAsset)
	}
	freshTarget, err := services.projects.CreateCanvasNode(ctx, targetProject.ID, "image", 500, 100)
	if err != nil {
		test.Fatal(err)
	}
	freshApplied, err := services.nodes.ApplySavedPrompt(ctx, freshTarget.Node.ID, 0, globalPrompt.prompt.ID)
	if err != nil {
		test.Fatal(err)
	}
	if freshApplied.Prompt != "全局提示词配方" || len(freshApplied.References) != 1 ||
		freshApplied.References[0].Media == nil ||
		freshApplied.References[0].Media.Width != 8 || freshApplied.References[0].Media.Height != 5 {
		test.Fatalf("post-deletion applied prompt draft = %#v", freshApplied)
	}
	freshAppliedAsset, err := services.assets.GetAsset(ctx, freshApplied.References[0].AssetID)
	if err != nil {
		test.Fatal(err)
	}
	if freshAppliedAsset.ProjectID != targetProject.ID ||
		freshAppliedAsset.BlobID != globalPrompt.input.BlobID {
		test.Fatalf("post-deletion applied prompt asset = %#v", freshAppliedAsset)
	}

	targetNodeIDs := []string{
		targetNode.Node.ID, placedNode.Node.ID, emptyNode.Node.ID, freshTarget.Node.ID,
	}
	if err := services.projects.DeleteCanvasNodes(ctx, targetProject.ID, targetNodeIDs); err != nil {
		test.Fatal(err)
	}
	targetAssetIDs := []string{
		applied.References[0].AssetID,
		placedNode.Node.CurrentAssetID,
		filledNode.CurrentAssetID,
		freshApplied.References[0].AssetID,
	}
	seenAssets := map[string]bool{}
	for _, assetID := range targetAssetIDs {
		if seenAssets[assetID] {
			continue
		}
		seenAssets[assetID] = true
		result, err := services.assets.DeleteProjectAsset(ctx, assetID, nil, true)
		if err != nil || !result.Deleted {
			test.Fatalf("target asset deletion %s = %#v, %v", assetID, result, err)
		}
	}
	if _, err := services.assets.GetBlob(ctx, globalItem.BlobID); err != nil {
		test.Fatalf("global item blob removed before its last holder: %v", err)
	}
	if _, err := services.assets.GetBlob(ctx, globalPrompt.input.BlobID); err != nil {
		test.Fatalf("global prompt blob removed before its last holder: %v", err)
	}

	assertProjectCleanupBlobHolders(test, services, globalPrompt.input.BlobID, projectCleanupHolderCounts{
		libraryItems:      1,
		promptAttachments: 1,
	})
	if err := services.libraries.DeleteAssetItem(ctx, globalSharedItem.ID); err != nil {
		test.Fatal(err)
	}
	assertProjectCleanupBlobHolders(test, services, globalPrompt.input.BlobID, projectCleanupHolderCounts{
		promptAttachments: 1,
	})
	if _, err := services.assets.GetBlob(ctx, globalPrompt.input.BlobID); err != nil {
		test.Fatalf("shared global blob removed while the prompt still holds it: %v", err)
	}
	retainedBytes, err := os.ReadFile(globalPromptPath)
	if err != nil {
		test.Fatalf("shared global file was removed while the prompt still holds it: %v", err)
	}
	if !bytes.Equal(retainedBytes, globalPromptBytes) {
		test.Fatal("shared global file changed after deleting one global holder")
	}

	if err := services.libraries.DeleteAssetItem(ctx, globalItem.ID); err != nil {
		test.Fatal(err)
	}
	assertProjectCleanupBlobMissing(test, services, globalItem.BlobID)
	assertProjectCleanupFileExists(test,
		projectCleanupManagedPath(services, globalItemBlob.RelativePath), false)
	if err := services.libraries.DeleteSavedPrompt(ctx, globalPrompt.prompt.ID); err != nil {
		test.Fatal(err)
	}
	assertProjectCleanupBlobMissing(test, services, globalPrompt.input.BlobID)
	assertProjectCleanupFileExists(test, globalPromptPath, false)
}

func installProjectCleanupOrderAudit(t *testing.T, services *appServices) {
	t.Helper()
	statements := []sqlite.Statement{
		{SQL: `CREATE TABLE project_cleanup_audit(
			sequence INTEGER PRIMARY KEY,
			phase TEXT NOT NULL
		)`},
		{SQL: `CREATE TRIGGER project_cleanup_audit_canvas_nodes
			AFTER DELETE ON canvas_nodes
			BEGIN
				INSERT INTO project_cleanup_audit(phase) VALUES('canvas_nodes');
			END`},
		{SQL: `CREATE TRIGGER project_cleanup_require_nodes_after_canvas
			BEFORE DELETE ON nodes
			WHEN EXISTS (SELECT 1 FROM canvas_nodes WHERE project_id=OLD.project_id)
			BEGIN
				SELECT RAISE(ABORT,'canvas_nodes must be deleted before nodes');
			END`},
		{SQL: `CREATE TRIGGER project_cleanup_audit_nodes
			AFTER DELETE ON nodes
			BEGIN
				INSERT INTO project_cleanup_audit(phase) VALUES('nodes');
			END`},
		{SQL: `CREATE TRIGGER project_cleanup_audit_generation_versions
			AFTER DELETE ON generation_versions
			BEGIN
				INSERT INTO project_cleanup_audit(phase) VALUES('generation_versions');
			END`},
		{SQL: `CREATE TRIGGER project_cleanup_audit_generation_tasks
			AFTER DELETE ON generation_tasks
			BEGIN
				INSERT INTO project_cleanup_audit(phase) VALUES('generation_tasks');
			END`},
		{SQL: `CREATE TRIGGER project_cleanup_audit_saved_prompts
			AFTER DELETE ON saved_prompts
			BEGIN
				INSERT INTO project_cleanup_audit(phase) VALUES('saved_prompts');
			END`},
		{SQL: `CREATE TRIGGER project_cleanup_audit_library_asset_items
			AFTER DELETE ON library_asset_items
			BEGIN
				INSERT INTO project_cleanup_audit(phase) VALUES('library_asset_items');
			END`},
		{SQL: `CREATE TRIGGER project_cleanup_audit_library_folders_unbind
			AFTER UPDATE OF parent_id ON library_folders
			WHEN OLD.parent_id IS NOT NULL AND NEW.parent_id IS NULL
			BEGIN
				INSERT INTO project_cleanup_audit(phase) VALUES('library_folders_unbind');
			END`},
		{SQL: `CREATE TRIGGER project_cleanup_audit_library_folders
			AFTER DELETE ON library_folders
			BEGIN
				INSERT INTO project_cleanup_audit(phase) VALUES('library_folders');
			END`},
		{SQL: `CREATE TRIGGER project_cleanup_audit_project_assets
			AFTER DELETE ON project_assets
			BEGIN
				INSERT INTO project_cleanup_audit(phase) VALUES('project_assets');
			END`},
		{SQL: `CREATE TRIGGER project_cleanup_audit_projects
			AFTER DELETE ON projects
			BEGIN
				INSERT INTO project_cleanup_audit(phase) VALUES('projects');
			END`},
	}
	if _, err := services.store.Transaction(context.Background(), statements); err != nil {
		t.Fatal(err)
	}
}

func dedupeProjectCleanupPhases(values []string) []string {
	deduped := make([]string, 0, len(values))
	for _, value := range values {
		if len(deduped) > 0 && deduped[len(deduped)-1] == value {
			continue
		}
		deduped = append(deduped, value)
	}
	return deduped
}

func TestAssembledProjectDeletionSQLOrder(test *testing.T) {
	ctx := context.Background()
	dataDir := test.TempDir()
	services := assembleProjectCleanupServices(test, dataDir, filepath.Join(dataDir, "kurobako.db"))
	test.Cleanup(func() { _ = closeAssembledServices(services) })

	seed := seedProjectCleanupDeletion(test, services, "SQL 顺序项目")
	installProjectCleanupOrderAudit(test, services)
	if err := services.projects.DeleteProject(ctx, seed.projectID); err != nil {
		test.Fatal(err)
	}
	rows, err := services.store.Query(ctx,
		"SELECT phase FROM project_cleanup_audit ORDER BY sequence")
	if err != nil {
		test.Fatal(err)
	}
	phases := make([]string, 0, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 1 {
			test.Fatalf("audit row = %#v", row)
		}
		phase, ok := row[0].(string)
		if !ok {
			test.Fatalf("audit phase has type %T", row[0])
		}
		phases = append(phases, phase)
	}
	want := []string{
		"canvas_nodes",
		"nodes",
		"generation_versions",
		"generation_tasks",
		"saved_prompts",
		"library_asset_items",
		"library_folders_unbind",
		"library_folders",
		"project_assets",
		"projects",
	}
	if got := dedupeProjectCleanupPhases(phases); !slices.Equal(got, want) {
		test.Fatalf("delete order = %#v, want %#v", got, want)
	}
	if _, err := services.projects.GetProject(ctx, seed.projectID); !errors.Is(err, project.ErrProjectNotFound) {
		test.Fatalf("project lookup after ordered deletion = %v", err)
	}
	assertProjectCleanupForeignKeyCheck(test, services)
}

func TestAssembledProjectDeletionRollbackSkipsPostCommit(test *testing.T) {
	ctx := context.Background()
	dataDir := test.TempDir()
	services := assembleProjectCleanupServices(test, dataDir, filepath.Join(dataDir, "kurobako.db"))
	test.Cleanup(func() { _ = closeAssembledServices(services) })

	seed := seedProjectCleanupDeletion(test, services, "回滚项目")
	checker := &projectCleanupHolderChecker{}
	services.assets.RegisterBlobHolderChecker(checker)
	if _, err := services.store.Transaction(ctx, []sqlite.Statement{{
		SQL: `CREATE TRIGGER project_cleanup_reject_project_delete
			BEFORE DELETE ON projects
			BEGIN
				SELECT RAISE(ABORT,'project cleanup rollback sentinel');
			END`,
	}}); err != nil {
		test.Fatal(err)
	}
	changes, unsubscribe := recordProjectCleanupChanges(services)
	defer unsubscribe()
	beforeRows := projectCleanupBusinessRows(test, services)
	beforeFiles := projectCleanupManagedFiles(test, services.media.Root())

	err := services.projects.DeleteProject(ctx, seed.projectID)
	if err == nil || !strings.Contains(err.Error(), "project cleanup rollback sentinel") {
		test.Fatalf("main transaction failure = %v", err)
	}
	if afterRows := projectCleanupBusinessRows(test, services); !maps.Equal(beforeRows, afterRows) {
		test.Fatal("rollback changed database rows")
	}
	if afterFiles := projectCleanupManagedFiles(test, services.media.Root()); !maps.Equal(beforeFiles, afterFiles) {
		test.Fatal("rollback changed managed files")
	}
	if calls := checker.blobIDs(); len(calls) != 0 {
		test.Fatalf("post-commit holder checks after rollback = %#v", calls)
	}
	if events := changes.snapshot(); len(events) != 0 {
		test.Fatalf("rollback notifications = %#v", events)
	}
	if _, err := services.projects.GetProject(ctx, seed.projectID); err != nil {
		test.Fatalf("rollback removed the project: %v", err)
	}
	assertProjectCleanupForeignKeyCheck(test, services)
}

func TestAssembledProjectDeletionPostCommitIsolation(test *testing.T) {
	test.Run("library failure", func(test *testing.T) {
		assertProjectDeletionWithReclaimFailures(test, false)
	})
	test.Run("both fail", func(test *testing.T) {
		assertProjectDeletionWithReclaimFailures(test, true)
	})
}

func assertProjectDeletionWithReclaimFailures(test *testing.T, failAsset bool) {
	test.Helper()
	ctx := context.Background()
	dataDir := test.TempDir()
	services := assembleProjectCleanupServices(test, dataDir, filepath.Join(dataDir, "kurobako.db"))
	test.Cleanup(func() { _ = closeAssembledServices(services) })

	created, err := services.projects.CreateProject(ctx, "提交后失败隔离")
	if err != nil {
		test.Fatal(err)
	}
	projectAsset, err := services.assets.ImportImageFile(ctx, created.ID,
		writeProjectCleanupPNG(test, dataDir, "post-commit-asset.png", 4, 4))
	if err != nil {
		test.Fatal(err)
	}
	libraryItem, err := services.libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeProject, ProjectID: created.ID, Name: "提交后失败素材",
		SourcePath: writeProjectCleanupPNG(test, dataDir, "post-commit-library.png", 5, 3),
	})
	if err != nil {
		test.Fatal(err)
	}
	assetBlob := mustProjectCleanupBlob(test, services, projectAsset.BlobID)
	libraryBlob := mustProjectCleanupBlob(test, services, libraryItem.BlobID)
	failures := map[string]error{libraryItem.BlobID: errLibPostCommit}
	if failAsset {
		failures[projectAsset.BlobID] = errAssetPostCommit
	}
	checker := &projectCleanupHolderChecker{failures: failures}
	services.assets.RegisterBlobHolderChecker(checker)
	changes, unsubscribe := recordProjectCleanupChanges(services)
	defer unsubscribe()

	err = services.projects.DeleteProject(ctx, created.ID)
	if !errors.Is(err, errLibPostCommit) || errors.Is(err, errAssetPostCommit) != failAsset {
		test.Fatalf("project deletion post-commit error = %v", err)
	}
	wantCalls := []string{libraryItem.BlobID, projectAsset.BlobID}
	if calls := checker.blobIDs(); !slices.Equal(calls, wantCalls) {
		test.Fatalf("post-commit holder checks = %#v, want %#v", calls, wantCalls)
	}
	if _, err := services.projects.GetProject(ctx, created.ID); !errors.Is(err, project.ErrProjectNotFound) {
		test.Fatalf("committed project lookup = %v", err)
	}
	assertProjectCleanupProjectRowsGone(test, services, created.ID, nil, nil)
	if failAsset {
		mustProjectCleanupBlob(test, services, projectAsset.BlobID)
	} else {
		assertProjectCleanupBlobMissing(test, services, projectAsset.BlobID)
	}
	assertProjectCleanupFileExists(test,
		projectCleanupManagedPath(services, assetBlob.RelativePath), failAsset)
	if _, err := services.assets.GetBlob(ctx, libraryItem.BlobID); err != nil {
		test.Fatalf("failed library post-commit reclaimed its blob: %v", err)
	}
	assertProjectCleanupFileExists(test,
		projectCleanupManagedPath(services, libraryBlob.RelativePath), true)
	wantChanges := []platform.Change{{
		Resource: platform.ProjectResource, ID: created.ID, Kind: "deleted",
	}}
	if events := changes.snapshot(); !slices.Equal(events, wantChanges) {
		test.Fatalf("project deletion notifications = %#v, want %#v", events, wantChanges)
	}
	assertProjectCleanupForeignKeyCheck(test, services)
}

func TestAssembledRestartCleanupIncompleteArchives(test *testing.T) {
	ctx := context.Background()
	dataDir := test.TempDir()
	dbPath := filepath.Join(dataDir, "kurobako.db")
	services := assembleProjectCleanupServices(test, dataDir, dbPath)
	var closeServicesOnce sync.Once
	var closeServicesErr error
	closeServices := func() error {
		closeServicesOnce.Do(func() {
			closeServicesErr = closeAssembledServices(services)
		})
		return closeServicesErr
	}
	test.Cleanup(func() { _ = closeServices() })

	globalItem, err := services.libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeGlobal, Name: "重启保留素材",
		SourcePath: writeProjectCleanupPNG(test, dataDir, "restart-global-item.png", 6, 5),
	})
	if err != nil {
		test.Fatal(err)
	}
	sourceProject, err := services.projects.CreateProject(ctx, "重启来源项目")
	if err != nil {
		test.Fatal(err)
	}
	globalPrompt := seedProjectCleanupPrompt(
		test, services, sourceProject.ID, library.ScopeGlobal, "",
		writeProjectCleanupPNG(test, dataDir, "restart-global-prompt-input.png", 7, 4),
		writeProjectCleanupPNG(test, dataDir, "restart-global-prompt-output.png", 6, 6),
		"重启保留提示词", "重启保留配方",
	)
	if err := services.projects.DeleteProject(ctx, sourceProject.ID); err != nil {
		test.Fatal(err)
	}
	if _, err := services.assets.GetBlob(ctx, globalPrompt.input.BlobID); err != nil {
		test.Fatalf("global prompt lost its blob before restart: %v", err)
	}
	if count := projectCleanupCount(test, services,
		"SELECT COUNT(*) FROM project_assets WHERE blob_id=?", globalPrompt.input.BlobID); count != 0 {
		test.Fatalf("global prompt blob has project asset holders before restart: %d", count)
	}

	globalItemBlob := mustProjectCleanupBlob(test, services, globalItem.BlobID)
	globalPromptBlob := mustProjectCleanupBlob(test, services, globalPrompt.input.BlobID)
	orphanID := "restart-zero-holder-blob"
	orphanRelativePath := "restart-zero-holder.png"
	orphanPath := projectCleanupManagedPath(services, orphanRelativePath)
	if err := os.WriteFile(orphanPath, []byte("zero holder"), 0o600); err != nil {
		test.Fatal(err)
	}
	if _, err := services.store.Transaction(ctx, []sqlite.Statement{{
		SQL: `INSERT INTO blobs(
			id,kind,mime_type,relative_path,size_bytes,width,height,duration_ms,fps,created_at
		) VALUES(?,?,?,?,?,?,?,?,?,?)`,
		Args: []any{
			orphanID, "image", "image/png", orphanRelativePath,
			int64(len("zero holder")), 2, 2, 0, 0.0, 1,
		},
	}}); err != nil {
		test.Fatal(err)
	}
	unregisteredPath := filepath.Join(services.media.Root(), "restart-unregistered.png")
	temporaryPath := filepath.Join(services.media.Root(), "restart-interrupted.tmp")
	for _, path := range []string{unregisteredPath, temporaryPath} {
		if err := os.WriteFile(path, []byte("orphan"), 0o600); err != nil {
			test.Fatal(err)
		}
	}

	if err := closeServices(); err != nil {
		test.Fatal(err)
	}
	restarted := assembleProjectCleanupServices(test, dataDir, dbPath)
	test.Cleanup(func() { _ = closeAssembledServices(restarted) })

	if _, err := restarted.assets.GetBlob(ctx, globalItem.BlobID); err != nil {
		test.Fatalf("restart cleanup removed the global item blob: %v", err)
	}
	if _, err := restarted.assets.GetBlob(ctx, globalPrompt.input.BlobID); err != nil {
		test.Fatalf("restart cleanup removed the global prompt blob: %v", err)
	}
	assertProjectCleanupFileExists(test,
		projectCleanupManagedPath(restarted, globalItemBlob.RelativePath), true)
	assertProjectCleanupFileExists(test,
		projectCleanupManagedPath(restarted, globalPromptBlob.RelativePath), true)
	if _, err := restarted.libraries.GetAssetItem(ctx, globalItem.ID); err != nil {
		test.Fatalf("restart cleanup removed the global library item: %v", err)
	}
	if _, err := restarted.libraries.GetSavedPrompt(ctx, globalPrompt.prompt.ID); err != nil {
		test.Fatalf("restart cleanup removed the global saved prompt: %v", err)
	}
	assertProjectCleanupBlobMissing(test, restarted, orphanID)
	for _, path := range []string{orphanPath, unregisteredPath, temporaryPath} {
		assertProjectCleanupFileExists(test, path, false)
	}
}

func TestAssembledProjectsAPIDeleteCanvasNodes(test *testing.T) {
	ctx := context.Background()
	dataDir := test.TempDir()
	services := assembleProjectCleanupServices(test, dataDir, filepath.Join(dataDir, "kurobako.db"))
	test.Cleanup(func() { _ = closeAssembledServices(services) })

	created, err := services.projects.CreateProject(ctx, "绑定删除节点")
	if err != nil {
		test.Fatal(err)
	}
	lockedNode, err := services.projects.CreateCanvasNode(ctx, created.ID, "image", 0, 0)
	if err != nil {
		test.Fatal(err)
	}
	downstreamNode, err := services.projects.CreateCanvasNode(ctx, created.ID, "image", 240, 0)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := services.store.Transaction(ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,
			input_mode,prompt,params_json,created_at,updated_at
		) VALUES('binding-lock-task',?,?,'image','uncertain','provider','model','reference','','{}',1,1)`,
		Args: []any{created.ID, lockedNode.Node.ID},
	}}); err != nil {
		test.Fatal(err)
	}
	api := projectsAPI{service: services.projects}
	rejectedChanges, unsubscribeRejected := recordProjectCleanupChanges(services)
	err = api.DeleteCanvasNodes(ctx, created.ID, []string{lockedNode.Node.ID, downstreamNode.Node.ID})
	unsubscribeRejected()
	if !errors.Is(err, generation.ErrNodeLocked) {
		test.Fatalf("mixed locked batch deletion = %v", err)
	}
	if events := rejectedChanges.snapshot(); len(events) != 0 {
		test.Fatalf("rejected batch deletion notifications = %#v", events)
	}
	for _, nodeID := range []string{lockedNode.Node.ID, downstreamNode.Node.ID} {
		if _, err := services.nodes.GetNode(ctx, nodeID); err != nil {
			test.Fatalf("rejected batch removed node %s: %v", nodeID, err)
		}
		if count := projectCleanupCount(test, services,
			"SELECT COUNT(*) FROM canvas_nodes WHERE project_id=? AND node_id=?",
			created.ID, nodeID); count != 1 {
			test.Fatalf("rejected batch canvas rows for %s = %d", nodeID, count)
		}
	}

	if _, err := services.store.Transaction(ctx, []sqlite.Statement{{
		SQL:  "UPDATE generation_tasks SET status='succeeded',updated_at=2 WHERE id='binding-lock-task'",
		Args: []any{},
	}}); err != nil {
		test.Fatal(err)
	}
	if err := services.nodes.AddNodeReference(ctx, lockedNode.Node.ID, downstreamNode.Node.ID); err != nil {
		test.Fatal(err)
	}
	beforeDeleteDraft, err := services.nodes.GetNodeDraft(ctx, downstreamNode.Node.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(beforeDeleteDraft.References) != 1 ||
		beforeDeleteDraft.References[0].SourceNodeID != lockedNode.Node.ID {
		test.Fatalf("downstream draft before deletion = %#v", beforeDeleteDraft)
	}
	successChanges, unsubscribeSuccess := recordProjectCleanupChanges(services)
	defer unsubscribeSuccess()
	if err := api.DeleteCanvasNodes(ctx, created.ID, []string{lockedNode.Node.ID}); err != nil {
		test.Fatal(err)
	}
	if count := projectCleanupCount(test, services,
		"SELECT COUNT(*) FROM nodes WHERE id=?", lockedNode.Node.ID); count != 0 {
		test.Fatalf("deleted upstream node rows = %d", count)
	}
	if count := projectCleanupCount(test, services,
		"SELECT COUNT(*) FROM canvas_nodes WHERE node_id=?", lockedNode.Node.ID); count != 0 {
		test.Fatalf("deleted upstream canvas rows = %d", count)
	}
	if count := projectCleanupCount(test, services,
		"SELECT COUNT(*) FROM nodes WHERE id=?", downstreamNode.Node.ID); count != 1 {
		test.Fatalf("downstream node rows = %d", count)
	}
	if count := projectCleanupCount(test, services,
		"SELECT COUNT(*) FROM canvas_nodes WHERE node_id=?", downstreamNode.Node.ID); count != 1 {
		test.Fatalf("downstream canvas rows = %d", count)
	}
	afterDeleteDraft, err := services.nodes.GetNodeDraft(ctx, downstreamNode.Node.ID)
	if err != nil {
		test.Fatal(err)
	}
	if afterDeleteDraft.Revision != beforeDeleteDraft.Revision+1 ||
		len(afterDeleteDraft.References) != 0 {
		test.Fatalf("downstream draft after deletion = %#v", afterDeleteDraft)
	}
	wantChanges := []platform.Change{
		{Resource: platform.ProjectResource, ID: created.ID, Kind: "canvas-updated"},
		{Resource: platform.NodeResource, ID: lockedNode.Node.ID, Kind: "deleted"},
		{Resource: platform.NodeResource, ID: downstreamNode.Node.ID, Kind: "updated"},
	}
	if events := successChanges.snapshot(); !slices.Equal(events, wantChanges) {
		test.Fatalf("successful batch deletion notifications = %#v, want %#v", events, wantChanges)
	}
}
