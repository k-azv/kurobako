package undo_test

import (
	"errors"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/undo"
)

func TestRedoNodeContentPreservesNamesContentAndGuards(t *testing.T) {
	t.Parallel()

	t.Run("empty_media_fill_restores_auto_and_custom_names", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "空节点媒体填充重做名称")

		autoNode, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		originalName := autoNode.Node.Name
		firstAsset := f.importPNG(t, proj.ID, "海报.png", 1)
		filled, err := f.undo.FillEmptyNodeFromAsset(f.ctx, autoNode.Node.ID, firstAsset.ID)
		if err != nil {
			t.Fatal(err)
		}
		if filled.Name != "海报" || !filled.NameIsAuto || !filled.TypeLocked {
			t.Fatalf("filled auto node = %#v", filled)
		}
		undone, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !undone.Applied || undone.Kind != undo.KindNodeContent ||
			undone.TargetNodeID != autoNode.Node.ID || undone.OpensConfig {
			t.Fatalf("undo auto fill = %#v, err=%v", undone, err)
		}
		assertEmptyNodeRestored(t, f, autoNode.Node.ID, originalName, true, false)
		redone, err := f.undo.Redo(f.ctx, proj.ID)
		if err != nil || !redone.Applied || redone.Kind != undo.KindNodeContent ||
			redone.TargetNodeID != autoNode.Node.ID || redone.OpensConfig {
			t.Fatalf("redo auto fill = %#v, err=%v", redone, err)
		}
		restoredAuto, err := f.nodes.GetNode(f.ctx, autoNode.Node.ID)
		if err != nil || restoredAuto.CurrentAssetID != firstAsset.ID || restoredAuto.Name != "海报" ||
			!restoredAuto.NameIsAuto || !restoredAuto.TypeLocked {
			t.Fatalf("restored auto node = %#v, err=%v", restoredAuto, err)
		}

		customNode, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 200, 0)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.RenameNode(f.ctx, customNode.Node.ID, "主图"); err != nil {
			t.Fatal(err)
		}
		secondAsset := f.importPNG(t, proj.ID, "自定义.png", 2)
		filledCustom, err := f.undo.FillEmptyNodeFromAsset(f.ctx, customNode.Node.ID, secondAsset.ID)
		if err != nil {
			t.Fatal(err)
		}
		if filledCustom.Name != "主图" || filledCustom.NameIsAuto {
			t.Fatalf("filled custom node = %#v", filledCustom)
		}
		undone, err = f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !undone.Applied || undone.Kind != undo.KindNodeContent {
			t.Fatalf("undo custom fill = %#v, err=%v", undone, err)
		}
		assertEmptyNodeRestored(t, f, customNode.Node.ID, "主图", false, false)
		redone, err = f.undo.Redo(f.ctx, proj.ID)
		if err != nil || !redone.Applied || redone.Kind != undo.KindNodeContent ||
			redone.TargetNodeID != customNode.Node.ID || redone.OpensConfig {
			t.Fatalf("redo custom fill = %#v, err=%v", redone, err)
		}
		restoredCustom, err := f.nodes.GetNode(f.ctx, customNode.Node.ID)
		if err != nil || restoredCustom.CurrentAssetID != secondAsset.ID || restoredCustom.Name != "主图" ||
			restoredCustom.NameIsAuto || !restoredCustom.TypeLocked {
			t.Fatalf("restored custom node = %#v, err=%v", restoredCustom, err)
		}
	})

	t.Run("replacement_skips_redo_after_async_generation", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "媒体替换后异步成果保护")
		created, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		first := f.importPNG(t, proj.ID, "first.png", 1)
		second := f.importPNG(t, proj.ID, "second.png", 2)
		if _, err := f.undo.SetNodeContent(f.ctx, created.Node.ID, first.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.SetNodeContent(f.ctx, created.Node.ID, second.ID); err != nil {
			t.Fatal(err)
		}
		if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindNodeContent {
			t.Fatalf("undo replacement = %#v, err=%v", res, err)
		}

		provider := createTimelineProvider(t, f, "重做内容保护账号")
		generated := f.importPNG(t, proj.ID, "generated.png", 3)
		f.seedVersion(t, proj.ID, created.Node.ID, "ver-redo-content", "task-redo-content", 1, generated, provider.ID, "image-01", "text", "p")
		skipped, err := f.undo.Redo(f.ctx, proj.ID)
		if err != nil || skipped.Applied || skipped.Kind != undo.KindNodeContent ||
			skipped.NoticeCode != undo.NoticeContentChangedSkipped ||
			skipped.TargetNodeID != created.Node.ID || skipped.OpensConfig || skipped.State.RedoDepth != 0 {
			t.Fatalf("redo replacement after async generation = %#v, err=%v", skipped, err)
		}
		got, err := f.nodes.GetNode(f.ctx, created.Node.ID)
		if err != nil || got.CurrentAssetID != generated.ID || got.SelectedVersionID != "ver-redo-content" {
			t.Fatalf("async generation clobbered by content redo: %#v, err=%v", got, err)
		}
	})

	t.Run("text_content_skips_redo_after_in_place_async_body_update", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "文本内容重做正文保护")
		created, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		emptyAsset, err := f.assets.CreateText(f.ctx, proj.ID, "")
		if err != nil {
			t.Fatal(err)
		}
		replacement, err := f.assets.CreateText(f.ctx, proj.ID, "替换正文")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.SetNodeContent(f.ctx, created.Node.ID, emptyAsset.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.SetNodeContent(f.ctx, created.Node.ID, replacement.ID); err != nil {
			t.Fatal(err)
		}
		if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindNodeContent {
			t.Fatalf("undo text replacement = %#v, err=%v", res, err)
		}
		generated, err := f.nodes.UpdateTextNodeBody(f.ctx, created.Node.ID, "异步生成正文")
		if err != nil {
			t.Fatal(err)
		}
		if generated.CurrentAssetID != emptyAsset.ID || generated.TextBody != "异步生成正文" {
			t.Fatalf("expected in-place generation = %#v", generated)
		}
		skipped, err := f.undo.Redo(f.ctx, proj.ID)
		if err != nil || skipped.Applied || skipped.Kind != undo.KindNodeContent ||
			skipped.NoticeCode != undo.NoticeContentChangedSkipped ||
			skipped.TargetNodeID != created.Node.ID || skipped.OpensConfig || skipped.State.RedoDepth != 0 {
			t.Fatalf("redo text content after in-place generation = %#v, err=%v", skipped, err)
		}
		got, err := f.nodes.GetNode(f.ctx, created.Node.ID)
		if err != nil || got.CurrentAssetID != emptyAsset.ID || got.TextBody != "异步生成正文" {
			t.Fatalf("generated text clobbered by content redo: %#v, err=%v", got, err)
		}
	})

	t.Run("deleted_target_asset_consumes_redo_entry", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "重做目标素材已删除")
		created, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		first := f.importPNG(t, proj.ID, "first.png", 1)
		second := f.importPNG(t, proj.ID, "second.png", 2)
		if _, err := f.undo.SetNodeContent(f.ctx, created.Node.ID, first.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.SetNodeContent(f.ctx, created.Node.ID, second.ID); err != nil {
			t.Fatal(err)
		}
		if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied {
			t.Fatalf("undo replacement = %#v, err=%v", res, err)
		}
		if err := f.assets.DeleteAsset(f.ctx, second.ID); err != nil {
			t.Fatal(err)
		}
		res, err := f.undo.Redo(f.ctx, proj.ID)
		if !errors.Is(err, asset.ErrAssetNotFound) || res.Applied || res.State.RedoDepth != 0 {
			t.Fatalf("redo with deleted target asset = %#v, err=%v", res, err)
		}
	})
}

func TestRedoTextBodyRoundTripsAndGuards(t *testing.T) {
	t.Parallel()

	t.Run("selected_version_pointer_round_trip", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "文本版本指针重做")
		created, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		versionAsset, err := f.assets.CreateText(f.ctx, proj.ID, "版本正文")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
			SQL: `INSERT INTO generation_versions(
				id,project_id,node_id,task_id,version_number,output_asset_id,created_at
			) VALUES('ver-text-redo',?,?,NULL,1,?,1)`,
			Args: []any{proj.ID, created.Node.ID, versionAsset.ID},
		}}); err != nil {
			t.Fatal(err)
		}
		if _, err := f.nodes.SelectNodeVersion(f.ctx, created.Node.ID, "ver-text-redo"); err != nil {
			t.Fatal(err)
		}
		edited, err := f.undo.UpdateTextNodeBody(f.ctx, created.Node.ID, "编辑版本正文")
		if err != nil {
			t.Fatal(err)
		}
		if edited.CurrentAssetID == versionAsset.ID || edited.SelectedVersionID != "" || edited.TextBody != "编辑版本正文" {
			t.Fatalf("edited version node = %#v", edited)
		}
		undone, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !undone.Applied || undone.Kind != undo.KindTextBody ||
			undone.TargetNodeID != created.Node.ID || undone.OpensConfig {
			t.Fatalf("undo version edit = %#v, err=%v", undone, err)
		}
		restored, err := f.nodes.GetNode(f.ctx, created.Node.ID)
		if err != nil || restored.CurrentAssetID != versionAsset.ID ||
			restored.SelectedVersionID != "ver-text-redo" || restored.TextBody != "版本正文" {
			t.Fatalf("restored version node = %#v, err=%v", restored, err)
		}
		redone, err := f.undo.Redo(f.ctx, proj.ID)
		if err != nil || !redone.Applied || redone.Kind != undo.KindTextBody ||
			redone.TargetNodeID != created.Node.ID || redone.OpensConfig {
			t.Fatalf("redo version edit = %#v, err=%v", redone, err)
		}
		redoneNode, err := f.nodes.GetNode(f.ctx, created.Node.ID)
		if err != nil || redoneNode.CurrentAssetID != edited.CurrentAssetID ||
			redoneNode.SelectedVersionID != "" || redoneNode.TextBody != "编辑版本正文" {
			t.Fatalf("redone version node = %#v, err=%v", redoneNode, err)
		}
	})

	t.Run("external_in_place_drift_skips_redo", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "文本重做外部正文漂移")
		created, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.UpdateTextNodeBody(f.ctx, created.Node.ID, "初稿"); err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.UpdateTextNodeBody(f.ctx, created.Node.ID, "二稿"); err != nil {
			t.Fatal(err)
		}
		if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindTextBody {
			t.Fatalf("undo second draft = %#v, err=%v", res, err)
		}
		if _, err := f.nodes.UpdateTextNodeBody(f.ctx, created.Node.ID, "外部生成新稿"); err != nil {
			t.Fatal(err)
		}
		skipped, err := f.undo.Redo(f.ctx, proj.ID)
		if err != nil || skipped.Applied || skipped.Kind != undo.KindTextBody ||
			skipped.NoticeCode != undo.NoticeTextChangedSkipped ||
			skipped.TargetNodeID != created.Node.ID || skipped.OpensConfig || skipped.State.RedoDepth != 0 {
			t.Fatalf("redo after external drift = %#v, err=%v", skipped, err)
		}
		got, err := f.nodes.GetNode(f.ctx, created.Node.ID)
		if err != nil || got.TextBody != "外部生成新稿" {
			t.Fatalf("external text clobbered by redo = %#v, err=%v", got, err)
		}
	})

	t.Run("target_asset_body_guard_blocks_pointer_switch", func(t *testing.T) {
		t.Parallel()

		t.Run("undo", func(t *testing.T) {
			t.Parallel()
			f := newUndoFixture(t)
			proj := f.createProject(t, "文本撤销目标正文漂移")
			created, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 0, 0)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := f.undo.UpdateTextNodeBody(f.ctx, created.Node.ID, "原文"); err != nil {
				t.Fatal(err)
			}
			initial, err := f.nodes.GetNode(f.ctx, created.Node.ID)
			if err != nil {
				t.Fatal(err)
			}
			sharedAssetID := initial.CurrentAssetID
			other, err := f.nodes.CreateNode(f.ctx, proj.ID, "text")
			if err != nil {
				t.Fatal(err)
			}
			if _, err := f.nodes.SetNodeContent(f.ctx, other.ID, sharedAssetID); err != nil {
				t.Fatal(err)
			}
			edited, err := f.undo.UpdateTextNodeBody(f.ctx, created.Node.ID, "改稿")
			if err != nil {
				t.Fatal(err)
			}
			if edited.CurrentAssetID == sharedAssetID {
				t.Fatalf("expected copy-on-write edit: %#v", edited)
			}
			if _, err := f.nodes.UpdateTextNodeBody(f.ctx, other.ID, "外部改写"); err != nil {
				t.Fatal(err)
			}
			skipped, err := f.undo.Undo(f.ctx, proj.ID)
			if err != nil || skipped.Applied || skipped.Kind != undo.KindTextBody ||
				skipped.NoticeCode != undo.NoticeTextChangedSkipped ||
				skipped.TargetNodeID != created.Node.ID || skipped.OpensConfig {
				t.Fatalf("undo pointer switch to mutated asset = %#v, err=%v", skipped, err)
			}
			got, err := f.nodes.GetNode(f.ctx, created.Node.ID)
			if err != nil || got.CurrentAssetID != edited.CurrentAssetID || got.TextBody != "改稿" {
				t.Fatalf("mutated target asset applied by undo = %#v, err=%v", got, err)
			}
		})

		t.Run("redo", func(t *testing.T) {
			t.Parallel()
			f := newUndoFixture(t)
			proj := f.createProject(t, "文本重做目标正文漂移")
			created, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 0, 0)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := f.undo.UpdateTextNodeBody(f.ctx, created.Node.ID, "初稿"); err != nil {
				t.Fatal(err)
			}
			initial, err := f.nodes.GetNode(f.ctx, created.Node.ID)
			if err != nil {
				t.Fatal(err)
			}
			sharedAssetID := initial.CurrentAssetID
			other, err := f.nodes.CreateNode(f.ctx, proj.ID, "text")
			if err != nil {
				t.Fatal(err)
			}
			if _, err := f.nodes.SetNodeContent(f.ctx, other.ID, sharedAssetID); err != nil {
				t.Fatal(err)
			}
			edited, err := f.undo.UpdateTextNodeBody(f.ctx, created.Node.ID, "改稿")
			if err != nil {
				t.Fatal(err)
			}
			if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindTextBody {
				t.Fatalf("undo edited draft = %#v, err=%v", res, err)
			}
			holder, err := f.nodes.CreateNode(f.ctx, proj.ID, "text")
			if err != nil {
				t.Fatal(err)
			}
			if _, err := f.nodes.SetNodeContent(f.ctx, holder.ID, edited.CurrentAssetID); err != nil {
				t.Fatal(err)
			}
			changed, err := f.nodes.UpdateTextNodeBody(f.ctx, holder.ID, "外部改写")
			if err != nil {
				t.Fatal(err)
			}
			if changed.CurrentAssetID != edited.CurrentAssetID {
				t.Fatalf("expected holder in-place edit = %#v", changed)
			}
			skipped, err := f.undo.Redo(f.ctx, proj.ID)
			if err != nil || skipped.Applied || skipped.Kind != undo.KindTextBody ||
				skipped.NoticeCode != undo.NoticeTextChangedSkipped ||
				skipped.TargetNodeID != created.Node.ID || skipped.OpensConfig {
				t.Fatalf("redo pointer switch to mutated asset = %#v, err=%v", skipped, err)
			}
			got, err := f.nodes.GetNode(f.ctx, created.Node.ID)
			if err != nil || got.CurrentAssetID != sharedAssetID || got.TextBody != "初稿" {
				t.Fatalf("mutated target asset applied by redo = %#v, err=%v", got, err)
			}
		})
	})
}

func TestRedoTextBodyCoWRebindChain(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "文本写时复制重做链")
	created, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	mainID := created.Node.ID
	if _, err := f.undo.UpdateTextNodeBody(f.ctx, mainID, "初稿"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.UpdateTextNodeBody(f.ctx, mainID, "二稿"); err != nil {
		t.Fatal(err)
	}
	initial, err := f.nodes.GetNode(f.ctx, mainID)
	if err != nil {
		t.Fatal(err)
	}
	initialAssetID := initial.CurrentAssetID
	other, err := f.nodes.CreateNode(f.ctx, proj.ID, "text")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.SetNodeContent(f.ctx, other.ID, initialAssetID); err != nil {
		t.Fatal(err)
	}
	third, err := f.undo.UpdateTextNodeBody(f.ctx, mainID, "三稿")
	if err != nil {
		t.Fatal(err)
	}
	if third.CurrentAssetID == initialAssetID || third.TextBody != "三稿" {
		t.Fatalf("third draft = %#v", third)
	}

	undo3, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !undo3.Applied || undo3.Kind != undo.KindTextBody || undo3.TargetNodeID != mainID {
		t.Fatalf("undo third draft = %#v, err=%v", undo3, err)
	}
	second, err := f.nodes.GetNode(f.ctx, mainID)
	if err != nil || second.CurrentAssetID != initialAssetID || second.TextBody != "二稿" {
		t.Fatalf("node after undo third = %#v, err=%v", second, err)
	}

	undo2, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !undo2.Applied || undo2.Kind != undo.KindTextBody || undo2.TargetNodeID != mainID {
		t.Fatalf("undo second draft = %#v, err=%v", undo2, err)
	}
	first, err := f.nodes.GetNode(f.ctx, mainID)
	if err != nil || first.CurrentAssetID == initialAssetID || first.TextBody != "初稿" {
		t.Fatalf("node after copy-on-write undo = %#v, err=%v", first, err)
	}
	forkedAssetID := first.CurrentAssetID
	state, err := f.undo.State(f.ctx, proj.ID)
	if err != nil || state.Depth != 1 || state.RedoDepth != 2 ||
		state.NextKind != undo.KindTextBody || state.NextRedoKind != undo.KindTextBody {
		t.Fatalf("state after fork = %#v, err=%v", state, err)
	}
	shared, err := f.nodes.GetNode(f.ctx, other.ID)
	if err != nil || shared.CurrentAssetID != initialAssetID || shared.TextBody != "二稿" {
		t.Fatalf("shared original node mutated = %#v, err=%v", shared, err)
	}

	undo1, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !undo1.Applied || undo1.Kind != undo.KindTextBody {
		t.Fatalf("undo first draft = %#v, err=%v", undo1, err)
	}
	empty, err := f.nodes.GetNode(f.ctx, mainID)
	if err != nil || empty.CurrentAssetID != "" || empty.TextBody != "" {
		t.Fatalf("node after undo first draft = %#v, err=%v", empty, err)
	}

	redo1, err := f.undo.Redo(f.ctx, proj.ID)
	if err != nil || !redo1.Applied || redo1.Kind != undo.KindTextBody || redo1.TargetNodeID != mainID {
		t.Fatalf("redo first draft = %#v, err=%v", redo1, err)
	}
	redoneFirst, err := f.nodes.GetNode(f.ctx, mainID)
	if err != nil || redoneFirst.CurrentAssetID != forkedAssetID || redoneFirst.TextBody != "初稿" {
		t.Fatalf("node after redo first = %#v, err=%v", redoneFirst, err)
	}
	redo2, err := f.undo.Redo(f.ctx, proj.ID)
	if err != nil || !redo2.Applied || redo2.Kind != undo.KindTextBody {
		t.Fatalf("redo second draft = %#v, err=%v", redo2, err)
	}
	redoneSecond, err := f.nodes.GetNode(f.ctx, mainID)
	if err != nil || redoneSecond.CurrentAssetID != forkedAssetID || redoneSecond.TextBody != "二稿" {
		t.Fatalf("node after redo second = %#v, err=%v", redoneSecond, err)
	}
	redo3, err := f.undo.Redo(f.ctx, proj.ID)
	if err != nil || !redo3.Applied || redo3.Kind != undo.KindTextBody {
		t.Fatalf("redo third draft = %#v, err=%v", redo3, err)
	}
	redoneThird, err := f.nodes.GetNode(f.ctx, mainID)
	if err != nil || redoneThird.CurrentAssetID != third.CurrentAssetID || redoneThird.TextBody != "三稿" {
		t.Fatalf("node after redo third = %#v, err=%v", redoneThird, err)
	}
	shared, err = f.nodes.GetNode(f.ctx, other.ID)
	if err != nil || shared.CurrentAssetID != initialAssetID || shared.TextBody != "二稿" {
		t.Fatalf("shared original node mutated after redo chain = %#v, err=%v", shared, err)
	}
}

func TestRedoTextBodyCoWRebindsPendingNodeContentCommand(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "文本写时复制重绑定内容命令")
	created, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	targetID := created.Node.ID
	first, err := f.assets.CreateText(f.ctx, proj.ID, "初始")
	if err != nil {
		t.Fatal(err)
	}
	second, err := f.assets.CreateText(f.ctx, proj.ID, "替换")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.SetNodeContent(f.ctx, targetID, first.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.UpdateTextNodeBody(f.ctx, targetID, "改稿"); err != nil {
		t.Fatal(err)
	}
	other, err := f.nodes.CreateNode(f.ctx, proj.ID, "text")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.SetNodeContent(f.ctx, other.ID, first.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.SetNodeContent(f.ctx, targetID, second.ID); err != nil {
		t.Fatal(err)
	}

	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindNodeContent {
		t.Fatalf("undo replacement = %#v, err=%v", res, err)
	}
	restoredFirst, err := f.nodes.GetNode(f.ctx, targetID)
	if err != nil || restoredFirst.CurrentAssetID != first.ID || restoredFirst.TextBody != "改稿" {
		t.Fatalf("node after undo replacement = %#v, err=%v", restoredFirst, err)
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindTextBody {
		t.Fatalf("undo edit triggering copy-on-write = %#v, err=%v", res, err)
	}
	forked, err := f.nodes.GetNode(f.ctx, targetID)
	if err != nil || forked.CurrentAssetID == first.ID || forked.TextBody != "初始" {
		t.Fatalf("node after copy-on-write fork = %#v, err=%v", forked, err)
	}
	forkedAssetID := forked.CurrentAssetID

	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindNodeContent {
		t.Fatalf("undo original content = %#v, err=%v", res, err)
	}
	empty, err := f.nodes.GetNode(f.ctx, targetID)
	if err != nil || empty.CurrentAssetID != "" || empty.TextBody != "" {
		t.Fatalf("node after undo original content = %#v, err=%v", empty, err)
	}

	if res, err := f.undo.Redo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindNodeContent {
		t.Fatalf("redo original content = %#v, err=%v", res, err)
	}
	redoneOriginal, err := f.nodes.GetNode(f.ctx, targetID)
	if err != nil || redoneOriginal.CurrentAssetID != forkedAssetID || redoneOriginal.TextBody != "初始" {
		t.Fatalf("node after redo original content = %#v, err=%v", redoneOriginal, err)
	}
	if res, err := f.undo.Redo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindTextBody {
		t.Fatalf("redo edit = %#v, err=%v", res, err)
	}
	redoneEdit, err := f.nodes.GetNode(f.ctx, targetID)
	if err != nil || redoneEdit.CurrentAssetID != forkedAssetID || redoneEdit.TextBody != "改稿" {
		t.Fatalf("node after redo edit = %#v, err=%v", redoneEdit, err)
	}
	if res, err := f.undo.Redo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindNodeContent {
		t.Fatalf("redo replacement = %#v, err=%v", res, err)
	}
	final, err := f.nodes.GetNode(f.ctx, targetID)
	if err != nil || final.CurrentAssetID != second.ID || final.TextBody != "替换" {
		t.Fatalf("node after redo replacement = %#v, err=%v", final, err)
	}
	shared, err := f.nodes.GetNode(f.ctx, other.ID)
	if err != nil || shared.CurrentAssetID != first.ID || shared.TextBody != "改稿" {
		t.Fatalf("shared original node mutated = %#v, err=%v", shared, err)
	}
}
