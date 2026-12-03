package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
)

type libraryAuthorizationFixture struct {
	ctx      context.Context
	services *appServices
	nodes    nodesAPI
	projects projectsAPI
}

func newLibraryAuthorizationFixture(test *testing.T) *libraryAuthorizationFixture {
	test.Helper()
	ctx := context.Background()
	dataDir := test.TempDir()
	services, err := assembleAppServices(ctx, appServiceOptions{
		DataDir: dataDir,
		DBPath:  filepath.Join(dataDir, "kurobako.db"),
	})
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() {
		if err := closeAssembledServices(services); err != nil {
			test.Errorf("close assembled services: %v", err)
		}
	})
	return &libraryAuthorizationFixture{
		ctx:      ctx,
		services: services,
		nodes:    nodesAPI{service: services.nodes},
		projects: projectsAPI{service: services.projects},
	}
}

func (fixture *libraryAuthorizationFixture) createProject(test *testing.T, name string) project.Project {
	test.Helper()
	created, err := fixture.projects.CreateProject(fixture.ctx, name)
	if err != nil {
		test.Fatal(err)
	}
	return created
}

func (fixture *libraryAuthorizationFixture) importImage(test *testing.T, projectID, name string) asset.Asset {
	test.Helper()
	sourcePath := filepath.Join(test.TempDir(), name)
	if err := os.WriteFile(sourcePath, assemblyPNG(test), 0o600); err != nil {
		test.Fatal(err)
	}
	imported, err := fixture.services.assets.ImportImageFile(fixture.ctx, projectID, sourcePath)
	if err != nil {
		test.Fatal(err)
	}
	return imported
}

func (fixture *libraryAuthorizationFixture) saveMediaItem(
	test *testing.T,
	scope, projectID, assetID, name string,
) library.AssetItem {
	test.Helper()
	item, err := fixture.services.libraries.SaveProjectAssetToLibrary(fixture.ctx, library.SaveAssetToLibraryInput{
		Scope: scope, ProjectID: projectID, AssetID: assetID, Name: name,
	})
	if err != nil {
		test.Fatal(err)
	}
	return item
}

func (fixture *libraryAuthorizationFixture) saveTextItem(
	test *testing.T,
	scope, projectID, name string,
) library.AssetItem {
	test.Helper()
	item, err := fixture.services.libraries.SaveTextToLibrary(fixture.ctx, library.SaveTextToLibraryInput{
		Scope: scope, ProjectID: projectID, Name: name, TextBody: "文本条目",
	})
	if err != nil {
		test.Fatal(err)
	}
	return item
}

type libraryAuthorizationAttachment struct {
	slot   int
	role   string
	blobID string
}

func (fixture *libraryAuthorizationFixture) insertSavedPrompt(
	test *testing.T,
	id, scope, projectID, prompt string,
	attachments []libraryAuthorizationAttachment,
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
				fmt.Sprintf("%s-attachment-%d-%s", id, attachment.slot, attachment.role),
				id, attachment.slot, attachment.role,
				attachment.role + " 参考图", attachment.blobID,
			},
		})
	}
	if _, err := fixture.services.store.Transaction(fixture.ctx, statements); err != nil {
		test.Fatal(err)
	}
}

func (fixture *libraryAuthorizationFixture) lockNode(test *testing.T, taskID, projectID, nodeID string) {
	test.Helper()
	if _, err := fixture.services.store.Transaction(fixture.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
			created_at,updated_at
		) VALUES(?,?,?,'image','queued','provider','model','reference',1,1)`,
		Args: []any{taskID, projectID, nodeID},
	}}); err != nil {
		test.Fatal(err)
	}
}

type libraryAuthorizationState struct {
	node          node.Node
	draft         node.NodeDraft
	canvas        project.Canvas
	projectAssets []asset.Asset
	rows          map[string][][]any
	blobHolders   map[string][]asset.BlobHolder
}

func (fixture *libraryAuthorizationFixture) captureState(
	test *testing.T,
	nodeID, projectID string,
	blobIDs ...string,
) libraryAuthorizationState {
	test.Helper()
	nodeRecord, err := fixture.nodes.GetNode(fixture.ctx, nodeID)
	if err != nil {
		test.Fatal(err)
	}
	draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, nodeID)
	if err != nil {
		test.Fatal(err)
	}
	canvas, err := fixture.projects.GetCanvas(fixture.ctx, projectID)
	if err != nil {
		test.Fatal(err)
	}
	projectAssets, err := fixture.services.assets.ListProjectAssets(fixture.ctx, projectID)
	if err != nil {
		test.Fatal(err)
	}
	rows := map[string][][]any{
		"blobs": authorizationQueryRows(test, fixture.ctx, fixture.services.store, `SELECT
			id,kind,mime_type,relative_path,size_bytes,width,height,duration_ms,fps,created_at
			FROM blobs ORDER BY id`),
		"project_assets": authorizationQueryRows(test, fixture.ctx, fixture.services.store, `SELECT
			id,project_id,kind,COALESCE(blob_id,''),text_body,name
			FROM project_assets ORDER BY id`),
		"node_drafts": authorizationQueryRows(test, fixture.ctx, fixture.services.store, `SELECT
			node_id,slot,asset_id FROM node_drafts ORDER BY node_id,slot`),
		"node_references": authorizationQueryRows(test, fixture.ctx, fixture.services.store, `SELECT
			source_node_id,target_node_id FROM node_references
			ORDER BY source_node_id,target_node_id`),
		"nodes": authorizationQueryRows(test, fixture.ctx, fixture.services.store, `SELECT
			id,project_id,type,type_locked,COALESCE(current_asset_id,''),
			COALESCE(selected_version_id,''),next_version_number
			FROM nodes ORDER BY id`),
		"canvas_nodes": authorizationQueryRows(test, fixture.ctx, fixture.services.store, `SELECT
			node_id,project_id,x,y,width,height,z_index FROM canvas_nodes ORDER BY node_id`),
		"library_asset_items": authorizationQueryRows(test, fixture.ctx, fixture.services.store, `SELECT
			id,scope,COALESCE(project_id,''),kind,COALESCE(blob_id,'')
			FROM library_asset_items ORDER BY id`),
		"saved_prompt_attachments": authorizationQueryRows(test, fixture.ctx, fixture.services.store, `SELECT
			id,saved_prompt_id,slot_index,role,kind,name,blob_id
			FROM saved_prompt_attachments ORDER BY id`),
	}
	holders := make(map[string][]asset.BlobHolder, len(blobIDs))
	for _, blobID := range blobIDs {
		records, err := fixture.services.libraries.BlobHolders(fixture.ctx, blobID)
		if err != nil {
			test.Fatal(err)
		}
		holders[blobID] = records
	}
	return libraryAuthorizationState{
		node: nodeRecord, draft: draft, canvas: canvas,
		projectAssets: projectAssets, rows: rows, blobHolders: holders,
	}
}

func authorizationQueryRows(
	test *testing.T,
	ctx context.Context,
	store *platform.Store,
	query string,
	args ...any,
) [][]any {
	test.Helper()
	rows, err := store.Query(ctx, query, args...)
	if err != nil {
		test.Fatal(err)
	}
	return rows.Values
}

func assertLibraryAuthorizationStateUnchanged(
	test *testing.T,
	before, after libraryAuthorizationState,
) {
	test.Helper()
	if !reflect.DeepEqual(before, after) {
		test.Errorf("authorization rejection changed stored state:\nbefore %#v\nafter %#v", before, after)
	}
}

func collectLibraryAuthorizationChanges(
	fixture *libraryAuthorizationFixture,
	run func(),
) []platform.Change {
	var published []platform.Change
	unsubscribe := fixture.services.changes.Subscribe(func(change platform.Change) {
		published = append(published, change)
	})
	defer unsubscribe()
	run()
	return append([]platform.Change(nil), published...)
}

func assertNoLibraryAuthorizationSuccessChanges(test *testing.T, changes []platform.Change) {
	test.Helper()
	for _, change := range changes {
		switch change.Resource {
		case platform.AssetResource, platform.NodeResource:
			if change.Kind == "created" || change.Kind == "updated" {
				test.Errorf("rejected operation published %#v", change)
			}
		case platform.ProjectResource:
			if change.Kind == "canvas-updated" {
				test.Errorf("rejected operation published %#v", change)
			}
		}
	}
}

func TestLibraryAuthorizationCreateCanvasNodeFromLibraryItem(test *testing.T) {
	fixture := newLibraryAuthorizationFixture(test)
	source := fixture.createProject(test, "创建来源项目")
	target := fixture.createProject(test, "创建目标项目")
	sharedProject := fixture.createProject(test, "创建共享项目")
	sourceImage := fixture.importImage(test, source.ID, "create-source.png")
	projectItem := fixture.saveMediaItem(test, library.ScopeProject, source.ID, sourceImage.ID, "创建项目条目")
	globalItem := fixture.saveMediaItem(test, library.ScopeGlobal, "", sourceImage.ID, "创建全局条目")
	projectText := fixture.saveTextItem(test, library.ScopeProject, source.ID, "创建项目文本")
	globalText := fixture.saveTextItem(test, library.ScopeGlobal, "", "创建全局文本")

	targetNode := fixture.createProjectNode(test, target.ID)

	test.Run("项目条目在同项目允许", func(test *testing.T) {
		created, err := fixture.projects.CreateCanvasNodeFromLibraryItem(fixture.ctx, source.ID, projectItem.ID, 10, 20)
		if err != nil {
			test.Fatal(err)
		}
		if created.Node.ProjectID != source.ID || created.Node.Type != "image" ||
			created.Node.CurrentAssetID != sourceImage.ID || !created.Node.TypeLocked ||
			created.Node.Media == nil || created.Node.Media.Width != 6 || created.Node.Media.Height != 4 {
			test.Fatalf("created project item node = %#v", created)
		}
		if created.X != 10 || created.Y != 20 || created.ZIndex != 1 {
			test.Fatalf("created canvas layout = %#v", created)
		}
		canvas, err := fixture.projects.GetCanvas(fixture.ctx, source.ID)
		if err != nil {
			test.Fatal(err)
		}
		if len(canvas.Nodes) != 1 || canvas.Nodes[0].Node.ID != created.Node.ID {
			test.Fatalf("source canvas = %#v", canvas.Nodes)
		}
	})

	test.Run("跨项目条目拒绝且状态不变", func(test *testing.T) {
		before := fixture.captureState(test, targetNode.Node.ID, target.ID, sourceImage.BlobID)
		var operationErr error
		changes := collectLibraryAuthorizationChanges(fixture, func() {
			_, operationErr = fixture.projects.CreateCanvasNodeFromLibraryItem(
				fixture.ctx, target.ID, projectItem.ID, 30, 40,
			)
		})
		if !errors.Is(operationErr, library.ErrScopeMismatch) {
			test.Fatalf("cross-project library item error = %v, want %v", operationErr, library.ErrScopeMismatch)
		}
		after := fixture.captureState(test, targetNode.Node.ID, target.ID, sourceImage.BlobID)
		assertLibraryAuthorizationStateUnchanged(test, before, after)
		assertNoLibraryAuthorizationSuccessChanges(test, changes)
	})

	test.Run("项目存在性优先于授权", func(test *testing.T) {
		_, operationErr := fixture.projects.CreateCanvasNodeFromLibraryItem(
			fixture.ctx, "missing-project", projectItem.ID, 0, 0,
		)
		if !errors.Is(operationErr, project.ErrProjectNotFound) {
			test.Fatalf("missing project error = %v, want %v", operationErr, project.ErrProjectNotFound)
		}
		if errors.Is(operationErr, library.ErrScopeMismatch) {
			test.Fatalf("missing project error leaked authorization: %v", operationErr)
		}
	})

	test.Run("本项目文本拒绝", func(test *testing.T) {
		before := fixture.captureState(test, targetNode.Node.ID, source.ID, sourceImage.BlobID)
		var operationErr error
		changes := collectLibraryAuthorizationChanges(fixture, func() {
			_, operationErr = fixture.projects.CreateCanvasNodeFromLibraryItem(
				fixture.ctx, source.ID, projectText.ID, 0, 0,
			)
		})
		if operationErr == nil || operationErr.Error() != "library: 非媒体条目不能复用" {
			test.Fatalf("project text item error = %v", operationErr)
		}
		after := fixture.captureState(test, targetNode.Node.ID, source.ID, sourceImage.BlobID)
		assertLibraryAuthorizationStateUnchanged(test, before, after)
		assertNoLibraryAuthorizationSuccessChanges(test, changes)
	})

	test.Run("全局文本拒绝", func(test *testing.T) {
		before := fixture.captureState(test, targetNode.Node.ID, target.ID, sourceImage.BlobID)
		var operationErr error
		changes := collectLibraryAuthorizationChanges(fixture, func() {
			_, operationErr = fixture.projects.CreateCanvasNodeFromLibraryItem(
				fixture.ctx, target.ID, globalText.ID, 0, 0,
			)
		})
		if operationErr == nil || operationErr.Error() != "library: 非媒体条目不能复用" {
			test.Fatalf("global text item error = %v", operationErr)
		}
		after := fixture.captureState(test, targetNode.Node.ID, target.ID, sourceImage.BlobID)
		assertLibraryAuthorizationStateUnchanged(test, before, after)
		assertNoLibraryAuthorizationSuccessChanges(test, changes)
	})

	test.Run("跨项目文本作用域优先", func(test *testing.T) {
		_, operationErr := fixture.projects.CreateCanvasNodeFromLibraryItem(
			fixture.ctx, target.ID, projectText.ID, 0, 0,
		)
		if !errors.Is(operationErr, library.ErrScopeMismatch) {
			test.Fatalf("cross-project text item error = %v, want %v", operationErr, library.ErrScopeMismatch)
		}
	})

	test.Run("缺失ID与真实Blob均拒绝", func(test *testing.T) {
		before := fixture.captureState(test, targetNode.Node.ID, target.ID, sourceImage.BlobID)
		var missingErr, blobErr error
		changes := collectLibraryAuthorizationChanges(fixture, func() {
			_, missingErr = fixture.projects.CreateCanvasNodeFromLibraryItem(
				fixture.ctx, target.ID, "missing-item", 0, 0,
			)
			_, blobErr = fixture.projects.CreateCanvasNodeFromLibraryItem(
				fixture.ctx, target.ID, sourceImage.BlobID, 0, 0,
			)
		})
		if !errors.Is(missingErr, library.ErrItemNotFound) {
			test.Fatalf("missing item error = %v, want %v", missingErr, library.ErrItemNotFound)
		}
		if !errors.Is(blobErr, library.ErrItemNotFound) {
			test.Fatalf("blob id item error = %v, want %v", blobErr, library.ErrItemNotFound)
		}
		after := fixture.captureState(test, targetNode.Node.ID, target.ID, sourceImage.BlobID)
		assertLibraryAuthorizationStateUnchanged(test, before, after)
		assertNoLibraryAuthorizationSuccessChanges(test, changes)
	})

	test.Run("全局条目跨项目允许并复用共享Blob", func(test *testing.T) {
		first, err := fixture.projects.CreateCanvasNodeFromLibraryItem(
			fixture.ctx, sharedProject.ID, globalItem.ID, 1, 2,
		)
		if err != nil {
			test.Fatal(err)
		}
		second, err := fixture.projects.CreateCanvasNodeFromLibraryItem(
			fixture.ctx, sharedProject.ID, globalItem.ID, 3, 4,
		)
		if err != nil {
			test.Fatal(err)
		}
		if first.Node.ProjectID != sharedProject.ID || first.Node.Type != "image" ||
			first.Node.CurrentAssetID == "" || first.Node.CurrentAssetID != second.Node.CurrentAssetID {
			test.Fatalf("shared project nodes = %#v %#v", first, second)
		}
		if first.ZIndex != 1 || second.ZIndex != 2 {
			test.Fatalf("shared project canvas order = %d %d", first.ZIndex, second.ZIndex)
		}
		blobCount := authorizationCount(
			test, fixture.ctx, fixture.services.store,
			"SELECT COUNT(*) FROM blobs WHERE id=?", sourceImage.BlobID,
		)
		if blobCount != 1 {
			test.Fatalf("blob rows = %d, want 1", blobCount)
		}
		projectAssetCount := authorizationCount(
			test, fixture.ctx, fixture.services.store,
			"SELECT COUNT(*) FROM project_assets WHERE project_id=? AND blob_id=?",
			sharedProject.ID, sourceImage.BlobID,
		)
		if projectAssetCount != 1 {
			test.Fatalf("project asset rows = %d, want 1", projectAssetCount)
		}
		canvas, err := fixture.projects.GetCanvas(fixture.ctx, sharedProject.ID)
		if err != nil {
			test.Fatal(err)
		}
		if len(canvas.Nodes) != 2 || canvas.Nodes[0].Node.ID != first.Node.ID || canvas.Nodes[1].Node.ID != second.Node.ID {
			test.Fatalf("shared project canvas = %#v", canvas.Nodes)
		}
	})
}

func (fixture *libraryAuthorizationFixture) createProjectNode(
	test *testing.T,
	projectID string,
) project.CanvasNode {
	test.Helper()
	created, err := fixture.projects.CreateCanvasNode(fixture.ctx, projectID, "image", 0, 0)
	if err != nil {
		test.Fatal(err)
	}
	return created
}

func authorizationCount(
	test *testing.T,
	ctx context.Context,
	store *platform.Store,
	query string,
	args ...any,
) int64 {
	test.Helper()
	rows, err := store.Query(ctx, query, args...)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
		test.Fatalf("count query returned %#v", rows.Values)
	}
	count, ok := rows.Values[0][0].(int64)
	if !ok {
		test.Fatalf("count query returned %T", rows.Values[0][0])
	}
	return count
}

func TestLibraryAuthorizationFillEmptyNodeFromLibraryItem(test *testing.T) {
	fixture := newLibraryAuthorizationFixture(test)
	source := fixture.createProject(test, "填充来源项目")
	target := fixture.createProject(test, "填充目标项目")
	sourceImage := fixture.importImage(test, source.ID, "fill-source.png")
	projectItem := fixture.saveMediaItem(test, library.ScopeProject, source.ID, sourceImage.ID, "填充项目条目")
	globalItem := fixture.saveMediaItem(test, library.ScopeGlobal, "", sourceImage.ID, "填充全局条目")
	projectText := fixture.saveTextItem(test, library.ScopeProject, source.ID, "填充项目文本")
	globalText := fixture.saveTextItem(test, library.ScopeGlobal, "", "填充全局文本")

	targetNode, err := fixture.nodes.CreateNode(fixture.ctx, target.ID, "image")
	if err != nil {
		test.Fatal(err)
	}

	test.Run("跨项目与文本拒绝且状态不变", func(test *testing.T) {
		before := fixture.captureState(test, targetNode.ID, target.ID, sourceImage.BlobID)
		var crossErr, globalTextErr, crossTextErr, missingErr, blobErr error
		changes := collectLibraryAuthorizationChanges(fixture, func() {
			_, crossErr = fixture.nodes.FillEmptyNodeFromLibraryItem(fixture.ctx, targetNode.ID, projectItem.ID)
			_, globalTextErr = fixture.nodes.FillEmptyNodeFromLibraryItem(fixture.ctx, targetNode.ID, globalText.ID)
			_, crossTextErr = fixture.nodes.FillEmptyNodeFromLibraryItem(fixture.ctx, targetNode.ID, projectText.ID)
			_, missingErr = fixture.nodes.FillEmptyNodeFromLibraryItem(fixture.ctx, targetNode.ID, "missing-item")
			_, blobErr = fixture.nodes.FillEmptyNodeFromLibraryItem(fixture.ctx, targetNode.ID, sourceImage.BlobID)
		})
		if !errors.Is(crossErr, library.ErrScopeMismatch) {
			test.Fatalf("cross-project fill error = %v, want %v", crossErr, library.ErrScopeMismatch)
		}
		if globalTextErr == nil || globalTextErr.Error() != "library: 非媒体条目不能复用" {
			test.Fatalf("global text fill error = %v", globalTextErr)
		}
		if !errors.Is(crossTextErr, library.ErrScopeMismatch) {
			test.Fatalf("cross-project text fill error = %v, want %v", crossTextErr, library.ErrScopeMismatch)
		}
		if !errors.Is(missingErr, library.ErrItemNotFound) {
			test.Fatalf("missing fill item error = %v, want %v", missingErr, library.ErrItemNotFound)
		}
		if !errors.Is(blobErr, library.ErrItemNotFound) {
			test.Fatalf("blob fill item error = %v, want %v", blobErr, library.ErrItemNotFound)
		}
		after := fixture.captureState(test, targetNode.ID, target.ID, sourceImage.BlobID)
		assertLibraryAuthorizationStateUnchanged(test, before, after)
		assertNoLibraryAuthorizationSuccessChanges(test, changes)
	})

	test.Run("空视频节点与跨项目图片条目作用域优先", func(test *testing.T) {
		videoNode, err := fixture.nodes.CreateNode(fixture.ctx, target.ID, "video")
		if err != nil {
			test.Fatal(err)
		}
		before := fixture.captureState(test, videoNode.ID, target.ID, sourceImage.BlobID)
		var operationErr error
		changes := collectLibraryAuthorizationChanges(fixture, func() {
			_, operationErr = fixture.nodes.FillEmptyNodeFromLibraryItem(
				fixture.ctx, videoNode.ID, projectItem.ID,
			)
		})
		if !errors.Is(operationErr, library.ErrScopeMismatch) {
			test.Fatalf("cross-project image on empty video error = %v, want %v", operationErr, library.ErrScopeMismatch)
		}
		after := fixture.captureState(test, videoNode.ID, target.ID, sourceImage.BlobID)
		assertLibraryAuthorizationStateUnchanged(test, before, after)
		assertNoLibraryAuthorizationSuccessChanges(test, changes)
	})

	test.Run("非空优先于授权", func(test *testing.T) {
		filled, err := fixture.nodes.FillEmptyNodeFromLibraryItem(fixture.ctx, targetNode.ID, globalItem.ID)
		if err != nil {
			test.Fatal(err)
		}
		if filled.CurrentAssetID == "" {
			test.Fatal("target node was not filled")
		}
		before := fixture.captureState(test, targetNode.ID, target.ID, sourceImage.BlobID)
		var operationErr error
		changes := collectLibraryAuthorizationChanges(fixture, func() {
			_, operationErr = fixture.nodes.FillEmptyNodeFromLibraryItem(fixture.ctx, targetNode.ID, projectItem.ID)
		})
		if !errors.Is(operationErr, node.ErrNodeNotEmpty) {
			test.Fatalf("non-empty fill error = %v, want %v", operationErr, node.ErrNodeNotEmpty)
		}
		after := fixture.captureState(test, targetNode.ID, target.ID, sourceImage.BlobID)
		assertLibraryAuthorizationStateUnchanged(test, before, after)
		assertNoLibraryAuthorizationSuccessChanges(test, changes)
	})

	test.Run("任务锁优先于非空与授权", func(test *testing.T) {
		fixture.lockNode(test, "fill-lock-task", target.ID, targetNode.ID)
		before := fixture.captureState(test, targetNode.ID, target.ID, sourceImage.BlobID)
		var operationErr error
		changes := collectLibraryAuthorizationChanges(fixture, func() {
			_, operationErr = fixture.nodes.FillEmptyNodeFromLibraryItem(fixture.ctx, targetNode.ID, projectItem.ID)
		})
		if !errors.Is(operationErr, generation.ErrNodeLocked) {
			test.Fatalf("locked fill error = %v, want %v", operationErr, generation.ErrNodeLocked)
		}
		after := fixture.captureState(test, targetNode.ID, target.ID, sourceImage.BlobID)
		assertLibraryAuthorizationStateUnchanged(test, before, after)
		assertNoLibraryAuthorizationSuccessChanges(test, changes)
	})

	test.Run("本项目条目与全局条目成功", func(test *testing.T) {
		sourceNode, err := fixture.nodes.CreateNode(fixture.ctx, source.ID, "image")
		if err != nil {
			test.Fatal(err)
		}
		filled, err := fixture.nodes.FillEmptyNodeFromLibraryItem(fixture.ctx, sourceNode.ID, projectItem.ID)
		if err != nil {
			test.Fatal(err)
		}
		if filled.CurrentAssetID != sourceImage.ID || filled.Media == nil || filled.Media.Width != 6 {
			test.Fatalf("same-project filled node = %#v", filled)
		}

		targetNodeA, err := fixture.nodes.CreateNode(fixture.ctx, target.ID, "image")
		if err != nil {
			test.Fatal(err)
		}
		first, err := fixture.nodes.FillEmptyNodeFromLibraryItem(fixture.ctx, targetNodeA.ID, globalItem.ID)
		if err != nil {
			test.Fatal(err)
		}
		targetNodeB, err := fixture.nodes.CreateNode(fixture.ctx, target.ID, "image")
		if err != nil {
			test.Fatal(err)
		}
		second, err := fixture.nodes.FillEmptyNodeFromLibraryItem(fixture.ctx, targetNodeB.ID, globalItem.ID)
		if err != nil {
			test.Fatal(err)
		}
		if first.CurrentAssetID == "" || first.CurrentAssetID != second.CurrentAssetID {
			test.Fatalf("global fill assets = %q %q", first.CurrentAssetID, second.CurrentAssetID)
		}
		if count := authorizationCount(
			test, fixture.ctx, fixture.services.store,
			"SELECT COUNT(*) FROM project_assets WHERE project_id=? AND blob_id=?",
			target.ID, sourceImage.BlobID,
		); count != 1 {
			test.Fatalf("target project asset rows = %d, want 1", count)
		}
		if count := authorizationCount(
			test, fixture.ctx, fixture.services.store,
			"SELECT COUNT(*) FROM blobs WHERE id=?", sourceImage.BlobID,
		); count != 1 {
			test.Fatalf("blob rows = %d, want 1", count)
		}
	})
}

func TestLibraryAuthorizationAddDraftLibraryReference(test *testing.T) {
	fixture := newLibraryAuthorizationFixture(test)
	source := fixture.createProject(test, "草稿来源项目")
	target := fixture.createProject(test, "草稿目标项目")
	sourceImage := fixture.importImage(test, source.ID, "draft-source.png")
	wireImage := fixture.importImage(test, target.ID, "draft-wire.png")
	projectItem := fixture.saveMediaItem(test, library.ScopeProject, source.ID, sourceImage.ID, "草稿项目条目")
	globalItem := fixture.saveMediaItem(test, library.ScopeGlobal, "", sourceImage.ID, "草稿全局条目")
	projectText := fixture.saveTextItem(test, library.ScopeProject, source.ID, "草稿项目文本")
	globalText := fixture.saveTextItem(test, library.ScopeGlobal, "", "草稿全局文本")
	targetItem := fixture.saveMediaItem(test, library.ScopeProject, target.ID, wireImage.ID, "草稿目标条目")

	wireSource, err := fixture.nodes.CreateNode(fixture.ctx, target.ID, "image")
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.SetNodeContent(fixture.ctx, wireSource.ID, wireImage.ID); err != nil {
		test.Fatal(err)
	}
	targetNode, err := fixture.nodes.CreateNode(fixture.ctx, target.ID, "image")
	if err != nil {
		test.Fatal(err)
	}
	if err := fixture.nodes.AddNodeReference(fixture.ctx, wireSource.ID, targetNode.ID); err != nil {
		test.Fatal(err)
	}
	draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, targetNode.ID)
	if err != nil {
		test.Fatal(err)
	}

	test.Run("跨项目与文本拒绝且状态不变", func(test *testing.T) {
		before := fixture.captureState(test, targetNode.ID, target.ID, sourceImage.BlobID)
		var crossErr, globalTextErr, crossTextErr, missingErr, blobErr error
		changes := collectLibraryAuthorizationChanges(fixture, func() {
			_, crossErr = fixture.nodes.AddDraftLibraryReference(
				fixture.ctx, targetNode.ID, draft.Revision, projectItem.ID, "reference",
			)
			_, globalTextErr = fixture.nodes.AddDraftLibraryReference(
				fixture.ctx, targetNode.ID, draft.Revision, globalText.ID, "reference",
			)
			_, crossTextErr = fixture.nodes.AddDraftLibraryReference(
				fixture.ctx, targetNode.ID, draft.Revision, projectText.ID, "reference",
			)
			_, missingErr = fixture.nodes.AddDraftLibraryReference(
				fixture.ctx, targetNode.ID, draft.Revision, "missing-item", "reference",
			)
			_, blobErr = fixture.nodes.AddDraftLibraryReference(
				fixture.ctx, targetNode.ID, draft.Revision, sourceImage.BlobID, "reference",
			)
		})
		if !errors.Is(crossErr, library.ErrScopeMismatch) {
			test.Fatalf("cross-project draft item error = %v, want %v", crossErr, library.ErrScopeMismatch)
		}
		if globalTextErr == nil || globalTextErr.Error() != "library: 非媒体条目不能复用" {
			test.Fatalf("global text draft item error = %v", globalTextErr)
		}
		if !errors.Is(crossTextErr, library.ErrScopeMismatch) {
			test.Fatalf("cross-project text draft item error = %v, want %v", crossTextErr, library.ErrScopeMismatch)
		}
		if !errors.Is(missingErr, library.ErrItemNotFound) {
			test.Fatalf("missing draft item error = %v, want %v", missingErr, library.ErrItemNotFound)
		}
		if !errors.Is(blobErr, library.ErrItemNotFound) {
			test.Fatalf("blob draft item error = %v, want %v", blobErr, library.ErrItemNotFound)
		}
		after := fixture.captureState(test, targetNode.ID, target.ID, sourceImage.BlobID)
		assertLibraryAuthorizationStateUnchanged(test, before, after)
		assertNoLibraryAuthorizationSuccessChanges(test, changes)
	})

	test.Run("配额已满时跨项目条目仍先返回作用域错误", func(test *testing.T) {
		provider, err := fixture.services.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
			Name: "草稿授权账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
		})
		if err != nil {
			test.Fatal(err)
		}
		test.Cleanup(func() {
			if err := fixture.services.catalog.DeleteProvider(fixture.ctx, provider.ID); err != nil {
				test.Errorf("delete authorization provider: %v", err)
			}
		})
		quotaNode, err := fixture.nodes.CreateNode(fixture.ctx, target.ID, "image")
		if err != nil {
			test.Fatal(err)
		}
		saved, err := fixture.nodes.SaveNodeDraft(fixture.ctx, quotaNode.ID, node.NodeDraft{
			ProviderID:       provider.ID,
			ModelID:          "image-01",
			InputMode:        "reference",
			ExpectedRevision: 0,
			References: []node.ReferenceSlot{{
				Kind: "independent_asset", AssetID: wireImage.ID, Role: "reference",
			}},
		})
		if err != nil {
			test.Fatal(err)
		}
		if len(saved.References) != 1 {
			test.Fatalf("full quota draft references = %#v", saved.References)
		}

		before := fixture.captureState(test, quotaNode.ID, target.ID, sourceImage.BlobID)
		var quotaErr, crossErr error
		changes := collectLibraryAuthorizationChanges(fixture, func() {
			_, quotaErr = fixture.nodes.AddDraftLibraryReference(
				fixture.ctx, quotaNode.ID, saved.Revision, targetItem.ID, "reference",
			)
			_, crossErr = fixture.nodes.AddDraftLibraryReference(
				fixture.ctx, quotaNode.ID, saved.Revision, projectItem.ID, "reference",
			)
		})
		if quotaErr == nil || quotaErr.Error() != "node: 图片参考数量已达上限 1" {
			test.Fatalf("full quota draft item error = %v", quotaErr)
		}
		if !errors.Is(crossErr, library.ErrScopeMismatch) {
			test.Fatalf("cross-project item at full quota error = %v, want %v", crossErr, library.ErrScopeMismatch)
		}
		after := fixture.captureState(test, quotaNode.ID, target.ID, sourceImage.BlobID)
		assertLibraryAuthorizationStateUnchanged(test, before, after)
		assertNoLibraryAuthorizationSuccessChanges(test, changes)
	})

	test.Run("过期修订优先于授权", func(test *testing.T) {
		before := fixture.captureState(test, targetNode.ID, target.ID, sourceImage.BlobID)
		var operationErr error
		changes := collectLibraryAuthorizationChanges(fixture, func() {
			_, operationErr = fixture.nodes.AddDraftLibraryReference(
				fixture.ctx, targetNode.ID, draft.Revision-1, projectItem.ID, "reference",
			)
		})
		if !errors.Is(operationErr, node.ErrDraftRevisionConflict) {
			test.Fatalf("stale draft item error = %v, want %v", operationErr, node.ErrDraftRevisionConflict)
		}
		after := fixture.captureState(test, targetNode.ID, target.ID, sourceImage.BlobID)
		assertLibraryAuthorizationStateUnchanged(test, before, after)
		assertNoLibraryAuthorizationSuccessChanges(test, changes)
	})

	test.Run("任务锁优先于修订与授权", func(test *testing.T) {
		lockedNode, err := fixture.nodes.CreateNode(fixture.ctx, target.ID, "image")
		if err != nil {
			test.Fatal(err)
		}
		fixture.lockNode(test, "draft-lock-task", target.ID, lockedNode.ID)
		lockedDraft, err := fixture.nodes.GetNodeDraft(fixture.ctx, lockedNode.ID)
		if err != nil {
			test.Fatal(err)
		}
		before := fixture.captureState(test, lockedNode.ID, target.ID, sourceImage.BlobID)
		var operationErr error
		changes := collectLibraryAuthorizationChanges(fixture, func() {
			_, operationErr = fixture.nodes.AddDraftLibraryReference(
				fixture.ctx, lockedNode.ID, lockedDraft.Revision-1, projectItem.ID, "reference",
			)
		})
		if !errors.Is(operationErr, generation.ErrNodeLocked) {
			test.Fatalf("locked draft item error = %v, want %v", operationErr, generation.ErrNodeLocked)
		}
		after := fixture.captureState(test, lockedNode.ID, target.ID, sourceImage.BlobID)
		assertLibraryAuthorizationStateUnchanged(test, before, after)
		assertNoLibraryAuthorizationSuccessChanges(test, changes)
	})

	test.Run("同项目与全局成功并保留连线", func(test *testing.T) {
		sourceWire, err := fixture.nodes.CreateNode(fixture.ctx, source.ID, "image")
		if err != nil {
			test.Fatal(err)
		}
		if _, err := fixture.nodes.SetNodeContent(fixture.ctx, sourceWire.ID, sourceImage.ID); err != nil {
			test.Fatal(err)
		}
		sourceTarget, err := fixture.nodes.CreateNode(fixture.ctx, source.ID, "image")
		if err != nil {
			test.Fatal(err)
		}
		if err := fixture.nodes.AddNodeReference(fixture.ctx, sourceWire.ID, sourceTarget.ID); err != nil {
			test.Fatal(err)
		}
		sourceDraft, err := fixture.nodes.GetNodeDraft(fixture.ctx, sourceTarget.ID)
		if err != nil {
			test.Fatal(err)
		}
		saved, err := fixture.nodes.AddDraftLibraryReference(
			fixture.ctx, sourceTarget.ID, sourceDraft.Revision, projectItem.ID, "reference",
		)
		if err != nil {
			test.Fatal(err)
		}
		if saved.Revision != sourceDraft.Revision+1 || len(saved.References) != 2 {
			test.Fatalf("same-project draft references = %#v", saved)
		}
		if saved.References[0].Kind != "node_reference" || saved.References[0].SourceNodeID != sourceWire.ID {
			test.Fatalf("same-project wire was not preserved: %#v", saved.References[0])
		}
		if saved.References[1].Kind != "independent_asset" || saved.References[1].Media == nil {
			test.Fatalf("same-project independent asset = %#v", saved.References[1])
		}
		detail, err := fixture.nodes.GetNode(fixture.ctx, sourceTarget.ID)
		if err != nil {
			test.Fatal(err)
		}
		if len(detail.NodeReferences) != 1 || detail.NodeReferences[0].SourceNodeID != sourceWire.ID {
			test.Fatalf("same-project canvas wire = %#v", detail.NodeReferences)
		}

		applied, err := fixture.nodes.AddDraftLibraryReference(
			fixture.ctx, targetNode.ID, draft.Revision, globalItem.ID, "reference",
		)
		if err != nil {
			test.Fatal(err)
		}
		if applied.Revision != draft.Revision+1 || len(applied.References) != 2 {
			test.Fatalf("global draft references = %#v", applied)
		}
		if applied.References[0].Kind != "node_reference" || applied.References[0].SourceNodeID != wireSource.ID {
			test.Fatalf("global wire was not preserved: %#v", applied.References[0])
		}
		if applied.References[1].Kind != "independent_asset" || applied.References[1].Media == nil {
			test.Fatalf("global independent asset = %#v", applied.References[1])
		}
		targetDetail, err := fixture.nodes.GetNode(fixture.ctx, targetNode.ID)
		if err != nil {
			test.Fatal(err)
		}
		if len(targetDetail.NodeReferences) != 1 || targetDetail.NodeReferences[0].SourceNodeID != wireSource.ID {
			test.Fatalf("global canvas wire = %#v", targetDetail.NodeReferences)
		}
		if count := authorizationCount(
			test, fixture.ctx, fixture.services.store,
			"SELECT COUNT(*) FROM project_assets WHERE project_id=? AND blob_id=?",
			target.ID, sourceImage.BlobID,
		); count != 1 {
			test.Fatalf("target project asset rows = %d, want 1", count)
		}
		if count := authorizationCount(
			test, fixture.ctx, fixture.services.store,
			"SELECT COUNT(*) FROM blobs WHERE id=?", sourceImage.BlobID,
		); count != 1 {
			test.Fatalf("blob rows = %d, want 1", count)
		}
	})
}

func TestLibraryAuthorizationApplySavedPrompt(test *testing.T) {
	fixture := newLibraryAuthorizationFixture(test)
	source := fixture.createProject(test, "提示词来源项目")
	target := fixture.createProject(test, "提示词目标项目")
	attachmentImage := fixture.importImage(test, source.ID, "prompt-attachment.png")
	sourceWireImage := fixture.importImage(test, source.ID, "prompt-source-wire.png")
	wireImage := fixture.importImage(test, target.ID, "prompt-wire.png")
	fixture.insertSavedPrompt(
		test, "prompt-project", library.ScopeProject, source.ID, "项目提示词",
		[]libraryAuthorizationAttachment{{
			slot: 0, role: "reference", blobID: attachmentImage.BlobID,
		}},
	)
	fixture.insertSavedPrompt(
		test, "prompt-global", library.ScopeGlobal, "", "全局提示词",
		[]libraryAuthorizationAttachment{
			{slot: 1, role: "last_frame", blobID: attachmentImage.BlobID},
			{slot: 0, role: "reference", blobID: attachmentImage.BlobID},
		},
	)

	wireSource, err := fixture.nodes.CreateNode(fixture.ctx, target.ID, "image")
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.SetNodeContent(fixture.ctx, wireSource.ID, wireImage.ID); err != nil {
		test.Fatal(err)
	}
	targetNode, err := fixture.nodes.CreateNode(fixture.ctx, target.ID, "image")
	if err != nil {
		test.Fatal(err)
	}
	if err := fixture.nodes.AddNodeReference(fixture.ctx, wireSource.ID, targetNode.ID); err != nil {
		test.Fatal(err)
	}
	draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, targetNode.ID)
	if err != nil {
		test.Fatal(err)
	}

	test.Run("跨项目提示词拒绝且状态不变", func(test *testing.T) {
		before := fixture.captureState(test, targetNode.ID, target.ID, attachmentImage.BlobID)
		var operationErr error
		changes := collectLibraryAuthorizationChanges(fixture, func() {
			_, operationErr = fixture.nodes.ApplySavedPrompt(
				fixture.ctx, targetNode.ID, draft.Revision, "prompt-project",
			)
		})
		if !errors.Is(operationErr, library.ErrScopeMismatch) {
			test.Fatalf("cross-project prompt error = %v, want %v", operationErr, library.ErrScopeMismatch)
		}
		after := fixture.captureState(test, targetNode.ID, target.ID, attachmentImage.BlobID)
		assertLibraryAuthorizationStateUnchanged(test, before, after)
		assertNoLibraryAuthorizationSuccessChanges(test, changes)
	})

	test.Run("缺失ID与真实Blob均拒绝", func(test *testing.T) {
		before := fixture.captureState(test, targetNode.ID, target.ID, attachmentImage.BlobID)
		var missingErr, blobErr error
		changes := collectLibraryAuthorizationChanges(fixture, func() {
			_, missingErr = fixture.nodes.ApplySavedPrompt(
				fixture.ctx, targetNode.ID, draft.Revision, "missing-prompt",
			)
			_, blobErr = fixture.nodes.ApplySavedPrompt(
				fixture.ctx, targetNode.ID, draft.Revision, attachmentImage.BlobID,
			)
		})
		if !errors.Is(missingErr, library.ErrPromptNotFound) {
			test.Fatalf("missing prompt error = %v, want %v", missingErr, library.ErrPromptNotFound)
		}
		if !errors.Is(blobErr, library.ErrPromptNotFound) {
			test.Fatalf("blob prompt error = %v, want %v", blobErr, library.ErrPromptNotFound)
		}
		after := fixture.captureState(test, targetNode.ID, target.ID, attachmentImage.BlobID)
		assertLibraryAuthorizationStateUnchanged(test, before, after)
		assertNoLibraryAuthorizationSuccessChanges(test, changes)
	})

	test.Run("过期修订优先于授权", func(test *testing.T) {
		before := fixture.captureState(test, targetNode.ID, target.ID, attachmentImage.BlobID)
		var operationErr error
		changes := collectLibraryAuthorizationChanges(fixture, func() {
			_, operationErr = fixture.nodes.ApplySavedPrompt(
				fixture.ctx, targetNode.ID, draft.Revision-1, "prompt-project",
			)
		})
		if !errors.Is(operationErr, node.ErrDraftRevisionConflict) {
			test.Fatalf("stale prompt error = %v, want %v", operationErr, node.ErrDraftRevisionConflict)
		}
		after := fixture.captureState(test, targetNode.ID, target.ID, attachmentImage.BlobID)
		assertLibraryAuthorizationStateUnchanged(test, before, after)
		assertNoLibraryAuthorizationSuccessChanges(test, changes)
	})

	test.Run("任务锁优先于修订与授权", func(test *testing.T) {
		lockedNode, err := fixture.nodes.CreateNode(fixture.ctx, target.ID, "image")
		if err != nil {
			test.Fatal(err)
		}
		fixture.lockNode(test, "prompt-lock-task", target.ID, lockedNode.ID)
		lockedDraft, err := fixture.nodes.GetNodeDraft(fixture.ctx, lockedNode.ID)
		if err != nil {
			test.Fatal(err)
		}
		before := fixture.captureState(test, lockedNode.ID, target.ID, attachmentImage.BlobID)
		var operationErr error
		changes := collectLibraryAuthorizationChanges(fixture, func() {
			_, operationErr = fixture.nodes.ApplySavedPrompt(
				fixture.ctx, lockedNode.ID, lockedDraft.Revision-1, "prompt-project",
			)
		})
		if !errors.Is(operationErr, generation.ErrNodeLocked) {
			test.Fatalf("locked prompt error = %v, want %v", operationErr, generation.ErrNodeLocked)
		}
		after := fixture.captureState(test, lockedNode.ID, target.ID, attachmentImage.BlobID)
		assertLibraryAuthorizationStateUnchanged(test, before, after)
		assertNoLibraryAuthorizationSuccessChanges(test, changes)
	})

	test.Run("同项目提示词成功", func(test *testing.T) {
		sourceWire, err := fixture.nodes.CreateNode(fixture.ctx, source.ID, "image")
		if err != nil {
			test.Fatal(err)
		}
		if _, err := fixture.nodes.SetNodeContent(fixture.ctx, sourceWire.ID, sourceWireImage.ID); err != nil {
			test.Fatal(err)
		}
		sourceTarget, err := fixture.nodes.CreateNode(fixture.ctx, source.ID, "image")
		if err != nil {
			test.Fatal(err)
		}
		if err := fixture.nodes.AddNodeReference(fixture.ctx, sourceWire.ID, sourceTarget.ID); err != nil {
			test.Fatal(err)
		}
		sourceDraft, err := fixture.nodes.GetNodeDraft(fixture.ctx, sourceTarget.ID)
		if err != nil {
			test.Fatal(err)
		}
		applied, err := fixture.nodes.ApplySavedPrompt(
			fixture.ctx, sourceTarget.ID, sourceDraft.Revision, "prompt-project",
		)
		if err != nil {
			test.Fatal(err)
		}
		if applied.Revision != sourceDraft.Revision+1 || applied.Prompt != "项目提示词" ||
			applied.ProviderID != "provider" || applied.ModelID != "model" ||
			applied.InputMode != "reference" || applied.Params["seed"] != "1" {
			test.Fatalf("same-project applied prompt = %#v", applied)
		}
		if len(applied.References) != 2 || applied.References[0].Kind != "node_reference" ||
			applied.References[0].SourceNodeID != sourceWire.ID {
			test.Fatalf("same-project prompt wire = %#v", applied.References)
		}
		if applied.References[1].Kind != "independent_asset" || applied.References[1].Media == nil {
			test.Fatalf("same-project prompt attachment = %#v", applied.References[1])
		}
		detail, err := fixture.nodes.GetNode(fixture.ctx, sourceTarget.ID)
		if err != nil {
			test.Fatal(err)
		}
		if len(detail.NodeReferences) != 1 || detail.NodeReferences[0].SourceNodeID != sourceWire.ID {
			test.Fatalf("same-project prompt canvas wire = %#v", detail.NodeReferences)
		}
	})

	test.Run("全局提示词跨项目成功且附件有序", func(test *testing.T) {
		applied, err := fixture.nodes.ApplySavedPrompt(
			fixture.ctx, targetNode.ID, draft.Revision, "prompt-global",
		)
		if err != nil {
			test.Fatal(err)
		}
		if applied.Revision != draft.Revision+1 || applied.Prompt != "全局提示词" ||
			applied.ProviderID != "provider" || applied.ModelID != "model" ||
			applied.InputMode != "reference" || applied.Params["seed"] != "1" {
			test.Fatalf("global applied prompt = %#v", applied)
		}
		if len(applied.References) != 3 {
			test.Fatalf("global applied references = %#v", applied.References)
		}
		if applied.References[0].Kind != "node_reference" || applied.References[0].SourceNodeID != wireSource.ID {
			test.Fatalf("global prompt wire was not preserved: %#v", applied.References[0])
		}
		if applied.References[1].Role != "reference" || applied.References[2].Role != "last_frame" {
			test.Fatalf("global prompt attachment order = %#v", applied.References)
		}
		firstAssetID := applied.References[1].AssetID
		if firstAssetID == "" || firstAssetID != applied.References[2].AssetID {
			test.Fatalf("global prompt did not share attachment asset: %#v", applied.References)
		}
		if applied.References[1].Media == nil || applied.References[2].Media == nil {
			test.Fatalf("global prompt attachments were not hydrated: %#v", applied.References)
		}
		usages, err := fixture.services.assets.AssetUsages(fixture.ctx, firstAssetID)
		if err != nil {
			test.Fatal(err)
		}
		locations := []string{}
		for _, usage := range usages {
			if usage.NodeID == targetNode.ID && usage.Kind == "node_draft" && usage.Tier == asset.UsageTierBlocking {
				locations = append(locations, usage.Location)
			}
		}
		slices.Sort(locations)
		if !slices.Equal(locations, []string{"draft:reference:1:reference", "draft:reference:2:last_frame"}) {
			test.Fatalf("global prompt attachment usages = %#v", usages)
		}
		detail, err := fixture.nodes.GetNode(fixture.ctx, targetNode.ID)
		if err != nil {
			test.Fatal(err)
		}
		if len(detail.NodeReferences) != 1 || detail.NodeReferences[0].SourceNodeID != wireSource.ID {
			test.Fatalf("global prompt canvas wire = %#v", detail.NodeReferences)
		}
		if count := authorizationCount(
			test, fixture.ctx, fixture.services.store,
			"SELECT COUNT(*) FROM project_assets WHERE project_id=? AND blob_id=?",
			target.ID, attachmentImage.BlobID,
		); count != 1 {
			test.Fatalf("target project attachment asset rows = %d, want 1", count)
		}
		if count := authorizationCount(
			test, fixture.ctx, fixture.services.store,
			"SELECT COUNT(*) FROM blobs WHERE id=?", attachmentImage.BlobID,
		); count != 1 {
			test.Fatalf("attachment blob rows = %d, want 1", count)
		}
	})
}
