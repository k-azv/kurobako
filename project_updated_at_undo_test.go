package main

import (
	"context"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/undo"
)

func TestAssembledProjectUpdatedAtAppliedUndoPathsAdvance(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)
	proj := must(s.projects.CreateProject(ctx, "更新时间-撤销"))(t)
	projectID := proj.ID
	imageAsset := mustImportPNG(t, s, projectID, "undo-source.png", 4, 4, 4)

	assertUndoAdvance := func(label, wantKind string, action func()) {
		t.Helper()
		action()
		resetProjectUpdatedAt(t, s, projectID)
		result := must(s.undo.Undo(ctx, projectID))(t)
		if !result.Applied || result.Kind != wantKind {
			t.Fatalf("%s undo = %#v", label, result)
		}
		if got := projectUpdatedAt(t, s, projectID); got <= pastProjectUpdatedAt {
			t.Fatalf("%s undo updated_at = %d, want > %d", label, got, pastProjectUpdatedAt)
		}
	}

	assertUndoAdvance("create node", undo.KindCreateNode, func() {
		must(s.undo.CreateCanvasNode(ctx, projectID, "text", 0, 0))(t)
	})

	contentNode := must(s.projects.CreateCanvasNode(ctx, projectID, "image", 0, 0))(t)
	assertUndoAdvance("node content", undo.KindNodeContent, func() {
		must(s.undo.FillEmptyNodeFromAsset(ctx, contentNode.Node.ID, imageAsset.ID))(t)
	})

	textNode := must(s.projects.CreateCanvasNode(ctx, projectID, "text", 0, 0))(t)
	assertUndoAdvance("text body", undo.KindTextBody, func() {
		must(s.undo.UpdateTextNodeBody(ctx, textNode.Node.ID, "撤销前正文"))(t)
	})

	configNode := must(s.projects.CreateCanvasNode(ctx, projectID, "image", 0, 0))(t)
	assertUndoAdvance("edit config", undo.KindEditConfig, func() {
		config := must(s.nodes.GetNodeConfig(ctx, configNode.Node.ID))(t)
		config.Prompt = generation.PromptTokensFromText("撤销前配置")
		must(s.undo.SaveNodeConfig(ctx, configNode.Node.ID, config))(t)
	})

	renameNode := must(s.projects.CreateCanvasNode(ctx, projectID, "image", 0, 0))(t)
	assertUndoAdvance("rename node", undo.KindRenameNode, func() {
		must(s.undo.RenameNode(ctx, renameNode.Node.ID, "撤销前名称"))(t)
	})

	typeNode := must(s.projects.CreateCanvasNode(ctx, projectID, "image", 0, 0))(t)
	assertUndoAdvance("change type", undo.KindChangeNodeType, func() {
		must(s.undo.ChangeNodeType(ctx, typeNode.Node.ID, "video"))(t)
	})

	versionNode := must(s.projects.CreateCanvasNode(ctx, projectID, "image", 0, 0))(t)
	versionOutput := mustImportPNG(t, s, projectID, "undo-version.png", 4, 4, 5)
	mustExec(t, s.store, sqlite.Statement{
		SQL:  `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at) VALUES('undo-version',?,?,NULL,1,?,1)`,
		Args: []any{projectID, versionNode.Node.ID, versionOutput.ID},
	})
	assertUndoAdvance("select version", undo.KindSelectVersion, func() {
		must(s.undo.SelectNodeVersion(ctx, versionNode.Node.ID, "undo-version"))(t)
	})

	refSource := must(s.projects.CreateCanvasNode(ctx, projectID, "image", 0, 0))(t)
	refTarget := must(s.projects.CreateCanvasNode(ctx, projectID, "image", 0, 0))(t)
	mustOK(t, s.nodes.AddNodeReference(ctx, refSource.Node.ID, refTarget.Node.ID))
	assertUndoAdvance("remove reference", undo.KindRemoveReference, func() {
		mustOK(t, s.undo.RemoveNodeReference(ctx, refSource.Node.ID, refTarget.Node.ID))
	})
}
