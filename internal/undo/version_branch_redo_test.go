package undo_test

import (
	"errors"
	"math"
	"reflect"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
)

func seedVersionNodeWithMetadata(
	t *testing.T,
	f *undoFixture,
	projectID string,
	providerID string,
	refAssets []asset.Asset,
	withMetadata bool,
) (sourceID, versionID string, outputAsset asset.Asset) {
	t.Helper()
	source, err := f.projects.CreateCanvasNode(f.ctx, projectID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.RenameNode(f.ctx, source.Node.ID, "分叉源"); err != nil {
		t.Fatal(err)
	}
	outputAsset = f.importPNG(t, projectID, "branch-out.png", 9)
	versionID = "ver-" + outputAsset.ID
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{
		{
			SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at)
				VALUES(?,?,?,NULL,2,?,100)`,
			Args: []any{versionID, projectID, source.Node.ID, outputAsset.ID},
		},
		{
			SQL:  "UPDATE nodes SET current_asset_id=?,selected_version_id=?,type_locked=1,next_version_number=3 WHERE id=?",
			Args: []any{outputAsset.ID, versionID, source.Node.ID},
		},
	}); err != nil {
		t.Fatal(err)
	}
	if withMetadata {
		inputs := make([]asset.AssetMetadataInput, 0, len(refAssets))
		tokens := []asset.ArchivedPromptToken{asset.NewArchivedTextToken("分支配方 ")}
		for index, ref := range refAssets {
			inputs = append(inputs, asset.AssetMetadataInput{
				SlotIndex: index, Role: "reference", Kind: "image", Name: ref.Name,
				InputAssetID: ref.ID, InputBlobID: ref.BlobID,
			})
			tokens = append(tokens, asset.NewArchivedRefToken(index, ref.Name))
		}
		if err := f.assets.RecordAssetMetadata(f.ctx, asset.AssetMetadata{
			AssetID: outputAsset.ID, ProjectID: projectID, ProviderID: providerID,
			ModelID: "MiniMax-H3-Image", InputMode: "reference",
			Prompt: tokens, ParamsJSON: `{"aspect_ratio":"16:9","resolution":"2K"}`,
			Inputs: inputs,
		}); err != nil {
			t.Fatal(err)
		}
	}
	return source.Node.ID, versionID, outputAsset
}

func firstUndoProviderID(t *testing.T, f *undoFixture) string {
	t.Helper()
	provider, err := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{
		Name: "MiniMax", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxUndoModels(),
	})
	if err != nil {
		t.Fatal(err)
	}
	return provider.ID
}

func TestVersionBranchUndoRedoAndStackRules(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	pid := firstUndoProviderID(t, f)
	proj := f.createProject(t, "版本拉出撤销重做")
	ref := f.importPNG(t, proj.ID, "ref-1.png", 3)
	sourceID, versionID, _ := seedVersionNodeWithMetadata(t, f, proj.ID, pid, []asset.Asset{ref}, true)

	// 先制造一个重做项，验证失败拉出不清空重做栈，成功拉出才清空重做栈
	if _, err := f.undo.RenameNode(f.ctx, sourceID, "临时名"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.Undo(f.ctx, proj.ID); err != nil {
		t.Fatal(err)
	}
	stateBefore, err := f.undo.State(f.ctx, proj.ID)
	if err != nil || !stateBefore.CanRedo || stateBefore.RedoDepth != 1 {
		t.Fatalf("state before = %#v, err=%v", stateBefore, err)
	}
	depthBefore := stateBefore.Depth

	if _, err := f.undo.CreateCanvasNodeFromVersion(f.ctx, proj.ID, sourceID, versionID, math.NaN(), 0); err == nil {
		t.Fatal("invalid position succeeded")
	}
	if _, err := f.undo.CreateCanvasNodeFromVersion(f.ctx, proj.ID, sourceID, "missing-ver", 10, 20); err == nil {
		t.Fatal("missing version succeeded")
	}
	stateAfterFail, err := f.undo.State(f.ctx, proj.ID)
	if err != nil || stateAfterFail.Depth != depthBefore || !stateAfterFail.CanRedo || stateAfterFail.RedoDepth != 1 {
		t.Fatalf("state after failed branch = %#v, want depth=%d redo=1", stateAfterFail, depthBefore)
	}

	recorder := testkit.NewChangeRecorder(t, f.changes)
	sourceBefore, err := f.nodes.GetNode(f.ctx, sourceID)
	if err != nil {
		t.Fatal(err)
	}
	versionsBefore, err := f.nodes.ListNodeVersions(f.ctx, sourceID)
	if err != nil {
		t.Fatal(err)
	}

	branched, err := f.undo.CreateCanvasNodeFromVersion(f.ctx, proj.ID, sourceID, versionID, 240, 80)
	if err != nil {
		t.Fatal(err)
	}
	full, err := f.nodes.GetNode(f.ctx, branched.Node.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	stateAfterCreate, err := f.undo.State(f.ctx, proj.ID)
	if err != nil || !stateAfterCreate.CanUndo || stateAfterCreate.NextKind != undo.KindCreateNode ||
		stateAfterCreate.CanRedo || stateAfterCreate.RedoDepth != 0 {
		t.Fatalf("state after branch = %#v, err=%v", stateAfterCreate, err)
	}
	hasUndoEvent := false
	for _, ev := range recorder.Snapshot() {
		if ev.Resource == platform.UndoResource && ev.ID == proj.ID && ev.Kind == "updated" {
			hasUndoEvent = true
			break
		}
	}
	if !hasUndoEvent {
		t.Fatalf("missing undo resource change event: %#v", recorder.Snapshot())
	}

	// 撤销删除新节点并保持原节点与版本完好
	undone, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !undone.Applied || undone.Kind != undo.KindCreateNode || undone.OpensConfig {
		t.Fatalf("undo branch = %#v, err=%v", undone, err)
	}
	if _, err := f.nodes.GetNode(f.ctx, branched.Node.Node.ID); err == nil {
		t.Fatal("branched node survived undo")
	}
	sourceAfterUndo, err := f.nodes.GetNode(f.ctx, sourceID)
	if err != nil {
		t.Fatal(err)
	}
	versionsAfterUndo, err := f.nodes.ListNodeVersions(f.ctx, sourceID)
	if err != nil {
		t.Fatal(err)
	}
	if sourceAfterUndo.SelectedVersionID != sourceBefore.SelectedVersionID ||
		sourceAfterUndo.CurrentAssetID != sourceBefore.CurrentAssetID ||
		!reflect.DeepEqual(versionsAfterUndo, versionsBefore) {
		t.Fatalf("source mutated after undo: %#v vs %#v", sourceAfterUndo, sourceBefore)
	}

	// 重做按原 ID/坐标/名称/内容/配置精确复活
	restored := assertCreateRedoRestores(t, f, proj.ID, branched.Node, full)
	if restored.Config == nil ||
		restored.Config.ProviderID != pid ||
		restored.Config.ModelID != "MiniMax-H3-Image" ||
		restored.Config.Params["aspect_ratio"] != "16:9" ||
		len(restored.Config.References) != 1 ||
		restored.Config.References[0].ID != full.Config.References[0].ID ||
		restored.Config.References[0].AssetID != ref.ID ||
		len(restored.Config.Prompt) != 2 ||
		restored.Config.Prompt[1].SlotID != full.Config.References[0].ID {
		t.Fatalf("restored branched config = %#v, want %#v", restored.Config, full.Config)
	}

	// 新节点已产生生成成果后撤销触发 create_skipped_has_outputs
	insertSucceededTaskForTest(t, f, proj.ID, branched.Node.Node.ID, "image", "branch-out-task")
	guarded, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || guarded.Applied || guarded.Kind != undo.KindCreateNode ||
		guarded.NoticeCode != undo.NoticeCreateSkippedHasOutputs || guarded.State.CanRedo {
		t.Fatalf("guarded undo = %#v, err=%v", guarded, err)
	}
	if _, err := f.nodes.GetNode(f.ctx, branched.Node.Node.ID); err != nil {
		t.Fatalf("branched node lost after guarded undo: %v", err)
	}
}

func TestVersionBranchRedoAssetGuardsAndFallback(t *testing.T) {
	t.Parallel()

	t.Run("primary_asset_deleted_returns_err_restore_media_deleted", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "主成果永久删除")
		sourceID, versionID, outputAsset := seedVersionNodeWithMetadata(t, f, proj.ID, "", nil, false)
		branched, err := f.undo.CreateCanvasNodeFromVersion(f.ctx, proj.ID, sourceID, versionID, 120, 60)
		if err != nil {
			t.Fatal(err)
		}
		if branched.ConfigRestored || branched.ConfigFallbackReason != node.VersionBranchConfigFallbackMissing {
			t.Fatalf("fallback branched = %#v", branched)
		}
		// 撤销新节点，同时移除源节点及版本行以便永久删除共享主素材
		if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied {
			t.Fatalf("undo branch = %#v, err=%v", res, err)
		}
		if _, err := f.projects.DeleteCanvasSelection(f.ctx, proj.ID, []string{sourceID}, nil); err != nil {
			t.Fatal(err)
		}
		deleteUnusedAssetForTest(t, f, outputAsset.ID)

		redone, err := f.undo.Redo(f.ctx, proj.ID)
		if !errors.Is(err, node.ErrRestoreMediaDeleted) || redone.Applied {
			t.Fatalf("redo with deleted primary asset = %#v, err=%v, want ErrRestoreMediaDeleted", redone, err)
		}
		if state, stateErr := f.undo.State(f.ctx, proj.ID); stateErr != nil || state.CanRedo || state.RedoDepth != 0 {
			t.Fatalf("redo stack not consumed: %#v, err=%v", state, stateErr)
		}
		if _, err := f.nodes.GetNode(f.ctx, branched.Node.Node.ID); err == nil {
			t.Fatal("empty node resurrected despite deleted primary asset")
		}
	})

	t.Run("ancillary_ref_deleted_restores_with_skipped", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		pid := firstUndoProviderID(t, f)
		proj := f.createProject(t, "附属参考删除重做")
		missingRef := f.importPNG(t, proj.ID, "missing-ref.png", 5)
		liveRef := f.importPNG(t, proj.ID, "live-ref.png", 6)
		sourceID, versionID, outputAsset := seedVersionNodeWithMetadata(t, f, proj.ID, pid, []asset.Asset{missingRef, liveRef}, true)
		branched, err := f.undo.CreateCanvasNodeFromVersion(f.ctx, proj.ID, sourceID, versionID, 180, 90)
		if err != nil {
			t.Fatal(err)
		}
		if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied {
			t.Fatalf("undo branch = %#v, err=%v", res, err)
		}
		// 仅经二级确认脱离历史元数据引用并删除附属参考素材（主成果仍存活）
		deleted, err := f.assets.DeleteProjectAsset(f.ctx, missingRef.ID, []string{outputAsset.ID}, true)
		if err != nil || !deleted.Deleted {
			t.Fatalf("delete ancillary asset %s = %#v, err=%v", missingRef.ID, deleted, err)
		}

		redone, err := f.undo.Redo(f.ctx, proj.ID)
		if err != nil || !redone.Applied || redone.Kind != undo.KindCreateNode ||
			redone.TargetNodeID != branched.Node.Node.ID || redone.OpensConfig ||
			redone.NoticeCode != undo.NoticeRestoredWithSkipped || redone.NoticeParams == nil ||
			*redone.NoticeParams != (undo.UndoNoticeParams{SkippedAssets: 1}) {
			t.Fatalf("redo with missing ancillary ref = %#v, err=%v", redone, err)
		}
		restored, err := f.nodes.GetNode(f.ctx, branched.Node.Node.ID)
		if err != nil {
			t.Fatal(err)
		}
		if restored.CurrentAssetID != branched.Node.Node.CurrentAssetID ||
			restored.Config == nil || len(restored.Config.References) != 1 ||
			restored.Config.References[0].AssetID != liveRef.ID {
			t.Fatalf("restored node = %#v", restored)
		}
	})

	t.Run("fallback_branch_round_trip", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "回退配置往返")
		sourceID, versionID, _ := seedVersionNodeWithMetadata(t, f, proj.ID, "", nil, false)
		branched, err := f.undo.CreateCanvasNodeFromVersion(f.ctx, proj.ID, sourceID, versionID, 50, 75)
		if err != nil {
			t.Fatal(err)
		}
		full, err := f.nodes.GetNode(f.ctx, branched.Node.Node.ID)
		if err != nil {
			t.Fatal(err)
		}
		if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied {
			t.Fatalf("undo fallback = %#v, err=%v", res, err)
		}
		restored := assertCreateRedoRestores(t, f, proj.ID, branched.Node, full)
		if restored.Config != nil {
			t.Fatalf("expected nil persisted config on fallback node, got %#v", restored.Config)
		}
	})
}
