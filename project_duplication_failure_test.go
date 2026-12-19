package main

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

func newCloneFailureFixture(t *testing.T) (*appServices, project.Project, string) {
	t.Helper()
	ctx := context.Background()
	s := openAppServices(t)
	proj := must(s.projects.CreateProject(ctx, "异常复制项目"))(t)
	mustImportPNG(t, s, proj.ID, "failure-asset.png", 4, 4, 61)
	nodeView := must(s.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
	folder := must(s.libraries.CreateFolder(ctx, library.CreateFolderInput{Scope: library.ScopeProject, ProjectID: proj.ID, Name: "异常目录"}))(t)
	must(s.libraries.SaveTextToLibrary(ctx, library.SaveTextToLibraryInput{
		Scope: library.ScopeProject, ProjectID: proj.ID, FolderID: folder.ID, Name: "异常条目", TextBody: "边界正文",
	}))(t)
	return s, proj, nodeView.Node.ID
}

func assertCloneFailureAtomic(t *testing.T, s *appServices, projectID string) {
	t.Helper()
	ctx := context.Background()
	beforeDB := snapshotCleanupDB(t, s.store)
	beforeFiles := managedFiles(t, s.media.Root())
	beforeProjects := testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM projects")
	rec := testkit.NewChangeRecorder(t, s.changes)
	if _, err := s.projects.DuplicateProject(ctx, projectID, "Copy"); err == nil {
		t.Fatal("DuplicateProject succeeded despite dirty source data")
	}
	if !maps.Equal(beforeDB, snapshotCleanupDB(t, s.store)) {
		t.Fatal("failed duplicate modified database rows")
	}
	if !slices.Equal(beforeFiles, managedFiles(t, s.media.Root())) {
		t.Fatal("failed duplicate modified managed files")
	}
	if len(rec.Snapshot()) != 0 || testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM projects") != beforeProjects {
		t.Fatalf("failed duplicate leaked changes=%#v projects=%d", rec.Snapshot(), beforeProjects)
	}
	if _, err := s.projects.GetProject(ctx, projectID); err != nil {
		t.Fatalf("source project unreadable after failed duplicate: %v", err)
	}
	testkit.AssertForeignKeys(t, s.store)
}

func TestAssembledProjectDuplicationRejectsDirtyReferencesAtomically(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	t.Run("node_current_asset_not_ready", func(t *testing.T) {
		t.Parallel()
		s, proj, nodeID := newCloneFailureFixture(t)
		pending := must(s.assets.BeginPendingUpload(ctx, proj.ID, "image", "未就绪素材.png"))(t)
		mustExec(t, s.store, sqlite.Statement{
			SQL:  "UPDATE nodes SET current_asset_id=? WHERE id=?",
			Args: []any{pending.ID, nodeID},
		})
		assertCloneFailureAtomic(t, s, proj.ID)
	})
	t.Run("config_independent_asset_not_ready", func(t *testing.T) {
		t.Parallel()
		s, proj, nodeID := newCloneFailureFixture(t)
		pending := must(s.assets.BeginPendingUpload(ctx, proj.ID, "image", "未就绪配置素材.png"))(t)
		configJSON := fmt.Sprintf(`{"provider_id":"","model_id":"","input_mode":"","prompt":[],"params":{},"references":[{"id":"bad-slot","kind":"independent_asset","asset_id":"%s","role":"reference"}]}`, pending.ID)
		mustExec(t, s.store, sqlite.Statement{
			SQL:  "INSERT INTO node_config(node_id,config,revision) VALUES(?,?,1)",
			Args: []any{nodeID, configJSON},
		})
		assertCloneFailureAtomic(t, s, proj.ID)
	})
	t.Run("config_node_reference_missing_node", func(t *testing.T) {
		t.Parallel()
		s, proj, nodeID := newCloneFailureFixture(t)
		configJSON := `{"provider_id":"","model_id":"","input_mode":"","prompt":[],"params":{},"references":[{"id":"bad-link","kind":"node_reference","source_node_id":"missing-node","role":"reference"}]}`
		mustExec(t, s.store, sqlite.Statement{
			SQL:  "INSERT INTO node_config(node_id,config,revision) VALUES(?,?,1)",
			Args: []any{nodeID, configJSON},
		})
		assertCloneFailureAtomic(t, s, proj.ID)
	})
	t.Run("library_folder_cycle", func(t *testing.T) {
		t.Parallel()
		s, proj, _ := newCloneFailureFixture(t)
		parent := must(s.libraries.CreateFolder(ctx, library.CreateFolderInput{Scope: library.ScopeProject, ProjectID: proj.ID, Name: "环父目录"}))(t)
		child := must(s.libraries.CreateFolder(ctx, library.CreateFolderInput{Scope: library.ScopeProject, ProjectID: proj.ID, ParentID: parent.ID, Name: "环子目录"}))(t)
		mustExec(t, s.store, sqlite.Statement{
			SQL:  "UPDATE library_folders SET parent_id=? WHERE id=?",
			Args: []any{child.ID, parent.ID},
		})
		assertCloneFailureAtomic(t, s, proj.ID)
	})
}

func TestAssembledProjectDuplicationRollsBackOnMidTransactionFailure(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, proj, nodeID := newCloneFailureFixture(t)
	mustExec(t, s.store,
		sqlite.Statement{
			SQL:  "INSERT INTO node_config(node_id,config,revision) VALUES(?,?,1)",
			Args: []any{nodeID, `{"provider_id":"","model_id":"","input_mode":"","prompt":[],"params":{},"references":[]}`},
		},
		sqlite.Statement{
			SQL: `CREATE TRIGGER reject_clone_canvas BEFORE INSERT ON canvas_nodes
				BEGIN SELECT RAISE(ABORT,'project clone rollback sentinel'); END`,
		},
	)
	beforeDB := snapshotCleanupDB(t, s.store)
	beforeFiles := managedFiles(t, s.media.Root())
	rec := testkit.NewChangeRecorder(t, s.changes)
	_, err := s.projects.DuplicateProject(ctx, proj.ID, "Copy")
	if err == nil || !strings.Contains(err.Error(), "project clone rollback sentinel") {
		t.Fatalf("mid-transaction duplicate error = %v, want rollback sentinel", err)
	}
	if !maps.Equal(beforeDB, snapshotCleanupDB(t, s.store)) || !slices.Equal(beforeFiles, managedFiles(t, s.media.Root())) ||
		len(rec.Snapshot()) != 0 {
		t.Fatal("rolled-back duplicate leaked rows, files, or changes")
	}
	if testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM projects") != 1 {
		t.Fatal("rolled-back duplicate left project rows")
	}
	testkit.AssertForeignKeys(t, s.store)

	mustExec(t, s.store, sqlite.Statement{SQL: "DROP TRIGGER reject_clone_canvas"})
	clone := must(s.projects.DuplicateProject(ctx, proj.ID, "Copy"))(t)
	if clone.ID == proj.ID || clone.Name != "异常复制项目 Copy" {
		t.Fatalf("clone after rollback recovery = %+v", clone)
	}
	if testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM canvas_nodes WHERE project_id=?", clone.ID) != 1 ||
		testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM node_config c JOIN nodes n ON n.id=c.node_id WHERE n.project_id=?", clone.ID) != 1 ||
		testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM project_assets WHERE project_id=?", clone.ID) != 1 ||
		testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM library_asset_items WHERE project_id=? AND scope='project'", clone.ID) != 1 {
		t.Fatal("clone after rollback recovery is incomplete")
	}
}

func TestAssembledProjectDuplicationAllowsActiveSourceTasks(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetMediaBytes(nil, nil, cachedAssemblyMP4(t))
	s := openAppServices(t, withFastEngine)
	src := must(s.projects.CreateProject(ctx, "在途项目"))(t)
	prov := createMediaProviderAtURL(t, s, "在途账号", fake.URL())
	nodeView := must(s.projects.CreateCanvasNode(ctx, src.ID, "video", 0, 0))(t)
	saveConfig(t, s, nodeView.Node.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "在途任务", nil)
	task := must(s.nodes.SubmitNodeTask(ctx, nodeView.Node.ID))(t)
	waitTask(t, s.catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusQueued && summary.RemoteTaskID != ""
	})
	lockedConfig := must(s.nodes.GetNodeConfig(ctx, nodeView.Node.ID))(t)
	if _, err := s.nodes.SaveNodeConfig(ctx, nodeView.Node.ID, lockedConfig); !errors.Is(err, generation.ErrNodeLocked) {
		t.Fatalf("source node config save during active task = %v, want ErrNodeLocked", err)
	}

	clone := must(s.projects.DuplicateProject(ctx, src.ID, "Copy"))(t)
	cloneCanvas := must(s.projects.GetCanvas(ctx, clone.ID))(t)
	if len(cloneCanvas.Nodes) != 1 {
		t.Fatalf("clone canvas nodes = %d, want 1", len(cloneCanvas.Nodes))
	}
	cloneNodeID := cloneCanvas.Nodes[0].Node.ID
	if count := testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM generation_tasks WHERE project_id=?", clone.ID); count != 0 {
		t.Fatalf("clone retained %d task rows", count)
	}
	if count := testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM generation_versions WHERE project_id=?", clone.ID); count != 0 {
		t.Fatalf("clone retained %d version rows", count)
	}
	cloneNode := must(s.nodes.GetNode(ctx, cloneNodeID))(t)
	if cloneNode.CurrentAssetID != "" || cloneNode.VersionCount != 0 || cloneNode.NextVersionNumber != 1 {
		t.Fatalf("clone node while source task active = %+v", cloneNode)
	}
	cloneConfig := must(s.nodes.GetNodeConfig(ctx, cloneNodeID))(t)
	cloneConfig.Prompt = generation.PromptTokensFromText("副本可编辑提示词")
	savedConfig := must(s.nodes.SaveNodeConfig(ctx, cloneNodeID, cloneConfig))(t)
	if !generation.PromptTokensEqual(savedConfig.Prompt, generation.PromptTokensFromText("副本可编辑提示词")) {
		t.Fatalf("clone config save = %+v", savedConfig)
	}

	fake.CompleteQueued()
	finished := waitTask(t, s.catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded
	})
	if finished.OutputAssetID == "" {
		t.Fatalf("source task archive = %+v", finished)
	}
	srcVersions := must(s.nodes.ListNodeVersions(ctx, nodeView.Node.ID))(t)
	if len(srcVersions) != 1 || srcVersions[0].TaskID != task.ID {
		t.Fatalf("source archived versions = %+v", srcVersions)
	}
	cloneNodeAfter := must(s.nodes.GetNode(ctx, cloneNodeID))(t)
	if cloneNodeAfter.CurrentAssetID != "" || cloneNodeAfter.VersionCount != 0 || cloneNodeAfter.NextVersionNumber != 1 {
		t.Fatalf("clone node after source archive = %+v", cloneNodeAfter)
	}
	if versions := must(s.nodes.ListNodeVersions(ctx, cloneNodeID))(t); len(versions) != 0 {
		t.Fatalf("clone versions after source archive = %+v", versions)
	}
	if config := must(s.nodes.GetNodeConfig(ctx, cloneNodeID))(t); !generation.PromptTokensEqual(config.Prompt, generation.PromptTokensFromText("副本可编辑提示词")) {
		t.Fatalf("clone config after source archive = %+v", config)
	}
	if testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM generation_tasks WHERE project_id=?", clone.ID) != 0 ||
		testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM generation_versions WHERE project_id=?", clone.ID) != 0 ||
		testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM project_assets WHERE project_id=?", clone.ID) != 0 {
		t.Fatal("source task archive polluted clone project")
	}
}
