package main

import (
	"context"
	"errors"
	"fmt"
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
	"github.com/k-azv/kurobako/internal/testkit"
)

var (
	errLibPostCommit   = errors.New("project cleanup: library post-commit sentinel")
	errAssetPostCommit = errors.New("project cleanup: asset post-commit sentinel")
)

type projectCleanupHolderChecker struct {
	mu       sync.Mutex
	failures map[string]error
	queried  []string
}

func (c *projectCleanupHolderChecker) BlobHolders(_ context.Context, blobID string) ([]asset.BlobHolder, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.queried = append(c.queried, blobID)
	return nil, c.failures[blobID]
}

func (c *projectCleanupHolderChecker) blobIDs() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]string(nil), c.queried...)
}

var projectCleanupTables = []string{
	"asset_metadata", "asset_metadata_inputs", "blobs", "canvas_nodes", "generation_tasks",
	"generation_task_inputs", "generation_versions", "library_asset_items", "library_folders",
	"node_config", "node_config_assets", "node_references", "nodes", "project_assets", "projects",
	"saved_prompt_attachments", "saved_prompts",
}

func snapshotCleanupDB(t *testing.T, store *platform.Store) map[string]string {
	t.Helper()
	out := make(map[string]string, len(projectCleanupTables))
	for _, table := range projectCleanupTables {
		out[table] = fmt.Sprintf("%#v", must(store.Query(context.Background(), "SELECT * FROM "+table+" ORDER BY rowid"))(t).Values)
	}
	return out
}

func assertCleanupHolders(t *testing.T, s *appServices, blobID string, pa, li, att int64) {
	t.Helper()
	gotPA := testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM project_assets WHERE blob_id=?", blobID)
	gotLI := testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM library_asset_items WHERE blob_id=?", blobID)
	gotAtt := testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM saved_prompt_attachments WHERE blob_id=?", blobID)
	if gotPA != pa || gotLI != li || gotAtt != att {
		t.Fatalf("blob %s holders = (%d,%d,%d), want (%d,%d,%d)", blobID, gotPA, gotLI, gotAtt, pa, li, att)
	}
}

func assertCleanupFile(t *testing.T, s *appServices, relPath string, want bool) {
	t.Helper()
	_, err := os.Stat(filepath.Join(s.media.Root(), filepath.FromSlash(relPath)))
	if (err == nil) != want {
		t.Fatalf("file %s exists=%v (err=%v), want %v", relPath, err == nil, err, want)
	}
}

func assertProjectRowsGone(t *testing.T, s *appServices, pid string, nodeIDs, taskIDs []string) {
	t.Helper()
	for _, table := range []string{"canvas_nodes", "nodes", "generation_versions", "generation_tasks", "project_assets", "asset_metadata", "asset_metadata_inputs"} {
		if n := testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM "+table+" WHERE project_id=?", pid); n != 0 {
			t.Fatalf("%s retained %d rows", table, n)
		}
	}
	for _, table := range []string{"library_asset_items", "saved_prompts", "library_folders"} {
		if n := testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM "+table+" WHERE scope='project' AND project_id=?", pid); n != 0 {
			t.Fatalf("%s retained %d rows", table, n)
		}
	}
	for _, q := range []struct {
		sql  string
		args []any
	}{
		{"SELECT COUNT(*) FROM projects WHERE id=?", []any{pid}},
		{"SELECT COUNT(*) FROM saved_prompt_attachments a WHERE EXISTS(SELECT 1 FROM saved_prompts p WHERE p.id=a.saved_prompt_id AND p.scope='project' AND p.project_id=?)", []any{pid}},
	} {
		if n := testkit.RowCount(t, s.store, q.sql, q.args...); n != 0 {
			t.Fatalf("%q retained %d rows", q.sql, n)
		}
	}
	for _, nid := range nodeIDs {
		for _, sql := range []string{"SELECT COUNT(*) FROM node_config WHERE node_id=?", "SELECT COUNT(*) FROM node_config_assets WHERE node_id=?"} {
			if n := testkit.RowCount(t, s.store, sql, nid); n != 0 {
				t.Fatalf("%s retained %d rows for %s", sql, n, nid)
			}
		}
		if n := testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM node_references WHERE source_node_id=? OR target_node_id=?", nid, nid); n != 0 {
			t.Fatalf("node_references retained %d rows for %s", n, nid)
		}
	}
	for _, tid := range taskIDs {
		if n := testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", tid); n != 0 {
			t.Fatalf("generation_task_inputs retained %d rows", n)
		}
	}
}

func seedCleanupPrompt(t *testing.T, s *appServices, pid, scope, folderID, name, prompt string, shade uint8) (asset.Asset, asset.Asset, string, library.SavedPrompt) {
	t.Helper()
	ctx := context.Background()
	in := mustImportPNG(t, s, pid, name+"-in.png", 7, 5, shade)
	out := mustImportPNG(t, s, pid, name+"-out.png", 6, 6, shade+1)
	cn := must(s.projects.CreateCanvasNode(ctx, pid, "image", 0, 0))(t)
	must(s.nodes.SetNodeContent(ctx, cn.Node.ID, out.ID))(t)
	mustOK(t, s.assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID: out.ID, ProjectID: pid, ProviderID: "p", ModelID: "m", InputMode: "reference", Prompt: asset.ArchivedPromptTokensFromText(prompt), ParamsJSON: `{"seed":"42"}`,
		Inputs: []asset.AssetMetadataInput{{SlotIndex: 0, Role: "reference", Kind: "image", Name: "in.png", InputAssetID: in.ID, InputBlobID: in.BlobID}},
	}))
	libPID := ""
	if scope == library.ScopeProject {
		libPID = pid
	}
	saved := must(s.libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: scope, ProjectID: libPID, FolderID: folderID, SourceNodeID: cn.Node.ID, SourceAssetID: out.ID,
		Name: name, NodeKind: "image", SelectedSlotIndices: []int{0},
	}))(t)
	return in, out, cn.Node.ID, saved
}

func seedProjectDeletionRows(t *testing.T, s *appServices, name string) (string, string) {
	t.Helper()
	ctx := context.Background()
	proj := must(s.projects.CreateProject(ctx, name))(t)
	n1, n2 := must(s.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t), must(s.projects.CreateCanvasNode(ctx, proj.ID, "image", 240, 0))(t)
	imp := mustImportPNG(t, s, proj.ID, "seed.png", 5, 4, 1)
	parent := must(s.libraries.CreateFolder(ctx, library.CreateFolderInput{Scope: library.ScopeProject, ProjectID: proj.ID, Name: "素材"}))(t)
	child := must(s.libraries.CreateFolder(ctx, library.CreateFolderInput{Scope: library.ScopeProject, ProjectID: proj.ID, ParentID: parent.ID, Name: "来源"}))(t)
	mustExec(t, s.store,
		sqlite.Statement{SQL: "INSERT INTO node_config(node_id,config,revision) VALUES(?,?,1)", Args: []any{n1.Node.ID, `{"references":[]}`}},
		sqlite.Statement{SQL: "INSERT INTO node_config_assets(node_id,slot,asset_id) VALUES(?,?,?)", Args: []any{n2.Node.ID, "reference:0:reference", imp.ID}},
		sqlite.Statement{SQL: "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?)", Args: []any{n1.Node.ID, n2.Node.ID}},
		sqlite.Statement{SQL: "INSERT INTO library_asset_items(id,scope,project_id,folder_id,kind,name,blob_id,text_body,created_at,updated_at) VALUES('seed-item','project',?,?,'image','项目素材',?,'',1,1)", Args: []any{proj.ID, child.ID, imp.BlobID}},
		sqlite.Statement{SQL: "INSERT INTO saved_prompts(id,scope,project_id,folder_id,name,node_kind,provider_id,model_id,input_mode,prompt,params_json,created_at,updated_at) VALUES('seed-prompt','project',?,?,'项目提示词','image','','','','','{}',1,1)", Args: []any{proj.ID, child.ID}},
		sqlite.Statement{SQL: "INSERT INTO saved_prompt_attachments(id,saved_prompt_id,slot_index,role,kind,name,blob_id) VALUES('seed-att','seed-prompt',0,'reference','image','参考',?)", Args: []any{imp.BlobID}},
		sqlite.Statement{SQL: "INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,prompt,params_json,created_at,updated_at) VALUES('seed-task',?,?,'image','succeeded','p','m','reference','','{}',1,1)", Args: []any{proj.ID, n1.Node.ID}},
		sqlite.Statement{SQL: "INSERT INTO generation_task_inputs(task_id,slot_index,role,kind,name,input_asset_id,input_blob_id) VALUES('seed-task',0,'reference','image','参考',?,?)", Args: []any{imp.ID, imp.BlobID}},
		sqlite.Statement{SQL: "INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at) VALUES('seed-ver',?,?,'seed-task',1,?,1)", Args: []any{proj.ID, n1.Node.ID, imp.ID}},
	)
	return proj.ID, n1.Node.ID
}

func TestAssembledProjectDeletionLifecycle(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)
	srcProj, tgtProj := must(s.projects.CreateProject(ctx, "来源项目"))(t), must(s.projects.CreateProject(ctx, "目标项目"))(t)
	parentF := must(s.libraries.CreateFolder(ctx, library.CreateFolderInput{Scope: library.ScopeProject, ProjectID: srcProj.ID, Name: "来源素材"}))(t)
	childF := must(s.libraries.CreateFolder(ctx, library.CreateFolderInput{Scope: library.ScopeProject, ProjectID: srcProj.ID, ParentID: parentF.ID, Name: "来源子目录"}))(t)

	globalItem := must(s.libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeGlobal, Name: "全局独占", SourcePath: testkit.WritePNG(t, "", "g.png", 10, 7),
	}))(t)
	projItem := must(s.libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeProject, ProjectID: srcProj.ID, FolderID: childF.ID, Name: "项目独占", SourcePath: testkit.WritePNG(t, "", "p.png", 9, 6),
	}))(t)
	projOnlyAsset := mustImportPNG(t, s, srcProj.ID, "po.png", 4, 3, 10)
	pIn, pOut, pNodeID, pPrompt := seedCleanupPrompt(t, s, srcProj.ID, library.ScopeProject, childF.ID, "项目提示词", "项目配方", 20)
	if _, err := s.assets.DeleteProjectAsset(ctx, pIn.ID, []string{pOut.ID}, true); err != nil {
		t.Fatal(err)
	}
	gIn, gOut, gNodeID, gPrompt := seedCleanupPrompt(t, s, srcProj.ID, library.ScopeGlobal, "", "全局提示词", "全局配方", 30)
	gSharedItem := must(s.libraries.SaveProjectAssetToLibrary(ctx, library.SaveAssetToLibraryInput{Scope: library.ScopeGlobal, AssetID: gIn.ID, Name: "共享全局"}))(t)

	assertCleanupHolders(t, s, projOnlyAsset.BlobID, 1, 0, 0)
	assertCleanupHolders(t, s, projItem.BlobID, 0, 1, 0)
	assertCleanupHolders(t, s, pIn.BlobID, 0, 0, 1)
	assertCleanupHolders(t, s, globalItem.BlobID, 0, 1, 0)
	assertCleanupHolders(t, s, gIn.BlobID, 1, 1, 1)

	tgtNode := must(s.projects.CreateCanvasNode(ctx, tgtProj.ID, "image", 200, 100))(t)
	applied := must(s.nodes.ApplySavedPrompt(ctx, tgtNode.Node.ID, 0, "[]", gPrompt.ID))(t)
	remNode := must(s.projects.CreateCanvasNode(ctx, srcProj.ID, "image", 400, 0))(t)
	taskInput := mustImportPNG(t, s, srcProj.ID, "task-in.png", 3, 2, 40)
	mustExec(t, s.store,
		sqlite.Statement{SQL: "INSERT INTO node_config(node_id,config,revision) VALUES(?,?,1)", Args: []any{pNodeID, `{"references":[]}`}},
		sqlite.Statement{SQL: "INSERT INTO node_config_assets(node_id,slot,asset_id) VALUES(?,?,?)", Args: []any{pNodeID, "reference:0:reference", taskInput.ID}},
		sqlite.Statement{SQL: "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?)", Args: []any{remNode.Node.ID, pNodeID}},
		sqlite.Statement{SQL: "INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,prompt,params_json,created_at,updated_at) VALUES('cleanup-task',?,?,'image','uncertain','p','m','reference','','{}',1,1)", Args: []any{srcProj.ID, pNodeID}},
		sqlite.Statement{SQL: "INSERT INTO generation_task_inputs(task_id,slot_index,role,kind,name,input_asset_id,input_blob_id) VALUES('cleanup-task',0,'reference','image','任务输入',?,?)", Args: []any{taskInput.ID, taskInput.BlobID}},
		sqlite.Statement{SQL: "INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at) VALUES('cleanup-ver',?,?,'cleanup-task',1,?,1)", Args: []any{srcProj.ID, pNodeID, pOut.ID}},
	)

	// 种子缺陷 #8：存在未终结任务时必须拒绝删除且零副作用
	blockedRec := testkit.NewChangeRecorder(t, s.changes)
	beforeDB, beforeFiles := snapshotCleanupDB(t, s.store), managedFiles(t, s.media.Root())
	if err := s.projects.DeleteProject(ctx, srcProj.ID); !errors.Is(err, project.ErrProjectHasActiveTasks) {
		t.Fatalf("delete with active task = %v, want ErrProjectHasActiveTasks", err)
	}
	if len(blockedRec.Snapshot()) != 0 || !maps.Equal(beforeDB, snapshotCleanupDB(t, s.store)) || !slices.Equal(beforeFiles, managedFiles(t, s.media.Root())) {
		t.Fatal("blocked project deletion modified state or emitted changes")
	}

	mustExec(t, s.store, sqlite.Statement{SQL: "UPDATE generation_tasks SET status='succeeded',updated_at=2 WHERE id='cleanup-task'"})
	mustOK(t, s.projects.DeleteCanvasNodes(ctx, srcProj.ID, []string{gNodeID}))
	if _, err := s.assets.DeleteProjectAsset(ctx, gIn.ID, []string{gOut.ID}, true); err != nil {
		t.Fatal(err)
	}
	if _, err := s.assets.DeleteProjectAsset(ctx, gOut.ID, nil, true); err != nil {
		t.Fatal(err)
	}

	projItemBlob := must(s.assets.GetBlob(ctx, projItem.BlobID))(t)
	mustOK(t, s.projects.DeleteProject(ctx, srcProj.ID))
	if _, err := s.projects.GetProject(ctx, srcProj.ID); !errors.Is(err, project.ErrProjectNotFound) {
		t.Fatalf("deleted project lookup = %v", err)
	}
	if _, err := s.libraries.GetSavedPrompt(ctx, pPrompt.ID); !errors.Is(err, library.ErrPromptNotFound) {
		t.Fatalf("project prompt lookup = %v", err)
	}
	assertProjectRowsGone(t, s, srcProj.ID, []string{pNodeID, gNodeID, remNode.Node.ID}, []string{"cleanup-task"})
	testkit.AssertForeignKeys(t, s.store)

	for _, dead := range []struct{ id, rel string }{
		{projOnlyAsset.BlobID, projOnlyAsset.RelativePath}, {projItem.BlobID, projItemBlob.RelativePath}, {pIn.BlobID, pIn.RelativePath},
	} {
		if _, err := s.assets.GetBlob(ctx, dead.id); !errors.Is(err, asset.ErrBlobNotFound) {
			t.Fatalf("dead blob %s = %v", dead.id, err)
		}
		assertCleanupFile(t, s, dead.rel, false)
	}
	// 全局条目与共享 Blob 必须存活且可继续复用
	globalItemBlob, gInBlob := must(s.assets.GetBlob(ctx, globalItem.BlobID))(t), must(s.assets.GetBlob(ctx, gIn.BlobID))(t)
	assertCleanupFile(t, s, globalItemBlob.RelativePath, true)
	assertCleanupFile(t, s, gInBlob.RelativePath, true)
	if _, err := s.assets.ImportImageFile(ctx, srcProj.ID, testkit.WritePNG(t, "", "rej.png", 2, 2)); err == nil {
		t.Fatalf("write to deleted project = %v", err)
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "project_not_found" {
		t.Fatalf("write to deleted project code = %v", err)
	}

	placed := must(s.projects.CreateCanvasNodeFromLibraryItem(ctx, tgtProj.ID, globalItem.ID, 300, 100))(t)
	mustOK(t, s.projects.DeleteCanvasNodes(ctx, tgtProj.ID, []string{tgtNode.Node.ID, placed.Node.ID}))
	if _, err := s.assets.DeleteProjectAsset(ctx, applied.References[0].AssetID, nil, true); err != nil {
		t.Fatal(err)
	}
	if _, err := s.assets.DeleteProjectAsset(ctx, placed.Node.CurrentAssetID, nil, true); err != nil {
		t.Fatal(err)
	}
	assertCleanupHolders(t, s, gIn.BlobID, 0, 1, 1)
	mustOK(t, s.libraries.DeleteAssetItem(ctx, gSharedItem.ID))
	assertCleanupFile(t, s, gInBlob.RelativePath, true)
	mustOK(t, s.libraries.DeleteAssetItem(ctx, globalItem.ID))
	mustOK(t, s.libraries.DeleteSavedPrompt(ctx, gPrompt.ID))
	assertCleanupFile(t, s, globalItemBlob.RelativePath, false)
	assertCleanupFile(t, s, gInBlob.RelativePath, false)
}

func TestAssembledProjectDeletionSQLOrder(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)
	pid, _ := seedProjectDeletionRows(t, s, "SQL 顺序项目")

	auditStmts := []sqlite.Statement{
		{SQL: `CREATE TABLE project_cleanup_audit(sequence INTEGER PRIMARY KEY, phase TEXT NOT NULL)`},
		{SQL: `CREATE TRIGGER audit_require_nodes_after_canvas BEFORE DELETE ON nodes WHEN EXISTS (SELECT 1 FROM canvas_nodes WHERE project_id=OLD.project_id) BEGIN SELECT RAISE(ABORT,'canvas_nodes must be deleted before nodes'); END`},
		{SQL: `CREATE TRIGGER audit_folders_unbind AFTER UPDATE OF parent_id ON library_folders WHEN OLD.parent_id IS NOT NULL AND NEW.parent_id IS NULL BEGIN INSERT INTO project_cleanup_audit(phase) VALUES('library_folders_unbind'); END`},
	}
	for _, table := range []string{"canvas_nodes", "nodes", "generation_versions", "generation_tasks", "saved_prompts", "library_asset_items", "library_folders", "project_assets", "projects"} {
		auditStmts = append(auditStmts, sqlite.Statement{
			SQL: fmt.Sprintf(`CREATE TRIGGER audit_%s AFTER DELETE ON %s BEGIN INSERT INTO project_cleanup_audit(phase) VALUES('%s'); END`, table, table, table),
		})
	}
	mustExec(t, s.store, auditStmts...)
	mustOK(t, s.projects.DeleteProject(ctx, pid))
	var deduped []string
	for _, r := range must(s.store.Query(ctx, "SELECT phase FROM project_cleanup_audit ORDER BY sequence"))(t).Values {
		if p := r[0].(string); len(deduped) == 0 || deduped[len(deduped)-1] != p {
			deduped = append(deduped, p)
		}
	}
	want := []string{"canvas_nodes", "nodes", "generation_versions", "generation_tasks", "saved_prompts", "library_asset_items", "library_folders_unbind", "library_folders", "project_assets", "projects"}
	if !slices.Equal(deduped, want) {
		t.Fatalf("delete order = %#v, want %#v", deduped, want)
	}
	testkit.AssertForeignKeys(t, s.store)
}

func TestAssembledProjectDeletionRollbackSkipsPostCommit(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)
	pid, _ := seedProjectDeletionRows(t, s, "回滚项目")
	checker := &projectCleanupHolderChecker{}
	s.assets.RegisterBlobHolderChecker(checker)
	mustExec(t, s.store, sqlite.Statement{
		SQL: `CREATE TRIGGER reject_project_delete BEFORE DELETE ON projects BEGIN SELECT RAISE(ABORT,'project cleanup rollback sentinel'); END`,
	})
	rec := testkit.NewChangeRecorder(t, s.changes)
	beforeDB, beforeFiles := snapshotCleanupDB(t, s.store), managedFiles(t, s.media.Root())

	if err := s.projects.DeleteProject(ctx, pid); err == nil || !strings.Contains(err.Error(), "project cleanup rollback sentinel") {
		t.Fatalf("rollback failure = %v", err)
	}
	if !maps.Equal(beforeDB, snapshotCleanupDB(t, s.store)) || !slices.Equal(beforeFiles, managedFiles(t, s.media.Root())) ||
		len(checker.blobIDs()) != 0 || len(rec.Snapshot()) != 0 {
		t.Fatal("rollback leaked state, post-commit check, or change event")
	}
	testkit.AssertForeignKeys(t, s.store)
}

func TestAssembledProjectDeletionPostCommitIsolation(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name      string
		failAsset bool
	}{{"library failure", false}, {"both fail", true}} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			ctx := context.Background()
			s := openAppServices(t)
			proj := must(s.projects.CreateProject(ctx, "提交后失败隔离"))(t)
			pa := mustImportPNG(t, s, proj.ID, "pc-asset.png", 4, 4, 1)
			li := must(s.libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
				Scope: library.ScopeProject, ProjectID: proj.ID, Name: "pc-lib", SourcePath: testkit.WritePNG(t, "", "pc-lib.png", 5, 3),
			}))(t)
			liBlob := must(s.assets.GetBlob(ctx, li.BlobID))(t)
			failures := map[string]error{li.BlobID: errLibPostCommit}
			if tc.failAsset {
				failures[pa.BlobID] = errAssetPostCommit
			}
			checker := &projectCleanupHolderChecker{failures: failures}
			s.assets.RegisterBlobHolderChecker(checker)
			rec := testkit.NewChangeRecorder(t, s.changes)

			err := s.projects.DeleteProject(ctx, proj.ID)
			if !errors.Is(err, errLibPostCommit) || errors.Is(err, errAssetPostCommit) != tc.failAsset ||
				!slices.Equal(checker.blobIDs(), []string{li.BlobID, pa.BlobID}) {
				t.Fatalf("post-commit err=%v checks=%v", err, checker.blobIDs())
			}
			assertProjectRowsGone(t, s, proj.ID, nil, nil)
			if _, paErr := s.assets.GetBlob(ctx, pa.BlobID); (paErr == nil) != tc.failAsset {
				t.Fatalf("asset blob err = %v, failAsset=%v", paErr, tc.failAsset)
			}
			assertCleanupFile(t, s, pa.RelativePath, tc.failAsset)
			assertCleanupFile(t, s, liBlob.RelativePath, true)
			assertCleanupChanges(t, rec.Snapshot(), []platform.Change{{Resource: platform.ProjectResource, ID: proj.ID, Kind: "deleted"}})
			testkit.AssertForeignKeys(t, s.store)
		})
	}
}

func TestAssembledRestartCleanupIncompleteArchives(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "kurobako.db")
	s := openAppServicesAt(t, dataDir, dbPath)
	gItem := must(s.libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeGlobal, Name: "重启保留", SourcePath: testkit.WritePNG(t, "", "r-item.png", 6, 5),
	}))(t)
	srcProj := must(s.projects.CreateProject(ctx, "重启来源"))(t)
	gIn, _, _, gPrompt := seedCleanupPrompt(t, s, srcProj.ID, library.ScopeGlobal, "", "重启保留提示词", "配方", 50)
	mustOK(t, s.projects.DeleteProject(ctx, srcProj.ID))

	gItemBlob, gInBlob := must(s.assets.GetBlob(ctx, gItem.BlobID))(t), must(s.assets.GetBlob(ctx, gIn.BlobID))(t)
	orphanRel := "restart-zero-holder.png"
	for _, rel := range []string{orphanRel, "restart-unregistered.png", "restart-interrupted.tmp"} {
		mustOK(t, os.WriteFile(filepath.Join(s.media.Root(), rel), []byte("orphan"), 0o600))
	}
	mustExec(t, s.store, sqlite.Statement{
		SQL:  `INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,width,height,duration_ms,fps,created_at) VALUES('zero-blob','image','image/png',?,6,2,2,0,0.0,1)`,
		Args: []any{orphanRel},
	})
	_ = closeAssembledServices(s)

	restarted := openAppServicesAt(t, dataDir, dbPath)
	must(restarted.assets.GetBlob(ctx, gItem.BlobID))(t)
	must(restarted.assets.GetBlob(ctx, gIn.BlobID))(t)
	must(restarted.libraries.GetSavedPrompt(ctx, gPrompt.ID))(t)
	assertCleanupFile(t, restarted, gItemBlob.RelativePath, true)
	assertCleanupFile(t, restarted, gInBlob.RelativePath, true)
	if _, err := restarted.assets.GetBlob(ctx, "zero-blob"); !errors.Is(err, asset.ErrBlobNotFound) {
		t.Fatalf("orphan blob = %v", err)
	}
	for _, rel := range []string{orphanRel, "restart-unregistered.png", "restart-interrupted.tmp"} {
		assertCleanupFile(t, restarted, rel, false)
	}
}

func TestAssembledProjectsAPIDeleteCanvasNodes(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)
	proj := must(s.projects.CreateProject(ctx, "绑定删除节点"))(t)
	lockedNode, downstream := must(s.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t), must(s.projects.CreateCanvasNode(ctx, proj.ID, "image", 240, 0))(t)
	mustExec(t, s.store, sqlite.Statement{
		SQL:  `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,prompt,params_json,created_at,updated_at) VALUES('bind-lock',?,?,'image','uncertain','p','m','reference','','{}',1,1)`,
		Args: []any{proj.ID, lockedNode.Node.ID},
	})
	api := projectsAPI{service: s.projects}
	rejRec := testkit.NewChangeRecorder(t, s.changes)
	if err := api.DeleteCanvasNodes(ctx, proj.ID, []string{lockedNode.Node.ID, downstream.Node.ID}); !errors.Is(err, generation.ErrNodeLocked) {
		t.Fatalf("locked batch delete = %v", err)
	}
	if len(rejRec.Snapshot()) != 0 || testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM canvas_nodes WHERE project_id=?", proj.ID) != 2 {
		t.Fatal("rejected batch delete modified canvas or emitted changes")
	}

	mustExec(t, s.store, sqlite.Statement{SQL: "UPDATE generation_tasks SET status='succeeded',updated_at=2 WHERE id='bind-lock'"})
	mustOK(t, s.nodes.AddNodeReference(ctx, lockedNode.Node.ID, downstream.Node.ID))
	beforeRev := must(s.nodes.GetNodeConfig(ctx, downstream.Node.ID))(t).Revision
	okRec := testkit.NewChangeRecorder(t, s.changes)
	mustOK(t, api.DeleteCanvasNodes(ctx, proj.ID, []string{lockedNode.Node.ID}))
	if after := must(s.nodes.GetNodeConfig(ctx, downstream.Node.ID))(t); after.Revision != beforeRev+1 || len(after.References) != 0 {
		t.Fatalf("downstream config = %#v", after)
	}
	wantChanges := []platform.Change{
		{Resource: platform.ProjectResource, ID: proj.ID, Kind: "canvas-updated"},
		{Resource: platform.NodeResource, ID: lockedNode.Node.ID, Kind: "deleted"},
		{Resource: platform.NodeResource, ID: downstream.Node.ID, Kind: "updated"},
	}
	assertCleanupChanges(t, okRec.Snapshot(), wantChanges)
}

func TestAssembledPinnedProjectLifecycle(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)
	api := projectsAPI{service: s.projects, undo: s.undo}
	older := must(api.CreateProject(ctx, "置顶目标"))(t)
	newer := must(api.CreateProject(ctx, "最新项目"))(t)
	const olderUpdated, newerUpdated int64 = 1_700_000_100_000, 1_700_000_200_000
	nodeRec := must(s.projects.CreateCanvasNode(ctx, older.ID, "image", 0, 0))(t)
	mustExec(t, s.store, sqlite.Statement{
		SQL:  `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,prompt,params_json,created_at,updated_at) VALUES('pinned-active-task',?,?,'image','running','p','m','reference','','{}',1,1)`,
		Args: []any{older.ID, nodeRec.Node.ID},
	})
	mustExec(t, s.store,
		sqlite.Statement{SQL: "UPDATE projects SET updated_at=? WHERE id=?", Args: []any{olderUpdated, older.ID}},
		sqlite.Statement{SQL: "UPDATE projects SET updated_at=? WHERE id=?", Args: []any{newerUpdated, newer.ID}},
	)

	pinned := must(api.SetProjectPinned(ctx, older.ID, true))(t)
	if pinned.PinnedAt == nil || pinned.UpdatedAt != olderUpdated {
		t.Fatalf("pinned project = %#v, want non-nil pinned_at and updated_at %d", pinned, olderUpdated)
	}
	listed := must(api.ListProjects(ctx))(t)
	if len(listed) != 2 || listed[0].ID != older.ID || listed[1].ID != newer.ID {
		t.Fatalf("ListProjects after pin = %#v", listed)
	}

	blockedRec := testkit.NewChangeRecorder(t, s.changes)
	beforeDB := snapshotCleanupDB(t, s.store)
	if err := api.DeleteProject(ctx, older.ID); !errors.Is(err, project.ErrProjectHasActiveTasks) {
		t.Fatalf("delete pinned project with active task = %v, want ErrProjectHasActiveTasks", err)
	}
	if len(blockedRec.Snapshot()) != 0 || !maps.Equal(beforeDB, snapshotCleanupDB(t, s.store)) {
		t.Fatal("blocked deletion of pinned project modified state or emitted changes")
	}

	unpinned := must(api.SetProjectPinned(ctx, older.ID, false))(t)
	if unpinned.PinnedAt != nil || unpinned.UpdatedAt != olderUpdated {
		t.Fatalf("unpinned project = %#v, want nil pinned_at and updated_at %d", unpinned, olderUpdated)
	}
	must(api.SetProjectPinned(ctx, older.ID, true))(t)
	mustExec(t, s.store, sqlite.Statement{SQL: "UPDATE generation_tasks SET status='succeeded',updated_at=2 WHERE id='pinned-active-task'"})
	mustOK(t, api.DeleteProject(ctx, older.ID))
	assertProjectRowsGone(t, s, older.ID, []string{nodeRec.Node.ID}, []string{"pinned-active-task"})
	testkit.AssertForeignKeys(t, s.store)
}

func assertCleanupChanges(t *testing.T, got, want []platform.Change) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("changes = %#v, want %#v", got, want)
	}
	var prevRev uint64
	for i := range want {
		if got[i].Resource != want[i].Resource || got[i].ID != want[i].ID || got[i].Kind != want[i].Kind || got[i].Revision <= prevRev {
			t.Fatalf("changes = %#v, want %#v (monotonic revision)", got, want)
		}
		prevRev = got[i].Revision
	}
}
