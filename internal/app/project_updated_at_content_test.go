package app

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

func projectUpdatedAt(t *testing.T, s *Services, projectID string) int64 {
	t.Helper()
	return must(s.Projects.GetProject(context.Background(), projectID))(t).UpdatedAt
}

func resetProjectUpdatedAt(t *testing.T, s *Services, projectID string) {
	t.Helper()
	mustExec(t, s.Store, sqlite.Statement{
		SQL:  "UPDATE projects SET updated_at=? WHERE id=?",
		Args: []any{pastProjectUpdatedAt, projectID},
	})
}

func assertUpdatedAtAdvances(t *testing.T, label string, s *Services, projectID string, edit func()) {
	t.Helper()
	resetProjectUpdatedAt(t, s, projectID)
	edit()
	if got := projectUpdatedAt(t, s, projectID); got <= pastProjectUpdatedAt {
		t.Fatalf("%s: updated_at = %d, want > %d", label, got, pastProjectUpdatedAt)
	}
}

func assertUpdatedAtUnchanged(t *testing.T, label string, s *Services, projectID string, action func()) {
	t.Helper()
	resetProjectUpdatedAt(t, s, projectID)
	action()
	if got := projectUpdatedAt(t, s, projectID); got != pastProjectUpdatedAt {
		t.Fatalf("%s: updated_at = %d, want unchanged %d", label, got, pastProjectUpdatedAt)
	}
}

func seedUpdatedAtPromptSource(t *testing.T, s *Services, projectID, providerID, modelID, name string, shade uint8) (asset.Asset, string) {
	t.Helper()
	ctx := context.Background()
	output := mustImportPNG(t, s, projectID, name+".png", 4, 4, shade)
	sourceNode := must(s.Projects.CreateCanvasNode(ctx, projectID, "image", 0, 0))(t)
	must(s.Nodes.SetNodeContent(ctx, sourceNode.Node.ID, output.ID))(t)
	mustOK(t, s.Assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID: output.ID, ProjectID: projectID, ProviderID: providerID, ModelID: modelID,
		InputMode: "text-to-image", Prompt: asset.ArchivedPromptTokensFromText("保存提示词"), ParamsJSON: "{}",
	}))
	return output, sourceNode.Node.ID
}

func TestAssembledProjectUpdatedAtCanvasMutations(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)
	projectID := must(s.Projects.CreateProject(ctx, "更新时间-画布"))(t).ID
	imageAsset := mustImportPNG(t, s, projectID, "source.png", 4, 4, 3)
	globalMedia := must(s.Libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeGlobal, Name: "全局媒体", SourcePath: testkit.WritePNG(t, "", "global-media.png", 4, 4),
	}))(t)
	globalText := must(s.Libraries.SaveTextToLibrary(ctx, library.SaveTextToLibraryInput{
		Scope: library.ScopeGlobal, Name: "全局文本", TextBody: "全局正文",
	}))(t)
	promptOut, promptNodeID := seedUpdatedAtPromptSource(t, s, projectID, "", "model", "saved-prompt-output", 7)
	savedPrompt := must(s.Libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: projectID, SourceNodeID: promptNodeID,
		SourceAssetID: promptOut.ID, Name: "项目配方", NodeKind: "image",
	}))(t)

	for _, tc := range []struct {
		label string
		edit  func()
	}{
		{"CreateCanvasNode", func() { must(s.Projects.CreateCanvasNode(ctx, projectID, "text", 0, 0))(t) }},
		{"CreateCanvasNodeFromAsset", func() { must(s.Projects.CreateCanvasNodeFromAsset(ctx, projectID, imageAsset.ID, 100, 0))(t) }},
		{"CreateCanvasNodeFromLibraryItem", func() {
			must(s.Projects.CreateCanvasNodeFromLibraryItem(ctx, projectID, globalMedia.ID, 200, 0))(t)
		}},
		{"CreateCanvasNodeFromLibraryTextItem", func() {
			must(s.Projects.CreateCanvasNodeFromLibraryTextItem(ctx, projectID, globalText.ID, 300, 0))(t)
		}},
		{"CreateCanvasNodeWithText", func() { must(s.Projects.CreateCanvasNodeWithText(ctx, projectID, "正文", 400, 0))(t) }},
		{"CreateCanvasNodeFromMediaFile", func() {
			must(s.Projects.CreateCanvasNodeFromMediaFile(ctx, projectID, testkit.WritePNG(t, "", "from-file.png", 4, 4), 500, 0))(t)
		}},
		{"CreateCanvasNodeFromMediaReader", func() {
			must(s.Projects.CreateCanvasNodeFromMediaReader(ctx, projectID, "from-reader.png", "image/png", bytes.NewReader(testkit.PNG(4, 4)), 600, 0))(t)
		}},
		{"CreateCanvasNodeFromSavedPrompt", func() {
			must(s.Projects.CreateCanvasNodeFromSavedPrompt(ctx, projectID, savedPrompt.ID, 700, 0))(t)
		}},
	} {
		assertUpdatedAtAdvances(t, tc.label, s, projectID, tc.edit)
	}

	movingA := must(s.Projects.CreateCanvasNode(ctx, projectID, "image", 800, 0))(t)
	movingB := must(s.Projects.CreateCanvasNode(ctx, projectID, "image", 900, 0))(t)
	assertUpdatedAtAdvances(t, "UpdateNodePositions", s, projectID, func() {
		mustOK(t, s.Projects.UpdateNodePositions(ctx, projectID, []project.Position{
			{ID: movingA.Node.ID, X: 810, Y: 10, ZIndex: movingA.ZIndex},
			{ID: movingB.Node.ID, X: 910, Y: 20, ZIndex: movingB.ZIndex},
		}))
	})
	currentPositions := must(s.Projects.GetCanvasPositions(ctx, projectID, []string{movingA.Node.ID, movingB.Node.ID}))(t)
	noEventRec := testkit.NewChangeRecorder(t, s.Changes)
	assertUpdatedAtUnchanged(t, "UpdateNodePositions no-op", s, projectID, func() {
		mustOK(t, s.Projects.UpdateNodePositions(ctx, projectID, currentPositions))
	})
	assertUpdatedAtUnchanged(t, "UpdateNodePositions empty", s, projectID, func() {
		mustOK(t, s.Projects.UpdateNodePositions(ctx, projectID, nil))
	})
	assertUpdatedAtUnchanged(t, "UpdateNodePositions unknown", s, projectID, func() {
		mustOK(t, s.Projects.UpdateNodePositions(ctx, projectID, []project.Position{{ID: "missing-node", X: 1, Y: 1, ZIndex: 1}}))
	})
	if events := noEventRec.Snapshot(); len(events) != 0 {
		t.Fatalf("no-op position events = %#v", events)
	}
	partialPosition := currentPositions[0]
	partialPosition.X += 25
	assertUpdatedAtAdvances(t, "UpdateNodePositions partial", s, projectID, func() {
		mustOK(t, s.Projects.UpdateNodePositions(ctx, projectID, []project.Position{partialPosition, currentPositions[1]}))
	})
	if events := noEventRec.Snapshot(); len(events) != 1 ||
		events[0].Resource != platform.CanvasLayoutResource || events[0].ID != projectID ||
		events[0].Layout == nil || len(events[0].Layout.NodeIDs) != 1 ||
		events[0].Layout.NodeIDs[0] != partialPosition.ID {
		t.Fatalf("partial position events = %#v", events)
	}
	partialPosition.X -= 25
	mustOK(t, s.Projects.UpdateNodePositions(ctx, projectID, []project.Position{partialPosition}))

	var deletedSnapshot project.RestoreCanvasSnapshot
	assertUpdatedAtAdvances(t, "DeleteCanvasSelection", s, projectID, func() {
		deletedSnapshot = must(s.Projects.DeleteCanvasSelection(ctx, projectID, []string{movingA.Node.ID}, nil))(t)
	})
	assertUpdatedAtAdvances(t, "RestoreCanvasNodes", s, projectID, func() {
		must(s.Projects.RestoreCanvasNodes(ctx, projectID, deletedSnapshot))(t)
	})
	assertUpdatedAtUnchanged(t, "RestoreCanvasNodes empty", s, projectID, func() {
		must(s.Projects.RestoreCanvasNodes(ctx, projectID, project.RestoreCanvasSnapshot{}))(t)
	})
	assertUpdatedAtUnchanged(t, "DeleteCanvasSelection empty", s, projectID, func() {
		empty := must(s.Projects.DeleteCanvasSelection(ctx, projectID, nil, nil))(t)
		if len(empty.Nodes) != 0 || len(empty.References) != 0 {
			t.Fatalf("empty selection snapshot = %#v", empty)
		}
	})

	skippable := must(s.Projects.CreateCanvasNode(ctx, projectID, "image", 1000, 0))(t)
	skippableAsset := mustImportPNG(t, s, projectID, "skipped-restore.png", 2, 2, 9)
	must(s.Nodes.SetNodeContent(ctx, skippable.Node.ID, skippableAsset.ID))(t)
	skippedSnapshot := must(s.Projects.DeleteCanvasSelection(ctx, projectID, []string{skippable.Node.ID}, nil))(t)
	if deletedAsset := must(s.Assets.DeleteProjectAsset(ctx, skippableAsset.ID, nil, true))(t); !deletedAsset.Deleted {
		t.Fatalf("skipped restore asset deletion = %#v", deletedAsset)
	}
	assertUpdatedAtUnchanged(t, "RestoreCanvasNodes skipped", s, projectID, func() {
		if _, err := s.Projects.RestoreCanvasNodes(ctx, projectID, skippedSnapshot); !errors.Is(err, node.ErrRestoreMediaDeleted) {
			t.Fatalf("skipped restore err = %v", err)
		}
	})

	nodeCountBeforeRollback := len(must(s.Nodes.ListProjectNodeSummaries(ctx, projectID))(t))
	resetProjectUpdatedAt(t, s, projectID)
	mustExec(t, s.Store, sqlite.Statement{
		SQL: "CREATE TRIGGER reject_project_touch BEFORE UPDATE ON projects BEGIN SELECT RAISE(ABORT,'touch rejected'); END",
	})
	if _, err := s.Projects.CreateCanvasNode(ctx, projectID, "text", 1100, 0); err == nil {
		t.Fatal("CreateCanvasNode succeeded despite rejected touch")
	}
	mustExec(t, s.Store, sqlite.Statement{SQL: "DROP TRIGGER reject_project_touch"})
	if got := projectUpdatedAt(t, s, projectID); got != pastProjectUpdatedAt {
		t.Fatalf("rollback updated_at = %d, want %d", got, pastProjectUpdatedAt)
	}
	if got := len(must(s.Nodes.ListProjectNodeSummaries(ctx, projectID))(t)); got != nodeCountBeforeRollback {
		t.Fatalf("rollback leaked node: before=%d after=%d", nodeCountBeforeRollback, got)
	}
}

func TestAssembledProjectUpdatedAtNodeEditsConfigReferencesAndUndo(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)
	projectID := must(s.Projects.CreateProject(ctx, "更新时间-节点"))(t).ID
	provider := createMediaProvider(t, s, "更新时间账号")
	imageAssetA := mustImportPNG(t, s, projectID, "node-a.png", 4, 4, 1)
	imageAssetB := mustImportPNG(t, s, projectID, "node-b.png", 4, 4, 2)
	globalMedia := must(s.Libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeGlobal, Name: "节点全局媒体", SourcePath: testkit.WritePNG(t, "", "node-global.png", 4, 4),
	}))(t)
	globalText := must(s.Libraries.SaveTextToLibrary(ctx, library.SaveTextToLibraryInput{
		Scope: library.ScopeGlobal, Name: "节点全局文本", TextBody: "全局正文",
	}))(t)
	promptOut, promptNodeID := seedUpdatedAtPromptSource(t, s, projectID, provider.ID, "image-01", "node-prompt-output", 8)
	savedPrompt := must(s.Libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: projectID, SourceNodeID: promptNodeID,
		SourceAssetID: promptOut.ID, Name: "节点配方", NodeKind: "image",
	}))(t)
	createNode := func(kind string) project.CanvasNode {
		t.Helper()
		return must(s.Projects.CreateCanvasNode(ctx, projectID, kind, 0, 0))(t)
	}

	contentNode := createNode("image")
	assertUpdatedAtAdvances(t, "SetNodeContent", s, projectID, func() { must(s.Nodes.SetNodeContent(ctx, contentNode.Node.ID, imageAssetA.ID))(t) })
	assertUpdatedAtAdvances(t, "RenameNode", s, projectID, func() { must(s.Nodes.RenameNode(ctx, contentNode.Node.ID, "重命名节点"))(t) })

	typeNode, unlockedNode := createNode("image"), createNode("image")
	assertUpdatedAtAdvances(t, "ChangeNodeType", s, projectID, func() { must(s.Nodes.ChangeNodeType(ctx, typeNode.Node.ID, "video"))(t) })
	assertUpdatedAtUnchanged(t, "ChangeNodeType no-op", s, projectID, func() { must(s.Nodes.ChangeNodeType(ctx, unlockedNode.Node.ID, "image"))(t) })

	textNode := createNode("text")
	assertUpdatedAtAdvances(t, "UpdateTextNodeBody", s, projectID, func() { must(s.Nodes.UpdateTextNodeBody(ctx, textNode.Node.ID, "正文"))(t) })

	for _, tc := range []struct {
		label string
		edit  func()
	}{
		{"FillEmptyNodeFromAsset", func() { must(s.Nodes.FillEmptyNodeFromAsset(ctx, createNode("image").Node.ID, imageAssetA.ID))(t) }},
		{"FillEmptyNodeFromLibraryItem", func() {
			must(s.Nodes.FillEmptyNodeFromLibraryItem(ctx, createNode("image").Node.ID, globalMedia.ID))(t)
		}},
		{"FillEmptyTextNode", func() { must(s.Nodes.FillEmptyTextNode(ctx, createNode("text").Node.ID, "填充正文"))(t) }},
		{"FillEmptyTextNodeFromLibraryItem", func() {
			must(s.Nodes.FillEmptyTextNodeFromLibraryItem(ctx, createNode("text").Node.ID, globalText.ID))(t)
		}},
		{"FillEmptyNodeFromMediaFile", func() {
			must(s.Nodes.FillEmptyNodeFromMediaFile(ctx, createNode("image").Node.ID, testkit.WritePNG(t, "", "fill-media.png", 4, 4)))(t)
		}},
		{"FillEmptyNodeFromMediaReader", func() {
			must(s.Nodes.FillEmptyNodeFromMediaReader(ctx, createNode("image").Node.ID, "fill-reader.png", "image/png", bytes.NewReader(testkit.PNG(4, 4))))(t)
		}},
	} {
		assertUpdatedAtAdvances(t, tc.label, s, projectID, tc.edit)
	}

	setMediaNode := createNode("image")
	must(s.Nodes.SetNodeContent(ctx, setMediaNode.Node.ID, imageAssetA.ID))(t)
	assertUpdatedAtAdvances(t, "SetNodeMediaFromFile", s, projectID, func() {
		must(s.Nodes.SetNodeMediaFromFile(ctx, setMediaNode.Node.ID, testkit.WritePNG(t, "", "set-media.png", 4, 4)))(t)
	})
	assertUpdatedAtAdvances(t, "SetNodeMediaFromReader", s, projectID, func() {
		must(s.Nodes.SetNodeMediaFromReader(ctx, setMediaNode.Node.ID, "set-reader.png", "image/png", bytes.NewReader(testkit.PNG(4, 4))))(t)
	})

	configNode := createNode("image")
	initialConfig := must(s.Nodes.GetNodeConfig(ctx, configNode.Node.ID))(t)
	initialConfig.ProviderID, initialConfig.ModelID, initialConfig.InputMode = provider.ID, "image-01", "text-to-image"
	initialConfig.Prompt = generation.PromptTokensFromText("配置初始")
	assertUpdatedAtAdvances(t, "SaveNodeConfig", s, projectID, func() { must(s.Nodes.SaveNodeConfig(ctx, configNode.Node.ID, initialConfig))(t) })
	promptB := generation.PromptTokensFromText("配置更新")
	assertUpdatedAtAdvances(t, "UpdateNodeConfig", s, projectID, func() {
		must(s.Nodes.UpdateNodeConfig(ctx, configNode.Node.ID, node.NodeConfigPatch{Prompt: &promptB}))(t)
	})
	currentConfig := must(s.Nodes.GetNodeConfig(ctx, configNode.Node.ID))(t)
	assertUpdatedAtAdvances(t, "CommitPromptEdit", s, projectID, func() {
		must(s.Nodes.CommitPromptEdit(ctx, configNode.Node.ID, currentConfig.Revision, currentConfig.Prompt, generation.PromptTokensFromText("提示词编辑")))(t)
	})
	assertUpdatedAtAdvances(t, "SetConfigAsset", s, projectID, func() { mustOK(t, s.Nodes.SetConfigAsset(ctx, configNode.Node.ID, "reference", imageAssetB.ID)) })
	assertUpdatedAtAdvances(t, "ApplySavedPrompt", s, projectID, func() {
		must(s.Nodes.ApplySavedPrompt(ctx, createNode("image").Node.ID, 0, "[]", savedPrompt.ID))(t)
	})

	configLibNode := createNode("video")
	configLibSaved := saveConfig(t, s, configLibNode.Node.ID, provider.ID, "MiniMax-H3", "video", "first-last-frame", "", nil)
	assertUpdatedAtAdvances(t, "AddConfigLibraryReference", s, projectID, func() {
		must(s.Nodes.AddConfigLibraryReference(ctx, configLibNode.Node.ID, configLibSaved.Revision, globalMedia.ID, "first_frame"))(t)
	})

	refSource, refTarget := createNode("image"), createNode("image")
	must(s.Nodes.SetNodeContent(ctx, refSource.Node.ID, imageAssetA.ID))(t)
	assertUpdatedAtAdvances(t, "AddNodeReference", s, projectID, func() { mustOK(t, s.Nodes.AddNodeReference(ctx, refSource.Node.ID, refTarget.Node.ID)) })
	assertUpdatedAtAdvances(t, "RemoveNodeReference", s, projectID, func() { mustOK(t, s.Nodes.RemoveNodeReference(ctx, refSource.Node.ID, refTarget.Node.ID)) })

	batchSources, batchTarget := []string{createNode("image").Node.ID, createNode("image").Node.ID}, createNode("image")
	assertUpdatedAtAdvances(t, "AddNodeReferences", s, projectID, func() { mustOK(t, s.Nodes.AddNodeReferences(ctx, batchSources, batchTarget.Node.ID)) })
	assertUpdatedAtAdvances(t, "RemoveNodeReferences", s, projectID, func() { mustOK(t, s.Nodes.RemoveNodeReferences(ctx, batchSources, batchTarget.Node.ID)) })

	pickerTarget, pickerSource := createNode("video"), createNode("image")
	saveConfig(t, s, pickerTarget.Node.ID, provider.ID, "MiniMax-H3", "video", "first-last-frame", "picker", nil)
	must(s.Nodes.SetNodeContent(ctx, pickerSource.Node.ID, imageAssetA.ID))(t)
	assertUpdatedAtAdvances(t, "AddPickerNodeReference", s, projectID, func() {
		must(s.Nodes.AddPickerNodeReference(ctx, pickerSource.Node.ID, pickerTarget.Node.ID))(t)
	})

	versionNode := createNode("image")
	for index := 1; index <= 3; index++ {
		output := mustImportPNG(t, s, projectID, fmt.Sprintf("version-%d.png", index), 4, 4, uint8(10+index))
		mustExec(t, s.Store, sqlite.Statement{
			SQL:  `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at) VALUES(?,?,?,NULL,?,?,1)`,
			Args: []any{fmt.Sprintf("version-%d", index), projectID, versionNode.Node.ID, index, output.ID},
		})
		mustOK(t, s.Assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
			AssetID: output.ID, ProjectID: projectID, ProviderID: provider.ID, ModelID: "image-01",
			InputMode: "text-to-image", Prompt: asset.ArchivedPromptTokensFromText(fmt.Sprintf("版本提示词 %d", index)), ParamsJSON: "{}",
		}))
	}
	assertUpdatedAtAdvances(t, "SelectNodeVersion", s, projectID, func() { must(s.Nodes.SelectNodeVersion(ctx, versionNode.Node.ID, "version-1"))(t) })
	assertUpdatedAtAdvances(t, "SelectNodeVersionWithConfig no-config", s, projectID, func() {
		must(s.Nodes.SelectNodeVersionWithConfig(ctx, versionNode.Node.ID, "version-2", false, 0, ""))(t)
	})
	assertUpdatedAtAdvances(t, "ApplyVersionConfig", s, projectID, func() { must(s.Nodes.ApplyVersionConfig(ctx, versionNode.Node.ID, "version-1", 0, "[]", ""))(t) })
	appliedConfig := must(s.Nodes.GetNodeConfig(ctx, versionNode.Node.ID))(t)
	assertUpdatedAtAdvances(t, "SelectNodeVersionWithConfig with-config", s, projectID, func() {
		must(s.Nodes.SelectNodeVersionWithConfig(ctx, versionNode.Node.ID, "version-3", true, int64(appliedConfig.Revision), "[]"))(t)
	})
	assertUpdatedAtAdvances(t, "DeleteGenerationVersion", s, projectID, func() { must(s.Nodes.DeleteGenerationVersion(ctx, versionNode.Node.ID, "version-1"))(t) })
	assertUpdatedAtAdvances(t, "DeleteNode", s, projectID, func() { mustOK(t, s.Nodes.DeleteNode(ctx, createNode("text").Node.ID)) })

	moveNode := createNode("image")
	mustOK(t, s.Undo.UpdateNodePositions(ctx, projectID, []project.Position{{ID: moveNode.Node.ID, X: 50, Y: 60, ZIndex: moveNode.ZIndex}}))
	assertUpdatedAtAdvances(t, "applied move undo", s, projectID, func() {
		if res := must(s.Undo.Undo(ctx, projectID))(t); !res.Applied || res.Kind != undo.KindMoveNodes {
			t.Fatalf("applied undo = %#v", res)
		}
	})
	assertUpdatedAtAdvances(t, "applied move redo", s, projectID, func() {
		if res := must(s.Undo.Redo(ctx, projectID))(t); !res.Applied || res.Kind != undo.KindMoveNodes {
			t.Fatalf("applied redo = %#v", res)
		}
	})

	textRedoNode := must(s.Projects.CreateCanvasNode(ctx, projectID, "text", 0, 0))(t)
	must(s.Undo.UpdateTextNodeBody(ctx, textRedoNode.Node.ID, "初稿"))(t)
	must(s.Undo.UpdateTextNodeBody(ctx, textRedoNode.Node.ID, "二稿"))(t)
	assertUpdatedAtAdvances(t, "applied text_body undo", s, projectID, func() {
		if res := must(s.Undo.Undo(ctx, projectID))(t); !res.Applied || res.Kind != undo.KindTextBody {
			t.Fatalf("applied text_body undo = %#v", res)
		}
	})
	assertUpdatedAtAdvances(t, "applied text_body redo", s, projectID, func() {
		if res := must(s.Undo.Redo(ctx, projectID))(t); !res.Applied || res.Kind != undo.KindTextBody {
			t.Fatalf("applied text_body redo = %#v", res)
		}
	})
	if res := must(s.Undo.Undo(ctx, projectID))(t); !res.Applied || res.Kind != undo.KindTextBody {
		t.Fatalf("undo text_body before drifted redo = %#v", res)
	}
	must(s.Nodes.UpdateTextNodeBody(ctx, textRedoNode.Node.ID, "外部新正文"))(t)
	assertUpdatedAtUnchanged(t, "skipped text_body redo", s, projectID, func() {
		if res := must(s.Undo.Redo(ctx, projectID))(t); res.Applied || res.Kind != undo.KindTextBody ||
			res.NoticeCode != undo.NoticeTextChangedSkipped {
			t.Fatalf("skipped text_body redo = %#v", res)
		}
	})

	skipMoveNode := createNode("image")
	mustOK(t, s.Undo.UpdateNodePositions(ctx, projectID, []project.Position{{ID: skipMoveNode.Node.ID, X: 20, Y: 30, ZIndex: skipMoveNode.ZIndex}}))
	if res := must(s.Undo.Undo(ctx, projectID))(t); !res.Applied || res.Kind != undo.KindMoveNodes {
		t.Fatalf("move undo before skipped redo = %#v", res)
	}
	mustOK(t, s.Projects.DeleteCanvasNodes(ctx, projectID, []string{skipMoveNode.Node.ID}))
	assertUpdatedAtUnchanged(t, "skipped move redo", s, projectID, func() {
		if res := must(s.Undo.Redo(ctx, projectID))(t); res.Applied || res.NoticeCode != undo.NoticeTargetsUnavailableSkipped {
			t.Fatalf("skipped move redo = %#v", res)
		}
	})

	skipContentNode := createNode("image")
	must(s.Undo.FillEmptyNodeFromAsset(ctx, skipContentNode.Node.ID, imageAssetA.ID))(t)
	must(s.Nodes.SetNodeContent(ctx, skipContentNode.Node.ID, imageAssetB.ID))(t)
	assertUpdatedAtUnchanged(t, "skipped content undo", s, projectID, func() {
		if res := must(s.Undo.Undo(ctx, projectID))(t); res.Applied || res.NoticeCode != undo.NoticeContentChangedSkipped {
			t.Fatalf("skipped content undo = %#v", res)
		}
	})

	skipConfigNode := createNode("image")
	configForUndo := must(s.Nodes.GetNodeConfig(ctx, skipConfigNode.Node.ID))(t)
	configForUndo.Prompt = generation.PromptTokensFromText("撤销前提示词")
	must(s.Undo.SaveNodeConfig(ctx, skipConfigNode.Node.ID, configForUndo))(t)
	externalConfig := must(s.Nodes.GetNodeConfig(ctx, skipConfigNode.Node.ID))(t)
	externalConfig.Prompt = generation.PromptTokensFromText("外部已修改")
	must(s.Nodes.SaveNodeConfig(ctx, skipConfigNode.Node.ID, externalConfig))(t)
	assertUpdatedAtUnchanged(t, "skipped prompt undo", s, projectID, func() {
		if res := must(s.Undo.Undo(ctx, projectID))(t); res.Applied || res.NoticeCode != undo.NoticePromptEditedSkipped {
			t.Fatalf("skipped prompt undo = %#v", res)
		}
	})
}

func TestAssembledProjectUpdatedAtReadyAssetsAndPendingUploads(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)
	projectID := must(s.Projects.CreateProject(ctx, "更新时间-素材"))(t).ID

	assertUpdatedAtAdvances(t, "ImportImageFile", s, projectID, func() {
		must(s.Assets.ImportImageFile(ctx, projectID, testkit.WritePNG(t, "", "asset-image.png", 4, 4)))(t)
	})
	assertUpdatedAtAdvances(t, "ImportMediaFile", s, projectID, func() {
		must(s.Assets.ImportMediaFile(ctx, projectID, testkit.WritePNG(t, "", "asset-media.png", 4, 4)))(t)
	})
	assertUpdatedAtAdvances(t, "CreateText", s, projectID, func() {
		must(s.Assets.CreateText(ctx, projectID, "文本素材"))(t)
	})

	textNode := must(s.Projects.CreateCanvasNode(ctx, projectID, "text", 0, 0))(t)
	textAssetID := must(s.Nodes.UpdateTextNodeBody(ctx, textNode.Node.ID, "初稿"))(t).CurrentAssetID
	assertUpdatedAtAdvances(t, "EditText exclusive", s, projectID, func() {
		must(s.Assets.EditText(ctx, textAssetID, textNode.Node.ID, "修订正文"))(t)
	})
	standaloneText := must(s.Assets.CreateText(ctx, projectID, "独立初稿"))(t)
	assertUpdatedAtAdvances(t, "EditText copy-on-write", s, projectID, func() {
		if edited := must(s.Assets.EditText(ctx, standaloneText.ID, "unrelated-node", "独立修订"))(t); edited.ID == standaloneText.ID {
			t.Fatalf("copy-on-write edit reused %s", edited.ID)
		}
	})

	existing := mustImportPNG(t, s, projectID, "existing-reuse.png", 4, 4, 5)
	assertUpdatedAtUnchanged(t, "ReuseBlobInProject existing", s, projectID, func() {
		if reused := must(s.Assets.ReuseBlobInProject(ctx, projectID, existing.BlobID, "重复复用"))(t); reused.ID != existing.ID {
			t.Fatalf("reused asset = %s, want %s", reused.ID, existing.ID)
		}
	})
	reuseProjectID := must(s.Projects.CreateProject(ctx, "更新时间-复用"))(t).ID
	assertUpdatedAtAdvances(t, "ReuseBlobInProject created", s, reuseProjectID, func() {
		if reused := must(s.Assets.ReuseBlobInProject(ctx, reuseProjectID, existing.BlobID, "跨项目复用"))(t); reused.ProjectID != reuseProjectID {
			t.Fatalf("reused asset project = %s, want %s", reused.ProjectID, reuseProjectID)
		}
	})

	pending := must(s.Assets.BeginPendingUpload(ctx, projectID, "image", "pending.png"))(t)
	assertUpdatedAtAdvances(t, "CompletePendingUpload", s, projectID, func() {
		if ready := must(s.Assets.CompletePendingUpload(ctx, pending.ID, "completed.png", "image/png", bytes.NewReader(testkit.PNG(4, 4))))(t); ready.Status != asset.StatusReady {
			t.Fatalf("completed pending asset = %#v", ready)
		}
	})

	failedPending := must(s.Assets.BeginPendingUpload(ctx, projectID, "image", "fail.png"))(t)
	assertUpdatedAtUnchanged(t, "FailPendingUpload", s, projectID, func() {
		if failed := must(s.Assets.FailPendingUpload(ctx, failedPending.ID))(t); failed.Status != asset.StatusFailed {
			t.Fatalf("failed pending asset = %#v", failed)
		}
	})
	assertUpdatedAtUnchanged(t, "CleanupFailedUpload", s, projectID, func() { mustOK(t, s.Assets.CleanupFailedUpload(ctx, failedPending.ID)) })

	invalidPending := must(s.Assets.BeginPendingUpload(ctx, projectID, "image", "invalid.png"))(t)
	assertUpdatedAtUnchanged(t, "CompletePendingUpload invalid", s, projectID, func() {
		if _, err := s.Assets.CompletePendingUpload(ctx, invalidPending.ID, "invalid.png", "image/png", bytes.NewReader([]byte("not an image"))); err == nil {
			t.Fatal("invalid pending upload succeeded")
		}
	})
	assertUpdatedAtUnchanged(t, "DeleteProjectAsset pending", s, projectID, func() {
		if result := must(s.Assets.DeleteProjectAsset(ctx, invalidPending.ID, nil, true))(t); !result.Deleted {
			t.Fatalf("pending asset deletion = %#v", result)
		}
	})

	deletable := mustImportPNG(t, s, projectID, "deletable.png", 4, 4, 6)
	assertUpdatedAtAdvances(t, "DeleteProjectAsset ready", s, projectID, func() {
		if result := must(s.Assets.DeleteProjectAsset(ctx, deletable.ID, nil, false))(t); !result.Deleted {
			t.Fatalf("delete ready asset = %#v", result)
		}
	})
	deletableViaWrapper := mustImportPNG(t, s, projectID, "deletable-wrapper.png", 4, 4, 7)
	assertUpdatedAtAdvances(t, "DeleteAsset ready", s, projectID, func() { mustOK(t, s.Assets.DeleteAsset(ctx, deletableViaWrapper.ID)) })
}

func TestAssembledProjectUpdatedAtLibraryProjectScopeAndGlobalIsolation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)
	projectID := must(s.Projects.CreateProject(ctx, "更新时间-资源库"))(t).ID
	otherProjectID := must(s.Projects.CreateProject(ctx, "更新时间-资源库其他"))(t).ID
	sourceAsset, sourceNodeID := seedUpdatedAtPromptSource(t, s, projectID, "provider", "model", "library-source", 20)
	globalSourceAsset, globalSourceNodeID := seedUpdatedAtPromptSource(t, s, otherProjectID, "provider", "model", "library-global-source", 21)

	for _, tc := range []struct {
		name      string
		scope     string
		scopePID  string
		promptSrc asset.Asset
		promptNID string
		check     func(*testing.T, string, *Services, string, func())
	}{
		{"project", library.ScopeProject, projectID, sourceAsset, sourceNodeID, assertUpdatedAtAdvances},
		{"global", library.ScopeGlobal, "", globalSourceAsset, globalSourceNodeID, assertUpdatedAtUnchanged},
	} {
		parent := must(s.Libraries.CreateFolder(ctx, library.CreateFolderInput{Scope: tc.scope, ProjectID: tc.scopePID, Name: tc.name + "-父目录"}))(t)
		var folder library.Folder
		tc.check(t, "CreateFolder "+tc.name, s, projectID, func() {
			folder = must(s.Libraries.CreateFolder(ctx, library.CreateFolderInput{Scope: tc.scope, ProjectID: tc.scopePID, Name: tc.name + "-目录"}))(t)
		})
		tc.check(t, "RenameFolder "+tc.name, s, projectID, func() { must(s.Libraries.RenameFolder(ctx, folder.ID, tc.name+"-改名"))(t) })
		tc.check(t, "MoveFolder "+tc.name, s, projectID, func() { must(s.Libraries.MoveFolder(ctx, folder.ID, parent.ID))(t) })
		emptyFolder := must(s.Libraries.CreateFolder(ctx, library.CreateFolderInput{Scope: tc.scope, ProjectID: tc.scopePID, Name: tc.name + "-待删"}))(t)
		tc.check(t, "DeleteFolder "+tc.name, s, projectID, func() { mustOK(t, s.Libraries.DeleteFolder(ctx, emptyFolder.ID)) })

		tc.check(t, "SaveProjectAssetToLibrary "+tc.name, s, projectID, func() {
			must(s.Libraries.SaveProjectAssetToLibrary(ctx, library.SaveAssetToLibraryInput{
				Scope: tc.scope, ProjectID: tc.scopePID, AssetID: sourceAsset.ID, Name: tc.name + "-保存素材",
			}))(t)
		})
		tc.check(t, "SaveTextToLibrary "+tc.name, s, projectID, func() {
			must(s.Libraries.SaveTextToLibrary(ctx, library.SaveTextToLibraryInput{
				Scope: tc.scope, ProjectID: tc.scopePID, Name: tc.name + "-保存文本", TextBody: "正文",
			}))(t)
		})
		var item library.AssetItem
		tc.check(t, "ImportMediaFile "+tc.name, s, projectID, func() {
			item = must(s.Libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
				Scope: tc.scope, ProjectID: tc.scopePID, Name: tc.name + "-导入媒体",
				SourcePath: testkit.WritePNG(t, "", tc.name+"-lib-import.png", 4, 4),
			}))(t)
		})
		tc.check(t, "RenameAssetItem "+tc.name, s, projectID, func() { must(s.Libraries.RenameAssetItem(ctx, item.ID, tc.name+"-改名条目"))(t) })
		tc.check(t, "MoveAssetItem "+tc.name, s, projectID, func() { must(s.Libraries.MoveAssetItem(ctx, item.ID, folder.ID))(t) })
		tc.check(t, "DeleteAssetItem "+tc.name, s, projectID, func() { mustOK(t, s.Libraries.DeleteAssetItem(ctx, item.ID)) })

		var prompt library.SavedPrompt
		tc.check(t, "SavePromptFromAsset "+tc.name, s, projectID, func() {
			prompt = must(s.Libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
				Scope: tc.scope, ProjectID: tc.scopePID, SourceNodeID: tc.promptNID,
				SourceAssetID: tc.promptSrc.ID, Name: tc.name + "-配方", NodeKind: "image",
			}))(t)
		})
		tc.check(t, "RenameSavedPrompt "+tc.name, s, projectID, func() { must(s.Libraries.RenameSavedPrompt(ctx, prompt.ID, tc.name+"-改名配方"))(t) })
		tc.check(t, "MoveSavedPrompt "+tc.name, s, projectID, func() { must(s.Libraries.MoveSavedPrompt(ctx, prompt.ID, folder.ID))(t) })
		tc.check(t, "DeleteSavedPrompt "+tc.name, s, projectID, func() { mustOK(t, s.Libraries.DeleteSavedPrompt(ctx, prompt.ID)) })
	}
}

func TestAssembledProjectUpdatedAtCanvasGroups(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)
	projectID := must(s.Projects.CreateProject(ctx, "更新时间-画布编组"))(t).ID
	n1 := must(s.Projects.CreateCanvasNode(ctx, projectID, "text", 0, 0))(t)
	n2 := must(s.Projects.CreateCanvasNode(ctx, projectID, "image", 260, 0))(t)
	free := must(s.Projects.CreateCanvasNode(ctx, projectID, "image", 560, 0))(t)

	var created project.CreateCanvasGroupResult
	assertUpdatedAtAdvances(t, "CreateCanvasGroup", s, projectID, func() {
		created = must(s.Projects.CreateCanvasGroup(ctx, projectID, []string{n1.Node.ID, n2.Node.ID}, "编组"))(t)
	})
	groupID := created.Group.ID
	assertUpdatedAtUnchanged(t, "CreateCanvasGroup idempotent", s, projectID, func() {
		same := must(s.Projects.CreateCanvasGroup(ctx, projectID, []string{n2.Node.ID, n1.Node.ID}, "编组"))(t)
		if same.Changed {
			t.Fatalf("idempotent CreateCanvasGroup changed = true: %+v", same)
		}
	})

	assertUpdatedAtAdvances(t, "RenameCanvasGroup", s, projectID, func() {
		must(s.Projects.RenameCanvasGroup(ctx, projectID, groupID, "开场镜头", "编组"))(t)
	})
	assertUpdatedAtUnchanged(t, "RenameCanvasGroup no-op", s, projectID, func() {
		must(s.Projects.RenameCanvasGroup(ctx, projectID, groupID, "开场镜头", "编组"))(t)
	})
	assertUpdatedAtAdvances(t, "RenameCanvasGroup clear", s, projectID, func() {
		must(s.Projects.RenameCanvasGroup(ctx, projectID, groupID, "   ", "编组"))(t)
	})
	assertUpdatedAtUnchanged(t, "RenameCanvasGroup clear same auto prefix", s, projectID, func() {
		must(s.Projects.RenameCanvasGroup(ctx, projectID, groupID, "", "编组"))(t)
	})

	assertUpdatedAtAdvances(t, "UpdateCanvasGroupColor", s, projectID, func() {
		must(s.Projects.UpdateCanvasGroupColor(ctx, projectID, groupID, project.CanvasGroupColorSage))(t)
	})
	assertUpdatedAtUnchanged(t, "UpdateCanvasGroupColor no-op", s, projectID, func() {
		must(s.Projects.UpdateCanvasGroupColor(ctx, projectID, groupID, project.CanvasGroupColorSage))(t)
	})

	movedPositions := []project.Position{
		{ID: n1.Node.ID, X: 40, Y: 60, ZIndex: n1.ZIndex + 10},
		{ID: n2.Node.ID, X: 300, Y: 60, ZIndex: n2.ZIndex + 10},
	}
	assertUpdatedAtAdvances(t, "MoveCanvasGroup", s, projectID, func() {
		mustOK(t, s.Projects.MoveCanvasGroup(ctx, projectID, groupID, created.Group.ZIndex+5, movedPositions))
	})
	assertUpdatedAtUnchanged(t, "MoveCanvasGroup no-op", s, projectID, func() {
		mustOK(t, s.Projects.MoveCanvasGroup(ctx, projectID, groupID, created.Group.ZIndex+5, movedPositions))
	})

	assertUpdatedAtAdvances(t, "AddNodesToGroup", s, projectID, func() {
		must(s.Projects.AddNodesToGroup(ctx, projectID, groupID, []project.Position{
			{ID: free.Node.ID, X: 540, Y: 60, ZIndex: free.ZIndex + 10},
		}))(t)
	})
	assertUpdatedAtAdvances(t, "RemoveNodesFromGroup", s, projectID, func() {
		must(s.Projects.RemoveNodesFromGroup(ctx, projectID, []string{free.Node.ID}))(t)
	})
	assertUpdatedAtUnchanged(t, "RemoveNodesFromGroup no-op", s, projectID, func() {
		must(s.Projects.RemoveNodesFromGroup(ctx, projectID, []string{free.Node.ID}))(t)
	})

	assertUpdatedAtAdvances(t, "UngroupCanvasGroup", s, projectID, func() {
		must(s.Projects.UngroupCanvasGroup(ctx, projectID, groupID))(t)
	})

	undoGroup := must(s.Undo.CreateCanvasGroup(ctx, projectID, []string{n1.Node.ID}, "编组"))(t)
	assertUpdatedAtAdvances(t, "applied group undo", s, projectID, func() {
		if res := must(s.Undo.Undo(ctx, projectID))(t); !res.Applied || res.Kind != undo.KindCreateGroup {
			t.Fatalf("undo create_group = %+v", res)
		}
	})
	assertUpdatedAtAdvances(t, "applied group redo", s, projectID, func() {
		if res := must(s.Undo.Redo(ctx, projectID))(t); !res.Applied || res.TargetGroupID != undoGroup.Group.ID {
			t.Fatalf("redo create_group = %+v", res)
		}
	})
	must(s.Undo.RenameCanvasGroup(ctx, projectID, undoGroup.Group.ID, "待删", "编组"))(t)
	must(s.Projects.UngroupCanvasGroup(ctx, projectID, undoGroup.Group.ID))(t)
	assertUpdatedAtUnchanged(t, "skipped rename_group undo", s, projectID, func() {
		if res := must(s.Undo.Undo(ctx, projectID))(t); res.Applied || res.NoticeCode != undo.NoticeTargetsUnavailableSkipped {
			t.Fatalf("skipped rename_group undo = %+v", res)
		}
	})
}
