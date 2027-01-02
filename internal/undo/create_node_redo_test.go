package undo_test

import (
	"bytes"
	"context"
	"errors"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
)

func attachSavedPromptWithAttachment(t *testing.T, f *undoFixture, blobID, promptID, prompt string) {
	t.Helper()
	f.nodes.AttachSavedPrompts(undoSavedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
		return node.SavedPromptRecipe{
			ID: promptID, Scope: "global", NodeKind: "image",
			ProviderID: "provider", ModelID: "image-01", InputMode: "reference",
			Prompt:     asset.ArchivedPromptTokensFromText(prompt),
			ParamsJSON: `{}`,
			Attachments: []node.SavedPromptAttachmentRecipe{{
				SlotIndex: 0, Role: "reference", Kind: "image", Name: "saved-attachment.png", BlobID: blobID,
			}},
		}, nil
	}))
}

func insertSucceededTaskForTest(t *testing.T, f *undoFixture, projectID, nodeID, nodeKind, taskID string) {
	t.Helper()
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,provider_id,model_id,input_mode,
			prompt,params_json,status,created_at,updated_at,finished_at
		) VALUES(?,?,?,?,'provider','model','mode','','{}','succeeded',1,1,1)`,
		Args: []any{taskID, projectID, nodeID, nodeKind},
	}}); err != nil {
		t.Fatal(err)
	}
}

func deleteUnusedAssetForTest(t *testing.T, f *undoFixture, assetID string) {
	t.Helper()
	result, err := f.assets.DeleteProjectAsset(f.ctx, assetID, nil, false)
	if err != nil || !result.Deleted {
		t.Fatalf("delete asset %s = %#v, err=%v", assetID, result, err)
	}
}

func assertCreateRedoRestores(t *testing.T, f *undoFixture, projectID string, original project.CanvasNode, full node.Node) node.Node {
	t.Helper()
	res, err := f.undo.Redo(f.ctx, projectID)
	if err != nil || !res.Applied || res.Kind != undo.KindCreateNode ||
		res.TargetNodeID != original.Node.ID || res.OpensConfig || res.NoticeCode != "" {
		t.Fatalf("redo create = %#v, err=%v", res, err)
	}
	restored, err := f.nodes.GetNode(f.ctx, original.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if restored.ID != full.ID || restored.ProjectID != full.ProjectID || restored.Type != full.Type ||
		restored.Name != full.Name || restored.NameIsAuto != full.NameIsAuto ||
		restored.TypeLocked != full.TypeLocked || restored.CurrentAssetID != full.CurrentAssetID ||
		restored.SelectedVersionID != full.SelectedVersionID ||
		restored.NextVersionNumber != full.NextVersionNumber || restored.TextBody != full.TextBody {
		t.Fatalf("restored node = %#v, want %#v", restored, full)
	}
	canvas, err := f.projects.GetCanvas(f.ctx, projectID)
	if err != nil {
		t.Fatal(err)
	}
	var layout *project.CanvasNode
	for index := range canvas.Nodes {
		if canvas.Nodes[index].Node.ID == original.Node.ID {
			layout = &canvas.Nodes[index]
			break
		}
	}
	if layout == nil {
		t.Fatalf("restored canvas node %s missing from %#v", original.Node.ID, canvas.Nodes)
	}
	if layout.X != original.X || layout.Y != original.Y || layout.ZIndex != original.ZIndex ||
		layout.Width != original.Width || layout.Height != original.Height {
		t.Fatalf("restored layout = %#v, want %#v", *layout, original)
	}
	return restored
}

func TestRedoCreateNodeRestoresOriginalIDForAllEntrances(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name    string
		prepare func(t *testing.T, f *undoFixture, projectID string) (project.CanvasNode, func(*testing.T, node.Node))
	}{
		{
			name: "canvas_node",
			prepare: func(t *testing.T, f *undoFixture, projectID string) (project.CanvasNode, func(*testing.T, node.Node)) {
				created, err := f.undo.CreateCanvasNode(f.ctx, projectID, "image", 12, 34)
				if err != nil {
					t.Fatal(err)
				}
				return created, nil
			},
		},
		{
			name: "from_asset",
			prepare: func(t *testing.T, f *undoFixture, projectID string) (project.CanvasNode, func(*testing.T, node.Node)) {
				assetRecord := f.importPNG(t, projectID, "create-asset.png", 3)
				created, err := f.undo.CreateCanvasNodeFromAsset(f.ctx, projectID, assetRecord.ID, 20, 21)
				if err != nil {
					t.Fatal(err)
				}
				return created, nil
			},
		},
		{
			name: "from_library_item",
			prepare: func(t *testing.T, f *undoFixture, projectID string) (project.CanvasNode, func(*testing.T, node.Node)) {
				f.nodes.AttachLibraryItems(undoLibraryMediaAdapter{library: f.libraries})
				source := f.importPNG(t, projectID, "library-create-source.png", 4)
				item, err := f.libraries.SaveProjectAssetToLibrary(f.ctx, library.SaveAssetToLibraryInput{
					Scope: library.ScopeProject, ProjectID: projectID, AssetID: source.ID, Name: "library-create.png",
				})
				if err != nil {
					t.Fatal(err)
				}
				created, err := f.undo.CreateCanvasNodeFromLibraryItem(f.ctx, projectID, item.ID, 30, 31)
				if err != nil {
					t.Fatal(err)
				}
				return created, nil
			},
		},
		{
			name: "from_library_text_item",
			prepare: func(t *testing.T, f *undoFixture, projectID string) (project.CanvasNode, func(*testing.T, node.Node)) {
				f.nodes.AttachLibraryItems(undoLibraryMediaAdapter{library: f.libraries})
				f.nodes.AttachLibraryTextItems(undoLibraryMediaAdapter{library: f.libraries})
				item, err := f.libraries.SaveTextToLibrary(f.ctx, library.SaveTextToLibraryInput{
					Scope: library.ScopeProject, ProjectID: projectID, Name: "library-create-text", TextBody: "资源库文本正文",
				})
				if err != nil {
					t.Fatal(err)
				}
				created, err := f.undo.CreateCanvasNodeFromLibraryTextItem(f.ctx, projectID, item.ID, 40, 41)
				if err != nil {
					t.Fatal(err)
				}
				return created, nil
			},
		},
		{
			name: "from_saved_prompt",
			prepare: func(t *testing.T, f *undoFixture, projectID string) (project.CanvasNode, func(*testing.T, node.Node)) {
				attachment := f.importPNG(t, projectID, "saved-prompt-attach.png", 5)
				attachSavedPromptWithAttachment(t, f, attachment.BlobID, "saved-create-prompt", "保存的提示词")
				created, err := f.undo.CreateCanvasNodeFromSavedPrompt(f.ctx, projectID, "saved-create-prompt", 50, 51)
				if err != nil {
					t.Fatal(err)
				}
				verify := func(t *testing.T, restored node.Node) {
					t.Helper()
					if restored.Config == nil || promptText(restored.Config.Prompt) != "保存的提示词" ||
						len(restored.Config.References) != 1 ||
						restored.Config.References[0].Kind != "independent_asset" {
						t.Fatalf("restored saved prompt config = %#v", restored.Config)
					}
				}
				return created, verify
			},
		},
		{
			name: "with_text",
			prepare: func(t *testing.T, f *undoFixture, projectID string) (project.CanvasNode, func(*testing.T, node.Node)) {
				created, err := f.undo.CreateCanvasNodeWithText(f.ctx, projectID, "文本创建正文", 60, 61)
				if err != nil {
					t.Fatal(err)
				}
				return created, nil
			},
		},
		{
			name: "from_media_file",
			prepare: func(t *testing.T, f *undoFixture, projectID string) (project.CanvasNode, func(*testing.T, node.Node)) {
				path := writeUndoMediaFile(t, "create-media.png", testkit.PNG(4, 4))
				created, err := f.undo.CreateCanvasNodeFromMediaFile(f.ctx, projectID, path, 70, 71)
				if err != nil {
					t.Fatal(err)
				}
				return created, nil
			},
		},
		{
			name: "from_media_reader",
			prepare: func(t *testing.T, f *undoFixture, projectID string) (project.CanvasNode, func(*testing.T, node.Node)) {
				created, err := f.undo.CreateCanvasNodeFromMediaReader(
					f.ctx, projectID, "create-reader.png", "image/png", bytes.NewReader(testkit.PNG(4, 4)), 80, 81)
				if err != nil {
					t.Fatal(err)
				}
				return created, nil
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			f := newUndoFixture(t)
			proj := f.createProject(t, "创建重做-"+tc.name)
			created, verify := tc.prepare(t, f, proj.ID)
			full, err := f.nodes.GetNode(f.ctx, created.Node.ID)
			if err != nil {
				t.Fatal(err)
			}

			undone, err := f.undo.Undo(f.ctx, proj.ID)
			if err != nil || !undone.Applied || undone.Kind != undo.KindCreateNode || undone.OpensConfig {
				t.Fatalf("undo create = %#v, err=%v", undone, err)
			}
			if _, err := f.nodes.GetNode(f.ctx, created.Node.ID); err == nil {
				t.Fatal("node survived create undo")
			}
			restored := assertCreateRedoRestores(t, f, proj.ID, created, full)
			if verify != nil {
				verify(t, restored)
			}

			if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindCreateNode {
				t.Fatalf("second undo create = %#v, err=%v", res, err)
			}
			if _, err := f.nodes.GetNode(f.ctx, created.Node.ID); err == nil {
				t.Fatal("node survived second create undo")
			}
			assertCreateRedoRestores(t, f, proj.ID, created, full)

			insertSucceededTaskForTest(t, f, proj.ID, created.Node.ID, full.Type, "create-guard-"+created.Node.ID)
			guarded, err := f.undo.Undo(f.ctx, proj.ID)
			if err != nil || guarded.Applied || guarded.Kind != undo.KindCreateNode ||
				guarded.NoticeCode != undo.NoticeCreateSkippedHasOutputs || guarded.State.CanRedo {
				t.Fatalf("guarded create undo = %#v, err=%v", guarded, err)
			}
			if _, err := f.nodes.GetNode(f.ctx, created.Node.ID); err != nil {
				t.Fatalf("node lost after guarded undo: %v", err)
			}
		})
	}
}

func TestRedoCreateNodePrimaryAndSecondaryAssetGuards(t *testing.T) {
	t.Parallel()

	t.Run("text_primary_deleted", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "创建主文本素材已删")
		created, err := f.undo.CreateCanvasNodeWithText(f.ctx, proj.ID, "将被删除的文本素材", 10, 20)
		if err != nil {
			t.Fatal(err)
		}
		assetID := created.Node.CurrentAssetID
		if assetID == "" {
			t.Fatal("text node missing primary asset")
		}
		if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindCreateNode {
			t.Fatalf("undo text create = %#v, err=%v", res, err)
		}
		deleteUnusedAssetForTest(t, f, assetID)
		redone, err := f.undo.Redo(f.ctx, proj.ID)
		if !errors.Is(err, node.ErrRestoreMediaDeleted) || redone.Applied {
			t.Fatalf("redo text create = %#v, err=%v, want ErrRestoreMediaDeleted", redone, err)
		}
		if state, stateErr := f.undo.State(f.ctx, proj.ID); stateErr != nil || state.CanRedo || state.RedoDepth != 0 {
			t.Fatalf("state after failed redo = %#v, err=%v", state, stateErr)
		}
		if _, err := f.nodes.GetNode(f.ctx, created.Node.ID); err == nil {
			t.Fatal("empty text node was created despite deleted primary asset")
		}
		if canvas, canvasErr := f.projects.GetCanvas(f.ctx, proj.ID); canvasErr != nil || len(canvas.Nodes) != 0 {
			t.Fatalf("canvas after failed redo = %#v, err=%v", canvas, canvasErr)
		}
	})

	t.Run("media_primary_deleted", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "创建主媒体素材已删")
		path := writeUndoMediaFile(t, "primary-deleted.png", testkit.PNG(4, 4))
		created, err := f.undo.CreateCanvasNodeFromMediaFile(f.ctx, proj.ID, path, 10, 20)
		if err != nil {
			t.Fatal(err)
		}
		assetID := created.Node.CurrentAssetID
		if assetID == "" {
			t.Fatal("media node missing primary asset")
		}
		if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindCreateNode {
			t.Fatalf("undo media create = %#v, err=%v", res, err)
		}
		deleteUnusedAssetForTest(t, f, assetID)
		redone, err := f.undo.Redo(f.ctx, proj.ID)
		if !errors.Is(err, node.ErrRestoreMediaDeleted) || redone.Applied {
			t.Fatalf("redo media create = %#v, err=%v, want ErrRestoreMediaDeleted", redone, err)
		}
		if _, err := f.nodes.GetNode(f.ctx, created.Node.ID); err == nil {
			t.Fatal("empty media node was created despite deleted primary asset")
		}
		if canvas, canvasErr := f.projects.GetCanvas(f.ctx, proj.ID); canvasErr != nil || len(canvas.Nodes) != 0 {
			t.Fatalf("canvas after failed media redo = %#v, err=%v", canvas, canvasErr)
		}
	})

	t.Run("secondary_attachment_missing_restores_with_skipped", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "创建附属素材已删")
		attachment := f.importPNG(t, proj.ID, "secondary-missing.png", 7)
		attachSavedPromptWithAttachment(t, f, attachment.BlobID, "saved-secondary-prompt", "保留提示词")
		created, err := f.undo.CreateCanvasNodeFromSavedPrompt(f.ctx, proj.ID, "saved-secondary-prompt", 15, 25)
		if err != nil {
			t.Fatal(err)
		}
		full, err := f.nodes.GetNode(f.ctx, created.Node.ID)
		if err != nil {
			t.Fatal(err)
		}
		if full.CurrentAssetID != "" || full.Config == nil || len(full.Config.References) != 1 {
			t.Fatalf("created saved prompt node = %#v", full)
		}
		independentAssetID := full.Config.References[0].AssetID
		if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindCreateNode {
			t.Fatalf("undo saved prompt create = %#v, err=%v", res, err)
		}
		deleteUnusedAssetForTest(t, f, independentAssetID)

		redone, err := f.undo.Redo(f.ctx, proj.ID)
		if err != nil || !redone.Applied || redone.Kind != undo.KindCreateNode ||
			redone.TargetNodeID != created.Node.ID || redone.OpensConfig ||
			redone.NoticeCode != undo.NoticeRestoredWithSkipped || redone.NoticeParams == nil ||
			*redone.NoticeParams != (undo.UndoNoticeParams{SkippedAssets: 1}) {
			t.Fatalf("redo saved prompt create = %#v, err=%v", redone, err)
		}
		restored, err := f.nodes.GetNode(f.ctx, created.Node.ID)
		if err != nil {
			t.Fatal(err)
		}
		if restored.CurrentAssetID != "" || restored.Config == nil ||
			promptText(restored.Config.Prompt) != "保留提示词" || len(restored.Config.References) != 0 {
			t.Fatalf("restored saved prompt node = %#v", restored)
		}
		if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindCreateNode {
			t.Fatalf("undo restored saved prompt node = %#v, err=%v", res, err)
		}
		if _, err := f.nodes.GetNode(f.ctx, created.Node.ID); err == nil {
			t.Fatal("node survived chained create undo after restored_with_skipped")
		}
	})
}

func TestRedoCreateNodeSupportsChainedMoveAndRenameRedo(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "创建后链式重做")
	created, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "text", 10, 20)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.undo.UpdateNodePositions(f.ctx, proj.ID, []project.Position{{
		ID: created.Node.ID, X: 120, Y: 140, ZIndex: 6,
	}}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.RenameNode(f.ctx, created.Node.ID, "链式重命名"); err != nil {
		t.Fatal(err)
	}

	for _, wantKind := range []string{undo.KindRenameNode, undo.KindMoveNodes, undo.KindCreateNode} {
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != wantKind {
			t.Fatalf("undo %s = %#v, err=%v", wantKind, res, err)
		}
	}
	if _, err := f.nodes.GetNode(f.ctx, created.Node.ID); err == nil {
		t.Fatal("node existed after undoing create chain")
	}

	redoneCreate, err := f.undo.Redo(f.ctx, proj.ID)
	if err != nil || !redoneCreate.Applied || redoneCreate.Kind != undo.KindCreateNode ||
		redoneCreate.TargetNodeID != created.Node.ID || redoneCreate.OpensConfig {
		t.Fatalf("redo create = %#v, err=%v", redoneCreate, err)
	}
	positions, err := f.projects.GetCanvasPositions(f.ctx, proj.ID, []string{created.Node.ID})
	if err != nil || len(positions) != 1 || positions[0].X != 10 || positions[0].Y != 20 || positions[0].ZIndex != created.ZIndex {
		t.Fatalf("positions after create redo = %#v, err=%v", positions, err)
	}
	redoneMove, err := f.undo.Redo(f.ctx, proj.ID)
	if err != nil || !redoneMove.Applied || redoneMove.Kind != undo.KindMoveNodes ||
		redoneMove.TargetNodeID != created.Node.ID {
		t.Fatalf("redo move = %#v, err=%v", redoneMove, err)
	}
	positions, err = f.projects.GetCanvasPositions(f.ctx, proj.ID, []string{created.Node.ID})
	if err != nil || len(positions) != 1 || positions[0].X != 120 || positions[0].Y != 140 || positions[0].ZIndex != 6 {
		t.Fatalf("positions after move redo = %#v, err=%v", positions, err)
	}
	redoneRename, err := f.undo.Redo(f.ctx, proj.ID)
	if err != nil || !redoneRename.Applied || redoneRename.Kind != undo.KindRenameNode ||
		redoneRename.TargetNodeID != created.Node.ID {
		t.Fatalf("redo rename = %#v, err=%v", redoneRename, err)
	}
	restored, err := f.nodes.GetNode(f.ctx, created.Node.ID)
	if err != nil || restored.Name != "链式重命名" || restored.NameIsAuto {
		t.Fatalf("node after rename redo = %#v, err=%v", restored, err)
	}
}

func TestRedoCreateCanvasNodeAutoPreservesPosition(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj, err := f.projects.CreateProject(f.ctx, "自动落位撤销")
	if err != nil {
		t.Fatal(err)
	}

	first, err := f.undo.CreateCanvasNodeAuto(f.ctx, proj.ID, "image", "")
	if err != nil {
		t.Fatal(err)
	}
	if first.X != 0 || first.Y != 0 {
		t.Fatalf("first auto node = (%v,%v), want (0,0)", first.X, first.Y)
	}

	imgPath := testkit.WritePNG(t, t.TempDir(), "auto-undo.png", 64, 48)
	second, err := f.undo.CreateCanvasNodeFromMediaFileAuto(f.ctx, proj.ID, imgPath, "")
	if err != nil {
		t.Fatal(err)
	}
	if second.X != 224+36 || second.Y != 0 {
		t.Fatalf("second auto node = (%v,%v), want (260,0)", second.X, second.Y)
	}
	fullSecond, err := f.nodes.GetNode(f.ctx, second.Node.ID)
	if err != nil {
		t.Fatal(err)
	}

	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindCreateNode {
		t.Fatalf("undo second = %#v, err=%v", res, err)
	}
	if _, err := f.nodes.GetNode(f.ctx, second.Node.ID); err == nil {
		t.Fatal("second node still exists after undo")
	}
	assertCreateRedoRestores(t, f, proj.ID, second, fullSecond)
}
