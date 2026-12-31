package undo_test

import (
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/undo"
)

func TestRedoAllThirteenCommandsRoundTripContract(t *testing.T) {
	t.Parallel()
	type expectation struct {
		undoTarget      string
		redoTarget      string
		undoOpensConfig bool
		redoOpensConfig bool
		check           func(t *testing.T, f *undoFixture, projectID, stage string)
	}
	type commandCase struct {
		kind  string
		setup func(t *testing.T, f *undoFixture, projectID string) expectation
	}
	cases := []commandCase{
		{
			kind: undo.KindMoveNodes,
			setup: func(t *testing.T, f *undoFixture, projectID string) expectation {
				created, err := f.projects.CreateCanvasNode(f.ctx, projectID, "image", 10, 20)
				if err != nil {
					t.Fatal(err)
				}
				if err := f.undo.UpdateNodePositions(f.ctx, projectID, []project.Position{
					{ID: created.Node.ID, X: 110, Y: 120, ZIndex: created.ZIndex + 2},
				}); err != nil {
					t.Fatal(err)
				}
				return expectation{
					undoTarget: created.Node.ID,
					redoTarget: created.Node.ID,
					check: func(t *testing.T, f *undoFixture, projectID, stage string) {
						t.Helper()
						wantX, wantY, wantZ := 110.0, 120.0, created.ZIndex+2
						if stage == "undone" || stage == "undone_again" {
							wantX, wantY, wantZ = 10, 20, created.ZIndex
						}
						got := closurePosition(t, f, projectID, created.Node.ID)
						if got.X != wantX || got.Y != wantY || got.ZIndex != wantZ {
							t.Fatalf("stage %s position = %#v, want (%v,%v,%v)", stage, got, wantX, wantY, wantZ)
						}
					},
				}
			},
		},
		{
			kind: undo.KindCreateNode,
			setup: func(t *testing.T, f *undoFixture, projectID string) expectation {
				created, err := f.undo.CreateCanvasNode(f.ctx, projectID, "image", 12, 34)
				if err != nil {
					t.Fatal(err)
				}
				return expectation{
					redoTarget: created.Node.ID,
					check: func(t *testing.T, f *undoFixture, _ string, stage string) {
						t.Helper()
						want := stage == "after" || stage == "redone"
						if got := closureNodeExists(t, f, created.Node.ID); got != want {
							t.Fatalf("stage %s node exists = %v, want %v", stage, got, want)
						}
					},
				}
			},
		},
		{
			kind: undo.KindDeleteSelection,
			setup: func(t *testing.T, f *undoFixture, projectID string) expectation {
				created, err := f.projects.CreateCanvasNode(f.ctx, projectID, "image", 20, 30)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := f.undo.DeleteCanvasSelection(f.ctx, projectID, []string{created.Node.ID}, nil); err != nil {
					t.Fatal(err)
				}
				return expectation{
					undoTarget: created.Node.ID,
					check: func(t *testing.T, f *undoFixture, _ string, stage string) {
						t.Helper()
						want := stage == "undone" || stage == "undone_again"
						if got := closureNodeExists(t, f, created.Node.ID); got != want {
							t.Fatalf("stage %s node exists = %v, want %v", stage, got, want)
						}
					},
				}
			},
		},
		{
			kind: undo.KindAddReference,
			setup: func(t *testing.T, f *undoFixture, projectID string) expectation {
				source, err := f.projects.CreateCanvasNode(f.ctx, projectID, "image", 0, 0)
				if err != nil {
					t.Fatal(err)
				}
				target, err := f.projects.CreateCanvasNode(f.ctx, projectID, "image", 200, 0)
				if err != nil {
					t.Fatal(err)
				}
				if err := f.undo.AddNodeReference(f.ctx, source.Node.ID, target.Node.ID); err != nil {
					t.Fatal(err)
				}
				slots := wireSlotsOf(t, f, target.Node.ID)
				if len(slots) != 1 || slots[0].ID == "" {
					t.Fatalf("initial wire slots = %#v", slots)
				}
				slotID := slots[0].ID
				return expectation{
					undoTarget: target.Node.ID,
					redoTarget: target.Node.ID,
					check: func(t *testing.T, f *undoFixture, _ string, stage string) {
						t.Helper()
						got := wireSlotsOf(t, f, target.Node.ID)
						wantPresent := stage == "after" || stage == "redone"
						if wantPresent {
							if len(got) != 1 || got[0].ID != slotID || got[0].SourceNodeID != source.Node.ID {
								t.Fatalf("stage %s wire slots = %#v, want %s from %s", stage, got, slotID, source.Node.ID)
							}
						} else if len(got) != 0 {
							t.Fatalf("stage %s wire slots = %#v, want empty", stage, got)
						}
					},
				}
			},
		},
		{
			kind: undo.KindAddReferences,
			setup: func(t *testing.T, f *undoFixture, projectID string) expectation {
				first, err := f.projects.CreateCanvasNode(f.ctx, projectID, "image", 0, 0)
				if err != nil {
					t.Fatal(err)
				}
				second, err := f.projects.CreateCanvasNode(f.ctx, projectID, "image", 0, 100)
				if err != nil {
					t.Fatal(err)
				}
				target, err := f.projects.CreateCanvasNode(f.ctx, projectID, "image", 200, 0)
				if err != nil {
					t.Fatal(err)
				}
				if err := f.undo.AddNodeReferences(f.ctx, []string{first.Node.ID, second.Node.ID}, target.Node.ID); err != nil {
					t.Fatal(err)
				}
				slots := wireSlotsOf(t, f, target.Node.ID)
				if len(slots) != 2 || slots[0].ID == "" || slots[1].ID == "" {
					t.Fatalf("initial wire slots = %#v", slots)
				}
				return expectation{
					undoTarget: target.Node.ID,
					redoTarget: target.Node.ID,
					check: func(t *testing.T, f *undoFixture, _ string, stage string) {
						t.Helper()
						got := wireSlotsOf(t, f, target.Node.ID)
						wantPresent := stage == "after" || stage == "redone"
						if wantPresent {
							if len(got) != 2 || got[0].ID != slots[0].ID || got[1].ID != slots[1].ID ||
								got[0].SourceNodeID != first.Node.ID || got[1].SourceNodeID != second.Node.ID {
								t.Fatalf("stage %s wire slots = %#v, want %#v", stage, got, slots)
							}
						} else if len(got) != 0 {
							t.Fatalf("stage %s wire slots = %#v, want empty", stage, got)
						}
					},
				}
			},
		},
		{
			kind: undo.KindRemoveReference,
			setup: func(t *testing.T, f *undoFixture, projectID string) expectation {
				source, err := f.projects.CreateCanvasNode(f.ctx, projectID, "image", 0, 0)
				if err != nil {
					t.Fatal(err)
				}
				target, err := f.projects.CreateCanvasNode(f.ctx, projectID, "image", 200, 0)
				if err != nil {
					t.Fatal(err)
				}
				if err := f.nodes.AddNodeReference(f.ctx, source.Node.ID, target.Node.ID); err != nil {
					t.Fatal(err)
				}
				slots := wireSlotsOf(t, f, target.Node.ID)
				if len(slots) != 1 || slots[0].ID == "" {
					t.Fatalf("initial wire slots = %#v", slots)
				}
				slotID := slots[0].ID
				if err := f.undo.RemoveNodeReference(f.ctx, source.Node.ID, target.Node.ID); err != nil {
					t.Fatal(err)
				}
				return expectation{
					undoTarget: target.Node.ID,
					redoTarget: target.Node.ID,
					check: func(t *testing.T, f *undoFixture, _ string, stage string) {
						t.Helper()
						got := wireSlotsOf(t, f, target.Node.ID)
						wantPresent := stage == "undone" || stage == "undone_again"
						if wantPresent {
							if len(got) != 1 || got[0].ID != slotID || got[0].SourceNodeID != source.Node.ID {
								t.Fatalf("stage %s wire slots = %#v, want %s from %s", stage, got, slotID, source.Node.ID)
							}
						} else if len(got) != 0 {
							t.Fatalf("stage %s wire slots = %#v, want empty", stage, got)
						}
					},
				}
			},
		},
		{
			kind: undo.KindNodeContent,
			setup: func(t *testing.T, f *undoFixture, projectID string) expectation {
				created, err := f.projects.CreateCanvasNode(f.ctx, projectID, "image", 0, 0)
				if err != nil {
					t.Fatal(err)
				}
				image := f.importPNG(t, projectID, "closure-fill.png", 2)
				if _, err := f.undo.FillEmptyNodeFromAsset(f.ctx, created.Node.ID, image.ID); err != nil {
					t.Fatal(err)
				}
				return expectation{
					undoTarget: created.Node.ID,
					redoTarget: created.Node.ID,
					check: func(t *testing.T, f *undoFixture, _ string, stage string) {
						t.Helper()
						got, err := f.nodes.GetNode(f.ctx, created.Node.ID)
						if err != nil {
							t.Fatal(err)
						}
						want := ""
						if stage == "after" || stage == "redone" {
							want = image.ID
						}
						if got.CurrentAssetID != want {
							t.Fatalf("stage %s asset = %q, want %q", stage, got.CurrentAssetID, want)
						}
					},
				}
			},
		},
		{
			kind: undo.KindTextBody,
			setup: func(t *testing.T, f *undoFixture, projectID string) expectation {
				created, err := f.projects.CreateCanvasNode(f.ctx, projectID, "text", 0, 0)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := f.undo.UpdateTextNodeBody(f.ctx, created.Node.ID, "正文一"); err != nil {
					t.Fatal(err)
				}
				return expectation{
					undoTarget: created.Node.ID,
					redoTarget: created.Node.ID,
					check: func(t *testing.T, f *undoFixture, _ string, stage string) {
						t.Helper()
						got, err := f.nodes.GetNode(f.ctx, created.Node.ID)
						if err != nil {
							t.Fatal(err)
						}
						want := ""
						if stage == "after" || stage == "redone" {
							want = "正文一"
						}
						if got.TextBody != want {
							t.Fatalf("stage %s text body = %q, want %q", stage, got.TextBody, want)
						}
					},
				}
			},
		},
		{
			kind: undo.KindEditConfig,
			setup: func(t *testing.T, f *undoFixture, projectID string) expectation {
				provider := createTimelineProvider(t, f, "命令往返配置账号")
				target, err := f.createCanvasNodeRecord(f.ctx, projectID, "image")
				if err != nil {
					t.Fatal(err)
				}
				seedImageConfig(t, f, target.ID, provider.ID, "初始提示词", map[string]string{"aspect_ratio": "1:1"})
				if _, err := f.undo.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
					Params: map[string]string{"aspect_ratio": "9:16"},
				}); err != nil {
					t.Fatal(err)
				}
				return expectation{
					undoTarget:      target.ID,
					redoTarget:      target.ID,
					undoOpensConfig: true,
					redoOpensConfig: true,
					check: func(t *testing.T, f *undoFixture, _ string, stage string) {
						t.Helper()
						config, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
						if err != nil {
							t.Fatal(err)
						}
						want := "1:1"
						if stage == "after" || stage == "redone" {
							want = "9:16"
						}
						if config.Params["aspect_ratio"] != want || promptText(config.Prompt) != "初始提示词" {
							t.Fatalf("stage %s config = %#v, want aspect_ratio %q", stage, config, want)
						}
					},
				}
			},
		},
		{
			kind: undo.KindSelectVersion,
			setup: func(t *testing.T, f *undoFixture, projectID string) expectation {
				provider := createTimelineProvider(t, f, "命令往返版本账号")
				target, err := f.createCanvasNodeRecord(f.ctx, projectID, "image")
				if err != nil {
					t.Fatal(err)
				}
				first := f.importPNG(t, projectID, "closure-v1.png", 1)
				second := f.importPNG(t, projectID, "closure-v2.png", 2)
				f.seedVersion(t, projectID, target.ID, "ver-1", "task-1", 1, first, provider.ID, "image-01", "reference", "版本一")
				f.seedVersion(t, projectID, target.ID, "ver-2", "task-2", 2, second, provider.ID, "image-01", "reference", "版本二")
				if _, err := f.undo.SelectNodeVersion(f.ctx, target.ID, "ver-1"); err != nil {
					t.Fatal(err)
				}
				return expectation{
					undoTarget: target.ID,
					redoTarget: target.ID,
					check: func(t *testing.T, f *undoFixture, _ string, stage string) {
						t.Helper()
						got, err := f.nodes.GetNode(f.ctx, target.ID)
						if err != nil {
							t.Fatal(err)
						}
						wantVersion, wantAsset := "ver-2", second.ID
						if stage == "after" || stage == "redone" {
							wantVersion, wantAsset = "ver-1", first.ID
						}
						if got.SelectedVersionID != wantVersion || got.CurrentAssetID != wantAsset {
							t.Fatalf("stage %s node = %#v, want %s/%s", stage, got, wantVersion, wantAsset)
						}
					},
				}
			},
		},
		{
			kind: undo.KindSelectVersionWithConfig,
			setup: func(t *testing.T, f *undoFixture, projectID string) expectation {
				provider := createTimelineProvider(t, f, "命令往返版本配置账号")
				target, err := f.createCanvasNodeRecord(f.ctx, projectID, "image")
				if err != nil {
					t.Fatal(err)
				}
				first := f.importPNG(t, projectID, "closure-vc1.png", 3)
				second := f.importPNG(t, projectID, "closure-vc2.png", 4)
				f.seedVersion(t, projectID, target.ID, "ver-1", "task-1", 1, first, provider.ID, "image-01", "reference", "版本一提示词")
				f.seedVersion(t, projectID, target.ID, "ver-2", "task-2", 2, second, provider.ID, "image-01", "reference", "版本二提示词")
				draft := seedImageConfig(t, f, target.ID, provider.ID, "草稿提示词", map[string]string{"aspect_ratio": "1:1"})
				switched, err := f.undo.SelectNodeVersionWithConfig(
					f.ctx, target.ID, "ver-1", true, int64(draft.Revision), "[]",
				)
				if err != nil || switched.UndoCommandID == "" {
					t.Fatalf("switch version with config = %#v, err=%v", switched, err)
				}
				return expectation{
					undoTarget:      target.ID,
					redoTarget:      target.ID,
					undoOpensConfig: true,
					redoOpensConfig: true,
					check: func(t *testing.T, f *undoFixture, _ string, stage string) {
						t.Helper()
						got, err := f.nodes.GetNode(f.ctx, target.ID)
						if err != nil {
							t.Fatal(err)
						}
						config, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
						if err != nil {
							t.Fatal(err)
						}
						wantVersion, wantPrompt := "ver-2", "草稿提示词"
						if stage == "after" || stage == "redone" {
							wantVersion, wantPrompt = "ver-1", "版本一提示词"
						}
						if got.SelectedVersionID != wantVersion || promptText(config.Prompt) != wantPrompt {
							t.Fatalf("stage %s node=%s prompt=%q, want %s/%q", stage, got.SelectedVersionID, promptText(config.Prompt), wantVersion, wantPrompt)
						}
					},
				}
			},
		},
		{
			kind: undo.KindRenameNode,
			setup: func(t *testing.T, f *undoFixture, projectID string) expectation {
				created, err := f.projects.CreateCanvasNode(f.ctx, projectID, "image", 0, 0)
				if err != nil {
					t.Fatal(err)
				}
				originalName := created.Node.Name
				if _, err := f.undo.RenameNode(f.ctx, created.Node.ID, "重命名后"); err != nil {
					t.Fatal(err)
				}
				return expectation{
					undoTarget: created.Node.ID,
					redoTarget: created.Node.ID,
					check: func(t *testing.T, f *undoFixture, _ string, stage string) {
						t.Helper()
						got, err := f.nodes.GetNode(f.ctx, created.Node.ID)
						if err != nil {
							t.Fatal(err)
						}
						wantName, wantAuto := originalName, true
						if stage == "after" || stage == "redone" {
							wantName, wantAuto = "重命名后", false
						}
						if got.Name != wantName || got.NameIsAuto != wantAuto {
							t.Fatalf("stage %s node = %#v, want %q auto=%v", stage, got, wantName, wantAuto)
						}
					},
				}
			},
		},
		{
			kind: undo.KindChangeNodeType,
			setup: func(t *testing.T, f *undoFixture, projectID string) expectation {
				created, err := f.projects.CreateCanvasNode(f.ctx, projectID, "image", 0, 0)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := f.undo.ChangeNodeType(f.ctx, created.Node.ID, "video"); err != nil {
					t.Fatal(err)
				}
				return expectation{
					undoTarget:      created.Node.ID,
					redoTarget:      created.Node.ID,
					undoOpensConfig: true,
					redoOpensConfig: true,
					check: func(t *testing.T, f *undoFixture, _ string, stage string) {
						t.Helper()
						got, err := f.nodes.GetNode(f.ctx, created.Node.ID)
						if err != nil {
							t.Fatal(err)
						}
						want := "image"
						if stage == "after" || stage == "redone" {
							want = "video"
						}
						if got.Type != want {
							t.Fatalf("stage %s type = %q, want %q", stage, got.Type, want)
						}
					},
				}
			},
		},
	}

	wantKinds := []string{
		undo.KindMoveNodes,
		undo.KindCreateNode,
		undo.KindDeleteSelection,
		undo.KindAddReference,
		undo.KindAddReferences,
		undo.KindRemoveReference,
		undo.KindNodeContent,
		undo.KindTextBody,
		undo.KindEditConfig,
		undo.KindSelectVersion,
		undo.KindSelectVersionWithConfig,
		undo.KindRenameNode,
		undo.KindChangeNodeType,
	}
	seen := map[string]bool{}
	for _, kind := range wantKinds {
		seen[kind] = false
	}
	for _, tc := range cases {
		if _, known := seen[tc.kind]; !known {
			t.Fatalf("unexpected command kind %q", tc.kind)
		}
		if seen[tc.kind] {
			t.Fatalf("duplicate command kind %q", tc.kind)
		}
		seen[tc.kind] = true
	}
	for _, kind := range wantKinds {
		if !seen[kind] {
			t.Fatalf("missing command kind %q", kind)
		}
	}

	for _, tc := range cases {
		t.Run(tc.kind, func(t *testing.T) {
			t.Parallel()
			f := newUndoFixture(t)
			proj := f.createProject(t, "命令往返-"+tc.kind)
			exp := tc.setup(t, f, proj.ID)
			if exp.check != nil {
				exp.check(t, f, proj.ID, "after")
			}
			state, err := f.undo.State(f.ctx, proj.ID)
			if err != nil || !state.CanUndo || state.Depth != 1 || state.NextKind != tc.kind ||
				state.HeadCommandID == "" || state.CanRedo || state.RedoDepth != 0 || state.NextRedoKind != "" {
				t.Fatalf("state after setup = %#v, err=%v", state, err)
			}
			commandID := state.HeadCommandID
			undone, err := f.undo.Undo(f.ctx, proj.ID)
			if err != nil || !undone.Applied || undone.Kind != tc.kind || undone.CommandID != commandID ||
				undone.TargetNodeID != exp.undoTarget || undone.OpensConfig != exp.undoOpensConfig ||
				undone.NoticeCode != "" || undone.NoticeParams != nil ||
				undone.State.CanUndo || undone.State.Depth != 0 || undone.State.NextKind != "" ||
				undone.State.HeadCommandID != "" || !undone.State.CanRedo || undone.State.RedoDepth != 1 ||
				undone.State.NextRedoKind != tc.kind {
				t.Fatalf("undo = %#v, err=%v", undone, err)
			}
			if exp.check != nil {
				exp.check(t, f, proj.ID, "undone")
			}
			redone, err := f.undo.Redo(f.ctx, proj.ID)
			if err != nil || !redone.Applied || redone.Kind != tc.kind || redone.CommandID != commandID ||
				redone.TargetNodeID != exp.redoTarget || redone.OpensConfig != exp.redoOpensConfig ||
				redone.NoticeCode != "" || redone.NoticeParams != nil ||
				!redone.State.CanUndo || redone.State.Depth != 1 || redone.State.NextKind != tc.kind ||
				redone.State.HeadCommandID != commandID || redone.State.CanRedo || redone.State.RedoDepth != 0 ||
				redone.State.NextRedoKind != "" {
				t.Fatalf("redo = %#v, err=%v", redone, err)
			}
			if exp.check != nil {
				exp.check(t, f, proj.ID, "redone")
			}
			undoneAgain, err := f.undo.Undo(f.ctx, proj.ID)
			if err != nil || !undoneAgain.Applied || undoneAgain.Kind != tc.kind || undoneAgain.CommandID != commandID ||
				undoneAgain.TargetNodeID != exp.undoTarget || undoneAgain.OpensConfig != exp.undoOpensConfig ||
				undoneAgain.NoticeCode != "" || undoneAgain.State.CanUndo || undoneAgain.State.Depth != 0 ||
				!undoneAgain.State.CanRedo || undoneAgain.State.RedoDepth != 1 ||
				undoneAgain.State.NextRedoKind != tc.kind {
				t.Fatalf("second undo = %#v, err=%v", undoneAgain, err)
			}
			if exp.check != nil {
				exp.check(t, f, proj.ID, "undone_again")
			}
		})
	}
}

func TestRedoCrossCommandLongChainPreservesNodeIDSlotAndPromptRef(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	ctx := f.ctx
	provider := createTimelineProvider(t, f, "跨命令长链账号")
	proj := f.createProject(t, "跨命令长链")
	target, err := f.projects.CreateCanvasNode(ctx, proj.ID, "image", 300, 0)
	if err != nil {
		t.Fatal(err)
	}
	seedImageConfig(t, f, target.Node.ID, provider.ID, "初始提示词", map[string]string{"aspect_ratio": "1:1"})
	sourceAsset := f.importPNG(t, proj.ID, "chain-source.png", 3)
	created, err := f.undo.CreateCanvasNodeFromAsset(ctx, proj.ID, sourceAsset.ID, 10, 20)
	if err != nil {
		t.Fatal(err)
	}
	nodeID := created.Node.ID
	movedX, movedY, movedZ := 140.0, 160.0, created.ZIndex+3
	if err := f.undo.UpdateNodePositions(ctx, proj.ID, []project.Position{
		{ID: nodeID, X: movedX, Y: movedY, ZIndex: movedZ},
	}); err != nil {
		t.Fatal(err)
	}
	if err := f.undo.AddNodeReference(ctx, nodeID, target.Node.ID); err != nil {
		t.Fatal(err)
	}
	slots := wireSlotsOf(t, f, target.Node.ID)
	if len(slots) != 1 || slots[0].ID == "" || slots[0].SourceNodeID != nodeID {
		t.Fatalf("initial wire slots = %#v", slots)
	}
	slotID := slots[0].ID
	initialConfig, err := f.nodes.GetNodeConfig(ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	baseline := generation.ClonePromptTokens(initialConfig.Prompt)
	finalPrompt := []generation.PromptToken{
		{Type: generation.PromptTokenTypeText, Text: "参考 "},
		{Type: generation.PromptTokenTypeRef, SlotID: slotID, FallbackLabel: created.Node.Name},
	}
	if _, err := f.undo.CommitPromptEdit(ctx, target.Node.ID, initialConfig.Revision, baseline, finalPrompt); err != nil {
		t.Fatal(err)
	}

	assertPromptState := func(t *testing.T, wantRef bool) {
		t.Helper()
		config, err := f.nodes.GetNodeConfig(ctx, target.Node.ID)
		if err != nil {
			t.Fatal(err)
		}
		if wantRef {
			found := false
			for _, token := range config.Prompt {
				if token.Type == generation.PromptTokenTypeRef && token.SlotID == slotID {
					found = true
				}
			}
			if !found {
				t.Fatalf("prompt = %#v, want ref to slot %s", config.Prompt, slotID)
			}
			valid, err := validateNodeConfigStored(t, ctx, f.nodes, target.Node.ID)
			if err != nil || !valid.Valid || hasPromptRefIssue(valid) {
				t.Fatalf("prompt ref validation = %#v, err=%v", valid, err)
			}
			return
		}
		if !generation.PromptTokensEqual(config.Prompt, baseline) {
			t.Fatalf("prompt = %#v, want baseline %#v", config.Prompt, baseline)
		}
	}
	assertWireSlot := func(t *testing.T, wantPresent bool) {
		t.Helper()
		got := wireSlotsOf(t, f, target.Node.ID)
		if wantPresent {
			if len(got) != 1 || got[0].ID != slotID || got[0].SourceNodeID != nodeID {
				t.Fatalf("wire slots = %#v, want %s from %s", got, slotID, nodeID)
			}
			return
		}
		if len(got) != 0 {
			t.Fatalf("wire slots = %#v, want empty", got)
		}
	}

	state, err := f.undo.State(ctx, proj.ID)
	if err != nil || !state.CanUndo || state.Depth != 4 || state.NextKind != undo.KindEditConfig ||
		state.CanRedo || state.RedoDepth != 0 {
		t.Fatalf("state after chain = %#v, err=%v", state, err)
	}
	nodeAfterCreate, err := f.nodes.GetNode(ctx, nodeID)
	if err != nil || nodeAfterCreate.CurrentAssetID != sourceAsset.ID {
		t.Fatalf("created node = %#v, err=%v", nodeAfterCreate, err)
	}
	assertPromptState(t, true)
	assertWireSlot(t, true)

	undoKinds := []string{undo.KindEditConfig, undo.KindAddReference, undo.KindMoveNodes, undo.KindCreateNode}
	undoIDs := make([]string, 0, len(undoKinds))
	for index, wantKind := range undoKinds {
		res, err := f.undo.Undo(ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != wantKind || res.NoticeCode != "" || res.NoticeParams != nil {
			t.Fatalf("undo[%d] = %#v, err=%v", index, res, err)
		}
		undoIDs = append(undoIDs, res.CommandID)
		switch wantKind {
		case undo.KindEditConfig:
			if res.TargetNodeID != target.Node.ID || !res.OpensConfig {
				t.Fatalf("undo[%d] = %#v, want target %s opens config", index, res, target.Node.ID)
			}
			assertPromptState(t, false)
			assertWireSlot(t, true)
		case undo.KindAddReference:
			if res.TargetNodeID != target.Node.ID || res.OpensConfig {
				t.Fatalf("undo[%d] = %#v, want target %s without config", index, res, target.Node.ID)
			}
			assertWireSlot(t, false)
			detail, err := f.nodes.GetNode(ctx, target.Node.ID)
			if err != nil || len(detail.NodeReferences) != 0 {
				t.Fatalf("node references after undo reference = %#v, err=%v", detail.NodeReferences, err)
			}
		case undo.KindMoveNodes:
			if res.TargetNodeID != nodeID || res.OpensConfig {
				t.Fatalf("undo[%d] = %#v, want target %s without config", index, res, nodeID)
			}
			pos := closurePosition(t, f, proj.ID, nodeID)
			if pos.X != 10 || pos.Y != 20 || pos.ZIndex != created.ZIndex {
				t.Fatalf("position after undo move = %#v, want original (10,20,%v)", pos, created.ZIndex)
			}
		case undo.KindCreateNode:
			if res.TargetNodeID != "" || res.OpensConfig {
				t.Fatalf("undo[%d] = %#v, want no target and no config", index, res)
			}
			if closureNodeExists(t, f, nodeID) {
				t.Fatalf("created node %s survived undo create", nodeID)
			}
		}
		if res.State.Depth != len(undoKinds)-1-index || !res.State.CanRedo ||
			res.State.RedoDepth != index+1 || res.State.NextRedoKind != wantKind {
			t.Fatalf("undo[%d] state = %#v", index, res.State)
		}
	}
	state, err = f.undo.State(ctx, proj.ID)
	if err != nil || state.CanUndo || state.Depth != 0 || !state.CanRedo || state.RedoDepth != 4 ||
		state.NextRedoKind != undo.KindCreateNode {
		t.Fatalf("state after chain undo = %#v, err=%v", state, err)
	}

	redoKinds := []string{undo.KindCreateNode, undo.KindMoveNodes, undo.KindAddReference, undo.KindEditConfig}
	for index, wantKind := range redoKinds {
		res, err := f.undo.Redo(ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != wantKind || res.NoticeCode != "" || res.NoticeParams != nil {
			t.Fatalf("redo[%d] = %#v, err=%v", index, res, err)
		}
		if wantID := undoIDs[len(undoIDs)-1-index]; res.CommandID != wantID {
			t.Fatalf("redo[%d] command id = %q, want %q", index, res.CommandID, wantID)
		}
		switch wantKind {
		case undo.KindCreateNode:
			if res.TargetNodeID != nodeID || res.OpensConfig {
				t.Fatalf("redo[%d] = %#v, want target %s without config", index, res, nodeID)
			}
			restored, err := f.nodes.GetNode(ctx, nodeID)
			if err != nil || restored.ID != nodeID || restored.CurrentAssetID != sourceAsset.ID {
				t.Fatalf("restored created node = %#v, err=%v", restored, err)
			}
			pos := closurePosition(t, f, proj.ID, nodeID)
			if pos.X != 10 || pos.Y != 20 || pos.ZIndex != created.ZIndex {
				t.Fatalf("restored created position = %#v, want original", pos)
			}
		case undo.KindMoveNodes:
			if res.TargetNodeID != nodeID || res.OpensConfig {
				t.Fatalf("redo[%d] = %#v, want target %s without config", index, res, nodeID)
			}
			pos := closurePosition(t, f, proj.ID, nodeID)
			if pos.X != movedX || pos.Y != movedY || pos.ZIndex != movedZ {
				t.Fatalf("position after redo move = %#v, want (%v,%v,%v)", pos, movedX, movedY, movedZ)
			}
		case undo.KindAddReference:
			if res.TargetNodeID != target.Node.ID || res.OpensConfig {
				t.Fatalf("redo[%d] = %#v, want target %s without config", index, res, target.Node.ID)
			}
			assertWireSlot(t, true)
		case undo.KindEditConfig:
			if res.TargetNodeID != target.Node.ID || !res.OpensConfig {
				t.Fatalf("redo[%d] = %#v, want target %s opens config", index, res, target.Node.ID)
			}
			assertPromptState(t, true)
		}
		wantRedoDepth := len(redoKinds) - 1 - index
		if res.State.Depth != index+1 || res.State.NextKind != wantKind ||
			res.State.CanRedo != (wantRedoDepth > 0) || res.State.RedoDepth != wantRedoDepth {
			t.Fatalf("redo[%d] state = %#v", index, res.State)
		}
	}
	state, err = f.undo.State(ctx, proj.ID)
	if err != nil || !state.CanUndo || state.Depth != 4 || state.NextKind != undo.KindEditConfig ||
		state.CanRedo || state.RedoDepth != 0 {
		t.Fatalf("state after chain redo = %#v, err=%v", state, err)
	}
	assertPromptState(t, true)
	assertWireSlot(t, true)
}

func TestRedoReferenceSlotOccupiedByIndependentAssetSkipsPromptBinding(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	ctx := f.ctx
	provider := createTimelineProvider(t, f, "槽位占用提示词守卫账号")
	proj := f.createProject(t, "槽位占用提示词守卫")
	sourceAsset := f.importPNG(t, proj.ID, "conflict-source.png", 2)
	source, err := f.projects.CreateCanvasNodeFromAsset(ctx, proj.ID, sourceAsset.ID, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	target, err := f.projects.CreateCanvasNode(ctx, proj.ID, "image", 300, 0)
	if err != nil {
		t.Fatal(err)
	}
	seedImageConfig(t, f, target.Node.ID, provider.ID, "初始提示词", map[string]string{"aspect_ratio": "1:1"})
	if err := f.undo.AddNodeReference(ctx, source.Node.ID, target.Node.ID); err != nil {
		t.Fatal(err)
	}
	slots := wireSlotsOf(t, f, target.Node.ID)
	if len(slots) != 1 || slots[0].ID == "" {
		t.Fatalf("initial wire slots = %#v", slots)
	}
	s1 := slots[0].ID
	initialConfig, err := f.nodes.GetNodeConfig(ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	baseline := generation.ClonePromptTokens(initialConfig.Prompt)
	finalPrompt := []generation.PromptToken{
		{Type: generation.PromptTokenTypeText, Text: "参考 "},
		{Type: generation.PromptTokenTypeRef, SlotID: s1, FallbackLabel: source.Node.Name},
	}
	if _, err := f.undo.CommitPromptEdit(ctx, target.Node.ID, initialConfig.Revision, baseline, finalPrompt); err != nil {
		t.Fatal(err)
	}
	if valid, err := validateNodeConfigStored(t, ctx, f.nodes, target.Node.ID); err != nil || !valid.Valid {
		t.Fatalf("initial prompt validation = %#v, err=%v", valid, err)
	}

	undoPrompt, err := f.undo.Undo(ctx, proj.ID)
	if err != nil || !undoPrompt.Applied || undoPrompt.Kind != undo.KindEditConfig ||
		undoPrompt.TargetNodeID != target.Node.ID || !undoPrompt.OpensConfig ||
		undoPrompt.State.RedoDepth != 1 || undoPrompt.State.NextRedoKind != undo.KindEditConfig {
		t.Fatalf("undo prompt = %#v, err=%v", undoPrompt, err)
	}
	afterUndoPrompt, err := f.nodes.GetNodeConfig(ctx, target.Node.ID)
	if err != nil || !generation.PromptTokensEqual(afterUndoPrompt.Prompt, baseline) {
		t.Fatalf("prompt after undo = %#v, err=%v", afterUndoPrompt.Prompt, err)
	}
	if got := wireSlotsOf(t, f, target.Node.ID); len(got) != 1 || got[0].ID != s1 {
		t.Fatalf("wire slots after prompt undo = %#v, want %s", got, s1)
	}

	undoRef, err := f.undo.Undo(ctx, proj.ID)
	if err != nil || !undoRef.Applied || undoRef.Kind != undo.KindAddReference ||
		undoRef.TargetNodeID != target.Node.ID || undoRef.OpensConfig ||
		undoRef.State.RedoDepth != 2 || undoRef.State.NextRedoKind != undo.KindAddReference {
		t.Fatalf("undo reference = %#v, err=%v", undoRef, err)
	}
	if got := wireSlotsOf(t, f, target.Node.ID); len(got) != 0 {
		t.Fatalf("wire slots after reference undo = %#v, want empty", got)
	}

	// 外部独立素材占用原连线槽位 s1；随后重做连线应分配新槽位 s2
	occupied := f.importPNG(t, proj.ID, "occupied-slot.png", 9)
	occupiedConfig, err := f.nodes.GetNodeConfig(ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !generation.PromptTokensEqual(occupiedConfig.Prompt, baseline) {
		t.Fatalf("prompt before external occupy = %#v, want baseline", occupiedConfig.Prompt)
	}
	occupiedConfig.References = []node.ReferenceSlot{{
		ID: s1, Kind: "independent_asset", AssetID: occupied.ID, Role: "reference",
	}}
	if _, err := f.nodes.SaveNodeConfig(ctx, target.Node.ID, occupiedConfig); err != nil {
		t.Fatal(err)
	}

	redoRef, err := f.undo.Redo(ctx, proj.ID)
	if err != nil || !redoRef.Applied || redoRef.Kind != undo.KindAddReference ||
		redoRef.TargetNodeID != target.Node.ID || redoRef.OpensConfig || redoRef.NoticeCode != "" ||
		redoRef.State.RedoDepth != 1 || redoRef.State.NextRedoKind != undo.KindEditConfig {
		t.Fatalf("redo reference with occupied slot = %#v, err=%v", redoRef, err)
	}
	restoredWire := wireSlotsOf(t, f, target.Node.ID)
	if len(restoredWire) != 1 || restoredWire[0].SourceNodeID != source.Node.ID {
		t.Fatalf("restored wire slots = %#v", restoredWire)
	}
	s2 := restoredWire[0].ID
	if s2 == "" || s2 == s1 {
		t.Fatalf("restored slot id = %q, want fresh id != %q", s2, s1)
	}
	afterRedoRef, err := f.nodes.GetNodeConfig(ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	occupiedIntact := false
	for _, slot := range afterRedoRef.References {
		if slot.Kind == "independent_asset" && slot.ID == s1 && slot.AssetID == occupied.ID {
			occupiedIntact = true
		}
	}
	if !occupiedIntact {
		t.Fatalf("occupied independent slot lost: %#v", afterRedoRef.References)
	}

	// 重做提示词时 s1 来源已变为独立素材：守卫跳过提示词恢复并消耗重做死项
	redoPrompt, err := f.undo.Redo(ctx, proj.ID)
	if err != nil || redoPrompt.Applied || redoPrompt.Kind != undo.KindEditConfig ||
		redoPrompt.TargetNodeID != target.Node.ID || !redoPrompt.OpensConfig ||
		redoPrompt.NoticeCode != undo.NoticePromptEditedSkipped ||
		redoPrompt.State.CanRedo || redoPrompt.State.RedoDepth != 0 ||
		!redoPrompt.State.CanUndo || redoPrompt.State.Depth != 1 ||
		redoPrompt.State.NextKind != undo.KindAddReference {
		t.Fatalf("redo prompt with occupied slot = %#v, err=%v", redoPrompt, err)
	}
	safeConfig, err := f.nodes.GetNodeConfig(ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !generation.PromptTokensEqual(safeConfig.Prompt, baseline) {
		t.Fatalf("prompt silently rebound: %#v, want baseline %#v", safeConfig.Prompt, baseline)
	}
	for _, token := range safeConfig.Prompt {
		if token.Type == generation.PromptTokenTypeRef {
			t.Fatalf("safe prompt still has ref token: %#v", safeConfig.Prompt)
		}
	}
	safeIndependent := false
	for _, slot := range safeConfig.References {
		if slot.Kind == "independent_asset" && slot.ID == s1 && slot.AssetID == occupied.ID {
			safeIndependent = true
		}
	}
	if !safeIndependent {
		t.Fatalf("occupied independent slot changed after skipped prompt: %#v", safeConfig.References)
	}
	if valid, err := validateNodeConfigStored(t, ctx, f.nodes, target.Node.ID); err != nil || hasPromptRefIssue(valid) {
		t.Fatalf("safe config validation = %#v, err=%v", valid, err)
	} else {
		for _, issue := range valid.Errors {
			if issue.Field == "prompt" {
				t.Fatalf("safe config has prompt validation error: %#v", issue)
			}
		}
	}
}

func closurePosition(t *testing.T, f *undoFixture, projectID, nodeID string) project.Position {
	t.Helper()
	positions, err := f.projects.GetCanvasPositions(f.ctx, projectID, []string{nodeID})
	if err != nil || len(positions) != 1 {
		t.Fatalf("positions for %s = %#v, err=%v", nodeID, positions, err)
	}
	return positions[0]
}

func closureNodeExists(t *testing.T, f *undoFixture, nodeID string) bool {
	t.Helper()
	_, err := f.nodes.GetNode(f.ctx, nodeID)
	if err == nil {
		return true
	}
	if appErr, ok := platform.AsAppError(err); ok && appErr.Code == "node_not_found" {
		return false
	}
	t.Fatalf("GetNode(%s) unexpected err = %v", nodeID, err)
	return false
}
