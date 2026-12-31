package undo_test

import (
	"errors"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/undo"
)

func TestRedoSelectVersionChainRoundTrip(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	provider := createTimelineProvider(t, f, "版本切换链账号")
	proj := f.createProject(t, "版本切换链")
	target, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
	if err != nil {
		t.Fatal(err)
	}
	a1 := f.importPNG(t, proj.ID, "chain-v1.png", 1)
	a2 := f.importPNG(t, proj.ID, "chain-v2.png", 2)
	a3 := f.importPNG(t, proj.ID, "chain-v3.png", 3)
	f.seedVersion(t, proj.ID, target.ID, "ver-1", "task-1", 1, a1, provider.ID, "image-01", "reference", "版本一")
	f.seedVersion(t, proj.ID, target.ID, "ver-2", "task-2", 2, a2, provider.ID, "image-01", "reference", "版本二")
	f.seedVersion(t, proj.ID, target.ID, "ver-3", "task-3", 3, a3, provider.ID, "image-01", "reference", "版本三")
	if _, err := f.undo.SelectNodeVersion(f.ctx, target.ID, "ver-1"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.SelectNodeVersion(f.ctx, target.ID, "ver-2"); err != nil {
		t.Fatal(err)
	}
	assertVersion := func(stage, wantVersion, wantAsset string) {
		t.Helper()
		got, err := f.nodes.GetNode(f.ctx, target.ID)
		if err != nil || got.SelectedVersionID != wantVersion || got.CurrentAssetID != wantAsset {
			t.Fatalf("stage %s node = %#v, err=%v", stage, got, err)
		}
	}
	assertVersion("after", "ver-2", a2.ID)
	firstUndo, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !firstUndo.Applied || firstUndo.Kind != undo.KindSelectVersion ||
		firstUndo.TargetNodeID != target.ID || firstUndo.OpensConfig || firstUndo.NoticeCode != "" {
		t.Fatalf("first undo select_version = %#v, err=%v", firstUndo, err)
	}
	assertVersion("undo1", "ver-1", a1.ID)
	secondUndo, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !secondUndo.Applied || secondUndo.Kind != undo.KindSelectVersion || secondUndo.OpensConfig {
		t.Fatalf("second undo select_version = %#v, err=%v", secondUndo, err)
	}
	assertVersion("undo2", "ver-3", a3.ID)
	firstRedo, err := f.undo.Redo(f.ctx, proj.ID)
	if err != nil || !firstRedo.Applied || firstRedo.Kind != undo.KindSelectVersion ||
		firstRedo.TargetNodeID != target.ID || firstRedo.OpensConfig {
		t.Fatalf("first redo select_version = %#v, err=%v", firstRedo, err)
	}
	assertVersion("redo1", "ver-1", a1.ID)
	secondRedo, err := f.undo.Redo(f.ctx, proj.ID)
	if err != nil || !secondRedo.Applied || secondRedo.Kind != undo.KindSelectVersion || secondRedo.OpensConfig {
		t.Fatalf("second redo select_version = %#v, err=%v", secondRedo, err)
	}
	assertVersion("redo2", "ver-2", a2.ID)
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindSelectVersion {
		t.Fatalf("third undo select_version = %#v, err=%v", res, err)
	}
	assertVersion("undo3", "ver-1", a1.ID)
}

func TestRedoSelectVersionWithConfigChainAndPermanentNarrowing(t *testing.T) {
	t.Parallel()

	t.Run("chain_round_trip", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		provider := createTimelineProvider(t, f, "版本配置链重做账号")
		proj := f.createProject(t, "版本配置链重做")
		target, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		a1 := f.importPNG(t, proj.ID, "vc-v1.png", 1)
		a2 := f.importPNG(t, proj.ID, "vc-v2.png", 2)
		f.seedVersion(t, proj.ID, target.ID, "ver-1", "task-1", 1, a1, provider.ID, "image-01", "reference", "版本一提示词")
		f.seedVersion(t, proj.ID, target.ID, "ver-2", "task-2", 2, a2, provider.ID, "image-01", "reference", "版本二提示词")
		draft := seedImageConfig(t, f, target.ID, provider.ID, "草稿提示词", map[string]string{"aspect_ratio": "1:1"})
		switched1, err := f.undo.SelectNodeVersionWithConfig(f.ctx, target.ID, "ver-1", true, int64(draft.Revision), "[]")
		if err != nil || switched1.UndoCommandID == "" {
			t.Fatalf("switch v1 = %#v, err=%v", switched1, err)
		}
		switched2, err := f.undo.SelectNodeVersionWithConfig(f.ctx, target.ID, "ver-2", true, int64(switched1.ApplyResult.Config.Revision), "[]")
		if err != nil || switched2.UndoCommandID == "" {
			t.Fatalf("switch v2 = %#v, err=%v", switched2, err)
		}
		assertState := func(stage, wantVersion, wantPrompt string) {
			t.Helper()
			gotNode, err := f.nodes.GetNode(f.ctx, target.ID)
			if err != nil || gotNode.SelectedVersionID != wantVersion {
				t.Fatalf("stage %s node = %#v, err=%v", stage, gotNode, err)
			}
			gotConfig, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
			if err != nil || promptText(gotConfig.Prompt) != wantPrompt {
				t.Fatalf("stage %s config prompt = %q, want %q, err=%v", stage, promptText(gotConfig.Prompt), wantPrompt, err)
			}
		}
		assertState("after", "ver-2", "版本二提示词")
		undo1, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !undo1.Applied || undo1.Kind != undo.KindSelectVersionWithConfig ||
			undo1.TargetNodeID != target.ID || !undo1.OpensConfig || undo1.NoticeCode != "" {
			t.Fatalf("undo1 = %#v, err=%v", undo1, err)
		}
		assertState("undo1", "ver-1", "版本一提示词")
		undo2, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !undo2.Applied || undo2.Kind != undo.KindSelectVersionWithConfig ||
			undo2.TargetNodeID != target.ID || !undo2.OpensConfig || undo2.NoticeCode != "" {
			t.Fatalf("undo2 = %#v, err=%v", undo2, err)
		}
		assertState("undo2", "ver-2", "草稿提示词")
		redo1, err := f.undo.Redo(f.ctx, proj.ID)
		if err != nil || !redo1.Applied || redo1.Kind != undo.KindSelectVersionWithConfig ||
			redo1.TargetNodeID != target.ID || !redo1.OpensConfig || redo1.NoticeCode != "" {
			t.Fatalf("redo1 = %#v, err=%v", redo1, err)
		}
		assertState("redo1", "ver-1", "版本一提示词")
		redo2, err := f.undo.Redo(f.ctx, proj.ID)
		if err != nil || !redo2.Applied || redo2.Kind != undo.KindSelectVersionWithConfig ||
			redo2.TargetNodeID != target.ID || !redo2.OpensConfig || redo2.NoticeCode != "" {
			t.Fatalf("redo2 = %#v, err=%v", redo2, err)
		}
		assertState("redo2", "ver-2", "版本二提示词")
		undo3, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !undo3.Applied || undo3.Kind != undo.KindSelectVersionWithConfig || !undo3.OpensConfig {
			t.Fatalf("undo3 = %#v, err=%v", undo3, err)
		}
		assertState("undo3", "ver-1", "版本一提示词")
	})

	t.Run("config_skipped_permanently_narrows_inverse", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		provider := createTimelineProvider(t, f, "配置跳过收缩账号")
		proj := f.createProject(t, "配置跳过收缩")
		target, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		a1 := f.importPNG(t, proj.ID, "narrow-v1.png", 3)
		a2 := f.importPNG(t, proj.ID, "narrow-v2.png", 4)
		f.seedVersion(t, proj.ID, target.ID, "ver-1", "task-1", 1, a1, provider.ID, "image-01", "reference", "版本一提示词")
		f.seedVersion(t, proj.ID, target.ID, "ver-2", "task-2", 2, a2, provider.ID, "image-01", "reference", "版本二提示词")
		draft := seedImageConfig(t, f, target.ID, provider.ID, "草稿提示词", map[string]string{"aspect_ratio": "1:1"})
		if _, err := f.undo.SelectNodeVersionWithConfig(f.ctx, target.ID, "ver-1", true, int64(draft.Revision), "[]"); err != nil {
			t.Fatal(err)
		}
		if _, err := f.nodes.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
			Prompt: promptTokensPtr("外部漂移提示词"),
		}); err != nil {
			t.Fatal(err)
		}
		undone, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !undone.Applied || undone.Kind != undo.KindSelectVersionWithConfig ||
			undone.TargetNodeID != target.ID || undone.OpensConfig ||
			undone.NoticeCode != undo.NoticeVersionRestoredConfigSkipped ||
			!undone.State.CanRedo || undone.State.NextRedoKind != undo.KindSelectVersionWithConfig {
			t.Fatalf("narrowing undo = %#v, err=%v", undone, err)
		}
		assertNarrowed := func(stage, wantVersion string) {
			t.Helper()
			gotNode, err := f.nodes.GetNode(f.ctx, target.ID)
			if err != nil || gotNode.SelectedVersionID != wantVersion {
				t.Fatalf("stage %s version = %q, want %q, err=%v", stage, gotNode.SelectedVersionID, wantVersion, err)
			}
			gotConfig, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
			if err != nil || promptText(gotConfig.Prompt) != "外部漂移提示词" {
				t.Fatalf("stage %s config prompt = %q, err=%v", stage, promptText(gotConfig.Prompt), err)
			}
		}
		assertNarrowed("undo", "ver-2")
		redone, err := f.undo.Redo(f.ctx, proj.ID)
		if err != nil || !redone.Applied || redone.Kind != undo.KindSelectVersionWithConfig ||
			redone.TargetNodeID != target.ID || redone.OpensConfig || redone.NoticeCode != "" {
			t.Fatalf("narrowed redo = %#v, err=%v", redone, err)
		}
		assertNarrowed("redo", "ver-1")
		undoneAgain, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !undoneAgain.Applied || undoneAgain.Kind != undo.KindSelectVersionWithConfig ||
			undoneAgain.OpensConfig || undoneAgain.NoticeCode != "" {
			t.Fatalf("narrowed second undo = %#v, err=%v", undoneAgain, err)
		}
		assertNarrowed("undo2", "ver-2")
	})

	t.Run("config_only_switch_skipped_returns_not_applied_and_keeps_project_time", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		provider := createTimelineProvider(t, f, "仅配置跳过账号")
		proj := f.createProject(t, "仅配置跳过")
		target, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		a1 := f.importPNG(t, proj.ID, "only-cfg-v1.png", 5)
		f.seedVersion(t, proj.ID, target.ID, "ver-1", "task-1", 1, a1, provider.ID, "image-01", "reference", "版本一提示词")
		draft := seedImageConfig(t, f, target.ID, provider.ID, "草稿提示词", map[string]string{"aspect_ratio": "1:1"})
		switched, err := f.undo.SelectNodeVersionWithConfig(f.ctx, target.ID, "ver-1", true, int64(draft.Revision), "[]")
		if err != nil || switched.UndoCommandID == "" || switched.Node.SelectedVersionID != "ver-1" {
			t.Fatalf("config-only switch = %#v, err=%v", switched, err)
		}
		if _, err := f.nodes.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
			Prompt: promptTokensPtr("外部漂移提示词"),
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
			SQL:  "UPDATE projects SET updated_at=? WHERE id=?",
			Args: []any{12345, proj.ID},
		}}); err != nil {
			t.Fatal(err)
		}
		skipped, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || skipped.Applied || skipped.Kind != undo.KindSelectVersionWithConfig ||
			skipped.TargetNodeID != target.ID || skipped.OpensConfig ||
			skipped.NoticeCode != undo.NoticeConfigUnchangedOrEditedSkipped ||
			skipped.State.CanUndo || skipped.State.CanRedo {
			t.Fatalf("config-only skipped undo = %#v, err=%v", skipped, err)
		}
		record, err := f.projects.GetProject(f.ctx, proj.ID)
		if err != nil || record.UpdatedAt != 12345 {
			t.Fatalf("project updated_at = %d, want 12345, err=%v", record.UpdatedAt, err)
		}
		got, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
		if err != nil || promptText(got.Prompt) != "外部漂移提示词" {
			t.Fatalf("config after skipped config-only undo = %#v, err=%v", got, err)
		}
	})
}

func TestRedoChangeNodeTypeRoundTripAndGuards(t *testing.T) {
	t.Parallel()

	setupTypeChange := func(t *testing.T, name string) (*undoFixture, string, string, node.Node, node.NodeConfig, node.NodeConfig, string, string) {
		t.Helper()
		f := newUndoFixture(t)
		provider := createTimelineProvider(t, f, name)
		proj := f.createProject(t, name)
		source, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		target, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		if err := f.nodes.AddNodeReference(f.ctx, source.ID, target.ID); err != nil {
			t.Fatal(err)
		}
		config, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		model := f.catalog.ResolveModelForNode(f.ctx, provider.ID, "image-01", generation.NodeKindImage)
		config.ProviderID, config.ModelID, config.InputMode = provider.ID, "image-01", "reference"
		config.Params = generation.DefaultParamValues(model.Capabilities, "reference")
		config.Params["aspect_ratio"] = "1:1"
		oldSlotID := config.References[0].ID
		config.Prompt = []generation.PromptToken{
			{Type: generation.PromptTokenTypeText, Text: "旧提示词 "},
			{Type: generation.PromptTokenTypeRef, SlotID: oldSlotID, FallbackLabel: "来源"},
		}
		beforeConfig, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, config)
		if err != nil {
			t.Fatal(err)
		}
		beforeNode, err := f.nodes.GetNode(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.ChangeNodeType(f.ctx, target.ID, "video"); err != nil {
			t.Fatal(err)
		}
		afterConfig, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		if len(afterConfig.References) != 1 || afterConfig.References[0].ID == oldSlotID {
			t.Fatalf("type switch wire slot = %#v, want fresh id != %q", afterConfig.References, oldSlotID)
		}
		return f, proj.ID, target.ID, beforeNode, beforeConfig, afterConfig, oldSlotID, afterConfig.References[0].ID
	}

	t.Run("round_trip_restores_type_name_config_and_slot_identity", func(t *testing.T) {
		t.Parallel()
		f, projectID, targetID, beforeNode, beforeConfig, afterConfig, oldSlotID, newSlotID := setupTypeChange(t, "类型切换往返")
		afterNode, err := f.nodes.GetNode(f.ctx, targetID)
		if err != nil {
			t.Fatal(err)
		}
		undone, err := f.undo.Undo(f.ctx, projectID)
		if err != nil || !undone.Applied || undone.Kind != undo.KindChangeNodeType ||
			undone.TargetNodeID != targetID || !undone.OpensConfig || undone.NoticeCode != "" {
			t.Fatalf("undo change_node_type = %#v, err=%v", undone, err)
		}
		gotNode, err := f.nodes.GetNode(f.ctx, targetID)
		if err != nil || gotNode.Type != "image" || gotNode.Name != beforeNode.Name || gotNode.NameIsAuto != beforeNode.NameIsAuto {
			t.Fatalf("restored node = %#v, want name %q, err=%v", gotNode, beforeNode.Name, err)
		}
		gotConfig, err := f.nodes.GetNodeConfig(f.ctx, targetID)
		if err != nil || gotConfig.ModelID != beforeConfig.ModelID || gotConfig.InputMode != beforeConfig.InputMode ||
			gotConfig.Params["aspect_ratio"] != "1:1" ||
			!generation.PromptTokensEqual(gotConfig.Prompt, beforeConfig.Prompt) ||
			len(gotConfig.References) != 1 || gotConfig.References[0].ID != oldSlotID {
			t.Fatalf("restored config = %#v, err=%v", gotConfig, err)
		}
		redone, err := f.undo.Redo(f.ctx, projectID)
		if err != nil || !redone.Applied || redone.Kind != undo.KindChangeNodeType ||
			redone.TargetNodeID != targetID || !redone.OpensConfig || redone.NoticeCode != "" {
			t.Fatalf("redo change_node_type = %#v, err=%v", redone, err)
		}
		gotNode, err = f.nodes.GetNode(f.ctx, targetID)
		if err != nil || gotNode.Type != "video" || gotNode.Name != afterNode.Name || gotNode.NameIsAuto != afterNode.NameIsAuto {
			t.Fatalf("redone node = %#v, want name %q, err=%v", gotNode, afterNode.Name, err)
		}
		gotConfig, err = f.nodes.GetNodeConfig(f.ctx, targetID)
		if err != nil || gotConfig.ModelID != afterConfig.ModelID || gotConfig.InputMode != afterConfig.InputMode ||
			len(gotConfig.References) != 1 || gotConfig.References[0].ID != newSlotID {
			t.Fatalf("redone config = %#v, err=%v", gotConfig, err)
		}
		if res, err := f.undo.Undo(f.ctx, projectID); err != nil || !res.Applied || res.Kind != undo.KindChangeNodeType {
			t.Fatalf("second undo change_node_type = %#v, err=%v", res, err)
		}
		gotConfig, err = f.nodes.GetNodeConfig(f.ctx, targetID)
		if err != nil || len(gotConfig.References) != 1 || gotConfig.References[0].ID != oldSlotID {
			t.Fatalf("second undo config = %#v, err=%v", gotConfig, err)
		}
	})

	t.Run("node_type_changed_skipped", func(t *testing.T) {
		t.Parallel()
		f, projectID, targetID, _, _, _, _, _ := setupTypeChange(t, "类型变更跳过")
		if _, _, _, err := f.nodes.ChangeNodeTypeCaptured(f.ctx, targetID, "audio"); err != nil {
			t.Fatal(err)
		}
		skipped, err := f.undo.Undo(f.ctx, projectID)
		if err != nil || skipped.Applied || skipped.Kind != undo.KindChangeNodeType ||
			skipped.TargetNodeID != targetID || skipped.NoticeCode != undo.NoticeNodeTypeChangedSkipped ||
			skipped.State.CanUndo {
			t.Fatalf("node_type_changed_skipped undo = %#v, err=%v", skipped, err)
		}
		got, err := f.nodes.GetNode(f.ctx, targetID)
		if err != nil || got.Type != "audio" {
			t.Fatalf("node after type changed skip = %#v, err=%v", got, err)
		}
	})

	t.Run("node_type_locked_skipped", func(t *testing.T) {
		t.Parallel()
		f, projectID, targetID, _, _, _, _, _ := setupTypeChange(t, "类型锁定跳过")
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
			SQL: "UPDATE nodes SET type_locked=1 WHERE id=?", Args: []any{targetID},
		}}); err != nil {
			t.Fatal(err)
		}
		skipped, err := f.undo.Undo(f.ctx, projectID)
		if err != nil || skipped.Applied || skipped.Kind != undo.KindChangeNodeType ||
			skipped.TargetNodeID != targetID || skipped.NoticeCode != undo.NoticeNodeTypeLockedSkipped ||
			skipped.State.CanUndo {
			t.Fatalf("node_type_locked_skipped undo = %#v, err=%v", skipped, err)
		}
		got, err := f.nodes.GetNode(f.ctx, targetID)
		if err != nil || got.Type != "video" || !got.TypeLocked {
			t.Fatalf("node after type locked skip = %#v, err=%v", got, err)
		}
	})

	t.Run("task_locked_is_retryable", func(t *testing.T) {
		t.Parallel()
		f, projectID, targetID, beforeNode, _, _, oldSlotID, _ := setupTypeChange(t, "类型任务锁重试")
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
			SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,provider_id,model_id,input_mode,
				prompt,params_json,status,created_at,updated_at
			) VALUES('type-undo-lock',?,?,'video','p','m','text','x','{}','running',1,1)`,
			Args: []any{projectID, targetID},
		}}); err != nil {
			t.Fatal(err)
		}
		if res, err := f.undo.Undo(f.ctx, projectID); !errors.Is(err, generation.ErrNodeLocked) || res.Applied ||
			!res.State.CanUndo || res.State.Depth != 1 {
			t.Fatalf("locked type undo = %#v, err=%v", res, err)
		}
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
			SQL: "UPDATE generation_tasks SET status='failed',finished_at=1 WHERE id='type-undo-lock'",
		}}); err != nil {
			t.Fatal(err)
		}
		retried, err := f.undo.Undo(f.ctx, projectID)
		if err != nil || !retried.Applied || retried.Kind != undo.KindChangeNodeType {
			t.Fatalf("retried type undo = %#v, err=%v", retried, err)
		}
		got, err := f.nodes.GetNode(f.ctx, targetID)
		if err != nil || got.Type != "image" || got.Name != beforeNode.Name {
			t.Fatalf("node after retried type undo = %#v, err=%v", got, err)
		}
		gotConfig, err := f.nodes.GetNodeConfig(f.ctx, targetID)
		if err != nil || len(gotConfig.References) != 1 || gotConfig.References[0].ID != oldSlotID {
			t.Fatalf("config after retried type undo = %#v, err=%v", gotConfig, err)
		}
	})

	t.Run("prompt_slot_source_conflict_skips_prompt_during_type_restore", func(t *testing.T) {
		t.Parallel()
		f, projectID, targetID, _, _, _, oldSlotID, _ := setupTypeChange(t, "类型恢复提示词冲突")
		otherSource, err := f.createCanvasNodeRecord(f.ctx, projectID, "image")
		if err != nil {
			t.Fatal(err)
		}
		// 外部将连线槽位改为旧槽位身份但指向另一来源，触发三路合并后的提示词来源守卫
		current, err := f.nodes.GetNodeConfig(f.ctx, targetID)
		if err != nil {
			t.Fatal(err)
		}
		current.References = []node.ReferenceSlot{{ID: oldSlotID, Kind: "node_reference", SourceNodeID: otherSource.ID, Role: "reference"}}
		if _, err := f.nodes.SaveNodeConfig(f.ctx, targetID, current); err != nil {
			t.Fatal(err)
		}
		undone, err := f.undo.Undo(f.ctx, projectID)
		if err != nil || !undone.Applied || undone.Kind != undo.KindChangeNodeType {
			t.Fatalf("conflict type undo = %#v, err=%v", undone, err)
		}
		gotNode, err := f.nodes.GetNode(f.ctx, targetID)
		if err != nil || gotNode.Type != "image" {
			t.Fatalf("node after conflict type undo = %#v, err=%v", gotNode, err)
		}
		gotConfig, err := f.nodes.GetNodeConfig(f.ctx, targetID)
		if err != nil || len(gotConfig.Prompt) != 0 || len(gotConfig.References) != 1 ||
			gotConfig.References[0].ID != oldSlotID || gotConfig.References[0].SourceNodeID != otherSource.ID {
			t.Fatalf("config after conflict type undo = %#v, err=%v", gotConfig, err)
		}
	})
}
