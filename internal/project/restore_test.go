package project_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
)

type restoreFixture struct {
	ctx       context.Context
	store     *platform.Store
	changes   *platform.Changes
	assets    *asset.Service
	nodes     *node.Service
	projects  *project.Service
	projectID string
}

func newRestoreFixture(t *testing.T) *restoreFixture {
	t.Helper()
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(t.TempDir(), "restore.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(ctx, allMigrations()...); err != nil {
		t.Fatal(err)
	}
	changes := platform.NewChanges()
	t.Cleanup(changes.Close)
	assets := asset.New(store, changes, testMediaServer(t))
	catalog := generation.New(nil, nil, "")
	if _, err := catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "恢复测试账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	}); err != nil {
		t.Fatal(err)
	}
	nodes := node.New(store, assets, changes, catalog)
	assets.RegisterUsageChecker(nodes)
	projects := project.New(store, changes, project.Dependencies{Nodes: nodes})
	record, err := projects.CreateProject(ctx, "恢复测试")
	if err != nil {
		t.Fatal(err)
	}
	return &restoreFixture{
		ctx: ctx, store: store, changes: changes, assets: assets,
		nodes: nodes, projects: projects, projectID: record.ID,
	}
}

func (fixture *restoreFixture) createNode(t *testing.T, kind string, x, y float64) project.CanvasNode {
	t.Helper()
	value, err := fixture.projects.CreateCanvasNode(fixture.ctx, fixture.projectID, kind, x, y)
	if err != nil {
		t.Fatal(err)
	}
	return value
}

func (fixture *restoreFixture) importImage(t *testing.T, name string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(path, projectPNG(t, 6, 4), 0o600); err != nil {
		t.Fatal(err)
	}
	record, err := fixture.assets.ImportImageFile(fixture.ctx, fixture.projectID, path)
	if err != nil {
		t.Fatal(err)
	}
	return record.ID
}

func (fixture *restoreFixture) setImageContent(t *testing.T, nodeID string) string {
	t.Helper()
	assetID := fixture.importImage(t, "content.png")
	if _, err := fixture.nodes.SetNodeContent(fixture.ctx, nodeID, assetID); err != nil {
		t.Fatal(err)
	}
	return assetID
}

func (fixture *restoreFixture) setDefaultDraftWithIndependent(t *testing.T, nodeID string) string {
	t.Helper()
	assetID := fixture.importImage(t, "independent.png")
	if err := fixture.nodes.SetDraftAsset(fixture.ctx, nodeID, "reference", assetID); err != nil {
		t.Fatal(err)
	}
	return assetID
}

func (fixture *restoreFixture) insertTask(t *testing.T, id, nodeID string) {
	t.Helper()
	if _, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at
		) VALUES(?,?,?,'image','succeeded','provider','model','mode',1,1)`,
		Args: []any{id, fixture.projectID, nodeID},
	}}); err != nil {
		t.Fatal(err)
	}
}

func (fixture *restoreFixture) insertVersion(t *testing.T, nodeID, versionID string, number int, assetID, taskID string) {
	t.Helper()
	var task any
	if taskID != "" {
		task = taskID
	}
	if _, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_versions(
			id,project_id,node_id,task_id,version_number,output_asset_id,created_at
		) VALUES(?,?,?,?,?,?,?)`,
		Args: []any{versionID, fixture.projectID, nodeID, task, number, assetID, int64(number)},
	}}); err != nil {
		t.Fatal(err)
	}
}

func (fixture *restoreFixture) deleteAsset(t *testing.T, assetID string) {
	t.Helper()
	result, err := fixture.assets.DeleteProjectAsset(fixture.ctx, assetID, nil, false)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Deleted {
		t.Fatalf("asset %s was not deleted: %#v", assetID, result)
	}
}

func TestDeleteCanvasSelectionCapturesSnapshotAndPublishes(t *testing.T) {
	fixture := newRestoreFixture(t)
	source := fixture.createNode(t, "text", 10, 20)
	target := fixture.createNode(t, "video", 320, 40)
	if _, err := fixture.nodes.UpdateTextNodeBody(fixture.ctx, source.Node.ID, "剧本"); err != nil {
		t.Fatal(err)
	}
	if err := fixture.nodes.AddNodeReference(fixture.ctx, source.Node.ID, target.Node.ID); err != nil {
		t.Fatal(err)
	}
	sourceDetail, err := fixture.nodes.GetNode(fixture.ctx, source.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	fixture.insertVersion(t, source.Node.ID, "version-1", 1, sourceDetail.CurrentAssetID, "")

	changes := make([]platform.Change, 0, 8)
	unsubscribe := fixture.changes.Subscribe(func(change platform.Change) {
		changes = append(changes, change)
	})
	defer unsubscribe()
	snapshot, err := fixture.projects.DeleteCanvasSelection(fixture.ctx, fixture.projectID, []string{source.Node.ID}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshot.Nodes) != 1 || len(snapshot.References) != 1 {
		t.Fatalf("delete snapshot = %#v", snapshot)
	}
	deleted := snapshot.Nodes[0]
	if deleted.Node.ID != source.Node.ID || deleted.Node.CurrentAssetID != sourceDetail.CurrentAssetID ||
		deleted.X != 10 || deleted.Y != 20 || deleted.Width != 224 || deleted.Height != 126 ||
		deleted.ZIndex != source.ZIndex || len(deleted.Versions) != 1 ||
		deleted.Versions[0].ID != "version-1" {
		t.Fatalf("deleted node snapshot = %#v", deleted)
	}
	reference := snapshot.References[0]
	if reference.SourceNodeID != source.Node.ID || reference.TargetNodeID != target.Node.ID ||
		reference.Role != "reference" || reference.SlotIndex != 0 {
		t.Fatalf("deleted reference = %#v", reference)
	}
	canvas, err := fixture.projects.GetCanvas(fixture.ctx, fixture.projectID)
	if err != nil || len(canvas.Nodes) != 1 || canvas.Nodes[0].Node.ID != target.Node.ID {
		t.Fatalf("canvas after delete = %#v, %v", canvas, err)
	}
	draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.Node.ID)
	if err != nil || draft.Revision != 2 || len(draft.References) != 0 {
		t.Fatalf("target draft after delete = %#v, %v", draft, err)
	}
	if _, err := fixture.assets.GetAsset(fixture.ctx, sourceDetail.CurrentAssetID); err != nil {
		t.Fatalf("node deletion removed its asset: %v", err)
	}
	for _, want := range []platform.Change{
		{Resource: platform.ProjectResource, ID: fixture.projectID, Kind: "canvas-updated"},
		{Resource: platform.NodeResource, ID: source.Node.ID, Kind: "deleted"},
		{Resource: platform.NodeResource, ID: target.Node.ID, Kind: "updated"},
	} {
		if !containsChange(changes, want) {
			t.Fatalf("missing change %#v in %#v", want, changes)
		}
	}
}

func TestDeleteCanvasSelectionRestoresSelectedEdgeAndSkipsMissingEndpoint(t *testing.T) {
	fixture := newRestoreFixture(t)
	source := fixture.createNode(t, "image", 0, 0)
	target := fixture.createNode(t, "video", 240, 0)
	if err := fixture.nodes.AddNodeReference(fixture.ctx, source.Node.ID, target.Node.ID); err != nil {
		t.Fatal(err)
	}
	snapshot, err := fixture.projects.DeleteCanvasSelection(fixture.ctx, fixture.projectID, nil,
		[]node.DeletedReferenceSnapshot{{SourceNodeID: source.Node.ID, TargetNodeID: target.Node.ID}})
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshot.Nodes) != 0 || len(snapshot.References) != 1 ||
		snapshot.References[0].Role != "reference" || snapshot.References[0].SlotIndex != 0 {
		t.Fatalf("selected edge snapshot = %#v", snapshot)
	}
	draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.Node.ID)
	if err != nil || draft.Revision != 2 || len(draft.References) != 0 {
		t.Fatalf("target draft after edge delete = %#v, %v", draft, err)
	}
	result, err := fixture.projects.RestoreCanvasNodes(fixture.ctx, fixture.projectID, snapshot)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.RestoredNodeIDs) != 0 || len(result.UpdatedNodeIDs) != 1 ||
		result.UpdatedNodeIDs[0] != target.Node.ID {
		t.Fatalf("edge restore result = %#v", result)
	}
	draft, err = fixture.nodes.GetNodeDraft(fixture.ctx, target.Node.ID)
	if err != nil || draft.Revision != 3 || len(draft.References) != 1 ||
		draft.References[0].SourceNodeID != source.Node.ID {
		t.Fatalf("target draft after edge restore = %#v, %v", draft, err)
	}
	detail, err := fixture.nodes.GetNode(fixture.ctx, target.Node.ID)
	if err != nil || len(detail.NodeReferences) != 1 {
		t.Fatalf("target node after edge restore = %#v, %v", detail, err)
	}

	if err := fixture.projects.DeleteCanvasNodes(fixture.ctx, fixture.projectID, []string{source.Node.ID}); err != nil {
		t.Fatal(err)
	}
	result, err = fixture.projects.RestoreCanvasNodes(fixture.ctx, fixture.projectID, snapshot)
	if err != nil {
		t.Fatal(err)
	}
	if result.SkippedReferenceCount != 1 || len(result.UpdatedNodeIDs) != 0 {
		t.Fatalf("missing endpoint restore result = %#v", result)
	}
}

func TestRestoreCanvasNodesRejectsMediaDeletedAndRestoresMixedBatch(t *testing.T) {
	fixture := newRestoreFixture(t)

	defaultNode := fixture.createNode(t, "image", 0, 0)
	defaultCurrent := fixture.setImageContent(t, defaultNode.Node.ID)
	defaultIndependent := fixture.setDefaultDraftWithIndependent(t, defaultNode.Node.ID)
	defaultVersion := fixture.importImage(t, "default-version.png")
	fixture.insertVersion(t, defaultNode.Node.ID, "default-version-1", 1, defaultVersion, "")

	promptNode := fixture.createNode(t, "image", 240, 0)
	promptCurrent := fixture.setImageContent(t, promptNode.Node.ID)
	promptIndependent := fixture.setDefaultDraftWithIndependent(t, promptNode.Node.ID)
	promptVersion := fixture.importImage(t, "prompt-version.png")
	fixture.insertVersion(t, promptNode.Node.ID, "prompt-version-1", 1, promptVersion, "")
	promptDraft, err := fixture.nodes.GetNodeDraft(fixture.ctx, promptNode.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	promptDraft.Prompt = "删除后仍保留的提示词"
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, promptNode.Node.ID, promptDraft); err != nil {
		t.Fatal(err)
	}

	paramsNode := fixture.createNode(t, "image", 480, 0)
	paramsCurrent := fixture.setImageContent(t, paramsNode.Node.ID)
	paramsDraft, err := fixture.nodes.GetNodeDraft(fixture.ctx, paramsNode.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	paramsDraft.Params["restore_custom_param"] = "kept"
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, paramsNode.Node.ID, paramsDraft); err != nil {
		t.Fatal(err)
	}

	emptyNode := fixture.createNode(t, "image", 720, 0)

	snapshot, err := fixture.projects.DeleteCanvasSelection(fixture.ctx, fixture.projectID,
		[]string{defaultNode.Node.ID, promptNode.Node.ID, paramsNode.Node.ID, emptyNode.Node.ID}, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, assetID := range []string{
		defaultCurrent, defaultIndependent, defaultVersion,
		promptCurrent, promptIndependent, promptVersion,
		paramsCurrent,
	} {
		fixture.deleteAsset(t, assetID)
	}
	defaultOnly := project.RestoreCanvasSnapshot{Nodes: snapshot.Nodes[:1]}
	if _, err := fixture.projects.RestoreCanvasNodes(fixture.ctx, fixture.projectID, defaultOnly); !errors.Is(err, node.ErrRestoreMediaDeleted) {
		t.Fatalf("restore fully deleted media = %v", err)
	}

	result, err := fixture.projects.RestoreCanvasNodes(fixture.ctx, fixture.projectID, snapshot)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.RestoredNodeIDs) != 3 || result.SkippedNodeCount != 1 ||
		result.SkippedAssetCount != 5 || result.SkippedVersionCount != 2 {
		t.Fatalf("mixed restore result = %#v", result)
	}
	restoredSet := map[string]bool{}
	for _, id := range result.RestoredNodeIDs {
		restoredSet[id] = true
	}
	if restoredSet[defaultNode.Node.ID] || !restoredSet[promptNode.Node.ID] ||
		!restoredSet[paramsNode.Node.ID] || !restoredSet[emptyNode.Node.ID] {
		t.Fatalf("restored node ids = %#v", result.RestoredNodeIDs)
	}
	if _, err := fixture.nodes.GetNode(fixture.ctx, defaultNode.Node.ID); err == nil {
		t.Fatal("fully deleted media node was restored")
	}
	restoredPrompt, err := fixture.nodes.GetNode(fixture.ctx, promptNode.Node.ID)
	if err != nil || restoredPrompt.CurrentAssetID != "" || restoredPrompt.SelectedVersionID != "" ||
		restoredPrompt.Draft == nil || restoredPrompt.Draft.Prompt != "删除后仍保留的提示词" ||
		len(restoredPrompt.DraftAssets) != 0 {
		t.Fatalf("restored prompt node = %#v, %v", restoredPrompt, err)
	}
	restoredParams, err := fixture.nodes.GetNode(fixture.ctx, paramsNode.Node.ID)
	if err != nil || restoredParams.Draft == nil ||
		restoredParams.Draft.Params["restore_custom_param"] != "kept" {
		t.Fatalf("restored params node = %#v, %v", restoredParams, err)
	}
	if _, err := fixture.nodes.GetNode(fixture.ctx, emptyNode.Node.ID); err != nil {
		t.Fatalf("empty media node was not restored: %v", err)
	}
	canvas, err := fixture.projects.GetCanvas(fixture.ctx, fixture.projectID)
	if err != nil || len(canvas.Nodes) != 3 {
		t.Fatalf("canvas after mixed restore = %#v, %v", canvas, err)
	}
	for _, value := range canvas.Nodes {
		if value.Node.ID == defaultNode.Node.ID {
			t.Fatal("skipped node layout was restored")
		}
	}
	assertForeignKeys(t, fixture.store)
}

func TestRestoreCanvasNodesKeepsDownstreamEditsAndMergesWire(t *testing.T) {
	fixture := newRestoreFixture(t)
	source := fixture.createNode(t, "image", 0, 0)
	target := fixture.createNode(t, "video", 240, 0)
	if err := fixture.nodes.AddNodeReference(fixture.ctx, source.Node.ID, target.Node.ID); err != nil {
		t.Fatal(err)
	}
	snapshot, err := fixture.projects.DeleteCanvasSelection(fixture.ctx, fixture.projectID, []string{source.Node.ID}, nil)
	if err != nil {
		t.Fatal(err)
	}
	draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	draft.Prompt = "删除后新增编辑"
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, target.Node.ID, draft); err != nil {
		t.Fatal(err)
	}
	result, err := fixture.projects.RestoreCanvasNodes(fixture.ctx, fixture.projectID, snapshot)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.RestoredNodeIDs) != 1 || result.RestoredNodeIDs[0] != source.Node.ID ||
		len(result.UpdatedNodeIDs) != 1 || result.UpdatedNodeIDs[0] != target.Node.ID {
		t.Fatalf("restore result = %#v", result)
	}
	merged, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.Node.ID)
	if err != nil || merged.Prompt != "删除后新增编辑" || merged.Revision != draft.Revision+2 ||
		len(merged.References) != 1 || merged.References[0].SourceNodeID != source.Node.ID ||
		merged.References[0].Role != "reference" {
		t.Fatalf("merged downstream draft = %#v, %v", merged, err)
	}
	detail, err := fixture.nodes.GetNode(fixture.ctx, target.Node.ID)
	if err != nil || len(detail.NodeReferences) != 1 ||
		detail.NodeReferences[0].SourceNodeID != source.Node.ID {
		t.Fatalf("downstream node after restore = %#v, %v", detail, err)
	}
	canvas, err := fixture.projects.GetCanvas(fixture.ctx, fixture.projectID)
	if err != nil || len(canvas.Nodes) != 2 || canvas.Nodes[0].Node.ID != source.Node.ID {
		t.Fatalf("canvas after downstream restore = %#v, %v", canvas, err)
	}
}

func TestRestoreCanvasNodesRestoresDownstreamSlotOrder(t *testing.T) {
	fixture := newRestoreFixture(t)
	source := fixture.createNode(t, "image", 0, 0)
	target := fixture.createNode(t, "video", 240, 0)
	fixture.setImageContent(t, source.Node.ID)
	if err := fixture.nodes.AddNodeReference(fixture.ctx, source.Node.ID, target.Node.ID); err != nil {
		t.Fatal(err)
	}
	independent := fixture.importImage(t, "slot-independent.png")
	if err := fixture.nodes.SetDraftAsset(fixture.ctx, target.Node.ID, "reference", independent); err != nil {
		t.Fatal(err)
	}
	before, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.Node.ID)
	if err != nil || len(before.References) != 2 ||
		before.References[0].Kind != "node_reference" ||
		before.References[0].SourceNodeID != source.Node.ID ||
		before.References[1].Kind != "independent_asset" ||
		before.References[1].AssetID != independent {
		t.Fatalf("target draft before delete = %#v, %v", before, err)
	}

	snapshot, err := fixture.projects.DeleteCanvasSelection(
		fixture.ctx, fixture.projectID, []string{source.Node.ID}, nil)
	if err != nil {
		t.Fatal(err)
	}
	afterDelete, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.Node.ID)
	if err != nil || len(afterDelete.References) != 1 ||
		afterDelete.References[0].Kind != "independent_asset" ||
		afterDelete.References[0].AssetID != independent {
		t.Fatalf("target draft after delete = %#v, %v", afterDelete, err)
	}

	if _, err := fixture.projects.RestoreCanvasNodes(fixture.ctx, fixture.projectID, snapshot); err != nil {
		t.Fatal(err)
	}
	restored, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.Node.ID)
	if err != nil || len(restored.References) != 2 ||
		restored.References[0].Kind != "node_reference" ||
		restored.References[0].SourceNodeID != source.Node.ID ||
		restored.References[1].Kind != "independent_asset" ||
		restored.References[1].AssetID != independent {
		t.Fatalf("target draft after restore = %#v, %v", restored, err)
	}
}

func TestRestoreCanvasNodesKeepsPartialVersionsAndClearsDeletedCurrent(t *testing.T) {
	fixture := newRestoreFixture(t)
	firstNode := fixture.createNode(t, "image", 0, 0)
	firstCurrent := fixture.setImageContent(t, firstNode.Node.ID)
	firstVersion := fixture.importImage(t, "first-surviving.png")
	thirdVersion := fixture.importImage(t, "third-surviving.png")
	fixture.insertTask(t, "first-task", firstNode.Node.ID)
	fixture.insertTask(t, "missing-task", firstNode.Node.ID)
	fixture.insertVersion(t, firstNode.Node.ID, "first-1", 1, firstVersion, "")
	fixture.insertVersion(t, firstNode.Node.ID, "first-2", 2, firstCurrent, "first-task")
	fixture.insertVersion(t, firstNode.Node.ID, "first-3", 3, thirdVersion, "missing-task")
	if _, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{{
		SQL:  "UPDATE nodes SET selected_version_id='first-2',next_version_number=7 WHERE id=?",
		Args: []any{firstNode.Node.ID},
	}}); err != nil {
		t.Fatal(err)
	}

	secondNode := fixture.createNode(t, "image", 240, 0)
	secondCurrent := fixture.setImageContent(t, secondNode.Node.ID)
	secondSurviving := fixture.importImage(t, "second-surviving.png")
	fixture.insertVersion(t, secondNode.Node.ID, "second-1", 1, secondSurviving, "")
	fixture.insertVersion(t, secondNode.Node.ID, "second-2", 2, secondCurrent, "")
	if _, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{{
		SQL:  "UPDATE nodes SET selected_version_id='second-2',next_version_number=5 WHERE id=?",
		Args: []any{secondNode.Node.ID},
	}}); err != nil {
		t.Fatal(err)
	}

	snapshot, err := fixture.projects.DeleteCanvasSelection(fixture.ctx, fixture.projectID,
		[]string{firstNode.Node.ID, secondNode.Node.ID}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{{
		SQL: "DELETE FROM generation_tasks WHERE id='missing-task'",
	}}); err != nil {
		t.Fatal(err)
	}
	fixture.deleteAsset(t, firstVersion)
	fixture.deleteAsset(t, secondCurrent)

	result, err := fixture.projects.RestoreCanvasNodes(fixture.ctx, fixture.projectID, snapshot)
	if err != nil {
		t.Fatal(err)
	}
	if result.SkippedVersionCount != 2 || len(result.RestoredNodeIDs) != 2 {
		t.Fatalf("partial restore result = %#v", result)
	}
	restoredFirst, err := fixture.nodes.GetNode(fixture.ctx, firstNode.Node.ID)
	if err != nil || restoredFirst.CurrentAssetID != firstCurrent ||
		restoredFirst.SelectedVersionID != "first-2" || restoredFirst.NextVersionNumber != 7 ||
		restoredFirst.VersionCount != 2 {
		t.Fatalf("restored first node = %#v, %v", restoredFirst, err)
	}
	firstVersions, err := fixture.nodes.ListNodeVersions(fixture.ctx, firstNode.Node.ID)
	if err != nil || len(firstVersions) != 2 || firstVersions[0].ID != "first-2" ||
		!firstVersions[0].Selected || firstVersions[0].TaskID != "first-task" ||
		firstVersions[1].ID != "first-3" || firstVersions[1].TaskID != "" {
		t.Fatalf("restored first versions = %#v, %v", firstVersions, err)
	}
	restoredSecond, err := fixture.nodes.GetNode(fixture.ctx, secondNode.Node.ID)
	if err != nil || restoredSecond.CurrentAssetID != "" || restoredSecond.SelectedVersionID != "" ||
		restoredSecond.NextVersionNumber != 5 || restoredSecond.VersionCount != 1 {
		t.Fatalf("restored second node = %#v, %v", restoredSecond, err)
	}
	secondVersions, err := fixture.nodes.ListNodeVersions(fixture.ctx, secondNode.Node.ID)
	if err != nil || len(secondVersions) != 1 || secondVersions[0].ID != "second-1" ||
		secondVersions[0].Selected {
		t.Fatalf("restored second versions = %#v, %v", secondVersions, err)
	}
	assertForeignKeys(t, fixture.store)
}

func containsChange(changes []platform.Change, want platform.Change) bool {
	for _, change := range changes {
		if change == want {
			return true
		}
	}
	return false
}

func assertForeignKeys(t *testing.T, store *platform.Store) {
	t.Helper()
	rows, err := store.Query(context.Background(), "PRAGMA foreign_key_check")
	if err != nil {
		t.Fatal(err)
	}
	if len(rows.Values) != 0 {
		t.Fatalf("foreign key violations = %#v", rows.Values)
	}
}
