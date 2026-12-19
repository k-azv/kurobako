package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
)

const pastProjectUpdatedAt int64 = 1_000_000_000_000

func projectUpdatedAt(t *testing.T, s *appServices, projectID string) int64 {
	t.Helper()
	return must(s.projects.GetProject(context.Background(), projectID))(t).UpdatedAt
}

func resetProjectUpdatedAt(t *testing.T, s *appServices, projectID string) {
	t.Helper()
	mustExec(t, s.store, sqlite.Statement{
		SQL:  "UPDATE projects SET updated_at=? WHERE id=?",
		Args: []any{pastProjectUpdatedAt, projectID},
	})
}

func assertUpdatedAtAdvances(t *testing.T, label string, s *appServices, projectID string, edit func()) {
	t.Helper()
	resetProjectUpdatedAt(t, s, projectID)
	edit()
	got := projectUpdatedAt(t, s, projectID)
	if got <= pastProjectUpdatedAt {
		t.Fatalf("%s: updated_at = %d, want > %d", label, got, pastProjectUpdatedAt)
	}
}

func assertUpdatedAtUnchanged(t *testing.T, label string, s *appServices, projectID string, action func()) {
	t.Helper()
	resetProjectUpdatedAt(t, s, projectID)
	action()
	got := projectUpdatedAt(t, s, projectID)
	if got != pastProjectUpdatedAt {
		t.Fatalf("%s: updated_at = %d, want unchanged %d", label, got, pastProjectUpdatedAt)
	}
}

func seedSavedPromptForUpdatedAt(t *testing.T, s *appServices, projectID, providerID, modelID string) library.SavedPrompt {
	t.Helper()
	ctx := context.Background()
	output := mustImportPNG(t, s, projectID, "saved-prompt-output.png", 4, 4, 7)
	sourceNode := must(s.projects.CreateCanvasNode(ctx, projectID, "image", 0, 0))(t)
	must(s.nodes.SetNodeContent(ctx, sourceNode.Node.ID, output.ID))(t)
	mustOK(t, s.assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID: output.ID, ProjectID: projectID, ProviderID: providerID, ModelID: modelID,
		InputMode: "text-to-image", Prompt: asset.ArchivedPromptTokensFromText("保存提示词"), ParamsJSON: "{}",
	}))
	return must(s.libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: projectID, SourceNodeID: sourceNode.Node.ID,
		SourceAssetID: output.ID, Name: "项目配方", NodeKind: "image",
	}))(t)
}

func TestAssembledProjectUpdatedAtCanvasMutations(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)
	proj := must(s.projects.CreateProject(ctx, "更新时间-画布"))(t)
	projectID := proj.ID
	imageAsset := mustImportPNG(t, s, projectID, "source.png", 4, 4, 3)
	globalMedia := must(s.libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeGlobal, Name: "全局媒体", SourcePath: testkit.WritePNG(t, "", "global-media.png", 4, 4),
	}))(t)
	globalText := must(s.libraries.SaveTextToLibrary(ctx, library.SaveTextToLibraryInput{
		Scope: library.ScopeGlobal, Name: "全局文本", TextBody: "全局正文",
	}))(t)
	savedPrompt := seedSavedPromptForUpdatedAt(t, s, projectID, "", "model")

	assertUpdatedAtAdvances(t, "CreateCanvasNode", s, projectID, func() {
		must(s.projects.CreateCanvasNode(ctx, projectID, "text", 0, 0))(t)
	})
	assertUpdatedAtAdvances(t, "CreateCanvasNodeFromAsset", s, projectID, func() {
		must(s.projects.CreateCanvasNodeFromAsset(ctx, projectID, imageAsset.ID, 100, 0))(t)
	})
	assertUpdatedAtAdvances(t, "CreateCanvasNodeFromLibraryItem", s, projectID, func() {
		must(s.projects.CreateCanvasNodeFromLibraryItem(ctx, projectID, globalMedia.ID, 200, 0))(t)
	})
	assertUpdatedAtAdvances(t, "CreateCanvasNodeFromLibraryTextItem", s, projectID, func() {
		must(s.projects.CreateCanvasNodeFromLibraryTextItem(ctx, projectID, globalText.ID, 300, 0))(t)
	})
	assertUpdatedAtAdvances(t, "CreateCanvasNodeWithText", s, projectID, func() {
		must(s.projects.CreateCanvasNodeWithText(ctx, projectID, "正文", 400, 0))(t)
	})
	assertUpdatedAtAdvances(t, "CreateCanvasNodeFromMediaFile", s, projectID, func() {
		must(s.projects.CreateCanvasNodeFromMediaFile(ctx, projectID, testkit.WritePNG(t, "", "from-file.png", 4, 4), 500, 0))(t)
	})
	assertUpdatedAtAdvances(t, "CreateCanvasNodeFromMediaReader", s, projectID, func() {
		must(s.projects.CreateCanvasNodeFromMediaReader(ctx, projectID, "from-reader.png", "image/png", bytes.NewReader(testkit.PNG(4, 4)), 600, 0))(t)
	})
	assertUpdatedAtAdvances(t, "CreateCanvasNodeFromSavedPrompt", s, projectID, func() {
		must(s.projects.CreateCanvasNodeFromSavedPrompt(ctx, projectID, savedPrompt.ID, 700, 0))(t)
	})

	movingA := must(s.projects.CreateCanvasNode(ctx, projectID, "image", 800, 0))(t)
	movingB := must(s.projects.CreateCanvasNode(ctx, projectID, "image", 900, 0))(t)
	assertUpdatedAtAdvances(t, "UpdateNodePositions", s, projectID, func() {
		mustOK(t, s.projects.UpdateNodePositions(ctx, projectID, []project.Position{
			{ID: movingA.Node.ID, X: 810, Y: 10, ZIndex: movingA.ZIndex},
			{ID: movingB.Node.ID, X: 910, Y: 20, ZIndex: movingB.ZIndex},
		}))
	})
	currentPositions := must(s.projects.GetCanvasPositions(ctx, projectID, []string{movingA.Node.ID, movingB.Node.ID}))(t)
	noEventRec := testkit.NewChangeRecorder(t, s.changes)
	assertUpdatedAtUnchanged(t, "UpdateNodePositions no-op", s, projectID, func() {
		mustOK(t, s.projects.UpdateNodePositions(ctx, projectID, currentPositions))
	})
	assertUpdatedAtUnchanged(t, "UpdateNodePositions empty", s, projectID, func() {
		mustOK(t, s.projects.UpdateNodePositions(ctx, projectID, nil))
	})
	assertUpdatedAtUnchanged(t, "UpdateNodePositions unknown", s, projectID, func() {
		mustOK(t, s.projects.UpdateNodePositions(ctx, projectID, []project.Position{
			{ID: "missing-node", X: 1, Y: 1, ZIndex: 1},
		}))
	})
	if events := noEventRec.Snapshot(); len(events) != 0 {
		t.Fatalf("no-op position events = %#v", events)
	}
	partialPosition := currentPositions[0]
	partialPosition.X += 25
	assertUpdatedAtAdvances(t, "UpdateNodePositions partial", s, projectID, func() {
		mustOK(t, s.projects.UpdateNodePositions(ctx, projectID, []project.Position{
			partialPosition, currentPositions[1],
		}))
	})
	if events := noEventRec.Snapshot(); len(events) != 1 ||
		events[0].Resource != platform.CanvasLayoutResource || events[0].ID != projectID ||
		events[0].Layout == nil || len(events[0].Layout.NodeIDs) != 1 ||
		events[0].Layout.NodeIDs[0] != partialPosition.ID {
		t.Fatalf("partial position events = %#v", events)
	}
	partialPosition.X -= 25
	mustOK(t, s.projects.UpdateNodePositions(ctx, projectID, []project.Position{partialPosition}))

	var deletedSnapshot project.RestoreCanvasSnapshot
	assertUpdatedAtAdvances(t, "DeleteCanvasSelection", s, projectID, func() {
		deletedSnapshot = must(s.projects.DeleteCanvasSelection(ctx, projectID, []string{movingA.Node.ID}, nil))(t)
	})
	assertUpdatedAtAdvances(t, "RestoreCanvasNodes", s, projectID, func() {
		must(s.projects.RestoreCanvasNodes(ctx, projectID, deletedSnapshot))(t)
	})
	assertUpdatedAtUnchanged(t, "RestoreCanvasNodes empty", s, projectID, func() {
		must(s.projects.RestoreCanvasNodes(ctx, projectID, project.RestoreCanvasSnapshot{}))(t)
	})
	assertUpdatedAtUnchanged(t, "DeleteCanvasSelection empty", s, projectID, func() {
		empty := must(s.projects.DeleteCanvasSelection(ctx, projectID, nil, nil))(t)
		if len(empty.Nodes) != 0 || len(empty.References) != 0 {
			t.Fatalf("empty selection snapshot = %#v", empty)
		}
	})

	skippable := must(s.projects.CreateCanvasNode(ctx, projectID, "image", 1000, 0))(t)
	skippableAsset := mustImportPNG(t, s, projectID, "skipped-restore.png", 2, 2, 9)
	must(s.nodes.SetNodeContent(ctx, skippable.Node.ID, skippableAsset.ID))(t)
	skippedSnapshot := must(s.projects.DeleteCanvasSelection(ctx, projectID, []string{skippable.Node.ID}, nil))(t)
	deletedAsset := must(s.assets.DeleteProjectAsset(ctx, skippableAsset.ID, nil, true))(t)
	if !deletedAsset.Deleted {
		t.Fatalf("skipped restore asset deletion = %#v", deletedAsset)
	}
	assertUpdatedAtUnchanged(t, "RestoreCanvasNodes skipped", s, projectID, func() {
		if _, err := s.projects.RestoreCanvasNodes(ctx, projectID, skippedSnapshot); !errors.Is(err, node.ErrRestoreMediaDeleted) {
			t.Fatalf("skipped restore err = %v", err)
		}
	})

	nodeCountBeforeRollback := len(must(s.nodes.ListProjectNodeSummaries(ctx, projectID))(t))
	resetProjectUpdatedAt(t, s, projectID)
	mustExec(t, s.store, sqlite.Statement{
		SQL: "CREATE TRIGGER reject_project_touch BEFORE UPDATE ON projects BEGIN SELECT RAISE(ABORT,'touch rejected'); END",
	})
	if _, err := s.projects.CreateCanvasNode(ctx, projectID, "text", 1100, 0); err == nil {
		t.Fatal("CreateCanvasNode succeeded despite rejected touch")
	}
	mustExec(t, s.store, sqlite.Statement{SQL: "DROP TRIGGER reject_project_touch"})
	if got := projectUpdatedAt(t, s, projectID); got != pastProjectUpdatedAt {
		t.Fatalf("rollback updated_at = %d, want %d", got, pastProjectUpdatedAt)
	}
	if got := len(must(s.nodes.ListProjectNodeSummaries(ctx, projectID))(t)); got != nodeCountBeforeRollback {
		t.Fatalf("rollback leaked node: before=%d after=%d", nodeCountBeforeRollback, got)
	}
}

func TestAssembledProjectUpdatedAtNodeEditsConfigReferencesAndUndo(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)
	proj := must(s.projects.CreateProject(ctx, "更新时间-节点"))(t)
	projectID := proj.ID
	provider := createMediaProvider(t, s, "更新时间账号")
	imageAssetA := mustImportPNG(t, s, projectID, "node-a.png", 4, 4, 1)
	imageAssetB := mustImportPNG(t, s, projectID, "node-b.png", 4, 4, 2)
	globalMedia := must(s.libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeGlobal, Name: "节点全局媒体", SourcePath: testkit.WritePNG(t, "", "node-global.png", 4, 4),
	}))(t)
	globalText := must(s.libraries.SaveTextToLibrary(ctx, library.SaveTextToLibraryInput{
		Scope: library.ScopeGlobal, Name: "节点全局文本", TextBody: "全局正文",
	}))(t)
	savedPrompt := seedSavedPromptForUpdatedAt(t, s, projectID, provider.ID, "image-01")

	createNode := func(kind string) project.CanvasNode {
		t.Helper()
		return must(s.projects.CreateCanvasNode(ctx, projectID, kind, 0, 0))(t)
	}

	contentNode := createNode("image")
	assertUpdatedAtAdvances(t, "SetNodeContent", s, projectID, func() {
		must(s.nodes.SetNodeContent(ctx, contentNode.Node.ID, imageAssetA.ID))(t)
	})
	assertUpdatedAtAdvances(t, "RenameNode", s, projectID, func() {
		must(s.nodes.RenameNode(ctx, contentNode.Node.ID, "重命名节点"))(t)
	})

	typeNode := createNode("image")
	assertUpdatedAtAdvances(t, "ChangeNodeType", s, projectID, func() {
		must(s.nodes.ChangeNodeType(ctx, typeNode.Node.ID, "video"))(t)
	})
	unlockedNode := createNode("image")
	assertUpdatedAtUnchanged(t, "ChangeNodeType no-op", s, projectID, func() {
		must(s.nodes.ChangeNodeType(ctx, unlockedNode.Node.ID, "image"))(t)
	})

	textNode := createNode("text")
	assertUpdatedAtAdvances(t, "UpdateTextNodeBody", s, projectID, func() {
		must(s.nodes.UpdateTextNodeBody(ctx, textNode.Node.ID, "正文"))(t)
	})

	fillAssetNode := createNode("image")
	assertUpdatedAtAdvances(t, "FillEmptyNodeFromAsset", s, projectID, func() {
		must(s.nodes.FillEmptyNodeFromAsset(ctx, fillAssetNode.Node.ID, imageAssetA.ID))(t)
	})
	fillLibraryNode := createNode("image")
	assertUpdatedAtAdvances(t, "FillEmptyNodeFromLibraryItem", s, projectID, func() {
		must(s.nodes.FillEmptyNodeFromLibraryItem(ctx, fillLibraryNode.Node.ID, globalMedia.ID))(t)
	})
	fillTextNode := createNode("text")
	assertUpdatedAtAdvances(t, "FillEmptyTextNode", s, projectID, func() {
		must(s.nodes.FillEmptyTextNode(ctx, fillTextNode.Node.ID, "填充正文"))(t)
	})
	fillLibraryTextNode := createNode("text")
	assertUpdatedAtAdvances(t, "FillEmptyTextNodeFromLibraryItem", s, projectID, func() {
		must(s.nodes.FillEmptyTextNodeFromLibraryItem(ctx, fillLibraryTextNode.Node.ID, globalText.ID))(t)
	})

	fillMediaFileNode := createNode("image")
	assertUpdatedAtAdvances(t, "FillEmptyNodeFromMediaFile", s, projectID, func() {
		must(s.nodes.FillEmptyNodeFromMediaFile(ctx, fillMediaFileNode.Node.ID, testkit.WritePNG(t, "", "fill-media.png", 4, 4)))(t)
	})
	fillMediaReaderNode := createNode("image")
	assertUpdatedAtAdvances(t, "FillEmptyNodeFromMediaReader", s, projectID, func() {
		must(s.nodes.FillEmptyNodeFromMediaReader(ctx, fillMediaReaderNode.Node.ID, "fill-reader.png", "image/png", bytes.NewReader(testkit.PNG(4, 4))))(t)
	})
	setMediaFileNode := createNode("image")
	must(s.nodes.SetNodeContent(ctx, setMediaFileNode.Node.ID, imageAssetA.ID))(t)
	assertUpdatedAtAdvances(t, "SetNodeMediaFromFile", s, projectID, func() {
		must(s.nodes.SetNodeMediaFromFile(ctx, setMediaFileNode.Node.ID, testkit.WritePNG(t, "", "set-media.png", 4, 4)))(t)
	})
	assertUpdatedAtAdvances(t, "SetNodeMediaFromReader", s, projectID, func() {
		must(s.nodes.SetNodeMediaFromReader(ctx, setMediaFileNode.Node.ID, "set-reader.png", "image/png", bytes.NewReader(testkit.PNG(4, 4))))(t)
	})

	configNode := createNode("image")
	initialConfig := must(s.nodes.GetNodeConfig(ctx, configNode.Node.ID))(t)
	initialConfig.ProviderID = provider.ID
	initialConfig.ModelID = "image-01"
	initialConfig.InputMode = "text-to-image"
	initialConfig.Prompt = generation.PromptTokensFromText("配置初始")
	assertUpdatedAtAdvances(t, "SaveNodeConfig", s, projectID, func() {
		must(s.nodes.SaveNodeConfig(ctx, configNode.Node.ID, initialConfig))(t)
	})
	promptB := generation.PromptTokensFromText("配置更新")
	assertUpdatedAtAdvances(t, "UpdateNodeConfig", s, projectID, func() {
		must(s.nodes.UpdateNodeConfig(ctx, configNode.Node.ID, node.NodeConfigPatch{Prompt: &promptB}))(t)
	})
	currentConfig := must(s.nodes.GetNodeConfig(ctx, configNode.Node.ID))(t)
	promptC := generation.PromptTokensFromText("提示词编辑")
	assertUpdatedAtAdvances(t, "CommitPromptEdit", s, projectID, func() {
		must(s.nodes.CommitPromptEdit(ctx, configNode.Node.ID, currentConfig.Revision, currentConfig.Prompt, promptC))(t)
	})
	assertUpdatedAtAdvances(t, "SetConfigAsset", s, projectID, func() {
		mustOK(t, s.nodes.SetConfigAsset(ctx, configNode.Node.ID, "reference", imageAssetB.ID))
	})

	applyPromptNode := createNode("image")
	assertUpdatedAtAdvances(t, "ApplySavedPrompt", s, projectID, func() {
		must(s.nodes.ApplySavedPrompt(ctx, applyPromptNode.Node.ID, 0, "[]", savedPrompt.ID))(t)
	})

	configLibNode := createNode("video")
	configLibSaved := saveConfig(t, s, configLibNode.Node.ID, provider.ID, "MiniMax-H3", "video", "first-last-frame", "", nil)
	assertUpdatedAtAdvances(t, "AddConfigLibraryReference", s, projectID, func() {
		must(s.nodes.AddConfigLibraryReference(ctx, configLibNode.Node.ID, configLibSaved.Revision, globalMedia.ID, "first_frame"))(t)
	})

	refSource := createNode("image")
	must(s.nodes.SetNodeContent(ctx, refSource.Node.ID, imageAssetA.ID))(t)
	refTarget := createNode("image")
	assertUpdatedAtAdvances(t, "AddNodeReference", s, projectID, func() {
		mustOK(t, s.nodes.AddNodeReference(ctx, refSource.Node.ID, refTarget.Node.ID))
	})
	assertUpdatedAtAdvances(t, "RemoveNodeReference", s, projectID, func() {
		mustOK(t, s.nodes.RemoveNodeReference(ctx, refSource.Node.ID, refTarget.Node.ID))
	})

	batchSources := []string{createNode("image").Node.ID, createNode("image").Node.ID}
	batchTarget := createNode("image")
	assertUpdatedAtAdvances(t, "AddNodeReferences", s, projectID, func() {
		mustOK(t, s.nodes.AddNodeReferences(ctx, batchSources, batchTarget.Node.ID))
	})
	assertUpdatedAtAdvances(t, "RemoveNodeReferences", s, projectID, func() {
		mustOK(t, s.nodes.RemoveNodeReferences(ctx, batchSources, batchTarget.Node.ID))
	})

	pickerTarget := createNode("video")
	saveConfig(t, s, pickerTarget.Node.ID, provider.ID, "MiniMax-H3", "video", "first-last-frame", "picker", nil)
	pickerSource := createNode("image")
	must(s.nodes.SetNodeContent(ctx, pickerSource.Node.ID, imageAssetA.ID))(t)
	assertUpdatedAtAdvances(t, "AddPickerNodeReference", s, projectID, func() {
		mustOK(t, s.nodes.AddPickerNodeReference(ctx, pickerSource.Node.ID, pickerTarget.Node.ID))
	})

	versionNode := createNode("image")
	versionOutputs := []asset.Asset{
		mustImportPNG(t, s, projectID, "version-1.png", 4, 4, 11),
		mustImportPNG(t, s, projectID, "version-2.png", 4, 4, 12),
		mustImportPNG(t, s, projectID, "version-3.png", 4, 4, 13),
	}
	for index, output := range versionOutputs {
		versionID := fmt.Sprintf("version-%d", index+1)
		mustExec(t, s.store, sqlite.Statement{
			SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at)
				VALUES(?,?,?,NULL,?,?,1)`,
			Args: []any{versionID, projectID, versionNode.Node.ID, index + 1, output.ID},
		})
		mustOK(t, s.assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
			AssetID: output.ID, ProjectID: projectID, ProviderID: provider.ID, ModelID: "image-01",
			InputMode: "text-to-image", Prompt: asset.ArchivedPromptTokensFromText(fmt.Sprintf("版本提示词 %d", index+1)),
			ParamsJSON: "{}",
		}))
	}
	assertUpdatedAtAdvances(t, "SelectNodeVersion", s, projectID, func() {
		must(s.nodes.SelectNodeVersion(ctx, versionNode.Node.ID, "version-1"))(t)
	})
	assertUpdatedAtAdvances(t, "SelectNodeVersionWithConfig no-config", s, projectID, func() {
		must(s.nodes.SelectNodeVersionWithConfig(ctx, versionNode.Node.ID, "version-2", false, 0, ""))(t)
	})
	assertUpdatedAtAdvances(t, "ApplyVersionConfig", s, projectID, func() {
		must(s.nodes.ApplyVersionConfig(ctx, versionNode.Node.ID, "version-1", 0, "[]", ""))(t)
	})
	appliedConfig := must(s.nodes.GetNodeConfig(ctx, versionNode.Node.ID))(t)
	assertUpdatedAtAdvances(t, "SelectNodeVersionWithConfig with-config", s, projectID, func() {
		must(s.nodes.SelectNodeVersionWithConfig(ctx, versionNode.Node.ID, "version-3", true, int64(appliedConfig.Revision), "[]"))(t)
	})
	assertUpdatedAtAdvances(t, "DeleteGenerationVersion", s, projectID, func() {
		must(s.nodes.DeleteGenerationVersion(ctx, versionNode.Node.ID, "version-1"))(t)
	})

	deleteNode := createNode("text")
	assertUpdatedAtAdvances(t, "DeleteNode", s, projectID, func() {
		mustOK(t, s.nodes.DeleteNode(ctx, deleteNode.Node.ID))
	})

	moveNode := createNode("image")
	mustOK(t, s.undo.UpdateNodePositions(ctx, projectID, []project.Position{
		{ID: moveNode.Node.ID, X: 50, Y: 60, ZIndex: moveNode.ZIndex},
	}))
	resetProjectUpdatedAt(t, s, projectID)
	undoResult := must(s.undo.Undo(ctx, projectID))(t)
	if !undoResult.Applied || undoResult.Kind != undo.KindMoveNodes {
		t.Fatalf("applied undo = %#v", undoResult)
	}
	if got := projectUpdatedAt(t, s, projectID); got <= pastProjectUpdatedAt {
		t.Fatalf("applied undo updated_at = %d, want > %d", got, pastProjectUpdatedAt)
	}

	skipContentNode := createNode("image")
	must(s.undo.FillEmptyNodeFromAsset(ctx, skipContentNode.Node.ID, imageAssetA.ID))(t)
	must(s.nodes.SetNodeContent(ctx, skipContentNode.Node.ID, imageAssetB.ID))(t)
	assertUpdatedAtUnchanged(t, "skipped content undo", s, projectID, func() {
		result := must(s.undo.Undo(ctx, projectID))(t)
		if result.Applied || result.NoticeCode != undo.NoticeContentChangedSkipped {
			t.Fatalf("skipped content undo = %#v", result)
		}
	})

	skipConfigNode := createNode("image")
	configForUndo := must(s.nodes.GetNodeConfig(ctx, skipConfigNode.Node.ID))(t)
	configForUndo.Prompt = generation.PromptTokensFromText("撤销前提示词")
	must(s.undo.SaveNodeConfig(ctx, skipConfigNode.Node.ID, configForUndo))(t)
	externalConfig := must(s.nodes.GetNodeConfig(ctx, skipConfigNode.Node.ID))(t)
	externalConfig.Prompt = generation.PromptTokensFromText("外部已修改")
	must(s.nodes.SaveNodeConfig(ctx, skipConfigNode.Node.ID, externalConfig))(t)
	assertUpdatedAtUnchanged(t, "skipped prompt undo", s, projectID, func() {
		result := must(s.undo.Undo(ctx, projectID))(t)
		if result.Applied || result.NoticeCode != undo.NoticePromptEditedSkipped {
			t.Fatalf("skipped prompt undo = %#v", result)
		}
	})
}
