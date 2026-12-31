package undo_test

import (
	"slices"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/undo"
)

func TestCandidateCountEditConfigUndoRedo(t *testing.T) {
	t.Parallel()

	t.Run("standalone_patch_preserves_params_and_references", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		provider := createTimelineProvider(t, f, "候选数配置账号")
		proj := f.createProject(t, "候选数独立修改撤销")
		source, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		target, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		refAsset := f.importPNG(t, proj.ID, "ref.png", 9)
		if _, err := f.nodes.FillEmptyNodeFromAsset(f.ctx, source.ID, refAsset.ID); err != nil {
			t.Fatal(err)
		}
		if err := f.nodes.AddNodeReference(f.ctx, source.ID, target.ID); err != nil {
			t.Fatal(err)
		}
		base := seedImageConfig(t, f, target.ID, provider.ID, "初始画面", map[string]string{"aspect_ratio": "16:9"})
		if len(base.References) != 1 || base.CandidateCount != 1 {
			t.Fatalf("seed config = %#v, want 1 ref and CandidateCount=1", base)
		}

		if _, err := f.undo.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
			CandidateCount: intPtr(4),
		}); err != nil {
			t.Fatal(err)
		}
		assertEditConfigRoundTrip(t, f, proj.ID, target.ID, func(stage string) {
			cfg, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
			if err != nil {
				t.Fatal(err)
			}
			wantCount := 1
			if stage == "after" || stage == "redo" {
				wantCount = 4
			}
			if cfg.CandidateCount != wantCount {
				t.Fatalf("stage %s CandidateCount = %d, want %d", stage, cfg.CandidateCount, wantCount)
			}
			if promptText(cfg.Prompt) != "初始画面" || cfg.Params["aspect_ratio"] != "16:9" ||
				len(cfg.References) != 1 || cfg.References[0].ID != base.References[0].ID {
				t.Fatalf("stage %s disturbed unrelated config fields: %#v (base refs=%#v)", stage, cfg, base.References)
			}
		})
	})

	t.Run("combined_prompt_and_candidate_count_patch_is_recorded", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		provider := createTimelineProvider(t, f, "组合补丁账号")
		proj := f.createProject(t, "提示词与候选数同时修改撤销")
		target, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		seedImageConfig(t, f, target.ID, provider.ID, "原提示词", map[string]string{"aspect_ratio": "4:3"})

		if _, err := f.undo.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
			Prompt:         promptTokensPtr("新提示词"),
			CandidateCount: intPtr(3),
		}); err != nil {
			t.Fatal(err)
		}
		assertEditConfigRoundTrip(t, f, proj.ID, target.ID, func(stage string) {
			cfg, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
			if err != nil {
				t.Fatal(err)
			}
			wantPrompt, wantCount := "原提示词", 1
			if stage == "after" || stage == "redo" {
				wantPrompt, wantCount = "新提示词", 3
			}
			if cfg.CandidateCount != wantCount || promptText(cfg.Prompt) != wantPrompt || cfg.Params["aspect_ratio"] != "4:3" {
				t.Fatalf("stage %s config = prompt %q count %d ratio %q, want %q/%d/4:3",
					stage, promptText(cfg.Prompt), cfg.CandidateCount, cfg.Params["aspect_ratio"], wantPrompt, wantCount)
			}
		})
	})

	t.Run("save_node_config_candidate_count_round_trip", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		provider := createTimelineProvider(t, f, "整表保存账号")
		proj := f.createProject(t, "保存配置候选数撤销")
		target, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		cfg := seedImageConfig(t, f, target.ID, provider.ID, "保存画面", map[string]string{"aspect_ratio": "1:1"})
		cfg.CandidateCount = 2
		if _, err := f.undo.SaveNodeConfig(f.ctx, target.ID, cfg); err != nil {
			t.Fatal(err)
		}
		assertEditConfigRoundTrip(t, f, proj.ID, target.ID, func(stage string) {
			got, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
			if err != nil {
				t.Fatal(err)
			}
			wantCount := 1
			if stage == "after" || stage == "redo" {
				wantCount = 2
			}
			if got.CandidateCount != wantCount || got.Params["aspect_ratio"] != "1:1" {
				t.Fatalf("stage %s got count=%d params=%#v, want count=%d", stage, got.CandidateCount, got.Params, wantCount)
			}
		})
	})

	t.Run("select_version_with_config_undo_preserves_out_of_band_candidate_count", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		provider := createTimelineProvider(t, f, "切版配置账号")
		proj := f.createProject(t, "切版配置不误判候选数漂移")
		target, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		out1 := f.importPNG(t, proj.ID, "v1.png", 1)
		out2 := f.importPNG(t, proj.ID, "v2.png", 2)
		f.seedVersion(t, proj.ID, target.ID, "ver-1", "task-1", 1, out1, provider.ID, "image-01", "reference", "第一版提示")
		f.seedVersion(t, proj.ID, target.ID, "ver-2", "task-2", 2, out2, provider.ID, "image-01", "reference", "第二版提示")
		if _, err := f.nodes.SelectNodeVersion(f.ctx, target.ID, "ver-1"); err != nil {
			t.Fatal(err)
		}
		cfg := seedImageConfig(t, f, target.ID, provider.ID, "第一版提示", map[string]string{"aspect_ratio": "1:1"})
		if _, err := f.nodes.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{CandidateCount: intPtr(2)}); err != nil {
			t.Fatal(err)
		}
		preview, err := f.nodes.PreviewConfigOverwrite(f.ctx, target.ID, node.ConfigOverwriteTarget{
			Kind: node.ConfigOverwriteTargetVersion, VersionID: "ver-2",
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.SelectNodeVersionWithConfig(f.ctx, target.ID, "ver-2", true, preview.Basis.Revision, preview.Basis.WireSignature); err != nil {
			t.Fatal(err)
		}
		if _, err := f.nodes.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{CandidateCount: intPtr(4)}); err != nil {
			t.Fatal(err)
		}

		undone, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !undone.Applied || undone.NoticeCode != "" {
			t.Fatalf("undo select_version_with_config = %#v, err=%v", undone, err)
		}
		gotNode, err := f.nodes.GetNode(f.ctx, target.ID)
		if err != nil || gotNode.SelectedVersionID != "ver-1" {
			t.Fatalf("restored node = %#v, err=%v", gotNode, err)
		}
		gotCfg, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		if gotCfg.CandidateCount != 4 || promptText(gotCfg.Prompt) != "第一版提示" || gotCfg.Params["aspect_ratio"] != cfg.Params["aspect_ratio"] {
			t.Fatalf("restored config = %#v, want CandidateCount=4 and prompt=第一版提示", gotCfg)
		}
	})
}

func TestFlatBatchTaskOutcomeGuards(t *testing.T) {
	t.Parallel()

	t.Run("create_node_undo_recognizes_succeeded_batch_sibling_without_versions", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "部分成功拦截新建撤销")
		created, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 10, 20)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
			SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,
				created_at,updated_at,finished_at
			) VALUES('batch-only-0',?,?,?,'batch-only',0,'succeeded','provider','image-01','text-to-image',1,2,2),
			        ('batch-only-1',?,?,?,'batch-only',1,'failed','provider','image-01','text-to-image',1,2,2)`,
			Args: []any{proj.ID, created.Node.ID, generation.NodeKindImage, proj.ID, created.Node.ID, generation.NodeKindImage},
		}}); err != nil {
			t.Fatal(err)
		}

		undone, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || undone.Applied || undone.Kind != undo.KindCreateNode ||
			undone.NoticeCode != undo.NoticeCreateSkippedHasOutputs {
			t.Fatalf("undo create_node with succeeded batch sibling = %#v, err=%v", undone, err)
		}
		if _, err := f.nodes.GetNode(f.ctx, created.Node.ID); err != nil {
			t.Fatalf("node with succeeded batch sibling was unexpectedly deleted: %v", err)
		}
	})

	t.Run("delete_selection_redo_recognizes_succeeded_batch_sibling_without_new_versions", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "部分成功拦截删除重做")
		provider := createTimelineProvider(t, f, "部分成功基线账号")
		created, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		out := f.importPNG(t, proj.ID, "base-v1.png", 1)
		f.seedVersion(t, proj.ID, created.Node.ID, "base-ver-1", "base-task-1", 1, out, provider.ID, "image-01", "text-to-image", "p")
		if _, err := f.undo.DeleteCanvasSelection(f.ctx, proj.ID, []string{created.Node.ID}, nil); err != nil {
			t.Fatal(err)
		}
		if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied {
			t.Fatalf("undo delete_selection = %#v, err=%v", res, err)
		}
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
			SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,
				created_at,updated_at,finished_at
			) VALUES('new-batch-0',?,?,?,'new-batch',0,'succeeded','provider','image-01','text-to-image',3,4,4),
			        ('new-batch-1',?,?,?,'new-batch',1,'failed','provider','image-01','text-to-image',3,4,4)`,
			Args: []any{proj.ID, created.Node.ID, generation.NodeKindImage, proj.ID, created.Node.ID, generation.NodeKindImage},
		}}); err != nil {
			t.Fatal(err)
		}

		redone, err := f.undo.Redo(f.ctx, proj.ID)
		if err != nil || redone.Applied || redone.Kind != undo.KindDeleteSelection ||
			redone.NoticeCode != undo.NoticeDeleteSkippedNewOutputs {
			t.Fatalf("redo delete_selection with succeeded batch sibling = %#v, err=%v", redone, err)
		}
		if _, err := f.nodes.GetNode(f.ctx, created.Node.ID); err != nil {
			t.Fatalf("node with new succeeded batch sibling was unexpectedly deleted: %v", err)
		}
	})
}

func TestSparseBatchDeleteUndoRedoUndoPreservesBatchLinks(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "稀疏部分成功批次恢复")
	created, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 12, 24)
	if err != nil {
		t.Fatal(err)
	}
	nodeID := created.Node.ID
	a0 := f.importPNG(t, proj.ID, "c0.png", 10)
	a2 := f.importPNG(t, proj.ID, "c2.png", 20)
	a3 := f.importPNG(t, proj.ID, "c3.png", 30)

	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{
		{
			SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,
				output_asset_id,created_at,updated_at,finished_at
			) VALUES('sparse-0',?,?,?,'sparse-batch',0,'succeeded','provider','image-01','text-to-image',?,1,2,2),
			        ('sparse-1',?,?,?,'sparse-batch',1,'failed','provider','image-01','text-to-image',NULL,1,2,2),
			        ('sparse-2',?,?,?,'sparse-batch',2,'succeeded','provider','image-01','text-to-image',?,1,2,2),
			        ('sparse-3',?,?,?,'sparse-batch',3,'succeeded','provider','image-01','text-to-image',?,1,2,2)`,
			Args: []any{
				proj.ID, nodeID, generation.NodeKindImage, a0.ID,
				proj.ID, nodeID, generation.NodeKindImage,
				proj.ID, nodeID, generation.NodeKindImage, a2.ID,
				proj.ID, nodeID, generation.NodeKindImage, a3.ID,
			},
		},
		{
			SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at)
				VALUES('ver-0',?,?,'sparse-0',1,?,10),
				      ('ver-2',?,?,'sparse-2',2,?,20),
				      ('ver-3',?,?,'sparse-3',3,?,30)`,
			Args: []any{proj.ID, nodeID, a0.ID, proj.ID, nodeID, a2.ID, proj.ID, nodeID, a3.ID},
		},
		{
			SQL:  `UPDATE nodes SET current_asset_id=?,selected_version_id='ver-2',type_locked=1,next_version_number=4 WHERE id=?`,
			Args: []any{a2.ID, nodeID},
		},
	}); err != nil {
		t.Fatal(err)
	}

	assertSparseVersions := func(stage string) {
		t.Helper()
		restored, err := f.nodes.GetNode(f.ctx, nodeID)
		if err != nil {
			t.Fatalf("%s GetNode: %v", stage, err)
		}
		if restored.SelectedVersionID != "ver-2" || restored.CurrentAssetID != a2.ID || restored.NextVersionNumber != 4 {
			t.Fatalf("%s node = %#v, want selected=ver-2 asset=%s next=4", stage, restored, a2.ID)
		}
		versions, err := f.nodes.ListNodeVersions(f.ctx, nodeID)
		if err != nil {
			t.Fatalf("%s ListNodeVersions: %v", stage, err)
		}
		type versionKey struct {
			id         string
			taskID     string
			batchID    string
			batchIndex int
			number     int
			assetID    string
		}
		got := make([]versionKey, len(versions))
		for i, v := range versions {
			got[i] = versionKey{id: v.ID, taskID: v.TaskID, batchID: v.BatchID, batchIndex: v.BatchIndex, number: v.VersionNumber, assetID: v.OutputAssetID}
		}
		want := []versionKey{
			{id: "ver-0", taskID: "sparse-0", batchID: "sparse-batch", batchIndex: 0, number: 1, assetID: a0.ID},
			{id: "ver-2", taskID: "sparse-2", batchID: "sparse-batch", batchIndex: 2, number: 2, assetID: a2.ID},
			{id: "ver-3", taskID: "sparse-3", batchID: "sparse-batch", batchIndex: 3, number: 3, assetID: a3.ID},
		}
		if !slices.Equal(got, want) {
			t.Fatalf("%s versions = %#v, want %#v", stage, got, want)
		}
	}

	if _, err := f.undo.DeleteCanvasSelection(f.ctx, proj.ID, []string{nodeID}, nil); err != nil {
		t.Fatal(err)
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.NoticeCode != "" {
		t.Fatalf("first undo = %#v, err=%v", res, err)
	}
	assertSparseVersions("first-undo")

	if res, err := f.undo.Redo(f.ctx, proj.ID); err != nil || !res.Applied || res.NoticeCode != "" {
		t.Fatalf("redo = %#v, err=%v", res, err)
	}
	if _, err := f.nodes.GetNode(f.ctx, nodeID); err == nil {
		t.Fatal("node survived redo delete")
	}

	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.NoticeCode != "" {
		t.Fatalf("second undo = %#v, err=%v", res, err)
	}
	assertSparseVersions("second-undo")
}
